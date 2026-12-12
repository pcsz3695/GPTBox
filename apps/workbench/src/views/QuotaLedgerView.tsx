import { collectLedgerEvents } from '../api/omniboxClient';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import type { HostId, UsageEventsPage, UsageLedgerRecord } from '@omnibox/shared';
import type { LedgerEventsQuery, LedgerModelEffortRow, LedgerTableSummary } from '../api/omniboxClient';
import { CopyModelIdButton } from '../components/ModelProviderIcon';
import { RequestLogModal, effortLabel } from '../components/RequestLogModal';

export type UsageWindowRange = 'today' | '7d' | '30d' | 'all' | 'custom';
export type UsageClientSourceFilter = 'all' | 'cli' | 'desktop';
export type LedgerFocusSection = 'quota' | 'plan' | 'cost' | 'usage';

export interface LedgerQuery {
  window?: 'today' | '24h' | '7d' | '30d' | 'all';
  host?: HostId;
  offset: number;
  model?: string;
  effort?: string;
  includeSubagents?: boolean;
  clientSource?: UsageClientSourceFilter;
  from?: string;
  to?: string;
}

export interface CustomDateRange {
  from: string;
  to: string;
}

export interface QuotaLedgerViewProps {
  selectedHost?: HostId | 'all';
  privacyMasked?: boolean;
  windowRange: UsageWindowRange;
  onWindowRangeChange: (w: UsageWindowRange) => void;
  ledgerSummary: LedgerTableSummary | null;
  ledgerRecords: UsageLedgerRecord[];
  totalRecords: number;
  cursorMeteredUsd?: number | null;
  loading: boolean;
  ledgerError?: string | null;
  onRefresh: () => void;
  customRange?: CustomDateRange;
  onCustomRangeChange?: (range: CustomDateRange) => void;
  includeSubagents?: boolean;
  onIncludeSubagentsChange?: (include: boolean) => void;
  clientSource?: UsageClientSourceFilter;
  onClientSourceChange?: (source: UsageClientSourceFilter) => void;
  fetchEvents?: (query: LedgerEventsQuery) => Promise<UsageEventsPage>;
  focusSection?: LedgerFocusSection | null;
  onOpenPricing?: () => void;
}

const BLUE = '#2563EB';
const PALETTE = ['#2563EB', '#0D9488', '#7C3AED', '#D97706', '#4F46E5', '#DB2777'];
const OTHER_COLOR = '#94A3B8';
const RANGES: Array<{ id: UsageWindowRange; label: string }> = [
  { id: 'today', label: '今日' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'all', label: '全部' },
  { id: 'custom', label: '自定义' },
];
const CLIENT_SOURCES: Array<{ id: UsageClientSourceFilter; label: string }> = [
  { id: 'all', label: '全部来源' },
  { id: 'cli', label: 'CLI' },
  { id: 'desktop', label: '桌面端' },
];
const MAX_CUSTOM_DAYS = 366;

interface Totals {
  tokens: number;
  requests: number;
  usd: number | null;
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  savedUsd: number | null;
  unpriced: number;
}

interface ChartPoint {
  label: string;
  tooltip: string;
  tokens: number;
  future: boolean;
}

interface ModelAgg {
  model: string;
  modelId: string;
  requests: number;
  tokens: number;
  usd: number | null;
  unpriced: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  tps: number | null;
  tpsWeight: number;
}

interface DonutSlice {
  name: string;
  usd: number;
  color: string;
  pct: number;
  start: number;
  sweep: number;
}

