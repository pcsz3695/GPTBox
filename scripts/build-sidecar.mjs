import { build } from 'esbuild';
import { chmod, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const file = path => fileURLToPath(new URL(path, root));
await build({
  entryPoints: { 'omnibox-core': file('packages/core/src/main.ts') },
  outdir: file('apps/desktop/src-tauri/sidecar'), outExtension: { '.js': '.mjs' },
  bundle: true, format: 'esm', platform: 'node', target: 'node22.15',
  plugins: [{
    name: 'embed-display-scripts',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]cdp-runtime[\\/]src[\\/]assets\.ts$/ }, async () => {
        const read = name => readFile(file('packages/cdp-runtime/runtime/' + name), 'utf8');
        const hud = await read('hud-widget.js');
        return { contents: 'export const loadRuntimeScripts = () => (' + JSON.stringify({ hud }) + ');', loader: 'js' };
      });
    },
  }],
});
await chmod(file('apps/desktop/src-tauri/sidecar/omnibox-core.mjs'), 0o644);
