import { useEffect, useMemo, useRef, useState } from 'react';
import type { PricingModelRow, PricingSheet, RevalueMode, RevaluePreview } from '@omnibox/shared';
import type { OmniBoxApiClient } from '../api/omniboxClient';
import { useModalFocusTrap } from '../lib/useModalFocusTrap';

export function PricingFeedModal({
  open,
  onClose,
  client,
  privacyMasked = true,
  onLedgerChanged,
}: {
  privacyMasked?: boolean;
  onLedgerChanged?: () => void;
  open: boolean;
  onClose: () => void;
  client: OmniBoxApiClient;
}) {
  const [sheet, setSheet] = useState<PricingSheet | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<{ mode: RevalueMode; data: RevaluePreview } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState({ input: '', output: '', cached: '', cacheWrite: '' });
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(open, dialogRef);

  const load = async () => {
    const next = await client.fetchPricing();
    setSheet(next);
    return next;
  };

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError('');
    setPreview(null);
    client.fetchPricing().then(next => { if (!cancelled) setSheet(next); }).catch(reason => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : '无法读取价格基准');
    });
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { cancelled = true; window.removeEventListener('keydown', onKey); };
  }, [open, client]);

  const models = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (sheet?.models ?? []).filter(row => !needle || row.model.includes(needle) || row.displayName.toLowerCase().includes(needle));
  }, [sheet, query]);

  if (!open) return null;

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setPreview(null);
    setNotice('');
    setError('');
    try { await task(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败'); }
    finally { setBusy(false); }
  };

  const beginEdit = (row: PricingModelRow) => {
    setEditing(row.model);
    setDraft({
      input: String(row.input),
      output: String(row.output),
      cached: String(row.cached),
      cacheWrite: row.cacheWrite == null ? '' : String(row.cacheWrite),
    });
  };

  return (
    <div role="presentation" className="gb-modal-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.45)', zIndex: 40, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }} onMouseDown={onClose}>
      <div ref={dialogRef} tabIndex={-1} className="gb-modal-surface" role="dialog" aria-modal="true" aria-labelledby="pricing-feed-title" onMouseDown={event => event.stopPropagation()} style={{ width: 'min(920px, 100%)', maxHeight: 'min(760px, 100%)', overflow: 'auto', background: 'var(--bg-panel, #fff)', color: 'var(--text-primary, #1d1d1f)', borderRadius: 14, padding: 16, boxShadow: '0 16px 50px rgba(0,0,0,0.2)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <h2 id="pricing-feed-title" style={{ margin: 0, fontSize: 16 }}>价格基准</h2>
          <span style={{ flex: 1 }} />
          <button type="button" className="gb-inline-btn" onClick={onClose}>关闭</button>
        </div>
        <p style={{ margin: '8px 0', fontSize: 12, color: 'var(--text-secondary, #62626b)' }}>
          自定义费率只影响之后的重估。已锁定的历史费用不会因为改价被清空。
          {sheet ? ` 当前版本 ${sheet.version}${sheet.checkedAt ? ` · 核对于 ${sheet.checkedAt.slice(0, 10)}` : ''}` : ''}
        </p>
        {sheet?.stale ? <p role="status" style={{ color: 'var(--gb-warning, #B45309)', fontSize: 12 }}>价格基准已超过 30 天未核对。</p> : null}
        {sheet?.warnings.map(warning => <p key={warning} role="status" style={{ color: 'var(--gb-warning, #B45309)', fontSize: 12, margin: '4px 0' }}>{warning}</p>)}
        {sheet?.pending.length ? (
          <div style={{ border: '1px solid rgba(217,119,6,0.35)', borderRadius: 8, padding: 8, marginBottom: 8 }}>
            <strong style={{ fontSize: 13 }}>待定价模型</strong>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12 }}>
              {sheet.pending.slice(0, 8).map(model => <li key={model.id}>{model.displayName}（{model.id}）</li>)}
            </ul>
          </div>
        ) : null}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
          <button type="button" className="gb-inline-btn" disabled={busy} onClick={() => void run(async () => { setPreview({ mode: 'unpriced_only', data: await client.previewRevalue('unpriced_only') }); })}>补算未计价</button>
          <button type="button" className="gb-inline-btn" disabled={busy} onClick={() => void run(async () => { setPreview({ mode: 'force_all', data: await client.previewRevalue('force_all') }); })}>重估全部</button>
          <button type="button" className="gb-inline-btn" disabled={busy || !sheet?.rollback.available} onClick={() => void run(async () => { await client.rollbackRevalue(); onLedgerChanged?.(); setNotice('已撤回上次重估。'); setPreview(null); await load(); })}>撤回上次重估</button>
          <button type="button" className="gb-inline-btn" disabled={busy} onClick={() => void run(async () => { const result = await client.syncPricing(); setNotice(result.message); setSheet(result.sheet); })}>检查更新</button>
          <button type="button" className="gb-inline-btn" disabled={busy} onClick={() => void run(async () => { setSheet(await client.restorePricing()); setNotice('已恢复内置价格'); setEditing(null); })}>恢复内置价格</button>
        </div>
        {preview ? (
          <div style={{ background: 'rgba(37,99,235,0.06)', borderRadius: 8, padding: 8, marginBottom: 8 }}>
            <p style={{ margin: 0, fontSize: 13 }}>{privacyMasked ? `变更 ${preview.data.changedCount} 条，仍无法计价 ${preview.data.unpricedCount} 条。金额已隐藏。` : preview.data.summary}</p>
            {!privacyMasked && preview.data.diffs.slice(0, 6).map(diff => (
              <p key={diff.id} style={{ margin: '4px 0', fontSize: 12 }}>{diff.model}：{diff.beforeUsd ?? '未计价'} → {diff.afterUsd ?? '未计价'}</p>
            ))}
            <button type="button" className="gb-inline-btn gb-inline-btn-primary" disabled={busy || preview.data.changedCount === 0} onClick={() => void run(async () => {
              if (!preview.data.previewId) throw new Error('请更新本机服务并重新预览');
              const result = await client.applyRevalue(preview.mode, preview.data.previewId);
              if (result.applied) onLedgerChanged?.();
              setNotice(result.applied ? '已写入重估结果，可撤回。' : '没有需要更新的记录。');
              setPreview(null);
              await load();
            })}>确认写入</button>
            <button type="button" className="gb-inline-btn" disabled={busy} onClick={() => setPreview(null)}>取消</button>
          </div>
        ) : null}
        {notice ? <p role="status" style={{ fontSize: 12 }}>{notice}</p> : null}
        {error ? <p role="alert" style={{ color: 'var(--gb-danger, #B91C1C)', fontSize: 12 }}>{error}</p> : null}
        <label style={{ display: 'block', fontSize: 12, margin: '8px 0' }}>
          搜索模型
          <input value={query} onChange={event => setQuery(event.target.value)} style={{ display: 'block', width: '100%', marginTop: 4, padding: '6px 8px' }} />
        </label>
        <div style={{ overflow: 'auto', maxHeight: 360 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>{['模型', '输入', '输出', '缓存读', '缓存写', '来源', ''].map(label => <th key={label} style={{ textAlign: 'left', padding: 4 }}>{label}</th>)}</tr>
            </thead>
            <tbody>
              {models.slice(0, 80).map(row => (
                <tr key={row.model} style={{ borderTop: '1px solid rgba(0,0,0,0.06)' }}>
                  <td style={{ padding: 4 }}>{row.displayName}<div style={{ color: 'var(--text-secondary, #6e6e73)' }}>{row.model}{row.stale ? ' · 已过期' : ''}</div></td>
                  {editing === row.model ? (
                    <>
                      {(['input', 'output', 'cached', 'cacheWrite'] as const).map(key => (
                        <td key={key} style={{ padding: 4 }}><input aria-label={key} value={draft[key]} onChange={event => setDraft(current => ({ ...current, [key]: event.target.value }))} style={{ width: 72 }} /></td>
                      ))}
                      <td style={{ padding: 4 }}>自定义</td>
                      <td style={{ padding: 4 }}>
                        <button type="button" className="gb-inline-btn" disabled={busy} onClick={() => void run(async () => {
                          setSheet(await client.savePricingOverride({
                            model: row.model,
                            input: Number(draft.input),
                            output: Number(draft.output),
                            cached: Number(draft.cached),
                            ...(draft.cacheWrite.trim() ? { cacheWrite: Number(draft.cacheWrite) } : {}),
                          }));
                          setEditing(null);
                          setNotice('已保存自定义费率');
                        })}>保存</button>
                      </td>
                    </>
                  ) : (
                    <>
                      <td style={{ padding: 4 }}>{row.input}</td>
                      <td style={{ padding: 4 }}>{row.output}</td>
                      <td style={{ padding: 4 }}>{row.cached}</td>
                      <td style={{ padding: 4 }}>{row.cacheWrite ?? '—'}</td>
                      <td style={{ padding: 4 }}>{row.custom ? '自定义' : row.source === 'remote' ? '远端' : '内置'}</td>
                      <td style={{ padding: 4, whiteSpace: 'nowrap' }}>
                        <button type="button" className="gb-inline-btn" onClick={() => beginEdit(row)}>编辑</button>
                        {row.custom ? <button type="button" className="gb-inline-btn" disabled={busy} onClick={() => void run(async () => { setSheet(await client.savePricingOverride({ model: row.model, clear: true })); setNotice('已清除自定义费率'); })}>重置</button> : null}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
