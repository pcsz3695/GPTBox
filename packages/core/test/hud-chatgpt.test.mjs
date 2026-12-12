import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { setTimeout as delay } from 'node:timers/promises';

const selectors = JSON.parse(readFileSync(fileURLToPath(new URL('../../cdp-runtime/selectors/codex.json', import.meta.url)), 'utf8'));
const src = readFileSync(fileURLToPath(new URL('../../cdp-runtime/runtime/hud-widget.js', import.meta.url)), 'utf8');

function mount(url, markup, host = 'codex') {
  const reports = [];
  const dom = new JSDOM(`<!doctype html><html><body>${markup}</body></html>`, { url, pretendToBeVisual: true, runScripts: 'outside-only' });
  const win = dom.window;
  win.module = { exports: {} };
  win.__OMNIBOX_HUD_BOOT__ = { host, selectors: host === 'codex' ? selectors : JSON.parse(readFileSync(new URL('../../cdp-runtime/selectors/antigravity.json', import.meta.url), 'utf8')) };
  win.__omniboxHudBridge = payload => reports.push(JSON.parse(payload));
  win.eval(src);
  return { win, reports, dispose() { win.__OMNIBOX_HUD_V1__?.dispose(); win.close(); } };
}

test('ChatGPT.app ProseMirror composers bind from initialRoute; settings forms stay empty', () => {
  const live = mount(
    'https://chatgpt.com/index.html?initialRoute=%2Fc%2Fthread-abc',
    '<main data-codex-composer><div data-composer-input class="ProseMirror" contenteditable="true"></div></main>',
  );
  try {
    assert.equal(live.win.document.querySelectorAll('[data-omnibox-hud]').length, 1);
    assert.equal(live.reports.at(-1)?.hudMounted, true);
    assert.equal(live.reports.at(-1)?.slots[0].conversationId, 'thread-abc');
    const style = live.win.document.querySelector('[data-omnibox-hud]').shadowRoot.querySelector('style').textContent;
    assert.match(style, /position:\s*fixed/);
    assert.doesNotMatch(style, /--vscode-/);
  } finally { live.dispose(); }

  const settings = mount(
    'https://chatgpt.com/index.html?initialRoute=/settings',
    '<form><label>Name</label><textarea name="display-name"></textarea></form>',
  );
  try {
    assert.equal(settings.win.document.querySelectorAll('[data-omnibox-hud]').length, 0);
    assert.equal(settings.reports.at(-1)?.hudMounted, false);
  } finally { settings.dispose(); }

  const classic = mount(
    'https://chatgpt.com/c/web-thread',
    '<form><textarea id="prompt-textarea"></textarea></form>',
  );
  try {
    assert.equal(classic.win.document.querySelectorAll('[data-omnibox-hud]').length, 1);
    assert.equal(classic.reports.at(-1)?.slots[0].conversationId, 'web-thread');
  } finally { classic.dispose(); }
});

const metrics = {
  host: 'codex', conversationId: 'thread-abc', sessionRevision: 1, metricsSequence: 1,
  activity: 'streaming', turnCount: 4, currentTurnDurationSec: 12, tokensPerSecond: 40, activeSubagents: 0,
  totalTokens: 12400, cacheHitRatio: .87, contextFillRatio: .64, contextIsApproximate: true,
  modelShortName: 'gpt-6', compactionCount: 1,
  modelTimingKnown: true, stepCount: 9, latestTtftSec: 1.2, latestTps: 48, subagentCount: 2, sessionRole: 'main',
  contextUsedTokens: 6400, contextLimitTokens: 10000, peakContextTokens: 7100,
  contextSegments: { sys: 4000, tool: 1500, msg: 900 }, lastStepCacheHitRatio: .91,
  modelStages: [{ model: 'gpt-6', turns: 4, compactions: 1, peakRatio: .71 }],
  detail: { ttftSec: null, modelDurationSec: 9, toolDurationSec: 3, candidateOutput: 2400,
    tokens: { uncachedInput: 1200, cacheRead: 8000, cacheWrite: 0, output: 3200, reasoningOutput: 800 },
    usedModels: ['<img src=x onerror=alert(1)>'], estimatedUsd: .12, estimatedSavedUsd: .04 },
};

