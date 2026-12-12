import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertLoopback, isLoopbackHost, assertLoopbackListenName } from '../src/loopback.ts';
import { parseDevToolsActivePort, parseListeners, parseCodesignTeamId, allowedTarget } from '../src/discovery.ts';
import { ANTIGRAVITY, CODEX } from '../src/hosts.ts';

describe('loopback', () => {
  it('accepts 127.0.0.1 and ::1 without credentials', () => {
    assert.equal(assertLoopback('ws://127.0.0.1:9222/devtools/browser/x').port, '9222');
    assert.equal(assertLoopback('ws://[::1]:9222/devtools').hostname, '[::1]');
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('10.0.0.1'), false);
  });
  it('rejects non-loopback and credentialed URLs', () => {
    assert.throws(() => assertLoopback('ws://192.168.1.8:9222/devtools'));
    assert.throws(() => assertLoopback('ws://user:pass@127.0.0.1:9222/devtools'));
    assert.throws(() => assertLoopbackListenName('0.0.0.0:9222', 9222));
  });
});

describe('DevToolsActivePort', () => {
  it('parses port and optional browser path', () => {
    const a = parseDevToolsActivePort('9222\n/devtools/browser/abc\n');
    assert.equal(a.port, 9222);
    assert.equal(a.browserPath, '/devtools/browser/abc');
    assert.equal(parseDevToolsActivePort('not-a-port'), undefined);
    assert.equal(parseDevToolsActivePort('0\n'), undefined);
  });
  it('rejects non-loopback lsof listeners', () => {
    assert.throws(() => parseListeners('p12\nn0.0.0.0:9\n', 9));
    const owners = parseListeners('p44\nn127.0.0.1:9222\n', 9222);
    assert.equal(owners[0].pid, 44);
  });
  it('reads TeamIdentifier from codesign -dv', () => {
    assert.equal(parseCodesignTeamId('TeamIdentifier=EQHXZ8M8AV\n'), 'EQHXZ8M8AV');
  });
});

describe('page whitelist', () => {
  it('allows Antigravity workspace and blocks oauth', () => {
    assert.equal(allowedTarget({ type: 'page', url: 'https://127.0.0.1:7788/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }, ANTIGRAVITY), true);
    assert.equal(allowedTarget({ type: 'page', url: 'https://127.0.0.1:7788/oauth/callback' }, ANTIGRAVITY), false);
    assert.equal(allowedTarget({ type: 'page', url: 'https://example.com/' }, ANTIGRAVITY), false);
  });
  it('allows ChatGPT.app workspace URLs', () => {
    assert.equal(allowedTarget({ type: 'page', url: 'https://chatgpt.com/codex' }, CODEX), true);
    assert.equal(allowedTarget({ type: 'page', url: 'https://chatgpt.com/auth/login' }, CODEX), false);
  });
});
