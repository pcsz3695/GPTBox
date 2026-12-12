import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from '../src/adapters/codex/index.ts';
import { HUD_REV, scanSessions, sessionCheckpointKey, sessionParentIds } from '../src/adapters/codex/sessions.ts';
import { StorageEngine } from '../src/storage.ts';

const epoch = 1_700_000_000_000;
const row = (type, payload, sec = 0) => JSON.stringify({ timestamp: new Date(epoch + sec * 1000).toISOString(), type, payload }) + '\n';
const session = (id, extra = {}) => row('session_meta', { id, source: 'vscode', ...extra });
const worker = (id, parent = 'root', extra = {}) => session(id, {
  thread_source: 'subagent', parent_thread_id: parent, session_id: 'root', forked_from_id: parent,
  source: { subagent: { thread_spawn: { parent_thread_id: parent } } }, ...extra,
});
const event = (type, turn_id, sec) => row('event_msg', { type, turn_id }, sec);
const begin = (turn_id, sec) => event('task_started', turn_id, sec)
  + row('turn_context', { turn_id, model: 'gpt-5', model_context_window: 2000 }, sec);
const response = (thread_id, turn_id, input, sec) => row('token_usage_record', {
  thread_id, turn_id, response_id: 'r-' + thread_id, usage: { input_tokens: input, output_tokens: 5, total_tokens: input + 5 },
}, sec);
const parent = session('root') + begin('p', 1) + response('root', 'p', 500, 2);

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'gptbox-agents-'));
  await mkdir(join(home, 'sessions'));
  const file = id => join(home, 'sessions', id + '.jsonl');
  const store = new StorageEngine(':memory:'), adapter = new CodexAdapter(home);
  let now = epoch + 30_000;
  t.mock.method(Date, 'now', () => now);
  t.after(async () => { await adapter.close(); store.close(); await rm(home, { recursive: true, force: true }); });
  return { home, store, adapter, file, read: (id = 'root') => adapter.hudMetrics(id, 'pane', store), advance: ms => { now += ms; } };
}

test('v2 inherited headers and aborted parent turns stay out of child/parent snapshots across split writes', async t => {
  const { file, store, adapter, read, home } = await setup(t);
  await writeFile(file('root'), parent);
  // 0 child header, 1..6 copied history (including a bad line), 7 first own turn.
  const copied = parent + event('turn_aborted', 'p', 3) + 'malformed\n';
  const cut = copied.indexOf('token_usage_record') + 6;
  await writeFile(file('worker'), worker('worker', 'root', { subagent_history_start_ordinal: 7 }) + copied.slice(0, cut));
  const initial = await read();
  assert.equal(initial.activeSubagents, 0);
  assert.equal(await read('worker'), null);
  await appendFile(file('worker'), copied.slice(cut) + begin('w', 4));
  const justStarted = await read('worker');
  assert.equal(justStarted.sessionRole, 'subagent');
  assert.equal(justStarted.turnCount, 1);
  assert.equal(justStarted.contextUsedTokens, null);
  await appendFile(file('worker'), response('worker', 'w', 200, 5));
  for (let i = 0; i < 3; i++) {
    const m = await read(), c = await read('worker');
    assert.deepEqual([m.sessionRole, m.turnCount, m.subagentCount, m.activeSubagents, m.totalTokens, m.contextUsedTokens],
      ['main', 1, 1, 1, 505, 505]);
    assert.deepEqual([c.sessionRole, c.turnCount, c.subagentCount, c.activeSubagents, c.totalTokens, c.contextUsedTokens],
      ['subagent', 1, 0, 0, 205, 205]);
  }
  assert.equal(store.checkpoint('codex-thread:' + adapter.nativeHomeHash + ':root').file, file('root'));
  assert.equal((await scanSessions(home, store, { replay: true })).inserted, 0);
  assert.equal(store.ledgerSummary('codex', 0).records, 2);
  assert.equal(store.ledgerSummary('codex', 0, { includeSubagents: false }).records, 1);
});

test('direct workers are deduplicated, ignore normal forks and stay independent of the parent lifecycle', async t => {
  const { file, read, advance } = await setup(t);
  await writeFile(file('root'), parent + event('task_complete', 'p', 4));
  await writeFile(file('user-fork'), session('user-fork', { parent_thread_id: 'root', forked_from_id: 'root' }) + begin('f', 5));
  await writeFile(file('review'), session('review', { parent_thread_id: 'root', thread_source: 'guardian_review',
    source: { subagent: { other: 'guardian' } } }) + begin('review', 5));
  await writeFile(file('worker'), worker('worker') + begin('w', 5));
  await writeFile(file('worker-copy'), worker('worker') + begin('w', 5));
  await writeFile(file('nested'), worker('nested', 'worker') + begin('n', 6));
  assert.deepEqual(sessionParentIds({ id: 'a', session_id: 'root', thread_source: 'subagent' }), ['root']);
  assert.deepEqual(sessionParentIds({ id: 'b', source: 'vscode', forked_from_id: 'root' }), []);
  const first = await read();
  assert.equal(first.activity, 'idle');
  assert.deepEqual([first.subagentCount, first.activeSubagents], [1, 1]);
  assert.equal((await read('worker')).subagentCount, 1);
  await appendFile(file('worker'), event('task_complete', 'w', 7));
  assert.equal((await read()).activeSubagents, 0, 'older live copy cannot revive a finished worker');
  await appendFile(file('worker'), begin('w2', 8) + event('task_complete', 'w', 9));
  assert.equal((await read()).activeSubagents, 1, 'a follow-up is independent of a delayed end for the previous turn');
  await appendFile(file('worker'), event('turn_aborted', 'w2', 10));
  assert.equal((await read()).activeSubagents, 0);
  await writeFile(file('new'), worker('new') + begin('new1', 20));
  advance(1001);
  const next = await read();
  assert.deepEqual([next.subagentCount, next.activeSubagents], [2, 1]);
  await rm(file('new'));
  advance(1001);
  assert.equal((await read()).subagentCount, 1);
});

