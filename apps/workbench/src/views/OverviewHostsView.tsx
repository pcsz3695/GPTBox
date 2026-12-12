import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import {
  maskAccountLabel,
  type HostConnectionState,
  type HostId,
  type OmniBoxStateSnapshot,
  type QuotaSnapshot,
  type QuotaWindow,
  type UsageLedgerRecord,
} from '@omnibox/shared';
import type { LedgerTableSummary } from '../api/omniboxClient';
import { computeQuotaPaceDisplay } from '../components/QuotaWindowRow';
import { CopyModelIdButton, copyText, ModelProviderIcon } from '../components/ModelProviderIcon';
import { formatPlanTier, formatQuotaStatus, maskDiagnosticText, type PlanTierTone } from '../lib/privacyMask';
import type { LedgerFocusSection } from './QuotaLedgerView';

export interface HostRestartProgress {
  host?: HostId;
  phase: string;
  message?: string;
  detail: string;
}

export interface HostRestartFeedback {
  tone: 'ok' | 'error' | 'warn';
  message: string;
}

export interface OverviewHostsViewProps {
  stateSnapshot: OmniBoxStateSnapshot;
  selectedHost?: HostId | 'all';
  ledgerSummary: LedgerTableSummary | null;
  ledgerRecords: UsageLedgerRecord[];
  cursorMeteredUsd?: number | null;
  refreshingQuotas?: boolean;
  onRefreshQuotas?: (host?: HostId) => void;
  onOpenUsage: () => void;
  onOpenSettings?: () => void;
  onRequestSafeRestart?: (host: HostId) => void;
  restartingHosts?: Partial<Record<HostId, HostRestartProgress>>;
  restartFeedback?: Partial<Record<HostId, HostRestartFeedback>>;
  focusSection?: LedgerFocusSection | null;
}

const BLUE = 'var(--gb-blue, #0064DC)';
const BLUE_BRIGHT = '#0A84FF';

const EXTRA_WINDOW_LABELS: Record<string, string> = {
  daily: '每日',
  monthly: '每月',
  high_tier: '高阶模型',
  unspecified: '可用额度',
};

interface Totals {
  tokens: number;
  requests: number;
  usd: number | null;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  savedUsd: number | null;
  unpriced: number;
}

interface ChartPoint {
  label: string;
  tooltip: string;
  tokens: number;
  future: boolean;
}

interface ModelAgg {
  model: string;
  requests: number;
  tokens: number;
  usd: number | null;
  unpriced: number;
}

const EMPTY_TOTALS: Totals = {
  tokens: 0,
  requests: 0,
  usd: 0,
  uncachedInput: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  savedUsd: 0,
  unpriced: 0,
};

const cardStyle: CSSProperties = {
  background: 'var(--bg-panel, #fff)',
  color: 'var(--text-primary, #1d1d1f)',
  border: '0.5px solid var(--border-subtle, rgba(0, 0, 0, 0.068))',
  borderRadius: 14,
  boxShadow: 'var(--shadow-panel, 0 2px 6.5px rgba(13, 18, 36, 0.055))',
  padding: 16,
  minWidth: 0,
};

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function count(value: unknown): number {
  return Math.max(0, Math.round(num(value) ?? 0));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const rounded = Math.round(value);
  if (rounded < 1000) return String(rounded);
  const tiers: Array<[number, string]> = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (const [divisor, unit] of tiers) {
    if (rounded >= divisor) {
      const scaled = rounded / divisor;
      const text = scaled >= 100 ? String(Math.round(scaled)) : String(Number(scaled.toFixed(1)));
      return `${text}${unit}`;
    }
  }
  return String(rounded);
}

function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return Math.round(value).toLocaleString('zh-CN');
}

