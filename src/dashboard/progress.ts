/** One-line operator progress for logs, `status`, and the TUI. */

export interface ProgressView {
  readonly tipHeight: bigint | number | string | null;
  readonly percent: number;
  readonly throughput: number;
  readonly etaSeconds: number | null;
  readonly synced: boolean;
}

const withCommas = (value: bigint | number | string): string => {
  const raw = typeof value === 'string' ? value : value.toString();
  const negative = raw.startsWith('-');
  const digits = negative ? raw.slice(1) : raw;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return negative ? `-${grouped}` : grouped;
};

export const formatEta = (seconds: number | null): string => {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
    return 'calculating';
  }
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) return `${whole}s`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) {
    const rem = whole % 60;
    return rem === 0 ? `${minutes}m` : `${minutes}m ${rem}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return remMin === 0 ? `${hours}h` : `${hours}h ${remMin}m`;
};

export const formatProgress = (view: ProgressView): string => {
  if (view.tipHeight === null) return 'waiting  tip none';
  const tip = withCommas(view.tipHeight);
  if (view.synced || view.percent >= 100) return `synced  tip ${tip}`;
  const rate =
    view.throughput > 0
      ? `${Math.round(view.throughput)} blk/min`
      : '0 blk/min';
  return (
    `syncing  ${Math.floor(view.percent)}%  tip ${tip}  ` +
    `${rate}  eta ${formatEta(view.etaSeconds)}`
  );
};

export const formatTip = withCommas;
