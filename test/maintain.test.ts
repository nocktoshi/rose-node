import {describe, expect, it, vi} from 'vitest';
import {reseedWhenEmpty} from '../src/network/maintain.js';

describe('reseedWhenEmpty', () => {
  it('redials when no peers are connected', async () => {
    let peers = 0;
    const redial = vi.fn(async () => {
      peers = 1;
    });
    const reseeder = reseedWhenEmpty(
      {
        peerCount: () => peers,
        redial,
        subscribeDisconnect: () => () => {},
      },
      60_000,
    );

    await reseeder.tick();
    expect(redial).toHaveBeenCalledTimes(1);
    reseeder.stop();
  });

  it('leaves reconnects to libp2p while the peer floor is met', async () => {
    const redial = vi.fn(async () => {});
    const reseeder = reseedWhenEmpty(
      {
        peerCount: () => 8,
        redial,
        subscribeDisconnect: () => () => {},
      },
      60_000,
      8,
    );

    await reseeder.tick();
    expect(redial).not.toHaveBeenCalled();
    reseeder.stop();
  });

  it('redials bootstrap while fewer peers than the floor are connected', async () => {
    const redial = vi.fn(async () => {});
    const reseeder = reseedWhenEmpty(
      {
        peerCount: () => 1,
        redial,
        subscribeDisconnect: () => () => {},
      },
      60_000,
      8,
    );

    await reseeder.tick();
    expect(redial).toHaveBeenCalledTimes(1);
    reseeder.stop();
  });

  it('redials after a disconnect empties the swarm', async () => {
    let peers = 1;
    let onDisconnect: (() => void) | undefined;
    const redial = vi.fn(async () => {
      peers = 1;
    });
    const reseeder = reseedWhenEmpty(
      {
        peerCount: () => peers,
        redial,
        subscribeDisconnect: handler => {
          onDisconnect = handler;
          return () => {
            onDisconnect = undefined;
          };
        },
      },
      60_000,
    );

    await reseeder.tick();
    expect(redial).not.toHaveBeenCalled();

    peers = 0;
    onDisconnect?.();
    await reseeder.tick();
    expect(redial).toHaveBeenCalledTimes(1);
    reseeder.stop();
  });
});
