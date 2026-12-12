/**
 * @gptbox/shared — 三路并行开发的统一契约定义（只读契约，勿随意破坏向后兼容）
 * 严格遵循 docs/ARCHITECTURE_BLUEPRINT.md
 */

export type HostId = 'codex' | 'antigravity' | 'gemini' | 'cursor-grok';

export type HostCapability =
  | 'quota'
  | 'ledger'
  | 'recall'
  | 'handoff'
  | 'cdp_hud'
  | 'cdp_i18n';

export type QuotaWindowKind = '5h' | 'daily' | 'weekly' | 'monthly' | 'high_tier' | 'unspecified';

export type QuotaFetchStatus = 'ok' | 'stale' | 'auth_required' | 'deprecated' | 'unavailable';

export interface QuotaWindow {
  kind: QuotaWindowKind;
  label: string;
  /** 0..1 剩余比例，未知时为 null（严禁伪造 1.0） */
  remainingFraction: number | null;
  resetAtIso: string | null;
  /** 窗口总时长（秒），未知为 null；用于 Pace 计算 */
  windowSeconds?: number | null;
  /** Pace：按窗口已流逝时间推算的期望已用比例与实际差值；无法计算时省略 */
  pace?: QuotaPace;
}

export interface QuotaPace {
  /** 0..1 按时间流逝推算的期望已用比例 */
  expectedUsedFraction: number;
  /** 0..1 实际已用比例 */
  actualUsedFraction: number;
  /** actual - expected；>0 超支，<0 富余 */
  deltaFraction: number;
  status: 'ahead' | 'on_track' | 'behind';
}

export interface QuotaSnapshot {
  host: HostId;
  /** 按 provider + sha256(native_home) 或脱敏账号标识隔离防串号 */
  accountScopeId: string;
  accountLabel: string;
  status: QuotaFetchStatus;
  statusMessage?: string;
  windows: QuotaWindow[];
  fetchedAtIso: string;
  source: string;
  cursorMeteredUsd?: number;
  resetCreditsRemaining?: number | null;
  resetCreditsExpiresAtIso?: string[];
}

export interface TokenBreakdown {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoningOutput?: number;
}

export type UsageClientSource = 'cli' | 'desktop';

export interface UsageLedgerRecord {
  serviceTier?: string;
  id: string;
  host: HostId;
  accountScopeId: string;
  conversationId: string;
  turnId: string;
  model: string;
  effort?: string;
  startedAtMs: number;
  finishedAtMs: number;
  tokens: TokenBreakdown;
  /** 等效公开 API 美元估算（明确区分订阅账单） */
  estimatedUsd: number | null;
  estimatedSavedUsd: number | null;
  tokensPerSecond: number | null;
  /** Output tokens with a matching measured interval, when different from billable output. */
  speedOutputTokens?: number;
  isSubagent?: boolean;
  /** 来源端分类：`cli`（Codex CLI / codex exec）或 `desktop`（ChatGPT.app / Codex Desktop）。 */
  clientSource?: UsageClientSource;
  /** 缺省视为 `local`。远端同步写入 `ssh:<host>`，旧账本无需改行。 */
  environmentId?: string;
}

export interface TrayUsageSummary {
  totalUsd: number;
  savedUsd: number;
  totalTokens: number;
  avgTps: number | null;
  turnCount: number;
  byHost: Partial<Record<HostId, { usd: number; tokens: number; turns: number }>>;
}

/** One local clock hour of ledger usage. `hour` is 0..23. */
export interface LedgerHourlyBucket {
  hour: number;
  tokens: number;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  usd: number;
  turns: number;
}

/** One local calendar day (`YYYY-MM-DD`) of ledger usage. */
export interface LedgerDailyBucket {
  date: string;
  tokens: number;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  usd: number;
  turns: number;
}

/** Usage merged by host and model. `share` and `costShare` are 0..1. */
export interface LedgerModelUsage {
  unpricedRecords?: number;
  model: string;
  host: HostId;
  turns: number;
  totalTokens: number;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  usd: number | null;
  savedUsd: number | null;
  share: number;
  costShare: number;
}

export interface LedgerAllTimeTotals {
  unpricedRecords: number;
  records: number;
  totalTokens: number;
  estimatedUsd: number | null;
  estimatedSavedUsd: number | null;
}

