import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { ANTIGRAVITY, CODEX, CURSOR } from '../src/hosts.ts';

const source = readFileSync(new URL('../runtime/hud-widget.js', import.meta.url), 'utf8');
const chatgpt = 'app://-/index.html';
const workbench = 'vscode-file://vscode-app/Applications/Cursor.app/Contents/Resources/app/out/vs/code/electron-browser/workbench/workbench.html';

function boot(markup, { host, selectors, url, before }) {
  const dom = new JSDOM(markup, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  before?.(w);
  w.__OMNIBOX_HUD_BOOT__ = { host, selectors };
  w.eval(source);
  return { w, api: w.__OMNIBOX_HUD_V1__, close() { w.__OMNIBOX_HUD_V1__?.dispose(); w.close(); } };
}

const rect = (left, top, width, height) => ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON() {} });
function sizeOf(w, selector, r) {
  for (const el of w.document.querySelectorAll(selector)) el.getBoundingClientRect = () => r;
}
function clippingAncestors(w, node) {
  const out = [];
  for (let el = node.parentElement; el && el.tagName !== 'MAIN'; el = el.parentElement) {
    const cs = w.getComputedStyle(el);
    if (cs.display === 'contents' || /auto|scroll|hidden|clip/.test([cs.overflow, cs.overflowX, cs.overflowY].join(' '))) out.push(el);
  }
  return out;
}

function capsules(inst) {
  return [...inst.shadow.querySelectorAll('button.capsule')];
}

it('mounts ChatGPT.app HUD as a sibling below an overflow-hidden composer form', () => {
  const live = boot(
    '<main><form data-codex-composer="true" style="display:flex;flex-direction:column;overflow:hidden">' +
      '<div class="inner" style="overflow:hidden"><textarea id="prompt-textarea"></textarea></div>' +
    '</form></main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try {
    const { w, api } = live;
    assert.equal(api.instances.size, 1);
    const inst = [...api.instances.values()][0];
    const form = w.document.querySelector('form');
    assert.equal(inst.root.previousElementSibling, form);
    assert.equal(inst.root.parentElement, w.document.querySelector('main'));
    assert.equal(form.querySelector('[data-omnibox-hud]'), null);
    assert.equal(w.document.querySelector('textarea [data-omnibox-hud], textarea + [data-omnibox-hud]'), null);
    assert.equal(capsules(inst).length, 3);
    assert.ok(capsules(inst).every(el => !el.classList.contains('is-skeleton')));
    assert.equal(inst.shadow.querySelector('.hud-turn-text').textContent, '新对话');
    assert.equal(api.applyMetrics({
      host: 'codex', paneSlotId: inst.slotId, conversationId: inst.conversationId || '',
      sessionRevision: 1, metricsSequence: 1, activity: 'idle', turnCount: 1,
    }), false);
    assert.equal(inst.shadow.querySelector('.hud-turn-text').textContent, '新对话');
  } finally { live.close(); }
});

it('does not mount on an unmarked generic form textarea', () => {
  const live = boot(
    '<main><form style="overflow:hidden"><textarea></textarea></form></main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try {
    const { w, api } = live;
    assert.equal(api.instances.size, 0);
    assert.equal(w.document.querySelector('[data-omnibox-hud]'), null);
  } finally { live.close(); }
});

it('keeps Canvas and settings forms out of the Codex HUD', () => {
  const live = boot(
    '<main>' +
      '<section data-testid="canvas"><div data-codex-composer="true" class="ProseMirror" contenteditable="true"></div></section>' +
      '<div data-testid="settings"><form><textarea>prefs</textarea></form></div>' +
      '<form data-composer-input><div data-codex-composer="true" class="ProseMirror" contenteditable="true"></div></form>' +
    '</main>',
    { host: 'codex', selectors: CODEX.selectors, url: 'https://chatgpt.com/c/thread-1' },
  );
  try {
    const { w, api } = live;
    assert.equal(api.instances.size, 1);
    const inst = [...api.instances.values()][0];
    assert.equal(inst.root.previousElementSibling, w.document.querySelector('form[data-composer-input]'));
    assert.equal(w.document.querySelector('[data-testid="canvas"] [data-omnibox-hud]'), null);
    assert.equal(w.document.querySelector('[data-testid="settings"] [data-omnibox-hud]'), null);
  } finally { live.close(); }
});

it('mounts Cursor HUD on composer-input-container without composer-bar or aislash', () => {
  const live = boot(
    '<div class="composer-input-container" data-composer-id="room">' +
      '<div contenteditable="true" class="prompt">ask</div>' +
    '</div>',
    { host: 'cursor-grok', selectors: CURSOR.selectors, url: workbench },
  );
  try {
    const { w, api } = live;
    assert.equal(api.instances.size, 1);
    const inst = [...api.instances.values()][0];
    assert.equal(capsules(inst).length, 3);
    assert.equal(inst.root.previousElementSibling, w.document.querySelector('.composer-input-container'));
    assert.ok(capsules(inst).every(el => el.classList.contains('is-skeleton')));
  } finally { live.close(); }
});

