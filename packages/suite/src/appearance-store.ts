import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_APPEARANCE_THEME,
  THEME_PRESET_DEFAULTS,
  parseAppearanceThemeImportJson,
  serializeAppearanceThemeExport,
  validateAppearanceThemePatch,
  type AppearanceThemeConfig,
  type AppearanceThemeSnapshot,
  type AppearanceThemeUpdateResult,
} from './appearance-types.js';

const UNAVAILABLE = 'APPEARANCE_PROFILE_UNAVAILABLE';
const UNSAFE = 'APPEARANCE_PROFILE_PATH_UNSAFE';
const CORRUPT = 'APPEARANCE_STORE_CORRUPT';
const IO_FAILED = 'APPEARANCE_STORE_IO_FAILED';
const CLOSED = 'APPEARANCE_STORE_CLOSED';
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
const ioCode = (error: unknown) => error instanceof Error && (error.message === UNSAFE || errno(error) === 'ELOOP') ? UNSAFE : IO_FAILED;

async function statIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) { if (errno(error) !== 'ENOENT') throw error; return undefined; }
}

/** Resolve the trusted profile once per operation; the owned path components must never be aliases. */
async function themePath(profileDir: string, create: boolean): Promise<string | null> {
  const profile = resolve(profileDir);
  const profileInfo = await statIfPresent(profile);
  if (!profileInfo) return null;
  if (!profileInfo.isDirectory()) throw Error(UNSAFE);
  const owner = join(await realpath(profile), 'omnisurge');
  if (create && !await statIfPresent(owner)) {
    try { await mkdir(owner, { mode: 0o700 }); }
    catch (error) { if (errno(error) !== 'EEXIST') throw error; }
  }
  const ownerInfo = await statIfPresent(owner);
  if (ownerInfo && (!ownerInfo.isDirectory() || await realpath(owner) !== owner)) throw Error(UNSAFE);
  const target = join(owner, 'theme.json');
  const targetInfo = ownerInfo && await statIfPresent(target);
  if (targetInfo && (!targetInfo.isFile() || await realpath(target) !== target)) throw Error(UNSAFE);
  return target;
}

