import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  OmniDesignKitCache,
  compileTsxVariant,
  discoverOmniDesignConfig,
  discoverStoryExports,
  normalizeExternalsList,
  type CompiledKitResult,
} from './compiler.js';
import {
  CSS_FILE_EXTS,
  HTML_FILE_EXTS,
  JS_FILE_EXTS,
  MAX_HTML_FILE_BYTES,
  MAX_SHARED_ASSET_BYTES,
  readSafeRegularTextFile,
  validateSafeDirectory,
} from './safe-fs.js';
import {
  OmniDesignValidationError,
  SESSION_ID_RE,
  analyzeSessionWarnings,
  createSessionId,
  defaultActiveControls,
  extractHtmlDocumentParts,
  formatPatchSummary,
  normalizeControls,
  normalizeEnum,
  normalizePatchInput,
  summarizeSession,
  validateSessionId,
  VALID_LAYOUTS,
  VALID_THEMES,
  VALID_WIDTHS,
  type DesignComment,
  type DesignPatch,
  type DesignSession,
  type DesignSessionSummary,
  type DesignVariant,
  type OpenSessionInput,
  type PatchInput,
  type RawVariantInput,
  type SessionWarning,
  type UpdateSessionInput,
} from './schema.js';

const MAX_SHARED_ASSET_PATHS = 16;

interface SharedAssetSpec {
  inlineField: string;
  pathsField: string;
  inlineErrorCode: string;
  pathErrorCode: string;
  allowedExts: readonly string[];
}

const CSS_ASSET_SPEC: SharedAssetSpec = {
  inlineField: 'sharedCss',
  pathsField: 'sharedCssPaths',
  inlineErrorCode: 'INVALID_SHARED_CSS',
  pathErrorCode: 'INVALID_SHARED_CSS_PATH',
  allowedExts: CSS_FILE_EXTS,
};

const JS_ASSET_SPEC: SharedAssetSpec = {
  inlineField: 'sharedJs',
  pathsField: 'sharedJsPaths',
  inlineErrorCode: 'INVALID_SHARED_JS',
  pathErrorCode: 'INVALID_SHARED_JS_PATH',
  allowedExts: JS_FILE_EXTS,
};

function normalizeInlineSharedAsset(raw: unknown, spec: SharedAssetSpec): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new OmniDesignValidationError(spec.inlineErrorCode, `${spec.inlineField} must be a string`);
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_SHARED_ASSET_BYTES) {
    throw new OmniDesignValidationError(
      spec.inlineErrorCode,
      `${spec.inlineField} exceeds ${MAX_SHARED_ASSET_BYTES} bytes`,
    );
  }
  return raw;
}

async function readSharedAssetPaths(
  raw: unknown,
  spec: SharedAssetSpec,
): Promise<{ paths: string[]; combined: string } | undefined> {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new OmniDesignValidationError(spec.pathErrorCode, `${spec.pathsField} must be an array`);
  }
  if (raw.length > MAX_SHARED_ASSET_PATHS) {
    throw new OmniDesignValidationError(
      spec.pathErrorCode,
      `${spec.pathsField} exceeds max count (${MAX_SHARED_ASSET_PATHS})`,
    );
  }
  const paths: string[] = [];
  const chunks: string[] = [];
  let totalBytes = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry !== 'string' || !entry.trim()) {
      throw new OmniDesignValidationError(
        spec.pathErrorCode,
        `${spec.pathsField}[${i}] must be a non-empty path string`,
      );
    }
    const fileRes = await readSafeRegularTextFile(entry, {
      fieldLabel: `${spec.pathsField}[${i}]`,
      pathErrorCode: spec.pathErrorCode,
      sizeErrorCode: spec.inlineErrorCode,
      allowedExts: spec.allowedExts,
      maxBytes: MAX_SHARED_ASSET_BYTES,
    });
    totalBytes += fileRes.bytes;
    if (totalBytes > MAX_SHARED_ASSET_BYTES) {
      throw new OmniDesignValidationError(
        spec.inlineErrorCode,
        `combined ${spec.inlineField} exceeds ${MAX_SHARED_ASSET_BYTES} bytes`,
      );
    }
    paths.push(fileRes.realPath);
    if (fileRes.content.trim()) {
      chunks.push(fileRes.content);
    }
  }

  return { paths, combined: chunks.join('\n\n') };
}

async function resolveCombinedSharedAsset(
  rawPaths: unknown,
  rawInline: unknown,
  spec: SharedAssetSpec,
): Promise<{ combined?: string; inline?: string; paths?: string[] }> {
  const fromPaths = await readSharedAssetPaths(rawPaths, spec);
  const inlineRaw = normalizeInlineSharedAsset(rawInline, spec);
  const inlineTrimmed = inlineRaw && inlineRaw.trim() ? inlineRaw : undefined;
  const parts: string[] = [];
  if (fromPaths?.combined) parts.push(fromPaths.combined);
  if (inlineTrimmed) parts.push(inlineTrimmed);
  const combined = parts.join('\n\n');
  if (Buffer.byteLength(combined, 'utf8') > MAX_SHARED_ASSET_BYTES) {
    throw new OmniDesignValidationError(
      spec.inlineErrorCode,
      `combined ${spec.inlineField} exceeds ${MAX_SHARED_ASSET_BYTES} bytes`,
    );
  }
  return {
    ...(combined ? { combined } : {}),
    ...(inlineTrimmed !== undefined ? { inline: inlineTrimmed } : {}),
    ...(fromPaths && fromPaths.paths.length > 0 ? { paths: fromPaths.paths } : {}),
  };
}

interface VariantCompileContext {
  resolveDir?: string;
  fallbackResolveDir?: string;
  kitExternals?: readonly string[];
}

interface ResolvedSessionKit {
  kitEntryPath?: string;
  kitExternals?: string[];
  kitJs?: string;
  kitCss?: string;
  kitCacheKey?: string;
}

function variantHasCompiledInput(raw: RawVariantInput): boolean {
  return (
    (typeof raw.tsx === 'string' && raw.tsx.trim().length > 0) ||
    (typeof raw.entryPath === 'string' && raw.entryPath.trim().length > 0) ||
    (typeof raw.storyPath === 'string' && raw.storyPath.trim().length > 0)
  );
}

function inferDiscoveryDirFromVariants(rawVariants: RawVariantInput[] | undefined): string | undefined {
  if (!Array.isArray(rawVariants)) return undefined;
  for (const v of rawVariants) {
    if (!v || typeof v !== 'object') continue;
    if (typeof v.resolveDir === 'string' && v.resolveDir.trim() && isAbsolute(v.resolveDir.trim())) {
      return v.resolveDir.trim();
    }
    if (typeof v.entryPath === 'string' && v.entryPath.trim() && isAbsolute(v.entryPath.trim())) {
      return dirname(v.entryPath.trim());
    }
    if (typeof v.storyPath === 'string' && v.storyPath.trim() && isAbsolute(v.storyPath.trim())) {
      return dirname(v.storyPath.trim());
    }
  }
  return undefined;
}

export interface StoreChangeEvent {
  type: 'open' | 'update' | 'patch';
  sessionId: string;
  revision: number;
}

