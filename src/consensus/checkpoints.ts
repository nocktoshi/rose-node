/**
 * Mainnet canonical block ids for heights 126,000 through 154,499.
 * Generated from nockchain `hoon/dat/legacy-ai-checkpoint-chunks`.
 */

import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const START = 126_000;
const END = 154_499;

let table: Map<number, string> | undefined;

const load = (): Map<number, string> => {
  if (table) return table;
  const here = dirname(fileURLToPath(import.meta.url));
  const text = readFileSync(
    join(here, '../../assets/legacy-ai-checkpoints.txt'),
    'utf8',
  );
  const map = new Map<number, string>();
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    const space = line.indexOf(' ');
    map.set(Number(line.slice(0, space)), line.slice(space + 1));
  }
  table = map;
  return map;
};

export const checkpointHeight = (height: bigint): boolean =>
  height >= BigInt(START) && height <= BigInt(END);

/** Expected block id, or undefined when this height is outside the dense window. */
export const checkpointId = (height: bigint): string | undefined => {
  if (!checkpointHeight(height)) return undefined;
  return load().get(Number(height));
};

export const checkpointsEnabled = (): boolean =>
  process.env.ROSE_NODE_SKIP_CHECKPOINTS !== '1';
