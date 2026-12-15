import '../styles/tray-popover.css';
import React, { useEffect, useMemo, useState } from 'react';
import type { HostId, GPTBoxStateSnapshot, QuotaSnapshot, QuotaWindow, UsageLedgerRecord } from '@gptbox/shared';
import {
  formatPlanTier,
  formatRemainingPercent,
  formatServiceDisconnectReason,
  formatWindowLabel,
  maskAccountLabel,
  maskDiagnosticText,
  pickGlanceWindows,
  quotaForHost,
  quotaHint,
  remainingPercent,
} from '../lib/privacyMask';
import { chatgptDesktopName, handleRefreshShortcut, hideCurrentTauriWindow, isWindowsDesktop } from '../lib/tauriBridge';
import { useDisplayClock } from '../lib/useDisplayClock';
import type { HostRestartFeedback, HostRestartProgress } from '../views/OverviewHostsView';
import type { LedgerSummaryResponse, LedgerTableSummary, TrayLedgerSummaries } from '../api/gptboxClient';
import { ModelProviderIcon } from './ModelProviderIcon';
import { computeQuotaPaceDisplay } from './QuotaWindowRow';

export type ActiveTrayTabKey = 'usage' | 'quota';
export type TrayTabKey = ActiveTrayTabKey | 'codex';
export type TrayLedgerStatus = 'loading' | 'ready' | 'error';

const DAY = 86_400_000;
type TrayPeriod = 'today' | '7d' | '30d' | 'all';
type TrayDim = 'tokens' | 'requests';

const TRAY_TABS: ReadonlyArray<{ id: ActiveTrayTabKey; label: string }> = [
  { id: 'usage', label: '用量' },
  { id: 'quota', label: '配额' },
];

const TRAY_PERIODS: ReadonlyArray<{ id: TrayPeriod; label: string; trendTitle: string }> = [
  { id: 'today', label: '今日', trendTitle: '今日趋势' },
  { id: '7d', label: '近 7 天', trendTitle: '近 7 天趋势' },
  { id: '30d', label: '近 30 天', trendTitle: '近 30 天趋势' },
  { id: 'all', label: '全部', trendTitle: '全部趋势' },
];

/** Map active and legacy tray tab names cleanly to GravityBox's 2-tab MenuPanelController ('usage' | 'quota'). */
export function normalizeTrayTab(tab?: string | null): ActiveTrayTabKey {
  const normalized = (tab ?? '').trim().toLowerCase();
  if (
    normalized === 'quota' ||
    normalized === 'quotas' ||
    normalized === 'overview' ||
    normalized === 'accounts'
  ) {
    return 'quota';
  }
  return 'usage';
}

interface UsageTotals {
  usd: number | null;
  tokens: number | null;
  unpriced: number;
  priceMayBePartial?: boolean;
}

interface UsageRange extends UsageTotals {
  start: number;
  end: number;
}

export interface TrayUsage {
  today: UsageTotals;
  recent: UsageTotals;
  total: UsageTotals;
  current: UsageTotals;
  days: UsageRange[];
  windows: UsageRange[];
  quotaAligned: boolean;
  topModel: string | null;
}

function finiteNonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function recordTime(record: UsageLedgerRecord): number {
  return finiteNonnegative(record.finishedAtMs) && record.finishedAtMs > 0 ? record.finishedAtMs : record.startedAtMs;
}

function tokenCount(record: UsageLedgerRecord): number | null {
  const parts = ['uncachedInput', 'cacheRead', 'cacheWrite', 'output'] as const;
  return parts.every((key) => finiteNonnegative(record.tokens?.[key]))
    ? parts.reduce((sum, key) => sum + record.tokens[key], 0)
    : null;
}

function sumUsage(records: UsageLedgerRecord[]): UsageTotals {
  if (!records.length) return { usd: null, tokens: null, unpriced: 0 };
  const priced = records.filter((record) => finiteNonnegative(record.estimatedUsd));
  const tokens = records.map(tokenCount);
  return {
    usd: priced.length ? priced.reduce((sum, record) => sum + record.estimatedUsd!, 0) : null,
    tokens: tokens.every((value) => value !== null) ? tokens.reduce<number>((sum, value) => sum + value!, 0) : null,
    unpriced: records.length - priced.length,
  };
}

function localDay(now: number, offset = 0): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return date.getTime();
}

