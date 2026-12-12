import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JSDOM } from 'jsdom';
import { CdpOrchestrator, CodexAdapter, LoopbackServer, StorageEngine } from '../src/index.ts';
import { hudPollDelayMs, metricsFingerprint } from '../src/cdp-orchestrator.ts';
import { HOSTS } from '../../cdp-runtime/src/hosts.ts';
import { LOOPBACK_API_PATHS as P } from '../../shared/src/index.ts';

function pageFixture(host, url, markup) {
  const profile = HOSTS[host], appPath = '/fixture/' + profile.displayName + '.app';
  const dom = new JSDOM(markup, { url, pretendToBeVisual: true, runScripts: 'outside-only' });
  const page = { dom, scripts: new Map(), bindings: [], evaluations: [] };
  class Socket extends EventEmitter {
    async connect() {}
    async send(method, args = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root', url } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') { const id = String(page.scripts.size + 1); page.scripts.set(id, args.source); return { identifier: id }; }
      if (method === 'Page.removeScriptToEvaluateOnNewDocument') page.scripts.delete(args.identifier);
      if (method === 'Runtime.addBinding') {
        page.bindings.push(args.name);
        dom.window[args.name] = payload => this.emit('Runtime.bindingCalled', { name: args.name, payload, executionContextId: 9 });
      }
      return {};
    }
    async evaluate(script, context) { assert.equal(context, 9); page.evaluations.push(script); return dom.window.eval(script); }
    close() { this.emit('disconnected'); }
  }
  page.options = {
    appPath, profileDir: '/nonexistent-omnibox-fixture-profile', createClient: () => new Socket(),
    io: { platform: 'darwin', readFile: async () => '9222\n/devtools/browser/test\n',
      inspectBundle: async () => ({ version: 'fixture', legacyPatch: false }),
      exec: async (file, args) => ({ stdout: file.endsWith('lsof') ? 'p1\nn127.0.0.1:9222' : file === '/bin/ps' ? appPath + '/Contents/MacOS/' + profile.displayName : args.includes('-dv') ? 'TeamIdentifier=' + profile.teamId : '' }),
      fetch: async url => Response.json(url.endsWith('/json/version') ? { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/test' } :
        [{ id: 'same-target-id', type: 'page', url: dom.window.location.href, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/test' }]),
    },
  };
  return page;
}

test('only Codex is connected while legacy API settings stay compatible', async t => {
  const page = pageFixture('codex', 'app://-/index.html', '<main data-codex-composer="true"><div data-composer-input contenteditable="true"></div><button>Settings</button></main>');
  let obsoleteCalls = 0;
  const unused = () => { obsoleteCalls++; throw new Error('obsolete host accessed'); };
  const ignoredOptions = new Proxy({}, { get: unused });
  const runtime = new CdpOrchestrator({ codex: async () => null, antigravity: unused, 'cursor-grok': unused },
    { codex: page.options, antigravity: ignoredOptions, 'cursor-grok': ignoredOptions });
  const store = new StorageEngine(':memory:');
  const server = new LoopbackServer(store, { runtime, adapters: [] });
  t.after(async () => { await server.close(); store.close(); page.dom.window.close(); });
  const { port, token } = await server.start();
  const request = (path, patch) => fetch('http://127.0.0.1:' + port + path, {
    method: patch ? 'PATCH' : 'GET', headers: { 'x-omnibox-access': token, 'content-type': 'application/json' },
    body: patch ? JSON.stringify(patch) : undefined,
  });
  const settings = async patch => { const response = await request(P.SETTINGS, patch); assert.equal(response.status, 200); };
  assert.deepEqual([...runtime.managers.keys()], ['codex']);
  await runtime.managers.get('codex').tryConnect();
  await runtime.sample();
  const status = await (await request(P.CDP_STATUS)).json();
  assert.deepEqual(status.hudMetrics.map(m => m.host), ['codex']);
  assert.equal(status.hudMetrics[0].availability, 'new_chat');
  const shadow = () => page.dom.window.document.querySelector('[data-omnibox-hud]')?.shadowRoot;
  assert.equal(shadow().querySelectorAll('button.capsule').length, 3);
  assert.equal(shadow().querySelectorAll('.hud-popover[role="dialog"]').length, 3);
  assert.equal(shadow().querySelector('.hud-turn-text').textContent, '新对话');
  await settings({ antigravityLocale: 'en-US', cursorI18n: true });
  assert.equal(runtime.status().cursorI18nState.mode, 'disabled');
  assert.equal(runtime.status().antigravityI18nState.mode, 'disabled');
  assert.equal(runtime.status().cursorI18n, false);
  await runtime.configure('en-US', true);
  assert.equal(shadow().querySelector('.hud-turn-text').textContent, 'New chat');
  assert.equal(shadow().querySelector('.hud-cache-prefix').textContent, 'Cache');
  await settings({ cursorI18n: false });
  assert.equal(shadow().querySelector('.hud-turn-text').textContent, 'New chat');
  await settings({ hudEnabled: false });
  assert.equal(shadow(), undefined);
  assert.deepEqual(runtime.status().hudMetrics, []);
  await settings({ hudEnabled: true });
  assert.equal(shadow().querySelector('.hud-turn-text').textContent, '新对话');
  await runtime.configure('en-US', true);
  assert.equal(shadow().querySelector('.hud-turn-text').textContent, 'New chat');
  await runtime.configure('zh-CN', true);
  assert.equal(shadow().querySelector('.hud-turn-text').textContent, '新对话');
  assert.equal(page.dom.window.document.querySelector('button').textContent, 'Settings');
  assert.equal(page.dom.window.__OMNIBOX_I18N_V1__, undefined);
  assert.ok(!page.bindings.includes('__omniboxI18nChanged'));
  assert.ok([...page.scripts.values()].every(script => !script.includes('omniboxI18nEngine')));
  assert.ok(page.evaluations.every(script => !script.includes('const workspaces = []') && !script.startsWith('globalThis.__OMNIBOX_I18N_V1__?.setMode')));
  for (const host of ['antigravity', 'cursor-grok']) {
    const input = { host, installed: true, running: true, cdpConnected: false };
    assert.equal(runtime.connection(input), input);
  }
  assert.equal(obsoleteCalls, 0);
  await runtime.stop();
  assert.deepEqual(runtime.status().hudMetrics, []);
  assert.equal(runtime.stop(), runtime.close());
});

test('blank Codex pages stay on 新对话, and a thread switch discards a late result', async t => {
  const page = pageFixture('codex', 'app://-/index.html', '<main data-codex-composer="true"><div data-composer-input contenteditable="true"></div></main>');
  const calls = [];
  let release, response;
  const metric = { host: 'codex', conversationId: 'named', activity: 'idle', turnCount: 2, totalTokens: 50, currentTurnDurationSec: 3, detail: { tokens: {} } };
  const runtime = new CdpOrchestrator({
    codex: async (id) => { calls.push(id); return id ? response : { ...metric, conversationId: 'poison', totalTokens: 999 }; },
    antigravity: async () => null,
  }, { codex: page.options });
  const manager = runtime.managers.get('codex');
  t.after(async () => { release?.(null); await runtime.close(); page.dom.window.close(); });
  await manager.tryConnect();
  const api = page.dom.window.__OMNIBOX_HUD_V1__;
  await runtime.sample();
  assert.deepEqual(calls, [], 'a blank page must not ask the Codex reader for a session');
  const old = [...api.instances.values()][0];
  const oldBindingId = old.bindingId;
  assert.equal(old.shadow.querySelector('.hud-turn-text').textContent, '新对话');
  assert.equal(runtime.status().hudMetrics[0].availability, 'new_chat');
  response = new Promise(resolve => { release = resolve; });
  page.dom.window.document.querySelector('main').setAttribute('data-thread-id', 'named'); api.sync();
  const pending = runtime.sample();
  page.dom.window.document.querySelector('main').setAttribute('data-thread-id', 'other'); api.sync();
  release(metric); await pending;
  assert.equal(runtime.status().hudMetrics.filter(item => item.conversationId === 'named').length, 0);
  response = metric;
  page.dom.window.document.querySelector('main').setAttribute('data-thread-id', 'named'); api.sync();
  const instance = [...api.instances.values()][0];
  assert.equal(instance, old, 'SPA switches preserve the mounted dock');
  assert.notEqual(instance.bindingId, oldBindingId, 'SPA switches replace the metrics binding');
  const tokens = instance.shadow.querySelector('.hud-tok-total');
  const session = instance.shadow.querySelector('.hud-turn-text');
  const popovers = [...instance.shadow.querySelectorAll('.hud-popover')];
  assert.equal(instance.shadow.querySelectorAll('[role="toolbar"] button.capsule').length, 3);
  assert.equal(popovers.length, 3);
  assert.equal(api.applyMetrics({ ...metric, paneSlotId: instance.slotId, paneBindingId: oldBindingId, sessionRevision: 99, metricsSequence: 1 }), false);
  await runtime.sample();
  assert.equal(tokens.textContent, '50 tok');
  const arrows = popovers.map(popover => popover.querySelector('.hud-popover-arrow'));
  const named = runtime.status().hudMetrics.find(item => item.conversationId === 'named');
  response = { ...metric, totalTokens: 70 }; await runtime.sample();
  const updated = runtime.status().hudMetrics.find(item => item.conversationId === 'named');
  assert.equal(updated.sessionRevision, named.sessionRevision, 'an exact thread keeps its revision while values change');
  assert.ok(updated.metricsSequence > named.metricsSequence);
  assert.equal(tokens.textContent, '70 tok');
  assert.equal(instance.shadow.querySelector('#hud-popover-tokens .hud-popover-badge').textContent, '70 tok');
  popovers.forEach((popover, i) => {
    assert.equal(popover.querySelector('.hud-popover-arrow'), arrows[i], 'metric updates preserve the arrow node');
    assert.equal(arrows[i].querySelectorAll('svg path').length, 2);
  });
  page.dom.window.document.querySelector('main').removeAttribute('data-thread-id'); api.sync();
  await runtime.sample();
  assert.equal(session.textContent, '新对话');
  assert.equal(tokens.textContent, '—');
  assert.equal(runtime.status().hudMetrics[0].availability, 'new_chat');
  page.dom.window.document.querySelector('main').setAttribute('data-thread-id', 'named'); api.sync();
  response = null; await runtime.sample();
  assert.equal(runtime.status().hudMetrics.length, 1);
  assert.equal(runtime.status().hudMetrics[0].availability, 'unavailable');
  assert.equal(tokens.textContent, '—');
  assert.equal(session.textContent, '暂无数据');
  for (const popover of popovers) {
    assert.equal(popover.hidden, true);
    assert.doesNotMatch(popover.querySelector('.hud-popover-inner').textContent, /\b70\b/);
  }
});

test('a HUD-rejected metrics packet does not stick its fingerprint', async t => {
  const page = pageFixture('codex', 'app://-/index.html', '<main data-thread-id="thread-1" data-codex-composer="true"><div data-composer-input contenteditable="true"></div></main>');
  const metric = { host: 'codex', conversationId: 'thread-1', activity: 'idle', turnCount: 2, totalTokens: 50, currentTurnDurationSec: 3, availability: 'ready', detail: { tokens: {} } };
  const runtime = new CdpOrchestrator({
    codex: async () => metric,
    antigravity: async () => null,
  }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect();
  const inst = [...page.dom.window.__OMNIBOX_HUD_V1__.instances.values()][0];
  inst.conversationId = '';
  const calls = () => page.evaluations.filter(script => script.includes('applyMetrics')).length;
  const before = calls();
  await runtime.sample();
  const once = calls();
  assert.ok(once > before);
  assert.equal(inst.metrics ?? null, null);
  await runtime.sample();
  assert.ok(calls() > once);
  assert.equal(inst.metrics ?? null, null);
});

test('Codex native routes push exact live session metrics without enabling i18n', async t => {
  for (const [route, id] of [
    ['app://-/thread/named', 'named'],
    ['app://-/index.html#/thread/named', 'named'],
    ['app://-/index.html?initialRoute=%2Fthread%2Fnamed', 'named'],
  ]) await t.test(route, async t => {
    const home = await mkdtemp(join(tmpdir(), 'omnibox-codex-route-'));
    await mkdir(join(home, 'sessions'));
    const epoch = 1700000000000;
    let now = epoch + 5000;
    t.mock.method(Date, 'now', () => now);
    const line = (type, payload, sec = 0) => JSON.stringify({ type, payload, timestamp: new Date(epoch + sec * 1000).toISOString() });
    const store = new StorageEngine(':memory:'), adapter = new CodexAdapter(home);
    const page = pageFixture('codex', route, '<main data-codex-composer="true"><div data-composer-input contenteditable="true"></div><button>Settings</button></main>');
    const runtime = new CdpOrchestrator({ codex: (id, slot) => adapter.hudMetrics(id, slot, store), antigravity: async () => null }, { codex: page.options });
    t.after(async () => { await runtime.close(); await adapter.close(); store.close(); page.dom.window.close(); await rm(home, { recursive: true, force: true }); });
    await runtime.managers.get('codex').tryConnect();
    const api = page.dom.window.__OMNIBOX_HUD_V1__, instance = [...api.instances.values()][0];
    assert.ok(instance);
    await runtime.sample();
    assert.equal(runtime.status().hudMetrics.length, 1);
    assert.equal(runtime.status().hudMetrics[0].availability, 'unavailable', 'no session data means no real metrics');
    for (const name of ['named', 'latest']) await writeFile(join(home, 'sessions/rollout-' + name + '.jsonl'), [
      line('session_meta', { id: name, source: 'vscode' }),
      line('event_msg', { type: 'task_started', turn_id: 'turn1' }),
      line('turn_context', { turn_id: 'turn1', model: 'gpt-6-astra' }),
      line('token_usage_record', { thread_id: name, turn_id: 'turn1', response_id: name + '-r1', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5 } }, 3),
      line('event_msg', { type: 'token_count', info: { model_context_window: 400, last_token_usage: { input_tokens: 100 } } }, 3), '',
    ].join('\n'));
    // Also expire explicit-thread discovery, which may have run before the file existed.
    now += 10001;
    await runtime.sample();
    let current = runtime.status().hudMetrics[0];
    assert.equal(current.conversationId, id);
    assert.equal(current.association, 'exact');
    assert.equal(current.turnCount, 1); assert.equal(current.activity, 'running');
    assert.equal(current.currentTurnDurationSec, (now - epoch) / 1000);
    assert.equal(current.totalTokens, 120); assert.equal(current.cacheHitRatio, .4);
    assert.equal(current.contextFillRatio, .25); assert.equal(current.modelShortName, 'GPT-6 Astra');
    assert.equal(current.detail.tokens.reasoningOutput, 5);
    assert.equal(instance.shadow.querySelector('.hud-tok-total').textContent, '120 tok');
    await appendFile(join(home, 'sessions/rollout-' + id + '.jsonl'), [
      line('token_usage_record', { thread_id: id, turn_id: 'turn1', response_id: id + '-r2', usage: { input_tokens: 50, cached_input_tokens: 20, output_tokens: 10 } }, 18),
      line('event_msg', { type: 'task_complete', turn_id: 'turn1' }, 20), '',
    ].join('\n'));
    await runtime.sample();
    current = runtime.status().hudMetrics[0];
    assert.equal(current.totalTokens, 180); assert.equal(current.currentTurnDurationSec, 20);
    assert.equal(current.activity, 'idle'); assert.equal(current.detail.tokens.output, 30);
    assert.equal(instance.shadow.querySelector('.hud-tok-total').textContent, '180 tok');
    assert.equal(page.dom.window.document.querySelector('button').textContent, 'Settings');
    assert.equal(page.dom.window.__OMNIBOX_I18N_V1__, undefined);
    assert.equal(HOSTS.codex.i18n, false);
    assert.match(instance.shadow.querySelector('[role="toolbar"]').textContent, /\p{Script=Han}/u);
    page.dom.reconfigure({ url: 'app://-/index.html#/thread/unknown' }); api.sync();
    await runtime.sample();
    assert.equal(runtime.status().hudMetrics.length, 1);
    assert.equal(runtime.status().hudMetrics[0].availability, 'unavailable', 'an explicit unknown thread must not inherit recent-session metrics');
    assert.equal(instance.shadow.querySelector('.hud-tok-total').textContent, '—');
  });
});

test('ChatGPT cloud chat stays unmounted, and a blank Codex mode shows 新对话', async t => {
  const calls = [];
  const page = pageFixture('codex', 'app://-/index.html',
    '<button id="mode" aria-label="切换模式，当前模式：ChatGPT">ChatGPT</button><main><div class="ProseMirror" contenteditable="true" aria-label="询问 ChatGPT"></div></main>');
  const runtime = new CdpOrchestrator({
    codex: async (id) => {
      calls.push(id);
      return { host: 'codex', conversationId: id || 'poison', activity: 'idle', turnCount: 1, totalTokens: 30, currentTurnDurationSec: 1, detail: { tokens: {} }, sessionRevision: 0, metricsSequence: 0, paneSlotId: 'x' };
    },
    antigravity: async () => null,
  }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect();
  const api = page.dom.window.__OMNIBOX_HUD_V1__;
  await runtime.sample();
  assert.equal(api.instances.size, 0);
  assert.equal(runtime.status().hudMetrics.length, 0);
  assert.deepEqual(calls, []);
  page.dom.window.document.querySelector('#mode').setAttribute('aria-label', '切换模式，当前模式：Codex');
  page.dom.window.document.querySelector('.ProseMirror').setAttribute('aria-label', '使用 ChatGPT Work');
  page.dom.window.document.querySelector('.ProseMirror').setAttribute('data-codex-composer', 'true');
  api.sync();
  await runtime.sample();
  assert.equal(api.instances.size, 1);
  assert.deepEqual(calls, []);
  assert.equal([...api.instances.values()][0].shadow.querySelector('.hud-turn-text').textContent, '新对话');
  assert.equal(runtime.status().hudMetrics[0].availability, 'new_chat');
});


test('Codex preserves adaptive polling and accepted-packet deduplication through approval and idle', async t => {
  const page = pageFixture('codex', 'app://-/thread/named', '<main data-codex-composer="true"><div data-composer-input contenteditable="true"></div></main>');
  let current = { host: 'codex', conversationId: 'named', activity: 'streaming', turnCount: 1, totalTokens: 50,
    currentTurnDurationSec: 3, detail: { modelDurationSec: 2, toolDurationSec: 1, tokens: {} } };
  const runtime = new CdpOrchestrator({ codex: async () => current }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect();
  const pushes = () => page.evaluations.filter(s => s.startsWith('globalThis.__OMNIBOX_HUD_V1__?.applyMetrics')).length;
  assert.equal(runtime.pollDelayMs(), 1000);
  await runtime.sample();
  assert.equal(runtime.pollDelayMs(), 250);
  assert.equal(pushes(), 1);
  current = { ...current, currentTurnDurationSec: 8, detail: { ...current.detail, modelDurationSec: 7 } };
  await runtime.sample();
  assert.equal(pushes(), 1, 'renderer-only clock ticks do not push');
  current = { ...current, activity: 'waiting_approval' };
  await runtime.sample();
  assert.equal(pushes(), 2, 'approval phase change pushes once');
  current = { ...current, currentTurnDurationSec: 20 };
  await runtime.sample();
  assert.equal(pushes(), 2, 'repeated waiting clocks do not push');
  current = { ...current, activity: 'idle', totalTokens: 90 };
  await runtime.sample();
  assert.equal(pushes(), 3);
  assert.equal(runtime.status().hudMetrics[0].currentTurnDurationSec, 20);
  assert.equal(runtime.pollDelayMs(Date.now() + 14900), 250);
  assert.equal(runtime.pollDelayMs(Date.now() + 15000), 1000);
  await runtime.sample();
  assert.equal(pushes(), 3);
  assert.equal(hudPollDelayMs(false, 1000, 15999), 250);
  assert.equal(hudPollDelayMs(false, 1000, 16000), 1000);
  assert.notEqual(metricsFingerprint(current), metricsFingerprint({ ...current, currentTurnDurationSec: 21 }));
});

test('blank Work retries rejected new-chat packets and HUD disable discards an in-flight read', async t => {
  const page = pageFixture('codex', 'app://-/index.html', '<main data-codex-composer="true"><textarea></textarea></main>');
  let release;
  const runtime = new CdpOrchestrator({ codex: () => new Promise(resolve => { release = resolve; }) }, { codex: page.options });
  t.after(async () => { release?.(null); await runtime.close(); page.dom.window.close(); });
  const manager = runtime.managers.get('codex');
  await manager.tryConnect();
  const push = manager.pushMetrics.bind(manager);
  let attempts = 0;
  manager.pushMetrics = (...args) => ++attempts === 1 ? Promise.resolve(false) : push(...args);
  await runtime.sample();
  assert.deepEqual(runtime.status().hudMetrics, []);
  await runtime.sample();
  assert.equal(attempts, 2);
  assert.equal(runtime.status().hudMetrics[0].availability, 'new_chat');
  page.dom.window.document.querySelector('main').setAttribute('data-thread-id', 'named');
  page.dom.window.__OMNIBOX_HUD_V1__.sync();
  const pending = runtime.sample();
  await runtime.configure('zh-CN', false);
  release({ host: 'codex', conversationId: 'named', activity: 'idle', turnCount: 1, totalTokens: 999 });
  await pending;
  assert.deepEqual(runtime.status().hudMetrics, []);
  assert.equal(page.dom.window.document.querySelector('[data-omnibox-hud]'), null);
});

test('an approval-only DOM report overrides backend streaming and freezes the HUD', async t => {
  const page = pageFixture('codex', 'app://-/thread/named', '<main data-codex-composer="true"><textarea></textarea></main>');
  const runtime = new CdpOrchestrator({ codex: async () => ({ host: 'codex', conversationId: 'named', activity: 'streaming', turnCount: 1,
    totalTokens: 10, currentTurnDurationSec: 5, detail: { modelDurationSec: 5, toolDurationSec: 0, tokens: {} } }) }, { codex: page.options });
  t.after(async () => { await runtime.close(); page.dom.window.close(); });
  await runtime.managers.get('codex').tryConnect();
  const inst = [...page.dom.window.__OMNIBOX_HUD_V1__.instances.values()][0];
  page.dom.window.__omniboxHudBridge(JSON.stringify({ host: 'codex', slots: [{ paneSlotId: inst.slotId, conversationId: 'named', bindingId: inst.bindingId, waitingApproval: true }] }));
  await runtime.sample();
  assert.equal(runtime.status().hudMetrics[0].activity, 'waiting_approval');
  assert.equal(inst.turnClockTimer, 0);
  assert.ok(inst.buttons.session.classList.contains('is-waiting'));
});