async function persist(profile: string, target: string, config: AppearanceThemeConfig): Promise<void> {
  const owner = dirname(target);
  const pending = join(owner, '.theme.' + randomUUID() + '.pending');
  const file = await open(pending, 'wx', 0o600);
  let published = false;
  try {
    try {
      await file.writeFile(serializeAppearanceThemeExport(config) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    if (await themePath(profile, false) !== target) throw Error(UNSAFE);
    await rename(pending, target);
    published = true;
  } finally {
    if (!published) {
      try {
        if (await realpath(owner) === owner) await unlink(pending);
      } catch (error) {
        if (errno(error) !== 'ENOENT') process.emitWarning('Could not clean up an appearance theme staging file.', { code: IO_FAILED });
      }
    }
  }
}

type Listener = (snapshot: AppearanceThemeSnapshot) => void;

export class AppearanceThemeStore {
  private revision = 0;
  private queue = Promise.resolve();
  private closed = false;
  private readonly listeners = new Set<Listener>();

  constructor(private readonly profileDir: () => string | null) {}

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    // An unexpected rejection must not prevent later work; the caller still gets the rejection.
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private snapshot(code: string | null, config = DEFAULT_APPEARANCE_THEME): AppearanceThemeSnapshot {
    return { available: code === null, code, revision: this.revision, config };
  }

  private async load(profile: string | null): Promise<AppearanceThemeSnapshot> {
    if (this.closed) return this.snapshot(CLOSED);
    if (!profile) return this.snapshot(UNAVAILABLE);
    try {
      const path = await themePath(profile, false);
      if (!path) return this.snapshot(UNAVAILABLE);
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile()) return this.snapshot(UNSAFE);
        if (info.size > 16384) return this.snapshot(CORRUPT);
        const parsed = parseAppearanceThemeImportJson(await file.readFile('utf8'));
        return parsed.ok ? this.snapshot(null, parsed.value) : this.snapshot(CORRUPT);
      } finally {
        await file.close();
      }
    } catch (error) {
      // A missing theme (or its owned directory) is the normal unconfigured state.
      return this.snapshot(errno(error) === 'ENOENT' ? null : ioCode(error));
    }
  }

  read(): Promise<AppearanceThemeSnapshot> {
    return this.serial(() => this.load(this.profileDir()));
  }

  update(raw: unknown): Promise<AppearanceThemeUpdateResult> {
    const patch = validateAppearanceThemePatch(raw);
    return this.write(false, base => {
      if (!patch.ok) return patch.code;
      const { surfaces, preset, ...knobs } = patch.value;
      const presetDefaults = preset !== undefined ? THEME_PRESET_DEFAULTS[preset] : {};
      return { ...base, ...presetDefaults, ...knobs, preset: preset ?? base.preset, surfaces: { ...base.surfaces, ...surfaces } };
    });
  }

  importJson(json: unknown): Promise<AppearanceThemeUpdateResult> {
    const parsed = parseAppearanceThemeImportJson(json);
    return this.write(true, () => parsed.ok ? parsed.value : parsed.code);
  }

  reset(): Promise<AppearanceThemeUpdateResult> {
    return this.write(true, () => DEFAULT_APPEARANCE_THEME);
  }

  private write(recover: boolean, next: (base: AppearanceThemeConfig) => AppearanceThemeConfig | string): Promise<AppearanceThemeUpdateResult> {
    return this.serial(async () => {
      const profile = this.profileDir();
      const before = await this.load(profile);
      const refuse = (code: string): AppearanceThemeUpdateResult => ({ ok: false, code, revision: before.revision, config: before.config });
      if (this.closed) return refuse(CLOSED);
      if (!profile || (before.code && !(recover && before.code === CORRUPT))) return refuse(before.code ?? UNAVAILABLE);
      const config = next(before.config);
      if (typeof config === 'string') return refuse(config);
      if (!recover && serializeAppearanceThemeExport(config) === serializeAppearanceThemeExport(before.config)) {
        return { ok: true, code: null, revision: before.revision, config: before.config };
      }
      try {
        const path = await themePath(profile, true);
        if (this.closed) return refuse(CLOSED);
        if (!path) return refuse(UNAVAILABLE);
        await persist(profile, path, config);
      } catch (error) {
        return refuse(ioCode(error));
      }
      ++this.revision;
      Object.freeze(config.surfaces);
      Object.freeze(config);
      const snapshot = Object.freeze(this.snapshot(null, config));
      for (const listener of this.listeners) {
        try { listener(snapshot); }
        catch { process.emitWarning('An appearance theme subscriber failed.', { code: 'APPEARANCE_LISTENER_FAILED' }); }
      }
      return { ok: true, code: null, revision: snapshot.revision, config };
    });
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async *follow(signal: AbortSignal): AsyncGenerator<AppearanceThemeSnapshot> {
    if (signal.aborted) return;
    const frames: AppearanceThemeSnapshot[] = [];
    let wake: (() => void) | undefined;
    const unsubscribe = this.subscribe(frame => { frames.push(frame); wake?.(); });
    const stop = () => { unsubscribe(); frames.length = 0; wake?.(); };
    signal.addEventListener('abort', stop, { once: true });
    try {
      const initial = await this.read();
      if (signal.aborted) return;
      yield initial;
      while (!signal.aborted) {
        const frame = frames.shift();
        if (frame) {
          if (frame.revision > initial.revision) yield frame;
        } else {
          await new Promise<void>(resolve => { wake = resolve; });
          wake = undefined;
        }
      }
    } finally {
      stop();
      signal.removeEventListener('abort', stop);
    }
  }

  close(): Promise<void> {
    this.closed = true;
    this.listeners.clear();
    return this.queue;
  }
}
