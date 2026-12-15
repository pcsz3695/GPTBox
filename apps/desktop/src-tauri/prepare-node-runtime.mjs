import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const probeScript = `import { DatabaseSync } from 'node:sqlite';
if (typeof DatabaseSync !== 'function') process.exit(1);
process.stdout.write(JSON.stringify({ version: process.version, platform: process.platform, arch: process.arch }));`;

export function supportedBundledVersion(version) {
  const match = /^v?(22)\.(\d+)\.(\d+)$/.exec(version);
  return Boolean(match && Number(match[2]) >= 15);
}

export function assertNativeBuildTarget(env = process.env, platform = process.platform, arch = process.arch) {
  const targetPlatform = { windows: 'win32', darwin: 'darwin', linux: 'linux' }[env.TAURI_ENV_PLATFORM] ?? env.TAURI_ENV_PLATFORM;
  const targetArch = { aarch64: 'arm64', x86_64: 'x64', i686: 'ia32', i586: 'ia32' }[env.TAURI_ENV_ARCH] ?? env.TAURI_ENV_ARCH;
  if ((targetPlatform && targetPlatform !== platform) || (targetArch && targetArch !== arch)
      || env.TAURI_ENV_TARGET_TRIPLE?.startsWith('universal-')) {
    throw new Error(`内置 Node 运行时目前只支持本机目标打包（${platform}/${arch}）；不能将本机 Node 装入 ${env.TAURI_ENV_TARGET_TRIPLE || `${targetPlatform}/${targetArch}`}。请在目标平台构建。`);
  }
}

export function nonSystemMacLibraries(output) {
  return output.split('\n').slice(1).map(line => line.trim().split(' (')[0])
    .filter(library => library && !library.startsWith('/usr/lib/') && !library.startsWith('/System/Library/'));
}

function validateStandaloneRuntime(binary, platform) {
  if (platform !== 'darwin') return;
  const output = execFileSync('/usr/bin/otool', ['-L', binary], {
    encoding: 'utf8', timeout: 5_000, maxBuffer: 65_536, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const external = nonSystemMacLibraries(output);
  if (external.length) throw new Error(`Node 依赖应用包外的动态库，无法独立分发：${external.join(', ')}`);
}

export function probeNode(binary, { platform = process.platform, arch = process.arch } = {}) {
  const output = execFileSync(binary, ['--input-type=module', '--eval', probeScript], {
    encoding: 'utf8', timeout: 5_000, maxBuffer: 16_384, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const info = JSON.parse(output);
  if (!supportedBundledVersion(info.version) || info.platform !== platform || info.arch !== arch) {
    throw new Error(`需要 Node 22.15+ 的 22.x ${platform}/${arch}，实际为 ${info.version} ${info.platform}/${info.arch}`);
  }
  return info;
}

export async function runtimeCandidates({ env = process.env, platform = process.platform, executable = process.execPath } = {}) {
  const name = platform === 'win32' ? 'node.exe' : 'node';
  const paths = [];
  const preferred = env.GPTBOX_NODE_BIN || env.OMNIBOX_NODE_BIN;
  if (preferred) paths.push(resolve(preferred));
  if (platform === 'darwin') paths.push('/Applications/GravityBox.app/Contents/Resources/runtime/node');
  const separator = platform === 'win32' ? ';' : delimiter;
  for (const directory of (env.PATH ?? '').split(separator).filter(Boolean)) paths.push(resolve(directory, name));
  if (executable) paths.push(executable);
  const home = env.HOME || env.USERPROFILE;
  if (home) {
    paths.push(join(home, '.agent-reach/bin', name), join(home, '.volta/bin', name));
    const nvm = join(home, '.nvm/versions/node');
    const versions = await readdir(nvm).catch(() => []);
    versions.filter(supportedBundledVersion)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .forEach(version => paths.push(join(nvm, version, 'bin', name)));
  }
  if (platform === 'darwin') paths.push('/opt/homebrew/bin/node', '/usr/local/bin/node');
  if (platform === 'win32') {
    if (env.ProgramFiles) paths.push(join(env.ProgramFiles, 'nodejs/node.exe'));
    if (env.NVM_SYMLINK) paths.push(join(env.NVM_SYMLINK, 'node.exe'));
  }
  return [...new Set(paths)];
}

export async function prepareNodeRuntime({
  directory = fileURLToPath(new URL('./sidecar/runtime/', import.meta.url)),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  candidates,
} = {}) {
  assertNativeBuildTarget(env, platform, arch);
  const attempted = [];
  for (const candidate of candidates ?? await runtimeCandidates({ env, platform })) {
    let source;
    let info;
    try {
      source = await realpath(candidate);
      if (!(await stat(source)).isFile()) throw new Error('不是普通文件');
      info = probeNode(source, { platform, arch });
      validateStandaloneRuntime(source, platform);
    } catch (error) {
      attempted.push(`${candidate}: ${error.message.split('\n')[0]}`);
      continue;
    }
    await mkdir(directory, { recursive: true });
    const target = join(directory, platform === 'win32' ? 'node.exe' : 'node');
    // Windows must be able to spawn the staging copy before it replaces node.exe.
    const staging = join(directory, `.node-${randomUUID()}${platform === 'win32' ? '.exe' : ''}`);
    try {
      await copyFile(source, staging, constants.COPYFILE_EXCL);
      await chmod(staging, 0o755);
      const copied = probeNode(staging, { platform, arch });
      validateStandaloneRuntime(staging, platform);
      if (copied.version !== info.version) throw new Error('复制期间 Node 版本发生变化');
      await rename(staging, target);
    } finally {
      await rm(staging, { force: true });
    }
    return { ...info, source, target };
  }
  throw new Error(`无法打包 Node 22.15+ 的 22.x 运行时。请设置 GPTBOX_NODE_BIN 指向兼容的 Node 可执行文件。\n${attempted.join('\n')}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await prepareNodeRuntime();
  console.log(`已打包 Node ${result.version} (${result.platform}/${result.arch}) 到 ${result.target}`);
}
