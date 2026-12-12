import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, appendFile, writeFile, copyFile, rm, realpath, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageEngine } from '../src/storage.ts';
import { scanSessions } from '../src/adapters/codex/sessions.ts';
const row = (type, payload, sec = 0) => JSON.stringify({ type, payload, timestamp: new Date(1700000000000 + sec * 1000).toISOString() });
const tokens = (input, output, cached) => ({ input_tokens: input, output_tokens: output, cached_input_tokens: cached });
const legacy = (total, last, sec) => row('event_msg', { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } }, sec);
const ctx = id => row('turn_context', { model: 'gpt-5', turn_id: id });
const meta = id => row('session_meta', { id });
test('copied fork prefix, compaction, subagent and modern dual telemetry bill exactly their real increments', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'omnibox-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'sessions');
  await mkdir(dir);
  await mkdir(join(root, 'archived_sessions'));
  const db = new StorageEngine(':memory:');
  t.after(() => db.close());
  const a = tokens(100, 20, 20), b = tokens(60, 5, 10), ab = tokens(160, 25, 30);
  const history = [ctx('t1'), legacy(a, a, 1), row('compacted', { message: 'summary' }), legacy(a, a, 2), legacy(ab, b, 3)];
  const first = join(dir, 'a.jsonl');
  await writeFile(first, [meta('parent'), ...history, ''].join('\n'));
  await copyFile(first, join(root, 'archived_sessions', 'copy.jsonl'));
  const native = tokens(40, 7, 4);
  const response = { response_id: 'r1', thread_id: 'resumed-thread', turn_id: 't2', usage: native, thread_token_usage: tokens(200, 32, 34) };
  await writeFile(join(dir, 'fork.jsonl'), [row('session_meta', { id: 'child', source: { subagent: {} } }), ...history, ctx('t2'),
  row('token_usage_record', response, 4), legacy(response.thread_token_usage, native, 4), row('token_usage_record', response, 5), ''].join('\n'));
  assert.equal((await scanSessions(root, db)).inserted, 3);
  let total = db.ledgerSummary();
  assert.deepEqual([total.uncachedInput, total.cacheRead, total.output], [166, 34, 32]);
  assert.ok(Math.abs(total.estimatedUsd - (166 * 1.25 + 34 * .125 + 32 * 10) / 1e6) < 1e-12);
  assert.equal((await scanSessions(root, db, { replay: true })).inserted, 0);
  assert.equal((await scanSessions(root, db)).bytes, 0);
  const extra = legacy(tokens(170, 27, 30), tokens(10, 2, 0), 6);
  await appendFile(first, extra.slice(0, 31));
  assert.equal((await scanSessions(root, db)).inserted, 0);
  await appendFile(first, extra.slice(31) + '\n');
  assert.equal((await scanSessions(root, db)).inserted, 1);
  total = db.ledgerSummary();
  assert.deepEqual([total.uncachedInput, total.cacheRead, total.output], [176, 34, 34]);
});
test('WAL single writer, private files, independent homes and durable drafts', async (t) => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'omnibox-store-')));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const dir = join(tmp, 'data');
  let db = new StorageEngine(dir);
  const item = { host: 'codex', nativeHomeHash: 'one', conversationId: 'c', conversationTitle: 'title', turnId: 't', itemId: 'i', itemKind: 'assistant', projection: 'text/v1', text: '甲🚀乙', timestampMs: 1 };
  db.putRecall(item);
  db.putRecall({ ...item, nativeHomeHash: 'two', text: '同名另一会话' });
  assert.equal(db.search('🚀')[0].nativeHomeHash, 'one');
  const ref = { ...item, startCodePoint: 1, endCodePoint: 2, quote: '🚀' };
  assert.throws(() => db.createHandoff('目标', 'codex', 'gemini', [{ ...ref, nativeHomeHash: 'two' }]), /变更/);
  const draft = db.createHandoff('目标', 'codex', 'gemini', [ref]);
  assert.match(draft.markdown, /🚀/);
  db.putRecall({ ...item, text: '甲乙' });
  assert.throws(() => db.createHandoff('目标', 'codex', 'gemini', [ref]), /变更/);
  assert.throws(() => new StorageEngine(dir), /lock|busy/i);
  if (process.platform !== 'win32') {
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(dir, 'omnibox.sqlite'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(dir, 'omnibox.sqlite-wal'))).mode & 0o777, 0o600);
    await symlink(dir, join(tmp, 'alias'));
    assert.throws(() => new StorageEngine(join(tmp, 'alias')), /Unsafe/);
  }
  db.close();
  db = new StorageEngine(dir);
  assert.equal(db.drafts()[0].id, draft.id);
  db.close();
});
test('a storage override inside a configured host home is rejected before creating any file', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'omnibox-storage-guard-')));
  const previous = process.env.CODEX_HOME;
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
    await rm(root, { recursive: true, force: true });
  });
  process.env.CODEX_HOME = join(root, 'host-data');
  assert.throws(() => new StorageEngine(join(process.env.CODEX_HOME, 'nested')), /与宿主目录重叠/);
  await assert.rejects(stat(process.env.CODEX_HOME), { code: 'ENOENT' });
});
test('workbench excerpts resolve to exact native code points, preserve authored Markdown and reject stale retries', () => {
  const db = new StorageEngine(':memory:');
  try {
    const item = { host: 'codex', nativeHomeHash: 'home', conversationId: 'c', conversationTitle: 'c', turnId: 't', itemId: 'native-id', itemKind: 'assistant', projection: 'text/v1', timestampMs: 3, text: '🚀'.repeat(500) + '苹果' };
    db.putRecall(item);
    const hit = db.search('苹果')[0];
    assert.notEqual(hit.itemId, item.itemId);
    const start = Array.from(hit.snippet).indexOf('苹');
    const ref = { host: hit.host, nativeHomeHash: hit.nativeHomeHash, conversationId: 'c', turnId: 't', itemId: hit.itemId, projection: 'text/v1', startCodePoint: start, endCodePoint: start + 2, quote: '苹果' };
    const authorship = { id: 'fixture-id', markdown: '# 目标\n\n保留用户填写的约束与验收条件' };
    const draft = db.createHandoff('目标', 'codex', 'gemini', [ref], authorship);
    assert.deepEqual([draft.evidences[0].itemId, draft.evidences[0].startCodePoint, draft.markdown], ['native-id', 500, authorship.markdown]);
    assert.equal(db.createHandoff('目标', 'codex', 'gemini', [ref], authorship).createdAtIso, draft.createdAtIso);
    assert.throws(() => db.createHandoff('目标', 'codex', 'gemini', [ref], { ...authorship, markdown: 'changed' }), /变更/);
    db.putRecall({ ...item, text: '前缀' + item.text });
    assert.throws(() => db.createHandoff('目标', 'codex', 'gemini', [ref]), /变更/);
  } finally {
    db.close();
  }
});