it('mounts Cursor HUD beside monaco and ignores monaco and terminal internals', () => {
  const live = boot(
    '<div class="workbench">' +
      '<div class="monaco-editor"><div class="aislash-editor-input" contenteditable="true">code</div><textarea>src</textarea></div>' +
      '<div class="xterm"><div class="aislash-editor-input" contenteditable="true">shell</div></div>' +
      '<div class="glass-composer" data-composer-id="agent"><div data-testid="agent-input" contenteditable="true">hello</div></div>' +
    '</div>',
    { host: 'cursor-grok', selectors: CURSOR.selectors, url: workbench },
  );
  try {
    const { w, api } = live;
    assert.equal(api.instances.size, 1);
    const inst = [...api.instances.values()][0];
    assert.equal(inst.root.previousElementSibling, w.document.querySelector('.glass-composer'));
    assert.equal(w.document.querySelector('.monaco-editor [data-omnibox-hud]'), null);
    assert.equal(w.document.querySelector('.xterm [data-omnibox-hud]'), null);
  } finally { live.close(); }
});

it('uses the outermost composer-bar rather than the inner full-input-box', () => {
  const live = boot(
    '<div class="composer-bar" data-composer-id="room" style="overflow:hidden;display:flex;flex-direction:column">' +
      '<div class="full-input-box" style="overflow:hidden"><div class="aislash-editor-input" contenteditable="true">Plan</div></div>' +
    '</div>',
    { host: 'cursor-grok', selectors: CURSOR.selectors, url: workbench },
  );
  try {
    const { w, api } = live;
    const inst = [...api.instances.values()][0];
    assert.equal(inst.root.previousElementSibling, w.document.querySelector('.composer-bar'));
    assert.equal(w.document.querySelector('.full-input-box [data-omnibox-hud]'), null);
  } finally { live.close(); }
});

// Live ChatGPT.app (app://-/index.html): two background tabs keep mounted
// ProseMirror editors (0x0 / display:none) next to the one visible composer.
const hiddenTabs =
  '<div class="tab-a"><div class="Frame-AAAAAA" style="overflow:auto"><div class="ComposerLayoutInput-AAAAAA" data-composer-input="" style="overflow:auto">' +
    '<div data-codex-composer="true" class="ProseMirror" contenteditable="true" id="hidden-a"></div></div></div></div>' +
  '<div class="tab-b" style="display:none"><div class="ComposerLayoutInput-BBBBBB" data-composer-input="">' +
    '<div data-codex-composer="true" class="ProseMirror" contenteditable="true" id="hidden-b"></div></div></div>';

function liveChain(order) {
  const shells = [
    ['Frame-HWLnAH', 'overflow:auto', ''],
    ['ComposerLayoutInput-KwIAr_', 'overflow:auto', ' data-composer-input=""'],
    ['contents', 'display:contents', ''],
    ['FooterInput-ZEeVOK', '', ''],
    ['ComposerLayoutFooter-_8IVRO', 'overflow:visible', ''],
    ['ComposerLayoutBody-uBBf1A', 'overflow:visible', ''],
  ];
  const list = order === 'outer-first' ? shells : [...shells].reverse();
  return list.map(([cls, style, attr]) => '<div class="' + cls + '" style="' + style + '"' + attr + '>').join('') +
    '<div data-codex-composer="true" class="ProseMirror" contenteditable="true" id="live"></div>' + '</div>'.repeat(list.length);
}

function bootLive(order) {
  return boot(
    '<main><div class="thread-scroller" style="overflow-y:auto">' + hiddenTabs + liveChain(order) + '</div></main>',
    {
      host: 'codex', selectors: CODEX.selectors, url: chatgpt,
      before(w) {
        sizeOf(w, '.thread-scroller', rect(0, 0, 800, 700));
        sizeOf(w, '#hidden-b', rect(32, 560, 736, 40)); // display:none must win even with stale geometry
        sizeOf(w, '[class*="Frame-HWLnAH"], [class*="ComposerLayoutInput-KwIAr_"]', rect(32, 556, 736, 104));
        sizeOf(w, '[class*="ComposerLayoutFooter-"], [class*="ComposerLayoutBody-"]', rect(32, 560, 736, 96));
        sizeOf(w, '#live', rect(32, 566, 736, 40));
      },
    },
  );
}

