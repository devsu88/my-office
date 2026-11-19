#!/usr/bin/env bash
# Download the GGUF models (spec FR-19) into $MODELS_DIR after showing sizes and asking to confirm.
# Sizes come from the Hugging Face API; each file is verified against them after download.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODELS_DIR="${MODELS_DIR:-$ROOT/models}"

# repo|file  (both Apache-2.0)
MODELS=(
  "unsloth/Qwen3.5-4B-GGUF|Qwen3.5-4B-Q4_K_M.gguf"
  "Qwen/Qwen3-Embedding-0.6B-GGUF|Qwen3-Embedding-0.6B-Q8_0.gguf"
)

remote_size() { # repo file -> bytes
  curl -fsS --max-time 30 "https://huggingface.co/api/models/$1/tree/main" |
    python3 -c 'import json,sys; f=sys.argv[1]; print(next(x["size"] for x in json.load(sys.stdin) if x["path"]==f))' "$2"
}

local_size() { stat -c %s "$1" 2>/dev/null || echo 0; }

gb() { LC_ALL=C awk -v b="$1" 'BEGIN { printf "%.2f", b / 1e9 }'; }

mkdir -p "$MODELS_DIR"
declare -A SIZE
total=0
todo=0
echo "Models directory: $MODELS_DIR"
for entry in "${MODELS[@]}"; do
  repo="${entry%%|*}"; file="${entry##*|}"
  SIZE[$file]="$(remote_size "$repo" "$file")"
  if [[ "$(local_size "$MODELS_DIR/$file")" == "${SIZE[$file]}" ]]; then
    printf '  %-36s %6s GB  (already present)\n' "$file" "$(gb "${SIZE[$file]}")"
  else
    printf '  %-36s %6s GB  (%s)\n' "$file" "$(gb "${SIZE[$file]}")" "$repo"
    total=$((total + SIZE[$file] - $(local_size "$MODELS_DIR/$file")))
    todo=$((todo + 1))
  fi
done

if [[ $todo -eq 0 ]]; then
  echo "All models present."
  exit 0
fi

free=$(($(df --output=avail -B1 "$MODELS_DIR" | tail -1)))
printf 'To download: %s GB — free disk: %s GB\n' "$(gb "$total")" "$(gb "$free")"
if (( free < total + 1000000000 )); then
  echo "Not enough disk space (keeping a 1 GB margin)." >&2
  exit 1
fi

read -r -p "Proceed with the download? [y/N] " answer
[[ "$answer" =~ ^[yYsS]$ ]] || { echo "Aborted."; exit 1; }

for entry in "${MODELS[@]}"; do
  repo="${entry%%|*}"; file="${entry##*|}"
  dest="$MODELS_DIR/$file"
  [[ "$(local_size "$dest")" == "${SIZE[$file]}" ]] && continue
  echo "Downloading $file ..."
  curl -fL --retry 3 --continue-at - -o "$dest" "https://huggingface.co/$repo/resolve/main/$file"
  if [[ "$(local_size "$dest")" != "${SIZE[$file]}" ]]; then
    echo "Size mismatch for $file: got $(local_size "$dest"), expected ${SIZE[$file]}" >&2
    exit 1
  fi
done
echo "Done."
