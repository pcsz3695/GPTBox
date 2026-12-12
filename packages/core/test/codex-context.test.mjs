import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from '../src/adapters/codex/index.ts';
import { StorageEngine } from '../src/storage.ts';

const row = (type, payload) => ({ type, payload });
const start = (turn_id, model_context_window) => row('event_msg', { type: 'task_started', turn_id, model_context_window });
const turn = (turn_id, model) => row('turn_context', { turn_id, model });
const response = (response_id, usage, thread_token_usage) => row('token_usage_record', { response_id, usage, thread_token_usage });
const count = (last_token_usage, model_context_window, total_token_usage) =>
  row('event_msg', { type: 'token_count', info: { last_token_usage, model_context_window, total_token_usage } });

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'gptbox-context-'));
  await mkdir(join(home, 'sessions'));
  const file = join(home, 'sessions/ctx.jsonl');
  const db = new StorageEngine(':memory:'), adapter = new CodexAdapter(home);
  t.after(async () => { await adapter.close(); db.close(); await rm(home, { recursive: true, force: true }); });
  let time = 1_700_000_000_000;
  await appendFile(file, JSON.stringify(row('session_meta', { id: 'ctx' })) + '\n');
  return async (...events) => {
    if (events.length) await appendFile(file, events.map(event =>
      JSON.stringify({ ...event, timestamp: new Date(time += 100).toISOString() }) + '\n').join(''));
    return adapter.hudMetrics('ctx', 'slot', db);
  };
}

test('the desktop window precedes the model and counts the last response, including its output exactly once', async t => {
  const read = await fixture(t);
  const last = { input_tokens: 800, cached_input_tokens: 640, output_tokens: 60, reasoning_output_tokens: 30, total_tokens: 860 };
  const totals = { input_tokens: 8400, output_tokens: 700, total_tokens: 9100 };
  const first = await read(start('a', 2000), turn('a', 'gpt-5'), response('r1', last, totals));
  assert.equal(first.contextUsedTokens, 860);
  assert.equal(first.contextLimitTokens, 2000);
  assert.equal(first.contextFillRatio, .43);
  assert.deepEqual(first.contextSegments, { sys: 640, tool: 160, msg: 60 });
  assert.equal(first.lastStepCacheHitRatio, .8);
  const paired = await read(count(last, 2000, totals), count(undefined, 2000));
  assert.equal(paired.contextUsedTokens, 860);
  assert.equal(paired.totalTokens, 860);
  assert.equal(paired.peakContextTokens, 860);
  const switched = await read(start('b', 4000), turn('b', 'gpt-6-astra'), response('r2', { input_tokens: 300, output_tokens: 12 }));
  assert.equal(switched.contextLimitTokens, 4000);
  assert.equal(switched.contextUsedTokens, 312);
  assert.equal(switched.contextFillRatio, .078);
  assert.equal(switched.totalTokens, 1172);
  assert.deepEqual(switched.modelStages.map(stage => stage.turns), [1, 1]);
});

