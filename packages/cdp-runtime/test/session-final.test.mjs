import { it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { CdpSessionManager, StaleExecutionContextError } from '../src/session-manager.ts';
import { CdpClient } from '../src/cdp-client.ts';
import { ANTIGRAVITY, CODEX, CURSOR, WORLD, HUD_BINDING } from '../src/hosts.ts';
import { allowedTarget } from '../src/discovery.ts';

const origin = 'https://127.0.0.1:9';
function target(id, path = '/c/one') {
  return { id, type: 'page', url: origin + path, webSocketDebuggerUrl: `ws://127.0.0.1:19222/devtools/page/${id}` };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
class Page extends EventEmitter {
  constructor(url) { super(); this.url = url; this.calls = []; this.evaluations = []; this.closed = false; }
  async connect() {}
  async send(method, params = {}) {
    this.calls.push({ method, params });
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: `script-${this.calls.length}` };
    return {};
  }
  async evaluate(expression, contextId) { this.evaluations.push({ expression, contextId }); return true; }
  close() { this.closed = true; this.emit('disconnected'); }
}
function harness(t, config = {}) {
  const state = { targets: [target('one')], clients: [], listCalls: 0 };
  const manager = new CdpSessionManager({
    host: ANTIGRAVITY, fixture: { port: 19222, origin }, getBootScript: () => 'globalThis.booted = true;',
    ...config,
    createClient(url) {
      const client = new Page(url);
      state.clients.push(client);
      config.prepare?.(client);
      return client;
    },
    io: { fetch: async url => {
      if (String(url).endsWith('/json/version')) return Response.json({ webSocketDebuggerUrl: 'ws://127.0.0.1:19222/devtools/browser/one' });
      state.listCalls++;
      if (state.fetchList) return state.fetchList();
      return Response.json(state.targets);
    } },
  });
  t.after(() => manager.dispose());
  return { state, manager };
}

it('drains a dirty sync requested while a target snapshot is in flight', async t => {
  const { state, manager } = harness(t);
  await manager.tryConnect();
  const gate = deferred(), entered = deferred();
  let blocked = true;
  state.fetchList = async () => {
    if (!blocked) return Response.json(state.targets);
    blocked = false;
    const snapshot = structuredClone(state.targets);
    entered.resolve();
    await gate.promise;
    return Response.json(snapshot);
  };
  const first = manager.sync();
  await entered.promise;
  state.targets.push(target('two'));
  assert.equal(manager.sync(), first);
  gate.resolve();
  await first;
  assert.equal(state.listCalls, 3);
  assert.deepEqual([...manager.pages.keys()], ['one', 'two']);
});

it('isolates malformed sockets and failed bindings and publishes pages only after binding succeeds', async t => {
  const gate = deferred(), entered = deferred();
  let manager;
  const h = harness(t, { prepare(client) {
    if (!client.url.includes('/page/')) return;
    const send = client.send.bind(client);
    client.send = async (method, params) => {
      if (method === 'Runtime.addBinding') {
        assert.equal(manager.pages.has(client.url.split('/').at(-1)), false);
        if (client.url.endsWith('/bad')) throw new Error('binding unavailable');
        if (client.url.endsWith('/good') && params.name === HUD_BINDING) { entered.resolve(); await gate.promise; }
      }
      return send(method, params);
    };
  } });
  manager = h.manager;
  h.state.targets = [{ ...target('wrong'), webSocketDebuggerUrl: 'ws://127.0.0.1:19223/devtools/page/wrong' }, target('bad'), target('good')];
  const connecting = manager.tryConnect();
  await entered.promise;
  assert.equal(manager.pages.size, 0);
  gate.resolve();
  await connecting;
  assert.deepEqual([...manager.pages.keys()], ['good']);
  assert.equal(h.state.clients.find(c => c.url.endsWith('/bad')).closed, true);
  assert.equal(manager.browser.closed, false);
});

it('injects HUD into an already-open page through the isolated world without a reload', async t => {
  const { manager } = harness(t);
  await manager.tryConnect();
  const session = manager.pages.get('one'), page = session.cdp;
  assert.equal(session.navigationGeneration, 0);
  assert.ok(page.calls.some(c => c.method === 'Page.addScriptToEvaluateOnNewDocument'));
  assert.ok(page.calls.some(c => c.method === 'Page.createIsolatedWorld'));
  const boot = page.evaluations.find(e => e.expression.includes('globalThis.booted = true'));
  assert.ok(boot);
  assert.equal(boot.contextId, 7);
  assert.match(boot.expression, /omniboxBootWhenReady/);
  assert.match(page.calls.find(c => c.method === 'Page.addScriptToEvaluateOnNewDocument').params.source, /omniboxBootWhenReady/);
});

it('refreshes SPA registration without reinjecting HUD and detaches forbidden routes immediately', async t => {
  const { state, manager } = harness(t);
  await manager.tryConnect();
  const session = manager.pages.get('one'), page = session.cdp;
  const boots = page.evaluations.length;
  state.targets[0].url = origin + '/c/two';
  page.emit('Page.navigatedWithinDocument', { frameId: 'main', url: state.targets[0].url });
  await manager.sync();
  assert.equal(session.url, state.targets[0].url);
  assert.equal(session.registeredUrl, state.targets[0].url);
  assert.equal(session.contextId, 7);
  assert.equal(page.evaluations.length, boots);
  assert.equal(page.calls.filter(c => c.method === 'Page.addScriptToEvaluateOnNewDocument').length, 2);
  page.emit('Page.navigatedWithinDocument', { frameId: 'subframe', url: origin + '/oauth' });
  assert.equal(manager.pages.size, 1);
  state.targets[0].url = origin + '/oauth';
  page.emit('Page.navigatedWithinDocument', { frameId: 'main', url: state.targets[0].url });
  assert.equal(manager.pages.size, 0);
  assert.equal(session.detaching, true);
  await manager.detach(session);
  assert.equal(page.closed, true);
  assert.ok(page.evaluations.at(-1).expression.includes('dispose'));
});

it('does not reattach a forbidden route from an older in-flight target snapshot', async t => {
  const { state, manager } = harness(t);
  await manager.tryConnect();
  const session = manager.pages.get('one');
  const gate = deferred(), entered = deferred();
  let first = true;
  state.fetchList = async () => {
    const snapshot = structuredClone(state.targets);
    if (first) { first = false; entered.resolve(); await gate.promise; }
    return Response.json(snapshot);
  };
  const syncing = manager.sync();
  await entered.promise;
  state.targets[0].url = origin + '/auth/login';
  session.cdp.emit('Page.navigatedWithinDocument', { frameId: 'main', url: state.targets[0].url });
  gate.resolve();
  await syncing;
  assert.equal(manager.pages.size, 0);
  assert.equal(state.clients.filter(c => c.url.includes('/page/')).length, 1);
});

it('accepts early registered-world binding reports but rejects main-world and subframe reports', async t => {
  const received = [];
  const { state, manager } = harness(t, { onHudBinding: (id, payload) => received.push([id, payload]) });
  await manager.tryConnect();
  const session = manager.pages.get('one'), page = session.cdp;
  state.targets[0].url = origin + '/c/reloaded';
  page.emit('Page.frameNavigated', { frame: { id: 'main-new', url: state.targets[0].url } });
  const created = (id, frameId, isDefault, name = WORLD) => page.emit('Runtime.executionContextCreated', { context: { id, name, auxData: { frameId, isDefault } } });
  const binding = (id, payload) => page.emit('Runtime.bindingCalled', { executionContextId: id, name: HUD_BINDING, payload });
  created(80, 'main-new', true); binding(80, 'main-world');
  created(81, 'child', false); binding(81, 'subframe');
  created(82, 'main-new', false, 'another-world'); binding(82, 'wrong-world');
  created(83, 'main-new', false); binding(83, 'early');
  assert.equal(session.contextId, 83);
  assert.deepEqual(received, [['one', 'early']]);
  await manager.sync();
  assert.equal(session.contextId, 83);
});

it('new-document guard follows allowed routes across URL changes and agrees with discovery policy', async t => {
  for (const host of [ANTIGRAVITY, CODEX, CURSOR]) {
    const manager = new CdpSessionManager({ host, getBootScript: () => 'globalThis.booted = true;' });
    t.after(() => manager.dispose());
    const cdp = new Page('ws://127.0.0.1:19222/page');
    const session = { cdp, targetId: 'one', url: origin + '/c/old', navigationGeneration: 0, updateChain: Promise.resolve() };
    await manager.applyDocumentRegistration(session);
    const source = cdp.calls.at(-1).params.source;
    const urls = [
      'https://127.0.0.1:7788/c/new', 'https://localhost:7788/c/new', 'https://[::1]:7788/c/new',
      'https://127.0.0.1:7788/oauth/callback', 'https://127.0.0.1:7788/c/x/../login',
      'https://127.0.0.1:7788//login', 'https://127.0.0.1:7788/c/x?initialRoute=%2Fauth',
      'https://127.0.0.1:7788/c/x#/%6cogin', 'https://127.0.0.1:7788/c/%E0%A4%A',
      'https://chatgpt.com/codex', 'https://chatgpt.com/c/new', 'https://chat.openai.com/c/new',
      'https://chatgpt.com/c/new?initialRoute=%252Fsettings', 'https://evil.example/c/new',
      'https://user:secret@chatgpt.com/c/new', 'http://chatgpt.com/c/new',
      'app://-/index.html#/thread/new', 'app://-/index.html?initialRoute=/avatar-overlay',
      'vscode-file://vscode-app/Applications/Cursor.app/Contents/Resources/app/out/vs/code/electron-sandbox/workbench/workbench.html',
      'vscode-file://vscode-app/resources/app/out/vs/code/electron-sandbox/workbench/workbench.html?auth=yes',
      'https://127.0.0.1:5173/',
    ];
    for (const href of urls) {
      const sandbox = { URL, location: { href } };
      runInNewContext('globalThis.top = globalThis;' + source, sandbox);
      assert.equal(Boolean(sandbox.booted), allowedTarget({ type: 'page', url: href }, host), `${host.id}: ${href}`);
    }
    const sandbox = { URL, top: {}, location: { href: 'https://chatgpt.com/c/new' } };
    runInNewContext(source, sandbox);
    assert.equal(sandbox.booted, undefined, 'subframes never bootstrap');
  }
});

it('Cursor native workbench paths are accepted by both discovery and the injected document guard', async t => {
  const manager = new CdpSessionManager({ host: CURSOR, getBootScript: () => 'globalThis.booted = true;' });
  t.after(() => manager.dispose());
  const cdp = new Page('ws://127.0.0.1:19222/page');
  const root = 'vscode-file://vscode-app/Applications/Cursor.app/Contents/Resources/app/out/vs/code/electron-sandbox/workbench/workbench.html';
  await manager.applyDocumentRegistration({ cdp, targetId: 'cursor', url: root, navigationGeneration: 0, updateChain: Promise.resolve() });
  const source = cdp.calls.at(-1).params.source;
  for (const [href, expected] of [
    [root, true],
    [root.replace('electron-sandbox', 'electron-browser'), true],
    [root.replace('workbench.html', 'workbench-dev.html'), true],
    ['vscode-file://vscode-app/c:/Users/test/AppData/Local/Programs/Cursor/resources/app/out/vs/code/electron-sandbox/workbench/workbench.html', true],
    [root.replace('/Applications/', '/Users/test/Applications/'), true],
    [root.replace('vscode-file:', 'file:'), false],
    [root.replace('vscode-app/', 'untrusted/'), false],
    [root.replace('vscode-app/', 'vscode-app:9222/'), false],
    [root.replace('workbench.html', 'workbench.html.evil'), false],
    [root.replace('/workbench/workbench.html', '/preview/workbench.html'), false],
    [root + '?initialRoute=%2Fauth', false],
    [root + '#/login', false],
  ]) {
    assert.equal(allowedTarget({ type: 'page', url: href }, CURSOR), expected, href);
    const sandbox = { URL, location: { href } };
    runInNewContext('globalThis.top = globalThis;' + source, sandbox);
    assert.equal(Boolean(sandbox.booted), expected, href);
  }
});

it('maps protocol stale-context errors and clears only the expired manager context', async t => {
  const client = new CdpClient('ws://127.0.0.1:19222/page');
  client.send = async () => { throw Object.assign(new Error('missing context'), { code: -32000 }); };
  await assert.rejects(client.evaluate('1', 7), StaleExecutionContextError);
  await assert.rejects(client.evaluate('1', undefined), StaleExecutionContextError);
  const other = Object.assign(new Error('invalid params'), { code: -32602 });
  client.send = async () => { throw other; };
  await assert.rejects(client.evaluate('1', 7), error => error === other);
  const { manager } = harness(t);
  await manager.tryConnect();
  const session = manager.pages.get('one');
  session.cdp.evaluate = async () => { throw new StaleExecutionContextError(); };
  await assert.rejects(manager.evaluateInIsolatedWorld(session, '1'), StaleExecutionContextError);
  assert.equal(session.contextId, undefined);
  session.contextId = 9;
  session.cdp.evaluate = async () => { session.contextId = 10; throw new StaleExecutionContextError(); };
  await assert.rejects(manager.evaluateInIsolatedWorld(session, '1'), StaleExecutionContextError);
  assert.equal(session.contextId, 10);
});

it('cleans up every attached page before closing browser after a connection-wide failure', async t => {
  const { manager } = harness(t);
  await manager.tryConnect();
  const page = manager.pages.get('one').cdp, browser = manager.browser;
  const order = [];
  page.close = () => { order.push('page'); page.closed = true; };
  browser.close = () => { order.push('browser'); browser.closed = true; };
  manager.sync = async () => { throw new Error('target discovery unavailable'); };
  await manager.tryConnect();
  assert.deepEqual(order, ['page', 'browser']);
  assert.equal(manager.pages.size, 0);
  assert.equal(manager.browser, undefined);
  assert.equal(manager.state, 'error');
});

it('preserves the websocket protocol error code for stale evaluation classification', async t => {
  const original = globalThis.WebSocket;
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    send(payload) {
      const { id } = JSON.parse(payload);
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ id, error: { code: -32000, message: 'Cannot find context with specified id' } }),
      })));
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  globalThis.WebSocket = Socket;
  const client = new CdpClient('ws://127.0.0.1:19222/devtools/page/one');
  t.after(() => { client.close(); globalThis.WebSocket = original; });
  await client.connect();
  await assert.rejects(client.evaluate('1', 7), StaleExecutionContextError);
});

it('does not reuse an allowed snapshot when a route becomes forbidden during registration refresh', async t => {
  const { state, manager } = harness(t);
  await manager.tryConnect();
  const session = manager.pages.get('one'), page = session.cdp;
  const gate = deferred(), entered = deferred();
  const send = page.send.bind(page);
  let block = true;
  page.send = async (method, params) => {
    if (block && method === 'Page.removeScriptToEvaluateOnNewDocument') {
      block = false; entered.resolve(); await gate.promise;
    }
    return send(method, params);
  };
  state.targets[0].url = origin + '/c/two';
  const syncing = manager.sync();
  await entered.promise;
  state.targets[0].url = origin + '/login';
  page.emit('Page.navigatedWithinDocument', { frameId: 'main', url: state.targets[0].url });
  gate.resolve();
  await syncing;
  await manager.detach(session);
  assert.equal(manager.pages.size, 0);
  assert.equal(state.clients.filter(c => c.url.includes('/page/')).length, 1);
});
