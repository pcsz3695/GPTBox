import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageEngine, LEDGER_SCHEMA_VERSION, ledgerParserHash } from '../src/storage.ts';
import { LoopbackServer } from '../src/server.ts';
import { CodexAdapter } from '../src/adapters/codex/index.ts';
import { classifyCodexClientSource } from '../src/adapters/codex/sessions.ts';
import { withPace } from '../src/adapters/codex/quota.ts';
import { PricingFeed } from '../src/pricing-feed.ts';
import { RevalueService } from '../src/revalue.ts';
import { MaintenanceService, defaultMaintenanceRoots } from '../src/maintenance.ts';
import { assertContained } from '../src/maintenance-catalog.ts';

const tokens = { uncachedInput: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 };
const usage = (id, extra = {}) => ({ id, host: 'codex', accountScopeId: 'fixture', conversationId: 'thread', turnId: id,
  model: 'gpt-5', tokens, estimatedUsd: 1.25, estimatedSavedUsd: 0, tokensPerSecond: null,
  startedAtMs: Date.now() - 1000, finishedAtMs: Date.now(), ...extra });
const quota = host => ({ host, accountScopeId: 'fixture', accountLabel: 'fixture@example.test', windows: [],
  status: 'ok', source: 'fixture', fetchedAtIso: new Date().toISOString() });
async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gptbox-regression-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

test('6679 persisted Codex rows survive restart and APIs exclude legacy hosts without deleting them', async t => {
  const dir = await scratch(t);
  let store = new StorageEngine(dir);
  store.transaction(() => {
    for (let i = 0; i < 6679; i++) store.addUsage(usage('row-' + i, { schemaVersion: LEDGER_SCHEMA_VERSION, parserHash: ledgerParserHash('codex') }));
    for (const host of ['antigravity', 'gemini', 'cursor-grok']) {
      store.addUsage(usage(host, { host, schemaVersion: LEDGER_SCHEMA_VERSION, parserHash: host === 'antigravity' ? ledgerParserHash(host) : 'fixture' }));
      store.saveQuota(quota(host)); store.setPreference('active:' + host, 'fixture');
    }
    store.saveQuota(quota('codex')); store.setPreference('active:codex', 'fixture');
    store.setPreference('refreshMode', 'manual_only');
  });
  const before = store.usageRows();
  store.close(); store = new StorageEngine(dir);
  const server = new LoopbackServer(store);
  t.after(async () => { await server.close(); store.close(); });
  const { port, token } = await server.start();
  const get = path => fetch(`http://127.0.0.1:${port}/api/v1/${path}`, { headers: { 'x-omnibox-access': token } });
  const summary = await (await get('ledger/summary')).json();
  assert.equal(summary.totalRecords, 6679);
  assert.ok(summary.records.every(row => row.host === 'codex'));
  assert.equal(summary.last24h.turnCount, 6679);
  assert.equal((await (await get('ledger/events')).json()).total, 6679);
  const state = await (await get('state')).json();
  assert.deepEqual(state.quotas.map(row => row.host), ['codex']);
  assert.doesNotMatch(JSON.stringify(state), /fixture@example\.test/);
  assert.equal((await get('ledger/summary?host=antigravity')).status, 400);
  assert.equal((await get('ledger/events?host=gemini')).status, 400);
  assert.deepEqual(store.usageRows(), before);
  assert.equal(store.quotas().length, 4);
});

