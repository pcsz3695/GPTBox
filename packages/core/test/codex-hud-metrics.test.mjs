import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from '../src/adapters/codex/index.ts';
import { StorageEngine } from '../src/storage.ts';
import * as modelNames from '../src/adapters/model-name.ts';

const epoch = 1700000000000;
const line = (type, payload, sec = 0) => JSON.stringify({ type, payload, timestamp: new Date(epoch + sec * 1000).toISOString() });
const log = (id, subagent = false) => [
  line('session_meta', { id, source: subagent ? { subagent: { parent_thread_id: 'parent' } } : 'vscode' }),
  line('event_msg', { type: 'task_started', turn_id: 't1' }),
  line('turn_context', { turn_id: 't1', model: 'gpt-5' }, 1),
  line('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 }, last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 }, model_context_window: 1000 } }, 5),
  line('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 150, cached_input_tokens: 60, output_tokens: 30 }, last_token_usage: { input_tokens: 50, cached_input_tokens: 20, output_tokens: 10 }, model_context_window: 1000 } }, 12),
  line('event_msg', { type: 'task_complete', turn_id: 't1' }, 20), ''
].join('\n');

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'gptbox-codex-hud-'));
  await mkdir(join(home, 'sessions')); await mkdir(join(home, 'archived_sessions'));
  const store = new StorageEngine(':memory:'), adapter = new CodexAdapter(home);
  t.after(async () => { await adapter.close(); store.close(); await rm(home, { recursive: true, force: true }); });
  return { home, store, adapter };
}

test('HUD polls reuse ledger rows across panes while clocks, context and child status remain live', async t => {
  const { home, store, adapter } = await fixture(t);
  const reads = t.mock.method(store, 'conversationUsage');
  let now = epoch + 4000;
  t.mock.method(Date, 'now', () => now);
  const path = join(home, 'sessions/parent.jsonl');
  await writeFile(path, [line('session_meta', { id: 'parent' }),
    line('event_msg', { type: 'task_started', turn_id: 't1' }),
    line('turn_context', { turn_id: 't1', model: 'gpt-5', model_context_window: 1000 }),
    line('token_usage_record', { response_id: 'r1', usage: { input_tokens: 100, output_tokens: 10 } }, 1), ''].join('\n'));
  const first = await adapter.hudMetrics('parent', 'a', store);
  assert.equal(first.contextFillRatio, .11);
  assert.equal(first.currentTurnDurationSec, 4);
  assert.equal(first.subagentCount, 0);
  await appendFile(path, line('compacted', { message: 'summary' }, 5) + '\n');
  await writeFile(join(home, 'sessions/child.jsonl'), [
    line('session_meta', { id: 'child', source: { subagent: { parent_thread_id: 'parent' } } }),
    line('event_msg', { type: 'task_started', turn_id: 'child-turn' }, 5), ''].join('\n'));
  now += 2000;
  const next = await adapter.hudMetrics('parent', 'b', store);
  assert.equal(next.paneSlotId, 'b');
  assert.equal(next.currentTurnDurationSec, 6);
  assert.equal(next.contextFillRatio, null);
  assert.equal(next.activeSubagents, 1);
  assert.equal(next.totalTokens, 110);
  assert.equal(reads.mock.callCount(), 1);
  await appendFile(path, line('token_usage_record', { response_id: 'r2', usage: { input_tokens: 20, output_tokens: 5 } }, 6) + '\n');
  assert.equal((await adapter.hudMetrics('parent', 'a', store)).totalTokens, 135);
  assert.equal((await adapter.hudMetrics('parent', 'b', store)).totalTokens, 135);
  assert.equal(reads.mock.callCount(), 2);
  assert.equal(store.backfillCodexSubagent(adapter.nativeHomeHash, 'parent'), 2);
  assert.equal((await adapter.hudMetrics('parent', 'b', store)).totalTokens, 135);
  assert.equal(reads.mock.callCount(), 3);
});

