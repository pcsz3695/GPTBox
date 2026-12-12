import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), 'omnibox-pocs-'));
try {
  const dir = join(scratch, 'sessions');
  await mkdir(dir);
  const make = (type, payload) => JSON.stringify({ timestamp: '2026-01-01T12:00:00.000Z', type, payload });
  await writeFile(join(dir, 'fixture.jsonl'), [
    make('session_meta', { id: 'fixture' }), make('turn_context', { turn_id: 'turn', model: 'gpt-5' }),
    make('token_usage_record', { response_id: 'response', turn_id: 'turn', usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 4 } }), '',
  ].join('\n'));
  for (const args of [['poc/codex/poc_codex_readonly.mjs', scratch]]) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', ...args], { cwd: root, stdio: 'inherit' });
    if (result.error || result.status !== 0) throw new Error(args[0] + ' 验收失败', { cause: result.error });
  }
} finally { await rm(scratch, { recursive: true, force: true }); }
