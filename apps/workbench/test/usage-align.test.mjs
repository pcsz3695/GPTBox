import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { GPTBoxApiClient } from './src/api/gptboxClient.ts';
      export { QuotaLedgerView } from './src/views/QuotaLedgerView.tsx';
      export { modelBrand } from './src/components/ModelProviderIcon.tsx';
      export { HOST_META_MAP } from './src/lib/privacyMask.ts';
      export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client';`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)), loader: 'ts',
  },
  bundle: true, preserveSymlinks: true, write: false, platform: 'browser', format: 'iife', globalName: 'UsageAlign',
  define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
});

function harness() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1/', runScripts: 'outside-only' });
  const channels = [];
  class TestMessageChannel extends MessageChannel { constructor() { super(); channels.push(this); } }
  Object.assign(dom.window, { Headers, AbortController, MessageChannel: TestMessageChannel, IS_REACT_ACT_ENVIRONMENT: true });
  dom.window.eval(bundle.outputFiles[0].text);
  const api = dom.window.UsageAlign;
  const root = api.createRoot(dom.window.document.getElementById('root'));
  return {
    win: dom.window, ...api, root,
    render: (props) => api.act(async () => root.render(api.createElement(api.QuotaLedgerView, props))),
    click: (element) => api.act(async () => element.click()),
    close: async () => {
      await api.act(async () => root.unmount());
      channels.forEach((channel) => { channel.port1.close(); channel.port2.close(); });
      dom.window.close();
    },
  };
}

const todayDate = (() => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
})();

const summary = {
  records: 4, uncachedInput: 100, cacheRead: 40, cacheWrite: 15, output: 80,
  reasoningOutput: 8, estimatedUsd: 1.5, estimatedSavedUsd: 0.2, unpricedRecords: 0,
  medianTps: 30, peakTps: 80, tpsSamples: 3, weightedAvgTps: 22,
  byModel: [
    { host: 'codex', model: 'gpt-5.4', turns: 2, totalTokens: 140, uncachedInput: 40, cacheRead: 20, cacheWrite: 10, output: 70, usd: 1, savedUsd: 0, share: 0.6, costShare: 0.7 },
    { host: 'codex', model: 'claude-sonnet', turns: 2, totalTokens: 95, uncachedInput: 60, cacheRead: 20, cacheWrite: 5, output: 10, usd: 0.5, savedUsd: 0, share: 0.4, costShare: 0.3 },
  ],
  byModelEffort: [
    { host: 'codex', model: 'gpt-5.4', effort: 'high', turns: 2, totalTokens: 140, uncachedInput: 40, cacheRead: 20, cacheWrite: 10, output: 70, usd: 1, estimatedUsd: 1, avgTps: 22, tpsSamples: 2, unpricedRecords: 0 },
    { host: 'codex', model: 'gpt-5.4', effort: 'low', turns: 1, totalTokens: 20, uncachedInput: 5, cacheRead: 0, cacheWrite: 0, output: 15, usd: 0.2, estimatedUsd: 0.2, avgTps: 10, tpsSamples: 1, unpricedRecords: 0 },
  ],
  hourlySeries: Array.from({ length: 24 }, (_, hour) => ({ hour, tokens: hour === 9 ? 50 : 0, turns: hour === 9 ? 1 : 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, usd: 0 })),
  dailySeries: [{ date: todayDate, tokens: 50, turns: 1, uncachedInput: 10, cacheRead: 0, cacheWrite: 15, output: 25, usd: 0.2 }],
};

test('model brands follow the model id and the host', async () => {
  const h = harness();
  try {
    assert.equal(h.modelBrand('gpt-5.4'), 'openai');
    assert.equal(h.modelBrand('gemini-2.5-pro'), 'google');
    assert.equal(h.modelBrand('argon-flash'), 'google');
    assert.equal(h.modelBrand('carbon-preview'), 'google');
    assert.equal(h.modelBrand('claude-opus'), 'anthropic');
    assert.equal(h.modelBrand('grok-4'), 'xai');
    assert.equal(h.modelBrand('cursor-small'), 'cursor');
    assert.equal(h.modelBrand('mystery', 'antigravity'), 'google');
    assert.equal(h.modelBrand('mystery', 'codex'), 'openai');
  } finally {
    await h.close();
  }
});

