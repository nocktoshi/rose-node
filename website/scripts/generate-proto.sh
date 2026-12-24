#!/usr/bin/env bash
# Syncs explorer protos from the node and regenerates browser JS.
# Requires protoc and the website's protoc-gen-js (`npm install`).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
node_proto="$(cd "$root/.." && pwd)/proto"
out="$root/src/proto"
export PATH="$root/node_modules/.bin:$PATH"

for file in \
  nockchain/common/v1/primitives.proto \
  nockchain/common/v1/pagination.proto \
  nockchain/common/v1/blockchain.proto \
  nockchain/common/v2/blockchain.proto \
  nockchain/public/v2/nockchain.proto
do
  mkdir -p "$root/proto/$(dirname "$file")"
  cp "$node_proto/$file" "$root/proto/$file"
done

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
