import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from '../src/adapters/codex/index.ts';
import { StorageEngine } from '../src/storage.ts';
import { quotaKindFromMinutes, windowKindLabel } from '../src/contracts.ts';

const epoch = 1_700_000_000_000;
const line = (type, payload, sec = 0) => JSON.stringify({ type, payload, timestamp: new Date(epoch + sec * 1000).toISOString() });
async function fixture(t, transport, fallback) {
  const home = await mkdtemp(join(tmpdir(), 'gptbox-codex-stage3-'));
  await mkdir(join(home, 'sessions'));
  await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture', account_id: 'account-a' } }));
  const store = new StorageEngine(':memory:'), adapter = new CodexAdapter(home, transport, fallback);
  t.after(async () => { await adapter.close(); store.close(); await rm(home, { recursive: true, force: true }); });
  return { home, store, adapter };
}
const gate = { read: (_scope, { readWithoutUI }) => readWithoutUI() };
const window = (used_percent, seconds, reset = epoch / 1000 + seconds / 2) => ({ used_percent, limit_window_seconds: seconds, reset_at: reset });

test('Codex caps context at the desktop window while preserving full billable tokens and partial pricing', async t => {
  const { home, store, adapter } = await fixture(t);
  const file = join(home, 'sessions/context.jsonl');
  await writeFile(file, [line('session_meta', { id: 'context' }),
    line('turn_context', { turn_id: 't', model: 'gpt-6-astra', model_context_window: 100 }),
    line('token_usage_record', { response_id: 'priced', usage: { input_tokens: 120, cached_input_tokens: 70, cache_write_input_tokens: 10, output_tokens: 20 } }, 1),
    line('response_item', { type: 'message', role: 'developer', content: [{ text: 'huge'.repeat(1000) }] }, 2), ''].join('\n'));
  const first = await adapter.hudMetrics('context', 'pane', store);
  assert.deepEqual(first.contextSegments, { sys: 0, tool: 0, msg: 0 });
  assert.equal(first.contextUsedTokens, 100);
  assert.equal(first.contextFillRatio, 1);
  assert.equal(first.totalTokens, 140);
  assert.equal(first.detail.tokens.cacheRead, 70);
  assert.equal(first.unpricedSteps, 0);
  await appendFile(file, line('token_usage_record', { response_id: 'unknown', model: 'unknown', usage: { input_tokens: 10, output_tokens: 5 } }, 3) + '\n');
  const mixed = await adapter.hudMetrics('context', 'pane', store);
  assert.equal(mixed.detail.estimatedUsd, first.detail.estimatedUsd);
  assert.equal(mixed.detail.estimatedSavedUsd, first.detail.estimatedSavedUsd);
  assert.equal(mixed.unpricedSteps, 1);
  assert.equal(mixed.contextUsedTokens, null);
  assert.deepEqual(mixed.contextSegments, { sys: 0, tool: 0, msg: 0 });
});

test('Codex speed requires explicit streaming timing and gates each sample across tool/idle gaps', async t => {
  const { home, store, adapter } = await fixture(t);
  const file = join(home, 'sessions/speed.jsonl');
  const rows = [line('session_meta', { id: 'speed' }), line('turn_context', { turn_id: 't', model: 'gpt-5' }),
    line('response_item', { type: 'function_call', name: 'wait', call_id: 'c' }, 1),
    line('response_item', { type: 'function_call_output', call_id: 'c', output: 'done' }, 100)];
  for (const [id, output, seconds] of [['missing', 100, undefined], ['short-output', 9, 1], ['short-time', 100, .099], ['boundary', 10, .1], ['slow', 100, 10]])
    rows.push(line('token_usage_record', { response_id: id, usage: { input_tokens: 1, output_tokens: output }, streaming_duration_seconds: seconds }, rows.length * 100));
  await writeFile(file, [...rows, line('event_msg', { type: 'task_complete', turn_id: 't' }, 2000), ''].join('\n'));
  const metrics = await adapter.hudMetrics('speed', 'pane', store);
  const records = new Map(store.ledgerRecords().map(r => [r.id, r]));
  for (const id of ['missing', 'short-output', 'short-time']) assert.equal(records.get('response:' + id).tokensPerSecond, null, id);
  assert.equal(records.get('response:boundary').tokensPerSecond, 100);
  assert.equal(records.get('response:slow').tokensPerSecond, 10);
  assert.equal(metrics.latestTps, 10);
  assert.ok(Math.abs(metrics.tokensPerSecond - 110 / 10.1) < 1e-10);
  await appendFile(file, line('token_usage_record', { response_id: 'later-missing', usage: { input_tokens: 1, output_tokens: 100 } }, 3000) + '\n');
  assert.equal((await adapter.hudMetrics('speed', 'pane', store)).latestTps, null);
});

