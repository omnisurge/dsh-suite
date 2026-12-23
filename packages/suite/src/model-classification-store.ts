/**
 * ADR-163: local model classification state and the on-demand models.dev catalog cache.
 *
 * Two files live beside the other Suite profile state:
 * - `<profileDir>/omnisurge/model-classification.json` keeps local decisions only:
 *   `{ schema, revision, enabled, overrides[] }`.
 * - `<profileDir>/omnisurge/model-classification-catalog.json` keeps the normalized public
 *   catalog: `{ schema, source, fetchedAt, hints[] }`.
 *
 * Local writes use a temp file plus rename and compare-and-swap on `revision`: a stale writer
 * leaves the previous bytes in place. The public catalog is fetched ONLY from models.dev after
 * an explicit refresh, with a plain GET that carries no body, no credentials, and no local
 * identifiers. Problem reports are the four stable codes the Client localizes: CONFLICT,
 * UNAVAILABLE, FETCH_FAILED, INVALID.
 */
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { validTags, type Hint, type Tags } from './model-classification.js';

export const CLASSIFICATION_SCHEMA = 1;
export const CLASSIFICATION_FILE_NAME = 'model-classification.json';
export const CLASSIFICATION_CATALOG_FILE_NAME = 'model-classification-catalog.json';
export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const CATALOG_MAX_BYTES = 16 * 1024 * 1024;
export const CATALOG_TIMEOUT_MS = 15_000;
export const CATALOG_MIN_INTERVAL_MS = 15_000;

const LOCAL_MAX_BYTES = 1024 * 1024;
const CATALOG_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const KEY_MAX_LENGTH = 200;
const MAX_HINTS = 50_000;
const UNAVAILABLE = 'UNAVAILABLE';
const CONFLICT = 'CONFLICT';
const FETCH_FAILED = 'FETCH_FAILED';
const INVALID = 'INVALID';
const ERROR_CODES: ReadonlySet<string> = new Set([UNAVAILABLE, CONFLICT, FETCH_FAILED, INVALID]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

const INPUT_VALUES = ['text', 'image', 'audio', 'video', 'file'] as const;
const OUTPUT_VALUES = ['text', 'image', 'audio', 'video', 'vector', 'scores'] as const;
const TASK_VALUES = [
  'chat', 'reasoning', 'code', 'translation', 'vision', 'ocr', 'document',
  'textToImage', 'imageEdit', 'textToVideo', 'videoEdit', 'asr', 'audioQA',
  'tts', 'music', 'videoQA', 'embedding', 'rerank',
] as const;
const CHAT_VALUES: ReadonlySet<string> = new Set(['yes', 'no', 'unknown']);
const INPUT_MAP: Readonly<Record<string, string>> = {
  text: 'text', image: 'image', audio: 'audio', video: 'video', pdf: 'file',
};
const OUTPUT_MAP: Readonly<Record<string, string>> = {
  text: 'text', image: 'image', audio: 'audio', video: 'video',
};
const TYPE_TASKS: Readonly<Record<string, readonly string[]>> = {
  chat: ['chat'],
  realtime: ['chat'],
  embedding: ['embedding'],
  reranking: ['rerank'],
  transcription: ['asr'],
  speech: ['tts'],
};
const CHAT_YES: ReadonlySet<string> = new Set(['chat', 'realtime']);
const CHAT_NO: ReadonlySet<string> = new Set(['image', 'video', 'embedding', 'transcription', 'speech', 'reranking']);

export type ClassificationOverride = {
  readonly provider: string;
  readonly id: string;
  readonly tags: Tags;
};

export type ClassificationSnapshot = {
  readonly revision: number;
  readonly enabled: boolean;
  /** Catalog refresh time in milliseconds; 0 until the public catalog has been fetched. */
  readonly updatedAt: number;
  readonly overrides: ClassificationOverride[];
  readonly hints: Hint[];
};

export type ClassificationStoreOptions = {
  /** Network seam for tests. Production uses the platform fetch. */
  readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Clock seam for deterministic timestamps and cooldown tests. */
  readonly now?: () => number;
  /** Refresh deadline; the production default is CATALOG_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  /** Minimum gap between refresh attempts; the production default is CATALOG_MIN_INTERVAL_MS. */
  readonly minIntervalMs?: number;
};

type LocalState = {
  schema: 1;
  revision: number;
  enabled: boolean;
  overrides: ClassificationOverride[];
};

type CatalogState = {
  fetchedAt: number;
  hints: Hint[];
};

const fail = (code: string): Error => new Error(code);
const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isKey = (value: unknown): value is string =>
  typeof value === 'string'
  && value.length > 0
  && value.length <= KEY_MAX_LENGTH
  && value === value.trim()
  && !CONTROL_CHARS.test(value);

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (errno(error) !== 'ENOENT') throw error;
    return undefined;
  }
}

