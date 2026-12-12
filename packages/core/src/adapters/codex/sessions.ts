import { open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { estimateTokenCost } from './pricing.ts';
import { billingModelName } from '../model-name.ts';
import type { UsageLedgerRecord } from '../../../../shared/src/index.ts';
import { hash, homeHash, type RecallItem } from '../../contracts.ts';
import { LEDGER_SCHEMA_VERSION, ledgerParserHash, type StorageEngine } from '../../storage.ts';
const PARSER_HASH = ledgerParserHash('codex');

export function isSubagentPayload(p: ObjectData) {
  if (!p || typeof p !== 'object') return false;
  return Boolean(p.source?.subagent || p.source === 'subagent' || p.thread_source === 'subagent');
}

/** Classify Codex rollout session_meta into CLI (`codex_exec` / `codex-tui` / `cli`) vs Desktop (`Codex Desktop` / `codex_work_desktop` / `chatgpt` / `vscode`). */
export function classifyCodexClientSource(p: ObjectData): 'cli' | 'desktop' | undefined {
  if (!p || typeof p !== 'object') return undefined;
  const originator = typeof p.originator === 'string' ? p.originator.trim() : '';
  if (originator) {
    if (/^(?:codex[_-]?(?:exec|tui|cli)|cli)$/i.test(originator)) return 'cli';
    if (/desktop|chatgpt|cursor|windsurf|\bide\b|vscode/i.test(originator)) return 'desktop';
    if (/codex[_-]?(?:exec|tui|cli)|^cli$/i.test(originator)) return 'cli';
  }
  const source = typeof p.source === 'string' ? p.source.trim().toLowerCase() : '';
  if (source === 'exec' || source === 'cli') return 'cli';
  if (source === 'vscode' || source === 'desktop') return 'desktop';
  return undefined;
}
type ObjectData = Record<string, any>;
const SESSION_ID = /^[\w-]{1,160}$/;
const HUD_REV = 2;

function asSessionId(value: unknown): string | null {
  return typeof value === 'string' && SESSION_ID.test(value) ? value : null;
}

/** Parent thread ids carried on a child rollout (`forked_from` / `parent_session_id` / subagent markers). */
export function sessionParentIds(p: ObjectData): string[] {
  const sub = p?.source?.subagent;
  const spawn = sub && typeof sub === 'object' ? sub.thread_spawn : undefined;
  const self = asSessionId(p?.id) ?? asSessionId(p?.session_id);
  const raw = [
    p?.parent_thread_id, p?.parent_session_id, p?.forked_from, p?.forked_from_id,
    sub && typeof sub === 'object' ? sub.parent_thread_id : undefined,
    sub && typeof sub === 'object' ? sub.parent_session_id : undefined,
    sub && typeof sub === 'object' ? sub.forked_from : undefined,
    spawn?.parent_thread_id, spawn?.parent_session_id, p?.source?.parent_thread_id,
  ];
  if (isSubagentPayload(p)) {
    const legacy = asSessionId(p?.session_id);
    if (legacy && legacy !== self) raw.push(legacy);
  }
  const ids: string[] = [];
  for (const value of raw) {
    const id = asSessionId(value);
    if (id && id !== self && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function sessionIdsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const left = a.toLowerCase().replace(/-/g, ''), right = b.toLowerCase().replace(/-/g, '');
  return /^[0-9a-f]{32}$/.test(left) && left === right;
}

/** Exact id, case-insensitive basename, or a rollout's trailing UUID — never a partial UUID group. */
export function fileMatchesSessionId(file: string, id: string): boolean {
  const base = basename(file, '.jsonl');
  const lower = base.toLowerCase();
  const want = id.trim().toLowerCase();
  if (!want || lower === want) return lower === want && want.length > 0;
  const uuid = lower.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/);
  const norm = want.replace(/-/g, '');
  if (uuid && /^[0-9a-f]{32}$/.test(norm)) return uuid[1]!.replace(/-/g, '') === norm;
  if (uuid) return false;
  const tailAt = lower.length - want.length;
  return tailAt > 0 && lower[tailAt - 1] === '-' && lower.slice(tailAt) === want;
}

export function pickSessionFile(files: string[], id: string): string | undefined {
  const hits = files.filter(file => fileMatchesSessionId(file, id));
  hits.sort((a, b) => Number(a.split(sep).includes('archived_sessions')) - Number(b.split(sep).includes('archived_sessions')) || a.localeCompare(b));
  return hits[0];
}

export interface CodexHudStage { model: string; turns: number; compactions: number; peak: number; window: number }
export interface CodexHudSnapshot {
  rev: number;
  steps: number;
  ttftSum: number;
  ttftN: number;
  latestTtft: number | null;
  latestTps: number | null;
  modelSec: number;
  toolSec: number;
  turnModelSec: number;
  turn: string;
  turnStart: number | null;
  seg: [number, number, number];
  stages: CodexHudStage[];
  parents: string[];
  modelOpen?: number;
  toolUnion?: number;
  openTools?: string[];
  pendingTurn?: boolean;
  ttftCaptured?: boolean;
  ttftOfficial?: boolean;
  turnTtft?: number;
  pendingUsageAt?: number;
}

function blankHud(): CodexHudSnapshot {
  return {
    rev: HUD_REV, steps: 0, ttftSum: 0, ttftN: 0, latestTtft: null, latestTps: null,
    modelSec: 0, toolSec: 0, turnModelSec: 0, turn: '', turnStart: null, seg: [0, 0, 0], stages: [], parents: [],
  };
}

function tokenSample(r: ObjectData, p: ObjectData): { input: number; cached: number; output: number; reasoning: number } | null {
  const usage = r.type === 'token_usage_record' ? p.usage
    : r.type === 'event_msg' && p.type === 'token_count' ? p.info?.last_token_usage : null;
  if (!usage || typeof usage !== 'object') return null;
  const num = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
  return { input: num(usage.input_tokens), cached: num(usage.cached_input_tokens), output: num(usage.output_tokens), reasoning: num(usage.reasoning_output_tokens) };
}

function closeOpenWork(hud: CodexHudSnapshot, at: number) {
  const toolsOpen = Boolean(hud.openTools?.length);
  if (toolsOpen && hud.toolUnion != null && at >= hud.toolUnion) hud.toolSec += (at - hud.toolUnion) / 1000;
  hud.openTools = [];
  delete hud.toolUnion;
  if (!toolsOpen && hud.modelOpen != null && at >= hud.modelOpen) {
    const sec = (at - hud.modelOpen) / 1000;
    hud.modelSec += sec;
    hud.turnModelSec += sec;
  }
  delete hud.modelOpen;
}

function adoptModel(hud: CodexHudSnapshot, model: string) {
  if (!model || model === 'unknown') return;
  const cur = hud.stages.at(-1);
  if (!cur || cur.model === 'unknown') {
    if (cur) cur.model = model;
    else hud.stages.push({ model, turns: 0, compactions: 0, peak: 0, window: 0 });
    return;
  }
  if (billingModelName(cur.model) === billingModelName(model)) {
    if (model.length > cur.model.length) cur.model = model;
    return;
  }
  hud.stages.push({ model, turns: 0, compactions: 0, peak: 0, window: 0 });
  if (hud.stages.length > 24) hud.stages.splice(0, hud.stages.length - 24);
}

function flushTurn(hud: CodexHudSnapshot, model: string) {
  adoptModel(hud, model);
  const cur = hud.stages.at(-1);
  if (hud.pendingTurn && cur && cur.model !== 'unknown') {
    cur.turns += 1;
    hud.pendingTurn = false;
  }
}

function adoptTtft(hud: CodexHudSnapshot, sec: number, official: boolean) {
  if (!(sec >= 0) || !Number.isFinite(sec)) return;
  if (official) {
    if (hud.ttftOfficial) return;
    if (hud.ttftCaptured) {
      hud.ttftSum -= hud.turnTtft ?? 0;
      hud.ttftN = Math.max(0, hud.ttftN - 1);
    }
    hud.ttftOfficial = true;
  } else if (hud.ttftCaptured || hud.ttftOfficial) return;
  hud.ttftSum += sec;
  hud.ttftN += 1;
  hud.latestTtft = sec;
  hud.turnTtft = sec;
  hud.ttftCaptured = true;
}

/** Only explicit streaming telemetry is a speed denominator; row timestamps include tools and idle time. */
function streamingTps(p: ObjectData, output: number): number | null {
  const seconds = p.streaming_duration_seconds ?? p.streamingDurationSeconds ?? p.usage?.streaming_duration_seconds
    ?? p.info?.streaming_duration_seconds ?? (typeof p.streaming_duration_ms === 'number' ? p.streaming_duration_ms / 1000 : undefined);
  if (output < 10 || typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0.1) return null;
  const speed = output / seconds;
  return Number.isFinite(speed) && speed > 0 ? speed : null;
}

/** Timings, context stages and token segments from one Codex JSONL row. Ledger billing stays in `project`. */
function observeHud(r: ObjectData, s: State, at: number) {
  const p = r.payload;
  if (!p || typeof p !== 'object') return;
  const hud = s.hud ?? (s.hud = blankHud());
  if (r.type === 'session_meta') hud.parents = sessionParentIds(p);
  const turnId = typeof p.turn_id === 'string' ? p.turn_id : '';
  const turnEvent = r.type === 'turn_context' || (r.type === 'event_msg' && p.type === 'task_started');
  const starting = turnEvent && ((turnId && turnId !== hud.turn) || hud.turnStart == null);
  if (starting) {
    closeOpenWork(hud, at);
    hud.turnModelSec = 0;
    hud.latestTps = null;
    hud.turn = turnId || hud.turn;
    hud.turnStart = at;
    hud.modelOpen = at;
    hud.ttftCaptured = false;
    hud.ttftOfficial = false;
    delete hud.turnTtft;
    delete hud.pendingUsageAt;
    hud.pendingTurn = true;
  }
  const eventModel = (r.type === 'turn_context' || r.type === 'token_usage_record') && typeof p.model === 'string' && p.model.trim()
    ? p.model : s.model;
  if (eventModel) flushTurn(hud, eventModel);
  const compacting = r.type === 'compacted' || (r.type === 'response_item' && p.type === 'compaction')
    || (r.type === 'event_msg' && p.type === 'context_compacted');
  if (compacting) {
    if (!hud.stages.length) hud.stages.push({ model: s.model || 'unknown', turns: 0, compactions: 0, peak: 0, window: 0 });
    const cur = hud.stages.at(-1)!;
    cur.compactions += 1;
    hud.stages.push({ model: cur.model, turns: 0, compactions: 0, peak: 0, window: 0 });
    if (hud.stages.length > 24) hud.stages.splice(0, hud.stages.length - 24);
    hud.seg = [0, 0, 0];
    hud.steps += 1;
  }
  const sample = tokenSample(r, p);
  if (sample) {
    const cached = Math.min(sample.input, sample.cached);
    hud.seg = [cached, sample.input - cached, sample.output];
  }
  if (r.type === 'token_usage_record' && sample) {
    hud.steps += 1;
    hud.pendingUsageAt = at;
    hud.latestTps = streamingTps(p, sample.output);
    if (hud.turnStart != null) adoptTtft(hud, (at - hud.turnStart) / 1000, false);
  } else if (r.type === 'event_msg' && p.type === 'token_count' && sample) {
    const dup = hud.pendingUsageAt != null && at >= hud.pendingUsageAt && at - hud.pendingUsageAt < 1500;
    if (!dup) {
      hud.steps += 1;
      hud.latestTps = streamingTps(p, sample.output);
    }
    delete hud.pendingUsageAt;
    if (hud.turnStart != null) adoptTtft(hud, (at - hud.turnStart) / 1000, false);
  }
  if (sample && s.contextWindow && s.contextUsed != null) {
    const cur = hud.stages.at(-1);
    if (cur) {
      cur.peak = Math.max(cur.peak, s.contextUsed);
      cur.window = s.contextWindow;
    }
  }
  const item = r.type === 'response_item' ? p.type : r.type === 'event_msg' ? p.type : '';
  if (item === 'message' && r.type === 'response_item') {
    if (p.role === 'user' || p.role === 'assistant') {
      hud.steps += 1;
      if (p.role === 'assistant' && hud.turnStart != null) adoptTtft(hud, (at - hud.turnStart) / 1000, false);
    }
  } else if (item === 'user_message' || item === 'agent_message') {
    hud.steps += 1;
    if (item === 'agent_message' && hud.turnStart != null) adoptTtft(hud, (at - hud.turnStart) / 1000, false);
  } else if (item === 'function_call' || item === 'custom_tool_call') {
    hud.steps += 1;
    if (!hud.openTools?.length) {
      if (hud.modelOpen != null && at >= hud.modelOpen) {
        const sec = (at - hud.modelOpen) / 1000;
        hud.modelSec += sec;
        hud.turnModelSec += sec;
      }
      delete hud.modelOpen;
      hud.toolUnion = at;
    }
    const call = typeof p.call_id === 'string' && p.call_id ? p.call_id : 'anon:' + at + ':' + hud.steps;
    hud.openTools = [...(hud.openTools ?? []), call].slice(-64);
  } else if (item === 'function_call_output' || item === 'custom_tool_call_output') {
    hud.steps += 1;
    const open = hud.openTools ?? [];
    const call = typeof p.call_id === 'string' ? p.call_id : '';
    const idx = call ? open.lastIndexOf(call) : open.length - 1;
    if (idx >= 0) open.splice(idx, 1);
    hud.openTools = open;
    if (!open.length && hud.toolUnion != null) {
      if (at >= hud.toolUnion) hud.toolSec += (at - hud.toolUnion) / 1000;
      delete hud.toolUnion;
      hud.modelOpen = at;
    }
  }
  const turnEnd = r.type === 'event_msg' && ['task_complete', 'task_completed', 'turn_aborted'].includes(p.type)
    && (!p.turn_id || p.turn_id === hud.turn);
  if (turnEnd) {
    const ms = p.time_to_first_token_ms;
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) adoptTtft(hud, ms / 1000, true);
    closeOpenWork(hud, at);
  }
}
const fields = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
const counts = (usage: ObjectData) => fields.map(k => Number.isSafeInteger(usage[k]) && usage[k] >= 0 ? usage[k] : 0);

interface State {
  conversation: string;
  turn: string;
  model: string;
  tier: string;
  subagent: boolean;
  clientSource?: 'cli' | 'desktop';
  sourceBackfilled?: boolean;
  start: number;
  last: number;
  totals?: number[];
  modernTurn?: string;
  title?: string;
  commandCalls?: string[];
  compactions?: number;
  contextFill?: number;
  contextWindow?: number;
  cwd?: string;
  effort?: string;
  turns?: string[];
  active?: boolean;
  finishedAt?: number;
  lastActivityMs?: number;
  usageConversationId?: string;
  contextUsed?: number;
  peakContext?: number;
  lastCacheHit?: number | null;
  hud: CodexHudSnapshot;
}

function dropContextSample(s: State) {
  s.contextFill = undefined;
  s.contextUsed = undefined;
  s.lastCacheHit = undefined;
  s.hud.seg = [0, 0, 0];
}

function initial(file: string): State {
  return { conversation: basename(file, '.jsonl'), turn: '', model: 'unknown', tier: '', subagent: false, start: 0, last: 0, hud: blankHud() };
}

function project(r: ObjectData, s: State, scope: string, offset: number, recall: boolean): {
  usage?: UsageLedgerRecord;
  signature?:string;
  item?: RecallItem;
} {
  const outcome = projectRecord(r, s, scope, offset, recall);
  observeHud(r, s, Date.parse(r.timestamp) || 0);
  return outcome;
}

function projectRecord(r: ObjectData, s: State, scope: string, offset: number, recall: boolean): {
  usage?: UsageLedgerRecord;
  signature?:string;
  item?: RecallItem;
} {
  const p = r.payload;
  if (!p || typeof p !== 'object')
    return {};
  const at = Date.parse(r.timestamp) || 0;
  s.lastActivityMs = Math.max(s.lastActivityMs ?? 0, at);
  const nextModel = r.type === 'turn_context' ? (typeof p.model === 'string' ? p.model : 'unknown') :
    r.type === 'token_usage_record' && typeof p.model === 'string' && p.model.trim() ? p.model : undefined;
  if (nextModel !== undefined && billingModelName(nextModel) !== billingModelName(s.model)) {
    s.contextWindow = undefined;
    dropContextSample(s);
  }
  const window = Object.hasOwn(p, 'model_context_window') ? p.model_context_window : p.info?.model_context_window;
  if (window !== undefined) {
    s.contextWindow = Number.isSafeInteger(window) && window > 0 ? window : undefined;
    dropContextSample(s);
  }
  if (r.type === 'session_meta') {
    const id = p.id ?? p.session_id;
    if (typeof id === 'string' && /^[\w-]{1,160}$/.test(id)) s.conversation = id;
    if (recall) s.cwd = p.cwd;
    s.subagent = isSubagentPayload(p);
    s.clientSource = classifyCodexClientSource(p) ?? s.clientSource;
    return {};
  }
  if (r.type === 'turn_context' || (r.type === 'event_msg' && p.type === 'task_started')) {
    if ((p.turn_id && p.turn_id !== s.turn) || !s.start) {
      s.last = 0;
      s.start = at;
      s.modernTurn = undefined;
      s.finishedAt = undefined;
    }
    s.turn = p.turn_id ?? s.turn;
    s.active = true;
    if (s.turn && !s.turns?.includes(s.turn)) s.turns = [...(s.turns ?? []), s.turn];
    if (r.type === 'turn_context') {
      s.model = typeof p.model === 'string' ? p.model : 'unknown';
      s.tier = typeof p.service_tier === 'string' ? p.service_tier : '';
      s.effort = typeof p.effort === 'string' ? p.effort : undefined;
    }
    return {};
  }
  if (r.type === 'event_msg' && ['task_complete', 'task_completed', 'turn_aborted'].includes(p.type) && (!p.turn_id || p.turn_id === s.turn)) {
    s.active = false;
    s.finishedAt = at;
  }
  if (r.type === 'compacted' || (r.type === 'response_item' && p.type === 'compaction') || (r.type === 'event_msg' && p.type === 'context_compacted')) {
    s.compactions = (s.compactions ?? 0) + 1;
    dropContextSample(s);
  }
  const usageSample = r.type === 'token_usage_record' ? p.usage :
    r.type === 'event_msg' && p.type === 'token_count' ? p.info?.last_token_usage : undefined;
  const contextInput = usageSample?.input_tokens;
  if (usageSample && s.contextWindow && Number.isSafeInteger(contextInput) && contextInput >= 0) {
    s.contextFill = contextInput / s.contextWindow;
    s.contextUsed = contextInput;
    s.peakContext = Math.max(s.peakContext ?? 0, contextInput);
    const cached = Number.isSafeInteger(usageSample.cached_input_tokens) && usageSample.cached_input_tokens >= 0 ? usageSample.cached_input_tokens : 0;
    s.lastCacheHit = contextInput > 0 ? Math.min(cached, contextInput) / contextInput : null;
  }
  let delta: number[] | undefined, id: string | undefined;
  if (r.type === 'token_usage_record' && p.usage && p.response_id) {
    if (typeof p.model === 'string' && p.model.trim()) s.model = p.model;
    if (typeof p.thread_id === 'string' && /^[\w-]{1,160}$/.test(p.thread_id)) s.usageConversationId = p.thread_id;
    // Legacy totals in a v2 turn may use a different aggregation scope.
    s.modernTurn = p.turn_id ?? s.turn;
    if (p.thread_token_usage)
      s.totals = counts(p.thread_token_usage);
    // A resumed thread can write a different session ID; the response ID remains canonical.
    delta = counts(p.usage);
    id = 'response:' + p.response_id;
  } else if (r.type === 'event_msg' && p.type === 'token_count' && p.info?.total_token_usage) {
    const total = counts(p.info.total_token_usage), last = p.info.last_token_usage && counts(p.info.last_token_usage);
    const prev = s.totals;
    s.totals = total;
    if (s.modernTurn === s.turn || (prev && total.every((v, i) => v === prev[i])))
      return {};
    // Subagent files copy the parent prefix; the first cumulative total is a baseline, not a bill.
    if (!prev && s.subagent)
      return {};
    // A copied prefix carries the same timestamp and turn. A first inherited cumulative total is never a bill.
    delta = prev && total[0] >= prev[0] && total[3] >= prev[3] ? total.map((v, i) => Math.max(0, v - prev[i])) : last;
    if (delta)
      id = 'legacy:' + hash(JSON.stringify([r.timestamp, s.turn, total, delta]));
  }
  if (delta && id) {
    const [input, read, write, output, reasoningOutput] = delta;
    const cacheRead = Math.min(input, read), cacheWrite = Math.min(input - cacheRead, write);
    const tokens = { uncachedInput: input - cacheRead - cacheWrite, cacheRead, cacheWrite, output, reasoningOutput: Math.min(output, reasoningOutput) };
    const start = s.last || s.start || at;
    s.last = at;
    if (!(input || output))
      return {};
    const ownTotals = r.type === 'token_usage_record' ? Boolean(p.thread_token_usage) : Boolean(s.totals);
    return {
      signature: ownTotals && s.turn && s.totals ? hash(JSON.stringify([p.turn_id || s.turn, s.totals])) : undefined,
      usage: {
        id, host: 'codex', accountScopeId: scope, conversationId: p.thread_id || s.conversation, turnId: p.turn_id ?? s.turn, model: s.model, effort: s.effort,
        startedAtMs: Math.min(start, at), finishedAtMs: at, tokens,
        // A legacy cumulative delta can span multiple responses; its last-response timing cannot measure the whole delta.
        tokensPerSecond: usageSample?.output_tokens === output ? streamingTps(p, output) : null, isSubagent: s.subagent,
        ...(s.clientSource ? { clientSource: s.clientSource } : {}),
        serviceTier: typeof p.service_tier === 'string' ? p.service_tier : s.tier,
        ...estimateTokenCost(s.model, tokens, at, typeof p.service_tier === 'string' ? p.service_tier : s.tier),
        schemaVersion: LEDGER_SCHEMA_VERSION, parserHash: PARSER_HASH,
      } as unknown as UsageLedgerRecord
    };
  }
  if (!recall || r.type !== 'response_item')
    return {};
  let text = '', kind: RecallItem['itemKind'] = 'tool', projection: RecallItem['projection'] = 'tool-result/v1';
  if (['function_call','custom_tool_call'].includes(p.type) && ['exec_command','write_stdin','functions.exec_command','functions.write_stdin'].includes(p.name) && typeof p.call_id === 'string') {
    s.commandCalls = [...(s.commandCalls ?? []).slice(-511), p.call_id];
    return {};
  }
  if (p.type === 'message' && ['assistant', 'user'].includes(p.role)) {
    kind = p.role;
    projection = 'text/v1';
    text = (Array.isArray(p.content) ? p.content : []).filter((c: ObjectData) => ['input_text', 'output_text', 'text'].includes(c?.type)).map((c: ObjectData) => c.text).join('\n');
  } else if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
    text = typeof p.output === 'string' ? p.output : '';
    if (p.name === 'exec_command' || p.name === 'write_stdin' || s.commandCalls?.includes(p.call_id)) {
      kind = 'command';
      projection = 'command-output/v1';
    }
  }
  if (!text)
    return {};
  if (!s.title && kind === 'user') s.title = Array.from(text).slice(0, 60).join('');
  return {
    item: {
      host: 'codex', nativeHomeHash: scope, conversationId: s.conversation, conversationTitle: s.title || s.conversation, cwd: s.cwd, turnId: s.turn,
      itemId: p.id || p.call_id || 'byte:' + offset, itemKind: kind, projection, text, timestampMs: at
    }
  };
}