it('mounts exactly one ChatGPT.app HUD on the visible composer and skips hidden tab editors', () => {
  const live = bootLive('outer-first');
  try {
    const { w, api } = live;
    assert.deepEqual(Array.from(api.probe.findComposers(), el => el.id), ['live']);
    assert.equal(api.instances.size, 1);
    const inst = [...api.instances.values()][0];
    assert.equal(w.document.querySelector('.tab-a [data-omnibox-hud], .tab-b [data-omnibox-hud]'), null);
    assert.equal(api.probe.composerSurface(w.document.querySelector('#live')).className, 'ComposerLayoutFooter-_8IVRO');
    // Climbs out of display:contents and both overflow:auto input frames, but
    // never past the tall conversation scroller that also holds the thread.
    const frame = w.document.querySelector('.Frame-HWLnAH');
    assert.equal(inst.root.previousElementSibling, frame);
    assert.equal(inst.root.parentElement, w.document.querySelector('.thread-scroller'));
    assert.deepEqual(clippingAncestors(w, inst.root).map(el => el.className), ['thread-scroller']);
    api.sync();
    assert.equal(inst.root.previousElementSibling, frame, 'remount is stable once the dock sits in the scroller');
    assert.equal(capsules(inst).length, 3);
  } finally { live.close(); }
});

it('mounts below the composer footer when the layout wrappers nest the other way round', () => {
  const live = bootLive('inner-first');
  try {
    const { w, api } = live;
    assert.equal(api.instances.size, 1);
    const inst = [...api.instances.values()][0];
    assert.equal(inst.root.previousElementSibling, w.document.querySelector('.ComposerLayoutFooter-_8IVRO'));
    assert.equal(w.document.querySelector('.Frame-HWLnAH [data-omnibox-hud], .contents [data-omnibox-hud]'), null);
    assert.deepEqual(clippingAncestors(w, inst.root).map(el => el.className), ['thread-scroller']);
  } finally { live.close(); }
});

it('keeps every composer when the renderer has no layout at all (unit DOM)', () => {
  const live = boot(
    '<main>' + hiddenTabs.replace(' style="display:none"', '') + '<form data-codex-composer="true"><textarea id="prompt-textarea"></textarea></form></main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try {
    assert.deepEqual(Array.from(live.api.probe.findComposers(), el => el.id), ['hidden-a', 'hidden-b', 'prompt-textarea']);
  } finally { live.close(); }
});

it('prioritises the live ChatGPT.app layout classes in the Codex surface manifest', () => {
  const live = boot('<main></main>', { host: 'codex', selectors: CODEX.selectors, url: chatgpt });
  try {
    const parts = Array.from(live.api.probe.splitSelectorList(CODEX.selectors.composer.surface));
    assert.deepEqual(parts.slice(0, 4), ['[class*="ComposerLayoutFooter-"]', '[class*="ComposerLayoutBody-"]', '[class*="FooterInput-"]', '[data-composer-input]']);
    assert.ok(parts.includes('form:has([contenteditable="true"])'));
    assert.equal(CODEX.selectors.i18n, false);
  } finally { live.close(); }
});

function clockFixture(host) {
  const live = boot(
    '<main data-thread-id="thread-1" data-cascade-id="thread-1" data-pane-id="pane"><div class="composer" data-codex-composer="true"><div data-composer-input contenteditable="true"></div></div></main>',
    {
      host, url: 'https://chatgpt.com/c/thread-1',
      selectors: { composer: { inputBox: '[data-composer-input]', surface: '.composer' }, pane: { main: 'main', slotAttr: host === 'codex' ? 'data-thread-id' : 'data-cascade-id' }, exclude: [] },
      before(w) {
        w.__now = 10_000;
        Object.defineProperty(w.performance, 'now', { configurable: true, value: () => w.__now });
      },
    },
  );
  const inst = [...live.api.instances.values()][0];
  const packet = (seq, extra) => ({ host, paneSlotId: 'pane', conversationId: 'thread-1', sessionRevision: 1, metricsSequence: seq,
    activity: 'running', turnCount: 3, currentTurnDurationSec: 12, totalTokens: 1000, ...extra });
  return { ...live, inst, packet, turn: () => inst.shadow.querySelector('.hud-turn-text').textContent,
    card: () => inst.popovers.session.querySelector('[data-live="turn"]').textContent };
}

