/**
 * Transactional historical revalue. Preview never writes.
 * Apply stores a rollback snapshot, then updates ledger fees and usage_rate_locks together.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { RevalueMode, RevaluePreview, RevalueResult } from '../../shared/src/index.ts';
import { Failure } from './contracts.ts';
import type { PricingFeed } from './pricing-feed.ts';
import { StorageEngine, usagePricingFingerprint, type StoredRateLock, type UsageRow } from './storage.ts';

interface Change {
  row: UsageRow;
  beforeUsd: number | null;
  beforeSaved: number | null;
  afterUsd: number;
  afterSaved: number | null;
  lock: StoredRateLock | null;
  rate: { input: number; output: number; cached: number; cacheWrite?: number | null } | null;
}

function money(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function different(left: number | null, right: number | null): boolean {
  if (left == null && right == null) return false;
  if (left == null || right == null) return true;
  return Math.abs(left - right) > 1e-8;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export class RevalueService {
  private readonly store: StorageEngine;
  private readonly feed: PricingFeed;
  constructor(store: StorageEngine, feed: PricingFeed) {
    this.store = store;
    this.feed = feed;
  }

  private changes(mode: RevalueMode): { rows: UsageRow[]; changes: Change[] } {
    const rows = this.store.usageRows().filter(row => row.host === 'codex');
    const changes: Change[] = [];
    for (const row of rows) {
      const lock = this.store.getRateLock(row.host, row.scope, row.id);
      const fingerprint = usagePricingFingerprint(row.record);
      const locked = Boolean(lock && lock.fingerprint === fingerprint && Number.isFinite(lock.usd));
      const beforeUsd = locked ? lock!.usd : finite(row.record.estimatedUsd);
      const beforeSaved = locked ? lock!.savedUsd : finite(row.record.estimatedSavedUsd);
      if (mode === 'unpriced_only' && beforeUsd !== null) continue;
      const quote = this.feed.quote(row.record.host, row.record.model, row.record.tokens, row.record.startedAtMs, Date.now(), row.record.serviceTier);
      // A missing/expired quote is not a zero-price correction. Preserve both
      // the recorded estimate and its valid lock until a replacement is known.
      if (!quote || quote.estimatedUsd == null || !Number.isFinite(quote.estimatedUsd)) continue;
      const afterUsd = quote.estimatedUsd;
      const afterSaved = quote.estimatedSavedUsd;
      if (!different(beforeUsd, afterUsd) && !different(beforeSaved, afterSaved)) continue;
      changes.push({ row, beforeUsd, beforeSaved, afterUsd, afterSaved, lock: locked ? lock : null, rate: quote.rate });
    }
    return { rows, changes };
  }

  preview(mode: RevalueMode): RevaluePreview {
    const { rows, changes } = this.changes(mode);
    return this.summarize(mode, rows, changes);
  }

  apply(mode: RevalueMode, previewId: string): RevalueResult {
    return this.store.transaction(() => {
      const { rows, changes } = this.changes(mode);
      const preview = this.summarize(mode, rows, changes);
      if (!previewId || preview.previewId !== previewId)
        throw new Failure('conflict', '账本或费率已变化，请重新预览后确认');
      if (!changes.length) return { ...preview, applied: false, snapshotId: null };
      const snapshotId = randomUUID();
      const payload = {
        rows: changes.map(change => ({
          host: change.row.host,
          scope: change.row.scope,
          id: change.row.id,
          estimatedUsd: finite(change.row.record.estimatedUsd),
          estimatedSavedUsd: finite(change.row.record.estimatedSavedUsd),
          lock: this.store.getRateLock(change.row.host, change.row.scope, change.row.id),
        })),
      };
      this.store.supersedeRevalueSnapshots();
      this.store.insertRevalueSnapshot({
        id: snapshotId, mode, beforeUsd: preview.beforeUsd, afterUsd: preview.afterUsd,
        changedCount: preview.changedCount, payload: JSON.stringify(payload), createdAtMs: Date.now(),
      });
      for (const change of changes) {
        this.store.setUsageEstimate(change.row.host, change.row.scope, change.row.id, change.afterUsd, change.afterSaved);
        this.store.writeRateLock({
          host: change.row.host, scope: change.row.scope, id: change.row.id,
          unitPrice: JSON.stringify(change.rate ?? { model: change.row.record.model, frozen: true }),
          usd: change.afterUsd, savedUsd: change.afterSaved, fingerprint: usagePricingFingerprint(change.row.record),
        });
      }
      return { ...preview, applied: true, snapshotId };
    });
  }

  rollback(): RevalueResult {
    return this.store.transaction(() => {
      const snapshot = this.store.latestRevalueSnapshot();
      if (!snapshot) throw new Failure('invalid', '没有可撤回的重估');
      const payload = JSON.parse(snapshot.payload) as { rows?: Array<{
        host: string; scope: string; id: string; estimatedUsd: number | null; estimatedSavedUsd: number | null; lock: StoredRateLock | null;
      }> };
      for (const row of payload.rows ?? []) {
        this.store.setUsageEstimate(row.host, row.scope, row.id, row.estimatedUsd, row.estimatedSavedUsd);
        if (row.lock) this.store.writeRateLock(row.lock);
        else this.store.deleteRateLock(row.host, row.scope, row.id);
      }
      this.store.markRevalueRolledBack(snapshot.id);
      const summary = `已撤回上次重估，费用恢复为 $${snapshot.beforeUsd.toFixed(6)}。`;
      return {
        mode: snapshot.mode === 'unpriced_only' ? 'unpriced_only' : 'force_all',
        beforeUsd: snapshot.afterUsd,
        afterUsd: snapshot.beforeUsd,
        recordCount: payload.rows?.length ?? 0,
        changedCount: snapshot.changedCount,
        unpricedCount: 0,
        diffs: [],
        summary,
        applied: true,
        snapshotId: snapshot.id,
      };
    });
  }

  private summarize(mode: RevalueMode, rows: UsageRow[], changes: Change[]): RevaluePreview {
    const changed = new Map(changes.map(change => [`${change.row.host}\u0000${change.row.scope}\u0000${change.row.id}`, change]));
    let before = 0;
    let after = 0;
    let unpriced = 0;
    for (const row of rows) {
      const key = `${row.host}\u0000${row.scope}\u0000${row.id}`;
      const change = changed.get(key);
      const lock = this.store.getRateLock(row.host, row.scope, row.id);
      const frozen = lock && lock.fingerprint === usagePricingFingerprint(row.record) ? finite(lock.usd) : null;
      const current = change ? change.beforeUsd : frozen ?? finite(row.record.estimatedUsd);
      const next = change ? change.afterUsd : current;
      if (current != null) before += current;
      if (next != null) after += next;
      else unpriced += 1;
    }
    // Bind all proposed changes, including those beyond the first 100 displayed diffs.
    const digest = createHash('sha256').update(JSON.stringify([mode, this.store.ledgerRevision()]));
    for (const change of changes) {
      digest.update(JSON.stringify([change.row.host, change.row.scope, change.row.id, change.beforeUsd,
        change.beforeSaved, change.afterUsd, change.afterSaved, change.rate]));
    }
    const beforeUsd = money(before);
    const afterUsd = money(after);
    return {
      mode,
      previewId: digest.digest('hex'),
      beforeUsd,
      afterUsd,
      recordCount: rows.length,
      changedCount: changes.length,
      unpricedCount: unpriced,
      diffs: changes.slice(0, 100).map(change => ({
        id: change.row.id,
        host: change.row.host,
        model: change.row.record.model,
        beforeUsd: change.beforeUsd,
        afterUsd: change.afterUsd,
      })),
      summary: `重估前 $${beforeUsd.toFixed(6)}，重估后 $${afterUsd.toFixed(6)}，变更 ${changes.length} 条，仍无法计价 ${unpriced} 条。`,
    };
  }
}
