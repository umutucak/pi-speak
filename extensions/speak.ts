/**
 * pi-speak — dictate prompts into pi, powered by tinyasr (on-device INT4 Zipformer).
 *
 * Two modes:
 * - Default: a shortcut (Alt+V, /speak, or config `key`) starts recording; live partial
 *   text streams into a widget below the editor; after `quietMs` of true mic silence
 *   the text is sent. The shortcut again force-sends, ESC cancels.
 * - `wakeOnSound: true` (config): no hotkey needed. A cheap mic monitor (one ffmpeg,
 *   RMS computed per ~100 ms window) waits for sound; when it persists for `wakeMs`,
 *   the ASR pipeline starts on the fly — the 1.5 s ring buffer is fed in first, so
 *   your first syllable is not clipped — and `quietMs` of silence sends the text,
 *   even while the agent is running (deliverAs steer). The shortcut pauses/resumes
 *   the listener; ESC discards the current utterance. Opt-in: the mic is read
 *   continuously (levels only until sound), so noise can still produce garbage
 *   prompts — guarded: only actual words are sent, empty results are discarded.
 *
 * Pipeline: ffmpeg (mic → 16 kHz f32le) piped into `tasr` (Rust, ../target/release),
 * which emits JSON events on stdout. No LLM cleanup, no resident model — the
 * second-pass cleanup lives inside the ASR model, and in wakeOnSound mode tasr only
 * runs while someone is speaking.
 *
 * Config: ~/.config/pi-speak/config.json — keys: quietMs, device, context, key (the
 * activation shortcut(s): one pi key-syntax string or an array; needs a /reload to
 * change), logPrompts, wakeOnSound + wakeDb + wakeMs (listener starts with the
 * session; needs a /reload to change). quietMs/device/context/logPrompts are read
 * every cycle. Env vars SPEAK_QUIET_MS / SPEAK_DEVICE / SPEAK_CONTEXT are fallbacks.
 *
 * `/speak-mode` (optional arg: voice|manual, else toggle) or **ctrl+alt+v** switches
 * between the two modes mid-session and writes `wakeOnSound` back to the config, so
 * the next session starts in the chosen mode without a /reload. Manual mode flashes
 * the widget for a few seconds as the switch indicator; full-voice mode shows the
 * persistent "full-voice mode" line.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const BIN = path.join(ROOT, "target", "release", "tasr");
const SETUP = path.join(ROOT, "setup.sh");
const CONFIG_PATH = path.join(
  process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"),
  "pi-speak",
  "config.json",
);
const SAMPLE_RATE = 16_000;
const RING_SECONDS = 1.5; // audio kept warm so the wake trigger doesn't clip the first word

// Raw config read without a context (needed for the shortcut key at load time).
function readRawConfig(): Record<string, unknown> | undefined {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return undefined;
  }
}

interface SpeakConfig {
  quietMs: number;
  device?: string;
  context?: string;
  logPrompts: boolean;
  wakeOnSound: boolean;
  wakeDb: number;
  wakeMs: number;
}

function readConfig(ctx: ExtensionContext): SpeakConfig {
  const num = (raw: unknown, fallback: number, lo: number, hi: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= lo && n <= hi ? n : fallback;
  };
  const raw = readRawConfig();
  if (raw) {
    return {
      quietMs: num(raw.quietMs ?? process.env.SPEAK_QUIET_MS, 2500, 300, 15000),
      device: typeof raw.device === "string" ? raw.device : process.env.SPEAK_DEVICE,
      context: typeof raw.context === "string" ? raw.context : process.env.SPEAK_CONTEXT,
      logPrompts: raw.logPrompts !== false && process.env.SPEAK_LOG_PROMPTS !== "0",
      wakeOnSound: raw.wakeOnSound === true,
      wakeDb: num(raw.wakeDb, -45, -90, 0),
      wakeMs: num(raw.wakeMs, 250, 50, 2000),
    };
  }
  return {
    quietMs: num(process.env.SPEAK_QUIET_MS, 2500, 300, 15000),
    device: process.env.SPEAK_DEVICE,
    context: process.env.SPEAK_CONTEXT,
    logPrompts: process.env.SPEAK_LOG_PROMPTS !== "0",
    wakeOnSound: false,
    wakeDb: -45,
    wakeMs: 250,
  };
}

let quietMs = 2500; // set per cycle from readConfig(); used by the audio-silence check
let logPrompts = true; // set per cycle from readConfig(); used in stopAndSend

// --- live widget below the editor (set once per session, updated in place) ---
class SpeakWidget implements Component {
  private lines: string[] = [];
  private cached: string[] | undefined;
  private tui: TUI | undefined;

  attach(tui: TUI): void {
    this.tui = tui;
  }

  set(lines: string[]): void {
    this.lines = lines;
    this.cached = undefined;
    this.tui?.requestRender();
  }

  clear(): void {
    this.set([]);
  }

  render(width: number): string[] {
    if (!this.cached) this.cached = this.lines.map((l) => truncateToWidth(l, width));
    return this.cached;
  }

  invalidate(): void {
    this.cached = undefined;
  }
}

const speakWidget = new SpeakWidget();

let api: ExtensionAPI | undefined;
let inputHooked = false;
let busy = false; // an ASR cycle is live (tasr running, mic being fed to it)
let proc: ChildProcess | undefined; // tasr
let mic: ChildProcess | undefined; // persistent mic capture (wakeOnSound mode)
let outBuf = "";
let hadSpeech = false;
let finishing = false;
let lastT = 0; // audio position (s), from tasr events
let lastEnd = 0; // audio time of the newest word (s)
let resolveFinal: ((text: string) => void) | undefined;
let rejectFinal: ((e: Error) => void) | undefined;
// wake-listening state
let wakeActive = false;
let wakePaused = false;
let failCount = 0;
let wakeDb = -45;
let wakeMs = 250;
let ring: Float32Array = new Float32Array(SAMPLE_RATE * RING_SECONDS);
let ringPos = 0;
let rmsWindows = 0; // consecutive ms above the wake threshold

const LOG = path.join(process.env.HOME ?? "/tmp", ".cache", "pi-speak.log");
function log(msg: string): void {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* diagnostics only */
  }
}

