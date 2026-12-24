/** Read live node metrics and print operator status. */

import {formatProgress} from './progress.js';
import {
  drawTui,
  enterTui,
  leaveTui,
  renderTui,
  type TuiMetrics,
} from './tui.js';

export interface StatusOptions {
  readonly port: number;
  readonly host?: string;
  readonly watch?: boolean;
  readonly tui?: boolean;
}

const metricsUrl = (options: StatusOptions): string =>
  `http://${options.host ?? '127.0.0.1'}:${options.port}/api/metrics`;

export const fetchMetrics = async (
  options: StatusOptions,
): Promise<TuiMetrics> => {
  const response = await fetch(metricsUrl(options));
  if (!response.ok) {
    throw new Error(`dashboard returned ${response.status}`);
  }
  return (await response.json()) as TuiMetrics;
};

const lineOf = (metrics: TuiMetrics): string =>
  formatProgress({
    tipHeight: metrics.tipHeight,
    percent: metrics.backfillRatio,
    throughput: metrics.throughput ?? 0,
    etaSeconds: metrics.etaSeconds ?? null,
    synced: metrics.synced === true || metrics.backfillRatio >= 100,
  });

const sleep = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms));

export const runStatus = async (options: StatusOptions): Promise<number> => {
  if (options.tui && !process.stdout.isTTY) {
    console.error(
      'status --tui needs a terminal; use rose-node status or --watch',
    );
    return 1;
  }

  const read = async (): Promise<TuiMetrics> => {
    try {
      return await fetchMetrics(options);
    } catch {
      throw new Error('rose-node is not running');
    }
  };

  if (!options.watch && !options.tui) {
    try {
      const metrics = await read();
      console.log(lineOf(metrics));
      return 0;
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  let stopped = false;
  const stop = (): void => {
    stopped = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  if (options.tui) {
    enterTui();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('data', chunk => {
        const text = chunk.toString();
        if (text === 'q' || text === '\u0003') stop();
      });
    }
  }

  try {
    while (!stopped) {
      try {
        const metrics = await read();
        if (options.tui) {
          drawTui(
            renderTui(metrics, {
              columns: process.stdout.columns ?? 80,
              rows: process.stdout.rows ?? 24,
            }),
          );
        } else {
          process.stdout.write(`\r${lineOf(metrics).padEnd(80)}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (options.tui) {
          drawTui(message);
        } else {
          console.error(message);
          return 1;
        }
      }
      await sleep(1000);
    }
  } finally {
    if (options.tui) {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      leaveTui();
    } else if (options.watch) {
      process.stdout.write('\n');
    }
  }
  return 0;
};
