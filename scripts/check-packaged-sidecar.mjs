import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { access, mkdtemp, rm, readFile, realpath, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { StorageEngine } from '../packages/core/src/storage.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

async function exists(url) {
  try {
    await access(url);
    return true;
  } catch {
    return false;
  }
}

async function ensureDefaultBuildArtifacts(sidecarDir) {
  if (!(await exists(new URL('omnibox-core.mjs', sidecarDir)))) {
    const res = spawnSync(process.execPath, [join(repoRoot, 'scripts/build-sidecar.mjs')], {
      cwd: repoRoot, stdio: 'inherit',
    });
    if (res.error || res.status !== 0) throw new Error('构建打包 sidecar 失败', { cause: res.error });
  }
  const distIndex = new URL('../apps/workbench/dist/index.html', import.meta.url);
  if (!(await exists(distIndex))) {
    const res = spawnSync(process.execPath, [join(repoRoot, 'node_modules/vite/bin/vite.js'), 'build', 'apps/workbench'], {
      cwd: repoRoot, stdio: 'inherit',
    });
    if (res.error || res.status !== 0) throw new Error('构建工作台前端产物失败', { cause: res.error });
  }
}

async function checkDesktopChromeConfig() {
  const conf = JSON.parse(await readFile(new URL('../apps/desktop/src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  const windows = conf?.app?.windows ?? [];
  const wb = windows.find(w => w.label === 'workbench');
  const tray = windows.find(w => w.label === 'tray-popover');
  assert.ok(wb && tray, 'tauri.conf.json 必须同时包含 workbench 与 tray-popover 窗口');
  assert.deepEqual([wb.width, wb.height, wb.minWidth, wb.minHeight], [1000, 690, 860, 560]);
  assert.equal(wb.titleBarStyle, 'Overlay');
  assert.equal(wb.hiddenTitle, true);
  assert.equal(tray.url, '/?surface=tray&tab=usage');
  assert.deepEqual([tray.width, tray.height, tray.minWidth, tray.maxWidth, tray.minHeight, tray.maxHeight], [372, 500, 372, 372, 500, 500]);
  assert.equal(tray.transparent, true);
}

// Run the built React entry point with an in-memory DOM and a Tauri bridge fixture.
async function checkWorkbench(baseUrl, token) {
  const dist = new URL('../apps/workbench/dist/', import.meta.url);
  const dom = new JSDOM(await readFile(new URL('index.html', dist), 'utf8'), {
    url: 'http://127.0.0.1:5173/?view=ledger', runScripts: 'outside-only',
  });
  const win = dom.window, controller = new AbortController();
  const calls = [];
  let ready;
  const handshake = new Promise(resolve => { ready = resolve; });
  const matchesSurfaceText = text =>
    win.document.body.textContent.includes(text) ||
    Array.from(win.document.querySelectorAll('[title],[aria-label]')).some(
      el => (el.getAttribute('title') || '').includes(text) || (el.getAttribute('aria-label') || '').includes(text),
    );
  async function visible(text) {
    for (let i = 0; i < 160; i++) {
      if (matchesSurfaceText(text)) return;
      await delay(25);
    }
    throw new Error('工作台未显示 ' + text);
  }
  try {
    Object.assign(win, { Headers, TextDecoderStream, AbortController,
      fetch: async (url, init = {}) => {
        assert.equal(new URL(url).origin, baseUrl);
        assert.equal(new Headers(init.headers).get('X-OmniBox-Access'), token);
        calls.push(new URL(url).pathname);
        const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal;
        return fetch(url, { ...init, signal });
      },
      __TAURI__: { core: { invoke: async command => {
        if (command === 'ensure_sidecar_running') {
          await handshake;
          return { baseUrl, accessToken: token, daemonRunning: true };
        }
        if (command === 'probe_all_hosts') return [];
        throw new Error('未预期的桌面命令 ' + command);
      } }, event: { listen: async () => () => {} } },
    });
    const script = win.document.querySelector('script[type="module"]').getAttribute('src').replace(/^\//, '');
    win.eval(await readFile(new URL(script, dist), 'utf8'));
    await visible('正在连接本地服务');
    assert.equal(calls.length, 0);
    ready();
    await visible('已连接');
    await visible('Token 用量');
    await visible('API 费用估算');
    assert.equal(win.document.querySelector('h1')?.textContent, '用量');
    assert.ok(win.document.querySelector('section[aria-label="Token 用量"]'));
    assert.equal(win.document.querySelector('[role="radiogroup"][aria-label="应用筛选"]'), null);
    assert.ok(calls.includes('/api/v1/state') && calls.includes('/api/v1/ledger/summary'));
  } finally {
    controller.abort();
    win.close();
  }
}

// A standalone copy must load its embedded HUD without source-tree fallbacks.
async function checkEmbeddedHud(directory) {
  const isolated = await mkdtemp(join(tmpdir(), 'omnibox-hud-'));
  let processChild, exit;
  try {
    await copyFile(new URL('omnibox-core.mjs', directory), join(isolated, 'omnibox-core.mjs'));
    const env = { ...process.env, OMNIBOX_DATA_DIR: isolated, OMNIBOX_PORT: '0' };
    delete env.OMNIBOX_BYPASS_ONLY;
    processChild = spawn(process.execPath, [join(isolated, 'omnibox-core.mjs'), '--bootstrap-stdio'], {
      cwd: isolated, env, stdio: ['pipe', 'pipe', 'inherit'],
    });
    exit = once(processChild, 'exit');
    let output = '';
    const ready = new Promise((resolve, reject) => {
      processChild.once('error', reject);
      processChild.stdout.on('data', chunk => {
        output += chunk;
        const line = output.split('\n')[0];
        try { resolve(JSON.parse(line)); } catch { /* wait for a complete JSON line */ }
      });
    });
    const timeout = new Promise((_, reject) => {
      setTimeout(() => reject(new Error('独立 HUD 启动或 EOF 超时')), 10000).unref();
    });
    const handshake = await Promise.race([ready, timeout, exit.then(() => { throw new Error('独立 HUD 未完成握手'); })]);
    assert.equal(handshake.ready, true);
    assert.equal(handshake.host, '127.0.0.1');
    assert.ok(handshake.port > 0);
    processChild.stdin.end();
    assert.deepEqual(await Promise.race([exit, timeout]), [0, null]);
  } finally {
    if (processChild && processChild.exitCode === null && processChild.signalCode === null) { processChild.kill(); await exit; }
    await rm(isolated, { recursive: true, force: true });
  }
}

const scratch = await realpath(await mkdtemp(join(tmpdir(), 'omnibox-packaged-')));
const directory = process.argv[2] ? new URL('./', pathToFileURL(join(resolve(process.argv[2]), 'omnibox-core.mjs')))
  : new URL('../apps/desktop/src-tauri/sidecar/', import.meta.url);
await checkDesktopChromeConfig();
if (!process.argv[2]) await ensureDefaultBuildArtifacts(directory);
await checkEmbeddedHud(directory);
const token = 'ca'.repeat(32);
let child, exited;
const occupied = createServer();
try {
  try {
    await new Promise((ok, fail) => occupied.once('error', fail).listen(17321, '127.0.0.1', ok));
  } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  const store = new StorageEngine(scratch);
  store.setPreference('refreshMode', 'manual_only');
  store.close();
  child = spawn(process.execPath, [fileURLToPath(new URL('omnibox-core.mjs', directory)), '--bootstrap-stdio'], {
    cwd: scratch, stdio: ['pipe','pipe','inherit'], env: { ...process.env, OMNIBOX_ACCESS_TOKEN: token,
      OMNIBOX_PORT: '17321', OMNIBOX_DATA_DIR: scratch, OMNIBOX_BYPASS_ONLY: '1' },
  });
  exited = once(child, 'exit');
  const output = [];
  child.stdout.on('data', buf => output.push(buf));
  const ready = await Promise.race([
    once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) }).then(([buf]) => JSON.parse(buf)),
    exited.then(() => { throw new Error('打包入口未完成握手'); }),
  ]);
  assert.deepEqual(Object.keys(ready).sort(), ['host','port','ready']);
  assert.equal(ready.host, '127.0.0.1'); assert.ok(ready.ready && ready.port > 0);
  assert.notEqual(ready.port, 17321);
  const res = await fetch('http://127.0.0.1:' + ready.port + '/api/v1/state', { headers: { 'X-OmniBox-Access': token } });
  assert.equal(res.status, 200); assert.deepEqual((await res.json()).hosts.map(h => h.host), ['codex']);
  await checkWorkbench('http://127.0.0.1:' + ready.port, token);
  child.stdin.end();
  const closed = await Promise.race([exited, new Promise((_, reject) => {
    setTimeout(() => reject(new Error('EOF 停机超时')), 3000).unref();
  })]);
  assert.deepEqual(closed, [0, null]);
  assert.ok(!Buffer.concat(output).toString().includes(token));
  new StorageEngine(scratch).close();

  console.log('Packaged GPTBox sidecar and workbench: occupied port fallback, authenticated first view, single codex host, clean EOF, database reopen.');
} finally {
  if (occupied.listening) await new Promise(resolve => occupied.close(resolve));
  if (child && child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
  await rm(scratch, { recursive: true, force: true });
}
