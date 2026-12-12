import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CdpOrchestrator } from '../src/cdp-orchestrator.ts';
import { CodexAdapter } from '../src/adapters/codex/index.ts';
import { StorageEngine } from '../src/storage.ts';
import { StaleExecutionContextError } from '../../cdp-runtime/src/session-manager.ts';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const readers = { codex: async () => null, antigravity: async () => null };

test('configure applies concurrent settings in order and isolates failed pages', async t => {
  const runtime = new CdpOrchestrator(readers);
  const entered = deferred(), release = deferred();
  const pages = new Map([['stale', { targetId: 'stale' }], ['healthy', { targetId: 'healthy' }]]);
  const calls = [];
  let first = true, syncs = 0;
  const manager = {
    pages,
    refreshRegistration: async page => { calls.push(['registration', page.targetId]); },
    evaluateInIsolatedWorld: async (page, script) => {
      if (page.targetId === 'stale') throw new StaleExecutionContextError();
      if (first) { first = false; entered.resolve(); await release.promise; }
      calls.push(['evaluate', page.targetId, script]);
    },
    bootstrap: async page => { calls.push(['bootstrap', page.targetId]); },
    scheduleSync: () => { syncs++; },
    dispose: async () => {},
  };
  runtime.managers.clear(); runtime.managers.set('codex', manager);
  t.after(async () => { release.resolve(); await runtime.close(); });
  const firstChange = runtime.configure('zh-CN', true);
  await entered.promise;
  const secondChange = runtime.configure('en-US', false);
  await Promise.resolve();
  assert.equal(runtime.status().hudEnabled, true, 'queued settings must not mutate the in-flight script state');
  release.resolve();
  await Promise.all([firstChange, secondChange]);
  assert.equal(runtime.status().hudEnabled, false);
  assert.ok(syncs >= 1);
  assert.equal(calls.filter(([kind, id]) => kind === 'bootstrap' && id === 'healthy').length, 1);
  assert.ok(calls.some(([kind, id, script]) => kind === 'evaluate' && id === 'healthy' && script.includes('setLanguage("zh-Hans")')));
});

test('GPTBox orchestrator manages only Codex and never injects i18n engine', async t => {
  const runtime = new CdpOrchestrator(readers);
  t.after(() => runtime.close());
  await runtime.configure('zh-CN', false);
  assert.deepEqual([...runtime.managers.keys()], ['codex']);
  const codex = runtime.managers.get('codex'); codex.endpoint = { pid: 1, legacyPatch: false };
  assert.ok(!codex.opts.getBootScript().includes('omniboxI18nEngine'));
});

test('newest blank Codex parent session clears anonymous HUD instead of falling back to an older conversation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'omnibox-blank-codex-'));
  await mkdir(join(home, 'sessions'));
  const store = new StorageEngine(':memory:'), adapter = new CodexAdapter(home);
  t.after(async () => { await adapter.close(); store.close(); await rm(home, { recursive: true, force: true }); });
  const row = (type, payload) => JSON.stringify({ type, payload, timestamp: '2026-01-01T00:00:00Z' });
  await writeFile(join(home, 'sessions/old.jsonl'), [row('session_meta', { id: 'old' }), row('turn_context', { turn_id: 't1', model: 'gpt-5' }), ''].join('\n'));
  await writeFile(join(home, 'sessions/new.jsonl'), row('session_meta', { id: 'new' }) + '\n');
  await utimes(join(home, 'sessions/old.jsonl'), 1, 1); await utimes(join(home, 'sessions/new.jsonl'), 2, 2);
  assert.equal(await adapter.hudMetrics('', 'pane', store), null);
});
