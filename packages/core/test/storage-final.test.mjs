import test from 'node:test';
import assert from 'node:assert/strict';
import { StorageEngine, LEDGER_SCHEMA_VERSION } from '../src/storage.ts';
import { LogRedactor } from '../src/policy.ts';
import { mkdtemp, mkdir, chmod, stat, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scanSessions } from '../src/adapters/codex/sessions.ts';
import { homeHash } from '../src/contracts.ts';

const usage = (id, extra = {}) => ({ id: String(id), host: 'codex', accountScopeId: 'scope', conversationId: 'conversation',
  turnId: String(id), model: 'gpt-5', effort: 'high', startedAtMs: 10, finishedAtMs: 20, isSubagent: false,
  tokens: { uncachedInput: 10, cacheRead: 4, cacheWrite: 2, output: 50, reasoningOutput: 3 },
  estimatedUsd: .25, estimatedSavedUsd: .1, tokensPerSecond: 10, ...extra });
const item = (text, extra = {}) => ({ host: 'codex', nativeHomeHash: 'home', conversationId: 'c', conversationTitle: 'title',
  turnId: 't', itemId: 'i', itemKind: 'assistant', projection: 'text/v1', timestampMs: 1, text, ...extra });

test('ledger totals and model/effort groups cover the full table with identical record filters', t => {
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  db.transaction(() => { for (let i = 0; i < 2201; i++) db.addUsage(usage(i)); });
  db.addUsage(usage('unpriced', { model: 'unknown', effort: '', estimatedUsd: null, estimatedSavedUsd: null, tokensPerSecond: 0 }));
  db.addUsage(usage('child', { isSubagent: true, tokensPerSecond: 30 }));
  db.addUsage(usage('host', { host: 'antigravity', tokensPerSecond: 50 }));
  const total = db.ledgerSummary();
  assert.equal(total.records, 2204); assert.equal(total.reasoningOutput, 2204 * 3);
  assert.equal(total.medianTps, 10); assert.equal(total.peakTps, 50);
  assert.equal(total.byModelEffort.length, 3);
  const main = total.byModelEffort.find(x => x.host === 'codex' && x.model === 'gpt-5');
  assert.equal(main.turns, 2202); assert.equal(main.cacheRead, 2202 * 4); assert.equal(main.cacheWrite, 2202 * 2);
  assert.ok(Math.abs(main.estimatedSavedUsd - 220.2) < 1e-8);
  assert.ok(Math.abs(main.avgTps - (2201 * 10 + 30) / 2202) < 1e-10);
  const options = { model: 'gpt-5', effort: 'high', includeSubagents: false };
  const filtered = db.ledgerSummary('codex', 0, options);
  assert.equal(filtered.records, 2201); assert.equal(filtered.unpricedRecords, 0);
  assert.equal(filtered.reasoningOutput, 6603); assert.equal(filtered.peakTps, 10);
  assert.equal(db.ledgerRecords('codex', 0, 3000, 0, options).length, filtered.records);
  const unknown = db.ledgerSummary(null, 0, { effort: 'unspecified' });
  assert.equal(unknown.records, 1); assert.equal(unknown.estimatedUsd, null); assert.equal(unknown.unpricedRecords, 1);
  assert.equal(unknown.medianTps, null); assert.equal(unknown.peakTps, null);
  assert.equal(db.ledgerSummary(null, 100).records, 0);
});

test('speed median uses positive samples and averages the two middle rows', t => {
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  for (const [i, speed] of [0, null, -1, 40, 10, 20, 30].entries()) db.addUsage(usage(i, { tokensPerSecond: speed }));
  assert.equal(db.ledgerSummary().medianTps, 25);
});

