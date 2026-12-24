/**
 * Append-only static files for immutable block bodies (Reth "static files").
 *
 * Block bodies (raw jammed page nouns) are bulk, immutable, and content-
 * addressed by their block-id via the LMDB locator index — exactly the data
 * Reth keeps out of its mutable KV store. Each segment file `blocks-NNNNN.dat`
 * holds a sequence of `[u32 LE length][body bytes]` records; a {@link
 * BodyLocator} ({segment, offset, length}) addresses one record. Writes are
 * fsync'd so that the body is durable before the index transaction that
 * references it commits (body-first, index-second crash consistency).
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import {join} from 'node:path';

export interface BodyLocator {
  readonly segment: number;
  readonly offset: number;
  readonly length: number;
}

const SEGMENT_RE = /^blocks-(\d+)\.dat$/;
const DEFAULT_MAX_SEGMENT_BYTES = 256 * 1024 * 1024;
const PREFIX_BYTES = 4;

export class StaticFiles {
  private fd: number | null = null;
  private segment = 0;
  private offset = 0;

  constructor(
    private readonly dir: string,
    private readonly maxSegmentBytes: number = DEFAULT_MAX_SEGMENT_BYTES,
  ) {}

  private segmentPath(segment: number): string {
    return join(this.dir, `blocks-${String(segment).padStart(5, '0')}.dat`);
  }

  private ensureFd(segment: number): number {
    const path = this.segmentPath(segment);
    if (!existsSync(path)) writeFileSync(path, new Uint8Array());
    return openSync(path, 'r+');
  }

  open(): void {
    mkdirSync(this.dir, {recursive: true});
    const segments = readdirSync(this.dir)
      .map(f => SEGMENT_RE.exec(f)?.[1])
      .filter((s): s is string => s !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
    this.segment = segments.at(-1) ?? 0;
    const path = this.segmentPath(this.segment);
    this.offset = existsSync(path) ? statSync(path).size : 0;
    this.fd = this.ensureFd(this.segment);
  }

  /**
   * Append many bodies and fsync once. Locators are valid after return.
   * A crash mid-write can truncate the segment; callers commit the index
   * only after this returns.
   */
  appendMany(bodies: readonly Uint8Array[]): BodyLocator[] {
    const locators: BodyLocator[] = [];
    for (const body of bodies) locators.push(this.appendUnsynced(body));
    if (this.fd !== null && locators.length > 0) fsyncSync(this.fd);
    return locators;
  }

  /** Append a body, returning its locator. Durable on return (fsync'd). */
  append(body: Uint8Array): BodyLocator {
    const locator = this.appendUnsynced(body);
    if (this.fd !== null) fsyncSync(this.fd);
    return locator;
  }

  private appendUnsynced(body: Uint8Array): BodyLocator {
    if (this.fd === null) throw new Error('StaticFiles not open');
    if (
      this.offset > 0 &&
      this.offset + PREFIX_BYTES + body.length > this.maxSegmentBytes
    ) {
      fsyncSync(this.fd);
      closeSync(this.fd);
      this.segment += 1;
      this.offset = 0;
      this.fd = this.ensureFd(this.segment);
    }
    const record = new Uint8Array(PREFIX_BYTES + body.length);
    new DataView(record.buffer).setUint32(0, body.length, true);
    record.set(body, PREFIX_BYTES);

    const locator: BodyLocator = {
      segment: this.segment,
      offset: this.offset,
      length: body.length,
    };
    writeSync(this.fd, record, 0, record.length, this.offset);
    this.offset += record.length;
    return locator;
  }

  /** Read a body by locator. */
  read(locator: BodyLocator): Uint8Array {
    const useOpenFd = locator.segment === this.segment && this.fd !== null;
    const fd = useOpenFd
      ? this.fd!
      : openSync(this.segmentPath(locator.segment), 'r');
    try {
      const prefix = new Uint8Array(PREFIX_BYTES);
      readSync(fd, prefix, 0, PREFIX_BYTES, locator.offset);
      const length = new DataView(prefix.buffer).getUint32(0, true);
      if (length !== locator.length) {
        throw new Error(
          `static-file length mismatch at seg ${locator.segment}:${locator.offset}`,
        );
      }
      const body = new Uint8Array(length);
      readSync(fd, body, 0, length, locator.offset + PREFIX_BYTES);
      return body;
    } finally {
      if (!useOpenFd) closeSync(fd);
    }
  }

  close(): void {
    if (this.fd !== null) {
      fsyncSync(this.fd);
      closeSync(this.fd);
      this.fd = null;
    }
  }
}
