import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { StorageEngine, LoopbackServer, connection } from '../src/index.ts';

async function deadline(promise, ms = 2500) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('shutdown deadline exceeded')), ms); })]); }
  finally { clearTimeout(timer); }
}

async function scratch(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'omnibox-lifecycle-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function bundle(dir) {
  const root = new URL('../../../', import.meta.url);
  await build({
    entryPoints: {
      'omnibox-core': fileURLToPath(new URL('packages/core/src/main.ts', root)),
    },
    outdir: dir, outExtension: { '.js': '.mjs' }, bundle: true, format: 'esm', platform: 'node', target: 'node22.15',
    plugins: [{ name: 'embed-test-runtime', setup(builder) {
      builder.onLoad({ filter: /[\\/]cdp-runtime[\\/]src[\\/]assets\.ts$/ }, async () => {
        const hud = await readFile(new URL('packages/cdp-runtime/runtime/hud-widget.js', root), 'utf8');
        return { contents: 'export const loadRuntimeScripts = () => (' + JSON.stringify({ hud }) + ');', loader: 'js' };
      });
    } }],
  });
  return join(dir, 'omnibox-core.mjs');
}

test('source and packaged bootstrap release HTTP, stdin and SQLite before the shutdown deadline', async t => {
  const dir = await scratch(t);
  const entries = [fileURLToPath(new URL('../src/main.ts', import.meta.url)), await bundle(join(dir, 'bundle'))];
  for (const entry of entries) for (const trigger of ['EOF', 'SIGTERM', 'SIGINT']) {
    await t.test(entry.split('/').at(-1) + ' ' + trigger, async t => {
      const data = join(dir, entry.endsWith('.ts') ? 'source-' + trigger : 'bundle-' + trigger);
      await mkdir(data, { mode: 0o700 });
      const db = new StorageEngine(data);
      db.setPreference('refreshMode', 'manual_only');
      db.close();
      const occupied = createServer();
      await new Promise(resolve => occupied.listen(0, '127.0.0.1', resolve));
      t.after(() => new Promise(resolve => occupied.close(resolve)));
      const token = 'cd'.repeat(32);
      const child = spawn(process.execPath, ['--experimental-strip-types', entry, '--bootstrap-stdio'], {
        cwd: data, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, OMNIBOX_DATA_DIR: data, OMNIBOX_ACCESS_TOKEN: token, OMNIBOX_BYPASS_ONLY: '1', OMNIBOX_PORT: String(occupied.address().port) },
      });
      const exited = once(child, 'exit');
      let out = '', err = '';
      child.stdout.on('data', b => { out += b; });
      child.stderr.on('data', b => { err += b; });
      t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
      let ready;
      await deadline((async () => {
        while (!out.includes('\n')) await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error(err); })]);
        ready = JSON.parse(out.split('\n')[0]);
      })(), 5000);
      assert.deepEqual(Object.keys(ready).sort(), ['host', 'port', 'ready']);
      assert.equal(ready.ready, true);
      assert.notEqual(ready.port, occupied.address().port);
      const base = 'http://127.0.0.1:' + ready.port;
      const headers = { 'X-OmniBox-Access': token };
      assert.equal((await (await fetch(base + '/api/v1/state', { headers })).json()).hosts.length, 1);
      const events = await fetch(base + '/api/v1/events', { headers });
      const reader = events.body.getReader();
      await reader.read();
      t.after(() => reader.cancel().catch(() => {}));
      const partial = createConnection({ host: '127.0.0.1', port: ready.port });
      partial.on('error', () => {});
      t.after(() => partial.destroy());
      await once(partial, 'connect');
      const continued = once(partial, 'data');
      partial.write('POST /api/v1/settings HTTP/1.1\r\nHost: 127.0.0.1:' + ready.port + '\r\nX-OmniBox-Access: ' + token + '\r\nExpect: 100-continue\r\nContent-Length: 99\r\n\r\n{');
      assert.match(String((await deadline(continued))[0]), /100 Continue/);
      if (trigger === 'EOF') child.stdin.end(); else child.kill(trigger);
      assert.deepEqual(await deadline(exited), [0, null], err);
      assert.ok(!out.includes(token));
      assert.doesNotMatch(err, /database is not open|unhandled|ERR_INVALID_STATE/i);
      const reopened = new StorageEngine(data);
      assert.equal(reopened.preference('refreshMode'), 'manual_only');
      reopened.close();
    });
  }
});

test('shutdown cancels collection, closes adapters once, and drains work before releasing storage', async t => {
  const store = new StorageEngine(':memory:');
  let signal, finish, release, calls = 0;
  const started = new Promise(resolve => { finish = resolve; });
  const adapter = {
    host: 'codex', nativeHomeHash: 'fixture', connection: () => connection('codex', true, []),
    quota: async ctx => {
      signal = ctx.signal;
      finish();
      await new Promise(resolve => { release = resolve; signal?.addEventListener('abort', resolve, { once: true }); });
      throw new Error('cancelled');
    },
    close: async () => { calls++; },
  };
  const server = new LoopbackServer(store, { adapters: [adapter] });
  try {
    await server.start();
    server.collectOnStartup();
    await started;
    assert.ok(signal instanceof AbortSignal, 'quota receives a lifecycle signal');
    await deadline(Promise.all([server.close(), server.close()]));
    assert.equal(signal.aborted, true);
    assert.equal(calls, 1);
    assert.deepEqual(store.quotas(), []);
    await assert.rejects(server.refresh(false));
    await assert.rejects(server.index());
  } finally { release?.(); await server.close(); store.close(); }
});

test('one failing resource does not skip the other close hooks or the HTTP listener', async () => {
  const store = new StorageEngine(':memory:');
  store.setPreference('refreshMode', 'manual_only');
  let closed = false;
  const server = new LoopbackServer(store, { adapters: [
    { host: 'codex', nativeHomeHash: 'one', connection: () => connection('codex', true, []), close: async () => { throw new Error('fixture'); } },
  ], runtime: { start() {}, close: async () => { closed = true; } } });
  try {
    const { port } = await server.start();
    await assert.rejects(deadline(server.close()), AggregateError);
    assert.equal(closed, true);
    await assert.rejects(fetch('http://127.0.0.1:' + port));
  } finally { store.close(); }
});