function formatUsdExact(value: number | null, masked = false): string {
  if (masked) return '$•.••';
  if (value == null || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (value !== 0 && abs < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatModelUsd(usd: number | null, unpriced: number, masked: boolean): { text: string; badge: string | null } {
  if (masked) return { text: '$•.••', badge: null };
  if (usd == null) {
    return {
      text: unpriced > 0 ? '待定价' : '—',
      badge: unpriced > 0 ? '待定价' : null,
    };
  }
  const text = formatUsdExact(usd, false);
  return {
    text: unpriced > 0 ? `已计 ${text}` : text,
    badge: unpriced > 0 ? '部分计价' : null,
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function formatResetCountdown(resetAtIso: string | null | undefined, now: number): string {
  if (!resetAtIso) return '重置时间未知';
  const target = Date.parse(resetAtIso);
  if (Number.isNaN(target)) return '重置时间未知';
  const diff = target - now;
  if (diff <= 0) return '重置时间已过';
  if (diff <= 60_000) return '即将重置';
  const totalMin = Math.floor(diff / 60_000);
  const days = Math.floor(totalMin / (24 * 60));
  const hours = Math.floor((totalMin % (24 * 60)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天 ${hours}小时后重置`;
  if (hours > 0) return `${hours}小时 ${mins}分后重置`;
  return `${mins}分钟后重置`;
}

function formatQuotaTimestamp(
  iso: string | undefined,
  status: QuotaSnapshot['status'] | undefined,
  nowMs: number,
): string {
  if (!iso) return '配额采样：待刷新';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms) || ms <= 0) return '配额采样：待刷新';
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date(nowMs).toDateString();
  const clock = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const timeText = sameDay
    ? clock
    : `${date.getFullYear() !== new Date(nowMs).getFullYear() ? `${date.getFullYear()}/` : ''}${date.getMonth() + 1}/${date.getDate()} ${clock}`;
  if (status && status !== 'ok') {
    return `配额采样：${timeText} · ${formatQuotaStatus(status)}`;
  }
  return `配额采样：${timeText}`;
}

function remainingPercent(fraction: number | null | undefined): { width: number; label: string; known: boolean } {
  if (fraction == null || !Number.isFinite(fraction)) return { width: 0, label: '—', known: false };
  const clamped = Math.max(0, Math.min(1, fraction));
  const rounded = Math.round(clamped * 100);
  if (clamped > 0 && rounded === 0) return { width: 1, label: '<1%', known: true };
  return { width: rounded, label: `${rounded}%`, known: true };
}

function percentColor(width: number, known: boolean): string {
  if (!known) return 'var(--text-secondary, #6e6e73)';
  if (width <= 10) return 'var(--gb-danger, var(--accent-red, #c23b36))';
  if (width <= 20) return 'var(--gb-warning, var(--accent-amber, #a36500))';
  return 'var(--text-primary, #1d1d1f)';
}

function quotaFillBackground(width: number): string {
  if (width <= 10) return 'linear-gradient(90deg, #EF4444, #DC2626)';
  if (width <= 20) return 'linear-gradient(90deg, #F59E0B, #D97706)';
  return `linear-gradient(90deg, ${BLUE_BRIGHT}, ${BLUE})`;
}

function optionalQuotaPlan(quota: QuotaSnapshot | undefined): string | null {
  if (!quota) return null;
  const raw = quota as unknown as Record<string, unknown>;
  for (const key of ['planName', 'plan', 'subscriptionTier', 'tier']) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function tierBadgeStyle(tone: PlanTierTone): CSSProperties {
  if (tone === 'pending') {
    return {
      background: 'var(--bg-subcard, #ebedf3)',
      color: 'var(--text-secondary, #6e6e73)',
      border: '0.5px solid var(--border-subtle, rgba(0, 0, 0, 0.08))',
    };
  }
  if (tone === 'promax') {
    return {
      background: 'rgba(217, 119, 6, 0.13)',
      color: '#B45309',
      border: '0.5px solid rgba(217, 119, 6, 0.28)',
    };
  }
  if (tone === 'pro') {
    return {
      background: 'rgba(88, 86, 214, 0.12)',
      color: 'var(--gb-indigo, #5856D6)',
      border: '0.5px solid rgba(88, 86, 214, 0.25)',
    };
  }
  if (tone === 'plus') {
    return {
      background: 'rgba(22, 163, 74, 0.12)',
      color: 'var(--accent-green, #16834b)',
      border: '0.5px solid rgba(22, 163, 74, 0.24)',
    };
  }
  if (tone === 'go') {
    return {
      background: 'rgba(0, 100, 220, 0.11)',
      color: 'var(--gb-blue, #0064DC)',
      border: '0.5px solid rgba(0, 100, 220, 0.24)',
    };
  }
  return {
    background: 'rgba(13, 148, 136, 0.12)',
    color: 'var(--gb-chart-2, #0D9488)',
    border: '0.5px solid rgba(13, 148, 136, 0.25)',
  };
}

function resolveCodexStatusIndicator(host?: HostConnectionState): {
  tone: 'ok' | 'warn' | 'idle';
  label: string;
} {
  if (!host) {
    return { tone: 'idle', label: '等待本机服务…' };
  }
  if (host.cdpConnected) {
    return { tone: 'ok', label: '已连接' };
  }
  if (host.running && host.needsSafeRestartForCdp) {
    return { tone: 'warn', label: '未开启调试端口' };
  }
  if (host.running) {
    return { tone: 'idle', label: '等待可连接窗口' };
  }
  if (host.installed) {
    return { tone: 'idle', label: '等待 ChatGPT' };
  }
  return { tone: 'idle', label: '未检测到 ChatGPT' };
}

function recordTokens(record: UsageLedgerRecord): number {
  const tokens = record?.tokens;
  if (!tokens) return 0;
  return (tokens.uncachedInput || 0) + (tokens.cacheRead || 0) + (tokens.cacheWrite || 0) + (tokens.output || 0);
}

function parseHour(value: unknown): number | null {
  if (typeof value === 'number' && value >= 0 && value < 24) return Math.floor(value);
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^\d{1,2}$/.test(text)) {
    const hour = Number(text);
    return hour >= 0 && hour < 24 ? hour : null;
  }
  const clock = text.match(/(?:^|\s|T)(\d{2}):\d{2}/);
  if (clock) {
    const hour = Number(clock[1]);
    return hour >= 0 && hour < 24 ? hour : null;
  }
  const zh = text.match(/(\d{1,2})\s*时/);
  if (zh) {
    const hour = Number(zh[1]);
    return hour >= 0 && hour < 24 ? hour : null;
  }
  return null;
}

function hourlyPoints(raw: unknown, now: number): ChartPoint[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const hours = Array.from({ length: 24 }, () => 0);
  let seen = false;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const hour = parseHour(item.hour ?? item.label ?? item.h ?? item.time);
    if (hour == null) continue;
    hours[hour] += count(item.totalTokens ?? item.total_tokens ?? item.tokens ?? item.value);
    seen = true;
  }
  if (!seen) return null;
  const current = new Date(now).getHours();
  return hours.map((tokens, hour) => ({
    label: `${pad2(hour)}时`,
    tooltip: `今日 ${pad2(hour)}:00`,
    tokens,
    future: tokens === 0 && hour > current,
  }));
}

function aggregateHourly(records: UsageLedgerRecord[], now: number): ChartPoint[] {
  const hours = Array.from({ length: 24 }, () => 0);
  const start = startOfLocalDay(now);
  const current = new Date(now).getHours();
  for (const record of records) {
    const ms = record?.startedAtMs;
    if (typeof ms !== 'number' || ms < start || ms >= start + 86_400_000) continue;
    hours[new Date(ms).getHours()] += recordTokens(record);
  }
  return hours.map((tokens, hour) => ({
    label: `${pad2(hour)}时`,
    tooltip: `今日 ${pad2(hour)}:00`,
    tokens,
    future: tokens === 0 && hour > current,
  }));
}

function parseTotals(raw: unknown): Totals | null {
  if (!isRecord(raw)) return null;
  const uncachedInput = num(raw.uncachedInput ?? raw.uncached_input ?? raw.input ?? raw.promptTokens) ?? 0;
  const cacheRead = num(raw.cacheRead ?? raw.cache_read) ?? 0;
  const cacheWrite = num(raw.cacheWrite ?? raw.cache_write) ?? 0;
  const output = num(raw.output ?? raw.outputTokens ?? raw.candidatesTokens) ?? 0;
  const derived = uncachedInput + cacheRead + cacheWrite + output;
  const tokens = num(raw.totalTokens ?? raw.total_tokens ?? raw.tokens);
  const usdRaw = raw.estimatedUsd ?? raw.estimated_usd ?? raw.usd ?? raw.totalUsd;
  const savedRaw = raw.estimatedSavedUsd ?? raw.estimated_saved_usd ?? raw.savedUsd ?? raw.saved_usd;
  return {
    tokens: tokens ?? derived,
    requests: count(raw.requests ?? raw.requestCount ?? raw.request_count ?? raw.records ?? raw.turns ?? raw.turnCount),
    usd: usdRaw == null ? null : num(usdRaw),
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    savedUsd: savedRaw == null ? null : num(savedRaw),
    unpriced: count(raw.unpricedRecords ?? raw.unpriced_records ?? raw.unpriced),
  };
}

function aggregateTotals(records: UsageLedgerRecord[]): Totals {
  const totals: Totals = { ...EMPTY_TOTALS, usd: null, savedUsd: null };
  let usdSeen = false;
  let savedSeen = false;
  for (const record of records) {
    const tokens = record?.tokens;
    totals.tokens += recordTokens(record);
    totals.requests += 1;
    totals.uncachedInput += tokens?.uncachedInput || 0;
    totals.cacheRead += tokens?.cacheRead || 0;
    totals.cacheWrite += tokens?.cacheWrite || 0;
    totals.output += tokens?.output || 0;
    if (typeof record?.estimatedUsd === 'number' && Number.isFinite(record.estimatedUsd)) {
      totals.usd = (totals.usd ?? 0) + record.estimatedUsd;
      usdSeen = true;
    } else totals.unpriced += 1;
    if (typeof record?.estimatedSavedUsd === 'number' && Number.isFinite(record.estimatedSavedUsd)) {
      totals.savedUsd = (totals.savedUsd ?? 0) + record.estimatedSavedUsd;
      savedSeen = true;
    }
  }
  if (!usdSeen) totals.usd = records.length ? null : 0;
  if (!savedSeen) totals.savedUsd = records.length ? null : 0;
  return totals;
}

function parseModels(raw: unknown): ModelAgg[] | null {
  if (!Array.isArray(raw)) return null;
  const map = new Map<string, ModelAgg>();
  let accepted = 0;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.host === 'string' && item.host !== 'codex') continue;
    const model = String(item.model ?? item.modelId ?? item.model_id ?? item.name ?? 'unknown');
    const input = num(item.uncachedInput ?? item.promptTokens ?? item.input_tokens) ?? 0;
    const cacheRead = num(item.cacheRead ?? item.cache_read ?? item.cachedTokens) ?? 0;
    const cacheWrite = num(item.cacheWrite ?? item.cache_write) ?? 0;
    const output = num(item.output ?? item.outputTokens ?? item.candidatesTokens) ?? 0;
    const summed = input + cacheRead + cacheWrite + output;
    const direct = num(item.totalTokens ?? item.total_tokens ?? item.tokens);
    const tokens = direct != null && direct > 0 ? direct : summed;
    const requests = count(item.requestCount ?? item.request_count ?? item.requests ?? item.turns ?? item.records ?? item.count);
    const usdRaw = item.estimatedUsd ?? item.estimated_usd ?? item.usd;
    const usd = usdRaw == null ? null : num(usdRaw);
    const unpriced = count(item.unpricedRecords ?? item.unpriced) || (usd == null && tokens > 0 ? 1 : 0);
    const current = map.get(model) ?? { model, requests: 0, tokens: 0, usd: null, unpriced: 0 };
    current.requests += requests;
    current.tokens += tokens;
    current.unpriced += unpriced;
    if (usd != null) current.usd = (current.usd ?? 0) + usd;
    map.set(model, current);
    accepted += 1;
  }
  if (accepted === 0 && raw.length > 0) return null;
  return [...map.values()]
    .filter((row) => row.tokens > 0 || row.requests > 0)
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests || a.model.localeCompare(b.model));
}

function aggregateModels(records: UsageLedgerRecord[]): ModelAgg[] {
  const map = new Map<string, ModelAgg>();
  for (const record of records) {
    const model = record?.model || 'unknown';
    const current = map.get(model) ?? { model, requests: 0, tokens: 0, usd: null, unpriced: 0 };
    current.requests += 1;
    current.tokens += recordTokens(record);
    if (typeof record?.estimatedUsd === 'number' && Number.isFinite(record.estimatedUsd)) {
      current.usd = (current.usd ?? 0) + record.estimatedUsd;
    } else current.unpriced += 1;
    map.set(model, current);
  }
  return [...map.values()]
    .filter((row) => row.tokens > 0 || row.requests > 0)
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);
}

function allocateRoundedPercentages(values: number[], total: number): number[] {
  if (!values.length || total <= 0) return values.map(() => 0);
  const raw = values.map((value) => Math.max(0, (value / total) * 100));
  const target = Math.min(100, Math.round(raw.reduce((sum, value) => sum + value, 0)));
  const floors = raw.map((value) => (value > 0 && value < 0.5 ? 0 : Math.floor(value)));
  let remainder = target - floors.reduce((sum, value) => sum + value, 0);
  if (remainder > 0) {
    const ranked = raw
      .map((value, index) => ({ index, frac: value - Math.floor(value), amount: values[index] ?? 0 }))
      .filter((item) => (raw[item.index] ?? 0) >= 0.5)
      .sort((a, b) => b.frac - a.frac || b.amount - a.amount);
    for (let i = 0; i < ranked.length && remainder > 0; i += 1) {
      floors[ranked[i]!.index] += 1;
      remainder -= 1;
    }
  }
  return floors;
}

function shareLabel(tokens: number, pct: number): string {
  if (tokens > 0 && pct === 0) return '<1%';
  return `${pct}%`;
}

function peakPoint(points: ChartPoint[]): ChartPoint | null {
  return points.reduce<ChartPoint | null>((best, point) => {
    if (point.tokens <= 0) return best;
    if (!best || point.tokens > best.tokens) return point;
    return best;
  }, null);
}

function IconBadge({ children }: { children: ReactNode }) {
  return (
    <span
      className="gb-icon-badge"
      style={{
        width: 22,
        height: 22,
        borderRadius: 6,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'rgba(0, 100, 220, 0.10)',
        boxShadow: 'inset 0 0 0 0.5px rgba(0, 100, 220, 0.18)',
        flex: '0 0 auto',
      }}
    >
      {children}
    </span>
  );
}

function QuotaPaceCard({
  title,
  window,
  stale,
  now,
}: {
  title: string;
  window?: QuotaWindow;
  stale: boolean;
  now: number;
}) {
  const percent = remainingPercent(window?.remainingFraction);
  const overdue = Boolean(window?.resetAtIso && Date.parse(window.resetAtIso) <= now);
  const effectiveStale = stale || overdue;
  const paceInfo = computeQuotaPaceDisplay(window, effectiveStale);
  const resetText = formatResetCountdown(window?.resetAtIso, now);

  return (
    <div
      className="gb-quota-bar"
      style={{
        minWidth: 0,
        background: 'var(--bg-subcard, #ebedf3)',
        border: '0.5px solid var(--border-subtle, rgba(0, 0, 0, 0.068))',
        borderRadius: 11,
        padding: '12px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
        <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {title}
        </span>
        <strong
          className="tabular"
          style={{
            flex: '0 0 auto',
            fontSize: 17,
            fontWeight: 700,
            letterSpacing: '-0.02em',
            fontVariantNumeric: 'tabular-nums',
            color: percentColor(percent.width, percent.known),
          }}
        >
          {percent.label}
        </strong>
      </div>

      <div style={{ position: 'relative' }}>
        <div
          className={`gb-progress gb-quota-track${effectiveStale ? ' is-stale' : ''}${!percent.known ? ' is-unknown' : ''}`}
          role="progressbar"
          aria-label={`${title}剩余配额`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent.known ? percent.width : undefined}
          aria-valuetext={percent.known ? `${effectiveStale ? '上次读取，' : ''}剩余 ${percent.label}` : '余量未知'}
          style={{
            position: 'relative',
            height: 8,
            borderRadius: 8,
            background: 'var(--progress-bg, #e2e4ec)',
            boxShadow: 'inset 0 0 0 0.5px rgba(0, 0, 0, 0.075)',
            overflow: 'hidden',
            maskImage: paceInfo?.cutoutMask,
            WebkitMaskImage: paceInfo?.cutoutMask,
          }}
        >
          {percent.known && (
            <span
              className="gb-quota-fill"
              style={{
                display: 'block',
                width: `${percent.width}%`,
                minWidth: percent.width > 0 ? 4 : 0,
                height: '100%',
                borderRadius: 'inherit',
                background: quotaFillBackground(percent.width),
                opacity: effectiveStale ? 0.45 : 1,
                transition: 'width 320ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease',
              }}
            />
          )}
          <span className="gb-quota-ticks" aria-hidden="true">
            <span className="gb-quota-tick" style={{ left: '25%' }} />
            <span className="gb-quota-tick" style={{ left: '50%' }} />
            <span className="gb-quota-tick" style={{ left: '75%' }} />
          </span>
        </div>
        {paceInfo && (
          <span
            className="gb-pace-needle"
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: `${paceInfo.position}%`,
              top: -1.5,
              bottom: -1.5,
              width: '2pt',
              borderRadius: 1,
              transform: 'translateX(-50%)',
              background: paceInfo.color,
              pointerEvents: 'none',
            }}
          />
        )}
      </div>

      <div
        className="tabular"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
          fontSize: 11,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {paceInfo ? (
          <span className="gb-pace-summary" style={{ color: paceInfo.color, fontWeight: 600 }}>
            {paceInfo.summaryText}
          </span>
        ) : (
          <span style={{ color: 'var(--text-secondary, #6e6e73)' }}>
            {percent.known ? (effectiveStale ? '上次采样记录' : '剩余配额') : '配额未知'}
          </span>
        )}
        <span
          style={{
            color: resetText === '重置时间已过' ? 'var(--gb-danger, #c23b36)' : 'var(--text-secondary, #6e6e73)',
            marginLeft: 'auto',
          }}
          title={resetText}
        >
          {resetText}
        </span>
      </div>
    </div>
  );
}

function UsageBarChart({ points, height = 148 }: { points: ChartPoint[]; height?: number }) {
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const element = boxRef.current;
    if (!element) return;
    const apply = () => setWidth(Math.max(240, Math.round(element.clientWidth)));
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(apply);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => setHover(null), [points]);

  const gutter = 40;
  const right = 8;
  const bottom = 20;
  const top = 8;
  const plotW = Math.max(40, width - gutter - right);
  const plotH = Math.max(36, height - bottom - top);
  const totalSlots = Math.max(points.length, 1);
  const slot = plotW / totalSlots;
  const barW = Math.min(totalSlots <= 8 ? 22 : 14, Math.max(2, slot * 0.62));
  const max = Math.max(1, ...points.map((point) => point.tokens));
  const hourly = points.length === 24;
  const step = plotW < 340 ? 6 : plotW < 460 ? 4 : 3;
  const ticks = new Set<number>();
  if (hourly) {
    for (let index = 0; index < points.length; index += step) ticks.add(index);
    ticks.add(points.length - 1);
    const ordered = [...ticks].sort((a, b) => a - b);
    if (ordered.length >= 2 && ordered[ordered.length - 1]! - ordered[ordered.length - 2]! < Math.ceil(step / 2)) {
      ticks.delete(ordered[ordered.length - 2]!);
    }
  }
  const hasUsage = points.some((point) => point.tokens > 0);
  const active = hover != null ? points[hover] : null;

  const move = (event: MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !points.length) return;
    const x = ((event.clientX - rect.left) / rect.width) * width;
    const index = Math.floor((x - gutter) / slot);
    setHover(index >= 0 && index < points.length ? index : null);
  };

  const hoverX = hover == null ? 0 : gutter + (hover + 0.5) * slot;

  return (
    <div
      ref={boxRef}
      className="gb-chart"
      style={{
        position: 'relative',
        width: '100%',
        minHeight: height,
        flex: 1,
        display: 'flex',
        alignItems: 'flex-end',
      }}
    >
      <svg
        width="100%"
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={hasUsage ? `今日时段消耗，峰值 ${formatCompactTokens(max)}` : '今日时段消耗，当前时段暂无消耗分布'}
        onMouseMove={move}
        onMouseLeave={() => setHover(null)}
        style={{ display: 'block', overflow: 'visible' }}
      >
        <defs>
          <linearGradient id={`${rawId}-bar`} x1="0" y1="1" x2="0" y2="0">
            <stop offset="0" stopColor={BLUE} stopOpacity="0.68" />
            <stop offset="1" stopColor={BLUE} stopOpacity="1" />
          </linearGradient>
        </defs>
        <line x1={gutter} y1={top + plotH} x2={width - right} y2={top + plotH} stroke="var(--border-strong, #d0d0d6)" strokeWidth="1" />
        {hasUsage && (
          <line
            x1={gutter}
            y1={top}
            x2={width - right}
            y2={top}
            stroke="var(--border-subtle, #e6e6ea)"
            strokeDasharray="3 4"
            strokeWidth="1"
          />
        )}
        <text x={gutter - 6} y={top + 4} textAnchor="end" fill="var(--text-secondary, #6e6e73)" fontSize="10" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace">
          {hasUsage ? formatCompactTokens(max) : ''}
        </text>
        <text x={gutter - 6} y={top + plotH + 3} textAnchor="end" fill="var(--text-secondary, #6e6e73)" fontSize="10" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace">
          0
        </text>
        {points.map((point, index) => {
          const cx = gutter + (index + 0.5) * slot;
          const x = cx - barW / 2;
          const baseY = top + plotH;
          const stub = point.future ? 0 : 2;
          const barH = point.tokens > 0 ? Math.max(3, (point.tokens / max) * (plotH - 2)) : 0;
          const radius = Math.min(3, barW / 2, barH / 2 || 0);
          const y = baseY - barH;
          const path = barH > 0
            ? `M ${x} ${baseY} L ${x} ${y + radius} Q ${x} ${y} ${x + radius} ${y} L ${x + barW - radius} ${y} Q ${x + barW} ${y} ${x + barW} ${y + radius} L ${x + barW} ${baseY} Z`
            : '';
          return (
            <g key={`${point.label}-${index}`}>
              {hover === index && !point.future && (
                <rect x={cx - Math.max(barW + 8, 12) / 2} y={top} width={Math.max(barW + 8, 12)} height={plotH} rx="4" fill="var(--text-primary, #111)" opacity="0.045" />
              )}
              {stub > 0 && (
                <rect x={x} y={baseY - stub} width={barW} height={stub} rx="1" fill="var(--text-primary, #111)" opacity="0.08" />
              )}
              {path && <path d={path} fill={hover === index ? BLUE_BRIGHT : `url(#${rawId}-bar)`} />}
              {ticks.has(index) && (
                <text x={cx} y={height - 4} textAnchor="middle" fill="var(--text-secondary, #6e6e73)" fontSize="10" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace">
                  {point.label}
                </text>
              )}
            </g>
          );
        })}
        {!hasUsage && (
          <text x={gutter + plotW / 2} y={top + plotH / 2} textAnchor="middle" fill="var(--text-secondary, #6e6e73)" fontSize="12">
            当前时段暂无消耗分布
          </text>
        )}
      </svg>
      {active && (
        <div
          className="gb-tooltip"
          style={{
            position: 'absolute',
            left: Math.max(46, Math.min(width - 46, hoverX)),
            top: 4,
            transform: 'translateX(-50%)',
            background: 'rgba(22, 22, 24, 0.92)',
            color: '#fff',
            borderRadius: 999,
            padding: '3px 8px',
            fontSize: 11,
            fontWeight: 650,
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
            zIndex: 2,
          }}
        >
          {active.future ? `${active.label} · 尚未到达` : `${active.tooltip} · ${formatCompactTokens(active.tokens)} Token`}
        </div>
      )}
    </div>
  );
}

export function OverviewHostsView({
  stateSnapshot,
  ledgerSummary,
  ledgerRecords,
  onOpenUsage,
  onRequestSafeRestart,
  restartingHosts,
  restartFeedback,
  focusSection,
}: OverviewHostsViewProps) {
  const [copiedAccount, setCopiedAccount] = useState(false);

  useEffect(() => {
    if (focusSection !== 'quota' && focusSection !== 'plan') return;
    const node = document.querySelector(`[data-section="${focusSection}"]`);
    if (!(node instanceof HTMLElement)) return;
    node.scrollIntoView({ block: 'nearest' });
    node.classList.add('is-section-target');
    const timer = window.setTimeout(() => node.classList.remove('is-section-target'), 2200);
    return () => window.clearTimeout(timer);
  }, [focusSection]);

  const now = useNow();
  const masked = Boolean(stateSnapshot?.privacyMasked);

  const codexQuota = useMemo(
    () => (stateSnapshot?.quotas ?? []).find((quota) => quota?.host === 'codex'),
    [stateSnapshot],
  );

  const codexHost = useMemo(
    () => (stateSnapshot?.hosts ?? []).find((host) => host?.host === 'codex'),
    [stateSnapshot],
  );

  const hostStatus = resolveCodexStatusIndicator(codexHost);
  const restartingCodex = restartingHosts?.codex;
  const feedbackCodex = restartFeedback?.codex;
  const showSafeRestart = Boolean(
    onRequestSafeRestart &&
      ((codexHost?.running && codexHost.needsSafeRestartForCdp && !codexHost.cdpConnected) || restartingCodex),
  );

  const rawAccountLabel = (codexQuota?.accountLabel || '').trim();
  const displayAccount = rawAccountLabel ? maskAccountLabel(rawAccountLabel, masked) : 'ChatGPT 账号';
  const rawPlan = optionalQuotaPlan(codexQuota);
  const planTier = formatPlanTier(rawPlan, masked);
  const sampledLabel = formatQuotaTimestamp(codexQuota?.fetchedAtIso, codexQuota?.status, now);

  const quotaCards = useMemo(() => {
    const windows = codexQuota?.windows ?? [];
    const staleBase = Boolean(codexQuota && codexQuota.status !== 'ok');
    const primary5h = windows.find((w) => w.kind === '5h');
    const weekly = windows.find((w) => w.kind === 'weekly');
    const extras = windows.filter((w) => w !== primary5h && w !== weekly);

    if (windows.length === 0) {
      return [
        { key: 'codex-5h', title: '5 小时', window: undefined, stale: staleBase },
        { key: 'codex-weekly', title: '每周', window: undefined, stale: staleBase },
      ];
    }

    const cards: Array<{ key: string; title: string; window: QuotaWindow; stale: boolean }> = [];
    if (primary5h) cards.push({ key: 'codex-5h', title: '5 小时', window: primary5h, stale: staleBase });
    if (weekly) cards.push({ key: 'codex-weekly', title: '每周', window: weekly, stale: staleBase });
    extras.forEach((w, idx) => {
      cards.push({
        key: `codex-extra-${w.kind}-${idx}`,
        title: w.label?.trim() || EXTRA_WINDOW_LABELS[w.kind] || w.kind,
        window: w,
        stale: staleBase,
      });
    });
    return cards;
  }, [codexQuota]);

  const codexRecords = useMemo(
    () => (ledgerRecords ?? []).filter((record) => record?.host === 'codex'),
    [ledgerRecords],
  );

  const analytics = useMemo(() => {
    const loose = ledgerSummary as Record<string, unknown> | null;
    const dayStart = startOfLocalDay(now);
    const todayRecords = codexRecords.filter(
      (record) => typeof record?.startedAtMs === 'number' && record.startedAtMs >= dayStart,
    );

    const today = parseTotals(loose?.todayTotals) ?? aggregateTotals(todayRecords);
    const explicitAll = parseTotals(loose?.allTimeTotals);
    const summaryAll = ledgerSummary
      ? {
          tokens:
            ledgerSummary.uncachedInput +
            ledgerSummary.cacheRead +
            ledgerSummary.cacheWrite +
            ledgerSummary.output,
          requests: ledgerSummary.records,
          usd: ledgerSummary.estimatedUsd,
          uncachedInput: ledgerSummary.uncachedInput,
          cacheRead: ledgerSummary.cacheRead,
          cacheWrite: ledgerSummary.cacheWrite,
          output: ledgerSummary.output,
          savedUsd: ledgerSummary.estimatedSavedUsd,
          unpriced: ledgerSummary.unpricedRecords,
        }
      : null;
    const allTime = explicitAll ?? summaryAll ?? aggregateTotals(codexRecords);
    const cumulative: Totals = explicitAll
      ? allTime
      : {
          ...allTime,
          tokens: Math.max(allTime.tokens, today.tokens),
          requests: Math.max(allTime.requests, today.requests),
          usd:
            allTime.usd == null
              ? today.usd
              : today.usd == null
                ? allTime.usd
                : Math.max(allTime.usd, today.usd),
        };

    const hourly =
      hourlyPoints(loose?.hourlyToday ?? loose?.todayHourly ?? loose?.today_hourly, now) ??
      aggregateHourly(codexRecords, now);
    const models =
      parseModels(loose?.todayByModel ?? loose?.today_by_model) ??
      aggregateModels(todayRecords);

    return { today, cumulative, hourly, models };
  }, [ledgerSummary, codexRecords, now]);

  const peak = peakPoint(analytics.hourly);
  const totalModels = analytics.models.length;
  const shownModels = analytics.models.slice(0, 2);
  const shareBase = analytics.models.reduce((sum, model) => sum + model.tokens, 0);
  const allShares = allocateRoundedPercentages(
    analytics.models.map((model) => model.tokens),
    shareBase,
  );

  const modelsBadgeText =
    totalModels === 0
      ? '暂无调用'
      : totalModels > shownModels.length
        ? `Top ${shownModels.length} / 共 ${totalModels} 个`
        : `${totalModels} 个模型`;

  const statusLine =
    codexQuota?.status === 'auth_required'
      ? '登录授权待更新，请在 ChatGPT 重新登录后点击右上角「刷新配额」。'
      : codexQuota?.status === 'stale'
        ? '当前配额沿用上次采样记录，可点击右上角「刷新配额」同步最新余额。'
        : !codexQuota
          ? '尚未取得配额记录，打开并登录 ChatGPT 后点击右上角「刷新配额」即可同步。'
          : null;

  return (
    <div className="gb-page view-container" style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
      {/* Section 1: Account & Quota Hero Card */}
      <section className="gb-card gb-quota-card" data-section="quota" style={cardStyle} aria-label="ChatGPT 账号与配额">
        <div
          className="gb-card-header"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px 14px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flex: '1 1 260px' }}>
            <ModelProviderIcon model="gpt-5" host="codex" size={20} />
            {rawAccountLabel ? (
              <button
                type="button"
                className="gb-account"
                title={masked ? '复制完整邮箱' : `复制完整邮箱 · ${rawAccountLabel}`}
                aria-label={masked ? '复制完整邮箱' : `复制完整邮箱 ${rawAccountLabel}`}
                onClick={() => {
                  void copyText(rawAccountLabel).then((ok) => {
                    if (!ok) return;
                    setCopiedAccount(true);
                    window.setTimeout(() => setCopiedAccount(false), 1600);
                  });
                }}
                style={{
                  appearance: 'none',
                  border: 'none',
                  background: 'transparent',
                  padding: 0,
                  color: 'inherit',
                  font: 'inherit',
                  fontSize: 15,
                  fontWeight: 650,
                  letterSpacing: '-0.02em',
                  cursor: 'pointer',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  maxWidth: '100%',
                }}
              >
                {displayAccount}
              </button>
            ) : (
              <span className="gb-account" style={{ fontSize: 15, fontWeight: 650, letterSpacing: '-0.02em' }}>
                {displayAccount}
              </span>
            )}

            <span
              className="gb-plan-badge"
              aria-label="套餐"
              title={planTier.rawCode ? `套餐代号：${planTier.rawCode}` : undefined}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: '2px 8px',
                borderRadius: 999,
                fontSize: 11,
                fontWeight: 650,
                lineHeight: 1.35,
                ...tierBadgeStyle(planTier.tone),
              }}
            >
              {planTier.label}
            </span>

            <span
              className="gb-hud-indicator"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 12,
                color: 'var(--text-secondary, #6e6e73)',
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 6.5,
                  height: 6.5,
                  borderRadius: '50%',
                  flexShrink: 0,
                  background:
                    hostStatus.tone === 'ok'
                      ? 'var(--gb-green, #34c759)'
                      : hostStatus.tone === 'warn'
                        ? 'var(--gb-orange, #ff9500)'
                        : 'var(--gb-gray, #8e8e93)',
                }}
              />
              <span>{hostStatus.label}</span>
            </span>

            {copiedAccount && (
              <span role="status" style={{ fontSize: 11, color: 'var(--accent-green, #16834b)', fontWeight: 600 }}>
                已复制
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '0 0 auto', flexWrap: 'wrap' }}>
            <span
              className="gb-quota-timestamp tabular"
              style={{
                fontSize: 11.5,
                color: 'var(--text-secondary, #6e6e73)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {sampledLabel}
            </span>

            {showSafeRestart && (
              <button
                type="button"
                className="gb-btn gb-safe-restart-btn"
                style={{
                  appearance: 'none',
                  border: '0.5px solid rgba(217, 119, 6, 0.42)',
                  background: 'var(--tint-amber, #fff5e4)',
                  color: 'var(--gb-warning, var(--accent-amber, #b45309))',
                  borderRadius: 8,
                  padding: '5px 10px',
                  font: 'inherit',
                  fontSize: 12,
                  fontWeight: 600,
                  lineHeight: 1.2,
                  cursor: restartingCodex ? 'default' : 'pointer',
                  opacity: restartingCodex ? 0.6 : 1,
                  whiteSpace: 'nowrap',
                }}
                disabled={Boolean(restartingCodex)}
                onClick={() => onRequestSafeRestart?.('codex')}
              >
                {restartingCodex ? '正在安全重启…' : '安全重启以连接'}
              </button>
            )}
          </div>
        </div>

        {restartingCodex?.message ? (
          <p className="gb-quota-status gb-muted" role="status" style={{ margin: '10px 0 0', color: 'var(--gb-warning, #b45309)', fontSize: 12 }}>
            {maskDiagnosticText(restartingCodex.message, masked)}
          </p>
        ) : feedbackCodex ? (
          <p
            className="gb-quota-status gb-muted"
            role={feedbackCodex.tone === 'error' ? 'alert' : 'status'}
            style={{
              margin: '10px 0 0',
              fontSize: 12,
              color:
                feedbackCodex.tone === 'error'
                  ? 'var(--gb-danger, #b91c1c)'
                  : feedbackCodex.tone === 'ok'
                    ? '#16834b'
                    : 'var(--gb-warning, #b45309)',
            }}
          >
            {maskDiagnosticText(feedbackCodex.message, masked)}
          </p>
        ) : null}

        {codexQuota?.statusMessage ? (
          <p className="gb-quota-status gb-muted" role="status" style={{ margin: '10px 0 0', color: 'var(--text-secondary, #6e6e73)', fontSize: 12, overflowWrap: 'anywhere' }}>
            {maskDiagnosticText(codexQuota.statusMessage, masked)}
          </p>
        ) : null}

        <div
          data-section="plan"
          aria-label="套餐用量"
          className={`gb-quota-grid${quotaCards.length === 1 ? ' is-single' : quotaCards.length === 3 ? ' is-triple' : ''}`}
        >
          {quotaCards.map((card) => (
            <QuotaPaceCard
              key={card.key}
              title={card.title}
              window={card.window}
              stale={card.stale}
              now={now}
            />
          ))}
        </div>

        {statusLine && (
          <p className="gb-muted" style={{ margin: '10px 0 0', color: 'var(--text-secondary, #6e6e73)', fontSize: 12 }}>
            {statusLine}
          </p>
        )}
      </section>

      <p className="gb-muted" style={{ margin: 0, fontSize: 12 }}>
        本机 Codex 用量可能包含多个账号的记录。费用按 API 价格估算，不代表订阅扣款。
      </p>
      <section className="gb-kpi-grid" aria-label="今日核心用量指标">
        <KpiCard
          label="今日 Token 用量"
          value={formatCompactTokens(analytics.today.tokens)}
          sub={`累计 ${formatCompactTokens(analytics.cumulative.tokens)} Token`}
        />
        <KpiCard
          label="今日费用估算"
          value={formatUsdExact(analytics.today.usd, masked)}
          badge={!masked && analytics.today.unpriced > 0 ? (analytics.today.usd == null ? '未计价' : '部分计价') : null}
          sub={`累计 ${formatUsdExact(analytics.cumulative.usd, masked)}`}
        />
        <KpiCard
          label="今日请求数"
          value={formatInt(analytics.today.requests)}
          sub={`累计 ${formatInt(analytics.cumulative.requests)} 次`}
        />
      </section>

      {/* Section 3: Exact 2-Column Equal-Height Bento */}
      <section className="gb-bento">
        <article className="gb-card gb-trend-card" style={{ ...cardStyle, display: 'flex', flexDirection: 'column', minHeight: 236 }}>
          <div className="gb-card-header" style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <IconBadge>
              <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                <path d="M2.5 13.5V8.5M6.5 13.5V3.5M10.5 13.5V6.5M13.5 13.5V5" stroke={BLUE} strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </IconBadge>
            <h3 className="gb-card-title" style={{ margin: 0, fontSize: 13, fontWeight: 650 }}>今日时段消耗</h3>
            <span style={{ flex: 1 }} />
            <span
              className="gb-pill"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                maxWidth: '58%',
                padding: '2px 8px',
                borderRadius: 999,
                background: peak ? 'rgba(0, 100, 220, 0.10)' : 'var(--bg-subcard, #ebedf3)',
                color: peak ? BLUE : 'var(--text-secondary, #6e6e73)',
                fontSize: 11,
                fontWeight: 650,
                fontVariantNumeric: 'tabular-nums',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {peak ? `峰值 ${peak.label} · ${formatCompactTokens(peak.tokens)}` : '24 小时分布'}
            </span>
          </div>
          <div style={{ height: 1, background: 'var(--border-subtle, rgba(0, 0, 0, 0.068))', margin: '10px 0 8px' }} />
          <UsageBarChart points={analytics.hourly} />
        </article>

        <article className="gb-card gb-models-card" style={{ ...cardStyle, display: 'flex', flexDirection: 'column', minHeight: 236 }}>
          <div className="gb-card-header" style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <IconBadge>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M8 2.2 13.8 5.2 8 8.2 2.2 5.2 8 2.2Z" stroke={BLUE} strokeWidth="1.4" strokeLinejoin="round" />
                <path d="M2.4 8.3 8 11.2l5.6-2.9M2.4 11.1 8 14l5.6-2.9" stroke={BLUE} strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </IconBadge>
            <h3 className="gb-card-title" style={{ margin: 0, fontSize: 13, fontWeight: 650 }}>今日活跃模型</h3>
            <span style={{ flex: 1 }} />
            <span
              className="gb-pill"
              style={{
                padding: '2px 8px',
                borderRadius: 999,
                background: totalModels > 0 ? 'rgba(0, 100, 220, 0.10)' : 'var(--bg-subcard, #ebedf3)',
                color: totalModels > 0 ? BLUE : 'var(--text-secondary, #6e6e73)',
                fontSize: 11,
                fontWeight: 650,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {modelsBadgeText}
            </span>
          </div>
          <div style={{ height: 1, background: 'var(--border-subtle, rgba(0, 0, 0, 0.068))', margin: '10px 0 10px' }} />

          <div className="gb-model-list" style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: 1 }}>
            {shownModels.length === 0 ? (
              <div
                className="gb-bento-empty"
                style={{
                  background: 'var(--bg-subcard, #ebedf3)',
                  border: '0.5px solid var(--border-subtle, rgba(0, 0, 0, 0.068))',
                  borderRadius: 10,
                  padding: '14px 12px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <strong style={{ display: 'block', fontSize: 12.5, fontWeight: 600 }}>今日暂无模型调用</strong>
                  <span style={{ display: 'block', marginTop: 2, fontSize: 11, color: 'var(--text-secondary, #6e6e73)' }}>
                    在 ChatGPT 或 Codex 发起请求后将在此显示
                  </span>
                </div>
                <span className="tabular" style={{ fontSize: 12, color: 'var(--text-secondary, #6e6e73)', flexShrink: 0 }}>
                  -- Token
                </span>
              </div>
            ) : (
              shownModels.map((model, index) => {
                const pct = allShares[index] ?? 0;
                const cost = formatModelUsd(model.usd, model.unpriced, masked);
                const fraction = shareBase > 0 ? model.tokens / shareBase : 0;
                return (
                  <div
                    key={model.model}
                    className="gb-model-row gb-bento-share-row"
                    style={{
                      background: 'var(--bg-subcard, #ebedf3)',
                      border: '0.5px solid var(--border-subtle, rgba(0, 0, 0, 0.068))',
                      borderRadius: 10,
                      padding: '8px 11px',
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <CopyModelIdButton modelId={model.model} host="codex" masked={masked} style={{ flex: 1 }}>
                        <strong
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontSize: 12.5,
                            fontWeight: 650,
                          }}
                        >
                          {masked ? '•••' : model.model}
                        </strong>
                      </CopyModelIdButton>
                      {cost.badge && (
                        <span
                          style={{
                            padding: '1px 6px',
                            borderRadius: 999,
                            background: 'rgba(180, 83, 9, 0.12)',
                            color: 'var(--gb-warning, #b45309)',
                            fontSize: 10.5,
                            fontWeight: 600,
                            flexShrink: 0,
                          }}
                        >
                          {cost.badge}
                        </span>
                      )}
                      <span
                        className="tabular"
                        style={{
                          fontVariantNumeric: 'tabular-nums',
                          fontWeight: 650,
                          fontSize: 12.5,
                          flexShrink: 0,
                        }}
                      >
                        {formatCompactTokens(model.tokens)} Token
                      </span>
                    </div>

                    <div
                      className="tabular"
                      style={{
                        marginTop: 3,
                        color: 'var(--text-secondary, #6e6e73)',
                        fontSize: 11,
                        fontVariantNumeric: 'tabular-nums',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      今日调用 {formatInt(model.requests)} 次 · 占比 {shareLabel(model.tokens, pct)} · {cost.text}
                    </div>

                    <div
                      style={{
                        height: 3.5,
                        marginTop: 6,
                        borderRadius: 999,
                        background: 'var(--progress-bg, #e2e4ec)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        className="gb-bento-share-fill"
                        style={{
                          width: `${Math.max(0, Math.min(100, fraction * 100))}%`,
                          height: '100%',
                          borderRadius: 999,
                          background: `linear-gradient(90deg, ${BLUE_BRIGHT}, ${BLUE})`,
                          minWidth: fraction > 0 ? 4 : 0,
                        }}
                      />
                    </div>
                  </div>
                );
              })
            )}

            <button type="button" className="gb-bento-more" onClick={onOpenUsage}>
              <IconBadge>
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M3 4.5h10M3 8h10M3 11.5h6.5" stroke={BLUE} strokeWidth="1.6" strokeLinecap="round" />
                </svg>
              </IconBadge>
              <div style={{ minWidth: 0, flex: 1 }}>
                <strong style={{ display: 'block', fontSize: 12.5, fontWeight: 650, lineHeight: 1.25 }}>
                  查看更多模型统计
                </strong>
                <span
                  style={{
                    display: 'block',
                    marginTop: 1.5,
                    fontSize: 11,
                    color: 'var(--text-secondary, #6e6e73)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  前往「用量」页查看全部历史明细
                </span>
              </div>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0, color: 'var(--text-secondary, #6e6e73)' }}>
                <path d="M6 3.8 10.2 8 6 12.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </div>
        </article>
      </section>
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  badge,
}: {
  label: string;
  value: string;
  sub: string;
  badge?: string | null;
}) {
  return (
    <article className="gb-card gb-kpi" style={{ ...cardStyle, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 6 }}>
      <div className="gb-kpi-label">{label}</div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
        <strong className="gb-kpi-value">{value}</strong>
        {badge && (
          <span
            className="gb-kpi-partial-pill"
            style={{
              padding: '2px 7px',
              borderRadius: 999,
              background: 'rgba(180, 83, 9, 0.12)',
              color: 'var(--gb-warning, #b45309)',
              fontSize: 11,
              fontWeight: 600,
              lineHeight: 1.3,
            }}
          >
            {badge}
          </span>
        )}
      </div>
      <div className="gb-kpi-detail gb-muted">{sub}</div>
    </article>
  );
}
