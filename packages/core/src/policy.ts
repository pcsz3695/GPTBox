import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RefreshMode } from '../../shared/src/index.ts';
import { Failure } from './contracts.ts';

export class LogRedactor {
  static redact(value: string) {
    return value.replace(/(?:Bearer\s+)[^\s"',;]+/gi, 'Bearer [redacted]')
      .replace(/((?:set-cookie|cookie)\s*:\s*)[^\r\n]+/gi, '$1[redacted]')
      .replace(/(["']?(?:access_token|refresh_token|id_token|accessToken|X-(?:GPTBox|OmniBox)-Access)["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[redacted]')
      .replace(/((?:(?:--)?csrf_token|x-codeium-csrf-token|ANTIGRAVITY_SERVER_CSRF_TOKEN)["']?\s*(?:[:=]\s*|\s+)["']?)[^"'\s,}]+/gi, '$1[redacted]')
      .replace(/\b(?:sk-[\w-]{8,}|AIza[\w-]{12,}|xai-[\w-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[\w]{20,}|glpat-[\w-]{20,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[redacted]')
      .replace(/(\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|XAI_API_KEY|GOOGLE_API_KEY|API_KEY|x-api-key)\s*[:=]\s*["']?)[^"'\s,;}]+/gi, '$1[redacted]')
      .replace(/(https?:\/\/)[^/\s:@]+:[^@\s]+@/gi, '$1[redacted]@')
      .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[private-email]')
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*\b/g, '[redacted]')
      .replace(/(?:file:\/\/(?:localhost)?\/(?:(?:[A-Za-z]:\/)?Users|home)\/|[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)[^\s"'<>`]+/gi, '[private-path]');
  }
}
interface CredentialOptions<T> {
  manual: boolean;
  readWithoutUI: () => Promise<T | null>;
  promptOnce?: () => Promise<T | null>;
}

function userDeclined(error: unknown): boolean {
  if (error instanceof Failure && error.code === 'unavailable') return false;
  if (!error || typeof error !== 'object') return false;
  const mark = error as { code?: unknown; name?: unknown; userCancelled?: unknown };
  return mark.userCancelled === true || mark.code === 'user_cancelled' || mark.name === 'UserCancel';
}

export interface Cooldowns {
  get(scope: string): number;
  set(scope: string, until: number): void;
}

export class CredentialGate {
  private deniedUntil = new Map<string, number>();
  private prompting = new Set<string>();
  private now: () => number;
  private persisted?: Cooldowns;
  constructor(now = Date.now, persisted?: Cooldowns) { this.now = now; this.persisted = persisted; }
  forRefresh(manual: boolean): Pick<CredentialGate, 'read'> {
    let prompted = false;
    return {
      read: <T>(scope: string, options: CredentialOptions<T>) => this.read(scope, {
        manual: manual && options.manual, readWithoutUI: options.readWithoutUI,
        promptOnce: options.promptOnce ? async () => {
          if (prompted)
            throw new Failure('unavailable', '本次刷新已请求过授权');
          prompted = true;
          return options.promptOnce!();
        } : undefined
      })
    };
  }
  async read<T>(scope: string, options: CredentialOptions<T>): Promise<T> {
    const value = await options.readWithoutUI();
    if (value !== null)
      return value;
    if (!options.manual || (process.env.GPTBOX_ALLOW_INTERACTIVE_PROMPT ?? process.env.OMNIBOX_ALLOW_INTERACTIVE_PROMPT) === '0' || !options.promptOnce || this.prompting.has(scope) || this.now() < Math.max(this.deniedUntil.get(scope) ?? 0, this.persisted?.get(scope) ?? 0))
      throw new Failure('auth_required', '需要宿主授权');
    this.prompting.add(scope);
    try {
      let granted: T | null;
      try {
        granted = await options.promptOnce();
      } catch (e) {
        // A system failure or timeout must surface immediately. Only an explicit
        // user cancel joins the six-hour quiet period.
        if (!userDeclined(e)) throw e;
        granted = null;
      }
      if (granted === null) {
        const until = this.now() + 6 * 3600000;
        this.deniedUntil.set(scope, until);
        this.persisted?.set(scope, until);
        throw new Failure('auth_required', '授权未完成，六小时内不再提示');
      }
      return granted;
    } finally {
      this.prompting.delete(scope);
    }
  }
}

export interface Activity {
  panelOpen?: boolean;
  lastPanelMs?: number;
  lastActiveMs?: number;
  lowPower?: boolean;
  /** True when the process thermal state is serious or critical. */
  thermalPressure?: boolean;
  /** ProcessInfo thermal state: nominal/fair/serious/critical, or 0–3. */
  thermalState?: 'nominal' | 'fair' | 'serious' | 'critical' | number;
  /** Newest known coding-log mtime. When set, the directory probe is skipped. */
  codingActivityMs?: number;
  /** Homes whose known session logs are stat'd. Defaults to Codex and Antigravity. */
  codingHomes?: { codexHome?: string; antigravityHome?: string };
}

const MINUTE = 60_000;
const CODING_FRESH_MS = 5 * MINUTE;
const SCAN_BUDGET_MS = 150;
const SCAN_CACHE_MS = 30_000;
let codingScanCache: { key: string; at: number; value: number | null } | undefined;

function constrained(activity: Activity): boolean {
  if (activity.lowPower || activity.thermalPressure) return true;
  const thermal = activity.thermalState;
  return thermal === 'serious' || thermal === 'critical' || (typeof thermal === 'number' && thermal >= 2);
}

/** Age of the last panel interaction. Negative means the clock moved backwards. */
function panelInteractionAge(activity: Activity, now: number): number | null {
  if (typeof activity.lastPanelMs === 'number' && Number.isFinite(activity.lastPanelMs)) return now - activity.lastPanelMs;
  if (activity.panelOpen) return 0;
  return null;
}

function codingDirs(activity: Activity): { codex: string; antigravity?: string } {
  const homes = activity.codingHomes;
  const codexHome = homes?.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');
  const antigravityHome = homes?.antigravityHome;
  return { codex: join(codexHome, 'sessions'), antigravity: antigravityHome ? join(antigravityHome, 'conversations') : undefined };
}

function isCodingLog(name: string, kind: 'codex' | 'antigravity'): boolean {
  if (kind === 'codex') return name.endsWith('.jsonl') && !name.startsWith('.');
  return name.endsWith('.db-wal');
}

function considerLog(path: string, now: number, state: { newest: number; fresh: boolean }) {
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink()) return;
  if (st.mtimeMs > state.newest) state.newest = st.mtimeMs;
  if (now - st.mtimeMs < CODING_FRESH_MS) state.fresh = true;
}

function walkLogs(dir: string, kind: 'codex' | 'antigravity', depth: number, deadline: number, now: number, state: { newest: number; fresh: boolean }) {
  if (state.fresh || depth > 6 || Date.now() > deadline) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  const nested: string[] = [];
  for (const entry of entries) {
    if (state.fresh || Date.now() > deadline) return;
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { nested.push(path); continue; }
    if (!entry.isFile() || !isCodingLog(entry.name, kind)) continue;
    try { considerLog(path, now, state); }
    catch { /* an unreadable log is not activity */ }
  }
  for (const path of nested) walkLogs(path, kind, depth + 1, deadline, now, state);
}

function scanCodingLogs(activity: Activity, now: number): number | null {
  const dirs = codingDirs(activity);
  const key = dirs.codex + '\0' + dirs.antigravity;
  const cached = codingScanCache;
  if (!activity.codingHomes && cached && cached.key === key && Date.now() - cached.at < SCAN_CACHE_MS) return cached.value;
  const deadline = Date.now() + SCAN_BUDGET_MS;
  const state = { newest: Number.NEGATIVE_INFINITY, fresh: false };
  for (const [kind, dir] of [['codex', dirs.codex], ['antigravity', dirs.antigravity]] as const) {
    if (!dir) continue;
    let root;
    try { root = lstatSync(dir); }
    catch { continue; }
    if (!root.isDirectory() || root.isSymbolicLink()) continue;
    walkLogs(dir, kind, 0, deadline, now, state);
    if (state.fresh) break;
  }
  const value = Number.isFinite(state.newest) ? state.newest : null;
  if (!activity.codingHomes) codingScanCache = { key, at: Date.now(), value };
  return value;
}

function codingActivityMs(activity: Activity, now: number): number | null {
  if (typeof activity.codingActivityMs === 'number' && Number.isFinite(activity.codingActivityMs)) return activity.codingActivityMs;
  return scanCodingLogs(activity, now);
}

export function refreshDelay(mode: RefreshMode, activity: Activity, now = Date.now()): number | null {
  if (mode === 'manual_only')
    return null;
  if (constrained(activity)) return 30 * MINUTE;
  const panelAge = panelInteractionAge(activity, now);
  // Recent interaction and the warm panel window are already at least as fast as coding activity.
  if (panelAge !== null && panelAge <= 5 * MINUTE) return 2 * MINUTE;
  if (panelAge !== null && panelAge <= 60 * MINUTE) return 5 * MINUTE;
  const codingAt = codingActivityMs(activity, now);
  if (codingAt !== null && now - codingAt < CODING_FRESH_MS) return 5 * MINUTE;
  if (panelAge !== null && panelAge < 4 * 60 * MINUTE) return 15 * MINUTE;
  return 30 * MINUTE;
}

export class AdaptiveScheduler {
  private timer?: NodeJS.Timeout;
  private revision = 0;
  private due = Infinity;
  private running = false;
  private mode: RefreshMode = 'adaptive';
  private activity: Activity = {};
  private refresh: () => Promise<void>;
  constructor(refresh: () => Promise<void>) { this.refresh = refresh; }
  configure(mode: RefreshMode, activity: Activity = this.activity) {
    const delay = refreshDelay(mode, activity);
    const target = delay == null ? Infinity : Date.now() + delay;
    const same = this.mode === mode && refreshDelay(this.mode, this.activity) === delay;
    this.mode = mode;
    this.activity = activity;
    if (same && this.timer && this.due <= target)
      return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.revision++;
    if (delay === null || this.running)
      return;
    this.due = target;
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      this.running = true;
      const revision = this.revision;
      try {
        await this.refresh();
      } finally {
        this.running = false;
        if (revision === this.revision || this.mode === 'adaptive')
          this.configure(this.mode);
      }
    }, delay);
    this.timer.unref();
  }
  stop() { clearTimeout(this.timer); this.timer = undefined; this.due = Infinity; this.revision++; this.mode = 'manual_only'; }
}
