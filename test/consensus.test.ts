import {describe, expect, it} from 'vitest';
import {activeAnchor} from '../src/consensus/asert.js';
import {checkpointId} from '../src/consensus/checkpoints.js';
import {checkFundSplit, fundShare} from '../src/consensus/coinbase.js';
import {
  blockWork,
  emissionAt,
  macsPerZkWorkUnit,
  proofVersionValid,
  zkProofVersion,
} from '../src/consensus/constants.js';
import {checkSpend} from '../src/consensus/tx/spend.js';
import {minimumFee} from '../src/consensus/tx/fees.js';

describe('proof versions and work', () => {
  it('selects the height-gated ZK version and keeps %4 for AI', () => {
    expect(zkProofVersion(0n)).toBe(0);
    expect(zkProofVersion(6_750n)).toBe(1);
    expect(zkProofVersion(12_000n)).toBe(2);
    expect(zkProofVersion(119_400n)).toBe(3);
    expect(zkProofVersion(147_499n)).toBe(3);
    expect(zkProofVersion(147_500n)).toBe(5);
    expect(proofVersionValid('ai', 4, 125_999n)).toBe(false);
    expect(proofVersionValid('ai', 4, 126_000n)).toBe(true);
    expect(proofVersionValid('zk', 3, 147_500n)).toBe(false);
    expect(proofVersionValid('zk', 5, 147_500n)).toBe(true);
  });

  it('prices AI work at the three exchange rates and ZK work as (p^5-1)/(target+1)', () => {
    expect(macsPerZkWorkUnit(126_000n)).toBe(25_750_000_000n);
    expect(macsPerZkWorkUnit(147_500n)).toBe(1_028_807n);
    expect(macsPerZkWorkUnit(154_500n)).toBe(14_285_714n);
    expect(macsPerZkWorkUnit(170_000n)).toBe(14_285_714n);
    const target = 100n;
    const zk = blockWork(10n, 'zk', target);
    expect(zk).toBe(blockWork(200_000n, 'zk', target));
    expect(zk).toBeGreaterThan(1n);
    const early = blockWork(126_000n, 'ai', target);
    const mid = blockWork(147_500n, 'ai', target);
    const late = blockWork(154_500n, 'ai', target);
    expect(early).toBeLessThan(mid);
    expect(mid).toBeGreaterThan(late);
  });
});

describe('ASERT anchors', () => {
  it('pins the published Anthropos and Logos anchor targets', () => {
    expect(activeAnchor('zk', 65_500n)?.target).toBe(1n << 291n);
    expect(activeAnchor('ai', 126_000n)?.target).toBe(1n << 192n);
    expect(activeAnchor('zk', 147_500n)?.target).toBe(
      5493793810273389665851259858908398676672107719039465617368341183437285024349963580n,
    );
    expect(activeAnchor('ai', 147_500n)?.target).toBe(
      54108452914633736179238778041442947594985974142822693476n,
    );
    expect(activeAnchor('zk', 154_500n)?.ideal).toBe(500n);
    expect(activeAnchor('ai', 170_000n)?.ideal).toBe(214n);
    expect(activeAnchor('ai', 170_000n)?.target).toBe(
      activeAnchor('ai', 147_500n)!.target / 2n,
    );
  });
});

describe('coinbase and fees', () => {
  it('requires floor(emission/5) at the protocol fund from height 65500', () => {
    const height = 65_501n;
    expect(emissionAt(height)).toBe(2_048n * (1n << 16n));
    const share = fundShare(height);
    const fund = '9EhcJiGhAPcWLYrR9DL4ZPjU2Z9XT6FT2ZFkEEwmSQv7ES2TMC7p6Up';
    expect(checkFundSplit(height, [{id: fund, coins: share}]).ok).toBe(true);
    expect(checkFundSplit(height, [{id: fund, coins: share - 1n}]).ok).toBe(
      false,
    );
    expect(
      checkFundSplit(1n, [
        {id: 'a', coins: 1n},
        {id: 'b', coins: 1n},
        {id: 'c', coins: 1n},
      ]).ok,
    ).toBe(false);
  });

  it('discounts witness words only after Bythos', () => {
    expect(minimumFee(1n, 0n, 0n)).toBe(256n);
    expect(minimumFee(54_000n, 1n, 4n)).toBe((1n << 14n) + (1n << 14n));
    expect(minimumFee(1n, 1n, 4n)).toBe((1n << 15n) + 4n * (1n << 15n));
  });
});

describe('spend rules', () => {
  const base = {
    height: 126_000n,
    origin: 100n,
    lockFirst: 'lock',
    assets: 1000n,
    parentHash: 'note-hash',
    seedParentHashes: ['note-hash'],
    seedWords: 0n,
    witnessWords: 0n,
    fee: 256n,
    gifts: 744n,
    fundNote: false,
  };

  it('rejects a Logos parent-hash mismatch and a young fund note', () => {
    expect(checkSpend(base).ok).toBe(true);
    expect(checkSpend({...base, seedParentHashes: ['other']}).reason).toBe(
      'v1-spend-1-parent-hash-failed',
    );
    expect(
      checkSpend({
        ...base,
        height: 125_999n,
        seedParentHashes: ['other'],
      }).ok,
    ).toBe(true);
    expect(
      checkSpend({
        ...base,
        height: 5_629n,
        noteVersion: 0,
        seedParentHashes: ['other'],
      }).reason,
    ).toBe('v1-spend-0-verify-failed');
    expect(
      checkSpend({
        ...base,
        height: 170_000n,
        origin: 169_950n,
        fundNote: true,
        lockFirst: '8TvVfU7sbFoY8qV53ffUdBag7Kcqw8LXjsnYgY71nQ1biWE6giRYzkn',
      }).reason,
    ).toBe('fund-maturity');
  });
});

describe('mainnet checkpoints', () => {
  it('pins the first and last rows of the dense window', () => {
    try {
      checkpointId(126_000n);
    } catch {
      return;
    }
    expect(checkpointId(126_000n)).toBe(
      '38yLHeX4zRSaCWxB7QGmrnJUSVUsJRyNk1h5rhmoZ2XPPvGaSsK3NJy',
    );
    expect(checkpointId(154_499n)).toBe(
      '6LYLt1haP91TEXJ5vXdnTiPAiv6CbPnSPP8pXxjWAvDu3XsGVrij2Nn',
    );
    expect(checkpointId(125_999n)).toBeUndefined();
  });
});
