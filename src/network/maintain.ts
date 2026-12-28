/**
 * Reseed bootstrap when the swarm is empty.
 *
 * libp2p reconnects keep-alive peers and can walk the DHT while at least one
 * connection remains. With zero peers it cannot discover or redial anyone, so
 * the node has to dial the backbone again.
 */

import {log} from '../log.js';
import {resolveBootstrap} from './dnsaddr.js';
import {PEER_RESEED_INTERVAL_MS} from './protocol.js';
import {dialAddrs, type Swarm} from './swarm.js';

export interface PeerReseeder {
  stop(): void;
  tick(): Promise<void>;
}

export interface ReseedEmptyDeps {
  peerCount: () => number;
  redial: () => Promise<void>;
  subscribeDisconnect: (handler: () => void) => () => void;
}

export const reseedWhenEmpty = (
  deps: ReseedEmptyDeps,
  intervalMs = PEER_RESEED_INTERVAL_MS,
  minPeers = 1,
): PeerReseeder => {
  let stopped = false;
  let inflight: Promise<void> | undefined;

  const run = async (): Promise<void> => {
    if (stopped || deps.peerCount() >= minPeers) return;
    log.warn(
      deps.peerCount() === 0
        ? 'no connected peers, redialing bootstrap'
        : `only ${deps.peerCount()} connected peer(s), redialing bootstrap`,
    );
    await deps.redial();
  };

  const tick = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (inflight) return inflight;
    inflight = run()
      .catch(err => {
        log.debug(`bootstrap reseed failed: ${String(err)}`);
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };

  const unsubscribe = deps.subscribeDisconnect(() => {
    void tick();
  });
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  return {
    tick,
    stop: () => {
      stopped = true;
      clearInterval(timer);
      unsubscribe();
    },
  };
};

/** Keep dialing bootstrap until the swarm has at least this many peers. */
export const MIN_SWARM_PEERS = 4;

export const reseedSwarmWhenEmpty = (
  swarm: Swarm,
  bootstrap: readonly string[],
  intervalMs = PEER_RESEED_INTERVAL_MS,
): PeerReseeder =>
  reseedWhenEmpty(
    {
      peerCount: () => swarm.getConnections().length,
      redial: async () => {
        const addrs = await resolveBootstrap(bootstrap);
        const dialed = await dialAddrs(swarm, addrs);
        log.debug(
          `redialed ${dialed.length}/${addrs.length} bootstrap addr(s), ` +
            `peers=${swarm.getConnections().length}`,
        );
      },
      subscribeDisconnect: handler => {
        swarm.addEventListener('peer:disconnect', handler);
        return () => swarm.removeEventListener('peer:disconnect', handler);
      },
    },
    intervalMs,
    MIN_SWARM_PEERS,
  );