/** Resolve <profile>/omnisurge/<fileName> once per operation; owned components must not be aliases. */
async function ownedPath(profileDir: string, fileName: string, create: boolean): Promise<string | null> {
  const profile = resolve(profileDir);
  const profileInfo = await statIfPresent(profile);
  if (!profileInfo) return null;
  if (!profileInfo.isDirectory()) throw fail(UNAVAILABLE);
  const owner = join(await realpath(profile), 'omnisurge');
  if (create && !await statIfPresent(owner)) {
    try {
      await mkdir(owner, { mode: 0o700 });
    } catch (error) {
      if (errno(error) !== 'EEXIST') throw error;
    }
  }
  const ownerInfo = await statIfPresent(owner);
  if (ownerInfo && (!ownerInfo.isDirectory() || await realpath(owner) !== owner)) throw fail(UNAVAILABLE);
  const target = join(owner, fileName);
  const targetInfo = ownerInfo && await statIfPresent(target);
  if (targetInfo && (!targetInfo.isFile() || await realpath(target) !== target)) throw fail(UNAVAILABLE);
  return target;
}

async function readOwnedFile(path: string, limit: number): Promise<string | null> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errno(error) === 'ENOENT') return null;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw fail(UNAVAILABLE);
    if (info.size > limit) throw fail(INVALID);
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

async function writeOwnedFile(profileDir: string, fileName: string, data: string): Promise<void> {
  const target = await ownedPath(profileDir, fileName, true);
  if (!target) throw fail(UNAVAILABLE);
  const pending = join(dirname(target), '.' + fileName + '.' + randomUUID() + '.pending');
  let published = false;
  const file = await open(pending, 'wx', 0o600);
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    if (await ownedPath(profileDir, fileName, false) !== target) throw fail(UNAVAILABLE);
    await rename(pending, target);
    published = true;
  } finally {
    if (!published) {
      try {
        await unlink(pending);
      } catch (error) {
        if (errno(error) !== 'ENOENT') {
          process.emitWarning('Could not clean up a model classification staging file.', { code: 'MODEL_CLASSIFICATION_STAGING_LEFT' });
        }
      }
    }
  }
}

function copyTags(tags: Tags): Tags {
  return {
    inputs: [...tags.inputs],
    outputs: [...tags.outputs],
    tasks: [...tags.tasks],
    chat: tags.chat,
    visibility: tags.visibility,
  };
}

function normalizeTags(raw: unknown): Tags {
  if (!validTags(raw)) throw fail(INVALID);
  return copyTags(raw);
}

function copyOverride(entry: ClassificationOverride): ClassificationOverride {
  return { provider: entry.provider, id: entry.id, tags: copyTags(entry.tags) };
}

function copyHint(hint: Hint): Hint {
  return {
    provider: hint.provider,
    id: hint.id,
    inputs: [...hint.inputs],
    outputs: [...hint.outputs],
    tasks: [...hint.tasks],
    chat: hint.chat,
  };
}

function defaultLocal(): LocalState {
  return { schema: CLASSIFICATION_SCHEMA, revision: 0, enabled: true, overrides: [] };
}

function parseLocal(text: string): LocalState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw fail(INVALID);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw fail(INVALID);
  const record = raw as Record<string, unknown>;
  if (record.schema !== CLASSIFICATION_SCHEMA) throw fail(INVALID);
  if (!isCount(record.revision) || typeof record.enabled !== 'boolean') throw fail(INVALID);
  const rawOverrides = record.overrides;
  if (!Array.isArray(rawOverrides)) throw fail(INVALID);
  const overrides: ClassificationOverride[] = [];
  const seen = new Set<string>();
  for (const entry of rawOverrides) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw fail(INVALID);
    const record = entry as Record<string, unknown>;
    if (!isKey(record.provider) || !isKey(record.id) || !validTags(record.tags)) throw fail(INVALID);
    const key = record.provider + '\u0000' + record.id;
    if (seen.has(key)) throw fail(INVALID);
    seen.add(key);
    overrides.push({ provider: record.provider, id: record.id, tags: copyTags(record.tags) });
  }
  return { schema: CLASSIFICATION_SCHEMA, revision: record.revision, enabled: record.enabled, overrides };
}

