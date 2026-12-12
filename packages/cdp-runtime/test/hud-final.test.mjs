import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('../runtime/hud-widget.js', import.meta.url), 'utf8');
const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
function fixture(host = 'codex') {
  const dom = new JSDOM('<main data-thread-id="thread-1" data-cascade-id="thread-1" data-pane-id="pane"><div class="composer" data-codex-composer="true"><div data-composer-input contenteditable="true"></div></div></main>', {
    url: 'https://chatgpt.com/c/thread-1', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  w.__GPTBOX_HUD_BOOT__ = { host, selectors: { composer: { inputBox: '[data-composer-input]', surface: '.composer' }, pane: { main: 'main', slotAttr: host === 'codex' ? 'data-thread-id' : 'data-cascade-id' }, exclude: [] } };
  w.eval(source);
  const api = w.__GPTBOX_HUD_V1__, instance = [...api.instances.values()][0];
  return { dom, w, api, instance, cleanup() { api.dispose(); w.close(); } };
}
const metrics = { host: 'codex', paneSlotId: 'pane', conversationId: 'thread-1', sessionRevision: 1, metricsSequence: 1,
  activity: 'idle', turnCount: 4, currentTurnDurationSec: 12, tokensPerSecond: 40, activeSubagents: 2,
  totalTokens: 12400, cacheHitRatio: .87, contextFillRatio: .64, contextIsApproximate: true, modelShortName: 'gpt-6', compactionCount: 2,
  detail: { ttftSec: 1.2, modelDurationSec: 9, toolDurationSec: 3, tokens: { uncachedInput: 1200, cacheRead: 8000, cacheWrite: 500, output: 2700, reasoningOutput: 800 }, estimatedUsd: .12, estimatedSavedUsd: .04, usedModels: ['gpt-6'] } };

it('owns three independent dialog triggers and preserves the two-path arrows on every metric update', () => {
  const f = fixture();
  try {
    const s = f.instance.shadow;
    assert.equal(s.querySelectorAll('[role="toolbar"] button.capsule[type="button"]').length, 3);
    assert.equal(s.querySelector('.bar, #details'), null);
    const arrows = [...s.querySelectorAll('.hud-popover-arrow')];
    assert.equal(arrows.length, 3);
    for (let seq = 1; seq <= 5; seq++) {
      assert.equal(f.api.applyMetrics({ ...metrics, metricsSequence: seq }), true);
      for (const arrow of arrows) { assert.ok(arrow.isConnected); assert.equal(arrow.querySelectorAll('path').length, 2); }
    }
    assert.equal(s.querySelectorAll('.hud-popover[popover="manual"] > .hud-popover-inner').length, 3);
    assert.match(s.querySelector('#hud-popover-session').textContent, /工具耗时/);
    assert.match(s.querySelector('#hud-popover-tokens').textContent, /缓存写入[\s\S]*500[\s\S]*推理用量[\s\S]*800[\s\S]*缓存节省[\s\S]*\$0.04/);
    assert.equal(s.querySelector('.hud-compaction-badge').textContent, '2');
    const text = [...s.querySelectorAll('button, .hud-popover')].map(e => e.textContent + e.getAttribute('aria-label')).join('');
    assert.match(text, /[\u3400-\u9fff]/);
  } finally { f.cleanup(); }
});

it('positions each independent popover above its own capsule and keeps arrows clear of corners', () => {
  const f = fixture();
  try {
    const main = f.w.document.querySelector('main');
    main.getBoundingClientRect = () => rect(200, 0, 500, 700);
    for (const [index, id] of ['session', 'tokens', 'context'].entries()) {
      f.instance.buttons[id].getBoundingClientRect = () => rect(240 + index * 140, 600, 100, 18);
      f.instance.showCap(id);
      const pop = f.instance.popovers[id];
      assert.equal(pop.hidden, false);
      assert.equal(pop.style.top, 'auto');
      assert.ok(parseFloat(pop.style.bottom) > 0);
      const width = parseFloat(pop.style.width), left = parseFloat(pop.style.left);
      assert.ok(left >= 212 && left + width <= 688, id + ' stays in its pane');
      const arrow = pop.querySelector('.hud-popover-arrow');
      const arrowLeft = parseFloat(arrow.style.left) + 1; // border compensation
      assert.ok(arrowLeft >= 19 && arrowLeft <= width - 19);
      assert.ok(Math.abs(left + arrowLeft - (290 + index * 140)) <= 1);
      assert.equal(f.instance.buttons[id].getAttribute('aria-expanded'), 'true');
      for (const other of ['session', 'tokens', 'context'].filter(x => x !== id)) {
        assert.equal(f.instance.popovers[other].hidden, true);
        assert.equal(f.instance.buttons[other].getAttribute('aria-expanded'), 'false');
      }
    }
  } finally { f.cleanup(); }
});

it('flips downward in a short top pane and compensates a transformed containing block', () => {
  const f = fixture();
  try {
    f.w.document.querySelector('main').getBoundingClientRect = () => rect(400, 0, 200, 700);
    const button = f.instance.buttons.context;
    button.getBoundingClientRect = () => rect(515, 20, 80, 18);
    const p = f.api.geometry.computeUpwardPopoverPosition(button, 280, 300);
    assert.equal(p.direction, 'down');
    assert.equal(p.width, 176);
    assert.equal(p.top, 46);
    assert.equal(p.left, 412);
    const pop = f.instance.popovers.context;
    pop.getBoundingClientRect = () => rect(p.left + 40, p.top + 30, p.width, 190);
    f.api.geometry.applyPopoverGeometry(pop, pop.querySelector('.hud-popover-arrow'), p);
    assert.equal(pop.style.left, '372px');
    assert.equal(pop.style.top, '16px');
    assert.ok(pop.classList.contains('is-downward'));
    assert.equal(pop.style.bottom, 'auto');
    assert.equal(pop.style.getPropertyValue('--hud-popover-max-height'), p.maxHeight + 'px');
    const up = { ...p, direction: 'up', bottom: 100 };
    pop.getBoundingClientRect = () => rect(up.left + 40, f.w.innerHeight - up.bottom - 190 + 30, up.width, 190);
    f.api.geometry.applyPopoverGeometry(pop, pop.querySelector('.hud-popover-arrow'), up);
    assert.equal(pop.style.bottom, '130px');
    assert.equal(pop.classList.contains('is-downward'), false);
  } finally { f.cleanup(); }
});

it('clamps split-pane geometry across a shadow boundary and accounts for a visual viewport', () => {
  const f = fixture();
  try {
    const main = f.w.document.querySelector('main');
    const split = f.w.document.createElement('div'); split.dataset.splitRoot = 'true';
    main.before(split); split.append(main);
    const side = f.w.document.createElement('aside'); split.append(side);
    main.getBoundingClientRect = () => rect(100, 0, 600, 700);
    side.getBoundingClientRect = () => rect(480, 0, 400, 700);
    Object.defineProperty(f.w, 'visualViewport', { value: { offsetLeft: 120, offsetTop: 30, width: 600, height: 500, removeEventListener() {} }, configurable: true });
    f.instance.buttons.context.getBoundingClientRect = () => rect(430, 400, 90, 18);
    const bounds = f.api.geometry.resolveVisibleHorizontalBounds(f.instance.buttons.context);
    assert.equal(bounds.left, 120); assert.equal(bounds.right, 480);
    const p = f.api.geometry.computeUpwardPopoverPosition(f.instance.buttons.context, 300, 200);
    assert.equal(p.left, 168); assert.equal(p.direction, 'up');
    assert.equal(p.maxHeight, 350);
  } finally { f.cleanup(); }
});

it('pins only the selected capsule and closes all native popovers on shortcut, outside click and clear', () => {
  const f = fixture();
  try {
    const s = f.instance;
    let closed = 0;
    for (const pop of Object.values(s.popovers)) {
      let nativeOpen = false;
      const matches = pop.matches.bind(pop);
      pop.matches = selector => selector === ':popover-open' ? nativeOpen : matches(selector);
      pop.showPopover = () => { nativeOpen = true; };
      pop.hidePopover = () => { nativeOpen = false; closed++; };
    }
    s.buttons.session.click(); assert.equal(s.pinned, 'session');
    s.shadow.dispatchEvent(new f.w.FocusEvent('focusout', { relatedTarget: null, bubbles: true }));
    assert.equal(s.pinned, 'session', 'clicking non-focusable content does not unpin');
    s.buttons.tokens.dispatchEvent(new f.w.MouseEvent('mouseenter'));
    assert.equal(s.open, 'session', 'hover cannot steal a pinned card');
    s.buttons.tokens.click(); assert.equal(s.open, 'tokens'); assert.equal(s.pinned, 'tokens');
    s.buttons.tokens.click(); assert.equal(s.open, null);
    s.buttons.context.click();
    const shortcut = new f.w.KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true });
    f.w.document.dispatchEvent(shortcut);
    assert.equal(s.open, null); assert.equal(shortcut.defaultPrevented, false);
    s.buttons.session.click();
    f.w.document.body.dispatchEvent(new f.w.Event('pointerdown', { bubbles: true, composed: true }));
    assert.equal(s.open, null);
    f.api.applyMetrics(metrics); s.buttons.tokens.click();
    assert.ok(s.clear({ sessionRevision: 2, metricsSequence: 1 }));
    assert.equal(s.open, null);
    for (const pop of Object.values(s.popovers)) { assert.ok(pop.hidden); assert.equal(pop.querySelectorAll('.hud-popover-arrow path').length, 2); }
    assert.equal(s.shadow.querySelector('.hud-compaction-badge').hidden, true);
    assert.ok(closed >= 5);
  } finally { f.cleanup(); }
});

