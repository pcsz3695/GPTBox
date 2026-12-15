import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connection, Failure, hash, homeHash, type HostAdapter, type RefreshContext } from '../../contracts.ts';
import { claims, QuotaFailure, vendorJSON } from '../http.ts';
import { appServerQuota, type CodexIdentity } from './app-server.ts';
import { HUD_REV, scanSessions, sessionFiles, sessionCheckpointKey, readSessionIdentity, pickSessionFile, preferSessionSnapshot, sessionIdsMatch, type CodexHudSnapshot, type CodexHudStage } from './sessions.ts';
import type { StorageEngine } from '../../storage.ts';
import type { HudMetricsPayload, QuotaSnapshot, TokenBreakdown } from '../../../../shared/src/index.ts';
import { shortModelName } from '../model-name.ts';
import { codexBaseUrl, codexQuotaWindows, resetCredits, WeeklyResetGuard } from './quota.ts';

export type CodexHudDetail = HudMetricsPayload['detail'] & { candidateOutput: number };

/** GravityBox HUD fields that are not on the shared payload yet. */
export type CodexHudMetrics = HudMetricsPayload & {
  modelTimingKnown: boolean;
  stepCount: number;
  latestTtftSec: number | null;
  latestTps: number | null;
  subagentCount: number;
  waitingSubagents: number;
  sessionRole: 'main' | 'subagent';
  contextUsedTokens: number | null;
  contextLimitTokens: number | null;
  peakContextTokens: number | null;
  activeModelPeakContextTokens: number | null;
  activeModelCompactionCount: number;
  contextSegments: { sys: number; tool: number; msg: number };
  lastStepCacheHitRatio: number | null;
  modelStages?: { model: string; turns: number; compactions: number; peakRatio: number | null; isActive: boolean }[];
  detail: CodexHudDetail;
};

const LIVE_SUBAGENT_MS = 10 * 60_000;
const OPEN_TOOL_SUBAGENT_MS = 60 * 60_000;
const HUD_CACHE_CONVERSATIONS = 4;
const HUD_CACHE_ROWS_PER_CONVERSATION = 2048;
type SessionHeader = { stamp: string; id: string; parents: string[] };

// Use the same evidence in the parent's counts and in the worker's own pane.
// An outstanding tool can legitimately stay silent longer than an ordinary turn.
function recentSubagent(seen: number, hud: CodexHudSnapshot | null, now: number) {
  const limit = hud?.openTools?.length ? OPEN_TOOL_SUBAGENT_MS : LIVE_SUBAGENT_MS;
  return seen > 0 && seen <= now && now - seen < limit;
}

