import { chmod, readdir } from 'node:fs/promises';

// npm --workspace sets the working directory, but resolve assets from this file
// so invoking this hook directly or from a packaged build has the same result.
const directory = new URL('../src-tauri/sidecar/', import.meta.url);
const entries = await readdir(directory, { withFileTypes: true });
if (!entries.some(entry => entry.isFile() && entry.name === 'omnibox-core.mjs')) {
  throw new Error('缺少已构建的本地服务，请先构建 @omnibox/core。');
}
for (const entry of entries) {
  if (entry.isFile() && entry.name.endsWith('.mjs')) {
    await chmod(new URL(entry.name, directory), 0o644);
  }
}
