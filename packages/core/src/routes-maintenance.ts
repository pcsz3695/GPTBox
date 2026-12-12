import type { IncomingMessage, ServerResponse } from 'node:http';
import { MaintenanceError, SNAPSHOT_ID_REGEX } from './maintenance-catalog.ts';
import { MaintenanceService, defaultMaintenanceRoots } from './maintenance.ts';

const SCAN = '/api/v1/maintenance/scan';
const CLEAN = '/api/v1/maintenance/clean';
const UNDO = '/api/v1/maintenance/undo';
const PURGE = '/api/v1/maintenance/purge';
const SNAPSHOTS = '/api/v1/maintenance/snapshots/';

let override: MaintenanceService | undefined;
let defaultEngine: MaintenanceService | undefined;
let archiveDatabases: ((paths: string[]) => Promise<void>) | undefined;

export function useMaintenanceEngine(engine: MaintenanceService | undefined) {
  override = engine;
  defaultEngine = undefined;
}

function runningTests(): boolean {
  return (process.env.GPTBOX_MAINTENANCE_SANDBOX ?? process.env.OMNIBOX_MAINTENANCE_SANDBOX) === '1'
    || process.execArgv.includes('--test')
    || process.argv.includes('--test');
}

function engine(): MaintenanceService {
  if (override) return override;
  if (runningTests()) throw new MaintenanceError('测试中必须使用隔离的维护目录');
  if (!defaultEngine) {
    defaultEngine = new MaintenanceService(defaultMaintenanceRoots(), {
      archiveDatabases: async paths => {
        if (!archiveDatabases) throw new MaintenanceError('缺少账单预归档，已中止清理');
        await archiveDatabases(paths);
      },
    });
  }
  return defaultEngine;
}

function isMaintenancePath(path: string): boolean {
  return path === SCAN || path === CLEAN || path === UNDO || path === PURGE || path.startsWith(SNAPSHOTS);
}

function send(res: ServerResponse, status: number, value: unknown) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const blocks: Buffer[] = [];
  let size = 0;
  if (Number(req.headers['content-length']) > 256 * 1024) throw new MaintenanceError('请求过大');
  for await (const chunk of req) {
    const block = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += block.length;
    if (size > 256 * 1024) throw new MaintenanceError('请求过大');
    blocks.push(block);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(blocks).toString()) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MaintenanceError('需要 JSON 对象');
    return value as Record<string, unknown>;
  } catch (error) {
    if (error instanceof MaintenanceError) throw error;
    throw new MaintenanceError('需要 JSON 对象');
  }
}

function snapshotId(value: unknown): string {
  if (typeof value !== 'string' || !SNAPSHOT_ID_REGEX.test(value)) throw new MaintenanceError('回收快照无效');
  return value;
}

export async function routeMaintenance(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  archive?: (paths: string[]) => Promise<void>,
): Promise<boolean> {
  const path = url.pathname;
  if (!isMaintenancePath(path)) return false;
  if (archive) archiveDatabases = archive;
  try {
    const method = req.method ?? 'GET';
    if (path === SCAN) {
      if (method !== 'GET') return send(res, 405, { error: 'method' }), true;
      send(res, 200, await engine().scan({ retentionDays: url.searchParams.get('retentionDays') ?? undefined }));
      return true;
    }
    if (path === CLEAN) {
      if (method !== 'POST') return send(res, 405, { error: 'method' }), true;
      const input = await readJson(req);
      if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') throw new MaintenanceError('清理参数无效');
      send(res, 200, await engine().clean({ categories: input.categories, retentionDays: input.retentionDays, dryRun: input.dryRun === true }));
      return true;
    }
    if (path === UNDO) {
      if (method !== 'POST') return send(res, 405, { error: 'method' }), true;
      const input = await readJson(req);
      send(res, 200, await engine().undo(snapshotId(input.snapshotId)));
      return true;
    }
    if (path === PURGE) {
      if (method !== 'POST') return send(res, 405, { error: 'method' }), true;
      const input = await readJson(req);
      send(res, 200, await engine().purgeSnapshot(snapshotId(input.snapshotId), input.confirmed === true));
      return true;
    }
    if (method !== 'DELETE') return send(res, 405, { error: 'method' }), true;
    const id = decodeURIComponent(path.slice(SNAPSHOTS.length));
    if (id.includes('/') || id.includes('\\')) throw new MaintenanceError('回收快照无效');
    const confirmed = url.searchParams.get('confirmed');
    send(res, 200, await engine().purgeSnapshot(snapshotId(id), confirmed === '1' || confirmed === 'true'));
  } catch (error) {
    const message = error instanceof MaintenanceError ? error.message : '请求执行失败';
    send(res, error instanceof MaintenanceError ? 400 : 500, { error: message });
  }
  return true;
}
