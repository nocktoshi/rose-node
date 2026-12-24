/** Minimal timestamped, leveled console logger. */

import {styleText} from 'node:util';

const stamp = (): string => styleText('dim', new Date().toISOString());

/** Debug lines print only when `ROSE_NODE_DEBUG=1`. */
export const debugEnabled = (): boolean => process.env.ROSE_NODE_DEBUG === '1';

export const shortId = (id: string, n = 8): string => `…${id.slice(-n)}`;

export const log = {
  debug: (msg: string, ...args: unknown[]): void => {
    if (debugEnabled()) {
      console.error(`${stamp()} ${styleText('gray', 'DEBUG')} ${msg}`, ...args);
    }
  },
  info: (msg: string, ...args: unknown[]): void => {
    console.error(`${stamp()} ${styleText('green', 'INFO ')} ${msg}`, ...args);
  },
  warn: (msg: string, ...args: unknown[]): void => {
    console.error(`${stamp()} ${styleText('yellow', 'WARN ')} ${msg}`, ...args);
  },
  error: (msg: string, ...args: unknown[]): void => {
    console.error(`${stamp()} ${styleText('red', 'ERROR')} ${msg}`, ...args);
  },
};
