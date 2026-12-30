/**
 * pi-speak — dictate prompts into pi, powered by tinyasr (on-device INT4 Zipformer).
 *
 * Alt+V (or /speak): starts recording and streams live partial text into a widget
 * below the editor. tinyasr's end-of-turn head fires at pauses; when the pause
 * score passes the threshold and stays quiet for the grace period, recording ends
 * by itself and the text is sent — no manual stop. Alt+V again force-sends, ESC
 * cancels.
 *
 * Pipeline: ffmpeg (mic → 16 kHz f32le) piped into `tasr` (Rust, ../target/release),
 * which emits JSON events on stdout. No LLM cleanup, no daemon, no Python — the
 * second-pass cleanup lives inside the ASR model.
 *
 * Mic: system default (ALSA "default" on Linux); override with SPEAK_DEVICE.
 * Vocabulary biasing: SPEAK_CONTEXT, ";"-separated phrases.
 * End-of-turn tuning: SPEAK_EOU_P (min score, default 0.75), SPEAK_EOU_GRACE_MS (default 650).
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const BIN = path.join(ROOT, "target", "release", "tasr");
const SETUP = path.join(ROOT, "setup.sh");
const FFMPEG_INPUT = ["-f", "alsa", "-i", process.env.SPEAK_DEVICE ?? "default"];
const EOU_P = Number(process.env.SPEAK_EOU_P ?? 0.65); // min end-of-turn score to start the grace timer
const EOU_GRACE_MS = Number(process.env.SPEAK_EOU_GRACE_MS ?? 650); // quiet time after an EOU before auto-send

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
let lastActivity = 0;
let pendingEou = false;
let graceTimer: ReturnType<typeof setTimeout> | undefined;
let resolveFinal: ((text: string) => void) | undefined;
let rejectFinal: ((e: Error) => void) | undefined;

function clearTimer(): void {
  if (graceTimer) {
    clearTimeout(graceTimer);
    graceTimer = undefined;
  }
}

// (Re-)arm the auto-send grace timer. Every tasr event re-arms it while an EOU is
// pending, because trailing tail partials keep arriving after the EOU itself — a
// one-shot timer would fire, fail the quiet-check, and never send.
function armGrace(ctx: ExtensionContext): void {
  clearTimer();
  graceTimer = setTimeout(() => {
    if (!finishing && Date.now() - lastActivity >= EOU_GRACE_MS) {
      pendingEou = false;
      log("auto-send");
      void stopAndSend(ctx);
    }
  }, EOU_GRACE_MS + 20);
}

const LOG = path.join(process.env.HOME ?? "/tmp", ".cache", "pi-speak.log");
function log(msg: string): void {
  try {
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    /* diagnostics only */
  }
}

function cleanup(): void {
  clearTimer();
  rec?.kill("SIGKILL");
  rec = undefined;
  proc = undefined;
  outBuf = "";
  hadSpeech = false;
  finishing = false;
  pendingEou = false;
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

// The recording ends itself on a confident end-of-turn pause; Alt+V force-sends.
async function stopAndSend(ctx: ExtensionContext): Promise<void> {
  if (finishing || !busy) return;
  finishing = true;
  clearTimer();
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
  let ev: { type: string; text?: string; p?: number };
  try {
    ev = JSON.parse(line);
  } catch {
    return;
  }
  if (ev.type === "partial") {
    lastActivity = Date.now();
    const text = (ev.text ?? "").trim();
    if (text) hadSpeech = true;
    speakWidget.set([text ? `  ● ${text}…` : "  ● listening…", "  alt+v send · esc cancel"]);
    if (pendingEou) armGrace(ctx); // trailing partial after an EOU: restart the quiet window
    return;
  }
  if (ev.type === "final") {
    resolveFinal?.((ev.text ?? "").trim());
    return;
  }
  if (ev.type === "eou" && !finishing && hadSpeech && (ev.p ?? 0) >= EOU_P) {
    lastActivity = Date.now();
    pendingEou = true;
    log(`eou p=${ev.p} at=${ev.at}`);
    armGrace(ctx);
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
  pendingEou = false;
  lastActivity = Date.now();
  try {
    await ensureBuilt(ctx);

    proc = spawn(BIN, { stdio: ["pipe", "pipe", "ignore"] });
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
      ["-hide_banner", "-loglevel", "error", ...FFMPEG_INPUT, "-ar", "16000", "-ac", "1", "-f", "f32le", "pipe:1"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    await new Promise((r) => setTimeout(r, 300));
    if (rec.exitCode !== null) throw new Error(`mic failed to open (device ${process.env.SPEAK_DEVICE ?? "default"})`);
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
  const describe = "Dictate: record from mic, auto-end on end-of-turn, send";
  pi.registerShortcut(Key.alt("v"), {
    description: describe,
    handler: (ctx) => void speak(ctx),
  });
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
