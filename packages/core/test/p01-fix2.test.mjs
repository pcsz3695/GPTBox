import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Failure } from '../src/contracts.ts';
import { CredentialGate } from '../src/policy.ts';
import { StorageEngine, LEDGER_SCHEMA_VERSION, ledgerParserHash } from '../src/storage.ts';

const jwt = (claims) => 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.sig';
const usage = (id, extra = {}) => ({
  id, host: 'codex', accountScopeId: 'scope', conversationId: 'c', turnId: String(id), model: 'gpt-5',
  startedAtMs: 10, finishedAtMs: 20, tokens: { uncachedInput: 1, cacheRead: 0, cacheWrite: 0, output: 2 },
  estimatedUsd: 1, estimatedSavedUsd: 0, tokensPerSecond: null, ...extra,
});
const recall = (text) => ({
  host: 'codex', nativeHomeHash: 'home', conversationId: 'c', conversationTitle: 'title', turnId: 't',
  itemId: 'i', itemKind: 'assistant', projection: 'text/v1', timestampMs: 1, text,
});

test('price locks survive a no-op ledger reset and leave with the scope when the parser changes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'omnibox-p01-locks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hash = ledgerParserHash('codex');
  const scope = 'acct';
  let store = new StorageEngine(dir);
  t.after(() => { try { store.close(); } catch { /* The restarted handle is closed once. */ } });
  store.addUsage(usage('row-1', { accountScopeId: scope, schemaVersion: LEDGER_SCHEMA_VERSION, parserHash: hash, estimatedUsd: 4 }));
  store.writeRateLock({ host: 'codex', scope, id: 'row-1', unitPrice: 'frozen', usd: 4, savedUsd: 1, fingerprint: 'keep' });
  store.insertRevalueSnapshot({ id: 'match', mode: 'apply', beforeUsd: 1, afterUsd: 4, changedCount: 1, createdAtMs: 2, payload: JSON.stringify({ rows: [{ host: 'codex', scope, id: 'row-1' }] }) });
  store.insertRevalueSnapshot({ id: 'other', mode: 'apply', beforeUsd: 1, afterUsd: 2, changedCount: 1, createdAtMs: 1, payload: JSON.stringify({ rows: [{ host: 'codex', scope: 'elsewhere', id: 'row-1' }] }) });
  store.insertRevalueSnapshot({ id: 'broken', mode: 'apply', beforeUsd: 0, afterUsd: 0, changedCount: 0, createdAtMs: 0, payload: 'not-json' });
  assert.equal(store.resetHostLedger('codex', scope, hash), 0);
  assert.equal(store.getRateLock('codex', scope, 'row-1')?.usd, 4);
  assert.equal(store.latestRevalueSnapshot()?.id, 'match');
  store.close();

  store = new StorageEngine(dir);
  assert.equal(store.getRateLock('codex', scope, 'row-1')?.usd, 4);
  assert.equal(store.latestRevalueSnapshot()?.id, 'match');
  assert.equal(store.resetHostLedger('codex', scope, 'parser-changed'), 1);
  assert.equal(store.getRateLock('codex', scope, 'row-1'), null);
  const phases = store.db.prepare("SELECT id, phase FROM usage_revalue_snapshots ORDER BY id").all()
    .map((row) => ({ id: row.id, phase: row.phase }));
  assert.deepEqual(phases, [
    { id: 'broken', phase: 'applied' },
    { id: 'match', phase: 'superseded' },
    { id: 'other', phase: 'applied' },
  ]);
  assert.equal(store.latestRevalueSnapshot()?.id, 'other');
});

