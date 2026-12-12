import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from '../src/adapters/codex/index.ts';
import { HUD_REV, scanSessions, sessionCheckpointKey } from '../src/adapters/codex/sessions.ts';
import { StorageEngine } from '../src/storage.ts';

const epoch = 1_700_000_000_000;
const row = (type, payload) => ({ type, payload });
const start = turn_id => row('event_msg', { type: 'task_started', turn_id, model_context_window: 258400 });
const message = (id, tokens, start, duration, extra = {}) => row('event_msg', {
  type: 'item_completed', thread_id: 'main', turn_id: 't1',
  item: { type: 'AgentMessage', id, phase: 'commentary', content: ['not-for-storage'] },
  content_token_count: tokens, started_at_ms: epoch + start, completed_at_ms: epoch + start + duration, ...extra,
});
const usage = output => ({ input_tokens: 1000, cached_input_tokens: 300, output_tokens: output,
  reasoning_output_tokens: 5, total_tokens: 1000 + output });
const response = (id, output, extra = {}) => row('token_usage_record', {
  thread_id: 'main', turn_id: 't1', response_id: id, model: 'gpt-6-astra', usage: usage(output), ...extra,
});
const nativeCount = output => row('event_msg', { type: 'token_count', info: {
  last_token_usage: usage(output), total_token_usage: usage(output), model_context_window: 258400,
} });

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'gptbox-speed-'));
  await mkdir(join(home, 'sessions'));
  const file = join(home, 'sessions/main.jsonl');
  const store = new StorageEngine(':memory:'), adapter = new CodexAdapter(home);
  t.after(async () => { await adapter.close(); store.close(); await rm(home, { recursive: true, force: true }); });
  let seq = -1;
  const encode = event => JSON.stringify({ ...event, timestamp: new Date(epoch + (++seq) * 1000).toISOString() }) + '\n';
  const add = (...events) => appendFile(file, events.map(encode).join(''));
  const read = () => adapter.hudMetrics('main', 'pane', store);
  const hud = () => store.checkpoint(sessionCheckpointKey(adapter.nativeHomeHash, file)).hud;
  const rows = (thread = 'main') => store.conversationUsage('codex', adapter.nativeHomeHash, thread);
  await add(row('session_meta', { id: 'main' }), start('t1'), row('turn_context', { turn_id: 't1', model: 'gpt-6-astra' }));
  return { home, file, store, adapter, encode, add, read, hud, rows };
}

test('message timing is available before usage and measures only matched text across tool waits', async t => {
  const { add, read, hud, rows } = await fixture(t);
  await add(message('m1', 60, 3000, 1500));
  const first = await read();
  assert.equal(first.speedSource, 'message');
  assert.equal(first.tokensPerSecond, 40);
  assert.equal(first.totalTokens, 0);
  await add(message('m2', 40, 5000, 500), row('response_item', { type: 'custom_tool_call', call_id: 'tool' }),
    response('one', 250), row('response_item', { type: 'custom_tool_call_output', call_id: 'tool' }),
    nativeCount(250), response('two', 420));
  const live = await read();
  assert.deepEqual([live.tokensPerSecond, live.latestTps, live.totalTokens], [50, 80, 2670]);
  assert.deepEqual([hud().textOutputTokens, hud().textDurationMs, hud().latestTextTps], [100, 2000, 80]);
  assert.deepEqual(rows().map(r => [r.tokens.output, r.tokensPerSecond, r.speedOutputTokens]),
    [[250, 50, 100], [420, null, undefined]]);
  await add(row('event_msg', { type: 'task_complete', turn_id: 't1', duration_ms: 9000, time_to_first_token_ms: 800 }));
  assert.equal((await read()).tokensPerSecond, 50);
  assert.equal((await read()).latestTtftSec, .8);
});