function writeConfigKey(key: string, value: unknown): void {
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    /* no config yet — start one */
  }
  raw[key] = value;
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(raw, null, 2)}\n`);
}

const PROMPTS_LOG = path.join(
  process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"),
  "pi-speak",
  "prompts.jsonl",
);

// Reliability + speed: auto-send is measured in AUDIO time, not wall time — tasr events
// carry the audio position (t) and the newest word end (end); decode-lag partials after
// speech stops don't inflate anything because silence = t - end in audio seconds. Ticks
// (every 0.5 s of streamed audio) keep the check running while no words arrive. Once
// speech was heard, the message always sends after quietMs of true mic silence.
function checkSilence(ctx: ExtensionContext): void {
  if (!hadSpeech || finishing) return;
  const silenceMs = (lastT - lastEnd) * 1000;
  if (silenceMs >= quietMs) {
    log(`auto-send (audio silence ${silenceMs.toFixed(0)}ms)`);
    void stopAndSend(ctx);
  }
}

function killTasr(): void {
  proc?.kill("SIGKILL");
  proc = undefined;
}

function cycleCleanup(): void {
  killTasr();
  outBuf = "";
  hadSpeech = false;
  finishing = false;
  resolveFinal = undefined;
  rejectFinal = undefined;
  busy = false;
}

function cancelCurrent(): void {
  const reject = rejectFinal;
  cycleCleanup();
  reject?.(new Error("cancelled"));
}

// The recording ends itself after the quiet window; a shortcut force-sends.
async function stopAndSend(ctx: ExtensionContext): Promise<void> {
  if (finishing || !busy) return;
  finishing = true;
  proc?.stdin.end(); // EOF → tasr runs the second pass and emits "final"
  speakWidget.set(wakeActive ? ["  ○ transcribing…"] : ["  ○ transcribing…"]);
  const finalPromise = new Promise<string>((resolve, reject) => {
    resolveFinal = resolve;
    rejectFinal = reject;
  });
  let text = "";
  try {
    text = await Promise.race([
      finalPromise,
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error("transcription timed out")), 30_000)),
    ]);
  } catch (e) {
    cycleCleanup();
    if (wakeActive) {
      speakWidget.set(["  ○ full-voice mode — just talk"]);
      return;
    }
    speakWidget.clear();
    if (!(e instanceof Error && e.message === "cancelled")) ctx.ui.notify(`speak: ${(e as Error).message}`, "error");
    return;
  }
  const silenceMs = Math.round(Math.max(0, lastT - lastEnd) * 1000);
  if (logPrompts && text) {
    // Local-only prompt log for later vocabulary mining by an LLM review.
    try {
      fs.mkdirSync(path.dirname(PROMPTS_LOG), { recursive: true });
      fs.appendFileSync(PROMPTS_LOG, `${JSON.stringify({ ts: new Date().toISOString(), text, silenceMs })}\n`);
    } catch {
      /* diagnostics only */
    }
  }
  cycleCleanup();
  if (wakeActive) {
    speakWidget.set(["  ○ full-voice mode — just talk"]);
  } else {
    speakWidget.clear();
  }
  if (!text) {
    if (!wakeActive) ctx.ui.notify("No speech detected", "info");
    return;
  }
  const existing = ctx.ui.getEditorText().trim();
  // deliverAs: required when the agent is streaming; ignored when idle, so dictation
  // steers mid-run or starts a turn otherwise.
  api!.sendUserMessage(existing ? `${existing}\n${text}` : text, { deliverAs: "steer" });
  if (existing) ctx.ui.setEditorText("");
  ctx.ui.notify("Sent", "info");
}

async function ensureBuilt(ctx: ExtensionContext): Promise<void> {
  if (fs.existsSync(BIN)) return;
  ctx.ui.notify("pi-speak: first run — downloading model + building (~1 min)", "info");
  await new Promise<void>((resolve, reject) => {
    const p = spawn("bash", [SETUP], { stdio: "ignore" });
    p.on("error", reject);
    p.on("close", (c) => (c === 0 ? resolve() : reject(new Error(`setup.sh exited ${c}`))));
  });
}

// One ASR cycle: tasr spawned, ring buffer pre-fed, live mic routed into it. The mic
// (mic) keeps running across cycles in wakeOnSound mode; in manual mode it lives for
// exactly one cycle.
async function startCycle(ctx: ExtensionContext): Promise<void> {
  if (busy) return;
  busy = true;
  hadSpeech = false;
  finishing = false;
  lastT = 0;
  lastEnd = 0;
  const cfg = readConfig(ctx);
  quietMs = cfg.quietMs;
  logPrompts = cfg.logPrompts;
  try {
    await ensureBuilt(ctx);

    proc = spawn(BIN, {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, SPEAK_CONTEXT: cfg.context ?? "" },
    });
    outBuf = "";
    proc.stdout!.on("data", (chunk: Buffer) => {
      outBuf += chunk.toString();
      let i: number;
      while ((i = outBuf.indexOf("\n")) !== -1) {
        const line = outBuf.slice(0, i).trim();
        outBuf = outBuf.slice(i + 1);
        if (line) onLine(ctx, line);
      }
    });
    proc.on("error", () => cancelCurrent());
    proc.on("close", () => {
      if (busy && !finishing) {
        cancelCurrent(); // unexpected tasr death
        if (wakeActive) {
          failCount++;
          if (failCount >= 3) {
            stopWake(ctx, "tasr kept dying");
          } else {
            speakWidget.set(["  ○ full-voice mode — just talk"]);
          }
        }
      }
    });
    proc.stdin!.on("error", () => {}); // tasr gone early → EPIPE is expected

    // Pre-feed the ring buffer (wake mode: unclips the first word), then live audio
    // flows via onMicData routing.
    if (wakeActive) {
      const prefeed = Buffer.alloc(ring.length * 4);
      for (let i = 0; i < ring.length; i++) prefeed.writeFloatLE(ring[i], i * 4);
      proc.stdin!.write(prefeed);
    }
    speakWidget.set(["  ● listening…"]);
  } catch (e) {
    cycleCleanup();
    if (wakeActive) {
      failCount++;
      if (failCount >= 3) stopWake(ctx, e instanceof Error ? e.message : String(e));
      else speakWidget.set(["  ○ full-voice mode — just talk"]);
    } else if (!(e instanceof Error && e.message === "cancelled")) {
      ctx.ui.notify(`speak: ${e instanceof Error ? e.message : e}`, "error");
    }
  }
}

function onMicData(ctx: ExtensionContext, chunk: Buffer): void {
  const samples = new Float32Array(chunk.length / 4);
  for (let i = 0; i < samples.length; i++) samples[i] = chunk.readFloatLE(i * 4);

  if (busy && proc) {
    proc.stdin!.write(chunk); // live audio straight into tasr
    return;
  }
  if (!wakeActive) return; // manual mode between dictations: mic idles, no trigger

  // monitoring: keep the ring warm and watch the level
  for (let i = 0; i < samples.length; i++) {
    ring[ringPos] = samples[i];
    ringPos = (ringPos + 1) % ring.length;
  }
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  const db = 20 * Math.log10(Math.max(rms, 1e-10));
  const windowMs = (samples.length / SAMPLE_RATE) * 1000;
  rmsWindows = db >= wakeDb ? rmsWindows + windowMs : 0;
  if (rmsWindows >= wakeMs) {
    rmsWindows = 0;
    log(`wake (rms ${db.toFixed(0)} dB ≥ ${wakeDb})`);
    void startCycle(ctx);
  }
}

function stopMic(): void {
  mic?.kill("SIGKILL");
  mic = undefined;
}

function stopWake(ctx: ExtensionContext, why: string): void {
  if (!wakeActive) return; // already stopped (e.g. the mic close handler ran first)
  wakeActive = false;
  wakePaused = false;
  cancelCurrent();
  stopMic();
  speakWidget.clear();
  ctx.ui.notify(`pi-speak: listener stopped — ${why}`, "error");
}

// Persistent mic capture + RMS monitor (wakeOnSound mode). The ASR cycle (startCycle)
// is triggered by sustained loudness; the same ffmpeg keeps streaming across cycles.
async function startWake(ctx: ExtensionContext): Promise<void> {
  const cfg = readConfig(ctx);
  wakeDb = cfg.wakeDb;
  wakeMs = cfg.wakeMs;
  mic = spawn(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "alsa",
      "-i",
      cfg.device ?? "default",
      "-ar",
      String(SAMPLE_RATE),
      "-ac",
      "1",
      "-f",
      "f32le",
      "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  await new Promise((r) => setTimeout(r, 300));
  // The close handler can null mic during this wait (mic off at hardware level →
  // ffmpeg exits instantly) — treat that as a failed open, don't touch mic.exitCode.
  if (!mic || mic.exitCode !== null) throw new Error(`mic failed to open (device ${cfg.device ?? "default"})`);
  ringPos = 0;
  rmsWindows = 0;
  mic.stdout!.on("data", (chunk: Buffer) => onMicData(ctx, chunk));
  mic.on("close", () => {
    mic = undefined;
    if (wakeActive && !wakePaused) stopWake(ctx, "mic capture ended");
  });
  speakWidget.set(["  ○ full-voice mode — just talk"]);
}

// Switch between full-voice (wake on sound) and manual (hotkey) modes. Persists
// wakeOnSound to the config so the next session starts in the chosen mode.
let modeFlashTimer: ReturnType<typeof setTimeout> | undefined;
function flashMode(lines: string[]): void {
  clearTimeout(modeFlashTimer);
  speakWidget.set(lines);
  modeFlashTimer = setTimeout(() => {
    if (!busy) speakWidget.clear(); // a live cycle has already rewritten the widget
  }, 4000);
}

async function setMode(ctx: ExtensionContext, voice: boolean): Promise<void> {
  clearTimeout(modeFlashTimer); // a stale manual-mode flash must not clobber the wake widget
  if (voice === wakeActive) {
    // Already there: still show it, so the toggle always gives visible feedback.
    if (voice) {
      if (!busy) speakWidget.set(["  ○ full-voice mode — just talk"]);
      ctx.ui.notify("pi-speak: full-voice mode — just talk", "info");
    } else {
      flashMode(["  ○ manual mode — alt+v to dictate"]);
      ctx.ui.notify("pi-speak: manual mode — alt+v to dictate", "info");
    }
    return;
  }
  writeConfigKey("wakeOnSound", voice);
  cancelCurrent();
  stopMic();
  speakWidget.clear();
  if (!voice) {
    wakeActive = false; // before stopMic: the mic close handler must not see wake mode
    wakePaused = false;
    failCount = 0;
    cancelCurrent();
    stopMic();
    speakWidget.clear();
    flashMode(["  ○ manual mode — alt+v to dictate"]);
    ctx.ui.notify("pi-speak: manual mode — alt+v to dictate", "info");
    return;
  }
  wakeActive = true;
  wakePaused = false;
  failCount = 0;
  cancelCurrent();
  stopMic();
  log("wake listener starting (mode toggle)");
  try {
    await startWake(ctx);
    ctx.ui.notify("pi-speak: full-voice mode — just talk", "info");
  } catch (e) {
    stopWake(ctx, e instanceof Error ? e.message : String(e));
  }
}

function onLine(ctx: ExtensionContext, line: string): void {
  let ev: { type: string; text?: string; p?: number; at?: number; t?: number; end?: number };
  try {
    ev = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof ev.t === "number") lastT = ev.t;
  if (typeof ev.end === "number") {
    lastEnd = ev.end;
    if (ev.end > 0) hadSpeech = true;
  }
  if (ev.type === "partial") {
    const text = (ev.text ?? "").trim();
    if (text) hadSpeech = true;
    speakWidget.set([text ? `  ● ${text}…` : "  ● listening…"]);
  } else if (ev.type === "final") {
    resolveFinal?.((ev.text ?? "").trim());
  } else if (ev.type === "eou") {
    log(`eou p=${ev.p} at=${ev.at}`);
  }
  checkSilence(ctx);
}

async function speak(ctx: ExtensionContext): Promise<void> {
  if (!ctx.hasUI) {
    ctx.ui.notify("speak requires interactive mode", "error");
    return;
  }
  const cfg = readConfig(ctx);
  if (wakeActive) {
    if (busy && hadSpeech && !finishing) {
      void stopAndSend(ctx); // speech in flight: force-send, keep listening
    } else {
      // toggle pause: tear the mic down entirely, rebuild on resume
      wakePaused = !wakePaused;
      if (wakePaused) {
        cancelCurrent();
        stopMic();
        speakWidget.clear();
        ctx.ui.notify("pi-speak: listener paused", "info");
      } else {
        ctx.ui.notify("pi-speak: listening again", "info");
        try {
          await startWake(ctx);
        } catch (e) {
          stopWake(ctx, e instanceof Error ? e.message : String(e));
        }
      }
    }
    return;
  }
  if (busy) {
    void stopAndSend(ctx);
    return;
  }
  // Manual mode: own capture if none exists (wake mode reuses its persistent mic);
  // onMicData routes audio into tasr once the cycle starts.
  try {
    await ensureBuilt(ctx);
    if (!mic) {
      mic = spawn(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "alsa",
          "-i",
          cfg.device ?? "default",
          "-ar",
          String(SAMPLE_RATE),
          "-ac",
          "1",
          "-f",
          "f32le",
          "pipe:1",
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      await new Promise((r) => setTimeout(r, 300));
      if (!mic || mic.exitCode !== null) throw new Error(`mic failed to open (device ${cfg.device ?? "default"})`);
      mic.stdout!.on("data", (chunk: Buffer) => onMicData(ctx, chunk));
      mic.on("close", () => {
        mic = undefined;
      });
    }
    speakWidget.set(["  ● listening…", "  send: shortcut · esc cancel"]);
    void startCycle(ctx);
  } catch (e) {
    cancelCurrent();
    ctx.ui.notify(`speak: ${e instanceof Error ? e.message : e}`, "error");
  }
}

export default function (pi: ExtensionAPI) {
  api = pi;
  const describe = "Dictate: record from mic, auto-send after a pause, send";
  // Shortcut key(s) from the config file: "key" takes one pi key-syntax string or an
  // array of them. Needs a /reload to change (unlike quietMs).
  const raw = readRawConfig();
  const keyCfg = raw?.key;
  const keys = Array.isArray(keyCfg)
    ? keyCfg.filter((k): k is string => typeof k === "string")
    : typeof keyCfg === "string"
      ? [keyCfg]
      : ["alt+v"];
  let registered = 0;
  for (const k of keys) {
    try {
      pi.registerShortcut(k, { description: describe, handler: (ctx) => void speak(ctx) });
      registered++;
    } catch {
      /* invalid key string — skip it */
    }
  }
  if (registered === 0) {
    pi.registerShortcut("alt+v", { description: describe, handler: (ctx) => void speak(ctx) });
  }
  pi.registerCommand("speak", {
    description: describe,
    handler: (_args, ctx) => void speak(ctx),
  });
  pi.registerCommand("speak-mode", {
    description: "Dictation mode: full-voice (auto on sound) ↔ manual (hotkey); arg voice|manual, else toggle",
    handler: (args, ctx) => {
      const a = (args ?? "").trim().toLowerCase();
      const voice = a ? ["voice", "wake", "full", "on"].includes(a) : !wakeActive;
      void setMode(ctx, voice);
    },
  });
  try {
    pi.registerShortcut("ctrl+alt+v", {
      description: "Toggle dictation mode: full-voice ↔ manual",
      handler: (ctx) => void setMode(ctx, !wakeActive),
    });
  } catch {
    log("ctrl+alt+v shortcut rejected by pi — /speak-mode still works");
  }
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || inputHooked) return;
    inputHooked = true;
    ctx.ui.setWidget("pi-speak", (tui) => {
      speakWidget.attach(tui);
      return speakWidget;
    });
    // ESC cancels the current utterance; only swallowed while a cycle is live.
    ctx.ui.onTerminalInput((data) => {
      if (busy && !finishing && data === "\u001b") {
        cancelCurrent();
        if (wakeActive) speakWidget.set(["  ○ full-voice mode — just talk"]);
        else ctx.ui.notify("Cancelled", "info");
        return { consume: true };
      }
      return undefined;
    });
    // Wake listener starts with the session, from config (needs /reload to change).
    const cfg = readConfig(ctx);
    if (cfg.wakeOnSound && !wakeActive) {
      wakeActive = true;
      wakePaused = false;
      log("wake listener starting");
      startWake(ctx).catch((e) => stopWake(ctx, e instanceof Error ? e.message : String(e)));
    }
  });
  pi.on("session_shutdown", () => {
    wakeActive = false;
    wakePaused = false;
    cancelCurrent();
    stopMic();
    speakWidget.clear();
  });
}
