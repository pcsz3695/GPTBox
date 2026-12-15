import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { LOOPBACK_API_PATHS as P, maskAccountLabel, type EvidenceSpan, type HostId, type GPTBoxStateSnapshot, type QuotaSnapshot, type RefreshMode } from '../../shared/src/index.ts';
import { Failure, type HostAdapter } from './contracts.ts';
import { AdaptiveScheduler, CredentialGate, LogRedactor, type Activity } from './policy.ts';
import { QuotaFailure } from './adapters/http.ts';
import type { readPowerActivity } from './power.ts';
import type { CdpOrchestrator } from './cdp-orchestrator.ts';
import { StorageEngine } from './storage.ts';
import { setObservedModelDirectory } from './adapters/antigravity/model-catalog.ts';
import { attachProxyManager, handleProxyPricingRequest } from './routes-proxy-pricing.ts';
import { routeMaintenance } from './routes-maintenance.ts';
const DEFAULT_QUOTA_FAILURE = new Set(['需要重新登录宿主', '配额暂时不可用']);
function failureNote(error: unknown): string {
  if (!(error instanceof QuotaFailure)) return '';
  const message = error.message.trim();
  return message && !DEFAULT_QUOTA_FAILURE.has(message) ? message : '';
}
function failureDiagnostic(error: unknown): QuotaSnapshot | undefined {
  if (!(error instanceof QuotaFailure)) return;
  const diagnostic = (error as QuotaFailure & { diagnostic?: QuotaSnapshot }).diagnostic;
  if (!diagnostic || diagnostic.host === undefined || typeof diagnostic.accountScopeId !== 'string' || !Array.isArray(diagnostic.windows)) return;
  return diagnostic;
}
const hosts: HostId[] = ['codex'];
const hostId = (v: unknown): v is HostId => hosts.includes(v as HostId);
type Data = Record<string, any>;
class RequestTooLarge extends Failure {
  constructor() { super('invalid', '请求过大'); }
}
type Flight = { promise: Promise<unknown>; manual: boolean; upgrade?: Promise<unknown> };

async function body(req: IncomingMessage): Promise<Data> {
  const blocks: Buffer[] = [];
  let size = 0;
  if (Number(req.headers['content-length']) > 256 * 1024) throw new RequestTooLarge();
  // Preserve the socket until the 413 response has flushed; the default async
  // iterator destroys it as soon as an oversized chunk throws.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 256 * 1024)
      throw new RequestTooLarge();
    blocks.push(chunk);
  }
  try {
    const value = size ? JSON.parse(Buffer.concat(blocks).toString()) : {};
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error();
    return value;
  } catch {
    throw new Failure('invalid', '需要 JSON 对象');
  }
}

function json(res: ServerResponse, status: number, value: unknown) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
}

const LEDGER_WINDOWS: Record<string, number> = { '5h': 5 / 24, day: 1, today: 1, '24h': 1, week: 7, '7d': 7, month: 30, '30d': 30 };
const MAX_LEDGER_SPAN_DAYS = 366;

function localDateMs(year: number, month: number, day: number, edge: 'from' | 'to'): number {
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day)
    throw new Failure('invalid', '时间范围无效');
  if (edge === 'to') date.setDate(date.getDate() + 1);
  return date.getTime();
}

function parseLedgerInstant(raw: unknown, edge: 'from' | 'to'): number {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 40) throw new Failure('invalid', '时间范围无效');
  const text = raw.trim();
  if (/^\d{11,16}$/.test(text)) {
    const ms = Number(text);
    if (!Number.isSafeInteger(ms) || ms < 0) throw new Failure('invalid', '时间范围无效');
    return ms;
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) return localDateMs(Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3]), edge);
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) throw new Failure('invalid', '时间范围无效');
  return parsed;
}

