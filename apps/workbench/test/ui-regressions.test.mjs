import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { App } from './src/App.tsx';
      export { PricingFeedModal } from './src/components/PricingFeedModal.tsx';
      export { collectLedgerEvents } from './src/api/gptboxClient.ts';
      export { MoreDiagnosticsView } from './src/views/MoreDiagnosticsView.tsx';
      export { SafeRestartModal } from './src/components/SafeRestartModal.tsx';
      export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client';`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  preserveSymlinks: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'UITest',
  loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"development"' },
  logLevel: 'silent',
});

const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const hit = (title = '精确原文', snippet = '😀事实') => ({
  host: 'codex',
  nativeHomeHash: 'account',
  conversationId: 'conversation',
  turnId: 'turn',
  itemId: 'message',
  conversationTitle: title,
  itemKind: 'assistant',
  timestampMs: 1,
  cwd: '/fixture',
  snippet,
});
const evidence = { ...hit(), projection: 'text/v1', startCodePoint: 100, endCodePoint: 103, quote: '😀事实' };
const sourceHit = {
  ...hit(),
  sourceItemId: 'message',
  snippetStartCodePoint: 100,
  itemId: 'gptbox-slice:' + Buffer.from(JSON.stringify(['message', 100])).toString('base64url'),
};
const state = {
  version: '0.1.0',
  refreshMode: 'manual_only',
  privacyMasked: false,
  updatedAtIso: new Date().toISOString(),
  hosts: [],
  quotas: [],
};
const json = (value) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