const cardStyle: CSSProperties = {
  background: 'var(--bg-panel, #fff)',
  color: 'var(--text-primary, #242426)',
  border: '0.5px solid var(--border-subtle, #e6e6ea)',
  borderRadius: 14,
  boxShadow: 'var(--shadow-panel, 0 1px 2px rgba(0,0,0,0.04))',
  padding: 16,
  minWidth: 0,
};

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function count(value: unknown): number {
  return Math.max(0, Math.round(num(value) ?? 0));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const rounded = Math.round(value);
  if (rounded < 1000) return String(rounded);
  const tiers: Array<[number, string]> = [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
  for (const [divisor, unit] of tiers) {
    if (rounded >= divisor) {
      const scaled = rounded / divisor;
      const text = scaled >= 100 ? String(Math.round(scaled)) : String(Number(scaled.toFixed(1)));
      return `${text}${unit}`;
    }
  }
  return String(rounded);
}

function formatInt(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return Math.max(0, Math.round(value)).toLocaleString('zh-CN');
}

function formatUsdExact(value: number | null, masked = false): string {
  if (masked) return '$•.••';
  if (value == null || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (value !== 0 && abs < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatTps(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)} tok/s`;
}

function formatHit(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${Math.max(0, Math.min(100, value)).toFixed(1)}%`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function isoDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function shiftDays(ms: number, days: number): number {
  const date = new Date(ms);
  date.setDate(date.getDate() - days);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function rangeStart(range: UsageWindowRange, now: number): number | null {
  if (range === 'all') return null;
  const today = startOfLocalDay(now);
  if (range === 'today') return today;
  if (range === '7d') return shiftDays(today, 6);
  return shiftDays(today, 29);
}

function parseIsoDay(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date.getTime();
}

function inclusiveDays(from: string, to: string): number | null {
  const start = parseIsoDay(from);
  const end = parseIsoDay(to);
  if (start == null || end == null || end < start) return null;
  let days = 0;
  for (const cursor = new Date(start); cursor.getTime() <= end; cursor.setDate(cursor.getDate() + 1)) {
    days += 1;
    if (days > MAX_CUSTOM_DAYS + 1) return days;
  }
  return days;
}

function shiftIsoDay(value: string, delta: number): string {
  const start = parseIsoDay(value);
  if (start == null) return value;
  const date = new Date(start);
  date.setDate(date.getDate() + delta);
  return isoDay(date.getTime());
}

function inRange(ms: number | undefined, range: UsageWindowRange, now: number, custom?: CustomDateRange): boolean {
  if (range === 'all') return true;
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return false;
  if (range === 'custom') {
    if (!custom) return false;
    const start = parseIsoDay(custom.from);
    const end = parseIsoDay(custom.to);
    if (start == null || end == null) return false;
    const until = new Date(end);
    until.setDate(until.getDate() + 1);
    return ms >= start && ms < until.getTime();
  }
  const start = rangeStart(range, now);
  return start != null && ms >= start && ms <= now + 60_000;
}

function recordTokens(record: UsageLedgerRecord): number {
  const tokens = record?.tokens;
  if (!tokens) return 0;
  return (tokens.uncachedInput || 0) + (tokens.cacheRead || 0) + (tokens.cacheWrite || 0) + (tokens.output || 0);
}

function blankModel(): ModelAgg {
  return {
    model: 'unknown',
    modelId: 'unknown',
    requests: 0,
    tokens: 0,
    usd: null,
    unpriced: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    tps: null,
    tpsWeight: 0,
  };
}

function mergeModel(current: ModelAgg, extra: ModelAgg): ModelAgg {
  const left = current.tps != null ? (current.tpsWeight || current.output || 1) : 0;
  const right = extra.tps != null ? (extra.tpsWeight || extra.output || 1) : 0;
  current.requests += extra.requests;
  current.tokens += extra.tokens;
  current.input += extra.input;
  current.cacheRead += extra.cacheRead;
  current.cacheWrite += extra.cacheWrite;
  current.output += extra.output;
  current.unpriced += extra.unpriced;
  if (extra.usd != null) current.usd = (current.usd ?? 0) + extra.usd;
  if (left + right > 0) {
    current.tps = ((current.tps ?? 0) * left + (extra.tps ?? 0) * right) / (left + right);
    current.tpsWeight = left + right;
  }
  return current;
}

function parseHour(value: unknown): number | null {
  if (typeof value === 'number' && value >= 0 && value < 24) return Math.floor(value);
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^\d{1,2}$/.test(text)) {
    const hour = Number(text);
    return hour >= 0 && hour < 24 ? hour : null;
  }
  const clock = text.match(/(?:^|\s|T)(\d{2}):\d{2}/);
  if (clock) {
    const hour = Number(clock[1]);
    return hour >= 0 && hour < 24 ? hour : null;
  }
  const zh = text.match(/(\d{1,2})\s*时/);
  if (zh) {
    const hour = Number(zh[1]);
    return hour >= 0 && hour < 24 ? hour : null;
  }
  return null;
}

function hourlyPoints(raw: unknown, now: number): ChartPoint[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const hours = Array.from({ length: 24 }, () => 0);
  let seen = false;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const hour = parseHour(item.hour ?? item.label ?? item.h ?? item.time);
    if (hour == null) continue;
    hours[hour] += count(item.totalTokens ?? item.total_tokens ?? item.tokens ?? item.value);
    seen = true;
  }
  if (!seen) return null;
  const current = new Date(now).getHours();
  return hours.map((tokens, hour) => ({
    label: `${pad2(hour)}时`,
    tooltip: `今日 ${pad2(hour)}:00`,
    tokens,
    future: tokens === 0 && hour > current,
  }));
}

function aggregateHourly(records: UsageLedgerRecord[], now: number): ChartPoint[] {
  const hours = Array.from({ length: 24 }, () => 0);
  const start = startOfLocalDay(now);
  const current = new Date(now).getHours();
  for (const record of records) {
    const ms = record?.startedAtMs;
    if (typeof ms !== 'number' || ms < start || ms >= start + 86_400_000) continue;
    hours[new Date(ms).getHours()] += recordTokens(record);
  }
  return hours.map((tokens, hour) => ({
    label: `${pad2(hour)}时`,
    tooltip: `今日 ${pad2(hour)}:00`,
    tokens,
    future: tokens === 0 && hour > current,
  }));
}

function readDaily(raw: unknown): Array<{ date: string; tokens: number }> | null {
  if (!Array.isArray(raw)) return null;
  const map = new Map<string, number>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const date = String(item.date ?? item.day ?? item.label ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    map.set(date, (map.get(date) ?? 0) + count(item.totalTokens ?? item.total_tokens ?? item.tokens ?? item.value));
  }
  if (map.size === 0) return raw.length === 0 ? [] : null;
  return [...map.entries()].map(([date, tokens]) => ({ date, tokens })).sort((a, b) => a.date.localeCompare(b.date));
}

function fillRecentDays(days: number, sparse: Array<{ date: string; tokens: number }>, now: number): ChartPoint[] {
  const map = new Map(sparse.map((item) => [item.date.slice(0, 10), item.tokens]));
  const points: ChartPoint[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = isoDay(shiftDays(startOfLocalDay(now), offset));
    points.push({ label: date.slice(5), tooltip: date, tokens: map.get(date) ?? 0, future: false });
  }
  return points;
}

function weekKey(dateIso: string): string {
  const [year, month, day] = dateIso.slice(0, 10).split('-').map(Number);
  if (!year || !month || !day) return dateIso;
  const date = new Date(year, month - 1, day);
  const weekday = date.getDay() || 7;
  date.setDate(date.getDate() + 4 - weekday);
  const yearStart = new Date(date.getFullYear(), 0, 1);
  const week = Math.ceil((((date.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${date.getFullYear()}-W${pad2(week)}`;
}

function rollupDaily(sparse: Array<{ date: string; tokens: number }>): ChartPoint[] {
  const sorted = [...sparse].sort((a, b) => a.date.localeCompare(b.date));
  if (!sorted.length) return [];
  if (sorted.length > 270) {
    const order: string[] = [];
    const totals = new Map<string, number>();
    for (const item of sorted) {
      const key = item.date.slice(0, 7);
      if (!totals.has(key)) order.push(key);
      totals.set(key, (totals.get(key) ?? 0) + item.tokens);
    }
    return order.map((key) => ({
      label: key.length >= 7 ? key.slice(2) : key,
      tooltip: key,
      tokens: totals.get(key) ?? 0,
      future: false,
    }));
  }
  if (sorted.length > 60) {
    const order: string[] = [];
    const buckets = new Map<string, { first: string; last: string; tokens: number }>();
    for (const item of sorted) {
      const key = weekKey(item.date);
      const short = item.date.slice(5, 10);
      const existing = buckets.get(key);
      if (existing) {
        existing.last = short;
        existing.tokens += item.tokens;
      } else {
        order.push(key);
        buckets.set(key, { first: short, last: short, tokens: item.tokens });
      }
    }
    return order.map((key) => {
      const bucket = buckets.get(key)!;
      return {
        label: bucket.first,
        tooltip: bucket.first === bucket.last ? bucket.first : `${bucket.first} ~ ${bucket.last}`,
        tokens: bucket.tokens,
        future: false,
      };
    });
  }
  return sorted.map((item) => ({
    label: item.date.length >= 10 ? item.date.slice(5, 10) : item.date,
    tooltip: item.date,
    tokens: item.tokens,
    future: false,
  }));
}

function aggregateDaily(records: UsageLedgerRecord[], range: UsageWindowRange, now: number, custom?: CustomDateRange): ChartPoint[] {
  const map = new Map<string, number>();
  for (const record of records) {
    const ms = record?.startedAtMs;
    if (typeof ms !== 'number' || !inRange(ms, range, now, custom)) continue;
    const date = isoDay(ms);
    map.set(date, (map.get(date) ?? 0) + recordTokens(record));
  }
  const sparse = [...map.entries()].map(([date, tokens]) => ({ date, tokens }));
  if (range === '7d') return fillRecentDays(7, sparse, now);
  if (range === '30d') return fillRecentDays(30, sparse, now);
  return rollupDaily(sparse);
}

function parseTotals(raw: unknown): Totals | null {
  if (!isRecord(raw)) return null;
  const uncachedInput = num(raw.uncachedInput ?? raw.uncached_input ?? raw.input ?? raw.promptTokens) ?? 0;
  const cacheRead = num(raw.cacheRead ?? raw.cache_read ?? raw.cachedTokens) ?? 0;
  const cacheWrite = num(raw.cacheWrite ?? raw.cache_write) ?? 0;
  const output = num(raw.output ?? raw.outputTokens ?? raw.candidatesTokens) ?? 0;
  const derived = uncachedInput + cacheRead + cacheWrite + output;
  const usdRaw = raw.estimatedUsd ?? raw.estimated_usd ?? raw.usd ?? raw.totalUsd;
  const savedRaw = raw.estimatedSavedUsd ?? raw.estimated_saved_usd ?? raw.savedUsd ?? raw.saved_usd;
  return {
    tokens: num(raw.totalTokens ?? raw.total_tokens ?? raw.tokens) ?? derived,
    requests: count(raw.requests ?? raw.requestCount ?? raw.request_count ?? raw.records ?? raw.turns ?? raw.turnCount),
    usd: usdRaw == null ? null : num(usdRaw),
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    savedUsd: savedRaw == null ? null : num(savedRaw),
    unpriced: count(raw.unpricedRecords ?? raw.unpriced_records ?? raw.unpriced),
  };
}

function totalsFromSummary(summary: LedgerTableSummary): Totals {
  return {
    tokens: summary.uncachedInput + summary.cacheRead + summary.cacheWrite + summary.output,
    requests: summary.records,
    usd: summary.estimatedUsd,
    uncachedInput: summary.uncachedInput,
    cacheRead: summary.cacheRead,
    cacheWrite: summary.cacheWrite,
    output: summary.output,
    savedUsd: summary.estimatedSavedUsd,
    unpriced: summary.unpricedRecords,
  };
}

function aggregateTotals(records: UsageLedgerRecord[]): Totals {
  const totals: Totals = {
    tokens: 0, requests: 0, usd: null, uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, savedUsd: null, unpriced: 0,
  };
  let usdSeen = false;
  let savedSeen = false;
  for (const record of records) {
    const tokens = record?.tokens;
    totals.tokens += recordTokens(record);
    totals.requests += 1;
    totals.uncachedInput += tokens?.uncachedInput || 0;
    totals.cacheRead += tokens?.cacheRead || 0;
    totals.cacheWrite += tokens?.cacheWrite || 0;
    totals.output += tokens?.output || 0;
    if (typeof record?.estimatedUsd === 'number' && Number.isFinite(record.estimatedUsd)) {
      totals.usd = (totals.usd ?? 0) + record.estimatedUsd;
      usdSeen = true;
    } else totals.unpriced += 1;
    if (typeof record?.estimatedSavedUsd === 'number' && Number.isFinite(record.estimatedSavedUsd)) {
      totals.savedUsd = (totals.savedUsd ?? 0) + record.estimatedSavedUsd;
      savedSeen = true;
    }
  }
  if (!usdSeen) totals.usd = records.length ? null : 0;
  if (!savedSeen) totals.savedUsd = records.length ? null : 0;
  return totals;
}

function rowToModel(item: Record<string, unknown>): ModelAgg | null {
  const model = String(item.model ?? item.modelId ?? item.model_id ?? item.name ?? '').trim();
  if (!model) return null;
  const input = num(item.uncachedInput ?? item.promptTokens ?? item.input_tokens ?? item.inputTokens) ?? 0;
  const cacheRead = num(item.cacheRead ?? item.cache_read ?? item.cachedTokens ?? item.cacheReadTokens) ?? 0;
  const cacheWrite = num(item.cacheWrite ?? item.cache_write ?? item.cacheWriteTokens) ?? 0;
  const output = num(item.output ?? item.outputTokens ?? item.candidatesTokens ?? item.output_tokens) ?? 0;
  const summed = input + cacheRead + cacheWrite + output;
  const direct = num(item.totalTokens ?? item.total_tokens ?? item.tokens);
  const usdRaw = item.estimatedUsd ?? item.estimated_usd ?? item.usd;
  const usd = usdRaw == null ? null : num(usdRaw);
  const tokens = direct != null && direct > 0 ? direct : summed;
  const tps = num(item.avgTps ?? item.avgOutputTps ?? item.avg_output_tps ?? item.medianOutputTps ?? item.outputTps ?? item.tokensPerSecond);
  return {
    model,
    modelId: model,
    requests: count(item.requestCount ?? item.request_count ?? item.requests ?? item.turns ?? item.records ?? item.count),
    tokens,
    usd,
    unpriced: count(item.unpricedRecords ?? item.unpriced) || (usd == null && tokens > 0 ? 1 : 0),
    input,
    cacheRead,
    cacheWrite,
    output,
    tps: tps != null && tps >= 0 ? tps : null,
    tpsWeight: tps != null && tps >= 0 ? Math.max(output, 1) : 0,
  };
}

function parseModels(raw: unknown, host: HostId | 'all'): ModelAgg[] | null {
  if (!Array.isArray(raw)) return null;
  const map = new Map<string, ModelAgg>();
  let accepted = 0;
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (host !== 'all' && typeof item.host === 'string' && item.host !== host) continue;
    const model = rowToModel(item);
    if (!model) continue;
    map.set(model.model, mergeModel(map.get(model.model) ?? { ...blankModel(), model: model.model, modelId: model.modelId }, model));
    accepted += 1;
  }
  if (accepted === 0 && raw.length > 0) return null;
  return [...map.values()]
    .filter((row) => row.tokens > 0 || row.requests > 0 || (row.usd ?? 0) > 0)
    .sort((a, b) => b.tokens - a.tokens || (b.usd ?? 0) - (a.usd ?? 0) || a.model.localeCompare(b.model));
}

function aggregateModels(records: UsageLedgerRecord[]): ModelAgg[] {
  const map = new Map<string, ModelAgg>();
  for (const record of records) {
    const model = record?.model || 'unknown';
    const tokens = record?.tokens;
    const output = tokens?.output || 0;
    const tps = typeof record?.tokensPerSecond === 'number' && Number.isFinite(record.tokensPerSecond) ? record.tokensPerSecond : null;
    const extra: ModelAgg = {
      model,
      modelId: model,
      requests: 1,
      tokens: recordTokens(record),
      usd: typeof record?.estimatedUsd === 'number' && Number.isFinite(record.estimatedUsd) ? record.estimatedUsd : null,
      unpriced: typeof record?.estimatedUsd === 'number' && Number.isFinite(record.estimatedUsd) ? 0 : 1,
      input: tokens?.uncachedInput || 0,
      cacheRead: tokens?.cacheRead || 0,
      cacheWrite: tokens?.cacheWrite || 0,
      output,
      tps,
      tpsWeight: tps != null && output > 0 ? output : 0,
    };
    map.set(model, mergeModel(map.get(model) ?? { ...blankModel(), model }, extra));
  }
  return [...map.values()]
    .filter((row) => row.tokens > 0 || row.requests > 0)
    .sort((a, b) => b.tokens - a.tokens || (b.usd ?? 0) - (a.usd ?? 0));
}

function effortModels(rows: readonly LedgerModelEffortRow[] | undefined, host: HostId | 'all'): ModelAgg[] | null {
  if (!rows) return null;
  const models = rows
    .filter((row) => host === 'all' || row.host === host)
    .map((row) => {
      const effort = effortLabel(row.effort);
      const label = `${row.model} · ${effort}`;
      return {
        model: label,
        modelId: row.model,
        requests: row.turns,
        tokens: row.totalTokens,
        usd: row.usd,
        unpriced: row.unpricedRecords,
        input: row.uncachedInput,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        output: row.output,
        tps: row.avgTps != null && row.avgTps >= 0 ? row.avgTps : null,
        tpsWeight: row.output,
      } satisfies ModelAgg;
    })
    .filter((row) => row.tokens > 0 || row.requests > 0 || (row.usd ?? 0) > 0)
    .sort((a, b) => b.tokens - a.tokens || (b.usd ?? 0) - (a.usd ?? 0) || a.model.localeCompare(b.model));
  return models;
}

function allocateRoundedPercentages(values: number[], total: number): number[] {
  if (!values.length || total <= 0) return values.map(() => 0);
  const raw = values.map((value) => Math.max(0, (value / total) * 100));
  const target = Math.min(100, Math.round(raw.reduce((sum, value) => sum + value, 0)));
  const floors = raw.map((value) => (value > 0 && value < 0.5 ? 0 : Math.floor(value)));
  let remainder = target - floors.reduce((sum, value) => sum + value, 0);
  if (remainder > 0) {
    const ranked = raw
      .map((value, index) => ({ index, frac: value - Math.floor(value), amount: values[index] ?? 0 }))
      .filter((item) => (raw[item.index] ?? 0) >= 0.5)
      .sort((a, b) => b.frac - a.frac || b.amount - a.amount);
    for (let index = 0; index < ranked.length && remainder > 0; index += 1) {
      floors[ranked[index]!.index] += 1;
      remainder -= 1;
    }
  } else if (remainder < 0) {
    const ranked = raw
      .map((value, index) => ({ index, frac: value - Math.floor(value), amount: values[index] ?? 0 }))
      .filter((item) => (floors[item.index] ?? 0) > 1)
      .sort((a, b) => a.frac - b.frac || a.amount - b.amount);
    for (let index = 0; index < ranked.length && remainder < 0; index += 1) {
      floors[ranked[index]!.index] -= 1;
      remainder += 1;
    }
  }
  return floors;
}

function shareText(amount: number, pct: number): string {
  if (amount > 0 && pct === 0) return '<1%';
  return `${pct}%`;
}

function layoutSweeps(values: number[]): Array<{ start: number; sweep: number }> {
  if (values.length === 1) return [{ start: 0, sweep: 360 }];
  const gap = 3;
  const minSweep = 2;
  const available = Math.max(values.length * minSweep, 360 - gap * values.length);
  const sum = values.reduce((total, value) => total + value, 0) || 1;
  let sweeps = values.map((value) => (value / sum) * available);
  const fixed = sweeps.map(() => false);
  for (let guard = 0; guard < 6; guard += 1) {
    let deficit = 0;
    let flex = 0;
    sweeps.forEach((sweep, index) => {
      if (fixed[index]) return;
      if (sweep < minSweep) {
        deficit += minSweep - sweep;
        sweeps[index] = minSweep;
        fixed[index] = true;
      } else flex += sweep;
    });
    if (deficit <= 0.0001 || flex <= 0.0001) break;
    const scale = Math.max(0, (flex - deficit) / flex);
    sweeps = sweeps.map((sweep, index) => (fixed[index] ? sweep : sweep * scale));
  }
  let cursor = 0;
  return sweeps.map((sweep) => {
    const start = cursor;
    cursor += sweep + gap;
    return { start, sweep };
  });
}

function buildSlices(models: ModelAgg[], bill: number | null): DonutSlice[] {
  const priced = models
    .filter((model) => (model.usd ?? 0) > 0)
    .sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
  if (!priced.length) return [];
  const topCount = priced.length <= 5 ? priced.length : 4;
  const slices: Array<{ name: string; usd: number; color: string }> = priced.slice(0, topCount).map((model, index) => ({
    name: model.model,
    usd: model.usd ?? 0,
    color: PALETTE[index % PALETTE.length]!,
  }));
  if (priced.length > topCount) {
    const rest = priced.slice(topCount);
    slices.push({
      name: `其他模型 · ${rest.length} 个`,
      usd: rest.reduce((sum, model) => sum + (model.usd ?? 0), 0),
      color: OTHER_COLOR,
    });
  }
  const total = Math.max(bill ?? 0, slices.reduce((sum, slice) => sum + slice.usd, 0));
  const pcts = allocateRoundedPercentages(slices.map((slice) => slice.usd), total);
  const sweeps = layoutSweeps(slices.map((slice) => slice.usd));
  return slices.map((slice, index) => ({
    ...slice,
    pct: pcts[index] ?? 0,
    start: sweeps[index]?.start ?? 0,
    sweep: sweeps[index]?.sweep ?? 0,
  }));
}

function hitRatio(totals: Totals, summary: LedgerTableSummary | null): number | null {
  const loose = summary as any;
  const explicit = num(loose?.cacheHitRatio ?? loose?.cache_hit_ratio);
  if (explicit != null) {
    if (explicit >= 0 && explicit <= 1) return explicit * 100;
    if (explicit > 1 && explicit <= 100) return explicit;
  }
  const denom = totals.uncachedInput + totals.cacheRead + totals.cacheWrite;
  if (denom <= 0) return totals.requests > 0 ? 0 : null;
  return (totals.cacheRead / denom) * 100;
}

function weightedTps(records: UsageLedgerRecord[], summary: LedgerTableSummary | null): number | null {
  const loose = summary as any;
  const explicit = num(loose?.weightedAvgTps ?? loose?.weighted_avg_tps ?? loose?.avgOutputTps ?? summary?.medianTps);
  if (explicit != null && explicit >= 0) return explicit;
  let weighted = 0;
  let weight = 0;
  for (const record of records) {
    const tps = record?.tokensPerSecond;
    const output = record?.tokens?.output || 0;
    if (typeof tps === 'number' && Number.isFinite(tps) && tps >= 0 && output > 0) {
      weighted += tps * output;
      weight += output;
    }
  }
  return weight > 0 ? weighted / weight : null;
}

function buttonStyle(disabled = false): CSSProperties {
  return {
    appearance: 'none',
    border: '0.5px solid var(--border-strong, #c7c7cc)',
    background: 'var(--bg-panel, #fff)',
    color: 'var(--text-primary, #242426)',
    borderRadius: 8,
    padding: '5px 10px',
    font: 'inherit',
    fontSize: 12,
    fontWeight: 600,
    lineHeight: 1.2,
    cursor: disabled ? 'default' : 'pointer',
    opacity: disabled ? 0.55 : 1,
    whiteSpace: 'nowrap',
  };
}

function tickIndexes(count: number, hourly: boolean, plotW: number): number[] {
  if (count <= 0) return [];
  if (hourly && count === 24) {
    const step = plotW < 340 ? 6 : plotW < 460 ? 4 : 3;
    const ticks = new Set<number>();
    for (let index = 0; index < count; index += step) ticks.add(index);
    ticks.add(count - 1);
    const ordered = [...ticks].sort((a, b) => a - b);
    if (ordered.length >= 2 && ordered[ordered.length - 1]! - ordered[ordered.length - 2]! < Math.ceil(step / 2)) {
      ticks.delete(ordered[ordered.length - 2]!);
    }
    return [...ticks].sort((a, b) => a - b);
  }
  const maxTicks = plotW < 360 ? 4 : plotW < 520 ? 5 : 6;
  const ticks = Math.min(count, maxTicks);
  if (ticks <= 1) return [0];
  const set = new Set<number>();
  for (let index = 0; index < ticks; index += 1) set.add(Math.round((index * (count - 1)) / (ticks - 1)));
  return [...set].sort((a, b) => a - b);
}

function UsageBarChart({ points, height = 168 }: { points: ChartPoint[]; height?: number }) {
  const rawId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<number | null>(null);

  useEffect(() => {
    const element = boxRef.current;
    if (!element) return;
    const apply = () => setWidth(Math.max(280, Math.round(element.clientWidth)));
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(apply);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => setHover(null), [points]);

  const gutter = 42;
  const right = 8;
  const bottom = 22;
  const top = 10;
  const plotW = Math.max(40, width - gutter - right);
  const plotH = Math.max(48, height - bottom - top);
  const count = Math.max(points.length, 1);
  const slot = plotW / count;
  const barW = Math.min(points.length <= 8 ? 28 : points.length <= 31 ? 16 : 10, Math.max(1.5, slot * 0.68));
  const max = Math.max(1, ...points.map((point) => point.tokens), 0);
  const hasUsage = points.some((point) => point.tokens > 0);
  const ticks = new Set(tickIndexes(points.length, points.length === 24, plotW));
  const mid = hasUsage && plotH >= 78 ? top + plotH / 2 : null;
  const active = hover != null ? points[hover] : null;

  const move = (event: ReactMouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !points.length) return;
    const x = ((event.clientX - rect.left) / rect.width) * width;
    const index = Math.floor((x - gutter) / slot);
    setHover(index >= 0 && index < points.length ? index : null);
  };

  return (
    <div ref={boxRef} className="gb-chart" style={{ position: 'relative', width: '100%', minHeight: height }}>
      <svg
        width="100%"
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={hasUsage ? `Token 用量，峰值 ${formatCompactTokens(max)}` : 'Token 用量，当前没有消耗'}
        onMouseMove={move}
        onMouseLeave={() => setHover(null)}
        style={{ display: 'block', overflow: 'visible' }}
      >
        <defs>
          <linearGradient id={`${rawId}-bar`} x1="0" y1="1" x2="0" y2="0">
            <stop offset="0" stopColor={BLUE} stopOpacity="0.72" />
            <stop offset="1" stopColor={BLUE} />
          </linearGradient>
        </defs>
        <line x1={gutter} y1={top + plotH} x2={width - right} y2={top + plotH} stroke="var(--border-strong, #d0d0d6)" strokeWidth="1" />
        {hasUsage && <line x1={gutter} y1={top} x2={width - right} y2={top} stroke="var(--border-subtle, #e6e6ea)" strokeDasharray="3 4" strokeWidth="1" />}
        {mid != null && <line x1={gutter} y1={mid} x2={width - right} y2={mid} stroke="var(--border-subtle, #e6e6ea)" strokeDasharray="3 4" strokeWidth="1" opacity="0.8" />}
        <text x={gutter - 6} y={top + 4} textAnchor="end" fill="var(--text-secondary, #6e6e73)" fontSize="10" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace">{hasUsage ? formatCompactTokens(max) : ''}</text>
        {mid != null && <text x={gutter - 6} y={mid + 3} textAnchor="end" fill="var(--text-secondary, #6e6e73)" fontSize="10" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace">{formatCompactTokens(max / 2)}</text>}
        <text x={gutter - 6} y={top + plotH + 3} textAnchor="end" fill="var(--text-secondary, #6e6e73)" fontSize="10" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace">0</text>
        {points.map((point, index) => {
          const cx = gutter + (index + 0.5) * slot;
          const x = cx - barW / 2;
          const baseY = top + plotH;
          const barH = point.tokens > 0 ? Math.max(3, (point.tokens / max) * (plotH - 2)) : 0;
          const radius = Math.min(3, barW / 2, barH / 2 || 0);
          const y = baseY - barH;
          const path = barH > 0
            ? `M ${x} ${baseY} L ${x} ${y + radius} Q ${x} ${y} ${x + radius} ${y} L ${x + barW - radius} ${y} Q ${x + barW} ${y} ${x + barW} ${y + radius} L ${x + barW} ${baseY} Z`
            : '';
          return (
            <g key={`${point.tooltip}-${index}`}>
              {hover === index && !point.future && (
                <rect x={cx - Math.max(barW + 10, 14) / 2} y={top} width={Math.min(slot * 0.9, Math.max(barW + 10, 14))} height={plotH} rx="4" fill="var(--text-primary, #111)" opacity="0.045" />
              )}
              {!point.future && <rect x={x} y={baseY - 2} width={barW} height="2" rx="1" fill="var(--text-primary, #111)" opacity="0.08" />}
              {path && <path d={path} fill={hover === index ? BLUE : `url(#${rawId}-bar)`} />}
              {ticks.has(index) && (
                <text x={cx} y={height - 5} textAnchor="middle" fill="var(--text-secondary, #6e6e73)" fontSize="10" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace">
                  {point.label}
                </text>
              )}
            </g>
          );
        })}
        {!hasUsage && (
          <text x={gutter + plotW / 2} y={top + plotH / 2} textAnchor="middle" fill="var(--text-secondary, #6e6e73)" fontSize="12">
            {points.length ? '当前时段暂无消耗分布' : '暂无该时段会话记录'}
          </text>
        )}
      </svg>
      {active && (
        <div
          className="gb-tooltip"
          style={{
            position: 'absolute',
            left: Math.max(54, Math.min(width - 54, gutter + ((hover ?? 0) + 0.5) * slot)),
            top: 6,
            transform: 'translateX(-50%)',
            background: 'rgba(22, 22, 24, 0.92)',
            color: '#fff',
            borderRadius: 999,
            padding: '3px 8px',
            fontSize: 11,
            fontWeight: 650,
            fontVariantNumeric: 'tabular-nums',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
          }}
        >
          {active.future ? `${active.label} · 未到达` : `${active.tooltip} · ${formatCompactTokens(active.tokens)}`}
        </div>
      )}
    </div>
  );
}

function polar(cx: number, cy: number, radius: number, clockwiseFromTop: number): [number, number] {
  const rad = ((clockwiseFromTop - 90) * Math.PI) / 180;
  return [cx + radius * Math.cos(rad), cy + radius * Math.sin(rad)];
}

const COMP_UNCACHED_COLOR = '#2563EB';
const COMP_CACHE_READ_COLOR = '#10B981';
const COMP_OUTPUT_COLOR = '#8B5CF6';

function CacheCompositionBar({
  uncachedInput,
  cacheRead,
  cacheWrite,
  output,
}: {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}) {
  const segments = [
    { key: 'uncached', label: '未缓存输入', value: Math.max(0, uncachedInput), color: COMP_UNCACHED_COLOR },
    { key: 'cacheRead', label: '缓存读取', value: Math.max(0, cacheRead), color: COMP_CACHE_READ_COLOR },
    { key: 'cacheWrite', label: '缓存写入', value: Math.max(0, cacheWrite), color: 'var(--gb-chart-4, #D97706)' },
    { key: 'output', label: '输出', value: Math.max(0, output), color: COMP_OUTPUT_COLOR },
  ] as const;
  const activeSegments = segments.filter((segment) => segment.value > 0);

  return (
    <div className="gb-cache-composition" style={{ marginTop: 10 }}>
      <div
        className="gb-cache-composition-track"
        role="img"
        aria-label={`Token 构成：未缓存输入 ${formatInt(uncachedInput)}，缓存读取 ${formatInt(cacheRead)}，缓存写入 ${formatInt(cacheWrite)}，输出 ${formatInt(output)}`}
        style={{
          height: 6,
          borderRadius: 999,
          background: 'var(--progress-bg, #e2e4ec)',
          overflow: 'hidden',
          display: 'flex',
          gap: activeSegments.length > 1 ? 1.5 : 0,
        }}
      >
        {activeSegments.map((segment) => (
          <span
            key={segment.key}
            className={`gb-cache-composition-seg is-${segment.key}`}
            style={{
              flexGrow: segment.value,
              flexBasis: 0,
              minWidth: 4,
              height: '100%',
              background: segment.color,
            }}
          />
        ))}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 7 }}>
        {segments.map((segment) => (
          <span
            key={segment.key}
            className="gb-cache-composition-pill"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '2px 8px',
              borderRadius: 999,
              background: 'var(--bg-subcard, #f4f4f7)',
              color: 'var(--text-secondary, #6e6e73)',
              fontSize: 11,
              fontWeight: 550,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            <span style={{ width: 6, height: 6, borderRadius: 99, background: segment.color, flex: '0 0 auto' }} />
            <span>{segment.label}</span>
            <strong style={{ color: 'var(--text-primary, #242426)', fontWeight: 650 }}>{formatInt(segment.value)}</strong>
          </span>
        ))}
      </div>
    </div>
  );
}

