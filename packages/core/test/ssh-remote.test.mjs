import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { JSDOM } from 'jsdom';
import { CdpOrchestrator } from '../src/cdp-orchestrator.ts';
import { HOSTS } from '../../cdp-runtime/src/hosts.ts';
function remotePage() {
  const url = 'https://127.0.0.1:9222/';
  const profile = HOSTS.codex;
  const dom = new JSDOM('<main data-codex-composer><div data-composer-input contenteditable="true"></div></main>', { url, pretendToBeVisual: true, runScripts: 'outside-only' });
  const page = { dom, scripts: [] };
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
      const text = String(script);
      page.scripts.push(text);
      if (text.includes('window.sshRemote')) return { ready: true, kind: 'ssh', currentHost: 'alice@build-box', connectedCount: 1 };
      if (context !== undefined) return dom.window.eval(text);
      return { ready: false };
    }
    close() { this.emit('disconnected'); }
  }
  page.options = {
    appPath: '/fixture/Codex.app',
    profileDir: '/nonexistent-omnibox-fixture-profile',
    fixture: { port: 9222, origin: url.slice(0, -1) },
    createClient: () => new Socket(),
    io: {
      platform: 'darwin',
      readFile: async () => '9222\n/devtools/browser/test\n',
      inspectBundle: async () => ({ version: 'fixture', legacyPatch: false }),
      exec: async (file, args) => ({ stdout: file.endsWith('lsof') ? 'p1\nn127.0.0.1:9222' : file === '/bin/ps' ? '/fixture/Codex.app/Contents/MacOS/Codex' : args.includes('-dv') ? 'TeamIdentifier=' + profile.teamId : '' }),
      fetch: async target => Response.json(String(target).endsWith('/json/version')
        ? { webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/test' }
        : [{ id: 'same-target-id', type: 'page', url, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/test' }]),
    },
  };
  return page;
}

test('GPTBox codex orchestrator never runs Antigravity SSH remote RPC probes', async (t) => {
  const page = remotePage();
  let reads = 0;
  const runtime = new CdpOrchestrator({
    codex: async () => { reads += 1; return null; },
  }, { codex: page.options });
  t.after(async () => {
    await runtime.close();
    page.dom.window.close();
  });
  await runtime.managers.get('codex').tryConnect();
  await runtime.sample();
  assert.ok(page.scripts.some(script => script.includes('__OMNIBOX_HUD_V1__')));
  assert.equal(page.scripts.some(script => script.includes('GetCascadeTrajectorySteps')), false);
  assert.equal(page.scripts.some(script => script.includes('GetCascadeTrajectoryGeneratorMetadata')), false);
});
