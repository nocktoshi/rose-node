# Nockchain gRPC Explorer

Source for [docs.nockchain.net](https://docs.nockchain.net). The site talks to the public RPC server at [https://rpc.nockchain.net](https://rpc.nockchain.net).

## Develop

```sh
cd website
npm install
npm run dev
```

Open `http://localhost:5173`. `/wallet`, `/blocks`, `/metrics`, and `/rpc` are client-side routes. The Vite server proxies grpc-web to `https://rpc.nockchain.net` so local browsers are not blocked by CORS. The deployed site at `docs.nockchain.net` calls the RPC host directly.

## Build

```sh
cd website
npm install
npm run build
```

The static output is `website/dist`. Cloudflare Pages should publish that directory and keep `public/_redirects` so deep links such as `/wallet` resolve.

## RPC

The public gRPC endpoint is `rpc.nockchain.net:443` (TLS, reflection enabled). Browser clients use grpc-web at `https://rpc.nockchain.net`.

```sh
grpcurl rpc.nockchain.net:443 list

grpcurl -d '{"page":{"client_page_items_limit":10}}' \
  rpc.nockchain.net:443 nockchain.public.v2.NockchainBlockService/GetBlocks
```

Copy-paste examples for the wallet, block, and metrics RPCs are on `/rpc`.

## Protobuf

Hand-written `.proto` files live in `website/proto`. Generated browser JS lives in `website/src/proto`. To regenerate:

```sh
npm install -g protoc-gen-js
npm run generate:proto
```