test('HUD ledger rows are scoped to the adapter home and database connection', async t => {
  const a = await fixture(t), b = await fixture(t);
  await writeFile(join(a.home, 'sessions/shared.jsonl'), log('shared'));
  await writeFile(join(b.home, 'sessions/shared.jsonl'), log('shared').replace('"output_tokens":30', '"output_tokens":40'));
  await a.adapter.reindex(a.store);
  await b.adapter.reindex(a.store);
  await a.adapter.reindex(b.store);
  await b.adapter.reindex(b.store);
  const reads = t.mock.method(b.store, 'conversationUsage');
  assert.equal((await a.adapter.hudMetrics('shared', 'p', a.store)).totalTokens, 180);
  assert.equal((await b.adapter.hudMetrics('shared', 'p', a.store)).totalTokens, 190);
  assert.equal((await a.adapter.hudMetrics('shared', 'p', b.store)).totalTokens, 180);
  assert.equal(reads.mock.callCount(), 1);
});

test('HUD retains four recent conversations and skips oversized histories without truncating totals', async t => {
  const { home, store, adapter } = await fixture(t);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'large'])
    await writeFile(join(home, 'sessions', id + '.jsonl'), log(id).replaceAll('"t1"', '"turn-' + id + '"'));
  await adapter.reindex(store);
  const query = store.conversationUsage.bind(store);
  const reads = t.mock.method(store, 'conversationUsage', (host, scope, id) => {
    const rows = query(host, scope, id);
    return id === 'large' ? Array(2049).fill(rows[0]) : rows;
  });
  for (const id of ['a', 'b', 'c', 'd', 'a', 'e', 'a', 'b']) await adapter.hudMetrics(id, 'p', store);
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[2]), ['a', 'b', 'c', 'd', 'e', 'b']);
  for (let i = 0; i < 2; i++) assert.equal((await adapter.hudMetrics('large', 'p', store)).totalTokens, 2049 * 120);
  assert.equal(reads.mock.callCount(), 8);
});

test('a blank Codex id never borrows the newest parent, while an explicit id still resolves that session', async t => {
  const { home, store, adapter } = await fixture(t);
  for (const [name, id, modified, subagent] of [
    ['sessions/old.jsonl', 'old', 1, false], ['sessions/current.jsonl', 'current', 2, false],
    ['sessions/child.jsonl', 'child', 3, true], ['archived_sessions/copied.jsonl', 'archived', 4, false],
  ]) {
    const path = join(home, name); await writeFile(path, log(id, subagent)); await utimes(path, modified, modified);
  }
  assert.equal(await adapter.hudMetrics('', 'pane-a', store), null);
  const m = await adapter.hudMetrics('current', 'pane-a', store);
  assert.equal(m.conversationId, 'current');
  assert.equal(m.paneSlotId, 'pane-a');
  assert.equal(m.turnCount, 1);
  assert.equal(m.currentTurnDurationSec, 20);
  assert.equal(m.activity, 'idle');
  assert.equal(m.totalTokens, 180);
  assert.equal(m.cacheHitRatio, .4);
  assert.equal(m.contextFillRatio, .06);
  assert.equal(m.contextIsApproximate, false);
  assert.equal(m.contextUsedTokens, 60);
  assert.equal(m.contextLimitTokens, 1000);
  assert.equal(m.peakContextTokens, 120);
  assert.equal(m.lastStepCacheHitRatio, .4);
  assert.equal(m.modelTimingKnown, true);
  assert.equal(m.stepCount, 2);
  assert.equal(m.detail.ttftSec, 5);
  assert.equal(m.latestTtftSec, 5);
  assert.equal(m.latestTps, null); // No streaming duration is recorded.
  assert.equal(m.tokensPerSecond, null);
  assert.equal(m.detail.modelDurationSec, 20);
  assert.equal(m.detail.toolDurationSec, 0);
  assert.equal(m.detail.candidateOutput, 30);
  assert.deepEqual(m.contextSegments, { sys: 20, tool: 30, msg: 10 });
  assert.equal(m.sessionRole, 'main');
  assert.equal(m.subagentCount, 0);
  assert.equal(m.activeSubagents, 0);
  assert.equal(m.modelStages, undefined);
  assert.equal(m.detail.tokens.output, 30);
  assert.equal(await adapter.hudMetrics('unknown-explicit-thread', 'pane-a', store), null);
  assert.equal(await adapter.hudMetrics('../invalid', 'pane-a', store), null);
  // Reordering existing files must be noticed without waiting for the discovery cache.
  await utimes(join(home, 'sessions/old.jsonl'), 5, 5);
  assert.equal(await adapter.hudMetrics('', 'pane-a', store), null);
  assert.equal((await adapter.hudMetrics('old', 'pane-a', store)).conversationId, 'old');
});

