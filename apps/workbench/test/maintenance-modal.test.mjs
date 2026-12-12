import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { MoreDiagnosticsView } from './src/views/MoreDiagnosticsView.tsx';
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, preserveSymlinks: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'UITest',
  loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"development"' },
  logLevel: 'silent',
});

const pause = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const scanBody = {
  ok: true,
  retentionDays: 7,
  entries: [
    { name: 'Cache', title: '页面缓存', subtitle: '可重建的浏览器页面缓存', section: 'runtime', category: 'safe', bytes: 2048, fileCount: 1, defaultSelected: true, clearable: true, exists: true },
    { name: 'AgentTaskStepLogs', title: '任务步骤日志', subtitle: '超过保留天数的任务与步骤日志', section: 'history', category: 'history', bytes: 512, fileCount: 1, defaultSelected: false, clearable: true, exists: true },
  ],
  protectedEntries: [
    { id: 'state.vscdb', title: '编辑器状态数据库 state.vscdb', bytes: 4096, protected: true },
    { id: 'cookies', title: 'Cookies 与站点存储', bytes: 128, protected: true },
    { id: 'session-db', title: '主会话数据库', bytes: 256, protected: true },
    { id: 'oauth', title: 'OAuth / Auth 凭证', bytes: 64, protected: true },
    { id: 'gptbox-state', title: 'GPTBox 状态与账本', bytes: 32, protected: true },
  ],
  snapshots: [
    { id: 'private-cleanup-9', at: '2026-12-06T19:41:27.000Z', totalBytes: 100, fileCount: 1, categories: ['Cache'], restorable: true },
    { id: 'private-cleanup-8', at: 'invalid', totalBytes: 50, fileCount: 1, categories: ['Cache'], restorable: false },
  ],
  composition: { releasableCacheBytes: 2048, slimmableLogBytes: 512, protectedBytes: 4576 },
  releasableBytes: 2560,
};

function harness() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1:5173/', runScripts: 'outside-only', pretendToBeVisual: true });
  const win = dom.window;
  const channels = [];
  class Channels extends MessageChannel { constructor() { super(); channels.push(this); } }
  Object.assign(win, { Headers, Response, TextDecoder, AbortController, MessageChannel: Channels, IS_REACT_ACT_ENVIRONMENT: true });
  win.eval(bundle.outputFiles[0].text);
  const api = win.UITest;
  const root = api.createRoot(win.document.getElementById('root'));
  const requests = [];
  win.fetch = async (url, init = {}) => {
    const request = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ path: request.pathname, search: request.search, method: init.method ?? 'GET', body });
    if (request.pathname.endsWith('/maintenance/scan')) {
      return new win.Response(JSON.stringify({ ...scanBody, retentionDays: Number(request.searchParams.get('retentionDays') ?? 7) }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (request.pathname.endsWith('/maintenance/clean')) {
      return new win.Response(JSON.stringify({ ok: true, dryRun: false, freedBytes: 2048, snapshotId: 'private-cleanup-10', categories: body.categories, moved: 1, archivedDatabases: [] }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (request.pathname.endsWith('/maintenance/undo')) {
      return new win.Response(JSON.stringify({ ok: true, snapshotId: body.snapshotId, restored: 1 }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (request.pathname.endsWith('/maintenance/purge')) {
      return new win.Response(JSON.stringify({ ok: true, snapshotId: body.snapshotId }), { headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(request.pathname);
  };
  return {
    win, requests, root, act: api.act,
    button: text => [...win.document.querySelectorAll('button')].find(element => element.textContent.trim() === text),
    async close() {
      await api.act(async () => root.unmount());
      channels.forEach(channel => { channel.port1.close(); channel.port2.close(); });
      win.close();
    },
  };
}

const props = {
  stateSnapshot: { version: '0.1.0', refreshMode: 'manual_only', privacyMasked: false, hosts: [], quotas: [], updatedAtIso: '2026-12-06T00:00:00.000Z' },
  privacyMasked: false,
  onTogglePrivacy() {},
  interfaceSettings: { hudEnabled: true, antigravityI18n: true, cursorI18n: true },
  onChangeInterfaceSetting: async () => {},
  onChangeRefreshMode: async () => {},
  connectionLive: true,
  lastSyncError: null,
  loopbackBaseUrl: 'http://127.0.0.1:17321',
  onRetry() {},
  authBaseInput: 'http://127.0.0.1:17321',
  authTokenInput: 'ab'.repeat(32),
  authError: '',
  onAuthBaseChange() {},
  onAuthTokenChange() {},
  onApplyAuth(event) { event.preventDefault(); },
  onRequestSafeRestart() {},
};

test('settings exposes storage summary and the maintenance dialog can clean, undo and purge', async () => {
  const h = harness();
  try {
    await h.act(async () => h.root.render(h.win.UITest.createElement(h.win.UITest.MoreDiagnosticsView, props)));
    await h.act(async () => { await pause(); });
    assert.match(h.win.document.body.textContent, /存储与维护/);
    assert.match(h.win.document.body.textContent, /可释放 3 KB/);
    await h.act(async () => h.button('管理存储…').click());
    await h.act(async () => { await pause(); });
    assert.match(h.win.document.body.textContent, /可释放缓存/);
    assert.match(h.win.document.body.textContent, /可瘦身日志/);
    assert.match(h.win.document.body.textContent, /受保护核心数据/);
    assert.match(h.win.document.body.textContent, /页面缓存/);
    assert.match(h.win.document.body.textContent, /只读/);
    const snapshots = h.win.document.querySelectorAll('.gb-maint-snapshots li');
    assert.equal(snapshots.length, 2);
    const localTime = new Date(scanBody.snapshots[0].at).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' });
    assert.equal(snapshots[0].querySelector('strong').textContent, localTime);
    assert.equal(snapshots[1].querySelector('strong').textContent, '快照时间未知');
    assert.equal(snapshots[1].querySelector('button').disabled, true);
    assert.doesNotMatch(h.win.document.body.innerHTML, /private-cleanup-/);
    await h.act(async () => h.button('30 天').click());
    await h.act(async () => { await pause(); });
    assert.ok(h.requests.some(request => request.path.endsWith('/maintenance/scan') && request.search.includes('retentionDays=30')));
    await h.act(async () => h.button('一键安全清理').click());
    await h.act(async () => { await pause(); });
    const clean = h.requests.find(request => request.path.endsWith('/maintenance/clean'));
    assert.equal(clean.method, 'POST');
    assert.ok(clean.body.categories.includes('Cache'));
    assert.equal(clean.body.retentionDays, 30);
    await h.act(async () => h.button('一键撤回还原').click());
    await h.act(async () => { await pause(); });
    assert.equal(h.requests.find(request => request.path.endsWith('/maintenance/undo')).body.snapshotId, scanBody.snapshots[0].id);
    await h.act(async () => h.button('彻底删除快照').click());
    assert.equal(h.requests.some(request => request.path.endsWith('/maintenance/purge')), false);
    await h.act(async () => h.button('确认彻底删除').click());
    await h.act(async () => { await pause(); });
    const purge = h.requests.find(request => request.path.endsWith('/maintenance/purge'));
    assert.equal(purge.body.snapshotId, scanBody.snapshots[0].id);
    assert.equal(purge.body.confirmed, true);
  } finally {
    await h.close();
  }
});