test('split writes and replayed item ids or intervals cannot duplicate timing or billable output', async t => {
  const { home, file, store, encode, add, read, hud, rows } = await fixture(t);
  const split = encode(message('one', 30, 3000, 500));
  await appendFile(file, split.slice(0, -3));
  assert.equal((await read()).tokensPerSecond, null);
  await appendFile(file, split.slice(-3));
  assert.equal((await read()).tokensPerSecond, 60);
  await add(message('one', 30, 4000, 500), message('overlap', 45, 3200, 500), response('match', 90));
  await read();
  await add(message('one', 30, 6000, 500), response('other', 100));
  await scanSessions(home, store, { recall: false });
  assert.equal(hud().rev, HUD_REV);
  assert.deepEqual([hud().textOutputTokens, hud().textDurationMs], [30, 500]);
  assert.deepEqual(rows().map(r => r.speedOutputTokens), [30, undefined]);
  const replay = await scanSessions(home, store, { recall: false, replay: true });
  assert.equal(replay.inserted, 0);
  assert.equal(hud().textOutputTokens, 30);
  assert.equal(rows().length, 2);
  assert.ok(!JSON.stringify(hud()).includes('not-for-storage'));
});

test('invalid, foreign or non-text intervals never create speed and exact thresholds are inclusive', async t => {
  const { add, read, hud, rows } = await fixture(t);
  await add(message('short', 9, 2000, 1000), message('fast', 20, 4000, 99), message('backwards', 50, 5000, -5),
    message('zero', 50, 5100, 0), message('missing', undefined, 5200, 200), message('fraction', 10.1, 5400, 300),
    message('string', '50', 6100, 200), message('bad-start', 40, 6400, 300, { started_at_ms: null }),
    message('other', 50, 7200, 500, { item: { type: 'Reasoning', id: 'other' } }),
    message('turn', 60, 8000, 500, { turn_id: 'other' }), message('thread', 60, 8500, 500, { thread_id: 'other' }),
    response('blank', 200));
  assert.equal((await read()).tokensPerSecond, null);
  assert.deepEqual([hud().textOutputTokens, hud().textDurationMs, hud().latestTextTps], [0, 0, null]);
  await add(message('threshold', 10, 15000, 100), response('match', 35));
  const m = await read();
  assert.equal(m.tokensPerSecond, 100);
  assert.deepEqual(rows().map(r => r.speedOutputTokens), [undefined, 10]);
});

test('only a matching modern response consumes pending text, and mismatched output is never reassigned', async t => {
  const { add, read, rows } = await fixture(t);
  await add(message('m1', 60, 3000, 1000), response('foreign', 200, { thread_id: 'another' }),
    response('foreign-turn', 100, { turn_id: 'other' }), response('good', 130),
    message('m2', 70, 8000, 1000), response('too-small', 69), response('late', 200),
    message('m3', 80, 11000, 1000), response('unnamed', 120, { thread_id: undefined }), response('unused', 200));
  await read();
  assert.deepEqual(rows('another').map(r => r.speedOutputTokens), [undefined]);
  assert.deepEqual(rows().filter(r => r.speedOutputTokens != null).map(r => [r.id, r.speedOutputTokens]), [['response:good', 60]]);
});

test('native response streaming duration takes precedence and cannot leak pending text to the next request', async t => {
  const { add, read, rows } = await fixture(t);
  await add(message('m', 40, 3000, 1000), response('native', 300, { streaming_duration_ms: 3000 }));
  const m = await read();
  assert.equal(m.speedSource, 'stream');
  assert.equal(m.tokensPerSecond, 100);
  assert.equal(m.latestTps, 100);
  await add(response('other', 50));
  await read();
  assert.deepEqual(rows().map(r => [r.tokensPerSecond, r.speedOutputTokens]), [[100, undefined], [null, undefined]]);
});