test('app desktop composers mount a blank new chat and ignore a borrowed local session', () => {
  for (const input of ['<textarea data-testid="composer-input"></textarea>', '<div role="textbox" contenteditable="true" data-lexical-editor="true"></div>']) {
    const live = mount('app://-/index.html', '<main><form data-testid="composer">' + input + '</form></main>');
    try {
      const api = live.win.__OMNIBOX_HUD_V1__;
      assert.equal(api.instances.size, 1);
      const instance = [...api.instances.values()][0];
      assert.equal(live.reports.at(-1).slots[0].conversationId, '');
      assert.equal(instance.shadow.querySelectorAll('[role="toolbar"] button.capsule[type="button"]').length, 3);
      assert.equal(instance.shadow.querySelectorAll('.hud-popover[popover="manual"]').length, 3);
      assert.equal(instance.shadow.querySelector('.hud-turn-text').textContent, '新对话');
      assert.equal(instance.shadow.querySelector('.hud-tok-total').textContent, '—');
      assert.equal(instance.shadow.querySelector('.capsule.is-skeleton'), null);
      assert.equal(api.applyMetrics({ ...metrics, paneSlotId: instance.slotId }), false);
      assert.equal(instance.shadow.querySelector('.hud-turn-text').textContent, '新对话');
      instance.hostEl.closest('form').setAttribute('data-thread-id', 'thread-abc');
      api.sync();
      const next = [...api.instances.values()][0];
      assert.equal(next.conversationId, 'thread-abc');
      assert.equal(api.applyMetrics({ ...metrics, paneSlotId: next.slotId }), true);
      assert.match(next.tokensEl.textContent, /12\.4K/);
      next.hostEl.closest('form').setAttribute('data-thread-id', 'different-thread');
      api.sync();
      const switched = [...api.instances.values()][0];
      assert.equal(api.applyMetrics({ ...metrics, paneSlotId: switched.slotId, metricsSequence: 2 }), false);
    } finally { live.dispose(); }
  }
});

test('anonymous mounting still excludes editors, messages, login, dialogs and settings', () => {
  const markup = '<main><div class="monaco-editor"><div class="ProseMirror" contenteditable="true"></div></div>' +
    '<article data-message-author-role="assistant"><div class="ProseMirror" contenteditable="true"></div></article>' +
    '<div class="xterm"><textarea data-testid="composer-input"></textarea></div>' +
    '<div role="dialog"><textarea data-testid="composer-input"></textarea></div></main>';
  const live = mount('app://-/index.html', markup);
  try { assert.equal(live.win.__OMNIBOX_HUD_V1__.instances.size, 0); } finally { live.dispose(); }
});