function parseHint(raw: unknown): Hint | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!isKey(record.provider) || !isKey(record.id)) return null;
  if (!CHAT_VALUES.has(record.chat as string)) return null;
  const inputs = cleanList(record.inputs, INPUT_VALUES);
  const outputs = cleanList(record.outputs, OUTPUT_VALUES);
  const tasks = cleanList(record.tasks, TASK_VALUES);
  return { provider: record.provider, id: record.id, inputs, outputs, tasks, chat: record.chat as string };
}

/** Canonical order and de-duplication; anything outside the allowlist is dropped. */
function cleanList(value: unknown, allowed: readonly string[]): string[] {
  if (!Array.isArray(value)) return [];
  const kept = new Set<string>();
  for (const item of value.slice(0, 64)) {
    if (typeof item === 'string' && allowed.includes(item)) kept.add(item);
  }
  return allowed.filter(item => kept.has(item));
}

function parseCatalog(text: string): CatalogState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { fetchedAt: 0, hints: [] };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { fetchedAt: 0, hints: [] };
  const record = raw as Record<string, unknown>;
  if (record.schema !== CLASSIFICATION_SCHEMA || record.source !== MODELS_DEV_URL) return { fetchedAt: 0, hints: [] };
  if (!isCount(record.fetchedAt) || !Array.isArray(record.hints)) return { fetchedAt: 0, hints: [] };
  const hints: Hint[] = [];
  const seen = new Set<string>();
  for (const entry of record.hints) {
    const hint = parseHint(entry);
    if (hint === null) continue;
    const key = hint.provider + '\u0000' + hint.id;
    if (seen.has(key)) continue;
    seen.add(key);
    hints.push(hint);
    if (hints.length >= MAX_HINTS) break;
  }
  return { fetchedAt: record.fetchedAt, hints };
}

async function readCatalog(profileDir: string): Promise<CatalogState> {
  try {
    const path = await ownedPath(profileDir, CLASSIFICATION_CATALOG_FILE_NAME, false);
    if (!path) return { fetchedAt: 0, hints: [] };
    const text = await readOwnedFile(path, CATALOG_CACHE_MAX_BYTES);
    return text === null ? { fetchedAt: 0, hints: [] } : parseCatalog(text);
  } catch {
    // The catalog is a rebuildable cache: any unreadable or malformed copy reads as "not fetched".
    return { fetchedAt: 0, hints: [] };
  }
}

function serializeLocal(state: LocalState): string {
  return JSON.stringify({
    schema: CLASSIFICATION_SCHEMA,
    revision: state.revision,
    enabled: state.enabled,
    overrides: state.overrides.map(entry => ({
      provider: entry.provider,
      id: entry.id,
      tags: {
        inputs: entry.tags.inputs,
        outputs: entry.tags.outputs,
        tasks: entry.tags.tasks,
        chat: entry.tags.chat,
        visibility: entry.tags.visibility,
      },
    })),
  }, null, 2) + '\n';
}

function serializeCatalog(fetchedAt: number, hints: Hint[]): string {
  return JSON.stringify({ schema: CLASSIFICATION_SCHEMA, source: MODELS_DEV_URL, fetchedAt, hints }) + '\n';
}

function mappedModalities(value: unknown, map: Readonly<Record<string, string>>, allowed: readonly string[]): string[] {
  if (!Array.isArray(value)) return [];
  const kept = new Set<string>();
  for (const item of value.slice(0, 16)) {
    if (typeof item === 'string' && Object.hasOwn(map, item)) kept.add(map[item]);
  }
  return allowed.filter(item => kept.has(item));
}

/**
 * Project models.dev entries onto the shared Hint shape. Only declared data is used: no model
 * name matching, no provider guessing, and no metadata that classification does not consume.
 */
