import { readPowerActivity } from './power.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from './adapters/codex/index.ts';
import { CdpOrchestrator } from './cdp-orchestrator.ts';
import { StorageEngine } from './storage.ts';
import { LoopbackServer } from './server.ts';

const platformDir = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'dev.omnibox.desktop')
  : process.platform === 'win32' ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OmniBox') : join(homedir(), '.local', 'share', 'omnibox');
const store = new StorageEngine((process.env.GPTBOX_DATA_DIR ?? process.env.OMNIBOX_DATA_DIR) || platformDir);
const stdio = process.argv.includes('--bootstrap-stdio');
let server: LoopbackServer | undefined;
let closing: Promise<void> | undefined;
function shutdown() {
  return closing ??= (async () => {
    // A resumed pipe is an active handle even after SIGTERM closes the server.
    if (stdio) { process.stdin.pause(); process.stdin.destroy(); }
    try { await server?.close(); }
    finally { store.close(); }
  })();
}
function requestShutdown() {
  void shutdown().catch(() => {
    process.exitCode = 1;
    process.stderr.write('GPTBox shutdown failed\n');
  });
}
// Register before adapters and the asynchronous listener start: a termination
// during bootstrap must still release the database and every owned resource.
process.once('SIGTERM', requestShutdown);
process.once('SIGINT', requestShutdown);
try {
  const codex = new CodexAdapter();
  const readers = { codex: (id: string, slot: string) => codex.hudMetrics(id, slot, store) };
  const runtime = (process.env.GPTBOX_BYPASS_ONLY ?? process.env.OMNIBOX_BYPASS_ONLY) === '1' ? undefined : new CdpOrchestrator(readers);
  server = new LoopbackServer(store, { runtime, readPower: readPowerActivity, accessToken: (process.env.GPTBOX_ACCESS_TOKEN ?? process.env.OMNIBOX_ACCESS_TOKEN),
    development: import.meta.url.endsWith('.ts') && process.env.NODE_ENV === 'development',
    adapters: [codex] });
  const port = Number((process.env.GPTBOX_PORT ?? process.env.OMNIBOX_PORT) || 0);
  const info = await server.start(port).catch(error => {
    if (port && error.code === 'EADDRINUSE') return server!.start(0);
    throw error;
  });
  if (stdio) {
    process.stdin.once('end', requestShutdown);
    process.stdin.once('error', requestShutdown);
    process.stdin.resume();
    // A launcher may close its read end after receiving the handshake. Later
    // stream errors must not crash the otherwise healthy daemon.
    process.stdout.on('error', () => {});
    process.stdout.write(JSON.stringify({ host: info.host, port: info.port, ready: true }) + '\n');
  } else if (process.send) process.send(info);
  else console.log('GPTBox listening on 127.0.0.1:' + info.port);
  void server.collectOnStartup();
} catch (error) {
  const stopping = !!closing;
  await shutdown();
  if (!stopping) throw error;
}
