import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StorageEngine } from '../src/storage.ts';
import { scanSessions } from '../src/adapters/codex/sessions.ts';
import { billingModelName } from '../src/adapters/model-name.ts';

test('date/provider/known aliases resolve but unknown model families stay unpriced', () => {
  for (const model of [null, 42, {}, []]) assert.equal(billingModelName(model), 'unknown');
  assert.equal(billingModelName('openai/gpt-5-20250101'), 'gpt-5');
  assert.equal(billingModelName('Claude-Sonnet-4.6-Thinking-2026-01-01'), 'claude-sonnet-4-6');
});

test('nonstring native model metadata stays unpriced and does not interrupt later sessions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omnibox-malformed-model-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'sessions'));
  for (const [id, model] of [['a', 42], ['b', 'gpt-5']]) {
    const line = (type, payload) => JSON.stringify({ timestamp: '2026-12-06T00:00:00Z', type, payload });
    await writeFile(join(root, 'sessions', id + '.jsonl'), [line('session_meta', { id }), line('turn_context', { turn_id: id, model }),
      line('token_usage_record', { response_id: id, turn_id: id, usage: { input_tokens: 100, output_tokens: 20 } }), ''].join('\n'));
  }
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  assert.equal((await scanSessions(root, db)).inserted, 2);
  assert.equal(db.ledgerSummary().unpricedRecords, 1);
  assert.equal(db.ledgerRecords().find(row => row.id === 'response:a').model, 'unknown');
});

test('Codex dated models price and parser replay updates old prices without duplicating rows', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omnibox-billing-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'sessions'));
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  const line = (type, payload) => JSON.stringify({ timestamp: '2026-12-06T00:00:00Z', type, payload });
  await writeFile(join(root, 'sessions', 'x.jsonl'), [line('session_meta', { id: 'x' }), line('turn_context', { turn_id: 't', model: 'gpt-5-20250101' }),
    line('token_usage_record', { response_id: 'one', turn_id: 't', usage: { input_tokens: 100, output_tokens: 20 } }), ''].join('\n'));
  await scanSessions(root, db);
  const row = db.ledgerRecords()[0]; assert.equal(row.estimatedUsd, .000325);
  db.db.prepare('UPDATE usage_ledger SET data=?').run(JSON.stringify({ ...row, parserHash: 'previous-parser', estimatedUsd: null }));
  await scanSessions(root, db, { replay: true });
  assert.equal(db.ledgerSummary().records, 1); assert.equal(db.ledgerRecords()[0].estimatedUsd, .000325);
});
