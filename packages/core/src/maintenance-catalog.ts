import { lstat, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Electron / Chromium runtime caches that can be rebuilt. Always offered, default on. */
export const CACHE_NAMES = ['Cache', 'Code Cache', 'GPUCache'] as const;

/** Extra lossless caches. Included when present, default on. */
export const EXTENDED_CACHE_NAMES = [
  'GPUPersistentCache',
  'DawnCache',
  'DawnWebGPUCache',
  'DawnGraphiteCache',
  'GraphiteDawnCache',
  'ShaderCache',
  'CachedData',
  'CachedExtensionVSIXs',
  'CachedProfilesData',
  'Crashpad',
  'logs',
  'blob_storage',
] as const;

/** Aggregated caches discovered under several directories. */
export const MULTI_SAFE_CACHE_NAMES = ['PartitionsCache', 'AgentBrowserCache', 'OrphanAgentData'] as const;

/** Optional day-based slimming. Default off. Retention is 0–365 days, default 7. */
export const HISTORY_SLIMMING_NAMES = ['AgentTaskStepLogs', 'AgentVerboseTranscripts', 'AgentSubagentDatabases'] as const;

/** Shown read-only. Never selectable for cleanup. */
export const STATEFUL_CACHE_NAMES = [
  'Service Worker',
  'Session Storage',
  'WebStorage',
  'Local Storage',
  'Cookies',
  'Network Persistent State',
] as const;

export const PROTECTED_CORE_ITEMS = [
  { id: 'state.vscdb', title: '编辑器状态数据库 state.vscdb' },
  { id: 'cookies', title: 'Cookies 与站点存储' },
  { id: 'session-db', title: 'Codex 会话与历史' },
  { id: 'codex-config', title: 'Codex 配置与数据库' },
  { id: 'oauth', title: 'OAuth / Auth 凭证' },
  { id: 'gptbox-state', title: 'GPTBox 状态与账本' },
] as const;

export const ALL_SAFE_CACHE_NAMES = [...CACHE_NAMES, ...EXTENDED_CACHE_NAMES, ...MULTI_SAFE_CACHE_NAMES] as const;
export const ALL_ALLOWED_CACHE_NAMES = [...ALL_SAFE_CACHE_NAMES, ...HISTORY_SLIMMING_NAMES] as const;
export const MAINTENANCE_SCOPES = ['runtime_cache', 'history_logs'] as const;

export const PARTITION_SAFE_SUBDIRS = [
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnWebGPUCache', 'DawnGraphiteCache',
  'GraphiteDawnCache', 'ShaderCache', 'blob_storage',
] as const;

export const BROWSER_TOP_SAFE_SUBDIRS = [
  'GraphiteDawnCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache', 'GrShaderCache',
  'component_crx_cache', 'WasmTtsEngine', 'Crashpad',
] as const;

export const BROWSER_PROFILE_SAFE_SUBDIRS = [
  'Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DawnWebGPUCache', 'DawnGraphiteCache',
  'GraphiteDawnCache', 'ShaderCache', 'blob_storage',
  join('Service Worker', 'CacheStorage'),
  join('Service Worker', 'ScriptCache'),
] as const;

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SNAPSHOT_ID_REGEX = /^(?:GPTBox|OmniBox)-cleanup-(\d+)$/;
export const MAX_RESTORABLE_SNAPSHOTS = 8;

const FORBIDDEN_SEGMENTS = new Set([
  'user', 'cookies', 'local storage', 'session storage', 'webstorage', 'network persistent state',
  'conversation_summaries.db', 'state.vscdb', 'oauth', 'auth', 'credentials',
  'sessions', 'archived_sessions', 'maintenance-trash',
]);

const FORBIDDEN_BASENAMES = new Set([
  'state.vscdb', 'state.vscdb-wal', 'state.vscdb-shm', 'state.vscdb-journal',
  'cookies', 'cookies-journal',
  'conversation_summaries.db', 'conversation_summaries.db-wal', 'conversation_summaries.db-shm', 'conversation_summaries.db-journal',
  'auth.json', 'credentials.json', 'oauth.json', 'config.toml', 'history.jsonl',
  'omnibox.sqlite', 'omnibox.sqlite-wal', 'omnibox.sqlite-shm', 'omnibox.sqlite-journal',
]);

export class MaintenanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MaintenanceError';
  }
}