test('usage view renders 1:1 GravityBox composition bar, efficiency cards, model rows, by-effort toggle, custom dates and request log', async () => {
  const h = harness();
  const ranges = [];
  const customs = [];
  const pages = [];
  let copied = '';
  h.win.navigator.clipboard = { writeText: async (text) => { copied = text; } };
  const props = {
    selectedHost: 'all',
    privacyMasked: false,
    windowRange: '30d',
    onWindowRangeChange: (value) => ranges.push(value),
    customRange: { from: '2026-12-01', to: '2026-12-06' },
    onCustomRangeChange: (value) => customs.push(value),
    includeSubagents: true,
    onIncludeSubagentsChange: () => {},
    ledgerRecords: [],
    totalRecords: 4,
    ledgerSummary: summary,
    cursorMeteredUsd: null,
    loading: false,
    onRefresh: () => {},
    fetchEvents: async (query) => {
      pages.push(query);
      return {
        items: [{
          id: 'evt-1', host: 'codex', accountScopeId: 'scope', conversationId: 'conv', turnId: 't',
          model: 'gpt-5.4', effort: 'high', startedAtMs: Date.UTC(2026, 11, 6, 1), finishedAtMs: Date.UTC(2026, 11, 6, 1, 1),
          tokens: { uncachedInput: 11, cacheRead: 22, cacheWrite: 33, output: 44, reasoningOutput: 7 },
          estimatedUsd: 0.42, estimatedSavedUsd: 0, tokensPerSecond: 18,
        }],
        total: 1, hasMore: false, snapshotAtMs: 123,
      };
    },
  };
  const button = (label) => [...h.win.document.querySelectorAll('button')].find((item) => item.textContent.trim() === label || item.getAttribute('aria-label') === label);
  try {
    await h.render(props);
    const text = h.win.document.body.textContent;
    assert.match(text, /缓存写入/);
    assert.match(text, new RegExp(`峰值 ${todayDate.slice(5)} · 50`));
    assert.equal(h.win.document.querySelectorAll('.gb-cache-composition-seg').length, 4);
    assert.match(text, /未缓存输入.*100/);
    assert.match(text, /缓存读取.*40/);
    assert.match(text, /输出.*80/);
    assert.equal(h.win.document.querySelector('.gb-donut')?.getAttribute('width'), '104');
    assert.match(text, /\$1\.00 · 占比 67%/);
    assert.match(text, /读取 40 Token/);
    assert.match(text, /请求数/);
    assert.match(text, /均约 59 \/ 次/);
    assert.match(text, /加权均值 · 3 次/);
    assert.match(text, /缓存节省 \$0\.20/);
    assert.match(text, /模型用量/);
    assert.match(text, /2 个模型/);
    assert.match(text, /2 次请求 · Token 占比 60%/);
    assert.equal(h.win.document.querySelector('.gb-model-row')?.getAttribute('title'), '输入 40 Token，输出 70 Token');
    assert.ok(h.win.document.querySelector('.gb-model-share-bar'));
    assert.equal(h.win.document.querySelector('.gb-model-icon')?.getAttribute('aria-label'), 'OpenAI');

    await h.click(button('按思考档'));
    assert.match(h.win.document.body.textContent, /2 项/);
    assert.match(h.win.document.body.textContent, /gpt-5\.4 · 高/);
    assert.match(h.win.document.body.textContent, /gpt-5\.4 · 低/);
    await h.click(h.win.document.querySelector('.gb-copy-model'));
    assert.equal(copied, 'gpt-5.4');
    assert.match(h.win.document.body.textContent, /已复制/);

    await h.click(button('查看请求明细'));
    assert.equal(h.win.document.querySelector('[role="dialog"]')?.getAttribute('aria-label'), '请求明细');
    assert.match(h.win.document.body.textContent, /33/);
    await h.act(async () => {
      h.win.document.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    assert.equal(h.win.document.querySelector('[role="dialog"]'), null);
    assert.equal(pages[0].limit, 50);
    assert.equal(pages[0].window, '30d');

    await h.click(button('自定义'));
    assert.equal(ranges.at(-1), 'custom');
    await h.render({ ...props, windowRange: 'custom' });
    assert.ok(h.win.document.querySelector('input[aria-label="开始日期"]'));
    await h.click(button('前一天'));
    assert.equal(customs.at(-1).from, '2026-11-30');
    assert.equal(customs.at(-1).to, '2026-12-05');
  } finally {
    await h.close();
  }
});

test('cursor capabilities stay aligned with quota and ledger', async () => {
  const h = harness();
  try {
    assert.equal([...h.HOST_META_MAP['cursor-grok'].expectedCapabilities].join(','), 'quota,ledger');
  } finally {
    await h.close();
  }
});

test('privacy mask hides ledger dollars in the page and in exports', async () => {
  const h = harness();
  const downloads = [];
  h.win.Blob = class CapturedBlob extends h.win.Blob {
    constructor(parts, options) {
      super(parts, options);
      downloads.push(String(parts[0]));
    }
  };
  h.win.URL.createObjectURL = () => 'blob:usage';
  h.win.URL.revokeObjectURL = () => {};
  h.win.HTMLAnchorElement.prototype.click = () => {};
  // Exercise the case where an ISO timestamp contains a test amount (11.234Z).
  const stamp = new Date().setSeconds(11, 234);
  h.win.Date.now = () => stamp;
  const leaked = ['19.37', '4.56', '42.42', '8.88', '1.23', 'zz-secret-model'];
  const record = {
    id: 'evt-secret', host: 'codex', accountScopeId: 'scope-secret', conversationId: 'conv-secret', turnId: 't',
    model: 'zz-secret-model', startedAtMs: stamp, finishedAtMs: stamp,
    tokens: { uncachedInput: 3, cacheRead: 4, cacheWrite: 5, output: 6, reasoningOutput: 0 },
    estimatedUsd: 8.88, estimatedSavedUsd: 1.23, tokensPerSecond: 10,
  };
  const maskedSummary = {
    ...summary,
    estimatedUsd: 19.37,
    estimatedSavedUsd: 4.56,
    byModel: [{ host: 'codex', model: 'zz-secret-model', turns: 2, totalTokens: 18, uncachedInput: 3, cacheRead: 4, cacheWrite: 5, output: 6, usd: 19.37, savedUsd: 4.56, share: 1, costShare: 1 }],
    byModelEffort: [],
  };
  const props = {
    selectedHost: 'all',
    privacyMasked: true,
    windowRange: 'all',
    onWindowRangeChange: () => {},
    ledgerRecords: [record],
    totalRecords: 1,
    ledgerSummary: maskedSummary,
    cursorMeteredUsd: 42.42,
    loading: false,
    onRefresh: () => {},
  };
  const button = (label) => [...h.win.document.querySelectorAll('button')].find((item) => item.textContent.includes(label));
  try {
    await h.render(props);
    const text = h.win.document.body.textContent;
    assert.match(text, /\$•\.••/);
    assert.match(h.win.document.querySelector('.gb-donut').getAttribute('aria-label'), /\$•\.••/);
    for (const secret of leaked) assert.equal(text.includes(secret), false, secret);
    const money = leaked.filter((secret) => secret !== 'zz-secret-model');
    await h.click(button('导出…'));
    await h.click(button('导出 JSON'));
    await h.click(button('导出…'));
    await h.click(button('导出汇总 CSV'));
    await h.click(button('导出…'));
    await h.click(button('导出明细 CSV'));
    assert.equal(downloads.length, 3);
    const json = JSON.parse(downloads[0]);
    assert.equal(json.host, 'codex');
    assert.equal(json.totals.usd, null);
    assert.equal(json.totals.savedUsd, null);
    assert.equal('cursorMeteredUsd' in json, false);
    assert.equal(json.models[0].usd, null);
    assert.equal(json.rows[0].estimatedUsd, null);
    assert.equal(json.rows[0].estimatedSavedUsd, null);
    const csv = downloads[1];
    const events = downloads[2];
    assert.match(csv, /\[已隐藏\]/);
    assert.match(events, /\[已隐藏\]/);
    const timestamp = new Date(stamp).toISOString();
    assert.equal(json.generatedAt, timestamp);
    assert.ok(events.includes(timestamp));
    const jsonFields = downloads[0].replaceAll(timestamp, '');
    const eventFields = events.replaceAll(timestamp, '');
    for (const secret of money) {
      assert.equal(jsonFields.includes(secret), false, secret);
      assert.equal(csv.includes(secret), false, secret);
      assert.equal(eventFields.includes(secret), false, secret);
    }
  } finally {
    await h.close();
  }
});

test('events client forwards search, paging and custom bounds', async () => {
  const h = harness();
  try {
    let requested;
    h.win.fetch = async (url) => {
      requested = new URL(url);
      return { ok: true, json: async () => ({ items: [{ id: 'a', host: 'codex', accountScopeId: 's', model: 'gpt' }], total: 3, hasMore: true, snapshotAtMs: 99 }) };
    };
    const client = new h.GPTBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: 'ab'.repeat(32) });
    const page = await client.fetchLedgerEvents({ from: '2026-12-01', to: '2026-12-06', model: 'gpt', host: 'codex', limit: 200, offset: 200, includeSubagents: false, snapshotAtMs: 50 });
    assert.equal(requested.pathname, '/api/v1/ledger/events');
    assert.equal(requested.searchParams.get('from'), '2026-12-01');
    assert.equal(requested.searchParams.get('to'), '2026-12-06');
    assert.equal(requested.searchParams.get('model'), 'gpt');
    assert.equal(requested.searchParams.get('limit'), '200');
    assert.equal(requested.searchParams.get('offset'), '200');
    assert.equal(requested.searchParams.get('includeSubagents'), 'false');
    assert.equal(requested.searchParams.get('snapshotAtMs'), '50');
    assert.equal(page.hasMore, true);
    assert.equal(page.snapshotAtMs, 99);
    assert.equal(requested.searchParams.has('view'), false);
    await client.fetchLedgerEvents({ freezeInserts: true });
    assert.equal(requested.searchParams.get('view'), 'browse');
  } finally {
    await h.close();
  }
});