function dedupeCodexRecords(records: UsageLedgerRecord[] | null | undefined, now: number, startMs = -Infinity): UsageLedgerRecord[] {
  const seen = new Set<string>();
  return (records ?? []).filter((record) => {
    const at = recordTime(record);
    if (record.host !== 'codex' || !Number.isFinite(at) || at < startMs || at > now) return false;
    const key = JSON.stringify([record.host, record.accountScopeId, record.id]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Host-wide local ledger totals; quota account IDs and local history scopes are not interchangeable. */
export function buildTrayUsage(
  records: UsageLedgerRecord[] | null,
  host: HostId,
  window: QuotaWindow | undefined,
  now: number,
): TrayUsage {
  const start = now - 30 * DAY;
  const seen = new Set<string>();
  const rows = (records ?? []).filter((record) => {
    const at = recordTime(record);
    if (record.host !== host || !Number.isFinite(at) || at < start || at > now) return false;
    const key = JSON.stringify([record.host, record.accountScopeId, record.id]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const range = (from: number, to: number): UsageRange => ({
    start: from,
    end: to,
    ...sumUsage(rows.filter((record) => recordTime(record) >= from && recordTime(record) < to)),
  });
  const days = Array.from({ length: 30 }, (_, index) => range(localDay(now, index - 29), localDay(now, index - 28)));
  const duration =
    window?.kind === '5h'
      ? 5 * 3_600_000
      : window?.kind === 'daily'
        ? DAY
        : window?.kind === 'weekly'
          ? 7 * DAY
          : null;
  const reset = window?.resetAtIso ? Date.parse(window.resetAtIso) : NaN;
  const quotaAligned = duration !== null && Number.isFinite(reset) && reset > now && reset - now <= duration;
  const windows: UsageRange[] = [];
  for (let index = 0; index < 4; index += 1) {
    const end = quotaAligned ? reset - index * duration! : localDay(now, 1 - index * 7);
    const from = quotaAligned ? end - duration! : localDay(now, 1 - (index + 1) * 7);
    if (from >= start && from <= now) windows.push(range(from, end));
  }
  const models = new Map<string, number>();
  for (const row of rows) {
    const tokens = tokenCount(row);
    if (row.model && row.model !== 'unknown' && tokens !== null && tokens > 0) {
      models.set(row.model, (models.get(row.model) ?? 0) + tokens);
    }
  }
  return {
    today: days[29]!,
    recent: range(now - DAY, now + 1),
    total: sumUsage(rows),
    current: quotaAligned ? range(reset - duration!, reset) : sumUsage([]),
    days,
    windows,
    quotaAligned,
    topModel: [...models].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
  };
}

/** The response is already host-scoped. Sample records must never affect these totals. */
export function buildTraySummaryUsage(
  response: LedgerSummaryResponse | undefined,
  window: QuotaWindow | undefined,
  now: number,
): TrayUsage {
  const empty = buildTrayUsage(null, 'codex', undefined, now);
  const summary = response?.summary;
  if (!summary) return empty;
  const priceMayBePartial = summary.unpricedRecords > 0;
  const allUnpriced = summary.records > 0 && summary.unpricedRecords === summary.records;
  const totals = (count: number, usd: number | null, tokens: number): UsageTotals => ({
    usd: count > 0 && !allUnpriced ? usd : null,
    tokens: count > 0 ? tokens : null,
    unpriced: 0,
    priceMayBePartial: count > 0 && priceMayBePartial,
  });
  const byDay = new Map(summary.dailySeries.map((day) => [day.date, day]));
  const days = empty.days.map((range) => {
    const date = new Date(range.start);
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const bucket = byDay.get(key);
    return { ...range, ...(bucket ? totals(bucket.turns, bucket.usd, bucket.tokens) : {}) };
  });
  const windows = empty.windows.map((range) => {
    const buckets = days.filter((day) => day.start >= range.start && day.start < range.end);
    const priced = buckets.filter((day) => day.usd !== null);
    const counted = buckets.filter((day) => day.tokens !== null);
    return {
      ...range,
      usd: priced.length ? priced.reduce((sum, day) => sum + day.usd!, 0) : null,
      tokens: counted.length ? counted.reduce((sum, day) => sum + day.tokens!, 0) : null,
      priceMayBePartial: buckets.some((day) => day.priceMayBePartial),
    };
  });
  const today = totals(summary.todayTotals.records, summary.todayTotals.estimatedUsd, summary.todayTotals.totalTokens);
  const last24h = response?.last24h;
  const duration = window?.windowSeconds ?? (window?.kind === 'daily' ? DAY / 1000 : null);
  const reset = window?.resetAtIso ? Date.parse(window.resetAtIso) : NaN;
  const currentIsToday = duration === DAY / 1000 && reset === localDay(now, 1) && reset - DAY === localDay(now);
  return {
    today,
    recent: last24h ? totals(last24h.turnCount, last24h.totalUsd, last24h.totalTokens) : empty.recent,
    total: {
      usd: summary.records && !allUnpriced ? summary.estimatedUsd : null,
      tokens: summary.records ? summary.uncachedInput + summary.cacheRead + summary.cacheWrite + summary.output : null,
      unpriced: summary.unpricedRecords,
    },
    current: currentIsToday ? today : empty.current,
    days,
    windows,
    quotaAligned: false,
    topModel:
      [...summary.byModel]
        .filter((model) => model.model !== 'unknown' && model.totalTokens > 0)
        .sort((a, b) => b.totalTokens - a.totalTokens)[0]?.model ?? null,
  };
}

function formatCostValue(
  usd: number | null,
  hasActivity: boolean,
  masked: boolean,
): string {
  if (masked) {
    return usd !== null || hasActivity ? '$•.••' : '—';
  }
  if (usd === null || !Number.isFinite(usd)) return '—';
  return `$${usd.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: usd > 0 && usd < 0.01 ? 4 : 2,
  })}`;
}

function tokensLabel(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return Math.round(value).toLocaleString('en-US');
}

function cacheRateLabel(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—';
  const clamped = Math.max(0, Math.min(1, ratio));
  return `${Number((clamped * 100).toFixed(1))}%`;
}

function relativeUpdated(iso: string | undefined, now: number): string {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at) || at <= 0 || at > now) return '尚未更新';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return '刚刚更新';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

function formatMeterCountdown(resetAtIso: string | null | undefined, now: number): string {
  if (!resetAtIso) return '重置时间 —';
  const target = Date.parse(resetAtIso);
  if (Number.isNaN(target)) return '重置时间 —';
  const diff = target - now;
  if (diff <= 0) return '已到重置时间 · 待刷新';
  if (diff < 60_000) return '即将重置';
  const totalMin = Math.floor(diff / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天 ${hours}小时后重置`;
  if (hours > 0) return `${hours}小时 ${mins}分后重置`;
  return `${mins}分钟后重置`;
}

function primaryWindow(quota?: QuotaSnapshot): QuotaWindow | undefined {
  return quota && (quota.status === 'ok' || quota.status === 'stale') ? pickGlanceWindows(quota.windows)[0] : undefined;
}

function optionalQuotaText(quota: QuotaSnapshot | undefined, key: string): string | null {
  const value = (quota as unknown as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function resolveTierDisplay(
  rawPlan: string | null,
  masked: boolean,
): { label: string; toneClass: 'is-pro' | 'is-promax' | 'is-plus' | 'is-go' | 'is-team' | 'is-pending'; rawCode: string | null } {
  const tier = formatPlanTier(rawPlan, masked);
  return {
    label: tier.label,
    toneClass: `is-${tier.tone}`,
    rawCode: tier.rawCode,
  };
}

function meterFillTone(percent: number | null): 'tone-healthy' | 'tone-good' | 'tone-warning' | 'tone-critical' {
  if (percent === null) return 'tone-healthy';
  if (percent <= 10) return 'tone-critical';
  if (percent <= 20) return 'tone-warning';
  if (percent <= 50) return 'tone-good';
  return 'tone-healthy';
}

const MenuMeterBar: React.FC<{ window?: QuotaWindow; stale?: boolean }> = ({ window, stale = false }) => {
  const percent = remainingPercent(window?.remainingFraction ?? null);
  const paceInfo = computeQuotaPaceDisplay(window, stale);
  const fillTone = meterFillTone(percent);
  return (
    <>
      <div style={{ position: 'relative' }}>
        <div
          className={`tray-quota-track${stale ? ' is-stale' : ''}${percent === null ? ' is-unknown' : ''}`}
          style={{ maskImage: paceInfo?.cutoutMask, WebkitMaskImage: paceInfo?.cutoutMask }}
          role="progressbar"
          aria-label="剩余额度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? undefined}
          aria-valuetext={
            percent === null
              ? '暂无额度数据'
              : `${stale ? '上次读取，' : ''}剩余 ${formatRemainingPercent(window!.remainingFraction)}`
          }
        >
          {percent !== null && (
            <span className={`tray-quota-fill ${fillTone}`} style={{ width: `${percent}%` }} />
          )}
          <span className="tray-quota-ticks" aria-hidden="true">
            <span className="tray-quota-tick" />
            <span className="tray-quota-tick" />
            <span className="tray-quota-tick" />
          </span>
        </div>
        {paceInfo && (
          <span
            className="tray-pace-needle"
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: `${paceInfo.position}%`,
              top: 0,
              bottom: 0,
              width: '2pt',
              transform: 'translateX(-50%)',
              background: paceInfo.color,
              pointerEvents: 'none',
            }}
          />
        )}
      </div>
      {paceInfo && (
        <p className="tray-inline-note tray-pace-summary" style={{ color: paceInfo.color }}>
          {paceInfo.summaryText}
        </p>
      )}
    </>
  );
};

export interface TrayPopoverSurfaceProps {
  tab?: TrayTabKey | string;
  onTabChange?: (tab: ActiveTrayTabKey) => void;
  stateSnapshot: GPTBoxStateSnapshot;
  ledgerRecords?: UsageLedgerRecord[] | null;
  ledgerSummaries?: TrayLedgerSummaries | null;
  fetchPeriodSummary?: (period: TrayPeriod, signal?: AbortSignal) => Promise<LedgerSummaryResponse | null>;
  ledgerStatus?: TrayLedgerStatus;
  privacyMasked: boolean;
  onTogglePrivacy: () => void;
  onRefreshQuotas: () => void;
  onRefreshUsage?: () => void;
  refreshing?: boolean;
  onOpenChatgpt?: () => void;
  onReconnect?: () => void;
  reconnecting?: boolean;
  onRequestSafeRestart?: (host: HostId) => void;
  restartingHosts?: Partial<Record<HostId, HostRestartProgress>>;
  restartFeedback?: Partial<Record<HostId, HostRestartFeedback>>;
  onOpenFullWorkbench: (
    targetView?: 'overview' | 'ledger' | 'more' | 'about',
    section?: 'quota' | 'plan' | 'cost' | 'usage',
  ) => void;
  connectionMode: 'live' | 'offline_preview';
  lastSyncError?: string | null;
}

export const TrayPopoverSurface: React.FC<TrayPopoverSurfaceProps> = ({
  tab,
  onTabChange,
  stateSnapshot,
  ledgerRecords = null,
  ledgerSummaries,
  fetchPeriodSummary,
  ledgerStatus = 'loading',
  privacyMasked,
  onTogglePrivacy,
  onRefreshQuotas,
  onRefreshUsage,
  refreshing = false,
  onOpenChatgpt,
  onReconnect,
  reconnecting = false,
  onRequestSafeRestart,
  restartingHosts,
  restartFeedback,
  onOpenFullWorkbench,
  connectionMode,
  lastSyncError,
}) => {
  const now = useDisplayClock();
  const [activeTab, setActiveTab] = useState<ActiveTrayTabKey>(() => normalizeTrayTab(tab));
  const [lastPropTab, setLastPropTab] = useState<string | undefined>(tab);
  if (tab !== lastPropTab) {
    setLastPropTab(tab);
    setActiveTab(normalizeTrayTab(tab));
  }

  const selectTab = (next: ActiveTrayTabKey) => {
    setActiveTab(next);
    onTabChange?.(next);
  };

  const [period, setPeriod] = useState<TrayPeriod>('today');
  const [dimension, setDimension] = useState<TrayDim>('tokens');
  const [modelsOpen, setModelsOpen] = useState(false);

  const live = connectionMode === 'live';
  const codexQuota = quotaForHost(stateSnapshot, 'codex');
  const codexHost = stateSnapshot.hosts.find((item) => item.host === 'codex');
  const primary = primaryWindow(codexQuota);

  const currentUsage = useMemo(
    () =>
      ledgerSummaries !== undefined
        ? buildTraySummaryUsage(ledgerSummaries?.codex, primary, now)
        : buildTrayUsage(ledgerRecords, 'codex', primary, now),
    [ledgerRecords, ledgerSummaries, primary, now],
  );

  const [periodCache, setPeriodCache] = useState<Partial<Record<TrayPeriod, LedgerSummaryResponse>>>({});
  const [generation, setGeneration] = useState(0);
  const resetPeriods = () => { setPeriodCache({}); setGeneration((n) => n + 1); };
  const refresh = () => {
    if (refreshing) return;
    if (activeTab === 'usage' && onRefreshUsage) onRefreshUsage();
    else { resetPeriods(); onRefreshQuotas(); }
  };
  useEffect(() => {
    const hidden = () => { resetPeriods(); };
    document.addEventListener('visibilitychange', hidden);
    return () => document.removeEventListener('visibilitychange', hidden);
  }, []);
  useEffect(() => { resetPeriods(); }, [ledgerSummaries]);
  useEffect(() => {
    if (!fetchPeriodSummary || periodCache[period] || document.hidden) return;
    const controller = new AbortController();
    void fetchPeriodSummary(period, controller.signal).then((result) => {
      if (result && !controller.signal.aborted) setPeriodCache((cache) => ({ ...cache, [period]: result }));
    }).catch(() => {});
    return () => controller.abort();
  }, [period, fetchPeriodSummary, generation, periodCache]);
  const exactSummary = periodCache[period]?.summary;
  const codexSummary = exactSummary ?? ledgerSummaries?.codex?.summary;

  const periodMetrics = useMemo(() => {
    const periodMeta = TRAY_PERIODS.find((p) => p.id === period) ?? TRAY_PERIODS[0]!;
    if (ledgerSummaries !== undefined || exactSummary) {
      if (!codexSummary) {
        return {
          periodMeta,
          tokens: null as number | null,
          requests: null as number | null,
          usd: null as number | null,
          badge: null as '未计价' | '部分' | null,
          hasActivity: false,
          cacheRatio: null as number | null,
        };
      }
      if (exactSummary) {
        const input = exactSummary.uncachedInput + exactSummary.cacheRead + exactSummary.cacheWrite;
        const reqs = exactSummary.records;
        const unpriced = exactSummary.unpricedRecords;
        return { periodMeta, tokens: input + exactSummary.output, requests: reqs,
          usd: reqs > 0 && unpriced !== reqs ? exactSummary.estimatedUsd : null,
          badge: (reqs > 0 && unpriced === reqs ? '未计价' : unpriced > 0 ? '部分' : null) as '未计价' | '部分' | null,
          hasActivity: reqs > 0, cacheRatio: input > 0 ? exactSummary.cacheRead / input : null };
      }
      const summaryAllUnpriced = codexSummary.records > 0 && codexSummary.unpricedRecords === codexSummary.records;
      const summaryPartial = codexSummary.records > 0 && codexSummary.unpricedRecords > 0 && !summaryAllUnpriced;
      const input30 = codexSummary.uncachedInput + codexSummary.cacheRead + codexSummary.cacheWrite;
      const fallbackRatio30 =
        codexSummary.cacheHitRatio ?? (input30 > 0 ? codexSummary.cacheRead / input30 : null);

      if (period === 'today') {
        const reqs = codexSummary.todayTotals.records;
        const tokens = reqs > 0 ? codexSummary.todayTotals.totalTokens : 0;
        const todayUnpriced = (codexSummary.todayTotals as typeof codexSummary.todayTotals & { unpricedRecords?: number }).unpricedRecords ?? 0;
        const usd = reqs > 0 && todayUnpriced !== reqs ? codexSummary.todayTotals.estimatedUsd : null;
        const todayInput =
          codexSummary.todayTotals.uncachedInput +
          codexSummary.todayTotals.cacheRead +
          codexSummary.todayTotals.cacheWrite;
        const cacheRatio = todayInput > 0 ? codexSummary.todayTotals.cacheRead / todayInput : null;
        const unpriced = (codexSummary.todayTotals as typeof codexSummary.todayTotals & { unpricedRecords?: number }).unpricedRecords ?? 0;
        const badge = (reqs > 0 && unpriced === reqs ? '未计价' : unpriced > 0 ? '部分' : null) as '未计价' | '部分' | null;
        return { periodMeta, tokens, requests: reqs, usd, badge, hasActivity: reqs > 0, cacheRatio };
      }

      if (period === '7d') {
        const last7Series = codexSummary.dailySeries.slice(-7);
        const last7Ranges = currentUsage.days.slice(-7);
        const reqs = last7Series.reduce((sum, d) => sum + d.turns, 0);
        const tokens = reqs > 0 ? last7Series.reduce((sum, d) => sum + d.tokens, 0) : 0;
        const priced = last7Ranges.filter((d) => d.usd !== null);
        const usd = reqs > 0 && !summaryAllUnpriced && priced.length ? priced.reduce((sum, d) => sum + d.usd!, 0) : null;
        const input7 = last7Series.reduce((sum, d) => sum + d.uncachedInput + d.cacheRead + d.cacheWrite, 0);
        const cache7 = last7Series.reduce((sum, d) => sum + d.cacheRead, 0);
        const cacheRatio = input7 > 0 ? cache7 / input7 : null;
        const badge: '未计价' | '部分' | null =
          reqs > 0 && (summaryAllUnpriced || usd === null)
            ? '未计价'
            : reqs > 0 && summaryPartial
              ? '部分'
              : null;
        return { periodMeta, tokens, requests: reqs, usd, badge, hasActivity: reqs > 0, cacheRatio };
      }

      if (period === 'all') {
        const totals = codexSummary.allTimeTotals as typeof codexSummary.allTimeTotals & { unpricedRecords?: number; uncachedInput?: number; cacheRead?: number; cacheWrite?: number };
        const reqs = totals.records;
        const tokens = totals.totalTokens;
        const unpriced = totals.unpricedRecords ?? 0;
        const usd = reqs > 0 && unpriced !== reqs ? totals.estimatedUsd : null;
        const input = (totals.uncachedInput ?? 0) + (totals.cacheRead ?? 0) + (totals.cacheWrite ?? 0);
        const cacheRatio = input > 0 ? (totals.cacheRead ?? 0) / input : null;
        const badge = (reqs > 0 && unpriced === reqs ? '未计价' : unpriced > 0 ? '部分' : null) as '未计价' | '部分' | null;
        return { periodMeta, tokens, requests: reqs, usd, badge, hasActivity: reqs > 0, cacheRatio };
      }

      // '30d'
      const reqs = codexSummary.records;
      const tokens = reqs > 0 ? (currentUsage.total.tokens ?? 0) : 0;
      const usd = currentUsage.total.usd;
      const cacheRatio = reqs > 0 ? (fallbackRatio30 ?? 0) : null;
      const badge: '未计价' | '部分' | null =
        reqs > 0 && (summaryAllUnpriced || usd === null)
          ? '未计价'
          : reqs > 0 && summaryPartial
            ? '部分'
            : null;
      return { periodMeta, tokens, requests: reqs, usd, badge, hasActivity: reqs > 0, cacheRatio };
    }

    // Fallback when ledgerRecords prop is supplied without ledgerSummaries
    if (!ledgerRecords) {
      return {
        periodMeta,
        tokens: null as number | null,
        requests: null as number | null,
        usd: null as number | null,
        badge: null as '未计价' | '部分' | null,
        hasActivity: false,
        cacheRatio: null as number | null,
      };
    }

    const startMs =
      period === 'today'
        ? localDay(now)
        : period === '7d'
          ? localDay(now, -6)
          : period === '30d'
            ? now - 30 * DAY
            : -Infinity;
    const rows = dedupeCodexRecords(ledgerRecords, now, startMs);
    const reqs = rows.length;
    const summed = sumUsage(rows);
    const tokens = reqs === 0 ? 0 : summed.tokens;
    let totalInput = 0;
    let totalCacheRead = 0;
    for (const r of rows) {
      if (
        finiteNonnegative(r.tokens?.uncachedInput) &&
        finiteNonnegative(r.tokens?.cacheRead) &&
        finiteNonnegative(r.tokens?.cacheWrite)
      ) {
        totalInput += r.tokens.uncachedInput + r.tokens.cacheRead + r.tokens.cacheWrite;
        totalCacheRead += r.tokens.cacheRead;
      }
    }
    const cacheRatio = totalInput > 0 ? totalCacheRead / totalInput : reqs > 0 ? 0 : null;
    const badge: '未计价' | '部分' | null =
      reqs > 0 && summed.usd === null && summed.unpriced > 0
        ? '未计价'
        : reqs > 0 && summed.usd !== null && summed.unpriced > 0
          ? '部分'
          : null;
    return { periodMeta, tokens, requests: reqs, usd: summed.usd, badge, hasActivity: reqs > 0, cacheRatio };
  }, [exactSummary, period, ledgerSummaries, codexSummary, currentUsage, ledgerRecords, now]);

  const trend = useMemo(
    () => buildTrendPoints(codexSummary, ledgerRecords, period, now),
    [codexSummary, ledgerRecords, period, now],
  );

  const models = useMemo(
    () => collectCodexModels(exactSummary ? { ...exactSummary, todayByModel: exactSummary.byModel } : codexSummary, ledgerSummaries !== undefined ? null : ledgerRecords, period, now),
    [codexSummary, ledgerSummaries, ledgerRecords, period, now],
  );

  const quotaSlots = useMemo(() => {
    const windows = codexQuota?.windows ?? [];
    const baseStale = !live || codexQuota?.status === 'stale';
    const w5h = windows.find((w) => w.kind === '5h');
    const wWeekly = windows.find((w) => w.kind === 'weekly');
    const extras = windows.filter((w) => w !== w5h && w !== wWeekly);
    const items: Array<{ key: string; label: string; window?: QuotaWindow }> =
      windows.length === 0
        ? [
            { key: '5h', label: '5 小时', window: undefined },
            { key: 'weekly', label: '每周', window: undefined },
          ]
        : [
            ...(w5h ? [{ key: '5h', label: formatWindowLabel(w5h), window: w5h }] : []),
            ...(wWeekly ? [{ key: 'weekly', label: formatWindowLabel(wWeekly), window: wWeekly }] : []),
            ...extras.map((w, idx) => ({
              key: `extra-${w.kind}-${idx}`,
              label: formatWindowLabel(w),
              window: w,
            })),
          ];
    return items.map((item) => ({
      ...item,
      stale: baseStale || Boolean(item.window?.resetAtIso && Date.parse(item.window.resetAtIso) <= now),
    }));
  }, [codexQuota, live, now]);

  const email = codexQuota?.accountLabel?.match(/[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/i)?.[0];
  const rawPlan =
    optionalQuotaText(codexQuota, 'planName') ??
    optionalQuotaText(codexQuota, 'plan') ??
    optionalQuotaText(codexQuota, 'subscriptionTier') ??
    optionalQuotaText(codexQuota, 'tier');
  const tierDisplay = resolveTierDisplay(rawPlan, privacyMasked);

  const restarting = restartingHosts?.codex;
  const feedback = restartFeedback?.codex;
  const eligibleCdp = codexHost?.capabilities ? codexHost.capabilities.includes('cdp_hud') : true;
  const canRestart = Boolean(
    live &&
      eligibleCdp &&
      codexHost?.installed !== false &&
      codexHost?.running &&
      codexHost.needsSafeRestartForCdp &&
      !codexHost.cdpConnected,
  );

  const openTarget = (view: 'overview' | 'ledger', section: 'quota' | 'usage') => {
    try {
      window.localStorage.setItem('gptbox.workbenchSection', section);
    } catch {
      // Ignore storage errors in restricted webviews.
    }
    onOpenFullWorkbench(view, section);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.repeat &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        if (document.querySelector('[role="dialog"]')) return;
        event.preventDefault();
        resetPeriods();
        void hideCurrentTauriWindow();
        return;
      }
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]')) {
        return;
      }
      if (handleRefreshShortcut(event, refresh)) return;
      if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.repeat) return;
      const key = event.key.toLowerCase();
      if (event.shiftKey && key === 'm') {
        event.preventDefault();
        onTogglePrivacy();
        return;
      }
      if (event.shiftKey) return;
      if (event.key === ',') {
        event.preventDefault();
        onOpenFullWorkbench('more');
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [activeTab, refreshing, onRefreshUsage, onRefreshQuotas, onTogglePrivacy, onOpenFullWorkbench]);

  const windows = isWindowsDesktop();
  const privacyTitle = privacyMasked ? '关闭隐私遮罩' : '开启隐私遮罩';
  const accountText =
    email || codexQuota?.accountLabel
      ? maskAccountLabel(email || codexQuota!.accountLabel, privacyMasked)
      : '尚未登录 ChatGPT';
  const liveDotClass =
    live && codexQuota?.status === 'ok'
      ? 'is-live'
      : !live || codexQuota?.status === 'stale' || codexQuota?.status === 'auth_required'
        ? 'is-warn'
        : '';

  return (
    <div
      className="tray-popover-frame gb-menu-panel tray-popover-372x500"
      data-platform={windows ? 'windows' : undefined}
      data-testid="tray-popover-frame"
    >
      <h1 className="tray-sr-only">GPTBox</h1>

      {/* Top Header Bar: MenuSegmentedTabsView + 26x26 Privacy & Refresh Icon Buttons */}
      <header className="gb-tray-header">
        <div
          className="gb-segmented-tabs"
          role="tablist"
          aria-label={windows ? '系统托盘一级分页' : '菜单栏一级分页'}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
              event.preventDefault();
              selectTab(activeTab === 'usage' ? 'quota' : 'usage');
            }
          }}
        >
          {TRAY_TABS.map((item) => (
            <button
              key={item.id}
              id={`tray-tab-${item.id}`}
              type="button"
              role="tab"
              className="gb-segmented-tab"
              aria-selected={activeTab === item.id}
              aria-controls={`tray-panel-${item.id}`}
              tabIndex={activeTab === item.id ? 0 : -1}
              onClick={() => selectTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="gb-tray-header-actions tray-action-list">
          <button
            type="button"
            className="gb-tray-icon-btn"
            aria-pressed={privacyMasked}
            aria-label={privacyTitle}
            title={privacyTitle}
            onClick={onTogglePrivacy}
          >
            {privacyMasked ? (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M2.2 2.2 13.8 13.8M6.5 6.6a2.1 2.1 0 0 0 2.9 2.9M4.1 4.4C2.8 5.3 1.9 6.6 1.4 8c1.1 2.9 3.7 4.7 6.6 4.7 1.2 0 2.4-.3 3.4-.9M7.2 3.4c.3 0 .5-.1.8-.1 2.9 0 5.5 1.8 6.6 4.7-.4 1-1 2-1.9 2.8"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M1.4 8c1.1-2.9 3.7-4.7 6.6-4.7S13.5 5.1 14.6 8c-1.1 2.9-3.7 4.7-6.6 4.7S2.5 10.9 1.4 8Z"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinejoin="round"
                />
                <circle cx="8" cy="8" r="2.1" stroke="currentColor" strokeWidth="1.35" />
              </svg>
            )}
            <span className="tray-sr-only">{privacyTitle}</span>
          </button>

          <button
            type="button"
            className={`gb-tray-icon-btn${refreshing ? ' is-refreshing' : ''}`}
            aria-label="刷新"
            aria-busy={refreshing}
            title={windows ? '刷新 (Ctrl+R / F5)' : '刷新 (⌘R)'}
            onClick={refresh}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M13.2 5.4A5.5 5.5 0 1 0 13.5 9M13.4 2.4v3.1h-3.1"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span className="tray-sr-only">刷新</span>
          </button>
        </div>
      </header>

      {/* Scrollable Body with Silent Hidden Thumb */}
      <div className="tray-body tray-scroll-body" tabIndex={0}>
        {activeTab === 'usage' ? (
          <section
            id="tray-panel-usage"
            role="tabpanel"
            aria-labelledby="tray-tab-usage"
            className="gb-tab-panel"
          >
            {/* Control Strip: Period + Dimension */}
            <div className="gb-control-strip">
              <div className="tray-period-switch" role="radiogroup" aria-label="用量统计时间范围">
                {TRAY_PERIODS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={period === item.id}
                    onClick={() => setPeriod(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <div className="tray-dim-switch" role="radiogroup" aria-label="趋势图统计维度">
                <button
                  type="button"
                  role="radio"
                  aria-checked={dimension === 'tokens'}
                  onClick={() => setDimension('tokens')}
                >
                  Token
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={dimension === 'requests'}
                  onClick={() => setDimension('requests')}
                >
                  请求
                </button>
              </div>
            </div>

            {/* 2x2 Metric Tiles (MenuMetricTileView) */}
            <dl className="gb-metric-grid tray-metrics-grid">
              <div className="gb-metric-tile">
                <dt>
                  <span>Token 用量</span>
                </dt>
                <dd className="tabular">{tokensLabel(periodMetrics.tokens)}</dd>
              </div>
              <div className="gb-metric-tile">
                <dt>
                  <span>请求数</span>
                </dt>
                <dd className="tabular">
                  {periodMetrics.requests === null
                    ? '—'
                    : `${periodMetrics.requests.toLocaleString('zh-CN')} 次`}
                </dd>
              </div>
              <div className="gb-metric-tile">
                <dt>
                  <span>API 费用估算</span>
                  {!privacyMasked && periodMetrics.badge && (
                    <span className="gb-metric-badge">{periodMetrics.badge}</span>
                  )}
                </dt>
                <dd className="tabular">
                  {formatCostValue(periodMetrics.usd, periodMetrics.hasActivity, privacyMasked)}
                </dd>
              </div>
              <div className="gb-metric-tile">
                <dt>
                  <span>缓存命中率</span>
                </dt>
                <dd className="tabular">{cacheRateLabel(periodMetrics.cacheRatio)}</dd>
              </div>
            </dl>

            {/* Trend Bar Chart (MenuTrendChartView) */}
            <MenuTrendChartView
              title={periodMetrics.periodMeta.trendTitle}
              points={trend}
              dimension={dimension}
              masked={privacyMasked}
            />

            {/* Model Usage List (MenuModelUsageItemView) */}
            <MenuModelUsageListView
              models={models}
              expanded={modelsOpen}
              masked={privacyMasked}
              onToggle={() => setModelsOpen((open) => !open)}
            />

            {ledgerStatus !== 'ready' && (
              <p className="tray-ledger-status" role="status">
                {ledgerStatus === 'loading' ? '正在读取统计…' : '用量暂未读取完整，请刷新重试。'}
              </p>
            )}
          </section>
        ) : (
          <section
            id="tray-panel-quota"
            role="tabpanel"
            aria-labelledby="tray-tab-quota"
            className="gb-tab-panel"
          >
            {/* Current Account Header Card */}
            <div className="gb-tray-card gb-account-card tray-account">
              <div className="gb-account-avatar">
                <ModelProviderIcon model="gpt-5" host="codex" size={18} />
              </div>
              <div className="gb-account-info">
                <div className="gb-account-top">
                  <span className="gb-account-email">{accountText}</span>
                  <span
                    className={`gb-tier-badge tray-plan-badge ${tierDisplay.toneClass}`}
                    aria-label="套餐"
                    title={tierDisplay.rawCode ? `套餐代号：${tierDisplay.rawCode}` : undefined}
                  >
                    {tierDisplay.label}
                  </span>
                </div>
                <div className="gb-account-sub">
                  <span className={`gb-live-dot ${liveDotClass}`} aria-hidden="true" />
                  <span>
                    {!live ? '本机服务离线 · ' : ''}
                    {relativeUpdated(codexQuota?.fetchedAtIso, now)}
                    {(!live || codexQuota?.status === 'stale') && primary ? ' · 待刷新' : ''}
                  </span>
                </div>
              </div>
            </div>

            {!live && (
              <div className="gb-amber-banner" role="status">
                <div className="gb-amber-banner-copy">
                  <strong>本机服务离线</strong>
                  <span>
                    {formatServiceDisconnectReason(
                      lastSyncError,
                      stateSnapshot.quotas.length > 0,
                      privacyMasked,
                    )}
                  </span>
                </div>
                <button
                  type="button"
                  className="gb-amber-btn"
                  disabled={reconnecting}
                  onClick={onReconnect ?? onRefreshQuotas}
                >
                  {reconnecting ? '正在重连…' : '重新连接'}
                </button>
              </div>
            )}

            {/* Conditional Safe Restart Banner */}
            {live && eligibleCdp && restarting && (
              <div className="gb-amber-banner" role="status">
                <div className="gb-amber-banner-copy">
                  <strong>正在安全重启…</strong>
                  <span>{maskDiagnosticText(restarting.detail, privacyMasked)}</span>
                </div>
              </div>
            )}
            {canRestart && !restarting && onRequestSafeRestart && (
              <div className="gb-amber-banner">
                <div className="gb-amber-banner-copy">
                  <strong>未开启调试端口</strong>
                  <span>安全重启 {chatgptDesktopName()} 后可开启对话状态栏</span>
                </div>
                <button
                  type="button"
                  className="gb-amber-btn tray-restart-link"
                  onClick={() => onRequestSafeRestart('codex')}
                >
                  安全重启以连接
                </button>
              </div>
            )}
            {eligibleCdp && !restarting && feedback && (
              <p
                className={`tray-inline-note tone-${feedback.tone}`}
                role={feedback.tone === 'error' ? 'alert' : 'status'}
              >
                {maskDiagnosticText(feedback.message, privacyMasked)}
              </p>
            )}

            {/* Quota Meter Rows (MenuMeterRow + MenuMeterBar) */}
            <div className="gb-tray-card gb-meter-list tray-primary-quota" aria-label="实时配额">
              {quotaSlots.map((slot) => {
                const pct = remainingPercent(slot.window?.remainingFraction ?? null);
                const pctTone =
                  pct !== null && pct <= 10
                    ? ' tone-critical'
                    : pct !== null && pct <= 20
                      ? ' tone-warning'
                      : '';
                return (
                  <div key={slot.key} className="gb-meter-row">
                    <div className="gb-meter-head tray-quota-heading">
                      <span className="gb-meter-title">
                        <span className="gb-meter-label">{slot.label}</span>
                        <strong className={`gb-meter-pct tabular${pctTone}`}>
                          剩余 {formatRemainingPercent(slot.window?.remainingFraction ?? null)}
                        </strong>
                      </span>
                      <span className="gb-meter-reset tabular">
                        {formatMeterCountdown(slot.window?.resetAtIso, now)}
                      </span>
                    </div>
                    <MenuMeterBar window={slot.window} stale={slot.stale} />
                  </div>
                );
              })}
            </div>

            {(!primary || !live || codexQuota?.status === 'stale' || codexQuota?.status === 'auth_required' || codexQuota?.statusMessage) && (
              <p className="tray-inline-note">
                {codexQuota?.statusMessage
                  ? maskDiagnosticText(codexQuota.statusMessage, privacyMasked)
                  : (!live || codexQuota?.status === 'stale') && primary
                    ? '显示上次读取的额度，请刷新后查看。'
                    : maskDiagnosticText(quotaHint(codexQuota, codexHost), privacyMasked)}
              </p>
            )}
          </section>
        )}
      </div>

      {/* Single-Row 38px Footer (MenuPanelFooterHostView) */}
      <footer className="gb-tray-footer" aria-label="浮窗底部栏">
        <div className="gb-footer-left">
          <span
            className={`gb-footer-dot status-dot ${live ? 'is-live status-dot-live' : 'is-offline status-dot-offline'}`}
            title={live ? '本机服务已连接' : '本机服务未连接'}
            aria-hidden="true"
          />
          <button
            type="button"
            className="gb-footer-btn"
            onClick={() => {
              if (onOpenChatgpt) onOpenChatgpt();
              else onOpenFullWorkbench('overview');
            }}
          >
            打开 ChatGPT
          </button>
          <button
            type="button"
            className="gb-footer-btn gb-footer-gear"
            aria-label="设置"
            title={windows ? '设置 (Ctrl+,)' : '设置 (⌘,)'}
            onClick={() => onOpenFullWorkbench('more')}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="2.1" stroke="currentColor" strokeWidth="1.35" />
              <path
                d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
              />
            </svg>
            <span className="tray-sr-only">设置</span>
          </button>
        </div>

        {activeTab === 'usage' ? (
          <button
            type="button"
            className="gb-footer-link"
            onClick={() => openTarget('ledger', 'usage')}
          >
            打开用量页 ↗
          </button>
        ) : (
          <button
            type="button"
            className="gb-footer-link"
            onClick={() => openTarget('overview', 'quota')}
          >
            打开总览页 ↗
          </button>
        )}
      </footer>
    </div>
  );
};

function buildTrendPoints(
  summary: (LedgerTableSummary & { todayByModel?: LedgerTableSummary['byModel'] }) | null | undefined,
  records: UsageLedgerRecord[] | null | undefined,
  period: TrayPeriod,
  now: number,
): Array<{ label: string; tokens: number; requests: number; future: boolean }> {
  if (summary) {
    if (period === 'today') {
      const hour = new Date(now).getHours();
      return summary.hourlyToday.map((bucket) => ({
        label: `${String(bucket.hour).padStart(2, '0')}时`,
        tokens: bucket.tokens,
        requests: bucket.turns,
        future: bucket.hour > hour,
      }));
    }
    const days =
      period === '7d'
        ? summary.dailySeries.slice(-7)
        : period === '30d'
          ? summary.dailySeries.slice(-30)
          : summary.dailySeries;
    return days.map((day) => ({
      label: day.date.slice(5),
      tokens: day.tokens,
      requests: day.turns,
      future: false,
    }));
  }

  const codexRows = dedupeCodexRecords(records, now);
  if (period === 'today') {
    const start = localDay(now);
    const currentHour = new Date(now).getHours();
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      label: `${String(hour).padStart(2, '0')}时`,
      tokens: 0,
      requests: 0,
      future: hour > currentHour,
    }));
    for (const row of codexRows) {
      const at = recordTime(row);
      if (at < start || at >= start + DAY) continue;
      const h = new Date(at).getHours();
      hours[h]!.tokens += tokenCount(row) ?? 0;
      hours[h]!.requests += 1;
    }
    return hours;
  }

  const countDays = period === '7d' ? 7 : 30;
  return Array.from({ length: countDays }, (_, idx) => {
    const dayStart = localDay(now, idx - (countDays - 1));
    const dayEnd = dayStart + DAY;
    const d = new Date(dayStart);
    const label = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const slice = codexRows.filter((r) => recordTime(r) >= dayStart && recordTime(r) < dayEnd);
    return {
      label,
      tokens: slice.reduce((sum, r) => sum + (tokenCount(r) ?? 0), 0),
      requests: slice.length,
      future: false,
    };
  });
}

function collectCodexModels(
  summary: (LedgerTableSummary & { todayByModel?: LedgerTableSummary['byModel'] }) | null | undefined,
  records: UsageLedgerRecord[] | null | undefined,
  period: TrayPeriod,
  now: number,
): Array<{ model: string; host: HostId; totalTokens: number; turns: number }> {
  if (summary) {
    if (period === 'today') {
      const todayByModel = (summary as LedgerTableSummary & { todayByModel?: LedgerTableSummary['byModel'] }).todayByModel;
      if (summary.todayTotals.records === 0) return [];
      summary = { ...summary, byModel: todayByModel ?? [], byModelEffort: [] };
    }
    if (summary.byModel?.length) {
      return summary.byModel
        .filter((m) => (!m.host || m.host === 'codex') && m.model !== 'unknown' && (m.totalTokens > 0 || m.turns > 0))
        .map((m) => ({ model: m.model, host: 'codex' as const, totalTokens: m.totalTokens, turns: m.turns }))
        .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.model.localeCompare(b.model));
    }
    if (summary.byModelEffort?.length) {
      const merged = new Map<string, { model: string; host: HostId; totalTokens: number; turns: number }>();
      for (const item of summary.byModelEffort) {
        if ((item.host && item.host !== 'codex') || !item.model || item.model === 'unknown') continue;
        const prev = merged.get(item.model) ?? { model: item.model, host: 'codex', totalTokens: 0, turns: 0 };
        prev.totalTokens += item.totalTokens;
        prev.turns += item.turns;
        merged.set(item.model, prev);
      }
      return [...merged.values()]
        .filter((m) => m.totalTokens > 0 || m.turns > 0)
        .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.model.localeCompare(b.model));
    }
    return [];
  }

  const startMs =
    period === 'today'
      ? localDay(now)
      : period === '7d'
        ? localDay(now, -6)
        : period === '30d'
          ? now - 30 * DAY
          : -Infinity;
  const map = new Map<string, { model: string; host: HostId; totalTokens: number; turns: number }>();
  for (const row of dedupeCodexRecords(records, now, startMs)) {
    if (!row.model || row.model === 'unknown') continue;
    const tok = tokenCount(row) ?? 0;
    const prev = map.get(row.model) ?? { model: row.model, host: 'codex', totalTokens: 0, turns: 0 };
    prev.totalTokens += tok;
    prev.turns += 1;
    map.set(row.model, prev);
  }
  return [...map.values()]
    .filter((m) => m.totalTokens > 0 || m.turns > 0)
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || a.model.localeCompare(b.model));
}

const MenuTrendChartView: React.FC<{
  title: string;
  points: Array<{ label: string; tokens: number; requests: number; future: boolean }>;
  dimension: TrayDim;
  masked: boolean;
}> = ({ title, points, dimension, masked }) => {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const values = points.map((point) => (dimension === 'tokens' ? point.tokens : point.requests));
  const maximum = values.reduce((max, value) => Math.max(max, value), 0);

  const formatHover = (point: { label: string; tokens: number; requests: number; future: boolean }) => {
    if (point.future) return `${point.label} · 尚未到达`;
    if (dimension === 'tokens') return `${point.label} · ${tokensLabel(point.tokens)} Token`;
    return `${point.label} · ${point.requests.toLocaleString('zh-CN')} 次请求`;
  };

  const activePoint = hoveredIndex !== null ? points[hoveredIndex] : undefined;
  const readout = masked
    ? '•••'
    : activePoint
      ? formatHover(activePoint)
      : maximum > 0
        ? dimension === 'tokens'
          ? `峰值 ${tokensLabel(maximum)} Token`
          : `峰值 ${maximum.toLocaleString('zh-CN')} 次请求`
        : '当前时段无消耗';

  return (
    <div className="gb-tray-card">
      <figure
        className="gb-trend-figure tray-usage-trend"
        aria-label={(isWindowsDesktop() ? '系统托盘' : '菜单栏') + (dimension === 'tokens' ? ' Token 用量趋势图' : '请求数趋势图')}
      >
        <figcaption className="gb-card-header">
          <h2>{title}</h2>
          <span className="gb-card-meta tabular" data-testid="tray-trend-readout">
            {readout}
          </span>
        </figcaption>

        <div
          className={`gb-trend-bars${masked ? ' is-masked' : ''}${hoveredIndex !== null ? ' is-has-hover' : ''}`}
          onMouseLeave={() => setHoveredIndex(null)}
        >
          {masked ? (
            <span className="tray-chart-empty">用量图表已隐藏</span>
          ) : (
            points.map((point, index) => {
              const value = values[index] ?? 0;
              const isFuture = point.future;
              const isEmpty = !isFuture && value <= 0;
              const isHovered = hoveredIndex === index;
              const heightPct = !isFuture && value > 0 && maximum > 0 ? Math.max(6, (value / maximum) * 100) : 0;
              const tip = formatHover(point);
              return (
                <div
                  key={`${point.label}-${index}`}
                  className={`gb-trend-slot tray-trend-day${isFuture ? ' is-future' : ''}${isEmpty ? ' is-empty' : ''}${isHovered ? ' is-hovered' : ''}`}
                  aria-label={tip}
                  data-tooltip={tip}
                  onMouseEnter={() => setHoveredIndex(index)}
                >
                  <span
                    className="gb-trend-bar"
                    style={heightPct > 0 ? { height: `${heightPct}%` } : undefined}
                  />
                </div>
              );
            })
          )}
        </div>
      </figure>
    </div>
  );
};

const MenuModelUsageListView: React.FC<{
  models: Array<{ model: string; host: HostId; totalTokens: number; turns: number }>;
  expanded: boolean;
  masked: boolean;
  onToggle: () => void;
}> = ({ models, expanded, masked, onToggle }) => {
  const shown = expanded ? models : models.slice(0, 3);
  const hidden = Math.max(0, models.length - 3);
  const maxTokens = models.reduce((max, item) => Math.max(max, item.totalTokens), 0);

  return (
    <div className="gb-tray-card tray-model-block">
      <div className="gb-card-header">
        <h2>模型用量</h2>
        <span className="gb-card-meta">{models.length ? `${models.length} 个模型` : '暂无记录'}</span>
      </div>

      {shown.length === 0 ? (
        <p className="tray-inline-note" style={{ marginTop: 6 }}>
          当前时间范围暂无模型调用记录
        </p>
      ) : (
        <ul className="tray-model-list">
          {shown.map((model) => {
            const pct = maxTokens > 0 ? Math.max(4, Math.round((model.totalTokens / maxTokens) * 100)) : 0;
            return (
              <li key={`${model.host}:${model.model}`} className="gb-model-item">
                <div className="gb-model-row-top">
                  <ModelProviderIcon model={model.model} host="codex" size={14} />
                  <span className="gb-model-name">{masked ? '•••' : model.model}</span>
                  <strong className="gb-model-tokens tabular">{tokensLabel(model.totalTokens)}</strong>
                </div>
                {!masked && (
                  <div className="gb-model-bar-track" aria-hidden="true">
                    <span className="gb-model-bar-fill" style={{ width: `${pct}%` }} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {hidden > 0 && (
        <button type="button" className="tray-model-expand" onClick={onToggle}>
          {expanded ? '收起其余模型' : `展开其余 ${hidden} 个模型`}
        </button>
      )}
    </div>
  );
};
