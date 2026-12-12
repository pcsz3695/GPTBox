import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CdpSessionManager, StaleExecutionContextError, buildBootScript } from '../src/session-manager.ts';
import { ANTIGRAVITY, CODEX } from '../src/hosts.ts';
import { isValidExecutionContextId } from '../src/cdp-client.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

class FakeCdp extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.closed = false;
    this.sent = [];
    this.bindings = [];
    this.scripts = [];
    this.evaluations = [];
  }
  async connect() {}
  async send(method, params = {}) {
    this.sent.push({ method, params });
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Page.addScriptToEvaluateOnNewDocument') {
      this.scripts.push(params);
      return { identifier: 'reg-1' };
    }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
    if (method === 'Runtime.addBinding') { this.bindings.push(params.name); return {}; }
    return {};
  }
  async evaluate(expression, contextId) {
    this.evaluations.push({ expression, contextId });
    if (!isValidExecutionContextId(contextId)) throw new Error('bad ctx');
    return true;
  }
  close() { this.closed = true; this.emit('disconnected'); }
}

describe('CdpSessionManager', () => {
  it('creates an isolated world, registers on-new-document + bindings, and disposes cleanly', async () => {
    const clients = [];
    const states = [];
    const fixturePort = 19222;
    const pageWs = `ws://127.0.0.1:${fixturePort}/devtools/page/1`;
    const browserWs = `ws://127.0.0.1:${fixturePort}/devtools/browser/1`;
    const manager = new CdpSessionManager({
      host: ANTIGRAVITY,
      fixture: { port: fixturePort, origin: 'https://127.0.0.1:9' },
      getBootScript: () => 'globalThis.__OMNIBOX_HUD_V1__={dispose(){},applyMetrics(){}}',
      onState: (s) => states.push(s),
      createClient: (url) => {
        const c = new FakeCdp(url);
        clients.push(c);
        return c;
      },
      io: {
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/json/version')) {
            return { ok: true, json: async () => ({ webSocketDebuggerUrl: browserWs }) };
          }
          return {
            ok: true,
            json: async () => [{
              id: 'page-1',
              type: 'page',
              url: 'https://127.0.0.1:9/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
              webSocketDebuggerUrl: pageWs,
            }],
          };
        },
      },
    });
    await manager.tryConnect();
    assert.equal(manager.pages.size, 1);
    const session = [...manager.pages.values()][0];
    assert.equal(session.contextId, 7);
    assert.equal(session.navigationGeneration, 0);
    const page = clients.find(c => c.url === pageWs);
    assert.ok(page.bindings.includes('__omniboxHudBridge'));
    assert.ok(page.sent.some(s => s.method === 'Page.createIsolatedWorld'));
    assert.ok(page.sent.some(s => s.method === 'Page.addScriptToEvaluateOnNewDocument'));
    assert.ok(page.evaluations.some(e => e.expression.includes('__OMNIBOX_HUD_V1__') && e.contextId === 7));
    assert.match(page.scripts[0].source, /omniboxBootWhenReady/);
    session.contextId = undefined;
    await assert.rejects(() => manager.evaluateInIsolatedWorld(session, '1'), StaleExecutionContextError);
    session.contextId = 7;
    const generation = session.navigationGeneration;
    const origEval = page.evaluate.bind(page);
    page.evaluate = async (...args) => {
      session.navigationGeneration = generation + 1;
      return origEval(...args);
    };
    await assert.rejects(() => manager.evaluateInIsolatedWorld(session, '1'), StaleExecutionContextError);
    await manager.dispose();
    assert.equal(manager.stopped, true);
    assert.equal(page.closed, true);
    assert.ok(states.includes('connected') || states.includes('stopped'));
  });

  it('builds a Codex boot script without the i18n engine', () => {
    const hud = '/*hud*/';
    const i18n = '/*i18n-engine*/';
    const script = buildBootScript({
      hudSource: hud,
      i18nSource: i18n,
      selectors: { host: 'codex' },
      host: 'codex',
      i18nMode: 'full',
    });
    assert.equal(script.includes('i18n-engine'), false);
    assert.equal(script.includes('/*hud*/'), true);
    const ag = buildBootScript({
      hudSource: hud,
      i18nSource: i18n,
      selectors: { host: 'antigravity' },
      host: 'antigravity',
    });
    assert.equal(ag.includes('i18n-engine'), true);
  });

  it('ships both selector manifests', () => {
    const dir = fileURLToPath(new URL('../selectors/', import.meta.url));
    const ag = JSON.parse(readFileSync(dir + 'antigravity.json', 'utf8'));
    const cx = JSON.parse(readFileSync(dir + 'codex.json', 'utf8'));
    assert.equal(ag.i18n, true);
    assert.equal(cx.i18n, false);
    assert.equal(cx.bundleId, 'com.openai.codex');
    assert.ok(ag.composer.inputBox.includes('agent-input-box'));
    assert.ok(cx.composer.inputBox.includes('[data-codex-composer="true"]'));
    assert.ok(!cx.composer.inputBox.includes('form:has(textarea)'));
    assert.ok(cx.composer.inputBox.includes('data-codex-composer'));
    assert.ok(cx.composer.inputBox.includes('[contenteditable="true"]'));
    assert.ok(cx.composer.inputBox.includes('textarea'));
    assert.equal(cx.i18n, false);
  });
});

