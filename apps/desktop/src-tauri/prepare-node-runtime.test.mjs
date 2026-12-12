import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { assertNativeBuildTarget, nonSystemMacLibraries, prepareNodeRuntime, probeNode, runtimeCandidates, supportedBundledVersion } from './prepare-node-runtime.mjs';

test('cross and universal builds cannot silently package a host-only runtime', () => {
  assert.doesNotThrow(() => assertNativeBuildTarget({ TAURI_ENV_PLATFORM: 'darwin', TAURI_ENV_ARCH: 'aarch64' }, 'darwin', 'arm64'));
  assert.throws(() => assertNativeBuildTarget({ TAURI_ENV_PLATFORM: 'darwin', TAURI_ENV_ARCH: 'x86_64' }, 'darwin', 'arm64'), /目标平台/);
  assert.throws(() => assertNativeBuildTarget({ TAURI_ENV_PLATFORM: 'windows', TAURI_ENV_ARCH: 'aarch64' }, 'darwin', 'arm64'), /目标平台/);
  assert.throws(() => assertNativeBuildTarget({ TAURI_ENV_TARGET_TRIPLE: 'universal-apple-darwin' }, 'darwin', 'arm64'), /目标平台/);
});

test('macOS runtimes cannot depend on Homebrew or unresolved relative dylibs', () => {
  assert.deepEqual(nonSystemMacLibraries('/tmp/node:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0)\n\t/System/Library/Frameworks/Security.framework/Security (compatibility version 1.0.0)\n'), []);
  assert.deepEqual(nonSystemMacLibraries('/tmp/node:\n\t/opt/homebrew/lib/libnode.dylib (compatibility version 1.0.0)\n\t@rpath/libnode.dylib (compatibility version 1.0.0)\n'), ['/opt/homebrew/lib/libnode.dylib', '@rpath/libnode.dylib']);
});

test('packaged Node is stable 22.x at least 22.15', () => {
  for (const value of ['v22.15.0', '22.23.5']) assert.equal(supportedBundledVersion(value), true);
  for (const value of ['v22.14.9', 'v24.1.0', 'v23.0.0', 'v22.15', 'v22.15.0-rc.1', 'garbage']) {
    assert.equal(supportedBundledVersion(value), false, value);
  }
});

test('explicit runtime and GravityBox precede shell candidates without requiring PATH', async () => {
  const candidates = await runtimeCandidates({
    env: { OMNIBOX_NODE_BIN: '/fixture/custom/node', PATH: ['/fixture/bin', '/fixture/bin'].join(delimiter) },
    platform: 'darwin', executable: '/fixture/running/node',
  });
  assert.deepEqual(candidates.slice(0, 4), [
    resolve('/fixture/custom/node'), '/Applications/GravityBox.app/Contents/Resources/runtime/node',
    resolve('/fixture/bin', 'node'), '/fixture/running/node',
  ]);
  assert.equal(new Set(candidates).size, candidates.length);
  assert((await runtimeCandidates({ env: {}, platform: 'darwin', executable: '' })).includes('/opt/homebrew/bin/node'));
});

test('missing or incompatible runtimes fail without replacing an existing runtime', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnibox-invalid-node-'));
  try {
    const target = join(directory, process.platform === 'win32' ? 'node.exe' : 'node');
    await writeFile(target, 'previous runtime');
    await assert.rejects(prepareNodeRuntime({ directory, candidates: ['/missing/node'], env: {} }), /OMNIBOX_NODE_BIN/);
    assert.equal(await readFile(target, 'utf8'), 'previous runtime');
    assert.throws(() => probeNode(process.execPath, { arch: 'wrong-architecture' }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('real compatible Node is copied as a standalone executable and revalidated', async t => {
  const candidates = await runtimeCandidates();
  const source = candidates.find(candidate => {
    try { probeNode(candidate); return true; } catch { return false; }
  });
  if (!source) return t.skip('No compatible Node 22 installed for the real binary copy check');
  const directory = await mkdtemp(join(tmpdir(), 'omnibox-bundled-node-'));
  try {
    const result = await prepareNodeRuntime({ directory, candidates: ['/missing/node', source] });
    assert.equal(probeNode(result.target).version, result.version);
    assert.deepEqual(await readFile(result.target), await readFile(result.source));
    if (process.platform !== 'win32') assert.equal((await stat(result.target)).mode & 0o777, 0o755);
    assert.deepEqual(await readdir(directory), [process.platform === 'win32' ? 'node.exe' : 'node']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('desktop build prepares Node and recursively includes runtime resources', async () => {
  const config = JSON.parse(await readFile(new URL('./tauri.conf.json', import.meta.url), 'utf8'));
  assert.match(config.build.beforeBuildCommand, /npm exec --workspace @omnibox\/desktop -- node src-tauri\/prepare-node-runtime\.mjs/);
  assert.equal(config.bundle.resources['sidecar/'], 'sidecar/');
});