function ModelUsageRow({
  model,
  pct,
  privacyMasked,
  barColor,
}: {
  model: ModelAgg;
  pct: number;
  privacyMasked: boolean;
  barColor: string;
}) {
  const muted = model.usd == null;
  const cost = privacyMasked
    ? '$•.••'
    : model.usd == null
      ? (model.unpriced > 0 ? '未计价' : '—')
      : model.unpriced > 0
        ? `≥ ${formatUsdExact(model.usd)}`
        : formatUsdExact(model.usd);
  const tooltip = `输入 ${formatInt(model.input)} Token，输出 ${formatInt(model.output)} Token`;

  return (
    <div
      className="gb-model-row"
      title={tooltip}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        minWidth: 0,
        padding: '9px 4px',
        borderBottom: '0.5px solid var(--border-subtle, rgba(0,0,0,0.055))',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, minWidth: 0 }}>
        <CopyModelIdButton modelId={model.modelId} host="codex" masked={privacyMasked} style={{ flex: 1 }}>
          <strong style={{ display: 'block', fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {privacyMasked ? '•••' : model.model}
          </strong>
        </CopyModelIdButton>
        <strong
          style={{
            fontVariantNumeric: 'tabular-nums',
            fontSize: muted ? 12.5 : 13.5,
            fontWeight: 700,
            color: muted ? 'var(--text-secondary, #6e6e73)' : 'inherit',
            flex: '0 0 auto',
          }}
        >
          {cost}
        </strong>
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          color: 'var(--text-secondary, #6e6e73)',
          fontSize: 11.5,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <span>
          {formatInt(model.requests)} 次请求 · Token 占比 {shareText(model.tokens, pct)}
          {model.tps != null ? ` · ${model.tps.toFixed(1)} tok/s` : ''}
        </span>
        <span>{formatCompactTokens(model.tokens)} Token</span>
      </div>
      <div
        className="gb-model-share-bar"
        aria-hidden="true"
        style={{
          height: 4,
          borderRadius: 999,
          background: 'var(--progress-bg, #e2e4ec)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            width: `${Math.max(model.tokens > 0 ? 2 : 0, Math.min(100, pct))}%`,
            height: '100%',
            borderRadius: 999,
            background: barColor,
            opacity: 0.88,
          }}
        />
      </div>
    </div>
  );
}