it('ticks the running turn duration every second between backend packets without going backwards', () => {
  const f = clockFixture('codex');
  try {
    const { w, api, inst } = f;
    assert.equal(api.applyMetrics(f.packet(1)), true);
    assert.equal(f.turn(), '本轮 12秒');
    assert.ok(inst.turnClockTimer, 'clock armed while running');
    w.__now += 1000; assert.equal(inst.tickTurnClock(), true);
    assert.equal(f.turn(), '本轮 13秒'); assert.equal(f.card(), '13秒');
    assert.match(inst.buttons.session.getAttribute('aria-label'), /13秒/);
    w.__now += 400; assert.equal(inst.tickTurnClock(), false, 'no repaint inside the same second');
    w.__now += 1600; inst.tickTurnClock();
    assert.equal(f.turn(), '本轮 15秒');
    api.applyMetrics(f.packet(2, { currentTurnDurationSec: 13.5 })); // lagging backend
    assert.equal(f.turn(), '本轮 15秒'); assert.equal(f.card(), '15秒');
    api.applyMetrics(f.packet(3, { activity: 'streaming', currentTurnDurationSec: 30 })); // backend ahead: catch up
    assert.equal(f.turn(), '本轮 30秒');
    w.__now += 1000; inst.tickTurnClock(); assert.equal(f.turn(), '本轮 31秒');
    api.applyMetrics(f.packet(4, { turnCount: 4, currentTurnDurationSec: 1 })); // next turn restarts
    assert.equal(f.turn(), '本轮 1秒');
    api.applyMetrics(f.packet(5, { turnCount: 4, activity: 'idle', currentTurnDurationSec: 2.4 }));
    assert.equal(f.turn(), '本轮 2秒', 'idle backend value is authoritative');
    assert.equal(inst.turnClockTimer, 0); assert.equal(inst.turnClock, null);
    w.__now += 5000; assert.equal(inst.tickTurnClock(), false); assert.equal(f.turn(), '本轮 2秒');
  } finally { f.close(); }
});

it('pauses the turn clock while hidden, catches up on return and stops on clear and dispose', () => {
  const f = clockFixture('codex');
  try {
    const { w, api, inst } = f;
    api.applyMetrics(f.packet(1, { activity: 'waiting_approval' }));
    assert.equal(inst.turnClockTimer, 0, 'approval waits do not tick');
    api.applyMetrics(f.packet(2));
    assert.ok(inst.turnClockTimer);
    let hidden = true;
    Object.defineProperty(w.document, 'hidden', { configurable: true, get: () => hidden });
    w.document.dispatchEvent(new w.Event('visibilitychange'));
    assert.equal(inst.turnClockTimer, 0);
    w.__now += 7000;
    assert.equal(inst.tickTurnClock(), false); assert.equal(f.turn(), '本轮 12秒');
    hidden = false; w.document.dispatchEvent(new w.Event('visibilitychange'));
    assert.ok(inst.turnClockTimer); assert.equal(f.turn(), '本轮 19秒');
    assert.ok(inst.clear({ sessionRevision: 2, metricsSequence: 1 }));
    assert.equal(inst.turnClockTimer, 0); assert.equal(inst.turnClock, null);
    api.applyMetrics(f.packet(1, { sessionRevision: 3 }));
    assert.ok(inst.turnClockTimer);
    api.dispose();
    assert.equal(inst.turnClockTimer, 0);
  } finally { f.close(); }
});