function harness(query = '') {
  const dom = new JSDOM('<button id="before">before</button><div id="root"></div>', {
    url: 'http://127.0.0.1:5173/' + query,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const channels = [];
  class Channels extends MessageChannel {
    constructor() {
      super();
      channels.push(this);
    }
  }
  const win = dom.window;
  Object.assign(win, {
    Headers,
    Response,
    TextDecoder,
    TextDecoderStream,
    AbortController,
    MessageChannel: Channels,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  win.eval(bundle.outputFiles[0].text);
  const api = win.UITest;
  const root = api.createRoot(win.document.getElementById('root'));
  return {
    win,
    ...api,
    root,
    render: (Component, props = {}) => api.act(async () => root.render(api.createElement(Component, props))),
    tick: (ms = 0) => api.act(async () => { await pause(ms); }),
    button: (text) => [...win.document.querySelectorAll('button')].find((el) => el.textContent.trim() === text),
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

function daemon(h, options = {}) {
  const requests = [];
  const listeners = new Map();
  let stream;
  h.win.__TAURI__ = {
    core: {
      invoke: async (command) => {
        requests.push(command);
        if (command === 'ensure_sidecar_running') {
          return { daemonRunning: true, baseUrl: 'http://127.0.0.1:17321', accessToken: 'aa'.repeat(32) };
        }
        if (command === 'probe_all_hosts') return options.probe ? options.probe.promise : [];
        if (command === 'set_tray_attention') return null;
        if (command === 'get_launch_preferences') {
          return { launchAtLogin: false, autoOpenChatgpt: false, hideDockWhenClosed: true, autoCheckUpdates: true };
        }
        throw new Error(command);
      },
    },
    event: {
      listen: async (name, fn) => {
        listeners.set(name, fn);
        return () => listeners.delete(name);
      },
    },
    window: {
      getCurrentWindow: () => ({
        isVisible: async () => (options.visibility ? options.visibility.promise : options.visible ?? true),
      }),
    },
  };
  h.win.fetch = async (url, init = {}) => {
    const request = new URL(url);
    requests.push(request.pathname);
    if (request.pathname.endsWith('/events')) {
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller;
          init.signal.addEventListener('abort', () => {
            try { controller.close(); } catch { /* Already disconnected. */ }
          }, { once: true });
        },
      }));
    }
    if (request.pathname.endsWith('/state')) return options.stateFetch ? options.stateFetch() : json(state);
    if (request.pathname.endsWith('/ledger/summary')) {
      return options.ledgerFetch
        ? options.ledgerFetch(request, init)
        : json({ records: [], summary: { records: 0, byModelEffort: [] }, cursorMeteredUsd: null });
    }
    if (request.pathname.endsWith('/ledger/refresh')) return options.reindex ? options.reindex() : json({});
    if (request.pathname.endsWith('/quotas/refresh')) return options.refreshQuotas ? options.refreshQuotas(request, init) : json(state);
    if (request.pathname.endsWith('/cdp/status')) return json({ hosts: [] });
    if (request.pathname.endsWith('/settings')) return options.settingsFetch ? options.settingsFetch(request, init) : json({});
    if (request.pathname.endsWith('/proxy')) return json({ mode: 'off', manualUrl: '', status: 'off', effectiveUrl: null, message: '关闭', diagnostics: { httpUrl: null, httpsUrl: null, socksUrl: null, pacUrl: null, exceptions: [] } });
    if (request.pathname.endsWith('/maintenance/scan')) return json({ ok: true, retentionDays: 7, entries: [], protectedEntries: [], snapshots: [], composition: { releasableCacheBytes: 0, slimmableLogBytes: 0, protectedBytes: 0 }, releasableBytes: 0 });
    throw new Error(request.pathname);
  };
  return {
    requests,
    emit: (name, value) => listeners.get(name)?.({ payload: value }),
    disconnect: () => stream.close(),
    sse: (name) => stream.enqueue(new TextEncoder().encode(`event: ${name}\ndata: {}\n\n`)),
  };
}

test('restart modal preserves native string diagnostics, Escape closes and focus returns', async () => {
  const h = harness();
  let closed = 0;
  try {
    h.win.document.getElementById('before').focus();
    await h.render(h.SafeRestartModal, {
      host: 'codex',
      onClose: () => { closed++; },
      onConfirmRestart: async () => { throw '签名与当前应用不匹配'; },
    });
    assert.equal(h.win.document.activeElement.textContent, '取消');
    assert.match(h.win.document.body.textContent, /开启对话状态栏 \(HUD\)/);
    assert.doesNotMatch(h.win.document.body.textContent, /中文界面/);
    await h.act(async () => [...h.win.document.querySelectorAll('button')].find((b) => b.textContent.startsWith('安全重启')).click());
    assert.equal(h.win.document.querySelector('[role=alert]').textContent, '签名与当前应用不匹配');
    await h.act(async () => h.win.document.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    assert.equal(closed, 1);
    await h.render(h.SafeRestartModal, { host: null, onClose() {}, onConfirmRestart: async () => {} });
    assert.equal(h.win.document.activeElement.id, 'before');
  } finally {
    await h.close();
  }
});

test('native probes run alongside daemon requests and hidden tray waits for show', async () => {
  const h = harness('?view=ledger');
  const probe = deferred();
  const d = daemon(h, { probe });
  try {
    await h.render(h.App);
    await h.tick();
    assert.ok(d.requests.includes('probe_all_hosts'));
    assert.ok(d.requests.includes('/api/v1/state'), 'state request must not wait for probe');
    await h.act(async () => probe.resolve([]));
    await h.tick();
    assert.match(h.win.document.body.textContent, /API 费用估算/);
  } finally {
    await h.close();
  }

  const tray = harness('?surface=tray');
  const td = daemon(tray, { visible: false });
  try {
    await tray.render(tray.App);
    await tray.tick();
    assert.equal(td.requests.length, 0);
    await tray.act(async () => td.emit('gptbox://tray-visibility', true));
    await tray.tick();
    assert.ok(td.requests.includes('/api/v1/state'));
    await tray.act(async () => td.emit('gptbox://tray-visibility', false));
    const before = td.requests.length;
    await tray.act(async () => td.emit('gptbox://refresh-quotas', null));
    await tray.tick();
    assert.equal(td.requests.length, before);
  } finally {
    await tray.close();
  }
});

test('stream disconnect invalidates an older in-flight state response', async () => {
  const h = harness('?view=overview');
  const options = {};
  const d = daemon(h, options);
  try {
    await h.render(h.App);
    await h.tick();
    const pending = deferred();
    options.stateFetch = () => pending.promise;
    await h.act(async () => d.sse('quotas'));
    await h.tick(100);
    await h.act(async () => d.disconnect());
    await h.act(async () => pending.resolve(json(state)));
    assert.equal(h.win.document.querySelector('.gb-brand-dot')?.getAttribute('aria-label'), '等待本机服务…');
    assert.match(h.win.document.body.textContent, /本地服务未连接/);
  } finally {
    await h.close();
  }
});

test('new tray visibility event wins over a delayed initial visibility query', async () => {
  const h = harness('?surface=tray');
  const visibility = deferred();
  const d = daemon(h, { visibility });
  try {
    await h.render(h.App);
    await h.tick();
    await h.act(async () => d.emit('gptbox://tray-visibility', true));
    await h.tick();
    await h.act(async () => visibility.resolve(false));
    await h.tick();
    const before = d.requests.filter((path) => path === '/api/v1/state').length;
    await h.act(async () => d.sse('quotas'));
    await h.tick(100);
    assert.ok(d.requests.filter((path) => path === '/api/v1/state').length > before);
  } finally {
    await h.close();
  }
});

test('App keyboard shortcuts (⌘1 总览, ⌘2 用量, ⌘, 设置, ⌘R 刷新) and legacy URL fallback work cleanly', async () => {
  const h = harness('?view=accounts');
  const refreshes = [];
  daemon(h, {
    refreshQuotas: (_req, init) => {
      refreshes.push(JSON.parse(init.body));
      return json(state);
    },
  });
  try {
    await h.render(h.App);
    await h.tick();
    // Legacy `?view=accounts` falls back cleanly to 总览
    assert.equal(h.win.document.querySelector('.gb-page-title').textContent, '总览');

    await h.act(async () => h.win.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: '2', metaKey: true, bubbles: true })));
    assert.equal(h.win.document.querySelector('.gb-page-title').textContent, '用量');

    await h.act(async () => h.win.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true })));
    assert.equal(h.win.document.querySelector('.gb-page-title').textContent, '设置');

    await h.act(async () => h.win.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: '1', metaKey: true, bubbles: true })));
    assert.equal(h.win.document.querySelector('.gb-page-title').textContent, '总览');

    await h.act(async () => h.win.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true })));
    await h.tick();
    assert.deepEqual(refreshes.at(-1), { host: 'codex', interactive: true });
  } finally {
    await h.close();
  }
});

