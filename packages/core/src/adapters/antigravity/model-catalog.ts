/**
 * Antigravity model catalog: model enum → canonical id, display name, context window and pricing key.
 *
 * Sources: GravityBox (MIT) `assets/model-catalog.json` (pricingVersion 2026-11-19-r2),
 * `model-identity.ts`, `hud/model-catalog.ts`, `usage-types.ts#resolveDatabaseModelFullName`,
 * plus enum ids observed in live Antigravity gen_metadata (chat_model.field 3 paired with
 * response model field 19 and display label field 21).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { billingModelName } from '../model-name.ts';

export const MODEL_CATALOG_VERSION = 'gravitybox-2026-11-19-r2+agy-enum-2026-12-06';

export const DEFAULT_CONTEXT_CAPACITY_TOKENS = 200_000;

type Effort = 'minimal' | 'extra_low' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'thinking';

interface EnumEntry { id: string; effort?: Effort }

/**
 * Antigravity numeric model enums. Values > 1000 are `MODEL_PLACEHOLDER_M<enum-1000>`.
 * Only ids proven by GravityBox or by live response-model/label pairs are listed.
 */
export const MODEL_ENUMS: Readonly<Record<number, EnumEntry>> = Object.freeze({
  1318: { id: 'gemini-3.8-flash', effort: 'high' },
  1402: { id: 'claude-opus-5-5', effort: 'high' },
  1418: { id: 'gemini-4-argon', effort: 'medium' },
  1427: { id: 'gemini-4-carbon', effort: 'high' },
  1437: { id: 'gemini-4-carbon', effort: 'medium' },
  1530: { id: 'gemini-4-hydrogen', effort: 'high' },
  1532: { id: 'gemini-4-neon', effort: 'high' },
  1533: { id: 'gemini-4-neon', effort: 'medium' },
  1667: { id: 'gemini-4-carbon' },
  1668: { id: 'gemini-4-argon' },
  1669: { id: 'gemini-3.8-flash' },
  1681: { id: 'gemini-4-argon' },
});

/** GravityBox catalog aliases (orchestrator wrappers, worker ids, tiered variants, placeholders). */
export const MODEL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'gemini-pro-orchestrator-g1-pro': 'gemini-4-argon',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-carbon': 'gemini-4-carbon',
  'gemini-pro-orchestrator': 'gemini-4-argon',
  'orchestrator (argon)': 'gemini-4-argon',
  'orchestrator (carbon)': 'gemini-4-carbon',
  'orchestrator (neon)': 'gemini-4-neon',
  'gemini-flash-worker-agy': 'gemini-3.8-flash',
  'gemini-flash-worker': 'gemini-3.8-flash',
  'gemini flash': 'gemini-3.8-flash',
  'gemini-flash': 'gemini-3.8-flash',
  'gemini-4-hydrogen-tiered': 'gemini-4-hydrogen',
  'gemini-4-neon-tiered': 'gemini-4-neon',
  'model_placeholder_m667': 'gemini-4-carbon',
  'model_placeholder_m668': 'gemini-4-argon',
  'model_placeholder_m669': 'gemini-3.8-flash',
  'model_placeholder_m681': 'gemini-4-argon',
});

/** Display names (GravityBox catalog names + INTERNAL_DISPLAY_NAME_OVERRIDES). */
export const MODEL_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
  'gemini-2.5-pro': 'Gemini 2.5 Pro',
  'gemini-3-flash': 'Gemini 3 Flash',
  'gemini-3-flash-a': 'Gemini 3 Flash',
  'gemini-3.1-pro': 'Gemini 3.1 Pro',
  'gemini-3.5-flash': 'Gemini 3.5 Flash',
  'gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite',
  'gemini-3.6-flash': 'Gemini 3.6 Flash',
  'gemini-3.6-flash-tiered': 'Gemini 3.6 Flash',
  'gemini-3.6-flash-exp-a': 'Gemini 3.6 Flash',
  'gemini-3.7-flash': 'Gemini 3.7 Flash',
  'gemini-3.7-flash-tiered': 'Gemini 3.7 Flash',
  'gemini-3.7-flash-safety-le': 'Gemini 3.7 Flash',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-control': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-n': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-tiered': 'Gemini 3.8 Flash',
  'gemini-3.8-flash-exp-a': 'Gemini 3.8 Flash',
  'gemini-3.8-pro': 'Gemini 3.8 Pro',
  'gemini-3.9-flash': 'Gemini 3.9 Flash',
  'gemini-pro-default': 'Gemini Pro',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-4-argon-trial': 'Gemini 4 Argon Trial',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-carbon-trial': 'Gemini 4 Carbon Trial',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-4-neon': 'Gemini 4 Neon',
  'claude-3-5-haiku': 'Claude 3.5 Haiku',
  'claude-3-5-sonnet': 'Claude 3.5 Sonnet',
  'claude-3-7-sonnet': 'Claude 3.7 Sonnet',
  'claude-opus-4-6': 'Claude Opus 4.6',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'gpt-4o': 'GPT-4o',
  'gpt-4o-mini': 'GPT-4o mini',
  'gpt-oss-120b': 'GPT-OSS 120B',
});