function normalizeCatalog(raw: unknown): Hint[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw fail(FETCH_FAILED);
  const hints: Hint[] = [];
  const seen = new Set<string>();
  for (const [providerKey, providerRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (hints.length >= MAX_HINTS) break;
    if (providerRaw === null || typeof providerRaw !== 'object' || Array.isArray(providerRaw)) continue;
    const provider = providerRaw as Record<string, unknown>;
    const providerId = isKey(provider.id) ? provider.id : isKey(providerKey) ? providerKey : null;
    if (providerId === null) continue;
    if (provider.models === null || typeof provider.models !== 'object' || Array.isArray(provider.models)) continue;
    for (const [modelKey, modelRaw] of Object.entries(provider.models as Record<string, unknown>)) {
      if (hints.length >= MAX_HINTS) break;
      if (modelRaw === null || typeof modelRaw !== 'object' || Array.isArray(modelRaw)) continue;
      const model = modelRaw as Record<string, unknown>;
      const id = isKey(model.id) ? model.id : isKey(modelKey) ? modelKey : null;
      if (id === null) continue;
      const key = providerId + '\u0000' + id;
      if (seen.has(key)) continue;
      seen.add(key);
      const modalities = model.modalities !== null && typeof model.modalities === 'object' && !Array.isArray(model.modalities)
        ? model.modalities as Record<string, unknown>
        : {};
      const inputs = mappedModalities(modalities.input, INPUT_MAP, INPUT_VALUES);
      let outputs = mappedModalities(modalities.output, OUTPUT_MAP, OUTPUT_VALUES);
      const kind = typeof model.type === 'string' ? model.type : '';
      if (kind === 'embedding') outputs = ['vector'];
      if (kind === 'reranking') outputs = ['scores'];
      const tasks = new Set<string>();
      if (model.reasoning === true) tasks.add('reasoning');
      for (const task of TYPE_TASKS[kind] ?? []) tasks.add(task);
      if (kind === 'image') {
        if (outputs.includes('image') && inputs.includes('image')) tasks.add('imageEdit');
        else if (outputs.includes('image')) tasks.add('textToImage');
        else if (inputs.includes('image') && outputs.includes('text')) tasks.add('vision');
      } else if (kind === 'video') {
        if (outputs.includes('video') && inputs.includes('video')) tasks.add('videoEdit');
        else if (outputs.includes('video') && !inputs.includes('image')) tasks.add('textToVideo');
        else if (!outputs.includes('video') && inputs.includes('video') && outputs.includes('text')) tasks.add('videoQA');
      }
      const chat = CHAT_YES.has(kind) ? 'yes' : CHAT_NO.has(kind) ? 'no' : 'unknown';
      hints.push({
        provider: providerId,
        id,
        inputs,
        outputs,
        tasks: TASK_VALUES.filter(task => tasks.has(task)),
        chat,
      });
    }
  }
  return hints;
}

async function readBodyCapped(response: Response, cap: number): Promise<Uint8Array> {
  if (!response.body) throw fail(FETCH_FAILED);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > cap) throw fail(FETCH_FAILED);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      size += value.byteLength;
      if (size > cap) {
        await reader.cancel().catch(() => undefined);
        throw fail(FETCH_FAILED);
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export class ClassificationStore {
  private readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly minIntervalMs: number;
  private readonly lifetime = new AbortController();
  private queue: Promise<unknown> = Promise.resolve();
  private refreshing: Promise<void> | null = null;
  private lastAttempt = Number.NEGATIVE_INFINITY;
  private closed = false;

  constructor(private readonly dir: () => string | null, options: ClassificationStoreOptions = {}) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? CATALOG_TIMEOUT_MS;
    this.minIntervalMs = options.minIntervalMs ?? CATALOG_MIN_INTERVAL_MS;
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    // A failed operation must not block the next one; the caller still receives the rejection.
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private requireDir(): string {
    const dir = this.dir();
    if (typeof dir !== 'string' || dir.length === 0) throw fail(UNAVAILABLE);
    return dir;
  }

  private async loadLocal(dir: string): Promise<LocalState> {
    try {
      const path = await ownedPath(dir, CLASSIFICATION_FILE_NAME, false);
      if (!path) throw fail(UNAVAILABLE);
      const text = await readOwnedFile(path, LOCAL_MAX_BYTES);
      return text === null ? defaultLocal() : parseLocal(text);
    } catch (error) {
      if (error instanceof Error && ERROR_CODES.has(error.message)) throw error;
      throw fail(UNAVAILABLE);
    }
  }

  private async writeLocal(dir: string, state: LocalState): Promise<void> {
    try {
      await writeOwnedFile(dir, CLASSIFICATION_FILE_NAME, serializeLocal(state));
    } catch (error) {
      if (error instanceof Error && ERROR_CODES.has(error.message)) throw error;
      throw fail(UNAVAILABLE);
    }
  }

  read(): Promise<ClassificationSnapshot> {
    return this.serial(async () => {
      if (this.closed) throw fail(UNAVAILABLE);
      const dir = this.requireDir();
      const local = await this.loadLocal(dir);
      const catalog = await readCatalog(dir);
      return {
        revision: local.revision,
        enabled: local.enabled,
        updatedAt: catalog.fetchedAt,
        overrides: local.overrides.map(copyOverride),
        hints: catalog.hints.map(copyHint),
      };
    });
  }

  save(provider: string, id: string, tags: Tags | null, revision: number): Promise<void> {
    return this.serial(async () => {
      if (this.closed) throw fail(UNAVAILABLE);
      if (!isKey(provider) || !isKey(id) || !isCount(revision)) throw fail(INVALID);
      const nextTags = tags === null ? null : normalizeTags(tags);
      const dir = this.requireDir();
      const local = await this.loadLocal(dir);
      if (local.revision !== revision) throw fail(CONFLICT);
      const overrides = local.overrides.filter(entry => entry.provider !== provider || entry.id !== id);
      if (nextTags === null && overrides.length === local.overrides.length) return;
      if (nextTags !== null) overrides.push({ provider, id, tags: nextTags });
      await this.writeLocal(dir, {
        schema: CLASSIFICATION_SCHEMA,
        revision: local.revision + 1,
        enabled: local.enabled,
        overrides,
      });
    });
  }

  toggle(enabled: boolean, revision: number): Promise<void> {
    return this.serial(async () => {
      if (this.closed) throw fail(UNAVAILABLE);
      if (typeof enabled !== 'boolean' || !isCount(revision)) throw fail(INVALID);
      const dir = this.requireDir();
      const local = await this.loadLocal(dir);
      if (local.revision !== revision) throw fail(CONFLICT);
      if (local.enabled === enabled) return;
      await this.writeLocal(dir, {
        schema: CLASSIFICATION_SCHEMA,
        revision: local.revision + 1,
        enabled,
        overrides: local.overrides,
      });
    });
  }

  refresh(): Promise<void> {
    if (this.closed) return Promise.reject(fail(UNAVAILABLE));
    if (this.refreshing !== null) return this.refreshing;
    const run = this.runRefresh().finally(() => {
      if (this.refreshing === run) this.refreshing = null;
    });
    this.refreshing = run;
    return run;
  }

  private async runRefresh(): Promise<void> {
    if (this.closed) throw fail(UNAVAILABLE);
    const dir = this.requireDir();
    try {
      if (await ownedPath(dir, CLASSIFICATION_FILE_NAME, false) === null) throw fail(UNAVAILABLE);
    } catch (error) {
      if (error instanceof Error && ERROR_CODES.has(error.message)) throw error;
      throw fail(UNAVAILABLE);
    }
    if (this.closed) throw fail(UNAVAILABLE);
    const started = this.now();
    if (started - this.lastAttempt < this.minIntervalMs) throw fail(FETCH_FAILED);
    this.lastAttempt = started;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.timeoutMs);
    timer.unref?.();
    const signal = AbortSignal.any([timeout.signal, this.lifetime.signal]);
    let hints: Hint[];
    let fetchedAt: number;
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(MODELS_DEV_URL, {
          method: 'GET',
          redirect: 'error',
          credentials: 'omit',
          headers: { accept: 'application/json' },
          signal,
        });
      } catch {
        if (this.closed) throw fail(UNAVAILABLE);
        throw fail(FETCH_FAILED);
      }
      if (response.status >= 300 && response.status < 400) throw fail(FETCH_FAILED);
      if (!response.ok) throw fail(FETCH_FAILED);
      const body = await readBodyCapped(response, CATALOG_MAX_BYTES);
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder().decode(body));
      } catch {
        throw fail(FETCH_FAILED);
      }
      hints = normalizeCatalog(raw);
      if (hints.length === 0) throw fail(FETCH_FAILED);
      fetchedAt = this.now();
    } catch (error) {
      if (this.closed) throw fail(UNAVAILABLE);
      if (error instanceof Error && ERROR_CODES.has(error.message)) throw error;
      throw fail(FETCH_FAILED);
    } finally {
      clearTimeout(timer);
    }
    await this.serial(async () => {
      if (this.closed) throw fail(UNAVAILABLE);
      try {
        await writeOwnedFile(dir, CLASSIFICATION_CATALOG_FILE_NAME, serializeCatalog(fetchedAt, hints));
      } catch (error) {
        if (error instanceof Error && ERROR_CODES.has(error.message)) throw error;
        throw fail(UNAVAILABLE);
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
  }
}

/** A grant pins a saved gateway + credential reference. No account, endpoint or live readings are persisted. */
export async function quotaGrant(dir:string,key:string,next?:boolean):Promise<boolean>{
 if(!/^[0-9a-f]{64}$/.test(key))throw fail(INVALID);
 const name='model-quota-'+key+'.json';
 if(next!==undefined){await writeOwnedFile(dir,name,JSON.stringify({version:1,enabled:next}));return next;}
 const file=await ownedPath(dir,name,false);
 if(!file)return false;
 const text=await readOwnedFile(file,512);
 if(text===null)return false;
 const saved=JSON.parse(text);
 return saved?.version===1&&saved.enabled===true;
}