test('settings accept valid legacy fields as no-ops and never persist their credentials', async t => {
  const dir = await scratch(t), store = new StorageEngine(dir);
  const server = new LoopbackServer(store);
  t.after(async () => { await server.close(); store.close(); });
  const { port, token } = await server.start();
  const patch = data => fetch(`http://127.0.0.1:${port}/api/v1/settings`, { method: 'POST',
    headers: { 'x-omnibox-access': token }, body: JSON.stringify(data) });
  const result = await patch({ refreshMode: 'manual_only', privacyMasked: false, hudEnabled: false,
    geminiManualCookie: 'SID=fictional-only', geminiCookieSource: 'manual', antigravityLocale: 'zh-CN' });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { refreshMode: 'manual_only', privacyMasked: false, hudEnabled: false });
  assert.equal(store.preference('geminiManualCookie'), undefined);
  assert.equal(store.preference('antigravityLocale'), undefined);
  await assert.rejects(readFile(join(dir, 'gemini-web-cookie.json')), { code: 'ENOENT' });
  for (const input of [{ hudEnabled: null }, { privacyMasked: 'false' }, { refreshMode: 'never' }, { unknown: true },
    { geminiManualCookie: 'bad\nvalue' }, { geminiManualCookie: 42 }, { cursorI18n: [] }])
    assert.equal((await patch(input)).status, 400);
});

test('Codex quota normalizes email comparison, prefers response plan, and rejects a different identity', async t => {
  const home = await scratch(t);
  const jwt = body => 'e30.' + Buffer.from(JSON.stringify(body)).toString('base64url') + '.fixture';
  const auth = { tokens: { account_id: 'fixture', access_token: jwt({ email: 'Person@Example.TEST' }),
    id_token: jwt({ email: 'person@example.test', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }) } };
  await writeFile(join(home, 'auth.json'), JSON.stringify(auth));
  let responseEmail = 'PERSON@example.test', responsePlan = 'pro';
  const adapter = new CodexAdapter(home, async url => Response.json(url.endsWith('/usage') ? {
    email: responseEmail, plan_type: responsePlan, rate_limit: {
      primary_window: { used_percent: 60, limit_window_seconds: 18000, reset_at: (Date.now() + 9000000) / 1000 },
      secondary_window: { used_percent: 30, limit_window_seconds: 604800, reset_at: (Date.now() + 302400000) / 1000 },
    }, rate_limit_reset_credits: { available_count: 0 },
  } : {}));
  t.after(() => adapter.close());
  const context = { manual: false, gate: { read: (_, { readWithoutUI }) => readWithoutUI() } };
  const q = await adapter.quota(context);
  assert.equal(q.accountLabel, 'person@example.test'); assert.equal(q.plan, 'pro');
  assert.deepEqual(q.windows.map(w => w.kind), ['5h', 'weekly']);
  assert.deepEqual(q.windows.map(w => w.pace.status), ['ahead', 'behind']);
  responsePlan = undefined; responseEmail = { malformed: true };
  assert.equal((await adapter.quota(context)).plan, 'plus');
  responseEmail = 'different@example.test';
  await assert.rejects(adapter.quota(context), error => error.code === 'conflict');
  assert.deepEqual(JSON.parse(await readFile(join(home, 'auth.json'), 'utf8')), auth);
});

test('a matching filename or stale checkpoint cannot bind another session to the HUD', async t => {
  const home = await scratch(t); await mkdir(join(home, 'sessions'));
  const file = join(home, 'sessions', 'requested.jsonl');
  const lines = [['session_meta', { id: 'unrelated' }], ['turn_context', { turn_id: 't', model: 'gpt-5' }],
    ['token_usage_record', { response_id: 'r', usage: { input_tokens: 20, output_tokens: 5 } }]];
  await writeFile(file, lines.map(([type, payload]) => JSON.stringify({ type, payload, timestamp: new Date().toISOString() })).join('\n') + '\n');
  const store = new StorageEngine(':memory:'), adapter = new CodexAdapter(home);
  t.after(async () => { await adapter.close(); store.close(); });
  assert.equal(await adapter.hudMetrics('requested', 'pane', store), null);
  store.saveCheckpoint('codex-thread:' + adapter.nativeHomeHash + ':stale', { file, conversationId: 'unrelated' });
  assert.equal(await adapter.hudMetrics('stale', 'pane', store), null);
  assert.equal((await adapter.hudMetrics('unrelated', 'pane', store)).totalTokens, 25);
  store.saveCheckpoint('codex-thread:' + adapter.nativeHomeHash + ':requested', { file, conversationId: 'requested', usageConversationId: 'unrelated' });
  assert.equal(await adapter.hudMetrics('requested', 'pane', store), null, 'fresh file metadata wins over a stale thread pointer');
});

