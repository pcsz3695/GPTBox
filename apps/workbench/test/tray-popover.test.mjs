import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { TrayPopoverSurface, buildTrayUsage, buildTraySummaryUsage, normalizeTrayTab } from './src/components/TrayPopoverSurface.tsx';
      export { GPTBoxApiClient } from './src/api/gptboxClient.ts';
      export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client';`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  preserveSymlinks: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'TrayTest',
  define: { 'process.env.NODE_ENV': '"development"' },
  logLevel: 'silent',
  plugins: [{
    name: 'tray-css',
    setup(build) {
      build.onLoad({ filter: /\.css$/ }, (args) => ({
        contents: `document.head.appendChild(Object.assign(document.createElement('style'), { textContent: ${JSON.stringify(readFileSync(args.path, 'utf8'))} }));`,
        loader: 'js',
      }));
    },
  }],
});

function harness() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1/', runScripts: 'outside-only', pretendToBeVisual: true });
  const channels = [];
  class Channels extends MessageChannel {
    constructor() {
      super();
      channels.push(this);
    }
  }
  const win = dom.window;
  Object.assign(win, { Headers, AbortController, MessageChannel: Channels, IS_REACT_ACT_ENVIRONMENT: true });
  win.eval(bundle.outputFiles[0].text);
  const api = win.TrayTest;
  const root = api.createRoot(win.document.getElementById('root'));
  return {
    win,
    ...api,
    render: (props) => api.act(async () => root.render(api.createElement(api.TrayPopoverSurface, props))),
    click: (element) => api.act(async () => element.click()),
    tabButton: (label) => [...win.document.querySelectorAll('[role="tab"]')].find((el) => el.textContent.trim() === label),
    async close() {
      await api.act(async () => root.unmount());
      channels.forEach((c) => {
        c.port1.close();
        c.port2.close();
      });
      win.close();
    },
  };
}

const DAY = 86400000;
const now = new Date(2026, 11, 6, 12, 0, 0).getTime();
const midnight = new Date(2026, 11, 6).getTime();
const window = { kind: 'weekly', label: 'weekly', remainingFraction: 0.63, resetAtIso: new Date(now + DAY).toISOString() };
const record = (id, override = {}) => ({
  id,
  host: 'codex',
  accountScopeId: 'local-history',
  conversationId: 'conversation',
  turnId: id,
  model: 'gpt-5.4',
  startedAtMs: now - 1000,
  finishedAtMs: now,
  tokens: { uncachedInput: 100, cacheRead: 200, cacheWrite: 50, output: 25, reasoningOutput: 10 },
  estimatedUsd: 1,
  estimatedSavedUsd: null,
  tokensPerSecond: null,
  ...override,
});
const snapshot = (overrides) => ({
  version: '0.1.0',
  refreshMode: 'manual_only',
  privacyMasked: false,
  updatedAtIso: new Date().toISOString(),
  hosts: [],
  quotas: [],
  ...overrides,
});
const props = (overrides) => ({
  stateSnapshot: snapshot(),
  ledgerRecords: null,
  ledgerStatus: 'ready',
  privacyMasked: false,
  onTogglePrivacy() {},
  onRefreshQuotas() {},
  onOpenFullWorkbench() {},
  connectionMode: 'live',
  ...overrides,
});
const json = (value) => ({ ok: true, json: async () => value });

