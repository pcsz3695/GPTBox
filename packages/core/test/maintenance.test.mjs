import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, lstat, readFile, readdir, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LoopbackServer, StorageEngine } from '../src/index.ts';
import {
  ALL_SAFE_CACHE_NAMES, HISTORY_SLIMMING_NAMES, assertCleanupTree, assertContained, normalizeRetentionDays,
} from '../src/maintenance-catalog.ts';
import { fingerprint, pathIdentity, reconcileMoves } from '../src/maintenance-journal.ts';
import { MaintenanceService, defaultMaintenanceRoots } from '../src/maintenance.ts';
import { useMaintenanceEngine } from '../src/routes-maintenance.ts';

process.env.OMNIBOX_MAINTENANCE_SANDBOX = '1';

const MAIN = '11111111-1111-4111-8111-111111111111';
const OLD = '22222222-2222-4222-8222-222222222222';
const YOUNG = '33333333-3333-4333-8333-333333333333';
const HOT = '44444444-4444-4444-8444-444444444444';

async function tempRoot() {
  return realpath(await mkdtemp(join(tmpdir(), 'omnibox-maint-')));
}

function daysAgo(days) {
  return new Date(Date.now() - days * 86_400_000);
}

async function writeIndex(agent, rows) {
  await mkdir(join(agent, 'conversations'), { recursive: true });
  const db = new DatabaseSync(join(agent, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT, parent_conversation_id TEXT, status TEXT);
    CREATE TABLE conversations_fts (conversation_id TEXT, archived INTEGER);`);
  const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)');
  for (const row of rows) insert.run(row[0], row[1], row[2]);
  db.close();
}

async function cacheFixture() {
  const root = await tempRoot();
  const profile = join(root, 'profile');
  const state = join(root, 'state');
  await mkdir(join(profile, 'Cache'), { recursive: true });
  await mkdir(state, { recursive: true });
  const file = join(profile, 'Cache', 'a.txt');
  await writeFile(file, 'hello');
  const service = new MaintenanceService({ stateDir: state, hosts: [{ id: 'antigravity', profileDir: profile }] });
  return { root, profile, state, service, file };
}

test('catalog clamps retention and rejects parent escape and protected names', async () => {
  assert.ok(ALL_SAFE_CACHE_NAMES.length >= 18);
  assert.deepEqual([...HISTORY_SLIMMING_NAMES], ['AgentTaskStepLogs', 'AgentVerboseTranscripts', 'AgentSubagentDatabases']);
  assert.equal(normalizeRetentionDays(undefined), 7);
  assert.equal(normalizeRetentionDays(7.9), 7);
  assert.equal(normalizeRetentionDays(400), 365);
  assert.equal(normalizeRetentionDays(-3), 0);
  assert.equal(normalizeRetentionDays('30'), 30);
  const root = await tempRoot();
  assert.throws(() => assertContained(root, join(root, '..', 'secret')), /父目录逃逸/);
  assert.throws(() => assertContained(root, join(root, 'User', 'globalStorage', 'state.vscdb')), /受保护/);
  assert.throws(() => assertContained(root, join(root, 'auth.json')), /受保护/);
  const outside = join(root, 'outside.txt');
  await writeFile(outside, 'secret');
  await symlink(outside, join(root, 'GPUCache'));
  await assert.rejects(assertCleanupTree(root, join(root, 'GPUCache')), /符号链接/);
  assert.equal(await readFile(outside, 'utf8'), 'secret');
  await rm(root, { recursive: true, force: true });
  const fakeHome = await tempRoot();
  const roots = defaultMaintenanceRoots({}, fakeHome);
  assert.ok(roots.stateDir.startsWith(fakeHome));
  assert.ok(roots.hosts.every(host => [host.profileDir, host.agentDir, ...(host.roots ?? [])].filter(Boolean).every(path => path.startsWith(fakeHome))));
  await rm(fakeHome, { recursive: true, force: true });
});

test('scan classifies caches, aged logs and protected data, and clean leaves protected files in place', async (t) => {
  const root = await tempRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const agent = join(root, 'agent');
  const state = join(root, 'state');
  await mkdir(join(profile, 'Cache'), { recursive: true });
  await mkdir(join(profile, 'DawnGraphiteCache'), { recursive: true });
  await mkdir(join(profile, 'Partitions', 'p1', 'Cache'), { recursive: true });
  await mkdir(join(profile, 'User', 'globalStorage'), { recursive: true });
  await mkdir(join(agent, 'crashes'), { recursive: true });
  await mkdir(join(agent, 'browser_profile', 'Default', 'Cache'), { recursive: true });
  await mkdir(join(agent, 'brain', MAIN, '.system_generated', 'tasks'), { recursive: true });
  await mkdir(join(agent, 'brain', MAIN, '.system_generated', 'logs'), { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(join(profile, 'Cache', 'page.bin'), 'cache');
  await writeFile(join(profile, 'DawnGraphiteCache', 'gpu.bin'), 'dawn');
  await writeFile(join(profile, 'Partitions', 'p1', 'Cache', 'part.bin'), 'part');
  await writeFile(join(profile, 'User', 'globalStorage', 'state.vscdb'), 'STATE');
  await writeFile(join(profile, 'Cookies'), 'COOKIE');
  await writeFile(join(profile, 'auth.json'), 'TOKEN');
  await writeFile(join(agent, 'crashes', 'crash.log'), 'boom');
  await writeFile(join(agent, 'browser_profile', 'Default', 'Cache', 'tab.bin'), 'tab');
  await writeFile(join(agent, 'brain', MAIN, '.system_generated', 'tasks', 'step.json'), 'TASK');
  await writeFile(join(agent, 'brain', MAIN, '.system_generated', 'logs', 'transcript_full.jsonl'), 'verbose');
  await writeFile(join(state, 'omnibox.sqlite'), 'LEDGER');
  await writeIndex(agent, [
    [MAIN, '', 'CASCADE_RUN_STATUS_IDLE'],
    [OLD, MAIN, 'CASCADE_RUN_STATUS_IDLE'],
    [YOUNG, MAIN, 'CASCADE_RUN_STATUS_IDLE'],
    [HOT, MAIN, 'CASCADE_RUN_STATUS_IDLE'],
  ]);
  const mainDb = join(agent, 'conversations', `${MAIN}.db`);
  const oldDb = join(agent, 'conversations', `${OLD}.db`);
  const youngDb = join(agent, 'conversations', `${YOUNG}.db`);
  const hotDb = join(agent, 'conversations', `${HOT}.db`);
  await writeFile(mainDb, 'MAIN-SESSION');
  await writeFile(oldDb, 'OLD-SUBAGENT');
  await writeFile(youngDb, 'YOUNG-DB');
  await writeFile(hotDb, 'HOT');
  await utimes(mainDb, daysAgo(10), daysAgo(10));
  await utimes(oldDb, daysAgo(10), daysAgo(10));
  await utimes(youngDb, new Date(Date.now() - 10 * 60_000), new Date(Date.now() - 10 * 60_000));
  const archived = [];
  const service = new MaintenanceService(
    { stateDir: state, hosts: [{ id: 'antigravity', profileDir: profile, agentDir: agent }] },
    { archiveDatabases: async paths => {
      for (const path of paths) assert.equal(await readFile(path, 'utf8'), 'OLD-SUBAGENT');
      archived.push(...paths);
    } },
  );
  const week = await service.scan({ retentionDays: 7 });
  const byName = Object.fromEntries(week.entries.map(entry => [entry.name, entry]));
  assert.ok(byName.Cache.bytes >= 5);
  assert.ok(byName.DawnGraphiteCache.bytes > 0);
  assert.ok(byName.PartitionsCache.bytes > 0);
  assert.ok(byName.AgentBrowserCache.bytes > 0);
  assert.ok(byName.OrphanAgentData.bytes > 0);
  assert.ok(byName.AgentTaskStepLogs.bytes > 0);
  assert.ok(byName.AgentVerboseTranscripts.bytes > 0);
  assert.equal(byName.AgentSubagentDatabases.bytes, 'OLD-SUBAGENT'.length);
  assert.equal(byName.AgentSubagentDatabases.defaultSelected, false);
  assert.equal(byName.Cache.defaultSelected, true);
  const protectedById = Object.fromEntries(week.protectedEntries.map(entry => [entry.id, entry]));
  for (const id of ['state.vscdb', 'cookies', 'session-db', 'oauth', 'omnibox-state']) {
    assert.equal(protectedById[id].protected, true);
    assert.ok(protectedById[id].bytes > 0, id);
  }
  assert.equal(protectedById['state.vscdb'].bytes, 5);
  assert.equal(protectedById.cookies.bytes, 6);
  assert.equal(protectedById.oauth.bytes, 5);
  assert.equal(protectedById['omnibox-state'].bytes, 6);
  assert.equal(week.composition.releasableCacheBytes, week.entries.filter(entry => entry.category === 'safe').reduce((sum, entry) => sum + entry.bytes, 0));
  assert.equal(week.releasableBytes, week.composition.releasableCacheBytes + week.composition.slimmableLogBytes);
  const all = await service.scan({ retentionDays: 0 });
  const youngBytes = all.entries.find(entry => entry.name === 'AgentSubagentDatabases').bytes;
  assert.equal(youngBytes, 'OLD-SUBAGENT'.length + 'YOUNG-DB'.length);
  const preview = await service.clean({ categories: ['runtime_cache', 'history_logs'], retentionDays: 7, dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.snapshotId, null);
  assert.equal(preview.archivedDatabases.length, 0);
  assert.equal(archived.length, 0);
  assert.equal(await readFile(join(profile, 'Cache', 'page.bin'), 'utf8'), 'cache');
  const cleaned = await service.clean({ categories: ['runtime_cache', 'history_logs'], retentionDays: 7 });
  assert.equal(cleaned.dryRun, false);
  assert.match(cleaned.snapshotId, /^OmniBox-cleanup-\d+$/);
  assert.ok(cleaned.freedBytes > 0);
  assert.deepEqual(archived, [oldDb]);
  await assert.rejects(readFile(oldDb, 'utf8'));
  await assert.rejects(readFile(join(profile, 'Cache', 'page.bin'), 'utf8'));
  await assert.rejects(readFile(join(agent, 'brain', MAIN, '.system_generated', 'tasks', 'step.json'), 'utf8'));
  assert.equal(await readFile(youngDb, 'utf8'), 'YOUNG-DB');
  assert.equal(await readFile(hotDb, 'utf8'), 'HOT');
  assert.equal(await readFile(mainDb, 'utf8'), 'MAIN-SESSION');
  assert.equal(await readFile(join(profile, 'User', 'globalStorage', 'state.vscdb'), 'utf8'), 'STATE');
  assert.equal(await readFile(join(profile, 'Cookies'), 'utf8'), 'COOKIE');
  assert.equal(await readFile(join(profile, 'auth.json'), 'utf8'), 'TOKEN');
  assert.equal(await readFile(join(state, 'omnibox.sqlite'), 'utf8'), 'LEDGER');
  const summaryStat = await lstat(join(agent, 'conversation_summaries.db'));
  assert.equal(summaryStat.isFile(), true);
  const manifest = JSON.parse(await readFile(join(state, 'maintenance-trash', cleaned.snapshotId, 'restore-manifest.json'), 'utf8'));
  const movedOld = manifest.moved.find(row => row.from === oldDb);
  assert.equal(movedOld.category, 'AgentSubagentDatabases');
  assert.equal(movedOld.bytes, 'OLD-SUBAGENT'.length);
  assert.equal(typeof movedOld.mtimeMs, 'number');
  assert.match(movedOld.inode, /^\d+:\d+$/);
  assert.match(movedOld.digest, /^[a-f0-9]{64}$/);
  assert.ok(movedOld.to.includes(`${cleaned.snapshotId}`));
});

test('symlink escape, nested protected names and a good cache are refused together', async (t) => {
  const root = await tempRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const state = join(root, 'state');
  await mkdir(join(profile, 'Cache'), { recursive: true });
  await mkdir(join(profile, 'DawnCache'), { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(join(profile, 'Cache', 'page.bin'), 'cache');
  await writeFile(join(profile, 'Cache', 'state.vscdb'), 'nested');
  await writeFile(join(profile, 'DawnCache', 'ok.bin'), 'keep');
  const secret = join(root, 'secret.txt');
  await writeFile(secret, 'secret');
  await symlink(secret, join(profile, 'GPUCache'));
  const service = new MaintenanceService({ stateDir: state, hosts: [{ id: 'antigravity', profileDir: profile }] });
  const scan = await service.scan();
  assert.equal(scan.entries.find(entry => entry.name === 'GPUCache').clearable, false);
  assert.equal(scan.entries.find(entry => entry.name === 'Cache').clearable, false);
  await assert.rejects(service.clean({ categories: ['runtime_cache'] }), /符号链接|受保护/);
  assert.equal(await readFile(secret, 'utf8'), 'secret');
  assert.equal(await readFile(join(profile, 'Cache', 'page.bin'), 'utf8'), 'cache');
  assert.equal(await readFile(join(profile, 'Cache', 'state.vscdb'), 'utf8'), 'nested');
  assert.equal(await readFile(join(profile, 'DawnCache', 'ok.bin'), 'utf8'), 'keep');
  const link = await lstat(join(profile, 'GPUCache'));
  assert.equal(link.isSymbolicLink(), true);
});

test('clean moves into a restorable snapshot, undo restores, and bad copies are refused', async (t) => {
  const fx = await cacheFixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  const dry = await fx.service.clean({ categories: ['Cache'], dryRun: true });
  assert.equal(dry.snapshotId, null);
  assert.equal(dry.freedBytes, 5);
  assert.equal(await readFile(fx.file, 'utf8'), 'hello');
  const cleaned = await fx.service.clean({ categories: ['Cache'] });
  assert.equal(cleaned.freedBytes, 5);
  assert.match(cleaned.snapshotId, /^OmniBox-cleanup-\d+$/);
  await assert.rejects(readFile(fx.file));
  const manifestPath = join(fx.state, 'maintenance-trash', cleaned.snapshotId, 'restore-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(manifest.schema, 1);
  assert.equal(manifest.moved[0].from, join(fx.profile, 'Cache'));
  assert.equal(manifest.moved[0].bytes, 5);
  assert.match(manifest.moved[0].inode, /^\d+:\d+$/);
  assert.match(manifest.moved[0].digest, /^[a-f0-9]{64}$/);
  assert.equal(manifest.moved[0].category, 'Cache');
  assert.equal(manifest.transaction.phase, 'committed');
  const restored = await fx.service.undo(cleaned.snapshotId);
  assert.equal(restored.restored, 1);
  assert.equal(await readFile(fx.file, 'utf8'), 'hello');
  const listed = await fx.service.listSnapshots();
  assert.equal(listed.find(item => item.id === cleaned.snapshotId).restorable, false);
  const again = await fx.service.clean({ categories: ['Cache'] });
  await mkdir(join(fx.profile, 'Cache'), { recursive: true });
  await writeFile(fx.file, 'newer');
  await assert.rejects(fx.service.undo(again.snapshotId), /占用/);
  assert.equal(await readFile(fx.file, 'utf8'), 'newer');
  await rm(join(fx.profile, 'Cache'), { recursive: true, force: true });
  const trashed = JSON.parse(await readFile(join(fx.state, 'maintenance-trash', again.snapshotId, 'restore-manifest.json'), 'utf8')).moved[0].to;
  await writeFile(join(trashed, 'a.txt'), 'tampered');
  await assert.rejects(fx.service.undo(again.snapshotId), /指纹/);
  await assert.rejects(readFile(fx.file));
});

test('purge requires confirmation and does not follow a symlink out of the snapshot', async (t) => {
  const fx = await cacheFixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  const secret = join(fx.root, 'secret.txt');
  await writeFile(secret, 'secret');
  const cleaned = await fx.service.clean({ categories: ['Cache'] });
  await assert.rejects(fx.service.purgeSnapshot(cleaned.snapshotId, false), /再次确认/);
  const snapshot = join(fx.state, 'maintenance-trash', cleaned.snapshotId);
  assert.equal((await lstat(snapshot)).isDirectory(), true);
  await symlink(secret, join(snapshot, 'link'));
  await fx.service.purgeSnapshot(cleaned.snapshotId, true);
  assert.equal(await readFile(secret, 'utf8'), 'secret');
  await assert.rejects(lstat(snapshot));
});

test('snapshot list keeps the newest eight and older ones remain undoable', async (t) => {
  const fx = await cacheFixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  const ids = [];
  for (let index = 0; index < 9; index += 1) {
    await mkdir(join(fx.profile, 'Cache'), { recursive: true });
    await writeFile(fx.file, `v${index}`);
    ids.push((await fx.service.clean({ categories: ['Cache'] })).snapshotId);
  }
  const listed = await fx.service.listSnapshots();
  assert.equal(listed.length, 8);
  assert.equal(listed[0].id, ids[8]);
  assert.equal(listed.some(item => item.id === ids[0]), false);
  await fx.service.undo(ids[8]);
  assert.equal(await readFile(fx.file, 'utf8'), 'v8');
});

test('subagent cleanup stops when the billing archive hook is missing or fails', async (t) => {
  const root = await tempRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = join(root, 'agent');
  const state = join(root, 'state');
  await mkdir(state, { recursive: true });
  await writeIndex(agent, [[MAIN, '', 'CASCADE_RUN_STATUS_IDLE'], [OLD, MAIN, 'CASCADE_RUN_STATUS_IDLE']]);
  const oldDb = join(agent, 'conversations', `${OLD}.db`);
  await writeFile(join(agent, 'conversations', `${MAIN}.db`), 'MAIN-SESSION');
  await writeFile(oldDb, 'OLD-SUBAGENT');
  await utimes(oldDb, daysAgo(10), daysAgo(10));
  const roots = { stateDir: state, hosts: [{ id: 'antigravity', agentDir: agent }] };
  const missing = new MaintenanceService(roots);
  await assert.rejects(missing.clean({ categories: ['AgentSubagentDatabases'], retentionDays: 7 }), /缺少账单预归档/);
  assert.equal(await readFile(oldDb, 'utf8'), 'OLD-SUBAGENT');
  const failing = new MaintenanceService(roots, { archiveDatabases: async () => { throw new Error('disk'); } });
  await assert.rejects(failing.clean({ categories: ['history_logs'], retentionDays: 7 }), /账单预归档失败/);
  assert.equal(await readFile(oldDb, 'utf8'), 'OLD-SUBAGENT');
  assert.equal(await readFile(join(agent, 'conversations', `${MAIN}.db`), 'utf8'), 'MAIN-SESSION');
});

test('reconcileMoves rolls a prepared cleanup back to the original path', async (t) => {
  const root = await tempRoot();
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, 'Cache');
  await mkdir(origin, { recursive: true });
  await writeFile(join(origin, 'a.txt'), 'data');
  const identity = await pathIdentity(origin);
  const fp = await fingerprint(origin);
  const snapshot = join(root, 'maintenance-trash', 'OmniBox-cleanup-1');
  await mkdir(snapshot, { recursive: true });
  const dest = join(snapshot, 'Cache');
  const { rename } = await import('node:fs/promises');
  await rename(origin, dest);
  const move = {
    from: origin, to: dest, bytes: fp.size, size: fp.size, mtimeMs: fp.mtimeMs, inode: identity,
    digest: fp.digest, category: 'Cache', entryName: 'Cache', identity, files: fp.files,
  };
  const manifest = {
    schema: 1, snapshotId: 'OmniBox-cleanup-1', at: new Date().toISOString(), categories: ['Cache'],
    totalBytes: fp.size, fileCount: fp.files, moved: [move],
    transaction: { phase: 'prepared', purpose: 'clear', moves: [move] },
  };
  const manifestPath = join(snapshot, 'restore-manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  await reconcileMoves(manifestPath, manifest, async () => {});
  assert.equal(await readFile(join(origin, 'a.txt'), 'utf8'), 'data');
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).transaction.phase, 'rolled-back');
});

test('maintenance routes require the loopback token and stay inside the sandbox', async (t) => {
  assert.ok(process.execArgv.includes('--test') || process.argv.includes('--test') || process.env.OMNIBOX_MAINTENANCE_SANDBOX === '1');
  const db = new StorageEngine(':memory:');
  const token = 'ab'.repeat(32);
  const server = new LoopbackServer(db, { accessToken: token });
  t.after(async () => {
    useMaintenanceEngine(undefined);
    await server.close();
    db.close();
  });
  const { port } = await server.start();
  const headers = { 'x-omnibox-access': token, 'content-type': 'application/json' };
  const call = (path, method = 'GET', body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/v1/maintenance/scan`)).status, 401);
  const blocked = await call('/api/v1/maintenance/scan');
  assert.equal(blocked.status, 400);
  assert.match((await blocked.json()).error, /隔离/);
  const fx = await cacheFixture();
  t.after(() => rm(fx.root, { recursive: true, force: true }));
  useMaintenanceEngine(fx.service);
  assert.equal((await call('/api/v1/maintenance/clean')).status, 405);
  const scan = await (await call('/api/v1/maintenance/scan?retentionDays=7')).json();
  assert.equal(scan.entries.find(entry => entry.name === 'Cache').bytes, 5);
  const dry = await (await call('/api/v1/maintenance/clean', 'POST', { categories: ['Cache'], dryRun: true })).json();
  assert.equal(dry.dryRun, true);
  assert.equal(await readFile(fx.file, 'utf8'), 'hello');
  const cleaned = await (await call('/api/v1/maintenance/clean', 'POST', { categories: ['Cache'], retentionDays: 7 })).json();
  assert.equal(cleaned.freedBytes, 5);
  const undone = await (await call('/api/v1/maintenance/undo', 'POST', { snapshotId: cleaned.snapshotId })).json();
  assert.equal(undone.restored, 1);
  assert.equal(await readFile(fx.file, 'utf8'), 'hello');
  const second = await (await call('/api/v1/maintenance/clean', 'POST', { categories: ['runtime_cache'] })).json();
  const refused = await call('/api/v1/maintenance/purge', 'POST', { snapshotId: second.snapshotId, confirmed: false });
  assert.equal(refused.status, 400);
  assert.equal((await lstat(join(fx.state, 'maintenance-trash', second.snapshotId))).isDirectory(), true);
  const deleted = await call(`/api/v1/maintenance/snapshots/${second.snapshotId}?confirmed=1`, 'DELETE');
  assert.equal(deleted.status, 200);
  await assert.rejects(lstat(join(fx.state, 'maintenance-trash', second.snapshotId)));
});
