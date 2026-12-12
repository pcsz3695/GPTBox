import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, open, readFile, readdir, realpath } from 'node:fs/promises';
import { basename, join, posix, relative, win32 } from 'node:path';
import { assertLoopback, assertLoopbackListenName, isLoopbackHost } from './loopback.ts';
import { windowsPowerShell } from '../../shared/src/system-tools.ts';
import { HOSTS, LEGACY_PATCH_RE, type ElectronHostId, type HostProfile } from './hosts.ts';

const exec = promisify(execFile);

// Only successful, stable inspections are retained. Hashing file identities rather than
// contents keeps polling cheap while replacements, edits and newly unpacked files invalidate.
const inspectionCache = new Map<string, BundleInspection>();
const signatureCache = new Map<string, true>();
const ioIds = new WeakMap<Function, number>();
let nextIoId = 1;
function ioIdentity(fn: Function | undefined): number {
  if (!fn) return 0;
  let id = ioIds.get(fn);
  if (!id) { id = nextIoId++; ioIds.set(fn, id); }
  return id;
}
function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > 32) cache.delete(cache.keys().next().value!);
}

async function bundleIdentity(profile: HostProfile, appPath: string, io: DiscoveryIo, signature = false): Promise<string | undefined> {
  io.signal?.throwIfAborted();
  const platform = io.platform ?? process.platform;
  const hash = createHash('sha256');
  hash.update(JSON.stringify([profile.id, profile.bundleId, profile.teamId, profile.i18n, platform,
    ioIdentity(signature ? io.exec : io.inspectBundle)]));
  try {
    const bundle = await realpath(appPath);
    const stamp = async (file: string, recursive = false): Promise<void> => {
      io.signal?.throwIfAborted();
      let info;
      try { info = await lstat(file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        hash.update(JSON.stringify([file, 'absent'])); return;
      }
      // `bundle` is canonical and recursion only enters real directories, so a
      // regular child already has its real path. Resolve only symbolic links.
      const resolved = info.isSymbolicLink() ? await realpath(file) : file;
      const target = info.isSymbolicLink() ? await lstat(resolved) : info;
      hash.update(JSON.stringify([resolved, target.dev, target.ino, target.mtimeMs, target.size, target.ctimeMs, target.mode]));
      if (info.isSymbolicLink()) hash.update(JSON.stringify([file, info.dev, info.ino, info.mtimeMs, info.size, info.ctimeMs]));
      // Never follow an unpacked symlink; its identity is sufficient to invalidate a
      // previous safe result and the inspector will reject it independently.
      if (recursive && info.isDirectory() && !info.isSymbolicLink()) {
        for (const name of (await readdir(file)).sort()) await stamp(join(file, name), true);
      }
    };
    // Static codesign validation seals more than the Electron ASAR: frameworks,
    // executables and other resources may all affect validity. Traverse metadata
    // once for that cache, without reading contents or following directory links.
    await stamp(bundle, signature);
    if (signature) return hash.digest('hex');
    const asar = profile.asarPath(bundle, platform);
    await stamp(asar);
    await stamp(asar + '.unpacked', true);
    if (profile.id === 'cursor-grok') {
      const expanded = join(bundle, ...(platform === 'win32' ? ['resources', 'app'] : ['Contents', 'Resources', 'app']));
      await stamp(join(expanded, 'package.json'));
      await stamp(join(expanded, 'out'), true);
    }
    await stamp(join(bundle, 'Contents', 'Info.plist'));
    return hash.digest('hex');
  } catch {
    io.signal?.throwIfAborted();
    // Missing/inaccessible identities must never turn a failed inspection into a hit.
    return undefined;
  }
}

export interface DevToolsPortFile {
  port: number;
  browserPath?: string;
}

export interface Endpoint {
  host: ElectronHostId;
  port: number;
  pid: number;
  browserURL: string;
  appVersion: string;
  legacyPatch: boolean;
  inspectionIncomplete?: boolean;
  appPath: string;
  profile: string;
}

export interface BundleInspection {
  inspectionIncomplete?: boolean;
  version: string;
  legacyPatch: boolean;
}

export interface DiscoveryIo {
  signal?: AbortSignal;
  readFile?(path: string): Promise<string>;
  exec?(file: string, args: string[], timeout?: number): Promise<{ stdout: string; stderr?: string }>;
  fetch?(url: string, init?: RequestInit): Promise<Response>;
  inspectBundle?(appPath: string): Promise<BundleInspection>;
  platform?: NodeJS.Platform;
}

export function parseDevToolsActivePort(contents: string): DevToolsPortFile | undefined {
  const lines = contents.split(/\r?\n/).map(line => line.trim());
  const port = Number(lines[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const browserPath = lines[1] && lines[1].startsWith('/') ? lines[1] : undefined;
  return { port, browserPath };
}

/** Parse `lsof -Fn` listener records; any non-loopback name is a hard failure. */
export function parseListeners(stdout: string, port: number): { pid: number; names: string[] }[] {
  const results: { pid: number; names: string[] }[] = [];
  let current: { pid: number; names: string[] } | undefined;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      current = { pid: Number(line.slice(1)), names: [] };
      if (Number.isInteger(current.pid) && current.pid > 0) results.push(current);
    }
    if (line.startsWith('n') && current) current.names.push(line.slice(1));
  }
  for (const owner of results) {
    for (const name of owner.names) assertLoopbackListenName(name, port);
  }
  return results.filter(owner => owner.names.length > 0);
}

export function executablePathFor(profile: HostProfile, appPath: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') return win32.join(appPath, win32.basename(appPath) + '.exe');
  return join(appPath, 'Contents', 'MacOS', basename(appPath, '.app'));
}

export function parseCodesignTeamId(stderrOrStdout: string): string | undefined {
  const match = stderrOrStdout.match(/TeamIdentifier\s*=\s*([A-Z0-9]+)/);
  return match?.[1];
}

async function inspectExpandedCursor(appPath: string, io: DiscoveryIo): Promise<BundleInspection> {
  let version = '', legacyPatch = false, inspectionIncomplete = false, scripts = 0;
  try {
    const bundle = await realpath(appPath);
    const root = join(bundle, ...((io.platform ?? process.platform) === 'win32' ? ['resources', 'app'] : ['Contents', 'Resources', 'app']));
    if (await realpath(root) !== root) throw new Error('expanded bundle path');
    const manifest = join(root, 'package.json');
    if (!(await lstat(manifest)).isFile()) throw new Error('expanded manifest');
    version = String(JSON.parse(await readFile(manifest, 'utf8')).version ?? '');
    async function walk(dir: string): Promise<void> {
      if (legacyPatch) return;
      io.signal?.throwIfAborted();
      if (await realpath(dir) !== dir) throw new Error('expanded script directory');
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (legacyPatch) break;
        const file = join(dir, entry.name);
        if (entry.isSymbolicLink()) { inspectionIncomplete = true; continue; }
        if (entry.isDirectory()) { await walk(file); continue; }
        if (!entry.isFile() || !/\.[cm]?js$/i.test(entry.name)) continue;
        if (await realpath(file) !== file) throw new Error('expanded script path');
        const fd = await open(file, 'r');
        try {
          scripts++;
          const buffer = Buffer.alloc(65536);
          let tail = '';
          for (;;) {
            io.signal?.throwIfAborted();
            const { bytesRead } = await fd.read(buffer, 0, buffer.length, null);
            if (!bytesRead) break;
            const text = tail + buffer.subarray(0, bytesRead).toString('latin1');
            if (LEGACY_PATCH_RE.test(text)) { legacyPatch = true; break; }
            tail = text.slice(-128);
          }
        } finally { await fd.close(); }
      }
    }
    await walk(join(root, 'out'));
  } catch { io.signal?.throwIfAborted(); inspectionIncomplete = true; }
  return { version, legacyPatch, inspectionIncomplete: inspectionIncomplete || !scripts };
}

