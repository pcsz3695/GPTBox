/**
 * Effective price sheet: built-in catalog, optional remote feed, and user overrides in api_pricing.json.
 * Ordinary sheet edits do not rewrite historical ledger rows; revalue.ts does that explicitly.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PricingModelRow, PricingRate, PricingSheet, TokenBreakdown } from '../../shared/src/index.ts';
import { Failure } from './contracts.ts';
import { resolveOutboundFetch } from './proxy.ts';
import type { StorageEngine } from './storage.ts';
import { estimateTokenCost } from './adapters/codex/pricing.ts';
import codexPrices from './adapters/codex/prices.json' with { type: 'json' };
import { canonicalModelId, listObservedModels, MODEL_NAMES, setObservedModelDirectory } from './adapters/antigravity/model-catalog.ts';

const checkedByModel = new Map(Object.entries(codexPrices.checkedByModel));
function checkedAtFor(model: string) {
  return checkedByModel.get(model) ?? codexPrices.checkedAt;
}

const STALE_MS = 30 * 24 * 60 * 60 * 1000;
const FEED_URLS = [
  'https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json',
  'https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox@main/assets/pricing-feed.json',
];
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,120}$/i;

interface RateEntry {
  input: number;
  output: number;
  cached: number;
  cacheWrite?: number | null;
  validUntil?: string | null;
  sourceUrl?: string | null;
  checkedAt?: string | null;
  intervals?: Array<{ validFrom: string | null; validUntil: string | null; input: number; output: number; cached: number; cacheWrite?: number }>;
}

interface RemoteCache {
  feedVersion?: string;
  feedUpdatedAt?: string;
  sourceUrl?: string;
  syncedAt?: string;
  models?: Record<string, RateEntry>;
}

interface OverrideFile {
  version: 1;
  overrides: Record<string, PricingRate & { sourceUrl?: string | null; checkedAt?: string | null; validUntil?: string | null }>;
}

export interface PricingSyncResult {
  ok: boolean;
  offline: boolean;
  updated: boolean;
  message: string;
  version?: string;
}

function money(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export function compareDatedFeedVersion(left: string, right: string): number | null {
  const pattern = /^(\d{4}-\d{2}-\d{2})(?:[.-]r?(\d+))?$/i;
  const a = left.trim().match(pattern);
  const b = right.trim().match(pattern);
  if (!a?.[1] || !b?.[1]) return null;
  const date = a[1].localeCompare(b[1]);
  if (date !== 0) return date;
  return (a[2] ? Number.parseInt(a[2], 10) : 0) - (b[2] ? Number.parseInt(b[2], 10) : 0);
}

function finiteRate(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function asEntry(value: unknown): RateEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const input = finiteRate(row.input);
  const output = finiteRate(row.output);
  const cached = finiteRate(row.cached);
  if (input === null || output === null || cached === null) return null;
  const cacheWrite = finiteRate(row.cacheWrite);
  return {
    input, output, cached,
    ...(cacheWrite !== null ? { cacheWrite } : {}),
    ...(typeof row.validUntil === 'string' ? { validUntil: row.validUntil } : {}),
    ...(typeof row.sourceUrl === 'string' ? { sourceUrl: row.sourceUrl } : {}),
    ...(typeof row.checkedAt === 'string' ? { checkedAt: row.checkedAt } : {}),
  };
}

function simpleCost(rates: RateEntry, tokens: TokenBreakdown, now = Date.now()): { estimatedUsd: number; estimatedSavedUsd: number } | null {
  if (rates.validUntil) {
    const until = Date.parse(rates.validUntil);
    if (Number.isFinite(until) && now >= until) return null;
  }
  const counts = [tokens.uncachedInput, tokens.cacheRead, tokens.cacheWrite, tokens.output];
  if (!counts.every(n => Number.isFinite(n) && n >= 0)) return null;
  const cacheWrite = typeof rates.cacheWrite === 'number' && Number.isFinite(rates.cacheWrite) ? rates.cacheWrite : null;
  if (tokens.cacheWrite > 0 && cacheWrite === null) return null;
  const usd = (tokens.uncachedInput * rates.input + tokens.cacheRead * rates.cached
    + tokens.cacheWrite * (cacheWrite ?? 0) + tokens.output * rates.output) / 1e6;
  const saved = tokens.cacheRead * Math.max(0, rates.input - rates.cached) / 1e6;
  return { estimatedUsd: money(usd), estimatedSavedUsd: money(saved) };
}

export function isOpenAIModel(model: string): boolean {
  return /^(?:gpt-|chatgpt-|codex(?:-|$)|o[1-4](?:-|$))/i.test(model);
}

function hostQuote(host: string, model: string, tokens: TokenBreakdown, atMs: number, serviceTier?: string) {
  if (host !== 'codex' || !isOpenAIModel(model) || !Object.hasOwn(codexPrices.models, model)) return null;
  const cost = estimateTokenCost(model, tokens, atMs, serviceTier);
  return cost.estimatedUsd === null ? null : cost;
}

export class PricingFeed {
  private overrides: OverrideFile['overrides'] = {};
  private remote: RemoteCache | null = null;
  private readonly store: StorageEngine;
  constructor(store: StorageEngine) {
    this.store = store;
    setObservedModelDirectory(store.dataDirectory());
    const dir = store.dataDirectory();
    if (!dir) return;
    const custom = readJson(join(dir, 'api_pricing.json'));
    if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
      const file = custom as Partial<OverrideFile>;
      if (file.overrides && typeof file.overrides === 'object') this.overrides = { ...file.overrides };
    }
    const remote = readJson(join(dir, 'pricing-feed-cache.json'));
    if (remote && typeof remote === 'object') this.remote = remote as RemoteCache;
  }
  private persistOverrides() {
    const dir = this.store.dataDirectory();
    if (!dir) return;
    writeJson(join(dir, 'api_pricing.json'), { version: 1, overrides: this.overrides });
  }
  private persistRemote() {
    const dir = this.store.dataDirectory();
    if (!dir || !this.remote) return;
    writeJson(join(dir, 'pricing-feed-cache.json'), this.remote);
  }
  quote(host: string, model: string, tokens: TokenBreakdown, atMs: number, now = Date.now(), serviceTier?: string): { estimatedUsd: number | null; estimatedSavedUsd: number | null; rate: PricingRate | null } {
    const id = canonicalModelId(model);
    if (!id) return { estimatedUsd: null, estimatedSavedUsd: null, rate: null };
    const custom = this.overrides[id];
    if (custom) {
      const cost = simpleCost(custom, tokens, now);
      return { estimatedUsd: cost?.estimatedUsd ?? null, estimatedSavedUsd: cost?.estimatedSavedUsd ?? null, rate: custom };
    }
    const remote = this.remote?.models?.[id];
    const remoteVersion = this.remote?.feedVersion ?? '';
    const newer = compareDatedFeedVersion(remoteVersion, checkedAtFor(id));
    if (remote && ((newer !== null && newer >= 0) || !Object.hasOwn(codexPrices.models, id))) {
      const cost = simpleCost(remote, tokens, now);
      if (cost) return { ...cost, rate: remote };
      if (remote.validUntil) return { estimatedUsd: null, estimatedSavedUsd: null, rate: remote };
    }
    const builtin = hostQuote(host, id, tokens, atMs, serviceTier);
    if (!builtin || builtin.estimatedUsd === null) return { estimatedUsd: null, estimatedSavedUsd: null, rate: null };
    return { estimatedUsd: money(builtin.estimatedUsd), estimatedSavedUsd: builtin.estimatedSavedUsd === null ? null : money(builtin.estimatedSavedUsd), rate: null };
  }
  setOverride(model: string, rate: PricingRate | null): void {
    const id = canonicalModelId(model);
    if (!id || !MODEL_ID.test(id)) throw new Failure('invalid', '模型标识无效');
    if (!rate) {
      delete this.overrides[id];
    } else {
      this.overrides[id] = { ...rate, checkedAt: new Date().toISOString(), sourceUrl: null };
    }
    this.persistOverrides();
  }
  restoreBuiltin(): void {
    this.overrides = {};
    this.remote = null;
    const dir = this.store.dataDirectory();
    if (dir) {
      writeJson(join(dir, 'api_pricing.json'), { version: 1, overrides: {} });
      writeJson(join(dir, 'pricing-feed-cache.json'), { models: {} });
    }
  }
  async sync(options: { fetchImpl?: typeof fetch; urls?: string[] } = {}): Promise<PricingSyncResult> {
    const configured = (process.env.GPTBOX_PRICING_FEED_URL ?? process.env.OMNIBOX_PRICING_FEED_URL)?.trim();
    const urls = options.urls ?? (configured ? [configured, ...FEED_URLS] : FEED_URLS);
    const fetchImpl = options.fetchImpl ?? resolveOutboundFetch();
    let lastError = '离线或网络不可用，已保留当前价格基准';
    for (const url of urls) {
      try {
        const response = await fetchImpl(url, {
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
          headers: { Accept: 'application/json' },
        });
        if (!response.ok) {
          lastError = '价格源暂时不可用，已保留当前价格基准';
          continue;
        }
        const parsed = await response.json() as Record<string, unknown>;
        const version = String(parsed.feedVersion ?? parsed.version ?? '').trim();
        const updatedAt = String(parsed.feedUpdatedAt ?? parsed.updatedAt ?? parsed.checkedAt ?? '').trim();
        const modelsRaw = (parsed.models ?? parsed.prices) as Record<string, unknown> | undefined;
        if (!modelsRaw || typeof modelsRaw !== 'object' || Array.isArray(modelsRaw)) {
          lastError = '价格源格式无法识别，已保留当前价格基准';
          continue;
        }
        const models: Record<string, RateEntry> = {};
        for (const [key, value] of Object.entries(modelsRaw)) {
          const id = canonicalModelId(key);
          const entry = asEntry(value);
          if (id && entry) models[id] = { ...entry, sourceUrl: typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : url, checkedAt: updatedAt || new Date().toISOString() };
        }
        this.remote = { feedVersion: version, feedUpdatedAt: updatedAt, sourceUrl: typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : url, syncedAt: new Date().toISOString(), models };
        this.persistRemote();
        return { ok: true, offline: false, updated: true, message: version ? `已同步价格基准 ${version}` : '已同步价格基准', version };
      } catch {
        lastError = '离线或网络不可用，已保留当前价格基准';
      }
    }
    return { ok: false, offline: true, updated: false, message: lastError };
  }
  sheet(now = Date.now()): PricingSheet {
    const builtinChecked = codexPrices.checkedAt;
    const remoteChecked = this.remote?.feedUpdatedAt || this.remote?.syncedAt || null;
    const checkedAt = remoteChecked || builtinChecked;
    const checkedMs = checkedAt ? Date.parse(checkedAt) : NaN;
    const stale = Number.isFinite(checkedMs) && now - checkedMs > STALE_MS;
    const warnings: string[] = [];
    if (stale) warnings.push('价格基准已超过 30 天未核对');
    const rows = new Map<string, PricingModelRow>();
    const usedModels = new Set(this.store.usageRows().filter(row => row.host === 'codex')
      .map(row => canonicalModelId(row.record.model)).filter((id): id is string => !!id));
    const push = (model: string, rate: RateEntry, source: PricingModelRow['source'], custom: boolean) => {
      const until = rate.validUntil ?? null;
      const expired = Boolean(until && Number.isFinite(Date.parse(until)) && now >= Date.parse(until!));
      rows.set(model, {
        model,
        displayName: MODEL_NAMES[model] || model,
        input: rate.input,
        output: rate.output,
        cached: rate.cached,
        cacheWrite: rate.cacheWrite ?? null,
        source,
        sourceUrl: rate.sourceUrl ?? (source === 'builtin' ? 'https://developers.openai.com/api/docs/pricing' : null),
        checkedAt: rate.checkedAt ?? (source === 'builtin' ? builtinChecked : remoteChecked),
        validUntil: until,
        stale: expired,
        custom,
      });
    };
    for (const [model, row] of Object.entries(codexPrices.models as Record<string, Array<number | boolean | null>>)) {
      if (!isOpenAIModel(model) || rows.has(model) || !Array.isArray(row)) continue;
      const [input, cached, cacheWrite, output] = row;
      if (typeof input !== 'number' || typeof cached !== 'number' || typeof output !== 'number') continue;
      push(model, {
        input, cached, output, ...(typeof cacheWrite === 'number' ? { cacheWrite } : {}),
        sourceUrl: 'https://developers.openai.com/api/docs/pricing', checkedAt: checkedAtFor(model),
      }, 'builtin', false);
    }
    const remoteVersion = this.remote?.feedVersion ?? '';
    for (const [model, rate] of Object.entries(this.remote?.models ?? {})) {
      if (!isOpenAIModel(model) && !usedModels.has(model)) continue;
      const newer = compareDatedFeedVersion(remoteVersion, checkedAtFor(model));
      if (newer !== null && newer < 0 && rows.has(model)) continue;
      push(model, rate, 'remote', false);
    }
    for (const [model, rate] of Object.entries(this.overrides)) push(model, rate, 'custom', true);
    const priced = new Set(rows.keys());
    const pending = listObservedModels()
      .filter(model => !priced.has(model.id) && (isOpenAIModel(model.id) || usedModels.has(model.id)))
      .map(model => ({ id: model.id, displayName: model.displayName, modelEnum: model.modelEnum, source: model.source, seenAt: model.seenAt }));
    if (pending.length) warnings.push(`${pending.length} 个已观测模型还没有价格`);
    const expired = [...rows.values()].filter(row => row.stale).length;
    if (expired) warnings.push(`${expired} 个模型费率已过有效期`);
    const rollback = this.store.latestRevalueSnapshot();
    return {
      version: this.remote?.feedVersion || codexPrices.checkedAt,
      checkedAt,
      sourceUrl: this.remote?.sourceUrl ?? 'https://developers.openai.com/api/docs/pricing',
      stale,
      warnings,
      models: [...rows.values()].sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-Hans')),
      overrides: Object.fromEntries(Object.entries(this.overrides).map(([id, rate]) => [id, {
        input: rate.input, output: rate.output, cached: rate.cached, ...(rate.cacheWrite !== undefined ? { cacheWrite: rate.cacheWrite } : {}),
      }])),
      pending,
      rollback: rollback ? {
        available: true,
        snapshotId: rollback.id,
        beforeUsd: rollback.beforeUsd,
        afterUsd: rollback.afterUsd,
        createdAtIso: new Date(rollback.createdAtMs).toISOString(),
        mode: rollback.mode,
      } : { available: false, snapshotId: null, beforeUsd: null, afterUsd: null, createdAtIso: null, mode: null },
    };
  }
}

export function parsePricingRate(input: Record<string, unknown>): PricingRate {
  const num = (value: unknown, label: string) => {
    const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed < 0) throw new Failure('invalid', `${label}必须是非负数字`);
    return parsed;
  };
  const rate: PricingRate = {
    input: num(input.input, '输入单价'),
    output: num(input.output, '输出单价'),
    cached: num(input.cached, '缓存读取单价'),
  };
  if (input.cacheWrite !== undefined && input.cacheWrite !== null && input.cacheWrite !== '')
    rate.cacheWrite = num(input.cacheWrite, '缓存写入单价');
  return rate;
}
