/**
 * TUN-free HTTP proxy transport.
 * Modes: off | system | manual. HTTPS targets use CONNECT; plain HTTP uses absolute-form forwarding.
 * System discovery: macOS `scutil --proxy` (5s cache), Windows Internet Settings, then env fallback.
 */
import { execFile } from 'node:child_process';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { promisify } from 'node:util';
import type { ProxyDiagnosticStatus, ProxyMode, ProxyStatus } from '../../shared/src/index.ts';

const execFileAsync = promisify(execFile);
const SYSTEM_PROXY_CACHE_TTL_MS = 5_000;
const MAX_REDIRECT_HOPS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_PROXY_TIMEOUT_MS = 30_000;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const DISALLOWED_BARE_SCHEMES = /^(?:javascript|vbscript|data|file|ftp|mailto|socks|socks4|socks4a|socks5|ws|wss|about|blob):/i;
const PREF_KEY = 'proxy';

export interface SystemProxySnapshot {
  httpEnabled: boolean;
  httpUrl: string | null;
  httpsEnabled: boolean;
  httpsUrl: string | null;
  socksEnabled: boolean;
  socksUrl: string | null;
  pacEnabled: boolean;
  pacUrl: string | null;
  exceptions: string[];
}

export interface ProxyConfig {
  mode: ProxyMode;
  manualUrl: string;
}

export interface EffectiveProxy {
  mode: ProxyMode;
  manualUrl: string;
  effectiveUrl: string | null;
  httpUrl: string | null;
  httpsUrl: string | null;
  exceptions: string[];
  status: ProxyDiagnosticStatus;
  socksUrl: string | null;
  pacUrl: string | null;
}

interface ProxyStore {
  preference(key: string): unknown;
  setPreference(key: string, value: unknown): void;
}

const EMPTY_SYSTEM_SNAPSHOT: SystemProxySnapshot = {
  httpEnabled: false, httpUrl: null, httpsEnabled: false, httpsUrl: null,
  socksEnabled: false, socksUrl: null, pacEnabled: false, pacUrl: null, exceptions: [],
};

const STATUS_MESSAGE: Record<ProxyDiagnosticStatus, string> = {
  off: '代理转发已关闭，出站请求直接连接',
  active: '代理转发已生效',
  unconfigured: '未检测到可用的系统 HTTP 代理',
  invalid_manual_url: '手动代理地址无效',
  system_pac_unsupported: '系统仅配置了 PAC 自动脚本，当前无法跟随',
  system_socks_unsupported: '系统仅配置了 SOCKS 代理，当前仅支持 HTTP 代理与 HTTPS CONNECT',
};

let systemProxyCache: { snapshot: SystemProxySnapshot; expiresAt: number } | null = null;
let inFlightSystemProxyRead: Promise<SystemProxySnapshot> | null = null;
let activeProxy: ProxyManager | null = null;

function cloneSnapshot(snapshot: SystemProxySnapshot): SystemProxySnapshot {
  return { ...snapshot, exceptions: [...snapshot.exceptions] };
}

export function isProxyMode(value: unknown): value is ProxyMode {
  return value === 'off' || value === 'system' || value === 'manual';
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) return `[${trimmed}]`;
  return trimmed;
}

