<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <img src="assets/logo.svg" alt="rose-node" width="640">
</picture>

# @nockchain/rose-node

A **Reth-style, index-only Nockchain node** in TypeScript, built on
[`@nockchain/rose-ts`](../rose-ts). It connects to the live Nockchain P2P
network, parses block ("page") nouns, and indexes the heaviest chain into a
purpose-built block store (append-only static files + an embedded LMDB index).

It is an **indexer**, not a validator: the Nockchain state-transition function
and the STARK proof-of-work verifier live in the Hoon kernel and cannot be
re-implemented in TypeScript. rose-node trusts the network's PoW and indexes
what it gossips, leaving a clean `Validator` seam to drop in a kernel-backed
validator (compiled to WASM) later.

## Status

Verified live against mainnet:

- **P2P** — QUIC transport interoperates with rust-libp2p; Kademlia
  (`/nockchain-1-kad`) peer discovery, Identify, and Ping all negotiate.
- **Ingest** — receives `%heard-block` / `%heard-tx` gossip over
  `/nockchain-{1,2}-req-res`, decodes the CBOR frame, and parses the v1 page
  (height, parent, accumulated-work, tx-ids, coinbase, …).
- **Storage** — persists block bodies + a consensus index; follows the
  heaviest chain by accumulated work and resumes from the stored tip on
  restart.
- **Mempool** — indexes heard transactions (tx-id → raw tx) as they gossip.
- **Sync** — keeps a complete prefix from block 0, fetches forward toward the
  heard tip, and follows gossip only after that prefix has caught up.
- **Verification** — an offline chain-consistency check; full **block-id
  recompute** (`compute-digest`, incl. the STARK `hash-proof` transcript —
  byte-exact against real mainnet blocks); plus an optional cross-check of recent
  block-ids against the official node's public v2 gRPC `GetBlocks` oracle.
- **gRPC server** — serves the node's public v2 `NockchainBlockService`
  (`GetBlocks`, `GetBlockDetails`, `GetTransactionBlock`,
  `GetTransactionDetails`) from the index, byte-compatible with the real
  node's protobufs, over both standard gRPC (HTTP/2) and **grpc-web + CORS**
  for browser clients.

## Architecture (modular, Reth-style)

| Module          | Role                                                              |
| --------------- | ---------------------------------------------------------------- |
| `network/`      | libp2p QUIC swarm, Kademlia/Identify/Ping, req-res CBOR codec, PoW'd requests |
| `primitives/`   | `parsePage` / block ("page") types                               |
| `consensus/`    | `Validator` seam (`IndexValidator` now, kernel-backed later)      |
| `storage/`      | `StaticFiles` (immutable bodies) + `BlockStore` (LMDB index + mempool) |
| `pow/` + `equix-wasm/` | EquiX proof-of-work solver (Rust `equix` → WebAssembly)    |
| `grpc-server/`  | gRPC server (grpc-js) serving public v2 `NockchainBlockService` from the index |
| `node/`         | `TipFollower` ingest, `sync`, `NodeBuilder`, `verifyChain` + `crossCheckGrpc` |
| `bin/`          | `rose-node` CLI (`start` / `stop` / `status` / `verify`) |

The req-res CBOR codec is validated byte-for-byte against nockchain's gen1/gen2
conformance vectors; `parsePage` and the ingest path are tested against a real
captured mainnet block.

## Install

One command installs Docker if needed, pulls the published image, and leaves the node running. The index is stored in `/var/lib/rose-node` and survives restarts and updates.

```bash
curl -fsSL https://raw.githubusercontent.com/nocktoshi/rose-node/main/install.sh | sudo sh
```

A fresh index syncs from block 0 and then follows the tip. A later image keeps `/var/lib/rose-node` and resumes from the complete prefix in that store. If anything is stored above a hole, that suffix is dropped and sync continues from the prefix. After install, use the host commands:

```sh
rose-node start
rose-node status
rose-node status --watch
rose-node status --tui
rose-node stop
rose-node update
```

The dashboard is `http://127.0.0.1:8787` and gRPC is `127.0.0.1:50051`. `grpcurl -plaintext localhost:50051 list` uses server reflection. `ROSE_NODE_DASHBOARD_PORT`, `ROSE_NODE_GRPC_PORT`, and `ROSE_NODE_BIND` change those addresses. `ROSE_NODE_DATA` changes the index directory. `ROSE_NODE_IMAGE` selects a different image than `ghcr.io/nocktoshi/rose-node:latest`. `rose-node update` pulls that image and recreates the container; `/var/lib/rose-node` is kept.

