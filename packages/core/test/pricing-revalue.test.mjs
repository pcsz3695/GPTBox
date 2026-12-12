import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { LOOPBACK_API_PATHS as P } from '../../shared/src/index.ts';
import { LoopbackServer, StorageEngine } from '../src/index.ts';
import { clearObservedModels, registerObservedModel, resolveModel } from '../src/adapters/antigravity/model-catalog.ts';
import { PricingFeed } from '../src/pricing-feed.ts';
import { attachProxyManager } from '../src/routes-proxy-pricing.ts';

function record(partial = {}) {
  return {
    id: 'priced',
    host: 'codex',
    accountScopeId: 'scope',
    conversationId: 'c',
    turnId: 't',
    model: 'gpt-5',
    startedAtMs: Date.parse('2026-12-01T00:00:00Z'),
    finishedAtMs: Date.parse('2026-12-01T00:00:01Z'),
    tokens: { uncachedInput: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 },
    estimatedUsd: 1,
    estimatedSavedUsd: 0,
    tokensPerSecond: null,
    ...partial,
  };
}

describe('pricing sheet and revalue', { concurrency: 1 }, () => {
  test('locks historical fees, previews, applies and rolls back without clearing the ledger on ordinary edits', async () => {
    clearObservedModels();
    const dir = await mkdtemp(join(tmpdir(), 'omnibox-pricing-'));
    const store = new StorageEngine(dir);
    const server = new LoopbackServer(store);
    const { port, token } = await server.start();
    const call = (path, method = 'GET', data) => fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { 'x-omnibox-access': token, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    try {
      assert.equal(store.addUsage({ ...record(), schemaVersion: 1, parserHash: 'v1' }), 1);
      assert.equal(store.addUsage({ ...record(), estimatedUsd: 99, schemaVersion: 2, parserHash: 'v2' }), 1);
      assert.equal(store.usageRows().find(row => row.id === 'priced').record.estimatedUsd, 1);
      assert.equal(store.addUsage(record({
        id: 'missing', model: 'model-enum-424242', estimatedUsd: null, estimatedSavedUsd: null,
        schemaVersion: 2, parserHash: 'v2',
        tokens: { uncachedInput: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 1_000_000 },
      })), 1);
      registerObservedModel({ id: 'model-enum-424242', modelEnum: 424242, source: 'session' });
      assert.equal(resolveModel({ modelEnum: 424242 }).id, 'model-enum-424242');
      const sheet = await (await call(P.PRICING)).json();
      assert.ok(sheet.models.some(row => row.model === 'gpt-5' && row.source === 'builtin'));
      assert.ok(sheet.pending.some(row => row.id === 'model-enum-424242'));
      assert.equal((await call(P.PRICING_OVERRIDE, 'POST', { model: 'gpt-5', input: 3, output: 5, cached: 0.1, cacheWrite: 1.25 })).status, 200);
      const overrides = JSON.parse(await readFile(join(dir, 'api_pricing.json'), 'utf8'));
      assert.equal(overrides.overrides['gpt-5'].input, 3);
      assert.equal(store.usageRows().find(row => row.id === 'priced').record.estimatedUsd, 1);
      const preview = await (await call(P.PRICING_REVALUE_PREVIEW, 'POST', { mode: 'force_all' })).json();
      assert.equal(preview.changedCount >= 1, true);
      assert.equal(store.usageRows().find(row => row.id === 'priced').record.estimatedUsd, 1);
      assert.equal((await call(P.PRICING_REVALUE_APPLY, 'POST', { mode: 'force_all' })).status, 400);
      const applied = await (await call(P.PRICING_REVALUE_APPLY, 'POST', { mode: 'force_all', confirm: true, previewId: preview.previewId })).json();
      assert.equal(applied.applied, true);
      assert.equal(store.usageRows().find(row => row.id === 'priced').record.estimatedUsd, 3);
      const unpriced = await (await call(P.PRICING_OVERRIDE, 'POST', {
        model: 'model-enum-424242', input: 2, output: 4, cached: 0.2, cacheWrite: 2.5,
      })).json();
      assert.ok(unpriced.overrides['model-enum-424242']);
      const onlyMissing = await (await call(P.PRICING_REVALUE_PREVIEW, 'POST', { mode: 'unpriced_only' })).json();
      assert.equal(onlyMissing.changedCount, 1);
      assert.equal(onlyMissing.diffs[0].id, 'missing');
      const filled = await (await call(P.PRICING_REVALUE_APPLY, 'POST', { mode: 'unpriced_only', confirm: true, previewId: onlyMissing.previewId })).json();
      assert.equal(filled.applied, true);
      assert.equal(store.usageRows().find(row => row.id === 'missing').record.estimatedUsd, 6);
      assert.equal(store.usageRows().find(row => row.id === 'priced').record.estimatedUsd, 3);
      const rolled = await (await call(P.PRICING_REVALUE_ROLLBACK, 'POST', {})).json();
      assert.match(rolled.summary, /撤回/);
      assert.equal(store.usageRows().find(row => row.id === 'missing').record.estimatedUsd, null);
      assert.equal(store.usageRows().find(row => row.id === 'priced').record.estimatedUsd, 3);
      assert.equal((await call(P.PRICING_REVALUE_ROLLBACK, 'POST', {})).status, 400);
      const restored = await (await call(P.PRICING_RESTORE, 'POST', {})).json();
      assert.deepEqual(restored.overrides, {});
      assert.equal(store.usageRows().length, 2);
    } finally {
      clearObservedModels();
      await server.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('price sync uses the proxy transport and degrades offline', async () => {
    const proxy = createServer((req, res) => {
      assert.match(req.url, /^https?:/);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: '2026-12-06-r3',
        updatedAt: '2026-12-06T00:00:00Z',
        sourceUrl: 'https://example.test/prices.json',
        models: { 'gpt-fixture-remote': { input: 9, output: 9, cached: 1, cacheWrite: 2, sourceUrl: 'https://example.test/prices.json', checkedAt: '2026-12-06T00:00:00Z' } },
      }));
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const store = new StorageEngine(':memory:');
    const server = new LoopbackServer(store);
    const { port, token } = await server.start();
    const call = (path, method = 'GET', data) => fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { 'x-omnibox-access': token, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    try {
      process.env.OMNIBOX_PRICING_FEED_URL = 'http://example.test/feed.json';
      assert.equal((await call(P.PROXY, 'POST', { mode: 'manual', manualUrl: `http://127.0.0.1:${proxy.address().port}` })).status, 200);
      const synced = await (await call(P.PRICING_SYNC, 'POST', {})).json();
      assert.equal(synced.ok, true);
      assert.equal(synced.offline, false);
      assert.ok(synced.sheet.models.some(row => row.model === 'gpt-fixture-remote' && row.input === 9));
      const offline = await new PricingFeed(store).sync({ fetchImpl: async () => { throw new Error('offline'); }, urls: ['https://pricing.example/feed.json'] });
      assert.equal(offline.ok, false);
      assert.equal(offline.offline, true);
      assert.match(offline.message, /保留当前价格基准/);
    } finally {
      delete process.env.OMNIBOX_PRICING_FEED_URL;
      await server.close();
      store.close();
      proxy.close();
    }
  });

  test('an older remote feed does not replace built-in rates', async () => {
    const store = new StorageEngine(':memory:');
    const feed = new PricingFeed(store);
    attachProxyManager(store, {});
    try {
      const result = await feed.sync({
        urls: ['https://pricing.example/old.json'],
        fetchImpl: async () => new Response(JSON.stringify({
          version: '2020-01-01-r1',
          updatedAt: '2020-01-01T00:00:00Z',
          models: { 'gpt-5': { input: 99, output: 99, cached: 9 }, 'gpt-fixture-new': { input: 1, output: 2, cached: 0.1 } },
        }), { status: 200, headers: { 'content-type': 'application/json' } }),
      });
      assert.equal(result.ok, true);
      const haiku = feed.sheet().models.find(row => row.model === 'gpt-5');
      assert.equal(haiku.input, 1.25);
      assert.equal(haiku.source, 'builtin');
      assert.equal(feed.sheet().models.find(row => row.model === 'gpt-fixture-new').input, 1);
    } finally {
      store.close();
    }
  });
});