export interface LedgerTodayTotals extends LedgerAllTimeTotals {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/**
 * Full-table ledger aggregate for one host/filter/window.
 * Hourly today, lifetime, and local-today totals ignore the requested `since`.
 */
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
  avgTps: number | null;
  medianTps: number | null;
  peakTps: number | null;
  byHost: readonly Record<string, unknown>[];
  byModelEffort: readonly Record<string, unknown>[];
  byModel: LedgerModelUsage[];
  todayByModel: LedgerModelUsage[];
  /** Always 24 local hours for today, including empty hours. Ignores the requested window. */
  hourlyToday: LedgerHourlyBucket[];
  /**
   * Ascending local days. `today`/`24h` is 1, `7d` is 7, `30d` is 30.
   * `all` is the latest 366 local days. A custom `from`/`to` span lists every
   * local day inside it, at most 366.
   */
  dailySeries: LedgerDailyBucket[];
  /** 24 local hours when the requested span is a single calendar day. */
  hourlySeries?: LedgerHourlyBucket[];
  /** Turns that contributed a valid output-speed sample in this window. */
  tpsSamples: number;
  /** `cacheRead / (uncachedInput + cacheRead + cacheWrite)`, or null when there is no input. */
  cacheHitRatio: number | null;
  /** Total measured output tokens divided by the sum of the matching durations, or null. */
  weightedAvgTps: number | null;
  allTimeTotals: LedgerAllTimeTotals;
  todayTotals: LedgerTodayTotals;
}

/** One page of `GET /api/v1/ledger/events`. `to` is exclusive; Pass the revision and timestamp to guard later pages. */
export interface UsageEventsPage {
  ledgerRevision?: string;
  items: UsageLedgerRecord[];
  total: number;
  hasMore: boolean;
  snapshotAtMs: number;
}

export type HudActivityState = 'idle' | 'running' | 'streaming' | 'waiting_approval';

/**
 * 输入框正下方三段式 Open Shadow DOM 胶囊 HUD 契约
 * 形态：• 轮次 · 本轮耗时 · tok/s | ✦ 累计 tok · 缓存命中 % | [进度条] 上下文水位 %
 */
export interface HudMetricsPayload {
  host: 'codex' | 'antigravity' | 'cursor-grok';
  paneSlotId: string;
  paneBindingId?: string;
  association?: 'exact' | 'recent-session' | 'remote';
  conversationId: string;
  sessionRevision: number;
  metricsSequence: number;
  activity: HudActivityState;
  /** 第一段：对话与速度 */
  turnCount: number;
  currentTurnDurationSec: number;
  tokensPerSecond: number | null;
  speedSource?: 'message' | 'stream';
  activeSubagents: number;
  /** Direct child threads waiting on another agent, excluded from activeSubagents. */
  waitingSubagents?: number;
  waitingForAgent?: boolean;
  /** 第二段：Token 与缓存 */
  totalTokens: number;
  cacheHitRatio: number | null;
  unpricedSteps?: number;
  /** 第三段：上下文水位 */
  modelShortName: string;
  contextFillRatio: number | null;
  contextIsApproximate: boolean;
  compactionCount: number;
  availability?: 'ready' | 'cached' | 'partial' | 'remote_unbridged' | 'remote_stale' | 'new_chat' | 'loading' | 'unavailable';
  remoteHostLabel?: string | null;
  /** DOM / 多阶段遥测。缺省时 HUD 按宿主自己的探测与旧字段渲染。 */
  activityPhase?: 'idle' | 'generating' | 'executing';
  isStreaming?: boolean;
  modelId?: string;
  /** `data-context-window` 或会话 checkpoint 上限，单位 token。 */
  modelCapacity?: number;
  isSubagentRunning?: boolean;
  runningSubagentCount?: number;
  childConversationIds?: string[];
  paneKind?: 'main' | 'subagent' | 'btw';
  subagentCount?: number;
  subagentSteps?: number;
  inFlightModelDurationSeconds?: number;
  inFlightToolDurationSeconds?: number;
  turnAborted?: boolean;
  /** 悬停/点击展开详情 */
  detail: {
    ttftSec: number | null;
    modelDurationSec: number;
    toolDurationSec: number;
    tokens: TokenBreakdown;
    estimatedUsd: number | null;
    estimatedSavedUsd: number | null;
    usedModels: string[];
  };
  updatedAtMs: number;
}