export async function sessionFiles(home: string, includeArchived = true) {
  const paths: string[] = [];
  async function walk(dir: string) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT')
        return;
      throw e;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory())
        await walk(path);
      else if (entry.isFile() && entry.name.endsWith('.jsonl'))
        paths.push(path);
    }
  }
  await walk(join(home, 'sessions'));
  if (includeArchived) await walk(join(home, 'archived_sessions'));
  return paths.sort();
}

export function sessionCheckpointKey(scope: string, file: string) {
  return 'codex-session:' + scope + ':' + hash(file);
}

/** Inspect identity before indexing: an inherited subagent prefix must not claim its parent's usage. */
export async function readSessionIdentity(file: string) {
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!(await fd.stat()).isFile()) return null;
    const buffer = Buffer.alloc(64 * 1024), chunks: Buffer[] = [];
    let size = 0;
    while (size < 1024 * 1024) {
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, size);
      if (!bytesRead) return null;
      const newline = buffer.subarray(0, bytesRead).indexOf(10);
      chunks.push(Buffer.from(buffer.subarray(0, newline < 0 ? bytesRead : newline)));
      size += bytesRead;
      if (newline < 0) continue;
      const row = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const id = row.payload?.id ?? row.payload?.session_id;
      if (row.type !== 'session_meta' || typeof id !== 'string' || !/^[\w-]{1,160}$/.test(id)) return null;
      return { id, subagent: isSubagentPayload(row.payload), parents: sessionParentIds(row.payload), clientSource: classifyCodexClientSource(row.payload) };
    }
    return null;
  } finally { await fd.close(); }
}

