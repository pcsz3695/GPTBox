import React, { useEffect, useRef, useState } from 'react';
import { GptBoxBrandIcon } from '../components/ModelProviderIcon';
import {
  isTauriDesktopRuntime,
  invokeCheckForUpdates,
  invokeCopyEnvironmentDiagnostics,
  invokeGetAppMetadata,
  invokeGetLaunchPreferences,
  invokeOpenDataDir,
  invokeOpenExternalUrl,
  invokeSetAutoCheckUpdates,
  type DesktopAppMetadata,
  type DesktopLaunchPreferences,
  type DesktopUpdateCheck,
} from '../lib/tauriBridge';

const PREVIEW_VERSION = '0.1.0';

export interface AboutViewProps {
  checkTick?: number;
  onUpdateAvailable?: (available: boolean) => void;
}

function SwitchButton({
  checked,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`gb-switch${checked ? ' is-on' : ''}`}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
    >
      <span className="gb-switch-thumb" />
    </button>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard?.writeText) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function previewDiagnostics(): string {
  return `GPTBox ${PREVIEW_VERSION}\n目标应用: ChatGPT 正式版\n运行环境: 浏览器预览\n`;
}

export const AboutView: React.FC<AboutViewProps> = ({ checkTick = 0, onUpdateAvailable }) => {
  const desktop = isTauriDesktopRuntime();
  const [metadata, setMetadata] = useState<DesktopAppMetadata | null>(null);
  const [prefs, setPrefs] = useState<DesktopLaunchPreferences | null>(null);
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);
  const [runtimeNotice, setRuntimeNotice] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [update, setUpdate] = useState<DesktopUpdateCheck | null>(null);
  const mounted = useRef(true);
  const checkingRef = useRef(false);
  const onUpdateAvailableRef = useRef(onUpdateAvailable);
  onUpdateAvailableRef.current = onUpdateAvailable;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const applyUpdate = (next: DesktopUpdateCheck | null) => {
    if (!mounted.current) return;
    setUpdate(next);
    setUpdateNotice(next?.message ?? null);
    onUpdateAvailableRef.current?.(next?.status === 'update_available');
  };

  const runCheck = async () => {
    if (checkingRef.current) return;
    if (!desktop) {
      applyUpdate({
        status: 'offline',
        currentVersion: PREVIEW_VERSION,
        latestVersion: null,
        releaseUrl: null,
        notes: null,
        sha256: null,
        message: '当前是浏览器预览。请在 GPTBox 桌面应用中检查更新。',
      });
      return;
    }
    checkingRef.current = true;
    if (mounted.current) {
      setChecking(true);
      setUpdateNotice('正在检查最新版本…');
    }
    try {
      const result = await invokeCheckForUpdates();
      applyUpdate(
        result ?? {
          status: 'offline',
          currentVersion: metadata?.version ?? PREVIEW_VERSION,
          latestVersion: null,
          releaseUrl: null,
          notes: null,
          sha256: null,
          message: '暂时无法获取更新信息，当前版本可以继续使用。请检查网络后再试。',
        },
      );
    } finally {
      checkingRef.current = false;
      if (mounted.current) setChecking(false);
    }
  };

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void (async () => {
      const [meta, stored] = await Promise.all([
        invokeGetAppMetadata(),
        invokeGetLaunchPreferences(),
      ]);
      if (!active) return;
      if (meta) setMetadata(meta);
      if (stored) setPrefs(stored);
      if (stored?.autoCheckUpdates && checkTick === 0) void runCheck();
    })();
    return () => {
      active = false;
    };
    // 只在进入关于页时读取一次；手动检查由 checkTick 触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktop]);

  useEffect(() => {
    if (checkTick > 0) void runCheck();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkTick]);

  const version = metadata?.version ?? PREVIEW_VERSION;
  const subtitle = metadata
    ? `版本 ${version} · ${metadata.os} · ${metadata.arch}`
    : `版本 ${version} · 浏览器预览`;

  const toggleAutoCheck = async () => {
    if (!prefs) return;
    const previous = prefs;
    const next = !prefs.autoCheckUpdates;
    setPrefs({ ...prefs, autoCheckUpdates: next });
    try {
      const saved = await invokeSetAutoCheckUpdates(next);
      if (mounted.current) setPrefs(saved);
    } catch (err) {
      if (mounted.current) {
        setPrefs(previous);
        setUpdateNotice(err instanceof Error ? err.message : '设置暂时没有保存，请稍候再试。');
      }
    }
  };

  return (
    <section className="gb-settings" aria-label="关于 GPTBox">
      <div className="gb-pref-card">
        <div className="gb-pref-row" style={{ gap: 14 }}>
          <GptBoxBrandIcon size={46} className="gb-about-badge" />
          <div className="gb-pref-copy">
            <strong style={{ fontSize: 16, fontWeight: 700, letterSpacing: '-0.02em' }}>GPTBox</strong>
            <span title={subtitle}>{subtitle}</span>
          </div>
          <button
            type="button"
            className="gb-inline-btn gb-inline-btn-primary"
            disabled={checking}
            onClick={() => void runCheck()}
          >
            {checking ? '正在检查…' : '检查更新'}
          </button>
        </div>

        {updateNotice || update?.notes || update?.releaseUrl ? (
          <div className="gb-diagnostic" role="status" style={{ marginTop: 12 }}>
            {updateNotice ? <div style={{ fontWeight: update?.status === 'update_available' ? 600 : 500, color: update?.status === 'update_available' ? 'var(--gb-text)' : undefined }}>{updateNotice}</div> : null}
            {update?.notes ? <div style={{ marginTop: 4 }}>{update.notes}</div> : null}
            {update?.releaseUrl ? (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="gb-inline-btn"
                  onClick={() => {
                    const url = update.releaseUrl ?? '';
                    void invokeOpenExternalUrl(url).then((opened) => {
                      if (opened) return;
                      void copyText(url).then((copied) => {
                        if (mounted.current) setUpdateNotice(copied ? '已复制发布页链接。' : url);
                      });
                    });
                  }}
                >
                  更新日志 ↗
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="gb-pref-divider" />

        <div className="gb-pref-row">
          <div className="gb-pref-copy">
            <strong>自动检查更新</strong>
          </div>
          <SwitchButton
            checked={prefs?.autoCheckUpdates === true}
            disabled={!desktop || !prefs}
            label="自动检查更新"
            onToggle={() => void toggleAutoCheck()}
          />
        </div>
      </div>

      <div className="gb-pref-group">
        <h2 className="gb-pref-heading">运行信息</h2>
        <div className="gb-pref-card">
          <div className="gb-pref-row" aria-label="目标应用：ChatGPT 正式版">
            <div className="gb-pref-copy">
              <strong>目标应用</strong>
            </div>
            <span style={{ color: 'var(--gb-secondary)', fontSize: 12.5, fontWeight: 500, flexShrink: 0 }}>
              ChatGPT 正式版
            </span>
          </div>

          <div className="gb-pref-divider" />

          <div className="gb-pref-row" style={{ flexWrap: 'wrap' }}>
            <div className="gb-pref-copy">
              <strong>GPTBox 数据目录</strong>
              <span
                title={metadata?.dataDir ?? '桌面应用中可查看 GPTBox 数据目录'}
                style={{ fontFamily: metadata?.dataDir ? 'var(--font-mono)' : undefined }}
              >
                {metadata?.dataDir ?? '桌面应用中可查看 GPTBox 数据目录'}
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="gb-inline-btn"
                disabled={!desktop || !metadata?.dataDir}
                onClick={() => {
                  void invokeOpenDataDir()
                    .then(() => {
                      if (mounted.current) setRuntimeNotice('已在访达中显示数据目录。');
                    })
                    .catch((err: unknown) => {
                      if (mounted.current) {
                        setRuntimeNotice(err instanceof Error ? err.message : '暂时无法打开数据目录。');
                      }
                    });
                }}
              >
                在访达中显示
              </button>
              <button
                type="button"
                className="gb-inline-btn"
                disabled={!metadata?.dataDir}
                onClick={() => {
                  const path = metadata?.dataDir;
                  if (!path) return;
                  void copyText(path).then((copied) => {
                    if (mounted.current) setRuntimeNotice(copied ? '已复制目录路径。' : path);
                  });
                }}
              >
                复制目录路径
              </button>
            </div>
          </div>

          <div className="gb-pref-divider" />

          <div className="gb-pref-row">
            <div className="gb-pref-copy">
              <strong>环境与版本信息</strong>
            </div>
            <button
              type="button"
              className="gb-inline-btn"
              onClick={() => {
                void (async () => {
                  if (!desktop) {
                    const text = previewDiagnostics();
                    await copyText(text);
                    if (mounted.current) setRuntimeNotice(text);
                    return;
                  }
                  try {
                    const payload = await invokeCopyEnvironmentDiagnostics();
                    if (!payload) {
                      if (mounted.current) setRuntimeNotice('暂时无法准备环境与版本信息。');
                      return;
                    }
                    const brandedText = payload.text.replace(/^OmniBox\b/m, 'GPTBox');
                    if (payload.copied) {
                      if (mounted.current) setRuntimeNotice('已复制版本与环境信息。');
                    } else {
                      const copied = await copyText(brandedText);
                      if (mounted.current) setRuntimeNotice(copied ? '已复制版本与环境信息。' : brandedText);
                    }
                  } catch (err) {
                    if (mounted.current) {
                      setRuntimeNotice(err instanceof Error ? err.message : '暂时无法复制版本与环境信息。');
                    }
                  }
                })();
              }}
            >
              复制版本与环境信息
            </button>
          </div>

          {runtimeNotice ? <p className="gb-diagnostic" role="status">{runtimeNotice}</p> : null}
        </div>
      </div>
    </section>
  );
};
