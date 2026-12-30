# pi-speak — dictate prompts into pi

Alt+V (or `/speak`) → record mic → on-device tinyasr STT (auto-ends on
end-of-turn) → **sent immediately** via `pi.sendUserMessage`. No LLM cleanup
step: the model's built-in full-context second pass provides punctuation,
casing and accuracy; `SPEAK_CONTEXT` biases vocabulary.

## Working rules

- Tasks and follow-ups are **GitHub issues, not this file**. When something is
  worth doing, open an issue (one per thing, short) — don't accumulate TODOs
  here. This file documents how the code works, not what is pending.

## Pipeline

```
ffmpeg (mic → 16 kHz f32le mono, piped — no temp file; ALSA "default", SPEAK_DEVICE overrides)
  → tasr (Rust, src/tasr.rs, one-shot per dictation; tinyasr INT4 Zipformer, ~/.cache/tinyasr/en.tzf)
  → JSON lines on stdout: partial / eou / final
  → extension auto-ends after SPEAK_QUIET_MS (2500) of total silence
  → pi.sendUserMessage(text)   # if editor had text, it's prepended and both are sent
```

## Non-obvious facts (not derivable from the code)

1. **tinyasr's "cleanup" is in-model.** `Session::finish` runs a full-context
   beam=4 re-decode over the whole recording — punctuation/casing come from it.
   Never add an LLM cleanup call: it was removed deliberately because it
   wrecked the session's prompt/KV cache and cost 1.5 s per dictation.
   Context biasing (`Session::set_context_phrases`, env `SPEAK_CONTEXT`,
   ";"-separated) is the vocabulary lever ("vllam"→"vLLM" class).

2. **Auto-send is a quiet window, not a score gate.** The extension sends after
   `SPEAK_QUIET_MS` (default 2500) of total silence once speech was heard; every
   tasr event re-arms the window (tail partials drain after speech stops, so the
   real feel is ~3–4 s). The model's EOU head is logged
   (`~/.cache/pi-speak.log`) but NOT used as a gate: measured on Umut's voice,
   its probabilities overlap — real finals 0.74–0.79, thinking pauses 0.54–0.76 —
   so no threshold is reliable. Umut explicitly prefers reliability over speed.
   Alt+V force-sends immediately.

3. **One-shot, no daemon — deliberately.** The old whisper daemon existed
   because whisper's load was ~0.7 s. tinyasr loads in ~0.16 s, so per-dictation
   spawn is cheaper than daemon lifecycle code. Don't re-add a daemon without a
   measured reason.

4. **Beam stays 4.** beam=1 (greedy) drops mid-sentence capitalization. 4
   threads saturate the 5700X3D (7–8× realtime streaming); more threads don't
   help. Model pack: `en-ru-uk.tzf` (31.9 MiB) — the benchmark's English row.
   peak RSS ~85 MB.

5. **Mic:** ffmpeg input is ALSA `default` on Linux; `SPEAK_DEVICE` overrides.
   ffmpeg is SIGKILLed on end; PCM is piped straight into tasr's stdin, so
   there is no temp file to finalize or clean.

6. **`pi.sendUserMessage`** is the send path (ExtensionAPI). **It throws while
   the agent is streaming unless you pass `deliverAs`** — we always pass
   `{ deliverAs: "steer" }`: ignored when idle, steers mid-run when busy.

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
