import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  HostCapability,
  HostConnectionState,
  HostId,
  GPTBoxStateSnapshot,
  ProxyMode,
  RefreshMode,
  UsageLedgerRecord,
} from '@gptbox/shared';
import {
  DEFAULT_INTERFACE_SETTINGS,
  GPTBoxApiClient,
  resolveInitialLoopbackConfig,
  type InterfaceSettingKey,
  type LedgerEventsQuery,
  type LedgerTableSummary,
  type TrayLedgerSummaries,
  type WorkbenchSettings,
} from './api/gptboxClient';
import {
  QuotaLedgerView,
  type CustomDateRange,
  type LedgerFocusSection,
  type LedgerQuery,
  type UsageClientSourceFilter,
  type UsageWindowRange,
} from './views/QuotaLedgerView';
import {
  EMPTY_LEDGER_RECORDS,
  EMPTY_STATE_SNAPSHOT,
} from './data/sandboxFallback';
import { SafeRestartModal } from './components/SafeRestartModal';
import { PricingFeedModal } from './components/PricingFeedModal';
import { GptBoxBrandIcon } from './components/ModelProviderIcon';
import {
  TrayPopoverSurface,
  normalizeTrayTab,
  type TrayLedgerStatus,
  type TrayTabKey,
} from './components/TrayPopoverSurface';
import {
  OverviewHostsView,
  type HostRestartFeedback,
  type HostRestartProgress,
} from './views/OverviewHostsView';
import { MoreDiagnosticsView } from './views/MoreDiagnosticsView';
import { AboutView } from './views/AboutView';
import {
  HOST_META_MAP,
  formatServiceDisconnectReason,
  isRoutineRestartPromptError,
  quotaTone,
} from './lib/privacyMask';
import {
  hideCurrentTauriWindow,
  invokeEnsureSidecarRunning,
  invokeOpenDesktopHost,
  invokeOpenWorkbenchWindow,
  invokeProbeAllHosts,
  invokeSafeRestartHostForCdp,
  invokeSetTrayAttention,
  isCurrentTauriWindowVisible,
  isTauriDesktopRuntime,
  subscribeTauriEvent,
} from './lib/tauriBridge';

export type MainViewKey = 'overview' | 'ledger' | 'more' | 'about';

const LOCKED_HOST: HostId = 'codex';

function coerceMainView(view: string | null | undefined): MainViewKey | null {
  if (view === 'overview') return 'overview';
  if (view === 'ledger' || view === 'usage') return 'ledger';
  if (view === 'more' || view === 'settings') return 'more';
  if (view === 'about') return 'about';
  return null;
}

function shellWindowKind(windowRange: UsageWindowRange): LedgerQuery['window'] {
  if (windowRange === 'custom') return undefined;
  return windowRange === 'today' ? 'today' : windowRange;
}

