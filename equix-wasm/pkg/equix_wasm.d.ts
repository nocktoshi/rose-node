/* tslint:disable */
/* eslint-disable */

/**
 * Solve an EquiX challenge. Returns the 16-byte solution for the first
 * solution found, or `null` if this challenge has none (caller bumps the
 * nonce and retries).
 */
export function solve(challenge: Uint8Array | number[]): Uint8Array | undefined;

/**
 * Verify a 16-byte EquiX solution against a challenge.
 */
export function verify(challenge: Uint8Array | number[], solution: Uint8Array | number[]): boolean;
