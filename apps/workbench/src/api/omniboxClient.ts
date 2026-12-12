import {
  LOOPBACK_API_PATHS,
  type HostId,
  type HudMetricsPayload,
  type LedgerAllTimeTotals,
  type LedgerDailyBucket,
  type LedgerHourlyBucket,
  type LedgerModelUsage,
  type LedgerTodayTotals,
  type MaintenanceCleanResult,
  type MaintenancePurgeResult,
  type MaintenanceScanResult,
  type MaintenanceUndoResult,
  type OmniBoxStateSnapshot,
  type PricingSheet,
  type ProxyMode,
  type ProxyStatus,
  type RefreshMode,
  type RevalueMode,
  type RevaluePreview,
  type RevalueResult,
  type UsageEventsPage,
  type UsageLedgerRecord,
  type TrayUsageSummary,
} from '@omnibox/shared';

export interface LoopbackClientConfig {
  baseUrl: string;
  accessToken: string;
}

const HOST_IDS: HostId[] = ['codex', 'antigravity', 'gemini', 'cursor-grok'];

function isHostId(value: unknown): value is HostId {
  return typeof value === 'string' && HOST_IDS.includes(value as HostId);
}

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asCount(value: unknown): number {
  return Math.max(0, Math.round(asFiniteNumber(value) ?? 0));
}

export interface LedgerModelEffortRow {
  key: string;
  host: HostId;
  model: string;
  effort: string;
  turns: number;
  totalTokens: number;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  totalInput: number;
  usd: number | null;
  savedUsd: number | null;
  avgTps: number | null;
  tpsSamples: number | null;
  unpricedRecords: number;
}

export interface LedgerTableSummary {
  ledgerRevision?: string;
  records: number;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoningOutput: number;
  estimatedUsd: number | null;
  estimatedSavedUsd: number | null;
  unpricedRecords: number;
  medianTps: number | null;
  peakTps: number | null;
  byModelEffort: LedgerModelEffortRow[];
  /** Local today, always 24 hours (0..23), independent of the requested window. */
  hourlyToday: LedgerHourlyBucket[];
  /** Present when the requested span is a single local day. */
  hourlySeries?: LedgerHourlyBucket[];
  /** Ascending local `YYYY-MM-DD` buckets for the requested window, zero-filled by the server. */
  dailySeries: LedgerDailyBucket[];
  /** Valid output-speed samples in the requested window, or null when the server omitted the count. */
  tpsSamples: number | null;
  /** Merged by host and model, `usd` desc then `totalTokens` desc. */
  byModel: LedgerModelUsage[];
  cacheHitRatio: number | null;
  weightedAvgTps: number | null;
  allTimeTotals: LedgerAllTimeTotals & { unpricedRecords?: number; unpricedRecordsProvided?: boolean };
  todayTotals: LedgerTodayTotals & { unpricedRecords?: number; unpricedRecordsProvided?: boolean };
  todayByModel?: LedgerModelUsage[];
}

/** today, 7d and 30d use local calendar days. 24h is rolling. `all` is the full ledger. */
export type LedgerSummaryWindow = 'today' | '24h' | '7d' | '30d' | 'all';

export interface LedgerSummaryResponse {
  records: UsageLedgerRecord[];
  totalRecords: number;
  last24h?: TrayUsageSummary;
  summary: LedgerTableSummary | null;
  /** Cursor 本月计划计量，与账本周期及 API 牌价估算分列。 */
  cursorMeteredUsd: number | null;
}

export interface LedgerFilters {
  model?: string;
  effort?: string;
  includeSubagents?: boolean;
  /** Inclusive ISO date (`YYYY-MM-DD`) or epoch milliseconds. */
  from?: string;
  /** Inclusive ISO date (`YYYY-MM-DD`) or epoch milliseconds. */
  to?: string;
  /** `all`、`local` 或 `ssh:<host>`。缺省表示不按环境过滤。 */
  environment?: string;
  /** `all`、`cli`（Codex CLI）或 `desktop`（ChatGPT / Codex Desktop）。 */
  clientSource?: 'all' | 'cli' | 'desktop';
}

export interface LedgerEventsQuery extends LedgerFilters {
  host?: HostId | 'all';
  window?: LedgerSummaryWindow | string;
  range?: string;
  offset?: number;
  limit?: number;
  snapshotAtMs?: number;
  freezeInserts?: boolean;
  ledgerRevision?: string;
}

export type TrayLedgerSummaries = Partial<Record<HostId, LedgerSummaryResponse>>;

export type CdpRuntimeStatusResponse = import('@omnibox/shared').CdpRuntimeStatus & {
  cursorI18nState?: import('@omnibox/shared').CdpRuntimeStatus['antigravityI18nState'];
};