it('does not keep hover cards open because a pointer-focused trigger retained focus', async () => {
  const f = fixture();
  try {
    const button = f.instance.buttons.session;
    button.dispatchEvent(new f.w.Event('pointerdown', { bubbles: true, composed: true })); button.focus();
    button.dispatchEvent(new f.w.MouseEvent('mouseenter'));
    button.dispatchEvent(new f.w.MouseEvent('mouseleave'));
    await new Promise(r => setTimeout(r, 180));
    assert.equal(f.instance.open, null);
    f.w.document.dispatchEvent(new f.w.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    f.instance.buttons.tokens.focus();
    f.instance.scheduleClose();
    await new Promise(r => setTimeout(r, 180));
    assert.equal(f.instance.open, 'tokens', 'keyboard focus retains its details');
    f.w.document.querySelector('[contenteditable]').focus();
    assert.equal(f.instance.open, null);
  } finally { f.cleanup(); }
});

it('retains the dock on a SPA switch, rejects old binding packets and clears stale metrics', () => {
  const f = fixture();
  try {
    f.api.applyMetrics(metrics);
    const root = f.instance.root, binding = f.instance.bindingId;
    f.w.document.querySelector('main').dataset.threadId = 'thread-2';
    f.api.sync();
    assert.equal([...f.api.instances.values()][0].root, root);
    assert.notEqual(f.instance.bindingId, binding);
    assert.equal(f.instance.conversationId, 'thread-2');
    assert.equal(f.api.applyMetrics({ ...metrics, paneBindingId: binding, metricsSequence: 2 }), false);
    assert.equal(f.instance.shadow.querySelector('.hud-tok-total').textContent, '—');
  } finally { f.cleanup(); }
});

it('pauses hidden-document work and resumes discovery on visibility without leaving a popover', () => {
  const f = fixture();
  try {
    f.instance.showCap('tokens');
    let hidden = true;
    Object.defineProperty(f.w.document, 'hidden', { get: () => hidden });
    f.w.document.dispatchEvent(new f.w.Event('visibilitychange'));
    assert.equal(f.instance.open, null);
    f.w.document.querySelector('main').dataset.threadId = 'thread-2';
    f.api.sync(); assert.equal(f.instance.conversationId, 'thread-1');
    hidden = false; f.w.document.dispatchEvent(new f.w.Event('visibilitychange'));
    assert.equal(f.instance.conversationId, 'thread-2');
  } finally { f.cleanup(); }
});

it('uses the blue gradient and shows all compaction tiers without inventing unknown metrics', () => {
  const f = fixture();
  try {
    assert.equal(f.api.computeContextProgressColor(.5), 'rgb(49, 134, 255)');
    assert.equal(f.api.computeContextProgressColor(.5, true), 'rgb(88, 155, 255)');
    for (const [n, tier] of [[0, 'low'], [1, 'low'], [2, 'warn'], [3, 'danger']]) {
      f.api.applyMetrics({ ...metrics, compactionCount: n, metricsSequence: n + 1 });
      const badge = f.instance.shadow.querySelector('.hud-compaction-badge');
      assert.equal(badge.hidden, n === 0); assert.ok(badge.classList.contains('is-compaction-' + tier));
    }
    f.api.applyMetrics({ ...metrics, metricsSequence: 5, totalTokens: null, modelTimingKnown: false, cacheBreakdownKnown: false, detail: { ...metrics.detail, estimatedSavedUsd: null } });
    assert.equal(f.instance.tokensEl.textContent, '—');
    assert.match(f.instance.popovers.session.textContent, /模型耗时—/);
    assert.match(f.instance.popovers.tokens.textContent, /缓存写入—/);
    assert.match(f.instance.popovers.tokens.textContent, /缓存节省—/);
  } finally { f.cleanup(); }
});

it('measures wrapped content after clamping width before choosing direction', () => {
  const f = fixture();
  try {
    f.w.document.querySelector('main').getBoundingClientRect = () => rect(200, 0, 150, 700);
    f.instance.buttons.tokens.getBoundingClientRect = () => rect(220, 300, 100, 18);
    const pop = f.instance.popovers.tokens;
    Object.defineProperty(pop.querySelector('.hud-popover-inner'), 'scrollHeight', {
      get: () => parseFloat(pop.style.width) < 200 ? 600 : 100,
    });
    f.instance.showCap('tokens');
    assert.ok(pop.classList.contains('is-downward'), 'wrapped card uses the larger space below');
    assert.equal(pop.style.width, '126px');
  } finally { f.cleanup(); }
});

it('mounts an explicitly marked Work editor inside main and excludes Canvas using the production selector manifest', () => {
  const dom = new JSDOM('<main><section data-testid="canvas"><div class="ProseMirror" contenteditable="true"></div></section><div class="wrapper"><div id="input" data-codex-composer="true" class="ProseMirror" contenteditable="true"></div></div></main>', {
    url: 'https://chatgpt.com/c/thread-1', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  const w = dom.window;
  w.__GPTBOX_HUD_BOOT__ = { host: 'codex', selectors: JSON.parse(readFileSync(new URL('../selectors/codex.json', import.meta.url), 'utf8')) };
  try {
    w.eval(source);
    const api = w.__GPTBOX_HUD_V1__;
    assert.equal(api.instances.size, 1);
    const inst = [...api.instances.values()][0];
    assert.equal(inst.root.parentElement, w.document.querySelector('main'));
    assert.equal(inst.root.previousElementSibling.className, 'wrapper');
    assert.equal(w.document.querySelector('[data-testid="canvas"] [data-gptbox-hud]'), null);
  } finally { w.__GPTBOX_HUD_V1__?.dispose(); w.close(); }
});

it('coalesces passive scroll geometry work into one animation frame', () => {
  const f = fixture();
  try {
    f.instance.showCap('tokens');
    let frames = [], positions = 0;
    f.w.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
    f.instance.positionCard = () => { positions++; };
    for (let n = 0; n < 30; n++) f.w.dispatchEvent(new f.w.Event('scroll'));
    assert.equal(frames.length, 1);
    frames.shift()();
    assert.equal(positions, 1);
    assert.match(source, /addEventListener\('scroll', onViewport, \{ capture: true, passive: true \}\)/);
  } finally { f.cleanup(); }
});

it('matches reference card widths, owns its geometry and exposes a real native-theme probe', () => {
  const f = fixture('antigravity');
  try {
    const i = f.instance, composer = f.w.document.querySelector('.composer');
    composer.getBoundingClientRect = () => rect(100, 600, 700, 100);
    f.w.document.querySelector('main').getBoundingClientRect = () => rect(100, 0, 480, 768);
    i.root.getBoundingClientRect = () => rect(100, 704, 480, 24);
    assert.equal(i.syncHorizontalBounds(composer), 480);
    assert.equal(i.root.style.maxWidth, '480px');
    i.syncVerticalCentering();
    assert.equal(i.root.style.getPropertyValue('--hud-offset'), '8px');
    assert.ok(i.shadow.querySelector('#hud-theme-probe'));
    for (const [id, width] of Object.entries({ session: 296, tokens: 296, context: 344 })) {
      i.buttons[id].getBoundingClientRect = () => rect(250, 704, 100, 18);
      i.showCap(id);
      assert.equal(parseFloat(i.popovers[id].style.width), width);
    }
  } finally { f.cleanup(); }
});

it('keeps unbound subpanes and main panes from inheriting each other’s conversation and model', () => {
  const f = fixture('antigravity');
  try {
    const main = f.w.document.querySelector('main');
    main.insertAdjacentHTML('beforeend', '<section data-testid="subagent-tab-conversation"><div class="composer" data-codex-composer="true"><div data-composer-input contenteditable="true"></div></div></section>');
    const sub = main.querySelector('section');
    assert.equal(f.api.extractConversationId(sub.querySelector('[contenteditable]')), '');
    main.insertAdjacentHTML('afterbegin', '<button data-testid="model-selector-trigger" data-model-id="main-model"></button>');
    assert.equal(f.api.probe.readModelSignal(sub).modelId, '');
    main.removeAttribute('data-cascade-id');
    sub.setAttribute('data-cascade-id', 'child');
    assert.equal(f.api.extractConversationId(main.querySelector('[contenteditable]')), 'thread-1');
    sub.insertAdjacentHTML('beforeend', '<div data-testid="tool-call"><button aria-label="Stop">Stop</button></div>');
    assert.equal(f.api.probe.probePaneActivity(main).isStreaming, false);
  } finally { f.cleanup(); }
});

it('freezes cached telemetry, preserves cancelled zero-time turns, and migrates optimistic first turns', () => {
  const f = fixture('antigravity');
  try {
    let now = 10000;
    Object.defineProperty(f.w.performance, 'now', { value: () => now });
    const i = f.instance;
    const send = (seq, extra) => f.api.applyMetrics({ ...metrics, host: 'antigravity', activeSubagents: 0, turnCount: 0,
      stepCount: 0, activity: 'streaming', domIsStreaming: true, currentTurnDurationSec: 0, metricsSequence: seq, ...extra });
    send(1); now += 4000; i.tickTurnClock();
    send(2, { turnCount: 1, stepCount: 2, currentTurnDurationSec: 1 });
    assert.equal(i.shadow.querySelector('.hud-turn-text').textContent, '本轮 4秒');
    send(3, { turnCount: 1, stepCount: 2, activity: 'idle', domIsStreaming: false, turnAborted: true, turnAbortedMissingEnd: true });
    assert.equal(i.shadow.querySelector('.hud-turn-text').textContent, '本轮 4秒');
    assert.equal(i.turnClockTimer, 0);
    send(4, { turnCount: 1, stepCount: 2, activity: 'idle', domIsStreaming: false, currentTurnDurationSec: 2, turnAborted: true, turnAbortedMissingEnd: false });
    assert.equal(i.shadow.querySelector('.hud-turn-text').textContent, '本轮 2秒');
    send(5, { turnCount: 1, availability: 'cached', currentTurnDurationSec: 2 });
    assert.equal(i.turnClockTimer, 0);
    now += 5000; i.tickTurnClock();
    assert.equal(i.shadow.querySelector('.hud-turn-text').textContent, '本轮 2秒');
  } finally { f.cleanup(); }
});

it('mounts main, subagent and side-question HUDs independently even under the same named outer pane', () => {
  const f = fixture('antigravity');
  try {
    const main = f.w.document.querySelector('main');
    for (const [kind, id] of [['subagent', 'child'], ['side-question', 'btw']]) main.insertAdjacentHTML('beforeend',
      `<section data-testid="${kind}-tab-conversation" data-cascade-id="${id}"><div class="composer" data-codex-composer="true"><div data-composer-input contenteditable="true"></div></div></section>`);
    f.api.sync();
    assert.equal(f.api.instances.size, 3);
    assert.equal(new Set([...f.api.instances.values()].map(i => i.slotId)).size, 3);
    assert.deepEqual([...f.api.instances.values()].map(i => i.conversationId).sort(), ['btw', 'child', 'thread-1']);
    const child = [...f.api.instances.values()].find(i => i.conversationId === 'child');
    assert.equal(f.api.applyMetrics({ ...metrics, host: 'antigravity', paneSlotId: child.slotId }), false);
    assert.equal(f.api.applyMetrics({ ...metrics, host: 'antigravity', paneSlotId: child.slotId, conversationId: 'child', paneKind: 'subagent',
      activity: 'running', domIsStreaming: false, activeToolStepCount: 1, activeSubagents: 0 }), true);
    assert.ok(child.buttons.session.classList.contains('is-executing'));
    f.instance.showCap('session'); child.showCap('context');
    assert.equal(f.instance.open, null);
    assert.equal(child.open, 'context');
  } finally { f.cleanup(); }
});

it('freezes a DOM-first stop and starts the next turn without counting the idle gap', () => {
  const f = fixture('antigravity');
  try {
    let now = 10000;
    Object.defineProperty(f.w.performance, 'now', { value: () => now });
    const main = f.w.document.querySelector('main'), i = f.instance;
    main.insertAdjacentHTML('beforeend', '<button data-testid="input-cancel-button">Cancel</button>');
    const send = (seq, extra) => f.api.applyMetrics({ ...metrics, host: 'antigravity', turnCount: 1, stepCount: 3,
      currentTurnDurationSec: 10, activeSubagents: 0, activeModelStepCount: 0, activeToolStepCount: 0, activity: 'streaming', metricsSequence: seq, ...extra });
    send(1); now += 2000; i.tickTurnClock();
    main.querySelector('button').remove(); f.api.sync();
    assert.equal(i.turnClockTimer, 0); assert.ok(i.frozenClockSnapshot);
    now += 20000; i.tickTurnClock();
    assert.equal(i.shadow.querySelector('.hud-turn-text').textContent, '本轮 12秒');
    send(2, { activity: 'idle', currentTurnDurationSec: 12 });
    main.insertAdjacentHTML('beforeend', '<button data-testid="input-cancel-button">Cancel</button>');
    f.api.sync();
    assert.equal(Math.round(i.liveTurnSeconds()), 0);
    now += 3000; i.tickTurnClock();
    send(3, { turnCount: 2, stepCount: 4, currentTurnDurationSec: 1, activeModelStepCount: 1 });
    assert.equal(i.shadow.querySelector('.hud-turn-text').textContent, '本轮 3秒');
  } finally { f.cleanup(); }
});

it('ignores hidden and embedded stop buttons and reports a foreground approval wait', () => {
  const f = fixture('antigravity');
  try {
    const main = f.w.document.querySelector('main');
    main.insertAdjacentHTML('beforeend', '<div hidden><button data-testid="input-cancel-button">Stop</button></div><div data-testid="tool-call"><button data-testid="input-cancel-button">Stop</button></div>');
    assert.equal(f.api.probe.probePaneActivity(main).isStreaming, false);
    main.insertAdjacentHTML('beforeend', '<button data-testid="input-cancel-button">Cancel</button><span data-testid="ephemeral-tool-status">Waiting for your approval</span>');
    const waiting = f.api.probe.probePaneActivity(main);
    assert.equal(waiting.waitingApproval, true);
    assert.equal(waiting.isStreaming, false);
    main.querySelector('[data-testid="ephemeral-tool-status"]').textContent = 'Running command';
    assert.equal(f.api.probe.probePaneActivity(main).activityPhase, 'executing');
  } finally { f.cleanup(); }
});

it('keeps exact accessible summaries while rendering compact values and switching language live', () => {
  const f = fixture();
  try {
    const i = f.instance;
    f.api.applyMetrics({ ...metrics, activeSubagents: 0, totalTokens: 8312, contextUsedTokens: 8321, contextLimitTokens: 200000,
      stepCount: 17, averageTps: 12.3456, detail: { ...metrics.detail, tokens: { ...metrics.detail.tokens, output: 8312 } } });
    assert.equal(i.shadow.querySelector('.hud-tok-total').textContent, '8.3K tok');
    assert.equal(i.shadow.querySelector('#val-reasoning-tok').textContent, '800 / 7.51K tok');
    assert.match(i.popovers.tokens.getAttribute('data-exact-summary'), /total=8312/);
    assert.match(i.popovers.context.getAttribute('data-exact-summary'), /used=8321; capacity=200000/);
    assert.match(i.shadow.querySelector('#val-tps').getAttribute('aria-description'), /不含工具等待/);
    f.api.setLanguage('en-US');
    assert.equal(i.shadow.querySelector('.hud-turn-text').textContent, 'Turn 12s');
    assert.match(i.shadow.querySelector('#val-tps').getAttribute('aria-description'), /excludes tool wait/i);
    assert.equal(i.popovers.context.getAttribute('aria-label'), 'Context');
    f.api.applyMetrics({ ...metrics, metricsSequence: 2, availability: 'loading' });
    assert.equal(i.shadow.querySelector('.hud-turn-text').textContent, 'Loading…');
    assert.ok(i.shadow.querySelector('.is-skeleton'));
    f.api.applyMetrics({ ...metrics, metricsSequence: 3, availability: 'unavailable' });
    assert.equal(i.shadow.querySelector('.hud-tok-total').textContent, '—');
    assert.equal(i.popovers.tokens.hasAttribute('data-exact-summary'), false);
    assert.equal(i.shadow.querySelector('.is-skeleton'), null);
  } finally { f.cleanup(); }
});


it('keeps the current-turn model/tool breakdown live without mixing in earlier turns', () => {
  const f = fixture('antigravity');
  try {
    let now = 1000;
    Object.defineProperty(f.w.performance, 'now', { value: () => now });
    f.api.applyMetrics({ ...metrics, host: 'antigravity', activeSubagents: 0, activity: 'streaming', domIsStreaming: true,
      activeModelStepCount: 1, activeToolStepCount: 0, currentTurnModelDurationSeconds: 4, currentTurnToolDurationSeconds: 2,
      inFlightModelDurationSeconds: 1, detail: { ...metrics.detail, modelDurationSec: 80, toolDurationSec: 30 } });
    now += 3000; f.instance.tickTurnClock();
    const summary = f.instance.shadow.querySelector('#val-turn-dur');
    assert.equal(summary.getAttribute('aria-description'), '本轮模型用时 7秒，工具用时 2秒。');
    f.api.setLanguage('en');
    assert.equal(summary.getAttribute('aria-description'), 'Current turn: model 7s, tools 2s.');
  } finally { f.cleanup(); }
});
