/** Full-screen operator dashboard, drawn with ANSI escapes. */

import {formatEta, formatTip, type ProgressView} from './progress.js';

export interface TuiMetrics {
  readonly tipHeight: string | null;
  readonly verifiedHeight?: string | null;
  readonly backfillRatio: number;
  readonly indexed: number;
  readonly missing?: number;
  readonly peers: number;
  readonly mempool: number;
  readonly gossip: {
    blocks: number;
    txs: number;
    rejected: number;
    errors: number;
  };
  readonly events: readonly {at: number; text: string}[];
  readonly memory: {rss: number; heapUsed: number};
  readonly cpuPercent: number;
  readonly throughput?: number;
  readonly etaSeconds?: number | null;
  readonly synced?: boolean;
}

const ESC = '\u001b[';
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

const bar = (percent: number, width: number): string => {
  const filled = Math.max(
    0,
    Math.min(width, Math.round((percent / 100) * width)),
  );
  return `[${'#'.repeat(filled)}${'-'.repeat(width - filled)}]`;
};

const mb = (n: number): string => `${(n / 1_048_576).toFixed(1)} MB`;

/** Terminal columns occupied by one grapheme. Emoji are two columns wide. */
const graphemeWidth = (grapheme: string): number => {
  if (grapheme === '' || /^\p{M}+$/u.test(grapheme)) return 0;
  if (/\p{Extended_Pictographic}/u.test(grapheme)) return 2;
  const cp = grapheme.codePointAt(0) ?? 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  return 1;
};

export const displayWidth = (text: string): number => {
  let width = 0;
  for (const {segment} of graphemes.segment(text)) {
    width += graphemeWidth(segment);
  }
  return width;
};

const clip = (text: string, width: number): string => {
  const current = displayWidth(text);
  if (current === width) return text;
  if (current < width) return text + ' '.repeat(width - current);

  const ellipsis = '…';
  const budget = Math.max(0, width - displayWidth(ellipsis));
  let out = '';
  let used = 0;
  for (const {segment} of graphemes.segment(text)) {
    const next = graphemeWidth(segment);
    if (used + next > budget) break;
    out += segment;
    used += next;
  }
  out += ellipsis;
  used += displayWidth(ellipsis);
  return used < width ? out + ' '.repeat(width - used) : out;
};

export const renderTui = (
  metrics: TuiMetrics,
  size: {columns: number; rows: number},
  now = new Date(),
): string => {
  const width = Math.max(40, size.columns);
  const synced = metrics.synced === true || metrics.backfillRatio >= 100;
  const view: ProgressView = {
    tipHeight: metrics.tipHeight,
    percent: metrics.backfillRatio,
    throughput: metrics.throughput ?? 0,
    etaSeconds: metrics.etaSeconds ?? null,
    synced,
  };
  const lines: string[] = [];
  const state =
    metrics.tipHeight === null
      ? 'waiting'
      : synced
        ? '🟢 synced'
        : '⏳ syncing';
  lines.push(clip(`🌹 🌹 🌹 rose-node 🌹 🌹 🌹`, width));
  lines.push(clip(`${state}  ${now.toLocaleTimeString()}`, width));
  lines.push(clip(''.padEnd(width, '-'), width));
  const tip =
    metrics.tipHeight === null ? 'none' : formatTip(metrics.tipHeight);
  lines.push(clip(`tip        ${tip}`, width));
  const verified =
    metrics.verifiedHeight === null || metrics.verifiedHeight === undefined
      ? 'none'
      : formatTip(metrics.verifiedHeight);
  lines.push(clip(`verified   ${verified}`, width));
  lines.push(
    clip(
      `sync       ${Math.floor(metrics.backfillRatio)}%  ${bar(metrics.backfillRatio, Math.min(28, width - 16))}`,
      width,
    ),
  );
  const rate =
    (metrics.throughput ?? 0) > 0
      ? `${Math.round(metrics.throughput ?? 0)} blk/min`
      : '0 blk/min';
  lines.push(
    clip(`rate       ${rate}   eta ${formatEta(view.etaSeconds)}`, width),
  );
  lines.push(
    clip(
      `heights    ${metrics.indexed} complete   ${metrics.missing ?? 0} remaining`,
      width,
    ),
  );
  lines.push(clip(''.padEnd(width, '-'), width));
  lines.push(
    clip(
      `peers ${metrics.peers}   mempool ${metrics.mempool}   cpu ${metrics.cpuPercent.toFixed(1)}%`,
      width,
    ),
  );
  lines.push(
    clip(
      `gossip ${metrics.gossip.blocks} blocks  ${metrics.gossip.txs} txs  ${metrics.gossip.rejected} rejected  ${metrics.gossip.errors} errors`,
      width,
    ),
  );
  lines.push(
    clip(
      `memory rss ${mb(metrics.memory.rss)}   heap ${mb(metrics.memory.heapUsed)}`,
      width,
    ),
  );
  lines.push(clip(''.padEnd(width, '-'), width));
  lines.push(clip('recent', width));
  const eventBudget = Math.max(3, size.rows - lines.length - 2);
  const events =
    metrics.events.length > 0
      ? metrics.events.slice(0, eventBudget)
      : [{at: now.getTime(), text: 'waiting for gossip'}];
  for (const event of events) {
    const time = new Date(event.at).toLocaleTimeString();
    lines.push(clip(`${time}  ${event.text}`, width));
  }
  while (lines.length < size.rows - 1) lines.push(''.padEnd(width));
  lines.push(clip('q quit   refresh 1s', width));
  return lines.slice(0, size.rows).join('\n');
};

export const enterTui = (): void => {
  process.stdout.write(`${ESC}?1049h${ESC}?25l`);
};

export const leaveTui = (): void => {
  process.stdout.write(`${ESC}?25h${ESC}?1049l`);
};

export const drawTui = (frame: string): void => {
  process.stdout.write(`${ESC}H${ESC}2J${frame}`);
};
