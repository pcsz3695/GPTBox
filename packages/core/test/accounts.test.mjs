import test from 'node:test';
import assert from 'node:assert/strict';
import { LoopbackServer, StorageEngine } from '../src/index.ts';

test('GPTBox does not expose legacy account mutation routes', async (t) => {
  const engine = new StorageEngine(':memory:');
  const server = new LoopbackServer(engine);
  t.after(async () => { await server.close(); engine.close(); });
  const { port, token } = await server.start();
  for (const [path, method] of [['/api/v1/accounts', 'GET'], ['/api/v1/accounts/import', 'POST'], ['/api/v1/accounts/rename', 'POST'], ['/api/v1/accounts/auto-switch', 'POST']]) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-omnibox-access': token } });
    assert.equal(response.status, 404);
  }
});
