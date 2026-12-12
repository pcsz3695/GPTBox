import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  MaintenanceError, MAX_RESTORABLE_SNAPSHOTS, SNAPSHOT_ID_REGEX, assertContained, assertSafeChain, isStrictSubpath,
} from './maintenance-catalog.ts';

const MAX_FULL_HASH_BYTES = 4 * 1024 * 1024;
const SAMPLE_CHUNK_BYTES = 64 * 1024;
const MANIFEST_NAME = 'restore-manifest.json';

export interface MoveRecord {
  from: string;
  to: string;
  bytes: number;
  mtimeMs: number;
  inode: string;
  digest: string;
  category: string;
  entryName: string;
  identity: string;
  destIdentity?: string;
  size?: number;
  files?: number;
}

export interface RestoreManifest {
  schema: 1;
  snapshotId: string;
  at: string;
  categories: string[];
  totalBytes: number;
  fileCount: number;
  moved: MoveRecord[];
  restoredAt?: string;
  restoreResults?: Array<{ from: string; to: string; ok: boolean }>;
  transaction?: {
    phase: 'prepared' | 'committed' | 'rolled-back' | 'recovery-required';
    purpose: 'clear' | 'restore';
    moves: MoveRecord[];
  };
}

export interface TrashItem {
  from: string;
  category: string;
  entryName: string;
}

export interface SnapshotSummary {
  id: string;
  at: string;
  totalBytes: number;
  fileCount: number;
  categories: string[];
  restorable: boolean;
  restoredAt?: string;
}

export type MoveGuard = (move: MoveRecord) => Promise<void>;

function codeOf(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  const handle = await open(tmp, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, path);
}

