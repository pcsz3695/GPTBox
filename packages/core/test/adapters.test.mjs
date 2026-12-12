import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialGate, refreshDelay, LogRedactor, CodexAdapter, quotaWindow } from '../src/index.ts';
test('background never prompts, manual denials cool down across six hours', async () => {
  let now = 0, calls = 0;
  const gate = new CredentialGate(() => now);
  const input = { manual: false, readWithoutUI: async () => null, promptOnce: async () => { calls++; return null; } };
  await assert.rejects(gate.read('x', input));
  assert.equal(calls, 0);
  input.manual = true;
  await Promise.allSettled([gate.read('x', input), gate.read('x', input)]);
  assert.equal(calls, 1);
  now = 6 * 3600000 - 1;
  await assert.rejects(gate.read('x', input));
  assert.equal(calls, 1);
  now++;
  assert.equal(await gate.read('x', { ...input, promptOnce: async () => { calls++; return 'granted'; } }), 'granted');
  assert.equal(calls, 2);
});
test('scheduler covers all six periods, manual mode and power override', () => {
  const now = 6 * 3600000;
  const quiet = { codingHomes: { codexHome: '/nonexistent-codex', antigravityHome: '/nonexistent-agy' } };
  for (const [activity, minutes] of [
    [{ ...quiet, panelOpen: true }, 2],
    [{ ...quiet, lastPanelMs: now - 10 * 60000 }, 5],
    [{ ...quiet, codingActivityMs: now - 60000 }, 5],
    [{ ...quiet, lastPanelMs: now - 90 * 60000 }, 15],
    [{ ...quiet }, 30],
    [{ ...quiet, panelOpen: true, lowPower: true }, 30],
  ])
    assert.equal(refreshDelay('adaptive', activity, now), minutes * 60000);
  assert.equal(refreshDelay('manual_only', { panelOpen: true }, now), null);
  const scrub = LogRedactor.redact('Bearer example\nCookie: private-cookie\n{"refresh_token":"private-token"}');
  assert.doesNotMatch(scrub, /example|private-cookie|private-token/);
});
const fakeJWT = claims => 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.sig';
const context = { gate: new CredentialGate(), manual: false };
test('Codex uses primary, falls back only on authentication, leaves fixture auth unchanged', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'omnibox-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const content = JSON.stringify({ tokens: { access_token: fakeJWT({ sub: 'fixture' }), account_id: 'id' } }), file = join(dir, 'auth.json');
  await writeFile(file, content);
  let status = 200, fallbacks = 0;
  const adapter = new CodexAdapter(dir, async (url, init) => {
    assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
    assert.equal(init.redirect, 'error');
    return Response.json({ rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 1700000000 } } }, { status });
  }, async () => { fallbacks++; return { rateLimits: { secondary: { usedPercent: 10, windowDurationMins: 10080 } } }; });
  const first = await adapter.quota(context);
  assert.equal(first.windows[0].remainingFraction, .75);
  assert.equal(first.windows[0].label, '5小时');
  assert.equal(first.windows[0].resetAtIso, new Date(1700000000 * 1000).toISOString());
  status = 503;
  await assert.rejects(adapter.quota(context), e => e.code === 'unavailable');
  assert.equal(fallbacks, 0);
  status = 401;
  const weekly = await adapter.quota(context);
  assert.equal(weekly.windows[0].kind, 'weekly');
  assert.equal(weekly.windows[0].label, '每周');
  assert.equal(fallbacks, 1);
  assert.equal(await readFile(file, 'utf8'), content);
});
test('refresh gate enforces background policy, one manual prompt across providers and durable cooldown', async () => {
  const values = new Map(), persisted = { get: k => values.get(k) ?? 0, set: (k, v) => values.set(k, v) };
  const gate = new CredentialGate(() => 1000, persisted);
  let calls = 0;
  const manual = { manual: true, readWithoutUI: async () => null, promptOnce: async () => { calls++; return null; } };
  await assert.rejects(gate.forRefresh(false).read('one', manual));
  assert.equal(calls, 0);
  const run = gate.forRefresh(true);
  await Promise.allSettled([run.read('one', manual), run.read('two', manual)]);
  assert.equal(calls, 1);
  await assert.rejects(new CredentialGate(() => 1001, persisted).read('one', manual));
  assert.equal(calls, 1);
});
test('read-only app-server child uses only quota RPC and an isolated home', { skip: process.platform === 'win32' }, async (t) => {
  const { appServerQuota } = await import('../src/adapters/codex/app-server.ts');
  const root = await mkdtemp(join(tmpdir(), 'omnibox-rpc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  const fake = join(root, 'codex'), path = process.env.PATH;
  await writeFile(fake, `#!${process.execPath}
const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});
const args=process.argv.slice(2),auth=JSON.parse(fs.readFileSync('auth.json','utf8'));
if(process.cwd()===process.env.HOME || process.env.OMNIBOX_ACCESS_TOKEN || auth.tokens.refresh_token!==''
  || !args.includes('read-only') || !args.includes('never') || !args.includes('cli_auth_credentials_store="file"'))process.exit(2);
rl.on('line',line=>{const q=JSON.parse(line);
  if(q.method==='initialize')console.log(JSON.stringify({id:q.id,result:{}}));
  else if(q.method==='account/rateLimits/read')console.log(JSON.stringify({id:q.id,result:{rateLimits:{primary:{usedPercent:17}}}}));
  else if(q.method!=='initialized')process.exit(3);
});
`, { mode: 0o700 });
  process.env.PATH = root + ':' + path;
  try {
    const result = await appServerQuota({ access_token: 'fixture-only', account_id: 'a' });
    assert.equal(result.rateLimits.primary.usedPercent, 17);
  } finally {
    process.env.PATH = path;
  }
});
test('quotaWindow keeps millisecond timestamps and Chinese window labels', () => {
  assert.equal(quotaWindow('5h', '5小时', 10, 1700000000000).resetAtIso, new Date(1700000000000).toISOString());
  assert.equal(quotaWindow('weekly', '每周', 10, 1700000000).resetAtIso, new Date(1700000000 * 1000).toISOString());
});
test('Codex quota cancellation reaches the transport without starting its fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnibox-cancel-quota-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: fakeJWT({ sub: 'fixture' }) } }));
  let started, received, fallback = 0;
  const entered = new Promise(resolve => { started = resolve; });
  const controller = new AbortController();
  const adapter = new CodexAdapter(dir, async (_url, init) => {
    received = init.signal; started();
    return new Promise((_, reject) => received.addEventListener('abort', () => reject(received.reason), { once: true }));
  }, async () => { fallback++; return {}; });
  t.after(() => adapter.close());
  const pending = adapter.quota({ ...context, signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await entered;
  controller.abort();
  await rejected;
  assert.equal(received.aborted, true);
  assert.equal(fallback, 0);
});

test('aborting the quota subprocess reaps even an unresponsive child and removes its private home', { skip: process.platform === 'win32' }, async t => {
  const { appServerQuota } = await import('../src/adapters/codex/app-server.ts');
  const { setTimeout: delay } = await import('node:timers/promises');
  const root = await mkdtemp(join(tmpdir(), 'omnibox-cancel-rpc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  const marker = join(root, 'started.json'), savedPath = process.env.PATH;
  await writeFile(join(root, 'codex'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,home:process.env.CODEX_HOME}));process.stdin.resume();process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`, { mode: 0o700 });
  const controller = new AbortController();
  let pending;
  try {
    process.env.PATH = root;
    pending = appServerQuota(null, controller.signal);
    const rejected = assert.rejects(pending, { name: 'AbortError' });
    let child;
    for (let tries = 0; tries < 100; tries++) {
      try { child = JSON.parse(await readFile(marker, 'utf8')); break; } catch { await delay(20); }
    }
    assert.ok(child, 'fixture subprocess started');
    const now = Date.now();
    controller.abort();
    await rejected;
    assert.ok(Date.now() - now < 2500);
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
    await assert.rejects(stat(child.home), { code: 'ENOENT' });
  } finally {
    controller.abort();
    await pending?.catch(() => {});
    process.env.PATH = savedPath;
  }
});
