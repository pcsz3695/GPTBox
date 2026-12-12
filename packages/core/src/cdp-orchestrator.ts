import { existsSync } from 'node:fs';
import { sessionIdsMatch } from './adapters/codex/sessions.ts';
import { loadRuntimeScripts } from '../../cdp-runtime/src/assets.ts';
import type { AntigravityLocale, CdpRuntimeStatus, HostConnectionState, HudMetricsPayload } from '../../shared/src/index.ts';
import { HOSTS, type ElectronHostId } from '../../cdp-runtime/src/hosts.ts';
import { CdpSessionManager, StaleExecutionContextError, buildBootScript, type PageSession, type SessionManagerOptions } from '../../cdp-runtime/src/session-manager.ts';

type Reader = (id: string, slot: string) => Promise<HudMetricsPayload | null>;
type Readers = Record<'codex', Reader>;
type HostOptionOverrides = Pick<SessionManagerOptions, 'fixture' | 'io' | 'createClient' | 'profileDir' | 'appPath'>;
type Slot = {
  host: ElectronHostId;
  target: string;
  page: PageSession;
  generation: number;
  id: string;
  slot: string;
  bindingId?: string;
  resolvedId?: string;
  revision: number;
  sequence: number;
  latest?: HudMetricsPayload;
  hadReal?: boolean;
  readyPushed?: boolean;
  fingerprint?: string;
  dom?: DomHint;
};
type DomHint = {
  modelId?: string;
  modelCapacity?: number;
  isStreaming?: boolean;
  waitingApproval?: boolean;
  activityPhase?: 'idle' | 'generating' | 'executing';
  isSubagentRunning?: boolean;
  runningSubagentCount?: number;
  childConversationIds?: string[];
  paneKind?: 'main' | 'subagent' | 'btw';
};
type I18nState = NonNullable<CdpRuntimeStatus['antigravityI18nState']>;

function buildReadyMetrics(slot: Slot, sequence: number): HudMetricsPayload & { paneBindingId?: string; association: 'exact' } {
  return {
    host: slot.host,
    paneSlotId: slot.slot,
    paneBindingId: slot.bindingId,
    association: 'exact',
    conversationId: 'default',
    sessionRevision: slot.revision,
    metricsSequence: sequence,
    activity: 'idle',
    availability: 'new_chat',
    turnCount: 0,
    currentTurnDurationSec: 0,
    tokensPerSecond: null,
    activeSubagents: 0,
    totalTokens: 0,
    cacheHitRatio: null,
    modelShortName: '',
    contextFillRatio: null,
    contextIsApproximate: false,
    compactionCount: 0,
    detail: {
      ttftSec: null,
      modelDurationSec: 0,
      toolDurationSec: 0,
      tokens: { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoningOutput: 0 },
      estimatedUsd: null,
      estimatedSavedUsd: null,
      usedModels: [],
    },
    updatedAtMs: Date.now(),
  };
}

function unavailableMetrics(slot: Slot): HudMetricsPayload {
  return { ...buildReadyMetrics(slot, slot.sequence), conversationId: slot.id, availability: 'unavailable' };
}

const ACTIVE_POLL_MS = 250;
const IDLE_POLL_MS = 1000;
const STREAM_TAIL_MS = 15_000;
export function hudPayloadIsActive(payload: { activity?: string | null; activeSubagents?: number | null }): boolean {
  if (payload.activity === 'streaming' || payload.activity === 'running' || payload.activity === 'waiting_approval') return true;
  return typeof payload.activeSubagents === 'number' && Number.isFinite(payload.activeSubagents) && payload.activeSubagents > 0;
}

export function metricsFingerprint(payload: object): string {
  const copy = JSON.parse(JSON.stringify(payload)) as HudMetricsPayload;
  copy.metricsSequence = 0;
  copy.updatedAtMs = 0;
  if (hudPayloadIsActive(copy)) {
    copy.currentTurnDurationSec = 0;
    // The renderer advances these clocks locally; phase/count changes still push.
    for (const key of ['inFlightModelDurationSeconds', 'inFlightToolDurationSeconds', 'currentTurnModelDurationSeconds', 'currentTurnToolDurationSeconds']) {
      if (key in copy) (copy as unknown as Record<string, unknown>)[key] = 0;
    }
    if (copy.detail) {
      copy.detail.modelDurationSec = 0;
      copy.detail.toolDurationSec = 0;
    }
  }
  return JSON.stringify(copy);
}

