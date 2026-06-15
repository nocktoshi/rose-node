/** Minimal timestamped, leveled console logger. */

import {styleText} from 'node:util';

const stamp = (): string => styleText('dim', new Date().toISOString());

const debugEnabled =
  process.env.DEBUG === '1' || process.env.ROSE_NODE_DEBUG === '1';

export const log = {
  debug: (msg: string, ...args: unknown[]): void => {
    if (debugEnabled) {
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
