import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ANTIGRAVITY, CODEX } from '../src/hosts.ts';
import { allowedTarget, discover, inspectBundle } from '../src/discovery.ts';

const version = { webSocketDebuggerUrl: 'ws://127.0.0.1:9823/devtools/browser/a' };
function fixture(platform, exec) {
  let requests = 0;
  return {
    io: { platform, exec, readFile: async () => '9823\n/devtools/browser/a\n',
      inspectBundle: async () => ({ version: 'fixture', legacyPatch: false }),
      fetch: async () => { requests++; return Response.json(version); } },
    requests: () => requests,
  };
}

test('Darwin owner and signed team are verified before contacting either Codex variant', async () => {
  for (const name of ['Codex', 'ChatGPT']) {
    const app = '/Applications/' + name + '.app', exe = app + '/Contents/MacOS/' + name;
    let owner = exe, team = '';
    const f = fixture('darwin', async (tool, args) => {
      if (tool.endsWith('lsof')) return { stdout: 'p6\nn127.0.0.1:9823' };
      if (tool === '/bin/ps') return { stdout: owner };
      if (args.includes('-dv')) return { stdout: 'TeamIdentifier=' + team };
      assert.ok(args.includes('--strict')); return { stdout: '' };
    });
    await assert.rejects(discover(CODEX, app, '/profile', f.io), /签名/);
    team = 'OTHERTEAM'; await assert.rejects(discover(CODEX, app, '/profile', f.io), /签名/);
    team = CODEX.teamId; owner = '/other/program';
    assert.equal(await discover(CODEX, app, '/profile', f.io), undefined);
    assert.equal(f.requests(), 0);
    owner = exe; assert.equal((await discover(CODEX, app, '/profile', f.io)).pid, 6);
  }
});

test('both OpenAI signing identifiers work for ChatGPT and Codex without relaxing the team or live PID check', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnibox-openai-signature-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requirement = '=anchor apple generic and (identifier "com.openai.codex" or identifier "com.openai.chat") and certificate leaf[subject.OU] = "2DC432GLL2"';
  for (const name of ['ChatGPT', 'Codex']) {
    const app = join(dir, name + '.app'), exe = join(app, 'Contents/MacOS', name);
    for (const identifier of ['com.openai.codex', 'com.openai.chat', 'com.openai.unrelated']) {
      const verified = [];
      const f = fixture('darwin', async (tool, args) => {
        if (tool.endsWith('lsof')) return { stdout: 'p6\nn127.0.0.1:9823' };
        if (tool === '/bin/ps') return { stdout: exe };
        if (args.includes('-dv')) return { stdout: `Identifier=${identifier}\nTeamIdentifier=${CODEX.teamId}` };
        const actual = args[args.indexOf('-R') + 1];
        assert.equal(actual, requirement);
        if (!actual.includes(`identifier "${identifier}"`)) throw new Error('identifier rejected');
        verified.push(args.at(-1));
        return { stdout: '' };
      });
      if (identifier === 'com.openai.unrelated') {
        await assert.rejects(discover(CODEX, app, '/profile', f.io), /identifier rejected/);
        assert.equal(f.requests(), 0);
      } else {
        assert.equal((await discover(CODEX, app, '/profile', f.io)).pid, 6);
        assert.deepEqual(verified, [app, '6']);
        assert.equal(f.requests(), 1);
      }
    }
  }
});

test('Windows requires a single owner, loopback-only listeners, official executable and valid publisher', async () => {
  const root = 'C:\\Program Files\\Antigravity', exe = root + '\\Antigravity.exe';
  let address = '0.0.0.0', path = exe, publisher = 'Google LLC';
  const f = fixture('win32', async (_cmd, args) => ({ stdout: args.at(-1).includes('Get-NetTCPConnection') ?
    JSON.stringify([{ address, path, pid: 7 }]) : publisher }));
  await assert.rejects(discover(ANTIGRAVITY, root, 'profile', f.io), /归属/);
  address = '127.0.0.1'; path = 'C:\\other.exe';
  await assert.rejects(discover(ANTIGRAVITY, root, 'profile', f.io), /归属/);
  path = exe; publisher = '';
  await assert.rejects(discover(ANTIGRAVITY, root, 'profile', f.io), /签名/);
  assert.equal(f.requests(), 0);
  publisher = 'Google LLC';
  assert.equal((await discover(ANTIGRAVITY, root, 'profile', f.io)).pid, 7);
  address = '::1';
  const ipv6 = await discover(ANTIGRAVITY, root, 'profile', f.io);
  assert.equal(new URL(ipv6.browserURL).hostname, '[::1]');
  for (const route of ['/unrelated','/secrets','/settings-extra','/c/123#/login','/c/123#signin','/c/123#/unrelated']) {
    assert.equal(allowedTarget({ type: 'page', url: 'https://127.0.0.1:9123' + route }, ANTIGRAVITY), false);
  }
});