function buildScutilProxyUrl(defaultScheme: string, rawHost?: string, rawPort?: string): string | null {
  const host = (rawHost ?? '').trim();
  const portText = (rawPort ?? '').trim();
  if (!host) return null;
  if (/^https?:\/\//i.test(host)) {
    try {
      const parsed = new URL(host);
      if (parsed.port) return `${parsed.protocol}//${parsed.hostname}:${parsed.port}`;
      if (/^\d+$/.test(portText)) {
        const port = Number.parseInt(portText, 10);
        if (port >= 1 && port <= 65535) return `${parsed.protocol}//${parsed.hostname}:${port}`;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (!/^\d+$/.test(portText)) return null;
  const port = Number.parseInt(portText, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  try {
    const parsed = new URL(`${defaultScheme}://${formatHostForUrl(host)}:${port}`);
    if (!parsed.hostname) return null;
    return `${parsed.protocol}//${parsed.hostname}:${port}`;
  } catch {
    return null;
  }
}

/** Parse macOS `scutil --proxy`. Nested Scoped blocks do not override top-level keys. */
export function parseScutilProxyOutput(stdout: string): SystemProxySnapshot {
  const topLevel = new Map<string, string>();
  const exceptions: string[] = [];
  const seen = new Set<string>();
  let depth = 0;
  let inExceptionsList = false;
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === '}') {
      if (inExceptionsList && depth === 2) inExceptionsList = false;
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) {
      if (line.endsWith('{')) depth = 1;
      continue;
    }
    if (depth === 1) {
      if (/^ExceptionsList\s*:\s*<array>\s*\{$/i.test(line)) {
        inExceptionsList = true;
        depth = 2;
        continue;
      }
      if (line.endsWith('{')) {
        depth += 1;
        continue;
      }
      const sep = line.indexOf(':');
      if (sep > 0) {
        const key = line.slice(0, sep).trim();
        const value = line.slice(sep + 1).trim();
        if (key) topLevel.set(key, value);
      }
      continue;
    }
    if (depth === 2 && inExceptionsList) {
      if (line.endsWith('{')) {
        depth += 1;
        continue;
      }
      const match = line.match(/^\d+\s*:\s*(.+)$/);
      if (match?.[1]) {
        let entry = match[1].trim();
        if ((entry.startsWith('"') && entry.endsWith('"')) || (entry.startsWith("'") && entry.endsWith("'")))
          entry = entry.slice(1, -1).trim();
        if (entry && !seen.has(entry)) {
          seen.add(entry);
          exceptions.push(entry);
        }
      }
      continue;
    }
    if (line.endsWith('{')) depth += 1;
  }
  const enabled = (key: string) => {
    const value = topLevel.get(key)?.trim().toLowerCase();
    return value === '1' || value === 'true';
  };
  const httpEnabled = enabled('HTTPEnable');
  const httpUrl = httpEnabled ? buildScutilProxyUrl('http', topLevel.get('HTTPProxy'), topLevel.get('HTTPPort')) : null;
  const httpsEnabled = enabled('HTTPSEnable');
  const httpsUrl = httpsEnabled ? buildScutilProxyUrl('http', topLevel.get('HTTPSProxy'), topLevel.get('HTTPSPort')) : null;
  const socksEnabled = enabled('SOCKSEnable');
  const socksUrl = socksEnabled ? buildScutilProxyUrl('socks5', topLevel.get('SOCKSProxy'), topLevel.get('SOCKSPort')) : null;
  const pacEnabled = enabled('ProxyAutoConfigEnable');
  const rawPac = topLevel.get('ProxyAutoConfigURLString')?.trim() ?? '';
  const pacUrl = pacEnabled && rawPac ? rawPac : null;
  return {
    httpEnabled: httpEnabled && httpUrl !== null,
    httpUrl,
    httpsEnabled: httpsEnabled && httpsUrl !== null,
    httpsUrl,
    socksEnabled: socksEnabled && socksUrl !== null,
    socksUrl,
    pacEnabled: pacEnabled && pacUrl !== null,
    pacUrl,
    exceptions,
  };
}

function parseProxyEndpointUrl(defaultScheme: string, rawValue?: string): { scheme: 'http' | 'https' | 'socks'; url: string } | null {
  const trimmed = (rawValue ?? '').trim();
  if (!trimmed) return null;
  if (/^socks(?:4a?|5h?)?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname || !parsed.port) return null;
      return { scheme: 'socks', url: `${parsed.protocol}//${parsed.hostname}:${parsed.port}` };
    } catch {
      return null;
    }
  }
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : parsed.protocol === 'http:' ? 80 : 0;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const auth = parsed.username || parsed.password ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@` : '';
    const url = `${parsed.protocol}//${auth}${parsed.hostname}:${port}`;
    if (parsed.protocol === 'https:') return { scheme: 'https', url };
    if (parsed.protocol === 'http:') return { scheme: 'http', url };
    return { scheme: 'socks', url };
  } catch {
    return null;
  }
}

/** Parse `reg.exe query` output for HKCU Internet Settings. */
export function parseWindowsInternetSettingsOutput(stdout: string): SystemProxySnapshot {
  const values = new Map<string, string>();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(\S+)\s+REG_[A-Z0-9_]+\s+(.*)$/i);
    if (!match?.[1]) continue;
    values.set(match[1].toLowerCase(), (match[2] ?? '').trim());
  }
  const rawEnable = (values.get('proxyenable') ?? '').toLowerCase();
  const proxyEnabled = rawEnable === '0x1' || rawEnable === '1';
  const rawServer = (values.get('proxyserver') ?? '').trim();
  const rawOverride = (values.get('proxyoverride') ?? '').trim();
  const rawPacUrl = (values.get('autoconfigurl') ?? '').trim();
  const exceptions: string[] = [];
  const seen = new Set<string>();
  if (rawOverride) {
    for (const part of rawOverride.split(';')) {
      const entry = part.trim();
      if (entry && !seen.has(entry)) {
        seen.add(entry);
        exceptions.push(entry);
      }
    }
  }
  let httpUrl: string | null = null;
  let httpsUrl: string | null = null;
  let socksUrl: string | null = null;
  if (proxyEnabled && rawServer) {
    if (rawServer.includes('=')) {
      for (const item of rawServer.split(';').map(part => part.trim()).filter(Boolean)) {
        const eq = item.indexOf('=');
        if (eq <= 0) continue;
        const proto = item.slice(0, eq).trim().toLowerCase();
        const target = item.slice(eq + 1).trim();
        if (!target) continue;
        if (proto === 'http' || proto === 'https') {
          const parsed = parseProxyEndpointUrl('http', target);
          if (parsed && parsed.scheme !== 'socks') {
            if (proto === 'http') httpUrl = parsed.url;
            else httpsUrl = parsed.url;
          }
        } else if (proto === 'socks' || proto === 'socks4' || proto === 'socks5') {
          const parsed = parseProxyEndpointUrl('socks5', target);
          if (parsed) socksUrl = parsed.url;
        }
      }
    } else {
      const parsed = parseProxyEndpointUrl('http', rawServer);
      if (parsed?.scheme === 'socks') socksUrl = parsed.url;
      else if (parsed) {
        httpUrl = parsed.url;
        httpsUrl = parsed.url;
      }
    }
  }
  return {
    httpEnabled: httpUrl !== null,
    httpUrl,
    httpsEnabled: httpsUrl !== null,
    httpsUrl,
    socksEnabled: socksUrl !== null,
    socksUrl,
    pacEnabled: rawPacUrl !== '',
    pacUrl: rawPacUrl || null,
    exceptions,
  };
}

/** HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY. */
export function parseEnvProxySnapshot(env: NodeJS.ProcessEnv = process.env): SystemProxySnapshot {
  const rawHttp = (env.HTTP_PROXY ?? env.http_proxy ?? '').trim();
  const rawHttps = (env.HTTPS_PROXY ?? env.https_proxy ?? '').trim();
  const rawAll = (env.ALL_PROXY ?? env.all_proxy ?? '').trim();
  const rawNoProxy = (env.NO_PROXY ?? env.no_proxy ?? '').trim();
  let httpUrl: string | null = null;
  let httpsUrl: string | null = null;
  let socksUrl: string | null = null;
  const parsedHttp = parseProxyEndpointUrl('http', rawHttp);
  if (parsedHttp?.scheme === 'socks') socksUrl = parsedHttp.url;
  else if (parsedHttp) httpUrl = parsedHttp.url;
  const parsedHttps = parseProxyEndpointUrl('http', rawHttps);
  if (parsedHttps?.scheme === 'socks') socksUrl ??= parsedHttps.url;
  else if (parsedHttps) httpsUrl = parsedHttps.url;
  if (!httpUrl && !httpsUrl && !socksUrl && rawAll) {
    const parsedAll = parseProxyEndpointUrl('http', rawAll);
    if (parsedAll?.scheme === 'socks') socksUrl = parsedAll.url;
    else if (parsedAll) {
      httpUrl = parsedAll.url;
      httpsUrl = parsedAll.url;
    }
  }
  const exceptions: string[] = [];
  const seen = new Set<string>();
  if (rawNoProxy) {
    for (const part of rawNoProxy.split(',')) {
      const entry = part.trim();
      if (entry && !seen.has(entry)) {
        seen.add(entry);
        exceptions.push(entry);
      }
    }
  }
  return {
    httpEnabled: httpUrl !== null, httpUrl,
    httpsEnabled: httpsUrl !== null, httpsUrl,
    socksEnabled: socksUrl !== null, socksUrl,
    pacEnabled: false, pacUrl: null, exceptions,
  };
}

function hasAnyConfiguredProxy(snapshot: SystemProxySnapshot): boolean {
  return snapshot.httpEnabled || snapshot.httpsEnabled || snapshot.socksEnabled || snapshot.pacEnabled;
}

function mergeExceptions(left: string[], right: string[]): string[] {
  return [...new Set([...left, ...right])];
}

export function clearSystemProxyCache(): void {
  systemProxyCache = null;
}

export interface SystemProxyReadOptions {
  forceRefresh?: boolean;
  execScutil?: () => Promise<string>;
  execWinReg?: () => Promise<string>;
  /** Used by tests. Goes through the 5s cache unless forceRefresh is set. */
  loader?: () => Promise<SystemProxySnapshot>;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

async function loadSystemProxySnapshot(options?: SystemProxyReadOptions): Promise<SystemProxySnapshot> {
  if (options?.execScutil) {
    try {
      const parsed = parseScutilProxyOutput(await options.execScutil());
      if (hasAnyConfiguredProxy(parsed)) return parsed;
      const envSnap = parseEnvProxySnapshot(options.env ?? {});
      if (!hasAnyConfiguredProxy(envSnap)) return parsed;
      return { ...envSnap, exceptions: mergeExceptions(parsed.exceptions, envSnap.exceptions) };
    } catch {
      return parseEnvProxySnapshot(options.env ?? {});
    }
  }
  if (options?.execWinReg) {
    try {
      const regSnap = parseWindowsInternetSettingsOutput(await options.execWinReg());
      if (hasAnyConfiguredProxy(regSnap)) return regSnap;
      const envSnap = parseEnvProxySnapshot(options.env ?? {});
      if (!hasAnyConfiguredProxy(envSnap)) return regSnap;
      return { ...envSnap, exceptions: mergeExceptions(regSnap.exceptions, envSnap.exceptions) };
    } catch {
      return options.env ? parseEnvProxySnapshot(options.env) : cloneSnapshot(EMPTY_SYSTEM_SNAPSHOT);
    }
  }
  if (options?.loader) return options.loader();
  const env = options?.env ?? process.env;
  try {
    if (process.platform === 'win32') {
      const systemRoot = (env.SystemRoot || env.WINDIR || 'C:\\Windows').trim() || 'C:\\Windows';
      const regExe = systemRoot.replace(/[\\/]+$/, '') + '\\System32\\reg.exe';
      const { stdout } = await execFileAsync(regExe, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', timeout: 2000, windowsHide: true });
      const regSnap = parseWindowsInternetSettingsOutput(stdout);
      if (hasAnyConfiguredProxy(regSnap)) return regSnap;
      const envSnap = parseEnvProxySnapshot(env);
      if (!hasAnyConfiguredProxy(envSnap)) return regSnap;
      return { ...envSnap, exceptions: mergeExceptions(regSnap.exceptions, envSnap.exceptions) };
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 2000 });
      const parsed = parseScutilProxyOutput(stdout);
      if (hasAnyConfiguredProxy(parsed)) return parsed;
      const envSnap = parseEnvProxySnapshot(env);
      if (!hasAnyConfiguredProxy(envSnap)) return parsed;
      return { ...envSnap, exceptions: mergeExceptions(parsed.exceptions, envSnap.exceptions) };
    }
  } catch {
    return parseEnvProxySnapshot(env);
  }
  return parseEnvProxySnapshot(env);
}

export async function readSystemProxySnapshot(options?: SystemProxyReadOptions): Promise<SystemProxySnapshot> {
  const bypassCache = Boolean(options?.execScutil || options?.execWinReg);
  const now = options?.now ?? Date.now();
  if (!bypassCache && !options?.forceRefresh && systemProxyCache && now < systemProxyCache.expiresAt)
    return cloneSnapshot(systemProxyCache.snapshot);
  if (!bypassCache && !options?.forceRefresh && inFlightSystemProxyRead)
    return cloneSnapshot(await inFlightSystemProxyRead);
  const task = loadSystemProxySnapshot(options);
  if (!bypassCache) inFlightSystemProxyRead = task;
  try {
    const snapshot = await task;
    if (!bypassCache) systemProxyCache = { snapshot, expiresAt: (options?.now ?? Date.now()) + SYSTEM_PROXY_CACHE_TTL_MS };
    return cloneSnapshot(snapshot);
  } finally {
    if (inFlightSystemProxyRead === task) inFlightSystemProxyRead = null;
  }
}