test('explicit child boundary bills the first native legacy sample once and skips copied history', async t => {
  const { file, read, store } = await setup(t);
  const legacy = (value, sec) => row('event_msg', { type: 'token_count', info: {
    total_token_usage: { input_tokens: value }, last_token_usage: { input_tokens: value },
  } }, sec);
  await writeFile(file('worker'), worker('worker', 'root', { subagent_history_start_ordinal: 4 })
    + session('root') + event('task_started', 'p', 1) + legacy(1000, 2)
    + begin('w', 3) + legacy(80, 4) + legacy(80, 6));
  assert.equal((await read('worker')).totalTokens, 80);
  assert.equal(store.ledgerSummary('codex', 0, { includeSubagents: false }).records, 0);
  assert.equal(store.ledgerSummary('codex', 0).records, 1);
});

test('a late copy cannot rewind a worker pane, its context or its parent after reindexing', async t => {
  const { file, read, store, adapter, advance } = await setup(t);
  const key = 'codex-thread:' + adapter.nativeHomeHash + ':child';
  const prefix = worker('child') + begin('w', 2) + response('child', 'w', 200, 3)
    + row('response_item', { type: 'function_call', namespace: 'collaboration', name: 'wait_agent', call_id: 'a' }, 4);
  const newer = row('response_item', { type: 'function_call_output', call_id: 'a' }, 6)
    + response('child', 'w', 777, 7).replace('r-child', 'r-new') + event('task_complete', 'w', 8);
  await writeFile(file('root'), parent);
  await writeFile(file('child'), prefix + newer);
  assert.equal((await read('child')).contextUsedTokens, 782);
  await writeFile(file('old-copy'), prefix);
  advance(1100);
  await adapter.reindex(store);
  const check = async () => {
    const c = await read('child'), m = await read();
    assert.deepEqual([c.activity, c.waitingForAgent, c.contextUsedTokens, c.totalTokens], ['idle', false, 782, 987]);
    assert.deepEqual([m.subagentCount, m.activeSubagents, m.waitingSubagents], [1, 0, 0]);
    assert.equal(store.checkpoint(key).file, file('child'));
  };
  await check();
  await appendFile(file('old-copy'), event('item_completed', 'w', 8));
  await check();
  // A new turn can be recorded in either copy, including while only the child is open.
  await appendFile(file('old-copy'), begin('next', 10));
  assert.equal((await read('child')).activity, 'running');
  assert.equal(store.checkpoint(key).file, file('old-copy'));
  assert.equal((await read()).activeSubagents, 1);
  await rm(file('old-copy'));
  advance(1100);
  assert.equal((await read('child')).contextUsedTokens, 782);
  assert.equal((await read()).activeSubagents, 0);
});

test('old misdirected pointers recover on demand and role backfill preserves prices, tokens, scope and counts', async t => {
  const { file, store, adapter, read } = await setup(t);
  await writeFile(file('root'), parent);
  await writeFile(file('worker'), worker('worker', 'root', { subagent_history_start_ordinal: 2 })
    + session('root') + begin('w', 6) + response('worker', 'w', 250, 7) + event('task_completed', 'w', 8));
  await adapter.reindex(store);
  const scope = adapter.nativeHomeHash, key = 'codex-thread:' + scope + ':root';
  const own = store.conversationUsage('codex', scope, 'worker')[0];
  store.addUsage({ ...own, accountScopeId: 'another-home', isSubagent: false });
  const expected = store.ledgerRecords().sort((a, b) => a.accountScopeId.localeCompare(b.accountScopeId) || a.id.localeCompare(b.id));
  // Simulate the old scanner publishing a child snapshot under its inherited parent's key.
  for (const { key: cursor, data } of store.db.prepare('SELECT key,data FROM scan_checkpoints').all()) {
    const checkpoint = JSON.parse(data), s = checkpoint.state ?? checkpoint;
    s.hud.rev = 2;
    if ((s.conversation ?? s.conversationId) === 'worker') {
      s.subagent = false;
      if (checkpoint.state) s.conversation = 'root';
      else s.conversationId = 'root';
    }
    store.saveCheckpoint(cursor, checkpoint);
  }
  store.saveCheckpoint(key, store.checkpoint(sessionCheckpointKey(scope, file('worker'))));
  store.db.prepare("UPDATE usage_ledger SET data=json_set(data,'$.isSubagent',json('false')) WHERE scope=?").run(scope);
  assert.equal((await adapter.reindex(store)).bytes, 0, 'startup must not replay closed files to update the HUD');
  assert.equal(store.checkpoint(key).hud.rev, 2);
  assert.equal(store.ledgerSummary('codex', 0, { includeSubagents: false }).records, 2);
  assert.equal(store.backfillCodexSubagent(scope, 'worker'), 0, 'idempotent');
  const main = await read();
  assert.deepEqual([main.activity, main.turnCount, main.activeSubagents, main.contextUsedTokens], ['running', 1, 0, 505]);
  assert.equal(store.checkpoint(key).hud.rev, HUD_REV);
  assert.equal(store.checkpoint(key).file, file('root'));
  assert.equal((await read('worker')).sessionRole, 'subagent');
  assert.deepEqual(store.ledgerRecords().sort((a, b) => a.accountScopeId.localeCompare(b.accountScopeId) || a.id.localeCompare(b.id)), expected);
});

