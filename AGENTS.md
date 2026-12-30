# pi-speak — dictate prompts into pi

Alt+V (or `/speak`) → record mic → on-device tinyasr STT (auto-sends after a quiet
window) → **sent immediately** via `pi.sendUserMessage`. No LLM cleanup
step: the model's built-in full-context second pass provides punctuation,
casing and accuracy; config `context` biases vocabulary.

## Working rules

- Tasks and follow-ups are **GitHub issues, not this file**. When something is
  worth doing, open an issue (one per thing, short) — don't accumulate TODOs
  here. This file documents how the code works, not what is pending.

## Pipeline

```
ffmpeg (mic → 16 kHz f32le mono, piped — no temp file; ALSA "default", config "device" overrides)
  → tasr (Rust, src/tasr.rs, one-shot per dictation; tinyasr INT4 Zipformer, ~/.cache/tinyasr/en.tzf)
  → JSON lines on stdout: partial / eou / tick / final (all carry audio position t; word events carry end)
  → extension auto-sends when t - end ≥ config quietMs (true mic silence, audio seconds)
  → pi.sendUserMessage(text)   # if editor had text, it's prepended and both are sent
```

## Non-obvious facts (not derivable from the code)

1. **tinyasr's "cleanup" is in-model.** `Session::finish` runs a full-context
   beam=4 re-decode over the whole recording — punctuation/casing come from it.
   Never add an LLM cleanup call: it was removed deliberately because it
   wrecked the session's prompt/KV cache and cost 1.5 s per dictation.
   Context biasing (`Session::set_context_phrases`, config "context",
   ";"-separated) is the vocabulary lever ("vllam"→"vLLM" class).

2. **Auto-send is a quiet window in AUDIO time, not a score gate.** The extension sends when
   `t - end ≥ quietMs` (default 2500): the audio position minus the newest word's end, both
   carried by every tasr event; `tick` events (every 0.5 s of streamed audio) keep the check
   alive during silence. This measures true mic silence — decode-lag partials after speech
   stops cannot inflate it (the earlier event-time version felt like 3–4 s despite 2.5 s
   config for exactly that reason). The EOU head is logged (`~/.cache/pi-speak.log`) but NOT
   used as a gate: measured on Umut's voice, its probabilities overlap — real finals
   0.74–0.79, thinking pauses 0.54–0.76 — so no threshold is reliable. Umut explicitly
   prefers reliability over speed; with honest measurement the window can be short AND
   reliable. Any registered shortcut (config `key`) force-sends immediately.

3. **One-shot, no daemon — deliberately.** The old whisper daemon existed
   because whisper's load was ~0.7 s. tinyasr loads in ~0.16 s, so per-dictation
   spawn is cheaper than daemon lifecycle code. Don't re-add a daemon without a
   measured reason.

4. **Beam stays 4.** beam=1 (greedy) drops mid-sentence capitalization. 4
   threads saturate the 5700X3D (7–8× realtime streaming); more threads don't
   help. Model pack: `en-ru-uk.tzf` (31.9 MiB) — the benchmark's English row.
   peak RSS ~85 MB.

5. **Mic:** ffmpeg input is ALSA `default` on Linux; config `device` overrides (env SPEAK_DEVICE is a fallback).
   ffmpeg is SIGKILLed on end; PCM is piped straight into tasr's stdin, so
   there is no temp file to finalize or clean.

6. **`pi.sendUserMessage`** is the send path (ExtensionAPI). **It throws while
   the agent is streaming unless you pass `deliverAs`** — we always pass
   `{ deliverAs: "steer" }`: ignored when idle, steers mid-run when busy.

6. **Prompt log feeds vocabulary mining.** Every finished dictation is appended to
   `~/.local/share/pi-speak/prompts.jsonl` (`ts`, `text`, `silenceMs`; config
   `logPrompts: false` disables). It exists so an LLM review can mine likely
   misrecognitions into `context` biasing candidates — the review is manual/approved,
   never auto-applied. Local only; never ship it anywhere.

6b. **wakeOnSound is a trigger gate, not always-on ASR.** A persistent ffmpeg captures
   the mic; the extension computes RMS per chunk and only spawns tasr after `wakeMs`
   (default 250) of sound above `wakeDb` (default −45). The last 1.5 s of audio live in
   a ring buffer and are pre-fed into tasr at cycle start, so the wake trigger doesn't
   clip the first word. tasr runs only while someone speaks; the mic streams levels
   otherwise. Pause = mic torn down entirely. Never replace the ring-buffer prefeed
   with "start recording on trigger" — that clips the first syllable.

7. **Models live outside the repo**: `~/.cache/tinyasr/{en.tzf,silero_vad.onnx}`
   (git must not carry 30+ MB blobs). `setup.sh` downloads + builds; the
   extension self-heals by running it when `target/release/tasr` is missing.

## Testing without pi

```bash
cargo build --release
# record 5 s of mic and transcribe (JSON events on stdout):
ffmpeg -hide_banner -loglevel error -t 5 -f alsa -i default -ar 16000 -ac 1 -f f32le - | ./target/release/tasr
# or feed a file:
ffmpeg -i clip.mp3 -ar 16000 -ac 1 -f f32le - | ./target/release/tasr
```

`stt.py` (whisper, kept for file transcription) needs its own venv: `uv sync`,
then `.venv/bin/python stt.py <file.raw>` — see its docstring. It is not part
of the dictation path anymore.