async function hashFile(filePath: string, size: number): Promise<string> {
  const hash = createHash('sha256');
  hash.update(`file:${size}:`);
  if (size === 0) return hash.digest('hex');
  if (size <= MAX_FULL_HASH_BYTES) {
    hash.update(await readFile(filePath));
    return hash.digest('hex');
  }
  const handle = await open(filePath, 'r');
  try {
    for (const offset of [0, Math.max(0, Math.floor((size - SAMPLE_CHUNK_BYTES) / 2)), Math.max(0, size - SAMPLE_CHUNK_BYTES)]) {
      const buffer = Buffer.allocUnsafe(SAMPLE_CHUNK_BYTES);
      const read = await handle.read(buffer, 0, SAMPLE_CHUNK_BYTES, offset);
      hash.update(buffer.subarray(0, read.bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest('hex');
}

export async function fingerprint(targetPath: string): Promise<{ size: number; digest: string; mtimeMs: number; files: number }> {
  const rootStat = await lstat(targetPath);
  if (rootStat.isSymbolicLink()) throw new MaintenanceError('拒绝符号链接越界');
  if (rootStat.isFile()) {
    return { size: rootStat.size, digest: await hashFile(targetPath, rootStat.size), mtimeMs: rootStat.mtimeMs, files: 1 };
  }
  if (!rootStat.isDirectory()) throw new MaintenanceError('无法清理的特殊文件');
  let totalBytes = 0;
  let files = 0;
  let count = 0;
  const entries: string[] = [];
  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      if (++count > 100_000) throw new MaintenanceError('目录过大，已停止扫描');
      const full = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const stat = await lstat(full);
      if (stat.isSymbolicLink()) throw new MaintenanceError('拒绝符号链接越界');
      if (stat.isDirectory()) {
        entries.push(`d:${rel}`);
        await walk(full, rel);
      } else if (stat.isFile()) {
        totalBytes += stat.size;
        files += 1;
        const content = totalBytes <= MAX_FULL_HASH_BYTES ? `:${await hashFile(full, stat.size)}` : '';
        entries.push(`f:${rel}:${stat.size}${content}`);
      } else {
        throw new MaintenanceError('无法清理的特殊文件');
      }
    }
  };
  await walk(targetPath, '');
  const hash = createHash('sha256');
  hash.update(`dir:${totalBytes}:${entries.length}:`);
  for (const line of entries) hash.update(line).update('\n');
  return { size: totalBytes, digest: hash.digest('hex'), mtimeMs: rootStat.mtimeMs, files };
}

export async function pathIdentity(targetPath: string): Promise<string | null> {
  try {
    const stat = await lstat(targetPath);
    if (stat.isSymbolicLink()) throw new MaintenanceError('拒绝符号链接越界');
    return `${stat.dev}:${stat.ino}`;
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return null;
    throw error;
  }
}

export async function readMaintenanceManifest(path: string): Promise<RestoreManifest> {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new MaintenanceError('回收清单无效');
  let manifest: RestoreManifest;
  try {
    manifest = JSON.parse(await readFile(path, 'utf8')) as RestoreManifest;
  } catch {
    throw new MaintenanceError('回收清单无效');
  }
  if (!manifest || manifest.schema !== 1 || !Array.isArray(manifest.moved)) throw new MaintenanceError('回收清单无效');
  const phase = manifest.transaction?.phase;
  if (manifest.transaction && !['prepared', 'committed', 'rolled-back', 'recovery-required'].includes(phase ?? '')) {
    throw new MaintenanceError('回收清单无效');
  }
  for (const move of manifest.moved) {
    if (typeof move.from !== 'string' || typeof move.to !== 'string' || typeof move.digest !== 'string') {
      throw new MaintenanceError('回收清单无效');
    }
  }
  return manifest;
}

/** Finish or roll back a snapshot whose process died after the write-ahead manifest. */
export async function reconcileMoves(manifestPath: string, manifest: RestoreManifest, guard: MoveGuard): Promise<void> {
  const transaction = manifest.transaction;
  if (!transaction || transaction.phase === 'committed' || transaction.phase === 'rolled-back') return;
  let complete = true;
  for (const move of [...transaction.moves].reverse()) {
    try {
      await guard(move);
      const [from, to] = await Promise.all([pathIdentity(move.from), pathIdentity(move.to)]);
      if (from && from === move.identity) continue;
      if (from && !to && move.digest) {
        const fromFp = await fingerprint(move.from);
        if (fromFp.size === (move.size ?? move.bytes) && fromFp.digest === move.digest) {
          move.identity = from;
          move.inode = from;
          continue;
        }
      }
      let matchesDest = Boolean(to && (to === move.identity || (move.destIdentity && to === move.destIdentity)));
      if (!matchesDest && !from && to && !move.destIdentity && move.digest) {
        const toFp = await fingerprint(move.to);
        if (toFp.size === (move.size ?? move.bytes) && toFp.digest === move.digest) {
          move.destIdentity = to;
          matchesDest = true;
        }
      }
      if (from || !matchesDest) {
        complete = false;
        continue;
      }
      await mkdir(dirname(move.from), { recursive: true, mode: 0o700 });
      await rename(move.to, move.from);
      const restored = await pathIdentity(move.from);
      if (restored) {
        move.identity = restored;
        move.inode = restored;
      }
    } catch {
      complete = false;
    }
  }
  transaction.phase = complete ? 'rolled-back' : 'recovery-required';
  await atomicJson(manifestPath, manifest);
  if (!complete) throw new MaintenanceError('回收事务未能安全对账');
}

export async function executeMoves(
  manifestPath: string,
  manifest: RestoreManifest,
  moves: MoveRecord[],
  guard: MoveGuard,
  committedPatch: Partial<RestoreManifest> = {},
): Promise<void> {
  for (const move of moves) {
    await guard(move);
    const source = await pathIdentity(move.from);
    const dest = await pathIdentity(move.to);
    if (!source || dest) throw new MaintenanceError('路径在执行前已变化');
    const fp = await fingerprint(move.from);
    move.identity = source;
    move.inode = source;
    move.size = fp.size;
    move.bytes = fp.size;
    move.digest = fp.digest;
    move.mtimeMs = fp.mtimeMs;
    move.files = fp.files;
  }
  manifest.moved = moves;
  manifest.totalBytes = moves.reduce((sum, move) => sum + move.bytes, 0);
  manifest.fileCount = moves.reduce((sum, move) => sum + (move.files ?? 1), 0);
  manifest.transaction = { phase: 'prepared', purpose: committedPatch.restoredAt ? 'restore' : 'clear', moves };
  await atomicJson(manifestPath, manifest);
  try {
    for (const move of moves) {
      await guard(move);
      if (await pathIdentity(move.from) !== move.identity || await pathIdentity(move.to) !== null) {
        throw new MaintenanceError('路径在移动中已变化');
      }
      await mkdir(dirname(move.to), { recursive: true, mode: 0o700 });
      await rename(move.from, move.to);
      const destIdentity = await pathIdentity(move.to);
      if (destIdentity && destIdentity !== move.identity) move.destIdentity = destIdentity;
    }
    Object.assign(manifest, committedPatch, {
      transaction: { ...manifest.transaction, phase: 'committed' as const },
    });
    await atomicJson(manifestPath, manifest);
  } catch (error) {
    try {
      await reconcileMoves(manifestPath, manifest, guard);
    } catch {
      throw new MaintenanceError('回收事务未能安全对账');
    }
    throw error;
  }
}

async function removeTreeNoFollow(target: string): Promise<void> {
  const stat = await lstat(target);
  if (stat.isSymbolicLink()) {
    await unlink(target);
    return;
  }
  if (stat.isDirectory()) {
    for (const name of await readdir(target)) await removeTreeNoFollow(join(target, name));
    await rmdir(target);
    return;
  }
  await unlink(target);
}

export class MaintenanceJournal {
  private readonly stateDir: string;
  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  get trashRoot(): string {
    return join(resolve(this.stateDir), 'maintenance-trash');
  }

  private snapshotDir(snapshotId: string): string {
    if (!SNAPSHOT_ID_REGEX.test(snapshotId)) throw new MaintenanceError('回收快照无效');
    const dir = resolve(this.trashRoot, snapshotId);
    if (!isStrictSubpath(this.trashRoot, dir)) throw new MaintenanceError('禁止父目录逃逸');
    return dir;
  }

  private async ensureTrash(): Promise<void> {
    const state = resolve(this.stateDir);
    await mkdir(state, { recursive: true, mode: 0o700 });
    const stateStat = await lstat(state);
    if (stateStat.isSymbolicLink() || !stateStat.isDirectory()) throw new MaintenanceError('状态目录无效');
    await mkdir(this.trashRoot, { recursive: true, mode: 0o700 });
    const trashStat = await lstat(this.trashRoot);
    if (trashStat.isSymbolicLink() || !trashStat.isDirectory()) throw new MaintenanceError('回收目录无效');
  }

  private async allocate(): Promise<{ id: string; dir: string }> {
    await this.ensureTrash();
    let stamp = Date.now();
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const id = `OmniBox-cleanup-${stamp}`;
      const dir = this.snapshotDir(id);
      try {
        await mkdir(dir, { mode: 0o700 });
        return { id, dir };
      } catch (error) {
        if (codeOf(error) === 'EEXIST') {
          stamp += 1;
          continue;
        }
        throw error;
      }
    }
    throw new MaintenanceError('无法分配回收快照');
  }

  async reconcileAll(guardFor: (snapshotDir: string) => MoveGuard): Promise<void> {
    let names: string[] = [];
    try {
      names = await readdir(this.trashRoot);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return;
      throw error;
    }
    for (const name of names) {
      if (!SNAPSHOT_ID_REGEX.test(name)) continue;
      const dir = this.snapshotDir(name);
      const stat = await lstat(dir).catch(() => null);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      const manifestPath = join(dir, MANIFEST_NAME);
      try {
        const manifest = await readMaintenanceManifest(manifestPath);
        await reconcileMoves(manifestPath, manifest, guardFor(dir));
      } catch {
        // Leave a prepared plan in place so a later undo can retry.
      }
    }
  }

  async listSnapshots(): Promise<SnapshotSummary[]> {
    let names: string[] = [];
    try {
      names = await readdir(this.trashRoot);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return [];
      throw error;
    }
    const discovered = names.flatMap(name => {
      const match = SNAPSHOT_ID_REGEX.exec(name);
      return match ? [{ id: name, stamp: Number(name.slice('OmniBox-cleanup-'.length)) || 0 }] : [];
    }).sort((a, b) => b.stamp - a.stamp || b.id.localeCompare(a.id));
    const snapshots: SnapshotSummary[] = [];
    for (const { id } of discovered) {
      if (snapshots.length >= MAX_RESTORABLE_SNAPSHOTS) break;
      const dir = this.snapshotDir(id);
      try {
        const stat = await lstat(dir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
        const manifest = await readMaintenanceManifest(join(dir, MANIFEST_NAME));
        const phase = manifest.transaction?.phase;
        const rolledBackClear = phase === 'rolled-back' && manifest.transaction?.purpose !== 'restore';
        const pending = phase === 'prepared' || phase === 'recovery-required';
        let present = 0;
        if (!manifest.restoredAt && !rolledBackClear) {
          for (const move of manifest.moved) {
            const target = await lstat(move.to).catch(() => null);
            if (target && !target.isSymbolicLink() && (target.isDirectory() || target.isFile())) present += 1;
          }
        }
        const restorable = !manifest.restoredAt && !rolledBackClear && !pending && present > 0 && present === manifest.moved.length;
        snapshots.push({
          id,
          at: manifest.at,
          totalBytes: manifest.totalBytes,
          fileCount: manifest.fileCount,
          categories: manifest.categories,
          restorable,
          ...(manifest.restoredAt ? { restoredAt: manifest.restoredAt } : {}),
        });
      } catch {
        // Skip unreadable snapshots instead of deleting them.
      }
    }
    return snapshots;
  }

  async moveToTrash(items: TrashItem[], guardFor: (snapshotDir: string) => MoveGuard): Promise<{ snapshotId: string; freedBytes: number; moved: number }> {
    if (items.length === 0) return { snapshotId: '', freedBytes: 0, moved: 0 };
    const { id, dir } = await this.allocate();
    const grouped = new Map<string, TrashItem[]>();
    for (const item of items) {
      if (!item.entryName || item.entryName.includes('/') || item.entryName.includes('\\') || item.entryName === '..') {
        throw new MaintenanceError('清理项无效');
      }
      const list = grouped.get(item.entryName) ?? [];
      list.push(item);
      grouped.set(item.entryName, list);
    }
    const moves: MoveRecord[] = [];
    let sequence = 0;
    for (const [entryName, list] of grouped) {
      for (const item of list) {
        const to = list.length === 1
          ? join(dir, entryName)
          : join(dir, 'items', entryName, `${++sequence}-${basename(item.from)}`);
        assertContained(dir, to);
        moves.push({
          from: item.from, to, bytes: 0, mtimeMs: 0, inode: '', digest: '', category: item.category,
          entryName, identity: '',
        });
      }
    }
    const manifest: RestoreManifest = {
      schema: 1,
      snapshotId: id,
      at: new Date().toISOString(),
      categories: [...new Set(items.map(item => item.category))],
      totalBytes: 0,
      fileCount: 0,
      moved: moves,
    };
    const guard = guardFor(dir);
    for (const move of moves) await guard(move);
    await executeMoves(join(dir, MANIFEST_NAME), manifest, moves, guard);
    return { snapshotId: id, freedBytes: manifest.totalBytes, moved: moves.length };
  }

  async undo(snapshotId: string, guardFor: (snapshotDir: string) => MoveGuard): Promise<{ restored: number }> {
    const dir = this.snapshotDir(snapshotId);
    const manifestPath = join(dir, MANIFEST_NAME);
    const manifest = await readMaintenanceManifest(manifestPath);
    const guard = guardFor(dir);
    if (manifest.transaction && ['prepared', 'recovery-required'].includes(manifest.transaction.phase)) {
      await reconcileMoves(manifestPath, manifest, guard);
    }
    const fresh = await readMaintenanceManifest(manifestPath);
    if (fresh.restoredAt) throw new MaintenanceError('该快照已还原');
    if (fresh.transaction?.phase === 'rolled-back' && fresh.transaction.purpose !== 'restore') {
      throw new MaintenanceError('该快照已回滚');
    }
    for (const move of fresh.moved) {
      await guard(move);
      if (await pathIdentity(move.from) !== null) throw new MaintenanceError('目标已被占用，已停止还原');
      const current = await pathIdentity(move.to);
      if (!current) throw new MaintenanceError('回收副本已缺失，已停止还原');
      const fp = await fingerprint(move.to);
      if (fp.digest !== move.digest || fp.size !== (move.size ?? move.bytes)) {
        throw new MaintenanceError('回收副本指纹不符，已停止还原');
      }
    }
    const reverse: MoveRecord[] = fresh.moved.map(move => ({
      ...move,
      from: move.to,
      to: move.from,
      identity: '',
      destIdentity: undefined,
    }));
    const restoredAt = new Date().toISOString();
    await executeMoves(manifestPath, fresh, reverse, guard, {
      restoredAt,
      restoreResults: reverse.map(move => ({ from: move.from, to: move.to, ok: true })),
    });
    return { restored: reverse.length };
  }

  async purgeSnapshot(snapshotId: string, confirmed: boolean): Promise<void> {
    if (confirmed !== true) throw new MaintenanceError('彻底删除回收快照需要再次确认');
    await this.ensureTrash();
    const dir = this.snapshotDir(snapshotId);
    try {
      await assertSafeChain(this.trashRoot, dir, false);
    } catch (error) {
      if (error instanceof MaintenanceError) throw error;
      if (codeOf(error) === 'ENOENT') throw new MaintenanceError('回收快照无效');
      throw error;
    }
    const stat = await lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new MaintenanceError('回收快照无效');
    await removeTreeNoFollow(dir);
  }
}