export async function inspectBundle(
  profile: HostProfile,
  appPath: string,
  io: DiscoveryIo = {},
): Promise<BundleInspection> {
  const key = await bundleIdentity(profile, appPath, io);
  if (key) {
    const cached = inspectionCache.get(key);
    if (cached) return { ...cached };
  }
  const result = await inspectBundleUncached(profile, appPath, io);
  if (key && !result.inspectionIncomplete) {
    if (key === await bundleIdentity(profile, appPath, io)) remember(inspectionCache, key, { ...result });
    else return { ...result, inspectionIncomplete: true };
  }
  return result;
}

async function inspectBundleUncached(
  profile: HostProfile,
  appPath: string,
  io: DiscoveryIo,
): Promise<BundleInspection> {
  io.signal?.throwIfAborted();
  if (io.inspectBundle) return io.inspectBundle(appPath);
  const asar = profile.asarPath(appPath, io.platform ?? process.platform);
  if (profile.id === 'cursor-grok') {
    try { await lstat(asar); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return inspectExpandedCursor(appPath, io);
      throw error;
    }
  }
  let version = '';
  let legacyPatch = false;
  let inspectionIncomplete = false;
  try {
    const fd = await open(asar, 'r');
    try {
      const { size } = await fd.stat();
      const readAt = async (start: number, length: number) => {
        io.signal?.throwIfAborted();
        if (!Number.isSafeInteger(start) || start < 0 || start + length > size) throw new Error('asar range');
        const buf = Buffer.alloc(length);
        for (let i = 0; i < length;) {
          io.signal?.throwIfAborted();
          const { bytesRead } = await fd.read(buf, i, length - i, start + i);
          if (!bytesRead) throw new Error('asar short read');
          i += bytesRead;
        }
        return buf;
      };
      const header = await readAt(0, 16);
      const packed = header.readUInt32LE(4), jsonSize = header.readUInt32LE(12);
      if (header.readUInt32LE(0) !== 4 || jsonSize > 16 * 1024 * 1024 || jsonSize + 8 > packed || 8 + packed > size)
        throw new Error('asar header');
      const root = JSON.parse((await readAt(16, jsonSize)).toString('utf8'));
      const base = 8 + packed;
      const pkg = root.files['package.json'];
      if (pkg && !pkg.unpacked && pkg.size < 1024 * 1024)
        version = String(JSON.parse((await readAt(base + Number(pkg.offset), pkg.size)).toString()).version ?? '');
      if (profile.i18n) {
        type Entry = { files?: Record<string, Entry>; size?: number; offset?: string; unpacked?: boolean; link?: string };
        const scripts: { name: string; entry: Entry }[] = [];
        function visit(files: Record<string, Entry>, prefix = '') {
          for (const [name, entry] of Object.entries(files)) {
            if (!name || name === '.' || name === '..' || /[\\/:]/.test(name)) throw new Error('asar path');
            const path = prefix ? prefix + '/' + name : name;
            if (entry.files) visit(entry.files, path);
            else if (/\.[cm]?js$/i.test(name) && (entry.size !== 0 || entry.link)) scripts.push({ name: path, entry });
          }
        }
        visit(root.files);
        if (!scripts.length) inspectionIncomplete = true;
        const bundleRoot = await realpath(appPath);
        const unpackedRoot = join(bundleRoot, relative(appPath, asar) + '.unpacked');
        const renderer = (name: string) => Number(/(?:^|\/)workbench\.desktop\.main\.js$/i.test(name));
        scripts.sort((a, b) => renderer(b.name) - renderer(a.name));
        for (const { name, entry } of scripts) {
          io.signal?.throwIfAborted();
          if (legacyPatch) break;
          const length = Number(entry.size), offset = Number(entry.offset);
          if (entry.link || !Number.isSafeInteger(length) || length < 0) { inspectionIncomplete = true; continue; }
          let external;
          try {
            if (entry.unpacked) {
              const file = join(unpackedRoot, name);
              if (await realpath(file) !== file) throw new Error('asar unpacked path');
              external = await open(file, 'r');
              if ((await external.stat()).size !== length) throw new Error('asar unpacked size');
            } else if (!Number.isSafeInteger(offset) || offset < 0 || base + offset + length > size) throw new Error('asar range');
            let tail = '';
            for (let pos = 0; pos < length && !legacyPatch; pos += 65536) {
              io.signal?.throwIfAborted();
              const count = Math.min(65536, length - pos);
              const chunk = external ? Buffer.alloc(count) : await readAt(base + offset + pos, count);
              if (external && (await external.read(chunk, 0, count, pos)).bytesRead !== count) throw new Error('asar short read');
              const text = tail + chunk.toString('latin1');
              legacyPatch = LEGACY_PATCH_RE.test(text);
              tail = text.slice(-128);
            }
          } catch { io.signal?.throwIfAborted(); inspectionIncomplete = true; }
          finally { await external?.close(); }
        }
      }
    } finally { await fd.close(); }
  } catch { io.signal?.throwIfAborted(); inspectionIncomplete = true; }
  if (!version) {
    try {
      const plist = await readFile(join(appPath, 'Contents', 'Info.plist'), 'utf8');
      const match = plist.match(/CFBundleShortVersionString[\s\S]*?<string>([^<]+)<\/string>/);
      if (match) version = match[1]!.trim();
    } catch { /* ignore */ }
  }
  return { version, legacyPatch, inspectionIncomplete };
}

