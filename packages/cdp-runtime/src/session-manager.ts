import { existsSync, watch, type FSWatcher } from 'node:fs';
import { HUD_BINDING, I18N_BINDING, WORLD, type HostProfile, type ElectronHostId } from './hosts.ts';
import { CdpClient, StaleExecutionContextError, isValidExecutionContextId, type CdpLike } from './cdp-client.ts';
import { assertLoopback } from './loopback.ts';
import { allowedTarget, discover, isHostRunning, type DiscoveryIo, type Endpoint } from './discovery.ts';
import type { HudMetricsPayload } from '../../shared/src/index.ts';

export { StaleExecutionContextError } from './cdp-client.ts';

export type ConnectionState =
  | 'starting'
  | 'waiting_app'
  | 'debug_port_missing'
  | 'waiting_window'
  | 'connected'
  | 'legacy_blocked'
  | 'error'
  | 'stopped';

export interface PageSession {
  cdp: CdpLike;
  targetId: string;
  url: string;
  contextId?: number;
  mainFrameId?: string;
  navigationGeneration: number;
  registration?: string;
  registeredUrl?: string;
  detaching?: boolean;
  updateChain: Promise<void>;
}

export interface SessionManagerOptions {
  host: HostProfile;
  appPath?: string;
  profileDir?: string;
  worldName?: string;
  fixture?: { port: number; origin: string };
  getBootScript: (url: string, session: PageSession) => string;
  onHudBinding?: (targetId: string, payload: string) => void;
  onI18nChanged?: (targetId: string, mode: string) => void;
  onState?: (state: ConnectionState, message?: string) => void;
  io?: DiscoveryIo;
  createClient?: (url: string) => CdpLike;
}