/** Short HUD labels (third HUD segment is narrow). */
const SHORT_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'gemini-4-argon': 'Argon', 'gemini-4-carbon': 'Carbon', 'gemini-4-hydrogen': 'Hydrogen', 'gemini-4-neon': 'Neon',
  'gemini-4-argon-trial': 'Argon', 'gemini-4-carbon-trial': 'Carbon',
});

/** Effective Antigravity context thresholds (GravityBox catalog: ≤200K standard, GPT 128K; no 1M/2M). */
export const MODEL_CAPACITIES: Readonly<Record<string, number>> = Object.freeze({
  'gpt-4o': 128_000, 'gpt-4o-mini': 128_000, 'gpt-oss-120b': 128_000,
});

const EFFORT_TOKENS = 'extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking';
const TIERED_OR_EFFORT_SUFFIX_RE = new RegExp(`(?:-(?:tiered|${EFFORT_TOKENS}))+$`, 'i');
const LABEL_EFFORT_RE = /\s*[（(]\s*(extra[\s_-]*high|extra[\s_-]*low|x[\s_-]*high|x[\s_-]*low|extra|high|medium|low|minimal|max|thinking)\s*[）)]\s*$/i;
const PLACEHOLDER_RE = /^model_placeholder_m(\d+)$/i;
const AMBIGUOUS_RE = /^(?:gemini-pro-orchestrator(?:-g1-pro)?|gemini-flash-worker(?:-agy)?|orchestrator|gemini-flash|gemini flash|model_placeholder_m\d+)$/i;

const EFFORT_WORDS: Readonly<Record<string, Effort>> = {
  minimal: 'minimal', extra_low: 'extra_low', extralow: 'extra_low', xlow: 'extra_low', x_low: 'extra_low',
  low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', x_high: 'xhigh', extra_high: 'xhigh',
  extrahigh: 'xhigh', extra: 'xhigh', max: 'max', thinking: 'thinking',
};

function effortWord(raw: string | undefined | null): Effort | undefined {
  if (!raw) return undefined;
  return EFFORT_WORDS[raw.trim().toLowerCase().replace(/[\s-]+/g, '_')];
}

const NAME_TO_ID = new Map(Object.entries(MODEL_NAMES).map(([id, name]) => [name.toLowerCase(), id] as const));

function knownId(id: string): boolean {
  return Object.hasOwn(MODEL_NAMES, id);
}

function alias(raw: string): string | undefined {
  const key = raw.trim().toLowerCase();
  return Object.hasOwn(MODEL_ALIASES, key) ? MODEL_ALIASES[key] : undefined;
}