export interface EvidenceSpan {
  host: HostId;
  nativeHomeHash: string;
  conversationId: string;
  turnId: string;
  itemId: string;
  projection: 'text/v1' | 'command-output/v1' | 'tool-result/v1';
  startCodePoint: number;
  endCodePoint: number;
  quote: string;
}

export interface RecallSearchHit {
  host: HostId;
  nativeHomeHash: string;
  conversationId: string;
  conversationTitle: string;
  cwd?: string;
  turnId: string;
  itemId: string;
  itemKind: 'user' | 'assistant' | 'command' | 'tool' | 'plan';
  sourceItemId?: string;
  snippetStartCodePoint?: number;
  snippet: string;
  timestampMs: number;
}

export interface HandoffPackage {
  revision?: number;
  id: string;
  sourceHost: HostId;
  targetHost: HostId;
  title: string;
  /** 严格控制在 <= 24,000 字符 */
  markdown: string;
  evidences: EvidenceSpan[];
  createdAtIso: string;
  status: 'draft' | 'copied' | 'dispatched';
}

export interface HostConnectionState {
  host: HostId;
  installed: boolean;
  running: boolean;
  cdpConnected: boolean;
  needsSafeRestartForCdp: boolean;
  capabilities: HostCapability[];
  lastError?: string;
}

export type AntigravityLocale = 'system' | 'zh-CN' | 'en-US';
export interface CdpRuntimeStatus {
  hudEnabled?: boolean;
  hosts: HostConnectionState[];
  hudMetrics: HudMetricsPayload[];
  antigravityI18nState?: { locale: AntigravityLocale; mode: 'disabled' | 'full' | 'conservative' | 'legacy-blocked'; reason?: string };
}

export type RefreshMode = 'adaptive' | 'manual_only';

export interface GPTBoxStateSnapshot {
  version: string;
  refreshMode: RefreshMode;
  privacyMasked: boolean;
  hosts: HostConnectionState[];
  quotas: QuotaSnapshot[];
  updatedAtIso: string;
}

export function maskAccountLabel(label: string, masked: boolean): string {
  if (!masked) return label;
  const trimmed = label.trim();
  if (!trimmed) return '•••';
  const atIndex = trimmed.indexOf('@');
  if (atIndex > 0) {
    const first = trimmed[0];
    const domain = trimmed.slice(atIndex + 1);
    const dotIdx = domain.lastIndexOf('.');
    const tld = dotIdx >= 0 ? domain.slice(dotIdx) : '';
    return `${first}***@***${tld}`;
  }
  if (trimmed.length <= 4) return '••••';
  return `${trimmed.slice(0, 2)}•••${trimmed.slice(-1)}`;
}

export type ProxyMode = 'off' | 'system' | 'manual';

export type ProxyDiagnosticStatus =
  | 'off'
  | 'active'
  | 'unconfigured'
  | 'invalid_manual_url'
  | 'system_pac_unsupported'
  | 'system_socks_unsupported';

export interface ProxyStatus {
  mode: ProxyMode;
  /** Credential-redacted manual URL. */
  manualUrl: string;
  status: ProxyDiagnosticStatus;
  effectiveUrl: string | null;
  message: string;
  diagnostics: {
    httpUrl: string | null;
    httpsUrl: string | null;
    socksUrl: string | null;
    pacUrl: string | null;
    exceptions: string[];
  };
}

export interface PricingRate {
  input: number;
  output: number;
  cached: number;
  cacheWrite?: number | null;
}

export interface PricingModelRow {
  model: string;
  displayName: string;
  input: number;
  output: number;
  cached: number;
  cacheWrite: number | null;
  source: 'builtin' | 'remote' | 'custom';
  sourceUrl: string | null;
  checkedAt: string | null;
  validUntil: string | null;
  stale: boolean;
  custom: boolean;
}

export interface PendingPricingModel {
  id: string;
  displayName: string;
  modelEnum?: number;
  source: string;
  seenAt: string;
}

