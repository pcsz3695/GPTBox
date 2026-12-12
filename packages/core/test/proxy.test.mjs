import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { LOOPBACK_API_PATHS as P } from '../../shared/src/index.ts';
import { LoopbackServer, StorageEngine } from '../src/index.ts';
import { vendorJSON } from '../src/adapters/http.ts';
import {
  clearSystemProxyCache, createProxyFetch, normalizeManualProxyUrl, parseEnvProxySnapshot,
  parseScutilProxyOutput, parseWindowsInternetSettingsOutput, ProxyManager, readSystemProxySnapshot,
  redactProxyUrl, resolveEffectiveProxy, shouldBypassProxy,
} from '../src/proxy.ts';

const SCUTIL = `
<dictionary> {
  HTTPEnable : 1
  HTTPProxy : 127.0.0.1
  HTTPPort : 7890
  HTTPSEnable : 1
  HTTPSProxy : 127.0.0.1
  HTTPSPort : 7890
  SOCKSEnable : 1
  SOCKSProxy : 127.0.0.1
  SOCKSPort : 1080
  ProxyAutoConfigEnable : 1
  ProxyAutoConfigURLString : http://proxy.example/wpad.dat
  ExceptionsList : <array> {
    0 : *.local
    1 : 10.0.0.0/8
  }
  Scoped : <dictionary> {
    HTTPEnable : 1
    HTTPProxy : 10.1.1.1
    HTTPPort : 1
  }
}
`;

function listen(server) {
  server.listen(0, '127.0.0.1');
  return once(server, 'listening').then(() => server.address().port);
}

