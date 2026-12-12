import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOOPBACK_API_PATHS as P } from '../../shared/src/index.ts';
import { LoopbackServer, StorageEngine, connection } from '../src/index.ts';
import { QuotaFailure } from '../src/adapters/http.ts';
test('authorized loopback routes, stale timestamps, isolated identities and evidence validation', async (t) => {
  const db = new StorageEngine(':memory:');
  const s = new LoopbackServer(db);
  t.after(async () => { await s.close(); db.close(); });
  const home = 'home1', scope = 'scope1', timestamp = new Date().toISOString();
  let fail = '';
  s.registerAdapter({
    host: 'codex', nativeHomeHash: home, connection: () => connection('codex', true, ['quota', 'recall']),
    quota: async () => {
      if (fail)
        throw new QuotaFailure(fail.code || 'unavailable', fail.scope || fail);
      return {
        host: 'codex', accountScopeId: scope, accountLabel: 'fixture', source: 'fixture',
        status: 'ok', fetchedAtIso: timestamp, windows: []
      };
    },
    reindex: async (storage) => storage.putRecall({
      host: 'codex', nativeHomeHash: home, conversationId: 'c', turnId: 't', itemId: 'i',
      conversationTitle: '会话', text: '原文🚀', timestampMs: 1, itemKind: 'assistant', projection: 'text/v1'
    })
  });
  const { port, token, host } = await s.start();
  assert.equal(host, '127.0.0.1');
  assert.match(token, /^[0-9a-f]{64}$/);
  const get = (path, method = 'GET', data, extra = {}) => fetch('http://127.0.0.1:' + port + path, {
    method, headers: { 'x-omnibox-access': token, 'Content-Type': 'application/json', ...extra }, body: data === undefined ? undefined : JSON.stringify(data)
  });
  assert.equal((await get(P.STATE, 'GET', undefined, { 'x-omnibox-access': 'wrong' })).status, 401);
  assert.equal((await get(P.STATE, 'GET', undefined, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await get(P.STATE, 'GET', undefined, { Origin: 'null' })).status, 403);
  assert.equal((await get(P.STATE, 'GET', undefined, { Origin: 'tauri://localhost' })).status, 200);
  assert.equal((await get(P.QUOTAS_REFRESH)).status, 405);
  assert.equal((await get(P.QUOTAS_REFRESH, 'POST', {})).status, 200);
  fail = scope;
  let q = (await (await get(P.QUOTAS_REFRESH, 'POST', {})).json()).quotas[0];
  assert.deepEqual([q.status, q.fetchedAtIso, q.source], ['stale', timestamp, 'fixture']);
  fail = { code: 'auth_required', scope };
  q = (await (await get(P.QUOTAS_REFRESH, 'POST', {})).json()).quotas[0];
  assert.equal(q.status, 'stale');
  assert.equal(q.fetchedAtIso, timestamp);
  assert.equal(q.source, 'fixture');
  fail = 'another';
  q = (await (await get(P.QUOTAS_REFRESH, 'POST', {})).json()).quotas[0];
  assert.equal(q.status, 'unavailable');
  assert.equal(q.accountScopeId, 'another');
  assert.equal((await (await get(P.CDP_STATUS)).json()).hosts[0].host, 'codex');
  assert.equal((await (await get(P.LEDGER_SUMMARY)).json()).records.length, 0);
  assert.equal((await get(P.RECALL_REINDEX, 'POST', {})).status, 200);
  assert.equal((await (await get(P.RECALL_SEARCH + '?q=' + encodeURIComponent('原文'))).json()).hits[0].itemId, 'i');
  const ref = { host: 'codex', nativeHomeHash: home, conversationId: 'c', turnId: 't', itemId: 'i', projection: 'text/v1', quote: '🚀', startCodePoint: 2, endCodePoint: 3 };
  const args = { title: '交接', sourceHost: 'codex', targetHost: 'codex', evidences: [ref] };
  assert.equal((await get(P.HANDOFF_CREATE, 'POST', args)).status, 200);
  assert.equal((await (await get(P.HANDOFF_LIST)).json()).packages[0].evidences[0].quote, '🚀');
  assert.equal((await get(P.HANDOFF_CREATE, 'POST', { ...args, evidences: [{ ...ref, quote: '不符' }] })).status, 409);
  assert.equal((await get(P.SETTINGS, 'PATCH', { refreshMode: 'never' })).status, 400);
  assert.equal((await get(P.SETTINGS, 'POST', { refreshMode: 'manual_only', privacyMasked: false })).status, 200);
  assert.deepEqual(await (await get(P.SETTINGS)).json(), {
    refreshMode: 'manual_only',
    privacyMasked: false,
    hudEnabled: true,
  });
  assert.equal((await get(P.SETTINGS, 'PATCH', { cursorI18n: 'false' })).status, 400);
  assert.equal((await get(P.SETTINGS, 'PATCH', { antigravityI18n: 'false' })).status, 400);
  assert.equal((await get(P.SETTINGS, 'PATCH', { cursorI18n: false, antigravityI18n: false })).status, 200);
  const updatedSettings = await (await get(P.SETTINGS)).json();
  assert.equal(updatedSettings.cursorI18n, undefined);
  assert.equal(updatedSettings.antigravityI18n, undefined);
  assert.equal(updatedSettings.antigravityLocale, undefined);
});
test('desktop launcher can authenticate with its own bootstrap token; stdout contains no token', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'omnibox-sidecar-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new StorageEngine(dir);
  db.setPreference('refreshMode', 'manual_only');
  db.close();
  const token = 'ac'.repeat(32);
  const child = spawn(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('../src/main.ts', import.meta.url))], {
    env: { ...process.env, OMNIBOX_BYPASS_ONLY: '1', OMNIBOX_ACCESS_TOKEN: token, OMNIBOX_DATA_DIR: dir, OMNIBOX_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  const closed = once(child, 'exit');
  t.after(async () => { child.kill(); await closed; });
  const first = await Promise.race([once(child.stdout, 'data').then(([b]) => String(b)), closed.then(() => { throw new Error('sidecar exited before ready'); })]);
  assert.ok(!first.includes(token));
  const port = first.match(/127\.0\.0\.1:(\d+)/)[1];
  const response = await fetch('http://127.0.0.1:' + port + P.STATE, { headers: { 'X-OmniBox-Access': token } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).refreshMode, 'manual_only');
});

test('HUD preference survives a core restart while legacy language preferences are ignored', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'omnibox-settings-restart-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const starts = [], changes = [];
  const runtime = { start: (...args) => starts.push(args), configure: (...args) => changes.push(args), close: async () => {} };
  let store = new StorageEngine(dir), server = new LoopbackServer(store, { runtime });
  try {
    const { port, token } = await server.start();
    const result = await fetch('http://127.0.0.1:' + port + P.SETTINGS, {
      method: 'PATCH', headers: { 'x-omnibox-access': token, 'content-type': 'application/json' },
      body: JSON.stringify({ cursorI18n: false, hudEnabled: true, antigravityLocale: 'zh-CN' }),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(changes.at(-1), ['system', true, false]);
  } finally { await server.close(); store.close(); }
  store = new StorageEngine(dir); server = new LoopbackServer(store, { runtime });
  try {
    await server.start();
    assert.equal(starts.at(-1)[0], 'system'); assert.equal(starts.at(-1)[1], true); assert.equal(starts.at(-1)[3], false);
  } finally { await server.close(); store.close(); }
});