test('pending text cannot cross a legacy count, compaction, completion, abort or turn boundary', async t => {
  const { add, read, rows, hud } = await fixture(t);
  await add(message('m1', 40, 3000, 1000), nativeCount(50), response('after-count', 90),
    message('m2', 30, 7000, 500), row('compacted', {}), response('after-compaction', 50),
    message('m3', 60, 10000, 1000), row('event_msg', { type: 'turn_aborted', turn_id: 't1' }), response('late', 80));
  await read();
  assert.deepEqual([hud().textOutputTokens, hud().textDurationMs], [130, 2500]);
  await add(start('t2'), message('m4', 60, 14000, 1000, { turn_id: 't2' }), start('t3'),
    response('new', 250, { turn_id: 't3' }));
  assert.equal((await read()).tokensPerSecond, null);
  assert.equal(hud().latestTextTps, null);
  await add(message('m5', 50, 19000, 1000, { turn_id: 't3' }),
    row('event_msg', { type: 'task_complete', turn_id: 't3' }), response('late-complete', 80, { turn_id: 't3' }));
  assert.equal((await read()).tokensPerSecond, 50);
  assert.ok(rows().every(r => r.speedOutputTokens == null));
});

test('a rate-limit refresh between a message and its response leaves the pending interval intact', async t => {
  const { add, read, rows } = await fixture(t);
  await add(response('first', 120), nativeCount(120), message('m', 74, 4500, 2000), nativeCount(120));
  assert.equal((await read()).tokensPerSecond, 37);
  await add(response('second', 175), nativeCount(175));
  await read();
  assert.deepEqual(rows().map(r => [r.tokensPerSecond, r.speedOutputTokens]), [[null, undefined], [37, 74]]);
});

test('a closed v3 checkpoint is replayed once and only missing speed fields are filled', async t => {
  const { add, home, store, hud, rows } = await fixture(t);
  await add(message('m', 80, 3000, 2000), response('r', 300), row('event_msg', { type: 'task_complete', turn_id: 't1' }));
  await scanSessions(home, store, { recall: false });
  const original = rows()[0];
  for (const { key, data } of store.db.prepare('SELECT key,data FROM scan_checkpoints').all()) {
    const cp = JSON.parse(data);
    const snapshot = (cp.state ?? cp).hud;
    snapshot.rev = 3;
    delete snapshot.textOutputTokens;
    delete snapshot.textDurationMs;
    delete snapshot.latestTextTps;
    store.saveCheckpoint(key, cp);
  }
  store.db.exec("UPDATE usage_ledger SET data=json_remove(json_set(data,'$.tokensPerSecond',null),'$.speedOutputTokens')");
  assert.equal(rows()[0].tokensPerSecond, null);
  const again = await scanSessions(home, store, { recall: false });
  assert.ok(again.bytes > 0);
  assert.equal(again.inserted, 0);
  assert.equal(hud().rev, HUD_REV);
  assert.equal(hud().textOutputTokens, 80);
  assert.equal(hud().textDurationMs, 2000);
  assert.equal(hud().latestTextTps, 40);
  assert.deepEqual(rows(), [original]);
  assert.equal((await scanSessions(home, store, { recall: false })).bytes, 0);
});

test('closed v2 sessions backfill matching text speed once without rebilling', async t => {
  const { add, store, adapter, rows, hud } = await fixture(t);
  await add(message('m1', 60, 3000, 1500), response('response-1', 90), row('event_msg', { type: 'task_completed', turn_id: 't1' }));
  await adapter.reindex(store);
  const expected = rows();
  assert.equal(expected[0].tokensPerSecond, 40);
  for (const { key, data } of store.db.prepare('SELECT key,data FROM scan_checkpoints').all()) {
    const cp = JSON.parse(data);
    (cp.state ?? cp).hud.rev = 2;
    store.saveCheckpoint(key, cp);
  }
  store.db.exec("UPDATE usage_ledger SET data=json_remove(json_set(data,'$.tokensPerSecond',null),'$.speedOutputTokens')");
  const report = await adapter.reindex(store);
  assert.ok(report.bytes > 0);
  assert.equal(report.inserted, 0);
  assert.equal(hud().rev, HUD_REV);
  assert.deepEqual(rows(), expected);
  assert.equal((await adapter.reindex(store)).bytes, 0);
});