function calendarSpan(since: number, until: number): number {
  const start = new Date(since);
  start.setHours(0, 0, 0, 0);
  const last = new Date(until - 1);
  last.setHours(0, 0, 0, 0);
  let days = 0;
  for (const cursor = new Date(start); cursor.getTime() <= last.getTime(); cursor.setDate(cursor.getDate() + 1)) {
    days += 1;
    if (days > MAX_LEDGER_SPAN_DAYS) return days;
  }
  return days;
}

function ledgerBounds(input: Data): { since: number; until?: number } {
  const hasFrom = input.from !== undefined && input.from !== '';
  const hasTo = input.to !== undefined && input.to !== '';
  if (hasFrom !== hasTo) throw new Failure('invalid', '时间范围无效');
  if (hasFrom && hasTo) {
    const since = parseLedgerInstant(input.from, 'from');
    const until = parseLedgerInstant(input.to, 'to');
    if (!(until > since)) throw new Failure('invalid', '开始日期不能晚于结束日期');
    if (calendarSpan(since, until) > MAX_LEDGER_SPAN_DAYS) throw new Failure('invalid', '自定义日期范围不能超过 366 天');
    return { since, until };
  }
  const windowKind = input.window ?? input.range;
  if (windowKind != null && windowKind !== 'all' && !Object.hasOwn(LEDGER_WINDOWS, windowKind))
    throw new Failure('invalid', '时间窗口无效');
  const days = typeof windowKind === 'string' && Object.hasOwn(LEDGER_WINDOWS, windowKind) ? LEDGER_WINDOWS[windowKind] : undefined;
  const now = new Date();
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  if (windowKind === '7d' || windowKind === '30d') midnight.setDate(midnight.getDate() - (windowKind === '7d' ? 6 : 29));
  const since = windowKind === 'today' || windowKind === '7d' || windowKind === '30d' ? midnight.getTime() : days ? now.getTime() - days * 86400000 : 0;
  return { since };
}

function ledgerFilters(input: Data) {
  for (const key of ['model', 'effort']) {
    if (input[key] !== undefined && (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 200))
      throw new Failure('invalid', '账本筛选无效');
  }
  if (input.includeSubagents !== undefined && !['true', 'false'].includes(String(input.includeSubagents)))
    throw new Failure('invalid', '协作任务筛选无效');
  const environment = environmentFilter(input.environment);
  const clientSource = clientSourceFilter(input.source ?? input.clientSource);
  return {
    model: typeof input.model === 'string' ? input.model : undefined,
    effort: typeof input.effort === 'string' ? input.effort : undefined,
    includeSubagents: input.includeSubagents === undefined ? undefined : String(input.includeSubagents) === 'true',
    ...(environment !== undefined ? { environment } : {}),
    ...(clientSource !== undefined ? { clientSource } : {}),
  };
}

function clientSourceFilter(raw: unknown): 'all' | 'cli' | 'desktop' | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (raw === 'all' || raw === 'cli' || raw === 'desktop') return raw;
  throw new Failure('invalid', '来源筛选无效');
}

function environmentFilter(raw: unknown): string | undefined {
  if (raw === undefined || raw === '' || raw === 'all') return raw === 'all' ? 'all' : undefined;
  if (raw === 'local') return 'local';
  if (typeof raw === 'string' && /^ssh:[A-Za-z0-9._@-]{1,160}$/.test(raw)) return raw;
  throw new Failure('invalid', '环境筛选无效');
}

function validSpan(e: Data): e is EvidenceSpan {
  return e && hostId(e.host) && ['nativeHomeHash', 'conversationId', 'turnId', 'itemId', 'quote'].every(k => typeof e[k] === 'string')
    && ['text/v1', 'command-output/v1', 'tool-result/v1'].includes(e.projection);
}

