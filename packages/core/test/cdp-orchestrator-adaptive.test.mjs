import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { JSDOM } from 'jsdom';
import { CdpOrchestrator, hudPollDelayMs, metricsFingerprint } from '../src/cdp-orchestrator.ts';
import { HOSTS } from '../../cdp-runtime/src/hosts.ts';

test('poll delay is 250ms while active and for 15s after streaming ends', () => {
  assert.equal(hudPollDelayMs(true, Number.NEGATIVE_INFINITY, 10_000), 250);
  assert.equal(hudPollDelayMs(false, Number.NEGATIVE_INFINITY, 10_000), 1000);
  assert.equal(hudPollDelayMs(false, 0, 14_999), 250);
  assert.equal(hudPollDelayMs(false, 0, 15_000), 1000);
});

test('streaming fingerprint ignores ticking durations and idle fingerprint keeps the final ones', () => {
  const streaming = {
    inFlightModelDurationSeconds: 2, currentTurnModelDurationSeconds: 2, activeModelStepCount: 1,
    activity: 'streaming', currentTurnDurationSec: 3, updatedAtMs: 10, metricsSequence: 1, totalTokens: 5,
    detail: { modelDurationSec: 2, toolDurationSec: 1, tokens: { output: 1 } },
  };
  const ticked = {
    ...streaming, inFlightModelDurationSeconds: 7, currentTurnModelDurationSeconds: 7, currentTurnDurationSec: 8, updatedAtMs: 99, metricsSequence: 4,
    detail: { modelDurationSec: 7, toolDurationSec: 6, tokens: { output: 1 } },
  };
  assert.equal(metricsFingerprint(streaming), metricsFingerprint(ticked));
  assert.notEqual(metricsFingerprint(ticked), metricsFingerprint({ ...ticked, activeModelStepCount: 0, activeToolStepCount: 1 }));
  const agents = { ...streaming, activity: 'idle', activeSubagents: 1 };
  const agentsTicked = { ...agents, currentTurnDurationSec: 9, detail: { ...agents.detail, modelDurationSec: 8, toolDurationSec: 4 } };
  assert.equal(metricsFingerprint(agents), metricsFingerprint(agentsTicked));
  const idle = { ...streaming, activity: 'idle', currentTurnDurationSec: 8, detail: { modelDurationSec: 7, toolDurationSec: 6, tokens: { output: 1 } } };
  const idleLater = { ...idle, updatedAtMs: 500, metricsSequence: 9 };
  const idleLonger = { ...idle, currentTurnDurationSec: 9 };
  assert.notEqual(metricsFingerprint(streaming), metricsFingerprint(idle));
  assert.equal(metricsFingerprint(idle), metricsFingerprint(idleLater));
  assert.notEqual(metricsFingerprint(idle), metricsFingerprint(idleLonger));
});

