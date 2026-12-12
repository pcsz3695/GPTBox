import test from 'node:test';
import assert from 'node:assert/strict';
import { LOOPBACK_API_PATHS as P } from '../../shared/src/index.ts';
import { LoopbackServer, StorageEngine } from '../src/index.ts';

function dayStart(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}
function iso(offset = 0) {
  const date = new Date(dayStart(offset));
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

test('ledger summary from/to and events stay authenticated, paged and searchable', async (t) => {
  const db = new StorageEngine(':memory:');
  const server = new LoopbackServer(db);
  t.after(async () => { await server.close(); db.close(); });
  const stamp = Date.now() - 60_000;
  for (const [id, model] of [['one', 'gpt-5.4'], ['two', 'gpt-5.4-mini'], ['three', 'claude-opus']]) {
    db.addUsage({
      id, host: 'codex', accountScopeId: 'scope', conversationId: 'c', turnId: id, model, effort: 'high',
      startedAtMs: stamp + id.length, finishedAtMs: stamp + id.length,
      tokens: { uncachedInput: 3, cacheRead: 1, cacheWrite: 4, output: 8, reasoningOutput: 2 },
      estimatedUsd: 0.1, estimatedSavedUsd: 0, tokensPerSecond: 20,
    });
  }
  const { port, token } = await server.start();
  const get = (path, access = token) => fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { 'x-omnibox-access': access },
  });
  assert.equal((await get(P.LEDGER_EVENTS, 'nope')).status, 401);
  assert.equal((await get(`${P.LEDGER_SUMMARY}?from=${iso(0)}&to=${iso(-1)}`)).status, 400);
  assert.equal((await get(`${P.LEDGER_SUMMARY}?from=${iso(-400)}&to=${iso(0)}`)).status, 400);
  assert.equal((await get(`${P.LEDGER_EVENTS}?limit=500`)).status, 400);

  const summary = await (await get(`${P.LEDGER_SUMMARY}?from=${iso(0)}&to=${iso(0)}`)).json();
  assert.equal(summary.summary.records, 3);
  assert.equal(summary.summary.dailySeries.length, 1);
  assert.equal(summary.summary.hourlySeries.length, 24);
  assert.equal(summary.summary.hourlySeries[new Date(stamp).getHours()].turns, 3);
  assert.ok(summary.summary.cacheWrite > 0);

  const page = await (await get(`${P.LEDGER_EVENTS}?from=${iso(0)}&to=${iso(0)}&model=${encodeURIComponent('gpt')}&limit=1&offset=0`)).json();
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1);
  assert.equal(page.hasMore, true);
  assert.match(page.items[0].model, /gpt/);
  const rest = await (await get(`${P.LEDGER_EVENTS}?from=${iso(0)}&to=${iso(0)}&model=${encodeURIComponent('gpt')}&limit=1&offset=1&snapshotAtMs=${page.snapshotAtMs}`)).json();
  assert.equal(rest.hasMore, false);
  assert.equal(rest.snapshotAtMs, page.snapshotAtMs);
  assert.equal(rest.items[0].model.includes('claude'), false);
});