/** Accept http(s) URLs and bare host:port. Reject socks, file, and other schemes. */
export function normalizeManualProxyUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('代理地址必须是字符串');
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('代理地址不能为空');
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) throw new Error('代理地址包含非法字符');
  let candidate: string;
  if (trimmed.includes('://')) {
    const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    if (!schemeMatch?.[1]) throw new Error('代理地址无效');
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') throw new Error(`不支持的代理协议 ${scheme}，仅支持 http/https`);
    candidate = trimmed;
  } else {
    if (DISALLOWED_BARE_SCHEMES.test(trimmed)) throw new Error('不支持的代理协议，仅支持 http/https');
    candidate = `http://${trimmed}`;
  }
  let parsed: URL;
  try { parsed = new URL(candidate); }
  catch { throw new Error('代理地址无效'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('不支持的代理协议，仅支持 http/https');
  if (!parsed.hostname) throw new Error('代理地址缺少主机名');
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash)
    throw new Error('代理地址不能包含路径、查询或片段');
  const afterScheme = candidate.slice(candidate.indexOf('://') + 3);
  const authority = afterScheme.split('/')[0] ?? '';
  const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const portMatch = hostPort.startsWith('[') ? hostPort.match(/^\[[^\]]+\]:(\d+)$/) : hostPort.match(/^([^:]+):(\d+)$/);
  if (!portMatch) throw new Error('请显式指定端口');
  const portNum = Number.parseInt(hostPort.startsWith('[') ? portMatch[1]! : portMatch[2]!, 10);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) throw new Error('端口无效');
  const auth = parsed.username || parsed.password ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@` : '';
  return `${parsed.protocol}//${auth}${parsed.hostname}:${portNum}`;
}

