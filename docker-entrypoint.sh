#!/usr/bin/env bash
# Download the models into the shared volume if any are missing, then exec the app.
set -euo pipefail
MODELS_DIR="${MODELS_DIR:-/models}"
if [[ ! -f "$MODELS_DIR/Qwen3.5-4B-Q4_K_M.gguf" || ! -f "$MODELS_DIR/Qwen3-Embedding-0.6B-Q8_0.gguf" ]]; then
  echo "Downloading models into $MODELS_DIR ..."
  echo y | MODELS_DIR="$MODELS_DIR" bash /src/scripts/download_models.sh
fi
exec "$@"
