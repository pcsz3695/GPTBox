import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { App } from './src/App.tsx';
      export { invokeOpenDesktopHost, invokeSetAutoOpenChatgpt } from './src/lib/tauriBridge.ts';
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
  globalName: 'HostLaunchTest',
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
  const api = win.HostLaunchTest;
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

function desktop(
  h,
  calls,
  open = async () => ({ ok: true, launched: true, activated: false, message: 'ChatGPT 已打开' }),
  internals = false,
) {
  const invoke = async (command, args = {}) => {
    calls.push({ command, args });
    if (command === 'open_desktop_host') return open(args.host);
    if (command === 'ensure_sidecar_running') {
      return { daemonRunning: true, baseUrl: 'http://127.0.0.1:17321', accessToken: 'aa'.repeat(32) };
    }
    if (command === 'probe_all_hosts') return [];
    if (command === 'set_tray_attention') return null;
    if (command === 'set_auto_open_chatgpt') {
      return { launchAtLogin: false, autoOpenChatgpt: args.enabled, hideDockWhenClosed: true, autoCheckUpdates: true };
    }
    throw new Error(`Unexpected command: ${command}`);
  };
  if (internals) h.win.__TAURI_INTERNALS__ = { invoke };
  else h.win.__TAURI__ = { core: { invoke }, event: { listen: async () => () => {} } };
  h.win.fetch = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/events')) return new Response(new ReadableStream({ start() {} }));
    if (pathname.endsWith('/state')) return json(state);
    if (pathname.endsWith('/ledger/summary')) return json({ records: [], summary: { records: 0, byModelEffort: [] }, cursorMeteredUsd: null });
    if (pathname.endsWith('/cdp/status')) return json({ hosts: [] });
    if (pathname.endsWith('/settings')) return json({});
    return json({});
  };
}

test('1:1 GravityBox sidebar chrome, drag regions, deduplicated header refresh, and single 打开 ChatGPT button', async () => {
  const h = harness();
  const calls = [];
  desktop(h, calls);
  try {
    await h.render(h.App);
    await h.tick();

    // Tauri Overlay drag regions on sidebar and header
    assert.ok(h.win.document.querySelector('.gb-sidebar [data-tauri-drag-region]'));
    assert.ok(h.win.document.querySelector('.gb-header[data-tauri-drag-region]'));

    // Minimal brand row: remixed GPTBox mark + GPTBox title + subtle status dot, no subtitle or chunky badge
    assert.equal(h.win.document.querySelector('.gb-brand .brand-title')?.textContent, 'GPTBox');
    assert.ok(h.win.document.querySelector('.gb-brand .gb-brand-icon svg'));
    assert.equal(h.win.document.querySelector('.gb-brand .brand-subtitle'), null);
    assert.equal(h.win.document.querySelector('.gb-brand .badge'), null);
    assert.equal(h.win.document.querySelector('.gb-brand-dot')?.getAttribute('aria-label'), '已连接');

    // Strictly 4 navigation items
    const navItems = [...h.win.document.querySelectorAll('.gb-nav .gb-nav-item')].map((el) => el.textContent.trim());
    assert.deepEqual(navItems, ['总览', '用量', '设置', '关于']);

    // Header refresh deduplication: Overview shows single 「刷新配额」, Ledger omits header refresh
    assert.equal(h.win.document.querySelector('.gb-header-refresh')?.textContent.trim(), '刷新配额');
    assert.equal(h.win.document.querySelector('.gb-quota-card')?.textContent.includes('用量详情'), false);
    await h.act(async () => h.button('用量').click());
    assert.equal(h.win.document.querySelector('.gb-header-refresh'), null);
    await h.act(async () => h.button('总览').click());
    assert.equal(h.win.document.querySelector('.gb-header-refresh')?.textContent.trim(), '刷新配额');

    // Single primary sidebar button calls open_desktop_host("codex")
    assert.equal(h.win.document.querySelector('.gb-host-launch-grid'), null);
    const footerButtons = [...h.win.document.querySelectorAll('.gb-sidebar-footer button')];
    assert.equal(footerButtons.length, 1);
    const button = h.win.document.querySelector('[aria-label="打开 ChatGPT"]');
    assert.ok(button);
    assert.equal(button.textContent.trim(), '打开 ChatGPT');
    await h.act(async () => button.click());
    assert.equal(calls.at(-1).command, 'open_desktop_host');
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1).args)), { host: 'codex' });
    assert.equal(h.win.document.querySelector('[role="status"].gb-launch-note')?.textContent, 'ChatGPT 已打开');
    assert.equal(calls.filter(({ command }) => command === 'open_desktop_host').length, 1);
    assert.equal(
      calls.some(({ command }) => command.startsWith('plugin:opener') || command.startsWith('plugin:shell') || command === 'get_platform_host_paths'),
      false,
    );
    assert.equal(h.win.document.querySelector('a[href^="file:"]'), null);
  } finally {
    await h.close();
  }
});

