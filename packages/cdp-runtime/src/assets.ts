import { readFileSync } from 'node:fs';

export function loadRuntimeScripts() {
  return {
    hud: readFileSync(new URL('../runtime/hud-widget.js', import.meta.url), 'utf8'),
  };
}