test('request log keeps its page on conflict and refreshes the snapshot on demand', async () => {
  const h = harness(), calls = [];
  const doc = h.win.document;
  const click = label => h.click([...doc.querySelectorAll('button')].find(el =>
    el.textContent.trim() === label || el.getAttribute('aria-label') === label));
  let conflict = false;
  const fetchEvents = async q => {
    calls.push(q);
    if (conflict) throw new h.win.Error('账本已变化，请刷新后重试。');
    return {
      items: [{ id: 'test', host: 'codex', accountScopeId: 'test', model: 'test-' + q.offset, startedAtMs: 1, finishedAtMs: 1 }],
      total: 101, hasMore: q.offset < 100, ledgerRevision: 'rev', snapshotAtMs: 100,
    };
  };
  try {
    await h.render({ windowRange: 'all', ledgerSummary: summary, ledgerRecords: [], totalRecords: 101,
      onWindowRangeChange() {}, onRefresh() {}, loading: false, fetchEvents });
    await click('查看请求明细');
    await click('下一页');
    assert.equal(calls.at(-1).freezeInserts, true);
    assert.equal(calls.at(-1).ledgerRevision, 'rev');
    assert.equal(calls.at(-1).offset, 50);
    await click('上一页');
    assert.equal(calls.at(-1).snapshotAtMs, 100);
    await click('下一页');
    conflict = true;
    await click('下一页');
    assert.match(doc.body.textContent, /账本已变化/);
    assert.match(doc.querySelector('.gb-log-table').textContent, /test-50/);
    assert.match(doc.body.textContent, /第 2 \/ 3 页/);
    conflict = false;
    await click('刷新明细');
    assert.equal(calls.at(-1).ledgerRevision, undefined);
    assert.equal(calls.at(-1).snapshotAtMs, undefined);
    assert.equal(calls.at(-1).offset, 0);
    assert.doesNotMatch(doc.body.textContent, /账本已变化/);
  } finally { await h.close(); }
});