/** Mask passwords before logs, API responses, and the settings page. */
export function redactProxyUrl(raw: string | null): string | null {
  if (raw === null || raw === '') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;
  const redactAuthority = (authority: string) => {
    const at = authority.lastIndexOf('@');
    if (at < 0) return null;
    const userInfo = authority.slice(0, at);
    const hostPort = authority.slice(at + 1);
    const colon = userInfo.indexOf(':');
    const authPart = colon >= 0 ? `${userInfo.slice(0, colon)}:[REDACTED]` : '[REDACTED]';
    return `${authPart}@${hostPort}`;
  };
  if (!trimmed.includes('://')) {
    const slash = trimmed.indexOf('/');
    const authority = slash >= 0 ? trimmed.slice(0, slash) : trimmed;
    const suffix = slash >= 0 ? trimmed.slice(slash) : '';
    const redacted = redactAuthority(authority);
    return redacted ? `${redacted}${suffix}` : raw;
  }
  try {
    const parsed = new URL(trimmed);
    if (!parsed.username && !parsed.password) return raw;
    const schemeIdx = trimmed.indexOf('://');
    const prefix = trimmed.slice(0, schemeIdx + 3);
    const rest = trimmed.slice(schemeIdx + 3);
    const delim = rest.search(/[/?#]/);
    const authority = delim >= 0 ? rest.slice(0, delim) : rest;
    const suffix = delim >= 0 ? rest.slice(delim) : '';
    const at = authority.lastIndexOf('@');
    const hostPort = at >= 0 ? authority.slice(at + 1) : parsed.host;
    const authPart = parsed.password ? `${parsed.username ? `${parsed.username}:` : ':'}[REDACTED]` : '[REDACTED]';
    return `${prefix}${authPart}@${hostPort}${suffix}`;
  } catch {
    const schemeIdx = trimmed.indexOf('://');
    const prefix = trimmed.slice(0, schemeIdx + 3);
    const rest = trimmed.slice(schemeIdx + 3);
    const delim = rest.search(/[/?#]/);
    const authority = delim >= 0 ? rest.slice(0, delim) : rest;
    const suffix = delim >= 0 ? rest.slice(delim) : '';
    const redacted = redactAuthority(authority);
    return redacted ? `${prefix}${redacted}${suffix}` : raw;
  }
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function parseIpv4Cidr(pattern: string): { network: number; mask: number } | null {
  const slash = pattern.indexOf('/');
  if (slash <= 0 || slash !== pattern.lastIndexOf('/')) return null;
  const ipPart = pattern.slice(0, slash);
  const prefixPart = pattern.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixPart)) return null;
  const prefix = Number.parseInt(prefixPart, 10);
  if (prefix < 0 || prefix > 32) return null;
  const octets = ipPart.split('.');
  if (octets.length < 1 || octets.length > 4) return null;
  let network = 0;
  for (let i = 0; i < 4; i++) {
    const raw = octets[i] ?? '0';
    if (!/^\d{1,3}$/.test(raw)) return null;
    const num = Number.parseInt(raw, 10);
    if (num < 0 || num > 255) return null;
    network = ((network << 8) | num) >>> 0;
  }
  const mask = prefix === 0 ? 0 : ((~0 << (32 - prefix)) >>> 0);
  return { network: (network & mask) >>> 0, mask };
}

function isMandatoryLoopbackHost(host: string): boolean {
  const name = host.toLowerCase();
  if (name === 'localhost' || name.endsWith('.localhost') || name === '::1' || name === '0:0:0:0:0:0:0:1'
    || name === '::' || name === '0:0:0:0:0:0:0:0' || name === '0.0.0.0'
    || name === '::ffff:0.0.0.0' || name === '::ffff:0:0' || name === '::ffff:127.0.0.1'
    || /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i.test(name)
    || /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(name)) return true;
  const ipv4 = ipv4ToUint32(name);
  return ipv4 !== null && ((ipv4 >>> 24) === 127 || ipv4 === 0);
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function matchesBypassPattern(host: string, targetPort: number, targetIpv4: number | null, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  if (pattern === '*') return true;
  if (pattern === '<local>') return !host.includes('.') && targetIpv4 === null && !host.includes(':');
  if (pattern.includes('/')) {
    if (targetIpv4 === null) return false;
    const cidr = parseIpv4Cidr(pattern);
    if (!cidr) return false;
    return ((targetIpv4 & cidr.mask) >>> 0) === cidr.network;
  }
  let patHost = pattern;
  let patPort: number | null = null;
  if (pattern.startsWith('[')) {
    const bracket = pattern.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!bracket?.[1]) return false;
    patHost = bracket[1];
    if (bracket[2]) patPort = Number.parseInt(bracket[2], 10);
  } else {
    const colon = pattern.indexOf(':');
    if (colon > 0 && colon === pattern.lastIndexOf(':')) {
      const maybePort = pattern.slice(colon + 1);
      if (/^\d+$/.test(maybePort)) {
        patHost = pattern.slice(0, colon);
        patPort = Number.parseInt(maybePort, 10);
      }
    }
  }
  if (patPort !== null && patPort !== targetPort) return false;
  if (!patHost) return false;
  if (patHost.includes('*')) {
    if (patHost.startsWith('*.') && !patHost.slice(2).includes('*')) {
      const suffix = patHost.slice(1);
      return host.endsWith(suffix) && host.length > suffix.length;
    }
    const source = '^' + patHost.replace(/\*+/g, '*').split('*').map(escapeRegexLiteral).join('.*') + '$';
    return new RegExp(source).test(host);
  }
  if (patHost.startsWith('.')) {
    const clean = patHost.slice(1);
    return !!clean && (host === clean || host.endsWith(`.${clean}`));
  }
  if (host === patHost) return true;
  return net.isIP(patHost) === 0 && host.endsWith(`.${patHost}`);
}

/** Always bypass loopback, plus CIDR, wildcard domains, and NO_PROXY. */
export function shouldBypassProxy(targetUrl: string | URL, exceptions: readonly string[] = [], envNoProxy?: string): boolean {
  let parsed: URL;
  try { parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl); }
  catch { return true; }
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (isMandatoryLoopbackHost(host)) return true;
  const targetPort = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : 80;
  const targetIpv4 = ipv4ToUint32(host);
  const patterns = [...exceptions, ...(envNoProxy ? envNoProxy.split(',') : [])];
  return patterns.some(pattern => matchesBypassPattern(host, targetPort, targetIpv4, pattern));
}

export async function resolveEffectiveProxy(config: ProxyConfig, options?: SystemProxyReadOptions): Promise<EffectiveProxy> {
  const base = {
    mode: config.mode,
    manualUrl: config.manualUrl,
    effectiveUrl: null as string | null,
    httpUrl: null as string | null,
    httpsUrl: null as string | null,
    exceptions: [] as string[],
    socksUrl: null as string | null,
    pacUrl: null as string | null,
  };
  if (config.mode === 'off') return { ...base, status: 'off' };
  if (config.mode === 'manual') {
    try {
      const normalized = normalizeManualProxyUrl(config.manualUrl);
      return { ...base, manualUrl: normalized, effectiveUrl: normalized, httpUrl: normalized, httpsUrl: normalized, status: 'active' };
    } catch {
      return { ...base, status: 'invalid_manual_url' };
    }
  }
  const snapshot = await readSystemProxySnapshot(options);
  if (snapshot.httpsUrl || snapshot.httpUrl) {
    const httpUrl = snapshot.httpUrl ?? snapshot.httpsUrl;
    const httpsUrl = snapshot.httpsUrl ?? snapshot.httpUrl;
    return {
      ...base,
      effectiveUrl: httpsUrl ?? httpUrl,
      httpUrl, httpsUrl,
      exceptions: [...snapshot.exceptions],
      socksUrl: snapshot.socksUrl,
      pacUrl: snapshot.pacUrl,
      status: 'active',
    };
  }
  if (snapshot.pacEnabled && snapshot.pacUrl) {
    return { ...base, exceptions: [...snapshot.exceptions], pacUrl: snapshot.pacUrl, socksUrl: snapshot.socksUrl, status: 'system_pac_unsupported' };
  }
  if (snapshot.socksEnabled && snapshot.socksUrl) {
    return { ...base, exceptions: [...snapshot.exceptions], socksUrl: snapshot.socksUrl, status: 'system_socks_unsupported' };
  }
  return { ...base, exceptions: [...snapshot.exceptions], status: 'unconfigured' };
}

function abortReason(signal: AbortSignal | undefined): unknown {
  if (signal && signal.reason !== undefined) return signal.reason;
  return new DOMException('The operation was aborted.', 'AbortError');
}

function headersToRecord(initHeaders?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!initHeaders) return out;
  new Headers(initHeaders).forEach((value, key) => { out[key] = value; });
  return out;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers).some(key => key.toLowerCase() === target);
}

function deleteHeader(headers: Record<string, string>, name: string): void {
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) if (key.toLowerCase() === target) delete headers[key];
}