test('paired text speed fills missing measurements once and never reweights them by billed output', t => {
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  const a = usage('response:a', { tokensPerSecond: null });
  const b = usage('response:b', { tokensPerSecond: 5 });
  db.addUsage(a);
  db.addUsage(b);
  const timed = { ...a, tokensPerSecond: 100, speedOutputTokens: 10, estimatedUsd: 99 };
  for (const change of [{ turnId: 'other' }, { conversationId: 'unknown' }, { speedOutputTokens: 60 },
    { tokens: { ...a.tokens, output: 700 } }, { tokensPerSecond: 101 }]) {
    db.addUsage({ ...timed, ...change });
    assert.equal(db.ledgerSummary().tpsSamples, 1);
  }
  assert.equal(db.addUsage(timed), 0);
  const revision = db.ledgerRevision();
  db.addUsage({ ...timed, tokensPerSecond: 80 });
  assert.equal(db.ledgerRevision(), revision);
  const summary = db.ledgerSummary();
  assert.equal(summary.records, 2);
  assert.equal(summary.output, 100);
  assert.equal(summary.estimatedUsd, .5);
  assert.equal(summary.tpsSamples, 2);
  assert.equal(summary.weightedAvgTps, 5.9); // (10 + 50) / (0.1 + 10)
  assert.deepEqual(db.ledgerRecords().find(x => x.id === a.id), { ...a, tokensPerSecond: 100, speedOutputTokens: 10 });
});

test('quota fallback expires at six hours or a passed reset without extending capture time', t => {
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  const now = Date.now(), fresh = { host: 'codex', accountScopeId: 'one', status: 'ok', fetchedAtIso: new Date(now - 1000).toISOString(), windows: [] };
  db.saveQuota(fresh); assert.ok(db.lastSuccessfulQuota('codex', 'one'));
  assert.equal(db.lastSuccessfulQuota('codex', 'two'), undefined);
  for (const patch of [
    { fetchedAtIso: new Date(now - 6 * 3600000 - 1).toISOString() },
    { fetchedAtIso: 'invalid' }, { status: 'unavailable' },
    { windows: [{ resetAtIso: new Date(now - 1).toISOString() }] },
  ]) { db.saveQuota({ ...fresh, ...patch }); assert.equal(db.lastSuccessfulQuota('codex', 'one'), undefined); }
  db.saveQuota({ ...fresh, fetchedAtIso: new Date(now + 30_000).toISOString(), windows: [] });
  assert.ok(db.lastSuccessfulQuota('codex', 'one'));
  db.saveQuota({ ...fresh, fetchedAtIso: new Date(now + 61_000).toISOString(), windows: [] });
  assert.equal(db.lastSuccessfulQuota('codex', 'one'), undefined);
  const expired = { kind: '5h', label: '5小时', remainingFraction: .4, resetAtIso: new Date(now - 1000).toISOString() };
  const weekly = { kind: 'weekly', label: '每周', remainingFraction: .8, resetAtIso: new Date(now + 86_400_000).toISOString() };
  const open = { kind: 'weekly', label: '无重置', remainingFraction: .3, resetAtIso: null };
  db.saveQuota({ ...fresh, windows: [expired, weekly] });
  assert.deepEqual(db.lastSuccessfulQuota('codex', 'one').windows.map(window => window.label), ['每周']);
  db.saveQuota({ ...fresh, windows: [expired, open] });
  assert.deepEqual(db.lastSuccessfulQuota('codex', 'one').windows.map(window => window.label), ['无重置']);
});