export function hudPollDelayMs(active: boolean, streamingEndedAt: number, now: number): number {
  if (active) return ACTIVE_POLL_MS;
  if (Number.isFinite(streamingEndedAt) && now - streamingEndedAt < STREAM_TAIL_MS) return ACTIVE_POLL_MS;
  return IDLE_POLL_MS;
}

function readDomHint(slot: { modelId?: unknown; modelCapacity?: unknown; isStreaming?: unknown; activityPhase?: unknown; isSubagentRunning?: unknown; runningSubagentCount?: unknown; childConversationIds?: unknown; paneKind?: unknown; waitingApproval?: unknown }): DomHint | undefined {
  const hint: DomHint = {};
  if (typeof slot.modelId === 'string' && /^[\w./:+-]{1,160}$/.test(slot.modelId)) hint.modelId = slot.modelId;
  if (typeof slot.modelCapacity === 'number' && Number.isSafeInteger(slot.modelCapacity) && slot.modelCapacity >= 4096 && slot.modelCapacity <= 10_000_000) hint.modelCapacity = slot.modelCapacity;
  if (typeof slot.isStreaming === 'boolean') hint.isStreaming = slot.isStreaming;
  if (typeof slot.waitingApproval === 'boolean') hint.waitingApproval = slot.waitingApproval;
  if (slot.activityPhase === 'idle' || slot.activityPhase === 'generating' || slot.activityPhase === 'executing') hint.activityPhase = slot.activityPhase;
  if (typeof slot.isSubagentRunning === 'boolean') hint.isSubagentRunning = slot.isSubagentRunning;
  if (typeof slot.runningSubagentCount === 'number' && Number.isSafeInteger(slot.runningSubagentCount) && slot.runningSubagentCount >= 0 && slot.runningSubagentCount <= 64) hint.runningSubagentCount = slot.runningSubagentCount;
  if (slot.paneKind === 'main' || slot.paneKind === 'subagent' || slot.paneKind === 'btw') hint.paneKind = slot.paneKind;
  if (Array.isArray(slot.childConversationIds)) {
    const ids = slot.childConversationIds.filter((id): id is string => typeof id === 'string' && /^[\w-]{1,160}$/.test(id)).slice(0, 32);
    if (ids.length) hint.childConversationIds = ids;
  }
  return hint.modelId || hint.modelCapacity || hint.waitingApproval !== undefined || hint.isStreaming !== undefined || hint.activityPhase || hint.isSubagentRunning !== undefined || hint.runningSubagentCount !== undefined || hint.childConversationIds || hint.paneKind ? hint : undefined;
}

function applyDomHint(packet: HudMetricsPayload, dom?: DomHint): HudMetricsPayload {
  if (!dom) return packet;
  const live = !['new_chat', 'cached', 'remote_stale', 'loading', 'unavailable'].includes(packet.availability || 'ready');
  if (!live) return { ...packet, activity: 'idle', activeSubagents: 0, runningSubagentCount: 0, isStreaming: false, isSubagentRunning: false, activityPhase: 'idle' } as HudMetricsPayload;
  // Codex reports the direct children of this thread. DOM cards can be duplicated
  // or remain mounted after completion, so even a confirmed zero takes precedence.
  const hasCensus = packet.host === 'codex' && Number.isSafeInteger(packet.subagentCount)
    && Number.isSafeInteger(packet.activeSubagents) && packet.activeSubagents >= 0;
  const activeSubagents = hasCensus ? packet.activeSubagents
    : Math.max(packet.activeSubagents || 0, dom.runningSubagentCount ?? (dom.isSubagentRunning ? 1 : 0));
  let activity = packet.activity;
  if (dom.waitingApproval) activity = 'waiting_approval';
  else if (live && dom.isStreaming) activity = dom.activityPhase === 'executing' ? 'running' : 'streaming';
  else if (!hasCensus && activeSubagents > 0 && activity === 'idle') activity = 'running';
  return {
    ...packet,
    activity,
    ...(dom.modelId ? { modelId: dom.modelId } : {}),
    ...(dom.modelCapacity ? { modelCapacity: dom.modelCapacity } : {}),
    ...(dom.isStreaming !== undefined ? { isStreaming: dom.isStreaming, domIsStreaming: dom.isStreaming } : {}),
    ...(dom.waitingApproval !== undefined ? { waitingApproval: dom.waitingApproval } : {}),
    activeSubagents,
    ...(dom.activityPhase ? { activityPhase: dom.activityPhase } : {}),
    isSubagentRunning: activeSubagents > 0,
    runningSubagentCount: activeSubagents,
    ...(dom.childConversationIds ? { childConversationIds: dom.childConversationIds } : {}),
    ...(dom.paneKind ? { paneKind: dom.paneKind } : {}),
  };
}