test('compaction invalidates a replayed old sample but accepts a total-only update with unchanged billing counters', async t => {
  const read = await fixture(t);
  const prior = { input_tokens: 190000, cached_input_tokens: 180000, output_tokens: 500, total_tokens: 190500 };
  const totals = { input_tokens: 990000, output_tokens: 10000, total_tokens: 1000000 };
  const first = await read(start('a', 258400), turn('a', 'gpt-5'), response('r1', prior, totals), count(prior, 258400, totals));
  const waiting = await read(row('compacted', {}), row('event_msg', { type: 'context_compacted' }),
    turn('a', 'gpt-5'), count(prior, 258400, totals));
  assert.equal(waiting.contextUsedTokens, null);
  assert.equal(waiting.contextFillRatio, null);
  assert.equal(waiting.compactionCount, 1);
  const compacted = await read(count({ input_tokens: 0, output_tokens: 0, total_tokens: 34958 }, 258400, totals));
  assert.equal(compacted.contextUsedTokens, 34958);
  assert.equal(compacted.contextFillRatio, 34958 / 258400);
  assert.equal(compacted.peakContextTokens, 190500);
  assert.equal(compacted.activeModelPeakContextTokens, 190500);
  assert.equal(compacted.activeModelCompactionCount, 1);
  assert.equal(compacted.lastStepCacheHitRatio, null);
  assert.deepEqual(compacted.contextSegments, { sys: 0, tool: 0, msg: 0 });
  assert.equal(compacted.totalTokens, first.totalTokens);
  const next = await read(response('r2', { input_tokens: 25924, output_tokens: 61, total_tokens: 25985 }));
  assert.equal(next.contextUsedTokens, 25985);
  assert.equal(next.totalTokens, first.totalTokens + 25985);
  assert.equal(next.modelStages.length, 1);
  assert.equal(next.modelStages[0].isActive, true);
  assert.equal(next.modelStages[0].compactions, 1);
  assert.equal(next.modelStages[0].peakRatio, 190500 / 258400);
});

test('switching back to the same normalized model retains its peak and compactions without restoring its last usage', async t => {
  const read = await fixture(t);
  await read(start('a', 1000), turn('a', 'gpt-6-astra'), count({ total_tokens: 710 }, 1000),
    row('compacted', {}), count({ total_tokens: 110 }, 1000));
  const other = await read(start('b', 2000), turn('b', 'gpt-5'), count({ total_tokens: 900 }, 2000));
  assert.equal(other.modelStages[0].compactions, 1);
  assert.equal(other.modelStages[1].compactions, 0);
  assert.equal(other.activeModelCompactionCount, 0);
  const pending = await read(start('c', 1000), turn('c', 'openai/gpt-6-astra-high-2026-10-01'));
  assert.equal(pending.contextUsedTokens, null);
  assert.equal(pending.contextFillRatio, null);
  const back = await read(count({ total_tokens: 0 }, 1000));
  assert.equal(back.contextUsedTokens, 0);
  assert.equal(back.contextFillRatio, 0);
  assert.equal(back.compactionCount, 1);
  assert.equal(back.peakContextTokens, 900);
  assert.equal(back.activeModelPeakContextTokens, 710);
  assert.equal(back.activeModelCompactionCount, 1);
  assert.deepEqual(back.modelStages.map(stage => [stage.turns, stage.compactions, stage.peakRatio, stage.isActive]),
    [[1, 0, .45, false], [2, 1, .71, true]]);
});

test('a compaction belongs to the last model with usage even if a new turn has announced a different model', async t => {
  const read = await fixture(t);
  await read(start('a', 1000), turn('a', 'gpt-5'), count({ total_tokens: 800 }, 1000));
  const next = await read(start('b', 2000), turn('b', 'gpt-6-astra'), row('compacted', {}), count({ total_tokens: 100 }, 2000));
  assert.deepEqual(next.modelStages.map(stage => [stage.compactions, stage.isActive]), [[1, false], [0, true]]);
  assert.equal(next.compactionCount, 1);
  assert.equal(next.contextUsedTokens, 100);
});

test('stage peak preserves the window of the peak fraction and invalid telemetry cannot fabricate a breakdown', async t => {
  const read = await fixture(t);
  await read(start('a', 1000), turn('a', 'gpt-5'), count({ input_tokens: 650, output_tokens: 50 }, 1000));
  const explicit = await read(count({ input_tokens: 1200, output_tokens: 150, total_tokens: 1300 }, 2000));
  assert.equal(explicit.contextUsedTokens, 1300);
  assert.equal(explicit.peakContextTokens, 1300);
  assert.equal(explicit.activeModelPeakContextTokens, 1300);
  assert.deepEqual(explicit.contextSegments, { sys: 0, tool: 0, msg: 0 });
  assert.equal(explicit.lastStepCacheHitRatio, null);
  const invalid = await read(count({ total_tokens: -10, input_tokens: 1 }, 2000));
  assert.equal(invalid.contextFillRatio, null);
  assert.equal(invalid.contextUsedTokens, null);
  assert.equal(invalid.contextLimitTokens, null);
  const moved = await read(start('b', 4000), turn('b', 'gpt-6-astra'), count({ total_tokens: 200 }, 4000));
  assert.equal(moved.modelStages[0].peakRatio, .7);
  assert.equal(moved.contextFillRatio, .05);
});