function makeTraySummaryPayload(usdTotal) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dailySeries = Array.from({ length: 30 }, (_, idx) => {
    const dt = new Date(today);
    dt.setDate(dt.getDate() - (29 - idx));
    const date = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    const isToday = idx === 29;
    return {
      date,
      tokens: isToday ? 4002 : 0,
      uncachedInput: isToday ? 2001 : 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: isToday ? 2001 : 0,
      usd: isToday ? usdTotal : 0,
      turns: isToday ? 2001 : 0,
    };
  });
  return {
    records: [],
    totalRecords: 2001,
    last24h: {
      totalUsd: usdTotal,
      savedUsd: 0,
      totalTokens: 4002,
      avgTps: 42,
      turnCount: 2001,
      byHost: { codex: { usd: usdTotal, tokens: 4002, turns: 2001 } },
    },
    summary: {
      records: 2001,
      uncachedInput: 2001,
      cacheRead: 0,
      cacheWrite: 0,
      output: 2001,
      reasoningOutput: 0,
      estimatedUsd: usdTotal,
      estimatedSavedUsd: 0,
      unpricedRecords: 0,
      medianTps: 42,
      peakTps: 50,
      byModelEffort: [],
      hourlyToday: [],
      dailySeries,
      byModel: [],
      cacheHitRatio: 0,
      weightedAvgTps: 42,
      allTimeTotals: { records: 2001, totalTokens: 4002, estimatedUsd: usdTotal, estimatedSavedUsd: 0 },
      todayTotals: {
        records: 2001,
        totalTokens: 4002,
        uncachedInput: 2001,
        cacheRead: 0,
        cacheWrite: 0,
        output: 2001,
        estimatedUsd: usdTotal,
        estimatedSavedUsd: 0,
      },
    },
    cursorMeteredUsd: null,
  };
}