/** Normalize a raw id: provider prefix, date suffix, claude dotted version, effort/tier suffix, aliases. */
export function canonicalModelId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const direct = alias(raw);
  if (direct) return direct;
  let id = billingModelName(raw.trim().replace(/^models\//i, ''));
  if (id === 'unknown') return null;
  const viaAlias = alias(id);
  if (viaAlias) return viaAlias;
  if (knownId(id)) return id;
  const stripped = id.replace(TIERED_OR_EFFORT_SUFFIX_RE, '');
  if (stripped && stripped !== id) {
    const a = alias(stripped);
    if (a) return a;
    id = stripped;
  }
  return id;
}

function idFromLabel(label: string | null | undefined): string | null {
  if (!label || !label.trim()) return null;
  let text = label.trim().replace(LABEL_EFFORT_RE, '').trim();
  const orch = text.match(/^orchestrator\s*[（(]\s*([^）)]+?)\s*[）)]$/i) ?? text.match(/^(.+?)\s*[（(]\s*orchestrator\s*[）)]$/i);
  if (orch?.[1]) text = orch[1].trim();
  text = text.replace(/^orchestrator(?:\s*[:·•/-]\s*|\s+)/i, '').trim();
  if (!text || /^(?:orchestrator|gemini flash|gemini pro)$/i.test(text)) return alias(text) ?? null;
  const byName = NAME_TO_ID.get(text.toLowerCase());
  if (byName) return byName;
  const a = alias(text) ?? alias(`orchestrator (${text})`);
  if (a) return a;
  if (/^[a-z]+$/i.test(text)) {
    const codename = alias(`gemini-pro-orchestrator-${text.toLowerCase()}`);
    if (codename) return codename;
  }
  const normalized = text.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '');
  return normalized ? canonicalModelId(normalized) : null;
}

export interface ResolvedModel {
  /** Canonical model id used for pricing and the ledger, or null when nothing identifies the model. */
  id: string | null;
  displayName: string;
  shortName: string;
  effort?: Effort;
  capacityTokens: number;
  /** True when no explicit catalog capacity applies (default 200K). */
  capacityIsFallback: boolean;
}

export interface ModelEvidence {
  responseModel?: string | null;
  label?: string | null;
  modelEnum?: number | null;
  plannerModelName?: string | null;
}