test('record-only responses recompute when the include-subagents checkbox changes', async () => {
  const h = harness();
  try {
    const at = Date.now() - 500;
    const record = (id, isSubagent) => ({ id, host: 'codex', accountScopeId: 'scope', conversationId: id, turnId: 't',
      model: id, startedAtMs: at, finishedAtMs: at, isSubagent,
      tokens: { uncachedInput: 100, cacheRead: 20, cacheWrite: 0, output: 10 }, estimatedUsd: 1 });
    const props = { windowRange: 'all', clientSource: 'all', privacyMasked: false, ledgerRecords: [
      record('gpt-main-test', false), record('gpt-worker-test', true),
    ], loading: false, onRefresh() {}, onWindowRangeChange() {} };
    for (const includeSubagents of [true, false, true]) {
      await h.render({ ...props, includeSubagents });
      const rows = [...h.win.document.querySelectorAll('.gb-model-row')].map(node => node.textContent).join(' ');
      assert.match(rows, /gpt-main-test/);
      assert.equal(rows.includes('gpt-worker-test'), includeSubagents);
    }
  } finally { await h.close(); }
});

function speedRecord(id, output, tokensPerSecond, speedOutputTokens) {
  const at = Date.now() - 120_000;
  return {
    id, host: 'codex', accountScopeId: 'scope', conversationId: id, turnId: id, model: 'gpt-test',
    startedAtMs: at, finishedAtMs: at + 100_000,
    tokens: { uncachedInput: 3, cacheRead: 0, cacheWrite: 0, output },
    tokensPerSecond, ...(speedOutputTokens === undefined ? {} : { speedOutputTokens }),
  };
}

