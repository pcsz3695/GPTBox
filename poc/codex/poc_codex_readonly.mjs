import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StorageEngine } from '../../packages/core/src/storage.ts';
import { scanSessions, sessionFiles } from '../../packages/core/src/adapters/codex/sessions.ts';
// Usage: node --experimental-strip-types poc_codex_readonly.mjs [CODEX_HOME]
// Freeze byte limits so a concurrent append cannot turn into a false duplicate.
const home = process.argv[2] || process.env.CODEX_HOME || join(homedir(), '.codex');
const files = await sessionFiles(home);
if (!files.length)
  throw new Error('未发现可验收的 Codex 会话');
const limits = new Map(await Promise.all(files.map(async (f) => [f, (await stat(f)).size])));
// Independent reference: sum raw per-response counters once by response_id. This does
// not import the ledger parser, its delta calculation, model prices, or its ID builder.

async function referenceTotals() {
  const seen = new Set(), nativeTurns = new Set(), legacyTurns = new Set();
  let input = 0, output = 0;
  for (const [file, size] of limits) {
    if (!size)
      continue;
    let tail = '', turn = '';
    for await (const chunk of createReadStream(file, { end: size - 1, encoding: 'utf8' })) {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop();
      for (const line of lines) {
        if (!line.trim())
          continue;
        const { type, payload: p } = JSON.parse(line);
        if (type === 'turn_context' || type === 'event_msg' && p?.type === 'task_started')
          turn = p.turn_id ?? turn;
        if (type === 'event_msg' && p?.type === 'token_count' && p.info?.total_token_usage)
          legacyTurns.add(file + '|' + turn);
        if (type !== 'token_usage_record' || !p.response_id || !p.usage)
          continue;
        nativeTurns.add(file + '|' + (p.turn_id ?? turn));
        if (seen.has(p.response_id) || !(p.usage.input_tokens || p.usage.output_tokens))
          continue;
        seen.add(p.response_id);
        input += p.usage.input_tokens;
        output += p.usage.output_tokens;
      }
    }
  }
  return { responses: seen.size, input, output, legacyOnlyTurns: [...legacyTurns].filter(k => !nativeTurns.has(k)).length };
}
const store = new StorageEngine(':memory:');
try {
  const options = { files, limits, recall: false };
  const first = await scanSessions(home, store, options), before = store.ledgerSummary();
  const replay = await scanSessions(home, store, { ...options, replay: true }), after = store.ledgerSummary();
  const incremental = await scanSessions(home, store, options);
  assert.ok(before.records > 0, '未发现可计量的用量');
  assert.equal(first.malformed + first.oversized, 0, '部分记录无法解析');
  assert.equal(replay.inserted, 0);
  assert.equal(incremental.inserted, 0);
  assert.deepEqual(after, before);
  const reference = await referenceTotals();
  if (!reference.legacyOnlyTurns) {
    assert.equal(before.records, reference.responses);
    assert.equal(before.uncachedInput + before.cacheRead + before.cacheWrite, reference.input);
    assert.equal(before.output, reference.output);
  }
  console.log(JSON.stringify({
    files: first.files, bytes: first.bytes, usageEvents: first.usageEvents,
    reference, uniqueUsageRecords: before.records, unpricedRecords: before.unpricedRecords, replayedBytes: replay.bytes, replayNewCharges: replay.inserted,
    incrementalBytes: incremental.bytes, incrementalNewCharges: incremental.inserted, malformed: first.malformed, oversized: first.oversized
  }));
} finally {
  store.close();
}