it('paints the GravityBox session, usage and context cards from rich fields', () => {
  const f = clockFixture('codex');
  try {
    const { api, inst } = f;
    assert.equal(api.applyMetrics(f.packet(1, {
      activity: 'idle', turnCount: 4, currentTurnDurationSec: 6, tokensPerSecond: 40, activeSubagents: 2,
      totalTokens: 12400, cacheHitRatio: 0.87, contextFillRatio: 0.64, contextIsApproximate: true,
      modelShortName: 'gpt-6', compactionCount: 2, subagentCount: 2, sessionRole: 'subagent',
      sessionStatusNote: '子智能体仍在运行', contextUsedTokens: 64000, contextLimitTokens: 100000,
      peakContextTokens: 88000, contextSegments: { sys: 30000, tool: 20000, msg: 14000 }, lastStepCacheHitRatio: 0.42,
      detail: {
        ttftSec: 1.2, modelDurationSec: 9, toolDurationSec: 3, latestTtftSec: 0.4, latestTps: 55, stepCount: 9,
        tokens: { uncachedInput: 1200, cacheRead: 8000, cacheWrite: 500, output: 2700, reasoningOutput: 800, candidateOutput: 2700 },
        estimatedUsd: 0.12, estimatedSavedUsd: 0.04, usedModels: ['gpt-6', 'gpt-6-mini'],
        modelStages: [
          { modelDisplayName: 'gpt-6-mini', hasUsageData: true, usedRatio: 0.2, compactionCount: 1, isActive: false },
          { modelDisplayName: 'gpt-6', hasUsageData: true, usedRatio: 0.64, compactionCount: 2, isActive: true, usedTokens: 64000, capacityTokens: 100000 },
        ],
      },
    })), true);
    const s = inst.shadow;
    assert.equal(s.querySelector('.hud-speed').textContent, ' · 40 tok/s');
    assert.equal(s.querySelector('.hud-subagent-tag').hidden, false);
    assert.equal(s.querySelectorAll('.hud-subagent-icon circle').length, 3);
    assert.equal(s.querySelector('.hud-subagent-count').textContent, '2');
    assert.equal(inst.buttons.session.classList.contains('is-executing'), false);
    assert.equal(s.querySelector('#pop-session-badge').textContent, '4 轮 · 9 步');
    const session = s.querySelector('#hud-popover-session').textContent;
    assert.match(session, /模型耗时9秒/);
    assert.match(session, /工具耗时3秒/);
    assert.match(session, /首字延迟1\.2秒/);
    assert.match(session, /输出速率40 tok\/s/);
    assert.match(session, /本轮耗时6秒/);
    assert.match(session, /最近首字延迟0\.4秒/);
    assert.match(session, /最近输出速率55 tok\/s/);
    assert.match(session, /子智能体状态2 个运行中/);
    assert.equal(s.querySelector('#hud-session-status-note').hidden, false);
    assert.equal(s.querySelector('#hud-session-status-note').textContent, '子智能体仍在运行');
    const tokens = s.querySelector('#hud-popover-tokens').textContent;
    assert.match(tokens, /缓存命中率87%/);
    assert.match(tokens, /未缓存输入/);
    assert.match(tokens, /缓存读取/);
    assert.match(tokens, /缓存写入500/);
    assert.match(tokens, /输出 Token/);
    assert.match(tokens, /思考 \/ 回复/);
    assert.match(tokens, /推理用量[\s\S]*800 \/ 2\.7K tok/);
    assert.match(tokens, /等效 API 费用~\$0\.12/);
    assert.match(tokens, /缓存节省~\$0\.04/);
    assert.equal(s.querySelector('#pop-ctx-role').hidden, true);
    assert.equal(s.querySelector('#pop-ctx-capacity').textContent, '64K / ~100K');
    assert.equal(s.querySelector('#seg-sys').style.width, '30%');
    assert.equal(s.querySelector('#seg-tool').style.width, '20%');
    assert.equal(s.querySelector('#seg-msg').style.width, '14%');
    assert.equal(s.querySelectorAll('.hud-legend-dot').length, 3);
    assert.equal(s.querySelector('#val-ctx-peak').textContent, '88K tok');
    assert.equal(s.querySelector('#val-ctx-compactions').textContent, '2 次');
    assert.equal(s.querySelector('#val-ctx-model').textContent, 'gpt-6');
    assert.equal(s.querySelector('#val-ctx-step-cache').textContent, '42%');
    assert.equal(s.querySelector('#hud-ctx-stages-wrap').hidden, false);
    assert.equal(s.querySelectorAll('.hud-stage-item').length, 1);
    assert.equal(s.querySelector('.hud-stage-item.is-active'), null);
    assert.equal(s.querySelector('#row-cache-write').hidden, false);
    api.applyMetrics(f.packet(2, {
      activity: 'running', domIsStreaming: true, activeSubagents: 0, subagentCount: 3, tokensPerSecond: 10,
      detail: { tokens: { cacheWrite: 0, output: 1, reasoningOutput: 0 }, estimatedUsd: 0, estimatedSavedUsd: 0 },
      contextSegments: null, modelStages: [], compactionCount: 0, modelShortName: 'gpt-6',
    }));
    assert.equal(inst.buttons.session.classList.contains('is-executing'), true);
    assert.equal(s.querySelector('.hud-status-dot').classList.contains('executing'), true);
    assert.equal(s.querySelector('.hud-subagent-tag').hidden, true);
    assert.equal(s.querySelector('.hud-subagent-count').textContent, '');
    assert.match(s.querySelector('#val-subagent-status').textContent, /已调度 3 个/);
    assert.equal(s.querySelector('#row-cache-write').hidden, true);
    assert.equal(s.querySelector('#row-reasoning-tok').hidden, true);
    assert.equal(s.querySelector('#hud-ctx-stages-wrap').hidden, true);
  } finally { f.close(); }
});

