---
name: pi-speak
description: Configure, tune, or troubleshoot pi-speak voice dictation (Alt+V / shortcut, quietMs auto-send, context biasing, prompt log, mic issues). Use when the user asks about voice prompting, dictation, or pi-speak.
---

# pi-speak — voice dictation

Dictate prompts into pi: on-device tinyasr ASR (INT4 Zipformer, ~32 MB), no LLM
cleanup call, sent as a message via `sendUserMessage`. Pipeline: ffmpeg (mic →
16 kHz f32le) piped into `tasr` (one-shot Rust binary) → JSON events → auto-send.

## User configuration — the safe surface

`~/.config/pi-speak/config.json`, read fresh on every dictation (edits apply on
the next dictation, no reload — except `key`):

```json
{ "quietMs": 2000, "device": "default", "context": "pi;vLLM;strata", "key": ["alt+v", "ctrl+space"] }
```

- `quietMs` — mic silence (audio seconds) that ends a recording; default 2500,
  clamped 300–15000. Raise if prompts get cut mid-thought; lower to send faster.
- `device` — ALSA mic name (`aplay -l` lists them).
- `context` — `";"`-separated vocabulary biasing; add the user's jargon here.
- `key` — activation shortcut(s), pi key syntax, string or array. Registered at
  extension load, so **needs `/reload`**. A bare Alt press cannot work (terminals
  send it as the ESC byte).
- `logPrompts` — default `true`; appends every dictation (text + measured silence)
  to `~/.local/share/pi-speak/prompts.jsonl`.
- `wakeOnSound` (default false) — no hotkey: an RMS
  monitor (`wakeDb` default −45, `wakeMs` default 250) triggers the ASR cycle on
  sustained sound; the last 1.5 s of audio are pre-fed so nothing is clipped. The
  shortcut pauses/resumes; the widget shows when the listener is armed.
**`/speak-mode`** (optional arg `voice` or `manual`, else toggle) or the
**ctrl+alt+v** shortcut switches between
  full-voice and manual modes mid-session and writes `wakeOnSound` back to the
  config, so the next session starts in the chosen mode — no /reload needed.
  Manual mode flashes the widget as confirmation; full-voice shows the armed
  "waiting for voice" line.

Env vars `SPEAK_QUIET_MS` / `SPEAK_DEVICE` / `SPEAK_CONTEXT` are fallbacks.

## How auto-send works (so you don't "fix" it wrong)

Recording ends when `audio position − newest word end ≥ quietMs` — measured in
audio time from tasr events, immune to decode lag. There is intentionally **no
probability gate**: the model's end-of-turn scores overlap between real final
pauses (0.74–0.79) and thinking pauses (0.54–0.76), so no threshold separates
them. Do not reintroduce an LLM cleanup step either — it was removed because it
wrecked the session's prompt cache and cost ~1.5 s per dictation.

## Troubleshooting

- Nothing sends: check `~/.cache/pi-speak.log` (eou p-values, auto-sends, and
  `mic failed to open` errors). Mic issues are almost always `device`.
- Shortcut doesn't fire: the terminal may eat it (Ctrl+Space often is); the
  config keeps all keys registered, try another.
- First dictation after install runs `setup.sh` (model download + cargo build,
  one-time, needs `ffmpeg` and `cargo` on PATH).
- Standalone test without pi:
  `ffmpeg -t 5 -f alsa -i default -ar 16000 -ac 1 -f f32le - | ./target/release/tasr`

## Vocabulary mining (with the user's approval)

Review `~/.local/share/pi-speak/prompts.jsonl` for words inconsistent with
their context (the "vllam"→"vLLM", "demon"→"daemon" class). Pre-extract with
`jq -r .text <file>` (or `select(.silenceMs > 2500)` for cut-off suspects).
Propose `context` additions — **ask before editing the config**; biasing wrong
words is worse than not biasing.

## Code changes

The installed package lives under `~/.pi/agent/git/…` and is reconciled from
`github.com/umutucak/pi-speak` on start and `/reload` — **editing the installed
clone is futile**. For code changes: clone the repo, work there, push. Config
changes need none of that.