test('a new active turn is visible before tokens arrive and partial lines are picked up once completed', async t => {
  const { home, store, adapter } = await fixture(t);
  const path = join(home, 'sessions/new.jsonl');
  await writeFile(path, [line('session_meta', { id: 'new' }), line('event_msg', { type: 'task_started', turn_id: 't1' }), line('turn_context', { turn_id: 't1', model: 'gpt-5' }), ''].join('\n'));
  t.mock.method(Date, 'now', () => epoch + 4000);
  const first = await adapter.hudMetrics('new', 'pane', store);
  assert.equal(first.conversationId, 'new'); assert.equal(first.turnCount, 1);
  assert.equal(first.activity, 'running'); assert.equal(first.currentTurnDurationSec, 4);
  assert.equal(first.modelTimingKnown, true); assert.equal(first.detail.modelDurationSec, 4);
  assert.equal(first.detail.ttftSec, null); assert.equal(first.latestTps, null);
  const usage = line('token_usage_record', { thread_id: 'new', turn_id: 't1', response_id: 'r1', usage: { input_tokens: 20, cached_input_tokens: 4, output_tokens: 5 } }, 5);
  await appendFile(path, usage.slice(0, 40));
  assert.equal((await adapter.hudMetrics('new', 'pane', store)).totalTokens, 0);
  await appendFile(path, usage.slice(40) + '\n');
  assert.equal((await adapter.hudMetrics('new', 'pane', store)).totalTokens, 25);
  assert.equal((await adapter.hudMetrics('new', 'pane', store)).totalTokens, 25);
  await appendFile(path, line('event_msg', { type: 'turn_aborted', turn_id: 't1' }, 6) + '\n');
  assert.equal((await adapter.hudMetrics('new', 'pane', store)).activity, 'idle');
  assert.equal((await adapter.hudMetrics('new', 'pane', store)).currentTurnDurationSec, 6);
  assert.equal((await adapter.hudMetrics('new', 'pane', store)).detail.modelDurationSec, 6);
  assert.equal(await adapter.hudMetrics('', 'pane', store), null);
});

test('resumed session telemetry with a canonical thread ID remains visible through either ID', async t => {
  const { home, store, adapter } = await fixture(t);
  await writeFile(join(home, 'sessions/rollout-log-session.jsonl'), [
    line('session_meta', { id: 'log-session' }), line('turn_context', { turn_id: 't1', model: 'gpt-5' }),
    line('token_usage_record', { thread_id: 'canonical-thread', turn_id: 't1', response_id: 'r-canonical', usage: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 30 } }, 4),
    line('event_msg', { type: 'task_complete', turn_id: 't1' }, 5), ''
  ].join('\n'));
  assert.equal(await adapter.hudMetrics('', 'pane', store), null);
  assert.equal((await adapter.hudMetrics('log-session', 'pane', store)).totalTokens, 120);
  assert.equal((await adapter.hudMetrics('canonical-thread', 'pane', store)).totalTokens, 120);
  assert.equal((await adapter.hudMetrics('log-session', 'pane', store)).cacheHitRatio, .3);
});

test('new session discovery refreshes and independent homes never share fallback metrics', async t => {
  const a = await fixture(t), b = await fixture(t);
  let now = epoch; t.mock.method(Date, 'now', () => now);
  assert.equal(await a.adapter.hudMetrics('', 'pane', a.store), null);
  await writeFile(join(a.home, 'sessions/recent.jsonl'), log('recent'));
  now += 2001;
  assert.equal(await a.adapter.hudMetrics('', 'pane', a.store), null);
  assert.equal((await a.adapter.hudMetrics('recent', 'pane', a.store)).conversationId, 'recent');
  assert.equal(await b.adapter.hudMetrics('', 'pane', a.store), null);
  assert.equal(await a.adapter.hudMetrics('unrelated', 'pane', a.store), null);
});