export interface WorkbenchSettings {
  refreshMode?: RefreshMode;
  privacyMasked?: boolean;
  hudEnabled?: boolean;
}

export type InterfaceSettingKey = 'hudEnabled';

export const DEFAULT_INTERFACE_SETTINGS: WorkbenchSettings = {
  hudEnabled: true,
};

export function normalizeWorkbenchSettings(
  raw: Partial<WorkbenchSettings> | null | undefined,
): WorkbenchSettings {
  return {
    refreshMode: raw?.refreshMode,
    privacyMasked: raw?.privacyMasked,
    hudEnabled: raw?.hudEnabled ?? true,
  };
}

function parseModelEffortRow(raw: unknown, index: number): LedgerModelEffortRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (!isHostId(row.host)) return null;
  const uncached = asCount(row.uncachedInput ?? row.tokensUncachedInput);
  const cacheRead = asCount(row.cacheRead);
  const cacheWrite = asCount(row.cacheWrite);
  const output = asCount(row.output ?? row.tokensOutput);
  const totalInput = asCount(row.totalInput) || uncached + cacheRead + cacheWrite;
  const totalTokens = asCount(row.totalTokens) || totalInput + output;
  const effort = typeof row.effort === 'string' && row.effort ? row.effort : 'unspecified';
  const model = typeof row.model === 'string' && row.model ? row.model : 'unknown';
  return {
    key: typeof row.key === 'string' && row.key ? row.key : `${row.host}::${model}::${effort}::${index}`,
    host: row.host,
    model,
    effort,
    turns: asCount(row.turns ?? row.records ?? row.turnCount),
    totalTokens,
    uncachedInput: uncached,
    cacheRead,
    cacheWrite,
    output,
    totalInput,
    usd: asFiniteNumber(row.usd ?? row.estimatedUsd),
    savedUsd: asFiniteNumber(row.savedUsd ?? row.estimatedSavedUsd),
    avgTps: asFiniteNumber(row.avgTps ?? row.tokensPerSecond),
    tpsSamples: row.tpsSamples === undefined || row.tpsSamples === null ? null : asCount(row.tpsSamples),
    unpricedRecords: asCount(row.unpricedRecords),
  };
}

function parseModelEffortList(value: unknown): LedgerModelEffortRow[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((row, index) => parseModelEffortRow(row, index))
    .filter((row): row is LedgerModelEffortRow => row !== null);
}

function asUsd(value: unknown): number {
  return asFiniteNumber(value) ?? 0;
}

function asShare(value: unknown): number {
  const n = asFiniteNumber(value);
  return n !== null && n >= 0 ? n : 0;
}

function emptyFlow() {
  return { tokens: 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, usd: 0, turns: 0 };
}

function parseFlow(raw: Record<string, unknown>) {
  const uncachedInput = asCount(raw.uncachedInput);
  const cacheRead = asCount(raw.cacheRead);
  const cacheWrite = asCount(raw.cacheWrite);
  const output = asCount(raw.output);
  const summed = uncachedInput + cacheRead + cacheWrite + output;
  return {
    tokens: raw.tokens === undefined ? summed : asCount(raw.tokens) || summed,
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    usd: asUsd(raw.usd ?? raw.estimatedUsd),
    turns: asCount(raw.turns ?? raw.records ?? raw.turnCount),
  };
}

function parseHourlyToday(value: unknown): LedgerHourlyBucket[] {
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, ...emptyFlow() }));
  if (!Array.isArray(value)) return hours;
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const hour = asFiniteNumber(row.hour);
    if (hour === null || hour < 0 || hour > 23) continue;
    const index = Math.round(hour);
    const flow = parseFlow(row);
    const slot = hours[index] ?? { hour: index, ...emptyFlow() };
    hours[index] = {
      hour: index,
      tokens: slot.tokens + flow.tokens,
      uncachedInput: slot.uncachedInput + flow.uncachedInput,
      cacheRead: slot.cacheRead + flow.cacheRead,
      cacheWrite: slot.cacheWrite + flow.cacheWrite,
      output: slot.output + flow.output,
      usd: slot.usd + flow.usd,
      turns: slot.turns + flow.turns,
    };
  }
  return hours;
}

function parseDailySeries(value: unknown): LedgerDailyBucket[] {
  if (!Array.isArray(value)) return [];
  const byDate = new Map<string, LedgerDailyBucket>();
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const date = typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date) ? row.date : null;
    if (!date) continue;
    const flow = parseFlow(row);
    const prev = byDate.get(date);
    byDate.set(date, {
      date,
      tokens: (prev?.tokens ?? 0) + flow.tokens,
      uncachedInput: (prev?.uncachedInput ?? 0) + flow.uncachedInput,
      cacheRead: (prev?.cacheRead ?? 0) + flow.cacheRead,
      cacheWrite: (prev?.cacheWrite ?? 0) + flow.cacheWrite,
      output: (prev?.output ?? 0) + flow.output,
      usd: (prev?.usd ?? 0) + flow.usd,
      turns: (prev?.turns ?? 0) + flow.turns,
    });
  }
  return [...byDate.values()].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
}

