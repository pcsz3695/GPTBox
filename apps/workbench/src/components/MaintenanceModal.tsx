import React, { useEffect, useRef, useState } from 'react';
import type { MaintenanceScanResult } from '@gptbox/shared';
import type { GPTBoxApiClient } from '../api/gptboxClient';
import { useModalFocusTrap } from '../lib/useModalFocusTrap';

export function formatMaintenanceBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

export interface MaintenanceModalProps {
  client: GPTBoxApiClient;
  onClose: () => void;
}

const PRESETS = [
  { days: 7, label: '7 天' },
  { days: 30, label: '30 天' },
  { days: 0, label: '全部' },
] as const;

const snapshotTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' });

function snapshotLabel(at: string): string {
  const timestamp = Date.parse(at);
  return Number.isFinite(timestamp) ? snapshotTime.format(timestamp) : '快照时间未知';
}

export const MaintenanceModal: React.FC<MaintenanceModalProps> = ({ client, onClose }) => {
  const [retention, setRetention] = useState(7);
  const [scan, setScan] = useState<MaintenanceScanResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingPurge, setPendingPurge] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(true, dialogRef);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    client.fetchMaintenanceScan(retention).then(next => {
      if (cancelled) return;
      setScan(next);
      setSelected(new Set(next.entries.filter(entry => entry.defaultSelected && entry.clearable && entry.bytes > 0).map(entry => entry.name)));
    }).catch(err => {
      if (!cancelled) setError(err instanceof Error ? err.message : '扫描失败');
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [client, retention, epoch]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const composition = scan?.composition;
  const total = (composition?.releasableCacheBytes ?? 0) + (composition?.slimmableLogBytes ?? 0) + (composition?.protectedBytes ?? 0);
  const width = (bytes: number) => (total > 0 ? `${(bytes / total) * 100}%` : '0%');
  const toggle = (name: string) => {
    setSelected(current => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      setEpoch(value => value + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  };

  const runtime = scan?.entries.filter(entry => entry.section === 'runtime' && entry.clearable && entry.bytes > 0) ?? [];
  const history = scan?.entries.filter(entry => entry.section === 'history' && entry.clearable && entry.bytes > 0) ?? [];
  const blocked = scan?.entries.filter(entry => entry.exists && !entry.clearable) ?? [];

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="maintenance-title">
      <div ref={dialogRef} tabIndex={-1} className="modal-card gb-maint-card">
        <div className="modal-header">
          <h2 id="maintenance-title">管理存储</h2>
          <button type="button" className="gb-inline-btn" onClick={onClose} disabled={busy}>关闭</button>
        </div>
        <p className="gb-maint-lead">仅清理 Codex / ChatGPT 可重建的本地运行缓存，以及你勾选的超期日志。账号登录态、对话历史与费用账本会留在原处，清理结果可以一键撤回。</p>
        {loading && !scan ? <p>正在扫描存储…</p> : null}
        {composition ? (
          <>
            <div className="gb-maint-bar" aria-hidden="true">
              <span className="gb-maint-seg-cache" style={{ width: width(composition.releasableCacheBytes) }} />
              <span className="gb-maint-seg-logs" style={{ width: width(composition.slimmableLogBytes) }} />
              <span className="gb-maint-seg-protected" style={{ width: width(composition.protectedBytes) }} />
            </div>
            <ul className="gb-maint-legend">
              <li><i className="gb-maint-seg-cache" />可释放缓存 {formatMaintenanceBytes(composition.releasableCacheBytes)}</li>
              <li><i className="gb-maint-seg-logs" />可瘦身日志 {formatMaintenanceBytes(composition.slimmableLogBytes)}</li>
              <li><i className="gb-maint-seg-protected" />受保护核心数据 {formatMaintenanceBytes(composition.protectedBytes)}</li>
            </ul>
          </>
        ) : null}
        <div className="gb-maint-retention">
          <span>保留天数</span>
          <div className="gb-maint-presets" role="group" aria-label="保留天数">
            {PRESETS.map(preset => (
              <button
                key={preset.label}
                type="button"
                className={retention === preset.days ? 'is-active' : ''}
                aria-pressed={retention === preset.days}
                onClick={() => setRetention(preset.days)}
                disabled={busy}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <input
            type="range"
            min={0}
            max={365}
            value={retention}
            aria-label="保留天数"
            onChange={event => setRetention(Number(event.target.value))}
            disabled={busy}
          />
          <span>{retention === 0 ? '全部' : `${retention} 天`}</span>
        </div>
        <div className="gb-maint-list">
          {[...runtime, ...history].map(entry => (
            <label key={entry.name} className="gb-maint-check">
              <input
                type="checkbox"
                checked={selected.has(entry.name)}
                onChange={() => toggle(entry.name)}
                disabled={busy || !entry.clearable}
              />
              <span>
                <strong>{entry.title}</strong>
                <small>{entry.subtitle} · {formatMaintenanceBytes(entry.bytes)}</small>
              </span>
            </label>
          ))}
          {runtime.length + history.length === 0 && !loading ? <p>当前 Codex / ChatGPT 没有可安全清理的本地缓存或超期日志。</p> : null}
        </div>
        {blocked.length > 0 ? (
          <p className="gb-pref-error" role="alert">
            {blocked.map(entry => `${entry.title}：${entry.reason || '已跳过'}`).join('；')}
          </p>
        ) : null}
        {scan?.protectedEntries?.length ? (
          <ul className="gb-maint-protected">
            {scan.protectedEntries.map(entry => (
              <li key={entry.id}>{entry.title} · {formatMaintenanceBytes(entry.bytes)} · 只读</li>
            ))}
          </ul>
        ) : null}
        <div className="gb-maint-actions">
          <button
            type="button"
            className="gb-inline-btn gb-inline-btn-primary"
            disabled={busy || loading || selected.size === 0}
            onClick={() => void run(() => client.cleanMaintenance({ categories: [...selected], retentionDays: retention }))}
          >
            {busy ? '正在清理…' : '一键安全清理'}
          </button>
        </div>
        <h3>历史回收快照</h3>
        <ul className="gb-maint-snapshots">
          {(scan?.snapshots ?? []).map(snapshot => (
            <li key={snapshot.id}>
              <span>
                <strong>{snapshotLabel(snapshot.at)}</strong>
                <small>{formatMaintenanceBytes(snapshot.totalBytes)} · {snapshot.restorable ? '可撤回' : '已还原或不可撤回'}</small>
              </span>
              <span className="gb-maint-snapshot-actions">
                <button
                  type="button"
                  className="gb-inline-btn"
                  disabled={busy || !snapshot.restorable}
                  onClick={() => void run(() => client.undoMaintenance(snapshot.id))}
                >
                  一键撤回还原
                </button>
                <button
                  type="button"
                  className="gb-inline-btn"
                  disabled={busy}
                  onClick={() => {
                    if (pendingPurge !== snapshot.id) {
                      setPendingPurge(snapshot.id);
                      return;
                    }
                    setPendingPurge(null);
                    void run(() => client.purgeMaintenanceSnapshot(snapshot.id));
                  }}
                >
                  {pendingPurge === snapshot.id ? '确认彻底删除' : '彻底删除快照'}
                </button>
              </span>
            </li>
          ))}
          {(scan?.snapshots.length ?? 0) === 0 && !loading ? <li>没有可撤回的清理记录。</li> : null}
        </ul>
        {error ? <p className="gb-pref-error" role="alert">{error}</p> : null}
      </div>
    </div>
  );
};