export interface ScanOptions {
  signal?: AbortSignal;
  files?: string[];
  recall?: boolean;
  replay?: boolean;
  limits?: Map<string, number>;
}

export async function scanSessions(home: string, store: StorageEngine, options: ScanOptions = {}) {
  const files = options.files ?? await sessionFiles(home), scope = homeHash(home), recall = options.recall !== false;
  const report = { files: 0, bytes: 0, usageEvents: 0, inserted: 0, malformed: 0, oversized: 0, lastActivityMs: 0 };
  if (options.signal?.aborted) return report;
  store.ensureLedgerParser('codex', scope, PARSER_HASH);
  for (const file of files) {
    if (options.signal?.aborted) break;
    let fd;
    try {
      fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (e) {
      if (['ENOENT', 'ELOOP'].includes((e as NodeJS.ErrnoException).code ?? ''))
        continue;
      throw e;
    }
    try {
      const st = await fd.stat();
      if (!st.isFile())
        continue;
      const limit = Math.min(st.size, options.limits?.get(file) ?? st.size);
      // Usage may resume a legacy full-text scan, never the reverse. Preserve the
      // full-text cursor so explicit search indexing can still fill skipped messages.
      const scanKey = (fullText: boolean) => hash(JSON.stringify([scope, file, fullText, LEDGER_SCHEMA_VERSION, PARSER_HASH]));
      const key = scanKey(recall);
      const cp = options.replay ? null : store.checkpoint(key) ?? (!recall ? store.checkpoint(scanKey(true)) : null);
      const identity = String(st.dev) + ':' + String(st.ino) + ':' + String(st.birthtimeMs);
      const resumable = cp && cp.identity === identity && cp.offset <= limit && cp.state?.hud?.rev === HUD_REV ? cp : null;
      let pos = resumable ? resumable.offset : 0, committed = pos;
      const state: State = resumable ? resumable.state : initial(file);
      if (!recall) {
        delete state.title;
        delete state.commandCalls;
        delete state.cwd;
      }
      let backfilledSource = false;
      {
        try {
          const meta = await readSessionIdentity(file);
          if (!resumable && meta?.subagent) state.subagent = true;
          if (meta?.clientSource && (!state.sourceBackfilled || state.clientSource !== meta.clientSource)) {
            state.clientSource = meta.clientSource;
            store.backfillClientSource('codex', scope, meta.id || state.conversation, meta.clientSource);
            state.sourceBackfilled = true;
            backfilledSource = true;
          }
        } catch { /* identity is best-effort */ }
      }
      const buffer = Buffer.allocUnsafe(256 * 1024), chunks: Buffer[] = [];
      let length = 0, oversized = false, batch: ReturnType<typeof project>[] = [];
      const flush = () => store.transaction(() => {
        for (const entry of batch) {
          if (entry.usage) {
            report.usageEvents++;
            report.inserted += store.addUsage(entry.usage,entry.signature);
          }
          if (entry.item)
            store.putRecall(entry.item);
        }
        store.saveCheckpoint(key, { identity, offset: committed, state, _ledger: { host: 'codex', scope, parserHash: PARSER_HASH } });
        // Both scan modes must keep the HUD pointers current.
        {
          const metadata = { file, conversationId: state.conversation, usageConversationId: state.usageConversationId, subagent: state.subagent,
            compactions: state.compactions, contextFill: state.contextFill, contextWindow: state.contextWindow,
            contextUsed: state.contextUsed, peakContext: state.peakContext, lastCacheHit: state.lastCacheHit, hud: state.hud,
            turnId: state.turn, turns: state.turns,
            startedAt: state.start, finishedAt: state.finishedAt, active: state.active,
            lastActivityMs: state.lastActivityMs, model: state.model };
          store.saveCheckpoint('codex-thread:' + scope + ':' + state.conversation, metadata);
          if (state.usageConversationId && state.usageConversationId !== state.conversation)
            store.saveCheckpoint('codex-thread:' + scope + ':' + state.usageConversationId, metadata);
          store.saveCheckpoint(sessionCheckpointKey(scope, file), metadata);
        }
        batch = [];
      });
      report.files++;
      report.lastActivityMs = Math.max(report.lastActivityMs, st.mtimeMs);
      while (pos < limit && !options.signal?.aborted) {
        const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, limit - pos), pos);
        if (!bytesRead)
          break;
        report.bytes += bytesRead;
        let i = 0;
        while (i < bytesRead) {
          let n = buffer.indexOf(10, i);
          if (n >= bytesRead)
            n = -1;
          const end = n < 0 ? bytesRead : n;
          length += end - i;
          if (length > 32 * 1024 * 1024) {
            oversized = true;
            chunks.length = 0;
          }
          if (!oversized)
            chunks.push(Buffer.from(buffer.subarray(i, end)));
          if (n < 0)
            break;
          if (oversized)
            report.oversized++;
          else if (length) {
            let obj;
            try {
              obj = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
            } catch {
              report.malformed++;
            }
            if (obj)
              batch.push(project(obj, state, scope, committed, recall));
          }
          committed = pos + n + 1;
          chunks.length = 0;
          length = 0;
          oversized = false;
          i = n + 1;
          if (batch.length >= 128)
            flush();
        }
        pos += bytesRead;
      }
      if (batch.length || backfilledSource || committed > (resumable ? resumable.offset : 0) || (resumable && !store.checkpoint(sessionCheckpointKey(scope, file))))
        flush();
    } finally {
      await fd.close();
    }
  }
  return report;
}
