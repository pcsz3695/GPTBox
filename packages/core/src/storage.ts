import { DatabaseSync } from 'node:sqlite';
import { constants, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type {
  TrayUsageSummary, EvidenceSpan, HandoffPackage, HostId, QuotaSnapshot, RecallSearchHit, UsageLedgerRecord,
  LedgerAllTimeTotals, LedgerDailyBucket, LedgerHourlyBucket, LedgerModelUsage, LedgerTableSummary, LedgerTodayTotals,
  UsageEventsPage,
} from '../../shared/src/index.ts';
import { LogRedactor } from './policy.ts';
import { Failure, hash, homeHash, type RecallItem } from './contracts.ts';
import antigravityPrices from './adapters/antigravity/prices.json' with { type: 'json' };
import { MODEL_CATALOG_VERSION } from './adapters/antigravity/model-catalog.ts';

function checkedFile(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1 || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)))
    throw new Error('Unsafe storage file');
}

function privateDb(directory: string) {
  const dir = resolve(directory);
  const home = homedir();
  const support = process.platform === 'win32' ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : process.platform === 'darwin' ? join(home, 'Library', 'Application Support') : join(home, '.config');
  const hostRoots = new Set([join(home, '.codex'), join(home, '.gemini'), process.env.CODEX_HOME,
    ...['Antigravity', 'Codex', 'ChatGPT', 'com.openai.codex', 'Cursor', 'Grok Bot'].map(name => join(support, name))]
    .filter((root): root is string => !!root).map(homeHash));
  // Check the whole path before opening a file or creating any directory.
  for (let p = dir; ;) {
    if (hostRoots.has(homeHash(p)) || (process.platform === 'darwin' && p.toLowerCase().endsWith('.app')))
      throw new Error('GPTBox 数据目录与宿主目录重叠');
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const systemAlias = process.platform === 'darwin' && p !== dir &&
        ((p === '/tmp' && realpathSync(p) === '/private/tmp') || (p === '/var' && realpathSync(p) === '/private/var'));
      if (!systemAlias) throw new Error('Unsafe storage path');
    }
    const parent = resolve(p, '..');
    if (parent === p)
      break;
    p = parent;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    if (!lstatSync(dir).isDirectory()) throw new Error('Storage directory must be private');
  } else {
    const directoryFd = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
      const st = fstatSync(directoryFd);
      if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()))
        throw new Error('Storage directory must be owned by the current user');
      if ((st.mode & 0o777) !== 0o700) fchmodSync(directoryFd, 0o700);
    } finally { closeSync(directoryFd); }
  }
  const path = join(realpathSync(dir), 'omnibox.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal'])
    checkedFile(path + suffix);
  closeSync(openSync(path, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600));
  return path;
}
type Row = Record<string, any>;
const parse = (row: Row) => JSON.parse(row.data);
const clean = (text: string) => stripVTControlCharacters(text.replace(/\r\n?/g, '\n')).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
const take = (text: string, count: number) => text.length <= count ? text : Array.from(text.slice(0, count * 2)).slice(0, count).join('');

export const LEDGER_SCHEMA_VERSION = 3;
/** Keep the Antigravity & Codex formulas in sync with their adapters so startup purges stale rows. */
export function ledgerParserHash(host: 'codex' | 'antigravity') {
  if (host === 'antigravity') {
    return hash('antigravity:gravitybox-hud-parity-v3:' + LEDGER_SCHEMA_VERSION + MODEL_CATALOG_VERSION + JSON.stringify(antigravityPrices));
  }
  return hash('codex:token-segments-streaming-v3:' + LEDGER_SCHEMA_VERSION);
}
/** Unfinished Antigravity rows keep finishedAtMs=0 so a later scan can replace them; window queries fall back to startedAtMs. */
const LEDGER_AT = `coalesce(nullif(json_extract(data,'$.finishedAtMs'),0), json_extract(data,'$.startedAtMs'))`;
const LEDGER_MODEL = `coalesce(nullif(data->>'$.model',''),'unknown')`;
const LEDGER_EFFORT = `coalesce(nullif(data->>'$.effort',''),'unspecified')`;
// A text interval can cover only the visible part of a response. Use the
// matching numerator to recover seconds, never the response's billable total.
const SPEED_OUTPUT = `coalesce(data->>'$.speedOutputTokens',data->>'$.tokens.output')`;
const LEDGER_SPEED = `CASE WHEN json_type(data,'$.tokensPerSecond') IN ('integer','real')
  AND data->>'$.tokensPerSecond'>0 AND json_type(data,'$.tokens.output') IN ('integer','real')
  AND ${SPEED_OUTPUT} BETWEEN 10 AND (data->>'$.tokens.output')
  AND 1.0*${SPEED_OUTPUT}/(data->>'$.tokensPerSecond')>=0.1 THEN data->>'$.tokensPerSecond' END`;
// Keep this subquery as a coroutine. Flattening it would repeat the full JSON
// speed validation for every aggregate (average, peak, count and weighted TPS).
function speedRows(where: string) {
  return `(SELECT host, data, ${LEDGER_SPEED} AS validSpeed FROM usage_ledger WHERE ${where} LIMIT -1 OFFSET 0)`;
}
export interface LedgerFilters {
  model?: string;
  effort?: string;
  includeSubagents?: boolean;
  /** Exclusive end timestamp. When set, the summary is a custom range. */
  until?: number;
  /** Case-insensitive substring match. Used by the events feed, not the exact summary filter. */
  modelQuery?: string;
  offset?: number;
  limit?: number;
  /** Inclusive freeze point. Later pages pass the first response's value back. */
  snapshotAtMs?: number;
  ledgerRevision?: string;
  freezeInserts?: boolean;
  /** Menu bar only needs period, daily and model aggregates. */
  trayOnly?: boolean;
  /** `all` keeps every environment. Missing rows count as `local`. */
  environment?: string;
  /** `all` keeps every client source (`cli` / `desktop` / unspecified). */
  clientSource?: 'all' | 'cli' | 'desktop';
}
function ledgerWhere(host: string | null, options: LedgerFilters, bounds?: { since?: number; until?: number }) {
  const clauses: string[] = [];
  const values: (string | number)[] = [];
  if (bounds?.since !== undefined) { clauses.push(`${LEDGER_AT}>=?`); values.push(bounds.since); }
  if (bounds?.until !== undefined) { clauses.push(`${LEDGER_AT}<?`); values.push(bounds.until); }
  if (host !== null) { clauses.push('host=?'); values.push(host); }
  if (options.model !== undefined) { clauses.push(`${LEDGER_MODEL}=?`); values.push(options.model); }
  if (options.effort !== undefined) { clauses.push(`${LEDGER_EFFORT}=?`); values.push(options.effort); }
  if (options.includeSubagents === false) clauses.push(`coalesce(data->>'$.isSubagent',0)=0`);
  if (options.clientSource && options.clientSource !== 'all') {
    clauses.push(`json_extract(data,'$.clientSource')=?`);
    values.push(options.clientSource);
  }
  const environment = options.environment;
  if (environment && environment !== 'all') {
    if (environment === 'local') clauses.push(`coalesce(nullif(json_extract(data,'$.environmentId'), ''), 'local') = 'local'`);
    else { clauses.push(`json_extract(data,'$.environmentId') = ?`); values.push(environment); }
  }
  return { where: clauses.length ? clauses.join(' AND ') : '1', values };
}
function ledgerFilter(host: string | null, since: number, options: LedgerFilters) {
  return ledgerWhere(host, options, options.until === undefined ? { since } : { since, until: options.until });
}
const LEDGER_TOKENS = `coalesce(sum(data->>'$.tokens.uncachedInput'),0) AS uncachedInput,
  coalesce(sum(data->>'$.tokens.cacheRead'),0) AS cacheRead, coalesce(sum(data->>'$.tokens.cacheWrite'),0) AS cacheWrite,
  coalesce(sum(data->>'$.tokens.output'),0) AS output`;
