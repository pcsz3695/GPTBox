import prices from './prices.json' with { type: 'json' };
import { billingModelName } from '../model-name.ts';
import type { TokenBreakdown } from '../../../../shared/src/index.ts';

type Rates = (number | null)[];
type Window = { from: string | null; until: string | null; rates: Rates };
type ContextTier = { thresholdTokens: number; inclusive?: boolean; rates: Rates };
const unknown = () => ({ estimatedUsd: null, estimatedSavedUsd: null });

/** Shared API-equivalent estimate for a single request, never a session aggregate. */
export function estimateTokenCost(model: unknown, tokens: TokenBreakdown, timestampMs?: number, tier = ''): {
  estimatedUsd: number | null; estimatedSavedUsd: number | null;
} {
  let key = billingModelName(model), speed = tier.trim().toLowerCase();
  // Cursor's Fast variant is not the public API priority tier: at long context
  // it has its own rates, rather than doubling the standard long-context rates.
  if (speed === 'fast' && ['grok-4.7', 'grok-4.7-fast'].includes(key)) {
    key = 'grok-4.7-fast'; speed = 'standard';
  }
  if (!Object.hasOwn(prices.models, key)) return unknown();
  const row = (prices.models as Record<string, (number | boolean | null)[]>)[key];
  const counts = [tokens.uncachedInput, tokens.cacheRead, tokens.cacheWrite, tokens.output];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0)) return unknown();
  const input = counts[0] + counts[1] + counts[2];
  if (!Number.isSafeInteger(input + counts[3])) return unknown();
  let rates = row.slice(0, 4) as Rates;
  const windows = (prices.intervals as Record<string, Window[]>)[key];
  if (windows) {
    if (!Number.isFinite(timestampMs) || timestampMs! <= 0) return unknown();
    const at = timestampMs!;
    let window = windows.find(w => at >= (w.from ? Date.parse(w.from) : -Infinity) && at < (w.until ? Date.parse(w.until) : Infinity));
    // The reference catalog ends some windows at 23:59:59, one second before
    // the next begins. Fill only that documented gap; select the next first.
    window ??= windows.find(w => w.until && at >= (w.from ? Date.parse(w.from) : -Infinity) && at >= Date.parse(w.until) && at < Date.parse(w.until) + 1000);
    if (!window) return unknown();
    rates = window.rates;
  }
  let threshold = -1;
  for (const context of (prices.contextTiers as Record<string, ContextTier[]>)[key] ?? []) {
    if ((context.inclusive ? input >= context.thresholdTokens : input > context.thresholdTokens) && context.thresholdTokens > threshold) {
      threshold = context.thresholdTokens; rates = context.rates;
    }
  }
  const long = row[4] === true && input > 272000;
  const fast = speed === 'fast' || speed === 'priority';
  const multiplier = fast ? Number(row[5]) : ['', 'standard', 'default', 'auto'].includes(speed) ? 1 : 0;
  if (!multiplier || (long && fast && ['gpt-5.4', 'gpt-5.5'].includes(key))) return unknown();
  // An absent write/cache rate means unpriced, not zero-cost or ordinary input.
  if (counts.some((n, i) => n > 0 && (rates[i] === null || !Number.isFinite(rates[i]) || rates[i]! < 0))) return unknown();
  const inputScale = multiplier * (long ? 2 : 1) / 1e6, outputScale = multiplier * (long ? 1.5 : 1) / 1e6;
  return {
    estimatedUsd: (counts[0] * (rates[0] ?? 0) + counts[1] * (rates[1] ?? 0) + counts[2] * (rates[2] ?? 0)) * inputScale + counts[3] * (rates[3] ?? 0) * outputScale,
    estimatedSavedUsd: counts[1] * Math.max(0, (rates[0] ?? 0) - (rates[1] ?? 0)) * inputScale,
  };
}
