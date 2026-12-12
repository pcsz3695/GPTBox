import { useEffect, useMemo, useRef, useState } from 'react';
import type { HostId, UsageEventsPage, UsageLedgerRecord } from '@gptbox/shared';
import type { LedgerEventsQuery } from '../api/gptboxClient';
import { useModalFocusTrap } from '../lib/useModalFocusTrap';
import { CopyModelIdButton } from './ModelProviderIcon';

const PAGE_SIZE = 50;

export const OUTPUT_SPEED_HINT = '只统计有对应计时的正文输出或原生流式输出，不含等待时间。';

/** A record's billable output may include tokens outside the timed interval. */
export function outputSpeedSample(record: UsageLedgerRecord) {
  const tps = record?.tokensPerSecond;
  const output = record?.speedOutputTokens ?? record?.tokens?.output;
  if (typeof tps !== 'number' || !Number.isFinite(tps) || tps <= 0 || !Number.isSafeInteger(output) || output <= 0) return null;
  const seconds = output / tps;
  return Number.isFinite(seconds) && seconds > 0 ? { tps, output, seconds } : null;
}

const EFFORT_LABEL: Record<string, string> = {
  none: '无',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
  unspecified: '未指定',
};

export function effortLabel(effort?: string): string {
  const key = (effort || 'unspecified').trim().toLowerCase();
  return EFFORT_LABEL[key] ?? effort ?? '未指定';
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatWhen(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '时间未知';
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatCount(value: number | undefined): string {
  return Math.max(0, Math.round(value || 0)).toLocaleString('zh-CN');
}

function formatUsd(value: number | null | undefined, masked: boolean): string {
  if (masked) return '$•.••';
  if (value == null || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (value !== 0 && abs < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function eventTime(record: UsageLedgerRecord): number {
  return record.finishedAtMs > 0 ? record.finishedAtMs : record.startedAtMs;
}

export interface RequestLogModalProps {
  open: boolean;
  onClose: () => void;
  privacyMasked?: boolean;
  initialHost?: HostId | 'all';
  windowKind?: string;
  from?: string;
  to?: string;
  includeSubagents?: boolean;
  clientSource?: 'all' | 'cli' | 'desktop';
  fallbackRecords?: UsageLedgerRecord[];
  fetchEvents?: (query: LedgerEventsQuery) => Promise<UsageEventsPage>;
}

export function RequestLogModal(props: RequestLogModalProps) {
  if (!props.open) return null;
  const { windowKind, from, to, includeSubagents, clientSource } = props;
  return <RequestLog key={JSON.stringify([windowKind, from, to, includeSubagents, clientSource])} {...props} />;
}

type PageRequest = Pick<LedgerEventsQuery, 'snapshotAtMs' | 'ledgerRevision'> & { page: number };

function RequestLog({
  open,
  onClose,
  privacyMasked = false,
  windowKind,
  from,
  to,
  includeSubagents,
  clientSource = 'all',
  fallbackRecords = [],
  fetchEvents,
}: RequestLogModalProps) {
  const [draft, setDraft] = useState('');
  const [model, setModel] = useState('');
  const [request, setRequest] = useState<PageRequest>({ page: 0 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<(UsageEventsPage & { page: number }) | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(open, dialogRef);

  function filter(next: string) {
    if (next === model) return;
    setModel(next);
    setResult(null);
    setRequest({ page: 0 });
  }

  useEffect(() => {
    if (draft.trim() === model) return;
    const timer = window.setTimeout(() => filter(draft.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [draft, model]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!fetchEvents) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    void fetchEvents({
      host: 'codex',
      window: from && to ? undefined : windowKind,
      from,
      to,
      model: model || undefined,
      includeSubagents,
      clientSource,
      offset: request.page * PAGE_SIZE,
      limit: PAGE_SIZE,
      freezeInserts: true,
      ledgerRevision: request.ledgerRevision,
      snapshotAtMs: request.snapshotAtMs,
    })
      .then((pageResult) => {
        if (cancelled) return;
        setResult({ ...pageResult, page: request.page });
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setError(reason instanceof Error ? reason.message : '读取请求记录失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchEvents, windowKind, from, to, includeSubagents, clientSource, model, request]);

  const localItems = useMemo(() => {
    const needle = model.toLowerCase();
    return fallbackRecords.filter((record) => {
      if (record.host !== 'codex') return false;
      if (includeSubagents === false && record.isSubagent) return false;
      if (clientSource !== 'all' && record.clientSource !== clientSource) return false;
      if (needle && !String(record.model || '').toLowerCase().includes(needle)) return false;
      return true;
    });
  }, [fallbackRecords, includeSubagents, clientSource, model]);

  const remote = Boolean(fetchEvents);
  // Keep the last successful page and its number together if a request fails.
  const page = remote ? result?.page ?? 0 : request.page;
  const navigate = (next: number) => setRequest({
    page: next, ledgerRevision: result?.ledgerRevision, snapshotAtMs: result?.snapshotAtMs,
  });
  const items = remote
    ? (result?.items ?? []).filter((item) => !item.host || item.host === 'codex')
    : localItems.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const total = remote ? (result?.total ?? 0) : localItems.length;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const hasMore = remote ? Boolean(result?.hasMore) : (page + 1) * PAGE_SIZE < localItems.length;
  const start = total === 0 ? 0 : page * PAGE_SIZE + 1;
  const end = total === 0 ? 0 : page * PAGE_SIZE + items.length;

  return (
    <div
      className="gb-modal-backdrop"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 40,
        background: 'rgba(20, 20, 24, 0.42)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gb-request-log"
        role="dialog"
        aria-modal="true"
        aria-label="请求明细"
        style={{
          width: 'min(1040px, 100%)',
          maxHeight: 'min(720px, 100%)',
          overflow: 'auto',
          background: 'var(--bg-panel, #fff)',
          color: 'var(--text-primary, #242426)',
          borderRadius: 16,
          border: '0.5px solid var(--border-subtle, #e6e6ea)',
          boxShadow: 'var(--shadow-popover, 0 18px 48px rgba(0,0,0,0.2))',
          padding: 16,
        }}
      >
        <header style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <h2 style={{ margin: 0, fontSize: 16 }}>请求明细</h2>
          <span className="gb-muted" style={{ fontSize: 12, color: 'var(--text-secondary, #6e6e73)' }}>
            ChatGPT / Codex 本机账本
          </span>
          <span style={{ flex: 1 }} />
          {remote && (
            <button type="button" className="gb-inline-btn" disabled={loading} onClick={() => setRequest({ page: 0 })}>
              刷新明细
            </button>
          )}
          <button type="button" className="gb-btn" onClick={onClose}>
            完成
          </button>
        </header>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
          <input
            className="gb-log-search"
            aria-label="搜索请求模型"
            placeholder="搜索模型（如 gpt-5.4、o3…）"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            style={{
              flex: '1 1 200px',
              minHeight: 32,
              borderRadius: 8,
              border: '0.5px solid var(--border-strong, #c7c7cc)',
              background: 'var(--bg-input, #fff)',
              color: 'inherit',
              padding: '4px 10px',
              font: 'inherit',
            }}
          />
          {draft && (
            <button
              type="button"
              className="gb-inline-btn"
              aria-label="清除搜索筛选"
              onClick={() => {
                setDraft('');
                filter('');
              }}
            >
              清除筛选
            </button>
          )}
        </div>

        <p className="gb-muted" role="status" style={{ margin: '10px 0', color: 'var(--text-secondary, #6e6e73)', fontSize: 12 }}>
          {error
            ? `读取请求记录失败：${error}`
            : loading
              ? '正在读取请求记录…'
              : total === 0
                ? model
                  ? '筛选无结果'
                  : '当前时间范围暂无请求记录'
                : `共 ${total.toLocaleString('zh-CN')} 条 · 当前 ${start}–${end} 条`}
        </p>

        <div style={{ overflowX: 'auto' }}>
          <table className="gb-log-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
            <thead>
              <tr>
                {['时间', '模型', '未缓存输入', '缓存读取', '缓存写入', '输出', '思考', '输出速率', '等效费用'].map((label) => (
                  <th key={label} title={label === '输出速率' ? OUTPUT_SPEED_HINT : undefined} style={{ textAlign: 'left', padding: '6px 8px', borderBottom: '0.5px solid var(--border-subtle, #e6e6ea)', whiteSpace: 'nowrap', fontWeight: 650 }}>
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {items.map((record) => {
                const tokens = record.tokens;
                const sample = outputSpeedSample(record);
                const speedTitle = sample
                  ? `本次计入 ${formatCount(sample.output)} 个输出 Token。${OUTPUT_SPEED_HINT}`
                  : `本次没有有效计时样本。${OUTPUT_SPEED_HINT}`;
                return (
                  <tr key={`${record.host}:${record.accountScopeId}:${record.id}`}>
                    <td style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{formatWhen(eventTime(record))}</td>
                    <td style={{ padding: '6px 8px', minWidth: 168 }}>
                      <CopyModelIdButton modelId={record.model || 'unknown'} host="codex" masked={privacyMasked}>
                        <span style={{ minWidth: 0 }}>
                          <strong style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {privacyMasked ? '•••' : record.model || 'unknown'}
                          </strong>
                          <span style={{ color: 'var(--text-secondary, #6e6e73)' }}>
                            {effortLabel(record.effort)}
                            {record.clientSource ? ` · ${record.clientSource === 'cli' ? 'CLI' : '桌面端'}` : ''}
                          </span>
                        </span>
                      </CopyModelIdButton>
                    </td>
                    <td style={{ padding: '6px 8px' }}>{formatCount(tokens?.uncachedInput)}</td>
                    <td style={{ padding: '6px 8px' }}>{formatCount(tokens?.cacheRead)}</td>
                    <td style={{ padding: '6px 8px' }}>{formatCount(tokens?.cacheWrite)}</td>
                    <td style={{ padding: '6px 8px' }}>{formatCount(tokens?.output)}</td>
                    <td style={{ padding: '6px 8px' }}>{formatCount(tokens?.reasoningOutput)}</td>
                    <td title={speedTitle} style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>
                      {sample ? `${sample.tps.toFixed(1)} tok/s` : '—'}
                    </td>
                    <td style={{ padding: '6px 8px' }}>{formatUsd(record.estimatedUsd, privacyMasked)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <footer style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12 }}>
          <button type="button" className="gb-inline-btn" disabled={page <= 0 || loading} onClick={() => navigate(page - 1)}>
            上一页
          </button>
          <span aria-label="请求明细页码" style={{ fontSize: 12, color: 'var(--text-secondary, #6e6e73)', fontVariantNumeric: 'tabular-nums' }}>
            第 {page + 1} / {pageCount} 页
          </span>
          <button type="button" className="gb-inline-btn" disabled={!hasMore || loading} onClick={() => navigate(page + 1)}>
            下一页
          </button>
        </footer>
      </div>
    </div>
  );
}