export class CdpOrchestrator {
  readonly managers = new Map<ElectronHostId, CdpSessionManager>();
  private readers: Readers;
  private slots = new Map<string, Slot>();
  private revision = 0;
  private locale: AntigravityLocale = 'system';
  private hud = true;
  private timer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private pollDue?: number;
  private hudActive = false;
  private streamingEndedAt = Number.NEGATIVE_INFINITY;
  private ticks = 0;
  private pending?: Promise<void>;
  private sampleAgain = false;
  private notify = () => {};
  private stopped = false;
  private closing?: Promise<void>;
  private configuration: Promise<void> = Promise.resolve();

  constructor(readers: Readers, options: Partial<Record<ElectronHostId, HostOptionOverrides>> = {}) {
    this.readers = readers;
    const host = HOSTS.codex;
    const { hud: hudSource } = loadRuntimeScripts();
    this.managers.set('codex', new CdpSessionManager({ host, ...options.codex,
      getBootScript: () => buildBootScript({ host: 'codex', selectors: host.selectors,
        hudSource: this.hud ? hudSource : '', hudLocale: this.hudLanguage() }),
      onHudBinding: (target, payload) => this.bind('codex', target, payload),
      onState: () => this.notify(),
    }));
  }

  private hudLanguage(): 'zh-Hans' | 'en' {
    return /^en(?:-|$)/i.test(this.locale) ? 'en' : 'zh-Hans';
  }

  private bind(host: ElectronHostId, target: string, raw: string) {
    const page = this.managers.get(host)?.pages.get(target);
    if (!page || this.stopped || !this.hud || typeof raw !== 'string' || raw.length > 16_384) return;
    let report;
    try { report = JSON.parse(raw); } catch { return; }
    if (report?.host !== host || !Array.isArray(report.slots) || report.slots.length > 32) return;
    const keep = new Set<string>();
    let updated = false;
    for (const slot of report.slots) {
      const id = slot?.conversationId ?? '';
      if (!slot || typeof slot.paneSlotId !== 'string' || slot.paneSlotId.length > 160 || !slot.paneSlotId ||
          typeof id !== 'string' || (id !== '' && !/^[\w-]{1,160}$/.test(id)) ||
          slot.bindingId !== undefined && (typeof slot.bindingId !== 'string' || !/^[\w-]{1,160}$/.test(slot.bindingId))) continue;
      const key = JSON.stringify([host, target, slot.paneSlotId]);
      keep.add(key);
      const hint = readDomHint(slot);
      const old = this.slots.get(key);
      if (old && old.id === id && old.bindingId === slot.bindingId && old.page === page && old.generation === page.navigationGeneration) {
        if (JSON.stringify(old.dom ?? null) !== JSON.stringify(hint ?? null)) { old.dom = hint; updated = true; }
        continue;
      }
      this.slots.set(key, { host, target, page, generation: page.navigationGeneration, slot: slot.paneSlotId,
        id, bindingId: slot.bindingId, revision: ++this.revision, sequence: 0, dom: hint });
      updated = true;
    }
    for (const [key, slot] of this.slots) {
      if (slot.host === host && slot.target === target && !keep.has(key)) {
        this.slots.delete(key);
        updated = true;
      }
    }
    if (updated && this.timer && !this.stopped) void this.sample();
  }

  private current(slot: Slot) {
    return !this.stopped && this.managers.get(slot.host)?.pages.get(slot.target) === slot.page &&
      slot.generation === slot.page.navigationGeneration && !slot.page.detaching;
  }

  pollDelayMs(now = Date.now()): number {
    return hudPollDelayMs(this.hudActive, this.streamingEndedAt, now);
  }

  private observeHudActivity(anyActive: boolean, now = Date.now()) {
    if (anyActive) this.hudActive = true;
    else if (this.hudActive) {
      this.hudActive = false;
      this.streamingEndedAt = now;
    }
  }