test('a confirmed wait_agent call is exclusive of running until its output or a terminal event', async t => {
  const { file, read, advance } = await setup(t);
  const wait = (id, sec) => row('response_item', {
    type: 'function_call', call_id: id, namespace: 'collaboration', name: 'wait_agent',
  }, sec);
  const done = (call_id, sec) => row('response_item', { type: 'function_call_output', call_id }, sec);
  const state = async () => {
    const m = await read();
    return [m.subagentCount, m.activeSubagents, m.waitingSubagents];
  };
  await writeFile(file('root'), parent + wait('parent-wait', 7));
  await writeFile(file('child'), worker('child') + begin('w', 8));
  assert.deepEqual(await state(), [1, 1, 0], 'the parent waiting does not stop a child');
  await appendFile(file('child'), wait('call-a', 10) + response('child', 'w', 250, 10)
    + event('item_completed', 'w', 11) + done('unrelated', 11));
  assert.deepEqual(await state(), [1, 0, 1]);
  await appendFile(file('child'), row('response_item', { type: 'function_call', name: 'send_message', namespace: 'collaboration', call_id: 'b' }, 12));
  assert.deepEqual(await state(), [1, 1, 0], 'a non-waiting tool is doing real work');
  await appendFile(file('child'), done('b', 13));
  assert.deepEqual(await state(), [1, 0, 1]);
  assert.equal((await read('child')).waitingForAgent, true);
  await appendFile(file('child'), done('call-a', 20));
  assert.deepEqual(await state(), [1, 1, 0]);
  assert.equal((await read('child')).waitingForAgent, false);
  await appendFile(file('child'), wait('call-c', 21) + event('turn_aborted', 'w', 22));
  assert.deepEqual(await state(), [1, 0, 0]);
  await appendFile(file('child'), begin('w2', 23));
  assert.deepEqual(await state(), [1, 1, 0]);
  await appendFile(file('child'), row('response_item', { type: 'custom_tool_call', name: 'exec', namespace: 'functions', call_id: 'long' }, 24));
  advance(11 * 60_000);
  assert.deepEqual(await state(), [1, 1, 0], 'an open tool may stay quiet for longer than an ordinary turn');
  advance(50 * 60_000);
  assert.deepEqual(await state(), [1, 0, 0], 'a stale open tool is not evidence of a live worker forever');
});

test('parent and child agree at both expiry boundaries and resume after a late tool result', async t => {
  const { file, read, advance } = await setup(t);
  await writeFile(file('root'), parent);
  await writeFile(file('child'), worker('child') + begin('w', 8) + row('response_item', {
    type: 'function_call', namespace: 'collaboration', name: 'wait_agent', call_id: 'wait',
  }, 30));
  const state = async (running, waiting) => {
    const m = await read(), c = await read('child');
    assert.equal(m.activity, 'running', 'worker timeouts do not apply to main conversations');
    assert.deepEqual([m.subagentCount, m.activeSubagents, m.waitingSubagents], [1, running, waiting]);
    assert.deepEqual([c.activity, c.waitingForAgent], [running || waiting ? 'running' : 'idle', !!waiting]);
    return [c.currentTurnDurationSec, c.detail.modelDurationSec, c.detail.toolDurationSec];
  };
  advance(60 * 60_000 - 1);
  await state(0, 1);
  advance(1);
  const paused = await state(0, 0);
  assert.equal(paused[0], 22);
  advance(60_000);
  assert.deepEqual(await state(0, 0), paused);
  await appendFile(file('child'), row('response_item', { type: 'function_call_output', call_id: 'wait' }, 3690));
  advance(10 * 60_000 - 1);
  await state(1, 0);
  advance(1);
  const stopped = await state(0, 0);
  assert.equal(stopped[0], 3682);
  advance(60_000);
  assert.deepEqual(await state(0, 0), stopped);
});
