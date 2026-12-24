/**
 * Recursive `/dnsaddr/...` resolver.
 *
 * libp2p `/dnsaddr/<host>` entries are resolved by looking up the TXT records
 * at `_dnsaddr.<host>` and following `dnsaddr=` values, which may themselves be
 * further `/dnsaddr/...` indirections, until concrete transport multiaddrs
 * remain. The mainnet backbone mixes those names with direct
 * `/ip4/.../udp/.../quic-v1` addresses.
 */

import {promises as dns} from 'node:dns';
import {log} from '../log.js';

const DNSADDR_PREFIX = '/dnsaddr/';

/**
 * Resolve a multiaddr string to concrete (non-dnsaddr) multiaddr strings.
 * Non-dnsaddr inputs are returned unchanged. Failed lookups resolve to `[]`.
 */
export const resolveDnsaddr = async (
  addr: string,
  depth = 8,
): Promise<string[]> => {
  if (!addr.startsWith(DNSADDR_PREFIX)) return [addr];
  if (depth <= 0) return [];

  const host = addr.slice(DNSADDR_PREFIX.length).split('/')[0];
  if (!host) return [];

  let records: string[][];
  try {
    records = await dns.resolveTxt(`_dnsaddr.${host}`);
  } catch (err) {
    log.debug(`dnsaddr lookup failed ${host}: ${String(err)}`);
    return [];
  }

  const resolved: string[] = [];
  for (const chunks of records) {
    const value = chunks.join('');
    const match = /^dnsaddr=(.+)$/.exec(value);
    if (!match?.[1]) continue;
    resolved.push(...(await resolveDnsaddr(match[1], depth - 1)));
  }
  return resolved;
};

const delay = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

/**
 * Resolve many bootstrap entries, de-duplicated, preserving discovery order.
 * Retries when everything fails to resolve, to ride out transient DNS blips
 * (the `_dnsaddr` TXT lookups are occasionally rate-limited).
 */
export const resolveBootstrap = async (
  addrs: readonly string[],
  attempts = 3,
): Promise<string[]> => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const out = new Set<string>();
    for (const addr of addrs) {
      for (const resolved of await resolveDnsaddr(addr)) out.add(resolved);
    }
    if (out.size > 0) {
      log.debug(
        `bootstrap resolved ${out.size} addr(s) on attempt ${attempt + 1}`,
      );
      return [...out];
    }
    log.debug(`bootstrap resolve attempt ${attempt + 1} returned no addrs`);
    if (attempt < attempts - 1) await delay(500 * (attempt + 1));
  }
  return [];
};