test('Pace stays absent for invalid fractions, clocks and impossible window duration/reset pairs', () => {
  const now = Date.now(), base = { kind: 'weekly', label: 'weekly', windowSeconds: 604800, remainingFraction: .6,
    resetAtIso: new Date(now + 100000).toISOString() };
  for (const patch of [{ windowSeconds: Infinity }, { remainingFraction: NaN }, { remainingFraction: -1 },
    { remainingFraction: 2 }, { resetAtIso: new Date(now - 1).toISOString() }, { resetAtIso: new Date(now + 604801000).toISOString() }])
    assert.equal(withPace({ ...base, ...patch }, now).pace, undefined);
  assert.equal(withPace(base, NaN).pace, undefined);
});

test('OpenAI price sheet and Codex-only revalue preserve missing-price locks and roll back real corrections', async t => {
  const store = new StorageEngine(':memory:'); t.after(() => store.close());
  store.addUsage(usage('known'));
  store.addUsage(usage('locked-unknown', { model: 'fixture-unknown', estimatedUsd: 7 }));
  store.addUsage(usage('missing', { model: 'gpt-fixture-new', estimatedUsd: null, estimatedSavedUsd: null }));
  store.addUsage(usage('legacy', { host: 'antigravity', estimatedUsd: 123 }));
  const feed = new PricingFeed(store), service = new RevalueService(store, feed);
  const sheet = feed.sheet();
  assert.equal(sheet.sourceUrl, 'https://developers.openai.com/api/docs/pricing');
  assert.ok(sheet.models.some(row => row.model === 'gpt-6.2-astra'));
  assert.ok(sheet.models.every(row => /^(gpt-|chatgpt-|codex|o[1-4])/.test(row.model)));
  const lock = store.getRateLock('codex', 'fixture', 'locked-unknown');
  feed.setOverride('gpt-5', { input: 3, cached: .1, output: 5 });
  const before = store.usageRows();
  const preview = service.preview('force_all');
  assert.equal(preview.changedCount, 1); assert.equal(preview.recordCount, 3);
  assert.deepEqual(store.usageRows(), before);
  assert.equal(service.apply('force_all', preview.previewId).applied, true);
  assert.deepEqual(store.getRateLock('codex', 'fixture', 'locked-unknown'), lock);
  assert.equal(store.usageRows().find(row => row.id === 'legacy').record.estimatedUsd, 123);
  assert.equal(store.usageRows().find(row => row.id === 'locked-unknown').record.estimatedUsd, 7);
  service.rollback();
  assert.deepEqual(store.usageRows(), before);
  feed.setOverride('gpt-fixture-new', { input: 4, cached: 0, output: 1 });
  assert.equal(service.apply('unpriced_only', service.preview('unpriced_only').previewId).changedCount, 1);
  service.rollback();
  assert.deepEqual(store.usageRows(), before);
});