const LEDGER_PARTS = `${LEDGER_TOKENS}, coalesce(sum(data->>'$.estimatedUsd'),0) AS usd, count(*) AS turns`;
function finite(value: unknown): number | null {
  if (typeof value === 'bigint') value = Number(value);
  const n = typeof value === 'number' ? value : value === null || value === undefined || value === '' ? NaN : Number(value);
  return Number.isFinite(n) ? n : null;
}
function countOf(value: unknown): number {
  return finite(value) ?? 0;
}
function moneyOf(value: unknown): number | null {
  return value === null || value === undefined ? null : finite(value);
}
function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
/** 366 local days for `all`; 30 for `30d`; 7 for `7d`; 1 for `today` and `24h`. */
function seriesDayCount(since: number, now: number): number {
  if (!(since > 0)) return 366;
  const span = now - since;
  if (span <= 36 * 60 * 60 * 1000) return 1;
  if (span <= 8 * 24 * 60 * 60 * 1000) return 7;
  return 30;
}
const MAX_LEDGER_DAYS = 366;
/** Inclusive local days covered by `[since, until)`. */
function explicitDayRange(since: number, until: number) {
  if (!(until > since)) throw new Error('开始日期不能晚于结束日期');
  const start = new Date(since);
  start.setHours(0, 0, 0, 0);
  const last = new Date(until - 1);
  last.setHours(0, 0, 0, 0);
  const dates: string[] = [];
  for (const cursor = new Date(start); cursor.getTime() <= last.getTime(); cursor.setDate(cursor.getDate() + 1)) {
    dates.push(formatLocalDate(cursor));
    if (dates.length > MAX_LEDGER_DAYS) throw new Error('自定义日期范围不能超过 366 天');
  }
  if (!dates.length) throw new Error('开始日期不能晚于结束日期');
  const end = new Date(last);
  end.setDate(end.getDate() + 1);
  return { startMs: start.getTime(), endMs: end.getTime(), dates };
}
function localDayRange(days: number, now: number) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const start = new Date(today);
  start.setDate(start.getDate() - (days - 1));
  const dates: string[] = [];
  for (const cursor = new Date(start); cursor.getTime() <= today.getTime(); cursor.setDate(cursor.getDate() + 1))
    dates.push(formatLocalDate(cursor));
  const end = new Date(today);
  end.setDate(end.getDate() + 1);
  return { startMs: start.getTime(), endMs: end.getTime(), dates };
}
function usageBucket(row: Row) {
  const uncachedInput = countOf(row.uncachedInput), cacheRead = countOf(row.cacheRead);
  const cacheWrite = countOf(row.cacheWrite), output = countOf(row.output);
  return {
    tokens: uncachedInput + cacheRead + cacheWrite + output,
    uncachedInput, cacheRead, cacheWrite, output, usd: countOf(row.usd), turns: countOf(row.turns),
  };
}
function emptyBucket() {
  return { tokens: 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, usd: 0, turns: 0 };
}

function tokenTotal(tokens: UsageLedgerRecord['tokens'] | undefined) {
  if (!tokens) return 0;
  return (tokens.uncachedInput ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0) + (tokens.output ?? 0);
}

function nativeSpan(e: EvidenceSpan): EvidenceSpan {
  const prefix = ['gptbox-slice:', 'omnibox-slice:'].find(key => e.itemId.startsWith(key));
  if (!prefix) return e;
  let view;
  try { view = JSON.parse(Buffer.from(e.itemId.slice(prefix.length), 'base64url').toString()); } catch { /* invalid encoding */ }
  if (!Array.isArray(view) || typeof view[0] !== 'string' || !Number.isSafeInteger(view[1]) || view[1] < 0)
    throw new Failure('invalid', '证据视图无效');
  return { ...e, itemId: view[0], startCodePoint: e.startCodePoint + view[1], endCodePoint: e.endCodePoint + view[1] };
}

