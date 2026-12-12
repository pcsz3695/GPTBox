import test from 'node:test';
import assert from 'node:assert/strict';
import { CdpClient } from '../src/cdp-client.ts';

test('request timeout closes transport and immediately signals reconnect once', async t => {
  const Original = globalThis.WebSocket;
  let socket;
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    closed = false;
    constructor() { super(); socket = this; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    send() {}
    close() { this.closed = true; this.dispatchEvent(new Event('close')); }
  }
  globalThis.WebSocket = FakeSocket;
  t.after(() => { globalThis.WebSocket = Original; });
  const client = new CdpClient('ws://127.0.0.1:9222/devtools/page/test');
  t.after(() => client.close());
  await client.connect();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let disconnected = 0;
  client.on('disconnected', () => disconnected++);
  const rejected = assert.rejects(client.send('Runtime.enable'), /请求超时/);
  t.mock.timers.tick(6000);
  await rejected;
  assert.equal(socket.closed, true);
  assert.equal(disconnected, 1);
  await assert.rejects(client.send('Runtime.enable'), /连接已关闭/);
});
