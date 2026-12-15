import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { HostId, GPTBoxStateSnapshot, ProxyMode, ProxyStatus, RefreshMode } from '@gptbox/shared';
import { GPTBoxApiClient, type InterfaceSettingKey, type WorkbenchSettings } from '../api/gptboxClient';
import { MaintenanceModal, formatMaintenanceBytes } from '../components/MaintenanceModal';
import { maskDiagnosticText } from '../lib/privacyMask';
import {
  chatgptDesktopName,
  isWindowsDesktop,
  invokeGetLaunchPreferences,
  invokeSetAutoOpenChatgpt,
  invokeSetHideDockWhenClosed,
  invokeSetLaunchAtLogin,
  isAutoOpenChatgptEnabled,
  isTauriDesktopRuntime,
  type DesktopLaunchPreferences,
} from '../lib/tauriBridge';
import type { HostRestartFeedback, HostRestartProgress } from './OverviewHostsView';

export interface MoreDiagnosticsViewProps {
  stateSnapshot: GPTBoxStateSnapshot;
  privacyMasked: boolean;
  onTogglePrivacy: () => void;
  interfaceSettings: WorkbenchSettings;
  onChangeInterfaceSetting: (key: InterfaceSettingKey, enabled: boolean) => Promise<void>;
  onChangeRefreshMode: (mode: RefreshMode) => Promise<void>;
  connectionLive: boolean;
  reconnecting?: boolean;
  lastSyncError: string | null;
  loopbackBaseUrl: string;
  onRetry: () => void;
  authBaseInput: string;
  authTokenInput: string;
  authError: string;
  onAuthBaseChange: (value: string) => void;
  onAuthTokenChange: (value: string) => void;
  onApplyAuth: (event: React.FormEvent) => void;
  onRequestSafeRestart: (host: HostId) => void;
  restartingHosts?: Partial<Record<HostId, HostRestartProgress>>;
  restartFeedback?: Partial<Record<HostId, HostRestartFeedback>>;
  loadProxy?: () => Promise<ProxyStatus>;
  saveProxy?: (body: { mode: ProxyMode; manualUrl?: string }) => Promise<ProxyStatus>;
  onOpenPricing?: () => void;
}

function PrefIcon({ tint, children }: { tint: string; children: React.ReactNode }) {
  return <span className={`gb-pref-icon ${tint}`} aria-hidden="true">{children}</span>;
}

