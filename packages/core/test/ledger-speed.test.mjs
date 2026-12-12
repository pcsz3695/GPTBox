import test from 'node:test';
import assert from 'node:assert/strict';
import { StorageEngine } from '../src/storage.ts';

test('all storage speed queries gate tiny samples and weighted TPS uses total output over total streaming time', t => {
  const db = new StorageEngine(':memory:'); t.after(() => db.close());
  for (const [id, output, tps] of [['boundary', 10, 100], ['slow', 100, 10], ['tiny', 9, 1], ['pulse', 100, 1001], ['zero', 100, 0], ['missing', 100, null]])
    db.addUsage({ id, host: 'codex', accountScopeId: 'test', conversationId: 'c', turnId: id, model: 'gpt-5',
      startedAtMs: 1, finishedAtMs: 1_000_000, tokens: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output },
      estimatedUsd: 0, estimatedSavedUsd: 0, tokensPerSecond: tps });
  const summary = db.ledgerSummary();
  assert.equal(summary.records, 6);
  assert.equal(summary.avgTps, 55);
  assert.equal(summary.medianTps, 55);
  assert.equal(summary.peakTps, 100);
  assert.equal(summary.weightedAvgTps, 10.9);
  assert.equal(summary.byHost[0].avgTps, 55);
  assert.equal(summary.byModelEffort[0].avgTps, 55);
  assert.equal(db.trayUsage(0).avgTps, 55);
  assert.equal(db.ledgerSummary(null, 2_000_000).weightedAvgTps, null);
});
