import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { quotaKindFromMinutes, quotaWindow, resetEpochMs, windowKindLabel } from '../../contracts.ts';
import type { QuotaSnapshot, QuotaWindow } from '../../../../shared/src/index.ts';

const DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api';

/** Only a quoted, root-level TOML key is used; comments and profile tables cannot redirect requests. */
export async function codexBaseUrl(home: string): Promise<string> {
  let contents: string;
  try { contents = await readFile(join(home, 'config.toml'), 'utf8'); } catch { return DEFAULT_BASE_URL; }
  for (const line of contents.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const match = line.match(/^\s*chatgpt_base_url\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
    if (!match) continue;
    try {
      const value = (match[1]!.startsWith('"') ? JSON.parse(match[1]!) : match[1]!.slice(1, -1)).trim();
      const url = new URL(value);
      if ((url.protocol !== 'https:' || !/^(?:chatgpt\.com|chat\.openai\.com|.+\.(?:openai|chatgpt)\.com)$/.test(url.hostname)) || url.username || url.password || url.search || url.hash) return DEFAULT_BASE_URL;
      let base = url.toString().replace(/\/+$/, '');
      if (['chatgpt.com', 'chat.openai.com'].includes(url.hostname) && url.pathname === '/') base += '/backend-api';
      return base;
    } catch { return DEFAULT_BASE_URL; }
  }
  return DEFAULT_BASE_URL;
}

type IdentifiedWindow = { key: string; window: QuotaWindow };
export function codexQuotaWindows(data: Record<string, any>): IdentifiedWindow[] {
  const result: IdentifiedWindow[] = [];
  const append = (rate: any, pool = '') => {
    for (const [lane, raw] of [['primary', rate?.primary_window ?? rate?.primary], ['secondary', rate?.secondary_window ?? rate?.secondary]] as const) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const seconds = typeof raw.limit_window_seconds === 'number' ? raw.limit_window_seconds
        : typeof raw.windowDurationMins === 'number' ? raw.windowDurationMins * 60 : NaN;
      const windowSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : null;
      const kind = quotaKindFromMinutes(windowSeconds == null ? null : windowSeconds / 60);
      const label = kind === 'unspecified' && windowSeconds != null ? windowSeconds / 60 + ' 分钟' : windowKindLabel(kind);
      result.push({ key: JSON.stringify([pool, lane]), window: {
        ...quotaWindow(kind, pool ? pool + ' · ' + label : label, raw.used_percent ?? raw.usedPercent, raw.reset_at ?? raw.resetsAt),
        windowSeconds,
      } });
    }
  };
  append(data.rate_limit ?? data.rateLimits ?? data);
  if (Array.isArray(data.additional_rate_limits)) {
    for (const [index, pool] of data.additional_rate_limits.entries()) {
      if (!pool || typeof pool !== 'object') continue;
      const name = [pool.limit_name, pool.metered_feature].find(value => typeof value === 'string' && value.trim());
      append(pool.rate_limit, name?.trim() || `附加额度 ${index + 1}`);
    }
  }
  return result;
}

export function withPace(window: QuotaWindow, now: number): QuotaWindow {
  const { pace: _old, ...base } = window;
  const seconds = window.windowSeconds, remaining = window.remainingFraction;
  const reset = window.resetAtIso ? Date.parse(window.resetAtIso) : NaN;
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0 || remaining == null || !Number.isFinite(remaining) || remaining < 0 || remaining > 1 || !Number.isFinite(now) || !Number.isFinite(reset) || reset <= now || reset - now > seconds * 1000) return base;
  const expectedUsedFraction = Math.min(1, Math.max(0, 1 - (reset - now) / (seconds * 1000)));
  if (window.kind === '5h' && expectedUsedFraction < .03) return base;
  const actualUsedFraction = 1 - remaining, deltaFraction = actualUsedFraction - expectedUsedFraction;
  return { ...base, pace: { expectedUsedFraction, actualUsedFraction, deltaFraction,
    status: deltaFraction > .02 + 1e-12 ? 'ahead' : deltaFraction < -.02 - 1e-12 ? 'behind' : 'on_track' } };
}

/** Keep independent account/pool baselines; a failed, missing or fallback observation breaks confirmation. */
export class WeeklyResetGuard {
  private scope = '';
  private published = new Map<string, QuotaWindow>();
  private source = '';
  private pending = new Map<string, string>();
  interrupt() { this.pending.clear(); }
  observe(scope: string, source: string, windows: IdentifiedWindow[], now: number): QuotaWindow[] {
    if (source !== this.source) this.interrupt();
    this.source = source;
    if (scope !== this.scope) {
      this.scope = scope;
      this.published.clear();
      this.pending.clear();
    }
    const seen = new Set<string>();
    const result = windows.map(({ key, window }) => {
      if (window.kind !== 'weekly') { this.pending.delete(key); this.published.delete(key); return withPace(window, now); }
      seen.add(key);
      const previous = this.published.get(key);
      const priorReset = previous?.resetAtIso ? Date.parse(previous.resetAtIso) : NaN;
      const reset = window.resetAtIso ? Date.parse(window.resetAtIso) : NaN;
      const recovered = previous?.remainingFraction != null && window.remainingFraction != null
        && window.remainingFraction - previous.remainingFraction > .02 + 1e-12;
      // Ordinary expiry needs no extra observation. Before expiry, any material recovery may be a transient reset.
      const early = previous && (!Number.isFinite(priorReset) || priorReset > now) && recovered;
      if (early) {
        const signature = JSON.stringify([window.remainingFraction, window.resetAtIso, window.windowSeconds]);
        const candidate = this.pending.get(key);
        if (!Number.isFinite(reset) || reset <= now) {
          this.pending.delete(key);
          return withPace(previous, now);
        }
        if (candidate !== signature) {
          this.pending.set(key, signature);
          return withPace(previous, now);
        }
      }
      this.pending.delete(key);
      // Incomplete observations cannot erase the baseline and turn the next recovery into a first sample.
      if (window.remainingFraction != null && Number.isFinite(reset)) this.published.set(key, { ...window });
      return withPace(window, now);
    });
    for (const key of this.pending.keys()) if (!seen.has(key)) this.pending.delete(key);
    return result;
  }
}

export function resetCredits(data: any): Pick<QuotaSnapshot, 'resetCreditsRemaining' | 'resetCreditsExpiresAtIso'> {
  if (!data || !Number.isSafeInteger(data.available_count) || data.available_count < 0) return {};
  const expires = Array.isArray(data.credits) ? data.credits.flatMap((credit: any) => {
    const epoch = resetEpochMs(credit?.expires_at);
    return Number.isFinite(epoch) && Number.isFinite(new Date(epoch).valueOf()) ? [new Date(epoch).toISOString()] : [];
  }) : [];
  return { resetCreditsRemaining: data.available_count, resetCreditsExpiresAtIso: expires };
}
