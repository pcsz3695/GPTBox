import type { HostId } from '@gptbox/shared';

export interface TauriLoopbackConnectionInfo {
  baseUrl: string;
  accessToken: string;
  daemonRunning: boolean;
  pid: number | null;
  entryScript: string | null;
  dataDir: string;
  diagnostic: string | null;
}

export interface TauriSafeRestartReceipt {
  host: HostId;
  gracefulExitCompleted: boolean;
  relaunchedWithLoopbackCdp: boolean;
  binaryPath: string;
  message: string;
}

export interface TauriHostGuardStatus {
  host: HostId;
  installed: boolean;
  running: boolean;
  cdpConnected: boolean;
  needsSafeRestartForCdp: boolean;
  capabilities: string[];
  resolvedBinary: string | null;
  nativeHomeHash: string | null;
  cdpLoopbackPort: number | null;
  signatureVerified: boolean;
  lastError: string | null;
}

interface TauriGlobalShape {
  core?: {
    invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
  event?: {
    listen: <T>(
      event: string,
      handler: (payload: { payload: T }) => void,
    ) => Promise<() => void>;
  };
  window?: {
    getCurrentWindow?: () => { hide?: () => Promise<void>; isVisible?: () => Promise<boolean> };
  };
}

interface TauriInternalsShape {
  invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

function getTauriInvoke():
  | (<T>(cmd: string, args?: Record<string, unknown>) => Promise<T>)
  | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    __TAURI__?: TauriGlobalShape;
    __TAURI_INTERNALS__?: TauriInternalsShape;
  };
  if (win.__TAURI__?.core?.invoke) {
    return win.__TAURI__.core.invoke.bind(win.__TAURI__.core);
  }
  if (win.__TAURI_INTERNALS__?.invoke) {
    return win.__TAURI_INTERNALS__.invoke.bind(win.__TAURI_INTERNALS__);
  }
  return null;
}

export function isTauriDesktopRuntime(): boolean {
  return getTauriInvoke() !== null;
}

export function isWindowsDesktop(): boolean {
  return isTauriDesktopRuntime() && /Windows NT/i.test(window.navigator.userAgent);
}

/** Consume held keys too, so WebView2 cannot reload the page on the second keydown. */
export function handleRefreshShortcut(event: KeyboardEvent, refresh: () => void): boolean {
  if (event.defaultPrevented || event.altKey || event.shiftKey || event.isComposing) return false;
  const matches = event.ctrlKey || event.metaKey
    ? event.key.toLowerCase() === 'r'
    : event.key === 'F5' && isWindowsDesktop();
  if (!matches) return false;
  event.preventDefault();
  if (!event.repeat) refresh();
  return true;
}

export function chatgptDesktopName(): string {
  return isWindowsDesktop() ? 'ChatGPT' : 'ChatGPT.app';
}

export async function invokeEnsureSidecarRunning(): Promise<TauriLoopbackConnectionInfo | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  return invoke<TauriLoopbackConnectionInfo>('ensure_sidecar_running');
}

export async function invokeProbeAllHosts(): Promise<TauriHostGuardStatus[] | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<TauriHostGuardStatus[]>('probe_all_hosts');
  } catch {
    return null;
  }
}

export async function invokeSafeRestartHostForCdp(
  host: HostId,
  userConfirmed: boolean,
): Promise<TauriSafeRestartReceipt> {
  const invoke = getTauriInvoke();
  if (!invoke) {
    throw new Error(
      '请在 GPTBox 桌面应用中重新打开此应用，以连接对话状态栏。',
    );
  }
  return invoke<TauriSafeRestartReceipt>('safe_restart_host_for_cdp', {
    request: { host, userConfirmed },
  });
}

export interface TauriDesktopHostOpenReceipt {
  ok: boolean;
  launched: boolean;
  activated: boolean;
  message: string;
}

export async function invokeOpenDesktopHost(host: HostId): Promise<TauriDesktopHostOpenReceipt> {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error('请在 GPTBox 桌面应用中打开 ChatGPT');
  return invoke<TauriDesktopHostOpenReceipt>('open_desktop_host', { host });
}

export async function invokeOpenWorkbenchWindow(targetView?: string): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    await invoke('open_workbench_window', { targetView });
    return true;
  } catch {
    return false;
  }
}

export async function isCurrentTauriWindowVisible(): Promise<boolean | null> {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { __TAURI__?: TauriGlobalShape };
  try {
    return await win.__TAURI__?.window?.getCurrentWindow?.()?.isVisible?.() ?? null;
  } catch {
    return null;
  }
}

export async function hideCurrentTauriWindow(): Promise<void> {
  if (typeof window === 'undefined') return;
  const win = window as unknown as { __TAURI__?: TauriGlobalShape };
  try {
    await win.__TAURI__?.window?.getCurrentWindow?.()?.hide?.();
  } catch {
    // 非桌面环境静默忽略
  }
}

export interface DesktopLaunchPreferences {
  launchAtLogin: boolean;
  autoOpenChatgpt?: boolean;
  autoOpenAntigravity?: boolean;
  hideDockWhenClosed: boolean;
  autoCheckUpdates: boolean;
}

export function isAutoOpenChatgptEnabled(
  prefs: DesktopLaunchPreferences | null | undefined,
): boolean {
  return Boolean(prefs?.autoOpenChatgpt ?? prefs?.autoOpenAntigravity);
}