async function serializeBody(body: BodyInit | null | undefined, headers: Record<string, string>): Promise<Buffer | null> {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) {
    if (!hasHeader(headers, 'content-type')) headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
    return Buffer.from(body.toString(), 'utf8');
  }
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof Blob !== 'undefined' && body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  if (typeof (body as ReadableStream).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const chunks: Buffer[] = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks);
  }
  throw new TypeError('Unsupported request body type for proxied fetch');
}

function proxyAuthHeader(proxyUrl: URL): string | null {
  if (!proxyUrl.username && !proxyUrl.password) return null;
  const user = safeDecode(proxyUrl.username);
  const pass = safeDecode(proxyUrl.password);
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function unbracket(hostname: string): string {
  const low = hostname.toLowerCase();
  return low.startsWith('[') && low.endsWith(']') ? low.slice(1, -1) : low;
}

function buildWebResponse(finalUrl: URL, res: http.IncomingMessage, bodyBuffer: Buffer): Response {
  const status = res.statusCode ?? 200;
  const webHeaders = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) { for (const item of value) webHeaders.append(key, item); }
    else webHeaders.append(key, value);
  }
  const response = new Response(NULL_BODY_STATUSES.has(status) ? null : new Uint8Array(bodyBuffer), {
    status, statusText: res.statusMessage ?? '', headers: webHeaders,
  });
  Object.defineProperty(response, 'url', { value: finalUrl.href, enumerable: true, configurable: true });
  return response;
}

export interface ProxyFetchOptions {
  resolveProxy?: () => EffectiveProxy | Promise<EffectiveProxy>;
  directFetch?: typeof fetch;
  tlsCa?: string | Buffer;
  maxResponseBytes?: number;
  timeoutMs?: number;
  envNoProxy?: string | (() => string);
}

function openConnectTunnel(proxyUrl: URL, targetUrl: URL, signal: AbortSignal | undefined, tlsCa: string | Buffer | undefined, timeoutMs: number): Promise<tls.TLSSocket> {
  if (signal?.aborted) throw abortReason(signal);
  const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443;
  const targetHost = unbracket(targetUrl.hostname);
  const connectAuthority = `${targetUrl.hostname}:${targetPort}`;
  const proxyPort = proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : proxyUrl.protocol === 'https:' ? 443 : 80;
  const proxyHost = unbracket(proxyUrl.hostname);
  const connectHeaders: Record<string, string> = { Host: connectAuthority, 'Proxy-Connection': 'keep-alive' };
  const auth = proxyAuthHeader(proxyUrl);
  if (auth) connectHeaders['Proxy-Authorization'] = auth;
  return new Promise((resolveSocket, rejectSocket) => {
    let settled = false;
    let connectReq: http.ClientRequest | null = null;
    let tunnelSocket: net.Socket | null = null;
    let tlsSocket: tls.TLSSocket | null = null;
    const onAbort = () => finishReject(abortReason(signal));
    const cleanupSignal = () => signal?.removeEventListener('abort', onAbort);
    const onTimeout = () => finishReject(new Error(`Proxy CONNECT tunnel timed out after ${timeoutMs}ms`));
    const finishResolve = (sock: tls.TLSSocket) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      sock.on('error', () => {});
      resolveSocket(sock);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      tlsSocket?.destroy();
      tunnelSocket?.destroy();
      connectReq?.destroy();
      rejectSocket(err);
    };
    const transport = proxyUrl.protocol === 'https:' ? https : http;
    connectReq = transport.request({
      host: proxyHost, port: proxyPort, method: 'CONNECT', path: connectAuthority, headers: connectHeaders, agent: false,
      ...(proxyUrl.protocol === 'https:' && tlsCa ? { ca: tlsCa } : {}),
    });
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    connectReq.setTimeout(timeoutMs, onTimeout);
    connectReq.on('error', err => finishReject(err));
    connectReq.once('close', () => { if (!settled && !tunnelSocket) finishReject(new Error('Proxy CONNECT connection closed before response')); });
    connectReq.on('connect', (proxyRes, socket, head) => {
      tunnelSocket = socket;
      connectReq?.setTimeout(0);
      if (signal?.aborted) { finishReject(abortReason(signal)); return; }
      if (proxyRes.statusCode !== 200) { finishReject(new Error(`Proxy CONNECT failed with HTTP ${proxyRes.statusCode ?? 'unknown'}`)); return; }
      if (head?.length) socket.unshift(head);
      tlsSocket = tls.connect({
        socket, servername: net.isIP(targetHost) === 0 ? targetHost : undefined, rejectUnauthorized: true,
        ...(tlsCa ? { ca: tlsCa } : {}),
      });
      tlsSocket.setTimeout(timeoutMs, onTimeout);
      tlsSocket.once('secureConnect', () => {
        if (signal?.aborted) { finishReject(abortReason(signal)); return; }
        finishResolve(tlsSocket!);
      });
      tlsSocket.once('error', err => finishReject(err));
      tlsSocket.once('close', () => { if (!settled) finishReject(new Error('TLS handshake over proxy tunnel closed unexpectedly')); });
    });
    connectReq.end();
  });
}

