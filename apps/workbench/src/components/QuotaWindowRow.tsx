import type { QuotaPace, QuotaWindow } from '@omnibox/shared';
import { remainingPercent } from '../lib/privacyMask';

function finiteNonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export interface ComputedQuotaPace {
  pace: QuotaPace;
  /** Expected remaining position in percent (0..100). */
  position: number;
  ahead: boolean;
  color: string;
  cutoutMask: string;
  summaryText: string;
}

const DEFAULT_WINDOW_SECONDS: Partial<Record<QuotaWindow['kind'], number>> = {
  '5h': 18_000,
  daily: 86_400,
  weekly: 604_800,
  monthly: 2_592_000,
};

export function computeQuotaPaceDisplay(
  window: QuotaWindow | undefined,
  stale = false,
): ComputedQuotaPace | null {
  const percent = remainingPercent(window?.remainingFraction ?? null);
  const candidate = window?.pace;
  if (
    stale ||
    percent === null ||
    !window ||
    !candidate ||
    ![candidate.expectedUsedFraction, candidate.actualUsedFraction].every(
      (value) => finiteNonnegative(value) && value <= 1,
    ) ||
    !Number.isFinite(candidate.deltaFraction)
  ) {
    return null;
  }

  const position = 100 - candidate.expectedUsedFraction * 100;
  const ahead = candidate.deltaFraction > 0.02 || candidate.status === 'ahead';
  const color = ahead ? 'var(--danger, #dc2626)' : 'var(--success, #16a34a)';
  const cutoutMask = `linear-gradient(to right, #000 calc(${position}% - 3pt), transparent calc(${position}% - 3pt), transparent calc(${position}% + 3pt), #000 calc(${position}% + 3pt))`;

  let prediction: string | null = null;
  const seconds = window.windowSeconds ?? DEFAULT_WINDOW_SECONDS[window.kind];
  if (
    seconds &&
    seconds > 0 &&
    Number.isFinite(seconds) &&
    (candidate.expectedUsedFraction > 0 || candidate.actualUsedFraction === 0)
  ) {
    const eta =
      candidate.actualUsedFraction === 0
        ? Infinity
        : (seconds * candidate.expectedUsedFraction * (1 - candidate.actualUsedFraction)) /
          candidate.actualUsedFraction;
    if (eta >= seconds * (1 - candidate.expectedUsedFraction)) {
      prediction = '可撑到重置';
    } else {
      const minutes = Math.max(0, Math.ceil(eta / 60));
      const days = Math.floor(minutes / 1440);
      const hours = Math.floor((minutes % 1440) / 60);
      const rest = minutes % 60;
      prediction = `预计 ${days ? `${days}天` : ''}${hours ? `${hours}小时` : ''}${rest || (!days && !hours) ? `${rest}分钟` : ''}耗尽`;
    }
  }

  const deltaLabel =
    Math.abs(candidate.deltaFraction) <= 0.02
      ? '进度均衡'
      : `${candidate.deltaFraction > 0 ? '超支' : '富余'} ${Math.round(Math.abs(candidate.deltaFraction) * 100)}%`;
  const summaryText = prediction ? `${deltaLabel} · ${prediction}` : deltaLabel;

  return {
    pace: candidate,
    position,
    ahead,
    color,
    cutoutMask,
    summaryText,
  };
}