test('native failures remain visible, pending clicks are deduplicated, and activation is shown', async () => {
  const h = harness();
  const calls = [];
  let rejectOpen;
  let receipt = null;
  desktop(h, calls, () => receipt ?? new Promise((_, reject) => { rejectOpen = reject; }));
  try {
    await h.render(h.App);
    const button = h.win.document.querySelector('[aria-label="打开 ChatGPT"]');
    await h.act(async () => {
      button.click();
      button.click();
    });
    assert.equal(calls.filter(({ command }) => command === 'open_desktop_host').length, 1);
    assert.equal(button.disabled, true);
    await h.act(async () => rejectOpen('未在常见应用目录找到 ChatGPT.app'));
    assert.equal(button.disabled, false);
    assert.match(h.win.document.querySelector('.gb-launch-note').textContent, /未在常见应用目录找到 ChatGPT\.app/);
    receipt = { ok: false, launched: false, activated: false, message: '暂时无法打开 ChatGPT，请稍候再试' };
    await h.act(async () => button.click());
    assert.match(h.win.document.querySelector('.gb-launch-note').textContent, /暂时无法打开 ChatGPT/);
    receipt = { ok: true, launched: false, activated: true, message: 'ChatGPT 已唤醒' };
    await h.act(async () => button.click());
    assert.equal(h.win.document.querySelector('.gb-launch-note').textContent, 'ChatGPT 已唤醒');
  } finally {
    await h.close();
  }
});

test('browser shortcut explains GPTBox desktop requirement without navigating or opening links', async () => {
  const h = harness();
  let anchorClicks = 0;
  h.win.HTMLAnchorElement.prototype.click = () => {
    anchorClicks += 1;
  };
  try {
    await h.render(h.App);
    assert.equal(h.win.document.querySelector('.gb-brand-dot')?.getAttribute('aria-label'), '等待本机服务…');
    await h.act(async () => h.win.document.querySelector('[aria-label="打开 ChatGPT"]').click());
    assert.match(h.win.document.querySelector('.gb-launch-note').textContent, /请在 GPTBox 桌面应用中打开 ChatGPT/);
    assert.equal(anchorClicks, 0);
    assert.equal(h.win.location.href, 'http://127.0.0.1:5173/');
    await assert.rejects(h.invokeOpenDesktopHost('codex'), /请在 GPTBox 桌面应用中/);
  } finally {
    await h.close();
  }
});

test('bridge supports Tauri internals and invokeSetAutoOpenChatgpt', async () => {
  const h = harness();
  const calls = [];
  const receipt = { ok: true, launched: false, activated: true, message: 'ChatGPT 已唤醒' };
  desktop(h, calls, async () => receipt, true);
  try {
    assert.equal(await h.invokeOpenDesktopHost('codex'), receipt);
    const saved = await h.invokeSetAutoOpenChatgpt(true);
    assert.equal(saved.autoOpenChatgpt, true);
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
      { command: 'open_desktop_host', args: { host: 'codex' } },
      { command: 'set_auto_open_chatgpt', args: { enabled: true } },
    ]);
  } finally {
    await h.close();
  }
});
