import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { Failure } from '../../contracts.ts';

export interface CodexIdentity {
  access_token: string;
  account_id?: string;
  id_token?: string;
}
// The CLI itself initializes SQLite and logs even in read-only sandbox mode.
// Confine all CLI-owned state to a disposable home. Never lend it a refresh token.

function codexInvocation(): { executable: string; prefix: string[] } {
  if (process.platform !== 'win32') return { executable: 'codex', prefix: [] };
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const exe = join(dir, 'codex.exe');
    if (existsSync(exe)) return { executable: exe, prefix: [] };
    // Invoke the npm shim's JS entry directly with argv; no cmd.exe or shell interpolation.
    const cli = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (existsSync(join(dir, 'codex.cmd')) && existsSync(cli)) return { executable: process.execPath, prefix: [cli] };
  }
  throw new Failure('unavailable', '未找到 Codex 可执行程序');
}

export async function appServerQuota(identity: CodexIdentity | null, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const home = await mkdtemp(join(tmpdir(), 'omnibox-codex-'));
  try {
    if (identity)
      await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { ...identity, refresh_token: '' } }), { mode: 0o600, flag: 'wx' });
    const env: NodeJS.ProcessEnv = { CODEX_HOME: home, CODEX_SQLITE_HOME: home, CODEX_LOG_DIR: home };
    for (const key of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'])
      if (process.env[key])
        env[key] = process.env[key];
    const { executable, prefix } = codexInvocation();
    signal?.throwIfAborted();
    const grouped = process.platform !== 'win32';
    const proc = spawn(executable, [...prefix, '-s', 'read-only', '-a', 'never', '-c', 'cli_auth_credentials_store="file"', 'app-server', '--stdio'], {
      cwd: home, env,
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      detached: grouped,
    });
    const exited = new Promise<void>(resolve => proc.once('exit', () => resolve()));
    const lines = createInterface({ input: proc.stdout });
    const MAX_STDOUT = 4 * 1024 * 1024;
    let stdoutBytes = 0;
    proc.stdout.on('data', (chunk: Buffer | string) => {
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > MAX_STDOUT) {
        try { proc.stdout.destroy(); } catch { /* ignore */ }
      }
    });
    const terminate = (signalName: NodeJS.Signals = 'SIGTERM') => {
      if (!proc.pid) return;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => { try { proc.kill(); } catch { /* ignore */ } });
        return;
      }
      try {
        if (grouped) process.kill(-proc.pid, signalName);
        else proc.kill(signalName);
      } catch {
        try { proc.kill(signalName); } catch { /* ignore */ }
      }
    };
    let timer: NodeJS.Timeout | undefined;
    let cancel: (() => void) | undefined;
    try {
      return await new Promise<Record<string, any>>((resolve, reject) => {
        const fail = () => reject(new Failure('unavailable', '只读配额服务不可用'));
        timer = setTimeout(fail, 8000);
        cancel = () => reject(signal!.reason);
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) { cancel(); return; }
        proc.once('exit', () => { clearTimeout(timer); fail(); });
        proc.on('error', fail);
        proc.stdin.on('error', fail);
        proc.stdout.on('error', fail);
        const send = (body: unknown) => proc.stdin.write(JSON.stringify(body) + '\n');
        send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'omnibox', version: '0.1.0' } } });
        lines.on('line', line => {
          if (stdoutBytes > MAX_STDOUT) return fail();
          let r;
          try {
            r = JSON.parse(line);
          } catch {
            return;
          }
          if (r.error && [1, 2].includes(r.id))
            return fail();
          if (r.id === 1 && r.result) {
            send({ method: 'initialized', params: {} });
            send({ id: 2, method: 'account/rateLimits/read', params: {} });
          }
          if (r.id === 2 && r.result)
            resolve(r.result);
        });
      });
    } finally {
      clearTimeout(timer);
      if (cancel) signal?.removeEventListener('abort', cancel);
      lines.close();
      try { proc.stdin.destroy(); } catch { /* ignore */ }
      try { proc.stdout.destroy(); } catch { /* ignore */ }
      terminate('SIGTERM');
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const done = await Promise.race([exited.then(() => true), new Promise<false>(resolve => { timeout = setTimeout(() => resolve(false), 1500); })]);
      clearTimeout(timeout);
      if (!done) {
        terminate('SIGKILL');
        let hard: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([exited, new Promise<void>(resolve => { hard = setTimeout(resolve, 1000); })]);
        clearTimeout(hard);
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