function macRequirement(profile: HostProfile): string {
  // ChatGPT.app also ships with the Codex identifier; the bundle filename does
  // not determine its signing identity. Both variants must retain OpenAI's team.
  const identifier = profile.id === 'codex'
    ? '(identifier "com.openai.codex" or identifier "com.openai.chat")'
    : 'identifier "' + profile.bundleId + '"';
  return '=anchor apple generic and ' + identifier + ' and certificate leaf[subject.OU] = "' + profile.teamId + '"';
}

async function verifySignature(profile: HostProfile, appPath: string, io: DiscoveryIo): Promise<void> {
  const key = await bundleIdentity(profile, appPath, io, true);
  if (key && signatureCache.has(key)) return;
  await verifySignatureUncached(profile, appPath, io);
  if (key) {
    if (key !== await bundleIdentity(profile, appPath, io, true)) throw new Error('宿主文件在验签期间已变更');
    remember(signatureCache, key, true);
  }
}

async function verifySignatureUncached(profile: HostProfile, appPath: string, io: DiscoveryIo): Promise<void> {
  io.signal?.throwIfAborted();
  const platform = io.platform ?? process.platform;
  const run = io.exec ?? ((file, args, timeout = 4000) => exec(file, args, { timeout, encoding: 'utf8', signal: io.signal }));
  if (platform === 'darwin') {
    const { stdout, stderr } = await run('/usr/bin/codesign', ['-dv', '--verbose=4', appPath], 4000).catch(() => ({ stdout: '', stderr: '' }));
    const team = parseCodesignTeamId(`${stdout}\n${stderr}`);
    if (team !== profile.teamId) throw new Error(`${profile.displayName} 代码签名团队不匹配`);
    await run('/usr/bin/codesign', ['--verify', '--strict', '-R', macRequirement(profile), appPath], 8000);
  } else if (platform === 'win32') {
    const exe = executablePathFor(profile, appPath, platform).replaceAll("'", "''");
    const { stdout } = await run(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-Command',
      "$s=Get-AuthenticodeSignature -LiteralPath '" + exe + "'; if ($s.Status -eq 'Valid') { $s.SignerCertificate.GetNameInfo('SimpleName',$false) }"]);
    const publisher = profile.id === 'codex' ? /^OpenAI(?:,? (?:Inc\.?|LLC))?$/i :
      profile.id === 'cursor-grok' ? /^Anysphere,? Inc\.?$/i : /^Google LLC$/i;
    if (!publisher.test(stdout.trim()))
      throw new Error('宿主签名发布者不匹配');
  } else throw new Error('当前系统无法验证宿主签名');
}

