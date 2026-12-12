import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StorageEngine } from '../src/storage.ts';
import { CodexAdapter } from '../src/adapters/codex/index.ts';
import { LoopbackServer } from '../src/server.ts';
import { LOOPBACK_API_PATHS as P } from '../../shared/src/index.ts';

function usage(id, stamp = 100, usd = 1) {
  return { id, host: 'codex', accountScopeId: 'fixture', model: 'gpt-5', conversationId: 'demo',
    turnId: id, startedAtMs: stamp, finishedAtMs: stamp, estimatedUsd: usd, estimatedSavedUsd: 0,
    tokens: { uncachedInput: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 } };
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'gptbox-usage-'));
  await mkdir(join(home, 'sessions'));
  const store = new StorageEngine(join(home, 'state'));
  store.setPreference('refreshMode', 'manual_only');
  const adapter = new CodexAdapter(home);
  const server = new LoopbackServer(store, { adapters: [adapter] });
  t.after(async () => {
    await server.close();
    store.close();
    await rm(home, { force: true, recursive: true });
  });
  const { port, token } = await server.start();
  const call = (path, data) => fetch('http://127.0.0.1:' + port + path, {
    method: data ? 'POST' : 'GET', headers: { 'x-omnibox-access': token, 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
  return { store, call, home, adapter };
}

test('manual usage scans preserve HUD and skip message indexing and unchanged writes', async t => {
  const { store, call, home, adapter } = await fixture(t);
  const file = join(home, 'sessions', 'rollout-demo.jsonl');
  const line = (type, payload) => JSON.stringify({ type, payload, timestamp: new Date().toISOString() }) + '\n';
  const message = line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fixture text' }] });
  await writeFile(file, line('session_meta', { id: 'demo', originator: 'codex_exec', cwd: '/example-private' }) +
    line('turn_context', { turn_id: 't', model: 'gpt-5' }) + message +
    line('token_usage_record', { turn_id: 't', response_id: 'r', usage: { input_tokens: 40, output_tokens: 10 } }));
  const changes = () => store.db.prepare('SELECT total_changes() n').get().n;
  const refresh = async () => assert.equal((await call(P.LEDGER_REFRESH, { host: 'codex' })).status, 200);
  await refresh();
  assert.equal(store.ledgerSummary('codex').records, 1);
  assert.equal(store.recallCount(), 0);
  assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT data FROM scan_checkpoints').all()), /fixture text|example-private/);
  const n = changes();
  await refresh();
  assert.equal(changes(), n);
  assert.equal((await adapter.hudMetrics('demo', 'slot', store)).totalTokens, 50);
  assert.equal((await call(P.RECALL_REINDEX, {})).status, 200);
  assert.equal(store.recallCount(), 1);
  await appendFile(file, message);
  await refresh();
  assert.equal(store.recallCount(), 1);
  assert.equal(store.ledgerSummary('codex').records, 1);
});

test('late arrivals, updates and deletes invalidate snapshots, aborted transactions do not', async t => {
  const { store, call } = await fixture(t);
  store.addUsage(usage('a', 300));
  store.addUsage(usage('b', 100, null));
  const first = await (await call(P.LEDGER_EVENTS + '?limit=1')).json();
  const summary = (await (await call(P.LEDGER_SUMMARY)).json()).summary;
  assert.equal(summary.byModel[0].unpricedRecords, 1);
  const tray = (await (await call(P.LEDGER_SUMMARY + '?view=tray&limit=1')).json()).summary;
  for (const field of ['records', 'estimatedUsd', 'unpricedRecords', 'todayTotals', 'allTimeTotals',
    'dailySeries', 'hourlyToday', 'todayByModel', 'byModel', 'cacheHitRatio'])
    assert.deepEqual(tray[field], summary[field], field);
  assert.equal(tray.byModelEffort.length, 0);
  assert.equal(summary.byModelEffort.length, 1);
  assert.ok(first.ledgerRevision);
  assert.equal(summary.ledgerRevision, first.ledgerRevision);
  const next = P.LEDGER_EVENTS + '?limit=1&offset=1&snapshotAtMs=' + first.snapshotAtMs + '&ledgerRevision=' + first.ledgerRevision;
  assert.throws(() => store.transaction(() => { store.addUsage(usage('c', 400)); throw Error('abort'); }), /abort/);
  assert.equal((await (await call(next)).json()).items[0].id, 'b');
  store.addUsage(usage('c', 400));
  assert.equal((await call(next)).status, 409);
  const revision = store.ledgerRevision();
  store.setUsageEstimate('codex', 'fixture', 'a', 5, 0);
  assert.notEqual(store.ledgerRevision(), revision);
  const afterUpdate = store.ledgerRevision();
  store.db.exec('DELETE FROM usage_ledger');
  assert.notEqual(store.ledgerRevision(), afterUpdate);
});

test('stale and missing confirmations cannot change quoted fees or supersede rollback', async t => {
  const { store, call } = await fixture(t);
  store.addUsage(usage('a'));
  const rate = input => call(P.PRICING_OVERRIDE, { model: 'gpt-5', input, output: 5, cached: .1, cacheWrite: 1 });
  const preview = async () => (await call(P.PRICING_REVALUE_PREVIEW, { mode: 'force_all' })).json();
  const apply = previewId => call(P.PRICING_REVALUE_APPLY, { mode: 'force_all', confirm: true, previewId });
  await rate(3);
  const a = await preview();
  assert.equal(a.afterUsd, 3);
  await rate(7);
  assert.equal((await apply(a.previewId)).status, 409);
  assert.equal((await apply()).status, 400);
  assert.equal(store.ledgerSummary('codex').estimatedUsd, 1);
  const b = await preview();
  assert.equal((await (await apply(b.previewId)).json()).afterUsd, 7);
  assert.equal((await apply(b.previewId)).status, 409);
  assert.equal((await call(P.PRICING_REVALUE_ROLLBACK, {})).status, 200);
  assert.equal(store.ledgerSummary('codex').estimatedUsd, 1);
});

test('browse pages exclude concurrent inserts and backfills while exports and edits remain strict', async t => {
  const { store, call } = await fixture(t);
  for (let n = 1; n <= 120; n++) store.addUsage(usage(String(n), n));
  const endpoint = P.LEDGER_EVENTS + '?limit=50&view=browse';
  const first = await (await call(endpoint)).json();
  const snapshot = '&snapshotAtMs=' + first.snapshotAtMs + '&ledgerRevision=' + first.ledgerRevision;
  const page = offset => call(endpoint + snapshot + '&offset=' + offset);
  store.addUsage(usage('new', Date.now() + 5));
  store.addUsage(usage('late', 75));
  store.addUsage(usage('tie', 71));
  const second = await (await page(50)).json();
  assert.equal(second.ledgerRevision, first.ledgerRevision);
  assert.equal(second.total, 120);
  store.addUsage(usage('backfill', 1));
  const third = await (await page(100)).json();
  assert.deepEqual([...first.items, ...second.items, ...third.items].map(x => x.id),
    Array.from({length: 120}, (_, i) => String(120 - i)));
  assert.deepEqual((await (await page(0)).json()).items, first.items);
  assert.equal((await call(P.LEDGER_EVENTS + '?offset=50' + snapshot)).status, 409);
  assert.equal((await call(endpoint + '&ledgerRevision=' + first.ledgerRevision)).status, 409);
  assert.ok((await (await call(endpoint)).json()).total >= 123);
  store.setUsageEstimate('codex', 'fixture', '99', 3, 0);
  assert.equal((await page(50)).status, 409);
});

test('GPT-6.3 Astra quotes, tier thresholds and reversible unpriced-only history', async t => {
  const { store, call } = await fixture(t);
  const { estimateTokenCost } = await import('../src/adapters/codex/pricing.ts');
  const model = 'gpt-6.3-astra';
  const tokens = { uncachedInput: 100000, cacheRead: 171000, cacheWrite: 1000, output: 10000 };
  const cost = (input, tier) => estimateTokenCost(model, { ...tokens, uncachedInput: input }, 100, tier).estimatedUsd;
  assert.ok(Math.abs(cost(100000) - 1.2784) < 1e-9);
  assert.ok(Math.abs(cost(100001) - 2.356816) < 1e-9);
  assert.equal(cost(100000, 'fast'), cost(100000) * 2);
  assert.equal(cost(100001, 'priority'), cost(100001) * 2);
  assert.equal(cost(100000, 'unknown'), null);
  store.addUsage({ ...usage('a', 100, null), model, tokens });
  store.addUsage({ ...usage('b', 100, 7), model, tokens });
  store.addUsage({ ...usage('c', 100, null), model: 'codex-auto-review' });
  const mode = 'unpriced_only';
  const preview = await (await call(P.PRICING_REVALUE_PREVIEW, { mode })).json();
  assert.equal(preview.changedCount, 1);
  assert.equal(preview.unpricedCount, 1);
  assert.equal(preview.afterUsd, 8.2784);
  const apply = await call(P.PRICING_REVALUE_APPLY, { mode, confirm: true, previewId: preview.previewId });
  assert.equal(apply.status, 200);
  assert.equal(store.ledgerSummary('codex').estimatedUsd, 8.2784);
  assert.equal((await call(P.PRICING_REVALUE_ROLLBACK, {})).status, 200);
  assert.equal(store.ledgerSummary('codex').estimatedUsd, 7);
});

test('the insert history is bounded, transactional and rejects expired browse snapshots', () => {
  const store = new StorageEngine(':memory:');
  try {
    store.addUsage(usage('original'));
    const { snapshotAtMs, ledgerRevision } = store.ledgerEvents();
    const browse = () => store.ledgerEvents('codex', 0, { snapshotAtMs, ledgerRevision, freezeInserts: true });
    const insert = store.db.prepare('INSERT INTO usage_ledger VALUES(?,?,?,?)');
    store.transaction(() => {
      for (let n = 0; n < 4096; n++) insert.run('codex', 'fixture', String(n), JSON.stringify(usage(String(n))));
    });
    assert.equal(browse().total, 1);
    assert.throws(() => store.transaction(() => { store.addUsage(usage('abort')); throw Error('abort'); }), /abort/);
    assert.equal(browse().items[0].id, 'original');
    store.addUsage(usage('overflow'));
    assert.throws(browse, /账本已变化/);
    assert.equal(store.db.prepare('SELECT count(*) n FROM ledger_inserts').get().n, 4096);
  } finally { store.close(); }
});
