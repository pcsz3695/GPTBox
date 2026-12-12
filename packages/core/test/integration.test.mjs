import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { CodexAdapter, CdpOrchestrator, LoopbackServer, StorageEngine } from '../src/index.ts';
import { LOOPBACK_API_PATHS as P } from '../../shared/src/index.ts';

function fixturePage(host) {
  const origin = 'https://127.0.0.1:18081', id = host + '-thread';
  const route = origin + '/c/' + id;
  const markup = host === 'codex' ? '<form><textarea id="prompt-textarea"></textarea></form>' :
    '<main><nav>Settings</nav><section class="surface-composer"><div data-testid="agent-input-box"></div></section></main>';
  const dom = new JSDOM(markup, { url: route, pretendToBeVisual: true, runScripts: 'outside-only' });
  const page = { socket: null, dom, registrations: [], bindings: [], id };
  const port = host === 'codex' ? 38012 : 38013;
  class Socket extends EventEmitter {
    constructor(url) { super(); this.url = url; }
    async connect() {}
    async send(method, args = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root', url: route } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') { page.registrations.push(args.source); return { identifier: 'registered' }; }
      if (method === 'Runtime.addBinding') {
        page.bindings.push(args.name);
        dom.window[args.name] = payload => this.emit('Runtime.bindingCalled', { name: args.name, payload, executionContextId: 9 });
      }
      return {};
    }
    async evaluate(script, contextId) { assert.equal(contextId, 9); return dom.window.eval(script); }
    close() { this.emit('disconnected'); }
  }
  return Object.assign(page, { options: {
    fixture: { port, origin },
    createClient: url => {
      const socket = new Socket(url);
      if (url.includes('/page/')) page.socket = socket;
      return socket;
    },
    io: { fetch: async url => Response.json(url.endsWith('/json/version') ?
      { webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/a' } :
      [{ type: 'page', id: host, url: route, webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/a' }]) },
  } });
}

test('GPTBox Codex collection, real HUD scripts, SSE, settings and paginated ledger work together', async t => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'gptbox-integration-')));
  const home = join(scratch, 'codex');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fixture', account_id: 'fixture' } }));
  const codex = new CodexAdapter(home, async url => Response.json(url.endsWith('/usage')
    ? { plan_type: 'pro', rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } } }
    : { available_count: 0 }));
  const log = [
    ['session_meta', { id: 'codex-thread' }],
    ['turn_context', { turn_id: 'turn-1', model: 'gpt-5' }],
    ['token_usage_record', { turn_id: 'turn-1', response_id: 'r1', usage: { input_tokens: 20, cached_input_tokens: 4, output_tokens: 5 } }],
  ].map(([type, payload]) => JSON.stringify({ type, payload, timestamp: new Date().toISOString() })).join('\n') + '\n';
  await writeFile(join(home, 'sessions', 'rollout-codex-thread.jsonl'), log);
  const page = fixturePage('codex'), db = new StorageEngine(':memory:');
  db.setPreference('refreshMode', 'manual_only');
  const runtime = new CdpOrchestrator({ codex: (id, slot) => codex.hudMetrics(id, slot, db) }, { codex: page.options });
  const server = new LoopbackServer(db, { runtime, adapters: [codex] });
  const abort = new AbortController();
  t.after(async () => {
    abort.abort(); await server.close(); db.close(); page.dom.window.close();
    await rm(scratch, { recursive: true, force: true });
  });
  const { port, token } = await server.start();
  const request = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST', signal: abort.signal,
    headers: { 'x-omnibox-access': token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const call = async (path, body) => { const response = await request(path, body); assert.equal(response.status, 200); return response.json(); };
  assert.deepEqual((await call(P.STATE)).hosts.map(host => host.host), ['codex']);
  assert.deepEqual([...runtime.managers.keys()], ['codex']);
  const stream = await request(P.EVENTS), reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /connected/);
  await call(P.SETTINGS, { privacyMasked: false });
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: settings/);
  await reader.cancel();
  const state = await call(P.QUOTAS_REFRESH, {});
  assert.equal(state.quotas[0].plan, 'pro');
  assert.equal(state.quotas[0].windows[0].remainingFraction, .75);
  await server.index();
  const ledger = await call(P.LEDGER_SUMMARY);
  assert.deepEqual(ledger.records.map(row => row.host), ['codex']);
  assert.equal(ledger.records[0].tokens.output, 5);
  assert.equal((await server.index())[0].result.usageEvents, 0);
  await Promise.all([...runtime.managers.values()].map(manager => manager.tryConnect()));
  await runtime.sample();
  const status = await call(P.CDP_STATUS);
  assert.deepEqual(status.hudMetrics.map(metric => metric.host), ['codex']);
  assert.equal(status.hudMetrics[0].totalTokens, 25);
  const shadow = page.dom.window.document.querySelector('[data-omnibox-hud]').shadowRoot;
  assert.deepEqual([...shadow.querySelectorAll('[role="toolbar"] button.capsule')].map(button => button.dataset.capsuleId), ['session', 'tokens', 'context']);
  assert.equal(shadow.querySelectorAll('.hud-popover[role="dialog"]').length, 3);
  assert.equal(shadow.querySelector('.hud-tok-total').textContent, '25 tok');
  assert.equal(page.dom.window.__OMNIBOX_I18N_V1__, undefined);
  assert.ok(!page.bindings.includes('__omniboxI18nChanged'));
  await call(P.SETTINGS, { hudEnabled: false });
  assert.equal(page.dom.window.document.querySelector('[data-omnibox-hud]'), null);
  assert.equal((await call(P.CDP_STATUS)).hudEnabled, false);
  await call(P.SETTINGS, { hudEnabled: true });
  assert.ok(page.dom.window.document.querySelector('[data-omnibox-hud]'));
  const record = ledger.records[0];
  db.transaction(() => { for (let i = 0; i < 2001; i++) db.addUsage({ ...record, id: 'page-' + i }); });
  const first = await call(P.LEDGER_SUMMARY), second = await call(P.LEDGER_SUMMARY + '?offset=2000');
  assert.equal(first.records.length, 2000);
  assert.equal(second.records.length, 2);
  assert.equal(first.totalRecords, 2002);
  assert.equal(first.last24h.turnCount, 2002);
  assert.deepEqual(second.last24h, first.last24h);
  assert.equal(new Set([...first.records, ...second.records].map(row => row.id)).size, 2002);
});