test('Codex quota reads configured root URL, named additional pools, fixed monthly pace and reset credits', async t => {
  t.mock.method(Date, 'now', () => epoch);
  const calls = [];
  const { home, adapter } = await fixture(t, async url => {
    calls.push(url);
    return Response.json(url.endsWith('rate-limit-reset-credits')
      ? { available_count: 2, credits: [{ expires_at: '2030-01-01T00:00:00Z' }] }
      : { rate_limit: { primary_window: window(60, 18000), secondary_window: window(40, 604800) },
        additional_rate_limits: [null, {}, { limit_name: 'Spark', rate_limit: { primary_window: window(50, 2592000) } }] });
  });
  await writeFile(join(home, 'config.toml'), '# chatgpt_base_url = "https://ignored.test"\nchatgpt_base_url = \'https://quota.openai.com/backend-api/\' # active\n[profile]\nchatgpt_base_url = "https://wrong.test"\n');
  const q = await adapter.quota({ gate, manual: false });
  assert.deepEqual(calls, ['https://quota.openai.com/backend-api/wham/usage', 'https://quota.openai.com/backend-api/wham/rate-limit-reset-credits']);
  assert.equal(quotaKindFromMinutes(43200), 'monthly');
  assert.equal(windowKindLabel('monthly'), '每月');
  assert.deepEqual(q.windows.map(w => w.windowSeconds), [18000, 604800, 2592000]);
  assert.equal(q.windows[2].kind, 'monthly');
  assert.equal(q.windows[2].label, 'Spark · 每月');
  assert.equal(q.windows[0].pace.status, 'ahead');
  assert.equal(q.windows[1].pace.status, 'behind');
  assert.deepEqual(q.windows[2].pace, { expectedUsedFraction: .5, actualUsedFraction: .5, deltaFraction: 0, status: 'on_track' });
  assert.equal(q.resetCreditsRemaining, 2);
  assert.deepEqual(q.resetCreditsExpiresAtIso, ['2030-01-01T00:00:00.000Z']);
});

test('Codex quota suppresses early 5h pace and respects the inclusive two-percent deadband', async t => {
  t.mock.method(Date, 'now', () => epoch);
  let w = window(1, 18000, epoch / 1000 + 17900);
  const { adapter } = await fixture(t, async url => url.endsWith('/usage') ? Response.json({ rate_limit: { primary_window: w } }) : new Response('', { status: 404 }));
  let q = await adapter.quota({ gate, manual: false });
  assert.equal(q.windows[0].pace, undefined);
  assert.equal(q.resetCreditsRemaining, undefined);
  for (const [used, status] of [[48, 'on_track'], [52, 'on_track'], [47.9, 'behind'], [52.1, 'ahead']]) {
    w = window(used, 18000);
    q = await adapter.quota({ gate, manual: false });
    assert.equal(q.windows[0].pace.status, status);
  }
  assert.equal(q.source, 'wham/usage');
});

test('early weekly recovery needs two consecutive matching OAuth observations; fallback and errors break confirmation', async t => {
  let now = epoch, used = 80, mode = 'oauth';
  t.mock.method(Date, 'now', () => now);
  const { adapter } = await fixture(t, async url => {
    if (!url.endsWith('/usage')) return new Response('', { status: 404 });
    if (mode === 'error') return new Response('', { status: 500 });
    if (mode === 'fallback') return new Response('', { status: 401 });
    return Response.json({ rate_limit: { secondary_window: window(used, 604800) } });
  }, async () => ({ rateLimits: { secondary: { usedPercent: used, windowDurationMins: 10080, resetsAt: epoch / 1000 + 302400 } } }));
  const read = async () => { now += 1000; return (await adapter.quota({ gate, manual: false })).windows[0].remainingFraction; };
  const before = await read();
  used = 0;
  assert.equal(await read(), before);
  mode = 'fallback'; assert.equal(await read(), before);
  mode = 'oauth'; assert.equal(await read(), before);
  mode = 'error'; await assert.rejects(read());
  mode = 'oauth'; assert.equal(await read(), before);
  used = 80; assert.equal(await read(), before);
  used = 0; assert.equal(await read(), before);
  assert.equal(await read(), 1);
});

