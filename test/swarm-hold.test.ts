import {describe, expect, it} from 'vitest';
import {
  FLAP_MS,
  RECONNECT_BACKOFF_MS,
  createPeerHold,
} from '../src/network/swarm.js';

describe('createPeerHold', () => {
  it('holds reconnects after a connection that dies immediately', () => {
    const hold = createPeerHold();
    hold.connect('peer-a', 1_000);
    expect(hold.disconnect('peer-a', 1_000 + FLAP_MS - 1)).toBe(true);
    expect(hold.blocked('peer-a', 1_000 + FLAP_MS)).toBe(true);
    expect(
      hold.blocked('peer-a', 1_000 + FLAP_MS - 1 + RECONNECT_BACKOFF_MS),
    ).toBe(false);
  });

  it('lets a stable peer reconnect immediately', () => {
    const hold = createPeerHold();
    hold.connect('peer-b', 5_000);
    expect(hold.disconnect('peer-b', 5_000 + FLAP_MS)).toBe(false);
    expect(hold.blocked('peer-b', 5_000 + FLAP_MS + 1)).toBe(false);
  });
});
