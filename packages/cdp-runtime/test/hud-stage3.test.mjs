import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('../runtime/hud-widget.js', import.meta.url), 'utf8');
const selectors = JSON.parse(readFileSync(new URL('../selectors/codex.json', import.meta.url), 'utf8'));
function fixture(url = 'https://chatgpt.com/c/thread-1') {
  const dom = new JSDOM('<main data-thread-id="thread-1"><form data-codex-composer="true"><textarea id="prompt-textarea"></textarea></form><article></article></main>', { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  let now = 0, next = 0, seq = 0;
  const timeouts = new Map(), intervals = new Map();
  w.performance.now = () => now;
  w.setTimeout = (fn, ms) => { const id = ++next; timeouts.set(id, { fn, at: now + ms, ms }); return id; };
  w.clearTimeout = id => timeouts.delete(id);
  w.setInterval = (fn, ms) => { const id = ++next; intervals.set(id, { fn, ms }); return id; };
  w.clearInterval = id => intervals.delete(id);
  w.__GPTBOX_HUD_BOOT__ = { host: 'codex', selectors };
  w.eval(source);
  const api = w.__GPTBOX_HUD_V1__, inst = [...api.instances.values()][0];
  const f = { w, api, inst, timeouts, intervals,
    advance(ms) { now += ms; for (const [id, t] of [...timeouts]) if (t.at <= now) { timeouts.delete(id); t.fn(); } },
    apply(extra = {}) { return api.applyMetrics({ host: 'codex', paneSlotId: inst.slotId, conversationId: 'thread-1', sessionRevision: 1, metricsSequence: ++seq, activity: 'idle', turnCount: 1, currentTurnDurationSec: 0, ...extra }); },
    text(sel) { return inst.shadow.querySelector(sel).textContent; },
    close() { api.dispose(); w.close(); },
  };
  return f;
}

it('draws system, tool and output shares over max capacity/usage, preserving overflow text and message counts', () => {
  const f = fixture();
  try {
    f.apply({ contextFillRatio: 1.5, contextLimitTokens: 100, contextUsedTokens: 150, contextSegments: { sys: 30, tool: 45, msg: 75 } });
    assert.equal(f.text('#hud-txt-context'), '150%');
    assert.equal(f.inst.shadow.querySelector('#seg-sys').style.width, '20%');
    assert.equal(f.inst.shadow.querySelector('#seg-tool').style.width, '30%');
    assert.equal(f.inst.shadow.querySelector('#seg-msg').style.width, '50%');
    assert.equal(f.inst.shadow.querySelector('#hud-meter-sys').getAttribute('width'), '0');
    assert.equal(f.inst.shadow.querySelector('#hud-meter-tool').getAttribute('width'), '0');
    assert.equal(f.inst.shadow.querySelector('#hud-meter-msg').getAttribute('width'), '0');
    assert.equal(f.inst.shadow.querySelector('.fill').getAttribute('width'), '54');
    assert.equal(f.text('#val-seg-msg'), '75 tok');
    f.apply({ contextFillRatio: 2 });
    assert.equal(f.inst.shadow.querySelector('#seg-msg').style.width, '0%');
    assert.equal(f.inst.shadow.querySelector('.fill').getAttribute('width'), '54');
    f.apply({ contextFillRatio: 4, contextLimitTokens: 100, contextUsedTokens: 80, contextSegments: { sys: 300, tool: 200, msg: 0 } });
    const widths = ['sys', 'tool', 'msg'].map(id => Number(f.inst.shadow.querySelector('#hud-meter-' + id).getAttribute('width')));
    assert.deepEqual(widths, [0, 0, 0]);
    assert.equal(f.inst.shadow.querySelector('.fill').getAttribute('width'), '54');
  } finally { f.close(); }
});

it('distinguishes partially priced, all unpriced, zero and unknown costs', () => {
  const f = fixture();
  try {
    for (const [estimatedUsd, unpricedSteps, expected] of [[.86, 2, '≥ $0.86'], [0, 2, '—'], [null, 2, '—'], [0, 0, '$0'], [.86, 0, '~$0.86']]) {
      f.apply({ unpricedSteps, detail: { estimatedUsd, estimatedSavedUsd: .3 } });
      assert.equal(f.text('#val-est-cost'), expected);
      assert.equal(f.text('#val-cache-saved'), '~$0.3');
    }
  } finally { f.close(); }
});

it('uses reference compact bar and card counts and exposes exact counts separately', () => {
  const f = fixture();
  try {
    for (const [n, expected] of [[8310, '8.31K'], [999500, '1M'], [1234567890, '1.23B'], [1000, '1K'], [12.34, '12.3'], [0, '0']]) assert.equal(f.api.format.compactNumber(n), expected);
    f.apply({ totalTokens: 8310, contextUsedTokens: 8310, contextLimitTokens: 100000, peakContextTokens: 99999, detail: { tokens: { output: 8310, reasoningOutput: 1234, candidateOutput: 7076 } } });
    assert.equal(f.text('.hud-tok-total'), '8.3K tok');
    assert.equal(f.text('#pop-tokens-badge'), '8.31K tok');
    assert.equal(f.text('#val-output-tok'), '8.31K tok');
    assert.equal(f.text('#val-reasoning-tok'), '1.23K / 7.08K tok');
    assert.equal(f.text('#pop-ctx-capacity'), '8.31K / 100K');
  } finally { f.close(); }
});

it('leaves approval and a non-streaming main pane idle, including subagent-only work', () => {
  const f = fixture();
  try {
    const state = () => f.inst.shadow.querySelector('.hud-status-dot').className;
    for (const activity of ['running', 'streaming']) {
      f.apply({ activity, domIsStreaming: false, activeSubagents: 2 });
      assert.equal(state(), 'hud-status-dot');
    }
    f.apply({ activity: 'waiting_approval', domIsStreaming: false, activeSubagents: 2 });
    assert.match(state(), /waiting/);
    f.apply({ activity: 'waiting_approval', domIsStreaming: true });
    assert.match(state(), /waiting/);
    f.apply({ activity: 'streaming', domIsStreaming: true });
    assert.match(state(), /generating/);
    f.apply({ activity: 'running', domIsStreaming: true });
    assert.match(state(), /executing/);
    f.apply({ activity: 'streaming', activityPhase: 'executing', domIsStreaming: true });
    assert.match(state(), /executing/);
    f.apply({ activity: 'running' });
    assert.equal(state(), 'hud-status-dot', 'missing wire hint uses DOM, not backend activity');
    const stop = f.w.document.createElement('button'); stop.dataset.testid = 'stop-button';
    f.w.document.querySelector('form').append(stop);
    f.api.sync();
    assert.match(state(), /generating/, 'a foreground stop button without a tool indicator means model generation');
    stop.remove(); f.api.sync();
    assert.equal(state(), 'hud-status-dot');
  } finally { f.close(); }
});

it('leaves missing rates blank during generation, tool calls and agent waits', () => {
  const f = fixture();
  try {
    for (const extra of [
      { activity: 'streaming', domIsStreaming: true },
      { activity: 'running', activeToolStepCount: 1 },
      { activity: 'running', waitingForAgent: true },
      { activity: 'idle', activeSubagents: 2 },
      { activity: 'waiting_approval' },
      { availability: 'cached' },
      { tokensPerSecond: NaN, averageTps: -1, latestTps: Infinity },
    ]) {
      f.apply({ currentTurnDurationSec: 90, ...extra });
      assert.equal(f.text('.hud-speed'), ' · —');
      assert.equal(f.text('#val-tps'), '—');
      assert.equal(f.text('#val-tps-latest'), '—');
      assert.match(f.inst.popovers.session.dataset.exactSummary, /tps=—;/);
      assert.match(f.inst.buttons.session.getAttribute('aria-label'), / · —/);
    }
    f.api.setLanguage('en-US');
    f.apply({ activity: 'streaming', latestTps: 23.5 });
    assert.equal(f.text('.hud-speed'), ' · —');
    assert.equal(f.text('#val-tps-latest'), '23.5 tok/s');
    assert.doesNotMatch(f.inst.buttons.session.getAttribute('aria-label'), /Measuring|Calculating/);
    assert.match(f.inst.shadow.querySelector('#val-tps').title, /no timed output/i);
  } finally { f.close(); }
});

it('uses measured turn rates consistently across the bar, details, accessibility and clock ticks', () => {
  const f = fixture();
  try {
    const speed = f.inst.shadow.querySelector('#val-tps');
    const latest = f.inst.shadow.querySelector('#val-tps-latest');
    const label = () => f.inst.buttons.session.getAttribute('aria-label');
    f.apply({ activity: 'streaming', domIsStreaming: true, speedSource: 'message',
      tokensPerSecond: 12.3456, averageTps: 91, latestTps: 0.004 });
    assert.equal(f.text('.hud-speed'), ' · 12.35 tok/s');
    assert.equal(speed.textContent, '12.35 tok/s');
    assert.equal(latest.textContent, '<0.01 tok/s');
    assert.match(speed.title, /正文.*不含工具等待/);
    assert.equal(speed.title, speed.getAttribute('aria-description'));
    assert.match(latest.title, /最近.*正文/);
    assert.match(label(), /12\.35\/秒/);
    f.advance(1000);
    f.inst.tickTurnClock();
    assert.match(label(), /12\.35\/秒/);
    assert.match(f.inst.popovers.session.dataset.exactSummary, /tps=12\.3456; latestTps=0\.004;/);
    f.api.setLanguage('en-US');
    assert.match(label(), /12\.35\/s/);
    assert.match(speed.title, /reply text/i);
    f.apply({ speedSource: 'stream', tokensPerSecond: 136.456, latestTps: 96.4 });
    assert.equal(f.text('.hud-speed'), ' · 136.46 tok/s');
    assert.match(speed.title, /streaming/i);
    assert.match(latest.title, /streaming/i);
    f.apply({ activity: 'running', detail: { averageTps: 7.036, latestTps: 4 } });
    assert.equal(f.text('.hud-speed'), ' · 7.04 tok/s');
    assert.equal(speed.textContent, '7.04 tok/s');
    assert.equal(latest.textContent, '4 tok/s');
    assert.match(label(), /7\.04\/s/);
    assert.match(f.inst.popovers.session.dataset.exactSummary, /tps=7\.036;/);
    f.apply({ availability: 'loading' });
    assert.equal(speed.title, '');
    assert.equal(latest.hasAttribute('aria-description'), false);
  } finally { f.close(); }
});

it('samples three monotonic clocks at 250ms, repaints only changed whole seconds and freezes inactive phases', () => {
  const f = fixture();
  try {
    f.apply({ activity: 'streaming', domIsStreaming: true, currentTurnDurationSec: 12, detail: { modelDurationSec: 9, toolDurationSec: 3 } });
    assert.equal(f.intervals.get(f.inst.turnClockTimer).ms, 250);
    assert.equal(f.text('.hud-speed'), ' · —');
    const observer = new f.w.MutationObserver(() => {});
    observer.observe(f.inst.shadow, { subtree: true, attributes: true, childList: true, characterData: true });
    f.advance(250); assert.equal(f.inst.tickTurnClock(), false);
    assert.equal(observer.takeRecords().length, 0);
    f.advance(250); assert.equal(f.inst.tickTurnClock(), true);
    assert.equal(f.text('.hud-turn-text'), '本轮 13秒');
    assert.equal(f.text('#val-model-dur'), '10秒');
    assert.equal(f.text('#val-tool-dur'), '3秒');
    f.advance(500); assert.equal(f.inst.tickTurnClock(), false);
    f.apply({ activity: 'running', domIsStreaming: true, currentTurnDurationSec: 12, activeModelStepCount: 0, activeToolStepCount: 3, detail: { modelDurationSec: 9, toolDurationSec: 3 } });
    f.advance(1000); f.inst.tickTurnClock();
    assert.equal(f.text('#val-model-dur'), '10秒');
    assert.equal(f.text('#val-tool-dur'), '4秒', 'parallel tools use wall clock rate 1');
    f.apply({ activity: 'running', domIsStreaming: false, activeSubagents: 2, currentTurnDurationSec: 12, detail: { modelDurationSec: 9, toolDurationSec: 3 } });
    f.advance(1000); f.inst.tickTurnClock();
    assert.equal(f.text('.hud-turn-text'), '本轮 15秒');
    assert.equal(f.text('#val-model-dur'), '10秒');
    assert.equal(f.text('#val-tool-dur'), '4秒');
    const mark = f.inst.turnHighWaterMark;
    f.apply({ activity: 'waiting_approval', currentTurnDurationSec: 15, detail: { modelDurationSec: 10, toolDurationSec: 4 } });
    assert.equal(f.inst.turnClockTimer, 0);
    assert.equal(f.text('.hud-speed'), ' · —');
    assert.ok(f.inst.turnHighWaterMark, 'approval freezes the turn instead of settling it');
    assert.equal(f.inst.turnHighWaterMark.turns, mark.turns);
    assert.ok(f.inst.turnHighWaterMark.seconds >= mark.seconds);
    f.apply({ activity: 'streaming', domIsStreaming: true, currentTurnDurationSec: 15, detail: { modelDurationSec: 10, toolDurationSec: 4 } });
    assert.ok(f.inst.turnClockTimer, 'the same turn resumes after approval');
    assert.equal(f.inst.turnHighWaterMark.turns, mark.turns);
    assert.match(f.text('.hud-turn-text'), /本轮 1[5-9]秒/);
    observer.disconnect();
  } finally { f.close(); }
});

it('keeps composer focus, delays hover 90/150ms, and cancels pending hovers when pinning or closing', () => {
  const f = fixture();
  try {
    const input = f.w.document.querySelector('textarea'); input.focus();
    for (const type of ['pointerdown', 'mousedown']) {
      const e = new f.w.MouseEvent(type, { bubbles: true, cancelable: true });
      f.inst.buttons.session.dispatchEvent(e); assert.equal(e.defaultPrevented, true);
      assert.equal(f.w.document.activeElement, input);
    }
    const enter = id => f.inst.buttons[id].dispatchEvent(new f.w.MouseEvent('mouseenter'));
    enter('session'); f.advance(89); assert.equal(f.inst.open, null);
    f.advance(1); assert.equal(f.inst.open, 'session');
    f.inst.buttons.session.dispatchEvent(new f.w.MouseEvent('mouseleave'));
    f.advance(149); assert.equal(f.inst.open, 'session');
    f.advance(1); assert.equal(f.inst.open, null);
    enter('session'); f.inst.buttons.tokens.click(); f.advance(90);
    assert.equal(f.inst.open, 'tokens'); assert.equal(f.inst.pinned, 'tokens');
    enter('context'); f.advance(100); assert.equal(f.inst.open, 'tokens');
    f.inst.close(); enter('context'); f.inst.close(); f.advance(100); assert.equal(f.inst.open, null);
  } finally { f.close(); }
});

it('parses modern color spaces and refuses low-contrast native themes including alpha text', () => {
  const f = fixture();
  try {
    const { parseCssColor, contrastRatio } = f.api.theme;
    for (const value of ['#fff', '#ffffffff', 'rgb(100% 100% 100% / 1)', 'hsl(0turn 0% 100%)', 'oklab(100% 0 0)', 'oklch(1 0 0)', 'color(srgb 1 1 1)', 'color(srgb-linear 1 1 1)']) {
      const c = parseCssColor(value); assert.ok(c && c.r > 254 && c.g > 254 && c.b > 254, value);
    }
    for (const value of ['#f008', 'rgba(255,0,0,.5)', 'hsl(360deg 100% 50% / 50%)', 'hsl(6.283185307179586rad 100% 50%)', 'oklab(.62795536 .22486306 .1258463)', 'oklch(.62795536 .25768331 29.2338852)']) {
      const c = parseCssColor(value); assert.ok(c && c.r > 254 && c.g < 1 && c.b < 1, value);
    }
    assert.ok(Math.abs(parseCssColor('color(srgb-linear .21404114 0 0)').r - 127.5) < .01);
    for (const value of ['oklch(bogus 0 0)', 'rgb(12px 0 0)', '#fffff', 'color(unknown 1 0 0)', 'oklab(.5 0 0 / .5 / .5)']) assert.equal(parseCssColor(value), null);
    assert.ok(Math.abs(contrastRatio(parseCssColor('#000'), parseCssColor('#fff')) - 21) < .001);
    const style = f.w.document.querySelector('form').style;
    const set = (name, value) => style.setProperty('--' + name, value);
    set('background', 'oklch(1 0 0)'); set('card', '#fff'); set('foreground', '#000'); set('secondary-foreground', '#666'); set('muted-foreground', '#999');
    f.api.sync(); assert.equal(f.inst.root.dataset.themeSync, 'native');
    set('foreground', 'rgb(0 0 0 / .1)'); f.api.sync();
    assert.equal(f.inst.root.dataset.themeSync, undefined);
    assert.equal(f.inst.root.style.getPropertyValue('--hud-text-primary'), '');
    set('foreground', '#000'); set('secondary-foreground', '#aaa'); f.api.sync();
    assert.equal(f.inst.root.dataset.themeSync, undefined);
    set('secondary-foreground', ''); set('muted-foreground', '#bbb'); f.api.sync();
    assert.equal(f.inst.root.dataset.themeSync, undefined);
    set('background', 'oklab(0.1 0 0)'); set('card', 'oklab(0.15 0 0)'); set('foreground', '#fff'); set('secondary-foreground', '#ccc'); set('muted-foreground', '#999');
    f.api.sync(); assert.equal(f.inst.root.dataset.themeSync, 'native'); assert.equal(f.inst.root.dataset.theme, 'dark');
  } finally { f.close(); }
});

it('blocks Codex onboarding, browser and preview routes including SPA hash/initialRoute forms', () => {
  assert.equal(selectors.i18n, false);
  for (const route of ['onboarding', 'browser', 'preview']) for (const url of ['https://chatgpt.com/' + route, 'app://-/index.html?initialRoute=/' + route, 'app://-/index.html#/' + route]) {
    const f = fixture(url);
    try { assert.equal(f.api.instances.size, 0, url); } finally { f.close(); }
  }
});

it('tiers DOM observation at 140/60/20ms, ignores own writes and promotes urgent pending work', async () => {
  const f = fixture();
  try {
    await Promise.resolve(); f.timeouts.clear();
    const article = f.w.document.querySelector('article');
    article.textContent = 'stream'; await Promise.resolve();
    assert.ok([...f.timeouts.values()].some(t => t.ms === 140));
    article.setAttribute('class', 'message'); await Promise.resolve();
    assert.ok([...f.timeouts.values()].some(t => t.ms === 60));
    const stop = f.w.document.createElement('button'); stop.dataset.testid = 'stop-button';
    f.w.document.querySelector('form').append(stop); await Promise.resolve();
    assert.ok([...f.timeouts.values()].some(t => t.ms === 20));
    assert.equal(f.timeouts.size, 1);
    f.advance(20); await Promise.resolve(); f.timeouts.clear();
    f.inst.root.setAttribute('data-theme', 'dark'); await Promise.resolve();
    assert.equal(f.timeouts.size, 0);
  } finally { f.close(); }
});


it('catches all three clocks up after hiding and drops unknown timings and pending work on reset', () => {
  const f = fixture();
  try {
    f.apply({ activity: 'running', domIsStreaming: true, currentTurnDurationSec: 10, activeModelStepCount: 2, activeToolStepCount: 2, detail: { modelDurationSec: 5, toolDurationSec: 3 } });
    let hidden = true;
    Object.defineProperty(f.w.document, 'hidden', { configurable: true, get: () => hidden });
    f.w.document.dispatchEvent(new f.w.Event('visibilitychange'));
    f.advance(4000); assert.equal(f.inst.tickTurnClock(), false);
    assert.equal(f.text('#val-model-dur'), '5秒');
    hidden = false; f.w.document.dispatchEvent(new f.w.Event('visibilitychange'));
    assert.equal(f.text('.hud-turn-text'), '本轮 14秒');
    assert.equal(f.text('#val-model-dur'), '9秒');
    assert.equal(f.text('#val-tool-dur'), '7秒');
    f.apply({ activity: 'running', domIsStreaming: true, currentTurnDurationSec: 14, modelTimingKnown: false, detail: { modelDurationSec: 0, toolDurationSec: null } });
    f.advance(1000); f.inst.tickTurnClock();
    assert.equal(f.text('#val-model-dur'), '—');
    assert.equal(f.text('#val-tool-dur'), '—');
    f.inst.buttons.session.dispatchEvent(new f.w.MouseEvent('mouseenter'));
    f.api.dispose(); f.advance(1000);
    assert.equal(f.inst.open, null); assert.equal(f.intervals.size, 0); assert.equal(f.timeouts.size, 0);
  } finally { f.close(); }
});