function isLegacyEffortAlias(value: unknown[]): boolean {
  return value.every(item => {
    if (!item || typeof item !== 'object') return false;
    const row = item as Record<string, unknown>;
    return typeof row.effort === 'string' && !Object.hasOwn(row, 'share') && !Object.hasOwn(row, 'costShare');
  });
}

function parseModelShareList(value: unknown): LedgerModelUsage[] {
  if (!Array.isArray(value) || value.length === 0 || isLegacyEffortAlias(value)) return [];
  const rows: LedgerModelUsage[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (!isHostId(row.host)) continue;
    const flow = parseFlow(row);
    const parts = flow.uncachedInput + flow.cacheRead + flow.cacheWrite + flow.output;
    rows.push({
      model: typeof row.model === 'string' && row.model ? row.model : 'unknown',
      host: row.host,
      turns: flow.turns,
      unpricedRecords: asCount(row.unpricedRecords),
      totalTokens: asCount(row.totalTokens) || parts,
      uncachedInput: flow.uncachedInput,
      cacheRead: flow.cacheRead,
      cacheWrite: flow.cacheWrite,
      output: flow.output,
      usd: asFiniteNumber(row.usd ?? row.estimatedUsd),
      savedUsd: asFiniteNumber(row.savedUsd ?? row.estimatedSavedUsd),
      share: asShare(row.share),
      costShare: asShare(row.costShare),
    });
  }
  return rows.sort(compareModelUsage);
}

function compareModelUsage(a: LedgerModelUsage, b: LedgerModelUsage): number {
  if (a.usd !== b.usd) {
    if (a.usd === null) return 1;
    if (b.usd === null) return -1;
    return b.usd - a.usd;
  }
  if (a.totalTokens !== b.totalTokens) return b.totalTokens - a.totalTokens;
  if (a.host !== b.host) return a.host < b.host ? -1 : 1;
  return a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
}

function assignShares(rows: LedgerModelUsage[]): LedgerModelUsage[] {
  const tokenTotal = rows.reduce((sum, row) => sum + row.totalTokens, 0);
  const costTotal = rows.reduce((sum, row) => sum + (row.usd ?? 0), 0);
  for (const row of rows) {
    row.share = tokenTotal > 0 ? row.totalTokens / tokenTotal : 0;
    row.costShare = costTotal > 0 && row.usd !== null ? row.usd / costTotal : 0;
  }
  rows.sort(compareModelUsage);
  return rows;
}

