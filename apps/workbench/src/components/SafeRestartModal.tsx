import React, { useEffect, useRef, useState } from 'react';
import type { HostId } from '@omnibox/shared';
import { HOST_META_MAP } from '../lib/privacyMask';

export interface SafeRestartModalProps {
  host: HostId | null;
  statusText?: string | null;
  onClose: () => void;
  onConfirmRestart: (host: HostId) => Promise<void>;
}

export const SafeRestartModal: React.FC<SafeRestartModalProps> = ({
  host,
  statusText,
  onClose,
  onConfirmRestart,
}) => {
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;

  useEffect(() => {
    setErrorMsg(null);
    if (!host) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cardRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submittingRef.current) {
        event.preventDefault();
        closeRef.current();
      }
      if (event.key === 'Tab') {
        const buttons = Array.from(cardRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (!first) { event.preventDefault(); return; }
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previousFocus?.focus();
    };
  }, [host]);

  if (!host) return null;
  const meta = HOST_META_MAP[host];
  const title = host === 'cursor-grok' ? 'Cursor' : meta.shortTitle;

  const handleConfirm = async () => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onConfirmRestart(host);
      onClose();
    } catch (error) {
      const diagnostic = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
      setErrorMsg(diagnostic || '尚未完成安全重启。请确认已保存当前工作，再试一次。');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-busy={submitting}
      aria-labelledby="safe-restart-title"
    >
      <div className="modal-card" ref={cardRef}>
        <div className="modal-header">
          <span className="badge badge-amber">需要你确认</span>
          <h3 id="safe-restart-title">安全重启 {title} 以开启对话连接</h3>
        </div>

        <div className="modal-body">
          <p className="muted-note">
            请先保存 {title} 中未保存的工作。确认后 GPTBox 将温和请求应用退出并带调试端口重新打开，自动开启对话状态栏 (HUD)。
          </p>
          {submitting && (
            <div className="alert-box alert-warn" role="status" aria-live="polite">
              {statusText || `正在安全重启 ${title} 并等待连接就绪（最长 10 秒）…`}
            </div>
          )}
          {errorMsg && <div className="alert-box alert-error" role="alert">{errorMsg}</div>}
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onClose}
            disabled={submitting}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleConfirm()}
            disabled={submitting}
          >
            {submitting ? '正在重启并连接…' : `安全重启 ${title}`}
          </button>
        </div>
      </div>
    </div>
  );
};
