import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { ANTIGRAVITY } from '../src/hosts.ts';

const source = readFileSync(new URL('../runtime/hud-widget.js', import.meta.url), 'utf8');

function boot(markup, { url = 'https://127.0.0.1:9/c/shell-id', locale } = {}) {
  const dom = new JSDOM(markup, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  let now = 0, next = 0, seq = 0;
  const timeouts = new Map(), intervals = new Map();
  const reports = [];
  w.performance.now = () => now;
  w.setTimeout = (fn, ms) => { const id = ++next; timeouts.set(id, { fn, at: now + ms, ms }); return id; };
  w.clearTimeout = id => timeouts.delete(id);
  w.setInterval = (fn, ms) => { const id = ++next; intervals.set(id, { fn, ms }); return id; };
  w.clearInterval = id => intervals.delete(id);
  w.__omniboxHudBridge = raw => reports.push(JSON.parse(raw));
  w.__OMNIBOX_HUD_BOOT__ = { host: 'antigravity', selectors: ANTIGRAVITY.selectors, ...(locale ? { locale } : {}) };
  w.eval(source);
  const api = w.__OMNIBOX_HUD_V1__;
  const inst = [...api.instances.values()][0];
  return {
    w, api, inst, reports, timeouts,
    advance(ms) { now += ms; for (const [id, t] of [...timeouts]) if (t.at <= now) { timeouts.delete(id); t.fn(); } },
    apply(extra = {}) {
      return api.applyMetrics({
        host: 'antigravity', paneSlotId: inst.slotId, conversationId: inst.conversationId || 'shell-id',
        sessionRevision: 1, metricsSequence: ++seq, activity: 'idle', turnCount: 1, currentTurnDurationSec: 0,
        totalTokens: 0, cacheHitRatio: null, contextFillRatio: null, contextIsApproximate: false,
        modelShortName: '', compactionCount: 0, detail: { tokens: {} }, ...extra,
      });
    },
    close() { api.dispose(); w.close(); },
  };
}

const composer = inner => '<section class="surface-composer" data-testid="conversation-view"><div data-testid="agent-input-box" contenteditable="true"></div>' + inner + '</section>';

it('names context segments in Chinese and English and paints a single-color mini bar', () => {
  const f = boot(composer(''));
  try {
    f.apply({ contextFillRatio: 0.5, contextSegments: { sys: 20, tool: 10, msg: 5 }, contextLimitTokens: 100, contextUsedTokens: 50 });
    const s = f.inst.shadow;
    assert.equal(s.querySelector('#lbl-seg-sys').textContent, '缓存复用上下文');
    assert.equal(s.querySelector('#lbl-seg-tool').textContent, '本步新增输入');
    assert.equal(s.querySelector('#lbl-seg-msg').textContent, '本步生成输出');
    assert.equal(s.querySelector('#seg-sys').style.width, '20%');
    assert.equal(s.querySelector('#hud-meter-sys').getAttribute('width'), '0');
    assert.equal(s.querySelector('.fill').getAttribute('width'), '27');
    assert.match(s.querySelector('.fill').style.fill, /^rgb\(/);
    f.api.setLanguage('en');
    assert.equal(s.querySelector('#lbl-seg-sys').textContent, 'Cached context');
    assert.equal(s.querySelector('#lbl-seg-tool').textContent, 'New input');
    assert.equal(s.querySelector('#lbl-seg-msg').textContent, 'Step output');
    assert.equal(s.querySelector('#lbl-turn-dur').textContent, 'Current turn');
    f.api.setLanguage('zh-Hans');
    assert.equal(s.querySelector('#lbl-seg-sys').textContent, '缓存复用上下文');
  } finally { f.close(); }
});

it('boots in English when the boot locale asks for it', () => {
  const f = boot(composer(''), { url: 'https://127.0.0.1:9/', locale: 'en-US' });
  try {
    assert.equal(f.inst.shadow.querySelector('.hud-turn-text').textContent, 'New chat');
  } finally { f.close(); }
});

it('shows the model tag and role badges only for multi-model stages', () => {
  const f = boot(composer(''));
  try {
    f.apply({ modelShortName: 'Carbon', compactionCount: 1, contextFillRatio: 0.4, contextUsedTokens: 80000, contextLimitTokens: 200000 });
    assert.equal(f.inst.shadow.querySelector('.hud-ctx-model-tag').hidden, true);
    f.apply({
      modelShortName: 'Hydrogen',
      detail: {
        tokens: {},
        modelStages: [
          { modelDisplayName: 'Gemini 4 Carbon', shortLabel: 'Carbon', role: 'plan', isActive: false, hasUsageData: true, usedTokens: 84100, capacityTokens: 200000, compactionCount: 0 },
          { modelDisplayName: 'Gemini 4 Carbon', shortLabel: 'Carbon', role: 'plan', isActive: false, hasUsageData: true, usedTokens: 1000, capacityTokens: 200000 },
          { modelDisplayName: 'Gemini 4 Hydrogen', shortLabel: 'Hydrogen', role: 'execute', isActive: true, hasUsageData: true, usedTokens: 84100, capacityTokens: 200000, compactionCount: 1 },
        ],
      },
    });
    const items = [...f.inst.shadow.querySelectorAll('.hud-stage-item')];
    assert.equal(items.length, 1);
    assert.match(items[0].textContent, /规划/);
    assert.equal(f.inst.shadow.querySelector('#pop-ctx-role').textContent, '执行');
    assert.match(items[0].textContent, /84\.1K \/ 200K/);
    assert.equal(f.inst.shadow.querySelector('.hud-ctx-model-tag').hidden, false);
    assert.equal(f.inst.shadow.querySelector('#hud-ctx-model-full').textContent, 'Hydrogen');
  } finally { f.close(); }
});

it('keeps the branch icon for live subagents and puts step totals in the session card', () => {
  const f = boot(composer(''));
  try {
    f.apply({ activity: 'running', domIsStreaming: true, activeSubagents: 1, subagentCount: 2, subagentSteps: 5 });
    assert.equal(f.inst.shadow.querySelector('.hud-subagent-tag').hidden, false);
    assert.equal(f.inst.shadow.querySelector('#val-subagent-status').textContent, '1 个运行中（5 步）');
    f.apply({ activity: 'idle', domIsStreaming: false, activeSubagents: 0, subagentCount: 2, subagentSteps: 14 });
    assert.equal(f.inst.shadow.querySelector('.hud-subagent-tag').hidden, true);
    assert.equal(f.inst.shadow.querySelector('#val-subagent-status').textContent, '已调度 2 个（14 步）');
  } finally { f.close(); }
});

it('renders remote, stale, cached and partial availability in the session card', () => {
  const f = boot(composer(''));
  try {
    f.apply({ availability: 'remote_unbridged', remoteHostLabel: 'devbox', currentTurnDurationSec: 4, activity: 'streaming', domIsStreaming: true });
    const s = f.inst.shadow;
    assert.equal(s.querySelector('.hud-turns').textContent, 'SSH · devbox');
    assert.match(s.querySelector('.hud-turn-text').textContent, /已观测 4秒/);
    assert.match(s.querySelector('#hud-session-status-note').textContent, /远程 SSH/);
    f.apply({ availability: 'remote_stale', activity: 'idle' });
    assert.match(s.querySelector('#hud-session-status-note').textContent, /连接中断/);
    f.apply({ availability: 'cached', activity: 'idle' });
    assert.match(s.querySelector('#hud-session-status-note').textContent, /缓存快照/);
    f.apply({ availability: 'partial', activity: 'idle' });
    assert.match(s.querySelector('#hud-session-status-note').textContent, /部分数据/);
  } finally { f.close(); }
});

it('starts an optimistic new turn after settled idle without reusing the old turn duration', () => {
  const f = boot(composer(''));
  try {
    f.apply({ activity: 'streaming', domIsStreaming: true, turnCount: 1, currentTurnDurationSec: 12, detail: { modelDurationSec: 4, toolDurationSec: 1 } });
    f.advance(1000); f.inst.tickTurnClock();
    assert.equal(f.inst.shadow.querySelector('.hud-turn-text').textContent, '本轮 13秒');
    f.apply({ activity: 'idle', turnCount: 1, currentTurnDurationSec: 13, domIsStreaming: false });
    f.apply({ activity: 'streaming', domIsStreaming: true, turnCount: 1, currentTurnDurationSec: 1, turnAborted: true, detail: { modelDurationSec: 4, toolDurationSec: 1, inFlightModelDurationSeconds: 2, inFlightToolDurationSeconds: 1 } });
    assert.equal(f.inst.shadow.querySelector('.hud-turn-text').textContent, '本轮 0秒');
    assert.equal(f.inst.shadow.querySelector('#val-model-dur').textContent, '6秒');
    assert.equal(f.inst.shadow.querySelector('#val-tool-dur').textContent, '2秒');
  } finally { f.close(); }
});

it('classifies Antigravity streaming signals and keeps split panes off the shell url', () => {
  const f = boot(composer('<button data-testid="voice-dictation" aria-label="voice">mic</button>'));
  try {
    const { w, api, inst } = f;
    const view = w.document.querySelector('[data-testid="conversation-view"]');
    const phase = () => api.probe.probePaneActivity(view).activityPhase;
    assert.equal(phase(), 'idle');
    const cancel = w.document.createElement('button');
    cancel.dataset.testid = 'input-cancel-button';
    view.append(cancel);
    assert.equal(phase(), 'generating');
    const status = w.document.createElement('div');
    status.dataset.testid = 'ephemeral-tool-status';
    status.textContent = 'Waiting for your approval';
    view.append(status);
    assert.equal(phase(), 'idle');
    status.textContent = 'Thinking';
    assert.equal(phase(), 'generating');
    status.textContent = 'Running grep';
    assert.equal(phase(), 'executing');
    status.remove();
    const spinner = w.document.createElement('div');
    spinner.dataset.testid = 'status-loading-spinner';
    view.append(spinner);
    assert.equal(phase(), 'executing');
    spinner.remove();
    const shimmer = w.document.createElement('span');
    shimmer.className = 'animate-shimmer-text';
    shimmer.textContent = 'Thinking';
    view.append(shimmer);
    assert.equal(phase(), 'generating');
    cancel.remove(); shimmer.remove();
    const card = w.document.createElement('div');
    card.dataset.testid = 'subagent-card';
    card.setAttribute('data-conversation-id', 'child-1');
    const nestedStop = w.document.createElement('button');
    nestedStop.dataset.testid = 'stop-button';
    card.append(nestedStop);
    view.append(card);
    assert.equal(phase(), 'idle');
    const probe = api.probe.probePaneActivity(view);
    assert.equal(probe.childConversationIds[0], 'child-1');
    api.sync();
    const reported = f.reports.at(-1).slots[0];
    assert.equal(reported.paneKind, 'main');
    assert.equal(reported.isStreaming, false);
    assert.deepEqual(reported.childConversationIds, ['child-1']);
    const trigger = w.document.createElement('button');
    trigger.dataset.testid = 'model-selector-trigger';
    trigger.dataset.modelId = 'gemini-4-carbon';
    trigger.dataset.contextWindow = '200000';
    view.append(trigger);
    api.sync();
    assert.equal(f.reports.at(-1).slots[0].modelId, 'gemini-4-carbon');
    assert.equal(f.reports.at(-1).slots[0].modelCapacity, 200000);
    assert.equal(inst.conversationId, 'shell-id');
  } finally { f.close(); }
});

it('refuses the shell conversation id for a second pane and for a nested subagent pane', () => {
  const split = boot(
    '<div data-testid="conversation-view" data-cascade-id="left"><section class="surface-composer"><div data-testid="agent-input-box" contenteditable="true"></div></section></div>' +
    '<div data-testid="conversation-view"><section class="surface-composer"><div data-testid="agent-input-box" contenteditable="true"></div></section></div>',
  );
  try {
    const ids = [...split.api.instances.values()].map(inst => inst.conversationId).sort();
    assert.deepEqual(ids, ['', 'left']);
    const bare = split.w.document.querySelectorAll('[data-testid="agent-input-box"]')[1];
    assert.equal(split.api.extractConversationId(bare), '');
  } finally { split.close(); }

  const nested = boot(
    '<div data-testid="subagent-tab-conversation"><section class="surface-composer"><div data-testid="agent-input-box" contenteditable="true"></div></section></div>',
  );
  try {
    const inst = [...nested.api.instances.values()][0];
    assert.equal(inst.conversationId, '');
    assert.equal(nested.reports.at(-1).slots[0].paneKind, 'subagent');
    const side = boot(
      '<div data-testid="side-question-tab-conversation"><section class="surface-composer"><div data-testid="agent-input-box" contenteditable="true"></div></section></div>',
    );
    try {
      assert.equal([...side.api.instances.values()][0].conversationId, '');
      assert.equal(side.reports.at(-1).slots[0].paneKind, 'btw');
    } finally { side.close(); }
  } finally { nested.close(); }
});
