import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { TrayPopoverSurface } from './src/components/TrayPopoverSurface.tsx';
      export { createElement, act } from 'react';
      export { createRoot } from 'react-dom/client';`,
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, preserveSymlinks: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  globalName: 'AccountsUi',
  loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"development"' },
  logLevel: 'silent',
});

function harness() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1:5173/', runScripts: 'outside-only', pretendToBeVisual: true });
  const channels = [];
  class Channels extends MessageChannel { constructor() { super(); channels.push(this); } }
  const win = dom.window;
  Object.assign(win, { Headers, Response, AbortController, MessageChannel: Channels, IS_REACT_ACT_ENVIRONMENT: true });
  win.eval(bundle.outputFiles[0].text);
  const api = win.AccountsUi;
  const root = api.createRoot(win.document.getElementById('root'));
  return {
    win,
    ...api,
    render: (Component, props) => api.act(async () => root.render(api.createElement(Component, props))),
    click: (element) => api.act(async () => element.click()),
    button: (text) => [...win.document.querySelectorAll('button')].find((element) => element.textContent.includes(text)),
    async close() {
      await api.act(async () => root.unmount());
      channels.forEach((channel) => { channel.port1.close(); channel.port2.close(); });
      win.close();
    },
  };
}

test('tray popover renders single ChatGPT account with privacy masking and no account switcher', async () => {
  const h = harness();
  try {
    await h.render(h.TrayPopoverSurface, {
      stateSnapshot: {
        version: '0.1.0',
        refreshMode: 'manual_only',
        privacyMasked: false,
        updatedAtIso: new Date().toISOString(),
        hosts: [],
        quotas: [{
          host: 'codex',
          accountScopeId: 'codex-main',
          accountLabel: 'user@example.com',
          status: 'ok',
          fetchedAtIso: new Date().toISOString(),
          source: 'chatgpt-app',
          windows: [],
        }],
      },
      ledgerRecords: [],
      ledgerStatus: 'ready',
      privacyMasked: false,
      onTogglePrivacy() {},
      onRefreshQuotas() {},
      onOpenFullWorkbench() {},
      connectionMode: 'live',
    });
    assert.equal(h.win.document.querySelector('.tray-account-switch'), null);
    assert.equal(h.button('账号'), undefined);
    const tabs = [...h.win.document.querySelectorAll('[role="tab"]')].map((el) => el.textContent.trim());
    assert.deepEqual(tabs, ['用量', '配额']);
    await h.click(h.button('配额'));
    assert.match(h.win.document.querySelector('.tray-account').textContent, /user@example\.com/);
    assert.match(h.win.document.querySelector('.tray-plan-badge').textContent, /待确认/);

    await h.render(h.TrayPopoverSurface, {
      tab: 'quota',
      stateSnapshot: {
        version: '0.1.0',
        refreshMode: 'manual_only',
        privacyMasked: true,
        updatedAtIso: new Date().toISOString(),
        hosts: [],
        quotas: [{
          host: 'codex',
          accountScopeId: 'codex-main',
          accountLabel: 'user@example.com',
          status: 'ok',
          fetchedAtIso: new Date().toISOString(),
          source: 'chatgpt-app',
          windows: [],
        }],
      },
      ledgerRecords: [],
      ledgerStatus: 'ready',
      privacyMasked: true,
      onTogglePrivacy() {},
      onRefreshQuotas() {},
      onOpenFullWorkbench() {},
      connectionMode: 'live',
    });
    assert.equal(h.win.document.body.textContent.includes('user@example.com'), false);
    assert.match(h.win.document.querySelector('.tray-account').textContent, /u\*\*\*@\*\*\*\.com/);
  } finally {
    await h.close();
  }
});

test('workbench App unmounts multi-account, recall, and handoff views for pure 4-page GPTBox', () => {
  const source = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /AccountsView/);
  assert.doesNotMatch(source, /RecallEvidenceView/);
  assert.doesNotMatch(source, /HandoffWorkbenchView/);
  assert.doesNotMatch(source, /setActiveView\('accounts'\)/);
});

test('tray popover never exposes multi-host tabs even if legacy tab prop is passed', async () => {
  const h = harness();
  try {
    await h.render(h.TrayPopoverSurface, {
      tab: 'antigravity',
      onTabChange() {},
      stateSnapshot: { version: '0.1.0', refreshMode: 'manual_only', privacyMasked: false, updatedAtIso: new Date().toISOString(), hosts: [], quotas: [] },
      ledgerRecords: [],
      ledgerStatus: 'ready',
      privacyMasked: false,
      onTogglePrivacy() {},
      onRefreshQuotas() {},
      onOpenFullWorkbench() {},
      connectionMode: 'live',
    });
    const tablist = h.win.document.querySelector('[role="tablist"]');
    assert.equal(tablist.getAttribute('aria-label'), '菜单栏一级分页');
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    assert.deepEqual(tabs.map((el) => el.textContent.trim()), ['用量', '配额']);
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
    assert.doesNotMatch(tablist.textContent, /Antigravity|Gemini|Cursor|账号/);
    assert.equal(h.win.document.querySelector('h1').textContent, 'GPTBox');
  } finally {
    await h.close();
  }
});
