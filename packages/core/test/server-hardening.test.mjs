import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageEngine, LoopbackServer, connection } from '../src/index.ts';
import { hash, homeHash } from '../src/contracts.ts';
import { QuotaFailure } from '../src/adapters/http.ts';

const quota = (host, scope = 'account') => ({ host, accountScopeId: scope, accountLabel: 'fixture', windows: [], status: 'ok', fetchedAtIso: new Date().toISOString(), source: 'fixture' });
const adapter = (host, read) => ({ host, nativeHomeHash: 'home-' + host, connection: () => connection(host, true, ['quota']), quota: read });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function fixture(t, options = {}) {
  const store = new StorageEngine(':memory:');
  store.setPreference('refreshMode', 'manual_only');
  const server = new LoopbackServer(store, options);
  t.after(async () => { await server.close(); store.close(); });
  const { port, token } = await server.start();
  const base = 'http://127.0.0.1:' + port;
  const headers = { 'x-omnibox-access': token, 'content-type': 'application/json' };
  const get = (path, extra = {}) => fetch(base + '/api/v1/' + path, { headers, ...extra });
  return { server, store, port, headers, get };
}
async function settle(predicate) {
  for (let i = 0; i < 100 && !predicate(); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(predicate());
}

test('manual refresh queues exactly one interactive upgrade behind background work', async t => {
  const began = deferred(), release = deferred(), calls = [];
  const { server } = await fixture(t, { adapters: [adapter('codex', async ctx => {
    calls.push(ctx.manual);
    if (!ctx.manual) { began.resolve(); await release.promise; }
    return quota('codex');
  })] });
  const background = server.refresh(false, 'codex');
  await began.promise;
  const manualA = server.refresh(true, 'codex'), manualB = server.refresh(true, 'codex');
  assert.deepEqual(calls, [false]);
  release.resolve();
  await Promise.all([background, manualA, manualB]);
  assert.deepEqual(calls, [false, true]);
});

test('removed adapters cannot be registered on the GPTBox server', () => {
  const store = new StorageEngine(':memory:');
  try {
    for (const host of ['gemini', 'antigravity', 'cursor-grok'])
      assert.throws(() => new LoopbackServer(store, { adapters: [adapter(host, async () => quota(host))] }), /仅支持 Codex/);
  } finally { store.close(); }
});

test('missing native service retains the saved account pointer without leaking into another account', async t => {
  let scope = 'home-codex';
  const { store, server } = await fixture(t, { adapters: [adapter('codex', async () => { throw new QuotaFailure('unavailable', scope); })] });
  store.saveQuota(quota('codex', 'saved-account'));
  store.setPreference('active:codex', 'saved-account');
  let state = await server.refresh(false, 'codex');
  assert.equal(store.preference('active:codex'), 'saved-account');
  assert.equal(state.quotas[0].status, 'stale');
  scope = 'different-account';
  state = await server.refresh(false, 'codex');
  assert.equal(state.quotas[0].accountScopeId, scope);
  assert.equal(state.quotas[0].status, 'unavailable');
});

test('ledger filters are validated and passed identically to records and full-table summary', async t => {
  const { store, get } = await fixture(t);
  const seen = [];
  store.ledgerRecords = (...args) => { seen.push(['records', args]); return []; };
  store.ledgerSummary = (...args) => { seen.push(['summary', args]); return {}; };
  const response = await get('ledger/summary?host=codex&model=gpt-6&effort=high&includeSubagents=false&limit=7&offset=3');
  assert.equal(response.status, 200);
  const filters = { model: 'gpt-6', effort: 'high', includeSubagents: false };
  assert.deepEqual(seen, [['records', ['codex', 0, 7, 3, filters]], ['summary', ['codex', 0, filters]]]);
  for (const query of ['includeSubagents=0', 'includeSubagents=yes', 'model=', 'effort='])
    assert.equal((await get('ledger/summary?' + query)).status, 400);
});

test('refresh interactive must be boolean and production CORS excludes development servers', async t => {
  const { get, headers } = await fixture(t);
  for (const interactive of ['false', 0, null, {}])
    assert.equal((await get('quotas/refresh', { method: 'POST', body: JSON.stringify({ interactive }) })).status, 400);
  assert.equal((await get('quotas/refresh', { method: 'POST', body: '{"interactive":false}' })).status, 200);
  for (const origin of ['http://127.0.0.1:5173', 'http://127.0.0.1:4173'])
    assert.equal((await get('state', { headers: { ...headers, origin } })).status, 403);
  const dev = await fixture(t, { development: true });
  assert.equal((await dev.get('state', { headers: { ...dev.headers, origin: 'http://127.0.0.1:5173' } })).status, 200);
});

test('oversized fixed-length and chunked request bodies receive 413 before their connection closes', async t => {
  const { get, port, headers } = await fixture(t);
  const large = JSON.stringify({ title: 'x'.repeat(256 * 1024) });
  const response = await get('settings', { method: 'POST', body: large });
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /请求过大/);
  const chunked = await new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/api/v1/settings', method: 'POST', headers }, res => {
      let body = '';
      res.setEncoding('utf8'); res.on('data', b => { body += b; });
      res.on('end', () => resolve({ status: res.statusCode, body })); res.on('error', reject);
    });
    req.on('error', reject);
    req.write(large.slice(0, 100)); req.end(large.slice(100));
  });
  assert.equal(chunked.status, 413);
  assert.match(chunked.body, /请求过大/);
  assert.equal((await get('state')).status, 200);
});

test('SSE caps connections, releases disconnected clients, and evicts stalled writers', async t => {
  const { server, get } = await fixture(t);
  const readers = [];
  t.after(async () => { await Promise.all(readers.map(r => r.cancel().catch(() => {}))); });
  for (let i = 0; i < 16; i++) {
    const response = await get('events');
    assert.equal(response.status, 200);
    const reader = response.body.getReader(); readers.push(reader);
    await reader.read();
  }
  assert.equal((await get('events')).status, 503);
  await readers.pop().cancel();
  await settle(() => server.streams.size === 15);
  const replacement = await get('events');
  assert.equal(replacement.status, 200);
  const replacementReader = replacement.body.getReader(); readers.push(replacementReader); await replacementReader.read();
  let destroyed = false;
  const stalled = { destroyed: false, writableEnded: false, write: () => false, destroy: () => { destroyed = true; } };
  server.streams.add(stalled);
  server.publish('fixture');
  assert.equal(destroyed, true);
  assert.equal(server.streams.has(stalled), false);
});

test('home identity resolves symlinks and detects case-insensitive volumes through numeric ancestors', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'OmniBoxIdentity-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const actual = join(dir, '用户', '123');
  await mkdir(actual, { recursive: true });
  const alias = join(dir, 'alias');
  await symlink(actual, alias);
  assert.equal(homeHash(actual), homeHash(alias));
  if (process.platform === 'darwin') {
    let insensitive = false;
    try { insensitive = await realpath(dir.toLowerCase()) === dir; } catch {}
    if (insensitive) assert.equal(homeHash(join(actual, '.CODEX')), hash(join(actual, '.codex').replace(/[A-Z]/g, c => c.toLowerCase())));
  }
});

test('shutdown while the listener is still starting settles start and never leaves a listening port', async () => {
  const store = new StorageEngine(':memory:');
  store.setPreference('refreshMode', 'manual_only');
  const server = new LoopbackServer(store);
  const started = server.start();
  const rejected = assert.rejects(started, /abort/i);
  await server.close();
  await rejected;
  assert.equal(server.http.listening, false);
  store.close();
});