test('a late response ID promotes its already committed legacy charge, including after restart of the scanner',async t=>{
  const root=await mkdtemp(join(tmpdir(),'omnibox-late-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'sessions'));const file=join(root,'sessions','x.jsonl');
  const a=tokens(50,10,8),db=new StorageEngine(':memory:');t.after(()=>db.close());
  await writeFile(file,[meta('one'),ctx('turn'),legacy(a,a,1),''].join('\n'));
  assert.equal((await scanSessions(root,db)).inserted,1);
  await appendFile(file,row('token_usage_record',{response_id:'authoritative',turn_id:'turn',thread_id:'one',usage:a,thread_token_usage:a},2)+'\n');
  assert.equal((await scanSessions(root,db)).inserted,0);
  assert.deepEqual(db.ledgerRecords().map(x=>x.id),['response:authoritative']);
  assert.equal((await scanSessions(root,db,{replay:true})).inserted,0);
  assert.equal(db.ledgerSummary().output,10);
});

test('full-text lookup handles quoted literals, CJK substrings and mutations',()=>{
  const db=new StorageEngine(':memory:');
  try {
    const item={host:'codex',nativeHomeHash:'home',conversationId:'c',conversationTitle:'c',turnId:'t',itemId:'i',itemKind:'assistant',projection:'text/v1',timestampMs:1,text:'检索「学数学」和 x"y 原文'};
    db.putRecall(item);
    for(const query of ['学数学','数学','x"y'])assert.equal(db.search(query).length,1);
    db.putRecall({...item,text:'新版本'});assert.equal(db.search('学数学').length,0);assert.equal(db.search('新版本').length,1);
  } finally {db.close();}
});
