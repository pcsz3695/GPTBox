const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export function isLoopbackHost(host: string): boolean {
  const cleaned = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return cleaned === '127.0.0.1' || cleaned === '::1' || cleaned === 'localhost';
}

/** Reject any CDP or HTTP debugger URL that is not loopback, or that carries credentials. */
export function assertLoopback(raw: string, protocols: string[] = ['ws:', 'wss:', 'http:', 'https:']): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('CDP 地址无法解析');
  }
  if (!protocols.includes(url.protocol)) throw new Error('CDP 协议不被允许');
  if (url.username || url.password) throw new Error('CDP 地址不得携带用户名或密码');
  if (!isLoopbackHost(url.hostname) && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('CDP 仅允许 127.0.0.1 或 ::1');
  }
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url;
}

export function assertLoopbackListenName(name: string, port: number): void {
  const expected = [`127.0.0.1:${port}`, `[::1]:${port}`, `::1:${port}`];
  if (!expected.includes(name.trim())) throw new Error('调试端口监听了非回环地址');
}