it('reads ChatGPT.app thread ids from routes, attributes and the active sidebar', () => {
  const live = boot(
    '<nav><a id="side" aria-current="page" data-thread-id="side-1" href="/threads/side-1">线程</a></nav>' +
    '<main><div data-codex-composer="true" class="ProseMirror" id="composer" contenteditable="true"></div></main>',
    { host: 'codex', selectors: CODEX.selectors, url: 'https://chatgpt.com/c/stale-thread' },
  );
  try {
    const { w, api } = live;
    const composer = w.document.querySelector('#composer');
    assert.equal(api.extractConversationId(composer), 'side-1');
    assert.equal([...api.instances.values()][0].conversationId, 'side-1');
    w.document.querySelector('main').setAttribute('data-conversation-id', 'conv-9');
    assert.equal(api.extractConversationId(composer), 'conv-9');
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    assert.equal(api.extractConversationId(null, { pathname: '/index.html', search: '?x=' + uuid, hash: '' }), '');
    assert.equal(api.extractConversationId(null, { pathname: '/threads/01ARZ3NDEKTSV4RRFFQ69G5FAV', search: '', hash: '' }), '01ARZ3NDEKTSV4RRFFQ69G5FAV');
    assert.equal(api.extractConversationId(null, { pathname: '/', search: '', hash: '#/local/room-9' }), 'room-9');
    assert.equal(api.extractConversationId(null, { pathname: '/c/web-thread', search: '', hash: '' }), 'web-thread');
    assert.match(source, /attributes:\s*true/);
    assert.match(source, /HEALTH_MS = 1500/);
    assert.match(source, /pushState/);
    assert.match(source, /hashchange/);
    assert.match(source, /popstate/);
  } finally { live.close(); }
});

it('remounts the ChatGPT.app HUD when the visible composer tab changes', async () => {
  const live = boot(
    '<main>' +
      '<div class="tab-a" style="display:none"><div class="ComposerLayoutFooter-AAA"><div data-codex-composer="true" class="ProseMirror" id="a" contenteditable="true"></div></div></div>' +
      '<div class="tab-b"><div class="ComposerLayoutFooter-BBB"><div data-codex-composer="true" class="ProseMirror" id="b" contenteditable="true"></div></div></div>' +
    '</main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try {
    const { w, api } = live;
    assert.equal(api.instances.size, 1);
    const first = [...api.instances.values()][0];
    assert.equal(first.root.previousElementSibling, w.document.querySelector('.ComposerLayoutFooter-BBB'));
    w.document.querySelector('.tab-b').style.display = 'none';
    w.document.querySelector('.tab-a').style.display = '';
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(api.instances.size, 1);
    const next = [...api.instances.values()][0];
    assert.equal(next.root.previousElementSibling.className, 'ComposerLayoutFooter-AAA');
    assert.equal(w.document.querySelector('.tab-b [data-omnibox-hud]'), null);
    next.root.remove();
    api.healthCheck();
    assert.equal(next.root.isConnected, true);
    assert.equal(next.root.previousElementSibling.className, 'ComposerLayoutFooter-AAA');
  } finally { live.close(); }
});

it('keeps the live turn clock in Chinese units on Cursor', () => {
  const f = clockFixture('cursor-grok');
  try {
    const { w, api, inst } = f;
    assert.equal(api.applyMetrics(f.packet(1, { currentTurnDurationSec: 5 })), true);
    assert.equal(f.turn(), '本轮 5秒');
    w.__now += 1000; inst.tickTurnClock();
    assert.equal(f.turn(), '本轮 6秒');
    assert.match(inst.popovers.session.textContent, /本轮耗时6秒/);
  } finally { f.close(); }
});

function assertNewChat(inst) {
  const bar = inst.shadow.querySelector('[role="toolbar"]').textContent.replace(/\s+/g, ' ');
  assert.match(bar, /新对话/);
  assert.match(bar, /缓存命中/);
  assert.equal(inst.shadow.querySelector('.hud-turns').textContent, '');
  assert.equal(inst.shadow.querySelector('.hud-speed').textContent, '');
  assert.equal(inst.shadow.querySelector('.hud-tok-total').textContent, '—');
  assert.equal(inst.shadow.querySelector('.hud-cache-val').textContent, '—');
  assert.equal(inst.shadow.querySelector('#hud-txt-context').textContent, '—');
  assert.equal(inst.shadow.querySelector('.hud-ctx-model-tag').hidden, true);
  assert.equal(inst.shadow.querySelector('.hud-compaction-badge').hidden, true);
  assert.equal(inst.shadow.querySelector('.hud-subagent-tag').hidden, true);
  assert.equal(inst.shadow.querySelector('.capsule.is-skeleton'), null);
  assert.equal(inst.shadow.querySelector('#hud-meter-fill').getAttribute('width'), '0');
}