// Self-contained because this function is serialized into the isolated world.
// Keep the same URL policy as discovery.allowedTarget; tests check both paths.
function documentAllowed(href: string, policy: { host: ElectronHostId; blocked: string; allowed: string; fixture?: string }): boolean {
  try {
    const url = new URL(href);
    if (url.username || url.password) return false;
    const normalize = (raw: string) => {
      let value = raw;
      try { value = decodeURIComponent(value); } catch { /* retain literal */ }
      value = value.replace(/^#?!?/, '').replace(/\\/g, '/');
      const segments: string[] = [];
      for (const part of value.split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') segments.pop();
        else segments.push(part);
      }
      return '/' + segments.join('/');
    };
    const pathname = decodeURIComponent(url.pathname);
    const fragment = decodeURIComponent(url.hash.slice(1)).replace(/^!/, '');
    const initialRoute = decodeURIComponent(url.searchParams.get('initialRoute') ?? '').replace(/^#?!?/, '');
    const blocked = new RegExp(policy.blocked, 'i');
    if ([pathname, fragment, initialRoute, url.search, url.hash].some(raw => {
      const path = normalize(raw);
      return blocked.test(path) || path.split('/').filter(Boolean).some(part => blocked.test('/' + part) || blocked.test(part));
    })) return false;
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname === '::1';
    if (policy.fixture) return url.origin === policy.fixture && loopback;
    const permitted = new RegExp(policy.allowed, 'i');
    if ([pathname, fragment, initialRoute].some(path => path && !permitted.test(normalize(path)) && !permitted.test(path))) return false;
    if (policy.host === 'antigravity') return url.protocol === 'https:' && loopback && !!url.port;
    if (policy.host === 'cursor-grok') return url.protocol === 'vscode-file:' && url.hostname === 'vscode-app' && !url.port &&
      /\/(?:Contents\/Resources|resources)\/app\/out\/vs\/code\/electron-(?:sandbox|browser)\/workbench\/workbench(?:-dev)?[.]html$/i.test(pathname);
    if (url.protocol === 'https:') return ['chatgpt.com', 'chat.openai.com'].includes(url.hostname);
    return url.protocol === 'app:' && url.hostname === '-' && !/avatar-overlay/i.test(initialRoute);
  } catch { return false; }
}

export class CdpSessionManager {
  readonly pages = new Map<string, PageSession>();
  endpoint?: Endpoint;
  browser?: CdpLike;
  stopped = false;
  state: ConnectionState = 'starting';
  readonly worldName: string;

  private reconnection?: NodeJS.Timeout;
  private targetTimer?: NodeJS.Timeout;
  private reconnectionDelay = 1000;
  private connecting?: Promise<void>;
  private syncing?: Promise<void>;
  private syncPendingAgain = false;
  private navigationRevision = 0;
  private profileWatchers: FSWatcher[] = [];
  private abort = new AbortController();
  private attaching = new Set<CdpLike>();
  private detaching = new Map<PageSession, Promise<void>>();
  private closing?: Promise<void>;
  private readonly appPath: string;
  private readonly profileDir: string;
  private readonly opts: SessionManagerOptions;

  constructor(opts: SessionManagerOptions) {
    this.opts = opts;
    this.worldName = opts.worldName ?? WORLD;
    this.appPath = opts.appPath ?? opts.host.appPath();
    this.profileDir = opts.profileDir ?? opts.host.profileDir();
  }

  private publish(state: ConnectionState, message?: string) {
    if (this.stopped || this.state === state) return;
    this.state = state;
    this.opts.onState?.(state, message);
  }

  private client(url: string): CdpLike {
    return this.opts.createClient ? this.opts.createClient(url) : new CdpClient(url);
  }

  watchProfiles(): void {
    this.closeProfileWatchers();
    if (this.stopped || this.opts.fixture) return;
    const dirs = this.opts.profileDir ? [this.profileDir] :
      this.opts.host.appCandidates().flatMap(app => this.opts.host.profileCandidates(app));
    for (const dir of new Set(dirs)) try {
      const watcher = watch(dir, (_event, name) => {
        if (String(name) === 'DevToolsActivePort' && !this.stopped) {
          clearTimeout(this.reconnection);
          this.reconnection = undefined;
          this.reconnectionDelay = 1000;
          void this.tryConnect().catch(() => this.retry());
        }
      });
      watcher.on('error', () => { try { watcher.close(); } catch { /* ignore */ } });
      this.profileWatchers.push(watcher);
    } catch { /* missing profile uses bounded retries */ }
  }

  private closeProfileWatchers() {
    for (const w of this.profileWatchers.splice(0)) {
      try { w.close(); } catch { /* ignore */ }
    }
  }

  tryConnect(): Promise<void> {
    if (this.connecting) return this.connecting;
    if (this.reconnection) return Promise.resolve();
    const attempt = this.connectOnce();
    this.connecting = attempt;
    return attempt.finally(() => { this.connecting = undefined; });
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return;
    try {
      if (this.browser) {
        await this.sync();
        return;
      }
      if (this.opts.fixture) {
        const port = this.opts.fixture.port;
        const response = await (this.opts.io?.fetch ?? fetch)(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(2000)]), redirect: 'error' });
        const version = (await response.json()) as { webSocketDebuggerUrl: string };
        const url = assertLoopback(version.webSocketDebuggerUrl, ['ws:', 'wss:']);
        if (Number(url.port) !== port) throw new Error('夹具端口不一致');
        this.endpoint = {
          host: this.opts.host.id, port, browserURL: url.href, pid: 0,
          appVersion: 'fixture', legacyPatch: false, appPath: this.appPath, profile: this.profileDir,
        };
      } else {
        const candidates = this.opts.appPath ? [this.appPath] : this.opts.host.appCandidates().filter(existsSync);
        this.endpoint = undefined;
        let lastError: unknown;
        for (const app of candidates) {
          const dirs = this.opts.profileDir ? [this.profileDir] : this.opts.host.profileCandidates(app);
          for (const dir of dirs) {
            if (this.stopped) return;
            try {
              this.endpoint = await discover(this.opts.host, app, dir, { ...this.opts.io, signal: this.abort.signal });
            } catch (error) {
              if (this.stopped || this.abort.signal.aborted) return;
              lastError = error;
              this.endpoint = undefined;
              continue;
            }
            if (this.endpoint) break;
          }
          if (this.endpoint) break;
        }
        if (!this.endpoint && lastError && !this.stopped) throw lastError;
      }
      if (this.stopped) return;
      if (!this.endpoint) {
        const candidates = this.opts.appPath ? [this.appPath] : this.opts.host.appCandidates().filter(existsSync);
        const running = !this.opts.fixture && (await Promise.all(candidates.map(app => isHostRunning(this.opts.host, app, { ...this.opts.io, signal: this.abort.signal })))).some(Boolean);
        if (running) {
          this.publish('debug_port_missing', '当前为纯旁路模式；安全重启后才能连接 HUD / 汉化');
          this.retry(3000);
          return;
        }
        this.publish('waiting_app', '等待宿主启动');
        this.retry();
        return;
      }
      const browser = this.browser = this.client(this.endpoint.browserURL);
      await browser.connect();
      if (this.stopped) {
        browser.close();
        this.browser = undefined;
        return;
      }
      browser.on('Target.targetCreated', () => this.scheduleSync());
      browser.on('Target.targetInfoChanged', () => this.scheduleSync());
      browser.on('Target.targetDestroyed', () => this.scheduleSync());
      browser.on('disconnected', () => {
        if (this.browser !== browser) return;
        void this.disconnectPages();
        this.browser = undefined;
        if (!this.stopped) {
          this.reconnectionDelay = 1000;
          this.publish('waiting_app', '正在重连');
          this.retry();
        }
      });
      await browser.send('Target.setDiscoverTargets', { discover: true });
      this.reconnectionDelay = 1000;
      await this.sync();
    } catch (error) {
      await this.disconnectPages();
      const browser = this.browser;
      this.browser = undefined;
      browser?.close();
      this.publish('error', (error as Error).message);
      this.retry();
    }
  }

  retry(delay?: number): void {
    clearTimeout(this.reconnection);
    this.reconnection = undefined;
    if (this.stopped) return;
    const wait = delay ?? this.reconnectionDelay;
    this.reconnection = setTimeout(() => {
      this.reconnection = undefined;
      void this.tryConnect();
    }, wait);
    this.reconnection.unref?.();
    if (delay === undefined) this.reconnectionDelay = Math.min(30_000, this.reconnectionDelay * 2);
  }

  scheduleSync(delayMs = 100): void {
    if (this.stopped) return;
    clearTimeout(this.targetTimer);
    this.targetTimer = setTimeout(() => void this.sync().catch(err => this.publish('error', (err as Error).message)), delayMs);
    this.targetTimer.unref?.();
  }

  sync(): Promise<void> {
    this.syncPendingAgain = true;
    if (this.syncing) return this.syncing;
    this.syncing = Promise.resolve().then(async () => {
      do {
        this.syncPendingAgain = false;
        await this.syncPages();
      } while (this.syncPendingAgain && !this.stopped);
    }).finally(() => {
      this.syncing = undefined;
      if (this.syncPendingAgain && !this.stopped) this.scheduleSync(0);
    });
    return this.syncing;
  }

  private async syncPages(): Promise<void> {
    if (!this.endpoint || !this.browser || this.stopped) return;
    const browser = this.browser;
    const endpoint = this.endpoint;
    const revision = this.navigationRevision;
    const snapshotCurrent = () => {
      if (this.stopped || this.browser !== browser || this.endpoint !== endpoint) return false;
      if (revision !== this.navigationRevision) { this.syncPendingAgain = true; return false; }
      return true;
    };
    const doFetch = this.opts.io?.fetch ?? fetch;
    const response = await doFetch(`http://${new URL(endpoint.browserURL).host}/json/list`, {
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(2000)]),
      redirect: 'error',
    });
    const targets = (await response.json()) as { id: string; type: string; url: string; webSocketDebuggerUrl: string }[];
    // A navigation event is newer than this target-list snapshot. Never undo
    // an immediate forbidden-route detach with an in-flight stale response.
    if (!snapshotCurrent()) return;
    const permitted = targets.filter(target => allowedTarget(target, this.opts.host, this.opts.fixture?.origin));

    let failed = false;
    for (const [id, session] of this.pages) {
      if (!snapshotCurrent()) return;
      try {
        const target = permitted.find(t => t.id === id);
        if (!target) {
          await this.detach(session);
          this.pages.delete(id);
        } else if (target.url !== session.url || session.registeredUrl !== target.url || !isValidExecutionContextId(session.contextId)) {
          session.url = target.url;
          await this.refreshRegistration(session);
          if (!isValidExecutionContextId(session.contextId)) await this.bootstrap(session);
        }
      } catch {
        failed = true;
        if (this.pages.get(id) === session) this.pages.delete(id);
        await this.detach(session);
      }
    }

    for (const target of permitted) {
      if (!snapshotCurrent()) return;
      if (this.pages.has(target.id)) continue;
      let cdp: CdpLike | undefined;
      let session: PageSession | undefined;
      try {
        const socketURL = assertLoopback(target.webSocketDebuggerUrl, ['ws:', 'wss:']);
        if (Number(socketURL.port) !== endpoint.port) throw new Error('页面调试端口不一致');
        socketURL.hostname = new URL(endpoint.browserURL).hostname;
        cdp = this.client(socketURL.href);
        this.attaching.add(cdp);
        await cdp.connect();
        if (!snapshotCurrent()) { cdp.close(); return; }
        const page: PageSession = session = {
          cdp,
          targetId: target.id,
          url: target.url,
          navigationGeneration: 0,
          updateChain: Promise.resolve(),
        };
        cdp.on('disconnected', () => {
          if (!page.detaching && this.pages.get(target.id) === page) {
            this.pages.delete(target.id);
            this.scheduleSync();
          }
        });
        const navigate = (url: string, newDocument: boolean) => {
          if (page.detaching || this.stopped) return;
          this.navigationRevision += 1;
          page.url = url;
          if (newDocument) {
            page.navigationGeneration += 1;
            page.contextId = undefined;
          }
          if (!allowedTarget({ type: 'page', url }, this.opts.host, this.opts.fixture?.origin)) {
            if (this.pages.get(target.id) === page) this.pages.delete(target.id);
            void this.detach(page);
          }
          this.scheduleSync(0);
        };
        cdp.on('Page.frameNavigated', (event: { frame?: { id?: string; parentId?: string; url?: string } }) => {
          if (!event.frame?.parentId) {
            page.mainFrameId = event.frame?.id;
            navigate(event.frame?.url ?? page.url, true);
          }
        });
        cdp.on('Page.navigatedWithinDocument', (event: { frameId?: string; url?: string }) => {
          if (event.url && event.frameId === page.mainFrameId) navigate(event.url, false);
        });
        cdp.on('Runtime.executionContextCreated', (event: { context?: { id?: number; name?: string; auxData?: { frameId?: string; isDefault?: boolean } } }) => {
          const context = event.context;
          if (!page.detaching && !this.stopped && context?.name === this.worldName &&
            context.auxData?.isDefault === false && page.mainFrameId &&
            context.auxData.frameId === page.mainFrameId && isValidExecutionContextId(context.id)) {
            // New-document scripts can report before the next target-list sync.
            page.contextId = context.id;
          }
        });
        cdp.on('Runtime.executionContextsCleared', () => {
          page.navigationGeneration += 1;
          page.contextId = undefined;
          if (!page.detaching && !this.stopped) this.scheduleSync(300);
        });
        cdp.on('Runtime.executionContextDestroyed', (event: { executionContextId?: number }) => {
          if (event.executionContextId === page.contextId) {
            page.navigationGeneration += 1;
            page.contextId = undefined;
            if (!page.detaching && !this.stopped) this.scheduleSync(300);
          }
        });
        cdp.on('Runtime.bindingCalled', (event: { name: string; payload: string; executionContextId: number }) => {
          if (page.detaching || this.stopped || event.executionContextId !== page.contextId) return;
          if (event.name === HUD_BINDING) this.opts.onHudBinding?.(target.id, event.payload);
          if (this.opts.host.i18n && event.name === I18N_BINDING) this.opts.onI18nChanged?.(target.id, event.payload);
        });
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Runtime.addBinding', { name: HUD_BINDING, executionContextName: this.worldName });
        if (this.opts.host.i18n && !endpoint.legacyPatch && !endpoint.inspectionIncomplete) await cdp.send('Runtime.addBinding', { name: I18N_BINDING, executionContextName: this.worldName });
        if (page.detaching || !snapshotCurrent()) { await this.detach(page); return; }
        this.pages.set(target.id, page);
        await this.refreshRegistration(session);
        await this.bootstrap(session);
      } catch {
        failed = true;
        if (session) {
          if (this.pages.get(target.id) === session) this.pages.delete(target.id);
          await this.detach(session);
        } else cdp?.close();
      } finally {
        if (cdp) this.attaching.delete(cdp);
      }
    }

    if (!snapshotCurrent()) return;
    if (failed) this.scheduleSync(1500);
    if (this.pages.size > 0) this.publish('connected');
    else this.publish('waiting_window', '等待工作区窗口');
  }

  async ensureIsolatedContext(session: PageSession, frameId: string): Promise<{ contextId: number; navGeneration: number } | undefined> {
    const navGeneration = session.navigationGeneration;
    const context = await session.cdp.send('Page.createIsolatedWorld', { frameId, worldName: this.worldName });
    if (session.navigationGeneration !== navGeneration || session.detaching || this.stopped) return undefined;
    if (!isValidExecutionContextId(context?.executionContextId)) throw new StaleExecutionContextError();
    session.contextId = context.executionContextId;
    return { contextId: context.executionContextId, navGeneration };
  }

  async evaluateInIsolatedWorld(session: PageSession, expression: string): Promise<any> {
    const contextId = session.contextId;
    const generation = session.navigationGeneration;
    if (this.stopped || session.detaching || !isValidExecutionContextId(contextId)) {
      throw new StaleExecutionContextError();
    }
    let result;
    try { result = await session.cdp.evaluate(expression, contextId); }
    catch (error) {
      if (error instanceof StaleExecutionContextError || (error as { code?: number }).code === -32000) {
        if (session.contextId === contextId && session.navigationGeneration === generation) {
          session.contextId = undefined;
          this.scheduleSync(0);
        }
        throw new StaleExecutionContextError();
      }
      throw error;
    }
    if (this.stopped || session.detaching || session.contextId !== contextId || session.navigationGeneration !== generation) {
      throw new StaleExecutionContextError();
    }
    return result;
  }

  async applyDocumentRegistration(session: PageSession): Promise<void> {
    if (session.detaching || this.stopped) return;
    if (session.registration) {
      await session.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.registration });
      session.registration = undefined;
    }
    if (session.detaching || this.stopped) return;
    const registrationUrl = session.url;
    const registered = await session.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: this.guardedBoot(session),
      worldName: this.worldName,
    });
    if (session.detaching || this.stopped) {
      await session.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: registered.identifier });
      return;
    }
    session.registration = registered.identifier;
    session.registeredUrl = registrationUrl;
  }

  refreshRegistration(session: PageSession): Promise<void> {
    if (session.detaching) return Promise.resolve();
    session.updateChain = session.updateChain.catch(() => {}).then(() => this.applyDocumentRegistration(session));
    return session.updateChain;
  }

  private guardedBoot(session: PageSession): string {
    // New-document registrations also run on subframes and future navigations.
    const policy = { host: this.opts.host.id, blocked: this.opts.host.selectors.blockedPath,
      allowed: this.opts.host.selectors.allowedPath, fixture: this.opts.fixture?.origin };
    // document_start registrations wait for body; already-open pages (and vm tests
    // without a Document) run the boot script immediately.
    return 'if (globalThis.top === globalThis && (' + documentAllowed.toString() + ')(location.href,' + JSON.stringify(policy) +
      ')) {(function omniboxBootWhenReady(){try{if(typeof document!=="undefined"&&document.readyState==="loading"){document.addEventListener("DOMContentLoaded",omniboxBootWhenReady,{once:true});return;}}catch(e){}\n' +
      this.opts.getBootScript(session.url, session) + '\n})()}';
  }

  async bootstrap(session: PageSession): Promise<void> {
    if (session.detaching || this.stopped) return;
    const tree = await session.cdp.send('Page.getFrameTree');
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) {
      this.scheduleSync(300);
      return;
    }
    session.mainFrameId = frameId;
    const isolated = await this.ensureIsolatedContext(session, frameId);
    if (!isolated) return;
    await this.evaluateInIsolatedWorld(session, this.guardedBoot(session));
  }

  async pushMetrics(session: PageSession, payload: HudMetricsPayload): Promise<boolean> {
    const json = JSON.stringify(payload);
    const result = await this.evaluateInIsolatedWorld(
      session,
      `globalThis.__OMNIBOX_HUD_V1__?.applyMetrics(${json})`,
    );
    return result === true;
  }

  detach(session: PageSession): Promise<void> {
    const pending = this.detaching.get(session);
    if (pending) return pending;
    const cleanup = this.detachOnce(session).finally(() => this.detaching.delete(session));
    this.detaching.set(session, cleanup);
    return cleanup;
  }

  private async detachOnce(session: PageSession): Promise<void> {
    session.detaching = true;
    // Unresponsive pages must not delay the entire daemon for each CDP timeout.
    let deadline: NodeJS.Timeout | undefined;
    const restoration = async () => {
      try {
        await session.updateChain.catch(() => {});
        if (session.registration) {
          await session.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: session.registration });
        }
        let ctxId = session.contextId;
        if (!isValidExecutionContextId(ctxId)) {
          const tree = await session.cdp.send('Page.getFrameTree');
          const world = await session.cdp.send('Page.createIsolatedWorld', {
            frameId: tree.frameTree.frame.id,
            worldName: this.worldName,
          });
          ctxId = world?.executionContextId;
        }
        if (isValidExecutionContextId(ctxId)) {
          await session.cdp.evaluate(
            this.opts.host.i18n ? '(globalThis.__OMNIBOX_I18N_V1__?.dispose(),globalThis.__OMNIBOX_HUD_V1__?.dispose())' : 'globalThis.__OMNIBOX_HUD_V1__?.dispose()',
            ctxId,
          );
        }
      } catch { /* restoration best-effort */ }
    };
    try {
      await Promise.race([restoration(), new Promise<void>(resolve => { deadline = setTimeout(resolve, 750); })]);
    } finally {
      clearTimeout(deadline);
      session.cdp.close();
    }
  }

  async disconnectPages(): Promise<void> {
    const stale = [...this.pages.values()];
    this.pages.clear();
    await Promise.allSettled(stale.map(session => this.detach(session)));
  }

  dispose(): Promise<void> {
    return this.closing ??= this.shutdown();
  }
  private async shutdown(): Promise<void> {
    this.stopped = true;
    this.state = 'stopped';
    clearTimeout(this.reconnection);
    this.reconnection = undefined;
    clearTimeout(this.targetTimer);
    this.closeProfileWatchers();
    this.abort.abort();
    this.browser?.close();
    this.browser = undefined;
    for (const cdp of this.attaching) cdp.close();
    await this.disconnectPages();
    await Promise.allSettled(this.detaching.values());
    await Promise.allSettled([this.connecting, this.syncing]);
  }
}

export function buildBootScript(params: {
  hudSource: string;
  i18nSource?: string;
  selectors: unknown;
  host: ElectronHostId;
  i18nMode?: 'off' | 'full' | 'conservative' | 'legacy-blocked';
  dictionary?: unknown;
  origin?: string;
  hudLocale?: 'zh-Hans' | 'en';
}): string {
  const boot = {
    host: params.host,
    selectors: params.selectors,
    i18nMode: params.host === 'codex' ? 'off' : (params.i18nMode ?? 'full'),
    dictionary: params.dictionary ?? { entries: {} },
    coverageThreshold: (params.dictionary as { coverageThreshold?: number } | undefined)?.coverageThreshold,
    origin: params.origin,
  };
  const hudBoot = `globalThis.__OMNIBOX_HUD_BOOT__=${JSON.stringify({ host: params.host, selectors: params.selectors, ...(params.hudLocale ? { locale: params.hudLocale } : {}) })};`;
  const i18nBoot = params.host !== 'codex' && params.i18nSource
    ? `globalThis.__OMNIBOX_BOOT__=${JSON.stringify(boot)};${params.i18nSource}\n`
    : '';
  return `${i18nBoot}${hudBoot}\n${params.hudSource}`;
}
