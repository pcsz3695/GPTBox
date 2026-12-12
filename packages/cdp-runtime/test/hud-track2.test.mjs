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
  w.__GPTBOX_HUD_BOOT__ = { host: 'codex', selectors, locale };
  w.eval(source);
  const api = w.__GPTBOX_HUD_V1__;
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
  const count = () => f.w.document.querySelectorAll('[data-gptbox-hud]').length;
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
  const spacer = main.querySelector('[data-gptbox-hud-spacer]');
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
  assert.equal(document.querySelectorAll('[data-gptbox-hud-spacer]').length, 1);
  main.hidden = true;
  f.api.sync();
  assert.equal(document.querySelectorAll('[data-gptbox-hud-spacer], [data-gptbox-hud]').length, 0);
  main.hidden = false;
  f.api.sync();
  assert.equal(document.querySelectorAll('[data-gptbox-hud-spacer]').length, 1);
  editor.getBoundingClientRect = () => rect(90, 180, 450, 50);
  f.api.sync();
  assert.equal(document.querySelectorAll('[data-gptbox-hud-spacer]').length, 0);
  assert.ok(main.contains(f.inst().root));
  assert.equal(f.inst().root.style.width, '');
});

test('a split pane cannot borrow an adjacent id, URL, spinner, or subagent', t => {
  const f = fixture(t, { url: 'app://-/thread/shell', markup:
    '<main><div data-split-root="true"><div data-thread-id="left"><button data-testid="stop-button"></button>' +
    '<div data-testid="subagent-card" data-subagent-id="child"><div data-testid="agent-loading"></div></div>' + work +
    '</div><div>' + work + '</div></div></main>' });
  const instances = [...f.api.instances.values()];
  assert.deepEqual(instances.map(i => i.conversationId), ['left', '']);
  const state = instances.map(i => f.api.probe.probePaneActivity(i.activityRoot()));
  assert.deepEqual(state.map(s => [s.isStreaming, s.runningSubagentCount]), [[true, 1], [false, 0]]);
  f.w.document.querySelector('[data-thread-id]').removeAttribute('data-thread-id');
  f.api.sync();
  assert.deepEqual(instances.map(i => i.conversationId), ['', '']);
});

test('nested panes and card links do not bind to each other or change the foreground', t => {
  const f = fixture(t, { markup: '<main data-above-composer-conversation-id="local:parent">' +
    '<article><h2>新对话</h2><button>停止</button></article>' +
    '<button aria-label="打开子智能体 test" data-thread-id="child"><span data-testid="ephemeral-tool-status">等待审批</span></button>' +
    work + '<section data-testid="subagent-tab-conversation">' + work + '</section></main>' });
  const items = [...f.api.instances.values()];
  assert.deepEqual(items.map(i => i.conversationId), ['parent', '']);
  const main = f.w.document.querySelector('main');
  const probe = () => f.api.probe.probePaneActivity(main);
  assert.equal(probe().isStreaming, false);
  main.insertAdjacentHTML('afterbegin', '<button data-testid="stop-button"></button>');
  assert.equal(probe().waitingApproval, false);
  assert.equal(probe().isStreaming, true);
  main.removeAttribute('data-above-composer-conversation-id');
  main.querySelector('[data-codex-composer-root]').insertAdjacentHTML('beforebegin',
    '<div data-above-composer-conversation-id="local:right-parent"></div>');
  f.api.sync();
  assert.deepEqual(items.map(i => i.conversationId), ['right-parent', '']);
});

test('the fallback counts visible running worker ids once and ignores residual spinners', t => {
  const spinner = '<i data-testid="status-loading-spinner"></i>';
  const f = fixture(t, { markup: '<main><div aria-label="Open Subagent: test" data-thread-id="local:one">' + spinner + '</div>' +
    '<div data-testid="subagent-card" data-subagent-id="one">' + spinner + '</div>' +
    '<div aria-label="打开子代理 B" data-thread-id="two"><span data-agent-state-dot="waiting"></span>' + spinner + '</div>' +
    '<div data-testid="subagent-card" data-subagent-id="done"><i data-testid="agent-status-done"></i>' + spinner + '</div>' +
    '<div data-testid="subagent-card"><div hidden>' + spinner + '</div></div>' +
    '<div hidden data-testid="subagent-card" data-subagent-id="hidden">' + spinner + '</div>' + work + '</main>' });
  const probe = f.api.probe.probePaneActivity(f.inst().activityRoot());
  assert.deepEqual([...probe.childConversationIds], ['one', 'two', 'done']);
  assert.equal(probe.runningSubagentCount, 1);
  assert.equal(probe.isStreaming, false);
});

