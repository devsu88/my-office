#!/usr/bin/env bash
# Build llama-server from source with CUDA (spec D3).
# Output: vendor/bin/llama-server (static llama/ggml, dynamic CUDA runtime).
# Build intermediates are deleted afterwards to save disk.
set -euo pipefail

LLAMA_TAG="${LLAMA_TAG:-v1.0.0}"
CUDA_ARCH="${CUDA_ARCH:-75}" # RTX 2070 = Turing, compute capability 7.5

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/vendor/llama.cpp"
BIN_DIR="$ROOT/vendor/bin"

command -v nvcc >/dev/null || { echo "nvcc not found: install the CUDA toolkit or add it to PATH" >&2; exit 1; }
command -v uvx >/dev/null || { echo "uvx not found: install uv" >&2; exit 1; }

# No embedded web UI: my-office has its own frontend, and with a shallow clone llama.cpp
# would fetch the unpinned "latest" UI from Hugging Face, which fails validation.
# The system cmake on Ubuntu 20.04 is 3.16; ggml-cuda needs >= 3.18, so use the PyPI wheel.
CMAKE=(uvx --from "cmake>=3.18" cmake)

if [[ ! -d "$SRC/.git" ]]; then
  git clone --depth 1 --branch "$LLAMA_TAG" https://github.com/ggml-org/llama.cpp "$SRC"
else
  echo "Reusing existing checkout at $SRC (delete it to re-clone)"
fi

"${CMAKE[@]}" -S "$SRC" -B "$SRC/build" \
  -DCMAKE_BUILD_TYPE=Release \
  -DGGML_CUDA=ON \
  -DCMAKE_CUDA_ARCHITECTURES="$CUDA_ARCH" \
  -DBUILD_SHARED_LIBS=OFF \
  -DLLAMA_OPENSSL=OFF \
  -DLLAMA_USE_PREBUILT_UI=OFF \
  -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=OFF

"${CMAKE[@]}" --build "$SRC/build" --config Release --target llama-server -j "$(nproc)"

mkdir -p "$BIN_DIR"
cp "$SRC/build/bin/llama-server" "$BIN_DIR/llama-server"
rm -rf "$SRC/build"

"$BIN_DIR/llama-server" --version
echo "Built: $BIN_DIR/llama-server (llama.cpp $LLAMA_TAG, CUDA arch $CUDA_ARCH)"