async function within(promise, ms = 1500) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('dispose deadline')), ms); })]); }
  finally { clearTimeout(timer); }
}

it('dispose aborts a pending discovery request and stays idempotent', async () => {
  let started, signal;
  const entered = new Promise(resolve => { started = resolve; });
  const manager = new CdpSessionManager({ host: ANTIGRAVITY, fixture: { port: 19222, origin: 'https://127.0.0.1:9' }, getBootScript: () => '',
    io: { fetch: (_url, init) => new Promise((_, reject) => {
      signal = init.signal; signal.addEventListener('abort', () => reject(signal.reason), { once: true }); started();
    }) },
  });
  const pending = manager.tryConnect();
  await entered;
  await within(Promise.all([manager.dispose(), manager.dispose(), pending]));
  assert.equal(signal.aborted, true);
  assert.equal(manager.state, 'stopped');
});

it('dispose closes a page connection that has not finished attaching', async () => {
  let started, rejectConnect, page;
  const entered = new Promise(resolve => { started = resolve; });
  const manager = new CdpSessionManager({ host: ANTIGRAVITY, fixture: { port: 19222, origin: 'https://127.0.0.1:9' }, getBootScript: () => '',
    io: { fetch: async url => Response.json(url.endsWith('/json/version')
      ? { webSocketDebuggerUrl: 'ws://127.0.0.1:19222/devtools/browser/1' }
      : [{ id: 'one', type: 'page', url: 'https://127.0.0.1:9/c/abc', webSocketDebuggerUrl: 'ws://127.0.0.1:19222/devtools/page/1' }]) },
    createClient: url => {
      const c = new FakeCdp(url);
      if (url.includes('/page/')) {
        page = c;
        c.connect = () => new Promise((_, reject) => { rejectConnect = reject; started(); });
        c.close = () => { c.closed = true; rejectConnect?.(new Error('closed')); };
      }
      return c;
    },
  });
  const pending = manager.tryConnect();
  await entered;
  await within(Promise.all([manager.dispose(), pending]));
  assert.equal(page.closed, true);
  assert.equal(manager.pages.size, 0);
});

it('unresponsive page cleanup is bounded and closes the transport', async () => {
  const manager = new CdpSessionManager({ host: ANTIGRAVITY, getBootScript: () => '' });
  const cdp = new FakeCdp('ws://127.0.0.1:19222/devtools/page/1');
  let rejectRequest;
  cdp.send = () => new Promise((_, reject) => { rejectRequest = reject; });
  cdp.close = () => { cdp.closed = true; rejectRequest?.(new Error('closed')); };
  manager.pages.set('one', { cdp, targetId: 'one', url: '', contextId: 7, navigationGeneration: 0, registration: 'one', updateChain: Promise.resolve() });
  await within(manager.dispose());
  assert.equal(cdp.closed, true);
  assert.equal(manager.pages.size, 0);
});

function exeOf(app) {
  const name = app.endsWith('ChatGPT.app') ? 'ChatGPT' : 'Codex';
  return join(app, 'Contents', 'MacOS', name);
}

