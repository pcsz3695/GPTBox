import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { App } from './src/App.tsx';
      export { AboutView } from './src/views/AboutView.tsx';
      export { MoreDiagnosticsView } from './src/views/MoreDiagnosticsView.tsx';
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
  globalName: 'AboutTest',
  loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"development"' },
  logLevel: 'silent',
});

const pause = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const state = {
  version: '0.1.0',
  refreshMode: 'manual_only',
  privacyMasked: false,
  updatedAtIso: new Date().toISOString(),
  hosts: [],
  quotas: [],
};

function harness(query = '') {
  const dom = new JSDOM('<div id="root"></div>', {
    url: `http://127.0.0.1:5173/${query}`,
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
  const api = win.AboutTest;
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
      channels.forEach((channel) => {
        channel.port1.close();
        channel.port2.close();
      });
      win.close();
    },
  };
}

function desktop(h, calls, options = {}) {
  const listeners = new Map();
  const prefs = {
    launchAtLogin: false,
    autoOpenChatgpt: false,
    autoOpenAntigravity: false,
    hideDockWhenClosed: true,
    autoCheckUpdates: false,
    ...options.prefs,
  };
  h.win.__TAURI__ = {
    core: {
      invoke: async (command, args = {}) => {
        calls.push({ command, args });
        if (command === 'ensure_sidecar_running') {
          return { daemonRunning: true, baseUrl: 'http://127.0.0.1:17321', accessToken: 'aa'.repeat(32) };
        }
        if (command === 'probe_all_hosts' || command === 'set_tray_attention' || command === 'open_data_dir') {
          return command === 'probe_all_hosts' ? [] : null;
        }
        if (command === 'open_external_url') return true;
        if (command === 'get_app_metadata') {
          return { name: 'GPTBox', version: '0.1.0', arch: 'aarch64', os: 'macos', dataDir: '/tmp/gptbox-data', build: 'debug', ...options.metadata };
        }
        if (command === 'get_launch_preferences') return { ...prefs };
        if (command === 'set_launch_at_login') return { ...prefs, launchAtLogin: args.enabled };
        if (command === 'set_auto_open_chatgpt' && !options.legacyAutoOpenOnly) {
          return { ...prefs, autoOpenChatgpt: args.enabled, autoOpenAntigravity: args.enabled };
        }
        if (command === 'set_auto_open_antigravity') {
          return { ...prefs, autoOpenAntigravity: args.enabled };
        }
        if (command === 'set_hide_dock_when_closed') return { ...prefs, hideDockWhenClosed: args.enabled };
        if (command === 'set_auto_check_updates') return { ...prefs, autoCheckUpdates: args.enabled };
        if (command === 'check_for_updates') {
          return {
            status: 'update_available',
            currentVersion: '0.1.0',
            latestVersion: '0.2.0',
            releaseUrl: 'https://example.com/gptbox/releases/0.2.0',
            notes: '优化 ChatGPT 配额同步',
            sha256: 'ab'.repeat(32),
            message: '发现新版本 0.2.0。',
          };
        }
        if (command === 'copy_environment_diagnostics') {
          return { text: 'GPTBox 0.1.0\n数据目录: 本机默认\n', copied: true };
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
    window: { getCurrentWindow: () => ({ isVisible: async () => true }) },
  };
  h.win.fetch = async (url) => {
    const request = new URL(url);
    if (request.pathname.endsWith('/events')) {
      return new Response(new ReadableStream({ start() {} }));
    }
    if (request.pathname.endsWith('/state')) return json(state);
    if (request.pathname.endsWith('/ledger/summary')) return json({ records: [], summary: { records: 0, byModelEffort: [] }, cursorMeteredUsd: null });
    if (request.pathname.endsWith('/cdp/status')) return json({ hosts: [] });
    if (request.pathname.endsWith('/settings')) return json({});
    if (request.pathname.endsWith('/proxy')) return json({ mode: 'off', manualUrl: '', status: 'off', effectiveUrl: null, message: '关闭', diagnostics: { httpUrl: null, httpsUrl: null, socksUrl: null, pacUrl: null, exceptions: [] } });
    if (request.pathname.endsWith('/maintenance/scan')) return json({ ok: true, retentionDays: 7, entries: [], protectedEntries: [], snapshots: [], composition: { releasableCacheBytes: 0, slimmableLogBytes: 0, protectedBytes: 0 }, releasableBytes: 0 });
    return json({});
  };
  return {
    emit: (name, value) => listeners.get(name)?.({ payload: value }),
  };
}

test('about page degrades in the browser without throwing and omits duplicated launch switches', async () => {
  const h = harness();
  try {
    await h.render(h.AboutView);
    await h.tick();
    const text = h.win.document.body.textContent;
    assert.match(text, /GPTBox/);
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.ok(text.includes(`版本 ${version} · 浏览器预览`));
    assert.match(text, /运行信息/);
    assert.match(text, /目标应用/);
    assert.match(text, /ChatGPT 正式版/);
    assert.ok(h.win.document.querySelector('[aria-label="目标应用：ChatGPT 正式版"]'));
    assert.equal(h.win.document.querySelectorAll('.gb-pref-card').length, 2);

    // Duplicated desktop launch switches must NOT exist in AboutView
    for (const removedLabel of ['登录时启动', '开机自启', '启动时自动打开 ChatGPT', '关闭窗口隐藏 Dock 图标']) {
      assert.equal(h.win.document.querySelector(`[aria-label="${removedLabel}"]`), null, removedLabel);
    }

    assert.equal(h.win.document.querySelector('[aria-label="自动检查更新"]').disabled, true);
    assert.equal(h.button('在访达中显示').disabled, true);
    assert.equal(h.button('复制目录路径').disabled, true);

    await h.act(async () => h.button('检查更新').click());
    assert.match(h.win.document.body.textContent, /请在 GPTBox 桌面应用中检查更新/);

    await h.act(async () => h.button('复制版本与环境信息').click());
    await h.tick();
    assert.ok(h.win.document.body.textContent.includes(`GPTBox ${version}`));
  } finally {
    await h.close();
  }
});

test('about page drives 1:1 GravityBox update check, auto-update switch, finder, path copy and version diagnostics', async () => {
  const h = harness();
  const calls = [];
  let copiedText = '';
  h.win.navigator.clipboard = { writeText: async (text) => { copiedText = text; } };
  desktop(h, calls);
  try {
    await h.render(h.AboutView);
    await h.tick();
    const text = h.win.document.body.textContent;
    assert.match(text, /版本 0\.1\.0 · macos · aarch64/);
    assert.match(text, /ChatGPT 正式版/);
    assert.match(text, /存放用量账本和设置/);
    assert.doesNotMatch(h.win.document.body.innerHTML, /\/tmp\/gptbox-data/);
    assert.equal(copiedText, '');

    await h.act(async () => h.win.document.querySelector('[aria-label="自动检查更新"]').click());
    await h.tick();
    assert.equal(calls.some((call) => call.command === 'set_auto_check_updates' && call.args.enabled === true), true);

    await h.act(async () => h.button('在访达中显示').click());
    await h.tick();
    assert.equal(calls.some((call) => call.command === 'open_data_dir'), true);
    assert.match(h.win.document.body.textContent, /已在访达中显示/);

    await h.act(async () => h.button('复制目录路径').click());
    await h.tick();
    assert.equal(copiedText, '/tmp/gptbox-data');
    assert.match(h.win.document.body.textContent, /已复制目录路径/);
    assert.doesNotMatch(h.win.document.body.innerHTML, /\/tmp\/gptbox-data/);

    await h.act(async () => h.button('复制版本与环境信息').click());
    await h.tick();
    assert.equal(calls.some((call) => call.command === 'copy_environment_diagnostics'), true);
    assert.match(h.win.document.body.textContent, /已复制版本与环境信息/);
    assert.equal(copiedText, '/tmp/gptbox-data', 'native clipboard success needs no fallback write');

    await h.act(async () => h.button('检查更新').click());
    await h.tick();
    assert.equal(calls.some((call) => call.command === 'check_for_updates'), true);
    assert.match(h.win.document.body.textContent, /发现新版本 0\.2\.0/);
    assert.match(h.win.document.body.textContent, /优化 ChatGPT 配额同步/);
  } finally {
    await h.close();
  }
});

test('about page keeps paths out of error messages and copies native diagnostics unchanged on fallback', async () => {
  const h = harness();
  desktop(h, []);
  const core = h.win.__TAURI__.core;
  const invoke = core.invoke;
  const failure = new h.win.Error('Access denied /tmp/gptbox-data');
  const diagnostic = { text: 'GPTBox 0.1.0\n数据目录: 自定义\n', copied: false };
  let rejectDiagnostics = false;
  core.invoke = async (command, args) => {
    if (command === 'open_data_dir' || command === 'set_auto_check_updates') throw failure;
    if (command === 'copy_environment_diagnostics') {
      if (rejectDiagnostics) throw failure;
      return diagnostic;
    }
    return invoke(command, args);
  };
  let copiedText = '';
  h.win.navigator.clipboard = { writeText: async text => { copiedText = text; } };
  const click = async (button, message) => {
    await h.act(async () => button.click());
    await h.tick();
    assert.match(h.win.document.body.textContent, message);
    assert.doesNotMatch(h.win.document.body.innerHTML, /\/tmp\/gptbox-data/);
  };
  try {
    await h.render(h.AboutView);
    await h.tick();
    await click(h.button('复制版本与环境信息'), /已复制版本与环境信息/);
    assert.equal(copiedText, diagnostic.text);
    h.win.navigator.clipboard.writeText = async () => { throw failure; };
    await click(h.button('复制目录路径'), /无法复制目录路径/);
    await click(h.button('在访达中显示'), /无法打开数据目录/);
    diagnostic.text = failure.message;
    await click(h.button('复制版本与环境信息'), /无法复制版本与环境信息/);
    rejectDiagnostics = true;
    await click(h.button('复制版本与环境信息'), /无法复制版本与环境信息/);
    await click(h.win.document.querySelector('[aria-label="自动检查更新"]'), /设置暂时没有保存/);
  } finally {
    await h.close();
  }
});

test('settings page owns desktop launch switches (including legacy auto-open fallback)', async () => {
  const baseSettingsProps = {
    stateSnapshot: state,
    privacyMasked: false,
    onTogglePrivacy() {},
    interfaceSettings: { hudEnabled: true },
    onChangeInterfaceSetting: async () => {},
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
  };

  const h = harness();
  const calls = [];
  desktop(h, calls);
  try {
    await h.render(h.MoreDiagnosticsView, baseSettingsProps);
    await h.tick();
    await h.act(async () => h.win.document.querySelector('[aria-label="登录时启动"]').click());
    await h.act(async () => h.win.document.querySelector('[aria-label="启动时自动打开 ChatGPT"]').click());
    await h.act(async () => h.win.document.querySelector('[aria-label="关闭窗口隐藏 Dock 图标"]').click());
    await h.tick();
    assert.equal(calls.some((call) => call.command === 'set_launch_at_login' && call.args.enabled === true), true);
    assert.equal(calls.some((call) => call.command === 'set_auto_open_chatgpt' && call.args.enabled === true), true);
    assert.equal(calls.some((call) => call.command === 'set_hide_dock_when_closed' && call.args.enabled === false), true);
  } finally {
    await h.close();
  }

  const hLegacy = harness();
  const legacyCalls = [];
  desktop(hLegacy, legacyCalls, { legacyAutoOpenOnly: true, prefs: { autoOpenChatgpt: undefined, autoOpenAntigravity: true } });
  try {
    await hLegacy.render(hLegacy.MoreDiagnosticsView, baseSettingsProps);
    await hLegacy.tick();
    const toggle = hLegacy.win.document.querySelector('[aria-label="启动时自动打开 ChatGPT"]');
    assert.equal(toggle.getAttribute('aria-checked'), 'true');
    await hLegacy.act(async () => toggle.click());
    await hLegacy.tick();
    assert.equal(legacyCalls.some((c) => c.command === 'set_auto_open_chatgpt'), true);
    assert.equal(legacyCalls.some((c) => c.command === 'set_auto_open_antigravity' && c.args.enabled === false), true);
  } finally {
    await hLegacy.close();
  }
});

test('Windows settings and About use Windows labels, with no LaunchAgent or Dock controls', async () => {
  const h = harness();
  const calls = [];
  Object.defineProperty(h.win.navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' });
  desktop(h, calls, { metadata: { os: 'windows', arch: 'x86_64', dataDir: 'C:\\Test\\OmniBox' } });
  try {
    await h.render(h.MoreDiagnosticsView, {
      stateSnapshot: state, privacyMasked: false, interfaceSettings: { hudEnabled: true },
      connectionLive: true, lastSyncError: null, loopbackBaseUrl: 'http://127.0.0.1:17321',
      authBaseInput: 'http://127.0.0.1:17321', authTokenInput: '', authError: '',
    });
    await h.tick();
    const text = h.win.document.body.textContent;
    assert.doesNotMatch(text, /登录时启动|Dock 图标|macOS|ChatGPT\.app|菜单栏/);
    assert.match(text, /启动时自动打开 ChatGPT/);
    await h.render(h.AboutView);
    await h.tick();
    await h.act(async () => h.button('在文件资源管理器中显示').click());
    assert.ok(calls.some((call) => call.command === 'open_data_dir'));
    assert.match(h.win.document.body.textContent, /已在文件资源管理器中显示数据目录/);
  } finally {
    await h.close();
  }
});

test('workbench sidebar strictly renders 4 pages, GPTBox brand, and follows native menu events', async () => {
  const h = harness();
  const calls = [];
  const bridge = desktop(h, calls);
  try {
    await h.render(h.App);
    await h.tick();
    assert.equal(h.win.document.querySelector('.brand-title').textContent, 'GPTBox');
    assert.equal(h.win.document.querySelector('.brand-subtitle'), null);
    assert.equal(h.win.document.querySelector('.gb-brand-dot')?.getAttribute('aria-label'), '已连接');
    const navItems = [...h.win.document.querySelectorAll('.gb-nav .gb-nav-item')].map((el) => el.textContent.trim());
    assert.deepEqual(navItems, ['总览', '用量', '设置', '关于']);
    assert.equal(h.win.document.querySelector('.gb-host-pills'), null);
    assert.equal(h.win.document.querySelector('.gb-page-title').textContent, '总览');
    await h.act(async () => h.button('关于').click());
    await h.tick();
    assert.equal(h.win.document.querySelector('.gb-page-title').textContent, '关于');
    assert.ok(h.button('检查更新'));
    await h.act(async () => bridge.emit('open-settings'));
    await h.tick();
    assert.equal(h.win.document.querySelector('.gb-page-title').textContent, '设置');
    await h.act(async () => bridge.emit('open-about'));
    await h.tick();
    assert.equal(h.win.document.querySelector('.gb-page-title').textContent, '关于');
    await h.act(async () => bridge.emit('check-updates'));
    await h.tick();
    assert.equal(calls.some((call) => call.command === 'check_for_updates'), true);
    assert.match(h.win.document.body.textContent, /发现新版本 0\.2\.0/);
    assert.ok(h.button('安装更新'));
    await h.act(async () => h.button('安装更新').click());
    await h.tick();
    assert.ok(calls.filter((call) => call.command === 'check_for_updates').length >= 2);
  } finally {
    await h.close();
  }
});