test('weekly reset confirmation isolates named pools and accounts and permits ordinary expiry', async t => {
  let now = epoch, mainUsed = 80, sparkUsed = 70, missing = false;
  const reset = epoch / 1000 + 100;
  t.mock.method(Date, 'now', () => now);
  const { adapter, home } = await fixture(t, async url => url.endsWith('/usage') ? Response.json({
    rate_limit: { primary_window: window(20, 18000), secondary_window: missing ? undefined : window(mainUsed, 604800, reset) },
    additional_rate_limits: [{ limit_name: 'Spark', rate_limit: { secondary_window: window(sparkUsed, 604800, reset) } }],
    rate_limit_reset_credits: { available_count: 0 },
  }) : new Response('', { status: 404 }));
  const read = () => adapter.quota({ gate, manual: false });
  const initial = await read();
  mainUsed = 0; sparkUsed = 0;
  let q = await read();
  assert.equal(q.windows[1].remainingFraction, initial.windows[1].remainingFraction);
  assert.equal(q.windows[2].remainingFraction, initial.windows[2].remainingFraction);
  missing = true; await read(); // Missing main lane breaks only that lane's candidate; Spark confirms.
  missing = false; q = await read();
  assert.equal(q.windows[1].remainingFraction, initial.windows[1].remainingFraction);
  assert.equal(q.windows[2].remainingFraction, 1);
  mainUsed = 1; q = await read(); // Changed observations must start a fresh pair.
  assert.equal(q.windows[1].remainingFraction, initial.windows[1].remainingFraction);
  q = await read(); assert.equal(q.windows[1].remainingFraction, .99);
  mainUsed = 80; await read();
  now = epoch + 101_000; mainUsed = 0;
  q = await read(); assert.equal(q.windows[1].remainingFraction, 1);
  assert.equal(q.windows[1].pace, undefined); // An expired sample has no meaningful pace.
  await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture-b', account_id: 'account-b' } }));
  now = epoch; mainUsed = 10;
  q = await read(); assert.equal(q.windows[1].remainingFraction, .9);
  assert.notEqual(q.accountScopeId, initial.accountScopeId);
});

test('legacy timing measures only its own response and milliseconds honor the 100ms boundary', async t => {
  const { home, store, adapter } = await fixture(t);
  const file = join(home, 'sessions/legacy-speed.jsonl');
  const legacy = (total, output, timing, sec) => line('event_msg', { type: 'token_count', ...timing, info: {
    total_token_usage: { input_tokens: total, output_tokens: total }, last_token_usage: { input_tokens: 10, output_tokens: output },
  } }, sec);
  await writeFile(file, [line('session_meta', { id: 'legacy-speed' }), line('turn_context', { turn_id: 't', model: 'gpt-5' }),
    legacy(10, 10, { streaming_duration_ms: 100 }, 1),
    legacy(40, 10, { streaming_duration_seconds: 1 }, 100), // Aggregate output=30, last response output=10.
    legacy(50, 10, { streaming_duration_ms: 99 }, 200), ''].join('\n'));
  await adapter.reindex(store);
  const rows = store.conversationUsage('codex', adapter.nativeHomeHash, 'legacy-speed');
  assert.deepEqual(rows.map(r => r.tokensPerSecond), [100, null, null]);
});

test('missing or commented base URLs use the default, and malformed quota values do not invent pace or credits', async t => {
  const urls = [];
  const { home, adapter } = await fixture(t, async url => {
    urls.push(url);
    return url.endsWith('/usage') ? Response.json({ rate_limit: { primary_window: {
      used_percent: '50', limit_window_seconds: -1, reset_at: 'invalid',
    } }, rate_limit_reset_credits: { available_count: -1 } }) : Response.json({ available_count: '2' });
  });
  for (const config of [null, '# chatgpt_base_url = "https://ignored.example"\n[profile]\nchatgpt_base_url = "https://nested.example"']) {
    if (config != null) await writeFile(join(home, 'config.toml'), config);
    const q = await adapter.quota({ gate, manual: false });
    assert.equal(q.windows[0].remainingFraction, null);
    assert.equal(q.windows[0].windowSeconds, null);
    assert.equal(q.windows[0].pace, undefined);
    assert.equal(q.resetCreditsRemaining, undefined);
  }
  assert.ok(urls.every(url => url.startsWith('https://chatgpt.com/backend-api/wham/')));
});
