/**
 * Detect a stored proof without cueing the whole page.
 *
 * A heard-block jam is `[%heard-block page]`. The page `pow` field sits after
 * the optional version atom and the digest, so a prefix walk can see whether
 * `pow` is a cell without materializing the STARK artifact.
 */

type NounKind = 'atom' | 'cell';

class JamBits {
  cursor = 0;

  constructor(private readonly bytes: Uint8Array) {}

  private get length(): number {
    return this.bytes.length * 8;
  }

  nextBit(): boolean {
    if (this.cursor >= this.length) throw new Error('jam truncated');
    const i = this.cursor;
    this.cursor = i + 1;
    return ((this.bytes[i >> 3]! >> (i & 7)) & 1) === 1;
  }

  private getSize(): number {
    const start = this.cursor;
    let bitsize = -1;
    for (let i = start; i < this.length; i++) {
      if (((this.bytes[i >> 3]! >> (i & 7)) & 1) === 1) {
        bitsize = i - start;
        this.cursor = i + 1;
        break;
      }
    }
    if (bitsize < 0) {
      this.cursor = start;
      throw new Error('jam truncated');
    }
    if (bitsize === 0) return 0;
    let size = 0;
    for (let i = 0; i < bitsize - 1; i++) {
      if (this.nextBit()) size |= 1 << i;
    }
    return size + (1 << (bitsize - 1));
  }

  private readBits(n: number): bigint {
    let value = 0n;
    let got = 0;
    while (got < n) {
      const byteIdx = this.cursor >> 3;
      const bitIdx = this.cursor & 7;
      if (byteIdx >= this.bytes.length) throw new Error('jam truncated');
      const take = Math.min(8 - bitIdx, n - got);
      const chunk = (this.bytes[byteIdx]! >> bitIdx) & ((1 << take) - 1);
      value |= BigInt(chunk) << BigInt(got);
      this.cursor += take;
      got += take;
    }
    return value;
  }

  readAtom(): bigint {
    const size = this.getSize();
    if (size === 0) return 0n;
    return this.readBits(size);
  }

  readBackref(): bigint {
    const size = this.getSize();
    if (size === 0) return 0n;
    if (size > 64) throw new Error('jam backref too wide');
    return this.readBits(size);
  }
}

const peekKind = (
  bits: JamBits,
  seen: Map<bigint, NounKind>,
): {kind: NounKind; atom?: bigint} => {
  const start = BigInt(bits.cursor);
  if (!bits.nextBit()) {
    const atom = bits.readAtom();
    seen.set(start, 'atom');
    return {kind: 'atom', atom};
  }
  if (!bits.nextBit()) {
    seen.set(start, 'cell');
    return {kind: 'cell'};
  }
  const backref = bits.readBackref();
  const kind = seen.get(backref);
  if (!kind) throw new Error('jam backref missing');
  return {kind};
};

const skipNoun = (bits: JamBits, seen: Map<bigint, NounKind>): void => {
  const start = BigInt(bits.cursor);
  if (!bits.nextBit()) {
    bits.readAtom();
    seen.set(start, 'atom');
    return;
  }
  if (!bits.nextBit()) {
    seen.set(start, 'cell');
    skipNoun(bits, seen);
    skipNoun(bits, seen);
    return;
  }
  const backref = bits.readBackref();
  if (!seen.has(backref)) throw new Error('jam backref missing');
};

const enterCell = (bits: JamBits, seen: Map<bigint, NounKind>): boolean =>
  peekKind(bits, seen).kind === 'cell';

/** True when the jammed heard-block still carries a `pow` cell. */
export const jamBodyHasProof = (body: Uint8Array): boolean => {
  const bits = new JamBits(body);
  const seen = new Map<bigint, NounKind>();

  if (!enterCell(bits, seen)) return false;
  skipNoun(bits, seen); // %heard-block
  if (!enterCell(bits, seen)) return false;

  const headAt = bits.cursor;
  const first = peekKind(bits, seen);
  if (first.kind === 'atom' && first.atom === 1n) {
    if (!enterCell(bits, seen)) return false;
  } else {
    bits.cursor = headAt;
  }
  skipNoun(bits, seen); // digest
  if (!enterCell(bits, seen)) return false;
  return peekKind(bits, seen).kind === 'cell';
};
