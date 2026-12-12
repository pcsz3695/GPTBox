import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('../runtime/hud-widget.js', import.meta.url), 'utf8');
const selectors = JSON.parse(readFileSync(new URL('../selectors/codex.json', import.meta.url), 'utf8'));
const work = '<div data-codex-composer-root><div class="ProseMirror" data-codex-composer="true" contenteditable="true" aria-label="使用 ChatGPT Work"></div></div>';
const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });
function fixture(t, { markup = '<main data-thread-id="thread-1">' + work + '</main>', locale = 'zh-CN', url = 'app://-/index.html' } = {}) {
  const dom = new JSDOM(markup, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  let now = 0, seq = 0;
  w.performance.now = () => now;
  const shells = [];
  const html = Object.getOwnPropertyDescriptor(w.ShadowRoot.prototype, 'innerHTML');
  Object.defineProperty(w.ShadowRoot.prototype, 'innerHTML', { ...html, set(value) { shells.push(value); html.set.call(this, value); } });
  w.__OMNIBOX_HUD_BOOT__ = { host: 'codex', selectors, locale };
  w.eval(source);
  const api = w.__OMNIBOX_HUD_V1__;
  t.after(() => { api.dispose(); w.close(); });
  return { w, api, shells, inst: () => [...api.instances.values()][0], advance(ms) { now += ms; },
    apply(extra = {}) {
      const inst = [...api.instances.values()][0];
      return api.applyMetrics({ host: 'codex', paneSlotId: inst.slotId, paneBindingId: inst.bindingId, conversationId: inst.conversationId,
        sessionRevision: 1, metricsSequence: ++seq, activity: 'idle', turnCount: 1, currentTurnDurationSec: 12,
        totalTokens: 10, detail: { modelDurationSec: 9, toolDurationSec: 3, tokens: {} }, ...extra });
    },
  };
}

test('initial English shell has English cache labels and session badge before painting metrics', t => {
  const f = fixture(t, { locale: 'en-US' });
  const shell = new JSDOM(f.shells[0].replace(/<style>[\s\S]*?<\/style>/, ''));
  t.after(() => shell.window.close());
  assert.doesNotMatch(shell.window.document.body.textContent, /\p{Script=Han}/u);
  assert.equal(shell.window.document.querySelector('.hud-cache-prefix').textContent, 'Cache');
  assert.equal(shell.window.document.querySelector('#pop-session-badge').textContent, '0 turns · 0 steps');
  f.apply();
  assert.equal(f.inst().shadow.querySelector('.hud-turn-text').textContent, 'Turn 12s');
  f.api.setLanguage('zh-CN');
  for (const [seconds, text] of [[12, '本轮 12秒'], [83, '本轮 1分'], [3900, '本轮 1小时5分']]) {
    f.apply({ currentTurnDurationSec: seconds });
    assert.equal(f.inst().shadow.querySelector('.hud-turn-text').textContent, text);
  }
});

test('cloud, unmarked, false, hidden and ask-ChatGPT editors never mount beside Work', t => {
  const f = fixture(t, { markup: '<main>' + work + '</main>' +
    '<section data-pane-id="cloud"><div data-codex-composer="true"><textarea aria-label="询问 ChatGPT"></textarea></div></section>' +
    '<section data-pane-id="placeholder"><textarea data-codex-composer="true" placeholder="Ask ChatGPT"></textarea></section>' +
    '<section data-pane-id="generic"><textarea></textarea></section>' +
    '<section data-pane-id="false"><textarea data-codex-composer="false"></textarea></section>' +
    '<section data-pane-id="hidden" style="display:none">' + work + '</section>' });
  assert.equal(f.api.instances.size, 1);
  assert.ok(f.inst().hostEl.closest('main'));
  f.w.document.querySelector('main').style.display = 'none';
  f.api.sync();
  assert.equal(f.api.instances.size, 0);
  f.w.document.querySelector('main').style.display = '';
  f.api.sync();
  assert.equal(f.api.instances.size, 1);
  f.w.document.querySelector('main [data-codex-composer]').setAttribute('data-codex-composer', 'false');
  f.api.sync();
  assert.equal(f.api.instances.size, 0);
});

test('new Work page overrides stale attributes, portal, sidebar and route without reusing metrics', t => {
  const id = '01a23205-b79c-7203-bc3c-a82f9a58a605';
  const f = fixture(t, { markup: '<aside><div data-app-action-sidebar-thread-active="true" data-app-action-sidebar-thread-kind="local" data-app-action-sidebar-thread-id="local:' + id + '"></div></aside><main><div data-above-composer-conversation-id="local:' + id + '"></div>' + work + '</main>', url: 'app://-/thread/' + id });
  const inst = f.inst();
  assert.equal(inst.conversationId, id);
  f.apply({ totalTokens: 987 });
  const oldBinding = inst.bindingId;
  const h = f.w.document.createElement('h1'); h.textContent = '新对话';
  f.w.document.querySelector('main').prepend(h);
  f.api.sync();
  assert.equal(inst.conversationId, '');
  assert.notEqual(inst.bindingId, oldBinding);
  assert.equal(inst.shadow.querySelector('.hud-turn-text').textContent, '新对话');
  assert.equal(inst.shadow.querySelector('.hud-tok-total').textContent, '—');
  assert.equal(f.api.applyMetrics({ host: 'codex', paneSlotId: inst.slotId, paneBindingId: oldBinding, conversationId: id, sessionRevision: 9, metricsSequence: 99 }), false);
});

test('bilateral occlusion uses one left-aligned offset, remains stable and resets when clear', t => {
  const f = fixture(t);
  const inst = f.inst(), main = f.w.document.querySelector('main'), anchor = f.w.document.querySelector('[data-codex-composer-root]');
  main.getBoundingClientRect = () => rect(100, 0, 500, 700);
  anchor.getBoundingClientRect = () => rect(0, 600, 800, 40);
  const dock = f.w.document.createElement('div');
  main.append(dock);
  dock.append(inst.root);
  dock.getBoundingClientRect = () => rect(0, 0, 800, 700);
  for (let i = 0; i < 3; i++) {
    assert.equal(inst.syncHorizontalBounds(anchor), 500);
    assert.equal(inst.root.style.alignSelf, 'flex-start');
    assert.equal(inst.root.style.marginLeft, '100px');
    assert.equal(inst.root.style.maxWidth, '500px');
  }
  main.getBoundingClientRect = () => rect(100, 0, 80, 700);
  assert.equal(inst.syncHorizontalBounds(anchor), 80, 'narrow panes must not be widened beyond the visible interval');
  main.getBoundingClientRect = () => rect(0, 0, 800, 700);
  assert.equal(inst.syncHorizontalBounds(anchor), 800);
  assert.equal(inst.root.style.maxWidth, '100%');
  assert.equal(inst.root.style.marginLeft, '0px');
  assert.equal(inst.root.style.alignSelf, '');
});

test('approval as the first packet freezes durations across packets, DOM sync and language changes', t => {
  const f = fixture(t);
  f.apply({ activity: 'waiting_approval', domIsStreaming: true, activeSubagents: 2 });
  const inst = f.inst();
  const text = selector => inst.shadow.querySelector(selector).textContent;
  const initial = [text('.hud-turn-text'), text('#val-model-dur'), text('#val-tool-dur')];
  for (let i = 0; i < 3; i++) {
    f.advance(1000);
    f.apply({ activity: 'waiting_approval', currentTurnDurationSec: 90 + i, totalTokens: 20 + i,
      detail: { modelDurationSec: 80 + i, toolDurationSec: 10, tokens: {} } });
    f.api.sync(); inst.tickTurnClock();
    assert.deepEqual([text('.hud-turn-text'), text('#val-model-dur'), text('#val-tool-dur')], initial);
    assert.equal(inst.turnClockTimer, 0);
    assert.ok([...inst.shadow.querySelectorAll('.hud-status-dot')].every(dot => dot.classList.contains('waiting')));
  }
  f.api.setLanguage('en');
  assert.equal(text('.hud-turn-text'), 'Turn 12s');
  f.apply({ activity: 'streaming', domIsStreaming: true });
  assert.ok(inst.turnClockTimer);
  f.advance(1000); inst.tickTurnClock();
  assert.equal(text('.hud-turn-text'), 'Turn 13s');
  assert.ok(inst.buttons.session.classList.contains('is-generating'));
});

test('hidden and neighboring new-chat headings cannot clear an existing Work pane', t => {
  const f = fixture(t, { markup: '<main data-pane-id="live" data-thread-id="thread-1"><h1 style="display:none">新对话</h1>' + work + '</main><main data-pane-id="blank"><h1>新对话</h1>' + work + '</main>' });
  assert.equal(f.api.instances.size, 2);
  assert.equal(f.api.instances.get('live').conversationId, 'thread-1');
  assert.equal(f.api.instances.get('blank').conversationId, '');
  f.apply({ totalTokens: 42 });
  f.api.sync();
  assert.equal(f.api.instances.get('live').shadow.querySelector('.hud-tok-total').textContent, '42 tok');
});

test('named Work switch does not override a cloud placeholder', t => {
  const f = fixture(t, { markup: '<button aria-label="Current mode: Work"></button><main><textarea id="prompt-textarea" placeholder="Ask ChatGPT"></textarea></main>' });
  assert.equal(f.api.instances.size, 0);
});

test('contents Work wrapper and same-main split composers retain separate docks', t => {
  const f = fixture(t, { markup: '<main><section data-pane-id="left"><div data-codex-composer="true" style="display:contents"><textarea></textarea></div></section><section data-pane-id="right">' + work + '</section></main>' });
  const editor = f.w.document.querySelector('textarea');
  editor.getBoundingClientRect = () => rect(10, 10, 300, 50);
  f.w.document.documentElement.getBoundingClientRect = () => rect(0, 0, 900, 700);
  f.w.document.querySelector('.ProseMirror').getBoundingClientRect = () => rect(400, 10, 300, 50);
  f.api.sync();
  assert.equal(f.api.instances.size, 2);
  assert.equal(new Set([...f.api.instances.values()].map(i => i.slotId)).size, 2);
});

for (const heading of ['今天想聊点什么', 'What can I help with', 'Where should we pick up']) {
  test('blank greeting clears stale query: ' + heading, t => {
    const f = fixture(t, { markup: '<main><h1>' + heading + '</h1>' + work + '</main>', url: 'app://-/index.html?threadId=01a23205-b79c-7203-bc3c-a82f9a58a605' });
    assert.equal(f.inst().conversationId, '');
  });
}

test('escaped dock offset uses parent coordinates', t => {
  const f = fixture(t), inst = f.inst();
  const anchor = f.w.document.querySelector('[data-codex-composer-root]');
  anchor.getBoundingClientRect = () => rect(0, 600, 800, 40);
  f.w.document.querySelector('main').getBoundingClientRect = () => rect(100, 0, 500, 700);
  const dock = f.w.document.createElement('div');
  f.w.document.querySelector('main').append(dock);
  dock.append(inst.root);
  dock.getBoundingClientRect = () => rect(40, 0, 800, 700);
  inst.syncHorizontalBounds(anchor);
  assert.equal(inst.root.style.marginLeft, '60px');
});

test('explicit output tokens occupy their proportional context segment', t => {
  const f = fixture(t);
  f.apply({ contextLimitTokens: 1000, contextUsedTokens: 600, contextSegments: { sys: 100, tool: 200, msg: 300 } });
  assert.ok(parseFloat(f.inst().shadow.querySelector('#seg-msg').style.width) > 0);
});

test('active navigation without thread attributes is excluded', () => {
  const dom = new JSDOM('<a aria-current="page" href="/c/stale">Home</a><a aria-selected="true" data-thread-id="current">Thread</a>');
  assert.equal(dom.window.document.querySelectorAll(selectors.conversationId.active).length, 1);
  dom.window.close();
});

test('hidden unified shell does not suppress a legacy Work editor', t => {
  const f = fixture(t, { markup: '<div hidden data-codex-composer-root></div><main><textarea id="prompt-textarea"></textarea></main>' });
  assert.equal(f.api.instances.size, 1);
});

test('empty turn list ignores a stale query id', t => {
  const f = fixture(t, { markup: '<main><div data-testid="conversation-turn-list"></div>' + work + '</main>', url: 'app://-/index.html?threadId=01a23205-b79c-7203-bc3c-a82f9a58a605' });
  assert.equal(f.inst().conversationId, '');
});

test('two Work editors without form wrappers mount independently and survive a tab swap', t => {
  const editor = id => '<section data-thread-id="' + id + '"><div class="ProseMirror" contenteditable="true" aria-label="和 Codex 一起工作"></div></section>';
  const f = fixture(t, { markup: '<main>' + editor('left') + editor('right') + '</main>' });
  const count = () => f.w.document.querySelectorAll('[data-omnibox-hud]').length;
  assert.equal(count(), 2);
  assert.deepEqual([...f.api.instances.values()].map(i => i.conversationId), ['left', 'right']);
  const left = f.w.document.querySelector('section');
  left.hidden = true;
  f.api.sync();
  assert.equal(count(), 1);
  assert.equal(f.inst().conversationId, 'right');
  left.hidden = false;
  f.api.sync();
  assert.equal(count(), 2);
  f.api.healthCheck();
  assert.equal(count(), 2);
});

test('bottom HUD follows its own pane, recovers after replacement and leaves no spacer', t => {
  const f = fixture(t);
  const { document } = f.w;
  const inst = f.inst();
  const main = document.querySelector('main');
  const editor = inst.hostEl;
  main.getBoundingClientRect = () => rect(80, 0, 500, 768);
  editor.getBoundingClientRect = () => rect(90, 630, 450, 50);
  f.api.sync();
  const spacer = main.querySelector('[data-omnibox-hud-spacer]');
  assert.ok(spacer);
  assert.equal(inst.root.parentElement, document.body);
  assert.equal(inst.root.style.visibility, 'hidden');
  spacer.getBoundingClientRect = () => rect(20, 700, 800, 32);
  f.api.sync();
  assert.equal(inst.root.style.visibility, 'visible');
  assert.equal(inst.root.style.top, '704px');
  assert.equal(inst.root.style.left, '80px');
  assert.equal(inst.root.style.width, '500px');
  assert.equal(f.api.geometry.resolveVisibleHorizontalBounds(inst.buttons.tokens).right, 580);
  assert.equal(f.apply(), true);
  spacer.remove();
  inst.root.remove();
  f.api.healthCheck();
  assert.ok(spacer.isConnected && inst.root.isConnected);
  assert.equal(document.querySelectorAll('[data-omnibox-hud-spacer]').length, 1);
  main.hidden = true;
  f.api.sync();
  assert.equal(document.querySelectorAll('[data-omnibox-hud-spacer], [data-omnibox-hud]').length, 0);
  main.hidden = false;
  f.api.sync();
  assert.equal(document.querySelectorAll('[data-omnibox-hud-spacer]').length, 1);
  editor.getBoundingClientRect = () => rect(90, 180, 450, 50);
  f.api.sync();
  assert.equal(document.querySelectorAll('[data-omnibox-hud-spacer]').length, 0);
  assert.ok(main.contains(f.inst().root));
  assert.equal(f.inst().root.style.width, '');
});
