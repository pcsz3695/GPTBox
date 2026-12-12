import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';

const bundle = await build({
  stdin: {
    contents: `export { OverviewHostsView } from './src/views/OverviewHostsView.tsx';
      export { QuotaLedgerView } from './src/views/QuotaLedgerView.tsx';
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
  globalName: 'UITest',
  loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"development"' },
  logLevel: 'silent',
});

function harness() {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://127.0.0.1:5173/', runScripts: 'outside-only', pretendToBeVisual: true });
  const channels = [];
  class Channels extends MessageChannel {
    constructor() {
      super();
      channels.push(this);
    }
  }
  const win = dom.window;
  Object.assign(win, { Headers, Response, TextDecoder, AbortController, MessageChannel: Channels, IS_REACT_ACT_ENVIRONMENT: true });
  win.eval(bundle.outputFiles[0].text);
  const api = win.UITest;
  const root = api.createRoot(win.document.getElementById('root'));
  return {
    win,
    render: (Component, props) => api.act(async () => root.render(api.createElement(Component, props))),
    button: (text) => [...win.document.querySelectorAll('button')].find((el) => el.textContent.includes(text)),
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

const now = Date.now();
function record(id, host, tokens) {
  return {
    id,
    host,
    accountScopeId: 'home',
    conversationId: id,
    turnId: id,
    model: host === 'codex' ? 'gpt-5.4' : 'gemini-3.8-flash',
    startedAtMs: now,
    finishedAtMs: now,
    tokens: { uncachedInput: tokens, cacheRead: 0, cacheWrite: 0, output: 0 },
    estimatedUsd: 1,
    estimatedSavedUsd: 0.25,
    tokensPerSecond: 10,
  };
}

const state = {
  version: '0.1.0',
  refreshMode: 'manual_only',
  privacyMasked: false,
  updatedAtIso: new Date().toISOString(),
  hosts: [],
  quotas: [
    {
      host: 'codex',
      accountScopeId: 'codex-home',
      accountLabel: 'gpt@example.com',
      status: 'ok',
      source: 'chatgpt-app',
      fetchedAtIso: new Date().toISOString(),
      windows: [
        { kind: '5h', label: '5 小时', remainingFraction: 0.72, resetAtIso: new Date(now + 7200_000).toISOString() },
        { kind: 'weekly', label: '每周', remainingFraction: 0.9, resetAtIso: new Date(now + 86400_000).toISOString() },
      ],
    },
    {
      host: 'antigravity',
      accountScopeId: 'ag-home',
      accountLabel: 'other@example.com',
      status: 'ok',
      source: 'test',
      fetchedAtIso: new Date().toISOString(),
      windows: [{ kind: 'weekly', label: 'Antigravity 每周', remainingFraction: 0.12, resetAtIso: null }],
    },
  ],
};

test('Overview and Ledger omit SSH environment selector, render 1:1 GravityBox 3-column KPIs, and lock strictly to local Codex host', async (t) => {
  const h = harness();
  t.after(() => h.close());

  await h.render(h.win.UITest.OverviewHostsView, {
    stateSnapshot: state,
    ledgerSummary: null,
    ledgerRecords: [record('codex-1', 'codex', 111000), record('ag-1', 'antigravity', 222000)],
    refreshingQuotas: false,
    onRefreshQuotas() {},
    onOpenUsage() {},
  });

  assert.equal(h.win.document.querySelector('[data-environment-selector]'), null);
  assert.equal(h.button('SSH:'), undefined);
  assert.equal(h.win.document.querySelectorAll('.gb-kpi-grid .gb-kpi').length, 3);
  const overviewText = h.win.document.body.textContent;
  assert.equal(overviewText.includes('111K'), true);
  assert.equal(overviewText.includes('累计 111K Token'), true);
  assert.equal(overviewText.includes('333K'), false);
  assert.equal(overviewText.includes('72%'), true);
  assert.equal(overviewText.includes('90%'), true);
  assert.equal(overviewText.includes('other@example.com'), false);
  assert.equal(overviewText.includes('今日活跃模型'), true);

  await h.render(h.win.UITest.QuotaLedgerView, {
    windowRange: 'all',
    onWindowRangeChange() {},
    ledgerSummary: null,
    ledgerRecords: [record('codex-1', 'codex', 111000), record('ag-1', 'antigravity', 222000)],
    totalRecords: 1,
    loading: false,
    onRefresh() {},
  });

  assert.equal(h.win.document.querySelector('[data-environment-selector]'), null);
  const ledgerText = h.win.document.body.textContent;
  assert.equal(ledgerText.includes('111K'), true);
  assert.equal(ledgerText.includes('333K'), false);
  assert.match(ledgerText, /请求数\s*1/);
});
