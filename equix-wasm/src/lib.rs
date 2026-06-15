//! WASM wrapper around the `equix` proof-of-work crate.
//!
//! Nockchain's active request-response messages (`Request` / `BatchRequest`)
//! carry an EquiX proof-of-work solution over a challenge derived from the
//! nonce, peer ids, and message. Producing one requires a full EquiX *solver*
//! (HashX + Equihash(60,3)), which we run here compiled to WebAssembly so the
//! otherwise pure-TypeScript node can issue PoW'd backfill requests.
//!
//! The HashX JIT is unavailable on wasm32, so we force the interpreter runtime.

use equix::{EquiXBuilder, RuntimeOption};
use wasm_bindgen::prelude::*;

fn builder() -> EquiXBuilder {
    let mut b = EquiXBuilder::new();
    b.runtime(RuntimeOption::InterpretOnly);
    b
}

/// Solve an EquiX challenge. Returns the 16-byte solution for the first
/// solution found, or `null` if this challenge has none (caller bumps the
/// nonce and retries).
#[wasm_bindgen]
pub fn solve(challenge: &[u8]) -> Option<Vec<u8>> {
    match builder().solve(challenge) {
        Ok(solutions) => solutions.first().map(|s| s.to_bytes().to_vec()),
        Err(_) => None,
    }
}

/// Verify a 16-byte EquiX solution against a challenge.
#[wasm_bindgen]
pub fn verify(challenge: &[u8], solution: &[u8]) -> bool {
    let Ok(bytes) = <[u8; 16]>::try_from(solution) else {
        return false;
    };
    builder().verify_bytes(challenge, &bytes).is_ok()
}
