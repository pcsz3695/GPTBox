import { DatabaseSync } from 'node:sqlite';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type {
  MaintenanceCleanResult, MaintenanceProtectedEntry, MaintenanceScanEntry, MaintenanceScanResult, MaintenanceSnapshotInfo,
  MaintenanceUndoResult,
} from '../../shared/src/index.ts';
import {
  ALL_SAFE_CACHE_NAMES, BROWSER_PROFILE_SAFE_SUBDIRS, BROWSER_TOP_SAFE_SUBDIRS, CACHE_NAMES, EXTENDED_CACHE_NAMES,
  HISTORY_SLIMMING_NAMES, MaintenanceError, PARTITION_SAFE_SUBDIRS, PROTECTED_CORE_ITEMS,
  STATEFUL_CACHE_NAMES, UUID_REGEX, assertCleanupTree, assertContained, assertSafeChain, expandCleanupSelection,
  getCacheMetadata, isStrictSubpath, normalizeRetentionDays,
} from './maintenance-catalog.ts';
import { MaintenanceJournal, pathIdentity, type MoveGuard, type MoveRecord, type TrashItem } from './maintenance-journal.ts';

const QUIET_MS = 60_000;
const DAY_MS = 86_400_000;
const SAFE_STATUS = new Set([
  '', 'idle', 'done',
  'CASCADE_RUN_STATUS_IDLE', 'CASCADE_RUN_STATUS_DONE', 'CASCADE_RUN_STATUS_COMPLETED', 'CASCADE_RUN_STATUS_CLEARED',
  'CASCADE_RUN_STATUS_ERROR', 'CASCADE_RUN_STATUS_CANCELLED', 'CASCADE_RUN_STATUS_CANCELED', 'CASCADE_RUN_STATUS_KILLED',
]);
const SINGLE_CACHE_NAMES = new Set<string>([...CACHE_NAMES, ...EXTENDED_CACHE_NAMES]);
const SIDECARS = ['-journal', '-wal', '-shm'];

export interface MaintenanceHost {
  id: 'antigravity' | 'codex' | 'cursor';
  profileDir?: string;
  agentDir?: string;
  roots?: string[];
}

export interface MaintenanceRoots {
  stateDir: string;
  hosts: MaintenanceHost[];
}

export interface MaintenanceOptions {
  /** Archive usage before cleanup. Codex passes [] because session databases are never removed. */
  archiveDatabases?: (paths: string[]) => Promise<void>;
  now?: () => number;
}

interface PlannedTarget {
  path: string;
  isUsageDb?: boolean;
}

interface InspectedEntry extends MaintenanceScanEntry {
  subTargets: PlannedTarget[];
}

interface ConversationIndex {
  summaryMap: Map<string, { parentId: string; status: string }>;
  runningTreeIds: Set<string>;
  archivedTreeIds: Set<string>;
}

interface FoundTargets {
  single: Map<string, string[]>;
  partitions: string[];
  browser: string[];
  orphans: string[];
  taskSteps: string[];
  verbose: string[];
  subagents: string[];
}

function codeOf(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim();
}

async function usableDirectory(path: string | undefined): Promise<string | null> {
  if (!path) return null;
  const resolved = resolve(path);
  const stat = await lstat(resolved).catch(error => codeOf(error) === 'ENOENT' ? null : Promise.reject(error));
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
  return resolved;
}

async function bytesNoFollow(target: string, skip?: string): Promise<number> {
  const stat = await lstat(target).catch(() => null);
  if (!stat || stat.isSymbolicLink()) return 0;
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let bytes = 0;
  const stack = [resolve(target)];
  const skipped = skip ? resolve(skip) : '';
  while (stack.length) {
    const dir = stack.pop();
    if (!dir) break;
    const names = await readdir(dir).catch(() => []);
    for (const name of names) {
      const child = join(dir, name);
      if (skipped && resolve(child) === skipped) continue;
      const childStat = await lstat(child).catch(() => null);
      if (!childStat || childStat.isSymbolicLink()) continue;
      if (childStat.isDirectory()) stack.push(child);
      else if (childStat.isFile()) bytes += childStat.size;
    }
  }
  return bytes;
}