test('ASAR manifest version and legacy marker crossing a renderer chunk, outside the last four MiB', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omnibox-asar-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'Contents', 'Resources'); await mkdir(dir, { recursive: true });
  const manifest = Buffer.from('{"version":"1.2.3"}');
  const script = Buffer.concat([Buffer.alloc(65530, 32), Buffer.from('injectAntigravityI18n')]);
  const header = Buffer.from(JSON.stringify({ files: {
    'preload.js': { unpacked: true, size: 4 }, 'package.json': { offset: '0', size: manifest.length }, 'workbench.desktop.main.js': { offset: String(manifest.length), size: script.length },
  } }));
  const pad = (4 - header.length % 4) % 4, head = Buffer.alloc(16);
  head.writeUInt32LE(4); head.writeUInt32LE(8 + header.length + pad, 4);
  head.writeUInt32LE(4 + header.length + pad, 8); head.writeUInt32LE(header.length, 12);
  await writeFile(join(dir, 'app.asar'), Buffer.concat([head, header, Buffer.alloc(pad), manifest, script, Buffer.alloc(5 * 1024 * 1024)]));
  const unpacked = join(dir, 'app.asar.unpacked');
  await mkdir(unpacked); await writeFile(join(unpacked, 'preload.js'), 'void');
  const result = await inspectBundle(ANTIGRAVITY, root, { platform: 'darwin' });
  assert.equal(result.version, '1.2.3'); assert.equal(result.legacyPatch, true); assert.equal(result.inspectionIncomplete, false);
  const clean = Buffer.alloc(script.length, 32);
  await writeFile(join(dir, 'app.asar'), Buffer.concat([head, header, Buffer.alloc(pad), manifest, clean]));
  assert.deepEqual(await inspectBundle(ANTIGRAVITY, root), { version: '1.2.3', legacyPatch: false, inspectionIncomplete: false });
  await rm(join(unpacked, 'preload.js'));
  assert.equal((await inspectBundle(ANTIGRAVITY, root)).inspectionIncomplete, true);
});

test('package cache follows realpath and file replacement, edits, and unpacked tree changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnibox-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, 'Codex.app'), resources = join(app, 'Contents', 'Resources');
  await mkdir(resources, { recursive: true });
  const asar = join(resources, 'app.asar');
  await writeFile(asar, 'initial');
  let scans = 0;
  const io = { platform: 'darwin', inspectBundle: async () => ({ version: String(++scans), legacyPatch: false }) };
  const first = await inspectBundle(CODEX, app, io);
  first.version = 'consumer mutation';
  assert.equal((await inspectBundle(CODEX, app, io)).version, '1');
  assert.equal(scans, 1);
  // A replacement can preserve both size and modification time: inode still matters.
  const original = await stat(asar), replacement = join(resources, 'replacement');
  await writeFile(replacement, 'changed');
  await utimes(replacement, original.atime, original.mtime);
  await rename(replacement, asar);
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 2);
  await utimes(asar, new Date(), new Date(original.mtimeMs + 2000));
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 3);
  await writeFile(asar, 'larger package');
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 4);
  const unpacked = asar + '.unpacked';
  await mkdir(unpacked);
  await writeFile(join(unpacked, 'script.js'), 'void 0');
  await inspectBundle(CODEX, app, io);
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 5);
  await writeFile(join(unpacked, 'script.js'), 'injectAntigravityI18n');
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 6);
  await rm(join(unpacked, 'script.js'));
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 7);
  const link = join(dir, 'active.app');
  await symlink(app, link);
  await inspectBundle(CODEX, link, io);
  assert.equal(scans, 7, 'same physical bundle can share inspection');
  const alternate = join(dir, 'Alternate.app');
  await mkdir(alternate);
  await rm(link);
  await symlink(alternate, link);
  await inspectBundle(CODEX, link, io);
  assert.equal(scans, 8, 'redirected application symlink invalidates the cached identity');
  await inspectBundle(ANTIGRAVITY, app, io);
  assert.equal(scans, 9, 'host/i18n policy does not share a cached result');
  // If an ASAR itself is linked, its target metadata must be tracked as well.
  const target = join(dir, 'package-data');
  await writeFile(target, 'linked package');
  await rm(asar);
  await symlink(target, asar);
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 10);
  await writeFile(target, 'modified linked package');
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 11);
});