test('Codex keeps running, waiting and total separate, and current context separate from prior peaks', t => {
  const f = fixture(t);
  const s = f.inst().shadow, text = sel => s.querySelector(sel).textContent;
  const stages = [
    { model: 'other', isActive: false, peakRatio: .93, turns: 3, compactions: 2 },
    { model: 'active', isActive: true, peakRatio: .71, turns: 2, compactions: 1 },
  ];
  f.apply({ activeSubagents: 1, waitingSubagents: 1, subagentCount: 3, modelShortName: 'active', modelStages: stages,
    contextFillRatio: 34958 / 258400, contextIsApproximate: false, contextUsedTokens: 34958, contextLimitTokens: 258400,
    contextSegments: { sys: 0, tool: 0, msg: 0 }, peakContextTokens: 240312, activeModelPeakContextTokens: 183464,
    compactionCount: 3, activeModelCompactionCount: 1 });
  assert.equal(text('.hud-subagent-count'), '1');
  assert.equal(text('#val-subagent-status'), '1 个运行中 · 1 个等待中 · 已调度 3 个');
  assert.equal(text('#hud-txt-context'), '14%');
  assert.equal(text('#pop-ctx-capacity'), '34,958 / 258,400');
  assert.equal(text('#val-ctx-peak'), '183K / 240K tok');
  assert.equal(text('#val-ctx-compactions'), '1 / 3 次');
  assert.equal(text('.hud-compaction-badge'), '1');
  assert.equal(s.querySelectorAll('.hud-stage-item').length, 1);
  assert.match(text('.hud-stage-item'), /other.*峰值 93%/);
  assert.doesNotMatch(text('.hud-stage-item'), /当前|active/);
  assert.match(s.querySelector('#pop-ctx-track').style.backgroundImage, /gradient/);
  f.apply({ activeSubagents: 0, subagentCount: 3, modelShortName: 'active', contextFillRatio: null,
    contextSegments: { sys: 20, tool: 30, msg: 10 }, contextUsedTokens: null, contextLimitTokens: null });
  assert.equal(s.querySelector('.hud-subagent-tag').hidden, true);
  assert.equal(text('#val-subagent-status'), '0 个运行中 · 已调度 3 个');
  assert.equal(text('#hud-txt-context'), '—');
  assert.equal(s.querySelector('#seg-sys').style.width, '0%');
  assert.equal(s.querySelector('#pop-ctx-track').style.backgroundImage, '');
  assert.equal(s.querySelector('#pop-ctx-track').hasAttribute('aria-valuenow'), false);
});

test('navigation clears stale model, subagent, cached and accessibility readings before the next packet', t => {
  const f = fixture(t);
  f.apply({ availability: 'cached', updatedAtMs: 1710000000000, contextFillRatio: 0.5, contextUsedTokens: 50, contextLimitTokens: 100,
    modelShortName: 'OLD', subagentCount: 3, compactionCount: 2, modelStages: [{ model: 'A', isActive: false }, { model: 'OLD', isActive: true }] });
  const s = f.inst().shadow;
  assert.match(s.querySelector('#pop-ctx-prefix').textContent, /缓存/);
  assert.equal(s.querySelector('#row-ctx-model').hidden, true);
  f.w.document.querySelector('main').setAttribute('data-thread-id', 'thread-2');
  f.api.sync();
  assert.equal(s.querySelector('#pop-ctx-prefix').textContent, '上下文');
  assert.equal(s.querySelector('#row-ctx-model').hidden, false);
  assert.equal(s.querySelector('.hud-container').dataset.availability, 'loading');
  assert.equal(s.querySelectorAll('[data-exact-summary]').length, 0);
  assert.equal(s.querySelector('.hud-compaction-badge').hasAttribute('aria-label'), false);
  assert.equal(s.querySelector('#row-subagent-status').hidden, true);
  f.apply({ availability: 'unavailable' });
  assert.equal(s.querySelector('#pop-ctx-prefix').textContent, '上下文');
});

test('unmarked sibling editors and quoted thread links do not lend ids or activity', t => {
  const f = fixture(t, { markup: '<main><section data-thread-id="left"><button data-testid="stop-button"></button>' + work +
    '</section><section><article data-message-id="m"><a data-thread-id="quoted">link</a></article>' + work + '</section></main>' });
  const read = () => [...f.api.instances.values()].map(i => [i.conversationId, f.api.probe.probePaneActivity(i.activityRoot()).isStreaming]);
  assert.deepEqual(read(), [['left', true], ['', false]]);
  f.w.document.querySelectorAll('section')[1].setAttribute('data-thread-id', 'right');
  f.api.sync();
  assert.deepEqual(read(), [['left', true], ['right', false]]);
  const single = fixture(t, { markup: '<main><article><a aria-current="page" data-thread-id="quoted">quoted</a></article>' + work + '</main>' });
  assert.equal(single.inst().conversationId, '');
});