async function sendProxied(params: {
  targetUrl: URL; proxyUrl: URL; method: string; headers: Record<string, string>; body: Buffer | null;
  signal?: AbortSignal; tlsCa?: string | Buffer; maxResponseBytes: number; timeoutMs: number;
}): Promise<Response> {
  const { targetUrl, proxyUrl, method, headers, body, signal, tlsCa, maxResponseBytes, timeoutMs } = params;
  if (signal?.aborted) throw abortReason(signal);
  const reqHeaders = { ...headers };
  if (!hasHeader(reqHeaders, 'host')) reqHeaders.Host = targetUrl.host;
  if (body !== null && !hasHeader(reqHeaders, 'content-length')) reqHeaders['Content-Length'] = String(body.byteLength);
  if (targetUrl.protocol === 'https:') {
    if (!hasHeader(reqHeaders, 'connection')) reqHeaders.Connection = 'close';
    const tlsSocket = await openConnectTunnel(proxyUrl, targetUrl, signal, tlsCa, timeoutMs);
    if (tlsSocket.destroyed) throw new Error('Proxied TLS tunnel socket closed before HTTP request');
    const targetPort = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : 443;
    return await new Promise((resolveResp, rejectResp) => {
      let settled = false;
      let req: http.ClientRequest | null = null;
      const onAbort = () => finishReject(abortReason(signal!));
      const onTimeout = () => finishReject(new Error(`Proxied HTTPS request timed out after ${timeoutMs}ms`));
      const finishResolve = (value: Response) => { if (settled) return; settled = true; signal?.removeEventListener('abort', onAbort); resolveResp(value); };
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        req?.destroy();
        tlsSocket.destroy();
        rejectResp(err);
      };
      req = http.request({
        host: unbracket(targetUrl.hostname), port: targetPort, method, path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: reqHeaders, createConnection: () => tlsSocket,
      }, res => collectResponse(res, targetUrl, maxResponseBytes, finishResolve, finishReject, () => tlsSocket.destroy()));
      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      req.setTimeout(timeoutMs, onTimeout);
      req.on('error', err => finishReject(err));
      if (body) req.write(body);
      req.end();
    });
  }
  const proxyPort = proxyUrl.port ? Number.parseInt(proxyUrl.port, 10) : proxyUrl.protocol === 'https:' ? 443 : 80;
  const auth = proxyAuthHeader(proxyUrl);
  if (auth && !hasHeader(reqHeaders, 'proxy-authorization')) reqHeaders['Proxy-Authorization'] = auth;
  const transport = proxyUrl.protocol === 'https:' ? https : http;
  return await new Promise((resolveResp, rejectResp) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    const onAbort = () => finishReject(abortReason(signal!));
    const onTimeout = () => finishReject(new Error(`Proxied HTTP request timed out after ${timeoutMs}ms`));
    const finishResolve = (value: Response) => { if (settled) return; settled = true; signal?.removeEventListener('abort', onAbort); resolveResp(value); };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      req?.destroy();
      rejectResp(err);
    };
    req = transport.request({
      host: unbracket(proxyUrl.hostname), port: proxyPort, method, path: targetUrl.href, headers: reqHeaders, agent: false,
      ...(proxyUrl.protocol === 'https:' && tlsCa ? { ca: tlsCa } : {}),
    }, res => collectResponse(res, targetUrl, maxResponseBytes, finishResolve, finishReject));
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.setTimeout(timeoutMs, onTimeout);
    req.on('error', err => finishReject(err));
    if (body) req.write(body);
    req.end();
  });
}

function collectResponse(
  res: http.IncomingMessage,
  targetUrl: URL,
  maxResponseBytes: number,
  finishResolve: (value: Response) => void,
  finishReject: (err: unknown) => void,
  onDone?: () => void,
) {
  const chunks: Buffer[] = [];
  let total = 0;
  let settled = false;
  res.on('data', (chunk: Buffer | string) => {
    if (settled) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxResponseBytes) {
      settled = true;
      finishReject(new Error(`Proxied response exceeded maxResponseBytes (${maxResponseBytes} bytes)`));
      return;
    }
    chunks.push(buf);
  });
  res.on('error', err => finishReject(err));
  res.on('end', () => {
    if (settled) return;
    settled = true;
    onDone?.();
    finishResolve(buildWebResponse(targetUrl, res, Buffer.concat(chunks, total)));
  });
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export function createProxyFetch(options: ProxyFetchOptions = {}): typeof fetch {
  const directFetch = options.directFetch ?? globalThis.fetch;
  const resolveProxy = options.resolveProxy ?? (async () => resolveEffectiveProxy({ mode: 'off', manualUrl: '' }));
  const maxResponseBytes = options.maxResponseBytes && options.maxResponseBytes > 0 ? options.maxResponseBytes : DEFAULT_MAX_RESPONSE_BYTES;
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_PROXY_TIMEOUT_MS;
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    let rawUrl: string;
    let method: string;
    let headers: Record<string, string>;
    let bodyInit: BodyInit | null | undefined;
    let signal: AbortSignal | undefined;
    let redirectMode: RequestRedirect;
    if (typeof Request !== 'undefined' && input instanceof Request) {
      rawUrl = input.url;
      method = (init?.method ?? input.method ?? 'GET').toUpperCase();
      headers = headersToRecord(init?.headers ?? input.headers);
      bodyInit = init?.body !== undefined ? init.body : input.body;
      signal = init?.signal ?? input.signal ?? undefined;
      redirectMode = init?.redirect ?? input.redirect ?? 'follow';
    } else {
      rawUrl = input instanceof URL ? input.href : String(input);
      method = (init?.method ?? 'GET').toUpperCase();
      headers = headersToRecord(init?.headers);
      bodyInit = init?.body;
      signal = init?.signal ?? undefined;
      redirectMode = init?.redirect ?? 'follow';
    }
    let currentUrl: URL;
    try { currentUrl = new URL(rawUrl); }
    catch { return directFetch(input, init); }
    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') return directFetch(input, init);
    const resolved = await resolveProxy();
    const noProxy = typeof options.envNoProxy === 'function' ? options.envNoProxy() : options.envNoProxy;
    const initialProxy = currentUrl.protocol === 'https:' ? resolved.httpsUrl : resolved.httpUrl;
    if (resolved.mode === 'off' || !initialProxy || shouldBypassProxy(currentUrl, resolved.exceptions, noProxy))
      return directFetch(input, init);
    const initialLoopback = isMandatoryLoopbackHost(unbracket(currentUrl.hostname));
    let currentMethod = method;
    let currentHeaders = { ...headers };
    let currentBody = await serializeBody(bodyInit, currentHeaders);
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (signal?.aborted) throw abortReason(signal);
      const hopProxy = currentUrl.protocol === 'https:' ? resolved.httpsUrl : resolved.httpUrl;
      let response: Response;
      if (!hopProxy || shouldBypassProxy(currentUrl, resolved.exceptions, noProxy)) {
        response = await directFetch(currentUrl.href, {
          method: currentMethod, headers: currentHeaders, redirect: 'manual',
          ...(signal ? { signal } : {}),
          ...(currentBody ? { body: new Uint8Array(currentBody) } : {}),
        });
      } else {
        response = await sendProxied({
          targetUrl: currentUrl, proxyUrl: new URL(hopProxy), method: currentMethod, headers: currentHeaders,
          body: currentBody, signal, tlsCa: options.tlsCa, maxResponseBytes, timeoutMs,
        });
      }
      if (!isRedirect(response.status)) return response;
      if (redirectMode === 'manual') return response;
      if (redirectMode === 'error') throw new TypeError('Failed to fetch: unexpected redirect');
      const location = response.headers.get('location');
      if (!location) return response;
      if (hop >= MAX_REDIRECT_HOPS) throw new Error(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:')
        throw new TypeError(`Unsupported redirect protocol: ${nextUrl.protocol}`);
      if (!initialLoopback && isMandatoryLoopbackHost(unbracket(nextUrl.hostname)))
        throw new TypeError(`Blocked redirect to loopback host: ${nextUrl.hostname}`);
      if (nextUrl.origin !== currentUrl.origin) {
        deleteHeader(currentHeaders, 'authorization');
        deleteHeader(currentHeaders, 'cookie');
        deleteHeader(currentHeaders, 'proxy-authorization');
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = null;
        deleteHeader(currentHeaders, 'content-length');
        deleteHeader(currentHeaders, 'content-type');
      }
      deleteHeader(currentHeaders, 'host');
      currentUrl = nextUrl;
    }
    throw new Error(`Too many redirects (exceeded ${MAX_REDIRECT_HOPS} hops)`);
  };
}