function DonutChart({ slices, totalUsd, privacyMasked = false }: { slices: DonutSlice[]; totalUsd: number | null; privacyMasked?: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const size = 104;
  const center = size / 2;
  const radius = 39;
  const active = hover != null ? slices[hover] : null;
  const centerUsd = active ? active.usd : totalUsd;
  const centerSub = active ? `占比 ${shareText(active.usd, active.pct)}` : '等效账单';
  const centerText = formatUsdExact(centerUsd, privacyMasked);

  const move = (event: ReactMouseEvent<SVGSVGElement>) => {
    if (!slices.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * size - center;
    const y = ((event.clientY - rect.top) / rect.height) * size - center;
    const dist = Math.hypot(x, y);
    if (dist < radius - 12 || dist > radius + 12) {
      setHover(null);
      return;
    }
    let angle = (Math.atan2(y, x) * 180) / Math.PI + 90;
    if (angle < 0) angle += 360;
    const index = slices.findIndex((slice) => angle >= slice.start && angle <= slice.start + slice.sweep);
    setHover(index >= 0 ? index : null);
  };

  return (
    <svg
      className="gb-donut"
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={`API 费用估算 ${formatUsdExact(totalUsd, privacyMasked)}，等效账单`}
      onMouseMove={move}
      onMouseLeave={() => setHover(null)}
      style={{ display: 'block', flex: '0 0 104px' }}
    >
      <circle cx={center} cy={center} r={radius} fill="none" stroke="var(--progress-bg, #e7e7ec)" strokeWidth="9.5" />
      {slices.map((slice, index) => {
        if (slice.sweep >= 359.5) {
          return <circle key={slice.name} cx={center} cy={center} r={radius} fill="none" stroke={slice.color} strokeWidth={hover === index ? 11.5 : 9.5} />;
        }
        const [x1, y1] = polar(center, center, radius, slice.start);
        const [x2, y2] = polar(center, center, radius, slice.start + slice.sweep);
        const large = slice.sweep > 180 ? 1 : 0;
        return (
          <path
            key={`${slice.name}-${index}`}
            d={`M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`}
            fill="none"
            stroke={slice.color}
            strokeWidth={hover === index ? 11.5 : 9.5}
            strokeOpacity={hover == null || hover === index ? 1 : 0.45}
          />
        );
      })}
      <text x={center} y={center - 1} textAnchor="middle" fill="currentColor" fontSize={String(centerText.length > 8 ? 11.5 : 13.5)} fontWeight="700" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace">
        {centerText}
      </text>
      <text x={center} y={center + 13} textAnchor="middle" fill="var(--text-secondary, #6e6e73)" fontSize="9.5" fontWeight="600">
        {centerSub}
      </text>
    </svg>
  );
}

function redactUsdFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactUsdFields(item));
  if (!value || typeof value !== 'object') return value;
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    copy[key] = /usd/i.test(key) ? null : redactUsdFields(item);
  }
  return copy;
}