export interface CacheMetadata {
  title: string;
  subtitle: string;
  section: 'runtime' | 'history';
  category: 'safe' | 'history';
  defaultSelected: boolean;
}

const CACHE_CATALOG: Record<string, CacheMetadata> = {
  'Cache': { title: '页面缓存', subtitle: '可重建的浏览器页面缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'Code Cache': { title: '代码缓存', subtitle: '可重建的脚本编译缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'GPUCache': { title: 'GPU 缓存', subtitle: '可重建的图形缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'GPUPersistentCache': { title: 'GPU 持久缓存', subtitle: '可重建的 GPU 持久缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'DawnCache': { title: 'Dawn 缓存', subtitle: '可重建的 Dawn 图形缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'DawnWebGPUCache': { title: 'Dawn WebGPU 缓存', subtitle: '可重建的 WebGPU 缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'DawnGraphiteCache': { title: 'Dawn Graphite 缓存', subtitle: '可重建的 Graphite 缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'GraphiteDawnCache': { title: 'Graphite Dawn 缓存', subtitle: '可重建的 Graphite Dawn 缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'ShaderCache': { title: '着色器缓存', subtitle: '可重建的着色器缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'CachedData': { title: '缓存数据', subtitle: '可重建的缓存数据', section: 'runtime', category: 'safe', defaultSelected: true },
  'CachedExtensionVSIXs': { title: '扩展安装包缓存', subtitle: '可重新下载的扩展包缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'CachedProfilesData': { title: '配置缓存', subtitle: '可重建的配置缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'Crashpad': { title: '崩溃转储', subtitle: '已结束的崩溃报告', section: 'runtime', category: 'safe', defaultSelected: true },
  'logs': { title: '运行日志', subtitle: '宿主运行日志，不影响会话', section: 'runtime', category: 'safe', defaultSelected: true },
  'blob_storage': { title: 'Blob 缓存', subtitle: '可重建的二进制缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'PartitionsCache': { title: '分区缓存', subtitle: '各分区中可重建的缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'AgentBrowserCache': { title: '代理浏览器缓存', subtitle: '内置浏览器的可重建缓存', section: 'runtime', category: 'safe', defaultSelected: true },
  'OrphanAgentData': { title: '孤儿临时数据', subtitle: '崩溃残留与临时媒体', section: 'runtime', category: 'safe', defaultSelected: true },
  'AgentTaskStepLogs': { title: '任务步骤日志', subtitle: '超过保留天数的任务与步骤日志', section: 'history', category: 'history', defaultSelected: false },
  'AgentVerboseTranscripts': { title: '详细转录', subtitle: '超过保留天数的详细转录', section: 'history', category: 'history', defaultSelected: false },
  'AgentSubagentDatabases': { title: '子会话数据库', subtitle: '超过保留天数的子会话数据库', section: 'history', category: 'history', defaultSelected: false },
};

export function getCacheMetadata(name: string): CacheMetadata | undefined {
  return CACHE_CATALOG[name];
}

export function normalizeRetentionDays(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return clampDays(raw);
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return clampDays(parsed);
  }
  return 7;
}

function clampDays(value: number): number {
  return Math.max(0, Math.min(365, Math.floor(value)));
}

export function expandCleanupSelection(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new MaintenanceError('请选择清理项');
  const allowed = new Set<string>(ALL_ALLOWED_CACHE_NAMES);
  const selected = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new MaintenanceError('清理项无效');
    if (item === 'runtime_cache') {
      for (const name of ALL_SAFE_CACHE_NAMES) selected.add(name);
      continue;
    }
    if (item === 'history_logs') {
      for (const name of HISTORY_SLIMMING_NAMES) selected.add(name);
      continue;
    }
    if (!allowed.has(item)) throw new MaintenanceError('清理项无效');
    selected.add(item);
  }
  return ALL_ALLOWED_CACHE_NAMES.filter(name => selected.has(name));
}

export function isStrictSubpath(parentDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidatePath));
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith('../') && !isAbsolute(rel);
}

export function forbiddenBasename(name: string): boolean {
  const lower = name.toLowerCase();
  if (FORBIDDEN_BASENAMES.has(lower)) return true;
  if (/\.sqlite(?:[.-].*)?$/.test(lower) || /^state_\d+\.sqlite/.test(lower)) return true;
  return lower.endsWith('.vscdb') || lower.endsWith('.vscdb-wal') || lower.endsWith('.vscdb-shm') || lower.endsWith('.vscdb-journal');
}

/** Reject `..`, absolute escape, and any protected path segment or filename. */
export function assertContained(ownerRoot: string, candidatePath: string): void {
  const root = resolve(ownerRoot);
  const target = resolve(candidatePath);
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || rel.startsWith('../') || isAbsolute(rel)) {
    throw new MaintenanceError('禁止父目录逃逸');
  }
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments.some(segment => segment === '.' || segment === '..')) throw new MaintenanceError('禁止父目录逃逸');
  if (segments.some(segment => FORBIDDEN_SEGMENTS.has(segment.toLowerCase())) || forbiddenBasename(segments[segments.length - 1] ?? '')) {
    throw new MaintenanceError('禁止删除受保护数据');
  }
}

function codeOf(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
}

/** Walk ancestors with lstat. Missing tail is allowed only when creating a destination. */
export async function assertSafeChain(ownerRoot: string, candidatePath: string, allowMissing: boolean): Promise<void> {
  assertContained(ownerRoot, candidatePath);
  const root = resolve(ownerRoot);
  const target = resolve(candidatePath);
  const rootStat = await lstat(root).catch(error => {
    if (allowMissing && codeOf(error) === 'ENOENT') return null;
    throw error;
  });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new MaintenanceError('维护根目录无效');
  const parentRel = relative(root, resolve(target, '..'));
  let cursor = root;
  if (parentRel && parentRel !== '.') {
    for (const segment of parentRel.split(sep).filter(Boolean)) {
      cursor = join(cursor, segment);
      const stat = await lstat(cursor).catch(error => {
        if (allowMissing && codeOf(error) === 'ENOENT') return null;
        throw error;
      });
      if (!stat) continue;
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new MaintenanceError('拒绝符号链接越界');
    }
  }
  const own = await lstat(target).catch(error => {
    if (allowMissing && codeOf(error) === 'ENOENT') return null;
    throw error;
  });
  if (own?.isSymbolicLink()) throw new MaintenanceError('拒绝符号链接越界');
}

export interface TreeMeasure {
  bytes: number;
  files: number;
  mtimeMs: number;
}

/** Measure a cleanup root and refuse symlinks, parent escape, and protected names anywhere inside it. */
export async function assertCleanupTree(ownerRoot: string, candidatePath: string): Promise<TreeMeasure> {
  await assertSafeChain(ownerRoot, candidatePath, false);
  const root = resolve(candidatePath);
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink()) throw new MaintenanceError('拒绝符号链接越界');
  if (!rootStat.isDirectory() && !rootStat.isFile()) throw new MaintenanceError('无法清理的特殊文件');
  let bytes = 0;
  let files = 0;
  const stack = [root];
  let walked = 0;
  while (stack.length) {
    const current = stack.pop();
    if (!current) break;
    if (++walked > 100_000) throw new MaintenanceError('目录过大，已停止扫描');
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) throw new MaintenanceError('拒绝符号链接越界');
    assertContained(ownerRoot, current);
    if (stat.isDirectory()) {
      for (const name of await readdir(current)) stack.push(join(current, name));
      continue;
    }
    if (!stat.isFile()) throw new MaintenanceError('无法清理的特殊文件');
    bytes += stat.size;
    files += 1;
  }
  return { bytes, files, mtimeMs: rootStat.mtimeMs };
}
