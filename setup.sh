#!/usr/bin/env bash
# One-time setup: model pack + VAD into ~/.cache/tinyasr, then build the tasr binary.
set -euo pipefail
cd "$(dirname "$0")"
CACHE="${HOME}/.cache/tinyasr"
mkdir -p "$CACHE"
[ -f "$CACHE/en.tzf" ] || {
  echo "downloading English ASR pack (~32 MiB)..."
  curl -fL -o "$CACHE/en.tzf.gz" "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/en-ru-uk.tzf.gz"
  gunzip -f "$CACHE/en.tzf.gz"
}
[ -f "$CACHE/silero_vad.onnx" ] || {
  echo "downloading Silero VAD..."
  curl -fL -o "$CACHE/silero_vad.onnx.gz" "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/silero_vad.onnx.gz"
  gunzip -f "$CACHE/silero_vad.onnx.gz"
}
[ -x target/release/tasr ] || cargo build --release
echo "pi-speak ready."
