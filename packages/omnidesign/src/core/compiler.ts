import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assertPathWithinRoot,
  CODE_FILE_EXTS,
  CSS_FILE_EXTS,
  JSON_FILE_EXTS,
  MAX_CONFIG_FILE_BYTES,
  MAX_SHARED_ASSET_BYTES,
  MAX_SOURCE_FILE_BYTES,
  readSafeRegularTextFile,
  validateSafeDirectory,
  type SafeTextFileResult,
} from './safe-fs.js';
import { OmniDesignValidationError, SESSION_ID_RE } from './schema.js';

const KIT_CACHE_SCHEMA_VERSION = 'od-kit-v1';
const MAX_MEMORY_KIT_ENTRIES = 16;
const MAX_CONFIG_WALK_DEPTH = 32;
const MAX_LOCKFILE_WALK_DEPTH = 16;
const MAX_EXTERNALS_COUNT = 64;
const MAX_CSS_PATHS_COUNT = 16;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const VIRTUAL_NS_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?![\\/])/;
const REMOTE_HTTP_RE = /^https?:\/\//i;
const LOCKFILE_CANDIDATES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb'] as const;
const CORE_REACT_SPECIFIERS = ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'] as const;

export const TSX_MOUNT_HTML = '<div data-od-tsx-mount="1"></div>';

interface EsbuildOutputFile {
  path: string;
  text: string;
}

interface EsbuildMetafileInput {
  imports?: Array<{ path: string; kind: string; original?: string }>;
}

interface EsbuildMetafileOutput {
  exports?: string[];
}

interface EsbuildMetafile {
  inputs: Record<string, EsbuildMetafileInput>;
  outputs: Record<string, EsbuildMetafileOutput>;
}

interface EsbuildBuildResult {
  outputFiles?: EsbuildOutputFile[];
  metafile?: EsbuildMetafile;
}

interface EsbuildPluginBuild {
  onResolve: (
    opts: { filter: RegExp; namespace?: string },
    cb: (args: { path: string; resolveDir: string; importer: string }) =>
      | { path?: string; namespace?: string; external?: boolean; errors?: Array<{ text: string }> }
      | null
      | undefined
      | Promise<{ path?: string; namespace?: string; external?: boolean; errors?: Array<{ text: string }> } | null | undefined>,
  ) => void;
  onLoad: (
    opts: { filter: RegExp; namespace?: string },
    cb: (args: { path: string }) =>
      | { contents: string; loader?: string; resolveDir?: string }
      | null
      | undefined
      | Promise<{ contents: string; loader?: string; resolveDir?: string } | null | undefined>,
  ) => void;
}

interface EsbuildPlugin {
  name: string;
  setup: (build: EsbuildPluginBuild) => void;
}

interface EsbuildLike {
  build: (options: Record<string, unknown>) => Promise<EsbuildBuildResult>;
}

declare const __OMNIDESIGN_SUITE__: boolean;
const suiteBuild = typeof __OMNIDESIGN_SUITE__ !== 'undefined' && __OMNIDESIGN_SUITE__;
// esbuild starts its service lazily. Only the Suite owns this copy and can stop its child on unload.
const suiteCompiler = suiteBuild
  ? createRequire(import.meta.url)('./omnidesign-esbuild.cjs') as EsbuildLike & { stop(): Promise<void> }
  : undefined;

export function stopSuiteCompiler(): Promise<void> | undefined {
  return suiteCompiler?.stop();
}

let cachedEsbuild: EsbuildLike | null = null;

function isEsbuildModule(mod: unknown): mod is EsbuildLike {
  if (!mod || typeof mod !== 'object') return false;
  const rec = mod as { build?: unknown; default?: { build?: unknown } };
  return typeof rec.build === 'function' || typeof rec.default?.build === 'function';
}

function unwrapEsbuild(mod: unknown): EsbuildLike {
  const rec = mod as { build?: EsbuildLike['build']; default?: { build?: EsbuildLike['build'] } };
  if (typeof rec.build === 'function') return { build: rec.build.bind(rec) };
  return { build: rec.default!.build!.bind(rec.default) };
}

export async function loadEsbuild(resolveDir?: string): Promise<EsbuildLike> {
  if (suiteCompiler) return suiteCompiler;
  if (cachedEsbuild) return cachedEsbuild;

  const tryDynamicImport = async (target: string): Promise<EsbuildLike | null> => {
    try {
      const mod = await import(target);
      if (isEsbuildModule(mod)) return unwrapEsbuild(mod);
    } catch {
      // Try next candidate.
    }
    return null;
  };

  const tryRequire = (target: string): EsbuildLike | null => {
    try {
      const req = createRequire(import.meta.url);
      const mod = req(target);
      if (isEsbuildModule(mod)) return unwrapEsbuild(mod);
    } catch {
      // Try next candidate.
    }
    return null;
  };

  const envPath = process.env.OMNIDESIGN_ESBUILD_PATH?.trim();
  if (envPath) {
    const abs = resolve(envPath);
    const fromEnv = (await tryDynamicImport(pathToFileURL(abs).href)) ?? tryRequire(abs);
    if (fromEnv) {
      cachedEsbuild = fromEnv;
      return fromEnv;
    }
  }

  // Prefer the vendored esbuild shipped beside the standalone Antigravity/DSH plugin entry.
  const here = dirname(fileURLToPath(import.meta.url));
  const vendorRoots = [join(here, 'vendor', 'esbuild'), join(here, '..', 'vendor', 'esbuild')];
  const binRel = process.platform === 'win32' ? 'esbuild.exe' : join('bin', 'esbuild');
  for (const vendorRoot of vendorRoots) {
    const mainJs = join(vendorRoot, 'lib', 'main.js');
    const binPath = join(vendorRoot, binRel);
    if (existsSync(mainJs)) {
      const prevBinEnv = process.env.ESBUILD_BINARY_PATH;
      if (!prevBinEnv && existsSync(binPath)) {
        process.env.ESBUILD_BINARY_PATH = binPath;
      }
      const loaded = tryRequire(mainJs) ?? (await tryDynamicImport(pathToFileURL(mainJs).href));
      if (loaded) {
        cachedEsbuild = loaded;
        return loaded;
      }
      if (!prevBinEnv && process.env.ESBUILD_BINARY_PATH === binPath) {
        delete process.env.ESBUILD_BINARY_PATH;
      }
    }
  }

  const anchors: string[] = [];
  if (resolveDir && isAbsolute(resolveDir)) {
    anchors.push(join(resolveDir, 'package.json'));
  }
  anchors.push(join(process.cwd(), 'package.json'));
  anchors.push(import.meta.url);

  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      const resolved = req.resolve('esbuild');
      const loaded = tryRequire(resolved) ?? (await tryDynamicImport(pathToFileURL(resolved).href));
      if (loaded) {
        cachedEsbuild = loaded;
        return loaded;
      }
    } catch {
      // Continue trying next anchor.
    }
  }

  const bare = await tryDynamicImport('esbuild');
  if (bare) {
    cachedEsbuild = bare;
    return bare;
  }

  throw new OmniDesignValidationError(
    'ESBUILD_UNAVAILABLE',
    'Unable to resolve esbuild for TSX/Kit/Story compilation. Set OMNIDESIGN_ESBUILD_PATH or install esbuild in the workspace.',
  );
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeExternalsList(raw: unknown, fieldLabel: string, errorCode: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new OmniDesignValidationError(errorCode, `${fieldLabel} must be an array of module specifiers`);
  }
  if (raw.length > MAX_EXTERNALS_COUNT) {
    throw new OmniDesignValidationError(errorCode, `${fieldLabel} exceeds max count (${MAX_EXTERNALS_COUNT})`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'string' || !item.trim()) {
      throw new OmniDesignValidationError(errorCode, `${fieldLabel}[${i}] must be a non-empty string`);
    }
    const spec = item.trim();
    if (spec.length > 128) {
      throw new OmniDesignValidationError(errorCode, `${fieldLabel}[${i}] exceeds max length (128)`);
    }
    if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('\\') || URL_SCHEME_RE.test(spec)) {
      throw new OmniDesignValidationError(
        errorCode,
        `${fieldLabel}[${i}] must be a bare module specifier, got "${spec}"`,
      );
    }
    if (!seen.has(spec)) {
      seen.add(spec);
      out.push(spec);
    }
  }
  return out;
}

