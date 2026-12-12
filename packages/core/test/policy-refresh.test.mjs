import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, utimes, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refreshDelay } from '../src/policy.ts';

const MINUTE = 60_000;
const quiet = { codingHomes: { codexHome: '/nonexistent-omnibox-codex', antigravityHome: '/nonexistent-omnibox-agy' } };

test('refreshDelay follows the six-tier panel, coding, and power table', () => {
  const now = 10 * 60 * MINUTE;
  assert.equal(refreshDelay('manual_only', { ...quiet, panelOpen: true }, now), null);
  assert.equal(refreshDelay('adaptive', { ...quiet, lowPower: true, lastPanelMs: now }, now), 30 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, thermalPressure: true, lastPanelMs: now }, now), 30 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, thermalState: 'serious', lastPanelMs: now }, now), 30 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, thermalState: 'critical', panelOpen: true }, now), 30 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, thermalState: 2, lastPanelMs: now }, now), 30 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, thermalState: 'fair', lastPanelMs: now }, now), 2 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, panelOpen: true }, now), 2 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, lastPanelMs: now + 1000 }, now), 2 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, lastPanelMs: now - 5 * MINUTE }, now), 2 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, lastPanelMs: now - 5 * MINUTE - 1 }, now), 5 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, lastPanelMs: now - 60 * MINUTE }, now), 5 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, lastPanelMs: now - 60 * MINUTE - 1 }, now), 15 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, lastPanelMs: now - 4 * 60 * MINUTE + 1 }, now), 15 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, lastPanelMs: now - 4 * 60 * MINUTE }, now), 30 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet }, now), 30 * MINUTE);
  assert.equal(refreshDelay('adaptive', { ...quiet, lastActiveMs: now }, now), 30 * MINUTE);
  assert.equal(refreshDelay('adaptive', { codingActivityMs: now - 4 * MINUTE }, now), 5 * MINUTE);
  assert.equal(refreshDelay('adaptive', { codingActivityMs: now - 5 * MINUTE }, now), 30 * MINUTE);
  assert.equal(refreshDelay('adaptive', { codingActivityMs: now - MINUTE, lastPanelMs: now - 2 * 60 * MINUTE }, now), 5 * MINUTE);
  assert.equal(refreshDelay('adaptive', { codingActivityMs: now, lowPower: true }, now), 30 * MINUTE);
});

test('coding activity uses session log mtime and does not follow symlinks or read contents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omnibox-coding-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codex = join(root, 'codex');
  const agy = join(root, 'agy');
  const sessions = join(codex, 'sessions', '2026', '12', '06');
  const conversations = join(agy, 'conversations');
  await mkdir(sessions, { recursive: true });
  await mkdir(conversations, { recursive: true });
  const outside = join(root, 'outside.jsonl');
  await writeFile(outside, 'SECRET_TOKEN recent');
  const now = Date.now();
  await utimes(outside, new Date(now), new Date(now));
  await symlink(outside, join(sessions, 'rollout-linked.jsonl'));
  const stale = join(sessions, 'rollout-stale.jsonl');
  await writeFile(stale, 'SECRET_TOKEN stale');
  await utimes(stale, new Date(now - 10 * MINUTE), new Date(now - 10 * MINUTE));
  const homes = { codingHomes: { codexHome: codex, antigravityHome: agy } };
  assert.equal(refreshDelay('adaptive', homes, Date.now()), 30 * MINUTE);
  const fresh = join(conversations, 'live.db-wal');
  await writeFile(fresh, 'SECRET_TOKEN wal');
  await utimes(fresh, new Date(now), new Date(now));
  assert.equal(refreshDelay('adaptive', homes, Date.now()), 5 * MINUTE);
});