test('tray App uses single-host codex SQL 30-day summary + last24h without paging rows and scans locally on usage refresh', async () => {
  const h = harness('?surface=tray&tab=codex');
  const queries = [];
  let cost = 2001;
  const d = daemon(h, {
    ledgerFetch: async (request) => {
      queries.push(new URL(request));
      return json(makeTraySummaryPayload(cost));
    },
  });
  try {
    await h.render(h.App);
    await h.tick();
    assert.equal(h.win.document.querySelector('h1').textContent, 'GPTBox');
    const costTile = () => h.win.document.querySelectorAll('.tray-metrics-grid dd')[2].textContent;
    assert.equal(costTile(), '$2,001.00');
    assert.equal(queries.length, 1);
    assert.equal(queries[0].searchParams.get('host'), 'codex');
    assert.equal(queries[0].searchParams.get('window'), '30d');
    assert.equal(queries[0].searchParams.get('limit'), '1');
    assert.equal(queries[0].searchParams.get('view'), 'tray');
    assert.equal(queries[0].searchParams.get('offset'), '0');
    cost = 4002;
    const refreshBtn = [...h.win.document.querySelectorAll('.tray-action-list button')].find((btn) =>
      btn.textContent.trim().startsWith('刷新'),
    );
    await h.act(async () => refreshBtn.click());
    await h.tick();
    assert.equal(costTile(), '$4,002.00');
    assert.ok(d.requests.includes('/api/v1/ledger/refresh'));
    assert.ok(!d.requests.includes('/api/v1/quotas/refresh'));
  } finally {
    await h.close();
  }
});

test('failed tray ledger refresh clears previous totals and leaves an actionable unknown state', async () => {
  const h = harness('?surface=tray&tab=codex');
  let failed = false;
  const d = daemon(h, {
    ledgerFetch: async () => {
      if (failed) throw new Error('ledger unavailable');
      return json(makeTraySummaryPayload(12.34));
    },
  });
  try {
    await h.render(h.App);
    await h.tick();
    const costTile = () => h.win.document.querySelectorAll('.tray-metrics-grid dd')[2].textContent;
    assert.equal(costTile(), '$12.34');
    failed = true;
    await h.act(async () => d.sse('index'));
    await h.tick(100);
    assert.equal(costTile(), '—');
    assert.match(h.win.document.querySelector('.tray-ledger-status').textContent, /用量暂未读取完整，请刷新重试/);
    assert.doesNotMatch(h.win.document.querySelector('.tray-scroll-body').textContent, /12\.34/);
  } finally {
    await h.close();
  }
});