function PrefSwitch({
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

function AsyncPrefSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean | undefined;
  disabled: boolean;
  label: string;
  onChange: (enabled: boolean) => Promise<void>;
}) {
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const available = typeof checked === 'boolean';

  const toggle = async () => {
    if (disabled || !available || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      await onChange(!checked);
    } catch (err) {
      const message = err instanceof Error ? err.message.trim() : String(err);
      setError(message || '暂未确认保存，请稍后重试。');
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  return (
    <div className="gb-pref-control-stack">
      <PrefSwitch
        checked={checked === true}
        disabled={disabled || !available || saving}
        label={saving ? `${label}，正在保存` : label}
        onToggle={() => void toggle()}
      />
      {error ? <p className="gb-pref-error" role="alert">{error}</p> : null}
    </div>
  );
}

export const MoreDiagnosticsView: React.FC<MoreDiagnosticsViewProps> = ({
  stateSnapshot,
  privacyMasked,
  onTogglePrivacy,
  interfaceSettings,
  onChangeInterfaceSetting,
  onChangeRefreshMode,
  connectionLive,
  reconnecting = false,
  lastSyncError,
  loopbackBaseUrl,
  onRetry,
  authBaseInput,
  authTokenInput,
  authError,
  onAuthBaseChange,
  onAuthTokenChange,
  onApplyAuth,
  onRequestSafeRestart,
  restartingHosts,
  restartFeedback,
  loadProxy,
  saveProxy,
  onOpenPricing,
}) => {
  const desktop = isTauriDesktopRuntime();
  const windows = isWindowsDesktop();
  const appName = chatgptDesktopName();
  const [prefs, setPrefs] = useState<DesktopLaunchPreferences | null>(null);
  const [desktopNote, setDesktopNote] = useState<string | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    void invokeGetLaunchPreferences().then((stored) => {
      if (active && stored) setPrefs(stored);
    });
    return () => {
      active = false;
    };
  }, [desktop]);

  const updateDesktopPref = async (
    optimistic: Partial<DesktopLaunchPreferences>,
    save: () => Promise<DesktopLaunchPreferences>,
  ) => {
    const previous = prefs;
    setDesktopNote(null);
    setPrefs((curr) => (curr ? { ...curr, ...optimistic } : curr));
    try {
      const saved = await save();
      if (mounted.current) setPrefs(saved);
    } catch (err) {
      if (mounted.current) {
        setPrefs(previous);
        setDesktopNote(err instanceof Error ? err.message : '桌面设置暂未保存，请稍后再试。');
      }
    }
  };

  const [proxy, setProxy] = useState<ProxyStatus | null>(null);
  const [proxyMode, setProxyMode] = useState<ProxyMode>('off');
  const [manualUrl, setManualUrl] = useState('');
  const [proxyError, setProxyError] = useState('');
  const [proxyBusy, setProxyBusy] = useState(false);
  const manualDirty = useRef(false);

  useEffect(() => {
    if (!connectionLive || !loadProxy) return;
    let cancelled = false;
    loadProxy()
      .then((status) => {
        if (cancelled) return;
        setProxy(status);
        setProxyMode(status.mode);
        setManualUrl(status.manualUrl);
        manualDirty.current = false;
        setProxyError('');
      })
      .catch(() => {
        if (!cancelled) setProxyError('暂时无法读取代理设置');
      });
    return () => {
      cancelled = true;
    };
  }, [connectionLive, loadProxy]);

  const applyProxy = async (mode: ProxyMode, url?: string) => {
    if (!saveProxy) return;
    setProxyBusy(true);
    setProxyError('');
    try {
      const status = await saveProxy(
        mode === 'manual'
          ? { mode, ...(manualDirty.current ? { manualUrl: url ?? manualUrl } : {}) }
          : { mode },
      );
      setProxy(status);
      setProxyMode(status.mode);
      setManualUrl(status.manualUrl);
      manualDirty.current = false;
      if (
        status.status === 'invalid_manual_url' ||
        status.status === 'system_pac_unsupported' ||
        status.status === 'system_socks_unsupported' ||
        status.status === 'unconfigured'
      ) {
        setProxyError(status.message);
      }
    } catch (reason) {
      setProxyError(reason instanceof Error ? reason.message : '代理设置未能保存');
    } finally {
      setProxyBusy(false);
    }
  };

  const [showServiceAdvanced, setShowServiceAdvanced] = useState(false);
  const [showAuth, setShowAuth] = useState(false);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  const [maintenanceEpoch, setMaintenanceEpoch] = useState(0);
  const [maintenancePill, setMaintenancePill] = useState<{ label: string; reclaimable: boolean } | null>(null);

  const maintenanceClient = useMemo(() => {
    if (!/^[0-9a-f]{64}$/.test(authTokenInput)) return null;
    try {
      return new GPTBoxApiClient({ baseUrl: loopbackBaseUrl, accessToken: authTokenInput });
    } catch {
      return null;
    }
  }, [authTokenInput, loopbackBaseUrl]);

  useEffect(() => {
    if (!connectionLive || !maintenanceClient) {
      setMaintenancePill(null);
      return;
    }
    let cancelled = false;
    maintenanceClient
      .fetchMaintenanceScan()
      .then((scan) => {
        if (!cancelled) {
          setMaintenancePill(
            scan.releasableBytes > 0
              ? { label: `可释放 ${formatMaintenanceBytes(scan.releasableBytes)}`, reclaimable: true }
              : { label: '状态良好', reclaimable: false },
          );
        }
      })
      .catch(() => {
        if (!cancelled) setMaintenancePill(null);
      });
    return () => {
      cancelled = true;
    };
  }, [connectionLive, maintenanceClient, maintenanceEpoch]);

  const hudSubtitle = !connectionLive
    ? '连接 GPTBox 本机服务后可调整对话状态栏'
    : typeof interfaceSettings.hudEnabled !== 'boolean'
      ? '暂未读取到设置，请稍后重新连接'
      : `在 ${appName} 工作区输入框下方显示轮次、Token、速率与上下文水位`;

  const codexHost = stateSnapshot.hosts.find((item) => item.host === 'codex');
  const codexRestartProgress = restartingHosts?.codex;
  const codexRestartFeedback = restartFeedback?.codex;
  const showCodexRestartRow = Boolean(
    (codexHost?.installed && codexHost.running && codexHost.needsSafeRestartForCdp && !codexHost.cdpConnected) ||
      codexRestartProgress ||
      codexRestartFeedback,
  );
  const codexRestartSubtitle =
    codexRestartProgress?.message ||
    codexRestartFeedback?.message ||
    `${appName} 当前未开启调试端口，安全重启后可在工作区显示对话状态栏`;

  const proxySubtitle =
    proxy?.status === 'active' && proxy.effectiveUrl
      ? `当前生效：${proxy.effectiveUrl}（${appName} 已共享代理）`
      : proxy?.message && proxy.mode !== 'off'
        ? proxy.message
        : `为 ${appName} 与 GPTBox 共享 HTTP/HTTPS 代理，无需开启 TUN 模式`;

  const launchDescription = windows
    ? '打开 GPTBox 时自动启动 ChatGPT，并开启本机调试端口'
    : '打开 GPTBox 时静默驻留菜单栏，并自动拉起带调试端口的 ChatGPT';

  const autoOpenChatgpt = isAutoOpenChatgptEnabled(prefs);
  const serviceExpanded = !connectionLive || showServiceAdvanced;
  const maskedSyncError = lastSyncError ? maskDiagnosticText(lastSyncError, privacyMasked) : null;

  return (
    <div className="gb-settings">
      <section className="gb-pref-group" aria-label="ChatGPT 增强">
        <h2 className="gb-pref-heading">ChatGPT 增强</h2>
        <div className="gb-pref-card">
          <div className="gb-pref-row">
            <PrefIcon tint="gb-tint-indigo">
              <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                <rect x="1.25" y="2.25" width="13.5" height="9.2" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <path d="M5.2 13.6h5.6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </PrefIcon>
            <div className="gb-pref-copy">
              <strong>对话状态栏</strong>
              <span title={hudSubtitle}>{hudSubtitle}</span>
            </div>
            <AsyncPrefSwitch
              checked={interfaceSettings.hudEnabled}
              disabled={!connectionLive}
              label="对话状态栏"
              onChange={(enabled) => onChangeInterfaceSetting('hudEnabled', enabled)}
            />
          </div>

          {showCodexRestartRow ? (
            <>
              <div className="gb-pref-divider" />
              <div className="gb-pref-row">
                <PrefIcon tint="gb-tint-orange">
                  <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                    <path d="M13.2 8a5.2 5.2 0 1 1-1.4-3.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                    <path d="M12.2 2.6v2.8H9.4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </PrefIcon>
                <div className="gb-pref-copy">
                  <strong>安全重启以连接</strong>
                  <span title={codexRestartSubtitle}>{codexRestartSubtitle}</span>
                </div>
                <button
                  type="button"
                  className="gb-inline-btn"
                  disabled={Boolean(codexRestartProgress)}
                  onClick={() => onRequestSafeRestart('codex')}
                >
                  {codexRestartProgress ? '正在安全重启…' : '安全重启以连接'}
                </button>
              </div>
            </>
          ) : null}
        </div>
      </section>

      <section className="gb-pref-group" aria-label="配额与计费">
        <h2 className="gb-pref-heading">配额与计费</h2>
        <div className="gb-pref-card">
          <div className="gb-pref-row">
            <PrefIcon tint="gb-tint-blue">
              <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                <circle cx="8" cy="8.2" r="5.3" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <path d="M8 5.2V8.3l2.1 1.3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </PrefIcon>
            <div className="gb-pref-copy">
              <strong>配额刷新间隔</strong>
              <span title="本地读取当前 ChatGPT 在线账号配额；仅手动时零后台刷新">
                本地读取当前 ChatGPT 在线账号配额；仅手动时零后台刷新
              </span>
            </div>
            <div className="gb-segment" role="radiogroup" aria-label="配额刷新间隔">
              <button
                type="button"
                role="radio"
                aria-checked={stateSnapshot.refreshMode === 'adaptive'}
                className={stateSnapshot.refreshMode === 'adaptive' ? 'is-active' : ''}
                disabled={!connectionLive}
                onClick={() => void onChangeRefreshMode('adaptive')}
              >
                自适应
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={stateSnapshot.refreshMode === 'manual_only'}
                className={stateSnapshot.refreshMode === 'manual_only' ? 'is-active' : ''}
                disabled={!connectionLive}
                onClick={() => void onChangeRefreshMode('manual_only')}
              >
                仅手动
              </button>
            </div>
          </div>

          <div className="gb-pref-divider" />

          <div className="gb-pref-row">
            <PrefIcon tint="gb-tint-teal">
              <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                <path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8z" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <circle cx="8" cy="8" r="1.8" fill="none" stroke="currentColor" strokeWidth="1.3" />
              </svg>
            </PrefIcon>
            <div className="gb-pref-copy">
              <strong>隐私模式</strong>
              <span title="隐藏账号邮箱、会话标识与费用金额">隐藏账号邮箱、会话标识与费用金额</span>
            </div>
            <PrefSwitch checked={privacyMasked} label="隐私模式" onToggle={onTogglePrivacy} />
          </div>

          <div className="gb-pref-divider" />

          <div className="gb-pref-row">
            <PrefIcon tint="gb-tint-green">
              <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                <path d="M8 2.2v11.6M10.8 4.8c0-1.1-1.2-1.8-2.8-1.8s-2.8.7-2.8 1.8 1 1.6 2.8 2 2.8.9 2.8 2-1.2 1.9-2.8 1.9-2.8-.8-2.8-1.9" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </PrefIcon>
            <div className="gb-pref-copy">
              <strong>价格基准与重估</strong>
              <span title="同步公开 OpenAI / GPT 模型费率、自定义单价或补算历史账单">
                同步公开 OpenAI / GPT 模型费率、自定义单价或补算历史账单
              </span>
            </div>
            <button
              type="button"
              className="gb-inline-btn"
              disabled={!onOpenPricing}
              onClick={onOpenPricing}
            >
              价格基准…
            </button>
          </div>
        </div>
      </section>

      <section className="gb-pref-group" aria-label="网络">
        <h2 className="gb-pref-heading">网络</h2>
        <div className="gb-pref-card">
          <div className="gb-pref-row">
            <PrefIcon tint="gb-tint-blue">
              <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                <path d="M2 11.5h12M4.2 8.8c1.8-1.8 5.8-1.8 7.6 0M6.2 6.2c3.2-2.4 6.4 0 6.4 0" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                <circle cx="8" cy="12.2" r="0.8" fill="currentColor" />
              </svg>
            </PrefIcon>
            <div className="gb-pref-copy">
              <strong>代理转发（免 TUN）</strong>
              <span title={proxySubtitle}>{proxySubtitle}</span>
            </div>
            <div className="gb-segment" role="radiogroup" aria-label="代理转发（免 TUN）">
              {([
                ['off', '关闭'],
                ['system', '跟随系统'],
                ['manual', '手动指定'],
              ] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  role="radio"
                  aria-checked={proxyMode === mode}
                  className={proxyMode === mode ? 'is-active' : ''}
                  disabled={!connectionLive || proxyBusy || !saveProxy}
                  onClick={() => {
                    setProxyMode(mode);
                    setProxyError('');
                    if (mode !== 'manual') void applyProxy(mode);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {proxyMode === 'manual' ? (
            <>
              <div className="gb-pref-divider" />
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void applyProxy('manual', manualUrl);
                }}
                style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingLeft: 39 }}
              >
                <input
                  type="text"
                  aria-label="手动代理地址"
                  placeholder="http://127.0.0.1:7890"
                  value={manualUrl}
                  style={{ flex: '1 1 220px', minHeight: 28, padding: '4px 9px', borderRadius: 8 }}
                  onChange={(event) => {
                    manualDirty.current = true;
                    setManualUrl(event.target.value);
                  }}
                />
                <button type="submit" className="gb-inline-btn gb-inline-btn-primary" disabled={!connectionLive || proxyBusy}>
                  应用
                </button>
              </form>
            </>
          ) : null}
          {proxyError ? (
            <p className="gb-diagnostic" role="alert" style={{ color: 'var(--gb-danger, #b91c1c)' }}>
              {proxyError}
            </p>
          ) : null}
        </div>
      </section>

      <section className="gb-pref-group" aria-label="通用与维护">
        <h2 className="gb-pref-heading">通用与维护</h2>
        <div className="gb-pref-card">
          {!windows && (
            <>
              <div className="gb-pref-row">
                <PrefIcon tint="gb-tint-blue">
                  <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                    <path d="M8 2.2v5.4M4.4 4.3a5.2 5.2 0 1 0 7.2 0" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
                  </svg>
                </PrefIcon>
                <div className="gb-pref-copy">
                  <strong>登录时启动</strong>
                  <span title="登录 macOS 时自动在菜单栏驻留">登录 macOS 时自动在菜单栏驻留</span>
                </div>
                <PrefSwitch
                  checked={prefs?.launchAtLogin === true}
                  disabled={!desktop || !prefs}
                  label="登录时启动"
                  onToggle={() => {
                    if (!prefs) return;
                    const next = !prefs.launchAtLogin;
                    void updateDesktopPref({ launchAtLogin: next }, () => invokeSetLaunchAtLogin(next));
                  }}
                />
              </div>

              <div className="gb-pref-divider" />
            </>
          )}

          <div className="gb-pref-row">
            <PrefIcon tint="gb-tint-green">
              <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                <path d="M6.2 3.2H3.4A1.2 1.2 0 0 0 2.2 4.4v8.2A1.2 1.2 0 0 0 3.4 13.8h8.2a1.2 1.2 0 0 0 1.2-1.2V9.8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                <path d="M8.2 2.2h5.6v5.6M13.6 2.4 7.2 8.8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </PrefIcon>
            <div className="gb-pref-copy">
              <strong>启动时自动打开 ChatGPT</strong>
              <span title={launchDescription}>{launchDescription}</span>
            </div>
            <PrefSwitch
              checked={autoOpenChatgpt}
              disabled={!desktop || !prefs}
              label="启动时自动打开 ChatGPT"
              onToggle={() => {
                if (!prefs) return;
                const next = !autoOpenChatgpt;
                void updateDesktopPref(
                  { autoOpenChatgpt: next, autoOpenAntigravity: next },
                  () => invokeSetAutoOpenChatgpt(next),
                );
              }}
            />
          </div>

          {!windows && (
            <>
              <div className="gb-pref-divider" />

              <div className="gb-pref-row">
                <PrefIcon tint="gb-tint-indigo">
                  <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                    <rect x="2.2" y="3.2" width="11.6" height="9.6" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
                    <path d="M4.8 10.6h6.4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                  </svg>
                </PrefIcon>
                <div className="gb-pref-copy">
                  <strong>关闭窗口隐藏 Dock 图标</strong>
                  <span title="关闭主窗口后仅保留菜单栏图标">关闭主窗口后仅保留菜单栏图标</span>
                </div>
                <PrefSwitch
                  checked={prefs?.hideDockWhenClosed !== false && desktop}
                  disabled={!desktop || !prefs}
                  label="关闭窗口隐藏 Dock 图标"
                  onToggle={() => {
                    if (!prefs) return;
                    const next = !prefs.hideDockWhenClosed;
                    void updateDesktopPref({ hideDockWhenClosed: next }, () => invokeSetHideDockWhenClosed(next));
                  }}
                />
              </div>
            </>
          )}
          {desktopNote ? <p className="gb-diagnostic" role="alert">{desktopNote}</p> : null}

          <div className="gb-pref-divider" />

          <div className="gb-pref-row">
            <PrefIcon tint="gb-tint-teal">
              <svg viewBox="0 0 16 16" width="13.5" height="13.5">
                <rect x="2" y="3" width="12" height="10" rx="1.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
                <path d="M2 6.2h12M5 9.2h6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </PrefIcon>
            <div className="gb-pref-copy">
              <strong>存储与维护</strong>
              <span title="一键释放运行缓存与超期日志，登录态与对话完好保留">
                一键释放运行缓存与超期日志，登录态与对话完好保留
              </span>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
              {maintenancePill ? (
                <span className={`badge ${maintenancePill.reclaimable ? 'badge-blue' : 'badge-green'}`}>
                  {maintenancePill.label}
                </span>
              ) : null}
              <button
                type="button"
                className="gb-inline-btn"
                disabled={!connectionLive || !maintenanceClient}
                onClick={() => setMaintenanceOpen(true)}
              >
                管理存储…
              </button>
            </div>
          </div>

          <div className="gb-pref-divider" />

          <div className="gb-pref-row gb-service-row" style={{ minHeight: 28 }}>
            <span style={{ width: 28, height: 28, flex: '0 0 28px', display: 'grid', placeItems: 'center' }} aria-hidden="true">
              <span
                className={`status-dot ${connectionLive ? 'status-dot-live' : 'status-dot-offline'}`}
                style={{ width: 8, height: 8 }}
              />
            </span>
            <div className="gb-pref-copy">
              <strong style={{ fontSize: 12.5, fontWeight: connectionLive ? 550 : 600, color: connectionLive ? 'var(--gb-secondary)' : 'var(--gb-text)' }}>
                {connectionLive ? '本机服务已连接' : '本机服务未连接'}
              </strong>
              {!connectionLive ? (
                <span title={maskedSyncError || '尚未连接本机服务，请点击重新连接'}>
                  {maskedSyncError || '尚未连接本机服务，请点击重新连接'}
                </span>
              ) : showServiceAdvanced ? (
                <span title={loopbackBaseUrl}>{loopbackBaseUrl}</span>
              ) : null}
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
              {serviceExpanded ? (
                <>
                  <button
                    type="button"
                    className="gb-inline-btn"
                    disabled={reconnecting}
                    onClick={onRetry}
                  >
                    {reconnecting ? '正在重连…' : '重新连接'}
                  </button>
                  <button
                    type="button"
                    className="gb-inline-btn"
                    aria-expanded={showAuth}
                    onClick={() => setShowAuth((value) => !value)}
                  >
                    {showAuth ? '收起连接口令' : '填写连接口令'}
                  </button>
                </>
              ) : null}
              {connectionLive ? (
                <button
                  type="button"
                  className="gb-inline-btn"
                  aria-expanded={showServiceAdvanced}
                  style={{ height: 22, padding: '0 8px', fontSize: 11, color: 'var(--gb-secondary)' }}
                  onClick={() => {
                    setShowServiceAdvanced((prev) => {
                      if (prev) setShowAuth(false);
                      return !prev;
                    });
                  }}
                >
                  高级
                </button>
              ) : null}
            </div>
          </div>

          {!connectionLive && maskedSyncError ? (
            <p className="gb-diagnostic" role="status">{maskedSyncError}</p>
          ) : null}

          {serviceExpanded && showAuth ? (
            <form className="gb-auth-form" onSubmit={onApplyAuth} style={{ paddingLeft: 39 }}>
              <label>
                <span>本地服务地址</span>
                <input
                  type="text"
                  value={authBaseInput}
                  onChange={(event) => onAuthBaseChange(event.target.value)}
                />
              </label>
              <label>
                <span>连接口令</span>
                <input
                  type="password"
                  pattern="[0-9a-f]{64}"
                  title="请输入 64 位小写十六进制口令"
                  value={authTokenInput}
                  onChange={(event) => onAuthTokenChange(event.target.value)}
                />
              </label>
              {authError ? <p role="alert">{authError}</p> : null}
              <button type="submit" className="gb-inline-btn gb-inline-btn-primary">保存并重连</button>
            </form>
          ) : null}
        </div>
      </section>

      {maintenanceOpen && maintenanceClient ? (
        <MaintenanceModal
          client={maintenanceClient}
          onClose={() => {
            setMaintenanceOpen(false);
            setMaintenanceEpoch((value) => value + 1);
          }}
        />
      ) : null}
    </div>
  );
};
