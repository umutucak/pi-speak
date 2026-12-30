# pi-speak

Dictate your prompts to `pi` instead of typing them.

Press **Alt+V** (or `/speak`) and talk. Transcription is fully on-device
([tinyasr](https://github.com/dkaraush/tinyasr), INT4 Zipformer, ~32 MB), and the
recording **ends itself**: once you've spoken, ~2.5 s of silence sends the
message — a few seconds after you stop talking, always. Live text appears below
the editor while you speak.

- **Alt+V** again — stop and send immediately (skip the end-of-turn wait)
- **ESC** — cancel

```
you:  "alt+v ... can you check why the build is failing on the ci pipeline? (pause)"
pi:   (sees) "Can you check why the build is failing on the CI pipeline?"
```

Punctuation, capitalization and casing come from the model's built-in
full-context second pass — **no LLM cleanup call**, so it never touches your
session's prompt cache. To bias recognition toward your vocabulary (`vLLM`,
project names, jargon), set `context` in the config file
(`~/.config/pi-speak/config.json`) to a `";"`-separated list:

```json
{ "context": "pi;vLLM;sherpa;nemochonk;strata" }
```

## Setup

Requires [ffmpeg](https://ffmpeg.org/download.html) and a Rust toolchain
(`cargo`).

```bash
pi install ~/path/to/pi-speak   # local path — pi loads it in place, no copy
./setup.sh                      # model (~32 MB) + VAD into ~/.cache/tinyasr, builds the tasr binary
```

(Without `setup.sh`, the first dictation runs it for you.)

Point `"device"` in the config at your mic if it isn't the system default — an ALSA name
on Linux (`aplay -l` lists them). All settings live in
`~/.config/pi-speak/config.json` — read on every dictation, so edits apply on
the next Alt+V without a reload:

```json
{ "quietMs": 2500, "device": "default", "context": "pi;vLLM;strata", "key": "alt+v" }
```

- `quietMs` — true mic silence (audio seconds) that ends the recording (default `2500`; raise it if it
cuts you off while thinking, lower it if sending feels slow; clamped 300–15000)
- `device` — ALSA mic name (`aplay -l` lists them)
- `context` — `";"`-separated vocabulary biasing
- `key` — activation shortcut(s) in pi's key syntax (default `"alt+v"`): one
string or an array, e.g. `["alt+v", "ctrl+space"]`. **Needs a `/reload` to
change** — unlike the others, shortcuts are registered once at extension load.
Note: a plain Alt keypress cannot be a trigger — terminals send it as the ESC
byte, so it is indistinguishable from Escape.

Env vars `SPEAK_QUIET_MS` / `SPEAK_DEVICE` / `SPEAK_CONTEXT` work as fallbacks.

Works on Linux; untested on macOS (add an avfoundation branch to `FFMPEG_INPUT`
in `extensions/speak.ts`).

## How it works

`ffmpeg` (mic → 16 kHz f32le) piped into `tasr` (Rust, this repo — one-shot per
dictation, ~0.16 s model load) → JSON events on stdout (live partials,
end-of-turn scores, final text) → `pi.sendUserMessage`. The "cleanup" is the
model's own full-context second pass over the finished recording, plus context
biasing from the config `context`. No external services, no Python.

`stt.py` is the older whisper-based transcriber, kept as a standalone tool for
file transcription (see `AGENTS.md`).