function pageFixture(url, markup) {
  const profile = HOSTS.codex, appPath = '/fixture/' + profile.displayName + '.app';
  const dom = new JSDOM(markup, { url, pretendToBeVisual: true, runScripts: 'outside-only' });
  const page = { dom, evaluations: [] };
  class Socket extends EventEmitter {
    async connect() {}
    async send(method, args = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root', url } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'boot' };
      if (method === 'Runtime.addBinding') {
        dom.window[args.name] = payload => this.emit('Runtime.bindingCalled', { name: args.name, payload, executionContextId: 9 });
      }
      return {};
    }
    async evaluate(script, context) {
      assert.equal(context, 9);
      page.evaluations.push(script);
      return dom.window.eval(script);
    }
    close() { this.emit('disconnected'); }
  }
  page.options = {
    appPath, profileDir: '/nonexistent-gptbox-fixture-profile', createClient: () => new Socket(),
    io: {
      platform: 'darwin', readFile: async () => '9222\n/devtools/browser/test\n',
      inspectBundle: async () => ({ version: 'fixture', legacyPatch: false }),
      exec: async (file, args) => ({ stdout: file.endsWith('lsof') ? 'p1\nn127.0.0.1:9222' : file === '/bin/ps' ? appPath + '/Contents/MacOS/' + profile.displayName : args.includes('-dv') ? 'TeamIdentifier=' + profile.teamId : '' }),
      fetch: async target => Response.json(String(target).endsWith('/json/version')
        ? { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/test' }
        : [{ id: 'same-target-id', type: 'page', url: dom.window.location.href, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/test' }]),
    },
  };
  page.pushes = () => page.evaluations.filter(script => script.startsWith('globalThis.__GPTBOX_HUD_V1__?.applyMetrics'));
  return page;
}

function metric(over = {}) {
  return {
    host: 'codex', conversationId: 'thread-1', activity: 'streaming', turnCount: 2, currentTurnDurationSec: 1,
    tokensPerSecond: 10, activeSubagents: 0, totalTokens: 100, cacheHitRatio: 0.2, modelShortName: 'LOCAL-MODEL',
    contextFillRatio: 0.1, contextIsApproximate: false, compactionCount: 0,
    detail: {
      ttftSec: 0.2, modelDurationSec: 1, toolDurationSec: 0.4,
      tokens: { uncachedInput: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
      estimatedUsd: 0.01, estimatedSavedUsd: 0, usedModels: ['LOCAL-MODEL'],
    },
    updatedAtMs: 1000,
    ...over,
    detail: { ttftSec: 0.2, modelDurationSec: 1, toolDurationSec: 0.4, tokens: { uncachedInput: 1, cacheRead: 0, cacheWrite: 0, output: 1 }, estimatedUsd: 0.01, estimatedSavedUsd: 0, usedModels: ['LOCAL-MODEL'], ...over.detail },
  };
}

test('active polls keep a stable fingerprint and the idle sample flushes final durations once', async t => {
  const page = pageFixture('app://-/thread/thread-1', '<main data-codex-composer><div data-composer-input contenteditable="true"></div></main>');
  let current = metric();
  const reads = [];
  const runtime = new CdpOrchestrator({
    codex: async (id, slot) => { reads.push([id, slot]); return current; },
    antigravity: async () => null,
  }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect();
  assert.equal(runtime.pollDelayMs(), 1000);
  await runtime.sample();
  assert.equal(page.pushes().length, 1);
  assert.equal(runtime.pollDelayMs(), 250);
  assert.equal(runtime.status().hudMetrics[0].currentTurnDurationSec, 1);
  current = metric({ currentTurnDurationSec: 5, updatedAtMs: 2000, detail: { modelDurationSec: 4, toolDurationSec: 2 } });
  await runtime.sample();
  assert.equal(page.pushes().length, 1);
  assert.equal(runtime.status().hudMetrics[0].currentTurnDurationSec, 1);
  current = metric({ currentTurnDurationSec: 5, totalTokens: 140, updatedAtMs: 2500, detail: { modelDurationSec: 4, toolDurationSec: 2 } });
  await runtime.sample();
  assert.equal(page.pushes().length, 2);
  assert.equal(runtime.status().hudMetrics[0].totalTokens, 140);
  current = metric({ activity: 'idle', currentTurnDurationSec: 9, totalTokens: 140, updatedAtMs: 3000, detail: { modelDurationSec: 6, toolDurationSec: 3 } });
  await runtime.sample();
  assert.equal(page.pushes().length, 3);
  assert.equal(runtime.status().hudMetrics[0].activity, 'idle');
  assert.equal(runtime.status().hudMetrics[0].currentTurnDurationSec, 9);
  assert.equal(runtime.pollDelayMs(Date.now() + 1000), 250);
  assert.equal(runtime.pollDelayMs(Date.now() + 20_000), 1000);
  current = metric({ activity: 'idle', currentTurnDurationSec: 9, totalTokens: 140, updatedAtMs: 9000, detail: { modelDurationSec: 6, toolDurationSec: 3 } });
  await runtime.sample();
  assert.equal(page.pushes().length, 3);
  assert.deepEqual(reads.map(call => call[0]), ['thread-1', 'thread-1', 'thread-1', 'thread-1', 'thread-1']);
});

test('codex orchestrator ignores vscode-remote ssh markers and reads local codex thread directly', async t => {
  const page = pageFixture('app://-/thread/thread-1', '<main data-codex-composer data-workspace-uri="vscode-remote://ssh-remote+alice@build-box/work"><div data-composer-input contenteditable="true"></div></main>');
  page.dom.window.document.title = '[SSH: alice@build-box] ChatGPT';
  let reads = 0;
  const runtime = new CdpOrchestrator({
    codex: async () => { reads += 1; return metric({ totalTokens: 120, modelShortName: 'GPT-6' }); },
  }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect();
  await runtime.sample();
  assert.equal(reads, 1);
  assert.equal(page.pushes().length, 1);
  const pushed = runtime.status().hudMetrics[0];
  assert.equal(pushed.host, 'codex');
  assert.equal(pushed.totalTokens, 120);
  assert.equal(pushed.modelShortName, 'GPT-6');
});

test('reader errors retain a frozen exact snapshot and recover without changing the pane binding', async t => {
  const page = pageFixture('app://-/thread/thread-1', '<main data-codex-composer><div data-composer-input contenteditable="true"></div></main>');
  let fails = false;
  const runtime = new CdpOrchestrator({ codex: async () => { if (fails) throw new Error('temporary locked database'); return metric(); }, antigravity: async () => null }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect(); await runtime.sample();
  const original = runtime.status().hudMetrics[0];
  fails = true; await runtime.sample();
  const cached = runtime.status().hudMetrics[0];
  assert.equal(cached.availability, 'cached'); assert.equal(cached.activity, 'idle');
  assert.equal(cached.totalTokens, original.totalTokens); assert.equal(cached.paneBindingId, original.paneBindingId);
  assert.equal(cached.domIsStreaming, false);
  fails = false; await runtime.sample();
  assert.equal(runtime.status().hudMetrics[0].activity, 'streaming');
});

test('an explicit missing thread receives unavailable instead of an endless loading skeleton', async t => {
  const page = pageFixture('app://-/thread/thread-1', '<main data-codex-composer><div data-composer-input contenteditable="true"></div></main>');
  const runtime = new CdpOrchestrator({ codex: async () => null, antigravity: async () => null }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect(); await runtime.sample();
  assert.equal(runtime.status().hudMetrics[0].availability, 'unavailable');
  const i = [...page.dom.window.__GPTBOX_HUD_V1__.instances.values()][0];
  assert.equal(i.shadow.querySelector('.is-skeleton'), null);
  assert.equal(i.shadow.querySelector('.hud-tok-total').textContent, '—');
});

test('a stale DOM spinner cannot resurrect a finished child or override the Codex census', async t => {
  const page = pageFixture('app://-/thread/thread-1', '<main data-codex-composer><div data-composer-input contenteditable="true"></div>' +
    '<section data-testid="subagent-card" data-thread-id="child"><span data-testid="agent-loading"></span></section></main>');
  let result = metric({ activity: 'idle', activeSubagents: 0, subagentCount: 2 });
  const runtime = new CdpOrchestrator({ codex: async () => result }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect();
  const read = async () => { await runtime.sample(); const m = runtime.status().hudMetrics[0];
    return [m.conversationId, m.activity, m.activeSubagents, m.runningSubagentCount, m.isSubagentRunning]; };
  assert.deepEqual(await read(), ['thread-1', 'idle', 0, 0, false]);
  result = metric({ activity: 'idle', activeSubagents: 2, subagentCount: 2 });
  assert.deepEqual(await read(), ['thread-1', 'idle', 2, 2, true]);
  result = metric({ activity: 'idle' });
  assert.deepEqual(await read(), ['thread-1', 'running', 1, 1, true]);
});

test('a missed binding can re-report and a first read failure recovers with a normalized UUID', async t => {
  const uuid = '01a24a1f-765b-7962-bcd6-edfd6ae8da9f';
  const compact = uuid.toUpperCase().replaceAll('-', '');
  const page = pageFixture('app://-/thread/' + compact, '<main data-codex-composer><div data-composer-input contenteditable="true"></div></main>');
  let fail = true;
  const runtime = new CdpOrchestrator({ codex: async () => {
    if (fail) throw new Error('temporary failure');
    return metric({ conversationId: uuid });
  } }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect();
  runtime.slots.clear();
  page.dom.window.__GPTBOX_HUD_V1__.reportBindings();
  await runtime.sample();
  assert.equal(runtime.status().hudMetrics[0].availability, 'unavailable');
  fail = false;
  await runtime.sample();
  const latest = runtime.status().hudMetrics[0];
  assert.equal(latest.conversationId, compact);
  assert.equal(latest.contextFillRatio, .1);
});