test('nested composer selectors mount once, preserve Codex text and render safe English details', () => {
  const live = mount('https://chatgpt.com/c/thread-abc', '<main data-codex-composer><label>Ask anything</label><div data-composer-input><div class="ProseMirror" contenteditable="true">Keep this text</div></div></main>');
  try {
    const { win, reports } = live, api = win.__OMNIBOX_HUD_V1__;
    assert.equal(reports.at(-1).slots.length, 1);
    assert.equal(api.instances.size, 1);
    const instance = [...api.instances.values()][0];
    const packet = { ...metrics, paneSlotId: instance.slotId, modelShortName: '<img src=x onerror=alert(1)>' };
    assert.equal(api.applyMetrics(packet), true);
    assert.equal(api.applyMetrics(packet), false);
    assert.equal(api.applyMetrics({ ...packet, host: 'antigravity', metricsSequence: 2 }), false);
    assert.equal(win.document.querySelector('label').textContent, 'Ask anything');
    assert.equal(win.document.querySelector('[contenteditable]').textContent, 'Keep this text');
    assert.equal(win.__OMNIBOX_I18N_V1__, undefined);
    assert.equal(instance.shadow.querySelectorAll('[role="toolbar"] button.capsule[type="button"]').length, 3);
    assert.equal(instance.shadow.querySelector('.bar, #details'), null);
    assert.equal(instance.shadow.querySelector('.spark'), null);
    assert.doesNotMatch(instance.buttons.tokens.textContent, /✦/);
    assert.equal(instance.popovers.session.querySelectorAll('.hud-popover-row').length, 8);
    assert.equal(instance.popovers.tokens.querySelectorAll('.hud-popover-row').length, 8);
    assert.equal(instance.popovers.context.querySelectorAll('.hud-popover-row').length, 7);
    assert.equal(instance.shadow.querySelector('img'), null);
    assert.match(instance.popovers.context.textContent, /<img src=x onerror=alert\(1\)>/);
    assert.match(instance.popovers.session.textContent, /4 轮 · 9 步/);
    assert.match(instance.popovers.session.textContent, /最近首字延迟1\.2秒/);
    assert.match(instance.popovers.session.textContent, /最近输出速率48 tok\/s/);
    assert.match(instance.popovers.session.textContent, /已调度 2 个/);
    assert.match(instance.popovers.session.textContent, /首字延迟—/);
    assert.match(instance.popovers.session.textContent, /模型耗时9秒工具耗时3秒/);
    assert.match(instance.popovers.tokens.textContent, /缓存写入0/);
    assert.match(instance.popovers.tokens.textContent, /推理用量800 \/ 2\.4K tok/);
    assert.match(instance.popovers.tokens.textContent, /缓存节省~\$0\.04/);
    assert.equal(instance.shadow.querySelector('#pop-ctx-role').hidden, true);
    assert.match(instance.popovers.context.textContent, /6\.4K \/ ~10K/);
    assert.match(instance.popovers.context.textContent, /4K tok/);
    assert.match(instance.popovers.context.textContent, /1\.5K tok/);
    assert.match(instance.popovers.context.textContent, /900 tok/);
    assert.match(instance.popovers.context.textContent, /本步缓存命中91%/);
    assert.match(instance.popovers.context.textContent, /峰值上下文7\.1K tok/);
    assert.equal(instance.shadow.querySelector('#hud-ctx-stages-wrap').hidden, false);
    assert.match(instance.shadow.querySelector('#hud-ctx-stages-list').textContent, /gpt-6/);
    assert.equal(instance.shadow.querySelector('.hud-compaction-badge').textContent, '1');
    const arrows = Object.values(instance.popovers).map(popover => popover.querySelector('.hud-popover-arrow'));
    assert.equal(api.applyMetrics({ ...packet, metricsSequence: 2, cacheBreakdownKnown: false, modelTimingKnown: false }), true);
    assert.match(instance.popovers.tokens.textContent, /未缓存输入—缓存读取—缓存写入—/);
    assert.match(instance.popovers.session.textContent, /模型耗时—/);
    const rendered = [...Object.values(instance.buttons), ...Object.values(instance.popovers)]
      .map(el => el.textContent + el.getAttribute('aria-label')).join('');
    assert.doesNotMatch(rendered, /TTFT|paneSlotId|CDP|contextSegments|modelStages|latestTtftSec|subagentCount|sessionRole|candidateOutput/);
    assert.match(rendered, /[\u3400-\u9fff]/);
    for (const arrow of arrows) {
      assert.equal(arrow.isConnected, true);
      assert.equal(arrow.querySelectorAll('svg path').length, 2);
      assert.equal(arrow.parentElement.querySelector('.hud-popover-inner').contains(arrow), false);
    }
    win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, composed: true }));
    for (const [id, button] of Object.entries(instance.buttons)) {
      assert.equal(button.tagName, 'BUTTON');
      assert.equal(button.type, 'button');
      assert.equal(button.getAttribute('aria-controls'), instance.popovers[id].id);
      button.focus();
      assert.equal(button.getAttribute('aria-expanded'), 'true');
      assert.equal(instance.popovers[id].hidden, false);
      assert.equal(Object.values(instance.popovers).filter(popover => !popover.hidden).length, 1);
      button.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
      assert.equal(button.getAttribute('aria-expanded'), 'false');
      assert.ok(Object.values(instance.popovers).every(popover => popover.hidden));
    }
    instance.buttons.session.click();
    assert.equal(instance.pinned, 'session');
    win.document.body.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, composed: true }));
    assert.equal(instance.pinned, null);
    assert.equal(instance.open, null);
    assert.ok(Object.values(instance.popovers).every(popover => popover.hidden));
  } finally { live.dispose(); }
});