export function bindOutboundProxy(manager: ProxyManager | null): void {
  activeProxy = manager;
}

/** Use the proxy transport only when the bound manager is not off and the caller did not inject a mock. */
export function resolveOutboundFetch(fetchImpl: typeof fetch = globalThis.fetch): typeof fetch {
  if (fetchImpl === globalThis.fetch && activeProxy && activeProxy.config().mode !== 'off') return activeProxy.outbound;
  return fetchImpl;
}

export class ProxyManager {
  readonly outbound: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;
  private readonly store: ProxyStore;
  constructor(store: ProxyStore, options: { env?: NodeJS.ProcessEnv } = {}) {
    this.store = store;
    this.env = options.env ?? process.env;
    this.outbound = createProxyFetch({
      resolveProxy: () => this.effective(),
      envNoProxy: () => this.env.NO_PROXY ?? this.env.no_proxy ?? '',
    });
    bindOutboundProxy(this);
  }
  config(): ProxyConfig {
    const raw = this.store.preference(PREF_KEY);
    const record = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const mode = isProxyMode(record.mode) ? record.mode : 'off';
    const manualUrl = typeof record.manualUrl === 'string' ? record.manualUrl : '';
    return { mode, manualUrl };
  }
  async setConfig(input: { mode?: unknown; manualUrl?: unknown }): Promise<ProxyStatus> {
    if (!isProxyMode(input.mode)) throw new Error('代理模式无效');
    const current = this.config();
    let manualUrl = current.manualUrl;
    if (input.mode === 'manual') {
      const raw = input.manualUrl !== undefined ? input.manualUrl : manualUrl;
      manualUrl = normalizeManualProxyUrl(raw);
    } else if (input.manualUrl !== undefined) {
      if (typeof input.manualUrl !== 'string') throw new Error('代理地址必须是字符串');
      const trimmed = input.manualUrl.trim();
      if (!trimmed) manualUrl = '';
      else {
        try { manualUrl = normalizeManualProxyUrl(trimmed); }
        catch { manualUrl = current.manualUrl; }
      }
    }
    this.store.setPreference(PREF_KEY, { mode: input.mode, manualUrl });
    clearSystemProxyCache();
    return this.status();
  }
  async effective(options?: SystemProxyReadOptions): Promise<EffectiveProxy> {
    return resolveEffectiveProxy(this.config(), { ...options, env: options?.env ?? this.env });
  }
  async status(options?: SystemProxyReadOptions): Promise<ProxyStatus> {
    const resolved = await this.effective(options);
    return {
      mode: resolved.mode,
      manualUrl: redactProxyUrl(resolved.manualUrl) ?? '',
      status: resolved.status,
      effectiveUrl: redactProxyUrl(resolved.effectiveUrl),
      message: STATUS_MESSAGE[resolved.status],
      diagnostics: {
        httpUrl: redactProxyUrl(resolved.httpUrl),
        httpsUrl: redactProxyUrl(resolved.httpsUrl),
        socksUrl: redactProxyUrl(resolved.socksUrl),
        pacUrl: resolved.pacUrl,
        exceptions: resolved.exceptions,
      },
    };
  }
}
