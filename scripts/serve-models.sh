#!/usr/bin/env bash
# Start the chat and embedding llama-servers on loopback (spec D1, NFR-1).
# Ctrl-C (or either server exiting) stops both.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LLAMA_SERVER="${LLAMA_SERVER:-$ROOT/vendor/bin/llama-server}"
MODELS_DIR="${MODELS_DIR:-$ROOT/models}"
CHAT_PORT="${CHAT_PORT:-8081}"
EMBED_PORT="${EMBED_PORT:-8082}"

CHAT_MODEL="$MODELS_DIR/Qwen3.5-4B-Q4_K_M.gguf"
EMBED_MODEL="$MODELS_DIR/Qwen3-Embedding-0.6B-Q8_0.gguf"

[[ -x "$LLAMA_SERVER" ]] || { echo "llama-server not found at $LLAMA_SERVER (run scripts/build_llama.sh)" >&2; exit 1; }
for m in "$CHAT_MODEL" "$EMBED_MODEL"; do
  [[ -f "$m" ]] || { echo "Model missing: $m (run scripts/download_models.sh)" >&2; exit 1; }
done

pids=()
cleanup() {
  trap - EXIT INT TERM
  kill "${pids[@]}" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Chat: Qwen3.5 thinks by default; --reasoning-budget 0 disables it server-side
# (the backend also sends enable_thinking=false per request).
"$LLAMA_SERVER" --host 127.0.0.1 --port "$CHAT_PORT" \
  -m "$CHAT_MODEL" -ngl 99 -c 8192 --jinja --reasoning-budget 0 &
pids+=($!)

# Embeddings: Qwen3-Embedding uses last-token pooling; batch >= context so a chunk fits in one ubatch.
"$LLAMA_SERVER" --host 127.0.0.1 --port "$EMBED_PORT" \
  -m "$EMBED_MODEL" -ngl 99 -c 2048 -b 2048 -ub 2048 --embedding --pooling last &
pids+=($!)

echo "chat:       http://127.0.0.1:$CHAT_PORT"
echo "embeddings: http://127.0.0.1:$EMBED_PORT"
wait -n