test('Codex maintenance retains recent logs and core data, archives before clean and restores old files', async t => {
  const root = await scratch(t), home = join(root, '.codex'), stateDir = join(root, 'state');
  await mkdir(stateDir); await mkdir(home);
  const protectedNames = ['auth.json', 'config.toml', 'history.jsonl', 'omnibox.sqlite', 'state_5.sqlite', 'sessions/thread.jsonl', 'archived_sessions/old.jsonl'];
  for (const name of protectedNames) {
    const path = join(home, name); await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, 'protected fixture ' + name);
    assert.throws(() => assertContained(home, path), /受保护/);
  }
  const old = new Date(Date.now() - 10 * 86400000);
  for (const name of ['log/old.log', 'log/current.log', 'tmp/old.tmp', 'tmp/current.tmp', 'Cache/page']) {
    const path = join(home, name); await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, name);
    if (name.includes('old.')) await utimes(path, old, old);
  }
  await symlink(join(home, 'sessions'), join(home, 'log', 'linked'));
  let archives = 0;
  const roots = { stateDir, hosts: [{ id: 'codex', roots: [home] }] };
  const service = new MaintenanceService(roots, { archiveDatabases: async paths => {
    archives++; assert.deepEqual(paths, []); assert.equal(await readFile(join(home, 'log/old.log'), 'utf8'), 'log/old.log');
  } });
  assert.deepEqual(defaultMaintenanceRoots({}, root).hosts.map(host => host.id), ['codex']);
  const scan = await service.scan({ retentionDays: 7 });
  assert.ok(scan.protectedEntries.find(item => item.id === 'session-db').bytes > 0);
  assert.ok(scan.protectedEntries.find(item => item.id === 'codex-config').bytes > 0);
  const dry = await service.clean({ categories: ['runtime_cache', 'history_logs'], retentionDays: 7, dryRun: true });
  assert.equal(dry.dryRun, true); assert.equal(archives, 0);
  const result = await service.clean({ categories: ['runtime_cache', 'history_logs'], retentionDays: 7 });
  assert.equal(archives, 1); assert.equal(result.moved, 3);
  for (const name of protectedNames) assert.equal(await readFile(join(home, name), 'utf8'), 'protected fixture ' + name);
  for (const name of ['log/current.log', 'tmp/current.tmp']) assert.equal(await readFile(join(home, name), 'utf8'), name);
  await assert.rejects(readFile(join(home, 'log/old.log')), { code: 'ENOENT' });
  await service.undo(result.snapshotId);
  assert.equal(await readFile(join(home, 'log/old.log'), 'utf8'), 'log/old.log');
  const noArchive = new MaintenanceService(roots);
  await assert.rejects(noArchive.clean({ categories: ['history_logs'] }), /账单预归档/);
  const changing = new MaintenanceService(roots, { archiveDatabases: async () => { await utimes(join(home, 'log/old.log'), new Date(), new Date()); } });
  await assert.rejects(changing.clean({ categories: ['history_logs'] }), /仍在使用/);
  assert.equal(await readFile(join(home, 'log/old.log'), 'utf8'), 'log/old.log');
});