test('a cross-turn refresh does not advance steps, measure first token or restore the old model window', async t => {
  const read = await fixture(t);
  const sample = { input_tokens: 800, cached_input_tokens: 700, output_tokens: 20, total_tokens: 820 };
  const old = count(sample, 1000, sample);
  const first = await read(start('a', 1000), turn('a', 'gpt-5'), old);
  const refresh = await read(old, row('event_msg', { type: 'task_complete', turn_id: 'a' }));
  assert.equal(refresh.stepCount, first.stepCount);
  assert.equal(refresh.totalTokens, 820);
  const changed = await read(start('b', 2000), turn('b', 'gpt-6-astra'), old);
  assert.equal(changed.contextUsedTokens, null);
  assert.equal(changed.activeModelPeakContextTokens, null);
  assert.equal(changed.stepCount, first.stepCount);
  assert.equal(changed.detail.ttftSec, first.detail.ttftSec);
  const fresh = await read(response('fresh', { input_tokens: 300, output_tokens: 12, total_tokens: 312 }));
  assert.equal(fresh.contextUsedTokens, 312);
  assert.equal(fresh.contextLimitTokens, 2000);
  assert.equal(fresh.activeModelPeakContextTokens, 312);
  assert.equal(fresh.latestTtftSec, .3);
  assert.equal(fresh.stepCount, first.stepCount + 1);
  assert.equal(fresh.totalTokens, 1132);
});

test('capacity refreshes recompute the fraction, while new responses and changed totals retain their own steps', async t => {
  const read = await fixture(t);
  const sample = { input_tokens: 200, output_tokens: 50, total_tokens: 250 };
  const twice = { input_tokens: 400, output_tokens: 100, total_tokens: 500 };
  const first = await read(start('a', 1000), turn('a', 'gpt-5'), count(sample, 1000, sample));
  const refreshed = await read(count(sample, 2000, sample));
  assert.equal(refreshed.contextFillRatio, .125);
  assert.equal(refreshed.stepCount, first.stepCount);
  assert.equal(refreshed.totalTokens, 250);
  const genuine = await read(count(sample, 2000, twice));
  assert.equal(genuine.stepCount, first.stepCount + 1);
  assert.equal(genuine.totalTokens, 500);
  const later = await read(row('compacted', {}), response('different', sample), count(sample, 2000, twice));
  assert.equal(later.contextUsedTokens, 250);
  assert.equal(later.stepCount, genuine.stepCount + 2);
  assert.equal(later.totalTokens, 750);
  const partial = await read(count(sample, 2000), count(sample, 2000));
  assert.equal(partial.stepCount, later.stepCount + 2);
});

test('the peak includes a real compaction response even without a matching token_count', async t => {
  const read = await fixture(t);
  const a = { input_tokens: 220000, output_tokens: 100, total_tokens: 220100 };
  const summary = { input_tokens: 220200, output_tokens: 4800, total_tokens: 225000 };
  const after = await read(start('a', 258400), turn('a', 'gpt-6-astra'), response('first', a, a), count(a, 258400, a),
    response('shorten', summary), row('compacted', { compaction_response_id: 'shorten' }), turn('a', 'gpt-6-astra'),
    count({ input_tokens: 0, output_tokens: 0, total_tokens: 31600 }, 258400, a));
  assert.equal(after.contextUsedTokens, 31600);
  assert.equal(after.peakContextTokens, 225000);
  assert.equal(after.activeModelPeakContextTokens, 225000);
  assert.equal(after.compactionCount, 1);
  assert.equal(after.totalTokens, 445100);
});
