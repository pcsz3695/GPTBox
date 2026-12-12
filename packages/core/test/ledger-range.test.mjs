import test from 'node:test';
import assert from 'node:assert/strict';
import { StorageEngine } from '../src/storage.ts';

function iso(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function atHour(dayOffset, hour) {
  const date = new Date();
  date.setDate(date.getDate() + dayOffset);
  date.setHours(hour, 0, 0, 0);
  return date.getTime();
}
function dayStart(dayOffset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + dayOffset);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}
function usage(id, ms, extra = {}) {
  return {
    id, host: extra.host ?? 'codex', accountScopeId: 'scope', conversationId: 'c', turnId: id,
    model: extra.model ?? 'gpt-5.4', effort: extra.effort ?? 'high',
    startedAtMs: ms, finishedAtMs: ms, isSubagent: Boolean(extra.isSubagent),
    tokens: { uncachedInput: 10, cacheRead: 4, cacheWrite: extra.cacheWrite ?? 2, output: 20, reasoningOutput: 3 },
    estimatedUsd: 0.2, estimatedSavedUsd: 0.01, tokensPerSecond: 40,
  };
}

test('custom ranges, single-day hours and a 366-day all window', () => {
  const db = new StorageEngine(':memory:');
  try {
    db.addUsage(usage('old', atHour(-400, 12), { model: 'claude-sonnet' }));
    db.addUsage(usage('mid', atHour(-40, 15), { model: 'gpt-5.4', effort: 'low' }));
    db.addUsage(usage('today', atHour(0, 9), { model: 'gemini-2.5-pro', cacheWrite: 8 }));
    db.addUsage(usage('child', atHour(0, 10), { model: 'gpt-5.4', isSubagent: true }));
    const all = db.ledgerSummary();
    assert.equal(all.records, 4);
    assert.equal(all.dailySeries.length, 366);
    assert.equal(all.dailySeries.find((day) => day.date === iso(atHour(-40, 15))).turns, 1);
    assert.equal(all.dailySeries.some((day) => day.date === iso(atHour(-400, 12))), false);
    assert.equal(all.tpsSamples, 4);
    assert.equal(all.hourlySeries, undefined);

    const start = dayStart(-40);
    const end = dayStart(-39);
    const one = db.ledgerSummary(null, start, { until: end });
    assert.equal(one.records, 1);
    assert.equal(one.dailySeries.length, 1);
    assert.equal(one.dailySeries[0].date, iso(start));
    assert.equal(one.hourlySeries.length, 24);
    assert.equal(one.hourlySeries[15].turns, 1);
    assert.equal(one.hourlySeries[14].turns, 0);

    const wideFrom = dayStart(-365);
    assert.equal(db.ledgerSummary(null, wideFrom, { until: dayStart(1) }).dailySeries.length, 366);
    assert.throws(() => db.ledgerSummary(null, dayStart(-366), { until: dayStart(1) }), /366/);
    assert.throws(() => db.ledgerSummary(null, dayStart(1), { until: dayStart(0) }), /开始日期/);

    const mains = db.ledgerSummary(null, dayStart(0), { until: dayStart(1), includeSubagents: false });
    assert.equal(mains.records, 1);
    assert.equal(mains.cacheWrite, 8);
  } finally {
    db.close();
  }
});

test('ledger events page, fuzzy model search and snapshot freeze', () => {
  const db = new StorageEngine(':memory:');
  try {
    const now = Date.now();
    db.addUsage(usage('a', now - 50_000, { model: 'gpt-5.4' }));
    db.addUsage(usage('b', now - 40_000, { model: 'gpt-5.4-mini' }));
    db.addUsage(usage('c', now - 30_000, { model: 'claude-opus' }));
    db.addUsage(usage('d', now - 20_000, { model: 'gpt_special' }));
    db.addUsage(usage('child', now - 10_000, { model: 'gpt-5.4', isSubagent: true }));
    const first = db.ledgerEvents(null, dayStart(-3), { until: dayStart(1), modelQuery: 'gpt', limit: 2, offset: 0, includeSubagents: false });
    assert.equal(first.total, 3);
    assert.equal(first.items.length, 2);
    assert.equal(first.hasMore, true);
    assert.ok(first.items.every((row) => /gpt/i.test(row.model)));
    assert.equal(first.items[0].id, 'd');
    const second = db.ledgerEvents(null, dayStart(-3), {
      until: dayStart(1), modelQuery: 'gpt', limit: 2, offset: 2, snapshotAtMs: first.snapshotAtMs, includeSubagents: false,
    });
    assert.equal(second.hasMore, false);
    assert.equal(second.items.length, 1);
    assert.equal(second.snapshotAtMs, first.snapshotAtMs);
    assert.equal(db.ledgerEvents(null, 0, { modelQuery: 'gpt_s', limit: 10 }).total, 1);
    assert.equal(db.ledgerEvents(null, 0, { modelQuery: 'gptXs', limit: 10 }).total, 0);
    const hidden = db.ledgerEvents('codex', dayStart(-3), { until: dayStart(1), includeSubagents: false, limit: 10 });
    assert.equal(hidden.total, 4);
    assert.equal(hidden.items.some((row) => row.isSubagent), false);
    const withChild = db.ledgerEvents('codex', dayStart(-3), { until: dayStart(1), includeSubagents: true, modelQuery: 'gpt', limit: 10 });
    assert.equal(withChild.total, 4);
  } finally {
    db.close();
  }
});
