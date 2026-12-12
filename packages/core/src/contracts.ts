import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { HostConnectionState, HostId, QuotaSnapshot, RecallSearchHit, EvidenceSpan } from '../../shared/src/index.ts';
import type { CredentialGate } from './policy.ts';
import type { StorageEngine } from './storage.ts';
export type RecallItem = Omit<RecallSearchHit, 'snippet'> & {
  text: string;
  projection: EvidenceSpan['projection'];
};

export interface RefreshContext {
  manual: boolean;
  gate: Pick<CredentialGate, 'read'>;
  signal?: AbortSignal;
}

export interface HostAdapter {
  host: HostId;
  nativeHomeHash: string;
  connection(): HostConnectionState | Promise<HostConnectionState>;
  quota?(context: RefreshContext): Promise<QuotaSnapshot>;
  reindex?(store: StorageEngine, signal?: AbortSignal, recall?: boolean): Promise<unknown>;
  close?(): Promise<void>;
}
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function homeHash(home: string) {
  const tail: string[] = [];
  let ancestor = resolve(home), canonical = ancestor;
  for (;;) {
    try { canonical = realpathSync.native(ancestor); break; } catch {
      const parent = dirname(ancestor);
      if (parent === ancestor) break;
      tail.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
  let path = join(canonical, ...tail);
  if (process.platform === 'win32') path = path.replaceAll('\\', '/').toLowerCase();
  if (process.platform === 'darwin') {
    // Chinese or numeric usernames cannot themselves reveal case sensitivity.
    // Find an ASCII-bearing ancestor on the same volume before probing it.
    const device = (() => { try { return statSync(canonical).dev; } catch { return undefined; } })();
    for (let probe = canonical; dirname(probe) !== probe; probe = dirname(probe)) {
      const name = basename(probe);
      const alternate = name.replace(/[a-z]/i, c => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
      try {
        const original = statSync(probe);
        if (original.dev !== device) break;
        if (alternate === name) continue;
        const other = statSync(join(dirname(probe), alternate));
        if (original.dev === other.dev && original.ino === other.ino) path = path.replace(/[A-Z]/g, c => c.toLowerCase());
      } catch { /* Case-sensitive volume or an inaccessible ancestor. */ }
      if (alternate !== name) break;
    }
  }
  return hash(path);
}

export class Failure extends Error {
  readonly code: 'invalid' | 'conflict' | 'auth_required' | 'unavailable';
  constructor(code: Failure['code'], message: string) { super(message); this.code = code; }
}

export function connection(host: HostId, installed: boolean, capabilities: HostConnectionState['capabilities']): HostConnectionState {
  return { host, installed, running: false, cdpConnected: false, needsSafeRestartForCdp: false, capabilities };
}

export function windowKindLabel(kind: QuotaSnapshot['windows'][number]['kind']): string {
  return ({ '5h': '5小时', weekly: '每周', monthly: '每月', daily: '每日', high_tier: '高阶池', unspecified: '未指定' } as const)[kind];
}

export function quotaKindFromMinutes(mins: unknown): QuotaSnapshot['windows'][number]['kind'] {
  const n = typeof mins === 'number' ? mins : typeof mins === 'string' && mins.trim() ? Number(mins) : NaN;
  if (!Number.isFinite(n)) return 'unspecified';
  if (Math.abs(n - 300) <= 2) return '5h';
  if (Math.abs(n - 1440) <= 2) return 'daily';
  if (Math.abs(n - 10080) <= 15) return 'weekly';
  if (n === 43200) return 'monthly';
  return 'unspecified';
}

export function resetEpochMs(reset: unknown): number {
  if (typeof reset === 'string' && /^\d+(?:\.\d+)?$/.test(reset.trim())) reset = Number(reset);
  if (typeof reset === 'number' && Number.isFinite(reset)) return Math.abs(reset) >= 1e12 ? reset : reset * 1000;
  if (typeof reset === 'string' && reset.trim()) return Date.parse(reset);
  return NaN;
}

export function quotaWindow(kind: QuotaSnapshot['windows'][number]['kind'], label: string, percent: unknown, reset: unknown) {
  const epoch = resetEpochMs(reset);
  return {
    kind, label, remainingFraction: typeof percent === 'number' && Number.isFinite(percent) ? 1 - Math.min(100, Math.max(0, percent)) / 100 : null,
    resetAtIso: Number.isFinite(new Date(epoch).valueOf()) ? new Date(epoch).toISOString() : null
  };
}