it('hides ChatGPT cloud chat and renders a blank Codex work surface as 新对话', () => {
  const chat = boot(
    '<button aria-label="切换模式，当前模式：ChatGPT">ChatGPT</button><main><div class="ProseMirror" contenteditable="true" aria-label="询问 ChatGPT"></div></main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try { assert.equal(chat.api.instances.size, 0); } finally { chat.close(); }

  const tab = boot(
    '<div role="tablist"><button role="tab" aria-selected="true">聊天</button><button role="tab" aria-selected="false">工作</button></div><main><div class="ProseMirror" contenteditable="true"></div></main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try { assert.equal(tab.api.instances.size, 0); } finally { tab.close(); }

  const work = boot(
    '<button aria-label="切换模式，当前模式：Codex">Codex</button><main><div data-codex-composer="true" class="ProseMirror" contenteditable="true"></div></main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try {
    assert.equal(work.api.instances.size, 1);
    const inst = [...work.api.instances.values()][0];
    assertNewChat(inst);
    work.w.document.querySelector('main').setAttribute('data-thread-id', 'thread-1');
    work.api.sync();
    const next = [...work.api.instances.values()][0];
    assert.equal(work.api.applyMetrics({
      host: 'codex', paneSlotId: next.slotId, conversationId: 'thread-1', sessionRevision: 1, metricsSequence: 1,
      activity: 'idle', turnCount: 4, currentTurnDurationSec: 12, tokensPerSecond: 40, activeSubagents: 0,
      totalTokens: 100, cacheHitRatio: 0.5, contextFillRatio: 0.2, contextIsApproximate: false,
      modelShortName: 'GPT-6 Astra', compactionCount: 0, detail: { tokens: {} },
    }), true);
    assert.match(next.shadow.querySelector('.hud-turns').textContent, /4 轮/);
    work.w.document.querySelector('button').setAttribute('aria-label', '切换模式，当前模式：ChatGPT');
    work.w.document.querySelector('.ProseMirror').setAttribute('aria-label', '询问 ChatGPT');
    work.api.sync();
    assert.equal(work.api.instances.size, 0);
  } finally { work.close(); }

  const workTab = boot(
    '<div role="tablist"><button role="tab" aria-selected="false">聊天</button><button role="tab" aria-selected="true">工作</button></div><main><div data-codex-composer="true" class="ProseMirror" contenteditable="true"></div></main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try {
    assert.equal(workTab.api.instances.size, 1);
    assertNewChat([...workTab.api.instances.values()][0]);
  } finally { workTab.close(); }

  const rootOnly = boot(
    '<main><div data-codex-composer-root="true"><div class="ProseMirror" contenteditable="true">询问 ChatGPT</div></div></main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try { assert.equal(rootOnly.api.instances.size, 0); } finally { rootOnly.close(); }

  const workComposer = boot(
    '<main><div data-codex-composer-root="true"><div class="ProseMirror" contenteditable="true" role="textbox" aria-label="使用 ChatGPT Work" data-codex-composer="true"></div></div></main>',
    { host: 'codex', selectors: CODEX.selectors, url: chatgpt },
  );
  try {
    assert.equal(workComposer.api.instances.size, 1);
    assertNewChat([...workComposer.api.instances.values()][0]);
  } finally { workComposer.close(); }
});

it('mounts on unified ChatGPT.app Work composer and extracts local thread id without leaking cloud chat ids', () => {
  const unified = boot(
    `<button aria-label="切换模式，当前模式：ChatGPT">ChatGPT</button>
     <aside>
       <div role="button" data-app-action-sidebar-thread-active="true" data-app-action-sidebar-thread-kind="local" data-app-action-sidebar-thread-id="local:01a23205-b79c-7203-bc3c-a82f9a58a605" aria-current="page"></div>
       <div role="listitem" data-sidebar-chatgpt-conversation-key="chatgpt:conversation:6b13e25f-64bc-83ea-a1ad-8838842b25bc"></div>
     </aside>
     <main>
       <div data-above-composer-conversation-id="01a23205-b79c-7203-bc3c-a82f9a58a605"></div>
       <div data-codex-composer-root="true">
         <div class="ComposerLayoutRoot-x"><div class="ComposerLayoutFooter-x"><div class="ProseMirror" contenteditable="true" role="textbox" aria-label="使用 ChatGPT Work" data-codex-composer="true"></div></div></div>
       </div>
     </main>`,
    { host: 'codex', selectors: CODEX.selectors, url: 'app://-/index.html' },
  );
  try {
    assert.equal(unified.api.instances.size, 1);
    const inst = [...unified.api.instances.values()][0];
    assert.equal(inst.conversationId, '01a23205-b79c-7203-bc3c-a82f9a58a605');
    assert.equal(inst.root.isConnected, true);
    // Remove above-composer portal and confirm sidebar local:<uuid> still resolves.
    unified.w.document.querySelector('[data-above-composer-conversation-id]').remove();
    unified.api.sync();
    assert.equal(inst.conversationId, '01a23205-b79c-7203-bc3c-a82f9a58a605');
    // Switching active sidebar item to a cloud chat id must not be treated as a local Codex id.
    const row = unified.w.document.querySelector('[data-app-action-sidebar-thread-id]');
    row.setAttribute('data-app-action-sidebar-thread-kind', 'chatgpt');
    row.setAttribute('data-app-action-sidebar-thread-id', 'chatgpt:conversation:6b13e25f-64bc-83ea-a1ad-8838842b25bc');
    unified.api.sync();
    assert.equal(inst.conversationId, '');
    assertNewChat(inst);
  } finally { unified.close(); }

  const outside = boot(
    '<div data-above-composer-conversation-id="outside-thread"></div><main><div data-codex-composer="true" class="ProseMirror" contenteditable="true"></div></main>',
    { host: 'codex', selectors: CODEX.selectors, url: 'app://-/index.html' },
  );
  try {
    assert.equal([...outside.api.instances.values()][0].conversationId, '');
    assertNewChat([...outside.api.instances.values()][0]);
  } finally { outside.close(); }

  const blank = boot(
    '<nav><a aria-current="page" href="/threads/side-1">线程</a></nav><main><h1>新对话</h1><div data-codex-composer="true" class="ProseMirror" contenteditable="true"></div></main>',
    { host: 'codex', selectors: CODEX.selectors, url: 'https://chatgpt.com/c/stale-thread' },
  );
  try { assert.equal([...blank.api.instances.values()][0].conversationId, ''); }
  finally { blank.close(); }
});

it('renders an Antigravity home without a conversation id as 新对话', () => {
  const home = boot(
    '<section class="surface-composer"><div data-testid="agent-input-box" contenteditable="true"></div></section>',
    { host: 'antigravity', selectors: ANTIGRAVITY.selectors, url: 'https://127.0.0.1:9/' },
  );
  try {
    assert.equal(home.api.instances.size, 1);
    const inst = [...home.api.instances.values()][0];
    assert.equal(inst.conversationId, '');
    assertNewChat(inst);
    assert.equal(home.api.applyMetrics({
      host: 'antigravity', paneSlotId: inst.slotId, conversationId: 'old-session', sessionRevision: 1, metricsSequence: 1,
      activity: 'idle', turnCount: 89, totalTokens: 1, detail: { tokens: {} },
    }), false);
    assert.equal(inst.shadow.querySelector('.hud-turn-text').textContent, '新对话');
    assert.equal(home.api.applyMetrics({
      host: 'antigravity', paneSlotId: inst.slotId, conversationId: 'remote-1', sessionRevision: 1, metricsSequence: 1,
      availability: 'remote_stale', activity: 'idle', remoteHostLabel: 'build-box', turnCount: 3, totalTokens: 10, detail: { tokens: {} },
    }), true);
    home.api.sync();
    assert.equal(inst.metrics.availability, 'remote_stale');
    assert.notEqual(inst.shadow.querySelector('.hud-turn-text').textContent, '新对话');
    assert.equal(home.api.applyMetrics({
      host: 'antigravity', paneSlotId: inst.slotId, conversationId: 'remote-2', sessionRevision: 1, metricsSequence: 2,
      availability: 'ready', activity: 'idle', association: 'remote', turnCount: 2, totalTokens: 8, detail: { tokens: {} },
    }), true);
    assert.equal(home.api.applyMetrics({
      host: 'antigravity', paneSlotId: inst.slotId, conversationId: 'remote-3', sessionRevision: 1, metricsSequence: 3,
      availability: 'ready', activity: 'idle', remoteHostLabel: 'lab', turnCount: 2, totalTokens: 8, detail: { tokens: {} },
    }), true);
    assert.equal(home.api.applyMetrics({
      host: 'antigravity', paneSlotId: inst.slotId, conversationId: 'old-session', sessionRevision: 1, metricsSequence: 4,
      activity: 'idle', turnCount: 89, totalTokens: 1, detail: { tokens: {} },
    }), false);
  } finally { home.close(); }

  const open = boot(
    '<section class="surface-composer"><div data-testid="agent-input-box" contenteditable="true"></div></section>',
    { host: 'antigravity', selectors: ANTIGRAVITY.selectors, url: 'https://127.0.0.1:9/c/agy-real' },
  );
  try {
    const inst = [...open.api.instances.values()][0];
    assert.equal(inst.conversationId, 'agy-real');
    assert.equal(open.api.applyMetrics({
      host: 'antigravity', paneSlotId: inst.slotId, conversationId: 'agy-real', sessionRevision: 1, metricsSequence: 1,
      activity: 'idle', turnCount: 2, currentTurnDurationSec: 3, totalTokens: 10, cacheHitRatio: null,
      contextFillRatio: null, contextIsApproximate: false, modelShortName: '', compactionCount: 0, detail: { tokens: {} },
    }), true);
    assert.match(inst.shadow.querySelector('.hud-turns').textContent, /2 轮/);
  } finally { open.close(); }
});