function normalizeRoute(raw: string): string {
  let value = String(raw || '');
  try { value = decodeURIComponent(value); } catch { /* keep original */ }
  value = value.replace(/^#?!?/, '');
  if (!value) return '/';
  if (!value.startsWith('/')) value = '/' + value;
  value = value.replace(/\\/g, '/').replace(/\/+/g, '/');
  try { value = posix.normalize(value); } catch { /* keep collapsed slashes */ }
  if (value.length > 1 && value.endsWith('/')) value = value.slice(0, -1);
  return value;
}

function routeBlocked(path: string, blocked: RegExp): boolean {
  const normalized = normalizeRoute(path);
  if (blocked.test(normalized)) return true;
  return normalized.split('/').filter(Boolean).some(seg => blocked.test('/' + seg) || blocked.test(seg));
}

export function allowedTarget(
  target: { type: string; url: string },
  profile: HostProfile,
  fixtureOrigin?: string,
): boolean {
  if (target.type !== 'page') return false;
  let url: URL;
  try { url = new URL(target.url); } catch { return false; }
  if (url.username || url.password) return false;
  const blocked = new RegExp(profile.selectors.blockedPath, 'i');
  let pathname, fragment, initialRoute;
  try {
    pathname = decodeURIComponent(url.pathname); fragment = decodeURIComponent(url.hash.slice(1)).replace(/^!/, '');
    initialRoute = decodeURIComponent(url.searchParams.get('initialRoute') ?? '').replace(/^#?!?/, '');
  }
  catch { return false; }
  const haystack = [pathname, fragment, initialRoute, url.search, url.hash];
  if (haystack.some(path => path && routeBlocked(path, blocked))) return false;
  if (fixtureOrigin) return url.origin === fixtureOrigin && isLoopbackHost(url.hostname);
  const permitted = new RegExp(profile.selectors.allowedPath, 'i');
  const allowed = (path: string) => {
    if (!path) return true;
    const normalized = normalizeRoute(path);
    return permitted.test(normalized) || permitted.test(path);
  };
  if (!allowed(pathname) || !allowed(fragment) || !allowed(initialRoute)) return false;
  if (profile.id === 'antigravity') {
    return url.protocol === 'https:' && isLoopbackHost(url.hostname) && !!url.port;
  }
  if (profile.id === 'cursor-grok') {
    return url.protocol === 'vscode-file:' && url.hostname === 'vscode-app' && !url.port &&
      /\/(?:Contents\/Resources|resources)\/app\/out\/vs\/code\/electron-(?:sandbox|browser)\/workbench\/workbench(?:-dev)?[.]html$/i.test(pathname);
  }
  if (url.protocol === 'https:') {
    return ['chatgpt.com', 'chat.openai.com'].includes(url.hostname);
  }
  if (url.protocol === 'app:' && url.hostname === '-') {
    if (initialRoute && /avatar-overlay/i.test(initialRoute)) return false;
    return true;
  }
  return false;
}

export async function discover(
  profile: HostProfile,
  appPath: string,
  userProfile: string,
  io: DiscoveryIo = {},
): Promise<Endpoint | undefined> {
  io.signal?.throwIfAborted();
  const platform = io.platform ?? process.platform;
  if (!io.exec && !profile.appCandidates(platform).includes(appPath)) throw new Error('宿主路径不在官方安装目录');
  const read = io.readFile ?? ((p: string) => readFile(p, 'utf8'));
  const run = io.exec ?? ((file, args, timeout = 3000) => exec(file, args, { timeout, encoding: 'utf8', signal: io.signal }));
  const doFetch = io.fetch ?? fetch;

  let contents: string;
  try { contents = await read(join(userProfile, 'DevToolsActivePort')); }
  catch { return undefined; }
  const parsed = parseDevToolsActivePort(contents);
  if (!parsed) return undefined;
  const { port } = parsed;

  let ownerPid = 0;
  let address = '127.0.0.1';
  if (platform === 'win32') {
    const { stdout } = await run(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='SilentlyContinue'; $rows = @(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ address=$_.LocalAddress; pid=$_.OwningProcess; path=(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).Path } }); if (-not $rows.Count) { '[]' } else { $rows | ConvertTo-Json -Compress }`], 8000);
    let parsed: any;
    try { parsed = JSON.parse(stdout.trim() || '[]'); } catch { return undefined; }
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const expected = executablePathFor(profile, appPath, platform).toLowerCase();
    if (!rows.length) return undefined;
    if (rows.some(r => !['127.0.0.1','::1'].includes(r.address) || !Number.isInteger(r.pid) || r.pid < 1 ||
        r.pid !== rows[0].pid || r.path?.toLowerCase() !== expected)) throw new Error('调试端口归属未通过验证');
    ownerPid = rows[0].pid;
    if (!rows.some(r => r.address === address)) address = '[::1]';
  } else {
    let listeners: string;
    try {
      listeners = (await run('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpfn'], 3000)).stdout;
    } catch { return undefined; }
    const owners = parseListeners(listeners, port);
    if (owners.length < 1) return undefined;
    const expected = executablePathFor(profile, appPath, platform);
    const inspected: { pid: number; ppid: number; comm: string; names: string[] }[] = [];
    for (const o of owners) {
      let line: string;
      try {
        line = (await run('/bin/ps', ['-ww', '-p', String(o.pid), '-o', 'ppid=,comm='], 3000)).stdout.trim();
      } catch { return undefined; }
      const m = line.match(/^(\d+)\s+(.+)$/);
      if (m) inspected.push({ pid: o.pid, ppid: Number(m[1]), comm: m[2]!.trim(), names: o.names });
      else if (owners.length === 1 && line) inspected.push({ pid: o.pid, ppid: 0, comm: line, names: o.names });
      else return undefined;
    }
    const primaries = inspected.filter(p => p.comm === expected);
    if (primaries.length !== 1) return undefined;
    const primary = primaries[0]!;
    const bundlePrefix = appPath.endsWith('/') ? appPath : appPath + '/';
    if (inspected.some(p => p.pid !== primary.pid && p.ppid !== primary.pid && !p.comm.startsWith(bundlePrefix))) {
      return undefined;
    }
    if (!primary.names.includes('127.0.0.1:' + port)) address = '[::1]';
    ownerPid = primary.pid;
  }

  await verifySignature(profile, appPath, io);
  if (platform === 'darwin') {
    // `ps comm` and a valid on-disk app do not authenticate the running listener.
    // PID validation asks the kernel for that process's signed code; never cache it.
    await run('/usr/bin/codesign', ['--verify', '--strict', '-R', macRequirement(profile), String(ownerPid)], 4000);
  }
  const bundle = await inspectBundle(profile, appPath, io);

  let response: Response;
  try {
    const timeout = AbortSignal.timeout(2000);
    response = await doFetch(`http://${address}:${port}/json/version`, { signal: io.signal ? AbortSignal.any([io.signal, timeout]) : timeout, redirect: 'error' });
  } catch { return undefined; }
  if (!response.ok) return undefined;
  const version = await response.json() as { webSocketDebuggerUrl?: string };
  if (!version.webSocketDebuggerUrl) return undefined;
  const ws = assertLoopback(version.webSocketDebuggerUrl, ['ws:', 'wss:']);
  ws.hostname = address;
  if (parsed.browserPath && ws.pathname !== parsed.browserPath) throw new Error('调试端点已变更');
  if (Number(ws.port) !== port) throw new Error('调试 WebSocket 端口与 DevToolsActivePort 不一致');
  return {
    host: profile.id,
    port,
    pid: ownerPid,
    browserURL: ws.href,
    appVersion: bundle.version,
    legacyPatch: bundle.legacyPatch,
    inspectionIncomplete: bundle.inspectionIncomplete,
    appPath,
    profile: userProfile,
  };
}

export async function isHostRunning(profile: HostProfile, appPath: string, io: DiscoveryIo = {}): Promise<boolean> {
  io.signal?.throwIfAborted();
  const platform = io.platform ?? process.platform;
  const run = io.exec ?? ((file, args, timeout = 2000) => exec(file, args, { timeout, encoding: 'utf8', signal: io.signal }));
  const expected = executablePathFor(profile, appPath, platform);
  if (platform === 'win32') {
    try {
      const { stdout } = await run(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-Command',
        "Get-Process -Name '" + win32.basename(expected, '.exe').replaceAll("'", "''") + "' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path"]);
      return stdout.split(/\r?\n/).some(p => p.trim().toLowerCase() === expected.toLowerCase());
    } catch { return false; }
  }
  try {
    const { stdout } = await run('/bin/ps', ['-ax', '-ww', '-o', 'comm='], 2000);
    return stdout.split('\n').some(line => line.trim() === expected);
  } catch {
    return false;
  }
}

export function hostProfile(id: ElectronHostId): HostProfile {
  return HOSTS[id];
}