The public explorer at [docs.nockchain.net](https://docs.nockchain.net) lives in [`website/`](website/). It calls the public RPC server at [https://rpc.nockchain.net](https://rpc.nockchain.net).

## Run

Requires Node 26 LTS (`.nvmrc`, currently 26.15.1).

```sh
npm install
npm run build:wasm   # builds the EquiX PoW solver (needs the Rust toolchain;
                     # the prebuilt equix-wasm/pkg is committed, so optional)
npm run build
node dist/bin/rose-node.js start    # connect to mainnet and sync from block 0
node dist/bin/rose-node.js status   # show sync progress
```

Environment:

- `ROSE_NODE_DATA` — data directory (default `./data`).
- `ROSE_NODE_RUN_SECS` — stop after N seconds (bounded runs / CI).
- `ROSE_NODE_BOOTSTRAP` — comma-separated multiaddrs to use instead of the
  default backbone (handy when DNS is flaky or for private nets).
- `ROSE_NODE_STORE_PROOFS=1` — keep full block bodies including the STARK
  proof (~116 KB/block). Default strips the proof (~300 B/block, ~400× smaller),
  keeping the block-id intact — index-only, but no self-validation / re-serving.
- `ROSE_NODE_MAX_MEMPOOL` — cap on indexed transactions (FIFO eviction;
  default 50,000, `0` = unbounded).
- `ROSE_NODE_DEBUG=1` — verbose debug logs (peers, gossip, sync fetches, PoW).
  Off by default for a local process: `ROSE_NODE_DEBUG=1 node dist/bin/rose-node.js start`.
  The Docker image currently defaults this to `1` while the node is in
  development. View them with `sudo docker logs -f rose-node`. Set
  `ROSE_NODE_DEBUG=0` to disable. Recreate the container after changing the
  env; an already-created container keeps the env from its first `docker run`.
- `ROSE_NODE_DASHBOARD_PORT` — status page (default `8787`, `0` disables).
  Open `http://127.0.0.1:8787` for tip height, backfill progress, gossip, memory, and CPU.
- `ROSE_NODE_DASHBOARD_HOST` — dashboard listen address (default `127.0.0.1`).
  The container image sets this to `0.0.0.0` so the published port can reach it.

### Serve the gRPC block API

```sh
# standard gRPC (HTTP/2) — grpcurl, tonic, grpc-js, generated stubs
node dist/bin/rose-node.js start --grpc-port 50051
# grpc-web (+ CORS) — browser clients (connect-web, grpc-web, …)
node dist/bin/rose-node.js start --grpc-web-port 8080
# both, alongside tip-following
node dist/bin/rose-node.js start --grpc-port 50051 --grpc-web-port 8080
```

Exposes the public v1 and v2 APIs (`NockchainService`, `NockchainBlockService`,
`NockchainMetricsService`) from LMDB and this process. `GetBlocks` is served
from the index (descending pages, hex-height page tokens, `current_height` =
tip, real block-ids). `GetBlockDetails` adds the decoded coinbase split and
page message. `GetTransactionBlock` and `GetTransactionDetails` read the
transaction index. `WalletGetBalance` reads notes by lock first-name. A
single-sig pubkey hash (the address nockscan shows) is resolved to that
first-name. Notes come from transactions fetched for blocks this node has
stored.
`WalletSendTransaction` (v2) checks those notes, keeps the tx, and gossips it.
`TransactionAccepted` is true when the tx is in the mempool or a stored block.
Metrics and peer stats are this process's counters. Set
`ROSE_NODE_PRIVATE_GRPC_PORT` to also serve `Peek`, `Poke`, `WatchEffects`, and
`Ping` on `127.0.0.1`. Peek answers `tip`, `page:<height>`, and
`balance:<lock>`; other paths return an error. If
`ROSE_NODE_PRIVATE_GRPC_TOKEN` is set, private calls must send it as
`authorization`. Env equivalents: `ROSE_NODE_GRPC_PORT`,
`ROSE_NODE_GRPC_WEB_PORT`, `ROSE_NODE_CORS_ORIGIN` (default `*`).
`ROSE_NODE_SKIP_CHECKPOINTS=1` turns off the mainnet block-id pins for heights
126,000–154,499.

A browser client points at the grpc-web port:

```ts
import {createPromiseClient} from '@connectrpc/connect';
import {createGrpcWebTransport} from '@connectrpc/connect-web';
// NockchainBlockService generated from the public v2 proto
const client = createPromiseClient(
  NockchainBlockService,
  createGrpcWebTransport({baseUrl: 'http://localhost:8080'}),
);
const {blocks} = await client.getBlocks({page: {clientPageItemsLimit: 50}});
```

### Storage footprint

At height 202,505 (2026-12-18) a proof-stripped full index is about **0.5–0.7 GB**.
Stripped bodies are still ~300 B/block and the header index about 0.7 KB/block,
together roughly 200 MB for the chain. The note set is the rest. Nockscan reports
173,794 unspent notes at that height, about **50–120 MB** live. Keeping each
block's undo delta keeps every note ever created, on the order of 500,000 notes,
**200–400 MB** including the live copy, and that archive grows by about 1 MB a
day. The transaction index is a thin record per transaction and is small beside
the notes.

`ROSE_NODE_STORE_PROOFS=1` keeps the proof (~116 KB/block), about **23 GB** at
this height, and is only needed for a validating or block-serving node. The
mempool is bounded independently.

### Verify

```sh
node dist/bin/rose-node.js verify                    # offline chain-consistency
node dist/bin/rose-node.js verify --recompute 50     # + recompute block-ids (compute-digest)
node dist/bin/rose-node.js verify --grpc <endpoint>  # + gRPC oracle cross-check
```

`verify` walks the indexed chain checking parent linkage, height succession,
monotonic accumulated work, canonical alignment, and that each stored body
round-trips to its block-id.

`--recompute [N]` performs the node's `check-digest` **and** the cheap part of
`check-pow`:

- **block-id** — recompute each block's tip5 `compute-digest` from scratch (the
  commitment **plus the full STARK `hash-proof`** transcript) and assert it
  equals the block's claimed id.