test('hiding the tray cancels a pending full-ledger read without replacing a later refresh', async () => {
  const h = harness('?surface=tray&tab=codex');
  const pending = deferred();
  let signal;
  let calls = 0;
  const d = daemon(h, {
    ledgerFetch: async (_request, init) => {
      if (++calls === 1) {
        signal = init.signal;
        return pending.promise;
      }
      return json(makeTraySummaryPayload(0));
    },
  });
  try {
    await h.render(h.App);
    await h.tick();
    assert.ok(signal);
    await h.act(async () => d.emit('gptbox://tray-visibility', false));
    assert.equal(signal.aborted, true);
    await h.act(async () => d.emit('gptbox://tray-visibility', true));
    await h.tick();
    await h.act(async () =>
      pending.resolve(
        json({
          records: [{
            id: 'old',
            host: 'codex',
            accountScopeId: 'history',
            model: 'fixture',
            finishedAtMs: Date.now() - 1000,
            estimatedUsd: 999,
            tokens: { uncachedInput: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
          }],
          summary: { records: 1 },
        }),
      ),
    );
    await h.tick();
      assert.equal(h.win.document.querySelectorAll('.tray-metrics-grid dd')[2].textContent, '$0.00');
      assert.doesNotMatch(h.win.document.querySelector('.tray-scroll-body').textContent, /999/);
    } finally {
      await h.close();
    }
  });

test('Settings view strictly renders 4 GravityBox sections, proxy controls, maintenance summary and unobtrusive service row', async () => {
  const h = harness();
  let hudSaved = null;
  let refreshModeSaved = null;
  let privacyToggled = 0;
  let pricingOpened = 0;
  let restartHost = null;
  let retried = 0;
  const proxySaves = [];

  h.win.fetch = async (url) => {
    const req = new URL(url);
    if (req.pathname.endsWith('/maintenance/scan')) {
      return json({
        ok: true,
        retentionDays: 7,
        entries: [],
        protectedEntries: [],
        snapshots: [],
        composition: { releasableCacheBytes: 4096, slimmableLogBytes: 0, protectedBytes: 1024 },
        releasableBytes: 4096,
      });
    }
    throw new Error(req.pathname);
  };

  const baseProps = {
    stateSnapshot: {
      ...state,
      hosts: [
        {
          host: 'codex',
          installed: true,
          running: true,
          cdpConnected: false,
          needsSafeRestartForCdp: true,
          capabilities: ['cdp_hud'],
        },
      ],
    },
    privacyMasked: false,
    onTogglePrivacy: () => { privacyToggled += 1; },
    interfaceSettings: { hudEnabled: true },
    onChangeInterfaceSetting: async (key, enabled) => { hudSaved = [key, enabled]; },
    onChangeRefreshMode: async (mode) => { refreshModeSaved = mode; },
    connectionLive: true,
    lastSyncError: null,
    loopbackBaseUrl: 'http://127.0.0.1:17321',
    onRetry: () => { retried += 1; },
    authBaseInput: 'http://127.0.0.1:17321',
    authTokenInput: 'ab'.repeat(32),
    authError: '',
    onAuthBaseChange() {},
    onAuthTokenChange() {},
    onApplyAuth(e) { e.preventDefault(); },
    onRequestSafeRestart: (host) => { restartHost = host; },
    onOpenPricing: () => { pricingOpened += 1; },
    loadProxy: async () => ({
      mode: 'off',
      manualUrl: '',
      status: 'off',
      effectiveUrl: null,
      message: '关闭',
      diagnostics: { httpUrl: null, httpsUrl: null, socksUrl: null, pacUrl: null, exceptions: [] },
    }),
    saveProxy: async (body) => {
      proxySaves.push(body);
      return {
        mode: body.mode,
        manualUrl: body.manualUrl ?? '',
        status: body.mode === 'off' ? 'off' : 'active',
        effectiveUrl: body.manualUrl ?? 'http://127.0.0.1:7890',
        message: '已应用代理',
        diagnostics: { httpUrl: null, httpsUrl: null, socksUrl: null, pacUrl: null, exceptions: [] },
      };
    },
  };

  try {
    await h.render(h.MoreDiagnosticsView, baseProps);
    await h.tick(30);

    const headings = [...h.win.document.querySelectorAll('.gb-pref-heading')].map((el) => el.textContent.trim());
    assert.deepEqual(headings, ['ChatGPT 增强', '配额与计费', '网络', '通用与维护']);

    const bodyText = h.win.document.body.textContent;
    assert.match(bodyText, /在 ChatGPT\.app 工作区输入框下方显示轮次、Token、速率与上下文水位/);
    assert.match(bodyText, /隐藏账号邮箱、会话标识与费用金额/);
    assert.match(bodyText, /同步公开 OpenAI \/ GPT 模型费率、自定义单价或补算历史账单/);
    assert.match(bodyText, /代理转发（免 TUN）/);
    assert.match(bodyText, /登录时启动/);
    assert.match(bodyText, /启动时自动打开 ChatGPT/);
    assert.match(bodyText, /关闭窗口隐藏 Dock 图标/);
    assert.match(bodyText, /可释放 4 KB/);

    // Connected service row is quiet: green status + 本机服务已连接 + 高级 button, hiding URL & reconnect
    assert.match(bodyText, /本机服务已连接/);
    assert.equal(bodyText.includes('http://127.0.0.1:17321'), false);
    assert.equal(h.button('重新连接'), undefined);

    // Reveal advanced service controls
    await h.act(async () => h.button('高级').click());
    assert.equal(h.win.document.body.textContent.includes('http://127.0.0.1:17321'), true);
    assert.ok(h.button('重新连接'));
    assert.ok(h.button('填写连接口令'));

    // Toggle HUD, safe restart, refresh mode, privacy, pricing, and proxy
    await h.act(async () => h.win.document.querySelector('[aria-label="对话状态栏"]').click());
    assert.deepEqual(hudSaved, ['hudEnabled', false]);

    await h.act(async () => h.button('安全重启以连接').click());
    assert.equal(restartHost, 'codex');

    await h.act(async () => h.button('自适应').click());
    assert.equal(refreshModeSaved, 'adaptive');

    await h.act(async () => h.win.document.querySelector('[aria-label="隐私模式"]').click());
    assert.equal(privacyToggled, 1);

    await h.act(async () => h.button('价格基准…').click());
    assert.equal(pricingOpened, 1);

    await h.act(async () => h.button('跟随系统').click());
    await h.tick();
    assert.deepEqual(JSON.parse(JSON.stringify(proxySaves.at(-1))), { mode: 'system' });

    await h.act(async () => h.button('手动指定').click());
    const proxyInput = h.win.document.querySelector('input[aria-label="手动代理地址"]');
    assert.ok(proxyInput);
    await h.act(async () => {
      const setter = Object.getOwnPropertyDescriptor(h.win.HTMLInputElement.prototype, 'value').set;
      setter.call(proxyInput, 'http://127.0.0.1:7890');
      proxyInput.dispatchEvent(new h.win.Event('input', { bubbles: true }));
      proxyInput.dispatchEvent(new h.win.Event('change', { bubbles: true }));
    });
    await h.act(async () => h.button('应用').click());
    await h.tick();
    assert.deepEqual(JSON.parse(JSON.stringify(proxySaves.at(-1))), { mode: 'manual', manualUrl: 'http://127.0.0.1:7890' });

    // Disconnected service row automatically expands 重新连接 + error message
    await h.render(h.MoreDiagnosticsView, {
      ...baseProps,
      connectionLive: false,
      lastSyncError: '后台响应超时，请稍后重试',
    });
    assert.match(h.win.document.body.textContent, /本机服务未连接/);
    assert.match(h.win.document.body.textContent, /后台响应超时，请稍后重试/);
    assert.ok(h.button('重新连接'));
    await h.act(async () => h.button('重新连接').click());
    assert.equal(retried, 1);
  } finally {
    await h.close();
  }
});

test('desktop capability grants start-dragging and internal-toggle-maximize for overlay titlebar', async () => {
  const { readFileSync } = await import('node:fs');
  const cap = JSON.parse(readFileSync(new URL('../../desktop/src-tauri/capabilities/default.json', import.meta.url), 'utf8'));
  assert.ok(cap.permissions.includes('core:window:allow-start-dragging'));
  assert.ok(cap.permissions.includes('core:window:allow-internal-toggle-maximize'));
});

test('reopening the tray popover keeps previous summary visible while revalidating in background', async () => {
  const h = harness('?surface=tray&tab=usage');
  const second = deferred();
  let calls = 0;
  const d = daemon(h, {
    ledgerFetch: async () => {
      calls += 1;
      if (calls === 1) return json(makeTraySummaryPayload(12.34));
      return second.promise;
    },
  });
  try {
    await h.render(h.App);
    await h.tick();
    const costTile = () => h.win.document.querySelectorAll('.tray-metrics-grid dd')[2]?.textContent;
    assert.equal(costTile(), '$12.34');
    await h.act(async () => d.emit('gptbox://tray-visibility', false));
    await h.act(async () => d.emit('gptbox://tray-visibility', true));
    await h.tick();
    // Stale-while-revalidate: previous summary stays visible instead of flashing back to '—'
    assert.equal(costTile(), '$12.34');
    await h.act(async () => second.resolve(json(makeTraySummaryPayload(18.5))));
    await h.tick();
    assert.equal(costTile(), '$18.50');
  } finally {
    await h.close();
  }
});

test('usage refresh waits for local indexing and blocks export on failure without contacting quota', async () => {
  const h = harness('?view=ledger');
  const pending = deferred();
  const options = { reindex: () => pending.promise };
  const d = daemon(h, options);
  try {
    await h.render(h.App);
    await h.tick();
    const start = d.requests.length;
    await h.act(async () => h.button('刷新').click());
    assert.deepEqual(d.requests.slice(start), ['/api/v1/ledger/refresh']);
    assert.equal(h.button('导出…').disabled, true);
    await h.act(async () => pending.resolve(json({})));
    await h.tick();
    assert.ok(d.requests.slice(start).includes('/api/v1/ledger/summary'));
    assert.equal(h.button('导出…').disabled, false);
    options.reindex = async () => { throw new Error('unavailable'); };
    await h.act(async () => h.win.dispatchEvent(new h.win.KeyboardEvent('keydown', { key: 'r', metaKey: true })));
    await h.tick();
    assert.match(h.win.document.body.textContent, /本机用量扫描失败/);
    assert.equal(h.button('导出…').disabled, true);
    assert.ok(!d.requests.includes('/api/v1/quotas/refresh'));
  } finally { await h.close(); }
});

test('pricing preview respects privacy and only confirms the displayed revision', async () => {
  const h = harness();
  const calls = [];
  const client = {
    fetchPricing: async () => ({ models: [], pending: [], warnings: [], rollback: { available: true } }),
    previewRevalue: async () => ({ changedCount: 1, unpricedCount: 0, previewId: 'p1',
      summary: 'before $123.45', diffs: [{ id: 'x', model: 'gpt', beforeUsd: 123.45, afterUsd: 999.12 }] }),
    applyRevalue: async (...args) => { calls.push(args); return { applied: true }; },
    rollbackRevalue: async () => ({ summary: 'restored $123.45' }),
  };
  const props = { open: true, onClose() {}, privacyMasked: true, client };
  try {
    await h.render(h.PricingFeedModal, props);
    await h.act(async () => h.button('重估全部').click());
    assert.match(h.win.document.body.textContent, /金额已隐藏/);
    assert.doesNotMatch(h.win.document.body.textContent, /123\.45|999\.12/);
    await h.render(h.PricingFeedModal, { ...props, privacyMasked: false });
    assert.match(h.win.document.body.textContent, /123\.45/);
    await h.act(async () => h.button('确认写入').click());
    assert.deepEqual(calls, [['force_all', 'p1']]);
    await h.render(h.PricingFeedModal, props);
    await h.act(async () => h.button('撤回上次重估').click());
    assert.doesNotMatch(h.win.document.body.textContent, /123\.45/);
  } finally { await h.close(); }
});

test('export rejects duplicate, partial, oversized and mixed-revision pages', async () => {
  const h = harness();
  try {
    const first = { items: [{ id: 'a', host: 'codex', accountScopeId: 's' }], total: 2, hasMore: true, snapshotAtMs: 100, ledgerRevision: 'v1' };
    const second = { ...first, items: [{ ...first.items[0], id: 'b' }], hasMore: false };
    const collect = (last) => h.collectLedgerEvents(async q => {
      if (!q.offset) return first;
      assert.equal(q.ledgerRevision, 'v1');
      assert.equal(q.snapshotAtMs, 100);
      return last;
    }, { window: 'today', ledgerRevision: 'v1' }, 2);
    assert.equal((await collect(second)).length, 2);
    for (const patch of [{ items: first.items }, { items: [] }, { total: 4 }, { ledgerRevision: 'v2' }, { snapshotAtMs: 101 }])
      await assert.rejects(collect({ ...second, ...patch }), /不一致/);
    await assert.rejects(h.collectLedgerEvents(async () => ({ ...first, total: 200001 }), {}), /20 万/);
  } finally { h.close(); }
});

test('desktop reads the ledger exactly once after the native handshake, and only on a page that uses it', async () => {
  const h = harness('?view=ledger');
  const ready = deferred();
  const requests = [];
  const d = daemon(h, {
    ledgerFetch: (url, init) => {
      requests.push([url.searchParams.get('window'), init.headers.has('X-GPTBox-Access')]);
      return json(makeTraySummaryPayload(12.34));
    },
  });
  const invoke = h.win.__TAURI__.core.invoke;
  h.win.__TAURI__.core.invoke = async (command, args) => {
    if (command === 'ensure_sidecar_running') await ready.promise;
    return invoke(command, args);
  };
  try {
    await h.render(h.App);
    await h.tick();
    assert.deepEqual(requests, []);
    await h.act(async () => ready.resolve());
    await h.tick();
    assert.deepEqual(requests, [['today', true]]);
    await h.act(async () => d.emit('gptbox://workbench-view', 'more'));
    await h.act(async () => d.sse('index'));
    await h.tick(120);
    await h.act(async () => d.emit('gptbox://workbench-view', 'about'));
    await h.tick();
    assert.equal(requests.length, 1);
    await h.act(async () => d.emit('gptbox://workbench-view', 'ledger'));
    await h.tick();
    assert.deepEqual(requests, [['today', true], ['today', true]]);
  } finally { await h.close(); }
});

test('quota and settings never reload ledger, mixed bursts keep one index refresh on each surface', async () => {
  for (const surface of ['?view=overview', '?surface=tray&tab=usage']) {
    const h = harness(surface);
    const d = daemon(h, { ledgerFetch: () => json(makeTraySummaryPayload(12.34)) });
    const count = (path) => d.requests.filter((name) => name === '/api/v1/' + path).length;
    const send = async (...events) => {
      await h.act(async () => events.forEach((event) => d.sse(event)));
      await h.tick(120);
    };
    try {
      await h.render(h.App);
      await h.tick();
      assert.equal(count('ledger/summary'), 1);
      const initial = count('state');
      await send('quotas', 'settings', 'refresh-error');
      assert.equal(count('state'), initial + 1);
      assert.equal(count('ledger/summary'), 1);
      await send('index', 'index', 'quotas');
      assert.equal(count('state'), initial + 2);
      assert.equal(count('ledger/summary'), 2);
      await send('settings', 'index');
      assert.equal(count('state'), initial + 3);
      assert.equal(count('ledger/summary'), 3);
      await send('index');
      assert.equal(count('state'), initial + 3);
      assert.equal(count('ledger/summary'), 4);
    } finally { await h.close(); }
  }
});

test('changing a filter aborts the old request, and a quota refresh does not discard the active ledger result', async () => {
  const h = harness('?view=ledger');
  const old = deferred();
  const current = deferred();
  const reads = [];
  const d = daemon(h, {
    ledgerFetch: (url, init) => {
      const range = url.searchParams.get('window');
      reads.push({ range, signal: init.signal });
      if (range === '7d') return old.promise;
      if (range === '30d') return current.promise;
      return json(makeTraySummaryPayload(11.22));
    },
  });
  try {
    await h.render(h.App);
    await h.tick();
    await h.act(async () => h.button('近 7 天').click());
    await h.act(async () => h.button('近 30 天').click());
    assert.deepEqual(reads.map((r) => r.range), ['today', '7d', '30d']);
    assert.equal(reads[1].signal.aborted, true);
    await h.act(async () => d.sse('quotas'));
    await h.tick(120);
    assert.equal(reads[2].signal.aborted, false);
    assert.equal(reads.length, 3);
    await h.act(async () => current.resolve(json(makeTraySummaryPayload(77.88))));
    await h.tick();
    assert.match(h.win.document.body.textContent, /77\.88/);
    await h.act(async () => old.resolve(json(makeTraySummaryPayload(55.66))));
    await h.tick();
    assert.match(h.win.document.body.textContent, /77\.88/);
    assert.doesNotMatch(h.win.document.body.textContent, /55\.66/);
    assert.equal(h.button('导出…').disabled, false);
  } finally { await h.close(); }
});

test('Windows refresh keys update the current view once without reloading the webview', async () => {
  const h = harness();
  Object.defineProperty(h.win.navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
  const d = daemon(h);
  const keydown = async (key, modifiers = {}) => {
    const event = new h.win.KeyboardEvent('keydown', { key, ...modifiers, bubbles: true, cancelable: true });
    await h.act(async () => h.win.dispatchEvent(event));
    return event.defaultPrevented;
  };
  try {
    await h.render(h.App);
    await h.tick();
    assert.ok(await keydown('r', { ctrlKey: true }));
    assert.ok(await keydown('r', { ctrlKey: true, repeat: true }));
    assert.equal(d.requests.filter(req => req.endsWith('/quotas/refresh')).length, 1);
    assert.ok(await keydown('2', { ctrlKey: true }));
    assert.ok(await keydown('F5'));
    assert.ok(await keydown('F5', { repeat: true }));
    assert.equal(await keydown('F5', { altKey: true }), false);
    assert.equal(await keydown('F5', { ctrlKey: true }), false);
    assert.equal(d.requests.filter(req => req.endsWith('/ledger/refresh')).length, 1);
    assert.equal(h.win.document.querySelector('.gb-page-title').textContent, '用量');
    assert.ok(h.win.document.querySelector('.gb-shell[data-platform="windows"] .gb-header[data-tauri-drag-region]'));
  } finally { await h.close(); }
});