export interface PricingRollbackInfo {
  available: boolean;
  snapshotId: string | null;
  beforeUsd: number | null;
  afterUsd: number | null;
  createdAtIso: string | null;
  mode: string | null;
}

export interface PricingSheet {
  version: string;
  checkedAt: string | null;
  sourceUrl: string | null;
  stale: boolean;
  warnings: string[];
  models: PricingModelRow[];
  overrides: Record<string, PricingRate>;
  pending: PendingPricingModel[];
  rollback: PricingRollbackInfo;
}

export type RevalueMode = 'unpriced_only' | 'force_all';

export interface RevaluePreview {
  previewId?: string;
  mode: RevalueMode;
  beforeUsd: number;
  afterUsd: number;
  recordCount: number;
  changedCount: number;
  unpricedCount: number;
  diffs: Array<{ id: string; host: string; model: string; beforeUsd: number | null; afterUsd: number | null }>;
  summary: string;
}

export interface RevalueResult extends RevaluePreview {
  applied: boolean;
  snapshotId: string | null;
}

export interface MaintenanceScanEntry {
  name: string;
  title: string;
  subtitle: string;
  section: 'runtime' | 'history';
  category: 'safe' | 'history';
  bytes: number;
  fileCount: number;
  defaultSelected: boolean;
  clearable: boolean;
  exists: boolean;
  reason?: string;
}

export interface MaintenanceProtectedEntry {
  id: string;
  title: string;
  bytes: number;
  protected: true;
}

export interface MaintenanceSnapshotInfo {
  id: string;
  at: string;
  totalBytes: number;
  fileCount: number;
  categories: string[];
  restorable: boolean;
  restoredAt?: string;
}

export interface MaintenanceScanResult {
  ok: true;
  retentionDays: number;
  entries: MaintenanceScanEntry[];
  protectedEntries: MaintenanceProtectedEntry[];
  snapshots: MaintenanceSnapshotInfo[];
  composition: {
    releasableCacheBytes: number;
    slimmableLogBytes: number;
    protectedBytes: number;
  };
  releasableBytes: number;
}

export interface MaintenanceCleanResult {
  ok: true;
  dryRun: boolean;
  freedBytes: number;
  snapshotId: string | null;
  categories: string[];
  moved: number;
  archivedDatabases: string[];
}

export interface MaintenanceUndoResult {
  ok: true;
  snapshotId: string;
  restored: number;
}

export interface MaintenancePurgeResult {
  ok: true;
  snapshotId: string;
}

export const LOOPBACK_API_PATHS = {
  EVENTS: '/api/v1/events',
  STATE: '/api/v1/state',
  QUOTAS_REFRESH: '/api/v1/quotas/refresh',
  LEDGER_REFRESH: '/api/v1/ledger/refresh',
  LEDGER_SUMMARY: '/api/v1/ledger/summary',
  LEDGER_EVENTS: '/api/v1/ledger/events',
  RECALL_SEARCH: '/api/v1/recall/search',
  RECALL_REINDEX: '/api/v1/recall/reindex',
  HANDOFF_CREATE: '/api/v1/handoff/create',
  HANDOFF_LIST: '/api/v1/handoff/list',
  CDP_STATUS: '/api/v1/cdp/status',
  SETTINGS: '/api/v1/settings',
  PROXY: '/api/v1/proxy',
  PRICING: '/api/v1/pricing',
  PRICING_OVERRIDE: '/api/v1/pricing/override',
  PRICING_SYNC: '/api/v1/pricing/sync',
  PRICING_RESTORE: '/api/v1/pricing/restore',
  PRICING_REVALUE_PREVIEW: '/api/v1/pricing/revalue/preview',
  PRICING_REVALUE_APPLY: '/api/v1/pricing/revalue/apply',
  PRICING_REVALUE_ROLLBACK: '/api/v1/pricing/revalue/rollback',
  MAINTENANCE_SCAN: '/api/v1/maintenance/scan',
  MAINTENANCE_CLEAN: '/api/v1/maintenance/clean',
  MAINTENANCE_UNDO: '/api/v1/maintenance/undo',
  MAINTENANCE_PURGE: '/api/v1/maintenance/purge',
} as const;