test('a stale grandchild spinner is not foreground work in a child pane', t => {
  const f = fixture(t, { markup: '<main><section data-testid="subagent-tab-conversation" data-thread-id="child">' +
    '<section data-testid="subagent-card" data-state="done"><i data-testid="agent-loading"></i></section>' +
    work + '</section></main>' });
  const state = f.api.probe.probePaneActivity(f.inst().activityRoot());
  assert.equal(state.isStreaming, false);
  assert.equal(state.runningSubagentCount, 0);
});

test('a completed worker ignores a leftover loader but a fresh turn still streams', t => {
  const f = fixture(t, { markup: '<main><section data-testid="subagent-tab-conversation" data-thread-id="child">' +
    '<span data-testid="idle-status-text">Completed</span><i data-testid="agent-loading"></i>' +
    work + '</section></main>' });
  const child = f.inst().activityRoot();
  const phase = () => f.api.probe.probePaneActivity(child).activityPhase;
  assert.equal(phase(), 'idle');
  f.apply({ sessionRole: 'subagent', paneKind: 'subagent', activity: 'idle' });
  assert.equal(f.inst().shadow.querySelector('.hud-status-dot').className, 'hud-status-dot');
  const loader = child.querySelector('[data-testid="agent-loading"]');
  loader.setAttribute('data-is-streaming', 'true');
  assert.equal(phase(), 'generating');
  loader.removeAttribute('data-is-streaming');
  child.insertAdjacentHTML('beforeend', '<button data-testid="input-cancel-button"></button>');
  assert.equal(phase(), 'generating');
  child.querySelector('button').remove();
  assert.equal(phase(), 'idle');
  child.querySelector('[data-testid="idle-status-text"]').hidden = true;
  assert.equal(phase(), 'idle', 'a bare loader cannot restart a completed worker');
  loader.innerHTML = '<span class="animate-shimmer-text">Thinking</span>';
  assert.equal(phase(), 'generating');
});

test('a nested completion notice cannot suppress the worker’s own loader', t => {
  const f = fixture(t, { markup: '<main><section data-testid="subagent-tab-conversation" data-thread-id="child">' +
    '<div data-testid="subagent-card"><span data-testid="idle-status-text">Completed</span></div>' +
    '<div data-testid="subagent-tab-conversation"><span data-testid="idle-status-text">已完成</span></div>' +
    '<i data-testid="agent-loading"><span class="animate-shimmer-text">Thinking</span></i>' + work + '</section></main>' });
  assert.equal(f.api.probe.probePaneActivity(f.inst().activityRoot()).activityPhase, 'generating');
});

test('duplicated pane labels identify separate independent editors', t => {
  const f = fixture(t, { markup: '<main>' + ['one', 'two'].map(id =>
    '<section data-pane-id="group" data-thread-id="' + id + '">' + work + '</section>').join('') + '</main>' });
  const slots = () => [...f.api.instances.values()].map(i => [i.conversationId, i.slotId]);
  const before = slots();
  assert.deepEqual(before.map(([id]) => id), ['one', 'two']);
  assert.notEqual(before[0][1], before[1][1]);
  f.api.sync();
  assert.deepEqual(slots(), before);
});

test('a nested empty list or sibling stop button cannot blank or start the parent', t => {
  const f = fixture(t, { url: 'app://-/index.html?threadId=parent', markup:
    '<main data-thread-id="parent"><section data-testid="subagent-tab-conversation"><ol data-testid="conversation-turn-list"></ol>' +
    work + '</section><div data-pane-id="child"><button data-testid="stop-button"></button></div>' +
    '<div data-testid="conversation-turn-list"><article>text</article></div>' + work + '</main>' });
  const instances = [...f.api.instances.values()];
  assert.deepEqual(instances.map(i => i.conversationId), ['', 'parent']);
  assert.equal(f.api.probe.probePaneActivity(instances[1].activityRoot()).isStreaming, false);
});

test('a worker waiting for peers does not present itself as executing a tool', t => {
  const f = fixture(t);
  const data = { sessionRole: 'subagent', paneKind: 'main', activity: 'running', domIsStreaming: false };
  const s = f.inst().shadow;
  f.apply({ ...data, waitingForAgent: true });
  assert.ok(s.querySelector('.hud-status-dot.waiting'));
  assert.equal(s.querySelector('#hud-session-status-note').textContent, '正在等待其他智能体');
  f.apply({ ...data, waitingForAgent: false });
  assert.ok(s.querySelector('.hud-status-dot.executing'));
  assert.ok(s.querySelector('#hud-session-status-note').hidden);
});
