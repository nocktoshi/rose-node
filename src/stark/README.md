# Native STARK verifier (`verify:nv`) — port from the Hoon kernel

This module replicates Nockchain's STARK proof verifier **natively in TypeScript**,
so a rose-node can check block PoW *validity* (not just integrity) without
wrapping and trusting the Hoon kernel in WASM. It is the proof-soundness half of
client diversity; the state-transition function (STF) is the other half.

> Status: **bedrock landed.** The cubic extension field (`field.ts`) is complete
> and tested (algebraic laws, Fermat in GF(p³), `fmul`≡`fmulNaive`). The rest is
> scoped below. The Fiat-Shamir transcript sponge already exists and is
> byte-exact against mainnet (`src/consensus/hash-proof.ts`).

## What the Hoon does

`nock-verifier.hoon` (`verify:nv`) → `verify:verifier` in
`hoon/common/stark/verifier.hoon` (~920 lines). It is a **Triton-VM / Neptune
-lineage STARK** over the **Goldilocks field** (`p = 2^64 − 2^32 + 1`) with:

- a **degree-3 extension field** `felt` = `GF(p)[x]/(x³ − x + 1)`
  (`ztd/two.hoon`),
- **tip5** hashing for the Merkle trees and the Fiat-Shamir transcript
  (`ztd/three.hoon`, already ported as `hash-proof`),
- a multi-table **AIR** for the Nock VM (`softed-constraints`, a build-injected
  `/#` artifact of compiled multivariate constraint polynomials), and
- **FRI** as the low-degree test.

The proof is a `proof-stream` of typed objects pulled in a fixed order; pulling
also drives Fiat-Shamir (each object is absorbed into the tip5 sponge, and
challenges are squeezed out). The algorithm of `verify-inner`:

1. **Setup.** Pull `%puzzle`; run `puzzle-nock` (a Nock evaluation) to get the
   computation `[subject formula]`. Compute the sorted table names and their
   base/ext/mega-ext widths; pull `%heights` (per-table trace lengths).
2. **Commit (3 trace roots + composition root).**
   - pull base-table Merkle root (`%m-root`); squeeze round-1 challenges
     (`a, b, c, α`, count `num-chals-rd1`);
   - pull extension-table root; squeeze round-2 challenges (`β, z, …`);
   - pull mega-extension root; squeeze the composition weights;
   - pull the composition-piece Merkle root (`%comp-m`, with a piece count).
3. **DEEP point.** Squeeze a random `felt` `deep-challenge`, rejecting any point
   that lands in the evaluation domain `H` or the FRI domain `D`.
   - pull trace evaluations at the DEEP point (`%evals`, length `2·total-cols`);
   - pull composition-piece evaluations (`%evals`, length = piece count);
   - **constraint check:** `eval-composition-poly(...)` evaluates the AIR
     (boundary / row / transition / terminal constraints) at the trace
     evaluations, challenges and weights, and must equal
     `Σ_i deep^i · comp_piece_i` (the decomposition). This is the AIR soundness
     core.
   - squeeze the DEEP-composition weights; pull the DEEP Merkle root.
4. **FRI.** `verify:fri` runs the low-degree test on the DEEP-composition
   codeword: `num-rounds` folding rounds, `num-spot-checks` queries, coset
   openings, a final small polynomial degree check. Returns the queried
   `fri-indices`, the Merkle data to verify, the `deep-cosets` map and a
   pass/fail.
5. **Open + DEEP consistency.** At each FRI index, pull the four `%m-pathbf`
   leaf openings (base / ext / mega-ext / comp), verify their tip5 Merkle paths
   against the committed roots (`verify-merk-proofs`), reassemble the per-table
   trace row, then **evaluate the DEEP polynomial** from those openings and check
   it equals the deep codeword value taken from the FRI cosets. This binds FRI
   to the actually-committed trace/composition polynomials.

If every check passes the proof is sound. PoW validity then follows from the
already-ported `pow.ts` (puzzle binding + `proof-to-pow ≤ target`) **plus** this
soundness check.

## Components & port status

| Layer | Hoon source | rose-node | status |
| --- | --- | --- | --- |
| Goldilocks base field (`belt`) | `ztd/one.hoon`, rose-ts | `@nockchain/rose-ts/internal` | ✅ reused |
| Cubic extension field (`felt`) | `ztd/two.hoon` | `field.ts` | ✅ done + tested |
| Polynomials (`bpoly`/`fpoly`) | `ztd/one.hoon`, `ztd/two.hoon` | `poly.ts` | ⬜ |
| tip5 sponge / Fiat-Shamir transcript | `ztd/three.hoon` | `consensus/hash-proof.ts` | ✅ (sponge); ⬜ RNG squeeze |
| Proof-stream reader (`pull`, typed objects) | `ztd/four.hoon`, `proof-stream` | `proof-stream.ts` | ⬜ |
| tip5 Merkle path verify | `merkle.hoon` | `merkle.ts` | ⬜ |
| FRI low-degree test | `stark/fri` (`verify:fri`) | `fri.ts` | ⬜ |
| AIR constraint eval (`eval-composition-poly`) + `softed-constraints` | `stark/verifier.hoon`, `/# softed-constraints`, table verifiers `v0-v1/`, `v2/` | `air/` | ⬜ (largest) |
| `puzzle-nock` (Nock interpreter) | `zeke` | `nock.ts` | ⬜ |
| `verify:nv` orchestration + DEEP consistency | `stark/verifier.hoon` | `verify.ts` | ⬜ |

## Phased plan

1. **Field + polynomials (bedrock).** `field.ts` (done) → `poly.ts`: `bpoly`
   (over belt) and `fpoly` (over felt) with degree, add/scale/mul, `bpmod`,
   `bpegcd`, Horner eval and `bpeval-lift`, coset/NTT eval helpers. Unit-tested
   against algebraic laws and small hand vectors.
2. **Transcript + Merkle.** Extend `hash-proof` into a `proof-stream` (`pull`
   typed objects while absorbing) and a Fiat-Shamir RNG (`belts`/`felts`/`$:felt`
   with rejection sampling). Port `verify-merk-proofs` / `index-to-axis`. Both
   testable in isolation against captured proof objects.
3. **FRI.** `verify:fri` with the `calc`-derived parameters (domain length,
   `num-rounds`, `num-spot-checks`, `folding-deg`). Testable on the real #86880
   proof's FRI section once steps 1–2 land.
4. **AIR (the hard part).** Extract the `softed-constraints` artifact from the
   kernel build (it is a jammed noun injected by `/#`), define multivariate-poly
   evaluation over felt, and port `eval-composition-poly` + the table-specific
   constraint/count maps (`v0-v1/` and `v2/`). Port `puzzle-nock` (a Nock
   interpreter) for the puzzle subject/formula. This is most of the remaining
   work and is Nock-VM-specific.
5. **Assemble + wire.** Implement `verify-inner`, run it end-to-end against the
   real #86880 proof (must return `%.y`), then expose it behind
   `consensus/Validator` (replacing the "needs the kernel" note) and in
   `rose-node verify --recompute`.

## Why native (not WASM-wrapped kernel)

Wrapping the kernel means trusting a 10s-of-MB opaque blob and shipping a Nock
interpreter + jets anyway. A native verifier is auditable, debuggable, and is
the actual point of client diversity: an independent implementation that can
*disagree* with the reference node when the reference node is wrong. The cost is
real (the AIR port especially), hence the phased plan — but every phase is
independently testable against real mainnet proof data.
