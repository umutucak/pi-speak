/**
 * pi-speak — dictate prompts into pi, powered by tinyasr (on-device INT4 Zipformer).
 *
 * Alt+V (or /speak): starts recording and streams live partial text into a widget
 * below the editor. The recording ends itself after a fixed window of total silence
 * (quietMs, default 2.5 s), so the message always lands a few seconds after you stop
 * talking. No score gate: measured EOU probabilities overlap between sentence finals
 * and thinking pauses, so a p-threshold cannot be reliable. Alt+V force-sends, ESC
 * cancels.
 *
 * Pipeline: ffmpeg (mic → 16 kHz f32le) piped into `tasr` (Rust, ../target/release),
 * which emits JSON events on stdout. No LLM cleanup, no daemon, no Python — the
 * second-pass cleanup lives inside the ASR model.
 *
 * Config: ~/.config/pi-speak/config.json — keys: quietMs, device, context, key (the
 * activation shortcut(s): one pi key-syntax string or an array, e.g. ["alt+v",
 * "ctrl+space"]; needs a /reload to change), logPrompts (default true — append every
 * dictation to ~/.local/share/pi-speak/prompts.jsonl for vocabulary mining).
 * quietMs/device/context are read on every
 * dictation — edits apply on the next dictation without a reload. Env vars
 * SPEAK_QUIET_MS / SPEAK_DEVICE / SPEAK_CONTEXT work as fallbacks.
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

// User config, read fresh on every dictation (edits apply on the next Alt+V, no reload).
// Precedence: config file > env var > default. Keys: quietMs, device, context.
interface SpeakConfig {
  quietMs: number;
  device?: string;
  context?: string;
  logPrompts: boolean;
}

// Raw config read without a context (needed for the shortcut key at load time).
function readRawConfig(): Record<string, unknown> | undefined {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return undefined;
  }
}

function readConfig(ctx: ExtensionContext): SpeakConfig {
  const quietMs = (raw: unknown, fallback: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 300 && n <= 15000 ? n : fallback;
  };
  const raw = readRawConfig();
  if (raw) {
    return {
      quietMs: quietMs(raw.quietMs, quietMs(process.env.SPEAK_QUIET_MS, 2500)),
      device: typeof raw.device === "string" ? raw.device : process.env.SPEAK_DEVICE,
      context: typeof raw.context === "string" ? raw.context : process.env.SPEAK_CONTEXT,
      logPrompts: raw.logPrompts !== false && process.env.SPEAK_LOG_PROMPTS !== "0",
    };
  }
  return {
    quietMs: quietMs(process.env.SPEAK_QUIET_MS, 2500),
    device: process.env.SPEAK_DEVICE,
    context: process.env.SPEAK_CONTEXT,
    logPrompts: process.env.SPEAK_LOG_PROMPTS !== "0",
  };
}

let quietMs = 2500; // set per dictation from readConfig(); used by the audio-silence check
let logPrompts = true; // set per dictation from readConfig(); used in stopAndSend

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
let busy = false;
let rec: ChildProcess | undefined;
let proc: ChildProcess | undefined;
let outBuf = "";
let hadSpeech = false;
let finishing = false;
let lastT = 0; // audio position (s), from tasr events
let lastEnd = 0; // audio time of the newest word (s)
let resolveFinal: ((text: string) => void) | undefined;
let rejectFinal: ((e: Error) => void) | undefined;


// Reliability + speed: auto-send is measured in AUDIO time, not wall time — tasr events
// carry the audio position (t) and the newest word end (end); decode-lag partials after
// speech stops don't inflate anything because silence = t - end in audio seconds. Ticks
// (every 0.5 s of streamed audio) keep the check running while no words arrive. Once
// speech was heard, the message always sends after quietMs of true mic silence.

const LOG = path.join(process.env.HOME ?? "/tmp", ".cache", "pi-speak.log");
const PROMPTS_LOG = path.join(
  process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"),
  "pi-speak",
  "prompts.jsonl",
);
function log(msg: string): void {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* diagnostics only */
  }
}