export function usagePricingFingerprint(record: UsageLedgerRecord): string {
  const tokens = record.tokens ?? { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  return [record.model, tokens.uncachedInput ?? 0, tokens.cacheRead ?? 0, tokens.cacheWrite ?? 0, tokens.output ?? 0, record.startedAtMs].join('\u001f');
}

export interface StoredRateLock {
  host: string;
  scope: string;
  id: string;
  unitPrice: string;
  usd: number;
  savedUsd: number | null;
  fingerprint: string;
}

export interface StoredRevalueSnapshot {
  id: string;
  mode: string;
  beforeUsd: number;
  afterUsd: number;
  changedCount: number;
  payload: string;
  createdAtMs: number;
}

export interface UsageRow {
  host: string;
  scope: string;
  id: string;
  record: UsageLedgerRecord;
}

export class StorageEngine {
  private db: DatabaseSync;
  private readonly instanceId = randomUUID();
  private summaryRevision = '';
  private readonly summaries = new Map<string, { at: number; json: string }>();
  // Connection-local revision follows SQLite rollback and ignores non-ledger writes.
  ledgerRevision() {
    const n = this.db.prepare('SELECT n FROM ledger_revision').get()!.n;
    return this.instanceId + ':' + n + ':' + formatLocalDate(new Date());
  }
  private indexedSearch = false;
  private readonly directory: string | null;
  constructor(directory: string) {
    this.directory = directory === ':memory:' ? null : resolve(directory);
    this.db = new DatabaseSync(directory === ':memory:' ? directory : privateDb(directory), { timeout: 3000 });
    try {
      // Use the same local calendar as localDayRange. On macOS SQLite's 'localtime'
      // modifier performs an expensive system timezone lookup for every row.
      this.db.function('ledger_day', { directOnly: true }, ms => formatLocalDate(new Date(Number(ms))));
      this.db.function('ledger_hour', { directOnly: true }, ms => new Date(Number(ms)).getHours());
      this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY;
        CREATE TABLE IF NOT EXISTS usage_ledger(host TEXT, scope TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(host,scope,id)) WITHOUT ROWID;
        CREATE TEMP TABLE ledger_revision(n INTEGER NOT NULL);
        INSERT INTO ledger_revision VALUES(0);
        -- Keep a bounded, rollback-safe insert history for the request browser.
        -- Updates and deletes advance n without adding a key, invalidating older pages.
        CREATE TEMP TABLE ledger_inserts(rev INTEGER PRIMARY KEY, host TEXT, scope TEXT, id TEXT);
        CREATE TEMP TRIGGER ledger_insert AFTER INSERT ON usage_ledger BEGIN
          UPDATE ledger_revision SET n=n+1;
          INSERT INTO ledger_inserts SELECT n, NEW.host, NEW.scope, NEW.id FROM ledger_revision;
          DELETE FROM ledger_inserts WHERE rev <= (SELECT n-4096 FROM ledger_revision);
        END;
        CREATE TEMP TRIGGER ledger_update AFTER UPDATE ON usage_ledger BEGIN UPDATE ledger_revision SET n=n+1; END;
        CREATE TEMP TRIGGER ledger_delete AFTER DELETE ON usage_ledger BEGIN UPDATE ledger_revision SET n=n+1; END;
        CREATE INDEX IF NOT EXISTS usage_effective_time ON usage_ledger(host,${LEDGER_AT} DESC,scope,id);
        CREATE INDEX IF NOT EXISTS usage_finished ON usage_ledger(json_extract(data,'$.finishedAtMs') DESC,host,scope,id);
        CREATE INDEX IF NOT EXISTS usage_conversation ON usage_ledger(host,scope,json_extract(data,'$.conversationId'));
        CREATE INDEX IF NOT EXISTS usage_client_source ON usage_ledger(host,json_extract(data,'$.clientSource'));
        CREATE INDEX IF NOT EXISTS usage_environment ON usage_ledger(coalesce(nullif(json_extract(data,'$.environmentId'), ''), 'local'));
        CREATE TABLE IF NOT EXISTS usage_identities(host TEXT,scope TEXT,signature TEXT,id TEXT NOT NULL, PRIMARY KEY(host,scope,signature)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS recall_items(host TEXT, home TEXT, conv TEXT, item TEXT, turn TEXT, body TEXT NOT NULL, ts INTEGER, data TEXT NOT NULL,
          PRIMARY KEY(host,home,conv,turn,item));
        CREATE INDEX IF NOT EXISTS recall_time ON recall_items(ts DESC);
        CREATE TABLE IF NOT EXISTS recall_budget(host TEXT,home TEXT,conv TEXT,items INTEGER,chars INTEGER,
          PRIMARY KEY(host,home,conv)) WITHOUT ROWID;
        INSERT OR IGNORE INTO recall_budget SELECT host,home,conv,count(*),sum(length(body)) FROM recall_items
          WHERE NOT EXISTS (SELECT 1 FROM recall_budget) GROUP BY host,home,conv;
        CREATE TRIGGER IF NOT EXISTS recall_insert AFTER INSERT ON recall_items BEGIN
          INSERT INTO recall_budget VALUES(NEW.host,NEW.home,NEW.conv,1,length(NEW.body))
          ON CONFLICT(host,home,conv) DO UPDATE SET items=items+1,chars=chars+length(NEW.body);
        END;
        CREATE TRIGGER IF NOT EXISTS recall_update AFTER UPDATE ON recall_items BEGIN
          UPDATE recall_budget SET chars=chars-length(OLD.body)+length(NEW.body)
            WHERE host=NEW.host AND home=NEW.home AND conv=NEW.conv;
        END;
        CREATE TRIGGER IF NOT EXISTS recall_remove AFTER DELETE ON recall_items BEGIN
          UPDATE recall_budget SET items=items-1,chars=chars-length(OLD.body)
            WHERE host=OLD.host AND home=OLD.home AND conv=OLD.conv;
        END;
        CREATE TABLE IF NOT EXISTS handoff_drafts(id TEXT PRIMARY KEY, data TEXT NOT NULL, revision INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS quota_snapshots(host TEXT, scope TEXT, data TEXT NOT NULL, PRIMARY KEY(host,scope)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS preferences(key TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS usage_rate_locks(host TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL,
          unit_price TEXT NOT NULL, usd REAL NOT NULL, saved_usd REAL, fingerprint TEXT NOT NULL, locked_at_ms INTEGER NOT NULL,
          PRIMARY KEY(host, scope, id)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS usage_revalue_snapshots(id TEXT PRIMARY KEY, phase TEXT NOT NULL, mode TEXT NOT NULL,
          before_usd REAL NOT NULL, after_usd REAL NOT NULL, changed_count INTEGER NOT NULL, payload TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS scan_checkpoints(key TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ledger_parsers(host TEXT,scope TEXT,schema_version INTEGER NOT NULL,parser_hash TEXT NOT NULL,
          PRIMARY KEY(host,scope)) WITHOUT ROWID;`);
      // Reconcile before exposing any totals, even when every old source has disappeared.
      this.transaction(() => {
        for (const host of ['codex', 'antigravity'] as const) {
          const scopes = this.db.prepare('SELECT scope FROM usage_ledger WHERE host=? UNION SELECT scope FROM ledger_parsers WHERE host=?').all(host, host);
          for (const { scope } of scopes) this.resetHostLedger(host, String(scope), ledgerParserHash(host));
        }
      });
      const table = this.db.prepare("SELECT wr FROM pragma_table_list WHERE name='recall_items'").get();
      if (table?.wr === 0) this.prepareSearchIndex();
    } catch (e) {
      this.db.close();
      throw e;
    }
  }
  private prepareSearchIndex() {
    const existing = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='recall_fts'").get();
    if (!existing) {
      try {
        this.transaction(() => this.db.exec(`
          CREATE VIRTUAL TABLE recall_fts USING fts5(body,content='recall_items',content_rowid='rowid',tokenize='trigram');
          CREATE TRIGGER recall_fts_insert AFTER INSERT ON recall_items BEGIN
            INSERT INTO recall_fts(rowid,body) VALUES(new.rowid,new.body);
          END;
          CREATE TRIGGER recall_fts_update AFTER UPDATE OF body ON recall_items BEGIN
            INSERT INTO recall_fts(recall_fts,rowid,body) VALUES('delete',old.rowid,old.body);
            INSERT INTO recall_fts(rowid,body) VALUES(new.rowid,new.body);
          END;
          CREATE TRIGGER recall_fts_remove AFTER DELETE ON recall_items BEGIN
            INSERT INTO recall_fts(recall_fts,rowid,body) VALUES('delete',old.rowid,old.body);
          END;
          INSERT INTO recall_fts(recall_fts) VALUES('rebuild');`));
      } catch (error) {
        if (/no such (module|tokenizer)/.test(String(error))) return;
        throw error;
      }
    }
    try {
      this.db.prepare('SELECT rowid FROM recall_fts WHERE recall_fts MATCH ? LIMIT 0').all('"probe"');
      this.indexedSearch = true;
    } catch {
      // A pre-existing unusable virtual table must not break history reads or writes.
      this.indexedSearch = false;
      this.disableRecallTriggers();
    }
  }
  private disableRecallTriggers() {
    const drop = () => this.db.exec(`DROP TRIGGER IF EXISTS recall_fts_insert;
      DROP TRIGGER IF EXISTS recall_fts_update;
      DROP TRIGGER IF EXISTS recall_fts_remove;`);
    if (this.db.isTransaction) drop();
    else this.transaction(drop);
  }
  close() { this.summaries.clear(); this.db.close(); }
  dataDirectory() { return this.directory; }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      if (this.db.isTransaction) {
        try { this.db.exec('ROLLBACK'); } catch { /* Preserve the original failure. */ }
      }
      throw e;
    }
  }
  checkpoint(key: string) { const row = this.db.prepare('SELECT data FROM scan_checkpoints WHERE key=?').get(key); return row && parse(row); }
  saveCheckpoint(key: string, data: unknown) { this.db.prepare('INSERT OR REPLACE INTO scan_checkpoints VALUES(?,?)').run(key, JSON.stringify(data)); }
  /** Invalidate derived data only; callers may include this in their ingestion transaction. */
  resetHostLedger(host: HostId, scope: string, parserHash: string, schemaVersion = LEDGER_SCHEMA_VERSION): number {
    if (!parserHash || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1) throw new Error('Invalid ledger parser version');
    const reset = () => {
      const previous = this.db.prepare('SELECT schema_version,parser_hash FROM ledger_parsers WHERE host=? AND scope=?').get(host, scope);
      if (previous && Number(previous.schema_version) > schemaVersion) throw new Error('Cannot downgrade ledger parser schema');
      const removed = Number(this.db.prepare(`DELETE FROM usage_ledger WHERE host=? AND scope=? AND
        (coalesce(data->>'$.parserHash','')<>? OR coalesce(data->>'$.schemaVersion',0)<>?)`).run(host, scope, parserHash, schemaVersion).changes);
      this.db.prepare(`DELETE FROM usage_identities WHERE host=? AND scope=? AND NOT EXISTS
        (SELECT 1 FROM usage_ledger l WHERE l.host=usage_identities.host AND l.scope=usage_identities.scope AND l.id=usage_identities.id)`).run(host, scope);
      if (removed || (previous && (previous.parser_hash !== parserHash || previous.schema_version !== schemaVersion))) {
        // Legacy scan keys are opaque hashes with no owner. Replaying their derived
        // cursors is safe; retain owned cursors for other homes and all recall/drafts.
        this.db.prepare(`DELETE FROM scan_checkpoints WHERE
          (data->>'$._ledger.host'=? AND data->>'$._ledger.scope'=?) OR
          (json_type(data,'$._ledger') IS NULL AND length(key)=64 AND key NOT GLOB '*[^0-9a-f]*' AND json_type(data,'$.identity')='text') OR
          (?='codex' AND (instr(key,?)=1 OR instr(key,?)=1))`)
          .run(host, scope, host, 'codex-thread:' + scope + ':', 'codex-session:' + scope + ':');
        this.retireScopePricing(host, scope);
      }
      this.db.prepare('INSERT OR REPLACE INTO ledger_parsers VALUES(?,?,?,?)').run(host, scope, schemaVersion, parserHash);
      return removed;
    };
    return this.db.isTransaction ? reset() : this.transaction(reset);
  }
  ensureLedgerParser(host: HostId, scope: string, parserHash: string, schemaVersion = LEDGER_SCHEMA_VERSION) {
    const previous = this.db.prepare('SELECT schema_version,parser_hash FROM ledger_parsers WHERE host=? AND scope=?').get(host, scope);
    return previous?.schema_version === schemaVersion && previous.parser_hash === parserHash ? 0 : this.resetHostLedger(host, scope, parserHash, schemaVersion);
  }
  preference(key: string) { const r = this.db.prepare('SELECT data FROM preferences WHERE key=?').get(key); return r && parse(r); }
  setPreference(key: string, value: unknown) { this.db.prepare('INSERT OR REPLACE INTO preferences VALUES(?,?)').run(key, JSON.stringify(value)); }
  // Called in the same batch transaction as the scan checkpoint. A response can be
  // logged after its legacy counter, including in a later incremental scan.
  private frozenUsage(record: UsageLedgerRecord): UsageLedgerRecord {
    const lock = this.getRateLock(record.host, record.accountScopeId, record.id);
    if (!lock || lock.fingerprint !== usagePricingFingerprint(record)) return record;
    if (record.estimatedUsd === lock.usd && record.estimatedSavedUsd === lock.savedUsd) return record;
    return { ...record, estimatedUsd: lock.usd, estimatedSavedUsd: lock.savedUsd };
  }
  private rememberRateLock(record: UsageLedgerRecord) {
    if (typeof record.estimatedUsd === 'number' && Number.isFinite(record.estimatedUsd)) {
      const previous = this.getRateLock(record.host, record.accountScopeId, record.id);
      this.writeRateLock({
        host: record.host, scope: record.accountScopeId, id: record.id,
        unitPrice: previous && previous.fingerprint === usagePricingFingerprint(record) ? previous.unitPrice : JSON.stringify({ model: record.model, frozen: true }),
        usd: record.estimatedUsd,
        savedUsd: typeof record.estimatedSavedUsd === 'number' && Number.isFinite(record.estimatedSavedUsd) ? record.estimatedSavedUsd : null,
        fingerprint: usagePricingFingerprint(record),
      });
      return;
    }
    this.deleteRateLock(record.host, record.accountScopeId, record.id);
  }
  addUsage(record: UsageLedgerRecord, signature?:string): number {
    const payload = record as UsageLedgerRecord & { schemaVersion?: number; parserHash?: string };
    const nextVer = Number(payload.schemaVersion ?? 0);
    const nextHash = String(payload.parserHash ?? '');
    if (nextHash && nextVer > 0) {
      // Purge and insert commit together even for callers outside a scan batch.
      if (!this.db.isTransaction) return this.transaction(() => this.addUsage(record, signature));
      // Scope cleanup drops every price lock. This row is rewritten in the same
      // statement, so only its own lock is put back to keep the historical fee.
      const keptLock = this.getRateLock(record.host, record.accountScopeId, record.id);
      this.ensureLedgerParser(record.host, record.accountScopeId, nextHash, nextVer);
      if (keptLock && !this.getRateLock(record.host, record.accountScopeId, record.id)) this.writeRateLock(keptLock);
    }
    const usage = this.frozenUsage(record);
    const existing = this.db.prepare('SELECT data FROM usage_ledger WHERE host=? AND scope=? AND id=?')
      .get(usage.host, usage.accountScopeId, usage.id);
    if (existing) {
      const old = parse(existing);
      const oldVer = Number(old.schemaVersion ?? 0);
      const oldHash = String(old.parserHash ?? '');
      const versionBump = (nextVer > oldVer) || (nextHash && oldHash && nextHash !== oldHash && nextVer >= oldVer);
      const grew = (usage.host === 'antigravity' || usage.host === 'gemini') && (
        tokenTotal(usage.tokens) > tokenTotal(old.tokens) || (Number(old.finishedAtMs) === 0 && usage.finishedAtMs > 0)
      );
      if (versionBump || grew) {
        this.db.prepare('UPDATE usage_ledger SET data=? WHERE host=? AND scope=? AND id=?')
          .run(JSON.stringify(usage), usage.host, usage.accountScopeId, usage.id);
        if (signature) {
          const key = [usage.host, usage.accountScopeId, signature];
          this.db.prepare('INSERT OR REPLACE INTO usage_identities VALUES(?,?,?,?)').run(...key, usage.id);
        }
        this.rememberRateLock(usage);
        return 1;
      }
      // Fill only missing timing on an exact response match. The stored
      // billing record, its price lock and any revaluation stay untouched.
      if (usage.host === 'codex' && usage.id.startsWith('response:') && old.tokensPerSecond == null &&
        old.conversationId === usage.conversationId && old.turnId === usage.turnId &&
        old.tokens?.output === usage.tokens.output && usage.speedOutputTokens != null &&
        Number.isSafeInteger(usage.speedOutputTokens) && usage.speedOutputTokens >= 10 &&
        usage.speedOutputTokens <= usage.tokens.output && usage.tokensPerSecond != null &&
        Number.isFinite(usage.tokensPerSecond) && usage.tokensPerSecond > 0 &&
        usage.speedOutputTokens / usage.tokensPerSecond >= 0.1) {
        this.db.prepare(`UPDATE usage_ledger SET data=json_set(data,'$.tokensPerSecond',?,'$.speedOutputTokens',?)
          WHERE host=? AND scope=? AND id=?`).run(usage.tokensPerSecond, usage.speedOutputTokens, usage.host, usage.accountScopeId, usage.id);
      }
    }
    if(signature){
      const key=[usage.host,usage.accountScopeId,signature];
      const previous=this.db.prepare('SELECT id FROM usage_identities WHERE host=? AND scope=? AND signature=?').get(...key);
      const oldId=String(previous?.id ?? '');
      if(oldId.startsWith('response:') && usage.id.startsWith('legacy:')) return 0;
      if(oldId.startsWith('legacy:') && usage.id.startsWith('response:')){
        if (existing) {
          // The response row is already authoritative. Repoint the identity and drop the legacy row
          // without UPDATE OR REPLACE, which would delete the protected payload on a primary-key clash.
          this.db.prepare('UPDATE usage_identities SET id=? WHERE host=? AND scope=? AND signature=?').run(usage.id,...key);
          this.db.prepare('DELETE FROM usage_ledger WHERE host=? AND scope=? AND id=?').run(usage.host, usage.accountScopeId, oldId);
          this.deleteRateLock(usage.host, usage.accountScopeId, oldId);
          return 1;
        }
        this.db.prepare('UPDATE usage_ledger SET id=?,data=? WHERE host=? AND scope=? AND id=?')
          .run(usage.id,JSON.stringify(usage),usage.host,usage.accountScopeId,oldId);
        this.db.prepare('UPDATE usage_identities SET id=? WHERE host=? AND scope=? AND signature=?').run(usage.id,...key);
        this.deleteRateLock(usage.host, usage.accountScopeId, oldId);
        this.rememberRateLock(usage);
        return 0;
      }
      this.db.prepare('INSERT OR IGNORE INTO usage_identities VALUES(?,?,?,?)').run(...key,usage.id);
    }
    if ((usage.host === 'antigravity' || usage.host === 'gemini') && usage.finishedAtMs > 0) {
      const finished = this.db.prepare("UPDATE usage_ledger SET data=? WHERE host=? AND scope=? AND id=? AND json_extract(data,'$.finishedAtMs')=0")
        .run(JSON.stringify(usage), usage.host, usage.accountScopeId, usage.id);
      if (finished.changes) this.rememberRateLock(usage);
    }
    const inserted = Number(this.db.prepare('INSERT OR IGNORE INTO usage_ledger VALUES(?,?,?,?)').run(usage.host, usage.accountScopeId, usage.id, JSON.stringify(usage)).changes);
    if (inserted) this.rememberRateLock(usage);
    return inserted;
  }
  /** Only repair rows already attributed to this verified Codex child thread. */
  backfillCodexSubagent(scope: string, conversationId: string): number {
    if (!scope || !conversationId) return 0;
    return Number(this.db.prepare(
      `UPDATE usage_ledger SET data=json_set(data,'$.isSubagent',json('true'))
       WHERE host='codex' AND scope=? AND json_extract(data,'$.conversationId')=? AND coalesce(data->>'$.isSubagent',0)=0`,
    ).run(scope, conversationId).changes);
  }
  backfillClientSource(host: string, scope: string, conversationId: string, clientSource: 'cli' | 'desktop'): number {
    if (!conversationId) return 0;
    return Number(
      this.db.prepare(
        `UPDATE usage_ledger SET data=json_set(data,'$.clientSource',?) WHERE host=? AND scope=? AND json_extract(data,'$.conversationId')=? AND json_extract(data,'$.clientSource') IS NULL`,
      ).run(clientSource, host, scope, conversationId).changes,
    );
  }
  conversationUsage(host: HostId, scope: string, conversation: string): UsageLedgerRecord[] {
    return this.db.prepare("SELECT data FROM usage_ledger WHERE host=? AND scope=? AND json_extract(data,'$.conversationId')=? ORDER BY json_extract(data,'$.finishedAtMs'),id")
      .all(host, scope, conversation).map(parse);
  }
  ledgerSummary(host: string | null = null, since = 0, options: LedgerFilters = {}): LedgerTableSummary {
    const { where, values } = ledgerFilter(host, since, options);
    const now = Date.now();
    const today = localDayRange(1, now);
    const days = seriesDayCount(since, now);
    const revision = this.ledgerRevision();
    // Never publish a snapshot of uncommitted writes: a rollback can reuse its revision.
    const cacheable = host !== null && !this.db.isTransaction;
    const key = JSON.stringify([where, values, !!options.trayOnly, days, today.startMs, new Date(now).getTimezoneOffset(), process.env.TZ]);
    if (cacheable) {
      if (this.summaryRevision !== revision) {
        this.summaries.clear();
        this.summaryRevision = revision;
      }
      const cached = this.summaries.get(key);
      if (cached && now >= cached.at) return JSON.parse(cached.json) as LedgerTableSummary;
    }
    const aggregate = `COUNT(*) AS records, coalesce(sum(data->>'$.tokens.uncachedInput'),0) AS uncachedInput,
      coalesce(sum(data->>'$.tokens.cacheRead'),0) AS cacheRead, coalesce(sum(data->>'$.tokens.cacheWrite'),0) AS cacheWrite,
      coalesce(sum(data->>'$.tokens.output'),0) AS output, sum(data->>'$.estimatedUsd') AS estimatedUsd,
      coalesce(sum(data->>'$.tokens.reasoningOutput'),0) AS reasoningOutput,
      count(*)-count(data->>'$.estimatedUsd') AS unpricedRecords, sum(data->>'$.estimatedSavedUsd') AS estimatedSavedUsd,
      avg(validSpeed) AS avgTps, max(validSpeed) AS peakTps, count(validSpeed) AS tpsSamples`;
    const totals = this.db.prepare(`SELECT ${aggregate} FROM ${speedRows(where)}`).get(...values)!;
    const speed = options.trayOnly ? { medianTps: null } : this.db.prepare(`WITH samples AS (
        SELECT ${LEDGER_SPEED} AS speed FROM usage_ledger WHERE ${where}
      ), ranked AS (
        SELECT speed, row_number() OVER (ORDER BY speed) AS position, count(*) OVER () AS samples
        FROM samples WHERE speed IS NOT NULL
      ) SELECT avg(speed) AS medianTps FROM ranked WHERE position IN ((samples+1)/2,(samples+2)/2)`).get(...values)!;
    const byHost = host !== null
      ? (totals.records ? [{ host, ...totals }] : [])
      : this.db.prepare(`SELECT host, ${aggregate} FROM ${speedRows(where)} GROUP BY host ORDER BY host`).all(...values);
    const byModelEffort = options.trayOnly ? [] : this.db.prepare(`SELECT host, ${LEDGER_MODEL} AS model, ${LEDGER_EFFORT} AS effort,
      count(*) AS turns, ${aggregate} FROM ${speedRows(where)}
      GROUP BY host, ${LEDGER_MODEL}, ${LEDGER_EFFORT} ORDER BY host, model, effort`).all(...values);
    const series = options.until === undefined
      ? localDayRange(days, now)
      : explicitDayRange(since, options.until);
    const todayWhere = ledgerWhere(host, options, { since: today.startMs, until: now + 1 });
    const hourlyRows = this.db.prepare(`SELECT ledger_hour(${LEDGER_AT}) AS hour, ${LEDGER_PARTS}
      FROM usage_ledger WHERE ${todayWhere.where} GROUP BY 1`).all(...todayWhere.values);
    const hourlyToday: LedgerHourlyBucket[] = Array.from({ length: 24 }, (_, hour) => ({ hour, ...emptyBucket() }));
    for (const row of hourlyRows) {
      const hour = finite(row.hour);
      if (hour !== null && hour >= 0 && hour <= 23) hourlyToday[hour] = { hour, ...usageBucket(row) };
    }
    let dailySeries: LedgerDailyBucket[];
    if (host !== null) {
      // Seek each local day on (host, effective time). No per-row clock conversion
      // or temporary GROUP BY table, even on 23- and 25-hour days.
      const filters = ledgerWhere(host, options);
      const statement = this.db.prepare(`SELECT ${LEDGER_PARTS} FROM usage_ledger
        WHERE ${LEDGER_AT}>=? AND ${LEDGER_AT}<? AND ${filters.where}`);
      const cursor = new Date(series.startMs);
      dailySeries = series.dates.map(date => {
        const start = cursor.getTime();
        cursor.setDate(cursor.getDate() + 1);
        cursor.setHours(0, 0, 0, 0);
        const row = statement.get(start, cursor.getTime(), ...filters.values)!;
        return { date, ...usageBucket(row) };
      });
    } else {
      // Without the leading host constraint, one scan is cheaper than one per day.
      const seriesWhere = ledgerWhere(host, options, { since: series.startMs, until: series.endMs });
      const dailyRows = this.db.prepare(`SELECT ledger_day(${LEDGER_AT}) AS date, ${LEDGER_PARTS}
        FROM usage_ledger WHERE ${seriesWhere.where} GROUP BY 1`).all(...seriesWhere.values);
      const dailyByDate = new Map(dailyRows.map(row => [String(row.date), usageBucket(row)]));
      dailySeries = series.dates.map(date => ({ date, ...(dailyByDate.get(date) ?? emptyBucket()) }));
    }
    let hourlySeries: LedgerHourlyBucket[] | undefined;
    if (series.dates.length === 1) {
      const hourWhere = ledgerWhere(host, options, { since: series.startMs, until: series.endMs });
      const hourRows = this.db.prepare(`SELECT ledger_hour(${LEDGER_AT}) AS hour, ${LEDGER_PARTS}
        FROM usage_ledger WHERE ${hourWhere.where} GROUP BY 1`).all(...hourWhere.values);
      hourlySeries = Array.from({ length: 24 }, (_, hour) => ({ hour, ...emptyBucket() }));
      for (const row of hourRows) {
        const hour = finite(row.hour);
        if (hour !== null && hour >= 0 && hour <= 23) hourlySeries[hour] = { hour, ...usageBucket(row) };
      }
    }
    const modelsFor = (where: string, values: (string | number)[]): LedgerModelUsage[] => {
    const modelRows = this.db.prepare(`SELECT host, ${LEDGER_MODEL} AS model, count(*) AS turns, ${LEDGER_TOKENS},
      count(*)-count(data->>'$.estimatedUsd') AS unpricedRecords,
      sum(data->>'$.estimatedUsd') AS usd, sum(data->>'$.estimatedSavedUsd') AS savedUsd
      FROM usage_ledger WHERE ${where} GROUP BY host, ${LEDGER_MODEL}`).all(...values);
    const byModel: LedgerModelUsage[] = modelRows.map(row => {
      const bucket = usageBucket(row);
      return {
        unpricedRecords: countOf(row.unpricedRecords), model: String(row.model || 'unknown'), host: String(row.host) as HostId, turns: countOf(row.turns),
        totalTokens: bucket.tokens, uncachedInput: bucket.uncachedInput, cacheRead: bucket.cacheRead,
        cacheWrite: bucket.cacheWrite, output: bucket.output, usd: moneyOf(row.usd), savedUsd: moneyOf(row.savedUsd),
        share: 0, costShare: 0,
      };
    });
    byModel.sort((a, b) => {
      if (a.usd !== b.usd) {
        if (a.usd === null) return 1;
        if (b.usd === null) return -1;
        return b.usd - a.usd;
      }
      if (a.totalTokens !== b.totalTokens) return b.totalTokens - a.totalTokens;
      return a.host < b.host ? -1 : a.host > b.host ? 1 : a.model < b.model ? -1 : a.model > b.model ? 1 : 0;
    });
    const tokenTotal = byModel.reduce((sum, row) => sum + row.totalTokens, 0);
    const costTotal = byModel.reduce((sum, row) => sum + (row.usd ?? 0), 0);
    for (const row of byModel) {
      row.share = tokenTotal > 0 ? row.totalTokens / tokenTotal : 0;
      row.costShare = costTotal > 0 && row.usd !== null ? row.usd / costTotal : 0;
    }
    return byModel;
    };
    const byModel = modelsFor(where, values);
    const todayByModel = modelsFor(todayWhere.where, todayWhere.values);
    const inputTokens = countOf(totals.uncachedInput) + countOf(totals.cacheRead) + countOf(totals.cacheWrite);
    const weighted = options.trayOnly ? { duration: 0, output: 0 } : this.db.prepare(`SELECT
      sum(${SPEED_OUTPUT}) AS output, sum(1.0*${SPEED_OUTPUT}/validSpeed) AS duration
      FROM ${speedRows(where)} WHERE validSpeed IS NOT NULL`).get(...values)!;
    const duration = countOf(weighted.duration);
    const spanTotals = (bounds?: { since?: number; until?: number }): LedgerAllTimeTotals & Partial<LedgerTodayTotals> => {
      const filter = ledgerWhere(host, options, bounds);
      const row = this.db.prepare(`SELECT count(*) AS records, count(*)-count(data->>'$.estimatedUsd') AS unpricedRecords, count(*) AS turns, ${LEDGER_TOKENS},
        sum(data->>'$.estimatedUsd') AS estimatedUsd, sum(data->>'$.estimatedSavedUsd') AS estimatedSavedUsd
        FROM usage_ledger WHERE ${filter.where}`).get(...filter.values)!;
      const bucket = usageBucket(row);
      return {
        unpricedRecords: countOf(row.unpricedRecords), records: countOf(row.records), totalTokens: bucket.tokens,
        uncachedInput: bucket.uncachedInput, cacheRead: bucket.cacheRead, cacheWrite: bucket.cacheWrite, output: bucket.output,
        estimatedUsd: moneyOf(row.estimatedUsd), estimatedSavedUsd: moneyOf(row.estimatedSavedUsd),
      };
    };
    const lifetime = spanTotals();
    const todaySpan = spanTotals({ since: today.startMs, until: now + 1 });
    const allTimeTotals: LedgerAllTimeTotals = {
      unpricedRecords: lifetime.unpricedRecords, records: lifetime.records, totalTokens: lifetime.totalTokens,
      estimatedUsd: lifetime.estimatedUsd, estimatedSavedUsd: lifetime.estimatedSavedUsd,
    };
    const todayTotals: LedgerTodayTotals = {
      unpricedRecords: todaySpan.unpricedRecords, records: todaySpan.records, totalTokens: todaySpan.totalTokens,
      uncachedInput: todaySpan.uncachedInput ?? 0, cacheRead: todaySpan.cacheRead ?? 0,
      cacheWrite: todaySpan.cacheWrite ?? 0, output: todaySpan.output ?? 0,
      estimatedUsd: todaySpan.estimatedUsd, estimatedSavedUsd: todaySpan.estimatedSavedUsd,
    };
    const summary: LedgerTableSummary = {
      ledgerRevision: revision,
      records: countOf(totals.records),
      uncachedInput: countOf(totals.uncachedInput),
      cacheRead: countOf(totals.cacheRead),
      cacheWrite: countOf(totals.cacheWrite),
      output: countOf(totals.output),
      reasoningOutput: countOf(totals.reasoningOutput),
      estimatedUsd: moneyOf(totals.estimatedUsd),
      estimatedSavedUsd: moneyOf(totals.estimatedSavedUsd),
      unpricedRecords: countOf(totals.unpricedRecords),
      avgTps: moneyOf(totals.avgTps),
      medianTps: moneyOf(speed.medianTps),
      peakTps: moneyOf(totals.peakTps),
      tpsSamples: countOf(totals.tpsSamples),
      byHost: byHost as unknown as LedgerTableSummary['byHost'],
      byModelEffort: byModelEffort as unknown as LedgerTableSummary['byModelEffort'],
      byModel, todayByModel, hourlyToday, dailySeries,
      ...(hourlySeries ? { hourlySeries } : {}),
      cacheHitRatio: inputTokens > 0 ? countOf(totals.cacheRead) / inputTokens : null,
      weightedAvgTps: duration > 0 ? Math.round(countOf(weighted.output) / duration * 10) / 10 : null,
      allTimeTotals, todayTotals,
    };
    // Today's totals end at now, not midnight. If a source clock is ahead, do
    // not reuse the result as its rows can become current without another write.
    if (cacheable && byModel.length + byModelEffort.length + todayByModel.length <= 512 &&
        !this.db.prepare(`SELECT 1 FROM usage_ledger WHERE host=? AND ${LEDGER_AT}>? AND ${LEDGER_AT}<? LIMIT 1`)
          .get(host, now, today.endMs)) {
      if (this.summaries.size >= 8) this.summaries.delete(this.summaries.keys().next().value!);
      // Store the wire representation so a caller cannot mutate a later response.
      this.summaries.set(key, { at: now, json: JSON.stringify(summary) });
    }
    return summary;
  }
  trayUsage(since: number, host: string | null = null): TrayUsageSummary {
    const { where, values } = ledgerWhere(host, {}, { since });
    const rows = this.db.prepare(`SELECT host, count(*) AS turns,
      coalesce(sum(data->>'$.estimatedUsd'),0) AS usd, coalesce(sum(data->>'$.estimatedSavedUsd'),0) AS saved,
      sum((data->>'$.tokens.uncachedInput')+(data->>'$.tokens.cacheRead')+(data->>'$.tokens.cacheWrite')+(data->>'$.tokens.output')) AS tokens,
      sum(validSpeed) AS speed, count(validSpeed) AS speeds
      FROM ${speedRows(where)} GROUP BY host`).all(...values);
    const summary: TrayUsageSummary = { totalUsd: 0, savedUsd: 0, totalTokens: 0, avgTps: null, turnCount: 0, byHost: {} };
    let speed = 0, samples = 0;
    for (const row of rows) {
      const usd = Number(row.usd), tokens = Number(row.tokens), turns = Number(row.turns);
      summary.byHost[row.host as HostId] = { usd, tokens, turns };
      summary.totalUsd += usd;
      summary.savedUsd += Number(row.saved);
      summary.totalTokens += tokens;
      summary.turnCount += turns;
      speed += Number(row.speed);
      samples += Number(row.speeds);
    }
    if (samples) summary.avgTps = speed / samples;
    return summary;
  }
  ledgerRecords(host: string | null = null, since = 0, limit = 2000, offset = 0, options: LedgerFilters = {}): UsageLedgerRecord[] {
    const { where, values } = ledgerFilter(host, since, options);
    return this.db.prepare(`SELECT data FROM usage_ledger WHERE ${where}
      ORDER BY ${LEDGER_AT} DESC,host,scope,id LIMIT ? OFFSET ?`).all(...values, limit, offset).map(parse);
  }
  /** Only the interactive log may exclude later inserts. Exports require an exact revision. */
  ledgerEvents(host: string | null = null, since = 0, options: LedgerFilters = {}): UsageEventsPage {
    const current = this.ledgerRevision();
    const ledgerRevision = options.ledgerRevision ?? current;
    let excludeAfter: number | undefined;
    if (ledgerRevision !== current) {
      const [instance, sequence, date] = current.split(':');
      const previous = Number(ledgerRevision.split(':')[1]);
      const delta = Number(sequence) - previous;
      // Missing revisions mean a mutation or an expired snapshot. Never mix versions.
      if (!options.freezeInserts || options.snapshotAtMs === undefined ||
          ledgerRevision !== `${instance}:${previous}:${date}` || !Number.isSafeInteger(previous) ||
          previous < 0 || delta <= 0 ||
          this.db.prepare('SELECT count(*) n FROM ledger_inserts WHERE rev > ?').get(previous)!.n !== delta)
        throw new Failure('conflict', '账本已变化，请刷新后重试');
      excludeAfter = previous;
    }
    const snapshotAtMs = options.snapshotAtMs ?? Date.now();
    if (!Number.isSafeInteger(snapshotAtMs) || snapshotAtMs < 0) throw new Error('请求明细分页无效');
    let until = options.until;
    const freeze = snapshotAtMs + 1;
    until = until === undefined ? freeze : Math.min(until, freeze);
    const filters: LedgerFilters = { effort: options.effort, includeSubagents: options.includeSubagents, environment: options.environment, clientSource: options.clientSource };
    const { where, values } = ledgerWhere(host, filters, { since, until });
    let sqlWhere = where;
    const sqlValues = [...values];
    if (excludeAfter !== undefined) {
      // A late import can have a timestamp earlier than snapshotAtMs.
      sqlWhere += ' AND (host,scope,id) NOT IN (SELECT host,scope,id FROM ledger_inserts WHERE rev > ?)';
      sqlValues.push(excludeAfter);
    }
    const query = options.modelQuery?.trim();
    if (query) {
      const escaped = query.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      sqlWhere += ` AND ${LEDGER_MODEL} LIKE ? ESCAPE '\\'`;
      sqlValues.push(`%${escaped}%`);
    }
    const total = countOf(this.db.prepare(`SELECT count(*) AS n FROM usage_ledger WHERE ${sqlWhere}`).get(...sqlValues)!.n);
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    const items = this.db.prepare(`SELECT data FROM usage_ledger WHERE ${sqlWhere}
      ORDER BY ${LEDGER_AT} DESC,host,scope,id LIMIT ? OFFSET ?`).all(...sqlValues, limit, offset).map(parse) as UsageLedgerRecord[];
    return { items, total, ledgerRevision, hasMore: offset + items.length < total, snapshotAtMs };
  }
  recallCount() { return Number(this.db.prepare('SELECT count(*) AS n FROM recall_items').get()!.n); }
  saveQuota(snapshot: QuotaSnapshot) {
    this.db.prepare('INSERT OR REPLACE INTO quota_snapshots VALUES(?,?,?)').run(snapshot.host, snapshot.accountScopeId, JSON.stringify(snapshot));
  }
  quotas(): QuotaSnapshot[] { return this.db.prepare('SELECT data FROM quota_snapshots ORDER BY host,scope').all().map(parse); }
  lastSuccessfulQuota(host: HostId, scope: string): QuotaSnapshot | undefined {
    const row = this.db.prepare('SELECT data FROM quota_snapshots WHERE host=? AND scope=?').get(host, scope);
    if (!row) return;
    const snapshot: QuotaSnapshot = parse(row), now = Date.now(), fetched = Date.parse(snapshot.fetchedAtIso);
    // 60s absorbs a small backward clock step. A reset that has already passed still expires that window only.
    if (!['ok', 'stale'].includes(snapshot.status) || !Number.isFinite(fetched) || fetched > now + 60_000 || now - fetched >= 6 * 3600000) return;
    const windows = snapshot.windows.filter(window => {
      if (window.resetAtIso == null) return true;
      const reset = Date.parse(window.resetAtIso);
      return !Number.isFinite(reset) || reset > now;
    });
    if (snapshot.windows.length > 0 && windows.length === 0) return;
    return windows.length === snapshot.windows.length ? snapshot : { ...snapshot, windows };
  }
  private retireScopePricing(host: string, scope: string) {
    if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='usage_rate_locks'").get())
      this.db.prepare('DELETE FROM usage_rate_locks WHERE host=? AND scope=?').run(host, scope);
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='usage_revalue_snapshots'").get()) return;
    const mark = this.db.prepare("UPDATE usage_revalue_snapshots SET phase='superseded' WHERE id=? AND phase='applied'");
    for (const row of this.db.prepare("SELECT id, payload FROM usage_revalue_snapshots WHERE phase='applied'").all()) {
      let rows: Array<{ host?: unknown; scope?: unknown }> = [];
      try { rows = JSON.parse(String(row.payload))?.rows ?? []; } catch { continue; }
      if (Array.isArray(rows) && rows.some(item => item?.host === host && item?.scope === scope)) mark.run(row.id);
    }
  }
  putRecall(item: RecallItem) {
    const { text, ...meta } = item;
    const body = clean(text);
    if (!body.trim()) return;
    const key = [item.host, item.nativeHomeHash, item.conversationId, item.turnId, item.itemId];
    const existing = this.db.prepare('SELECT length(body) AS n FROM recall_items WHERE host=? AND home=? AND conv=? AND turn=? AND item=?').get(...key);
    const totals = this.db.prepare('SELECT items AS n, chars FROM recall_budget WHERE host=? AND home=? AND conv=?').get(...key.slice(0, 3)) ?? { n: 0, chars: 0 };
    if (!existing && Number(totals.n) >= 5000)
      return;
    const available = 2000000 - Number(totals.chars) + Number(existing?.n ?? 0);
    if (available <= 0)
      return;
    this.db.prepare('INSERT INTO recall_items(host,home,conv,turn,item,body,ts,data) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(host,home,conv,turn,item) DO UPDATE SET body=excluded.body,ts=excluded.ts,data=excluded.data')
      .run(...key, take(body, available), item.timestampMs, JSON.stringify(meta));
  }
  search(query: string, host: string | null = null, limit = 50, kind: string | null = null): RecallSearchHit[] {
    query = query.trim();
    if (!query) {
      const rows = this.db.prepare(`SELECT data, substr(body,1,320) AS snippet FROM recall_items
        WHERE (? IS NULL OR host=?) AND (? IS NULL OR json_extract(data,'$.itemKind')=?)
        ORDER BY ts DESC, host,home,conv,turn,item LIMIT ?`)
        .all(host, host, kind, kind, Math.max(1, Math.min(200, limit)));
      return rows.map(row => {
        const meta = parse(row);
        return { ...meta, sourceItemId: meta.itemId, snippet: row.snippet, snippetStartCodePoint: 0 };
      });
    }
    const useIndex = this.indexedSearch && Array.from(query).length >= 3 && !query.includes('\0');
    const candidates = useIndex ? 'AND rowid IN (SELECT rowid FROM recall_fts WHERE recall_fts MATCH ?)' : '';
    const phrase = useIndex ? ['"' + query.replaceAll('"','""') + '"'] : [];
    // Materialize a bounded recent window before evaluating body substrings when
    // trigram cannot serve a one/two-code-point query (or FTS is unavailable).
    const source = useIndex ? 'recall_items' : '(SELECT * FROM recall_items INDEXED BY recall_time ORDER BY ts DESC LIMIT 5000)';
    const rows = this.db.prepare(`SELECT data, max(0,instr(lower(body),lower(?))-81) AS start, substr(body,max(1,instr(lower(body),lower(?))-80),320) AS snippet FROM ${source}
      WHERE (? IS NULL OR host=?) AND (? IS NULL OR json_extract(data,'$.itemKind')=?) AND instr(lower(body),lower(?))>0 ${candidates} ORDER BY ts DESC, host,home,conv,turn,item LIMIT ?`)
      .all(query, query, host, host, kind, kind, query, ...phrase, Math.max(1, Math.min(200, limit)));
    return rows.map(row => {
      const meta = parse(row), start = Number(row.start);
      // The workbench selects code points relative to snippet. Encode its exact projection
      // when the SQL excerpt starts mid-item; drafts resolve it back to native coordinates.
      const itemId = start ? 'gptbox-slice:' + Buffer.from(JSON.stringify([meta.itemId, start])).toString('base64url') : meta.itemId;
      return { ...meta, itemId, sourceItemId: meta.itemId, snippet: row.snippet, snippetStartCodePoint: start };
    });
  }
  evidenceSource(ref: EvidenceSpan): RecallSearchHit | null {
    const e = nativeSpan(ref), start = e.startCodePoint, length = e.endCodePoint - start;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(length) || length < 1 || length > 8000)
      throw new Failure('invalid', '证据范围无效');
    const row = this.db.prepare('SELECT data,substr(body,?,?) AS snippet FROM recall_items WHERE host=? AND home=? AND conv=? AND turn=? AND item=?')
      .get(start + 1, length, e.host, e.nativeHomeHash, e.conversationId, e.turnId, e.itemId);
    if (!row || parse(row).projection !== e.projection) return null;
    // Normalize this response to native coordinates, even when the original query used a shorter slice.
    return { ...parse(row), sourceItemId: e.itemId, snippetStartCodePoint: start,
      itemId: 'gptbox-slice:' + Buffer.from(JSON.stringify([e.itemId, start])).toString('base64url'), snippet: String(row.snippet) };
  }

  createHandoff(title: string, sourceHost: HostId, targetHost: HostId, evidences: EvidenceSpan[], supplied?: {
    id?: string;
    markdown?: string;
    status?: 'draft' | 'copied';
    expectedRevision?: number;
  }): HandoffPackage {
    let markdown = '# ' + clean(title) + '\n\n';
    const refs: EvidenceSpan[] = [];
    for (let e of evidences) {
      e = nativeSpan(e);
      const { startCodePoint: start, endCodePoint: end } = e;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end - start > 8000)
        throw new Failure('invalid', '证据范围无效');
      const row = this.db.prepare('SELECT substr(body,?,?) AS quote, length(body) AS size, data FROM recall_items WHERE host=? AND home=? AND conv=? AND turn=? AND item=?')
        .get(start + 1, end - start, e.host, e.nativeHomeHash, e.conversationId, e.turnId, e.itemId);
      const storedQuote = String(row?.quote ?? '');
      if (!row || parse(row).projection !== e.projection || Number(row.size) < end ||
          (storedQuote !== e.quote && LogRedactor.redact(storedQuote) !== e.quote))
        throw new Failure('conflict', '证据坐标或原文已变更');
      const quote = LogRedactor.redact(storedQuote);
      // Keep only the public span contract; an untrusted extra field must not
      // smuggle an unredacted source copy into the persisted draft.
      e = { host: e.host, nativeHomeHash: e.nativeHomeHash, conversationId: e.conversationId,
        turnId: e.turnId, itemId: e.itemId, projection: e.projection, startCodePoint: start, endCodePoint: end, quote };
      const header = `## ${e.host}/${e.nativeHomeHash}/${e.conversationId}/${e.turnId}/${e.itemId} [${start},${end})\n`;
      if (supplied?.markdown === undefined) {
        const room = 24000 - markdown.length - header.length - 2;
        if (room < 1)
          continue;
        let clipped = quote.slice(0, room);
        if (/[\uD800-\uDBFF]$/.test(clipped))
          clipped = clipped.slice(0, -1);
        if (!clipped)
          continue;
        // Redaction changes display length, never the coordinates of the original source.
        // Keep the full verified reference even when the Markdown excerpt is clipped.
        markdown += header + clipped + '\n\n';
      }
      refs.push(e);
    }
    if (supplied?.markdown !== undefined) {
      markdown = LogRedactor.redact(clean(supplied.markdown)).slice(0, 24000).replace(/[\uD800-\uDBFF]$/, '');
    } else {
      markdown = LogRedactor.redact(markdown).slice(0, 24000).replace(/[\uD800-\uDBFF]$/, '');
    }
    if (markdown.length > 24000)
      throw new Failure('invalid', '交接包过长');
    const draft: HandoffPackage = { id: supplied?.id ?? randomUUID(), sourceHost, targetHost, title: clean(title), markdown, evidences: refs, createdAtIso: new Date().toISOString(), status: supplied?.status ?? 'draft', revision: 1 };
    const existing = this.db.prepare('SELECT data, revision FROM handoff_drafts WHERE id=?').get(draft.id);
    if (existing) {
      const old: HandoffPackage = parse(existing);
      const revision = Number(existing.revision);
      if (supplied?.expectedRevision !== undefined && revision !== supplied.expectedRevision)
        throw new Failure('conflict', '草稿已被其他窗口修改，请重新载入');
      if (old.status === draft.status && old.title === draft.title && old.markdown === draft.markdown && old.sourceHost === sourceHost && old.targetHost === targetHost &&
        JSON.stringify(old.evidences) === JSON.stringify(draft.evidences))
        return { ...old, revision };
      if (supplied?.expectedRevision === undefined)
        throw new Failure('conflict', '同名草稿已变更');
      draft.createdAtIso = old.createdAtIso;
      draft.revision = revision + 1;
      const update = this.db.prepare('UPDATE handoff_drafts SET data=?,revision=? WHERE id=? AND revision=?')
        .run(JSON.stringify(draft), draft.revision, draft.id, revision);
      if (!update.changes) throw new Failure('conflict', '草稿版本冲突');
      return draft;
    }
    if (supplied?.expectedRevision !== undefined && supplied.expectedRevision !== 0)
      throw new Failure('conflict', '原草稿不存在');
    this.db.prepare('INSERT INTO handoff_drafts VALUES(?,?,1)').run(draft.id, JSON.stringify(draft));
    return draft;
  }
  drafts(): HandoffPackage[] { return this.db.prepare('SELECT data,revision FROM handoff_drafts ORDER BY rowid DESC').all().map(r => ({ ...parse(r), revision: Number(r.revision) })); }
  usageRows(): UsageRow[] {
    return this.db.prepare('SELECT host, scope, id, data FROM usage_ledger').all().map(row => ({
      host: String(row.host), scope: String(row.scope), id: String(row.id), record: parse(row) as UsageLedgerRecord,
    }));
  }
  getRateLock(host: string, scope: string, id: string): StoredRateLock | null {
    const row = this.db.prepare('SELECT host, scope, id, unit_price, usd, saved_usd, fingerprint FROM usage_rate_locks WHERE host=? AND scope=? AND id=?').get(host, scope, id);
    if (!row) return null;
    return {
      host: String(row.host), scope: String(row.scope), id: String(row.id), unitPrice: String(row.unit_price),
      usd: Number(row.usd), savedUsd: row.saved_usd == null ? null : Number(row.saved_usd), fingerprint: String(row.fingerprint ?? ''),
    };
  }
  writeRateLock(lock: StoredRateLock) {
    this.db.prepare(`INSERT INTO usage_rate_locks(host,scope,id,unit_price,usd,saved_usd,fingerprint,locked_at_ms)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(host,scope,id) DO UPDATE SET unit_price=excluded.unit_price, usd=excluded.usd,
      saved_usd=excluded.saved_usd, fingerprint=excluded.fingerprint, locked_at_ms=excluded.locked_at_ms`)
      .run(lock.host, lock.scope, lock.id, lock.unitPrice, lock.usd, lock.savedUsd, lock.fingerprint, Date.now());
  }
  deleteRateLock(host: string, scope: string, id: string) {
    this.db.prepare('DELETE FROM usage_rate_locks WHERE host=? AND scope=? AND id=?').run(host, scope, id);
  }
  setUsageEstimate(host: string, scope: string, id: string, estimatedUsd: number | null, estimatedSavedUsd: number | null): boolean {
    const row = this.db.prepare('SELECT data FROM usage_ledger WHERE host=? AND scope=? AND id=?').get(host, scope, id);
    if (!row) return false;
    const record = parse(row) as UsageLedgerRecord;
    record.estimatedUsd = estimatedUsd;
    record.estimatedSavedUsd = estimatedSavedUsd;
    this.db.prepare('UPDATE usage_ledger SET data=? WHERE host=? AND scope=? AND id=?').run(JSON.stringify(record), host, scope, id);
    return true;
  }
  supersedeRevalueSnapshots() {
    this.db.prepare("UPDATE usage_revalue_snapshots SET phase='superseded' WHERE phase='applied'").run();
  }
  insertRevalueSnapshot(snapshot: StoredRevalueSnapshot) {
    this.db.prepare('INSERT INTO usage_revalue_snapshots VALUES(?,?,?,?,?,?,?,?)')
      .run(snapshot.id, 'applied', snapshot.mode, snapshot.beforeUsd, snapshot.afterUsd, snapshot.changedCount, snapshot.payload, snapshot.createdAtMs);
  }
  latestRevalueSnapshot(): StoredRevalueSnapshot | null {
    const row = this.db.prepare("SELECT id, mode, before_usd, after_usd, changed_count, payload, created_at_ms FROM usage_revalue_snapshots WHERE phase='applied' ORDER BY created_at_ms DESC LIMIT 1").get();
    if (!row) return null;
    return {
      id: String(row.id), mode: String(row.mode), beforeUsd: Number(row.before_usd), afterUsd: Number(row.after_usd),
      changedCount: Number(row.changed_count), payload: String(row.payload), createdAtMs: Number(row.created_at_ms),
    };
  }
  markRevalueRolledBack(id: string) {
    this.db.prepare("UPDATE usage_revalue_snapshots SET phase='rolled_back' WHERE id=? AND phase='applied'").run(id);
  }
}
