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

test('summary reuse isolates callers and filters and follows writes, rollback and updates', t => {
  const store = new StorageEngine(':memory:');
  t.after(() => store.close());
  const at = Date.now() - 120000, since = at - 1000;
  store.addUsage(usage('main', at));
  const read = (filters = {}) => store.ledgerSummary('codex', since, filters);
  const prepare = t.mock.method(store.db, 'prepare');
  const first = read();
  prepare.mock.resetCalls();
  first.dailySeries[0].turns = -1;
  first.byModelEffort.length = 0;
  const second = read();
  assert.notEqual(second.dailySeries[0].turns, -1);
  assert.equal(second.byModelEffort.length, 1);
  assert.ok(prepare.mock.calls.every(call => !call.arguments[0].includes('usage_ledger')));
  assert.equal(read({ trayOnly: true }).byModelEffort.length, 0);
  assert.equal(read({ effort: 'low' }).records, 0);
  assert.equal(read({ until: at }).records, 0);
  assert.equal(read({ includeSubagents: false }).records, 1);
  assert.throws(() => store.transaction(() => {
    store.addUsage(usage('pending', at + 1));
    assert.equal(read({ includeSubagents: false }).records, 2);
    throw new Error('abort write');
  }), /abort write/);
  store.addUsage(usage('worker', at + 2, { isSubagent: true }));
  assert.equal(read({ includeSubagents: false }).records, 1);
  assert.equal(read().records, 2);
  assert.equal(store.backfillCodexSubagent('scope', 'c'), 1);
  assert.equal(read({ includeSubagents: false }).records, 0);
});

test('today refreshes at a future record timestamp and local midnight without writes', t => {
  const store = new StorageEngine(':memory:');
  t.after(() => store.close());
  let clock = new Date(2026, 4, 5, 23, 59, 57).getTime();
  t.mock.method(Date, 'now', () => clock);
  store.addUsage(usage('ahead', clock + 1000));
  const read = () => store.ledgerSummary('codex');
  assert.equal(read().todayTotals.records, 0);
  clock += 1000;
  assert.equal(read().todayTotals.records, 1);
  assert.equal(read().hourlyToday[23].turns, 1);
  clock += 2000;
  assert.equal(read().todayTotals.records, 0);
  assert.equal(read().dailySeries.at(-1).date, '2026-05-06');
  assert.equal(read().dailySeries.at(-2).turns, 1);
});

test('local day boundaries include both repeated hours when daylight saving ends', t => {
  const original = process.env.TZ;
  process.env.TZ = 'America/New_York';
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  const store = new StorageEngine(':memory:');
  t.after(() => store.close());
  const start = Date.parse('2026-11-01T00:00:00-04:00');
  const until = Date.parse('2026-11-02T00:00:00-05:00');
  for (const ms of [start - 1, start, start + 5400000, start + 9000000, until - 1, until])
    store.addUsage(usage(String(ms), ms));
  const summary = store.ledgerSummary('codex', start, { until });
  assert.equal(summary.dailySeries.length, 1);
  assert.equal(summary.dailySeries[0].turns, 4);
  assert.equal(summary.hourlySeries[0].turns, 1);
  assert.equal(summary.hourlySeries[1].turns, 2);
  assert.equal(summary.hourlySeries[23].turns, 1);
});

test('rolling tray totals preserve host, time boundary, startedAt fallback and unpriced rows', t => {
  const store = new StorageEngine(':memory:');
  t.after(() => store.close());
  const at = Date.now() - 50000;
  store.addUsage(usage('old', at - 1));
  store.addUsage({ ...usage('fallback', at), finishedAtMs: 0 });
  store.addUsage({ ...usage('unpriced', at + 1), estimatedUsd: null });
  store.addUsage(usage('other', at + 1, { host: 'claude' }));
  assert.equal(store.trayUsage(at).turnCount, 3);
  const tray = store.trayUsage(at, 'codex');
  assert.equal(tray.turnCount, 2);
  assert.equal(tray.totalTokens, 72);
  assert.equal(tray.totalUsd, 0.2);
  assert.equal(store.trayUsage(at + 2, 'codex').turnCount, 0);
});