/** Merge effort-level rows into one share row per host and model when the server has no `byModel`. */
function mergeModelRows(value: unknown): LedgerModelUsage[] {
  if (!Array.isArray(value)) return [];
  const map = new Map<string, LedgerModelUsage>();
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    if (!isHostId(raw.host)) continue;
    const flow = parseFlow(raw);
    const model = typeof raw.model === 'string' && raw.model ? raw.model : 'unknown';
    const parts = flow.uncachedInput + flow.cacheRead + flow.cacheWrite + flow.output;
    const usd = asFiniteNumber(raw.usd ?? raw.estimatedUsd);
    const savedUsd = asFiniteNumber(raw.savedUsd ?? raw.estimatedSavedUsd);
    const key = `${raw.host}\0${model}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, {
        model,
        host: raw.host,
        turns: flow.turns,
        totalTokens: asCount(raw.totalTokens) || parts,
        uncachedInput: flow.uncachedInput,
        cacheRead: flow.cacheRead,
        cacheWrite: flow.cacheWrite,
        output: flow.output,
        usd,
        savedUsd,
        share: 0,
        costShare: 0,
      });
      continue;
    }
    prev.turns += flow.turns;
    prev.totalTokens += asCount(raw.totalTokens) || parts;
    prev.uncachedInput += flow.uncachedInput;
    prev.cacheRead += flow.cacheRead;
    prev.cacheWrite += flow.cacheWrite;
    prev.output += flow.output;
    prev.usd = prev.usd === null && usd === null ? null : (prev.usd ?? 0) + (usd ?? 0);
    prev.savedUsd = prev.savedUsd === null && savedUsd === null ? null : (prev.savedUsd ?? 0) + (savedUsd ?? 0);
  }
  return assignShares([...map.values()]);
}

function parseAllTimeTotals(value: unknown): LedgerAllTimeTotals & { unpricedRecords?: number; unpricedRecordsProvided?: boolean } {
  const row = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    unpricedRecords: asCount(row.unpricedRecords),
    unpricedRecordsProvided: row.unpricedRecords != null,
    records: asCount(row.records),
    totalTokens: asCount(row.totalTokens),
    estimatedUsd: asFiniteNumber(row.estimatedUsd),
    estimatedSavedUsd: asFiniteNumber(row.estimatedSavedUsd),
  };
}

function parseTodayTotals(value: unknown): LedgerTodayTotals & { unpricedRecords?: number; unpricedRecordsProvided?: boolean } {
  const row = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  return {
    ...parseAllTimeTotals(row),
    uncachedInput: asCount(row.uncachedInput),
    cacheRead: asCount(row.cacheRead),
    cacheWrite: asCount(row.cacheWrite),
    output: asCount(row.output),
  };
}

export function parseLedgerTableSummary(raw: unknown): LedgerTableSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const uncachedInput = asCount(row.uncachedInput);
  const cacheRead = asCount(row.cacheRead);
  const cacheWrite = asCount(row.cacheWrite);
  const output = asCount(row.output);
  const byModelEffort = parseModelEffortList(
    row.byModelEffort ?? row.modelEffort ?? row.byModel,
  );
  const explicitModels = parseModelShareList(row.byModel);
  const byModel = explicitModels.length > 0
    ? explicitModels
    : mergeModelRows(row.byModelEffort ?? row.modelEffort ?? row.byModel);
  const totalInput = uncachedInput + cacheRead + cacheWrite;
  const weighted = asFiniteNumber(row.weightedAvgTps);
  return {
    ledgerRevision: typeof row.ledgerRevision === 'string' ? row.ledgerRevision : undefined,
    records: asCount(row.records ?? row.turnCount),
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    reasoningOutput: asCount(row.reasoningOutput ?? row.reasoningTokens),
    estimatedUsd: asFiniteNumber(row.estimatedUsd ?? row.totalUsd),
    estimatedSavedUsd: asFiniteNumber(row.estimatedSavedUsd ?? row.savedUsd),
    unpricedRecords: asCount(row.unpricedRecords),
    medianTps: asFiniteNumber(row.medianTps),
    peakTps: asFiniteNumber(row.peakTps),
    byModelEffort,
    hourlyToday: parseHourlyToday(row.hourlyToday),
    hourlySeries: Array.isArray(row.hourlySeries) ? parseHourlyToday(row.hourlySeries) : undefined,
    dailySeries: parseDailySeries(row.dailySeries),
    tpsSamples: row.tpsSamples === undefined || row.tpsSamples === null ? null : asCount(row.tpsSamples),
    byModel,
    todayByModel: Array.isArray(row.todayByModel ?? row.today_by_model) ? parseModelShareList(row.todayByModel ?? row.today_by_model) : undefined,
    cacheHitRatio: Object.hasOwn(row, 'cacheHitRatio')
      ? asFiniteNumber(row.cacheHitRatio)
      : totalInput > 0 ? cacheRead / totalInput : null,
    weightedAvgTps: weighted !== null && weighted > 0 ? weighted : null,
    allTimeTotals: parseAllTimeTotals(row.allTimeTotals),
    todayTotals: parseTodayTotals(row.todayTotals),
  };
}

const SESSION_CONFIG_KEY = 'omnibox.workbench.loopbackConfig.v1';

const DEFAULT_BASE = 'http://127.0.0.1:17321';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function sanitizeLoopbackBaseUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) &&
        !parsed.username && !parsed.password && !parsed.search && !parsed.hash && parsed.pathname === '/') {
      parsed.hostname = '127.0.0.1';
      return parsed.origin;
    }
  } catch { /* Show the same actionable error for invalid addresses. */ }
  throw new Error('请输入本地服务地址，例如 http://127.0.0.1:17321');
}

export function resolveInitialLoopbackConfig(): LoopbackClientConfig {
  const fallback = { baseUrl: DEFAULT_BASE, accessToken: '' };
  if (typeof window === 'undefined') return fallback;
  const address = new URL(window.location.href);
  const queryToken = address.searchParams.get('accessToken');
  const queryBase = address.searchParams.get('apiBase');
  if (queryToken !== null) {
    address.searchParams.delete('accessToken');
    window.history.replaceState(window.history.state, '', address);
  }
  let saved: Partial<LoopbackClientConfig> = {};
  try { saved = JSON.parse(window.sessionStorage.getItem(SESSION_CONFIG_KEY) || '{}') ?? {}; }
  catch { /* Session storage is optional. */ }
  try {
    const baseUrl = sanitizeLoopbackBaseUrl(queryBase ?? saved.baseUrl ?? import.meta.env?.VITE_OMNIBOX_API_BASE ?? DEFAULT_BASE);
    const sameOrigin = !saved.baseUrl || baseUrl === sanitizeLoopbackBaseUrl(saved.baseUrl);
    const devToken = import.meta.env?.DEV && !queryBase ? import.meta.env.VITE_OMNIBOX_ACCESS_TOKEN : '';
    const token = queryToken ?? (sameOrigin && saved.baseUrl ? saved.accessToken : devToken) ?? '';
    const config = { baseUrl, accessToken: TOKEN_PATTERN.test(token) ? token : '' };
    return queryToken !== null || queryBase !== null ? saveSessionLoopbackConfig(config) : config;
  } catch { return fallback; }
}

export function saveSessionLoopbackConfig(config: LoopbackClientConfig): LoopbackClientConfig {
  const normalized: LoopbackClientConfig = {
    baseUrl: sanitizeLoopbackBaseUrl(config.baseUrl),
    accessToken: config.accessToken.trim(),
  };
  if (normalized.accessToken && !TOKEN_PATTERN.test(normalized.accessToken)) throw new Error('请输入 64 位小写十六进制口令');
  try {
    window.sessionStorage.setItem(SESSION_CONFIG_KEY, JSON.stringify(normalized));
  } catch {
    // 忽略
  }
  return normalized;
}

/**
 * 对接 @omnibox/shared 的 LOOPBACK_API_PATHS 与 X-OmniBox-Access 鉴权头
 */
export class OmniBoxApiClient {
  private config: LoopbackClientConfig;

  constructor(config: LoopbackClientConfig) {
    this.config = {
      baseUrl: sanitizeLoopbackBaseUrl(config.baseUrl),
      accessToken: config.accessToken.trim(),
    };
  }

  public getConfig(): LoopbackClientConfig {
    return { ...this.config };
  }

  public updateConfig(next: Partial<LoopbackClientConfig>): LoopbackClientConfig {
    const baseUrl = sanitizeLoopbackBaseUrl(next.baseUrl ?? this.config.baseUrl);
    this.config = saveSessionLoopbackConfig({
      baseUrl,
      accessToken: next.accessToken ?? (baseUrl === this.config.baseUrl ? this.config.accessToken : ''),
    });
    return this.getConfig();
  }

  private async requestJson<T>(
    apiPath: string,
    init: RequestInit = {},
    timeoutMs = 5000,
  ): Promise<T> {
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(init.signal?.reason);
    if (init.signal?.aborted) abortFromCaller();
    else init.signal?.addEventListener('abort', abortFromCaller, { once: true });
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);

    const headers = new Headers(init.headers);
    headers.set('Accept', 'application/json');
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    if (this.config.accessToken) {
      headers.set('X-OmniBox-Access', this.config.accessToken);
    }

    try {
      const response = await fetch(`${this.config.baseUrl}${apiPath}`, {
        ...init,
        headers, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
        signal: controller.signal,
      });

      if (!response.ok) {
        if (response.status === 409 && apiPath.startsWith(LOOPBACK_API_PATHS.LEDGER_EVENTS))
          throw new Error('账本已变化，请刷新后重试。');
        if (response.status === 409 && apiPath === LOOPBACK_API_PATHS.PRICING_REVALUE_APPLY)
          throw new Error('账本或费率已变化，请重新预览后确认。');
        // Settings may contain write-only credentials; never propagate response bodies.
        const errBody = apiPath === LOOPBACK_API_PATHS.SETTINGS ? '' : await response.text().catch(() => '');
        throw new Error(
          `HTTP ${response.status} (${apiPath})${errBody ? `: ${errBody.slice(0, 180)}` : ''}`,
        );
      }

      return (await response.json()) as T;
    } catch (error) {
      // JSON parse errors can include response snippets too.
      if (apiPath === LOOPBACK_API_PATHS.SETTINGS) throw new Error('设置请求失败，请检查连接与输入后重试。');
      throw error;
    } finally {
      window.clearTimeout(timer);
      init.signal?.removeEventListener('abort', abortFromCaller);
    }
  }

  async subscribe(signal: AbortSignal, onEvent: (name: string) => void): Promise<void> {
    const response = await fetch(this.config.baseUrl + LOOPBACK_API_PATHS.EVENTS, {
      headers: { Accept: 'text/event-stream', 'X-OmniBox-Access': this.config.accessToken },
      redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal,
    });
    if (!response.ok || !response.body) throw new Error('无法订阅工作台更新');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += value;
        for (;;) {
          const match = /\r?\n\r?\n/.exec(pending);
          if (!match) break;
          const frame = pending.slice(0, match.index);
          pending = pending.slice(match.index + match[0].length);
          const name = /^event:\s*([^\r\n]+)/m.exec(frame)?.[1]?.trim();
          if (name) onEvent(name);
        }
      }
    } finally { reader.releaseLock(); }
  }

  /** GET /api/v1/state */
  public async fetchState(): Promise<OmniBoxStateSnapshot> {
    return this.requestJson<OmniBoxStateSnapshot>(LOOPBACK_API_PATHS.STATE);
  }

  /** POST /api/v1/quotas/refresh */
  public async refreshQuotas(host?: HostId): Promise<OmniBoxStateSnapshot | null> {
    const res = await this.requestJson<OmniBoxStateSnapshot | { state?: OmniBoxStateSnapshot }>(
      LOOPBACK_API_PATHS.QUOTAS_REFRESH,
      {
        method: 'POST',
        body: JSON.stringify(host ? { host, interactive: true } : { interactive: true }),
      },
      30000,
    );
    if (res && 'quotas' in res && Array.isArray(res.quotas)) {
      return res;
    }
    if (res && 'state' in res && res.state) {
      return res.state;
    }
    return null;
  }

  /**
   * GET /api/v1/ledger/summary.
   * `today` is the local calendar day. `24h`, `7d`, and `30d` are rolling windows. `all` is the full ledger.
   */
  public async fetchLedgerSummary(
    windowKind?: LedgerSummaryWindow | string,
    offset = 0,
    host?: HostId | 'all',
    filters: LedgerFilters = {},
    options: { signal?: AbortSignal; limit?: number; trayOnly?: boolean } = {},
  ): Promise<LedgerSummaryResponse> {
    const qs = new URLSearchParams({ offset: String(offset) });
    if (options.trayOnly) qs.set('view', 'tray');
    if (options.limit !== undefined) qs.set('limit', String(options.limit));
    if (windowKind) qs.set('window', windowKind);
    if (host && host !== 'all') qs.set('host', host);
    if (filters.model && filters.model !== 'all') qs.set('model', filters.model);
    if (filters.effort && filters.effort !== 'all') qs.set('effort', filters.effort);
    if (filters.includeSubagents !== undefined) qs.set('includeSubagents', String(filters.includeSubagents));
    if (filters.from) qs.set('from', filters.from);
    if (filters.to) qs.set('to', filters.to);
    if (filters.environment && filters.environment !== 'all') qs.set('environment', filters.environment);
    if (filters.clientSource && filters.clientSource !== 'all') qs.set('source', filters.clientSource);
    const raw = await this.requestJson<
      | UsageLedgerRecord[]
      | {
          records?: UsageLedgerRecord[];
          totalRecords?: number;
          summary?: unknown;
          last24h?: TrayUsageSummary;
          items?: UsageLedgerRecord[];
          byModelEffort?: unknown;
          modelEffort?: unknown;
          byModel?: unknown;
          cursorMeteredUsd?: number | null;
        }
    >(`${LOOPBACK_API_PATHS.LEDGER_SUMMARY}?${qs}`, { signal: options.signal });

    if (Array.isArray(raw)) {
      return { records: raw, totalRecords: raw.length, summary: null, cursorMeteredUsd: null };
    }
    const summary = parseLedgerTableSummary(raw.summary);
    const pivot = raw.byModelEffort ?? raw.modelEffort ?? raw.byModel;
    const mergedSummary = summary
      ? { ...summary, byModelEffort: pivot === undefined ? summary.byModelEffort : parseModelEffortList(pivot) }
      : null;
    const reportedTotal = asFiniteNumber(raw.totalRecords);
    return {
      totalRecords: reportedTotal !== null && reportedTotal >= 0
        ? Math.round(reportedTotal)
        : mergedSummary?.records ?? raw.records?.length ?? raw.items?.length ?? 0,
      last24h: raw.last24h,
      records: Array.isArray(raw.records)
        ? raw.records
        : Array.isArray(raw.items)
          ? raw.items
          : [],
      summary: mergedSummary,
      cursorMeteredUsd:
        asFiniteNumber(raw.cursorMeteredUsd),
    };
  }

  /** GET /api/v1/ledger/events. Pages are at most 200 rows; pass the ledger revision and cutoff together for later pages. */
  public async fetchLedgerEvents(query: LedgerEventsQuery = {}, signal?: AbortSignal): Promise<UsageEventsPage> {
    const qs = new URLSearchParams();
    if (query.window) qs.set('window', query.window);
    if (query.range) qs.set('range', query.range);
    if (query.host && query.host !== 'all') qs.set('host', query.host);
    if (query.model && query.model !== 'all') qs.set('model', query.model);
    if (query.effort && query.effort !== 'all') qs.set('effort', query.effort);
    if (query.includeSubagents !== undefined) qs.set('includeSubagents', String(query.includeSubagents));
    if (query.from) qs.set('from', query.from);
    if (query.to) qs.set('to', query.to);
    if (query.environment && query.environment !== 'all') qs.set('environment', query.environment);
    if (query.clientSource && query.clientSource !== 'all') qs.set('source', query.clientSource);
    if (query.offset !== undefined) qs.set('offset', String(query.offset));
    if (query.limit !== undefined) qs.set('limit', String(query.limit));
    if (query.freezeInserts) qs.set('view', 'browse');
    if (query.ledgerRevision) qs.set('ledgerRevision', query.ledgerRevision);
    if (query.snapshotAtMs !== undefined) qs.set('snapshotAtMs', String(query.snapshotAtMs));
    const raw = await this.requestJson<Partial<UsageEventsPage>>(`${LOOPBACK_API_PATHS.LEDGER_EVENTS}?${qs}`, { signal });
    if (!Array.isArray(raw.items) || !Number.isSafeInteger(raw.total) || !Number.isSafeInteger(raw.snapshotAtMs))
      throw new Error('明细响应不完整，请刷新后重试。');
    const items = raw.items;
    const total = asCount(raw.total);
    return {
      items,
      total,
      hasMore: Boolean(raw.hasMore),
      ledgerRevision: raw.ledgerRevision,
      snapshotAtMs: raw.snapshotAtMs!,
    };
  }

  /** Bounded SQL summary request for ChatGPT / Codex tray popover; all displayed totals come from SQL, never from sample rows. */
  public async fetchTrayUsage(signal?: AbortSignal): Promise<TrayLedgerSummaries> {
    signal?.throwIfAborted();
    const result = await this.fetchLedgerSummary('30d', 0, 'codex', {}, { limit: 1, signal, trayOnly: true });
    if (!result.summary || result.summary.dailySeries.length !== 30 || !result.last24h) {
      throw new Error('暂未读取到完整用量汇总，请刷新重试。');
    }
    return { codex: result };
  }

  public refreshUsage(host: HostId): Promise<{ ledgerRevision: string }> {
    return this.requestJson(LOOPBACK_API_PATHS.LEDGER_REFRESH, {
      method: 'POST', body: JSON.stringify({ host }),
    }, 60000);
  }

  /** GET /api/v1/cdp/status */
  public async fetchCdpStatus(): Promise<CdpRuntimeStatusResponse> {
    const raw = await this.requestJson<
      Partial<CdpRuntimeStatusResponse> & { metrics?: HudMetricsPayload[] }
    >(LOOPBACK_API_PATHS.CDP_STATUS);

    return {
      hosts: Array.isArray(raw.hosts) ? raw.hosts : [],
      hudMetrics: Array.isArray(raw.hudMetrics)
        ? raw.hudMetrics
        : Array.isArray(raw.metrics)
          ? raw.metrics
          : [],
      antigravityI18nState: raw.antigravityI18nState,
      cursorI18nState: raw.cursorI18nState,
      hudEnabled: raw.hudEnabled,
    };
  }

  /** GET /api/v1/settings */
  public async fetchSettings(): Promise<WorkbenchSettings> {
    return normalizeWorkbenchSettings(
      await this.requestJson<WorkbenchSettings>(LOOPBACK_API_PATHS.SETTINGS),
    );
  }

  public fetchProxy(): Promise<ProxyStatus> {
    return this.requestJson<ProxyStatus>(LOOPBACK_API_PATHS.PROXY);
  }

  public saveProxy(body: { mode: ProxyMode; manualUrl?: string }): Promise<ProxyStatus> {
    return this.requestJson<ProxyStatus>(LOOPBACK_API_PATHS.PROXY, { method: 'POST', body: JSON.stringify(body) });
  }

  public fetchPricing(): Promise<PricingSheet> {
    return this.requestJson<PricingSheet>(LOOPBACK_API_PATHS.PRICING, {}, 15000);
  }

  public savePricingOverride(body: { model: string; clear?: boolean; input?: number; output?: number; cached?: number; cacheWrite?: number | null }): Promise<PricingSheet> {
    return this.requestJson<PricingSheet>(LOOPBACK_API_PATHS.PRICING_OVERRIDE, { method: 'POST', body: JSON.stringify(body) });
  }

  public previewRevalue(mode: RevalueMode): Promise<RevaluePreview> {
    return this.requestJson<RevaluePreview>(LOOPBACK_API_PATHS.PRICING_REVALUE_PREVIEW, { method: 'POST', body: JSON.stringify({ mode }) }, 20000);
  }

  public applyRevalue(mode: RevalueMode, previewId: string): Promise<RevalueResult> {
    return this.requestJson<RevalueResult>(LOOPBACK_API_PATHS.PRICING_REVALUE_APPLY, { method: 'POST', body: JSON.stringify({ mode, previewId, confirm: true }) }, 20000);
  }

  public rollbackRevalue(): Promise<RevalueResult> {
    return this.requestJson<RevalueResult>(LOOPBACK_API_PATHS.PRICING_REVALUE_ROLLBACK, { method: 'POST', body: '{}' }, 20000);
  }

  public async syncPricing(): Promise<{ ok: boolean; offline: boolean; updated: boolean; message: string; sheet: PricingSheet }> {
    return this.requestJson(LOOPBACK_API_PATHS.PRICING_SYNC, { method: 'POST', body: '{}' }, 20000);
  }

  public restorePricing(): Promise<PricingSheet> {
    return this.requestJson<PricingSheet>(LOOPBACK_API_PATHS.PRICING_RESTORE, { method: 'POST', body: '{}' });
  }

  /** POST /api/v1/settings */
  public async updateSettings(patch: WorkbenchSettings): Promise<WorkbenchSettings> {
    return normalizeWorkbenchSettings(
      await this.requestJson<WorkbenchSettings>(LOOPBACK_API_PATHS.SETTINGS, {
        method: 'POST',
        body: JSON.stringify(patch),
      }),
    );
  }

  /** GET /api/v1/maintenance/scan */
  public async fetchMaintenanceScan(retentionDays?: number): Promise<MaintenanceScanResult> {
    const query = retentionDays === undefined ? '' : `?retentionDays=${encodeURIComponent(String(retentionDays))}`;
    return this.requestJson<MaintenanceScanResult>(`${LOOPBACK_API_PATHS.MAINTENANCE_SCAN}${query}`, {}, 20000);
  }

  /** POST /api/v1/maintenance/clean */
  public async cleanMaintenance(body: { categories: string[]; retentionDays?: number; dryRun?: boolean }): Promise<MaintenanceCleanResult> {
    return this.requestJson<MaintenanceCleanResult>(LOOPBACK_API_PATHS.MAINTENANCE_CLEAN, {
      method: 'POST',
      body: JSON.stringify(body),
    }, 20000);
  }

  /** POST /api/v1/maintenance/undo */
  public async undoMaintenance(snapshotId: string): Promise<MaintenanceUndoResult> {
    return this.requestJson<MaintenanceUndoResult>(LOOPBACK_API_PATHS.MAINTENANCE_UNDO, {
      method: 'POST',
      body: JSON.stringify({ snapshotId }),
    }, 20000);
  }

  /** POST /api/v1/maintenance/purge. `confirmed` must be true. */
  public async purgeMaintenanceSnapshot(snapshotId: string): Promise<MaintenancePurgeResult> {
    return this.requestJson<MaintenancePurgeResult>(LOOPBACK_API_PATHS.MAINTENANCE_PURGE, {
      method: 'POST',
      body: JSON.stringify({ snapshotId, confirmed: true }),
    }, 20000);
  }
}


/** Never publish a partial file. A time cutoff alone cannot detect backfilled rows. */
export async function collectLedgerEvents(
  fetchPage: (query: LedgerEventsQuery) => Promise<UsageEventsPage>,
  query: LedgerEventsQuery,
  expectedTotal?: number,
  signal?: AbortSignal,
): Promise<UsageLedgerRecord[]> {
  const items: UsageLedgerRecord[] = [];
  const seen = new Set<string>();
  let { snapshotAtMs, ledgerRevision } = query;
  const incomplete = () => new Error('明细与汇总不一致，请刷新后重新导出');
  for (;;) {
    signal?.throwIfAborted();
    const page = await fetchPage({ ...query, offset: items.length, limit: 200, snapshotAtMs, ledgerRevision });
    snapshotAtMs ??= page.snapshotAtMs;
    ledgerRevision ??= page.ledgerRevision;
    expectedTotal ??= page.total;
    if (snapshotAtMs !== page.snapshotAtMs || ledgerRevision !== page.ledgerRevision ||
        expectedTotal !== page.total || !Number.isSafeInteger(page.total) || page.total < 0) throw incomplete();
    for (const row of page.items) {
      const key = JSON.stringify([row.host, row.accountScopeId, row.id]);
      if (!row.id || seen.has(key)) throw incomplete();
      seen.add(key);
      items.push(row);
    }
    if (expectedTotal > 200000) throw new Error('导出超过 20 万条，请缩小时间范围后重试');
    if (!page.hasMore) {
      if (items.length !== expectedTotal) throw incomplete();
      return items;
    }
    if (!page.items.length || items.length >= expectedTotal || !ledgerRevision) throw incomplete();
  }
}