export class LoopbackServer {
  private store: StorageEngine;
  private runtime?: CdpOrchestrator;
  private closing = false;
  private closeTask?: Promise<void>;
  private scanAbort = new AbortController();
  private gate: CredentialGate;
  private adapters = new Map<HostId, HostAdapter>();
  private inFlight = new Map<string, Flight>();
  private streams = new Set<ServerResponse>();
  private sockets = new Set<Socket>();
  private requests = new Set<Promise<void>>();
  private token: string;
  private origins: Set<string>;
  private activity: Activity = {};
  private scheduler: AdaptiveScheduler;
  private readPower?: typeof readPowerActivity;
  private powerTimer?: NodeJS.Timeout;
  private powerAbort?: AbortController;
  private powerPending?: Promise<void>;
  private mode: RefreshMode;
  private masked: boolean;
  private http = createServer((req, res) => {
    const pending = this.handle(req, res).finally(() => this.requests.delete(pending));
    this.requests.add(pending);
  });
  constructor(store: StorageEngine, options: {
    runtime?: CdpOrchestrator;
    readPower?: typeof readPowerActivity;
    origins?: string[];
    development?: boolean;
    adapters?: HostAdapter[];
    accessToken?: string;
  } = {}) {
    if (options.accessToken !== undefined && !/^[0-9a-f]{64}$/.test(options.accessToken))
      throw new Error('Expected a 32-byte hex access token');
    this.token = options.accessToken ?? randomBytes(32).toString('hex');
    this.store = store;
    this.runtime = options.runtime;
    this.readPower = options.readPower;
    this.origins = new Set(options.origins ?? ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost',
      ...(options.development ? ['http://127.0.0.1:5173', 'http://127.0.0.1:4173'] : [])]);
    this.gate = new CredentialGate(Date.now, {
      get: scope => Number(store.preference('denied:' + scope) ?? 0),
      set: (scope, until) => store.setPreference('denied:' + scope, until)
    });
    this.mode = store.preference('refreshMode') === 'manual_only' ? 'manual_only' : 'adaptive';
    this.masked = store.preference('privacyMasked') !== false;
    attachProxyManager(store);
    setObservedModelDirectory(store.dataDirectory());
    this.scheduler = new AdaptiveScheduler(async () => {
      try {
        await Promise.all([this.refresh(false), this.index()]);
      } catch {
        this.publish('refresh-error');
      }
    });
    for (const a of options.adapters ?? [])
      this.registerAdapter(a);
    this.http.headersTimeout = 10000;
    this.http.requestTimeout = 35000;
    this.http.on('connection', socket => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
  }
  registerAdapter(adapter: HostAdapter) {
    if (!hostId(adapter.host)) throw new Failure('invalid', 'GPTBox 仅支持 Codex');
    if (this.adapters.has(adapter.host))
      throw new Error('Host already registered');
    this.adapters.set(adapter.host, adapter);
  }
  private async connections() {
    const states = await Promise.all([...this.adapters.values()].map(a => a.connection()));
    return states.map(state => this.runtime?.connection(state) ?? state);
  }
  async state(): Promise<GPTBoxStateSnapshot> {
    const quotas = this.store.quotas().filter(q => hostId(q.host) && this.store.preference('active:' + q.host) === q.accountScopeId);
    return {
      version: '0.1.1', refreshMode: this.mode, privacyMasked: this.masked, hosts: await this.connections(),
      quotas: quotas.map(q => this.masked ? { ...q, accountLabel: maskAccountLabel(q.accountLabel, true) } : q), updatedAtIso: new Date().toISOString()
    };
  }
  private single<T>(key: string, fn: () => Promise<T>, manual = false): Promise<T> {
    const running = this.inFlight.get(key);
    if (running) {
      if (manual && !running.manual) {
        running.upgrade ??= running.promise.catch(() => {}).then(() => this.single(key, fn, true));
        return running.upgrade as Promise<T>;
      }
      return running.promise as Promise<T>;
    }
    const flight: Flight = { manual, promise: Promise.resolve().then(fn).finally(() => {
      if (this.inFlight.get(key) === flight) this.inFlight.delete(key);
    }) };
    this.inFlight.set(key, flight);
    return flight.promise as Promise<T>;
  }
  async refresh(manual: boolean, host?: HostId) {
    this.scanAbort.signal.throwIfAborted();
    const gate = this.gate.forRefresh(manual);
    const adapters = [...this.adapters.values()].filter(a => !host || a.host === host);
    const collect = (a: HostAdapter) => this.single('quota:' + a.host, async () => {
      this.scanAbort.signal.throwIfAborted();
      if (!a.quota)
        return;
      let q: QuotaSnapshot;
      try {
        q = await a.quota({ manual, gate, signal: this.scanAbort.signal });
        if (q.host !== a.host)
          throw new Failure('conflict', '适配器身份不符');
      } catch (e) {
        this.scanAbort.signal.throwIfAborted();
        let scope = e instanceof QuotaFailure ? e.scope : a.nativeHomeHash;
        // No running native service means no new account was identified. Keep
        // the persisted pointer across restarts, but never reuse it for a known
        // different account (or an authentication failure).
        if (e instanceof QuotaFailure && (a.host === 'codex' || e.code === 'unavailable') && e.scope === a.nativeHomeHash) {
          const active = this.store.preference('active:' + a.host);
          if (typeof active === 'string' && active) scope = active;
        }
        const status = e instanceof Failure && (e.code === 'auth_required' || e.code === 'conflict') ? 'auth_required' : 'unavailable';
        const diagnostic = failureDiagnostic(e);
        const note = diagnostic?.statusMessage || failureNote(e);
        const previous = this.store.lastSuccessfulQuota(a.host, scope);
        const retain = !(e as { signedOut?: boolean })?.signedOut && (status === 'unavailable' || status === 'auth_required') && previous
          ? { ...previous, status: 'stale' as const, statusMessage: note || (status === 'auth_required' ? '未能更新，显示上次读取' : '刷新失败，保留上次读取时间') }
          : undefined;
        q = retain ?? (diagnostic && diagnostic.host === a.host && diagnostic.accountScopeId === scope ? diagnostic : {
          host: a.host, accountScopeId: scope, accountLabel: a.host, windows: [], status, statusMessage: note || (status === 'auth_required' ? '需要在宿主确认账号' : '额度暂时不可用'),
          fetchedAtIso: new Date().toISOString(), source: 'unavailable'
        });
      }
      this.scanAbort.signal.throwIfAborted();
      // Background transport failures must not replace a still-valid 5h/weekly snapshot with an empty one.
      if (!manual && !q.windows.length && (q.status === 'unavailable' || q.status === 'auth_required')) {
        const previous = q.status === 'auth_required' && a.host === 'codex' && q.source === 'unavailable' ? undefined : this.store.lastSuccessfulQuota(a.host, q.accountScopeId);
        if (previous) q = { ...previous, status: 'stale', statusMessage: q.statusMessage || (q.status === 'auth_required' ? '未能更新，显示上次读取' : '刷新失败，保留上次读取时间') };
      }
      this.store.transaction(() => { this.store.saveQuota(q); this.store.setPreference('active:' + a.host, q.accountScopeId); });
    }, manual);
    await Promise.all(adapters.map(collect));
    this.publish('quotas');
    return this.state();
  }
  async index(host?: HostId, recall = false) {
    this.scanAbort.signal.throwIfAborted();
    const result = await Promise.all([...this.adapters.values()].filter(a => (!host || a.host === host) && a.reindex)
      .map(async (a) => ({ host: a.host, result: await this.single((recall ? 'recall:' : 'index:') + a.host, () => a.reindex!(this.store, this.scanAbort.signal, recall)) })));
    for (const source of result) {
      const metrics = source.result;
      if (metrics && typeof metrics === 'object' && 'lastActivityMs' in metrics && typeof metrics.lastActivityMs === 'number') {
        this.setActivity({...this.activity,lastActiveMs:Math.max(this.activity.lastActiveMs ?? 0,metrics.lastActivityMs)});
      }
    }
    this.publish('index');
    return result;
  }
  setActivity(activity: Activity) {
    this.activity = activity;
    if (!this.closing && this.http.listening) this.scheduler.configure(this.mode, activity);
  }
  private updatePowerMonitor() {
    if (!this.readPower || !this.http.listening || this.closing || this.mode === 'manual_only') {
      clearInterval(this.powerTimer);
      this.powerTimer = undefined;
      this.powerAbort?.abort();
      return;
    }
    if (this.powerTimer) return;
    const read = this.readPower;
    const poll = async () => {
      if (this.powerAbort) return;
      const controller = new AbortController();
      this.powerAbort = controller;
      try {
        const sample = await read(controller.signal);
        if (sample && !controller.signal.aborted) this.setActivity({ ...this.activity, ...sample });
      } catch { /* OS power telemetry is optional. */ }
      finally { this.powerAbort = undefined; }
    };
    const sample = () => { if (!this.powerAbort) this.powerPending = poll(); };
    this.powerTimer = setInterval(sample, 5 * 60_000);
    this.powerTimer.unref();
    sample();
  }
  private publish(event: string) {
    for (const res of this.streams) this.writeStream(res, 'event: ' + event + '\ndata: {}\n\n');
  }
  private writeStream(res: ServerResponse, data: string) {
    try {
      if (!res.destroyed && !res.writableEnded && res.write(data)) return;
    } catch { /* A disconnected client must not break collection. */ }
    this.streams.delete(res);
    res.destroy();
  }
  async start(port = 0) {
    this.scanAbort.signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { this.http.off('error', failed); this.scanAbort.signal.removeEventListener('abort', aborted); };
      const failed = (error: Error) => { cleanup(); reject(error); };
      const aborted = () => { cleanup(); reject(this.scanAbort.signal.reason); };
      this.http.once('error', failed);
      this.scanAbort.signal.addEventListener('abort', aborted, { once: true });
      try {
        this.http.listen({ port, host: '127.0.0.1', signal: this.scanAbort.signal }, () => { cleanup(); resolve(); });
      } catch (error) { cleanup(); reject(error); }
    });
    this.scanAbort.signal.throwIfAborted();
    const addr = this.http.address();
    if (!addr || typeof addr === 'string')
      throw new Error('Loopback unavailable');
    this.scheduler.configure(this.mode, this.activity);
    this.updatePowerMonitor();
    this.runtime?.start('system', this.store.preference('hudEnabled') !== false, () => this.publish('cdp'), false);
    return { host: '127.0.0.1', port: addr.port, token: this.token };
  }
  private startup?: Promise<unknown>;
  collectOnStartup() {
    if (this.mode === 'adaptive' && !this.closing)
      this.startup ??= Promise.allSettled([this.refresh(false), this.index()]);
    return this.startup;
  }
  close(): Promise<void> {
    return this.closeTask ??= this.shutdown();
  }
  private async shutdown() {
    this.closing = true;
    this.scanAbort.abort();
    this.scheduler.stop();
    this.updatePowerMonitor();
    for (const res of this.streams)
      res.end();
    this.streams.clear();
    // Stop accepting immediately; a partial request must not hold close() open
    // for the normal 20-second request timeout. Allow completed responses to flush.
    const httpClosed = new Promise<void>(resolve => this.http.close(() => resolve()));
    this.http.closeIdleConnections();
    const deadline = setTimeout(() => { for (const socket of this.sockets) socket.destroy(); }, 250);
    const closers = [this.runtime, ...this.adapters.values()].map(owner => Promise.resolve().then(() => owner?.close?.()));
    const results = await Promise.allSettled(closers);
    await httpClosed.finally(() => clearTimeout(deadline));
    await this.startup;
    await Promise.allSettled([...this.inFlight.values()].flatMap(f => [f.promise, ...(f.upgrade ? [f.upgrade] : [])]));
    await Promise.allSettled(this.requests);
    await this.powerPending;
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(r => r.reason), '关闭本地服务失败');
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    try {
      if (this.closing) {
        res.setHeader('Connection', 'close');
        return json(res, 503, { error: 'shutting down' });
      }
      const addr = this.http.address(), authority = addr && typeof addr === 'object' ? '127.0.0.1:' + addr.port : '';
      if (!authority || req.headers.host !== authority)
        return json(res, 403, { error: 'host' });
      const origin = req.headers.origin;
      if (origin && origin !== 'http://' + authority && !this.origins.has(origin))
        return json(res, 403, { error: 'origin' });
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS' && origin) {
        res.writeHead(204, { 'Access-Control-Allow-Headers': 'Content-Type, X-GPTBox-Access', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS' });
        res.end();
        return;
      }
      const value = req.headers['x-gptbox-access'] ?? req.headers['x-omnibox-access'];
      if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value) || !timingSafeEqual(Buffer.from(value), Buffer.from(this.token)))
        return json(res, 401, { error: 'unauthorized' });
      const url = new URL(req.url ?? '/', 'http://' + authority), path = url.pathname;
      if (await routeMaintenance(req, res, url, () => this.index().then(() => undefined))) return;
      const methods: Record<string, string[]> = {
        [P.STATE]: ['GET'], [P.CDP_STATUS]: ['GET'], [P.QUOTAS_REFRESH]: ['POST'], [P.LEDGER_REFRESH]: ['POST'], [P.LEDGER_SUMMARY]: ['GET'], [P.LEDGER_EVENTS]: ['GET'],
        [P.RECALL_SEARCH]: ['GET', 'POST'], [P.RECALL_REINDEX]: ['POST'], [P.HANDOFF_CREATE]: ['POST'], [P.HANDOFF_LIST]: ['GET'], [P.SETTINGS]: ['GET', 'POST', 'PATCH'], [P.EVENTS]: ['GET'],
        [P.PROXY]: ['GET', 'POST'], [P.PRICING]: ['GET'], [P.PRICING_OVERRIDE]: ['POST'], [P.PRICING_SYNC]: ['POST'], [P.PRICING_RESTORE]: ['POST'],
        [P.PRICING_REVALUE_PREVIEW]: ['POST'], [P.PRICING_REVALUE_APPLY]: ['POST'], [P.PRICING_REVALUE_ROLLBACK]: ['POST']
      };
      if (!Object.hasOwn(methods, path))
        return json(res, 404, { error: 'unknown path' });
      if (!methods[path].includes(req.method ?? ''))
        return json(res, 405, { error: 'method' });
      const input = req.method === 'GET' ? Object.fromEntries(url.searchParams) : await body(req);
      this.scanAbort.signal.throwIfAborted();
      if (input.host !== undefined && !hostId(input.host))
        throw new Failure('invalid', '未知宿主');
      let result;
      switch (path) {
        case P.STATE:
          this.setActivity({ ...this.activity, lastPanelMs: Date.now() });
          result = await this.state();
          break;
        case P.CDP_STATUS:
          result = { hosts: await this.connections(), hudEnabled: this.store.preference('hudEnabled') !== false,
            hudMetrics: (this.runtime?.status().hudMetrics ?? []).filter(metric => metric.host === 'codex') };
          break;
        case P.QUOTAS_REFRESH:
          if (input.interactive !== undefined && typeof input.interactive !== 'boolean')
            throw new Failure('invalid', '手动刷新标记必须为布尔值');
          result = await this.refresh(input.interactive !== false, input.host);
          break;
        case P.LEDGER_REFRESH:
          await this.index(input.host);
          result = { ledgerRevision: this.store.ledgerRevision() };
          break;
        case P.LEDGER_SUMMARY: {
          const { since, until } = ledgerBounds(input);
          const limit = Number(input.limit ?? 2000), offset = Number(input.offset ?? 0);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000 || !Number.isSafeInteger(offset) || offset < 0)
            throw new Failure('invalid', '账本分页无效');
          const filters = { ...ledgerFilters(input), ...(until == null ? {} : { until }),
            ...(input.view === 'tray' ? { trayOnly: true } : {}) };
          const records = this.store.ledgerRecords('codex', since, limit, offset, filters);
          const summary = this.store.ledgerSummary('codex', since, filters);
          const counted = Number(summary?.records);
          // today, 7d and 30d use local calendar days; 24h is rolling.
          // `from`/`to` (ISO date or epoch ms, at most 366 local days) replace the named window.
          result = {
            records,
            totalRecords: Number.isFinite(counted) && counted >= 0 ? counted : 0,
            summary,
            last24h: this.store.trayUsage(Date.now() - 86400000, 'codex'),
            cursorMeteredUsd: null,
          };
          break;
        }
        case P.LEDGER_EVENTS: {
          const { since, until } = ledgerBounds(input);
          const limit = Number(input.limit ?? 50), offset = Number(input.offset ?? 0);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0)
            throw new Failure('invalid', '请求明细分页无效');
          let snapshotAtMs: number | undefined;
          if (input.snapshotAtMs !== undefined && input.snapshotAtMs !== '') {
            snapshotAtMs = Number(input.snapshotAtMs);
            if (!Number.isSafeInteger(snapshotAtMs) || snapshotAtMs < 0) throw new Failure('invalid', '请求明细分页无效');
          }
          const filters = ledgerFilters(input);
          result = this.store.ledgerEvents('codex', since, {
            effort: filters.effort,
            includeSubagents: filters.includeSubagents,
            modelQuery: filters.model,
            environment: filters.environment,
            clientSource: filters.clientSource,
            until,
            offset,
            limit,
            freezeInserts: input.view === 'browse',
            ledgerRevision: input.ledgerRevision,
            snapshotAtMs,
          });
          break;
        }
        case P.RECALL_REINDEX:
          result = { sources: await this.index(input.host, true), indexedCount: this.store.recallCount() };
          break;
        case P.RECALL_SEARCH: {
          if (req.method === 'POST' && input.evidence !== undefined) {
            if (!validSpan(input.evidence)) throw new Failure('invalid', '证据坐标无效');
            result = { hit: this.store.evidenceSource(input.evidence) };
            break;
          }
          const query = input.q ?? input.query, limit = Number(input.limit ?? 50);
          if (typeof query !== 'string' || query.length > 2000 || !Number.isSafeInteger(limit) || limit < 1)
            throw new Failure('invalid', '检索条件无效');
          if (input.kind && !['user', 'assistant', 'command', 'tool', 'plan'].includes(input.kind))
            throw new Failure('invalid', '未知记录类型');
          result = { hits: this.store.search(query, 'codex', limit, input.kind) };
          break;
        }
        case P.HANDOFF_CREATE: {
          if (!hostId(input.sourceHost) || !hostId(input.targetHost) || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 4000 ||
            !Array.isArray(input.evidences) || input.evidences.length > 128 || !input.evidences.every(validSpan))
            throw new Failure('invalid', '交接包字段无效');
          if (input.dispatchViaCodexAppServer === true)
            throw new Failure('conflict', '当前仅支持本地草稿');
          if (input.id !== undefined && (typeof input.id !== 'string' || !input.id.length || input.id.length > 128) ||
            input.markdown !== undefined && typeof input.markdown !== 'string')
            throw new Failure('invalid', '草稿内容无效');
          if (input.status !== undefined && !['draft','copied'].includes(input.status) ||
              input.expectedRevision !== undefined && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0))
            throw new Failure('invalid', '草稿版本或状态无效');
          result = this.store.createHandoff(input.title, input.sourceHost, input.targetHost, input.evidences, { id: input.id, markdown: input.markdown, expectedRevision: input.expectedRevision, status: input.status });
          this.publish('handoff');
          break;
        }
        case P.HANDOFF_LIST:
          result = { packages: this.store.drafts() };
          break;
        case P.PROXY:
        case P.PRICING:
        case P.PRICING_OVERRIDE:
        case P.PRICING_SYNC:
        case P.PRICING_RESTORE:
        case P.PRICING_REVALUE_PREVIEW:
        case P.PRICING_REVALUE_APPLY:
        case P.PRICING_REVALUE_ROLLBACK: {
          const pricing = await handleProxyPricingRequest(this.store, req.method ?? 'GET', path, input);
          if (pricing === undefined) throw new Failure('invalid', '请求无效');
          if ((path === P.PRICING_REVALUE_APPLY || path === P.PRICING_REVALUE_ROLLBACK)
              && (pricing as { applied?: boolean }).applied) this.publish('index');
          result = pricing;
          break;
        }
        case P.SETTINGS: {
          if (req.method !== 'GET') {
            // Validate recognized legacy fields, but never persist credentials or
            // activate services removed from GPTBox. Unknown fields remain errors.
            const validators: Record<string, (value: unknown) => boolean> = {
              refreshMode: v => v === 'adaptive' || v === 'manual_only',
              privacyMasked: v => typeof v === 'boolean', hudEnabled: v => typeof v === 'boolean',
              antigravityLocale: v => ['zh-CN', 'en-US', 'system'].includes(String(v)),
              antigravityI18n: v => typeof v === 'boolean', cursorI18n: v => typeof v === 'boolean',
              geminiUsageSource: v => v === 'web' || v === 'cli',
              geminiCookieSource: v => ['auto', 'manual', 'off'].includes(String(v)),
              geminiManualCookie: v => typeof v === 'string' && v.length <= 16384 && !/[\r\n]/.test(v),
            };
            if (Object.entries(input).some(([key, value]) => !Object.hasOwn(validators, key) || !validators[key]!(value)))
              throw new Failure('invalid', '设置值无效');
            const mode = input.refreshMode ?? this.mode, masked = input.privacyMasked ?? this.masked;
            this.store.transaction(() => {
              this.store.setPreference('refreshMode', mode);
              this.store.setPreference('privacyMasked', masked);
              if (input.hudEnabled !== undefined) this.store.setPreference('hudEnabled', input.hudEnabled);
            });
            this.mode = mode;
            this.masked = masked;
            this.scheduler.configure(mode, this.activity);
            this.updatePowerMonitor();
            if (input.hudEnabled !== undefined)
              await this.runtime?.configure('system', this.store.preference('hudEnabled') !== false, false);
            this.publish('settings');
          }
          result = { refreshMode: this.mode, privacyMasked: this.masked, hudEnabled: this.store.preference('hudEnabled') !== false };
          break;
        }
        default:
          if (req.aborted || res.destroyed || res.writableEnded || !req.socket.writable) return;
          if (this.streams.size >= 16) return json(res, 503, { error: '事件连接过多' });
          res.once('close', () => this.streams.delete(res));
          res.once('error', () => { this.streams.delete(res); res.destroy(); });
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
          this.streams.add(res);
          this.writeStream(res, ': connected\n\n');
          return;
      }
      json(res, 200, result);
    } catch (e) {
      if (e instanceof RequestTooLarge) {
        res.setHeader('Connection', 'close');
        res.once('finish', () => req.destroy());
        return json(res, 413, { error: e.message });
      }
      json(res, e instanceof Failure ? (e.code === 'conflict' ? 409 : 400) : 500, { error: e instanceof Failure ? LogRedactor.redact(e.message) : '请求执行失败' });
    }
  }
}
