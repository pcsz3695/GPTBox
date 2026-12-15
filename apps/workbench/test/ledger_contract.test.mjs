import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { GPTBoxApiClient, parseLedgerTableSummary } from './src/api/gptboxClient.ts';
      export { QuotaLedgerView } from './src/views/QuotaLedgerView.tsx';
      export { createElement, act, StrictMode } from 'react'; export { createRoot } from 'react-dom/client';`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)), loader: 'ts',
  },
  bundle: true, preserveSymlinks: true, write: false, platform: 'browser', format: 'iife', globalName: 'LedgerTest',
  define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
});

function harness() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1/', runScripts: 'outside-only' });
  const channels = [];
  class TestMessageChannel extends MessageChannel { constructor() { super(); channels.push(this); } }
  Object.assign(dom.window, { Headers, AbortController, MessageChannel: TestMessageChannel, IS_REACT_ACT_ENVIRONMENT: true });
  dom.window.eval(bundle.outputFiles[0].text);
  return { dom, win: dom.window, ...dom.window.LedgerTest, close() {
    for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
    dom.window.close();
  } };
}

const fullTable = {
  records: 2501, uncachedInput: 250100, cacheRead: 50020, cacheWrite: 2501, output: 500200,
  reasoningOutput: 125050, estimatedUsd: 41, estimatedSavedUsd: 8, unpricedRecords: 1,
  avgTps: 45, medianTps: 42.5, peakTps: 99, weightedAvgTps: 40.5, tpsSamples: 2240,
  byModelEffort: [{ host: 'codex', model: 'gpt-test', effort: 'high', turns: 2501,
    uncachedInput: 250100, cacheRead: 50020, cacheWrite: 2501, output: 500200,
    estimatedUsd: 41, estimatedSavedUsd: 8, unpricedRecords: 1, avgTps: 45, tpsSamples: 2240 }],
};

const emptyTable = {
  records: 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0,
  reasoningOutput: 0, estimatedUsd: null, estimatedSavedUsd: null, unpricedRecords: 0,
  avgTps: null, medianTps: null, peakTps: null, weightedAvgTps: null, tpsSamples: 0,
  byModelEffort: [], byModel: [],
};

test('ledger API forwards every filter and preserves full-table reasoning, speed and empty groups', async () => {
  const h = harness();
  try {
    let requested;
    h.win.fetch = async (url) => {
      requested = new URL(url);
      return { ok: true, json: async () => ({ records: [], summary: fullTable, cursorMeteredUsd: null }) };
    };
    const client = new h.GPTBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: '' });
    const result = await client.fetchLedgerSummary('week', 2000, 'codex', {
      model: 'gpt-test', effort: 'high', includeSubagents: false,
    });
    assert.equal(requested.searchParams.get('model'), 'gpt-test');
    assert.equal(requested.searchParams.get('effort'), 'high');
    assert.equal(requested.searchParams.get('includeSubagents'), 'false');
    assert.equal(requested.searchParams.get('offset'), '2000');
    assert.equal(result.totalRecords, 2501);
    assert.equal(result.summary.reasoningOutput, 125050);
    assert.equal(result.summary.medianTps, 42.5);
    assert.equal(result.summary.peakTps, 99);
    assert.equal(result.summary.weightedAvgTps, 40.5);
    assert.equal(result.summary.tpsSamples, 2240);
    assert.equal(result.summary.byModelEffort[0].turns, 2501);
    assert.equal(result.summary.byModelEffort[0].totalTokens, 802821);
    assert.equal(result.summary.byModelEffort[0].avgTps, 45);
    assert.equal(result.summary.byModelEffort[0].tpsSamples, 2240);
    const empty = h.parseLedgerTableSummary(emptyTable);
    assert.equal(empty.byModelEffort.length, 0);
    assert.equal(empty.weightedAvgTps, null);
    assert.equal(empty.tpsSamples, 0);
  } finally { h.close(); }
});

test('ledger UI omits Cursor billing card and renders 1:1 GravityBox GPT/Codex usage hierarchy', async () => {
  const h = harness();
  const root = h.createRoot(h.win.document.getElementById('root'));
  const ranges = [];
  let refreshed = 0;
  const props = {
    windowRange: '30d',
    onWindowRangeChange: (w) => ranges.push(w),
    ledgerRecords: [{ host: 'codex', accountScopeId: 'fixture', id: 'one', model: 'gpt-test', effort: 'high',
      startedAtMs: Date.now() - 1000, finishedAtMs: Date.now(),
      tokens: { uncachedInput: 100, cacheRead: 0, cacheWrite: 0, output: 200 },
      estimatedUsd: 0.1, estimatedSavedUsd: 0, tokensPerSecond: 1 }],
    totalRecords: 2501,
    ledgerSummary: h.parseLedgerTableSummary(fullTable),
    cursorMeteredUsd: 12.34,
    loading: false,
    onRefresh: () => { refreshed += 1; },
  };
  const button = label => [...h.win.document.querySelectorAll('button')].find(item => item.textContent.trim() === label);
  try {
    await h.act(async () => root.render(h.createElement(h.QuotaLedgerView, props)));
    const text = h.win.document.body.textContent;
    assert.match(text, /Token 用量/);
    assert.match(text, /未缓存输入.*250,100/);
    assert.match(text, /缓存读取.*50,020/);
    assert.match(text, /输出.*500,200/);
    assert.equal(h.win.document.querySelectorAll('.gb-cache-composition-seg').length, 4);
    assert.match(text, /API 费用估算/);
    assert.equal(h.win.document.querySelector('.gb-donut')?.getAttribute('width'), '104');
    assert.match(text, /\$41\.00 · 占比 100%/);
    assert.match(text, /请求与效率/);
    assert.match(text, /读取 50K Token/);
    assert.match(text, /请求数/);
    assert.match(text, /40\.5 tok\/s/);
    assert.match(text, /加权均值 · 2,240 次/);
    assert.match(text, /模型用量/);
    assert.match(text, /1 个模型/);
    assert.match(text, /2,501 次请求 · Token 占比 100%/);
    assert.ok(h.win.document.querySelector('.gb-model-share-bar'));
    assert.equal(
      h.win.document.querySelector('.gb-model-row')?.getAttribute('title'),
      '输入 250,100 Token，输出 500,200 Token',
    );
    assert.doesNotMatch(text, /Cursor 本月计划|\$12\.34/);
    await h.act(async () => button('近 7 天').click());
    assert.equal(ranges.at(-1), '7d');
    await h.act(async () => button('刷新').click());
    assert.equal(refreshed, 1);
    await h.act(async () => root.render(h.createElement(h.QuotaLedgerView, {
      ...props, ledgerRecords: [], totalRecords: 0, cursorMeteredUsd: null,
      ledgerSummary: h.parseLedgerTableSummary(emptyTable),
    })));
    assert.match(h.win.document.body.textContent, /暂无有效计时样本/);
    assert.match(h.win.document.body.textContent, /暂无模型/);
    assert.match(h.win.document.body.textContent, /当前时间范围暂无 GPT \/ Codex 模型用量记录/);
  } finally { await h.act(async () => root.unmount()); h.close(); }
});

test('ledger request caller cancellation aborts the underlying fetch', async () => {
  const h = harness();
  try {
    h.win.fetch = (_url, init) => new Promise((_resolve, reject) => {
      if (init.signal.aborted) reject(init.signal.reason);
      else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    });
    const client = new h.GPTBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: '' });
    const controller = new AbortController();
    const result = client.fetchLedgerEvents({ query: 'first' }, controller.signal);
    controller.abort(new Error('superseded search'));
    await assert.rejects(result, /superseded search/);
  } finally { h.close(); }
});

test('remounted controls preserve range and render model breakdown cleanly', async () => {
  const h = harness();
  const root = h.createRoot(h.win.document.getElementById('root'));
  const ranges = [];
  const props = {
    selectedHost: 'codex',
    windowRange: '7d',
    onWindowRangeChange: (w) => ranges.push(w),
    ledgerRecords: [],
    totalRecords: 2501,
    ledgerSummary: h.parseLedgerTableSummary({ ...fullTable, byModelEffort: [
      ...fullTable.byModelEffort, { ...fullTable.byModelEffort[0], model: 'other-model', effort: 'low' },
    ] }),
    cursorMeteredUsd: null,
    loading: false,
    onRefresh: () => {},
  };
  const render = value => root.render(h.createElement(h.StrictMode, null, h.createElement(h.QuotaLedgerView, value)));
  try {
    await h.act(async () => render(props));
    assert.equal(ranges.length, 0, 'a remount must not silently reset the active range');
    const activeTab = [...h.win.document.querySelectorAll('[role=tab]')].find(el => el.getAttribute('aria-selected') === 'true');
    assert.equal(activeTab?.textContent?.trim(), '近 7 天');
    assert.match(h.win.document.body.textContent, /gpt-test/);
    assert.match(h.win.document.body.textContent, /other-model/);
  } finally { await h.act(async () => root.unmount()); h.close(); }
});

test('QuotaLedgerView exposes CLI vs Desktop source filter, forwards source query, and tags request log rows', async () => {
  const h = harness();
  const root = h.createRoot(h.win.document.getElementById('root'));
  const seenSources = [];
  const fetchedEvents = [];
  const now = Date.now();
  const records = [
    {
      id: 'cli-row', host: 'codex', accountScopeId: 's', conversationId: 'c1', turnId: 't1',
      model: 'gpt-5-cli', effort: 'high', clientSource: 'cli',
      startedAtMs: now - 1000, finishedAtMs: now,
      tokens: { uncachedInput: 5000, cacheRead: 0, cacheWrite: 0, output: 1000, reasoningOutput: 0 },
      estimatedUsd: 0.1, estimatedSavedUsd: 0, tokensPerSecond: 40,
    },
    {
      id: 'desk-row', host: 'codex', accountScopeId: 's', conversationId: 'c2', turnId: 't2',
      model: 'gpt-5-desktop', effort: 'medium', clientSource: 'desktop',
      startedAtMs: now - 1000, finishedAtMs: now,
      tokens: { uncachedInput: 9000, cacheRead: 0, cacheWrite: 0, output: 2000, reasoningOutput: 0 },
      estimatedUsd: 0.2, estimatedSavedUsd: 0, tokensPerSecond: 50,
    },
  ];
  const props = {
    windowRange: 'all',
    onWindowRangeChange: () => {},
    ledgerSummary: null,
    ledgerRecords: records,
    totalRecords: records.length,
    loading: false,
    onRefresh: () => {},
    clientSource: 'all',
    onClientSourceChange: (src) => seenSources.push(src),
    fetchEvents: async (q) => {
      fetchedEvents.push(q);
      const items = records.filter(r => !q.clientSource || q.clientSource === 'all' || r.clientSource === q.clientSource);
      return { items, total: items.length, hasMore: false, snapshotAtMs: now };
    },
  };
  const render = value => root.render(h.createElement(h.StrictMode, null, h.createElement(h.QuotaLedgerView, value)));
  try {
    await h.act(async () => render(props));
    const group = h.win.document.querySelector('[role="radiogroup"][aria-label="来源筛选"]');
    assert.ok(group);
    const radios = [...group.querySelectorAll('[role="radio"]')].map(el => el.textContent.trim());
    assert.deepEqual(radios, ['全部来源', 'CLI', '桌面端']);
    await h.act(async () => group.querySelectorAll('[role="radio"]')[1].click());
    assert.deepEqual(seenSources, ['cli']);

    await h.act(async () => render({ ...props, clientSource: 'cli' }));
    assert.match(h.win.document.body.textContent, /gpt-5-cli/);
    assert.doesNotMatch(h.win.document.body.textContent, /gpt-5-desktop/);

    const openLog = [...h.win.document.querySelectorAll('button')].find(b => b.textContent.includes('查看请求明细'));
    await h.act(async () => openLog.click());
    assert.equal(fetchedEvents.at(-1)?.clientSource, 'cli');
    assert.match(h.win.document.querySelector('.gb-request-log')?.textContent ?? '', /CLI/);
  } finally { await h.act(async () => root.unmount()); h.close(); }
});

test('today model rows and unpriced totals survive API normalization', () => {
  const h = harness();
  try {
    const parse = h.parseLedgerTableSummary;
    const row = { host: 'codex', model: 'today-only', totalTokens: 12, turns: 1 };
    for (const key of ['todayByModel', 'today_by_model']) {
      const result = parse({ [key]: [row], todayTotals: { unpricedRecords: 2 }, allTimeTotals: { unpricedRecords: 4 } });
      assert.equal(result.todayByModel[0].model, 'today-only');
      assert.equal(result.todayTotals.unpricedRecords, 2);
      assert.equal(result.allTimeTotals.unpricedRecords, 4);
    }
    assert.equal(parse({}).todayTotals.unpricedRecords, 0);
    assert.equal(parse({}).allTimeTotals.unpricedRecords, 0);
    assert.equal(parse({}).todayByModel, undefined);
    assert.equal(parse({ todayByModel: [] }).todayByModel.length, 0);
  } finally { h.close(); }
});

test('workbench guards ledger races, privacy exports, today scope and window inset', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = (path) => readFile(new URL('../src/' + path, import.meta.url), 'utf8');
  const app = await source('App.tsx');
  assert.match(app, /ledgerRead\.current\?\.controller\.abort\(\)/);
  assert.match(app, /!signal\.aborted && surfaceVisible\.current && ledgerQuery\.current === query/);
  assert.match(app, /client\.fetchLedgerSummary\(.*\{ signal \}\);\s*if \(!isCurrent\(\)\) return;/);
  assert.match(app, /activeView === 'ledger' \? includeSubagents : true/);
  assert.doesNotMatch(app, /lastPortOpen \|\| !sawExplicitHostStatus/);
  assert.doesNotMatch(app, /void handleRefreshQuotas\(LOCKED_HOST\);\s*void syncFromLoopbackDaemon/);
  const overview = await source('views/OverviewHostsView.tsx');
  const models = overview.slice(overview.indexOf('    const models ='), overview.indexOf('    return { today, cumulative'));
  assert.doesNotMatch(models, /loose\?\.byModel/);
  assert.match(models, /aggregateModels\(todayRecords\)/);
  const ledger = await source('views/QuotaLedgerView.tsx');
  assert.match(ledger, /conversationId: scrubPrivacy\(rec.conversationId\), turnId: scrubPrivacy\(rec.turnId\)/);
  assert.match(ledger, /key: 'cacheWrite', label: '缓存写入'/);
  assert.match(ledger, /cacheWrite=\{analytics.totals.cacheWrite\}/);
  assert.doesNotMatch(await source('styles/workbench.css'), /max-width: 860px/);
});
