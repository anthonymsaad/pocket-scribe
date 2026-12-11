#!/bin/sh
# Downloads the pinned runtime libraries from the npm registry into
# vendor/transformers/ and refuses to continue unless every file matches
# the recorded SHA-256 checksum.
set -eu
cd "$(dirname "$0")"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
(cd "$TMP" && npm pack --silent @huggingface/transformers@4.3.2 onnxruntime-web@1.31.0-dev.20260914-8d85527a0 >/dev/null)
mkdir -p "$TMP/t" "$TMP/o"
tar xzf "$TMP"/huggingface-transformers-*.tgz -C "$TMP/t"
tar xzf "$TMP"/onnxruntime-web-*.tgz -C "$TMP/o"
cp "$TMP/t/package/dist/transformers.min.js" vendor/transformers/
for f in ort-wasm-simd-threaded.asyncify.mjs ort-wasm-simd-threaded.asyncify.wasm ort-wasm-simd-threaded.mjs ort-wasm-simd-threaded.wasm; do
  cp "$TMP/o/package/dist/$f" vendor/transformers/
done
(cd vendor/transformers && shasum -a 256 -c SHA256SUMS)