function cleanup(): void {
  rec?.kill("SIGKILL");
  rec = undefined;
  proc = undefined;
  outBuf = "";
  hadSpeech = false;
  finishing = false;
  resolveFinal = undefined;
  rejectFinal = undefined;
  busy = false;
}

function cancel(ctx: ExtensionContext): void {
  const reject = rejectFinal;
  cleanup();
  speakWidget.clear();
  reject?.(new Error("cancelled"));
}

// The recording ends itself after the quiet window; Alt+V force-sends.
async function stopAndSend(ctx: ExtensionContext): Promise<void> {
  if (finishing || !busy) return;
  finishing = true;
  rec?.kill("SIGKILL");
  rec = undefined;
  proc?.stdin.end(); // EOF → tasr runs the second pass and emits "final"
  speakWidget.set(["  ○ transcribing…"]);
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
    cleanup();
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
  cleanup();
  speakWidget.clear();
  if (!text) {
    ctx.ui.notify("No speech detected", "info");
    return;
  }
  const existing = ctx.ui.getEditorText().trim();
  // deliverAs: required when the agent is streaming; ignored when idle, so dictation
  // steers mid-run or starts a turn otherwise.
  api!.sendUserMessage(existing ? `${existing}\n${text}` : text, { deliverAs: "steer" });
  if (existing) ctx.ui.setEditorText("");
  ctx.ui.notify("Sent", "info");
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
    speakWidget.set([text ? `  ● ${text}…` : "  ● listening…", "  shortcut send · esc cancel"]);
  } else if (ev.type === "final") {
    resolveFinal?.((ev.text ?? "").trim());
  } else if (ev.type === "eou") {
    log(`eou p=${ev.p} at=${ev.at}`);
  }
  if (hadSpeech && !finishing && (lastT - lastEnd) * 1000 >= quietMs) {
    log(`auto-send (audio silence ${(lastT - lastEnd).toFixed(2)}s)`);
    void stopAndSend(ctx);
  }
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

async function speak(ctx: ExtensionContext): Promise<void> {
  if (busy) {
    void stopAndSend(ctx);
    return;
  }
  if (!ctx.hasUI) {
    ctx.ui.notify("speak requires interactive mode", "error");
    return;
  }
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
    proc.on("error", () => cancel(ctx));
    proc.on("close", (code) => {
      if (busy && !finishing) cancel(ctx);
    });

    rec = spawn(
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
        "16000",
        "-ac",
        "1",
        "-f",
        "f32le",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    await new Promise((r) => setTimeout(r, 300));
    if (rec.exitCode !== null) throw new Error(`mic failed to open (device ${cfg.device ?? "default"})`);
    rec.stdout!.pipe(proc.stdin!);
    speakWidget.set(["  ● listening…", "  alt+v send · esc cancel"]);
  } catch (e) {
    cancel(ctx);
    if (!(e instanceof Error && e.message === "cancelled")) {
      ctx.ui.notify(`speak: ${e instanceof Error ? e.message : e}`, "error");
    }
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
    pi.registerShortcut("alt+v", {
      description: describe,
      handler: (ctx) => void speak(ctx),
    });
  }
  pi.registerCommand("speak", {
    description: describe,
    handler: (_args, ctx) => void speak(ctx),
  });
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || inputHooked) return;
    inputHooked = true;
    ctx.ui.setWidget("pi-speak", (tui) => {
      speakWidget.attach(tui);
      return speakWidget;
    });
    // ESC cancels an in-flight dictation; only swallowed while recording.
    ctx.ui.onTerminalInput((data) => {
      if (busy && !finishing && data === "\u001b") {
        cancel(ctx);
        ctx.ui.notify("Cancelled", "info");
        return { consume: true };
      }
      return undefined;
    });
  });
  pi.on("session_shutdown", () => {
    rec?.kill("SIGKILL");
    proc?.kill("SIGKILL");
    cleanup();
  });
}