test('handoff redaction covers common credentials and both native path encodings', t => {
  const secrets = ['xai-abcdefgh12345678', 'ghp_' + 'a'.repeat(25), 'github_pat_' + 'a'.repeat(25),
    'glpat-' + 'a'.repeat(25), 'AKIA' + 'A'.repeat(16), 'npm_' + 'a'.repeat(25), 'xoxb-' + 'a'.repeat(15),
    'https://someone:password@example.com/a', 'file:///Users/privateperson/secrets', 'C:/Users/privateperson/secrets',
    String.raw`C:\Users\privateperson\secrets`, String.raw`C:\\Users\\privateperson\\secrets`];
  for (const secret of secrets) {
    const redacted = LogRedactor.redact(secret);
    assert.notEqual(redacted, secret, secret); assert.ok(!redacted.includes('privateperson'));
    assert.ok(!redacted.includes('password')); assert.equal(LogRedactor.redact(redacted), redacted);
  }
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  const text = '🚀 prefix xai-abcdefgh12345678 suffix'; db.putRecall(item(text));
  const ref = { ...item(text), startCodePoint: 0, endCodePoint: Array.from(text).length, quote: text };
  const draft = db.createHandoff('title', 'codex', 'gemini', [ref]);
  assert.equal(draft.evidences[0].endCodePoint, ref.endCodePoint);
  assert.equal(draft.evidences[0].quote, LogRedactor.redact(text));
  assert.doesNotThrow(() => db.createHandoff('title', 'codex', 'gemini', draft.evidences));
  const long = db.createHandoff('title', 'codex', 'gemini', [], { markdown: '🚀'.repeat(11998) + ' a@b.co' });
  assert.ok(long.markdown.length <= 24000); assert.ok(!/[\uD800-\uDBFF]$/.test(long.markdown));
});

test('short recall searches are bounded to recent candidates and empty cleaned items are skipped', t => {
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  db.putRecall(item('\u0000\u001b[31m\n\t', { itemId: 'empty' }));
  assert.equal(db.recallCount(), 0);
  db.transaction(() => {
    for (let i = 0; i < 5002; i++) db.putRecall(item(i === 0 ? '古早' : i === 5001 ? '新词' : '普通记录', { conversationId: String(i), timestampMs: i }));
  });
  assert.equal(db.search('古早').length, 0);
  assert.equal(db.search('新词').length, 1);
});

test('rollback preserves the triggering exception even if SQLite already rolled the transaction back', t => {
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  const original = new Error('original failure');
  assert.throws(() => db.transaction(() => { db.db.exec('ROLLBACK'); throw original; }), e => e === original);
  db.transaction(() => db.setPreference('healthy', true));
  assert.equal(db.preference('healthy'), true);
});

test('existing unusable FTS table falls back and private directory permissions self-heal in fixtures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gptbox-storage-final-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let db = new StorageEngine(dir); db.close();
  const sqlite = new DatabaseSync(join(dir, 'omnibox.sqlite'));
  sqlite.exec('DROP TRIGGER recall_fts_insert; DROP TRIGGER recall_fts_update; DROP TRIGGER recall_fts_remove; DROP TABLE recall_fts; CREATE TABLE recall_fts(body TEXT)');
  sqlite.close();
  if (process.platform !== 'win32') await chmod(dir, 0o755);
  db = new StorageEngine(dir); t.after(() => db.close());
  db.putRecall(item('搜索测试')); assert.equal(db.search('搜索测试').length, 1);
  if (process.platform !== 'win32') assert.equal((await stat(dir)).mode & 0o777, 0o700);
  const alias = join(dir, 'alias'); await symlink(dir, alias);
  assert.throws(() => new StorageEngine(alias), /Unsafe storage path/);
  if (process.platform === 'darwin') {
    const root = await mkdtemp('/tmp/gptbox-system-alias-'); t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'data'));
    const system = new StorageEngine(join(root, 'data')); system.close();
  }
});

