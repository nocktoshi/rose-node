#!/usr/bin/env bash
# Regenerates the browser protobuf JS from proto/. Requires protoc and
# protoc-gen-js on PATH (`npm install -g protoc-gen-js`).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/src/proto"
mkdir -p "$out"
protoc \
  --proto_path="$root/proto" \
  --js_out=import_style=commonjs,binary:"$out" \
  "$root/proto/nockchain/common/v1/primitives.proto" \
  "$root/proto/nockchain/common/v1/pagination.proto" \
  "$root/proto/nockchain/common/v1/blockchain.proto" \
  "$root/proto/nockchain/common/v2/blockchain.proto" \
  "$root/proto/nockchain/public/v2/nockchain.proto"
echo "wrote generated protobuf JS under $out"