function speedCard(doc) {
  return [...doc.querySelectorAll('.gb-subcard')].find(el => el.firstElementChild?.textContent === '输出速率');
}

test('record-only speed divides timed output by matched seconds for both the total and each model', async () => {
  const h = harness();
  const doc = h.win.document;
  const records = [
    speedRecord('text', 1000, 10, 20), // 20 timed tokens over 2 s, despite 100 s of wall time
    { ...speedRecord('native', 60, 60), isSubagent: true }, // 60 tokens over 1 s
    speedRecord('no-time', 500, null),
    speedRecord('zero', 40, 0),
    speedRecord('negative', 40, -1),
    speedRecord('infinite', 40, Infinity),
    speedRecord('no-output', 0, 15),
    speedRecord('no-timed-output', 600, 15, 0),
  ];
  const props = { windowRange: 'all', ledgerSummary: null, ledgerRecords: records, totalRecords: records.length,
    loading: false, onRefresh() {}, onWindowRangeChange() {} };
  try {
    await h.render(props);
    const card = speedCard(doc);
    assert.equal(card.querySelector('strong').textContent, '26.7 tok/s');
    assert.match(card.textContent, /加权均值 · 2 次/);
    assert.match(card.title, /总耗时.*对应计时.*正文.*原生流式.*不含等待/);
    assert.match(doc.querySelector('.gb-model-row').textContent, /26\.7 tok\/s/);
    await h.render({ ...props, includeSubagents: false });
    assert.equal(speedCard(doc).querySelector('strong').textContent, '10.0 tok/s');
    assert.match(speedCard(doc).textContent, /加权均值 · 1 次/);
    await h.render({ ...props, ledgerRecords: records.slice(2) });
    assert.equal(speedCard(doc).querySelector('strong').textContent, '—');
    assert.match(speedCard(doc).textContent, /暂无有效计时样本/);
    assert.doesNotMatch(doc.querySelector('.gb-model-row').textContent, /tok\/s/);
    await h.render(props);
    await h.click([...doc.querySelectorAll('button')].find(el => el.textContent.trim() === '查看请求明细'));
    const table = doc.querySelector('.gb-log-table');
    assert.match(table.querySelector('th:nth-child(8)').title, /正文.*原生流式.*不含等待/);
    const cells = [...table.querySelectorAll('tbody td:nth-child(8)')];
    assert.equal(cells.length, records.length);
    assert.match(cells.find(el => el.textContent === '10.0 tok/s').title, /计入 20 个输出 Token.*不含等待/);
    assert.match(cells.find(el => el.textContent === '60.0 tok/s').title, /计入 60 个输出 Token/);
    assert.equal(cells.filter(el => el.textContent === '—' && el.title.includes('没有有效计时样本')).length, 6);
  } finally { await h.close(); }
});

test('the full summary owns the speed and a zero sample count cannot be replaced by local rows or median', async () => {
  const h = harness();
  const doc = h.win.document;
  const props = { windowRange: 'all', ledgerRecords: [speedRecord('partial', 90, 90)], totalRecords: 4,
    loading: false, onRefresh() {}, onWindowRangeChange() {} };
  try {
    await h.render({ ...props, ledgerSummary: summary });
    assert.equal(speedCard(doc).querySelector('strong').textContent, '22.0 tok/s');
    assert.match(speedCard(doc).textContent, /加权均值 · 3 次/);
    await h.render({ ...props, ledgerSummary: { ...summary, tpsSamples: null } });
    assert.equal(speedCard(doc).querySelector('strong').textContent, '22.0 tok/s');
    assert.doesNotMatch(speedCard(doc).textContent, /1 次|暂无/);
    for (const weightedAvgTps of [null, 0, 22]) {
      await h.render({ ...props, ledgerSummary: { ...summary, tpsSamples: 0, weightedAvgTps } });
      const card = speedCard(doc);
      assert.equal(card.querySelector('strong').textContent, '—');
      assert.match(card.textContent, /暂无有效计时样本/);
      assert.match(card.title, /暂无有效计时样本.*不含等待/);
    }
    await h.render({ ...props, ledgerSummary: { ...summary, weightedAvgTps: null } });
    assert.equal(speedCard(doc).querySelector('strong').textContent, '—');
    assert.doesNotMatch(speedCard(doc).textContent, /加权均值|30\.0|90\.0/);
  } finally { await h.close(); }
});
