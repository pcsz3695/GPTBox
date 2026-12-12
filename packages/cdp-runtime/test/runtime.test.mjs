import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

function load(relative, bootKey, boot) {
  const src = readFileSync(new URL(relative, import.meta.url), 'utf8');
  const sandbox = {
    console,
    module: { exports: {} },
    MutationObserver: class { observe() {} disconnect() {} },
    URLSearchParams,
    URL,
    decodeURIComponent,
  };
  sandbox.globalThis = sandbox;
  sandbox[bootKey] = boot;
  sandbox.globalThis[bootKey] = boot;
  vm.runInNewContext(src, sandbox, { filename: relative });
  return sandbox;
}

describe('hud-widget', () => {
  const hud = load('../runtime/hud-widget.js', '__OMNIBOX_HUD_BOOT__', {
    host: 'antigravity',
    selectors: { composer: { inputBox: '[data-testid="agent-input-box"]' }, pane: { slotAttr: 'data-cascade-id' }, exclude: [] },
  });
  const api = hud.module.exports;
  const { acceptMetricsPacket } = api;
  describe('metrics packet order', () => {
    it('drops older revision and out-of-order sequence', () => {
      assert.equal(acceptMetricsPacket(null, { sessionRevision: 1, metricsSequence: 0 }), true);
      assert.equal(acceptMetricsPacket({ sessionRevision: 2, metricsSequence: 5 }, { sessionRevision: 1, metricsSequence: 99 }), false);
      assert.equal(acceptMetricsPacket({ sessionRevision: 2, metricsSequence: 5 }, { sessionRevision: 2, metricsSequence: 5 }), false);
      assert.equal(acceptMetricsPacket({ sessionRevision: 2, metricsSequence: 5 }, { sessionRevision: 2, metricsSequence: 6 }), true);
      assert.equal(acceptMetricsPacket({ sessionRevision: 2, metricsSequence: 5 }, { sessionRevision: 3, metricsSequence: 0 }), true);
    });
  });
  it('discards out-of-order packets', () => {
    assert.equal(api.acceptMetricsPacket(null, { sessionRevision: 1, metricsSequence: 1 }), true);
    assert.equal(api.acceptMetricsPacket({ sessionRevision: 3, metricsSequence: 2 }, { sessionRevision: 3, metricsSequence: 2 }), false);
    assert.equal(api.acceptMetricsPacket({ sessionRevision: 3, metricsSequence: 2 }, { sessionRevision: 2, metricsSequence: 9 }), false);
  });
  it('renders the three capsule fields', () => {
    const m = {
      turnCount: 4, currentTurnDurationSec: 12, tokensPerSecond: 40, activeSubagents: 2,
      totalTokens: 12400, cacheHitRatio: 0.87, contextFillRatio: 0.64, contextIsApproximate: true, modelShortName: 'g2.5',
    };
    assert.equal(api.format.sessionText(m), '4 轮 · 12秒 · 40/秒 · 2 助手');
    assert.equal(api.format.formatDuration(45), '45秒');
    assert.equal(api.format.formatDuration(83), '1分23秒');
    assert.equal(api.format.formatDuration(3900), '1小时5分');
    assert.equal(api.format.tokenText(m), '12.4K · 缓存 87%');
    assert.equal(api.format.contextText(m), '~64% · g2.5');
  });
  it('keeps three responsive entry points and does not borrow vscode tokens', () => {
    const src = readFileSync(new URL('../runtime/hud-widget.js', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /--vscode-|✦|\.spark\b/);
    assert.match(src, /position:\s*fixed/);
    assert.match(src, /flex-wrap:\s*nowrap/);
    for (const width of [440, 359.98, 259.98]) assert.ok(src.includes('@container hud (max-width: ' + width + 'px)'));
    assert.doesNotMatch(src, /\.capsule-tokens\s*\{\s*display:\s*none/);
    assert.match(src, /extractConversationId/);
  });
  it('reads conversation ids from initialRoute, uses Chinese HUD units on Codex, and treats settings as blocked', () => {
    const hud = load('../runtime/hud-widget.js', '__OMNIBOX_HUD_BOOT__', {
      host: 'codex',
      selectors: JSON.parse(readFileSync(new URL('../selectors/codex.json', import.meta.url), 'utf8')),
    });
    const api = hud.module.exports;
    assert.equal(api.extractConversationId(null, { pathname: '/index.html', search: '?initialRoute=%2Fc%2Fthread-abc', hash: '' }), 'thread-abc');
    assert.equal(api.extractConversationId(null, { pathname: '/c/web-thread', search: '', hash: '' }), 'web-thread');
    assert.equal(api.extractConversationId(null, { pathname: '/', search: '', hash: '#/local/room-1' }), 'room-1');
    assert.equal(api.isSettingsRoute({ pathname: '/index.html', search: '?initialRoute=/settings', hash: '' }), true);
    assert.equal(api.isSettingsRoute({ pathname: '/c/web-thread', search: '', hash: '' }), false);
    assert.equal(api.isSettingsRoute({ pathname: '/settings', search: '', hash: '' }), true);
    assert.equal(api.format.formatDuration(null), '—');
    assert.equal(api.format.formatDuration(45), '45秒');
    assert.equal(api.format.formatDuration(83), '1分23秒');
    assert.equal(api.format.formatDuration(3900), '1小时5分');
    assert.equal(
      api.format.sessionText({ turnCount: 4, currentTurnDurationSec: 12, tokensPerSecond: 40, activeSubagents: 2 }),
      '4 轮 · 12秒 · 40/秒 · 2 助手',
    );
    assert.equal(api.format.compactNumber(NaN), '—');
    assert.doesNotMatch(api.format.sessionText({ tokensPerSecond: Infinity }), /Infinity|NaN/);
  });
});
