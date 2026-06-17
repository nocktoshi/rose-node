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
- **Backfill** — walks parent links down from the tip, fetching ancestor blocks
  via EquiX-PoW'd `BlockByHeight` requests, so the node builds full history below
  where tip-following started.
- **Verification** — an offline chain-consistency check; full **block-id
  recompute** (`compute-digest`, incl. the STARK `hash-proof` transcript —
  byte-exact against real mainnet blocks); plus an optional cross-check of recent
  block-ids against the official node's public v2 gRPC `GetBlocks` oracle.
- **gRPC server** — serves the node's public v2 `NockchainBlockService.GetBlocks`
  from the index, byte-compatible with the real node's protobufs, over both
  standard gRPC (HTTP/2) and **grpc-web + CORS** for browser clients.

## Architecture (modular, Reth-style)

| Module          | Role                                                              |
| --------------- | ---------------------------------------------------------------- |
| `network/`      | libp2p QUIC swarm, Kademlia/Identify/Ping, req-res CBOR codec, PoW'd requests |
| `primitives/`   | `parsePage` / block ("page") types                               |
| `consensus/`    | `Validator` seam (`IndexValidator` now, kernel-backed later)      |
| `storage/`      | `StaticFiles` (immutable bodies) + `BlockStore` (LMDB index + mempool) |
| `pow/` + `equix-wasm/` | EquiX proof-of-work solver (Rust `equix` → WebAssembly)    |
| `grpc-server/`  | gRPC server (grpc-js) serving public v2 `NockchainBlockService` from the index |
| `node/`         | `TipFollower` ingest, `backfill`, `NodeBuilder`, `verifyChain` + `crossCheckGrpc` |
| `bin/`          | `rose-node` CLI (+ `backfill` / `verify` subcommands, `--grpc-port`) |

The req-res CBOR codec is validated byte-for-byte against nockchain's gen1/gen2
conformance vectors; `parsePage` and the ingest path are tested against a real
captured mainnet block.

## Run

Requires Node 24 (`.nvmrc`).

```sh
npm install
npm run build:wasm   # builds the EquiX PoW solver (needs the Rust toolchain;
                     # the prebuilt equix-wasm/pkg is committed, so optional)
npm run build
node dist/bin/rose-node.js          # connect to mainnet and index the tip
```

Environment:

- `ROSE_NODE_DATA` — data directory (default `./data`).
- `ROSE_NODE_RUN_SECS` — stop after N seconds (bounded runs / CI).
- `ROSE_NODE_BOOTSTRAP` — comma-separated multiaddrs to use instead of the
  dnsaddr backbone (handy when DNS is flaky or for private nets).
- `ROSE_NODE_STORE_PROOFS=1` — keep full block bodies including the STARK
  proof (~116 KB/block). Default strips the proof (~300 B/block, ~400× smaller),
  keeping the block-id intact — index-only, but no self-validation / re-serving.
- `ROSE_NODE_MAX_MEMPOOL` — cap on indexed transactions (FIFO eviction;
  default 50,000, `0` = unbounded).
- `ROSE_NODE_DEBUG=1` — verbose logging.

### Serve the gRPC block API

```sh
# standard gRPC (HTTP/2) — grpcurl, tonic, grpc-js, generated stubs
node dist/bin/rose-node.js --grpc-port 50051
# grpc-web (+ CORS) — browser clients (connect-web, grpc-web, …)
node dist/bin/rose-node.js --grpc-web-port 8080
# both, alongside tip-following
node dist/bin/rose-node.js --grpc-port 50051 --grpc-web-port 8080
```

Exposes the node's public v2 `NockchainBlockService`. `GetBlocks` is served
faithfully from the index (descending pages, hex-height page tokens,
`current_height` = tip, real block-ids). The other RPCs (`GetBlockDetails`,
`GetTransactionBlock`, `GetTransactionDetails`) return `UNIMPLEMENTED` — they
need page data (coinbase split, msg) or chain state (UTXOs) the index does not
hold. Env equivalents: `ROSE_NODE_GRPC_PORT`, `ROSE_NODE_GRPC_WEB_PORT`,
`ROSE_NODE_CORS_ORIGIN` (default `*`).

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

A fully-indexed node (genesis→tip, ~87k blocks) is **~100–150 MB** with the
default proof-stripping (measured ~300 B/block + ~0.7 KB/block LMDB index), vs
**~10 GB** with `ROSE_NODE_STORE_PROOFS=1` (~116 KB/block, needed only for a
validating or block-serving node). The mempool is bounded independently.

### Backfill

```sh
node dist/bin/rose-node.js backfill --max 100   # fetch 100 ancestors below the tip
node dist/bin/rose-node.js backfill --to 80000  # backfill down to height 80000
```

Backfill needs an existing tip (run the node first). It walks parent links
downward, requesting each ancestor with an EquiX proof-of-work, validates the
returned block-id against the expected parent (rejecting forks), and stores it
on the canonical chain without disturbing the tip. Resumable across runs.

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
- **proof-of-work** — the proof's `%puzzle` object commits to this block's
  `block-commitment` (a stolen proof fails) and `proof-to-pow(proof) ≤ target`
  (real work was expended).

This needs the proof, so run the node with `ROSE_NODE_STORE_PROOFS=1` (stripped
bodies are skipped). It does **not** run the STARK soundness check (`verify:nv`)
or the state transition — those need the Hoon kernel.

With `--grpc` (or `ROSE_NODE_GRPC`) it also fetches recent blocks from the
official node's public v2 `GetBlocks` and confirms our block-ids match
(requires a reachable grpc-web endpoint).

## Deferred (kernel-validation phase)

- **STARK PoW _validity_** — `verify --recompute` confirms a block's contents
  hash to its claimed id (integrity / `check-digest`, incl. `hash-proof`), but
  not that the proof actually satisfies the proof-of-work. Verifying the STARK
  itself needs the `nock-verifier`.
- **State transition (STF)** — applying transactions / tracking UTXO state needs
  the Hoon kernel; required for `GetBlockDetails` coinbase/balance RPCs.
- **`KernelValidator`** — the Hoon kernel compiled to WASM, poked for true
  PoW/STF validation, behind the existing `consensus/Validator` seam.
- **Batched/parallel backfill** — backfill currently fetches one block per
  PoW'd request; `BlockRangeWithTxs` batches + parallel peers would speed deep
  history sync.

## Upstream P2P parity notes

Three robustness fixes landed in the reference node's P2P state machine
(`nockchain` `crates/nockchain-libp2p-io/src/p2p_state.rs`). All target failure
modes specific to its architecture (an async Hoon kernel poked per message, and
a node that originates gossip/mining), which rose-node's index-only design does
not have — so there is **no code to port today**. They are recorded here so the
fixes get pulled in if rose-node ever grows the corresponding capability:

- **Elders-request cooldown** (dampen identical ancestor requests the kernel
  re-emits on every duplicate-block poke during a reorg). N/A: `backfill` is a
  sequential loop (one distinct height per awaited iteration) and rose-node
  ignores `HeardElders`. _Revisit if backfill becomes concurrent / retry-driven._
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