it('a broken Codex candidate does not block a signed ChatGPT.app', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'omnibox-cdp-scan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bad = join(root, 'Codex.app');
  const good = join(root, 'ChatGPT.app');
  const profile = join(root, 'profile');
  await mkdir(bad, { recursive: true });
  await mkdir(good, { recursive: true });
  await mkdir(profile, { recursive: true });
  const states = [];
  let round = 0;
  const manager = new CdpSessionManager({
    host: { ...CODEX, appCandidates: () => [bad, good], profileCandidates: () => [profile] },
    getBootScript: () => '',
    onState: (state) => states.push(state),
    createClient: () => new FakeCdp('ws://127.0.0.1:9823/devtools/browser/a'),
    io: {
      platform: 'darwin',
      inspectBundle: async () => ({ version: 'fixture', legacyPatch: false }),
      readFile: async () => '9823\n/devtools/browser/a\n',
      fetch: async (url) => ({
        ok: true,
        json: async () => String(url).endsWith('/json/version')
          ? { webSocketDebuggerUrl: 'ws://127.0.0.1:9823/devtools/browser/a' }
          : [],
      }),
      exec: async (tool, args) => {
        if (String(tool).endsWith('lsof')) {
          round += 1;
          return { stdout: 'p6\nn127.0.0.1:9823' };
        }
        if (tool === '/bin/ps') return { stdout: exeOf(round % 2 === 1 ? bad : good) };
        if (args.includes('-dv')) {
          const app = String(args.at(-1));
          return { stdout: 'TeamIdentifier=' + (app === good ? CODEX.teamId : 'BADTEAM') };
        }
        return { stdout: '' };
      },
    },
  });
  t.after(() => manager.dispose());
  await manager.tryConnect();
  assert.equal(states.includes('error'), false);
  assert.equal(manager.endpoint?.appPath, good);
  assert.notEqual(manager.state, 'error');
});

it('publishes one error only after every discover candidate throws', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'omnibox-cdp-fail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bad = join(root, 'Codex.app');
  const worse = join(root, 'ChatGPT.app');
  const profile = join(root, 'profile');
  await mkdir(bad, { recursive: true });
  await mkdir(worse, { recursive: true });
  await mkdir(profile, { recursive: true });
  const states = [];
  let round = 0;
  let scans = 0;
  const manager = new CdpSessionManager({
    host: { ...CODEX, appCandidates: () => [bad, worse], profileCandidates: () => [profile] },
    getBootScript: () => '',
    onState: (state) => states.push(state),
    createClient: () => new FakeCdp('ws://127.0.0.1:9823/devtools/browser/a'),
    io: {
      platform: 'darwin',
      inspectBundle: async () => ({ version: 'fixture', legacyPatch: false }),
      readFile: async () => '9823\n/devtools/browser/a\n',
      fetch: async () => { throw new Error('should not fetch'); },
      exec: async (tool, args) => {
        if (String(tool).endsWith('lsof')) {
          round += 1;
          return { stdout: 'p6\nn127.0.0.1:9823' };
        }
        if (tool === '/bin/ps') return { stdout: exeOf(round % 2 === 1 ? bad : worse) };
        if (args.includes('-dv')) {
          scans += 1;
          return { stdout: 'TeamIdentifier=BADTEAM' };
        }
        return { stdout: '' };
      },
    },
  });
  t.after(() => manager.dispose());
  await manager.tryConnect();
  assert.equal(scans, 2);
  assert.deepEqual(states.filter(state => state === 'error'), ['error']);
  await manager.tryConnect();
  assert.equal(scans, 2);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.ok(scans > 2);
});

it('ignores tryConnect while a reconnect timer is still waiting', async (t) => {
  let fetches = 0;
  let fail = true;
  const manager = new CdpSessionManager({
    host: ANTIGRAVITY,
    fixture: { port: 19223, origin: 'https://127.0.0.1:9' },
    getBootScript: () => '',
    createClient: () => new FakeCdp('ws://127.0.0.1:19223/devtools/browser/1'),
    io: {
      fetch: async (url) => {
        if (!String(url).endsWith('/json/version')) return { ok: true, json: async () => [] };
        fetches += 1;
        if (fail) throw new Error('offline');
        return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:19223/devtools/browser/1' }) };
      },
    },
  });
  t.after(() => manager.dispose());
  await manager.tryConnect();
  assert.equal(fetches, 1);
  await manager.tryConnect();
  assert.equal(fetches, 1);
  fail = false;
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(fetches, 2);
});