test('hover grace, live themes and narrow viewport positioning survive composer replacement', async () => {
  const live = mount('https://chatgpt.com/c/thread-abc', '<main data-codex-composer><div data-composer-input contenteditable="true"></div></main>');
  try {
    const { win } = live, api = win.__OMNIBOX_HUD_V1__;
    let instance = [...api.instances.values()][0];
    assert.equal(api.applyMetrics({ ...metrics, paneSlotId: instance.slotId, contextSegments: undefined }), true);
    win.document.body.style.backgroundColor = 'rgb(255, 255, 255)';
    await delay(0);
    assert.equal(instance.root.dataset.theme, 'light');
    const lightProgress = instance.fillEl.style.fill;
    win.document.body.style.backgroundColor = 'rgb(24, 24, 24)';
    await delay(0);
    assert.equal(instance.root.dataset.theme, 'dark');
    assert.equal(instance.dark, true);
    assert.notEqual(instance.fillEl.style.fill, lightProgress);
    const trigger = instance.buttons.session, popover = instance.popovers.session;
    trigger.dispatchEvent(new win.MouseEvent('pointerdown', { bubbles: true, composed: true }));
    trigger.dispatchEvent(new win.MouseEvent('mouseenter'));
    await delay(100);
    assert.equal(instance.open, 'session');
    trigger.dispatchEvent(new win.MouseEvent('mouseleave'));
    await delay(60);
    popover.dispatchEvent(new win.MouseEvent('mouseenter'));
    await delay(180);
    assert.equal(instance.open, 'session');
    Object.defineProperty(win, 'innerWidth', { value: 240 });
    Object.defineProperty(win, 'innerHeight', { value: 200 });
    trigger.getBoundingClientRect = () => ({ left: 100, right: 140, width: 40, top: 80, bottom: 98, height: 18 });
    Object.defineProperty(popover.querySelector('.hud-popover-inner'), 'scrollHeight', { value: 240 });
    instance.positionCard();
    assert.equal(popover.style.width, '216px');
    assert.ok(parseFloat(popover.style.left) >= 12);
    assert.ok(parseFloat(popover.style.left) + parseFloat(popover.style.width) <= 228);
    assert.equal(popover.classList.contains('is-downward'), true);
    assert.ok(parseFloat(popover.style.top) >= 106);
    assert.ok(parseFloat(popover.style.top) + parseFloat(popover.style.maxHeight) <= 192);
    popover.dispatchEvent(new win.MouseEvent('mouseleave'));
    await delay(180);
    assert.equal(instance.open, null);
    assert.equal(popover.hidden, true);
    const surface = win.document.querySelector('main');
    surface.innerHTML = '<div data-composer-input contenteditable="true">New composer</div>';
    await delay(320);
    assert.equal(api.instances.size, 1);
    instance = [...api.instances.values()][0];
    assert.equal(instance.hostEl.textContent, 'New composer');
    assert.equal(instance.root.isConnected, true);
    win.history.pushState({}, '', '/settings');
    api.sync();
    assert.equal(api.instances.size, 0);
  } finally { live.dispose(); }
});

test('blocked initial routes and hidden composers never mount a HUD', () => {
  for (const route of ['/settings', '/oauth/callback', '/login']) {
    const live = mount('https://chatgpt.com/index.html?initialRoute=' + encodeURIComponent(route), '<main data-codex-composer><div data-composer-input contenteditable="true"></div></main>');
    try { assert.equal(live.win.__OMNIBOX_HUD_V1__.instances.size, 0); } finally { live.dispose(); }
  }
  const hidden = mount('https://chatgpt.com/c/thread-abc', '<main hidden data-codex-composer><div data-composer-input contenteditable="true"></div></main>');
  try { assert.equal(hidden.win.__OMNIBOX_HUD_V1__.instances.size, 0); } finally { hidden.dispose(); }
});

test('each tall popover scrolls above its own trigger without covering the dock or clipping its arrow', () => {
  const live = mount('https://chatgpt.com/c/thread-abc', '<main data-codex-composer><div data-composer-input contenteditable="true"></div></main>');
  try {
    const { win } = live, instance = [...win.__OMNIBOX_HUD_V1__.instances.values()][0];
    Object.defineProperty(win, 'innerWidth', { value: 320 });
    Object.defineProperty(win, 'innerHeight', { value: 620 });
    for (const [index, id] of ['session', 'tokens', 'context'].entries()) {
      const button = instance.buttons[id], popover = instance.popovers[id];
      button.getBoundingClientRect = () => ({ left: 24 + 88 * index, right: 104 + 88 * index, width: 80, top: 460, bottom: 478, height: 18 });
      Object.defineProperty(popover.querySelector('.hud-popover-inner'), 'scrollHeight', { value: 500 });
      instance.showCap(id);
      assert.equal(popover.style.maxHeight, '440px');
      assert.equal(popover.style.getPropertyValue('--hud-popover-max-height'), '440px');
      assert.equal(popover.classList.contains('is-downward'), false);
      assert.equal(popover.style.top, 'auto');
      assert.ok(win.innerHeight - parseFloat(popover.style.bottom) <= 452);
      assert.ok(parseFloat(popover.style.left) >= 12);
      assert.ok(parseFloat(popover.style.left) + parseFloat(popover.style.width) <= 308);
      assert.equal(Object.values(instance.popovers).filter(card => !card.hidden).length, 1);
      const arrow = popover.querySelector('.hud-popover-arrow');
      assert.equal(arrow.querySelectorAll('svg path').length, 2);
      assert.ok(parseFloat(arrow.style.left) >= 18);
      assert.ok(parseFloat(arrow.style.left) <= parseFloat(popover.style.width) - 18);
    }
  } finally { live.dispose(); }
});