test('model spelling, provider paths and audited suffixes resolve without pricing custom variants', () => {
  for (const [raw, key, short] of [
    ['openai/gpt-6-astra-high-2026-10-01', 'gpt-6-astra', 'GPT-6 Astra'],
    ['GPT-5.4 Mini', 'gpt-5.4-mini', 'GPT-5.4 Mini'],
    ['anthropic/claude-5.5-opus-thinking', 'claude-opus-5-5', 'Claude Opus 5.5'],
    ['Claude Sonnet 5.5 (High)', 'claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ['claude-3.7-sonnet-latest', 'claude-3-7-sonnet', 'Claude 3.7 Sonnet'],
    ['projects/p/locations/l/publishers/google/models/gemini-4-carbon-tiered-xhigh:generateContent', 'gemini-4-carbon', 'Gemini 4 Carbon'],
    ['google/gemini-3.1-pro-preview', 'gemini-3.1-pro', 'Gemini 3.1 Pro'],
    ['xai/grok-4.7', 'grok-4.7', 'Grok 4.7'],
    ['Grok 4.7 Fast', 'grok-4.7-fast', 'Grok 4.7 Fast'],
  ]) {
    assert.equal(modelNames.billingModelName(raw), key, raw);
    assert.equal(modelNames.shortModelName(raw), short, raw);
  }
  for (const model of ['gpt-6-astra-custom', 'claude-opus-5-5-experimental', 'grok-4.7-unverified'])
    assert.equal(modelNames.billingModelName(model), model);
});

test('Codex uses response model and tier, counts reasoning once and reads native context capacity', async t => {
  const { home, store, adapter } = await fixture(t);
  await writeFile(join(home, 'sessions/modern.jsonl'), [
    line('session_meta', { id: 'modern' }),
    line('turn_context', { turn_id: 't1', model: 'gpt-5', service_tier: 'standard', model_context_window: 2000 }),
    line('token_usage_record', { response_id: 'modern', model: 'openai/gpt-6-astra-high-2026-10-01', service_tier: 'priority', model_context_window: 2000,
      usage: { input_tokens: 1000, cached_input_tokens: 200, cache_write_input_tokens: 100, output_tokens: 80, reasoning_output_tokens: 30 } }, 5),
    line('event_msg', { type: 'task_complete', turn_id: 't1' }, 6), ''
  ].join('\n'));
  const m = await adapter.hudMetrics('modern', 'pane', store);
  assert.equal(m.modelShortName, 'GPT-6 Astra');
  assert.equal(m.totalTokens, 1080); assert.equal(m.cacheHitRatio, .2); assert.equal(m.contextFillRatio, .54);
  assert.deepEqual(m.detail.tokens, { uncachedInput: 700, cacheRead: 200, cacheWrite: 100, output: 80, reasoningOutput: 30 });
  assert.equal(m.detail.candidateOutput, 50);
  assert.equal(m.contextIsApproximate, false);
  assert.equal(m.contextUsedTokens, 1080);
  assert.equal(m.contextLimitTokens, 2000);
  assert.ok(Math.abs(m.detail.estimatedUsd - .0249) < 1e-12);
  assert.ok(Math.abs(m.detail.estimatedSavedUsd - .0036) < 1e-12);
});

test('Codex long-context pricing uses each request and keeps unknown rates unavailable', async t => {
  const { home, store, adapter } = await fixture(t);
  for (const [id, model, tier, input, expected] of [
    ['at-threshold', 'gpt-6-astra', 'standard', 272000, 2.72 + .005],
    ['over-threshold', 'gpt-6-astra', 'standard', 272001, 5.44002 + .0075],
    ['fast-new', 'gpt-5.6-luna', 'priority', 272001, .2176008 + .00036],
    ['fast-old', 'gpt-5.4', 'priority', 272001, null],
    ['unknown', 'gpt-6-astra-custom', 'standard', 100, null],
    ['bad-tier', 'gpt-6-astra', 'unverified', 100, null],
    ['mini', 'gpt-5.4-mini', 'standard', 100, .000075 + .00045],
  ]) {
    const file = join(home, 'sessions', id + '.jsonl');
    await writeFile(file, [line('session_meta', { id }), line('turn_context', { turn_id: 't', model, service_tier: tier }),
      line('token_usage_record', { response_id: id, usage: { input_tokens: input, output_tokens: 100 } }, 1), ''].join('\n'));
    await adapter.reindex(store);
    const m = await adapter.hudMetrics(id, 'pane', store);
    if (expected === null) assert.equal(m.detail.estimatedUsd, null, id);
    else assert.ok(Math.abs(m.detail.estimatedUsd - expected) < 1e-10, id);
  }
});

test('Codex drops context samples after compaction, a model switch or invalid capacity telemetry', async t => {
  const { home, store, adapter } = await fixture(t), file = join(home, 'sessions/context.jsonl');
  await writeFile(file, [line('session_meta', { id: 'context' }),
    line('turn_context', { turn_id: 't1', model: 'gpt-5', model_context_window: 1000 }),
    line('token_usage_record', { response_id: 'r1', usage: { input_tokens: 100, output_tokens: 10 } }, 1), ''].join('\n'));
  assert.equal((await adapter.hudMetrics('context', 'pane', store)).contextFillRatio, .11);
  await appendFile(file, line('compacted', { message: 'summary' }, 2) + '\n');
  assert.equal((await adapter.hudMetrics('context', 'pane', store)).contextFillRatio, null);
  await appendFile(file, [line('turn_context', { turn_id: 't2', model: 'gpt-6-astra' }, 3),
    line('token_usage_record', { response_id: 'r2', usage: { input_tokens: 400, output_tokens: 20 } }, 4), ''].join('\n'));
  assert.equal((await adapter.hudMetrics('context', 'pane', store)).contextFillRatio, null);
  await appendFile(file, line('event_msg', { type: 'token_count', info: { model_context_window: 2000, last_token_usage: { input_tokens: 400 } } }, 5) + '\n');
  assert.equal((await adapter.hudMetrics('context', 'pane', store)).contextFillRatio, .2);
  const sampled = await adapter.hudMetrics('context', 'pane', store);
  assert.equal(sampled.contextFillRatio, .2);
  assert.equal(sampled.contextIsApproximate, false);
  assert.equal(sampled.contextUsedTokens, 400);
  assert.equal(sampled.contextLimitTokens, 2000);
  await appendFile(file, line('event_msg', { type: 'token_count', info: { model_context_window: -1, last_token_usage: { input_tokens: 400 } } }, 6) + '\n');
  const cleared = await adapter.hudMetrics('context', 'pane', store);
  assert.equal(cleared.contextFillRatio, null);
  assert.equal(cleared.contextIsApproximate, true);
  assert.equal(cleared.contextUsedTokens, null);
  assert.equal(cleared.peakContextTokens, 400);
  assert.deepEqual(cleared.modelStages, [
    { model: 'gpt-5', turns: 1, compactions: 1, peakRatio: .11, isActive: false },
    { model: 'gpt-6-astra', turns: 1, compactions: 0, peakRatio: .2, isActive: true },
  ]);
});

test('Codex thread ids match a rollout UUID exactly, including case and dash differences, and ignore partial tails', async t => {
  const { home, store, adapter } = await fixture(t);
  const uuid = '01a24a1f-765b-7962-bcd6-edfd6ae8da9f';
  await writeFile(join(home, 'sessions', `rollout-2026-01-02T03-04-05-${uuid}.jsonl`), log(uuid));
  await writeFile(join(home, 'sessions', 'rollout-named.jsonl'), log('named'));
  await writeFile(join(home, 'sessions', 'rollout-abcdef.jsonl'), log('abcdef'));
  await writeFile(join(home, 'sessions', 'rollout-log-session.jsonl'), log('log-session'));
  assert.equal((await adapter.hudMetrics(uuid, 'pane', store)).conversationId, uuid);
  assert.equal((await adapter.hudMetrics(uuid.toUpperCase(), 'pane', store)).conversationId, uuid);
  assert.equal((await adapter.hudMetrics(uuid.replaceAll('-', ''), 'pane', store)).conversationId, uuid);
  assert.equal((await adapter.hudMetrics('named', 'pane', store)).conversationId, 'named');
  assert.equal((await adapter.hudMetrics('abcdef', 'pane', store)).conversationId, 'abcdef');
  assert.equal((await adapter.hudMetrics('log-session', 'pane', store)).conversationId, 'log-session');
  assert.equal(await adapter.hudMetrics('edfd6ae8da9f', 'pane', store), null);
  assert.equal(await adapter.hudMetrics('bcdef', 'pane', store), null);
  assert.equal(await adapter.hudMetrics('missing-thread', 'pane', store), null);
});

test('Codex HUD counts linked subagent sessions and reads tool, model and context timings from JSONL events', async t => {
  const { home, store, adapter } = await fixture(t);
  t.mock.method(Date, 'now', () => epoch + 30_000);
  await writeFile(join(home, 'sessions', 'thread.jsonl'), log('thread'));
  await writeFile(join(home, 'sessions', 'child-live.jsonl'), [
    line('session_meta', { id: 'child-live', parent_thread_id: 'thread', source: { subagent: { parent_thread_id: 'thread' } } }),
    line('event_msg', { type: 'task_started', turn_id: 'c1' }, 10),
    line('turn_context', { turn_id: 'c1', model: 'gpt-5' }, 10),
    ''
  ].join('\n'));
  await writeFile(join(home, 'sessions', 'child-done.jsonl'), [
    line('session_meta', { id: 'child-done', forked_from_id: 'thread', session_id: 'thread', source: { subagent: { thread_spawn: { parent_thread_id: 'thread' } } } }),
    line('event_msg', { type: 'task_started', turn_id: 'c2' }, 1),
    line('event_msg', { type: 'task_complete', turn_id: 'c2' }, 12),
    ''
  ].join('\n'));
  await writeFile(join(home, 'sessions', 'child-other.jsonl'), [
    line('session_meta', { id: 'child-other', parent_session_id: 'someone-else', source: { subagent: {} } }),
    line('event_msg', { type: 'task_started', turn_id: 'c3' }, 15),
    ''
  ].join('\n'));
  const parent = await adapter.hudMetrics('thread', 'pane', store);
  assert.equal(parent.sessionRole, 'main');
  assert.equal(parent.subagentCount, 2);
  assert.equal(parent.activeSubagents, 1);
  const child = await adapter.hudMetrics('child-live', 'pane', store);
  assert.equal(child.sessionRole, 'subagent');
  assert.equal(child.subagentCount, 0);
  assert.equal(child.activity, 'running');
});

test('Codex HUD derives model, tool, TTFT and context stages from JSONL event timestamps', async t => {
  const { home, store, adapter } = await fixture(t);
  const id = 'timed';
  await writeFile(join(home, 'sessions', 'timed.jsonl'), [
    line('session_meta', { id }),
    line('event_msg', { type: 'task_started', turn_id: 't1' }, 0),
    line('turn_context', { turn_id: 't1', model: 'gpt-5', model_context_window: 1000 }, 0),
    line('event_msg', { type: 'user_message', message: 'hello' }, 0),
    line('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'sys' }] }, 0),
    line('response_item', { type: 'custom_tool_call', name: 'exec', call_id: 'c-custom', input: 'ls' }, 2),
    line('response_item', { type: 'custom_tool_call_output', call_id: 'c-custom', output: 'ok' }, 4),
    line('response_item', { type: 'function_call', name: 'read', call_id: 'c-fn', arguments: '{"p":1}' }, 4),
    line('response_item', { type: 'function_call_output', call_id: 'c-fn', output: 'body' }, 5),
    line('response_item', { type: 'agent_message', content: [{ type: 'output_text', text: 'done' }] }, 6),
    line('event_msg', { type: 'token_count', info: {
      total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5 },
      last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5 },
      model_context_window: 1000,
    } }, 6),
    line('event_msg', { type: 'task_complete', turn_id: 't1', time_to_first_token_ms: 1500, duration_ms: 6000 }, 6),
    line('event_msg', { type: 'context_compacted', message: 'summary' }, 7),
    ''
  ].join('\n'));
  const timed = await adapter.hudMetrics(id, 'pane', store);
  assert.equal(timed.modelTimingKnown, true);
  assert.equal(timed.stepCount, 8);
  assert.equal(timed.detail.ttftSec, 1.5);
  assert.equal(timed.latestTtftSec, 1.5);
  assert.equal(timed.latestTps, null);
  assert.equal(timed.detail.modelDurationSec, 3);
  assert.equal(timed.detail.toolDurationSec, 3);
  assert.equal(timed.currentTurnDurationSec, 6);
  assert.equal(timed.tokensPerSecond, null);
  assert.equal(timed.contextUsedTokens, null);
  assert.equal(timed.contextIsApproximate, true);
  assert.equal(timed.peakContextTokens, 120);
  assert.equal(timed.compactionCount, 1);
  assert.equal(timed.detail.tokens.reasoningOutput, 5);
  assert.equal(timed.detail.candidateOutput, 15);
  assert.equal(timed.contextSegments.sys + timed.contextSegments.tool + timed.contextSegments.msg, 0);
  assert.deepEqual(timed.modelStages, [
    { model: 'gpt-5', turns: 1, compactions: 1, peakRatio: .12, isActive: true },
  ]);
});