test('promoting a legacy charge does not replace a response row that is already stored', (t) => {
  const db = new StorageEngine(':memory:');
  t.after(() => db.close());
  const scope = 'scope-mig';
  assert.equal(db.addUsage(usage('legacy:turn', { accountScopeId: scope, estimatedUsd: 1 }), 'sig'), 1);
  assert.equal(db.addUsage(usage('response:turn', { accountScopeId: scope, estimatedUsd: 9, model: 'gpt-5' })), 1);
  const promoted = db.addUsage(usage('response:turn', { accountScopeId: scope, estimatedUsd: 3, model: 'other-model' }), 'sig');
  assert.equal(promoted, 1);
  const rows = db.usageRows();
  assert.deepEqual(rows.map((row) => row.id), ['response:turn']);
  assert.equal(rows[0].record.estimatedUsd, 9);
  assert.equal(rows[0].record.model, 'gpt-5');
  assert.equal(db.getRateLock('codex', scope, 'legacy:turn'), null);
  assert.equal(db.getRateLock('codex', scope, 'response:turn')?.usd, 9);
  assert.equal(db.db.prepare('SELECT id FROM usage_identities WHERE signature=?').get('sig').id, 'response:turn');

  const renamed = new StorageEngine(':memory:');
  t.after(() => renamed.close());
  assert.equal(renamed.addUsage(usage('legacy:late', { estimatedUsd: 2 }), 'late'), 1);
  assert.equal(renamed.addUsage(usage('response:late', { estimatedUsd: 8 }), 'late'), 0);
  assert.deepEqual(renamed.usageRows().map((row) => row.id), ['response:late']);
  assert.equal(renamed.usageRows()[0].record.estimatedUsd, 8);
  assert.equal(renamed.getRateLock('codex', 'scope', 'legacy:late'), null);
  assert.equal(renamed.getRateLock('codex', 'scope', 'response:late')?.usd, 8);
});

test('only an explicit cancellation starts the six-hour credential cooldown', async () => {
  const cool = { until: 0 };
  const persisted = { get: () => cool.until, set: (_scope, until) => { cool.until = until; } };
  const gate = new CredentialGate(() => 1_000, persisted);
  let calls = 0;
  const options = (promptOnce) => ({ manual: true, readWithoutUI: async () => null, promptOnce });
  await assert.rejects(gate.read('scope', options(async () => { calls++; throw new Error('boom'); })), (error) => error instanceof Error && error.message === 'boom');
  await assert.rejects(gate.read('scope', options(async () => { calls++; throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }); })), (error) => error.code === 'ETIMEDOUT');
  assert.equal(calls, 2);
  assert.equal(cool.until, 0);
  assert.equal(await gate.read('scope', options(async () => { calls++; return 'granted'; })), 'granted');
  assert.equal(calls, 3);

  for (const mark of [{ code: 'user_cancelled' }, { name: 'UserCancel' }, { userCancelled: true }]) {
    cool.until = 0;
    const declined = new CredentialGate(() => 1_000, persisted);
    let prompted = 0;
    await assert.rejects(declined.read('scope', options(async () => { prompted++; throw Object.assign(new Error('cancel'), mark); })), (error) => error instanceof Failure && /六小时/.test(error.message));
    assert.equal(prompted, 1);
    assert.ok(cool.until > 1_000);
    await assert.rejects(declined.read('scope', options(async () => { prompted++; return 'granted'; })));
    assert.equal(prompted, 1);
  }

  cool.until = 0;
  const broken = new CredentialGate(() => 1_000, persisted);
  await assert.rejects(broken.read('scope', options(async () => { throw new Failure('unavailable', '本次刷新已请求过授权'); })), (error) => error instanceof Failure && error.code === 'unavailable' && error.message === '本次刷新已请求过授权');
  assert.equal(cool.until, 0);
  await assert.rejects(broken.read('scope', { manual: true, readWithoutUI: async () => { throw new Error('disk'); }, promptOnce: async () => 'granted' }), (error) => error.message === 'disk');
  assert.equal(cool.until, 0);
});

test('an unusable recall index drops its triggers so history writes still succeed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'omnibox-p01-fts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let store = new StorageEngine(dir);
  store.close();
  const sqlite = new DatabaseSync(join(dir, 'omnibox.sqlite'));
  sqlite.exec("DROP TABLE recall_fts; CREATE TABLE recall_fts(body TEXT CHECK(length(body)<0))");
  sqlite.close();
  store = new StorageEngine(dir);
  t.after(() => store.close());
  assert.equal(Number(store.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name LIKE 'recall_fts_%'").get().n), 0);
  store.putRecall(recall('recall probe text'));
  assert.equal(store.recallCount(), 1);
  assert.equal(store.search('recall probe').length, 1);
});