async function filePlusSidecars(path: string): Promise<number> {
  const stat = await lstat(path).catch(() => null);
  if (!stat || stat.isSymbolicLink()) return 0;
  if (stat.isDirectory()) return bytesNoFollow(path);
  if (!stat.isFile()) return 0;
  let bytes = stat.size;
  for (const suffix of SIDECARS) {
    const side = await lstat(path + suffix).catch(() => null);
    if (side?.isFile() && !side.isSymbolicLink()) bytes += side.size;
  }
  return bytes;
}

async function loadConversationIndex(agentDir: string): Promise<ConversationIndex | null> {
  const dbPath = join(agentDir, 'conversation_summaries.db');
  const stat = await lstat(dbPath).catch(() => null);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const summaryMap = new Map<string, { parentId: string; status: string }>();
    for (const row of db.prepare('SELECT conversation_id, parent_conversation_id, status FROM conversation_summaries').all() as Array<Record<string, unknown>>) {
      const id = text(row.conversation_id);
      if (id) summaryMap.set(id, { parentId: text(row.parent_conversation_id), status: text(row.status) });
    }
    const archived = new Set<string>();
    for (const row of db.prepare('SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1').all() as Array<Record<string, unknown>>) {
      const id = text(row.conversation_id);
      if (id) archived.add(id);
    }
    const ancestorsOf = (id: string) => {
      const chain = [id];
      const seen = new Set([id]);
      let parent = summaryMap.get(id)?.parentId ?? '';
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        chain.push(parent);
        parent = summaryMap.get(parent)?.parentId ?? '';
      }
      return chain;
    };
    const expand = (seeds: Iterable<string>) => {
      const ancestors = new Set<string>();
      for (const seed of seeds) for (const id of ancestorsOf(seed)) ancestors.add(id);
      const tree = new Set<string>();
      for (const id of summaryMap.keys()) {
        const chain = ancestorsOf(id);
        if (chain.some(item => ancestors.has(item))) for (const item of chain) tree.add(item);
      }
      return tree;
    };
    const runningSeeds = [...summaryMap].filter(([, info]) => !SAFE_STATUS.has(info.status)).map(([id]) => id);
    return { summaryMap, runningTreeIds: expand(runningSeeds), archivedTreeIds: expand(archived) };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export class MaintenanceService {
  private readonly journal: MaintenanceJournal;
  private readonly roots: MaintenanceRoots;
  private readonly options: MaintenanceOptions;
  private owners: string[] = [];
  private codexOwners = new Set<string>();

  constructor(roots: MaintenanceRoots, options: MaintenanceOptions = {}) {
    this.roots = roots;
    this.options = options;
    this.journal = new MaintenanceJournal(roots.stateDir);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async refreshOwners(): Promise<void> {
    const owners: string[] = [];
    this.codexOwners.clear();
    for (const host of this.roots.hosts) {
      for (const candidate of [host.profileDir, host.agentDir, ...(host.roots ?? [])]) {
        const usable = await usableDirectory(candidate);
        if (usable && !owners.includes(usable)) owners.push(usable);
        if (usable && host.id === 'codex') this.codexOwners.add(usable);
      }
    }
    this.owners = owners;
  }

  private ownerOf(candidate: string): string | undefined {
    const target = resolve(candidate);
    return this.owners.filter(root => isStrictSubpath(root, target)).sort((a, b) => b.length - a.length)[0];
  }

  private guard(snapshotDir: string): MoveGuard {
    return async (move: MoveRecord) => {
      for (const target of [move.from, move.to]) {
        if (isStrictSubpath(snapshotDir, target)) {
          await assertSafeChain(snapshotDir, target, true);
          continue;
        }
        const owner = this.ownerOf(target);
        if (!owner) throw new MaintenanceError('路径越界');
        await assertSafeChain(owner, target, true);
        assertContained(owner, target);
      }
    };
  }

  async scan(options?: { retentionDays?: unknown }): Promise<MaintenanceScanResult> {
    const retentionDays = normalizeRetentionDays(options?.retentionDays);
    await this.refreshOwners();
    await this.journal.reconcileAll(dir => this.guard(dir));
    const entries = await this.inspectEntries(retentionDays);
    const protectedEntries = await this.protectedEntries();
    const releasableCacheBytes = entries.filter(entry => entry.category === 'safe' && entry.clearable).reduce((sum, entry) => sum + entry.bytes, 0);
    const slimmableLogBytes = entries.filter(entry => entry.category === 'history' && entry.clearable).reduce((sum, entry) => sum + entry.bytes, 0);
    const protectedBytes = protectedEntries.reduce((sum, entry) => sum + entry.bytes, 0);
    const snapshots = await this.snapshots();
    return {
      ok: true,
      retentionDays,
      entries: entries.map(({ subTargets: _subTargets, ...entry }) => entry),
      protectedEntries,
      snapshots,
      composition: { releasableCacheBytes, slimmableLogBytes, protectedBytes },
      releasableBytes: releasableCacheBytes + slimmableLogBytes,
    };
  }

  async clean(options: { categories: unknown; retentionDays?: unknown; dryRun?: boolean }): Promise<MaintenanceCleanResult> {
    const names = expandCleanupSelection(options.categories);
    const retentionDays = normalizeRetentionDays(options.retentionDays);
    const dryRun = options.dryRun === true;
    await this.refreshOwners();
    const inspected = await this.inspectEntries(retentionDays);
    const selected = inspected.filter(entry => names.includes(entry.name) && entry.exists);
    for (const entry of selected) {
      if (!entry.clearable) throw new MaintenanceError(entry.reason || '清理项不安全，已中止');
    }
    const active = selected.filter(entry => entry.subTargets.length > 0);
    const archivedDatabases = [...new Set(active.flatMap(entry => entry.subTargets.filter(target => target.isUsageDb).map(target => target.path)))];
    if (dryRun) {
      return {
        ok: true, dryRun: true, freedBytes: active.reduce((sum, entry) => sum + entry.bytes, 0), snapshotId: null,
        categories: active.map(entry => entry.name), moved: 0, archivedDatabases: [],
      };
    }
    const codexCleanup = active.some(entry => entry.subTargets.some(target => this.codexOwners.has(this.ownerOf(target.path) ?? '')));
    if (archivedDatabases.length > 0 || codexCleanup) {
      if (!this.options.archiveDatabases) throw new MaintenanceError('缺少账单预归档，已中止清理');
      const before = new Map<string, string>();
      for (const path of archivedDatabases) before.set(path, `${await pathIdentity(path)}:${(await lstat(path)).size}`);
      try {
        await this.options.archiveDatabases([...archivedDatabases]);
      } catch (error) {
        if (error instanceof MaintenanceError) throw error;
        throw new MaintenanceError('账单预归档失败，已中止清理');
      }
      for (const path of archivedDatabases) {
        const after = `${await pathIdentity(path)}:${(await lstat(path)).size}`;
        if (after !== before.get(path)) throw new MaintenanceError('清理对象在归档后发生变化');
      }
    }
    const items: TrashItem[] = [];
    for (const entry of active) {
      for (const target of entry.subTargets) items.push(...await this.expandTarget(target.path, entry.name));
    }
    if (items.length === 0) {
      return { ok: true, dryRun: false, freedBytes: 0, snapshotId: null, categories: [], moved: 0, archivedDatabases: [] };
    }
    const moved = await this.journal.moveToTrash(items, dir => async move => {
      await this.guard(dir)(move);
      const owner = this.ownerOf(move.from);
      if (owner && this.codexOwners.has(owner) && ['AgentVerboseTranscripts', 'OrphanAgentData'].includes(move.category)) {
        const stat = await lstat(move.from);
        if (!stat.isFile() || !this.eligible(stat.mtimeMs, retentionDays)) throw new MaintenanceError('日志或临时文件仍在使用，已中止清理');
      }
    });
    return {
      ok: true, dryRun: false, freedBytes: moved.freedBytes, snapshotId: moved.snapshotId,
      categories: active.map(entry => entry.name), moved: moved.moved, archivedDatabases,
    };
  }

  async undo(snapshotId: string): Promise<MaintenanceUndoResult> {
    await this.refreshOwners();
    const restored = await this.journal.undo(snapshotId, dir => this.guard(dir));
    return { ok: true, snapshotId, restored: restored.restored };
  }

  async listSnapshots(): Promise<MaintenanceSnapshotInfo[]> {
    await this.refreshOwners();
    await this.journal.reconcileAll(dir => this.guard(dir));
    return this.snapshots();
  }

  async purgeSnapshot(snapshotId: string, confirmed: boolean): Promise<{ ok: true; snapshotId: string }> {
    await this.journal.purgeSnapshot(snapshotId, confirmed);
    return { ok: true, snapshotId };
  }

  private async snapshots(): Promise<MaintenanceSnapshotInfo[]> {
    return this.journal.listSnapshots();
  }

  private async expandTarget(path: string, category: string): Promise<TrashItem[]> {
    const items: TrashItem[] = [{ from: path, category, entryName: category }];
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return items;
    for (const suffix of SIDECARS) {
      const side = path + suffix;
      const sideStat = await lstat(side).catch(error => codeOf(error) === 'ENOENT' ? null : Promise.reject(error));
      if (!sideStat) continue;
      if (sideStat.isSymbolicLink() || !sideStat.isFile()) throw new MaintenanceError('拒绝符号链接越界');
      items.push({ from: side, category, entryName: category });
    }
    return items;
  }

  private async inspectEntries(retentionDays: number): Promise<InspectedEntry[]> {
    const found = await this.discover(retentionDays);
    const entries: InspectedEntry[] = [];
    for (const name of ALL_SAFE_CACHE_NAMES) {
      const targets = name === 'PartitionsCache' ? found.partitions
        : name === 'AgentBrowserCache' ? found.browser
          : name === 'OrphanAgentData' ? found.orphans
            : found.single.get(name) ?? [];
      const entry = await this.inspectPaths(name, targets.map(path => ({ path })));
      if (entry.exists) entries.push(entry);
    }
    const historyPaths: Record<(typeof HISTORY_SLIMMING_NAMES)[number], PlannedTarget[]> = {
      AgentTaskStepLogs: found.taskSteps.map(path => ({ path })),
      AgentVerboseTranscripts: found.verbose.map(path => ({ path })),
      AgentSubagentDatabases: found.subagents.map(path => ({ path, isUsageDb: true })),
    };
    for (const name of HISTORY_SLIMMING_NAMES) {
      const entry = await this.inspectPaths(name, historyPaths[name]);
      if (entry.exists) entries.push(entry);
    }
    return entries;
  }

  private async inspectPaths(name: string, targets: PlannedTarget[]): Promise<InspectedEntry> {
    const codexOnly = this.roots.hosts.every(host => host.id === 'codex');
    const meta = getCacheMetadata(name);
    const label = codexOnly && name === 'AgentVerboseTranscripts'
      ? { title: '过期运行日志', subtitle: '按保留天数筛选的 Codex / ChatGPT 运行日志' }
      : codexOnly && name === 'OrphanAgentData'
        ? { title: '过期临时文件', subtitle: '按保留天数筛选的临时文件与崩溃残留' } : undefined;
    const base = {
      name,
      title: label?.title ?? meta?.title ?? name,
      subtitle: label?.subtitle ?? meta?.subtitle ?? name,
      section: meta?.section ?? (HISTORY_SLIMMING_NAMES.includes(name as typeof HISTORY_SLIMMING_NAMES[number]) ? 'history' as const : 'runtime' as const),
      category: meta?.category ?? 'safe' as const,
      defaultSelected: meta?.defaultSelected ?? false,
    };
    let bytes = 0;
    let fileCount = 0;
    let exists = false;
    const subTargets: PlannedTarget[] = [];
    for (const target of targets) {
      const owner = this.ownerOf(target.path);
      if (!owner) {
        return { ...base, bytes: 0, fileCount: 0, clearable: false, exists: true, reason: '路径越界', subTargets: [] };
      }
      const described = await this.describe(owner, target.path);
      if (!described.exists) continue;
      exists = true;
      if (!described.clearable) {
        return { ...base, bytes: 0, fileCount: 0, clearable: false, exists: true, reason: described.reason, subTargets: [] };
      }
      bytes += described.bytes;
      fileCount += described.files;
      subTargets.push(target);
    }
    return { ...base, bytes, fileCount, clearable: true, exists, subTargets };
  }

  private async describe(owner: string, target: string): Promise<{ bytes: number; files: number; clearable: boolean; exists: boolean; reason?: string }> {
    const stat = await lstat(target).catch(error => codeOf(error) === 'ENOENT' ? null : Promise.reject(error));
    if (!stat) return { bytes: 0, files: 0, clearable: true, exists: false };
    try {
      const measured = await assertCleanupTree(owner, target);
      let bytes = measured.bytes;
      let files = measured.files;
      if (stat.isFile()) {
        for (const suffix of SIDECARS) {
          const side = await lstat(target + suffix).catch(() => null);
          if (!side) continue;
          if (side.isSymbolicLink() || !side.isFile()) throw new MaintenanceError('拒绝符号链接越界');
          bytes += side.size;
          files += 1;
        }
      }
      return { bytes, files, clearable: true, exists: true };
    } catch (error) {
      return { bytes: 0, files: 0, clearable: false, exists: true, reason: error instanceof MaintenanceError ? error.message : '无法扫描' };
    }
  }

  private async discover(retentionDays: number): Promise<FoundTargets> {
    const found: FoundTargets = {
      single: new Map(), partitions: [], browser: [], orphans: [], taskSteps: [], verbose: [], subagents: [],
    };
    for (const root of this.owners) {
      for (const name of [...CACHE_NAMES, ...EXTENDED_CACHE_NAMES]) {
        if (!SINGLE_CACHE_NAMES.has(name)) continue;
        if (this.codexOwners.has(root) && ['logs', 'Crashpad'].includes(name)) continue;
        const candidate = join(root, name);
        const stat = await lstat(candidate).catch(() => null);
        if (!stat) continue;
        const list = found.single.get(name) ?? [];
        list.push(candidate);
        found.single.set(name, list);
      }
      found.partitions.push(...await partitionCandidates(root));
      found.browser.push(...await browserCandidates(root));
      if (this.codexOwners.has(root)) {
        // Select old files, not their parent directories: a new log beside an old
        // one must survive. No conversation/session files are cleanup candidates.
        found.verbose.push(...await this.agedFiles(root, ['log', 'logs'], retentionDays));
        found.orphans.push(...await this.agedFiles(root, ['tmp', 'temp', 'crashes', 'Crashpad'], retentionDays));
        continue;
      }
      const history = await this.historyCandidates(root, retentionDays);
      found.orphans.push(...history.orphans);
      found.taskSteps.push(...history.taskSteps);
      found.verbose.push(...history.verbose);
      found.subagents.push(...history.subagents);
    }
    return found;
  }

  private eligible(mtimeMs: number, retentionDays: number): boolean {
    if (!(mtimeMs > 0)) return false;
    const now = this.now();
    const quietBefore = now - QUIET_MS;
    const cutoff = retentionDays > 0 ? now - retentionDays * DAY_MS : quietBefore;
    return mtimeMs <= cutoff && mtimeMs <= quietBefore;
  }

  private async agedFiles(root: string, names: string[], retentionDays: number): Promise<string[]> {
    const result: string[] = [];
    const stack = names.map(name => join(root, name));
    let walked = 0;
    while (stack.length) {
      const path = stack.pop()!;
      if (++walked > 100_000) throw new MaintenanceError('目录过大，已停止扫描');
      const stat = await lstat(path).catch(() => null);
      if (!stat || stat.isSymbolicLink()) continue;
      // Validate each ancestor as well: a symlink inserted during discovery
      // must not redirect traversal outside an allowed root.
      try { await assertSafeChain(root, path, false); } catch { continue; }
      if (stat.isDirectory()) {
        for (const name of await readdir(path).catch(() => [])) stack.push(join(path, name));
      } else if (stat.isFile() && this.eligible(stat.mtimeMs, retentionDays)) result.push(path);
    }
    return result;
  }

  private async historyCandidates(agentDir: string, retentionDays: number): Promise<Pick<FoundTargets, 'orphans' | 'taskSteps' | 'verbose' | 'subagents'>> {
    const empty = { orphans: [] as string[], taskSteps: [] as string[], verbose: [] as string[], subagents: [] as string[] };
    const crashes = join(agentDir, 'crashes');
    const crashStat = await lstat(crashes).catch(() => null);
    if (crashStat?.isDirectory() && !crashStat.isSymbolicLink()) {
      for (const name of await readdir(crashes).catch(() => [])) empty.orphans.push(join(crashes, name));
    }
    const media = join(agentDir, 'brain', 'tempmediaStorage');
    const mediaStat = await lstat(media).catch(() => null);
    if (mediaStat?.isDirectory() && !mediaStat.isSymbolicLink()) {
      for (const name of await readdir(media).catch(() => [])) empty.orphans.push(join(media, name));
    }
    const index = await loadConversationIndex(agentDir);
    if (!index) return empty;
    const conversations = join(agentDir, 'conversations');
    const brain = join(agentDir, 'brain');
    for (const id of await readdir(brain).catch(() => [])) {
      if (!UUID_REGEX.test(id) || !index.summaryMap.has(id) || index.runningTreeIds.has(id) || index.archivedTreeIds.has(id)) continue;
      const brainDir = join(brain, id);
      const brainStat = await lstat(brainDir).catch(() => null);
      if (!brainStat?.isDirectory() || brainStat.isSymbolicLink()) continue;
      const dbPath = join(conversations, `${id}.db`);
      const dbStat = await lstat(dbPath).catch(() => null);
      const walStat = await lstat(`${dbPath}-wal`).catch(() => null);
      const anchor = Math.max(dbStat?.mtimeMs ?? 0, walStat?.mtimeMs ?? 0);
      if (!this.eligible(anchor, retentionDays)) continue;
      for (const relativePath of [join('.system_generated', 'tasks'), join('.system_generated', 'steps'), 'scratch']) {
        const candidate = join(brainDir, relativePath);
        const stat = await lstat(candidate).catch(() => null);
        if (stat && !stat.isSymbolicLink()) empty.taskSteps.push(candidate);
      }
      for (const relativePath of [join('.system_generated', 'logs', 'chunks'), join('.system_generated', 'logs', 'transcript_full.jsonl')]) {
        const candidate = join(brainDir, relativePath);
        const stat = await lstat(candidate).catch(() => null);
        if (stat && !stat.isSymbolicLink()) empty.verbose.push(candidate);
      }
    }
    for (const [id, info] of index.summaryMap) {
      if (!UUID_REGEX.test(id) || !info.parentId || !index.summaryMap.has(info.parentId)) continue;
      if (index.runningTreeIds.has(id) || index.archivedTreeIds.has(id)) continue;
      const dbPath = join(conversations, `${id}.db`);
      const dbStat = await lstat(dbPath).catch(() => null);
      if (!dbStat?.isFile() || dbStat.isSymbolicLink()) continue;
      const walStat = await lstat(`${dbPath}-wal`).catch(() => null);
      if (!this.eligible(Math.max(dbStat.mtimeMs, walStat?.mtimeMs ?? 0), retentionDays)) continue;
      empty.subagents.push(dbPath);
    }
    return empty;
  }

  private async protectedEntries(): Promise<MaintenanceProtectedEntry[]> {
    const totals = new Map<string, number>(PROTECTED_CORE_ITEMS.map(item => [item.id, 0]));
    const add = (id: string, bytes: number) => totals.set(id, (totals.get(id) ?? 0) + bytes);
    for (const root of this.owners) {
      add('state.vscdb', await filePlusSidecars(join(root, 'User', 'globalStorage', 'state.vscdb')));
      add('cookies', await filePlusSidecars(join(root, 'Cookies')) + await filePlusSidecars(join(root, 'Network', 'Cookies')));
      for (const name of STATEFUL_CACHE_NAMES) {
        if (name === 'Cookies' || name === 'Service Worker') continue;
        add('cookies', await bytesNoFollow(join(root, name)));
      }
      for (const name of ['auth.json', 'credentials.json', 'oauth.json']) add('oauth', await filePlusSidecars(join(root, name)));
      for (const name of ['auth', 'oauth', 'credentials']) add('oauth', await bytesNoFollow(join(root, name)));
      if (this.codexOwners.has(root)) {
        for (const name of ['sessions', 'archived_sessions', 'history.jsonl']) add('session-db', await bytesNoFollow(join(root, name)));
        add('codex-config', await bytesNoFollow(join(root, 'config.toml')));
        for (const name of await readdir(root).catch(() => [])) {
          if (name.endsWith('.sqlite')) add('codex-config', await filePlusSidecars(join(root, name)));
        }
      }
      add('session-db', await filePlusSidecars(join(root, 'conversation_summaries.db')));
      add('session-db', await this.mainSessionBytes(root));
    }
    const stateDir = await usableDirectory(this.roots.stateDir);
    if (stateDir) add('gptbox-state', await bytesNoFollow(stateDir, join(stateDir, 'maintenance-trash')));
    return PROTECTED_CORE_ITEMS.map(item => ({ id: item.id, title: item.title, bytes: totals.get(item.id) ?? 0, protected: true as const }));
  }

  private async mainSessionBytes(agentDir: string): Promise<number> {
    const index = await loadConversationIndex(agentDir);
    const conversations = join(agentDir, 'conversations');
    const names = await readdir(conversations).catch(() => []);
    let bytes = 0;
    for (const name of names) {
      if (!name.endsWith('.db') || name.endsWith('.db-journal')) continue;
      const id = name.slice(0, -3);
      if (!UUID_REGEX.test(id)) continue;
      const info = index?.summaryMap.get(id);
      const subagent = Boolean(info?.parentId && index?.summaryMap.has(info.parentId));
      if (subagent) continue;
      bytes += await filePlusSidecars(join(conversations, name));
    }
    return bytes;
  }
}

async function existingChildren(root: string, names: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const name of names) {
    const candidate = join(root, name);
    const stat = await lstat(candidate).catch(() => null);
    if (stat && !stat.isSymbolicLink()) found.push(candidate);
  }
  return found;
}

