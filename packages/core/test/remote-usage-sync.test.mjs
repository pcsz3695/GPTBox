import test from 'node:test';
import assert from 'node:assert/strict';
import { LOOPBACK_API_PATHS as P } from '../../shared/src/index.ts';
import { LoopbackServer, StorageEngine } from '../src/index.ts';
const TOKENS = { uncachedInput: 100, cacheRead: 40, cacheWrite: 10, output: 20 };
test('GPTBox hides legacy SSH routes and excludes old non-Codex environment records', async (t) => {
  const db = new StorageEngine(':memory:');
  const server = new LoopbackServer(db);
  t.after(async () => {
    await server.close();
    db.close();
  });
  const stamp = Date.now() - 1_000;
  db.addUsage({
    id: 'local-row', host: 'codex', accountScopeId: 'home', conversationId: 'c', turnId: 'local-row', model: 'gpt-5',
    startedAtMs: stamp, finishedAtMs: stamp, tokens: TOKENS, estimatedUsd: 1, estimatedSavedUsd: 0, tokensPerSecond: 20,
  });
  db.addUsage({
    id: 'ssh-row', host: 'antigravity', accountScopeId: 'ssh:build-box', conversationId: 'remote', turnId: 'ssh-row', model: 'gemini-3.8-flash',
    startedAtMs: stamp, finishedAtMs: stamp, tokens: TOKENS, estimatedUsd: 2, estimatedSavedUsd: 0, tokensPerSecond: 30,
    environmentId: 'ssh:build-box',
  });
  db.saveQuota({
    host: 'antigravity', accountScopeId: 'home', accountLabel: 'remote@example.com', status: 'ok', windows: [{ kind: 'weekly', label: '本机', remainingFraction: 0.8, resetAtIso: null }],
    fetchedAtIso: new Date(stamp).toISOString(), source: 'test',
  });
  const { port, token } = await server.start();
  const headers = { 'x-omnibox-access': token, 'content-type': 'application/json' };
  const get = path => fetch(`http://127.0.0.1:${port}${path}`, { headers });
  assert.equal((await get(`${P.LEDGER_SUMMARY}?environment=ssh:%20bad`)).status, 400);
  const local = await (await get(`${P.LEDGER_SUMMARY}?environment=local`)).json();
  const remote = await (await get(`${P.LEDGER_EVENTS}?environment=ssh:build-box`)).json();
  const all = await (await get(`${P.LEDGER_SUMMARY}?environment=all`)).json();
  assert.equal(local.summary.records, 1);
  assert.equal(local.records[0].id, 'local-row');
  assert.equal(remote.total, 0);
  assert.equal(all.summary.records, 1);
  assert.equal(db.usageRows().length, 2, 'old SSH rows remain stored');
  assert.equal((await get('/api/v1/remote/environments')).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}${'/api/v1/remote/quota/refresh'}`, { method: 'POST', headers, body: '{}' })).status, 404);
});