test('Codex CLI vs Desktop clientSource classification, backfill, and ledger API filtering work end-to-end', async t => {
  assert.equal(classifyCodexClientSource({ originator: 'codex_exec', source: 'exec' }), 'cli');
  assert.equal(classifyCodexClientSource({ originator: 'codex_exec', source: { subagent: {} } }), 'cli');
  assert.equal(classifyCodexClientSource({ originator: 'codex-tui', source: 'vscode' }), 'cli');
  assert.equal(classifyCodexClientSource({ originator: 'Codex Desktop', source: 'vscode' }), 'desktop');
  assert.equal(classifyCodexClientSource({ originator: 'codex_work_desktop', source: { subagent: {} } }), 'desktop');
  assert.equal(classifyCodexClientSource({ source: 'exec' }), 'cli');
  assert.equal(classifyCodexClientSource({ source: 'vscode' }), 'desktop');

  const dir = await scratch(t);
  const home = join(dir, 'codex');
  await mkdir(join(home, 'sessions'), { recursive: true });
  const nowIso = new Date().toISOString();
  const makeSession = (id, originator, source, inputTokens) => [
    ['session_meta', { id, originator, source }],
    ['turn_context', { turn_id: 'turn-1', model: 'gpt-5' }],
    ['token_usage_record', { turn_id: 'turn-1', response_id: 'resp-' + id, usage: { input_tokens: inputTokens, cached_input_tokens: 0, output_tokens: 10 } }],
  ].map(([type, payload]) => JSON.stringify({ type, payload, timestamp: nowIso })).join('\n') + '\n';

  await writeFile(join(home, 'sessions', 'rollout-cli-1.jsonl'), makeSession('cli-1', 'codex_exec', 'exec', 100));
  await writeFile(join(home, 'sessions', 'rollout-desk-1.jsonl'), makeSession('desk-1', 'codex_work_desktop', 'vscode', 300));

  const store = new StorageEngine(join(dir, 'state'));
  const adapter = new CodexAdapter(home);
  const server = new LoopbackServer(store, { adapters: [adapter] });
  t.after(async () => { await server.close(); store.close(); });
  const { port, token } = await server.start();
  await server.index();

  const call = (path) => fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-omnibox-access': token } });
  const all = await (await call('/api/v1/ledger/summary?window=all')).json();
  assert.equal(all.totalRecords, 2);
  const cli = await (await call('/api/v1/ledger/summary?window=all&source=cli')).json();
  assert.equal(cli.totalRecords, 1);
  assert.equal(cli.records[0].clientSource, 'cli');
  assert.equal(cli.summary.uncachedInput, 100);
  const desk = await (await call('/api/v1/ledger/summary?window=all&source=desktop')).json();
  assert.equal(desk.totalRecords, 1);
  assert.equal(desk.records[0].clientSource, 'desktop');
  assert.equal(desk.summary.uncachedInput, 300);

  const cliEvents = await (await call('/api/v1/ledger/events?window=all&source=cli')).json();
  assert.equal(cliEvents.total, 1);
  assert.equal(cliEvents.items[0].conversationId, 'cli-1');

  const invalid = await call('/api/v1/ledger/summary?window=all&source=bogus');
  assert.equal(invalid.status, 400);

  // Simulate legacy rows missing clientSource and checkpoint missing clientSource, then verify backfill on re-scan
  store.db.prepare("UPDATE usage_ledger SET data=json_remove(data,'$.clientSource')").run();
  store.db.prepare("UPDATE scan_checkpoints SET data=json_remove(data,'$.state.clientSource')").run();
  assert.equal(store.ledgerSummary('codex', 0, { clientSource: 'cli' }).records, 0);
  await server.index();
  assert.equal(store.ledgerSummary('codex', 0, { clientSource: 'cli' }).records, 1);
  assert.equal(store.ledgerSummary('codex', 0, { clientSource: 'desktop' }).records, 1);
});

test('today model and unpriced totals ignore requested historical window', async t => {
  const store = new StorageEngine(await scratch(t));
  t.after(() => store.close());
  store.addUsage(usage('today-unpriced', { estimatedUsd: null }));
  const result = store.ledgerSummary('codex', 1, { until: 2 });
  assert.equal(result.byModel.length, 0);
  assert.equal(result.todayByModel.length, 1);
  assert.equal(result.todayTotals.unpricedRecords, 1);
  assert.equal(result.allTimeTotals.unpricedRecords, 1);
  assert.equal(result.todayTotals.estimatedUsd, null);
});

test('forks remain main threads and configured quota hosts must be official HTTPS', async t => {
  const { isSubagentPayload } = await import('../src/adapters/codex/sessions.ts');
  const { codexBaseUrl, WeeklyResetGuard } = await import('../src/adapters/codex/quota.ts');
  assert.equal(isSubagentPayload({ forked_from: 'parent' }), false);
  assert.equal(isSubagentPayload({ source: { subagent: {} } }), true);
  const home = await scratch(t);
  for (const url of ['http://chatgpt.com', 'https://example.com', 'https://chatgpt.com.evil.test']) {
    await writeFile(join(home, 'config.toml'), 'chatgpt_base_url = "' + url + '"');
    assert.equal(await codexBaseUrl(home), 'https://chatgpt.com/backend-api');
  }
  const guard = new WeeklyResetGuard(), now = Date.now();
  const observe = remainingFraction => guard.observe('scope', 'app-server', [{ key: 'weekly', window: {
    kind: 'weekly', label: 'weekly', remainingFraction, resetAtIso: new Date(now + 86400000).toISOString(), windowSeconds: 604800,
  } }], now)[0].remainingFraction;
  assert.equal(observe(.1), .1);
  assert.equal(observe(.9), .1);
  assert.equal(observe(.9), .9);
});