function normalizeLaunchPreferences(
  raw: DesktopLaunchPreferences,
  fallbackAutoOpen?: boolean,
): DesktopLaunchPreferences {
  const autoOpen =
    typeof raw.autoOpenChatgpt === 'boolean'
      ? raw.autoOpenChatgpt
      : typeof raw.autoOpenAntigravity === 'boolean'
        ? raw.autoOpenAntigravity
        : Boolean(fallbackAutoOpen);
  return {
    ...raw,
    autoOpenChatgpt: autoOpen,
    autoOpenAntigravity: autoOpen,
  };
}

export interface DesktopAppMetadata {
  name: string;
  version: string;
  arch: string;
  os: string;
  dataDir: string;
  build: string;
}

export interface DesktopUpdateCheck {
  status: 'up_to_date' | 'update_available' | 'offline' | 'invalid' | string;
  currentVersion: string;
  latestVersion: string | null;
  releaseUrl: string | null;
  notes: string | null;
  sha256: string | null;
  message: string;
}

export interface DesktopDiagnosticClipboard {
  text: string;
  copied: boolean;
}

function requireDesktopInvoke(
  fallback: string,
): <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> {
  const invoke = getTauriInvoke();
  if (!invoke) throw new Error(fallback);
  return invoke;
}

export async function invokeGetLaunchPreferences(): Promise<DesktopLaunchPreferences | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    const raw = await invoke<DesktopLaunchPreferences>('get_launch_preferences');
    return raw ? normalizeLaunchPreferences(raw) : null;
  } catch {
    return null;
  }
}

export async function invokeSetLaunchAtLogin(enabled: boolean): Promise<DesktopLaunchPreferences> {
  const invoke = requireDesktopInvoke('请在 GPTBox 桌面应用中更改开机自启。');
  const saved = await invoke<DesktopLaunchPreferences>('set_launch_at_login', { enabled });
  return normalizeLaunchPreferences(saved);
}

export async function invokeSetAutoOpenChatgpt(
  enabled: boolean,
): Promise<DesktopLaunchPreferences> {
  const invoke = requireDesktopInvoke('请在 GPTBox 桌面应用中更改启动选项。');
  try {
    const saved = await invoke<DesktopLaunchPreferences>('set_auto_open_chatgpt', { enabled });
    return normalizeLaunchPreferences(saved, enabled);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/unknown|not found|unrecognized|unexpected command|set_auto_open_chatgpt/i.test(message)) {
      const saved = await invoke<DesktopLaunchPreferences>('set_auto_open_antigravity', { enabled });
      return normalizeLaunchPreferences(saved, enabled);
    }
    throw err;
  }
}

export async function invokeSetHideDockWhenClosed(
  enabled: boolean,
): Promise<DesktopLaunchPreferences> {
  const invoke = requireDesktopInvoke('请在 GPTBox 桌面应用中更改程序坞选项。');
  const saved = await invoke<DesktopLaunchPreferences>('set_hide_dock_when_closed', { enabled });
  return normalizeLaunchPreferences(saved);
}

export async function invokeSetAutoCheckUpdates(
  enabled: boolean,
): Promise<DesktopLaunchPreferences> {
  const invoke = requireDesktopInvoke('请在 GPTBox 桌面应用中更改更新选项。');
  const saved = await invoke<DesktopLaunchPreferences>('set_auto_check_updates', { enabled });
  return normalizeLaunchPreferences(saved);
}

export async function invokeGetAppMetadata(): Promise<DesktopAppMetadata | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<DesktopAppMetadata>('get_app_metadata');
  } catch {
    return null;
  }
}

export async function invokeCheckForUpdates(): Promise<DesktopUpdateCheck | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  try {
    return await invoke<DesktopUpdateCheck>('check_for_updates');
  } catch {
    return {
      status: 'offline',
      currentVersion: '',
      latestVersion: null,
      releaseUrl: null,
      notes: null,
      sha256: null,
      message: '暂时无法获取更新信息，当前版本可以继续使用。请检查网络后再试。',
    };
  }
}

export async function invokeOpenDataDir(): Promise<void> {
  const invoke = requireDesktopInvoke('请在 GPTBox 桌面应用中打开数据文件夹。');
  await invoke('open_data_dir');
}

export async function invokeOpenExternalUrl(url: string): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    await invoke('open_external_url', { url });
    return true;
  } catch {
    return false;
  }
}

export async function invokeCopyEnvironmentDiagnostics(): Promise<DesktopDiagnosticClipboard | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  return invoke<DesktopDiagnosticClipboard>('copy_environment_diagnostics');
}

export async function invokeSetTrayAttention(alert: boolean, tooltip?: string): Promise<boolean> {
  const invoke = getTauriInvoke();
  if (!invoke) return false;
  try {
    await invoke('set_tray_attention', { alert, tooltip: tooltip ?? null });
    return true;
  } catch {
    return false;
  }
}

export async function subscribeTauriEvent<T>(
  eventName: string,
  onPayload: (payload: T) => void,
): Promise<() => void> {
  if (typeof window === 'undefined') return () => {};
  const win = window as unknown as { __TAURI__?: TauriGlobalShape };
  const listen = win.__TAURI__?.event?.listen;
  if (!listen) return () => {};
  try {
    return await listen<T>(eventName, (evt) => onPayload(evt.payload));
  } catch {
    return () => {};
  }
}