- **proof-of-work** — for ZK proofs the `%puzzle` object commits to this
  block's `block-commitment` and `proof-to-pow` meets the target. `%3` and
  `%5` use their domain-separated digests. `%ai-pow` blocks are identified
  and their block id is checked; the jackpot itself is not.

This needs the proof, so run the node with `ROSE_NODE_STORE_PROOFS=1` (stripped
bodies are skipped). It does **not** run the STARK soundness check (`verify:nv`)
or the AI-PoW recursive-certificate jet.

With `--grpc` (or `ROSE_NODE_GRPC`) it also fetches recent blocks from the
official node's public v2 `GetBlocks` and confirms our block-ids match
(requires a reachable grpc-web endpoint).

## Deferred (kernel-validation phase)

- **STARK PoW validity** — `verify --recompute` checks the versioned block id
  and the cheap ZK target. It does not run `verify:nv`, and it does not run
  the AI-PoW certificate jet.
- **`KernelValidator`** — the Hoon kernel compiled to WASM, behind the existing
  `consensus/Validator` seam, for the proof checks above.

## Upstream P2P parity notes

Three robustness fixes landed in the reference node's P2P state machine
(`nockchain` `crates/nockchain-libp2p-io/src/p2p_state.rs`). All target failure
modes specific to its architecture (an async Hoon kernel poked per message, and
a node that originates gossip/mining), which rose-node's index-only design does
not have — so there is **no code to port today**. They are recorded here so the
fixes get pulled in if rose-node ever grows the corresponding capability:

- **Elders-request cooldown** (dampen identical ancestor requests the kernel
  re-emits on every duplicate-block poke during a reorg). N/A: rose-node
  ignores `HeardElders` and requests missing ranges directly.
- **Processing-claim TTL** (expire leaked in-flight block/tx claims that wedged
  livenet 2026-06-06 / -06-11). N/A: `TipFollower.handleGossip` is synchronous
  (parse→validate→persist in one call); dedup is the store's `acceptBlock` /
  `putTx`, with no in-flight claim set to leak. _Revisit if ingest becomes
  async/queued._
- **Suppress outgoing gossip while catching up** (a node behind tip must not
  originate gossip). N/A: rose-node never originates gossip — it indexes inbound
  gossip without forwarding, does not mine or submit txs, and answers inbound P2P
  `Request`s with `Ack{acked:false}` (blocks are served over gRPC, which already
  reports `current_height` so clients can judge staleness). _Revisit if rose-node
  ever re-gossips or serves blocks over P2P._