export interface DiscoveredOmniDesignConfig {
  configPath: string;
  configRealPath: string;
  configFile: SafeTextFileResult;
  workspaceRoot: string;
  kitEntryPath?: string;
  kitFile?: SafeTextFileResult;
  externals?: string[];
  cssPaths?: string[];
  cssFiles?: SafeTextFileResult[];
  inlineCss?: string;
}

export async function discoverOmniDesignConfig(startDir: string): Promise<DiscoveredOmniDesignConfig | null> {
  const { realPath: startReal } = await validateSafeDirectory(startDir, 'resolveDir', 'INVALID_RESOLVE_DIR');
  let cur = startReal;

  for (let depth = 0; depth < MAX_CONFIG_WALK_DEPTH; depth += 1) {
    const candidate = join(cur, '.omnidesign.json');
    let found = false;
    try {
      await lstat(candidate);
      found = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    if (found) {
      const configFile = await readSafeRegularTextFile(candidate, {
        fieldLabel: '.omnidesign.json',
        pathErrorCode: 'INVALID_CONFIG',
        sizeErrorCode: 'INVALID_CONFIG',
        allowedExts: JSON_FILE_EXTS,
        maxBytes: MAX_CONFIG_FILE_BYTES,
      });

      let parsed: unknown;
      try {
        parsed = JSON.parse(configFile.content);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new OmniDesignValidationError('INVALID_CONFIG', `Invalid JSON in ${configFile.realPath}: ${msg}`);
      }
      if (!isPlainObject(parsed)) {
        throw new OmniDesignValidationError('INVALID_CONFIG', `.omnidesign.json must be a JSON object`);
      }

      const workspaceRoot = dirname(configFile.realPath);
      const rawKit = parsed.kitEntry !== undefined ? parsed.kitEntry : parsed.kitEntryPath;
      let kitEntryPath: string | undefined;
      let kitFile: SafeTextFileResult | undefined;

      if (rawKit !== undefined && rawKit !== null) {
        if (typeof rawKit !== 'string' || !rawKit.trim()) {
          throw new OmniDesignValidationError('INVALID_KIT_PATH', `.omnidesign.json kitEntry must be a non-empty string`);
        }
        const trimmedKit = rawKit.trim();
        if (URL_SCHEME_RE.test(trimmedKit)) {
          throw new OmniDesignValidationError('INVALID_KIT_PATH', `.omnidesign.json kitEntry must not be a URL`);
        }
        const resolvedKit = isAbsolute(trimmedKit) ? trimmedKit : resolve(workspaceRoot, trimmedKit);
        kitFile = await readSafeRegularTextFile(resolvedKit, {
          fieldLabel: '.omnidesign.json kitEntry',
          pathErrorCode: 'INVALID_KIT_PATH',
          sizeErrorCode: 'INVALID_KIT',
          allowedExts: CODE_FILE_EXTS,
          maxBytes: MAX_SOURCE_FILE_BYTES,
        });
        assertPathWithinRoot(kitFile.realPath, workspaceRoot, '.omnidesign.json kitEntry', 'INVALID_KIT_PATH');
        kitEntryPath = kitFile.realPath;
      }

      const externals = normalizeExternalsList(parsed.externals, '.omnidesign.json externals', 'INVALID_CONFIG');

      let cssPaths: string[] | undefined;
      let cssFiles: SafeTextFileResult[] | undefined;
      if (parsed.cssPaths !== undefined) {
        if (!Array.isArray(parsed.cssPaths)) {
          throw new OmniDesignValidationError('INVALID_CONFIG', '.omnidesign.json cssPaths must be an array');
        }
        if (parsed.cssPaths.length > MAX_CSS_PATHS_COUNT) {
          throw new OmniDesignValidationError(
            'INVALID_CONFIG',
            `.omnidesign.json cssPaths exceeds max count (${MAX_CSS_PATHS_COUNT})`,
          );
        }
        cssPaths = [];
        cssFiles = [];
        for (let i = 0; i < parsed.cssPaths.length; i += 1) {
          const entry = parsed.cssPaths[i];
          if (typeof entry !== 'string' || !entry.trim()) {
            throw new OmniDesignValidationError(
              'INVALID_CONFIG_PATH',
              `.omnidesign.json cssPaths[${i}] must be a non-empty string`,
            );
          }
          const trimmedCss = entry.trim();
          if (URL_SCHEME_RE.test(trimmedCss)) {
            throw new OmniDesignValidationError(
              'INVALID_CONFIG_PATH',
              `.omnidesign.json cssPaths[${i}] must not be a URL`,
            );
          }
          const resolvedCss = isAbsolute(trimmedCss) ? trimmedCss : resolve(workspaceRoot, trimmedCss);
          const loadedCss = await readSafeRegularTextFile(resolvedCss, {
            fieldLabel: `.omnidesign.json cssPaths[${i}]`,
            pathErrorCode: 'INVALID_CONFIG_PATH',
            sizeErrorCode: 'INVALID_KIT',
            allowedExts: CSS_FILE_EXTS,
            maxBytes: MAX_SHARED_ASSET_BYTES,
          });
          assertPathWithinRoot(
            loadedCss.realPath,
            workspaceRoot,
            `.omnidesign.json cssPaths[${i}]`,
            'INVALID_CONFIG_PATH',
          );
          cssPaths.push(loadedCss.realPath);
          cssFiles.push(loadedCss);
        }
      }

      let inlineCss: string | undefined;
      if (parsed.css !== undefined) {
        if (typeof parsed.css !== 'string') {
          throw new OmniDesignValidationError('INVALID_CONFIG', '.omnidesign.json css must be a string');
        }
        if (Buffer.byteLength(parsed.css, 'utf8') > MAX_SHARED_ASSET_BYTES) {
          throw new OmniDesignValidationError(
            'INVALID_KIT',
            `.omnidesign.json css exceeds ${MAX_SHARED_ASSET_BYTES} bytes`,
          );
        }
        if (parsed.css.trim()) inlineCss = parsed.css;
      }

      return {
        configPath: candidate,
        configRealPath: configFile.realPath,
        configFile,
        workspaceRoot,
        ...(kitEntryPath ? { kitEntryPath } : {}),
        ...(kitFile ? { kitFile } : {}),
        ...(externals ? { externals } : {}),
        ...(cssPaths && cssPaths.length > 0 ? { cssPaths, cssFiles } : {}),
        ...(inlineCss ? { inlineCss } : {}),
      };
    }

    // Stop walking up once we hit a git boundary.
    if (existsSync(join(cur, '.git'))) {
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return null;
}

interface LockfileDigest {
  path: string;
  mtimeMs: number;
  size: number;
  sha256: string;
}

async function collectLockfileDigests(startDir: string): Promise<LockfileDigest[]> {
  const digests: LockfileDigest[] = [];
  let foundPkgJson = false;
  let foundLock = false;
  let cur = startDir;

  for (let depth = 0; depth < MAX_LOCKFILE_WALK_DEPTH; depth += 1) {
    if (!foundPkgJson) {
      const pkgPath = join(cur, 'package.json');
      try {
        const file = await readSafeRegularTextFile(pkgPath, {
          fieldLabel: 'package.json',
          pathErrorCode: 'INVALID_KIT',
          sizeErrorCode: 'INVALID_KIT',
          allowedExts: JSON_FILE_EXTS,
          maxBytes: 2 * 1024 * 1024,
        });
        digests.push({
          path: file.realPath,
          mtimeMs: file.mtimeMs,
          size: file.size,
          sha256: sha256Hex(file.content),
        });
        foundPkgJson = true;
      } catch {
        // Ignore missing or unreadable package.json while walking up.
      }
    }

    if (!foundLock) {
      for (const lockName of LOCKFILE_CANDIDATES) {
        const lockPath = join(cur, lockName);
        try {
          const handle = await open(lockPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
          let buf: Buffer;
          let st;
          try {
            st = await handle.stat();
            if (!st.isFile() || st.size > 16 * 1024 * 1024) continue;
            buf = await handle.readFile();
          } finally {
            await handle.close();
          }
          const rp = await realpath(lockPath);
          digests.push({
            path: rp,
            mtimeMs: st.mtimeMs,
            size: st.size,
            sha256: sha256Hex(buf),
          });
          foundLock = true;
          break;
        } catch {
          // Ignore missing or symlinked lockfile candidate.
        }
      }
    }

    if ((foundPkgJson && foundLock) || existsSync(join(cur, '.git'))) {
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return digests;
}

const rejectRemoteImportsPlugin: EsbuildPlugin = {
  name: 'omnidesign-reject-remote-imports',
  setup(build) {
    build.onResolve({ filter: REMOTE_HTTP_RE }, (args) => ({
      errors: [
        {
          text: `Remote HTTP/HTTPS imports are forbidden in OmniDesign strict CSP mode: "${args.path}"`,
        },
      ],
    }));
  },
};

function createKitExternalPlugin(externals: readonly string[]): EsbuildPlugin {
  const extSet = new Set(externals);
  return {
    name: 'omnidesign-kit-externals',
    setup(build) {
      build.onResolve({ filter: /^[^./\\]/ }, (args) => {
        if (extSet.has(args.path)) {
          return { path: args.path, namespace: 'od-kit-shim' };
        }
        return null;
      });
      build.onLoad({ filter: /.*/, namespace: 'od-kit-shim' }, (args) => ({
        contents: [
          `const __kit = typeof window !== 'undefined' ? window.__OMNIDESIGN_KIT__ : undefined;`,
          `const __mod = __kit && __kit[${JSON.stringify(args.path)}];`,
          `if (!__mod) { throw new Error('OmniDesign Kit is missing external module: ' + ${JSON.stringify(args.path)}); }`,
          `module.exports = __mod;`,
        ].join('\n'),
        loader: 'js',
      }));
    },
  };
}

function collectNodeModulesPaths(dirs: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const start of dirs) {
    if (!start) continue;
    let cur = resolve(start);
    for (let depth = 0; depth < MAX_CONFIG_WALK_DEPTH; depth += 1) {
      const candidate = join(cur, 'node_modules');
      if (!seen.has(candidate) && existsSync(candidate)) {
        seen.add(candidate);
        out.push(candidate);
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return out;
}

function canResolveBareFrom(specifier: string, dirs: readonly string[]): boolean {
  for (const dir of dirs) {
    try {
      const req = createRequire(join(dir, 'package.json'));
      req.resolve(specifier);
      return true;
    } catch {
      // Try next directory.
    }
  }
  return false;
}

// A design iframe has its own realm. Use its project's React when present and the Suite preview build otherwise.
function previewReactPlugins(dirs: readonly string[]): EsbuildPlugin[] {
  if (!suiteBuild || CORE_REACT_SPECIFIERS.every(spec => canResolveBareFrom(spec, dirs))) return [];
  return [{
    name: 'omnidesign-preview-react',
    setup(build) {
      build.onResolve({ filter: /^react(-dom)?([/].*)?$/ }, ({ path }) =>
        CORE_REACT_SPECIFIERS.some(spec => spec === path) ? { path, namespace: 'od-react' } : null,
      );
      build.onLoad({ filter: /.*/, namespace: 'od-react' }, ({ path }) => ({
        contents: `module.exports = require('./omnidesign-react.cjs')[${JSON.stringify(path)}];`,
        resolveDir: dirname(fileURLToPath(import.meta.url)),
      }));
    },
  }];
}

async function inferKitExternals(
  esbuild: EsbuildLike,
  kitFile: SafeTextFileResult,
  searchDirs: readonly string[],
): Promise<string[]> {
  const res = await esbuild.build({
    entryPoints: [kitFile.realPath],
    bundle: false,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    metafile: true,
    logLevel: 'silent',
  });

  const found = new Set<string>();
  const inputs = res.metafile?.inputs ?? {};
  for (const meta of Object.values(inputs)) {
    for (const imp of meta.imports ?? []) {
      const spec = (imp.original || imp.path || '').trim();
      if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || URL_SCHEME_RE.test(spec)) {
        continue;
      }
      found.add(spec);
    }
  }

  // Always include core React subpaths when resolvable so variants share a single React instance.
  for (const coreSpec of CORE_REACT_SPECIFIERS) {
    if (suiteBuild || canResolveBareFrom(coreSpec, searchDirs)) {
      found.add(coreSpec);
    }
  }

  return [...found].sort();
}

function buildKitWrapperSource(kitEntryRealPath: string, externals: readonly string[]): string {
  const lines: string[] = [];
  lines.push(`import * as __odKitUser from ${JSON.stringify(kitEntryRealPath)};`);
  externals.forEach((spec, idx) => {
    lines.push(`import * as __odExt_${idx} from ${JSON.stringify(spec)};`);
  });

  lines.push(`
function __odNormalizeKitModule(mod) {
  if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) return mod;
  if (mod.__esModule) return mod;
  if (Object.prototype.hasOwnProperty.call(mod, 'default')) {
    const wrapped = Object.create(null);
    Object.defineProperty(wrapped, '__esModule', { value: true });
    for (const key of Object.getOwnPropertyNames(mod)) {
      const desc = Object.getOwnPropertyDescriptor(mod, key);
      if (desc) Object.defineProperty(wrapped, key, desc);
    }
    return wrapped;
  }
  return mod;
}
`);

  lines.push(`(() => {`);
  lines.push(`  const reg = (window.__OMNIDESIGN_KIT__ = window.__OMNIDESIGN_KIT__ || Object.create(null));`);
  externals.forEach((spec, idx) => {
    lines.push(`  reg[${JSON.stringify(spec)}] = __odNormalizeKitModule(__odExt_${idx});`);
  });
  lines.push(`
  const userDefault = __odKitUser && typeof __odKitUser.default === 'object' && __odKitUser.default ? __odKitUser.default : null;
  const userModules = (__odKitUser && typeof __odKitUser.modules === 'object' && __odKitUser.modules)
    || (userDefault && typeof userDefault.modules === 'object' && userDefault.modules)
    || null;
  if (userModules) {
    for (const [k, v] of Object.entries(userModules)) {
      if (typeof k === 'string' && k) {
        reg[k] = __odNormalizeKitModule(v);
      }
    }
  }
  if (reg['react/jsx-runtime'] && !reg['react/jsx-dev-runtime']) {
    reg['react/jsx-dev-runtime'] = reg['react/jsx-runtime'];
  }
  const wrapper =
    (typeof __odKitUser.Wrapper === 'function' ? __odKitUser.Wrapper : null) ||
    (typeof __odKitUser.decorator === 'function' ? __odKitUser.decorator : null) ||
    (userDefault && typeof userDefault.Wrapper === 'function' ? userDefault.Wrapper : null) ||
    (userDefault && typeof userDefault.decorator === 'function' ? userDefault.decorator : null);
  if (wrapper) {
    window.__OMNIDESIGN_KIT_WRAPPER__ = wrapper;
  }
  const setupFn =
    (typeof __odKitUser.setup === 'function' ? __odKitUser.setup : null) ||
    (userDefault && typeof userDefault.setup === 'function' ? userDefault.setup : null);
  if (setupFn) {
    setupFn();
  }
  if (typeof __odKitUser.injectStyles === 'function') {
    __odKitUser.injectStyles();
  }
  const kitCss =
    (typeof __odKitUser.css === 'string' && __odKitUser.css) ||
    (userDefault && typeof userDefault.css === 'string' && userDefault.css) ||
    '';
  if (kitCss && typeof document !== 'undefined' && !document.querySelector('style[data-od-kit-runtime-css="1"]')) {
    const tag = document.createElement('style');
    tag.setAttribute('data-od-kit-runtime-css', '1');
    tag.textContent = kitCss;
    (document.head || document.documentElement).prepend(tag);
  }
})();
`);

  return lines.join('\n');
}

interface InputDepStat {
  path: string;
  mtimeMs: number;
  size: number;
}

interface CachedKitRecord {
  schemaVersion: string;
  cacheKey: string;
  kitEntryPath: string;
  externals: string[];
  kitJs: string;
  kitCss?: string;
  inputDeps: InputDepStat[];
  builtAt: string;
}

export interface CompiledKitResult {
  cacheKey: string;
  kitEntryPath: string;
  externals: string[];
  kitJs: string;
  kitCss?: string;
  cacheHit: boolean;
}

async function verifyInputDepsUnchanged(deps: readonly InputDepStat[]): Promise<boolean> {
  if (!Array.isArray(deps)) return false;
  for (const dep of deps) {
    if (!dep || typeof dep.path !== 'string' || !isAbsolute(dep.path)) return false;
    try {
      const st = await stat(dep.path);
      if (!st.isFile()) return false;
      if (st.mtimeMs !== dep.mtimeMs || st.size !== dep.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export class OmniDesignKitCache {
  private readonly mem = new Map<string, CachedKitRecord>();
  private readonly diskCacheDir?: string;

  constructor(options: { diskCacheDir?: string } = {}) {
    this.diskCacheDir = options.diskCacheDir ? resolve(options.diskCacheDir) : undefined;
  }

  private setMemory(key: string, record: CachedKitRecord): void {
    if (this.mem.has(key)) {
      this.mem.delete(key);
    }
    this.mem.set(key, record);
    while (this.mem.size > MAX_MEMORY_KIT_ENTRIES) {
      const oldest = this.mem.keys().next().value;
      if (oldest === undefined) break;
      this.mem.delete(oldest);
    }
  }

  private async ensureDiskCacheDir(): Promise<string | null> {
    if (!this.diskCacheDir) return null;
    try {
      const st = await lstat(this.diskCacheDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return null;
      await mkdir(this.diskCacheDir, { recursive: true, mode: 0o700 });
    }
    const after = await lstat(this.diskCacheDir);
    if (after.isSymbolicLink() || !after.isDirectory()) return null;
    return realpath(this.diskCacheDir);
  }

  private async readDiskRecord(cacheKey: string): Promise<CachedKitRecord | null> {
    const dir = await this.ensureDiskCacheDir();
    if (!dir) return null;
    const filePath = join(dir, `${cacheKey}.json`);
    try {
      const file = await readSafeRegularTextFile(filePath, {
        fieldLabel: 'kit cache entry',
        pathErrorCode: 'INVALID_KIT',
        sizeErrorCode: 'INVALID_KIT',
        allowedExts: JSON_FILE_EXTS,
        maxBytes: MAX_SHARED_ASSET_BYTES * 2,
      });
      const parsed = JSON.parse(file.content) as CachedKitRecord;
      if (
        !parsed ||
        parsed.schemaVersion !== KIT_CACHE_SCHEMA_VERSION ||
        parsed.cacheKey !== cacheKey ||
        typeof parsed.kitJs !== 'string' ||
        !Array.isArray(parsed.externals) ||
        !Array.isArray(parsed.inputDeps)
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private async writeDiskRecord(record: CachedKitRecord): Promise<void> {
    const dir = await this.ensureDiskCacheDir();
    if (!dir) return;
    const filePath = join(dir, `${record.cacheKey}.json`);
    const tmpPath = join(dir, `.${record.cacheKey}.${process.pid}.${randomUUID()}.tmp`);
    const handle = await open(tmpPath, 'wx', 0o600);
    let renamed = false;
    try {
      try {
        await handle.writeFile(JSON.stringify(record), 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmpPath, filePath);
      renamed = true;
    } finally {
      if (!renamed) {
        try {
          await unlink(tmpPath);
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }

  async compileKit(options: {
    kitEntryPath: string;
    kitFile?: SafeTextFileResult;
    config?: DiscoveredOmniDesignConfig | null;
    explicitExternals?: string[];
    resolveDir?: string;
  }): Promise<CompiledKitResult> {
    const kitFile =
      options.kitFile ??
      (await readSafeRegularTextFile(options.kitEntryPath, {
        fieldLabel: 'kitEntryPath',
        pathErrorCode: 'INVALID_KIT_PATH',
        sizeErrorCode: 'INVALID_KIT',
        allowedExts: CODE_FILE_EXTS,
        maxBytes: MAX_SOURCE_FILE_BYTES,
      }));
    const kitDir = dirname(kitFile.realPath);
    const effectiveResolveDir = options.resolveDir ?? kitDir;
    const esbuild = await loadEsbuild(effectiveResolveDir);

    const declaredExternals =
      options.explicitExternals ?? options.config?.externals;
    const kitSearchDirs = effectiveResolveDir === kitDir ? [kitDir] : [kitDir, effectiveResolveDir];
    const externals =
      declaredExternals !== undefined
        ? [...declaredExternals].sort()
        : await inferKitExternals(esbuild, kitFile, kitSearchDirs);

    const lockDigests = await collectLockfileDigests(kitDir);
    const nodePaths = collectNodeModulesPaths(kitSearchDirs);
    const cssFiles = options.config?.cssFiles ?? [];
    const inlineCss = options.config?.inlineCss ?? '';

    const keyPayload = {
      schemaVersion: KIT_CACHE_SCHEMA_VERSION,
      kitEntry: {
        realPath: kitFile.realPath,
        sha256: sha256Hex(kitFile.content),
        mtimeMs: kitFile.mtimeMs,
        size: kitFile.size,
      },
      nodePaths,
      config: options.config
        ? {
            realPath: options.config.configRealPath,
            sha256: sha256Hex(options.config.configFile.content),
            mtimeMs: options.config.configFile.mtimeMs,
            size: options.config.configFile.size,
          }
        : null,
      cssFiles: cssFiles.map((f) => ({
        realPath: f.realPath,
        sha256: sha256Hex(f.content),
        mtimeMs: f.mtimeMs,
        size: f.size,
      })),
      inlineCssSha256: inlineCss ? sha256Hex(inlineCss) : null,
      lockfiles: lockDigests,
      externals,
    };
    const cacheKey = sha256Hex(JSON.stringify(keyPayload));

    // 1. Check in-memory cache.
    const memHit = this.mem.get(cacheKey);
    if (memHit && (await verifyInputDepsUnchanged(memHit.inputDeps))) {
      return {
        cacheKey: memHit.cacheKey,
        kitEntryPath: memHit.kitEntryPath,
        externals: memHit.externals,
        kitJs: memHit.kitJs,
        ...(memHit.kitCss ? { kitCss: memHit.kitCss } : {}),
        cacheHit: true,
      };
    }
    if (memHit) this.mem.delete(cacheKey);

    // 2. Check disk cache.
    const diskHit = await this.readDiskRecord(cacheKey);
    if (diskHit && (await verifyInputDepsUnchanged(diskHit.inputDeps))) {
      this.setMemory(cacheKey, diskHit);
      return {
        cacheKey: diskHit.cacheKey,
        kitEntryPath: diskHit.kitEntryPath,
        externals: diskHit.externals,
        kitJs: diskHit.kitJs,
        ...(diskHit.kitCss ? { kitCss: diskHit.kitCss } : {}),
        cacheHit: true,
      };
    }

    // 3. Compile Kit with esbuild.
    const wrapperSource = buildKitWrapperSource(kitFile.realPath, externals);
    let buildRes: EsbuildBuildResult;
    try {
      buildRes = await esbuild.build({
        stdin: {
          contents: wrapperSource,
          resolveDir: kitDir,
          sourcefile: join(kitDir, '__omnidesign_kit_wrapper__.ts'),
          loader: 'ts',
        },
        bundle: true,
        write: false,
        outdir: 'out',
        format: 'iife',
        platform: 'browser',
        target: 'es2022',
        jsx: 'automatic',
        minify: true,
        metafile: true,
        legalComments: 'none',
        logLevel: 'silent',
        ...(nodePaths.length > 0 ? { nodePaths } : {}),
        define: {
          'process.env.NODE_ENV': '"production"',
        },
        plugins: [rejectRemoteImportsPlugin, ...previewReactPlugins(kitSearchDirs)],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new OmniDesignValidationError('KIT_COMPILE_FAILED', `Failed to compile UI Kit: ${msg}`);
    }

    const outputs = buildRes.outputFiles ?? [];
    const jsOut = outputs.find((f) => f.path.endsWith('.js'));
    if (!jsOut || !jsOut.text.trim()) {
      throw new OmniDesignValidationError('KIT_COMPILE_FAILED', 'UI Kit compilation produced no JavaScript output');
    }
    const cssParts: string[] = [];
    for (const f of cssFiles) {
      if (f.content.trim()) cssParts.push(f.content);
    }
    if (inlineCss.trim()) cssParts.push(inlineCss);
    for (const out of outputs) {
      if (out.path.endsWith('.css') && out.text.trim()) {
        cssParts.push(out.text);
      }
    }

    const kitJs = jsOut.text;
    const kitCss = cssParts.join('\n\n').trim() || undefined;
    const totalBytes = Buffer.byteLength(kitJs, 'utf8') + (kitCss ? Buffer.byteLength(kitCss, 'utf8') : 0);
    if (totalBytes > MAX_SHARED_ASSET_BYTES) {
      throw new OmniDesignValidationError(
        'KIT_BUNDLE_TOO_LARGE',
        `Compiled UI Kit (${totalBytes} bytes) exceeds max budget (${MAX_SHARED_ASSET_BYTES} bytes)`,
      );
    }

    // Record exact stat snapshot for every local file participating in the Kit bundle.
    const inputDeps: InputDepStat[] = [];
    const seenDeps = new Set<string>();
    const metaInputs = buildRes.metafile?.inputs ?? {};
    for (const rawInput of Object.keys(metaInputs)) {
      if (
        rawInput.includes('<stdin>') ||
        rawInput.includes('__omnidesign_kit_wrapper__') ||
        VIRTUAL_NS_RE.test(rawInput)
      ) {
        continue;
      }
      const absInput = isAbsolute(rawInput) ? rawInput : resolve(process.cwd(), rawInput);
      if (seenDeps.has(absInput)) continue;
      seenDeps.add(absInput);
      try {
        const st = await stat(absInput);
        if (st.isFile()) {
          inputDeps.push({ path: absInput, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch {
        // Ignore virtual or non-file keys.
      }
    }

    const record: CachedKitRecord = {
      schemaVersion: KIT_CACHE_SCHEMA_VERSION,
      cacheKey,
      kitEntryPath: kitFile.realPath,
      externals,
      kitJs,
      ...(kitCss ? { kitCss } : {}),
      inputDeps,
      builtAt: new Date().toISOString(),
    };

    this.setMemory(cacheKey, record);
    try {
      await this.writeDiskRecord(record);
    } catch {
      // Disk cache write failure is non-fatal; in-memory cache still holds result.
    }

    return {
      cacheKey,
      kitEntryPath: kitFile.realPath,
      externals,
      kitJs,
      ...(kitCss ? { kitCss } : {}),
      cacheHit: false,
    };
  }
}

export interface DiscoveredStoryEntry {
  exportName: string;
  variantId: string;
  label: string;
}

export interface DiscoveredStoryFile {
  realPath: string;
  title: string;
  stories: DiscoveredStoryEntry[];
}

function formatStoryLabel(exportName: string): string {
  return exportName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
}

function sanitizeVariantIdFromExport(exportName: string, used: Set<string>): string {
  let base = exportName.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^[^a-zA-Z0-9]+/, '');
  if (!base) base = 'story';
  base = base.slice(0, 58);
  let candidate = base;
  let seq = 2;
  while (!SESSION_ID_RE.test(candidate) || used.has(candidate)) {
    candidate = `${base.slice(0, 52)}-${seq}`;
    seq += 1;
  }
  used.add(candidate);
  return candidate;
}

function orderExportsBySource(exportsList: string[], compiledText: string): string[] {
  const namedOrderMatch = /export\s+const\s+__namedExportsOrder\s*=\s*\[([^\]]*)\]/.exec(compiledText);
  if (namedOrderMatch) {
    const ordered: string[] = [];
    const litRe = /["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = litRe.exec(namedOrderMatch[1])) !== null) {
      if (exportsList.includes(m[1]) && !ordered.includes(m[1])) {
        ordered.push(m[1]);
      }
    }
    for (const name of exportsList) {
      if (!ordered.includes(name)) ordered.push(name);
    }
    return ordered;
  }

  const scored = exportsList.map((name, idx) => {
    const declRe = new RegExp(`\\b(?:const|let|var|function|class)\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
    const match = declRe.exec(compiledText);
    return { name, pos: match ? match.index : Number.MAX_SAFE_INTEGER, idx };
  });
  scored.sort((a, b) => a.pos - b.pos || a.idx - b.idx);
  return scored.map((s) => s.name);
}

function extractStringLiteral(rawQuote: string, rawBody: string): string {
  if (rawQuote === '"') {
    try {
      const parsed = JSON.parse(`"${rawBody}"`);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // Fall through to raw string.
    }
  }
  return rawBody.trim();
}

function extractStoryMetaTitle(compiledText: string): string | null {
  const titlePropRe = /\btitle\s*:\s*(["'])((?:\\.|(?!\1)[^\\\n]){1,240})\1/;

  // 1. Direct `export default { ... }`
  const inlineDefault = /export\s+default\s*(\{[\s\S]*)/.exec(compiledText);
  if (inlineDefault) {
    const m = titlePropRe.exec(inlineDefault[1].slice(0, 1200));
    if (m) return extractStringLiteral(m[1], m[2]);
  }

  // 2. Named default export: `export default meta;` or `export { meta as default }`
  let targetIdent: string | null = null;
  const directIdent = /export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;?/.exec(compiledText);
  if (directIdent) {
    targetIdent = directIdent[1];
  } else {
    const namedAsDefault = /export\s*\{[^}]*\b([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+default\b/.exec(compiledText);
    if (namedAsDefault) targetIdent = namedAsDefault[1];
  }

  // Follow one alias hop if esbuild emitted `var stdin_default = meta;`
  if (targetIdent) {
    const esc = targetIdent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const aliasMatch = new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*=\\s*([A-Za-z_$][A-Za-z0-9_$]*)\\s*;`).exec(
      compiledText,
    );
    if (aliasMatch) {
      targetIdent = aliasMatch[1];
    }
    const escTarget = targetIdent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const declRe = new RegExp(`\\b(?:const|let|var)\\s+${escTarget}\\s*=\\s*\\{`);
    const declMatch = declRe.exec(compiledText);
    if (declMatch) {
      const m = titlePropRe.exec(compiledText.slice(declMatch.index, declMatch.index + 1600));
      if (m) return extractStringLiteral(m[1], m[2]);
    }
  }

  return null;
}

export async function discoverStoryExports(
  storyPath: string,
  resolveDir?: string,
): Promise<DiscoveredStoryFile> {
  const file = await readSafeRegularTextFile(storyPath, {
    fieldLabel: 'storyPath',
    pathErrorCode: 'INVALID_STORY_PATH',
    sizeErrorCode: 'INVALID_STORY',
    allowedExts: CODE_FILE_EXTS,
    maxBytes: MAX_SOURCE_FILE_BYTES,
  });

  const esbuild = await loadEsbuild(resolveDir ?? dirname(file.realPath));
  let res: EsbuildBuildResult;
  try {
    res = await esbuild.build({
      entryPoints: [file.realPath],
      bundle: false,
      write: false,
      format: 'esm',
      jsx: 'automatic',
      charset: 'utf8',
      metafile: true,
      logLevel: 'silent',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new OmniDesignValidationError('STORY_PARSE_FAILED', `Failed to parse story file "${file.realPath}": ${msg}`);
  }

  const outMeta = Object.values(res.metafile?.outputs ?? {})[0];
  const rawExports = (outMeta?.exports ?? []).filter(
    (name) => name !== 'default' && name !== '__namedExportsOrder',
  );
  if (rawExports.length === 0) {
    throw new OmniDesignValidationError(
      'INVALID_STORY',
      `Story file "${file.realPath}" has no named story exports`,
    );
  }

  const compiledText = res.outputFiles?.[0]?.text ?? file.content;
  const ordered = orderExportsBySource(rawExports, compiledText);

  // Best-effort extraction of default-exported meta.title string literal; fallback to clean filename.
  const extractedTitle = extractStoryMetaTitle(compiledText);
  const fallbackTitle = basename(file.realPath)
    .replace(/\.stories\.[a-z]+$/i, '')
    .replace(/\.[a-z]+$/i, '');
  const title = extractedTitle || fallbackTitle || 'Story';

  const usedIds = new Set<string>();
  const stories: DiscoveredStoryEntry[] = ordered.map((exportName) => ({
    exportName,
    variantId: sanitizeVariantIdFromExport(exportName, usedIds),
    label: formatStoryLabel(exportName),
  }));

  return { realPath: file.realPath, title, stories };
}

function buildReactMountShellSource(targetImport: string): string {
  return `
import * as __OdReact from 'react';
import * as __OdReactDom from 'react-dom';
import { createRoot as __odCreateRoot } from 'react-dom/client';
import * as __OdTargetMod from ${JSON.stringify(targetImport)};

(() => {
  const __readState = () => {
    const s = window.__OMNIDESIGN_STATE__;
    const htmlTheme = document.documentElement.dataset.theme;
    const isDark =
      document.documentElement.hasAttribute('data-ds-dark-theme') ||
      Boolean(document.body && document.body.hasAttribute('data-ds-dark-theme'));
    const theme =
      s && typeof s.theme === 'string' && s.theme
        ? s.theme
        : htmlTheme === 'dark' || htmlTheme === 'light'
          ? htmlTheme
          : isDark
            ? 'dark'
            : 'light';
    const controls =
      s && s.controls && typeof s.controls === 'object'
        ? { ...s.controls }
        : {};
    const variantId =
      (s && typeof s.variantId === 'string' && s.variantId) ||
      (typeof window.__OMNIDESIGN_VARIANT_ID__ === 'string' ? window.__OMNIDESIGN_VARIANT_ID__ : 'default');
    return { theme, controls, variantId };
  };

  const __resolveComponent = () => {
    const mod = __OdTargetMod;
    if (mod && typeof mod.default === 'function') return mod.default;
    if (mod && mod.default && typeof mod.default === 'object' && typeof mod.default.render === 'function') {
      return mod.default.render;
    }
    if (mod && typeof mod === 'object') {
      for (const [k, v] of Object.entries(mod)) {
        if (k !== '__esModule' && typeof v === 'function') return v;
      }
    }
    return null;
  };

  const __Comp = __resolveComponent();

  class __OdErrorBoundary extends __OdReact.Component {
    constructor(props) {
      super(props);
      this.state = { error: null };
    }
    static getDerivedStateFromError(error) {
      return { error };
    }
    componentDidCatch(error) {
      console.error('[OmniDesign TSX Variant Error]', error);
    }
    render() {
      if (this.state.error) {
        return __OdReact.createElement(
          'pre',
          {
            'data-od-error-boundary': '1',
            style: {
              margin: 0,
              padding: '12px',
              color: '#dc2626',
              background: 'rgba(220,38,38,0.08)',
              border: '1px solid rgba(220,38,38,0.32)',
              borderRadius: '8px',
              font: '12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace',
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
            },
          },
          String(this.state.error && (this.state.error.stack || this.state.error.message || this.state.error)),
        );
      }
      return this.props.children ?? null;
    }
  }

  function __OmniDesignHostShell() {
    const [state, setState] = __OdReact.useState(__readState);

    __OdReact.useEffect(() => {
      setState(__readState());
      const onTheme = (ev) => {
        const detail = ev && ev.detail;
        setState((prev) => ({
          ...prev,
          theme: detail && typeof detail.theme === 'string' ? detail.theme : __readState().theme,
        }));
      };
      const onControl = (ev) => {
        const detail = ev && ev.detail;
        setState((prev) => ({
          ...prev,
          controls: detail && typeof detail === 'object' ? { ...detail } : __readState().controls,
        }));
      };
      window.addEventListener('omnidesign:theme', onTheme);
      window.addEventListener('omnidesign:control', onControl);
      return () => {
        window.removeEventListener('omnidesign:theme', onTheme);
        window.removeEventListener('omnidesign:control', onControl);
      };
    }, []);

    if (!__Comp) {
      return __OdReact.createElement(
        'div',
        { style: { padding: '12px', color: '#dc2626', fontSize: '12px' } },
        'OmniDesign: TSX variant must export a default React component.',
      );
    }

    const inner = __OdReact.createElement(__Comp, {
      controls: state.controls,
      theme: state.theme,
      variantId: state.variantId,
    });
    const KitWrapper = typeof window !== 'undefined' && typeof window.__OMNIDESIGN_KIT_WRAPPER__ === 'function'
      ? window.__OMNIDESIGN_KIT_WRAPPER__
      : null;
    const wrapped = KitWrapper
      ? __OdReact.createElement(
          KitWrapper,
          { controls: state.controls, theme: state.theme, variantId: state.variantId },
          inner,
        )
      : inner;

    return __OdReact.createElement(__OdErrorBoundary, null, wrapped);
  }

  const __rootEl = document.getElementById('__od-root') || document.body;
  let __mountEl = __rootEl.querySelector('[data-od-tsx-mount="1"]');
  if (!__mountEl) {
    __mountEl = document.createElement('div');
    __mountEl.setAttribute('data-od-tsx-mount', '1');
    __rootEl.appendChild(__mountEl);
  }
  const __root = __odCreateRoot(__mountEl);
  const __flush = __OdReactDom.flushSync || (__OdReactDom.default && __OdReactDom.default.flushSync);
  const __tree = __OdReact.createElement(__OmniDesignHostShell);
  if (typeof __flush === 'function') {
    __flush(() => __root.render(__tree));
  } else {
    __root.render(__tree);
  }
})();
`;
}

function buildCsfStoryAdapterSource(storyRealPath: string, storyExport: string): string {
  return `
import * as React from 'react';
import * as __StoryMod from ${JSON.stringify(storyRealPath)};

const __meta = __StoryMod && typeof __StoryMod.default === 'object' && __StoryMod.default ? __StoryMod.default : {};
const __story = __StoryMod ? __StoryMod[${JSON.stringify(storyExport)}] : undefined;

export default function __OmniDesignStoryAdapter(props) {
  if (!__story) {
    return React.createElement(
      'div',
      { style: { padding: '12px', color: '#dc2626', fontSize: '12px' } },
      'OmniDesign: Story export ' + ${JSON.stringify(storyExport)} + ' was not found.',
    );
  }

  const metaArgs = __meta && typeof __meta.args === 'object' && __meta.args ? __meta.args : {};
  const storyArgs = __story && typeof __story.args === 'object' && __story.args ? __story.args : {};
  const mergedArgs = { ...metaArgs, ...storyArgs };
  const storyName =
    (typeof __story === 'object' && typeof __story.name === 'string' && __story.name) ||
    (typeof __story === 'function' && typeof __story.storyName === 'string' && __story.storyName) ||
    ${JSON.stringify(storyExport)};

  const context = {
    id: ${JSON.stringify(storyExport)},
    name: storyName,
    title: (typeof __meta.title === 'string' && __meta.title) || storyName,
    args: mergedArgs,
    globals: { theme: props.theme, ...(props.controls || {}) },
    parameters: {
      ...(__meta && typeof __meta.parameters === 'object' && __meta.parameters ? __meta.parameters : {}),
      ...(__story && typeof __story.parameters === 'object' && __story.parameters ? __story.parameters : {}),
    },
    controls: props.controls || {},
    theme: props.theme || 'light',
  };

  const ctxRef = React.useRef(context);
  ctxRef.current = context;

  const DecoratedStory = React.useMemo(() => {
    const BaseStory = (innerProps) => {
      const ctx = (innerProps && innerProps.__odCtx) || ctxRef.current;
      const effectiveArgs =
        innerProps && typeof innerProps === 'object'
          ? (() => {
              const { __odCtx: _drop, ...rest } = innerProps;
              return Object.keys(rest).length > 0 ? { ...ctx.args, ...rest } : ctx.args;
            })()
          : ctx.args;
      if (typeof __story === 'function') {
        return __story(effectiveArgs, ctx);
      }
      if (typeof __story.render === 'function') {
        return __story.render(effectiveArgs, ctx);
      }
      if (__meta && __meta.component) {
        return React.createElement(__meta.component, effectiveArgs);
      }
      return React.createElement(
        'div',
        { style: { padding: '12px', color: '#dc2626', fontSize: '12px' } },
        'OmniDesign: Story "' + storyName + '" has neither render() nor meta.component.',
      );
    };

    const storyDecs = Array.isArray(__story.decorators) ? [...__story.decorators] : [];
    const metaDecs = Array.isArray(__meta.decorators) ? [...__meta.decorators] : [];
    const chain = [...storyDecs.reverse(), ...metaDecs.reverse()];

    return chain.reduce((Inner, dec) => {
      if (typeof dec !== 'function') return Inner;
      const Wrapped = (wrapProps) => {
        const ctx = (wrapProps && wrapProps.__odCtx) || ctxRef.current;
        return dec(Inner, ctx);
      };
      return Wrapped;
    }, BaseStory);
  }, []);

  return React.createElement(DecoratedStory, { __odCtx: context });
}
`;
}

export interface CompiledVariantResult {
  script: string;
  css?: string;
  html: string;
  compiledFrom: 'tsx' | 'entry' | 'story';
  entryPath?: string;
  storyPath?: string;
  storyExport?: string;
  resolveDir: string;
}

export async function compileTsxVariant(options: {
  variantId: string;
  tsx?: string;
  entryPath?: string;
  storyPath?: string;
  storyExport?: string;
  resolveDir?: string;
  kitExternals?: readonly string[];
}): Promise<CompiledVariantResult> {
  const hasTsx = typeof options.tsx === 'string' && options.tsx.trim().length > 0;
  const hasEntry = typeof options.entryPath === 'string' && options.entryPath.trim().length > 0;
  const hasStory = typeof options.storyPath === 'string' && options.storyPath.trim().length > 0;

  const sourceCount = Number(hasTsx) + Number(hasEntry) + Number(hasStory);
  if (sourceCount !== 1) {
    throw new OmniDesignValidationError(
      'INVALID_VARIANT',
      `Variant "${options.variantId}" must specify exactly one of tsx, entryPath, or storyPath`,
    );
  }

  let effectiveResolveDir: string;
  let targetImport: string;
  let compiledFrom: 'tsx' | 'entry' | 'story';
  let resolvedEntryPath: string | undefined;
  let resolvedStoryPath: string | undefined;
  let resolvedStoryExport: string | undefined;

  const plugins: EsbuildPlugin[] = [rejectRemoteImportsPlugin];
  if (options.kitExternals && options.kitExternals.length > 0) {
    plugins.push(createKitExternalPlugin(options.kitExternals));
  }

  if (hasEntry) {
    const file = await readSafeRegularTextFile(options.entryPath!, {
      fieldLabel: `variant "${options.variantId}" entryPath`,
      pathErrorCode: 'INVALID_VARIANT_PATH',
      sizeErrorCode: 'INVALID_VARIANT',
      allowedExts: CODE_FILE_EXTS,
      maxBytes: MAX_SOURCE_FILE_BYTES,
    });
    resolvedEntryPath = file.realPath;
    compiledFrom = 'entry';
    effectiveResolveDir = options.resolveDir
      ? (await validateSafeDirectory(options.resolveDir, 'resolveDir', 'INVALID_RESOLVE_DIR')).realPath
      : dirname(file.realPath);
    targetImport = file.realPath;
  } else if (hasStory) {
    const discovered = await discoverStoryExports(options.storyPath!, options.resolveDir);
    resolvedStoryPath = discovered.realPath;
    compiledFrom = 'story';
    effectiveResolveDir = options.resolveDir
      ? (await validateSafeDirectory(options.resolveDir, 'resolveDir', 'INVALID_RESOLVE_DIR')).realPath
      : dirname(discovered.realPath);

    const chosenExport = options.storyExport?.trim() || discovered.stories[0].exportName;
    if (!discovered.stories.some((s) => s.exportName === chosenExport)) {
      throw new OmniDesignValidationError(
        'INVALID_STORY',
        `Story export "${chosenExport}" not found in "${discovered.realPath}". Available: ${discovered.stories.map((s) => s.exportName).join(', ')}`,
      );
    }
    resolvedStoryExport = chosenExport;
    targetImport = 'virtual:od-story-adapter';
    const adapterCode = buildCsfStoryAdapterSource(discovered.realPath, chosenExport);
    plugins.push({
      name: 'omnidesign-story-adapter',
      setup(build) {
        build.onResolve({ filter: /^virtual:od-story-adapter$/ }, () => ({
          path: 'od-story-adapter.tsx',
          namespace: 'od-virtual',
        }));
        build.onLoad({ filter: /^od-story-adapter\.tsx$/, namespace: 'od-virtual' }, () => ({
          contents: adapterCode,
          loader: 'tsx',
          resolveDir: effectiveResolveDir,
        }));
      },
    });
  } else {
    if (Buffer.byteLength(options.tsx!, 'utf8') > MAX_SOURCE_FILE_BYTES) {
      throw new OmniDesignValidationError(
        'INVALID_VARIANT',
        `Variant "${options.variantId}" tsx exceeds ${MAX_SOURCE_FILE_BYTES} bytes`,
      );
    }
    compiledFrom = 'tsx';
    effectiveResolveDir = options.resolveDir
      ? (await validateSafeDirectory(options.resolveDir, 'resolveDir', 'INVALID_RESOLVE_DIR')).realPath
      : process.cwd();
    targetImport = 'virtual:od-inline-tsx';
    const inlineCode = options.tsx!;
    plugins.push({
      name: 'omnidesign-inline-tsx',
      setup(build) {
        build.onResolve({ filter: /^virtual:od-inline-tsx$/ }, () => ({
          path: 'od-inline-variant.tsx',
          namespace: 'od-virtual',
        }));
        build.onLoad({ filter: /^od-inline-variant\.tsx$/, namespace: 'od-virtual' }, () => ({
          contents: inlineCode,
          loader: 'tsx',
          resolveDir: effectiveResolveDir,
        }));
      },
    });
  }

  const esbuild = await loadEsbuild(effectiveResolveDir);
  const shellSource = buildReactMountShellSource(targetImport);
  const nodePaths = collectNodeModulesPaths([effectiveResolveDir]);
  plugins.push(...previewReactPlugins([effectiveResolveDir]));

  let res: EsbuildBuildResult;
  try {
    res = await esbuild.build({
      stdin: {
        contents: shellSource,
        resolveDir: effectiveResolveDir,
        sourcefile: join(effectiveResolveDir, `__omnidesign_shell_${options.variantId}.tsx`),
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      outdir: 'out',
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      jsx: 'automatic',
      minify: true,
      legalComments: 'none',
      logLevel: 'silent',
      ...(nodePaths.length > 0 ? { nodePaths } : {}),
      define: {
        'process.env.NODE_ENV': '"production"',
      },
      plugins,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new OmniDesignValidationError(
      'TSX_COMPILE_FAILED',
      `Failed to compile variant "${options.variantId}": ${msg}`,
    );
  }

  const outputs = res.outputFiles ?? [];
  const jsOut = outputs.find((f) => f.path.endsWith('.js'));
  if (!jsOut || !jsOut.text.trim()) {
    throw new OmniDesignValidationError(
      'TSX_COMPILE_FAILED',
      `Variant "${options.variantId}" compilation produced no JavaScript output`,
    );
  }
  const cssText = outputs
    .filter((f) => f.path.endsWith('.css') && f.text.trim())
    .map((f) => f.text)
    .join('\n\n')
    .trim();

  const totalBytes = Buffer.byteLength(jsOut.text, 'utf8') + (cssText ? Buffer.byteLength(cssText, 'utf8') : 0);
  if (totalBytes > MAX_SHARED_ASSET_BYTES) {
    throw new OmniDesignValidationError(
      'VARIANT_BUNDLE_TOO_LARGE',
      `Compiled variant "${options.variantId}" (${totalBytes} bytes) exceeds max budget (${MAX_SHARED_ASSET_BYTES} bytes)`,
    );
  }

  return {
    script: jsOut.text,
    ...(cssText ? { css: cssText } : {}),
    html: TSX_MOUNT_HTML,
    compiledFrom,
    ...(resolvedEntryPath ? { entryPath: resolvedEntryPath } : {}),
    ...(resolvedStoryPath ? { storyPath: resolvedStoryPath } : {}),
    ...(resolvedStoryExport ? { storyExport: resolvedStoryExport } : {}),
    resolveDir: effectiveResolveDir,
  };
}