async function partitionCandidates(profile: string): Promise<string[]> {
  const root = join(profile, 'Partitions');
  const stat = await lstat(root).catch(() => null);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return [];
  const found: string[] = [];
  for (const name of await readdir(root).catch(() => [])) {
    const part = join(root, name);
    const partStat = await lstat(part).catch(() => null);
    if (!partStat?.isDirectory() || partStat.isSymbolicLink()) continue;
    found.push(...await existingChildren(part, PARTITION_SAFE_SUBDIRS));
  }
  return found;
}

async function browserCandidates(agentDir: string): Promise<string[]> {
  const root = join(agentDir, 'browser_profile');
  const stat = await lstat(root).catch(() => null);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) return [];
  const found = await existingChildren(root, BROWSER_TOP_SAFE_SUBDIRS);
  for (const name of await readdir(root).catch(() => [])) {
    if (name !== 'Default' && name !== 'Guest Profile' && name !== 'System Profile' && !/^Profile \d+$/.test(name)) continue;
    const profile = join(root, name);
    const profileStat = await lstat(profile).catch(() => null);
    if (!profileStat?.isDirectory() || profileStat.isSymbolicLink()) continue;
    found.push(...await existingChildren(profile, BROWSER_PROFILE_SAFE_SUBDIRS));
  }
  return found;
}

export function defaultMaintenanceRoots(env: NodeJS.ProcessEnv = process.env, home = homedir()): MaintenanceRoots {
  const support = process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32'
      ? (env.APPDATA || join(home, 'AppData', 'Roaming'))
      : (env.XDG_CONFIG_HOME || join(home, '.config'));
  const stateDir = (env.GPTBOX_DATA_DIR ?? env.OMNIBOX_DATA_DIR)
    || (process.platform === 'darwin'
      ? join(support, 'dev.omnibox.desktop')
      : process.platform === 'win32'
        ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'OmniBox')
        : join(home, '.local', 'share', 'omnibox'));
  return {
    stateDir,
    hosts: [
      { id: 'codex', profileDir: join(support, 'Codex'), roots: [env.CODEX_HOME || join(home, '.codex'), join(support, 'com.openai.chat'), join(support, 'ChatGPT')] },
    ],
  };
}