/** GravityBox resolveDatabaseModelFullName: response id → label → enum → placeholder → planner. */
export function resolveModel(evidence: ModelEvidence | string | null | undefined): ResolvedModel {
  const e: ModelEvidence = typeof evidence === 'string' ? { responseModel: evidence } : evidence ?? {};
  const raw = typeof e.responseModel === 'string' ? e.responseModel.trim().replace(/^models\//i, '') : '';
  const label = typeof e.label === 'string' ? e.label.trim() : '';
  const enumEntry = typeof e.modelEnum === 'number' ? lookupModelEnum(e.modelEnum) : undefined;
  let effort: Effort | undefined = effortWord(label.match(LABEL_EFFORT_RE)?.[1])
    ?? effortWord(raw.match(new RegExp(`-(${EFFORT_TOKENS})$`, 'i'))?.[1])
    ?? enumEntry?.effort;
  if (effort === 'thinking' && /^claude-/i.test(raw)) effort = undefined;
  let id: string | null = null;
  const ambiguous = !raw || AMBIGUOUS_RE.test(raw) || /^orchestrator\b/i.test(raw);
  if (!ambiguous) id = canonicalModelId(raw);
  if (!id) id = idFromLabel(label);
  if (!id && /^orchestrator\b/i.test(raw)) id = idFromLabel(raw);
  if (!id && enumEntry) id = enumEntry.id;
  if (!id && typeof e.modelEnum === 'number' && e.modelEnum > 1000) id = alias(`model_placeholder_m${e.modelEnum - 1000}`) ?? null;
  if (!id && raw) {
    const placeholder = raw.match(PLACEHOLDER_RE);
    const viaEnum = placeholder ? lookupModelEnum(Number(placeholder[1]) + 1000)?.id : undefined;
    id = alias(raw) ?? viaEnum ?? null;
  }
  if (!id && e.plannerModelName) id = canonicalModelId(e.plannerModelName) ?? idFromLabel(e.plannerModelName);
  if (!id && raw) id = canonicalModelId(raw);
  const cleanLabel = label.replace(LABEL_EFFORT_RE, '').trim();
  const displayName = (id && MODEL_NAMES[id]) || (id ? autoDisplayName(id) : null) || cleanLabel || raw || '未知模型';
  const capacity = id ? MODEL_CAPACITIES[id] ?? (/^(?:gpt-(?:4o|4\.1|[5-9]|oss)|o[134](?:-|$))/i.test(id) ? 128_000 : undefined) : undefined;
  return {
    id,
    displayName,
    shortName: (id && SHORT_NAMES[id]) || shortDisplay(displayName),
    ...(effort ? { effort } : {}),
    capacityTokens: capacity ?? DEFAULT_CONTEXT_CAPACITY_TOKENS,
    capacityIsFallback: capacity === undefined && !(id && (knownId(id) || /^(?:gemini|claude)-/.test(id))),
  };
}

function autoDisplayName(id: string): string | null {
  const gemini = id.match(/^gemini-(\d+(?:\.\d+)?)-([a-z][a-z0-9]*)(?:-(trial|preview|exp))?$/i);
  if (gemini) return `Gemini ${gemini[1]} ${cap(gemini[2]!)}${gemini[3] ? ' ' + cap(gemini[3]) : ''}`;
  const claude = id.match(/^claude-([a-z]{3,16})-(\d+)-(\d+)$/i);
  if (claude) return `Claude ${cap(claude[1]!)} ${claude[2]}.${claude[3]}`;
  const gpt = id.match(/^gpt-(\d+(?:\.\d+)?)(?:-([a-z0-9-]+))?$/i);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ' ' + gpt[2].split('-').map(cap).join(' ') : ''}`;
  return null;
}

function cap(s: string): string { return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase(); }

function shortDisplay(name: string): string {
  return name.replace(/^(?:Gemini|Claude)\s+(?=\S)/, '');
}

const runtimeEnums = new Map<number, EnumEntry>();
const observedModels = new Map<string, ObservedModel>();
let observedDirectory: string | null = null;

export interface ObservedModel {
  id: string;
  displayName: string;
  modelEnum?: number;
  source: string;
  seenAt: string;
}

function lookupModelEnum(modelEnum: number): EnumEntry | undefined {
  if (!Number.isInteger(modelEnum) || modelEnum <= 0) return undefined;
  if (Object.hasOwn(MODEL_ENUMS, modelEnum)) return MODEL_ENUMS[modelEnum];
  return runtimeEnums.get(modelEnum);
}

function persistObserved(): void {
  if (!observedDirectory) return;
  try {
    mkdirSync(observedDirectory, { recursive: true, mode: 0o700 });
    const path = join(observedDirectory, 'observed-models.json');
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ models: [...observedModels.values()] }) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } catch { /* observation must not break a scan */ }
}

/** Remember enums and model ids seen in live sessions. Unknown ids stay on the unpriced list. */
export function registerObservedModel(input: {
  id?: string | null;
  modelEnum?: number | null;
  label?: string | null;
  source?: string;
}): ObservedModel | null {
  const source = input.source?.trim() || 'observed';
  const modelEnum = typeof input.modelEnum === 'number' && input.modelEnum > 0 ? input.modelEnum : undefined;
  let id = canonicalModelId(typeof input.id === 'string' ? input.id : null) ?? canonicalModelId(input.label);
  if (!id && modelEnum) id = lookupModelEnum(modelEnum)?.id ?? null;
  if (!id && modelEnum) id = `model-enum-${modelEnum}`;
  if (!id) return null;
  if (modelEnum && !Object.hasOwn(MODEL_ENUMS, modelEnum)) runtimeEnums.set(modelEnum, { id });
  const previous = observedModels.get(id);
  const row: ObservedModel = {
    id,
    displayName: MODEL_NAMES[id] || input.label?.trim() || autoDisplayName(id) || id,
    ...(modelEnum ? { modelEnum } : {}),
    source,
    seenAt: new Date().toISOString(),
  };
  observedModels.set(id, row);
  if (!previous) persistObserved();
  return row;
}

export function listObservedModels(): ObservedModel[] {
  return [...observedModels.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function clearObservedModels(): void {
  observedModels.clear();
  runtimeEnums.clear();
}

export function setObservedModelDirectory(directory: string | null): void {
  observedDirectory = directory;
  if (!directory) return;
  try {
    const parsed = JSON.parse(readFileSync(join(directory, 'observed-models.json'), 'utf8')) as { models?: ObservedModel[] };
    for (const row of parsed.models ?? []) {
      if (!row || typeof row.id !== 'string' || !row.id) continue;
      observedModels.set(row.id, row);
      if (typeof row.modelEnum === 'number' && row.modelEnum > 0 && !Object.hasOwn(MODEL_ENUMS, row.modelEnum))
        runtimeEnums.set(row.modelEnum, { id: row.id });
    }
  } catch { /* missing file is the steady state */ }
}