test('incomplete, aborted and changing package inspections cannot become cache hits', async t => {
  const app = await mkdtemp(join(tmpdir(), 'omnibox-unstable-cache-'));
  t.after(() => rm(app, { recursive: true, force: true }));
  const resources = join(app, 'Contents', 'Resources');
  await mkdir(resources, { recursive: true });
  const asar = join(resources, 'app.asar');
  await writeFile(asar, 'before');
  let scans = 0, incomplete = true, mutate = false;
  const io = { platform: 'darwin', inspectBundle: async () => {
    scans++;
    if (mutate) { mutate = false; await writeFile(asar, 'changed during scan'); }
    return { version: '1', legacyPatch: false, inspectionIncomplete: incomplete };
  } };
  await inspectBundle(CODEX, app, io);
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 2);
  incomplete = false; mutate = true;
  assert.equal((await inspectBundle(CODEX, app, io)).inspectionIncomplete, true);
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 4);
  await inspectBundle(CODEX, app, io);
  assert.equal(scans, 4);
  await assert.rejects(inspectBundle(CODEX, app, { ...io, signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('signature cache invalidates on binary edits but every poll verifies the live macOS PID', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnibox-signature-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, 'Codex.app'), exe = join(app, 'Contents', 'MacOS', 'Codex');
  await mkdir(join(app, 'Contents', 'MacOS'), { recursive: true });
  await writeFile(exe, 'signed executable fixture');
  let staticChecks = 0, pidChecks = 0, validProcess = true;
  const f = fixture('darwin', async (tool, args) => {
    if (tool.endsWith('lsof')) return { stdout: 'p6\nn127.0.0.1:9823' };
    if (tool === '/bin/ps') return { stdout: '1 ' + exe };
    if (args.includes('-dv')) return { stdout: 'TeamIdentifier=' + CODEX.teamId };
    assert.ok(args.includes('--verify'));
    assert.ok(args.some(arg => arg.includes(CODEX.bundleId) && arg.includes(CODEX.teamId)));
    if (args.at(-1) === '6') {
      pidChecks++;
      if (!validProcess) throw new Error('running signature mismatch');
    } else { assert.equal(args.at(-1), app); staticChecks++; }
    return { stdout: '' };
  });
  assert.ok(await discover(CODEX, app, '/profile', f.io));
  assert.ok(await discover(CODEX, app, '/profile', f.io));
  assert.equal(staticChecks, 1);
  assert.equal(pidChecks, 2);
  await writeFile(exe, 'updated signed executable fixture');
  assert.ok(await discover(CODEX, app, '/profile', f.io));
  assert.equal(staticChecks, 2);
  validProcess = false;
  await assert.rejects(discover(CODEX, app, '/profile', f.io), /running signature/);
  assert.equal(pidChecks, 4);
  assert.equal(f.requests(), 3, 'invalid live code is rejected before the CDP request');
});

test('editing a sealed non-ASAR resource or framework invalidates the signature cache and rejects CDP', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnibox-sealed-resource-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, 'Codex.app'), exe = join(app, 'Contents', 'MacOS', 'Codex');
  const resource = join(app, 'Contents', 'Resources', 'sealed.js');
  const framework = join(app, 'Contents', 'Frameworks', 'Engine.framework', 'Versions', 'A', 'Engine');
  await mkdir(join(app, 'Contents', 'MacOS'), { recursive: true });
  await mkdir(join(app, 'Contents', 'Resources'), { recursive: true });
  await mkdir(join(app, 'Contents', 'Frameworks', 'Engine.framework', 'Versions', 'A'), { recursive: true });
  await writeFile(exe, 'main binary');
  await writeFile(resource, 'sealed script');
  await writeFile(framework, 'sealed framework');
  await symlink(app, join(app, 'Contents', 'Resources', 'bundle-link'));
  let staticChecks = 0, validBundle = true;
  const f = fixture('darwin', async (tool, args) => {
    if (tool.endsWith('lsof')) return { stdout: 'p6\nn127.0.0.1:9823' };
    if (tool === '/bin/ps') return { stdout: '1 ' + exe };
    if (args.includes('-dv')) return { stdout: 'TeamIdentifier=' + CODEX.teamId };
    if (args.at(-1) === app) {
      staticChecks++;
      if (!validBundle) throw new Error('sealed resource changed');
    }
    return { stdout: '' };
  });
  assert.ok(await discover(CODEX, app, '/profile', f.io));
  assert.ok(await discover(CODEX, app, '/profile', f.io));
  assert.equal(staticChecks, 1);
  validBundle = false;
  await writeFile(resource, 'tampered non-ASAR script');
  await assert.rejects(discover(CODEX, app, '/profile', f.io), /sealed resource/);
  assert.equal(staticChecks, 2);
  assert.equal(f.requests(), 2, 'resource failure must prevent a CDP request');
  validBundle = true;
  assert.ok(await discover(CODEX, app, '/profile', f.io));
  assert.equal(staticChecks, 3, 'failed signature verification was not cached');
  validBundle = false;
  await writeFile(framework, 'tampered framework binary');
  await assert.rejects(discover(CODEX, app, '/profile', f.io), /sealed resource/);
  assert.equal(staticChecks, 4);
  assert.equal(f.requests(), 3);
});