export class OmniDesignStore {
  readonly dataDir: string;
  readonly kitCache: OmniDesignKitCache;
  private readonly writeLocks = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(event: StoreChangeEvent) => void>();

  constructor(options: { dataDir: string }) {
    if (!options || typeof options.dataDir !== 'string' || !options.dataDir.trim()) {
      throw new OmniDesignValidationError('INVALID_DATA_DIR', 'dataDir must be a non-empty string');
    }
    this.dataDir = resolve(options.dataDir.trim());
    this.kitCache = new OmniDesignKitCache({ diskCacheDir: join(this.dataDir, '.kit-cache') });
  }

  subscribe(listener: (event: StoreChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: StoreChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so persistence never breaks callers.
      }
    }
  }

  private async ensureDir(): Promise<string> {
    try {
      const existingStat = await lstat(this.dataDir);
      if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
        throw new OmniDesignValidationError('INVALID_DATA_DIR', 'dataDir must be a real directory, not a symlink');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const dirStat = await lstat(this.dataDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new OmniDesignValidationError('INVALID_DATA_DIR', 'dataDir must be a real directory, not a symlink');
    }
    return realpath(this.dataDir);
  }

  private async resolveSessionPath(sessionId: string): Promise<{ dir: string; filePath: string }> {
    const safeId = validateSessionId(sessionId);
    const dir = await this.ensureDir();
    const filePath = join(dir, `${safeId}.json`);
    if (dirname(filePath) !== dir) {
      throw new OmniDesignValidationError('INVALID_SESSION_ID', 'Session path escaped dataDir');
    }
    try {
      const st = await lstat(filePath);
      if (st.isSymbolicLink()) {
        throw new OmniDesignValidationError('SYMLINK_REFUSED', `Refusing symlink session file: ${safeId}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
    return { dir, filePath };
  }

  private async withWriteLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const chained = prev.then(() => gate);
    this.writeLocks.set(sessionId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.writeLocks.get(sessionId) === chained) {
        this.writeLocks.delete(sessionId);
      }
    }
  }

  private async writeSessionAtomic(session: DesignSession): Promise<void> {
    const { dir, filePath } = await this.resolveSessionPath(session.id);
    const pendingPath = join(dir, `.${session.id}.${process.pid}.${randomUUID()}.tmp`);
    const handle = await open(pendingPath, 'wx', 0o600);
    let renamed = false;
    try {
      try {
        await handle.writeFile(JSON.stringify(session, null, 2) + '\n', 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(pendingPath, filePath);
      renamed = true;
    } finally {
      if (!renamed) {
        try {
          await unlink(pendingPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }
      }
    }
  }

  private async readSessionFile(sessionId: string): Promise<DesignSession | null> {
    const { filePath } = await this.resolveSessionPath(sessionId);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw err;
    }
    const parsed = JSON.parse(raw) as DesignSession;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string' || !Array.isArray(parsed.variants)) {
      throw new OmniDesignValidationError('CORRUPT_SESSION', `Session "${sessionId}" data is corrupt`);
    }
    return parsed;
  }

  private async resolveSessionKit(opts: {
    rawKitEntryPath: unknown;
    hasKitEntryPathField: boolean;
    rawKitExternals: unknown;
    discoveryDir?: string;
    shouldAutoDiscover: boolean;
    existing?: DesignSession;
    forceRefreshExisting?: boolean;
  }): Promise<ResolvedSessionKit> {
    if (opts.hasKitEntryPathField && opts.rawKitEntryPath !== undefined && typeof opts.rawKitEntryPath !== 'string') {
      throw new OmniDesignValidationError('INVALID_KIT_PATH', 'kitEntryPath must be a string');
    }

    const explicitExternals = normalizeExternalsList(opts.rawKitExternals, 'kitExternals', 'INVALID_KIT');

    // Explicit kitEntryPath === "" disables Kit (and clears existing Kit on update).
    if (opts.hasKitEntryPathField && typeof opts.rawKitEntryPath === 'string' && !opts.rawKitEntryPath.trim()) {
      return {};
    }

    const explicitKitPath =
      typeof opts.rawKitEntryPath === 'string' && opts.rawKitEntryPath.trim()
        ? opts.rawKitEntryPath.trim()
        : undefined;

    if (explicitKitPath) {
      const compiled: CompiledKitResult = await this.kitCache.compileKit({
        kitEntryPath: explicitKitPath,
        explicitExternals,
        resolveDir: opts.discoveryDir,
      });
      return {
        kitEntryPath: compiled.kitEntryPath,
        kitExternals: compiled.externals,
        kitJs: compiled.kitJs,
        ...(compiled.kitCss ? { kitCss: compiled.kitCss } : {}),
        kitCacheKey: compiled.cacheKey,
      };
    }

    // Preserve or refresh existing session Kit when kitEntryPath wasn't explicitly changed.
    if (opts.existing?.kitEntryPath) {
      if (!opts.forceRefreshExisting && explicitExternals === undefined) {
        return {
          kitEntryPath: opts.existing.kitEntryPath,
          ...(opts.existing.kitExternals ? { kitExternals: opts.existing.kitExternals } : {}),
          ...(opts.existing.kitJs ? { kitJs: opts.existing.kitJs } : {}),
          ...(opts.existing.kitCss ? { kitCss: opts.existing.kitCss } : {}),
          ...(opts.existing.kitCacheKey ? { kitCacheKey: opts.existing.kitCacheKey } : {}),
        };
      }
      const config = opts.discoveryDir ? await discoverOmniDesignConfig(opts.discoveryDir) : null;
      const matchedConfig =
        config && config.kitEntryPath === opts.existing.kitEntryPath ? config : null;
      const compiled = await this.kitCache.compileKit({
        kitEntryPath: opts.existing.kitEntryPath,
        config: matchedConfig,
        explicitExternals: explicitExternals ?? (matchedConfig ? undefined : opts.existing.kitExternals),
        resolveDir: opts.discoveryDir,
      });
      return {
        kitEntryPath: compiled.kitEntryPath,
        kitExternals: compiled.externals,
        kitJs: compiled.kitJs,
        ...(compiled.kitCss ? { kitCss: compiled.kitCss } : {}),
        kitCacheKey: compiled.cacheKey,
      };
    }

    // Auto-discover .omnidesign.json when TSX/entry/story compilation is requested.
    if (opts.shouldAutoDiscover && opts.discoveryDir) {
      const config = await discoverOmniDesignConfig(opts.discoveryDir);
      if (config) {
        if (config.kitEntryPath) {
          const compiled = await this.kitCache.compileKit({
            kitEntryPath: config.kitEntryPath,
            kitFile: config.kitFile,
            config,
            explicitExternals,
            resolveDir: opts.discoveryDir,
          });
          return {
            kitEntryPath: compiled.kitEntryPath,
            kitExternals: compiled.externals,
            kitJs: compiled.kitJs,
            ...(compiled.kitCss ? { kitCss: compiled.kitCss } : {}),
            kitCacheKey: compiled.cacheKey,
          };
        }
        const cssParts: string[] = [];
        for (const f of config.cssFiles ?? []) {
          if (f.content.trim()) cssParts.push(f.content);
        }
        if (config.inlineCss?.trim()) cssParts.push(config.inlineCss);
        const kitCss = cssParts.join('\n\n').trim() || undefined;
        if (kitCss) {
          return { kitCss };
        }
      }
    }

    // Preserve any CSS-only existing kit if not explicitly cleared.
    if (opts.existing?.kitCss) {
      return { kitCss: opts.existing.kitCss };
    }

    return {};
  }

  private async loadVariant(
    raw: RawVariantInput,
    idx: number,
    existing?: DesignVariant,
    compileCtx: VariantCompileContext = {},
  ): Promise<DesignVariant> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${idx}] must be an object`);
    }
    const id = validateSessionId(raw.id);

    if (Object.hasOwn(raw, 'tsx') && raw.tsx !== undefined && typeof raw.tsx !== 'string') {
      throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${idx}].tsx must be a string`);
    }
    if (Object.hasOwn(raw, 'entryPath') && raw.entryPath !== undefined && typeof raw.entryPath !== 'string') {
      throw new OmniDesignValidationError('INVALID_VARIANT_PATH', `variants[${idx}].entryPath must be a string`);
    }
    if (Object.hasOwn(raw, 'storyPath') && raw.storyPath !== undefined && typeof raw.storyPath !== 'string') {
      throw new OmniDesignValidationError('INVALID_STORY_PATH', `variants[${idx}].storyPath must be a string`);
    }
    if (Object.hasOwn(raw, 'storyExport') && raw.storyExport !== undefined && typeof raw.storyExport !== 'string') {
      throw new OmniDesignValidationError('INVALID_STORY', `variants[${idx}].storyExport must be a string`);
    }
    if (Object.hasOwn(raw, 'resolveDir') && raw.resolveDir !== undefined && typeof raw.resolveDir !== 'string') {
      throw new OmniDesignValidationError('INVALID_RESOLVE_DIR', `variants[${idx}].resolveDir must be a string`);
    }

    const readVariantScriptPath = async (rawPath: string) =>
      readSafeRegularTextFile(rawPath, {
        fieldLabel: `variants[${idx}].scriptPath`,
        pathErrorCode: 'INVALID_VARIANT_PATH',
        sizeErrorCode: 'INVALID_VARIANT_PATH',
        allowedExts: JS_FILE_EXTS,
        maxBytes: MAX_SHARED_ASSET_BYTES,
      });

    // Partial metadata / css / script update on an existing variant when source inputs are omitted.
    if (
      existing &&
      raw.html === undefined &&
      raw.sourceHtmlPath === undefined &&
      raw.tsx === undefined &&
      raw.entryPath === undefined &&
      raw.storyPath === undefined
    ) {
      let label = existing.label;
      if (Object.hasOwn(raw, 'label')) {
        if (typeof raw.label !== 'string' || !raw.label.trim()) {
          throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${idx}].label must be a non-empty string`);
        }
        label = raw.label.trim();
      }
      let badge = existing.badge;
      if (Object.hasOwn(raw, 'badge')) {
        badge = typeof raw.badge === 'string' && raw.badge.trim() ? raw.badge.trim() : undefined;
      }
      let description = existing.description;
      if (Object.hasOwn(raw, 'description')) {
        description =
          typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined;
      }
      let css = existing.css;
      if (Object.hasOwn(raw, 'css')) {
        if (typeof raw.css !== 'string') {
          throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${idx}].css must be a string`);
        }
        css = raw.css.trim() ? raw.css : undefined;
      }

      let script = existing.script;
      let scriptPath = existing.scriptPath;
      if (Object.hasOwn(raw, 'scriptPath')) {
        if (typeof raw.scriptPath !== 'string') {
          throw new OmniDesignValidationError('INVALID_VARIANT_PATH', `variants[${idx}].scriptPath must be a string`);
        }
        if (raw.scriptPath.trim()) {
          const loadedScript = await readVariantScriptPath(raw.scriptPath);
          scriptPath = loadedScript.realPath;
          if (Object.hasOwn(raw, 'script')) {
            if (typeof raw.script !== 'string') {
              throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${idx}].script must be a string`);
            }
            script = raw.script.trim() ? `${loadedScript.content}\n\n${raw.script}` : loadedScript.content;
          } else {
            script = loadedScript.content.trim() ? loadedScript.content : undefined;
          }
        } else {
          scriptPath = undefined;
          if (Object.hasOwn(raw, 'script')) {
            if (typeof raw.script !== 'string') {
              throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${idx}].script must be a string`);
            }
            script = raw.script.trim() ? raw.script : undefined;
          } else {
            script = undefined;
          }
        }
      } else if (Object.hasOwn(raw, 'script')) {
        if (typeof raw.script !== 'string') {
          throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${idx}].script must be a string`);
        }
        scriptPath = undefined;
        script = raw.script.trim() ? raw.script : undefined;
      }

      const variant: DesignVariant = { id, label, html: existing.html };
      if (badge) variant.badge = badge;
      if (description) variant.description = description;
      if (css) variant.css = css;
      if (script) variant.script = script;
      if (scriptPath) variant.scriptPath = scriptPath;
      if (existing.sourceHtmlPath) variant.sourceHtmlPath = existing.sourceHtmlPath;
      if (existing.entryPath) variant.entryPath = existing.entryPath;
      if (existing.storyPath) variant.storyPath = existing.storyPath;
      if (existing.storyExport) variant.storyExport = existing.storyExport;
      if (existing.resolveDir) variant.resolveDir = existing.resolveDir;
      if (existing.compiledFrom) variant.compiledFrom = existing.compiledFrom;
      return variant;
    }

    const label =
      typeof raw.label === 'string' && raw.label.trim().length > 0
        ? raw.label.trim()
        : existing?.label ?? id;
    if (Object.hasOwn(raw, 'css') && raw.css !== undefined && typeof raw.css !== 'string') {
      throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${idx}].css must be a string`);
    }
    let css = typeof raw.css === 'string' ? raw.css : '';
    if (Object.hasOwn(raw, 'script') && raw.script !== undefined && typeof raw.script !== 'string') {
      throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${idx}].script must be a string`);
    }
    let script = typeof raw.script === 'string' ? raw.script : '';
    let scriptPath: string | undefined;

    if (Object.hasOwn(raw, 'scriptPath') && raw.scriptPath !== undefined) {
      if (typeof raw.scriptPath !== 'string') {
        throw new OmniDesignValidationError('INVALID_VARIANT_PATH', `variants[${idx}].scriptPath must be a string`);
      }
      if (raw.scriptPath.trim()) {
        const loadedScript = await readVariantScriptPath(raw.scriptPath);
        scriptPath = loadedScript.realPath;
        script = script.trim() ? `${loadedScript.content}\n\n${script}` : loadedScript.content;
      }
    }

    const hasHtmlInput =
      (typeof raw.html === 'string' && raw.html.trim().length > 0) ||
      (typeof raw.sourceHtmlPath === 'string' && raw.sourceHtmlPath.trim().length > 0);
    const hasCompiled = variantHasCompiledInput(raw);

    if (hasCompiled && hasHtmlInput) {
      throw new OmniDesignValidationError(
        'INVALID_VARIANT',
        `variants[${idx}] cannot combine html/sourceHtmlPath with tsx/entryPath/storyPath`,
      );
    }

    const badge = Object.hasOwn(raw, 'badge')
      ? typeof raw.badge === 'string' && raw.badge.trim()
        ? raw.badge.trim()
        : undefined
      : existing?.badge;
    const description = Object.hasOwn(raw, 'description')
      ? typeof raw.description === 'string' && raw.description.trim()
        ? raw.description.trim()
        : undefined
      : existing?.description;

    if (hasCompiled) {
      const isInlineTsx = typeof raw.tsx === 'string' && raw.tsx.trim().length > 0;
      const variantResolveDir =
        raw.resolveDir?.trim() ||
        compileCtx.resolveDir ||
        (isInlineTsx ? compileCtx.fallbackResolveDir : undefined);
      let storyExport = raw.storyExport?.trim() || undefined;
      if (raw.storyPath?.trim() && !storyExport) {
        const discovered = await discoverStoryExports(raw.storyPath.trim(), variantResolveDir);
        const exactMatch = discovered.stories.find((s) => s.exportName === id || s.variantId === id);
        storyExport = exactMatch?.exportName ?? discovered.stories[0].exportName;
      }

      const compiled = await compileTsxVariant({
        variantId: id,
        tsx: raw.tsx,
        entryPath: raw.entryPath,
        storyPath: raw.storyPath,
        storyExport,
        resolveDir: variantResolveDir,
        kitExternals: compileCtx.kitExternals,
      });

      const mergedCssParts: string[] = [];
      if (compiled.css?.trim()) mergedCssParts.push(compiled.css);
      if (css.trim()) mergedCssParts.push(css);
      else if (!Object.hasOwn(raw, 'css') && !compiled.css && existing?.css) {
        mergedCssParts.push(existing.css);
      }
      const mergedCss = mergedCssParts.join('\n\n').trim() || undefined;

      const mergedScript = script.trim() ? `${compiled.script}\n\n${script}` : compiled.script;
      if (Buffer.byteLength(mergedScript, 'utf8') > MAX_SHARED_ASSET_BYTES) {
        throw new OmniDesignValidationError(
          'VARIANT_BUNDLE_TOO_LARGE',
          `variants[${idx}] combined script exceeds ${MAX_SHARED_ASSET_BYTES} bytes`,
        );
      }

      const variant: DesignVariant = {
        id,
        label,
        html: compiled.html,
        script: mergedScript,
        compiledFrom: compiled.compiledFrom,
        resolveDir: compiled.resolveDir,
      };
      if (badge) variant.badge = badge;
      if (description) variant.description = description;
      if (mergedCss) variant.css = mergedCss;
      if (scriptPath) variant.scriptPath = scriptPath;
      if (compiled.entryPath) variant.entryPath = compiled.entryPath;
      if (compiled.storyPath) variant.storyPath = compiled.storyPath;
      if (compiled.storyExport) variant.storyExport = compiled.storyExport;
      return variant;
    }

    let html = typeof raw.html === 'string' ? raw.html : '';
    let sourceHtmlPath: string | undefined;

    if (typeof raw.sourceHtmlPath === 'string' && raw.sourceHtmlPath.trim().length > 0) {
      const htmlRes = await readSafeRegularTextFile(raw.sourceHtmlPath, {
        fieldLabel: `variants[${idx}].sourceHtmlPath`,
        pathErrorCode: 'INVALID_VARIANT_PATH',
        sizeErrorCode: 'INVALID_VARIANT_PATH',
        allowedExts: HTML_FILE_EXTS,
        maxBytes: MAX_HTML_FILE_BYTES,
      });
      const extracted = extractHtmlDocumentParts(htmlRes.content);
      if (!html) html = extracted.html;
      if (!css) css = extracted.css;
      if (!script) script = extracted.script;
      sourceHtmlPath = htmlRes.realPath;
    } else if (html && /<!doctype|<html\b|<body\b/i.test(html)) {
      const extracted = extractHtmlDocumentParts(html);
      html = extracted.html;
      if (extracted.css) css = css ? `${extracted.css}\n\n${css}` : extracted.css;
      if (extracted.script) script = script ? `${extracted.script}\n\n${script}` : extracted.script;
    }

    if (!html.trim()) {
      throw new OmniDesignValidationError(
        'INVALID_VARIANT',
        `variants[${idx}] requires non-empty html, sourceHtmlPath, tsx, entryPath, or storyPath`,
      );
    }

    if (!Object.hasOwn(raw, 'css') && !css && existing?.css) {
      css = existing.css;
    }
    if (!Object.hasOwn(raw, 'script') && !Object.hasOwn(raw, 'scriptPath') && !script && existing?.script) {
      script = existing.script;
    }
    if (!Object.hasOwn(raw, 'script') && !Object.hasOwn(raw, 'scriptPath') && !scriptPath && existing?.scriptPath) {
      scriptPath = existing.scriptPath;
    }

    const variant: DesignVariant = { id, label, html };
    if (badge) variant.badge = badge;
    if (description) variant.description = description;
    if (css) variant.css = css;
    if (script.trim()) variant.script = script;
    if (scriptPath) variant.scriptPath = scriptPath;
    if (sourceHtmlPath) variant.sourceHtmlPath = sourceHtmlPath;
    return variant;
  }

  private async normalizeVariants(
    rawVariants: RawVariantInput[],
    compileCtx: VariantCompileContext = {},
  ): Promise<DesignVariant[]> {
    if (!Array.isArray(rawVariants) || rawVariants.length === 0) {
      throw new OmniDesignValidationError('INVALID_VARIANTS', 'variants must be a non-empty array');
    }
    const seen = new Set<string>();
    const out: DesignVariant[] = [];
    for (let i = 0; i < rawVariants.length; i += 1) {
      const v = await this.loadVariant(rawVariants[i], i, undefined, compileCtx);
      if (seen.has(v.id)) {
        throw new OmniDesignValidationError('INVALID_VARIANTS', `Duplicate variant id "${v.id}"`);
      }
      seen.add(v.id);
      out.push(v);
    }
    return out;
  }

  async listSessions(): Promise<DesignSessionSummary[]> {
    const dir = await this.ensureDir();
    const entries = await readdir(dir, { withFileTypes: true });
    const summaries: DesignSessionSummary[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
      const sessionId = entry.name.slice(0, -'.json'.length);
      if (!SESSION_ID_RE.test(sessionId)) continue;
      try {
        const session = await this.readSessionFile(sessionId);
        if (session) summaries.push(summarizeSession(session));
      } catch {
        // Ignore corrupt or partially removed session files when listing.
      }
    }
    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.revision - a.revision);
    return summaries;
  }

  async loadSession(sessionId?: string): Promise<{ session: DesignSession | null; sessions: DesignSessionSummary[] }> {
    const sessions = await this.listSessions();
    if (sessionId !== undefined && sessionId !== null && String(sessionId).trim().length > 0) {
      const id = validateSessionId(sessionId);
      const session = await this.readSessionFile(id);
      if (!session) {
        throw new OmniDesignValidationError('SESSION_NOT_FOUND', `Session "${id}" not found`);
      }
      return { session, sessions };
    }
    if (sessions.length === 0) {
      return { session: null, sessions: [] };
    }
    const latest = await this.readSessionFile(sessions[0].id);
    return { session: latest, sessions };
  }

  async openSession(
    input: OpenSessionInput = {},
  ): Promise<{ session: DesignSession | null; created: boolean; sessions: DesignSessionSummary[] }> {
    const hasVariants = Array.isArray(input.variants) && input.variants.length > 0;
    const hasTopSource = typeof input.sourceHtmlPath === 'string' && input.sourceHtmlPath.trim().length > 0;
    const hasTopStory = typeof input.storyPath === 'string' && input.storyPath.trim().length > 0;
    const hasSessionId = typeof input.sessionId === 'string' && input.sessionId.trim().length > 0;

    if (input.storyPath !== undefined && typeof input.storyPath !== 'string') {
      throw new OmniDesignValidationError('INVALID_STORY_PATH', 'storyPath must be a string');
    }
    if (input.storyNames !== undefined) {
      if (!Array.isArray(input.storyNames) || input.storyNames.some((n) => typeof n !== 'string' || !n.trim())) {
        throw new OmniDesignValidationError('INVALID_STORY', 'storyNames must be an array of non-empty strings');
      }
      if (!hasTopStory) {
        throw new OmniDesignValidationError('INVALID_STORY', 'storyNames requires top-level storyPath');
      }
    }
    if (hasTopStory && hasVariants) {
      throw new OmniDesignValidationError(
        'INVALID_INPUT',
        'Cannot pass both top-level storyPath and variants; pass storyPath inside individual variants instead',
      );
    }
    if (hasTopStory && hasTopSource) {
      throw new OmniDesignValidationError('INVALID_INPUT', 'Cannot pass both sourceHtmlPath and storyPath');
    }

    if (!hasVariants && !hasTopSource && !hasTopStory && !hasSessionId) {
      const { session, sessions } = await this.loadSession();
      return { session, created: false, sessions };
    }

    if (!hasVariants && !hasTopSource && !hasTopStory && hasSessionId) {
      const id = validateSessionId(input.sessionId);
      const existing = await this.readSessionFile(id);
      if (!existing) {
        throw new OmniDesignValidationError('SESSION_NOT_FOUND', `Session "${id}" not found`);
      }
      const sessions = await this.listSessions();
      return { session: existing, created: false, sessions };
    }

    if (input.resolveDir !== undefined && typeof input.resolveDir !== 'string') {
      throw new OmniDesignValidationError('INVALID_RESOLVE_DIR', 'resolveDir must be a string');
    }
    const explicitResolveDir =
      typeof input.resolveDir === 'string' && input.resolveDir.trim()
        ? (await validateSafeDirectory(input.resolveDir, 'resolveDir', 'INVALID_RESOLVE_DIR')).realPath
        : undefined;

    const sessionId = hasSessionId ? validateSessionId(input.sessionId) : createSessionId();

    let rawVariants: RawVariantInput[];
    let inferredStoryTitle: string | undefined;
    let inferredDiscoveryDir: string | undefined = explicitResolveDir;

    if (hasTopStory) {
      const discovered = await discoverStoryExports(input.storyPath!.trim(), explicitResolveDir);
      inferredStoryTitle = discovered.title;
      if (!inferredDiscoveryDir) {
        inferredDiscoveryDir = dirname(discovered.realPath);
      }

      let selectedStories = discovered.stories;
      if (input.storyNames && input.storyNames.length > 0) {
        const picked: typeof discovered.stories = [];
        const seen = new Set<string>();
        for (const reqName of input.storyNames) {
          const trimmed = reqName.trim();
          const match = discovered.stories.find((s) => s.exportName === trimmed || s.variantId === trimmed);
          if (!match) {
            throw new OmniDesignValidationError(
              'INVALID_STORY',
              `Story "${trimmed}" not found in "${discovered.realPath}". Available: ${discovered.stories.map((s) => s.exportName).join(', ')}`,
            );
          }
          if (!seen.has(match.exportName)) {
            seen.add(match.exportName);
            picked.push(match);
          }
        }
        selectedStories = picked;
      }

      rawVariants = selectedStories.map((story) => ({
        id: story.variantId,
        label: story.label,
        storyPath: discovered.realPath,
        storyExport: story.exportName,
        ...(explicitResolveDir ? { resolveDir: explicitResolveDir } : {}),
      }));
    } else if (hasVariants) {
      rawVariants = input.variants!;
      if (!inferredDiscoveryDir) {
        const candidateDir =
          typeof input.kitEntryPath === 'string' && input.kitEntryPath.trim() && isAbsolute(input.kitEntryPath.trim())
            ? dirname(input.kitEntryPath.trim())
            : inferDiscoveryDirFromVariants(rawVariants);
        if (candidateDir) {
          try {
            inferredDiscoveryDir = (await validateSafeDirectory(candidateDir, 'resolveDir', 'INVALID_RESOLVE_DIR'))
              .realPath;
          } catch {
            // Invalid variant path will fail with its own specific validation error in loadVariant.
          }
        }
      }
    } else {
      rawVariants = [
        {
          id: 'imported',
          label: basename(input.sourceHtmlPath!.trim(), '.html') || 'Imported Design',
          sourceHtmlPath: input.sourceHtmlPath!.trim(),
        },
      ];
    }

    const needsCompilation = hasTopStory || rawVariants.some((v) => v && typeof v === 'object' && variantHasCompiledInput(v));
    const hasInlineTsx = rawVariants.some(
      (v) =>
        v &&
        typeof v === 'object' &&
        typeof v.tsx === 'string' &&
        v.tsx.trim().length > 0 &&
        !(typeof v.html === 'string' && v.html.trim().length > 0) &&
        !(typeof v.sourceHtmlPath === 'string' && v.sourceHtmlPath.trim().length > 0),
    );
    const kitDisabledExplicitly =
      Object.hasOwn(input, 'kitEntryPath') &&
      typeof input.kitEntryPath === 'string' &&
      !input.kitEntryPath.trim();
    if (hasInlineTsx && !inferredDiscoveryDir && !kitDisabledExplicitly) {
      try {
        const cwdConfig = await discoverOmniDesignConfig(process.cwd());
        if (cwdConfig) {
          inferredDiscoveryDir = cwdConfig.workspaceRoot;
        }
      } catch {
        // Ignore invalid cwd config when resolveDir was not explicitly passed.
      }
    }
    const resolvedKit = await this.resolveSessionKit({
      rawKitEntryPath: input.kitEntryPath,
      hasKitEntryPathField: Object.hasOwn(input, 'kitEntryPath'),
      rawKitExternals: input.kitExternals,
      discoveryDir: inferredDiscoveryDir,
      shouldAutoDiscover: needsCompilation,
    });

    const variants = await this.normalizeVariants(rawVariants, {
      resolveDir: explicitResolveDir,
      fallbackResolveDir: inferredDiscoveryDir,
      kitExternals: resolvedKit.kitExternals,
    });
    const controls = normalizeControls(input.controls);
    const defaultLayout = normalizeEnum(input.defaultLayout, VALID_LAYOUTS, 'stream', 'defaultLayout');
    const defaultWidth = normalizeEnum(input.defaultWidth, VALID_WIDTHS, '580', 'defaultWidth');
    const defaultTheme = normalizeEnum(input.defaultTheme, VALID_THEMES, 'host', 'defaultTheme');
    const {
      combined: sharedCss,
      inline: inlineSharedCss,
      paths: sharedCssPaths,
    } = await resolveCombinedSharedAsset(input.sharedCssPaths, input.sharedCss, CSS_ASSET_SPEC);
    const {
      combined: sharedJs,
      inline: inlineSharedJs,
      paths: sharedJsPaths,
    } = await resolveCombinedSharedAsset(input.sharedJsPaths, input.sharedJs, JS_ASSET_SPEC);

    const result = await this.withWriteLock(sessionId, async () => {
      const existing = await this.readSessionFile(sessionId);
      const now = new Date().toISOString();
      const validIds = new Set(variants.map((v) => v.id));
      const baselineVariantId =
        input.baselineVariantId === null
          ? null
          : typeof input.baselineVariantId === 'string' && validIds.has(input.baselineVariantId)
            ? input.baselineVariantId
            : variants[0]?.id ?? null;

      const preservedComments: DesignComment[] = existing?.patch?.comments ?? [];
      const preservedSelected =
        existing?.patch?.selectedVariantId && validIds.has(existing.patch.selectedVariantId)
          ? existing.patch.selectedVariantId
          : null;

      const patch: DesignPatch = {
        sessionId,
        revision: (existing?.patch?.revision ?? 0) + 1,
        updatedAt: now,
        selectedVariantId: preservedSelected,
        activeWidth: existing?.patch?.activeWidth ?? defaultWidth,
        activeTheme: existing?.patch?.activeTheme ?? defaultTheme,
        activeControls: defaultActiveControls(controls, existing?.patch?.activeControls),
        edits: [],
        comments: preservedComments,
        metrics: [],
      };

      const title =
        typeof input.title === 'string' && input.title.trim().length > 0
          ? input.title.trim()
          : inferredStoryTitle ?? existing?.title ?? `设计评审 ${sessionId}`;

      const session: DesignSession = {
        id: sessionId,
        title,
        ...(typeof input.description === 'string' && input.description.trim()
          ? { description: input.description.trim() }
          : existing?.description
            ? { description: existing.description }
            : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        revision: (existing?.revision ?? 0) + 1,
        baselineVariantId,
        defaultLayout,
        defaultWidth,
        defaultTheme,
        ...(explicitResolveDir ? { resolveDir: explicitResolveDir } : {}),
        ...(resolvedKit.kitEntryPath ? { kitEntryPath: resolvedKit.kitEntryPath } : {}),
        ...(resolvedKit.kitExternals ? { kitExternals: resolvedKit.kitExternals } : {}),
        ...(resolvedKit.kitJs ? { kitJs: resolvedKit.kitJs } : {}),
        ...(resolvedKit.kitCss ? { kitCss: resolvedKit.kitCss } : {}),
        ...(resolvedKit.kitCacheKey ? { kitCacheKey: resolvedKit.kitCacheKey } : {}),
        ...(sharedCss !== undefined ? { sharedCss } : {}),
        ...(inlineSharedCss !== undefined ? { inlineSharedCss } : {}),
        ...(sharedCssPaths !== undefined ? { sharedCssPaths } : {}),
        ...(sharedJs !== undefined ? { sharedJs } : {}),
        ...(inlineSharedJs !== undefined ? { inlineSharedJs } : {}),
        ...(sharedJsPaths !== undefined ? { sharedJsPaths } : {}),
        controls,
        variants,
        patch,
      };

      await this.writeSessionAtomic(session);
      return { session, created: !existing };
    });

    this.emit({ type: 'open', sessionId: result.session.id, revision: result.session.revision });
    const sessions = await this.listSessions();
    return { ...result, sessions };
  }

  async updateSession(input: UpdateSessionInput): Promise<DesignSession> {
    if (!input || typeof input !== 'object') {
      throw new OmniDesignValidationError('INVALID_INPUT', 'update input must be an object');
    }
    const sessionId = validateSessionId(input.sessionId);

    const updated = await this.withWriteLock(sessionId, async () => {
      const existing = await this.readSessionFile(sessionId);
      if (!existing) {
        throw new OmniDesignValidationError('SESSION_NOT_FOUND', `Session "${sessionId}" not found`);
      }

      if (input.resolveDir !== undefined && typeof input.resolveDir !== 'string') {
        throw new OmniDesignValidationError('INVALID_RESOLVE_DIR', 'resolveDir must be a string');
      }
      let nextResolveDir = existing.resolveDir;
      if (Object.hasOwn(input, 'resolveDir')) {
        if (typeof input.resolveDir === 'string' && input.resolveDir.trim()) {
          nextResolveDir = (await validateSafeDirectory(input.resolveDir, 'resolveDir', 'INVALID_RESOLVE_DIR')).realPath;
        } else {
          nextResolveDir = undefined;
        }
      }

      const incomingHasCompiled =
        Array.isArray(input.variants) &&
        input.variants.some((v) => v && typeof v === 'object' && variantHasCompiledInput(v));
      const incomingHasInlineTsx =
        Array.isArray(input.variants) &&
        input.variants.some(
          (v) =>
            v &&
            typeof v === 'object' &&
            typeof v.tsx === 'string' &&
            v.tsx.trim().length > 0 &&
            !(typeof v.html === 'string' && v.html.trim().length > 0) &&
            !(typeof v.sourceHtmlPath === 'string' && v.sourceHtmlPath.trim().length > 0),
        );
      const kitDisabledExplicitly =
        Object.hasOwn(input, 'kitEntryPath') &&
        typeof input.kitEntryPath === 'string' &&
        !input.kitEntryPath.trim();

      let discoveryDir = nextResolveDir;
      if (!discoveryDir) {
        const candidateDir =
          typeof input.kitEntryPath === 'string' && input.kitEntryPath.trim() && isAbsolute(input.kitEntryPath.trim())
            ? dirname(input.kitEntryPath.trim())
            : inferDiscoveryDirFromVariants(input.variants) ??
              (existing.kitEntryPath ? dirname(existing.kitEntryPath) : undefined);
        if (candidateDir) {
          try {
            discoveryDir = (await validateSafeDirectory(candidateDir, 'resolveDir', 'INVALID_RESOLVE_DIR')).realPath;
          } catch {
            // Defer path error to loadVariant or compileKit.
          }
        }
      }
      if (!discoveryDir && incomingHasInlineTsx && !kitDisabledExplicitly && !existing.kitEntryPath) {
        try {
          const cwdConfig = await discoverOmniDesignConfig(process.cwd());
          if (cwdConfig) {
            discoveryDir = cwdConfig.workspaceRoot;
          }
        } catch {
          // Ignore invalid cwd config when resolveDir was omitted.
        }
      }

      const resolvedKit = await this.resolveSessionKit({
        rawKitEntryPath: input.kitEntryPath,
        hasKitEntryPathField: Object.hasOwn(input, 'kitEntryPath'),
        rawKitExternals: input.kitExternals,
        discoveryDir,
        shouldAutoDiscover: incomingHasCompiled,
        existing,
        forceRefreshExisting: incomingHasCompiled,
      });

      const compileCtx: VariantCompileContext = {
        resolveDir: nextResolveDir,
        fallbackResolveDir: discoveryDir,
        kitExternals: resolvedKit.kitExternals,
      };

      const now = new Date().toISOString();
      let variants = [...existing.variants];
      const updatedVariantIds = new Set<string>();
      const recompiledVariantIds = new Set<string>();

      if (input.replaceVariants === true) {
        if (!Array.isArray(input.variants) || input.variants.length === 0) {
          throw new OmniDesignValidationError(
            'INVALID_VARIANTS',
            'replaceVariants=true requires a non-empty variants array',
          );
        }
        variants = await this.normalizeVariants(input.variants, compileCtx);
        for (const v of variants) {
          updatedVariantIds.add(v.id);
          recompiledVariantIds.add(v.id);
        }
      } else if (Array.isArray(input.variants) && input.variants.length > 0) {
        const byId = new Map(variants.map((v, idx) => [v.id, idx]));
        const seenIncoming = new Set<string>();
        for (let i = 0; i < input.variants.length; i += 1) {
          const raw = input.variants[i];
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new OmniDesignValidationError('INVALID_VARIANT', `variants[${i}] must be an object`);
          }
          const rawId = validateSessionId(raw.id);
          if (seenIncoming.has(rawId)) {
            throw new OmniDesignValidationError('INVALID_VARIANTS', `Duplicate variant id "${rawId}"`);
          }
          seenIncoming.add(rawId);
          const idx = byId.get(rawId);
          const prev = idx !== undefined ? variants[idx] : undefined;
          const merged = await this.loadVariant(raw, i, prev, compileCtx);
          updatedVariantIds.add(merged.id);
          if (
            variantHasCompiledInput(raw) ||
            raw.html !== undefined ||
            raw.sourceHtmlPath !== undefined
          ) {
            recompiledVariantIds.add(merged.id);
          }
          if (idx !== undefined) {
            variants[idx] = merged;
          } else {
            byId.set(merged.id, variants.length);
            variants.push(merged);
          }
        }
      }

      if (Array.isArray(input.removeVariantIds) && input.removeVariantIds.length > 0) {
        const removeSet = new Set(input.removeVariantIds.map((v) => String(v).trim()));
        const remaining = variants.filter((v) => !removeSet.has(v.id));
        if (remaining.length === 0) {
          throw new OmniDesignValidationError('INVALID_VARIANTS', 'Cannot remove all variants from a session');
        }
        variants = remaining;
      }

      const prevExternals = existing.kitExternals ?? [];
      const nextExternalSet = new Set(resolvedKit.kitExternals ?? []);
      const kitDroppedRequiredExternal =
        prevExternals.length > 0 &&
        (!resolvedKit.kitJs || prevExternals.some((spec) => !nextExternalSet.has(spec)));

      if (kitDroppedRequiredExternal) {
        for (let i = 0; i < variants.length; i += 1) {
          const v = variants[i];
          if (recompiledVariantIds.has(v.id) || !v.compiledFrom) continue;
          if (v.entryPath || v.storyPath) {
            const recompiled = await compileTsxVariant({
              variantId: v.id,
              entryPath: v.entryPath,
              storyPath: v.storyPath,
              storyExport: v.storyExport,
              resolveDir: nextResolveDir ?? v.resolveDir,
              kitExternals: resolvedKit.kitExternals,
            });
            let nextScript = recompiled.script;
            if (v.scriptPath) {
              const loadedScript = await readSafeRegularTextFile(v.scriptPath, {
                fieldLabel: `variant "${v.id}" scriptPath`,
                pathErrorCode: 'INVALID_VARIANT_PATH',
                sizeErrorCode: 'INVALID_VARIANT_PATH',
                allowedExts: JS_FILE_EXTS,
                maxBytes: MAX_SHARED_ASSET_BYTES,
              });
              nextScript = `${recompiled.script}\n\n${loadedScript.content}`;
              if (Buffer.byteLength(nextScript, 'utf8') > MAX_SHARED_ASSET_BYTES) {
                throw new OmniDesignValidationError(
                  'VARIANT_BUNDLE_TOO_LARGE',
                  `variant "${v.id}" combined script exceeds ${MAX_SHARED_ASSET_BYTES} bytes`,
                );
              }
            }
            variants[i] = {
              ...v,
              html: recompiled.html,
              script: nextScript,
              ...(recompiled.css ? { css: recompiled.css } : {}),
              resolveDir: recompiled.resolveDir,
            };
            updatedVariantIds.add(v.id);
          } else {
            throw new OmniDesignValidationError(
              'KIT_CHANGE_REQUIRES_VARIANT_RECOMPILE',
              `Cannot drop UI Kit externals while inline TSX variant "${v.id}" remains un-updated; re-submit its tsx or pass replaceVariants=true`,
            );
          }
        }
      }

      const controls =
        input.controls !== undefined ? normalizeControls(input.controls) : existing.controls;
      const validIds = new Set(variants.map((v) => v.id));

      const resolveSet = new Set(
        Array.isArray(input.resolveCommentIds)
          ? input.resolveCommentIds.map((id) => String(id).trim()).filter(Boolean)
          : [],
      );

      const comments = existing.patch.comments.map((comment) => {
        if (!resolveSet.has(comment.id) || comment.resolved) return comment;
        return { ...comment, resolved: true, updatedAt: now };
      });

      const edits = existing.patch.edits.filter((edit) => {
        if (!validIds.has(edit.variantId)) return false;
        if (input.clearEditsForUpdatedVariants === true && updatedVariantIds.has(edit.variantId)) {
          return false;
        }
        return true;
      });

      const selectedVariantId =
        existing.patch.selectedVariantId && validIds.has(existing.patch.selectedVariantId)
          ? existing.patch.selectedVariantId
          : null;

      const baselineVariantId =
        input.baselineVariantId === null
          ? null
          : typeof input.baselineVariantId === 'string' && validIds.has(input.baselineVariantId)
            ? input.baselineVariantId
            : existing.baselineVariantId && validIds.has(existing.baselineVariantId)
              ? existing.baselineVariantId
              : variants[0]?.id ?? null;

      const defaultLayout = normalizeEnum(input.defaultLayout, VALID_LAYOUTS, existing.defaultLayout, 'defaultLayout');
      const defaultWidth = normalizeEnum(input.defaultWidth, VALID_WIDTHS, existing.defaultWidth, 'defaultWidth');
      const defaultTheme = normalizeEnum(input.defaultTheme, VALID_THEMES, existing.defaultTheme, 'defaultTheme');
      const resolveSharedUpdate = async (
        rawPaths: unknown,
        rawInline: unknown,
        existingCombined: string | undefined,
        existingInline: string | undefined,
        existingPaths: string[] | undefined,
        spec: SharedAssetSpec,
      ) => {
        const hasUpdate = rawPaths !== undefined || rawInline !== undefined;
        if (!hasUpdate) {
          return {
            ...(existingCombined !== undefined ? { combined: existingCombined } : {}),
            ...(existingInline !== undefined ? { inline: existingInline } : {}),
            ...(existingPaths !== undefined ? { paths: existingPaths } : {}),
          };
        }
        const effectiveExistingInline =
          existingInline !== undefined
            ? existingInline
            : !existingPaths?.length
              ? existingCombined
              : undefined;
        return resolveCombinedSharedAsset(
          rawPaths !== undefined ? rawPaths : existingPaths,
          rawInline !== undefined ? rawInline : effectiveExistingInline,
          spec,
        );
      };

      const cssUpdate = await resolveSharedUpdate(
        input.sharedCssPaths,
        input.sharedCss,
        existing.sharedCss,
        existing.inlineSharedCss,
        existing.sharedCssPaths,
        CSS_ASSET_SPEC,
      );
      const jsUpdate = await resolveSharedUpdate(
        input.sharedJsPaths,
        input.sharedJs,
        existing.sharedJs,
        existing.inlineSharedJs,
        existing.sharedJsPaths,
        JS_ASSET_SPEC,
      );

      const nextPatch: DesignPatch = {
        ...existing.patch,
        revision: existing.patch.revision + 1,
        updatedAt: now,
        selectedVariantId,
        activeControls: defaultActiveControls(controls, existing.patch.activeControls),
        edits,
        comments,
        metrics: existing.patch.metrics.filter((m) => validIds.has(m.variantId)),
      };

      const session: DesignSession = {
        ...existing,
        title:
          typeof input.title === 'string' && input.title.trim().length > 0
            ? input.title.trim()
            : existing.title,
        ...(typeof input.description === 'string' && input.description.trim()
          ? { description: input.description.trim() }
          : existing.description
            ? { description: existing.description }
            : {}),
        updatedAt: now,
        revision: existing.revision + 1,
        baselineVariantId,
        defaultLayout,
        defaultWidth,
        defaultTheme,
        controls,
        variants,
        patch: nextPatch,
      };
      if (nextResolveDir !== undefined) session.resolveDir = nextResolveDir;
      else delete session.resolveDir;

      if (resolvedKit.kitEntryPath !== undefined) session.kitEntryPath = resolvedKit.kitEntryPath;
      else delete session.kitEntryPath;
      if (resolvedKit.kitExternals !== undefined) session.kitExternals = resolvedKit.kitExternals;
      else delete session.kitExternals;
      if (resolvedKit.kitJs !== undefined) session.kitJs = resolvedKit.kitJs;
      else delete session.kitJs;
      if (resolvedKit.kitCss !== undefined) session.kitCss = resolvedKit.kitCss;
      else delete session.kitCss;
      if (resolvedKit.kitCacheKey !== undefined) session.kitCacheKey = resolvedKit.kitCacheKey;
      else delete session.kitCacheKey;

      if (cssUpdate.combined !== undefined) session.sharedCss = cssUpdate.combined;
      else delete session.sharedCss;
      if (cssUpdate.inline !== undefined) session.inlineSharedCss = cssUpdate.inline;
      else delete session.inlineSharedCss;
      if (cssUpdate.paths !== undefined) session.sharedCssPaths = cssUpdate.paths;
      else delete session.sharedCssPaths;

      if (jsUpdate.combined !== undefined) session.sharedJs = jsUpdate.combined;
      else delete session.sharedJs;
      if (jsUpdate.inline !== undefined) session.inlineSharedJs = jsUpdate.inline;
      else delete session.inlineSharedJs;
      if (jsUpdate.paths !== undefined) session.sharedJsPaths = jsUpdate.paths;
      else delete session.sharedJsPaths;

      await this.writeSessionAtomic(session);
      return session;
    });

    this.emit({ type: 'update', sessionId: updated.id, revision: updated.revision });
    return updated;
  }

  async savePatch(
    sessionId: string,
    patchInput: PatchInput,
  ): Promise<{ session: DesignSession; patch: DesignPatch }> {
    const id = validateSessionId(sessionId);
    const saved = await this.withWriteLock(id, async () => {
      const existing = await this.readSessionFile(id);
      if (!existing) {
        throw new OmniDesignValidationError('SESSION_NOT_FOUND', `Session "${id}" not found`);
      }
      if (
        patchInput &&
        typeof patchInput.expectedRevision === 'number' &&
        Number.isFinite(patchInput.expectedRevision) &&
        patchInput.expectedRevision !== existing.patch.revision
      ) {
        throw new OmniDesignValidationError(
          'PATCH_REVISION_CONFLICT',
          `Patch revision conflict for session "${id}": expected ${patchInput.expectedRevision}, actual ${existing.patch.revision}`,
        );
      }
      const now = new Date().toISOString();
      const validIds = new Set(existing.variants.map((v) => v.id));
      const nextPatch = normalizePatchInput(patchInput, existing.patch, validIds, existing.controls, now);
      const nextSession: DesignSession = {
        ...existing,
        updatedAt: now,
        revision: existing.revision + 1,
        patch: nextPatch,
      };
      await this.writeSessionAtomic(nextSession);
      return { session: nextSession, patch: nextPatch };
    });

    this.emit({ type: 'patch', sessionId: saved.session.id, revision: saved.session.revision });
    return saved;
  }

  async getPatch(
    sessionId?: string,
  ): Promise<{ session: DesignSession; patch: DesignPatch; summary: string }> {
    const { session } = await this.loadSession(sessionId);
    if (!session) {
      throw new OmniDesignValidationError('SESSION_NOT_FOUND', 'No OmniDesign session found');
    }
    return {
      session,
      patch: session.patch,
      summary: formatPatchSummary(session, session.patch),
    };
  }
}

function firstVariantDir(session: DesignSession): string | undefined {
  for (const v of session.variants) {
    if (v.resolveDir) return v.resolveDir;
    if (v.entryPath) return dirname(v.entryPath);
    if (v.storyPath) return dirname(v.storyPath);
    if (v.sourceHtmlPath) return dirname(v.sourceHtmlPath);
  }
  return undefined;
}

export async function collectSessionWarnings(
  session: DesignSession | null,
  probeDir?: string,
): Promise<SessionWarning[]> {
  if (!session) return [];
  let workspaceHasKitConfig = false;
  const dirToProbe =
    session.resolveDir ||
    (session.kitEntryPath ? dirname(session.kitEntryPath) : undefined) ||
    firstVariantDir(session) ||
    probeDir ||
    process.cwd();
  try {
    const cfg = await discoverOmniDesignConfig(dirToProbe);
    workspaceHasKitConfig = Boolean(cfg && (cfg.kitEntryPath || cfg.cssFiles?.length || cfg.inlineCss));
  } catch {
    workspaceHasKitConfig = false;
  }
  return analyzeSessionWarnings(session, { workspaceHasKitConfig });
}

