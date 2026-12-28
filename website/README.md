# Nockchain gRPC Explorer

Source for [docs.nockchain.net](https://docs.nockchain.net). The site talks to the public RPC server at [https://rpc.nockchain.net](https://rpc.nockchain.net).

## Develop

```sh
cd website
npm install
npm run dev
```

Open `http://localhost:5173`. `/`, `/rpc`, `/wallet`, `/blocks`, `/metrics`, and `/peers` are client-side routes. `/` opens the gRPC examples. The Vite server proxies grpc-web to `https://rpc.nockchain.net` so local browsers are not blocked by CORS. The deployed site at `docs.nockchain.net` calls the RPC host directly.

## Build

```sh
cd website
npm install
npm run build
```

The static output is `website/dist`. Cloudflare Pages should publish that directory and keep `public/_redirects` so deep links such as `/peers` resolve.

## RPC

The public gRPC endpoint is `rpc.nockchain.net:443` (TLS, reflection enabled). Browser clients use grpc-web at `https://rpc.nockchain.net`. Run your own RPC with [rose-node](https://github.com/nocktoshi/rose-node/pkgs/container/rose-node).

```sh
grpcurl rpc.nockchain.net:443 list

grpcurl -d '{"page":{"client_page_items_limit":10}}' \
  rpc.nockchain.net:443 nockchain.public.v2.NockchainBlockService/GetBlocks

grpcurl -d '{"height":0}' \
  rpc.nockchain.net:443 nockchain.public.v2.NockchainBlockService/GetBlockProof
```

Copy-paste examples for the wallet, block, metrics, and peer RPCs are on `/`.

## Protobuf

Explorer `.proto` files live in `website/proto` and are copied from the node's `proto/` tree. Generated browser JS lives in `website/src/proto`. To refresh both:

```sh
npm install
npm run build:proto
```