test('parser changes purge every stale row and identity in the affected host/home before inserting replacements', t => {
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  const old = { schemaVersion: LEDGER_SCHEMA_VERSION, parserHash: 'old-parser' };
  db.addUsage(usage('response:poison', old), 'shared-signature');
  db.addUsage(usage('deleted-file', old));
  db.addUsage(usage('other-home', { ...old, accountScopeId: 'other' }));
  db.addUsage(usage('other-host', { ...old, host: 'antigravity' }));
  db.saveCheckpoint('a'.repeat(64), { identity: 'old-file', offset: 50 });
  db.saveCheckpoint('cursor-cache', { mtime: 20, size: 100 });
  db.putRecall(item('retained evidence')); db.setPreference('retained', true);
  const fresh = usage('legacy:replacement', { ...old, parserHash: 'new-parser' });
  db.transaction(() => {
    db.addUsage(fresh, 'shared-signature');
    assert.deepEqual(db.conversationUsage('codex', 'scope', 'conversation').map(r => r.id), ['legacy:replacement']);
    db.saveCheckpoint('b'.repeat(64), { identity: 'new-file', offset: 100 });
  });
  assert.equal(db.ledgerSummary().records, 3);
  assert.equal(db.checkpoint('a'.repeat(64)), undefined);
  assert.equal(db.checkpoint('b'.repeat(64)).offset, 100);
  assert.equal(db.checkpoint('cursor-cache').size, 100);
  assert.equal(db.recallCount(), 1); assert.equal(db.preference('retained'), true);
  assert.equal(db.addUsage(fresh, 'shared-signature'), 0);
  assert.equal(db.ledgerSummary('codex').records, 2);
});

test('parser purge, identities, checkpoints and replacement rows roll back together', t => {
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  const old = usage('old', { schemaVersion: LEDGER_SCHEMA_VERSION, parserHash: 'v1' });
  db.addUsage(old, 'old-signature'); db.saveCheckpoint('c'.repeat(64), { identity: 'fixture', offset: 50 });
  assert.throws(() => db.transaction(() => {
    db.addUsage(usage('new', { ...old, id: 'new', parserHash: 'v2' }));
    throw new Error('failed batch');
  }), /failed batch/);
  assert.deepEqual(db.ledgerRecords(), [old]);
  assert.equal(db.checkpoint('c'.repeat(64)).offset, 50);
  assert.equal(db.db.prepare('SELECT id FROM usage_identities').get().id, 'old');
  db.addUsage(usage('new', { ...old, id: 'new', parserHash: 'v2' }));
  assert.deepEqual(db.ledgerRecords().map(r => r.id), ['new']);
});

test('startup removes old-parser rows from missing files and replays unchanged Codex sessions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gptbox-parser-rebuild-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = join(root, 'native'), data = join(root, 'data');
  await mkdir(join(native, 'sessions'), { recursive: true });
  await writeFile(join(native, 'sessions', 'unchanged.jsonl'), [
    { type: 'session_meta', payload: { id: 'unchanged' } },
    { type: 'turn_context', payload: { turn_id: 't', model: 'gpt-5' } },
    { type: 'token_usage_record', payload: { response_id: 'new', usage: { input_tokens: 100, output_tokens: 20 } } },
  ].map(r => JSON.stringify({ ...r, timestamp: '2026-12-06T00:00:00Z' })).join('\n') + '\n');
  let db = new StorageEngine(data);
  await scanSessions(native, db);
  assert.equal(db.ledgerSummary().records, 1);
  // Simulate an already-upgraded checkpoint beside old poisoned rows, including a vanished source.
  db.db.exec("UPDATE usage_ledger SET data=json_set(data,'$.parserHash','poisoned-parser','$.tokens.uncachedInput',608742554432415)");
  db.db.prepare('INSERT INTO usage_ledger VALUES(?,?,?,?)').run('antigravity', homeHash(native), 'vanished',
    JSON.stringify(usage('vanished', { host: 'antigravity', accountScopeId: homeHash(native), parserHash: 'poisoned-parser' })));
  db.close(); db = new StorageEngine(data); t.after(() => db.close());
  assert.equal(db.ledgerSummary().records, 0); assert.equal(db.trayUsage(0).totalTokens, 0);
  assert.equal((await scanSessions(native, db)).inserted, 1);
  assert.equal(db.ledgerSummary().records, 1); assert.equal(db.ledgerSummary().uncachedInput, 100);
  assert.equal((await scanSessions(native, db)).bytes, 0);
  db.close(); db = new StorageEngine(data);
  assert.equal(db.ledgerSummary().records, 1);
  assert.equal((await scanSessions(native, db)).bytes, 0);
});