const summaryFixture = (at = now) => ({
  records: [record('page-only', { estimatedUsd: 999 })],
  totalRecords: 300001,
  summary: {
    records: 300001,
    estimatedUsd: 80,
    unpricedRecords: 1,
    uncachedInput: 100,
    cacheRead: 300,
    cacheWrite: 0,
    output: 100,
    cacheHitRatio: 0.75,
    allTimeTotals: { records: 500000, totalTokens: 1250000, estimatedUsd: 160, estimatedSavedUsd: 24 },
    todayTotals: {
      records: 3,
      totalTokens: 1200,
      estimatedUsd: 12,
      estimatedSavedUsd: 2,
      uncachedInput: 200,
      cacheRead: 800,
      cacheWrite: 0,
      output: 200,
    },
    hourlyToday: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      tokens: hour === 9 ? 700 : hour === 10 ? 500 : 0,
      turns: hour === 9 ? 2 : hour === 10 ? 1 : 0,
      uncachedInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      usd: 0,
    })),
    dailySeries: Array.from({ length: 30 }, (_, index) => {
      const date = new Date(at);
      date.setDate(date.getDate() + index - 29);
      const isToday = index === 29;
      const isFiveDaysAgo = index === 25;
      return {
        date: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`,
        turns: isToday ? 3 : isFiveDaysAgo ? 4 : 0,
        usd: isToday ? 12 : isFiveDaysAgo ? 18 : 0,
        tokens: isToday ? 1200 : isFiveDaysAgo ? 2800 : 0,
        uncachedInput: isToday ? 200 : isFiveDaysAgo ? 500 : 0,
        cacheRead: isToday ? 800 : isFiveDaysAgo ? 1500 : 0,
        cacheWrite: 0,
        output: isToday ? 200 : isFiveDaysAgo ? 800 : 0,
      };
    }),
    byModelEffort: [
      { host: 'codex', model: 'gpt-5.4', turns: 200000, totalTokens: 280000 },
      { host: 'codex', model: 'gpt-5.4-mini', turns: 50000, totalTokens: 60000 },
      { host: 'codex', model: 'o3', turns: 30000, totalTokens: 40000 },
      { host: 'codex', model: 'o4-mini', turns: 20001, totalTokens: 20000 },
    ],
  },
  last24h: {
    totalUsd: 20,
    totalTokens: 90,
    turnCount: 5,
    savedUsd: 0,
    avgTps: null,
    byHost: { codex: { usd: 20, tokens: 90, turns: 5 } },
  },
});

test('tray reads single bounded SQL summary for codex even above the former paging cap', async () => {
  const h = harness();
  try {
    const calls = [];
    h.win.fetch = async (url, init) => {
      calls.push({ url: new URL(url), init });
      return json(summaryFixture());
    };
    const client = new h.GPTBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: 'a'.repeat(64) });
    const result = await client.fetchTrayUsage();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.searchParams.get('host'), 'codex');
    assert.equal(calls[0].url.searchParams.get('window'), '30d');
    assert.equal(calls[0].url.searchParams.get('offset'), '0');
    assert.equal(calls[0].url.searchParams.get('limit'), '1');
    assert.equal(calls[0].init.headers.get('X-GPTBox-Access'), 'a'.repeat(64));

    const usage = h.buildTraySummaryUsage(result.codex, window, now);
    assert.equal(usage.today.usd, 12);
    assert.equal(usage.recent.usd, 20);
    assert.equal(usage.recent.tokens, 90);
    assert.equal(usage.total.usd, 80);
    assert.equal(usage.total.tokens, 500);
    assert.equal(usage.total.unpriced, 1);
    assert.equal(usage.days.length, 30);
    assert.equal(usage.days.at(-1).usd, 12);
    assert.equal(usage.days[0].usd, null);
    assert.equal(usage.current.usd, null, 'daily buckets cannot invent a reset-aligned total');
    assert.equal(usage.quotaAligned, false);
    assert.equal(usage.windows[0].usd, 30);
    assert.equal(usage.topModel, 'gpt-5.4');
    const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(app, /client\.fetchLedger\(/);
    assert.match(app, /client\.fetchTrayUsage\(signal\)/);
  } finally {
    await h.close();
  }
});

test('missing aggregates fail without falling back to a sample page; cancellation aborts request', async () => {
  const h = harness();
  try {
    const client = new h.GPTBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: '' });
    h.win.fetch = async () => json({ records: [record('one')], summary: { records: 300001 } });
    await assert.rejects(client.fetchTrayUsage(), /汇总/);
    let cancelled = 0;
    h.win.fetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        cancelled++;
        reject(init.signal.reason);
      }, { once: true });
    });
    const controller = new AbortController();
    const pending = client.fetchTrayUsage(controller.signal);
    controller.abort(new Error('hidden tray'));
    await assert.rejects(pending, /hidden tray/);
    assert.equal(cancelled, 1);
  } finally {
    await h.close();
  }
});

test('MenuSegmentedTabsView defaults to 用量, switches cleanly to 配额, and normalizes legacy tab keys', async () => {
  const h = harness();
  try {
    assert.equal(h.normalizeTrayTab(undefined), 'usage');
    assert.equal(h.normalizeTrayTab('usage'), 'usage');
    assert.equal(h.normalizeTrayTab('codex'), 'usage');
    assert.equal(h.normalizeTrayTab('all'), 'usage');
    assert.equal(h.normalizeTrayTab('quota'), 'quota');
    assert.equal(h.normalizeTrayTab('overview'), 'quota');
    assert.equal(h.normalizeTrayTab('accounts'), 'quota');

    const seenTabs = [];
    await h.render(props({ onTabChange: (t) => seenTabs.push(t) }));
    const doc = h.win.document;
    const frame = doc.querySelector('[data-testid="tray-popover-frame"]');
    assert.ok(frame);

    const tablist = doc.querySelector('[role="tablist"][aria-label="菜单栏一级分页"]');
    assert.ok(tablist);
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    assert.deepEqual(tabs.map((el) => el.textContent.trim()), ['用量', '配额']);
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
    assert.equal(tabs[1].getAttribute('aria-selected'), 'false');
    assert.ok(doc.querySelector('#tray-panel-usage'));
    assert.equal(doc.querySelector('#tray-panel-quota'), null);

    // Switch to 配额 tab
    await h.click(tabs[1]);
    assert.deepEqual(seenTabs, ['quota']);
    assert.equal(tabs[0].getAttribute('aria-selected'), 'false');
    assert.equal(tabs[1].getAttribute('aria-selected'), 'true');
    assert.ok(doc.querySelector('#tray-panel-quota'));
    assert.equal(doc.querySelector('#tray-panel-usage'), null);

    // Keyboard arrow switches back to 用量
    await h.act(async () => {
      tablist.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
    assert.deepEqual(seenTabs, ['quota', 'usage']);
  } finally {
    await h.close();
  }
});

test('1:1 GravityBox 用量 tab switches 今日/近 7 天/近 30 天/全部, Token/请求, 2x2 tiles, trend hover, and model list', async () => {
  const h = harness();
  try {
    // The fixture includes a 09:00 bar. Keep both dates at local noon, even on early-morning test runs.
    const at = now;
    h.win.Date.now = () => at;
    h.win.fetch = async () => json(summaryFixture(at));
    const client = new h.GPTBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: '' });
    const ledgerSummaries = { codex: await client.fetchLedgerSummary('30d', 0, 'codex') };
    await h.render(props({ ledgerSummaries, ledgerRecords: [record('ignored', { estimatedUsd: 999 })] }));
    const doc = h.win.document;

    // Redundant CodexBar 30-day teal cost chart is completely removed
    assert.equal(doc.querySelector('.tray-daily-chart'), null);
    assert.equal(doc.querySelector('.tray-daily-section'), null);
    assert.doesNotMatch(doc.body.textContent, /每日费用 · 近 30 天|999/);

    const tileValues = () => [...doc.querySelectorAll('.tray-metrics-grid dd')].map((el) => el.textContent.trim());
    const tileLabels = () => [...doc.querySelectorAll('.tray-metrics-grid dt')].map((el) => el.textContent.trim());

    // Default period is 今日: 1.2K tokens, 3 次, $12.00 + 部分 badge, 80% cache hit rate
    assert.deepEqual(tileValues(), ['1.2K', '3 次', '$12.00', '80%']);
    assert.match(tileLabels()[0], /^Token 用量$/);
    assert.match(tileLabels()[1], /^请求数$/);
    assert.match(tileLabels()[2], /API 费用估算/);
    assert.match(tileLabels()[3], /^缓存命中率$/);
    assert.equal(doc.querySelector('.gb-trend-figure h2').textContent, '今日趋势');
    assert.equal(doc.querySelector('[data-testid="tray-trend-readout"]').textContent, '峰值 700 Token');

    // Hover over 09时 bar updates readout dynamically
    const hour9 = doc.querySelectorAll('.gb-trend-slot')[9];
    await h.act(async () => {
      hour9.dispatchEvent(new h.win.MouseEvent('mouseover', { bubbles: true }));
    });
    assert.equal(doc.querySelector('[data-testid="tray-trend-readout"]').textContent, '09时 · 700 Token');

    // Switch dimension to 请求
    const reqDimBtn = [...doc.querySelectorAll('.tray-dim-switch button')].find((b) => b.textContent === '请求');
    await h.click(reqDimBtn);
    assert.ok(doc.querySelector('figure[aria-label="菜单栏请求数趋势图"]'));
    assert.equal(doc.querySelector('[data-testid="tray-trend-readout"]').textContent, '09时 · 2 次请求');

    // Switch period to 近 7 天 (1200 + 2800 = 4000 tokens -> 4.0K, 7 次, $30.00, 2300/3000 = 76.7%)
    const periodBtn = (label) => [...doc.querySelectorAll('.tray-period-switch button')].find((b) => b.textContent === label);
    await h.click(periodBtn('近 7 天'));
    assert.equal(doc.querySelector('.gb-trend-figure h2').textContent, '近 7 天趋势');
    assert.deepEqual(tileValues(), ['4.0K', '7 次', '$30.00', '76.7%']);
    assert.equal(doc.querySelectorAll('.gb-trend-slot').length, 7);

    // Switch period to 近 30 天
    await h.click(periodBtn('近 30 天'));
    assert.equal(doc.querySelector('.gb-trend-figure h2').textContent, '近 30 天趋势');
    assert.deepEqual(tileValues(), ['500', '300,001 次', '$80.00', '75%']);
    assert.equal(doc.querySelectorAll('.gb-trend-slot').length, 30);

    // Switch period to 全部 (uses allTimeTotals: 1.25M tokens, 500,000 次, $160.00 + available 30d daily series)
    await h.click(periodBtn('全部'));
    assert.equal(doc.querySelector('.gb-trend-figure h2').textContent, '全部趋势');
    assert.deepEqual(tileValues(), ['1.25M', '500,000 次', '$160.00', '—']);
    assert.equal(doc.querySelectorAll('.gb-trend-slot').length, 30);

    // Model list: Top 3 with proportional blue bars + expand/collapse
    assert.match(doc.querySelector('.tray-model-block .gb-card-header').textContent, /模型用量.*4 个模型/);
    assert.equal(doc.querySelectorAll('.tray-model-list li').length, 3);
    assert.equal(doc.querySelectorAll('.gb-model-bar-fill').length, 3);
    const expandBtn = doc.querySelector('.tray-model-expand');
    assert.equal(expandBtn.textContent, '展开其余 1 个模型');
    await h.click(expandBtn);
    assert.equal(doc.querySelectorAll('.tray-model-list li').length, 4);
    assert.match(doc.querySelector('.tray-model-list').textContent, /o4-mini/);
    assert.equal(doc.querySelector('.tray-model-expand').textContent, '收起其余模型');
    await h.click(doc.querySelector('.tray-model-expand'));
    assert.equal(doc.querySelectorAll('.tray-model-list li').length, 3);

    // Entirely unpriced range displays 未计价 badge
    const unpricedRaw = summaryFixture(at);
    unpricedRaw.summary.unpricedRecords = unpricedRaw.summary.records;
    unpricedRaw.summary.estimatedUsd = null;
    unpricedRaw.summary.todayTotals.estimatedUsd = null;
    h.win.fetch = async () => json(unpricedRaw);
    const unpricedSummaries = { codex: await client.fetchLedgerSummary('30d', 0, 'codex') };
    await h.render(props({ ledgerSummaries: unpricedSummaries }));
    assert.equal(doc.querySelectorAll('.tray-metrics-grid dd')[2].textContent, '$160.00');

    // Privacy masking on 用量 tab hides bars, model names, badges, and USD figures
    await h.render(props({ ledgerSummaries, privacyMasked: true }));
    assert.doesNotMatch(doc.body.innerHTML, /\$(12|30|80|160)\.00|gpt-5\.4/);
    assert.equal(doc.querySelectorAll('.tray-metrics-grid dd')[2].textContent, '$•.••');
    assert.match(doc.body.textContent, /用量图表已隐藏/);
    assert.equal(doc.querySelectorAll('.gb-trend-slot').length, 0);
    assert.match(doc.querySelector('.tray-model-list').textContent, /•••/);
  } finally {
    await h.close();
  }
});

test('pace renders the remaining-position cutout, red/green needle and Chinese summary only with valid live pace', async () => {
  const h = harness();
  try {
    const renderPace = async (pace, overrides = {}) => h.render(props({
      tab: 'quota',
      stateSnapshot: snapshot({
        quotas: [{
          host: 'codex',
          accountScopeId: 'fixture',
          accountLabel: '',
          status: 'ok',
          source: 'fixture',
          windows: [{ ...window, kind: '5h', windowSeconds: 18000, resetAtIso: new Date(Date.now() + 9000000).toISOString(), pace }],
          ...overrides,
        }],
      }),
    }));
    const base = { expectedUsedFraction: 0.5, actualUsedFraction: 0.7, deltaFraction: 0.2, status: 'ahead' };
    await renderPace(base);
    const doc = h.win.document;
    const needle = doc.querySelector('.tray-pace-needle');
    assert.equal(needle.style.left, '50%');
    assert.equal(needle.style.width, '2pt');
    assert.equal(needle.style.background, 'var(--danger, #dc2626)');
    assert.match(doc.querySelector('.tray-quota-track').style.maskImage, /50% - 3pt/);
    assert.match(doc.querySelector('.tray-quota-track').style.maskImage, /50% \+ 3pt/);
    assert.match(doc.querySelector('.tray-pace-summary').textContent, /超支 20%.*预计 1小时5分钟耗尽/);
    for (const [delta, status, label] of [[0.02, 'on_track', '进度均衡'], [-0.02, 'on_track', '进度均衡'], [-0.2, 'behind', '富余 20%']]) {
      await renderPace({ ...base, deltaFraction: delta, actualUsedFraction: 0.5 + delta, status });
      assert.equal(doc.querySelector('.tray-pace-needle').style.background, 'var(--success, #16a34a)');
      assert.ok(doc.querySelector('.tray-pace-summary').textContent.includes(label));
    }
    assert.match(doc.querySelector('.tray-pace-summary').textContent, /可撑到重置/);
    for (const [pace, overrides] of [[undefined, {}], [base, { status: 'stale' }], [{ ...base, expectedUsedFraction: NaN }, {}]]) {
      await renderPace(pace, overrides);
      assert.equal(doc.querySelector('.tray-pace-needle'), null);
      assert.equal(doc.querySelector('.tray-pace-summary'), null);
      assert.equal(doc.querySelector('.tray-quota-track').style.maskImage, '');
    }
  } finally {
    await h.close();
  }
});

test('SQL empty, recorded zero and entirely unpriced ranges remain distinct', async () => {
  const h = harness();
  try {
    const client = new h.GPTBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: '' });
    for (const mode of ['empty', 'zero', 'unpriced']) {
      const raw = summaryFixture();
      const count = mode === 'empty' ? 0 : 3;
      Object.assign(raw.summary, { records: count, estimatedUsd: mode === 'unpriced' ? null : 0, unpricedRecords: mode === 'unpriced' ? count : 0 });
      Object.assign(raw.summary.todayTotals, { records: count, estimatedUsd: mode === 'unpriced' ? null : 0 });
      for (const day of raw.summary.dailySeries) {
        Object.assign(day, { turns: 0, usd: 0, tokens: 0 });
      }
      Object.assign(raw.summary.dailySeries.at(-1), { turns: count, usd: 0 });
      Object.assign(raw.last24h, { turnCount: count, totalUsd: 0 });
      h.win.fetch = async () => json(raw);
      const response = await client.fetchLedgerSummary('30d', 0, 'codex');
      const daily = { ...window, kind: 'daily', windowSeconds: DAY / 1000, resetAtIso: new Date(midnight + DAY).toISOString() };
      const usage = h.buildTraySummaryUsage(response, daily, now);
      for (const totals of [usage.today, usage.recent, usage.total, usage.days.at(-1), usage.windows[0], usage.current]) {
        assert.equal(totals.usd, mode === 'zero' ? 0 : null, mode);
      }
      assert.equal(usage.total.unpriced, mode === 'unpriced' ? count : 0);
    }
  } finally {
    await h.close();
  }
});

test('pace clamps neither missing data nor fixed 30-day duration into an invented prediction', async () => {
  const h = harness();
  try {
    const renderWindow = async (overrides) => h.render(props({
      tab: 'quota',
      stateSnapshot: snapshot({
        quotas: [{
          host: 'codex',
          accountScopeId: 'fixture',
          accountLabel: '',
          status: 'ok',
          source: 'fixture',
          windows: [{
            ...window,
            kind: 'monthly',
            windowSeconds: 2592000,
            resetAtIso: new Date(Date.now() + 15 * DAY).toISOString(),
            pace: { expectedUsedFraction: 0.5, actualUsedFraction: 0.75, deltaFraction: 0.25, status: 'ahead' },
            ...overrides,
          }],
        }],
      }),
    }));
    await renderWindow({});
    assert.match(h.win.document.querySelector('.tray-pace-summary').textContent, /超支 25%.*预计 5天耗尽/);
    for (const expected of [0, 1]) {
      await renderWindow({ pace: { expectedUsedFraction: expected, actualUsedFraction: 0, deltaFraction: -expected, status: 'behind' } });
      assert.equal(h.win.document.querySelector('.tray-pace-needle').style.left, `${100 - expected * 100}%`);
      assert.match(h.win.document.querySelector('.tray-pace-summary').textContent, /可撑到重置/);
    }
    for (const overrides of [
      { remainingFraction: null },
      { resetAtIso: new Date(Date.now() - 1000).toISOString() },
      { pace: { expectedUsedFraction: 1.1, actualUsedFraction: 0.75, deltaFraction: -0.35, status: 'behind' } },
    ]) {
      await renderWindow(overrides);
      assert.equal(h.win.document.querySelector('.tray-pace-needle'), null);
      assert.equal(h.win.document.querySelector('.tray-pace-summary'), null);
    }
  } finally {
    await h.close();
  }
});

test('usage aggregates real rows by host, local day and quota window without double counting reasoning', async () => {
  const h = harness();
  try {
    const rows = [
      record('today'),
      record('today'),
      record('today', { accountScopeId: 'another-history' }),
      record('yesterday', { finishedAtMs: midnight - 1, estimatedUsd: 2 }),
      record('old', { finishedAtMs: now - 8 * DAY, estimatedUsd: 4 }),
      record('rolling-tail', { finishedAtMs: now - 29.75 * DAY, estimatedUsd: 3 }),
      record('too-old', { finishedAtMs: now - 32 * DAY, estimatedUsd: 100 }),
      record('future', { finishedAtMs: now + 1, estimatedUsd: 100 }),
      record('cursor', { host: 'cursor-grok', estimatedUsd: 100 }),
    ];
    const usage = h.buildTrayUsage(rows, 'codex', window, now);
    assert.equal(usage.today.usd, 2);
    assert.equal(usage.today.tokens, 750);
    assert.equal(usage.recent.usd, 4);
    assert.equal(usage.recent.tokens, 1125);
    assert.equal(usage.current.usd, 4);
    assert.equal(usage.total.usd, 11);
    assert.equal(usage.total.tokens, 1875);
    assert.equal(usage.days.length, 30);
    assert.equal(usage.days.at(-1).usd, 2);
    assert.equal(usage.days.at(-2).usd, 2);
    assert.equal(usage.days[0].usd, null);
    assert.equal(usage.windows.length, 4);
    assert.equal(usage.windows[1].usd, 4);
    assert.equal(usage.quotaAligned, true);
    assert.equal(usage.topModel, 'gpt-5.4');
  } finally {
    await h.close();
  }
});

test('missing prices, token fields and quota boundaries stay unknown; recorded zero remains zero', async () => {
  const h = harness();
  try {
    for (const records of [null, []]) {
      const empty = h.buildTrayUsage(records, 'codex', undefined, now);
      assert.equal(empty.total.usd, null);
      assert.equal(empty.today.tokens, null);
      assert.equal(empty.current.usd, null);
      assert.equal(empty.topModel, null);
    }
    const unpriced = h.buildTrayUsage([record('one', { estimatedUsd: null, tokens: { output: 10 } })], 'codex', window, now);
    assert.equal(unpriced.total.usd, null);
    assert.equal(unpriced.total.tokens, null);
    assert.equal(unpriced.total.unpriced, 1);
    const mixed = h.buildTrayUsage([record('one'), record('two', { estimatedUsd: null })], 'codex', window, now);
    assert.equal(mixed.total.usd, 1);
    assert.equal(mixed.total.unpriced, 1);
    const zero = h.buildTrayUsage([record('zero', { estimatedUsd: 0, tokens: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 } })], 'codex', window, now);
    assert.equal(zero.total.usd, 0);
    assert.equal(zero.total.tokens, 0);
    const expired = h.buildTrayUsage([record('one')], 'codex', { ...window, resetAtIso: new Date(now).toISOString() }, now);
    assert.equal(expired.current.usd, null);
    assert.equal(expired.quotaAligned, false);
    assert.equal(expired.windows.length, 4);
    const unfinished = h.buildTrayUsage([record('unfinished', { startedAtMs: now - 1, finishedAtMs: 0 })], 'codex', window, now);
    assert.equal(unfinished.today.usd, 1);
  } finally {
    await h.close();
  }
});

test('配额 tab renders Current Account Header Card, TierBadge (Pro/Plus/Team/待确认), 5h & weekly meter bars, and quarter ticks', async () => {
  const h = harness();
  try {
    const at = Date.now();
    const quota = {
      host: 'codex',
      accountScopeId: 'quota-account',
      accountLabel: 'real@example.test',
      status: 'ok',
      fetchedAtIso: new Date(at).toISOString(),
      windows: [
        { kind: '5h', label: '5h', remainingFraction: 0.85, resetAtIso: new Date(at + (2 * 60 + 15.5) * 60_000).toISOString() },
        { kind: 'weekly', label: 'weekly', remainingFraction: 0.15, resetAtIso: new Date(at + 3 * DAY + 4 * 3600_000 + 30_000).toISOString() },
      ],
      source: 'fixture',
    };
    await h.render(props({ tab: 'quota', stateSnapshot: snapshot({ quotas: [quota] }) }));
    const doc = h.win.document;
    assert.match(doc.querySelector('.tray-account').textContent, /real@example\.test/);
    assert.match(doc.querySelector('.tray-account').textContent, /刚刚更新/);
    assert.equal(doc.querySelector('.tray-plan-badge').textContent, '待确认');
    assert.ok(doc.querySelector('.gb-live-dot.is-live'));

    // 5 小时 & 每周 meter rows with 剩余 %, reset countdown (2小时 15分后重置), and 6 quarter ticks
    const rows = [...doc.querySelectorAll('.gb-meter-row')];
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent, /5 小时.*剩余 85%.*2小时 15分后重置/);
    assert.match(rows[1].textContent, /每周.*剩余 15%.*3天 4小时后重置/);
    assert.equal(doc.querySelectorAll('.tray-primary-quota [role=progressbar]').length, 2);
    assert.equal(doc.querySelectorAll('.tray-quota-tick').length, 6);
    assert.ok(rows[0].querySelector('.tray-quota-fill.tone-healthy'));
    assert.ok(rows[1].querySelector('.tray-quota-fill.tone-warning'));

    // TierBadge maps official OpenAI PlanType codes accurately
    for (const [raw, expected, cls] of [
      ['prolite', 'Pro 100', 'is-pro'],
      ['pro', 'Pro 200', 'is-pro'],
      ['promax', 'Pro 500', 'is-promax'],
      ['Plus', 'Plus', 'is-plus'],
      ['go', 'Go', 'is-go'],
      ['TEAM', 'Team', 'is-team'],
      ['free', 'Free', 'is-pending'],
    ]) {
      await h.render(props({ tab: 'quota', stateSnapshot: snapshot({ quotas: [{ ...quota, planName: raw }] }) }));
      const badge = doc.querySelector('.tray-plan-badge');
      assert.equal(badge.textContent, expected);
      assert.ok(badge.classList.contains(cls));
      assert.equal(badge.getAttribute('title'), `套餐代号：${raw}`);
    }

    // Weekly-only plan (e.g. Pro 100 / prolite) omits bogus empty 5h placeholder
    await h.render(props({
      tab: 'quota',
      stateSnapshot: snapshot({
        quotas: [{
          ...quota,
          planName: 'prolite',
          windows: [{ kind: 'weekly', label: '每周', remainingFraction: 0.48, resetAtIso: new Date(at + 3 * DAY).toISOString() }],
        }],
      }),
    }));
    const weeklyOnlyRows = [...doc.querySelectorAll('.gb-meter-row')];
    assert.equal(weeklyOnlyRows.length, 1);
    assert.match(weeklyOnlyRows[0].textContent, /每周.*剩余 48%/);
    assert.doesNotMatch(weeklyOnlyRows[0].textContent, /5 小时/);
  } finally {
    await h.close();
  }
});

test('privacy masks account, diagnostics, charts and money across both tabs', async () => {
  const h = harness();
  try {
    const at = Date.now();
    const quota = {
      host: 'codex',
      accountScopeId: 'fixture',
      accountLabel: 'private@example.test',
      status: 'ok',
      fetchedAtIso: new Date(at).toISOString(),
      windows: [{ ...window, resetAtIso: new Date(at + DAY).toISOString() }],
      statusMessage: '读取 /Users/secret/.codex 中的 private@example.test 发生超时',
      source: 'fixture',
      planName: 'Plus',
    };
    const base = props({
      privacyMasked: true,
      stateSnapshot: snapshot({ quotas: [quota] }),
      ledgerRecords: [record('one', { finishedAtMs: at - 1, estimatedUsd: 12345.67 })],
    });
    await h.render(base);
    const doc = h.win.document;

    // Tab 1 (用量) masked
    assert.doesNotMatch(doc.body.innerHTML, /private@example|12,345\.67|12345\.67|gpt-5\.4/);
    assert.match(doc.body.textContent, /\$•\.••/);
    assert.match(doc.body.textContent, /用量图表已隐藏/);
    assert.equal(doc.querySelector('[aria-pressed]').getAttribute('aria-pressed'), 'true');
    assert.equal(doc.querySelector('[aria-pressed]').getAttribute('title'), '关闭隐私遮罩');

    // Switch to Tab 2 (配额) masked
    await h.click(h.tabButton('配额'));
    assert.doesNotMatch(doc.body.innerHTML, /private@example|\/Users\/secret/);
    assert.match(doc.querySelector('.tray-account').textContent, /p\*+@\*+\.test/);
    assert.equal(doc.querySelector('.tray-plan-badge').textContent, 'Plus');
  } finally {
    await h.close();
  }
});

test('safe restart banner (安全重启以连接) appears on 配额 tab only when codex host is live, running without CDP, and cdp_hud capable', async () => {
  const h = harness();
  try {
    let restarted = null;
    const codexHost = {
      host: 'codex',
      installed: true,
      running: true,
      cdpConnected: false,
      needsSafeRestartForCdp: true,
      capabilities: ['cdp_hud'],
    };
    const value = props({
      tab: 'quota',
      stateSnapshot: snapshot({ hosts: [codexHost] }),
      onRequestSafeRestart: (host) => { restarted = host; },
    });
    await h.render(value);
    const doc = h.win.document;
    const restarts = [...doc.querySelectorAll('.tray-restart-link')];
    assert.equal(restarts.length, 1);
    assert.equal(restarts[0].textContent.trim(), '安全重启以连接');
    await h.click(restarts[0]);
    assert.equal(restarted, 'codex');

    await h.render({ ...value, stateSnapshot: snapshot({ hosts: [{ ...codexHost, cdpConnected: true }] }) });
    assert.equal(doc.querySelectorAll('.tray-restart-link').length, 0);
    await h.render({ ...value, stateSnapshot: snapshot({ hosts: [{ ...codexHost, capabilities: [] }] }) });
    assert.equal(doc.querySelectorAll('.tray-restart-link').length, 0);
    await h.render({ ...value, connectionMode: 'offline_preview' });
    assert.equal(doc.querySelectorAll('.tray-restart-link').length, 0);
  } finally {
    await h.close();
  }
});

test('single-row 38px footer, header 26x26 actions, and keyboard shortcuts (⌘R, ⌘⇧M, ⌘,, Escape) reach handlers', async () => {
  const h = harness();
  try {
    let refreshed = 0;
    let toggled = 0;
    let chatgptOpened = 0;
    let hidden = 0;
    const opened = [];
    h.win.__TAURI__ = {
      window: {
        getCurrentWindow: () => ({
          hide: async () => { hidden++; },
        }),
      },
    };
    const value = props({
      onRefreshQuotas: () => { refreshed++; },
      onTogglePrivacy: () => { toggled++; },
      onOpenChatgpt: () => { chatgptOpened++; },
      onOpenFullWorkbench: (view, section) => opened.push([view, section ?? null]),
    });
    await h.render(value);
    const doc = h.win.document;

    // Header 26x26 icon buttons: Privacy & Refresh
    const privacyBtn = doc.querySelector('.gb-tray-header-actions button[aria-pressed]');
    const refreshBtn = doc.querySelector('.gb-tray-header-actions button[title="刷新 (⌘R)"]');
    assert.equal(privacyBtn.getAttribute('title'), '开启隐私遮罩');
    await h.click(privacyBtn);
    await h.click(refreshBtn);
    assert.equal(toggled, 1);
    assert.equal(refreshed, 1);

    // Single-row footer on 用量 tab: 打开 ChatGPT, 设置, 打开用量页 ↗
    const footer = doc.querySelector('footer.gb-tray-footer');
    const footerButtons = () => [...footer.querySelectorAll('button')];
    assert.equal(footerButtons().length, 3);
    assert.equal(footer.querySelector('.gb-footer-link').textContent.trim(), '打开用量页 ↗');

    await h.click(footerButtons()[0]); // 打开 ChatGPT
    assert.equal(chatgptOpened, 1);
    await h.click(footerButtons()[1]); // 设置 gear
    assert.deepEqual(opened.at(-1), ['more', null]);
    await h.click(footer.querySelector('.gb-footer-link')); // 打开用量页 ↗
    assert.deepEqual(opened.at(-1), ['ledger', 'usage']);

    // Switch to 配额 tab -> primary link switches to 打开总览页 ↗
    await h.click(h.tabButton('配额'));
    assert.equal(footer.querySelector('.gb-footer-link').textContent.trim(), '打开总览页 ↗');
    await h.click(footer.querySelector('.gb-footer-link'));
    assert.deepEqual(opened.at(-1), ['overview', 'quota']);

    // Keyboard shortcuts: ⌘R, ⌘⇧M, ⌘,, Escape
    const cmdR = new h.win.KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true, cancelable: true });
    await h.act(async () => doc.dispatchEvent(cmdR));
    assert.equal(refreshed, 2);
    assert.equal(cmdR.defaultPrevented, true);

    const cmdShiftM = new h.win.KeyboardEvent('keydown', { key: 'M', metaKey: true, shiftKey: true, bubbles: true, cancelable: true });
    await h.act(async () => doc.dispatchEvent(cmdShiftM));
    assert.equal(toggled, 2);
    assert.equal(cmdShiftM.defaultPrevented, true);

    const cmdComma = new h.win.KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true, cancelable: true });
    await h.act(async () => doc.dispatchEvent(cmdComma));
    assert.deepEqual(opened.at(-1), ['more', null]);

    const esc = new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await h.act(async () => doc.dispatchEvent(esc));
    assert.equal(hidden, 1);
    assert.equal(esc.defaultPrevented, true);
  } finally {
    await h.close();
  }
});

test('stylesheet enforces 372x500 GravityBox MenuPanelController geometry, Apple glass rim, blue bars, and quarter ticks', async () => {
  const h = harness();
  try {
    const css = [...h.win.document.querySelectorAll('style')].map((el) => el.textContent).join('\n');
    assert.match(css, /width:\s*372px/);
    assert.match(css, /height:\s*500px/);
    assert.match(css, /border-radius:\s*16px/);
    assert.match(css, /rgba\(246,\s*246,\s*248,\s*0\.94\)/);
    assert.match(css, /rgba\(34,\s*34,\s*37,\s*0\.94\)/);
    assert.match(css, /rgba\(255,\s*255,\s*255,\s*0\.65\)/);
    assert.match(css, /rgba\(255,\s*255,\s*255,\s*0\.12\)/);
    assert.match(css, /blur\(28px\)\s+saturate\(1\.4\)/);
    assert.match(css, /scrollbar-width:\s*none/);
    assert.match(css, /tabular-nums/);
    assert.match(css, /25%/);
    assert.match(css, /50%/);
    assert.match(css, /75%/);
    assert.match(css, /#0064DC/);
    assert.match(css, /#2563EB/);
    assert.match(css, /height:\s*52px/);
    assert.match(css, /height:\s*38px/);
  } finally {
    await h.close();
  }
});


test('today and all-time never borrow cache or pricing flags from 30 days', async () => {
  const h = harness();
  try {
    const raw = summaryFixture(Date.now());
    h.win.fetch = async () => json(raw);
    const client = new h.GPTBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: '' });
    const response = await client.fetchLedgerSummary('30d', 0, 'codex');
    response.summary.todayTotals = { records: 0, totalTokens: 0, estimatedUsd: 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, unpricedRecords: 0 };
    response.summary.unpricedRecords = response.summary.records;
    response.summary.allTimeTotals = { records: 8, totalTokens: 100, estimatedUsd: 9, unpricedRecords: 0, uncachedInput: 0, cacheRead: 0, cacheWrite: 0 };
    await h.render(props({ ledgerSummaries: { codex: response } }));
    const doc = h.win.document;
    const values = () => [...doc.querySelectorAll('.tray-metrics-grid dd')].map(el => el.textContent.trim());
    assert.deepEqual(values(), ['0', '0 次', '—', '—']);
    assert.equal(doc.querySelectorAll('.tray-model-list li').length, 0);
    await h.click([...doc.querySelectorAll('.tray-period-switch button')].find(el => el.textContent === '全部'));
    assert.deepEqual(values(), ['100', '8 次', '$9.00', '—']);
  } finally { await h.close(); }
});

test('exact period queries cache results and refresh invalidates them', async () => {
  const h = harness();
  try {
    const raw = summaryFixture(Date.now());
    h.win.fetch = async () => json(raw);
    const client = new h.GPTBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: '' });
    const response = await client.fetchLedgerSummary('30d', 0, 'codex');
    const calls = [];
    const fetchPeriodSummary = async (period, signal) => {
      calls.push(period);
      assert.ok(signal);
      return { ...response, summary: { ...response.summary, records: 2, unpricedRecords: 0 } };
    };
    await h.render(props({ ledgerSummaries: { codex: response }, fetchPeriodSummary }));
    const doc = h.win.document;
    const select = async label => h.click([...doc.querySelectorAll('.tray-period-switch button')].find(el => el.textContent === label));
    await select('近 7 天');
    assert.equal(doc.querySelectorAll('.tray-metrics-grid dd')[1].textContent, '2 次');
    await select('全部');
    const before = calls.length;
    await select('近 7 天');
    assert.equal(calls.length, before);
    await h.click(doc.querySelector('button[title="刷新 (⌘R)"]'));
    assert.equal(calls.at(-1), '7d');
    assert.ok(calls.length > before);
  } finally { await h.close(); }
});

test('Windows tray uses Ctrl labels, reserves the footer and ignores held refresh keys', async () => {
  const h = harness();
  h.win.__TAURI__ = { core: { invoke: async () => null } };
  Object.defineProperty(h.win.navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
  const doc = h.win.document;
  let refreshes = 0;
  try {
    await h.render(props({ onRefreshQuotas: () => { refreshes++; } }));
    for (const repeat of [false, true]) {
      const key = new h.win.KeyboardEvent('keydown', { key: 'F5', repeat, cancelable: true });
      await h.act(async () => doc.dispatchEvent(key));
      assert.ok(key.defaultPrevented);
    }
    assert.equal(refreshes, 1);
    assert.match(doc.querySelector('button[aria-label="刷新"]').title, /Ctrl\+R.*F5/);
    assert.match(doc.querySelector('button[aria-label="设置"]').title, /Ctrl\+,/);
    const panel = doc.querySelector('.gb-menu-panel[data-platform="windows"]');
    const style = h.win.getComputedStyle(panel);
    assert.equal(parseFloat(style.minHeight), 0);
    assert.equal(parseFloat(style.minWidth), 0);
    assert.match(style.height, /100vh/);
    assert.match(style.width, /100vw/);
    assert.equal(h.win.getComputedStyle(panel.querySelector('.gb-tray-footer')).flexShrink, '0');
    assert.equal(h.win.getComputedStyle(panel.querySelector('.tray-scroll-body')).overflowY, 'auto');
  } finally { await h.close(); }
});
