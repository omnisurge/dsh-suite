import { constants as fsConstants } from 'node:fs';
import { access, lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { ACP_BUILT_IN_PRESETS, type AcpBinarySource, type AcpPresetDefinition } from './acp-types.js';
import { resolveDshHome } from './dsh-home.js';

export interface AcpBinaryResolution {
  readonly found: boolean;
  readonly resolvedPath: string | null;
  readonly source: AcpBinarySource | null;
}

const PRESET_MAP = new Map<string, AcpPresetDefinition>(
  ACP_BUILT_IN_PRESETS.map((preset) => [preset.id, preset]),
);

// Known direct desktop executables supplement the ordinary app resource layout.
const APP_EXEC_DIRS: Readonly<Record<string, readonly string[]>> = {
  'cursor-agent': ['Cursor.app/Contents/MacOS'],
  antigravity: ['Antigravity.app/Contents/MacOS', 'Antigravity.app/Contents/Resources/app/extensions/antigravity/bin'],
};
const APP_SCAN_TTL_MS = 5000;
const macApplicationBins = new Map<string, { key: string; expires: number; bins: Promise<string[]> }>();

const MANAGED_RELEASE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WIN_NATIVE_EXTENSIONS = ['.exe', '.com'];

function expandTilde(rawPath: string): string {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return join(homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function hasPathSeparator(command: string): boolean {
  return command.includes('/') || command.includes('\\') || command.startsWith('~');
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  // ACP always uses shell:false; npm batch/PowerShell/extensionless shell shims are not launchable.
  if (process.platform === 'win32' && !WIN_NATIVE_EXTENSIONS.includes(extname(candidate).toLowerCase())) return false;
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    if (process.platform === 'win32') return true;
    await access(candidate, fsConstants.X_OK);
    return (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function withWinExts(name: string): string[] {
  if (process.platform !== 'win32') return [name];
  const ext = extname(name).toLowerCase();
  if (ext) return WIN_NATIVE_EXTENSIONS.includes(ext) ? [name] : [];
  return WIN_NATIVE_EXTENSIONS.map((suffix) => name + suffix);
}

async function versionDirectories(root: string, pattern: RegExp): Promise<string[]> {
  // Missing or unreadable optional install locations do not make a binary present.
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && pattern.test(entry.name)).map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left, 'en', { numeric: true }));
}

async function macAppBinDirs(root: string): Promise<string[]> {
  const directory = await stat(root).catch(() => null);
  if (!directory?.isDirectory()) {
    macApplicationBins.delete(root);
    return [];
  }
  // New bundles invalidate immediately; a short TTL also catches changes inside an existing bundle.
  const key = JSON.stringify([directory.dev, directory.ino, directory.mtimeMs, directory.ctimeMs]);
  const now = Date.now();
  const cached = macApplicationBins.get(root);
  if (cached?.key === key && cached.expires > now) return cached.bins;
  const bins = (async () => {
    const apps = await versionDirectories(root, /^[^.].*\.app$/iu);
    const dirs = await Promise.all(apps.map(async (name) => {
      const app = join(root, name, 'Contents', 'Resources', 'app');
      const extensions = join(app, 'extensions');
      const vendors = await versionDirectories(extensions, /^[^.]/u);
      const extensionDirs = await Promise.all(vendors.map(async (vendor) => {
        const path = join(extensions, vendor);
        return (await versionDirectories(path, /^[^.]/u)).map((extension) => join(path, extension, 'bin'));
      }));
      return [join(app, 'bin'), ...extensionDirs.flat()];
    }));
    return dirs.flat();
  })();
  macApplicationBins.set(root, { key, expires: now + APP_SCAN_TTL_MS, bins });
  return bins;
}

async function commonBinDirs(home: string): Promise<string[]> {
  const windows = process.platform === 'win32';
  const platformDirs = windows ? [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'),
    process.env.APPDATA && join(process.env.APPDATA, 'npm'),
  ].filter((dir): dir is string => Boolean(dir && isAbsolute(dir))) : [
    '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/opt/homebrew/opt/node/bin', '/usr/local/opt/node/bin',
  ];
  const nvm = join(home, '.nvm', 'versions', 'node');
  const local = join(home, '.local');
  const fnm = join(home, '.fnm', 'node-versions');
  const [nvmVersions, localVersions, fnmVersions] = await Promise.all([
    versionDirectories(nvm, /^v?\d/),
    versionDirectories(local, /^node-v?\d/),
    versionDirectories(fnm, /^v?\d/),
  ]);
  return [
    ...platformDirs,
    ...['.local/bin', '.npm-global/bin', '.pnpm-global/bin', '.local/share/pnpm', 'Library/pnpm',
      '.volta/bin', '.asdf/shims', '.mise/shims', '.local/share/mise/shims', '.claude/local',
      '.bun/bin', '.cargo/bin', 'bin', '.kimi-code/bin', '.codebuddy/bin', '.mimocode/bin',
      '.grok/bin', '.codeium/windsurf/bin', '.gemini/antigravity/bin'].map((dir) => join(home, dir)),
    ...nvmVersions.map((version) => join(nvm, version, 'bin')),
    ...localVersions.map((version) => join(local, version, 'bin')),
    ...fnmVersions.map((version) => join(fnm, version, 'installation', 'bin')),
  ];
}

async function activeManagedRelease(root: string): Promise<string | undefined> {
  const pointer = join(root, 'active.json');
  try {
    const info = await lstat(pointer);
    if (!info.isFile() || info.size > 8192) return undefined;
    const release = JSON.parse(await readFile(pointer, 'utf8'))?.releaseId;
    return typeof release === 'string' && MANAGED_RELEASE_RE.test(release) ? release : undefined;
  } catch {
    // A missing or invalid preference must not hide a usable installed version.
    return undefined;
  }
}

async function managedBinDirs(home: string, presetId: string): Promise<string[]> {
  const toolId = presetId === 'antigravity' ? 'antigravity-acp' : presetId;
  const toolRoots = [join(resolveDshHome(undefined, process.env), 'acp-runtime', 'tools'), join(home, '.t3', 'tools')];
  const perRoot = await Promise.all(toolRoots.map(async (toolsRoot) => {
    const tool = join(toolsRoot, toolId);
    const target = join(tool, process.platform + '-' + process.arch);
    const versions = join(target, 'versions');
    const [active, entries] = await Promise.all([
      activeManagedRelease(target), versionDirectories(versions, MANAGED_RELEASE_RE),
    ]);
    const releases = active && entries.includes(active) ? [active, ...entries.filter((entry) => entry !== active)] : entries;
    return [...releases.map((version) => join(versions, version)), target, tool, join(toolsRoot, 'bin'), toolsRoot];
  }));
  return perRoot.flat();
}

export function acpAbsolutePathDirs(pathEnv: string | undefined): string[] {
  return [...new Set((pathEnv ?? '').split(delimiter).filter(isAbsolute))];
}

async function findInDirs(dirs: readonly string[], names: readonly string[], directoryFirst = false): Promise<string | null> {
  const pathsOf = (dir: string, name: string) => withWinExts(name).map((variant) => join(dir, variant));
  // Preserve command priority on PATH; release and app layouts instead have an ordered directory preference.
  const candidates = directoryFirst
    ? dirs.flatMap((dir) => names.flatMap((name) => pathsOf(dir, name)))
    : names.flatMap((name) => dirs.flatMap((dir) => pathsOf(dir, name)));
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function getBuiltInAcpPreset(id: string): AcpPresetDefinition | undefined {
  return PRESET_MAP.get(id);
}

/**
 * Passive discovery: installed directory entries/activation metadata, then `stat` / `X_OK` for commands.
 * Never executes the external command or forks a shell.
 */
export async function resolveAcpBinary(
  command: string,
  options?: {
    readonly agentId?: string;
    readonly pathEnv?: string;
    readonly usePresetCandidates?: boolean;
  },
): Promise<AcpBinaryResolution> {
  const trimmed = typeof command === 'string' ? command.trim() : '';
  if (!trimmed) {
    return { found: false, resolvedPath: null, source: null };
  }

  // Explicit path configured by user: do not silently fall back to unrelated binaries.
  if (hasPathSeparator(trimmed)) {
    const expanded = expandTilde(trimmed);
    const resolved = isAbsolute(expanded) ? expanded : resolve(expanded);
    if (await isExecutableFile(resolved)) {
      return { found: true, resolvedPath: resolved, source: 'explicit' };
    }
    return { found: false, resolvedPath: null, source: null };
  }

  const home = homedir();
  const preset = options?.agentId ? PRESET_MAP.get(options.agentId) : undefined;
  const builtIn = preset && options?.usePresetCandidates !== false && trimmed === preset.defaultCommand ? preset : undefined;
  // The Antigravity server and its packaged .par form are both primary; agy is the CLI fallback.
  const primaryNames = builtIn?.id === 'antigravity' ? [trimmed, 'agy_acp_server.par'] : [trimmed];
  const compatibilityNames = (builtIn?.commandCandidates ?? []).filter((name) => !primaryNames.includes(name));
  const pathDirs = acpAbsolutePathDirs(options?.pathEnv ?? process.env.PATH);
  const tiers: [AcpBinarySource, () => string[] | Promise<string[]>][] = [
    ['path', () => pathDirs],
    ['common-dir', async () => (await commonBinDirs(home)).filter((dir) => !pathDirs.includes(dir))],
  ];
  if (builtIn) tiers.push(['managed', () => managedBinDirs(home, builtIn.id)]);
  if (process.platform === 'darwin') {
    tiers.push(['app-bundle', async () => {
      const roots = [join(home, 'Applications'), '/Applications'];
      const resourceDirs = (await Promise.all(roots.map(macAppBinDirs))).flat();
      const direct = builtIn ? APP_EXEC_DIRS[builtIn.id] ?? [] : [];
      return [...resourceDirs, ...roots.flatMap((root) => direct.map((dir) => join(root, dir)))];
    }]);
  }
  // An alias in PATH is not stronger evidence than the real ACP command in a later tier.
  const scanned = new Map<AcpBinarySource, string[]>();
  for (const names of [primaryNames, compatibilityNames]) {
    if (names.length === 0) continue;
    for (const [source, listDirs] of tiers) {
      const dirs = scanned.get(source) ?? await listDirs();
      scanned.set(source, dirs);
      const resolvedPath = await findInDirs(dirs, names, source === 'managed');
      if (resolvedPath) return { found: true, resolvedPath, source };
    }
  }

  return { found: false, resolvedPath: null, source: null };
}

const CLI_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

export function isAcpCliVersion(value: unknown): value is string {
  return typeof value === 'string' && CLI_VERSION_RE.test(value);
}

export function extractAcpCliVersion(output: string): string | null {
  for (const match of output.matchAll(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/gu)) {
    if (isAcpCliVersion(match[0])) return match[0];
  }
  return null;
}

/** Read version metadata only; this never executes the resolved CLI or accesses the network. */
export async function readPassiveAcpCliVersion(agentId: string, resolvedPath: string | null): Promise<string | null> {
  if (!resolvedPath) return null;
  const realPath = await realpath(resolvedPath).catch(() => null);
  if (!realPath) return null;
  if (agentId === 'antigravity') {
    try {
      const record = JSON.parse(await readFile(join(dirname(realPath), '.install-complete.json'), 'utf8')) as { version?: unknown };
      return isAcpCliVersion(record.version) ? record.version : null;
    } catch {
      return null;
    }
  }
  const npmLayout = agentId === 'claude-code' || agentId === 'codex' || realPath.split(/[\\/]/u).includes('node_modules');
  if (!npmLayout) return null;
  let directory = dirname(realPath);
  for (let depth = 0; depth <= 4; depth += 1) {
    try {
      const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as { version?: unknown };
      if (isAcpCliVersion(manifest.version)) return manifest.version;
    } catch {
      // Continue through the bounded package layout; absent metadata means unknown, not a failure.
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}