function csvUsd(value: number | null, masked: boolean): string | number {
  if (masked) return '[已隐藏]';
  if (value == null || !Number.isFinite(value)) return '';
  return value.toFixed(6);
}

function csvCell(value: string | number | null | undefined): string {
  if (value == null) return '';
  let text = String(value);
  if (/^[\t\r\n]|^\s*[=+\-@]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function saveFile(filename: string, body: string, type: string) {
  const blob = new Blob([body], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function fileStamp(date = new Date()): string {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}`;
}

function pricingStatus(model: ModelAgg): string {
  if (model.usd == null && model.unpriced > 0) return 'unpriced';
  if (model.unpriced > 0) return 'partial';
  if (model.usd == null) return 'unknown';
  return 'priced';
}

function IconBadge({ children }: { children: ReactNode }) {
  return (
    <span className="gb-icon-badge" style={{ width: 22, height: 22, borderRadius: 6, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(37,99,235,0.10)', boxShadow: 'inset 0 0 0 0.5px rgba(37,99,235,0.16)', flex: '0 0 auto' }}>
      {children}
    </span>
  );
}

export function QuotaLedgerView({
  privacyMasked = false,
  windowRange,
  onWindowRangeChange,
  ledgerSummary,
  ledgerRecords,
  totalRecords,
  loading,
  ledgerError,
  onRefresh,
  customRange,
  onCustomRangeChange,
  includeSubagents = true,
  onIncludeSubagentsChange,
  clientSource = 'all',
  onClientSourceChange,
  fetchEvents,
  focusSection,
  onOpenPricing,
}: QuotaLedgerViewProps) {
  const lockedHost: HostId = 'codex';
  const [exportOpen, setExportOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [modelView, setModelView] = useState<'model' | 'effort'>('model');
  const [rangeError, setRangeError] = useState('');
  const [exportError, setExportError] = useState('');
  const exportGuard = useRef<AbortController | null>(null);
  useEffect(() => {
    setExportError('');
    setExportOpen(false);
    return () => exportGuard.current?.abort();
  }, [privacyMasked, windowRange, customRange?.from, customRange?.to, includeSubagents, clientSource, ledgerSummary?.ledgerRevision]);
  const exportRef = useRef<HTMLDivElement>(null);
  const range = RANGES.some((item) => item.id === windowRange) ? windowRange : 'today';
  const now = Date.now();
  const todayText = isoDay(now);
  const activeCustom = customRange ?? { from: todayText, to: todayText };

  useEffect(() => {
    if (focusSection !== 'cost' && focusSection !== 'usage') return;
    const node = document.querySelector(`[data-section="${focusSection}"]`);
    if (!(node instanceof HTMLElement)) return;
    node.scrollIntoView({ block: 'nearest' });
    node.classList.add('is-section-target');
    const timer = window.setTimeout(() => node.classList.remove('is-section-target'), 2200);
    return () => window.clearTimeout(timer);
  }, [focusSection]);

  const applyCustom = (next: CustomDateRange) => {
    const days = inclusiveDays(next.from, next.to);
    if (days == null) {
      setRangeError('开始日期不能晚于结束日期');
      return;
    }
    if (days > MAX_CUSTOM_DAYS) {
      setRangeError(`自定义日期范围不能超过 ${MAX_CUSTOM_DAYS} 天`);
      return;
    }
    setRangeError('');
    onCustomRangeChange?.(next);
    if (range !== 'custom') onWindowRangeChange('custom');
  };

  const stepCustom = (delta: number) => {
    applyCustom({ from: shiftIsoDay(activeCustom.from, delta), to: shiftIsoDay(activeCustom.to, delta) });
  };

  useEffect(() => {
    if (!exportOpen) return;
    const onPointer = (event: Event) => {
      if (!exportRef.current?.contains(event.target as Node)) setExportOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExportOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [exportOpen]);

  const scopedRecords = useMemo(
    () =>
      (ledgerRecords ?? []).filter(
        (record) =>
          record?.host === lockedHost &&
          (clientSource === 'all' || record?.clientSource === clientSource),
      ),
    [ledgerRecords, clientSource],
  );
  const rangedRecords = useMemo(
    () => scopedRecords.filter((record) => inRange(record?.startedAtMs, range, now, activeCustom)),
    [scopedRecords, range, now, activeCustom],
  );

  const analytics = useMemo(() => {
    const loose = ledgerSummary as any;
    const todayTotals = parseTotals(loose?.todayTotals);
    const allTotals = parseTotals(loose?.allTimeTotals);
    if (todayTotals && (loose?.todayTotals?.unpricedRecords == null || loose?.todayTotals?.unpricedRecordsProvided === false)) todayTotals.unpriced = ledgerSummary?.unpricedRecords ?? 0;
    if (allTotals && (loose?.allTimeTotals?.unpricedRecords == null || loose?.allTimeTotals?.unpricedRecordsProvided === false)) allTotals.unpriced = ledgerSummary?.unpricedRecords ?? 0;
    const totals = range === 'today' && todayTotals
      ? todayTotals
      : range === 'all' && allTotals
        ? { ...allTotals, uncachedInput: ledgerSummary?.uncachedInput ?? allTotals.uncachedInput,
            cacheRead: ledgerSummary?.cacheRead ?? allTotals.cacheRead,
            cacheWrite: ledgerSummary?.cacheWrite ?? allTotals.cacheWrite, output: ledgerSummary?.output ?? allTotals.output }
        : ledgerSummary
          ? totalsFromSummary(ledgerSummary)
          : aggregateTotals(rangedRecords);
    const daily = readDaily(loose?.dailySeries ?? loose?.dailyTrends ?? loose?.daily_trends ?? loose?.daily);
    let series: ChartPoint[];
    if (range === 'today') {
      series = hourlyPoints(loose?.hourlySeries ?? loose?.hourlyToday ?? loose?.todayHourly ?? loose?.today_hourly, now) ?? aggregateHourly(scopedRecords, now);
    } else if (range === 'custom' && activeCustom.from === activeCustom.to) {
      const points = hourlyPoints(loose?.hourlySeries, now);
      const isToday = activeCustom.from === isoDay(now);
      series = points
        ? points.map((point) => ({ ...point, future: isToday ? point.future : false, tooltip: isToday ? point.tooltip : `${activeCustom.from} ${point.label}` }))
        : aggregateHourly(scopedRecords, now);
    } else if (range === 'custom' && daily) {
      const windowed = daily.filter((item) => item.date >= activeCustom.from && item.date <= activeCustom.to);
      series = rollupDaily(windowed);
    } else if (daily && daily.length) {
      const start = rangeStart(range, now);
      const windowed = start == null ? daily : daily.filter((item) => item.date >= isoDay(start) && item.date <= isoDay(now));
      series = range === '7d'
        ? fillRecentDays(7, windowed, now)
        : range === '30d'
          ? fillRecentDays(30, windowed, now)
          : rollupDaily(windowed.length ? windowed : daily);
    } else {
      series = aggregateDaily(scopedRecords, range, now, activeCustom);
    }
    const effortRows = effortModels(ledgerSummary?.byModelEffort, lockedHost);
    const models = modelView === 'effort' && effortRows
      ? effortRows
      : parseModels(loose?.byModel ?? loose?.models, lockedHost)
      ?? parseModels(loose?.byModelEffort ?? ledgerSummary?.byModelEffort, lockedHost)
      ?? aggregateModels(rangedRecords);
    return {
      totals,
      series,
      models,
      hit: hitRatio(totals, ledgerSummary),
      tps: weightedTps(rangedRecords, ledgerSummary),
    };
  }, [ledgerSummary, rangedRecords, scopedRecords, range, now, modelView, activeCustom]);

  const tokenShares = allocateRoundedPercentages(
    analytics.models.map((model) => model.tokens),
    analytics.models.reduce((sum, model) => sum + model.tokens, 0),
  );
  const slices = buildSlices(analytics.models, analytics.totals.usd);
  const bill = analytics.totals.usd ?? (slices.reduce((sum, slice) => sum + slice.usd, 0) || null);
  const freshInput = analytics.totals.uncachedInput + analytics.totals.cacheWrite;
  const splitKnown = freshInput + analytics.totals.cacheRead + analytics.totals.output > 0;
  const rangeLabel = RANGES.find((item) => item.id === range)?.label ?? '今日';

  const scrubPrivacy = (val: string): string => {
    if (!privacyMasked) return val;
    if (val === 'all' || val === 'local' || val === 'unattributed' || val === '') return val;
    return '•••';
  };

  const scrubEmails = (val: string): string => {
    if (!privacyMasked) return val;
    return val.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '•••');
  };

  const download = async (format: 'json' | 'csv' | 'events-csv') => {
    if (loading || ledgerError) return;
    exportGuard.current?.abort();
    const controller = new AbortController();
    exportGuard.current = controller;
    const stamp = fileStamp();
    const start = range === 'custom'
      ? activeCustom.from
      : range === 'all'
        ? (analytics.series.find((point) => /^\d{4}-\d{2}-\d{2}/.test(point.tooltip))?.tooltip.slice(0, 10) ?? '')
        : isoDay(rangeStart(range, now) ?? now);
    const end = range === 'custom' ? activeCustom.to : isoDay(now);
    let exported = rangedRecords;
    if (fetchEvents && (format === 'json' || format === 'events-csv')) {
      try {
        exported = await collectLedgerEvents(fetchEvents, {
          host: lockedHost,
          window: range === 'custom' ? undefined : range,
          from: range === 'custom' ? activeCustom.from : undefined,
          to: range === 'custom' ? activeCustom.to : undefined,
          includeSubagents,
          clientSource,
          ledgerRevision: ledgerSummary?.ledgerRevision,
        }, ledgerSummary ? totalRecords : undefined, controller.signal);
        if (controller.signal.aborted) return;
        if (ledgerSummary) {
          const sum = aggregateTotals(exported);
          const expected = totalsFromSummary(ledgerSummary);
          const matches = (['requests', 'uncachedInput', 'cacheRead', 'cacheWrite', 'output', 'unpriced'] as const)
            .every(key => sum[key] === expected[key]);
          const sameAmount = sum.usd === expected.usd || (!exported.length && !expected.usd)
            || (sum.usd !== null && expected.usd !== null && Math.abs(sum.usd - expected.usd) < 1e-6);
          if (!matches || !sameAmount) throw new Error('明细与汇总不一致，请刷新后重新导出。');
        }
        setExportError('');
      } catch (reason) {
        if (controller.signal.aborted) return;
        setExportError(reason instanceof Error ? reason.message : '导出失败');
        return;
      }
    }
    if (format === 'json') {
      const sanitizedRecords = exported.map((rec) => privacyMasked
        ? { ...rec, id: '•••', accountScopeId: '•••', conversationId: scrubPrivacy(rec.conversationId), turnId: scrubPrivacy(rec.turnId) }
        : rec);
      const payload = {
        period: range,
        startDate: start,
        endDate: end,
        generatedAt: new Date(now).toISOString(),
        viewMode: modelView,
        pricingStatus: analytics.totals.unpriced > 0 ? (analytics.totals.usd == null ? 'unpriced' : 'partial') : 'priced',
        host: lockedHost,
        clientSource,
        includeSubagents,
        accountId: privacyMasked ? '•••' : 'all',
        totalRecords: exported.length,
        totals: analytics.totals,
        cacheHitRatioPct: analytics.hit,
        outputTokPerSec: analytics.tps,
        series: analytics.series.map((point) => ({ label: point.label, tooltip: point.tooltip, tokens: point.tokens })),
        models: analytics.models.map((model, index) => ({ ...model, model: scrubEmails(model.model), sharePct: tokenShares[index] ?? 0, pricingStatus: pricingStatus(model) })),
        rows: sanitizedRecords,
      };
      saveFile(`gptbox-usage-${range}-${stamp}.json`, JSON.stringify(privacyMasked ? redactUsdFields(payload) : payload, null, 2), 'application/json');
    } else if (format === 'events-csv') {
      const header = [
        'timestamp', 'period', 'environment_id', 'environment_label', 'account_id',
        'model_id', 'model_name', 'thinking_effort',
        'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'total_tokens',
        'output_tok_per_sec', 'estimated_usd', 'pricing_status', 'trajectory_id',
      ];
      const lines = [header.join(',')];
      for (const rec of exported) {
        const t = rec.tokens;
        const tot = (t?.uncachedInput || 0) + (t?.cacheRead || 0) + (t?.cacheWrite || 0) + (t?.output || 0);
        lines.push([
          new Date(rec.startedAtMs || now).toISOString(),
          range,
          lockedHost,
          'ChatGPT / Codex',
          scrubPrivacy(rec.accountScopeId || 'unattributed'),
          scrubEmails(rec.model),
          scrubEmails(rec.model),
          rec.effort || '',
          t?.uncachedInput || 0,
          t?.cacheRead || 0,
          t?.cacheWrite || 0,
          t?.output || 0,
          tot,
          rec.tokensPerSecond == null ? '' : rec.tokensPerSecond.toFixed(1),
          csvUsd(rec.estimatedUsd, privacyMasked),
          rec.estimatedUsd == null ? 'unpriced' : 'priced',
          privacyMasked ? '•••' : rec.conversationId,
        ].map(csvCell).join(','));
      }
      saveFile(`gptbox-events-${range}-${stamp}.csv`, `\uFEFF${lines.join('\r\n')}\r\n`, 'text/csv;charset=utf-8');
    } else {
      const header = [
        'period', 'start_date', 'end_date', 'environment_id', 'account_id', 'view_mode',
        'model_id', 'model_name', 'thinking_effort', 'requests',
        'input_tokens', 'cache_read_tokens', 'cache_write_tokens', 'output_tokens', 'total_tokens',
        'cache_hit_rate_pct', 'output_tok_per_sec', 'estimated_usd', 'pricing_status',
      ];
      const lines = [header.join(',')];
      const acctCol = privacyMasked ? '•••' : 'all';
      analytics.models.forEach((model) => {
        const denom = model.input + model.cacheRead + model.cacheWrite;
        const modelHit = denom > 0 ? ((model.cacheRead / denom) * 100).toFixed(1) : '';
        const cleanModel = scrubEmails(model.model);
        lines.push([
          range, start, end, lockedHost, acctCol, modelView,
          cleanModel, cleanModel, '', model.requests,
          model.input, model.cacheRead, model.cacheWrite, model.output, model.tokens,
          modelHit,
          model.tps == null ? '' : model.tps.toFixed(1),
          csvUsd(model.usd, privacyMasked),
          pricingStatus(model),
        ].map(csvCell).join(','));
      });
      lines.push([
        range, start, end, lockedHost, acctCol, modelView,
        'TOTAL', 'TOTAL', '', analytics.totals.requests,
        analytics.totals.uncachedInput, analytics.totals.cacheRead, analytics.totals.cacheWrite, analytics.totals.output, analytics.totals.tokens,
        analytics.hit == null ? '' : analytics.hit.toFixed(1),
        analytics.tps == null ? '' : analytics.tps.toFixed(1),
        csvUsd(analytics.totals.usd, privacyMasked),
        analytics.totals.unpriced > 0 ? (analytics.totals.usd == null ? 'unpriced' : 'partial') : 'priced',
      ].map(csvCell).join(','));
      saveFile(`gptbox-usage-${range}-${stamp}.csv`, `\uFEFF${lines.join('\r\n')}\r\n`, 'text/csv;charset=utf-8');
    }
    setExportOpen(false);
  };

  const peakPoint = useMemo(
    () =>
      analytics.series.reduce<ChartPoint | null>(
        (best, point) => (point.tokens > 0 && (!best || point.tokens > best.tokens) ? point : best),
        null,
      ),
    [analytics.series],
  );

  const tpsSamples = useMemo(() => {
    const loose = ledgerSummary as any;
    const explicit = count(loose?.tpsSamples ?? loose?.tps_samples);
    if (explicit > 0) return explicit;
    return rangedRecords.filter(
      (record) =>
        typeof record?.tokensPerSecond === 'number' &&
        Number.isFinite(record.tokensPerSecond) &&
        record.tokensPerSecond >= 0 &&
        (record.tokens?.output || 0) > 0,
    ).length;
  }, [ledgerSummary, rangedRecords]);

  return (
    <div className="gb-page gb-usage view-container" style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
      <style>{`
        .gb-usage button.gb-btn:hover:not(:disabled) { filter: brightness(0.97); }
        .gb-usage button.gb-btn:focus-visible,
        .gb-usage button.gb-segment-btn:focus-visible { outline: 2px solid #2563EB; outline-offset: 2px; }
      `}</style>
      <header className="gb-page-header" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <div className="gb-segment" role="tablist" aria-label="用量统计时间范围" style={{ display: 'inline-flex', padding: 2, borderRadius: 9, background: 'var(--progress-bg, #ececf1)', gap: 2 }}>
          {RANGES.map((item) => {
            const active = item.id === range;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                className={`gb-segment-btn${active ? ' is-active' : ''}`}
                aria-selected={active}
                style={{
                  appearance: 'none',
                  border: 'none',
                  borderRadius: 7,
                  padding: '5px 12px',
                  font: 'inherit',
                  fontSize: 12,
                  fontWeight: active ? 700 : 550,
                  color: active ? BLUE : 'var(--text-secondary, #62626b)',
                  background: active ? 'var(--bg-panel, #fff)' : 'transparent',
                  boxShadow: active ? '0 1px 2px rgba(0,0,0,0.08)' : 'none',
                  cursor: 'pointer',
                }}
                onClick={() => {
                  if (item.id !== range) onWindowRangeChange(item.id);
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>
        <div className="gb-segment" role="radiogroup" aria-label="来源筛选" style={{ display: 'inline-flex', padding: 2, borderRadius: 9, background: 'var(--progress-bg, #ececf1)', gap: 2 }}>
          {CLIENT_SOURCES.map((item) => {
            const active = item.id === clientSource;
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                className={`gb-segment-btn${active ? ' is-active' : ''}`}
                aria-checked={active}
                style={{
                  appearance: 'none',
                  border: 'none',
                  borderRadius: 7,
                  padding: '5px 10px',
                  font: 'inherit',
                  fontSize: 12,
                  fontWeight: active ? 700 : 550,
                  color: active ? BLUE : 'var(--text-secondary, #62626b)',
                  background: active ? 'var(--bg-panel, #fff)' : 'transparent',
                  boxShadow: active ? '0 1px 2px rgba(0,0,0,0.08)' : 'none',
                  cursor: 'pointer',
                }}
                onClick={() => {
                  if (item.id !== clientSource) onClientSourceChange?.(item.id);
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>
        {range === 'custom' && (
          <div className="gb-custom-range" style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-secondary, #6e6e73)' }}>
              开始日期
              <input type="date" aria-label="开始日期" value={activeCustom.from} max={activeCustom.to} onChange={(event) => applyCustom({ from: event.target.value, to: activeCustom.to })} />
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--text-secondary, #6e6e73)' }}>
              结束日期
              <input type="date" aria-label="结束日期" value={activeCustom.to} min={activeCustom.from} onChange={(event) => applyCustom({ from: activeCustom.from, to: event.target.value })} />
            </label>
            <button type="button" className="gb-btn" aria-label="前一天" style={buttonStyle()} onClick={() => stepCustom(-1)}>前一天</button>
            <button type="button" className="gb-btn" aria-label="后一天" style={buttonStyle()} onClick={() => stepCustom(1)}>后一天</button>
            <span className="gb-pill" style={{ padding: '2px 8px', borderRadius: 999, background: 'var(--bg-subcard, #f4f4f7)', fontSize: 11, fontWeight: 600, color: 'var(--text-secondary, #6e6e73)' }}>
              {activeCustom.from === activeCustom.to ? '单日' : `共 ${inclusiveDays(activeCustom.from, activeCustom.to) ?? '—'} 天`}
            </span>
          </div>
        )}
        <span style={{ flex: 1 }} />
        <button type="button" className="gb-btn" style={buttonStyle()} onClick={() => setLogOpen(true)}>查看请求明细</button>
        {onOpenPricing ? <button type="button" className="gb-btn" style={buttonStyle()} onClick={onOpenPricing}>价格基准</button> : null}
        <button type="button" className="gb-btn" style={buttonStyle(loading)} disabled={loading} aria-busy={loading} onClick={() => onRefresh()}>
          {loading ? '刷新中…' : '刷新'}
        </button>
        <div ref={exportRef} className="gb-export" style={{ position: 'relative' }}>
          <button
            type="button"
            className="gb-btn"
            style={buttonStyle(loading)}
            disabled={loading || Boolean(ledgerError)}
            aria-expanded={exportOpen}
            aria-haspopup="menu"
            onClick={() => setExportOpen((open) => !open)}
          >
            导出…
          </button>
          {exportOpen && !loading && !ledgerError && (
            <div className="gb-export-menu" role="menu" style={{ position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 5, minWidth: 148, padding: 4, borderRadius: 10, background: 'var(--bg-panel, #fff)', border: '0.5px solid var(--border-subtle, #e6e6ea)', boxShadow: 'var(--shadow-popover, 0 10px 28px rgba(0,0,0,0.14))' }}>
              <button type="button" role="menuitem" className="gb-btn" style={{ ...buttonStyle(), width: '100%', textAlign: 'left', border: 'none', background: 'transparent' }} onClick={() => void download('json')}>导出 JSON</button>
              <button type="button" role="menuitem" className="gb-btn" style={{ ...buttonStyle(), width: '100%', textAlign: 'left', border: 'none', background: 'transparent' }} onClick={() => void download('csv')}>导出汇总 CSV</button>
              <button type="button" role="menuitem" className="gb-btn" style={{ ...buttonStyle(), width: '100%', textAlign: 'left', border: 'none', background: 'transparent' }} onClick={() => void download('events-csv')}>导出明细 CSV</button>
            </div>
          )}
        </div>
        {(ledgerError || rangeError || exportError) && <p role="alert" style={{ flexBasis: '100%', margin: 0, color: 'var(--accent-red, #c23b36)', fontSize: 12 }}>{ledgerError || rangeError || exportError}</p>}
      </header>

      <section className="gb-card gb-token-card" data-section="usage" style={cardStyle} aria-label="Token 用量">
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <IconBadge>
                <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2.5 13.5V8.5M6.5 13.5V3.5M10.5 13.5V6.5M13.5 13.5V5" stroke={BLUE} strokeWidth="1.8" strokeLinecap="round" />
                </svg>
              </IconBadge>
              <span className="gb-kicker" style={{ color: 'var(--text-secondary, #6e6e73)', fontSize: 12, fontWeight: 650 }}>Token 用量</span>
            </div>
            <strong className="gb-kpi-value" style={{ display: 'block', marginTop: 8, fontSize: 32, lineHeight: 1.05, fontWeight: 700, letterSpacing: '-0.04em', fontVariantNumeric: 'tabular-nums' }}>
              {formatCompactTokens(analytics.totals.tokens)}
            </strong>
            <div className="gb-muted" style={{ marginTop: 6, color: 'var(--text-secondary, #6e6e73)', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
              {splitKnown
                ? `输入 ${formatCompactTokens(analytics.totals.cacheWrite > 0 ? analytics.totals.uncachedInput : freshInput)} · 缓存读取 ${formatCompactTokens(analytics.totals.cacheRead)}${analytics.totals.cacheWrite > 0 ? ` · 缓存写入 ${formatCompactTokens(analytics.totals.cacheWrite)}` : ''} · 输出 ${formatCompactTokens(analytics.totals.output)}`
                : '输入 — · 缓存读取 — · 输出 —'}
              {analytics.totals.unpriced > 0 ? ` · ${formatInt(analytics.totals.unpriced)} 条未计价` : ''}
            </div>
          </div>
          <span className="gb-pill" style={{ padding: '3px 9px', borderRadius: 999, background: 'var(--bg-subcard, #f4f4f7)', color: 'var(--text-secondary, #6e6e73)', fontSize: 11, fontWeight: 650, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
            {peakPoint ? `${rangeLabel} · 峰值 ${peakPoint.label} · ${formatCompactTokens(peakPoint.tokens)}` : rangeLabel}
          </span>
        </div>
        <CacheCompositionBar
          uncachedInput={analytics.totals.uncachedInput}
          cacheRead={analytics.totals.cacheRead}
          cacheWrite={analytics.totals.cacheWrite}
          output={analytics.totals.output}
        />
        <div style={{ marginTop: 12 }}>
          <UsageBarChart points={analytics.series} />
        </div>
      </section>

      <section className="gb-split" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12, alignItems: 'stretch' }}>
        <article className="gb-card gb-cost-card" data-section="cost" style={{ ...cardStyle, display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h3 className="gb-card-title" style={{ margin: 0, fontSize: 13, fontWeight: 650 }}>API 费用估算</h3>
            <span className="gb-model-view" role="group" aria-label="切换模型统计粒度" title="按模型汇总或按思考档细分下方「API 费用估算」与「模型用量」" style={{ display: 'inline-flex', padding: 2, borderRadius: 8, background: 'var(--progress-bg, #ececf1)', gap: 2 }}>
              {([['model', '按模型'], ['effort', '按思考档']] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={modelView === id}
                  style={{ appearance: 'none', border: 'none', borderRadius: 6, padding: '3px 8px', font: 'inherit', fontSize: 11, fontWeight: modelView === id ? 700 : 550, background: modelView === id ? 'var(--bg-panel, #fff)' : 'transparent', color: modelView === id ? BLUE : 'var(--text-secondary, #62626b)', boxShadow: modelView === id ? '0 1px 2px rgba(0,0,0,0.08)' : 'none', cursor: 'pointer' }}
                  onClick={() => setModelView(id)}
                >
                  {label}
                </button>
              ))}
            </span>
            <span style={{ flex: 1 }} />
            <strong style={{ fontVariantNumeric: 'tabular-nums', fontSize: 18 }}>{formatUsdExact(bill, privacyMasked)}</strong>
          </div>
          <div style={{ height: 1, background: 'var(--border-subtle, #e6e6ea)', margin: '12px 0' }} />
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center', minHeight: 104, flex: 1 }}>
            <DonutChart slices={slices} totalUsd={bill} privacyMasked={privacyMasked} />
            <div className="gb-legend" style={{ flex: '1 1 156px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 7 }}>
              {slices.length === 0 ? (
                <p className="gb-muted" style={{ margin: 0, color: 'var(--text-secondary, #6e6e73)', fontSize: 12 }}>
                  {analytics.models.length ? '暂无价格数据' : '当前时段暂无模型用量记录'}
                </p>
              ) : slices.map((slice) => (
                <div key={slice.name} className="gb-legend-row" style={{ display: 'flex', gap: 8, alignItems: 'flex-start', minWidth: 0 }}>
                  <span style={{ width: 8, height: 8, marginTop: 4, borderRadius: 99, background: slice.color, flex: '0 0 auto' }} />
                  <span style={{ minWidth: 0 }}>
                    <span style={{ display: 'block', fontSize: 12, fontWeight: 650, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{privacyMasked ? '•••' : slice.name}</span>
                    <span style={{ display: 'block', marginTop: 1, color: 'var(--text-secondary, #6e6e73)', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                      {formatUsdExact(slice.usd, privacyMasked)} · 占比 {shareText(slice.usd, slice.pct)}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        </article>

        <article className="gb-card gb-efficiency-card" style={{ ...cardStyle, display: 'flex', flexDirection: 'column' }}>
          <h3 className="gb-card-title" style={{ margin: 0, fontSize: 13, fontWeight: 650 }}>请求与效率</h3>
          <div style={{ height: 1, background: 'var(--border-subtle, #e6e6ea)', margin: '12px 0' }} />
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 12, fontWeight: 650 }}>缓存命中率</span>
              <span style={{ color: 'var(--text-secondary, #6e6e73)', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                读取 {formatCompactTokens(analytics.totals.cacheRead)} Token
              </span>
            </div>
            <strong style={{ fontSize: 22, fontWeight: 700, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.03em' }}>{formatHit(analytics.hit)}</strong>
          </div>
          <div
            className="gb-progress"
            role="progressbar"
            aria-label="缓存命中率"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={analytics.hit == null ? undefined : Math.round(analytics.hit)}
            aria-valuetext={formatHit(analytics.hit)}
            style={{ height: 7, marginTop: 9, borderRadius: 999, background: 'var(--progress-bg, #e7e7ec)', overflow: 'hidden' }}
          >
            <div style={{ width: `${Math.max(0, Math.min(100, analytics.hit ?? 0))}%`, height: '100%', borderRadius: 999, background: `linear-gradient(90deg, rgba(37,99,235,0.75), ${BLUE})`, minWidth: (analytics.hit ?? 0) > 0 ? 7 : 0 }} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10, marginTop: 14 }}>
            <div className="gb-subcard" title={analytics.totals.requests > 0 ? `共 ${formatInt(analytics.totals.requests)} 次请求 · 平均每次约 ${formatCompactTokens(analytics.totals.tokens / analytics.totals.requests)} Token` : '当前时段暂无调用'} style={{ background: 'var(--bg-subcard, #f7f7f9)', border: '0.5px solid var(--border-subtle, #e6e6ea)', borderRadius: 10, padding: '10px 12px', minWidth: 0 }}>
              <div style={{ color: 'var(--text-secondary, #6e6e73)', fontSize: 11, fontWeight: 600 }}>请求数</div>
              <strong style={{ display: 'block', marginTop: 4, fontSize: 20, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.03em' }}>{formatInt(analytics.totals.requests)}</strong>
              <span style={{ display: 'block', marginTop: 2, color: 'var(--text-secondary, #6e6e73)', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                {analytics.totals.requests > 0
                  ? `均约 ${formatCompactTokens(analytics.totals.tokens / Math.max(1, analytics.totals.requests))} / 次`
                  : '当前时段暂无调用'}
              </span>
            </div>
            <div className="gb-subcard" title={tpsSamples > 0 ? `基于 ${formatInt(tpsSamples)} 次有效流式回复加权计算` : '暂无耗时样本'} style={{ background: 'var(--bg-subcard, #f7f7f9)', border: '0.5px solid var(--border-subtle, #e6e6ea)', borderRadius: 10, padding: '10px 12px', minWidth: 0 }}>
              <div style={{ color: 'var(--text-secondary, #6e6e73)', fontSize: 11, fontWeight: 600 }}>输出速率</div>
              <strong style={{ display: 'block', marginTop: 4, fontSize: 20, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.03em', whiteSpace: 'nowrap' }}>{formatTps(analytics.tps)}</strong>
              <span style={{ display: 'block', marginTop: 2, color: 'var(--text-secondary, #6e6e73)', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                {tpsSamples > 0 ? `加权均值 · ${formatInt(tpsSamples)} 次` : '暂无耗时样本'}
              </span>
            </div>
          </div>
          <div className="gb-muted" style={{ marginTop: 12, color: 'var(--text-secondary, #6e6e73)', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
            缓存节省 {formatUsdExact(analytics.totals.savedUsd, privacyMasked)}
          </div>
        </article>
      </section>

      <section className="gb-card gb-breakdown-card" style={cardStyle} aria-label="模型用量">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <h3 className="gb-card-title" style={{ margin: 0, fontSize: 13, fontWeight: 650 }}>模型用量</h3>
          <span style={{ flex: 1 }} />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary, #6e6e73)', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={includeSubagents}
              aria-label="包含子智能体"
              onChange={(event) => onIncludeSubagentsChange?.(event.target.checked)}
            />
            包含子智能体
          </label>
          <span className="gb-pill" style={{ padding: '2px 8px', borderRadius: 999, background: 'var(--bg-subcard, #f4f4f7)', color: 'var(--text-secondary, #6e6e73)', fontSize: 11, fontWeight: 650, fontVariantNumeric: 'tabular-nums' }}>
            {analytics.models.length ? `${modelView === 'effort' ? `${analytics.models.length} 项` : `${analytics.models.length} 个模型`}` : '暂无模型'}
          </span>
        </div>
        {analytics.models.length === 0 ? (
          <p className="gb-muted" style={{ margin: '18px 0 6px', textAlign: 'center', color: 'var(--text-secondary, #6e6e73)' }}>当前时间范围暂无 GPT / Codex 模型用量记录。</p>
        ) : (
          <div className="gb-model-list" style={{ display: 'flex', flexDirection: 'column', marginTop: 10 }}>
            {analytics.models.map((model, index) => (
              <ModelUsageRow
                key={`${model.modelId}:${model.model}`}
                model={model}
                pct={tokenShares[index] ?? 0}
                privacyMasked={privacyMasked}
                barColor={PALETTE[index % PALETTE.length]!}
              />
            ))}
          </div>
        )}
      </section>

      <RequestLogModal
        open={logOpen}
        onClose={() => setLogOpen(false)}
        privacyMasked={privacyMasked}
        initialHost="codex"
        windowKind={range === 'custom' ? undefined : range}
        from={range === 'custom' ? activeCustom.from : undefined}
        to={range === 'custom' ? activeCustom.to : undefined}
        includeSubagents={includeSubagents}
        clientSource={clientSource}
        fallbackRecords={rangedRecords}
        fetchEvents={fetchEvents}
      />
    </div>
  );
}