  private schedulePoll() {
    if (this.stopped || !this.timer) return;
    const wait = this.pollDelayMs();
    const due = Date.now() + wait;
    if (this.pollTimer && this.pollDue !== undefined && this.pollDue <= due + 20) return;
    clearTimeout(this.pollTimer);
    this.pollDue = due;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      this.pollDue = undefined;
      void this.sample();
    }, wait);
    this.pollTimer.unref();
  }

  private async pushIfChanged(key: string, slot: Slot, packet: HudMetricsPayload): Promise<boolean> {
    if (slot.fingerprint === metricsFingerprint(packet)) return false;
    const stamped = {
      ...packet,
      paneSlotId: slot.slot,
      paneBindingId: slot.bindingId,
      sessionRevision: slot.revision,
      metricsSequence: ++slot.sequence,
    };
    const accepted = await this.managers.get(slot.host)!.pushMetrics(slot.page, stamped);
    if (!this.current(slot) || this.slots.get(key) !== slot) return false;
    if (accepted !== true) return false;
    slot.fingerprint = metricsFingerprint(stamped);
    slot.latest = stamped;
    return true;
  }

  async sample() {
    if (this.stopped) return;
    this.sampleAgain = true;
    if (this.pending) return this.pending;
    this.pending = (async () => {
      do {
        this.sampleAgain = false;
        let changed = false;
        let anyActive = false;
        for (const [key, slot] of this.slots) {
          if (!this.current(slot)) { this.slots.delete(key); changed = true; continue; }
          try {
            // A blank Work page must never ask for a recent session from disk.
            const data = slot.id ? await this.readers.codex(slot.id, slot.slot) : null;
            if (!this.current(slot) || this.slots.get(key) !== slot) continue;
            const validReal = Boolean(
              data &&
              data.host === slot.host &&
              /^[\w-]{1,160}$/.test(data.conversationId) &&
              sessionIdsMatch(data.conversationId, slot.id),
            );
            if (!validReal || !data) {
              if (!slot.id && !slot.hadReal) {
                if (!slot.readyPushed) {
                  slot.resolvedId = 'default';
                  const readyPacket = buildReadyMetrics(slot, ++slot.sequence);
                  const accepted = await this.managers.get(slot.host)!.pushMetrics(slot.page, readyPacket);
                  if (accepted === true && this.current(slot) && this.slots.get(key) === slot) {
                    slot.readyPushed = true;
                    slot.latest = readyPacket;
                    slot.fingerprint = metricsFingerprint(readyPacket);
                    changed = true;
                  }
                }
                continue;
              }
              if (slot.id) {
                // The isolated-world renderer accepts unavailable as a distinct empty state.
                slot.hadReal = false;
                if (await this.pushIfChanged(key, slot, unavailableMetrics(slot))) changed = true;
              } else if (slot.latest) { await this.clearMetrics(slot); changed = true; }
              continue;
            }
            if (slot.resolvedId && slot.resolvedId !== data.conversationId) {
              slot.revision = ++this.revision;
              slot.sequence = 0;
              slot.fingerprint = undefined;
            }
            slot.resolvedId = data.conversationId;
            slot.hadReal = true;
            slot.readyPushed = false;
            const packet = applyDomHint({ ...data, conversationId: slot.id, paneSlotId: slot.slot, paneBindingId: slot.bindingId,
              association: 'exact' as const, sessionRevision: slot.revision, metricsSequence: slot.sequence }, slot.dom);
            if (hudPayloadIsActive(packet)) anyActive = true;
            if (await this.pushIfChanged(key, slot, packet)) changed = true;
          } catch {
            if (!this.current(slot) || this.slots.get(key) !== slot) continue;
            slot.readyPushed = false;
            // Reader errors freeze the last exact snapshot. Navigation/binding changes
            // create a different Slot, so this cannot carry telemetry into another pane.
            if (slot.latest && slot.hadReal && this.current(slot)) {
              const cached = { ...slot.latest, availability: 'cached', activity: 'idle', activeSubagents: 0, waitingSubagents: 0, waitingForAgent: false, runningSubagentCount: 0,
                isStreaming: false, domIsStreaming: false, isSubagentRunning: false, activityPhase: 'idle' } as HudMetricsPayload;
              if (await this.pushIfChanged(key, slot, cached).catch(() => false)) changed = true;
            } else if (slot.id) {
              if (await this.pushIfChanged(key, slot, unavailableMetrics(slot)).catch(() => false)) changed = true;
            } else if (slot.latest) { await this.clearMetrics(slot).catch(() => {}); changed = true; }
          }
        }
        this.observeHudActivity(anyActive);
        if (changed && !this.stopped) this.notify();
      } while (this.sampleAgain && !this.stopped);
    })().finally(() => {
      this.pending = undefined;
      if (this.timer && !this.stopped) this.schedulePoll();
    });
    return this.pending;
  }

  private async clearMetrics(slot: Slot) {
    slot.latest = undefined;
    slot.fingerprint = undefined;
    slot.readyPushed = false;
    if (!this.current(slot)) return;
    const packet = { paneSlotId: slot.slot, paneBindingId: slot.bindingId, sessionRevision: slot.revision, metricsSequence: ++slot.sequence };
    await this.managers.get(slot.host)!.evaluateInIsolatedWorld(slot.page, 'globalThis.__GPTBOX_HUD_V1__?.clearMetrics(' + JSON.stringify(packet) + ')');
  }

  private pageHasBoundSlot(host: ElectronHostId, targetId: string): boolean {
    for (const slot of this.slots.values()) {
      if (slot.host === host && slot.target === targetId && this.current(slot)) return true;
    }
    return false;
  }

  private housekeeping() {
    if (this.stopped) return;
    this.ticks += 1;
    for (const [hostId, m] of this.managers) {
      if (this.stopped || m.stopped) continue;
      if (!m.browser) {
        if (this.ticks % 5 === 0) m.watchProfiles?.();
        void m.tryConnect?.();
      } else if (m.pages.size === 0) {
        void m.sync?.();
      } else if (this.hud && this.ticks % 2 === 0) {
        for (const page of m.pages.values()) {
          if (!page.detaching && !this.pageHasBoundSlot(hostId, page.targetId)) {
            void m.evaluateInIsolatedWorld?.(page, 'globalThis.__GPTBOX_HUD_V1__?.reportBindings?.()')?.catch(() => {});
          }
        }
      }
    }
  }

  start(locale: AntigravityLocale, hud: boolean, notify: () => void, _cursorI18n = true) {
    if (this.stopped || this.timer) return;
    this.locale = locale; this.hud = hud; this.notify = notify;
    for (const m of this.managers.values()) { m.watchProfiles?.(); void m.tryConnect?.(); }
    this.timer = setInterval(() => void this.housekeeping(), 1000);
    this.timer.unref();
    this.schedulePoll();
  }

  configure(locale: AntigravityLocale, hud: boolean, _cursorI18n?: boolean): Promise<void> {
    const next = this.configuration.then(() => this.applyConfiguration(locale, hud));
    this.configuration = next.catch(() => {});
    return next;
  }

  private async applyConfiguration(locale: AntigravityLocale, hud: boolean) {
    if (this.stopped) return;
    const changedHud = this.hud !== hud;
    const changedLocale = this.locale !== locale;
    this.locale = locale; this.hud = hud;
    if (!hud) this.slots.clear();
    for (const m of this.managers.values()) {
      if (!changedHud && !changedLocale) continue;
      for (const page of m.pages.values()) {
        if (this.stopped) return;
        try {
          await m.refreshRegistration(page);
          if (changedHud) {
            if (!hud) await m.evaluateInIsolatedWorld(page, 'globalThis.__GPTBOX_HUD_V1__?.dispose()');
            await m.bootstrap(page);
          }
          if (hud && (changedHud || changedLocale)) {
            await m.evaluateInIsolatedWorld(page, 'globalThis.__GPTBOX_HUD_V1__?.setLanguage(' + JSON.stringify(this.hudLanguage()) + ')');
          }
        } catch (error) {
          // A single page can navigate or disappear while settings are applied.
          // Persist the requested settings and let the manager recover that page.
          if (error instanceof StaleExecutionContextError) page.contextId = undefined;
          m.scheduleSync();
        }
      }
    }
    this.notify();
  }

  connection(state: HostConnectionState): HostConnectionState {
    if (state.host !== 'codex') return state;
    const manager = this.managers.get(state.host);
    if (!manager) return state;
    const running = ['connected','debug_port_missing','waiting_window','legacy_blocked'].includes(manager.state);
    return { ...state, installed: existsSync(HOSTS[state.host].appPath()) || running, running,
      cdpConnected: manager.state === 'connected', needsSafeRestartForCdp: manager.state === 'debug_port_missing',
      ...(manager.state === 'error' ? { lastError: '宿主调试连接未通过校验' } : {}) };
  }

  status(): Omit<CdpRuntimeStatus, 'hosts'> & { cursorI18n: boolean; cursorI18nState: I18nState } {
    return { hudEnabled: this.hud, cursorI18n: false,
      hudMetrics: [...this.slots.values()].filter(s => s.latest && this.current(s)).map(s => s.latest!),
      antigravityI18nState: { locale: this.locale, mode: 'disabled' },
      cursorI18nState: { locale: 'en-US', mode: 'disabled' } };
  }

  stop(): Promise<void> { return this.close(); }

  close(): Promise<void> {
    return this.closing ??= this.shutdown();
  }
  private async shutdown() {
    this.stopped = true; clearInterval(this.timer); clearTimeout(this.pollTimer); this.pollTimer = undefined; this.pollDue = undefined;
    await Promise.allSettled([...this.managers.values()].map(m => m.dispose()));
    await this.configuration; await this.pending; this.slots.clear();
  }
}