function waitingForAgent(hud: CodexHudSnapshot | null) {
  const tools = hud?.openTools ?? [];
  return tools.length > 0 && tools.every(id => hud?.agentWaitCalls?.includes(id));
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function modelStagesOf(stages: CodexHudStage[] | undefined) {
  // Select the active model before filtering stages with no usage yet.
  const current = stages?.at(-1);
  const rows = (stages ?? []).filter(stage => stage && (stage.turns > 0 || stage.compactions > 0 || stage.window > 0));
  const compactions = rows.reduce((n, stage) => n + (stage.compactions || 0), 0);
  if (rows.length < 2 && compactions < 1) return undefined;
  return rows.map(stage => ({
    model: stage.model,
    turns: stage.turns || 0,
    compactions: stage.compactions || 0,
    isActive: stage === current,
    peakRatio: stage.window > 0 ? stage.peak / stage.window : null,
  }));
}

function liveSeconds(hud: CodexHudSnapshot, active: boolean, now: number) {
  let modelSec = finite(hud.modelSec) ?? 0, toolSec = finite(hud.toolSec) ?? 0, turnModelSec = finite(hud.turnModelSec) ?? 0;
  if (active) {
    const tools = Array.isArray(hud.openTools) && hud.openTools.length > 0;
    if (tools && finite(hud.toolUnion) != null) toolSec += Math.max(0, now - hud.toolUnion!) / 1000;
    else if (finite(hud.modelOpen) != null) {
      const extra = Math.max(0, now - hud.modelOpen!) / 1000;
      modelSec += extra;
      turnModelSec += extra;
    }
  }
  return { modelSec, toolSec, turnModelSec };
}

export class CodexAdapter implements HostAdapter {
  readonly host = 'codex';
  readonly nativeHomeHash: string;
  private home: string;
  private transport: typeof fetch;
  private fallback: typeof appServerQuota;
  constructor(home = process.env.CODEX_HOME || join(homedir(), '.codex'), transport = fetch, fallback = appServerQuota) {
    this.home = home;
    this.nativeHomeHash = homeHash(home);
    this.transport = transport;
    this.fallback = fallback;
  }
  connection() { return connection(this.host, existsSync(this.home), ['quota', 'ledger', 'recall', 'handoff', 'cdp_hud']); }
  private scans: Promise<unknown> = Promise.resolve();
  private abort = new AbortController();
  async close() { this.abort.abort(); this.hudRows.clear(); await this.scans; }
  private scheduleScan(store: StorageEngine, files?: string[], signal?: AbortSignal, recall = false) {
    signal = signal ? AbortSignal.any([signal, this.abort.signal]) : this.abort.signal;
    const next = this.scans.then(() => scanSessions(this.home, store, { files, signal, recall }));
    this.scans = next.catch(() => {});
    return next;
  }
  reindex(store: StorageEngine, signal?: AbortSignal, recall = false) { return this.scheduleScan(store, undefined, signal, recall); }
  private files: string[] = [];
  private nextDiscovery = 0;
  private nextIdentityDiscovery = 0;
  private identityCache = new Map<string, SessionHeader>();
  private threadKey(id: string) { return 'codex-thread:' + this.nativeHomeHash + ':' + id; }
  /** Exact session id, normalized UUID, or rollout suffix. A blank id and an explicit miss both stay empty. */
  private async resolveSession(id: string, store: StorageEngine) {
    await this.discoverIdentities();
    // A worker pane can be open without the parent. Scan all of that worker's
    // current rollouts even when the previously published copy has not grown.
    const candidates = [...this.identityCache].filter(([file, row]) => sessionIdsMatch(row.id, id) && existsSync(file))
      .map(([file]) => file).sort();
    if (!candidates.length) {
      const pointer = store.checkpoint(this.threadKey(id));
      let file = typeof pointer?.file === 'string' ? pointer.file : undefined;
      // v2 could save a child rollout as the parent's thread pointer. Prefer
      // the explicitly named file before trusting any old alias.
      if (!file || pointer?.hud?.rev !== HUD_REV || !existsSync(file)) {
        if (Date.now() >= this.nextDiscovery) {
          this.files = await sessionFiles(this.home);
          this.nextDiscovery = Date.now() + 1000;
        }
        file = pickSessionFile(this.files, id) ?? file;
      }
      if (!file || !existsSync(file)) return null;
      candidates.push(file);
    }
    await this.scheduleScan(store, candidates);
    let meta;
    for (const file of candidates) {
      const row = store.checkpoint(sessionCheckpointKey(this.nativeHomeHash, file));
      if (row?.hud?.rev === HUD_REV && preferSessionSnapshot(row, meta)) meta = row;
    }
    if (!meta) return null;
    if (typeof meta.usageConversationId === 'string' && sessionIdsMatch(meta.usageConversationId, id)) id = meta.usageConversationId;
    else if (typeof meta.conversationId === 'string' && (sessionIdsMatch(meta.conversationId, id) || meta.conversationId.toLowerCase() === id.toLowerCase()))
      id = meta.conversationId;
    else return null;
    return { id, meta };
  }
  private discovery?: Promise<void>;
  private discoverIdentities() {
    return this.discovery ??= this.refreshIdentities().finally(() => { this.discovery = undefined; });
  }
  private async refreshIdentities() {
    if (Date.now() >= this.nextIdentityDiscovery) {
      const files = await sessionFiles(this.home, false);
      const next = new Map<string, SessionHeader>();
      for (let offset = 0; offset < files.length; offset += 16) {
        if (this.abort.signal.aborted) break;
        await Promise.all(files.slice(offset, offset + 16).map(async file => {
          try {
            const st = await lstat(file);
            if (!st.isFile()) return;
            const stamp = [st.dev, st.ino, st.birthtimeMs, st.size, st.mtimeMs].join(':');
            const cached = this.identityCache.get(file);
            if (cached?.stamp === stamp) { next.set(file, cached); return; }
            const header = await readSessionIdentity(file);
            if (header) next.set(file, { stamp, id: header.id, parents: header.internalReview ? [] : header.parents });
          } catch { /* A rollout can move to the archive during discovery. */ }
        }));
      }
      this.identityCache = new Map([...next].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
      this.nextIdentityDiscovery = Date.now() + 1000;
    }
  }
  private async subagentCensus(ids: string[], store: StorageEngine) {
    const wanted = (value: string) => ids.some(id => sessionIdsMatch(value, id));
    const children = [...this.identityCache].filter(([, row]) => row.parents.some(wanted) && !wanted(row.id));
    if (children.length) await this.scheduleScan(store, children.map(([file]) => file));
    // A resumed rollout or duplicate file represents the same worker. The
    // newest event wins and a terminal state breaks ties with copied prefixes.
    const latest = new Map<string, { lastActivityMs?: number; active?: boolean; hud: CodexHudSnapshot }>();
    for (const [file, child] of children) {
      const meta = store.checkpoint(sessionCheckpointKey(this.nativeHomeHash, file));
      if (!meta?.subagent || !sessionIdsMatch(meta.conversationId, child.id) || !meta.hud?.parents?.some(wanted)) continue;
      const compact = child.id.replaceAll('-', '');
      const key = /^[0-9a-f]{32}$/i.test(compact) ? compact.toLowerCase() : child.id;
      if (preferSessionSnapshot(meta, latest.get(key))) latest.set(key, meta);
    }
    const now = Date.now();
    let active = 0, waiting = 0;
    for (const row of latest.values()) {
      // Only a pure wait on other agents suspends execution, never a sibling's status.
      if (!row.active || !recentSubagent(finite(row.lastActivityMs) ?? 0, row.hud, now)) continue;
      if (waitingForAgent(row.hud)) waiting++;
      else active++;
    }
    return { total: latest.size, active, waiting };
  }
  // Each adapter owns one home, and the ledger revision includes the store's instance ID.
  // Only reuse immutable usage rows. Session metadata, worker status and clocks stay live.
  private hudRevision?: string;
  private readonly hudRows = new Map<string, ReturnType<StorageEngine['conversationUsage']>>();
  private hudUsage(store: StorageEngine, conversation: string) {
    const revision = store.ledgerRevision();
    if (revision !== this.hudRevision) {
      this.hudRows.clear();
      this.hudRevision = revision;
    }
    const cached = this.hudRows.get(conversation);
    const rows = cached ?? store.conversationUsage(this.host, this.nativeHomeHash, conversation);
    if (rows.length <= HUD_CACHE_ROWS_PER_CONVERSATION) {
      if (cached) this.hudRows.delete(conversation);
      this.hudRows.set(conversation, rows);
      if (this.hudRows.size > HUD_CACHE_CONVERSATIONS) this.hudRows.delete(this.hudRows.keys().next().value!);
    }
    return rows;
  }
  async hudMetrics(id: string, paneSlotId: string, store: StorageEngine): Promise<CodexHudMetrics | null> {
    // A blank id is a new chat or a cloud chat surface. Never borrow ~/.codex/sessions' newest parent.
    if (this.abort.signal.aborted || typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id)) return null;
    const resolved = await this.resolveSession(id, store);
    if (!resolved) return null;
    id = resolved.id;
    const meta = resolved.meta;
    if (this.abort.signal.aborted) return null;
    const rows = this.hudUsage(store, meta?.usageConversationId ?? id);
    const last = rows.at(-1);
    if (!last && !meta?.startedAt) return null;
    const tokens: TokenBreakdown = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoningOutput: 0 };
    for (const row of rows) for (const key of Object.keys(tokens) as (keyof TokenBreakdown)[])
      tokens[key] = (tokens[key] ?? 0) + (row.tokens[key] ?? 0);
    const input = tokens.uncachedInput + tokens.cacheRead + tokens.cacheWrite;
    const sum = (key: 'estimatedUsd' | 'estimatedSavedUsd') =>
      rows.some(r => finite(r[key]) != null) ? rows.reduce((n, r) => n + (finite(r[key]) ?? 0), 0) : null;
    const turnId = meta?.turnId ?? last?.turnId;
    const current = rows.filter(r => r.turnId === turnId);
    const startedAt = meta?.startedAt || current[0]?.startedAtMs || 0;
    const hud = meta?.hud?.rev === HUD_REV ? meta.hud as CodexHudSnapshot : null;
    const now = Date.now(), seen = finite(meta.lastActivityMs) ?? 0;
    const active = Boolean(meta.active) && (!meta.subagent || recentSubagent(seen, hud, now));
    // Without a terminal event only count time through the last observed event.
    // Leave the checkpoint open so a later tool result can resume this turn.
    const finishedAt = active ? now : meta.active ? Math.min(now, seen)
      : meta.finishedAt || current.at(-1)?.finishedAtMs || startedAt;
    const duration = Math.max(0, finishedAt - startedAt) / 1000;
    const live = hud ? liveSeconds(hud, Boolean(meta.active), finishedAt) : { modelSec: 0, toolSec: 0, turnModelSec: 0 };
    // Request-level streams and message intervals may describe the same output.
    // Use one clock per turn. Text can arrive before a request is recorded.
    const speedSamples = current.filter(r => r.speedOutputTokens == null && r.tokens.output >= 10 && r.tokensPerSecond != null && Number.isFinite(r.tokensPerSecond)
      && r.tokensPerSecond > 0 && r.tokens.output / r.tokensPerSecond >= 0.1);
    const turnOutput = speedSamples.reduce((n, r) => n + r.tokens.output, 0);
    const streamingSec = speedSamples.reduce((n, r) => n + r.tokens.output / r.tokensPerSecond!, 0);
    const textTokens = finite(hud?.textOutputTokens) ?? 0, textMs = finite(hud?.textDurationMs) ?? 0;
    const textTps = textTokens >= 10 && textMs >= 100 ? 1000 * textTokens / textMs : null;
    const window = finite(meta?.contextWindow);
    const used = finite(meta?.contextUsed);
    const knownWindow = window != null && window > 0 && used != null && finite(meta?.contextFill) != null;
    const census = await this.subagentCensus([id, meta?.conversationId, meta?.usageConversationId].filter((value): value is string => typeof value === 'string'), store);
    const stages = modelStagesOf(hud?.stages);
    const activeModel = hud?.stages.at(-1);
    return { host: this.host, paneSlotId, conversationId: id, sessionRevision: 0, metricsSequence: 0, activity: active ? 'running' : 'idle',
      modelTimingKnown: Boolean(hud),
      waitingForAgent: active && waitingForAgent(hud),
      stepCount: hud?.steps ?? 0,
      latestTtftSec: hud ? finite(hud.latestTtft) : null,
      latestTps: streamingSec > 0 ? finite(hud?.latestTps) : finite(hud?.latestTextTps) ?? finite(hud?.latestTps),
      turnCount: new Set([...(meta?.turns ?? []), meta?.turnId, ...rows.map(r => r.turnId)].filter(Boolean)).size, currentTurnDurationSec: duration,
      tokensPerSecond: streamingSec > 0 ? turnOutput / streamingSec : textTps,
      speedSource: streamingSec > 0 ? 'stream' : textTps != null ? 'message' : undefined,
      activeSubagents: census.active, waitingSubagents: census.waiting, subagentCount: census.total, sessionRole: meta?.subagent ? 'subagent' : 'main',
      totalTokens: input + tokens.output, cacheHitRatio: input ? tokens.cacheRead / input : null,
      unpricedSteps: rows.filter(r => finite(r.estimatedUsd) == null).length,
      modelShortName: shortModelName(meta?.model ?? last?.model),
      contextUsedTokens: knownWindow ? used : null, contextLimitTokens: knownWindow ? window : null,
      contextFillRatio: meta?.contextFill ?? null, contextIsApproximate: !knownWindow, compactionCount: meta?.compactions ?? 0,
      peakContextTokens: finite(meta?.peakContext),
      activeModelPeakContextTokens: activeModel?.window ? finite(activeModel.peakTokens) : null,
      activeModelCompactionCount: activeModel?.compactions ?? 0,
      contextSegments: { sys: hud?.seg[0] ?? 0, tool: hud?.seg[1] ?? 0, msg: hud?.seg[2] ?? 0 },
      lastStepCacheHitRatio: knownWindow ? finite(meta?.lastCacheHit) : null,
      ...(stages ? { modelStages: stages } : {}),
      detail: { ttftSec: hud && hud.ttftN > 0 ? hud.ttftSum / hud.ttftN : null, modelDurationSec: live.modelSec, toolDurationSec: live.toolSec, tokens,
        candidateOutput: Math.max(0, tokens.output - (tokens.reasoningOutput ?? 0)),
        estimatedUsd: sum('estimatedUsd'), estimatedSavedUsd: sum('estimatedSavedUsd'), usedModels: [...new Set(rows.map(r => r.model))] },
      updatedAtMs: meta?.lastActivityMs ?? last?.finishedAtMs ?? 0 };
  }
  private weeklyReset = new WeeklyResetGuard();
  async quota(context: RefreshContext): Promise<QuotaSnapshot & { plan?: string }> {
    try { return await this.readQuota(context); }
    catch (error) { this.weeklyReset.interrupt(); throw error; }
  }
  private async readQuota({ gate, manual, signal }: RefreshContext): Promise<QuotaSnapshot & { plan?: string }> {
    signal = signal ? AbortSignal.any([signal, this.abort.signal]) : this.abort.signal;
    signal.throwIfAborted();
    const base = this.nativeHomeHash;
    let identity: CodexIdentity | null = null, scope = base, source = 'wham/usage', data: Record<string, any>;
    let accountLabel = 'Codex';
    let plan: string | undefined;
    let credits: Pick<QuotaSnapshot, 'resetCreditsRemaining' | 'resetCreditsExpiresAtIso'> = {};
    try {
      identity = await gate.read(base, {
        manual, readWithoutUI: async () => {
          let json;
          try {
            json = JSON.parse(await readFile(join(this.home, 'auth.json'), 'utf8'));
          } catch {
            return null;
          }
          const t = json.tokens;
          if (typeof t?.access_token !== 'string' || !t.access_token)
            return null;
          return { access_token: t.access_token, account_id: t.account_id, id_token: t.id_token };
        }
      });
      const subject = claims(identity.access_token), profile = claims(identity.id_token);
      const id = subject['https://api.openai.com/auth']?.chatgpt_account_id;
      scope = hash(JSON.stringify([base, identity.account_id || id || subject.sub || hash(identity.access_token)]));
      if ((id && identity.account_id && id !== identity.account_id) || (subject.email && profile.email && String(subject.email).trim().toLowerCase() !== String(profile.email).trim().toLowerCase()))
        throw Object.assign(new QuotaFailure('auth_required', scope), { code: 'conflict', message: '宿主账号身份不一致' });
      const email = [profile.email, subject.email].find(value => typeof value === 'string' && value.trim());
      accountLabel = email?.trim() || accountLabel;
      const claimPlan = profile['https://api.openai.com/auth']?.chatgpt_plan_type ?? subject['https://api.openai.com/auth']?.chatgpt_plan_type;
      if (typeof claimPlan === 'string' && /^[a-z0-9_-]{1,80}$/i.test(claimPlan)) plan = claimPlan;
      const headers: Record<string, string> = { Authorization: 'Bearer ' + identity.access_token };
      if (identity.account_id || id)
        headers['ChatGPT-Account-Id'] = identity.account_id || id;
      const baseUrl = await codexBaseUrl(this.home);
      data = await vendorJSON(baseUrl + '/wham/usage', { headers, signal }, scope, this.transport);
      const responseEmail = typeof data.email === 'string' ? data.email.trim() : '';
      if (responseEmail && email && responseEmail.toLowerCase() !== email.trim().toLowerCase())
        throw Object.assign(new QuotaFailure('auth_required', scope), { code: 'conflict', message: '返回的账号不一致' });
      accountLabel = email?.trim() || responseEmail || accountLabel;
      credits = resetCredits(data.rate_limit_reset_credits);
      if (credits.resetCreditsRemaining == null) {
        try { credits = resetCredits(await vendorJSON(baseUrl + '/wham/rate-limit-reset-credits', { headers, signal }, scope, this.transport)); }
        catch { signal.throwIfAborted(); /* Reset credits are optional; a missing endpoint does not invalidate usage. */ }
      }
    } catch (e) {
      signal.throwIfAborted();
      if (!(e instanceof Failure) || e.code !== 'auth_required')
        throw e;
      if (!identity)
        throw Object.assign(new QuotaFailure('auth_required', scope), { signedOut: true });
      source = 'app-server';
      try {
        data = await this.fallback(identity, signal);
      } catch {
        signal.throwIfAborted();
        throw new QuotaFailure('auth_required', scope);
      }
    }
    const responsePlan = data.plan_type ?? data.planType;
    if (typeof responsePlan === 'string' && /^[a-z0-9_-]{1,80}$/i.test(responsePlan)) plan = responsePlan;
    const windows = this.weeklyReset.observe(scope, source, codexQuotaWindows(data), Date.now());
    if (!windows.length)
      throw new QuotaFailure('unavailable', scope);
    return { host: this.host, accountScopeId: scope, accountLabel, ...(plan ? { plan } : {}), windows, ...credits, status: 'ok', source, fetchedAtIso: new Date().toISOString() };
  }
}
