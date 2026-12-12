import test from 'node:test';
import { redactSensitiveText } from '../src/lib/privacyMask.ts';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { OverviewHostsView } from './src/views/OverviewHostsView.tsx';
      export { MoreDiagnosticsView } from './src/views/MoreDiagnosticsView.tsx';
      export { normalizeWorkbenchSettings, OmniBoxApiClient } from './src/api/omniboxClient.ts';
      export { QuotaLedgerView } from './src/views/QuotaLedgerView.tsx';
      export { TrayPopoverSurface } from './src/components/TrayPopoverSurface.tsx';
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    loader: 'ts',
  },
  bundle: true,
  preserveSymlinks: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'HostTest',
  loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"development"' },
  logLevel: 'silent',
});

function harness() {
  const dom = new JSDOM('<div id="root"></div>', {
    url: 'http://127.0.0.1/',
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
  Object.assign(win, { Headers, Response, AbortController, MessageChannel: Channels, IS_REACT_ACT_ENVIRONMENT: true });
  win.eval(bundle.outputFiles[0].text);
  const api = win.HostTest;
  const root = api.createRoot(win.document.getElementById('root'));
  return {
    win,
    ...api,
    render: (component, props) => api.act(async () => root.render(api.createElement(api[component], props))),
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

const now = Date.now();
const codexWindows = [
  {
    label: '5h',
    kind: '5h',
    windowSeconds: 18_000,
    remainingFraction: 0.4,
    resetAtIso: new Date(now + 3600_000).toISOString(),
    pace: { expectedUsedFraction: 0.5, actualUsedFraction: 0.6, deltaFraction: 0.1, status: 'ahead' },
  },
  {
    label: 'weekly',
    kind: 'weekly',
    windowSeconds: 604_800,
    remainingFraction: 0.85,
    resetAtIso: new Date(now + 86400_000).toISOString(),
    pace: { expectedUsedFraction: 0.4, actualUsedFraction: 0.15, deltaFraction: -0.25, status: 'behind' },
  },
];

const codexQuota = {
  host: 'codex',
  accountScopeId: 'codex-main',
  accountLabel: 'owner@example.test',
  planName: 'Plus',
  status: 'ok',
  source: 'chatgpt-app',
  windows: codexWindows,
  statusMessage: 'ChatGPT Plus 配额正常同步',
  fetchedAtIso: new Date(now).toISOString(),
};

const foreignGemini = {
  host: 'gemini',
  accountScopeId: 'g',
  accountLabel: 'gemini@example.test',
  status: 'ok',
  source: 'gemini-web',
  windows: [{ label: 'daily', kind: 'daily', remainingFraction: 0.1, resetAtIso: null }],
  statusMessage: 'Gemini 网页账号额度',
  fetchedAtIso: new Date(now).toISOString(),
};

const state = (quotas, hosts = [], privacyMasked = false) => ({
  hosts,
  quotas,
  privacyMasked,
  refreshMode: 'manual_only',
  version: '0.1.0',
  updatedAtIso: new Date(now).toISOString(),
});

test('Overview renders 1:1 GravityBox hero card, safe restart CTA, 5h & weekly Pace bars, exact 3-column KPIs, and 2-column Bento', async () => {
  const h = harness();
  let restarted = null;
  let usageOpened = 0;
  const cdpMissingHost = {
    host: 'codex',
    installed: true,
    running: true,
    cdpConnected: false,
    needsSafeRestartForCdp: true,
    capabilities: ['quota', 'ledger', 'cdp_hud'],
  };
  const records = [
    {
      id: 'r1',
      host: 'codex',
      accountScopeId: 'codex-main',
      conversationId: 'c1',
      turnId: 't1',
      model: 'gpt-5.4',
      startedAtMs: now - 1000,
      finishedAtMs: now,
      tokens: { uncachedInput: 1000, cacheRead: 3000, cacheWrite: 0, output: 500 },
      estimatedUsd: 0.12,
      estimatedSavedUsd: 0.08,
      tokensPerSecond: 48,
    },
    {
      id: 'r2',
      host: 'codex',
      accountScopeId: 'codex-main',
      conversationId: 'c1',
      turnId: 't2',
      model: 'gpt-5.4-mini',
      startedAtMs: now - 800,
      finishedAtMs: now,
      tokens: { uncachedInput: 300, cacheRead: 0, cacheWrite: 0, output: 200 },
      estimatedUsd: 0.03,
      estimatedSavedUsd: 0,
      tokensPerSecond: 60,
    },
    {
      id: 'r3',
      host: 'codex',
      accountScopeId: 'codex-main',
      conversationId: 'c1',
      turnId: 't3',
      model: 'o3',
      startedAtMs: now - 600,
      finishedAtMs: now,
      tokens: { uncachedInput: 400, cacheRead: 0, cacheWrite: 0, output: 100 },
      estimatedUsd: null,
      estimatedSavedUsd: null,
      tokensPerSecond: 30,
    },
    {
      id: 'r4',
      host: 'gemini',
      accountScopeId: 'g',
      conversationId: 'c2',
      turnId: 't4',
      model: 'gemini-2.5-pro',
      startedAtMs: now - 500,
      finishedAtMs: now,
      tokens: { uncachedInput: 99999, cacheRead: 0, cacheWrite: 0, output: 0 },
      estimatedUsd: 99,
      estimatedSavedUsd: 0,
      tokensPerSecond: 10,
    },
  ];
  try {
    await h.render('OverviewHostsView', {
      stateSnapshot: state([codexQuota, foreignGemini], [cdpMissingHost]),
      ledgerSummary: null,
      ledgerRecords: records,
      onOpenUsage: () => { usageOpened += 1; },
      onRequestSafeRestart: (host) => { restarted = host; },
    });

    const card = h.win.document.querySelector('.gb-quota-card');
    assert.ok(card.querySelector('.gb-model-icon.brand-openai'));
    assert.match(card.textContent, /owner@example\.test/);
    assert.match(card.textContent, /Plus/);
    assert.match(card.textContent, /未开启调试端口/);
    assert.match(card.textContent, /配额采样：/);
    assert.equal(card.textContent.includes('用量详情'), false);
    assert.equal([...card.querySelectorAll('button')].some((b) => b.textContent.trim() === '刷新'), false);
    assert.doesNotMatch(h.win.document.body.textContent, /gemini@example\.test|gemini-2\.5-pro|Gemini 网页账号额度/);

    // 5h & weekly quota bars + quarter ticks + Pace needles & Chinese predictions
    assert.equal(card.querySelectorAll('.gb-quota-bar').length, 2);
    assert.equal(card.querySelectorAll('.gb-quota-tick').length, 6);
    assert.equal(card.querySelectorAll('.gb-pace-needle').length, 2);
    assert.match(card.textContent, /5 小时.*40%.*超支 10%/s);
    assert.match(card.textContent, /每周.*85%.*富余 25% · 可撑到重置/s);

    // Safe restart CTA triggers codex safe restart, and disappears once connected
    await h.act(async () => h.button('安全重启以连接').click());
    assert.equal(restarted, 'codex');

    // Exact 3-column KPI grid (no window switcher bar, no 4th card)
    assert.equal(h.win.document.querySelector('[aria-label="总览指标时间窗"]'), null);
    assert.doesNotMatch(h.win.document.body.textContent, /核心用量指标|缓存节省|OpenAI \/ GPT 模型榜/);
    const kpiCards = [...h.win.document.querySelectorAll('.gb-kpi-grid .gb-kpi')];
    assert.equal(kpiCards.length, 3);
    assert.match(kpiCards[0].textContent, /今日 Token 用量.*5\.5K.*累计 5\.5K Token/s);
    assert.match(kpiCards[1].textContent, /今日费用估算.*\$0\.15.*部分计价.*累计 \$0\.15/s);
    assert.match(kpiCards[2].textContent, /今日请求数.*3.*累计 3 次/s);

    // Exact 2-column Bento: 今日时段消耗 + 今日活跃模型 (Top 2 / 共 3 个) + 查看更多模型统计
    const trendCard = h.win.document.querySelector('.gb-trend-card');
    assert.match(trendCard.textContent, /今日时段消耗/);
    assert.match(trendCard.textContent, /峰值.*5\.5K/);

    const modelsCard = h.win.document.querySelector('.gb-models-card');
    assert.match(modelsCard.textContent, /今日活跃模型/);
    assert.match(modelsCard.textContent, /Top 2 \/ 共 3 个/);
    assert.equal(modelsCard.querySelectorAll('.gb-bento-share-row').length, 2);
    assert.match(modelsCard.textContent, /gpt-5\.4.*4\.5K Token.*今日调用 1 次 · 占比 82% · \$0\.12/s);
    assert.match(modelsCard.textContent, /查看更多模型统计.*前往「用量」页查看全部历史明细/s);
    await h.act(async () => h.win.document.querySelector('.gb-bento-more').click());
    assert.equal(usageOpened, 1);

    // Connected host hides safe restart button and shows 已连接
    await h.render('OverviewHostsView', {
      stateSnapshot: state([codexQuota], [{ ...cdpMissingHost, cdpConnected: true, needsSafeRestartForCdp: false }]),
      ledgerSummary: null,
      ledgerRecords: [],
      onOpenUsage() {},
      onRequestSafeRestart() {},
    });
    assert.equal(h.win.document.querySelector('.gb-safe-restart-btn'), null);
    assert.match(h.win.document.querySelector('.gb-quota-card').textContent, /已连接/);
  } finally {
    await h.close();
  }
});

test('diagnostic privacy masking covers emails, money, model IDs and local user paths on Overview', async () => {
  const h = harness();
  const unavailable = {
    ...codexQuota,
    windows: [],
    status: 'unavailable',
    statusMessage: '请检查 owner@example.test 的 /Users/private/.codex 登录文件。',
  };
  const secretRecord = {
    id: 'r-secret',
    host: 'codex',
    accountScopeId: 'codex-main',
    conversationId: 'c-secret',
    turnId: 't-secret',
    model: 'gpt-5.4-secret',
    startedAtMs: now - 500,
    finishedAtMs: now,
    tokens: { uncachedInput: 1000, cacheRead: 0, cacheWrite: 0, output: 200 },
    estimatedUsd: 42.37,
    estimatedSavedUsd: 0,
    tokensPerSecond: 30,
  };
  try {
    await h.render('OverviewHostsView', {
      stateSnapshot: state([unavailable], [], false),
      ledgerSummary: null,
      ledgerRecords: [secretRecord],
      onOpenUsage() {},
    });
    assert.match(h.win.document.body.textContent, /请检查 owner@example\.test/);
    assert.match(h.win.document.body.textContent, /\$42\.37/);

    await h.render('OverviewHostsView', {
      stateSnapshot: state([unavailable], [], true),
      ledgerSummary: null,
      ledgerRecords: [secretRecord],
      onOpenUsage() {},
    });
    assert.doesNotMatch(h.win.document.body.textContent, /owner@example\.test|\/Users\/private|42\.37|gpt-5\.4-secret/);
    assert.match(h.win.document.body.textContent, /\$•\.••/);
  } finally {
    await h.close();
  }
});

test('QuotaLedgerView locks to codex, renders clean empty state, and opens codex-only request log', async () => {
  const h = harness();
  const base = {
    windowRange: 'all',
    onWindowRangeChange() {},
    ledgerSummary: null,
    ledgerRecords: [],
    totalRecords: 0,
    loading: false,
    onRefresh() {},
  };
  try {
    await h.render('QuotaLedgerView', base);
    assert.match(h.win.document.body.textContent, /当前时间范围暂无 GPT \/ Codex 模型用量记录/);
    assert.doesNotMatch(h.win.document.body.textContent, /Gemini|Cursor|Antigravity/);

    const record = {
      id: 'c1',
      host: 'codex',
      accountScopeId: 'a',
      conversationId: 'session',
      turnId: 'turn',
      model: 'gpt-5.4-mini',
      startedAtMs: now - 1000,
      finishedAtMs: now,
      tokens: { uncachedInput: 200, output: 50, cacheRead: 0, cacheWrite: 0 },
      estimatedUsd: 0.01,
      estimatedSavedUsd: 0,
      tokensPerSecond: 35,
    };
    await h.render('QuotaLedgerView', { ...base, ledgerRecords: [record], totalRecords: 1 });
    assert.match(h.win.document.querySelector('.gb-model-list').textContent, /gpt-5\.4-mini/);
    await h.act(async () => h.button('查看请求明细').click());
    const dialog = h.win.document.querySelector('[role="dialog"]');
    assert.ok(dialog);
    assert.equal(dialog.querySelector('select[aria-label="按宿主筛选"]'), null);
    assert.match(dialog.textContent, /gpt-5\.4-mini/);
    await h.act(async () => h.button('完成').click());
    assert.equal(h.win.document.querySelector('[role="dialog"]'), null);
  } finally {
    await h.close();
  }
});

test('MoreDiagnosticsView renders 4 GravityBox GPTBox preference groups and removes Gemini/Antigravity/Cursor settings', async () => {
  const h = harness();
  let pricingOpened = 0;
  let hudSaved = null;
  const props = {
    stateSnapshot: state([], [
      {
        host: 'codex',
        installed: true,
        running: true,
        cdpConnected: false,
        needsSafeRestartForCdp: true,
        capabilities: ['cdp_hud'],
      },
      {
        host: 'antigravity',
        installed: true,
        running: true,
        cdpConnected: false,
        needsSafeRestartForCdp: true,
        capabilities: ['cdp_hud', 'cdp_i18n'],
      },
    ]),
    privacyMasked: false,
    onTogglePrivacy() {},
    interfaceSettings: { hudEnabled: true },
    onChangeInterfaceSetting: async (key, enabled) => { hudSaved = [key, enabled]; },
    onChangeRefreshMode: async () => {},
    connectionLive: true,
    lastSyncError: null,
    loopbackBaseUrl: 'http://127.0.0.1:17321',
    onRetry() {},
    authBaseInput: 'http://127.0.0.1:17321',
    authTokenInput: '',
    authError: '',
    onAuthBaseChange() {},
    onAuthTokenChange() {},
    onApplyAuth(e) { e.preventDefault(); },
    onRequestSafeRestart() {},
    onOpenPricing: () => { pricingOpened += 1; },
  };
  try {
    await h.render('MoreDiagnosticsView', props);
    const headings = [...h.win.document.querySelectorAll('.gb-pref-heading')].map((el) => el.textContent.trim());
    assert.deepEqual(headings, ['ChatGPT 增强', '配额与计费', '网络', '通用与维护']);
    const text = h.win.document.body.textContent;
    assert.match(text, /对话状态栏/);
    assert.match(text, /ChatGPT\.app 工作区/);
    assert.match(text, /安全重启以连接/);
    assert.doesNotMatch(text, /Antigravity 中文界面|安全重启 Antigravity|Gemini 额度|Cursor/);

    await h.act(async () => h.win.document.querySelector('[aria-label="对话状态栏"]').click());
    assert.deepEqual(hudSaved, ['hudEnabled', false]);

    await h.act(async () => h.button('价格基准…').click());
    assert.equal(pricingOpened, 1);
  } finally {
    await h.close();
  }
});

test('unknown quota remains unknown and settings HTTP errors never include response cookies', async () => {
  const h = harness();
  try {
    await h.render('OverviewHostsView', {
      stateSnapshot: state([{ ...codexQuota, windows: [{ label: '5h', kind: '5h', remainingFraction: null, resetAtIso: null }] }]),
      ledgerSummary: null,
      ledgerRecords: [],
      onOpenUsage() {},
    });
    const bar = h.win.document.querySelector('[role=progressbar]');
    assert.equal(bar.hasAttribute('aria-valuenow'), false);
    assert.equal(bar.getAttribute('aria-valuetext'), '余量未知');
    assert.match(h.win.document.querySelector('.gb-quota-card').textContent, /重置时间未知/);

    const client = new h.OmniBoxApiClient({ baseUrl: 'http://127.0.0.1:17321', accessToken: 'a'.repeat(64) });
    h.win.fetch = async () => new Response('Cookie: SID=server-secret', { status: 400 });
    await assert.rejects(client.updateSettings({ privacyMasked: true }), (error) => !error.message.includes('server-secret'));
    h.win.fetch = async () => new Response('Cookie: SID=server-secret');
    await assert.rejects(client.fetchSettings(), (error) => !error.message.includes('server-secret'));
  } finally {
    await h.close();
  }
});

test('敏感凭证、Token、Cookie、JWT、本机主目录路径与邮箱脱敏规则验证', () => {
  const encodeFixture = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const mockJwt = [
    encodeFixture({ alg: 'HS256', typ: 'JWT' }),
    encodeFixture({ sub: 'test-fixture', email: 'user@example.test' }),
    Buffer.from('fixture-only-invalid-signature').toString('base64url'),
  ].join('.');
  const rawSecretDump = [
    'Authorization: Bearer sk-' + 'SuperSecretToken'.repeat(3),
    'X-OmniBox-Access: 8899aabbccddeeff00112233445566778899aabb',
    'jwt=' + mockJwt,
    'OPENAI_API_KEY=sk-' + 'not-a-valid-key'.repeat(3),
    'GOOGLE_KEY=AIza' + 'fixture'.repeat(5),
    'Cookie: __Secure-1PSID=raw_google_cookie_998877; session_id=abc',
    'cursorAuth/accessToken="cursor_secret_access_token_val_777"',
    '读取路径 /Users/mac_private/.codex/auth.json 与 C:\\Users\\win_private\\AppData\\Roaming\\Cursor\\state.vscdb',
    '联系邮箱：architect_private@omnibox-corp.dev',
  ].join('\n');

  const directRedacted = redactSensitiveText(rawSecretDump);
  assert.ok(directRedacted.redactionCount >= 8);

  assert.doesNotMatch(directRedacted.text, /mac_private|win_private|architect_private|raw_google_cookie|SuperSecretToken/);
});