function todayIso(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function readFocusSection(): LedgerFocusSection | null {
  if (typeof window === 'undefined') return null;
  const fromUrl = new URLSearchParams(window.location.search).get('section');
  const stored = (() => {
    try {
      return window.localStorage.getItem('gptbox.workbenchSection') ?? window.localStorage.getItem('omnibox.workbenchSection');
    } catch {
      return null;
    }
  })();
  const raw = fromUrl || stored;
  if (raw === 'quota' || raw === 'plan' || raw === 'cost' || raw === 'usage') return raw;
  return null;
}

function parseSurfaceMode(): { isTraySurface: boolean; initialTrayTab: TrayTabKey } {
  if (typeof window === 'undefined') {
    return { isTraySurface: false, initialTrayTab: 'codex' };
  }
  const params = new URLSearchParams(window.location.search);
  const surface = params.get('surface');
  const rawTab = params.get('tab');
  return {
    isTraySurface: surface === 'tray',
    initialTrayTab: normalizeTrayTab(rawTab),
  };
}

function mergeHostStates(
  baseHosts: HostConnectionState[],
  cdpHosts: HostConnectionState[],
  nativeProbes: Awaited<ReturnType<typeof invokeProbeAllHosts>>,
): HostConnectionState[] {
  const orderedIds: HostId[] = [];
  const pushId = (id: HostId) => {
    if (!orderedIds.includes(id)) orderedIds.push(id);
  };
  for (const h of baseHosts) pushId(h.host);
  for (const h of cdpHosts) pushId(h.host);
  if (nativeProbes) {
    for (const p of nativeProbes) pushId(p.host);
  }
  return orderedIds.map((hostId) => {
    const base = baseHosts.find((item) => item.host === hostId);
    const cdp = cdpHosts.find((item) => item.host === hostId);
    const probe = nativeProbes?.find((item) => item.host === hostId);
    const cdpConnected = Boolean(cdp ? cdp.cdpConnected : base?.cdpConnected);
    const installed = Boolean(probe?.installed || base?.installed || cdp?.installed || cdpConnected);
    const running = Boolean((probe ? probe.running : base?.running) || cdp?.running || cdpConnected);
    const portAlreadyOpen = Boolean(probe && probe.cdpLoopbackPort !== null && !probe.needsSafeRestartForCdp);
    const needsSafeRestartForCdp =
      !cdpConnected &&
      running &&
      !portAlreadyOpen &&
      Boolean(probe?.needsSafeRestartForCdp || cdp?.needsSafeRestartForCdp || base?.needsSafeRestartForCdp);
    const rawError = cdpConnected
      ? undefined
      : (cdp?.lastError ?? base?.lastError ?? probe?.lastError ?? undefined);
    const lastError = rawError && isRoutineRestartPromptError(rawError) ? undefined : rawError;
    const capabilities = (base?.capabilities ?? cdp?.capabilities ?? probe?.capabilities ?? []) as HostCapability[];
    return {
      host: hostId,
      installed,
      running,
      cdpConnected,
      needsSafeRestartForCdp,
      capabilities,
      ...(lastError ? { lastError } : {}),
    };
  });
}

function hostsFromProbes(
  nativeProbes: NonNullable<Awaited<ReturnType<typeof invokeProbeAllHosts>>>,
): HostConnectionState[] {
  return mergeHostStates([], [], nativeProbes);
}

function restartTitleForHost(host: HostId): string {
  return host === 'codex' ? 'ChatGPT.app' : HOST_META_MAP[host].shortTitle;
}

function restartProgress(host: HostId, phase: string, message: string): HostRestartProgress {
  return { host, phase, message, detail: message } as HostRestartProgress;
}

export const App: React.FC = () => {
  const { isTraySurface, initialTrayTab } = useMemo(parseSurfaceMode, []);
  const [client] = useState(() => new GPTBoxApiClient(resolveInitialLoopbackConfig()));
  const [pricingOpen, setPricingOpen] = useState(false);
  const loadProxy = useCallback(() => client.fetchProxy(), [client]);
  const saveProxy = useCallback((body: { mode: ProxyMode; manualUrl?: string }) => client.saveProxy(body), [client]);
  const fetchTrayPeriodSummary = useCallback(
    async (period: 'today' | '7d' | '30d' | 'all', signal?: AbortSignal) => {
      if (period === 'today' || period === '30d' || !nativeReady.current || connectionModeRef.current !== 'live') return null;
      return client.fetchLedgerSummary(period, 0, LOCKED_HOST, {}, { signal, limit: 1, trayOnly: true });
    },
    [client],
  );
  const [trayVisible, setTrayVisible] = useState(!isTauriDesktopRuntime());
  const surfaceVisible = useRef(!isTraySurface || !isTauriDesktopRuntime());
  surfaceVisible.current = !isTraySurface || trayVisible;
  const nativeReady = useRef(!isTauriDesktopRuntime());
  const [bootstrapping, setBootstrapping] = useState(isTauriDesktopRuntime);
  const syncRevision = useRef(0);
  const ledgerFetchRev = useRef(0);
  const ledgerPage = useRef(0);
  const ledgerQuery = useRef<LedgerQuery>({ offset: 0, host: LOCKED_HOST });
  const trayLedgerController = useRef<AbortController | null>(null);
  const connectionModeRef = useRef<'live' | 'offline_preview'>('offline_preview');
  const handleRefreshQuotasRef = useRef<(host?: HostId) => Promise<void>>(async () => {});
  const { baseUrl, accessToken } = client.getConfig();
  const initialViewParam =
    typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('view');

  const [activeView, setActiveView] = useState<MainViewKey>(
    () => coerceMainView(initialViewParam) ?? 'overview',
  );
  const [aboutCheckTick, setAboutCheckTick] = useState(() => {
    if (typeof window === 'undefined') return 0;
    return new URLSearchParams(window.location.search).get('action') === 'check-updates' ? 1 : 0;
  });
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [trayTab, setTrayTab] = useState<TrayTabKey>(initialTrayTab);
  const [windowRange, setWindowRange] = useState<UsageWindowRange>('today');
  const [customRange, setCustomRange] = useState<CustomDateRange>(() => {
    const today = todayIso();
    return { from: today, to: today };
  });
  const [includeSubagents, setIncludeSubagents] = useState(true);
  const [clientSource, setClientSource] = useState<UsageClientSourceFilter>('all');
  const effectiveIncludeSubagents = activeView === 'ledger' ? includeSubagents : true;
  const effectiveClientSource: UsageClientSourceFilter = activeView === 'ledger' ? clientSource : 'all';
  const [focusSection, setFocusSection] = useState<LedgerFocusSection | null>(readFocusSection);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const scanPending = useRef(false);
  const fetchEvents = useCallback((query: LedgerEventsQuery) =>
    client.fetchLedgerEvents({ ...query, host: LOCKED_HOST }), [client]);
  const [refreshingQuotas, setRefreshingQuotas] = useState(false);
  const [launchNote, setLaunchNote] = useState<string | null>(null);
  const [launchingChatgpt, setLaunchingChatgpt] = useState(false);
  const launchPending = useRef(false);

  ledgerQuery.current.window = shellWindowKind(windowRange);
  ledgerQuery.current.host = LOCKED_HOST;
  ledgerQuery.current.includeSubagents = effectiveIncludeSubagents;
  ledgerQuery.current.clientSource = effectiveClientSource;
  ledgerQuery.current.from = windowRange === 'custom' ? customRange.from : undefined;
  ledgerQuery.current.to = windowRange === 'custom' ? customRange.to : undefined;

  const [connectionMode, setConnectionMode] = useState<'live' | 'offline_preview'>('offline_preview');
  connectionModeRef.current = connectionMode;
  const [lastSyncError, setLastSyncError] = useState<string | null>(null);
  const [authBaseInput, setAuthBaseInput] = useState(() => client.getConfig().baseUrl);
  const [authTokenInput, setAuthTokenInput] = useState(() => client.getConfig().accessToken);
  const [authError, setAuthError] = useState('');

  const [stateSnapshot, setStateSnapshot] = useState<GPTBoxStateSnapshot>(EMPTY_STATE_SNAPSHOT);
  const [ledgerRecords, setLedgerRecords] = useState<UsageLedgerRecord[]>(EMPTY_LEDGER_RECORDS);
  const [trayLedgerSummaries, setTrayLedgerSummaries] = useState<TrayLedgerSummaries | null>(null);
  const [trayLedgerStatus, setTrayLedgerStatus] = useState<TrayLedgerStatus>('loading');
  const [, setLedgerOffset] = useState(0);
  const [totalRecords, setTotalRecords] = useState(0);
  const hadLiveData = useRef(false);
  const hasTrayDataRef = useRef(false);
  const ledgerCacheRef = useRef(
    new Map<string, Awaited<ReturnType<GPTBoxApiClient['fetchLedgerSummary']>>>(),
  );
  const contentRef = useRef<HTMLElement | null>(null);
  const [ledgerSummary, setLedgerSummary] = useState<LedgerTableSummary | null>(null);
  const [interfaceSettings, setInterfaceSettings] = useState<WorkbenchSettings>(DEFAULT_INTERFACE_SETTINGS);
  const settingsRevision = useRef(0);
  const pendingSettings = useRef(new Set<InterfaceSettingKey>());

  const [restartPromptHost, setRestartPromptHost] = useState<HostId | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const reconnectingRef = useRef(false);
  const mountedRef = useRef(true);
  const restartingLockRef = useRef(new Set<HostId>());
  const [restartingHosts, setRestartingHosts] = useState<Partial<Record<HostId, HostRestartProgress>>>({});
  const [restartFeedback, setRestartFeedback] = useState<Partial<Record<HostId, HostRestartFeedback>>>({});

  const reconcileConnectedFeedback = useCallback((hosts: HostConnectionState[]) => {
    setRestartFeedback((prev) => {
      let next: Partial<Record<HostId, HostRestartFeedback>> | null = null;
      for (const h of hosts) {
        const current = prev[h.host];
        if (h.cdpConnected && current && current.tone !== 'ok') {
          next ??= { ...prev };
          next[h.host] = {
            tone: 'ok',
            message: `${restartTitleForHost(h.host)} 对话状态栏已就绪。`,
          };
        }
      }
      return next ?? prev;
    });
  }, []);

  const syncFromLoopbackDaemon = useCallback(async () => {
    if (!nativeReady.current || !surfaceVisible.current) return;
    const revision = ++syncRevision.current;
    const rev = ++ledgerFetchRev.current;
    const settingsVersion = settingsRevision.current;
    const offset = ledgerPage.current;
    trayLedgerController.current?.abort();
    const trayController = isTraySurface ? new AbortController() : null;
    trayLedgerController.current = trayController;
    if (isTraySurface && !hasTrayDataRef.current) setTrayLedgerStatus('loading');

    const [stateOutcome, ledgerOutcome, cdpOutcome, settingsOutcome, probesOutcome, trayLedgerOutcome] =
      await Promise.allSettled([
        client.fetchState(),
        isTraySurface
          ? Promise.resolve(null)
          : client.fetchLedgerSummary(ledgerQuery.current.window, offset, LOCKED_HOST, ledgerQuery.current),
        client.fetchCdpStatus(),
        client.fetchSettings(),
        invokeProbeAllHosts(),
        trayController ? client.fetchTrayUsage(trayController.signal) : Promise.resolve(null),
      ]);

    if (revision !== syncRevision.current || !surfaceVisible.current) return;
    const nativeProbes = probesOutcome.status === 'fulfilled' ? probesOutcome.value : null;

    if (stateOutcome.status === 'fulfilled') {
      hadLiveData.current = true;
      const cdpHosts = cdpOutcome.status === 'fulfilled' ? cdpOutcome.value.hosts : [];
      const mergedHosts = mergeHostStates(stateOutcome.value.hosts, cdpHosts, nativeProbes);
      setStateSnapshot({
        ...stateOutcome.value,
        hosts: mergedHosts,
      });
      reconcileConnectedFeedback(mergedHosts);
      setConnectionMode('live');
      setLastSyncError(null);
    } else {
      if (nativeProbes && nativeProbes.length > 0) {
        setStateSnapshot((prev) => ({
          ...prev,
          hosts: hostsFromProbes(nativeProbes),
          quotas: hadLiveData.current ? prev.quotas : [],
        }));
      } else if (!hadLiveData.current) {
        setStateSnapshot((prev) => ({ ...prev, quotas: [] }));
      }
      setConnectionMode('offline_preview');
      const reason = stateOutcome.reason;
      setLastSyncError(reason instanceof Error ? reason.message : String(reason));
    }

    if (rev === ledgerFetchRev.current && ledgerOutcome.status === 'fulfilled' && ledgerOutcome.value) {
      const q = ledgerQuery.current;
      const cacheKey = `${q.window ?? ''}|${q.includeSubagents ? 1 : 0}|${q.clientSource ?? 'all'}|${q.from ?? ''}|${q.to ?? ''}`;
      ledgerCacheRef.current.set(cacheKey, ledgerOutcome.value);
      setLedgerRecords(ledgerOutcome.value.records);
      setLedgerOffset(offset);
      setTotalRecords(ledgerOutcome.value.totalRecords);
      setLedgerSummary(ledgerOutcome.value.summary);
      setLedgerError(null);
    } else if (!isTraySurface && rev === ledgerFetchRev.current && ledgerOutcome.status === 'rejected') {
      setLedgerError('用量读取失败，当前数据可能已过期，请刷新后重试。');
    }
    if (isTraySurface) {
      const ok = trayLedgerOutcome.status === 'fulfilled';
      hasTrayDataRef.current = ok && Boolean(trayLedgerOutcome.value);
      setTrayLedgerSummaries(ok ? trayLedgerOutcome.value : null);
      setTrayLedgerStatus(ok ? 'ready' : 'error');
    }

    if (settingsVersion === settingsRevision.current && pendingSettings.current.size === 0) {
      if (settingsOutcome.status === 'fulfilled') {
        setInterfaceSettings({
          ...settingsOutcome.value,
          hudEnabled:
            settingsOutcome.value.hudEnabled ??
            (cdpOutcome.status === 'fulfilled' ? cdpOutcome.value.hudEnabled : true),
        });
      }
    }
  }, [client, reconcileConnectedFeedback, isTraySurface]);

  const applyConfig = useCallback((config: { baseUrl: string; accessToken: string }) => {
    const prev = client.getConfig();
    const updated = client.updateConfig(config);
    const changed = prev.baseUrl !== updated.baseUrl || prev.accessToken !== updated.accessToken;
    setAuthBaseInput(updated.baseUrl);
    setAuthTokenInput(updated.accessToken);
    if (changed) {
      ledgerPage.current = 0;
      ledgerQuery.current = { ...ledgerQuery.current, offset: 0, host: LOCKED_HOST };
      ledgerCacheRef.current.clear();
      setLedgerSummary(null);
      setLedgerRecords(EMPTY_LEDGER_RECORDS);
      setTotalRecords(0);
      hasTrayDataRef.current = false;
      setTrayLedgerSummaries(null);
    }
    nativeReady.current = true;
  }, [client]);

  const connect = useCallback(async (isCurrent: () => boolean) => {
    if (!surfaceVisible.current) return;
    try {
      if (isTauriDesktopRuntime()) {
        const info = await invokeEnsureSidecarRunning();
        if (!isCurrent()) return;
        if (!info?.daemonRunning) throw new Error(info?.diagnostic || '本地服务尚未就绪');
        applyConfig(info);
      }
      nativeReady.current = true;
      if (isCurrent()) await syncFromLoopbackDaemon();
    } catch (err) {
      if (!isCurrent()) return;
      nativeReady.current = false;
      setConnectionMode('offline_preview');
      setLastSyncError(err instanceof Error ? err.message : String(err));
      const nativeProbes = await invokeProbeAllHosts();
      if (!isCurrent()) return;
      if (nativeProbes && nativeProbes.length > 0) {
        setStateSnapshot((prev) => ({
          ...prev,
          hosts: hostsFromProbes(nativeProbes),
          quotas: hadLiveData.current ? prev.quotas : [],
        }));
      }
    }
  }, [applyConfig, syncFromLoopbackDaemon]);

  useEffect(() => {
    let active = true;
    void connect(() => active).finally(() => {
      if (active) setBootstrapping(false);
    });
    return () => {
      active = false;
    };
  }, [connect, trayVisible]);

  useEffect(() => {
    let unlistenVisibility: (() => void) | undefined;
    let unlistenTab: (() => void) | undefined;
    let unlistenRefresh: (() => void) | undefined;
    let unlistenView: (() => void) | undefined;
    let unlistenAbout: (() => void) | undefined;
    let unlistenSettings: (() => void) | undefined;
    let unlistenUpdates: (() => void) | undefined;
    let active = true;

    if (isTraySurface) {
      let visibilityRevision = 0;
      void subscribeTauriEvent<boolean>('gptbox://tray-visibility', (visible) => {
        visibilityRevision += 1;
        surfaceVisible.current = visible;
        setTrayVisible(visible);
        if (!visible) {
          syncRevision.current += 1;
          trayLedgerController.current?.abort();
        }
      }).then(async (fn) => {
        if (!active) {
          fn?.();
          return;
        }
        unlistenVisibility = fn;
        const revision = visibilityRevision;
        const visible = await isCurrentTauriWindowVisible();
        if (active && revision === visibilityRevision && visible !== null) setTrayVisible(visible);
      });
    }

    void subscribeTauriEvent<string>('gptbox://workbench-view', (view) => {
      const next = coerceMainView(view);
      if (next) setActiveView(next);
    }).then((fn) => {
      if (active) unlistenView = fn;
      else fn?.();
    });

    void subscribeTauriEvent<unknown>('open-about', () => {
      setActiveView('about');
    }).then((fn) => {
      if (active) unlistenAbout = fn;
      else fn?.();
    });

    void subscribeTauriEvent<unknown>('open-settings', () => {
      setActiveView('more');
    }).then((fn) => {
      if (active) unlistenSettings = fn;
      else fn?.();
    });

    void subscribeTauriEvent<unknown>('check-updates', () => {
      setActiveView('about');
      setAboutCheckTick((tick) => tick + 1);
    }).then((fn) => {
      if (active) unlistenUpdates = fn;
      else fn?.();
    });

    void subscribeTauriEvent<{ tab?: string }>('gptbox://tray-tab', (payload) => {
      if (typeof payload?.tab === 'string') setTrayTab(normalizeTrayTab(payload.tab));
    }).then((fn) => {
      if (active) unlistenTab = fn;
      else fn?.();
    });

    void subscribeTauriEvent<unknown>('gptbox://refresh-quotas', () => {
      void handleRefreshQuotasRef.current(LOCKED_HOST);
    }).then((fn) => {
      if (active) unlistenRefresh = fn;
      else fn?.();
    });

    return () => {
      active = false;
      unlistenVisibility?.();
      unlistenView?.();
      unlistenAbout?.();
      unlistenSettings?.();
      unlistenUpdates?.();
      unlistenTab?.();
      unlistenRefresh?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [alertEpoch, setAlertEpoch] = useState(0);
  useEffect(() => {
    if (isTraySurface || !isTauriDesktopRuntime()) return;
    const displayTime = Date.now();
    const codexQuotas = stateSnapshot.quotas.filter((q) => q.host === LOCKED_HOST);
    const quotaAlert = codexQuotas.some((quota) =>
      connectionMode === 'live' && quota.status === 'ok' && quota.windows.some((window) => {
        if (window.resetAtIso && !(Date.parse(window.resetAtIso) > displayTime)) return false;
        const tone = quotaTone(window.remainingFraction);
        return tone === 'warning' || tone === 'critical';
      }),
    );
    const diagnosticAlert = stateSnapshot.hosts
      .filter((host) => host.host === LOCKED_HOST)
      .some((host) => Boolean(host.lastError));
    const alert = quotaAlert || diagnosticAlert || updateAvailable;
    const tooltip = !alert
      ? 'GPTBox'
      : quotaAlert && updateAvailable
        ? 'GPTBox · 有配额与更新提醒'
        : quotaAlert
          ? 'GPTBox · ChatGPT 配额低于预警'
          : updateAvailable
            ? 'GPTBox · 有可用更新'
            : 'GPTBox · 有连接诊断提醒';
    void invokeSetTrayAttention(alert, tooltip);
    if (!quotaAlert) return;
    const deadlines = codexQuotas.flatMap(q => q.windows.map(w => Date.parse(w.resetAtIso ?? '')))
      .filter(at => at > displayTime);
    if (!deadlines.length) return;
    const timer = window.setTimeout(() => setAlertEpoch(n => n + 1),
      Math.min(2_147_483_647, Math.min(...deadlines) - displayTime + 1));
    return () => window.clearTimeout(timer);
  }, [isTraySurface, stateSnapshot.hosts, stateSnapshot.quotas, updateAvailable, alertEpoch, connectionMode]);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState !== 'visible' || !surfaceVisible.current) return;
      if (connectionMode !== 'live') {
        void connect(() => true);
        return;
      }
      void syncFromLoopbackDaemon();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [connectionMode, connect, syncFromLoopbackDaemon]);

  useEffect(() => {
    if (connectionMode !== 'live' || !surfaceVisible.current) return;
    const controller = new AbortController();
    let update = 0;
    const onEvent = (name: string) => {
      if (controller.signal.aborted || !surfaceVisible.current) return;
      if (name === 'cdp') {
        const revision = syncRevision.current;
        void Promise.all([client.fetchCdpStatus(), invokeProbeAllHosts()])
          .then(([status, nativeProbes]) => {
            if (controller.signal.aborted || revision !== syncRevision.current || !surfaceVisible.current) return;
            if (Array.isArray(status.hosts) && status.hosts.length > 0) {
              setStateSnapshot((prev) => {
                const merged = mergeHostStates(prev.hosts, status.hosts, nativeProbes);
                reconcileConnectedFeedback(merged);
                return { ...prev, hosts: merged };
              });
            }
            if (typeof status.hudEnabled === 'boolean') {
              setInterfaceSettings((prev) => ({ ...prev, hudEnabled: prev.hudEnabled ?? status.hudEnabled }));
            }
          })
          .catch(() => {});
        return;
      }
      if (['index', 'settings', 'quotas', 'refresh-error'].includes(name)) {
        if (name === 'index') {
          ledgerCacheRef.current.clear();
          if (scanPending.current) return;
        }
        if (document.visibilityState !== 'visible' && name !== 'refresh-error') return;
        window.clearTimeout(update);
        update = window.setTimeout(() => void syncFromLoopbackDaemon(), 80);
      }
    };
    const listen = () => {
      void client
        .subscribe(controller.signal, onEvent)
        .catch(() => {})
        .finally(() => {
          if (controller.signal.aborted) return;
          syncRevision.current += 1;
          trayLedgerController.current?.abort();
          setConnectionMode('offline_preview');
          setLastSyncError('本地服务连接已断开，正在重新连接。');
        });
    };
    listen();
    return () => {
      controller.abort();
      window.clearTimeout(update);
    };
  }, [connectionMode, baseUrl, accessToken, client, syncFromLoopbackDaemon, reconcileConnectedFeedback, trayVisible]);

  useEffect(() => {
    if (bootstrapping || connectionMode === 'live' || !surfaceVisible.current) return;
    let active = true;
    let timer = 0;
    let attempts = 0;
    const retry = () => {
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempts++, 5));
      timer = window.setTimeout(() => {
        void connect(() => active && surfaceVisible.current).finally(() => {
          if (active && connectionModeRef.current !== 'live') retry();
        });
      }, delay);
    };
    retry();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [bootstrapping, connectionMode, connect, trayVisible]);

  const handleTogglePrivacy = async () => {
    const nextVal = !stateSnapshot.privacyMasked;
    setStateSnapshot((prev) => ({ ...prev, privacyMasked: nextVal }));
    try {
      await client.updateSettings({ privacyMasked: nextVal });
      if (document.visibilityState === 'visible') {
        await syncFromLoopbackDaemon();
      }
    } catch {
      // 离线时只改本机开关
    }
  };

  const handleChangeRefreshMode = async (mode: RefreshMode) => {
    setStateSnapshot((prev) => ({ ...prev, refreshMode: mode }));
    try {
      await client.updateSettings({ refreshMode: mode });
    } catch {
      // 离线时只改本机开关
    }
  };

  const handleChangeInterfaceSetting = async (key: InterfaceSettingKey, enabled: boolean) => {
    if (connectionMode !== 'live') throw new Error('请重新连接后再调整设置。');
    if (pendingSettings.current.has(key)) throw new Error('设置正在保存，请稍候。');
    const previousValue = interfaceSettings[key];
    pendingSettings.current.add(key);
    settingsRevision.current += 1;
    setInterfaceSettings((prev) => ({ ...prev, [key]: enabled }));
    try {
      const saved = await client.updateSettings({ [key]: enabled });
      const confirmed = typeof saved[key] === 'boolean' ? saved : await client.fetchSettings();
      if (confirmed[key] !== enabled) throw new Error('暂未确认保存，请稍后重试。');
      setInterfaceSettings((prev) => ({ ...prev, ...confirmed, [key]: enabled }));
    } catch (err) {
      setInterfaceSettings((prev) => ({ ...prev, [key]: previousValue }));
      throw err;
    } finally {
      pendingSettings.current.delete(key);
      settingsRevision.current += 1;
    }
  };

  const reloadLedger = useCallback(async () => {
    ledgerCacheRef.current.clear();
    await syncFromLoopbackDaemon();
  }, [syncFromLoopbackDaemon]);

  const refreshUsage = useCallback(async () => {
    if (scanPending.current) return;
    scanPending.current = true;
    setScanning(true);
    try {
      await client.refreshUsage(LOCKED_HOST);
      await reloadLedger();
    } catch {
      setLedgerError('本机用量扫描失败，显示的数据可能已过期，请重试。');
      if (isTraySurface) setTrayLedgerStatus('error');
    } finally {
      scanPending.current = false;
      setScanning(false);
    }
  }, [client, isTraySurface, reloadLedger]);

  const handleRefreshQuotas = async (host: HostId = LOCKED_HOST) => {
    if (!surfaceVisible.current) return;
    if (connectionModeRef.current !== 'live') {
      await connect(() => true);
      return;
    }
    setRefreshingQuotas(true);
    try {
      const revision = ++syncRevision.current;
      const [updated, cdpStatus, nativeProbes] = await Promise.all([
        client.refreshQuotas(host),
        client.fetchCdpStatus().catch(() => null),
        invokeProbeAllHosts(),
      ]);
      if (revision !== syncRevision.current) return;
      if (updated) {
        const merged = mergeHostStates(updated.hosts, cdpStatus?.hosts ?? [], nativeProbes);
        setStateSnapshot({
          ...updated,
          hosts: merged,
        });
        reconcileConnectedFeedback(merged);
        setConnectionMode('live');
        setLastSyncError(null);
      }
      if (!updated || isTraySurface) await syncFromLoopbackDaemon();
    } catch (err) {
      setLastSyncError(err instanceof Error ? err.message : String(err));
      await connect(() => true);
    } finally {
      setRefreshingQuotas(false);
    }
  };
  handleRefreshQuotasRef.current = handleRefreshQuotas;

  const handleConfirmSafeRestart = async (host: HostId) => {
    const title = restartTitleForHost(host);
    if (restartingLockRef.current.has(host)) {
      throw new Error(`${title} 正在安全重启中，请稍候。`);
    }
    restartingLockRef.current.add(host);
    setRestartFeedback((prev) => {
      if (!(host in prev)) return prev;
      const next = { ...prev };
      delete next[host];
      return next;
    });
    setRestartingHosts((prev) => ({
      ...prev,
      [host]: restartProgress(host, 'restarting', `正在退出并重新打开 ${title}…`),
    }));

    try {
      const receipt = await invokeSafeRestartHostForCdp(host, true);
      if (!receipt.gracefulExitCompleted || !receipt.relaunchedWithLoopbackCdp) {
        throw new Error(receipt.message || `尚未完成安全重启，请确认已保存 ${title} 中的工作后再试。`);
      }
      if (!mountedRef.current) return;
      setRestartingHosts((prev) => ({
        ...prev,
        [host]: restartProgress(host, 'polling', `${title} 已重新打开，正在等待对话连接（最长 10 秒）…`),
      }));

      const deadline = Date.now() + 10_000;
      let lastMerged: HostConnectionState | undefined;
      let lastPortOpen = false;
      let sawExplicitHostStatus = false;

      while (mountedRef.current) {
        if (connectionModeRef.current !== 'live') {
          await connect(() => mountedRef.current);
        }
        const [cdpOutcome, stateOutcome, probesOutcome] = await Promise.allSettled([
          client.fetchCdpStatus(),
          client.fetchState(),
          invokeProbeAllHosts(),
        ]);
        if (!mountedRef.current) return;

        const nativeProbes = probesOutcome.status === 'fulfilled' ? probesOutcome.value : null;
        const cdpHosts = cdpOutcome.status === 'fulfilled' ? cdpOutcome.value.hosts : [];
        const probeForHost = nativeProbes?.find((item) => item.host === host);
        if (probeForHost && probeForHost.cdpLoopbackPort !== null && !probeForHost.needsSafeRestartForCdp) {
          lastPortOpen = true;
        }

        if (stateOutcome.status === 'fulfilled') {
          hadLiveData.current = true;
          const merged = mergeHostStates(stateOutcome.value.hosts, cdpHosts, nativeProbes);
          setStateSnapshot({ ...stateOutcome.value, hosts: merged });
          setConnectionMode('live');
          setLastSyncError(null);
          const target = merged.find((item) => item.host === host);
          if (target) {
            sawExplicitHostStatus = true;
            lastMerged = target;
            if (target.cdpConnected) {
              setRestartFeedback((prev) => ({
                ...prev,
                [host]: { tone: 'ok', message: `${title} 已安全重启，对话状态栏已就绪。` },
              }));
              return;
            }
          }
        } else if (cdpHosts.length > 0 || (nativeProbes && nativeProbes.length > 0)) {
          let target: HostConnectionState | undefined;
          setStateSnapshot((prev) => {
            const merged = mergeHostStates(prev.hosts, cdpHosts, nativeProbes);
            target = merged.find((item) => item.host === host);
            return { ...prev, hosts: merged };
          });
          if (target) {
            sawExplicitHostStatus = true;
            lastMerged = target;
            if (target.cdpConnected) {
              setRestartFeedback((prev) => ({
                ...prev,
                [host]: { tone: 'ok', message: `${title} 已安全重启，对话状态栏已就绪。` },
              }));
              return;
            }
          }
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, Math.min(400, Math.max(80, remaining)));
        });
      }

      if (!mountedRef.current) return;
      if (connectionModeRef.current !== 'live') {
        throw new Error(`${title} 已重新打开，但本地服务尚未连接，请先点击「重新连接」恢复服务。`);
      }
      if (sawExplicitHostStatus && (!lastMerged?.running || (lastMerged.needsSafeRestartForCdp && !lastPortOpen))) {
        throw new Error(`${title} 重新打开后在 10 秒内仍未完成对话连接，请确认应用窗口已打开后再试。`);
      }
      setRestartFeedback((prev) => ({
        ...prev,
        [host]: {
          tone: (lastPortOpen ? 'ok' : 'warn') as HostRestartFeedback['tone'],
          message: lastPortOpen
            ? `${title} 已重新打开并开启调试连接，打开对话窗口后将自动显示状态栏。`
            : `${title} 已发出重启指令，但暂未确认调试端口就绪，请稍后刷新或重试。`,
        },
      }));
    } catch (err) {
      if (mountedRef.current) {
        const message =
          err instanceof Error
            ? err.message
            : typeof err === 'string' && err
              ? err
              : `尚未完成安全重启，请确认已保存 ${title} 中的工作后再试。`;
        setRestartFeedback((prev) => ({
          ...prev,
          [host]: { tone: 'error', message },
        }));
      }
      throw err;
    } finally {
      restartingLockRef.current.delete(host);
      if (mountedRef.current) {
        setRestartingHosts((prev) => {
          if (!(host in prev)) return prev;
          const next = { ...prev };
          delete next[host];
          return next;
        });
      }
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      syncRevision.current += 1;
      trayLedgerController.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (isTraySurface) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== 'gptbox.workbenchSection') return;
      const section = readFocusSection();
      if (section) setFocusSection(section);
      if (section === 'quota' || section === 'plan') setActiveView('overview');
      else if (section === 'cost' || section === 'usage') setActiveView('ledger');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [isTraySurface]);

  useEffect(() => {
    if (isTraySurface) return;
    const rev = ++ledgerFetchRev.current;
    const windowKind = shellWindowKind(windowRange);
    ledgerQuery.current = {
      ...ledgerQuery.current,
      window: windowKind,
      host: LOCKED_HOST,
      offset: 0,
      includeSubagents: effectiveIncludeSubagents,
      clientSource: effectiveClientSource,
      from: windowRange === 'custom' ? customRange.from : undefined,
      to: windowRange === 'custom' ? customRange.to : undefined,
    };
    ledgerPage.current = 0;
    const fromStr = windowRange === 'custom' ? customRange.from : undefined;
    const toStr = windowRange === 'custom' ? customRange.to : undefined;
    const cacheKey = `${windowKind ?? ''}|${effectiveIncludeSubagents ? 1 : 0}|${effectiveClientSource}|${fromStr ?? ''}|${toStr ?? ''}`;
    const cached = ledgerCacheRef.current.get(cacheKey);
    setLedgerError(null);
    if (!cached) {
      setLedgerRecords(EMPTY_LEDGER_RECORDS);
      setTotalRecords(0);
      setLedgerSummary(null);
    } else {
      setLedgerRecords(cached.records);
      setLedgerOffset(0);
      setTotalRecords(cached.totalRecords);
      setLedgerSummary(cached.summary);
    }
    let cancelled = false;
    setLedgerLoading(!cached);
    void client
      .fetchLedgerSummary(windowKind, 0, LOCKED_HOST, {
        includeSubagents: effectiveIncludeSubagents,
        clientSource: effectiveClientSource,
        from: fromStr,
        to: toStr,
      })
      .then((result) => {
        if (cancelled || rev !== ledgerFetchRev.current) return;
        ledgerCacheRef.current.set(cacheKey, result);
        setLedgerRecords(result.records);
        setLedgerOffset(0);
        setTotalRecords(result.totalRecords);
        setLedgerSummary(result.summary);
      })
      .catch(() => {
        if (!cancelled && rev === ledgerFetchRev.current)
          setLedgerError('当前筛选的用量读取失败，请刷新后重试。');
      })
      .finally(() => {
        if (!cancelled) setLedgerLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, isTraySurface, windowRange, customRange, effectiveIncludeSubagents, effectiveClientSource]);

  const handleApplyLoopbackAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      applyConfig({ baseUrl: authBaseInput, accessToken: authTokenInput });
      setAuthError('');
      await syncFromLoopbackDaemon();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleReconnectDaemon = async () => {
    if (reconnectingRef.current) return;
    reconnectingRef.current = true;
    setReconnecting(true);
    try {
      await connect(() => mountedRef.current);
    } finally {
      reconnectingRef.current = false;
      if (mountedRef.current) setReconnecting(false);
    }
  };

  const requestSafeRestart = (host: HostId) => {
    setRestartPromptHost(host);
  };

  const openChatgptDesktop = async () => {
    if (launchPending.current) return;
    if (!isTauriDesktopRuntime()) {
      setLaunchNote('请在 GPTBox 桌面应用中打开 ChatGPT');
      return;
    }
    launchPending.current = true;
    setLaunchingChatgpt(true);
    setLaunchNote('正在打开 ChatGPT…');
    try {
      const receipt = await invokeOpenDesktopHost(LOCKED_HOST);
      if (!receipt.ok) throw new Error(receipt.message || '暂时无法打开 ChatGPT，请稍候再试');
      setLaunchNote(receipt.message || 'ChatGPT 已打开');
    } catch (error) {
      setLaunchNote(
        error instanceof Error
          ? error.message
          : typeof error === 'string' && error.trim()
            ? error
            : '暂时无法打开 ChatGPT，请稍候再试',
      );
    } finally {
      launchPending.current = false;
      setLaunchingChatgpt(false);
    }
  };

  useEffect(() => {
    document.documentElement.dataset.surface = isTraySurface ? 'tray' : 'workbench';
  }, [isTraySurface]);

  useEffect(() => {
    if (isTraySurface) return;
    if (typeof contentRef.current?.scrollTo === 'function') {
      contentRef.current.scrollTo({ top: 0 });
    }
  }, [activeView, isTraySurface]);

  useEffect(() => {
    if (isTraySurface) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.repeat) return;
      const key = event.key.toLowerCase();
      if (event.shiftKey && key === 'm') {
        event.preventDefault();
        void handleTogglePrivacy();
        return;
      }
      if (event.shiftKey) return;
      if (key === '1') {
        event.preventDefault();
        setActiveView('overview');
      } else if (key === '2') {
        event.preventDefault();
        setActiveView('ledger');
      } else if (key === ',') {
        event.preventDefault();
        setActiveView('more');
      } else if (key === 'r') {
        event.preventDefault();
        if (activeView === 'ledger') void refreshUsage();
        else void handleRefreshQuotas(LOCKED_HOST);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeView, isTraySurface, stateSnapshot.privacyMasked, refreshUsage]);

  if (bootstrapping) {
    if (isTraySurface) {
      return (
        <div
          className="tray-standalone-wrapper"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) void hideCurrentTauriWindow();
          }}
        >
          <main className="tray-popover-frame tray-loading-state" role="status">
            正在连接本地服务…
          </main>
        </div>
      );
    }
    return (
      <main className="loading-state" role="status">
        正在连接本地服务…
      </main>
    );
  }

  if (isTraySurface) {
    return (
      <div
        className="tray-standalone-wrapper"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) void hideCurrentTauriWindow();
        }}
      >
        <TrayPopoverSurface
          tab={trayTab}
          onTabChange={setTrayTab}
          stateSnapshot={stateSnapshot}
          ledgerSummaries={trayLedgerSummaries}
          fetchPeriodSummary={fetchTrayPeriodSummary}
          ledgerStatus={trayLedgerStatus}
          privacyMasked={stateSnapshot.privacyMasked}
          onTogglePrivacy={() => void handleTogglePrivacy()}
          onRefreshQuotas={() => void handleRefreshQuotas(LOCKED_HOST)}
          onRefreshUsage={refreshUsage}
          refreshing={refreshingQuotas || scanning}
          onOpenChatgpt={() => void openChatgptDesktop()}
          onReconnect={() => void handleReconnectDaemon()}
          reconnecting={reconnecting}
          onRequestSafeRestart={requestSafeRestart}
          restartingHosts={restartingHosts}
          restartFeedback={restartFeedback}
          onOpenFullWorkbench={(targetView, section) => {
            if (section) {
              try {
                window.localStorage.setItem('gptbox.workbenchSection', section);
              } catch {
                // Ignore restricted storage
              }
            }
            void invokeOpenWorkbenchWindow(targetView).then((opened) => {
              if (!opened && targetView) {
                const sectionQuery = section ? `&section=${section}` : '';
                window.location.search = `?surface=workbench&view=${targetView}${sectionQuery}`;
              }
            });
          }}
          connectionMode={connectionMode}
          lastSyncError={lastSyncError}
        />
        <SafeRestartModal
          host={restartPromptHost}
          statusText={restartPromptHost ? restartingHosts[restartPromptHost]?.message : null}
          onClose={() => setRestartPromptHost(null)}
          onConfirmRestart={handleConfirmSafeRestart}
        />
      </div>
    );
  }

  const pageTitle =
    activeView === 'ledger'
      ? '用量'
      : activeView === 'more'
        ? '设置'
        : activeView === 'about'
          ? '关于'
          : '总览';

  const showHeaderRefresh = activeView === 'overview';
  const serviceStatusLabel = connectionMode === 'live' ? '已连接' : '等待本机服务…';

  return (
    <div className="gb-shell">
      <aside className="gb-sidebar" data-tauri-drag-region>
        <div className="gb-sidebar-drag" data-tauri-drag-region aria-hidden="true" />

        <div className="gb-brand brand-group" data-tauri-drag-region>
          <GptBoxBrandIcon size={22} />
          <span className="brand-title" data-tauri-drag-region>GPTBox</span>
          <span
            className={`gb-brand-dot ${connectionMode === 'live' ? 'is-live' : 'is-waiting'}`}
            role="status"
            title={serviceStatusLabel}
            aria-label={serviceStatusLabel}
          />
        </div>

        <nav className="gb-nav" aria-label="导航" data-tauri-drag-region>
          <button
            type="button"
            className={`gb-nav-item${activeView === 'overview' ? ' is-active' : ''}`}
            aria-current={activeView === 'overview' ? 'page' : undefined}
            onClick={() => setActiveView('overview')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <rect x="1.8" y="1.8" width="5.2" height="5.2" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.35" />
              <rect x="9" y="1.8" width="5.2" height="5.2" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.35" />
              <rect x="1.8" y="9" width="5.2" height="5.2" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.35" />
              <rect x="9" y="9" width="5.2" height="5.2" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.35" />
            </svg>
            总览
          </button>
          <button
            type="button"
            className={`gb-nav-item${activeView === 'ledger' ? ' is-active' : ''}`}
            aria-current={activeView === 'ledger' ? 'page' : undefined}
            onClick={() => setActiveView('ledger')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2.4 12.8V8.4M6.2 12.8V3.8M10 12.8V6.4M13.6 12.8V4.8" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
            </svg>
            用量
          </button>
          <button
            type="button"
            className={`gb-nav-item${activeView === 'more' ? ' is-active' : ''}`}
            aria-current={activeView === 'more' ? 'page' : undefined}
            onClick={() => setActiveView('more')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="2.1" fill="none" stroke="currentColor" strokeWidth="1.35" />
              <path d="M8 1.9v1.5M8 12.6v1.5M1.9 8h1.5M12.6 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M12.4 3.6l-1.05 1.05M4.65 11.35L3.6 12.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
            </svg>
            设置
          </button>
          <button
            type="button"
            className={`gb-nav-item${activeView === 'about' ? ' is-active' : ''}`}
            aria-current={activeView === 'about' ? 'page' : undefined}
            onClick={() => setActiveView('about')}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.35" />
              <path d="M8 7.3v3.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              <circle cx="8" cy="4.95" r="0.8" fill="currentColor" />
            </svg>
            关于
          </button>
        </nav>

        <div className="gb-sidebar-footer">
          {updateAvailable ? (
            <button
              type="button"
              className="gb-launch gb-update-pill"
              onClick={() => {
                setActiveView('about');
                setAboutCheckTick((tick) => tick + 1);
              }}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 2.2v6.2M5.4 6.1 8 8.6l2.6-2.5" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M3.2 9.4v2.2A1.2 1.2 0 0 0 4.4 12.8h7.2a1.2 1.2 0 0 0 1.2-1.2V9.4" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
              </svg>
              <span>安装更新</span>
            </button>
          ) : null}

          <button
            type="button"
            className="gb-launch gb-primary-launch"
            aria-label="打开 ChatGPT"
            aria-busy={launchingChatgpt}
            disabled={launchingChatgpt}
            onClick={() => void openChatgptDesktop()}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M6.2 3.2H3.4A1.2 1.2 0 0 0 2.2 4.4v8.2A1.2 1.2 0 0 0 3.4 13.8h8.2a1.2 1.2 0 0 0 1.2-1.2V9.8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              <path d="M8.2 2.2h5.6v5.6M13.6 2.4 7.2 8.8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>打开 ChatGPT</span>
          </button>

          {launchNote ? <p className="gb-launch-note" role="status">{launchNote}</p> : null}
        </div>
      </aside>

      <div className="gb-main">
        <header className="gb-header" data-tauri-drag-region>
          <div className="gb-header-drag" data-tauri-drag-region aria-hidden="true" />
          <h1 className="gb-page-title" data-tauri-drag-region>{pageTitle}</h1>
          <div className="gb-header-tools">
            {showHeaderRefresh && (
              <button
                type="button"
                className={`gb-header-refresh${refreshingQuotas ? ' is-refreshing' : ''}`}
                aria-label="刷新配额"
                aria-busy={refreshingQuotas}
                disabled={refreshingQuotas}
                onClick={() => {
                  void handleRefreshQuotas(LOCKED_HOST);
                }}
              >
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M13.2 5.4A5.4 5.4 0 0 0 3.1 6.3M2.8 10.6a5.4 5.4 0 0 0 10.1-.9"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                  />
                  <path
                    d="M13.4 2.8v2.8h-2.8M2.6 13.2v-2.8h2.8"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <span>{refreshingQuotas ? '正在刷新…' : '刷新配额'}</span>
              </button>
            )}
          </div>
        </header>

        {connectionMode === 'offline_preview' && (
          <div className="preview-mode-banner" role="status">
            <div className="preview-mode-copy">
              <strong>本地服务未连接</strong>
              <span>{formatServiceDisconnectReason(lastSyncError, hadLiveData.current, stateSnapshot.privacyMasked)}</span>
            </div>
            <button
              type="button"
              className="btn btn-xs btn-amber"
              disabled={reconnecting}
              onClick={() => void handleReconnectDaemon()}
            >
              {reconnecting ? '正在重连…' : '重新连接'}
            </button>
          </div>
        )}

        <main className="gb-content" ref={contentRef}>
          <div key={activeView} className="gb-view-stage">
            {activeView === 'overview' && (
              <OverviewHostsView
                stateSnapshot={stateSnapshot}
                ledgerSummary={ledgerSummary}
                ledgerRecords={ledgerRecords}
                refreshingQuotas={refreshingQuotas}
                onRefreshQuotas={handleRefreshQuotas}
                onOpenUsage={() => setActiveView('ledger')}
                onOpenSettings={() => setActiveView('more')}
                onRequestSafeRestart={requestSafeRestart}
                restartingHosts={restartingHosts}
                restartFeedback={restartFeedback}
                focusSection={focusSection}
              />
            )}

            {activeView === 'ledger' && (
              <QuotaLedgerView
                privacyMasked={stateSnapshot.privacyMasked}
                windowRange={windowRange}
                onWindowRangeChange={setWindowRange}
                ledgerSummary={ledgerSummary}
                ledgerRecords={ledgerRecords}
                totalRecords={totalRecords}
                loading={ledgerLoading || scanning}
                ledgerError={ledgerError}
                onRefresh={refreshUsage}
                customRange={customRange}
                onCustomRangeChange={(next: CustomDateRange) => {
                  setCustomRange(next);
                  setWindowRange('custom');
                }}
                includeSubagents={includeSubagents}
                onIncludeSubagentsChange={setIncludeSubagents}
                clientSource={clientSource}
                onClientSourceChange={setClientSource}
                fetchEvents={fetchEvents}
                focusSection={focusSection}
                onOpenPricing={() => setPricingOpen(true)}
              />
            )}

            {activeView === 'about' && (
              <AboutView
                checkTick={aboutCheckTick}
                onUpdateAvailable={setUpdateAvailable}
              />
            )}

            {activeView === 'more' && (
              <MoreDiagnosticsView
                stateSnapshot={stateSnapshot}
                privacyMasked={stateSnapshot.privacyMasked}
                onTogglePrivacy={() => void handleTogglePrivacy()}
                interfaceSettings={interfaceSettings}
                onChangeInterfaceSetting={handleChangeInterfaceSetting}
                onChangeRefreshMode={handleChangeRefreshMode}
                connectionLive={connectionMode === 'live'}
                reconnecting={reconnecting}
                lastSyncError={lastSyncError}
                loopbackBaseUrl={client.getConfig().baseUrl}
                onRetry={() => void handleReconnectDaemon()}
                authBaseInput={authBaseInput}
                authTokenInput={authTokenInput}
                authError={authError}
                onAuthBaseChange={setAuthBaseInput}
                onAuthTokenChange={setAuthTokenInput}
                onApplyAuth={(event) => void handleApplyLoopbackAuth(event)}
                onRequestSafeRestart={requestSafeRestart}
                restartingHosts={restartingHosts}
                restartFeedback={restartFeedback}
                loadProxy={loadProxy}
                saveProxy={saveProxy}
                onOpenPricing={() => setPricingOpen(true)}
              />
            )}
          </div>
        </main>
      </div>

      <PricingFeedModal privacyMasked={stateSnapshot.privacyMasked} onLedgerChanged={reloadLedger} open={pricingOpen} onClose={() => setPricingOpen(false)} client={client} />
      <SafeRestartModal
        host={restartPromptHost}
        statusText={restartPromptHost ? restartingHosts[restartPromptHost]?.message : null}
        onClose={() => setRestartPromptHost(null)}
        onConfirmRestart={handleConfirmSafeRestart}
      />
    </div>
  );
};