describe('proxy transport', { concurrency: 1 }, () => {
  test('parses scutil, Windows settings and environment proxies', () => {
    const mac = parseScutilProxyOutput(SCUTIL);
    assert.equal(mac.httpUrl, 'http://127.0.0.1:7890');
    assert.equal(mac.httpsUrl, 'http://127.0.0.1:7890');
    assert.equal(mac.socksUrl, 'socks5://127.0.0.1:1080');
    assert.equal(mac.pacUrl, 'http://proxy.example/wpad.dat');
    assert.deepEqual(mac.exceptions, ['*.local', '10.0.0.0/8']);
    const win = parseWindowsInternetSettingsOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8888;https=127.0.0.1:8889;socks=127.0.0.1:1080
    ProxyOverride    REG_SZ    <local>;*.example.com
    AutoConfigURL    REG_SZ    http://proxy.example/pac
`);
    assert.equal(win.httpUrl, 'http://127.0.0.1:8888');
    assert.equal(win.httpsUrl, 'http://127.0.0.1:8889');
    assert.equal(win.socksUrl, 'socks5://127.0.0.1:1080');
    assert.deepEqual(win.exceptions, ['<local>', '*.example.com']);
    const env = parseEnvProxySnapshot({ HTTPS_PROXY: 'http://user:secret@10.0.0.9:9000', NO_PROXY: 'localhost,.internal' });
    assert.equal(env.httpsUrl, 'http://user:secret@10.0.0.9:9000');
    assert.deepEqual(env.exceptions, ['localhost', '.internal']);
  });

  test('rejects illegal proxy URLs, redacts secrets, and bypasses loopback, CIDR and wildcards', () => {
    assert.equal(normalizeManualProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
    assert.throws(() => normalizeManualProxyUrl('socks5://127.0.0.1:1080'), /不支持/);
    assert.throws(() => normalizeManualProxyUrl('file:///tmp/proxy'), /不支持/);
    assert.equal(redactProxyUrl('http://user:secret@127.0.0.1:7890'), 'http://user:[REDACTED]@127.0.0.1:7890');
    assert.equal(shouldBypassProxy('http://127.0.0.1:9/x', [], ''), true);
    assert.equal(shouldBypassProxy('http://localhost/x', [], ''), true);
    assert.equal(shouldBypassProxy('http://[::1]/x', [], ''), true);
    assert.equal(shouldBypassProxy('http://10.1.2.3/x', ['10.0.0.0/8'], ''), true);
    assert.equal(shouldBypassProxy('http://11.0.0.1/x', ['10.0.0.0/8'], ''), false);
    assert.equal(shouldBypassProxy('https://a.example.com/x', ['*.example.com'], ''), true);
    assert.equal(shouldBypassProxy('https://example.com/x', ['*.example.com'], ''), false);
    assert.equal(shouldBypassProxy('http://printer/x', ['<local>'], ''), true);
    assert.equal(shouldBypassProxy('https://api.vendor.test/x', [], 'vendor.test'), true);
  });

  test('diagnoses PAC, SOCKS, empty system proxy and invalid manual URLs', async () => {
    clearSystemProxyCache();
    const wrapped = (body) => `<dictionary> {\n${body}\n}\n`;
    const pac = await resolveEffectiveProxy({ mode: 'system', manualUrl: '' }, {
      execScutil: async () => wrapped('ProxyAutoConfigEnable : 1\nProxyAutoConfigURLString : http://proxy.example/wpad.dat'),
      env: {},
    });
    assert.equal(pac.status, 'system_pac_unsupported');
    const socks = await resolveEffectiveProxy({ mode: 'system', manualUrl: '' }, {
      execScutil: async () => wrapped('SOCKSEnable : 1\nSOCKSProxy : 127.0.0.1\nSOCKSPort : 1080'),
      env: {},
    });
    assert.equal(socks.status, 'system_socks_unsupported');
    const empty = await resolveEffectiveProxy({ mode: 'system', manualUrl: '' }, { execScutil: async () => '<dictionary> {\n}\n', env: {} });
    assert.equal(empty.status, 'unconfigured');
    const fromEnv = await resolveEffectiveProxy({ mode: 'system', manualUrl: '' }, {
      execScutil: async () => '<dictionary> {\n}\n',
      env: { HTTPS_PROXY: 'http://10.9.9.9:8123' },
    });
    assert.equal(fromEnv.status, 'active');
    assert.equal(fromEnv.httpsUrl, 'http://10.9.9.9:8123');
    const invalid = await resolveEffectiveProxy({ mode: 'manual', manualUrl: 'socks5://127.0.0.1:1080' });
    assert.equal(invalid.status, 'invalid_manual_url');
  });

  test('caches system proxy reads for five seconds', async () => {
    clearSystemProxyCache();
    let calls = 0;
    const loader = async () => {
      calls += 1;
      return parseEnvProxySnapshot({ HTTPS_PROXY: 'http://10.2.2.2:1' });
    };
    await readSystemProxySnapshot({ loader, now: 1_000 });
    await readSystemProxySnapshot({ loader, now: 2_000 });
    assert.equal(calls, 1);
    await readSystemProxySnapshot({ loader, now: 7_000 });
    assert.equal(calls, 2);
    clearSystemProxyCache();
  });

  test('forwards HTTP with basic auth, follows at most five redirects, bypasses loopback and aborts', async () => {
    let proxied = 0;
    let hops = 0;
    const proxy = createHttp((req, res) => {
      proxied += 1;
      const url = new URL(req.url);
      if (url.pathname === '/v1')
        assert.equal(req.headers['proxy-authorization'], `Basic ${Buffer.from('user:secret').toString('base64')}`);
      if (url.pathname === '/bounce') {
        hops += 1;
        res.writeHead(302, { Location: hops > 6 ? 'http://example.test/done' : 'http://example.test/bounce' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: url.pathname }));
    });
    const direct = createHttp((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ direct: true }));
    });
    const proxyPort = await listen(proxy);
    const directPort = await listen(direct);
    const store = new StorageEngine(':memory:');
    const manager = new ProxyManager(store, { env: {} });
    try {
      await manager.setConfig({ mode: 'manual', manualUrl: `http://user:secret@127.0.0.1:${proxyPort}` });
      const status = await manager.status();
      assert.equal(status.status, 'active');
      assert.match(status.effectiveUrl, /user:\[REDACTED\]@127\.0\.0\.1/);
      assert.equal(store.preference('proxy').mode, 'manual');
      const body = await vendorJSON('http://example.test/v1', { method: 'GET' }, 'proxy-test');
      assert.equal(body.ok, true);
      assert.equal(proxied, 1);
      const local = await vendorJSON(`http://127.0.0.1:${directPort}/local`, { method: 'GET' }, 'proxy-test');
      assert.equal(local.direct, true);
      assert.equal(proxied, 1);
      const followed = createProxyFetch({
        envNoProxy: '',
        resolveProxy: async () => ({
          mode: 'manual', manualUrl: `http://127.0.0.1:${proxyPort}`, effectiveUrl: `http://127.0.0.1:${proxyPort}`,
          httpUrl: `http://127.0.0.1:${proxyPort}`, httpsUrl: `http://127.0.0.1:${proxyPort}`, exceptions: [], status: 'active', socksUrl: null, pacUrl: null,
        }),
      });
      await assert.rejects(followed('http://example.test/bounce'), /Too many redirects/);
      const stall = createHttp(() => {});
      const stallPort = await listen(stall);
      const hanging = createProxyFetch({
        timeoutMs: 5000,
        envNoProxy: '',
        resolveProxy: async () => ({
          mode: 'manual', manualUrl: `http://127.0.0.1:${stallPort}`, effectiveUrl: `http://127.0.0.1:${stallPort}`,
          httpUrl: `http://127.0.0.1:${stallPort}`, httpsUrl: `http://127.0.0.1:${stallPort}`, exceptions: [], status: 'active', socksUrl: null, pacUrl: null,
        }),
      });
      const controller = new AbortController();
      const pending = hanging('http://example.test/slow', { signal: controller.signal });
      controller.abort();
      await assert.rejects(pending);
      stall.close();
    } finally {
      await manager.setConfig({ mode: 'off', manualUrl: `http://127.0.0.1:${proxyPort}` }).catch(() => {});
      proxy.close();
      direct.close();
      store.close();
      clearSystemProxyCache();
    }
  });

  test('opens an HTTPS CONNECT tunnel', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'omnibox-proxy-'));
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert, '-days', '1', '-nodes', '-subj', '/CN=proxy-test.local', '-addext', 'subjectAltName=DNS:proxy-test.local'], { encoding: 'utf8' });
    if (generated.status !== 0) {
      await rm(dir, { recursive: true, force: true });
      return;
    }
    const ca = await readFile(cert);
    const secure = createHttps({ key: await readFile(key), cert: ca }, (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ via: 'tunnel', path: req.url }));
    });
    const securePort = await listen(secure);
    let connectHost = '';
    const proxy = createHttp();
    proxy.on('connect', (req, socket) => {
      connectHost = req.url;
      assert.equal(req.headers['proxy-authorization'], `Basic ${Buffer.from('user:secret').toString('base64')}`);
      const upstreamSocket = net.connect(securePort, '127.0.0.1', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        socket.pipe(upstreamSocket);
        upstreamSocket.pipe(socket);
      });
      upstreamSocket.on('error', () => socket.destroy());
    });
    const proxyPort = await listen(proxy);
    const fetchImpl = createProxyFetch({
      tlsCa: ca,
      envNoProxy: '',
      timeoutMs: 4000,
      resolveProxy: async () => ({
        mode: 'manual', manualUrl: `http://user:secret@127.0.0.1:${proxyPort}`, effectiveUrl: `http://user:secret@127.0.0.1:${proxyPort}`,
        httpUrl: `http://user:secret@127.0.0.1:${proxyPort}`, httpsUrl: `http://user:secret@127.0.0.1:${proxyPort}`, exceptions: [], status: 'active', socksUrl: null, pacUrl: null,
      }),
    });
    try {
      const response = await fetchImpl(`https://proxy-test.local:${securePort}/hello`);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).via, 'tunnel');
      assert.equal(connectHost, `proxy-test.local:${securePort}`);
    } finally {
      proxy.close();
      secure.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('serves proxy settings on the loopback API', async () => {
    const store = new StorageEngine(':memory:');
    const server = new LoopbackServer(store);
    const { port, token } = await server.start();
    const call = (path, method = 'GET', data) => fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { 'x-omnibox-access': token, 'content-type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data),
    });
    try {
      const initial = await (await call(P.PROXY)).json();
      assert.equal(initial.mode, 'off');
      assert.equal(initial.status, 'off');
      assert.equal((await call(P.PROXY, 'POST', { mode: 'manual', manualUrl: 'socks5://127.0.0.1:1080' })).status, 400);
      assert.equal((await (await call(P.PROXY)).json()).mode, 'off');
      const saved = await (await call(P.PROXY, 'POST', { mode: 'manual', manualUrl: 'http://user:pw@127.0.0.1:7890' })).json();
      assert.equal(saved.status, 'active');
      assert.equal(saved.manualUrl, 'http://user:[REDACTED]@127.0.0.1:7890');
      assert.equal((await call(P.PROXY, 'POST', { mode: 'off' })).status, 200);
    } finally {
      await server.close();
      store.close();
    }
  });
});
