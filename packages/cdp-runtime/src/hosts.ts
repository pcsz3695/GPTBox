import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { existsSync } from 'node:fs';
import codexSelectors from '../selectors/codex.json' with { type: 'json' };
import antigravitySelectors from '../selectors/antigravity.json' with { type: 'json' };
import cursorSelectors from '../selectors/cursor.json' with { type: 'json' };
import type { HostId } from '../../shared/src/index.ts';

export type ElectronHostId = 'codex' | 'antigravity' | 'cursor-grok';

export interface HostSelectors {
  host: ElectronHostId;
  bundleId: string;
  worldName: string;
  blockedPath: string;
  allowedPath: string;
  pageOrigin: string;
  composer: { inputBox: string; surface: string; editable: string };
  pane: { main: string; nested: string; slotAttr: string };
  exclude: string[];
  modelTrigger: string;
  i18n: boolean;
  i18nProtect?: string[];
  i18nScope?: string;
}

export interface HostProfile {
  id: ElectronHostId;
  displayName: string;
  bundleId: string;
  teamId: string;
  executableName: string;
  i18n: boolean;
  selectors: HostSelectors;
  appCandidates(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string): string[];
  profileCandidates(appPath: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string): string[];
  appPath(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string): string;
  profileDir(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv, home?: string): string;
  asarPath(appPath: string, platform?: NodeJS.Platform): string;
}

function appSupport(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === 'win32') return (env.APPDATA?.trim() || join(home, 'AppData', 'Roaming'));
  return join(home, 'Library', 'Application Support');
}

function profile(id: ElectronHostId, name: string, bundleId: string, teamId: string): HostProfile {
  const names = id === 'codex' ? ['Codex', 'ChatGPT'] : [name];
  function appCandidates(platform = process.platform, env = process.env, home = homedir()) {
    return names.flatMap(n => platform === 'win32' ? [
      join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Programs', n),
      join(env.ProgramFiles || 'C:\\Program Files', n),
    ] : [join('/Applications', n + '.app'), join(home, 'Applications', n + '.app')]);
  }
  function profileCandidates(root: string, platform = process.platform, env = process.env, home = homedir()) {
    const variant = basename(root, '.app');
    const dirs = id === 'codex' ? [...new Set(['Codex', variant, 'ChatGPT', 'com.openai.codex'])] : [name];
    return dirs.map(n => join(appSupport(platform, env, home), n));
  }
  function appPath(platform = process.platform, env = process.env, home = homedir()) {
    const candidates = appCandidates(platform, env, home);
    return candidates.find(p => existsSync(platform === 'win32' ? join(p, basename(p) + '.exe') :
      join(p, 'Contents', 'MacOS', basename(p, '.app')))) ?? candidates[0]!;
  }
  return {
    id, displayName: name, bundleId, teamId, executableName: name, i18n: id !== 'codex',
    selectors: ({ codex: codexSelectors, antigravity: antigravitySelectors, 'cursor-grok': cursorSelectors }[id]) as HostSelectors, appPath, appCandidates, profileCandidates,
    profileDir(platform = process.platform, env = process.env, home = homedir()) {
      const dirs = profileCandidates(appPath(platform, env, home), platform, env, home);
      return dirs.find(p => existsSync(join(p, 'DevToolsActivePort'))) ?? dirs[0]!;
    },
    asarPath(root, platform = process.platform) {
      return platform === 'win32' ? join(root, 'resources', 'app.asar') : join(root, 'Contents', 'Resources', 'app.asar');
    },
  };
}

export const ANTIGRAVITY = profile('antigravity', 'Antigravity', 'com.google.antigravity', 'EQHXZ8M8AV');
export const CODEX = profile('codex', 'Codex', 'com.openai.codex', '2DC432GLL2');
export const CURSOR = profile('cursor-grok', 'Cursor', 'com.todesktop.230313mzl4w4u92', 'VDXQ22DGB9');

export const HOSTS: Record<ElectronHostId, HostProfile> = {
  antigravity: ANTIGRAVITY,
  codex: CODEX,
  'cursor-grok': CURSOR,
};

export function profileFor(host: HostId): HostProfile | undefined {
  if (host === 'codex' || host === 'antigravity' || host === 'cursor-grok') return HOSTS[host];
  return undefined;
}

export const WORLD = 'OMNIBOX-isolated-v1';
export const HUD_BINDING = '__omniboxHudBridge';
export const I18N_BINDING = '__omniboxI18nChanged';
export const LEGACY_PATCH_RE =
  /ANTIGRAVITY CHINESE LOCALIZATION START|injectAntigravityI18n|__ANTIGRAVITY_I18N_DATA__|createI18nEngine|__ag_hanhua_engine__|CURSOR CHINESE LOCALIZATION START|injectCursorI18n|__CURSOR_I18N_DATA__|__cursor_hanhua_engine__/;
