/**
 * ADR-127: persistent profile-state store for MCP progressive tool disclosure.
 *
 * Authority lives at `<profile>/.omnisurge-suite/state/mcp-disclosure.json`, written atomically via
 * `profileStateDirectory` / `writeProfileState` with serialized compare-and-swap (CAS) on `revision` and
 * fail-closed `unreadable` diagnostics on corrupt or inaccessible files.
 */
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import type {} from '@deepseek-ai/dsh-typert-protocol/types';
import { failureOf } from './mcp-purpose.js';
import { profileStateDirectory, writeProfileState } from './recovery.js';
import type {
  McpDisclosureConfigInput,
  McpDisclosureMode,
  McpDisclosureSnapshot,
  McpDisclosureSummary,
  McpDisclosureUnreadable,
  McpDisclosureWriteFailureDetail,
  McpDisclosureWriteResult,
  McpServerDisclosurePolicy,
} from './mcp-disclosure-types.js';

declare module '@deepseek-ai/dsh-typert-protocol/types' {
  interface RemoteErrorDetailsMap {
    'mcp/disclosure-conflict': Record<string, never>;
    'mcp/disclosure-invalid': {
      field?: 'mode' | 'threshold' | 'serverName' | 'policy' | 'input';
      reason?: string;
    };
    'mcp/disclosure-unavailable': Record<string, never>;
    'mcp/disclosure-write-failed': McpDisclosureWriteFailureDetail;
  }
}

export const DISCLOSURE_SCHEMA = 1;
export const DISCLOSURE_FILE_NAME = 'mcp-disclosure.json';
export const DISCLOSURE_DEFAULT_MODE: McpDisclosureMode = 'auto';
export const DISCLOSURE_DEFAULT_THRESHOLD = 15;
export const DISCLOSURE_MIN_THRESHOLD = 1;
export const DISCLOSURE_MAX_THRESHOLD = 200;
export const DISCLOSURE_RAW_LIMIT = 2000;

const MODES: ReadonlySet<string> = new Set(['auto', 'always', 'off']);
const SERVER_POLICIES: ReadonlySet<string> = new Set(['default', 'always-visible', 'on-demand']);
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export interface DisclosureState {
  schema: 1;
  mode: McpDisclosureMode;
  threshold: number;
  servers: Record<string, McpServerDisclosurePolicy>;
  revision: number;
  existed: boolean;
  unreadable?: McpDisclosureUnreadable;
}

export interface DisclosureStoreDeps {
  profileDir: () => string | null;
  onChange?: () => void;
}

export interface DisclosureStore {
  load(): Promise<void>;
  snapshot(): DisclosureState;
  view(summary: McpDisclosureSummary): McpDisclosureSnapshot;
  setConfig(input: McpDisclosureConfigInput): Promise<McpDisclosureWriteResult>;
  setServerPolicy(
    serverName: string,
    policy: McpServerDisclosurePolicy,
    revision: number,
  ): Promise<McpDisclosureWriteResult>;
  onChange(listener: () => void): () => void;
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && typeof (error as NodeJS.ErrnoException).code === 'string'
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

function excerpt(text: string): string {
  return text.length <= DISCLOSURE_RAW_LIMIT ? text : text.slice(0, DISCLOSURE_RAW_LIMIT);
}

function defaultState(existed = false, unreadable?: McpDisclosureUnreadable): DisclosureState {
  return {
    schema: DISCLOSURE_SCHEMA,
    mode: DISCLOSURE_DEFAULT_MODE,
    threshold: DISCLOSURE_DEFAULT_THRESHOLD,
    servers: {},
    revision: 0,
    existed,
    ...(unreadable !== undefined ? { unreadable } : {}),
  };
}

function cloneServers(servers: Readonly<Record<string, McpServerDisclosurePolicy>>): Record<string, McpServerDisclosurePolicy> {
  const out: Record<string, McpServerDisclosurePolicy> = {};
  for (const key of Object.keys(servers).sort()) {
    const policy = servers[key];
    if (policy === 'always-visible' || policy === 'on-demand') {
      out[key] = policy;
    }
  }
  return out;
}

export function isValidDisclosureMode(value: unknown): value is McpDisclosureMode {
  return typeof value === 'string' && MODES.has(value);
}

export function isValidDisclosureThreshold(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= DISCLOSURE_MIN_THRESHOLD &&
    value <= DISCLOSURE_MAX_THRESHOLD
  );
}

export function isValidDisclosurePolicy(value: unknown): value is McpServerDisclosurePolicy {
  return typeof value === 'string' && SERVER_POLICIES.has(value);
}

export function isValidDisclosureServerName(value: unknown): value is string {
  return typeof value === 'string' && SERVER_NAME_RE.test(value) && !FORBIDDEN_KEYS.has(value);
}

export function disclosureFilePath(profileDir: string): string {
  return join(profileDir, '.omnisurge-suite', 'state', DISCLOSURE_FILE_NAME);
}

export function disclosureUnavailable(): RemoteError<'mcp/disclosure-unavailable'> {
  return new RemoteError(
    'mcp/disclosure-unavailable',
    'MCP_DISCLOSURE_UNAVAILABLE: disclosure settings cannot be written in this state',
    {},
  );
}

function conflictError(): RemoteError<'mcp/disclosure-conflict'> {
  return new RemoteError(
    'mcp/disclosure-conflict',
    'MCP_DISCLOSURE_CONFLICT: disclosure settings changed since they were read',
    {},
  );
}

function invalidError(
  field: 'mode' | 'threshold' | 'serverName' | 'policy' | 'input',
  reason: string,
  detail: string,
): RemoteError<'mcp/disclosure-invalid'> {
  return new RemoteError('mcp/disclosure-invalid', `MCP_DISCLOSURE_INVALID: ${detail}`, { field, reason });
}

function writeFailedError(
  step: McpDisclosureWriteFailureDetail['step'],
  detail: string,
  error?: unknown,
): RemoteError<'mcp/disclosure-write-failed'> {
  const cause = failureOf(error);
  return new RemoteError('mcp/disclosure-write-failed', `MCP_DISCLOSURE_WRITE_FAILED: ${detail}`, {
    step,
    code: cause.code,
    message: error === undefined ? detail : cause.message,
  });
}

function badShape(text: string): { ok: false; unreadable: McpDisclosureUnreadable } {
  return { ok: false, unreadable: { code: 'bad-shape', raw: excerpt(text) } };
}

export function parseDisclosureFile(
  text: string,
): { ok: true; state: DisclosureState } | { ok: false; unreadable: McpDisclosureUnreadable } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, unreadable: { code: 'bad-json', raw: excerpt(text) } };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return badShape(text);
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.schema !== 'number' || !Number.isSafeInteger(record.schema)) {
    return badShape(text);
  }
  if (record.schema !== DISCLOSURE_SCHEMA) {
    return { ok: false, unreadable: { code: 'version-unknown', raw: excerpt(text) } };
  }
  let revision = 0;
  if (record.revision !== undefined) {
    if (typeof record.revision !== 'number' || !Number.isSafeInteger(record.revision) || record.revision < 0) {
      return badShape(text);
    }
    revision = record.revision;
  }
  if (!isValidDisclosureMode(record.mode)) {
    return badShape(text);
  }
  if (!isValidDisclosureThreshold(record.threshold)) {
    return badShape(text);
  }
  const rawServers = record.servers;
  if (rawServers === null || typeof rawServers !== 'object' || Array.isArray(rawServers)) {
    return badShape(text);
  }
  const servers: Record<string, McpServerDisclosurePolicy> = {};
  for (const [serverName, policy] of Object.entries(rawServers as Record<string, unknown>)) {
    if (!isValidDisclosureServerName(serverName) || !isValidDisclosurePolicy(policy)) {
      return badShape(text);
    }
    if (policy !== 'default') {
      servers[serverName] = policy;
    }
  }
  return {
    ok: true,
    state: {
      schema: DISCLOSURE_SCHEMA,
      mode: record.mode,
      threshold: record.threshold,
      servers: cloneServers(servers),
      revision,
      existed: true,
    },
  };
}

export function serializeDisclosureFile(
  state: Pick<DisclosureState, 'revision' | 'mode' | 'threshold' | 'servers'>,
): string {
  return (
    JSON.stringify(
      {
        schema: DISCLOSURE_SCHEMA,
        revision: state.revision,
        mode: state.mode,
        threshold: state.threshold,
        servers: cloneServers(state.servers),
      },
      null,
      2,
    ) + '\n'
  );
}

function readFailedState(error: unknown, fallback: string): DisclosureState {
  const code = errnoCode(error);
  const rawText = code ?? (error instanceof Error && error.message.length > 0 ? error.message : fallback);
  return defaultState(true, { code: 'read-failed', raw: excerpt(rawText) });
}

export async function readDisclosureFile(profileDir: string): Promise<DisclosureState> {
  if (!isAbsolute(profileDir)) {
    return defaultState(true, { code: 'read-failed', raw: 'invalid-profile' });
  }
  let profileReal: string;
  try {
    profileReal = await realpath(profileDir);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return defaultState(false);
    return readFailedState(error, 'unreadable');
  }

  const ownerDir = join(profileReal, '.omnisurge-suite');
  try {
    const ownerStat = await lstat(ownerDir);
    if (ownerStat.isSymbolicLink() || (await realpath(ownerDir)) !== ownerDir) {
      return defaultState(true, { code: 'read-failed', raw: 'BOOT_STATE_DIRECTORY_ALIAS' });
    }
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return defaultState(false);
    return readFailedState(error, 'unreadable');
  }

  const stateDir = join(ownerDir, 'state');
  try {
    const stateStat = await lstat(stateDir);
    if (stateStat.isSymbolicLink() || (await realpath(stateDir)) !== stateDir) {
      return defaultState(true, { code: 'read-failed', raw: 'BOOT_STATE_DIRECTORY_ALIAS' });
    }
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return defaultState(false);
    return readFailedState(error, 'unreadable');
  }

  const target = join(stateDir, DISCLOSURE_FILE_NAME);
  try {
    const targetStat = await lstat(target);
    if (targetStat.isSymbolicLink()) {
      return defaultState(true, { code: 'read-failed', raw: 'DISCLOSURE_FILE_ALIAS' });
    }
    if (!targetStat.isFile()) {
      return defaultState(true, { code: 'read-failed', raw: targetStat.isDirectory() ? 'EISDIR' : 'not-regular-file' });
    }
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return defaultState(false);
    return readFailedState(error, 'unreadable');
  }

  let text: string;
  try {
    text = await readFile(target, 'utf8');
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return defaultState(false);
    return readFailedState(error, 'unreadable');
  }

  const parsed = parseDisclosureFile(text);
  return parsed.ok ? parsed.state : defaultState(true, parsed.unreadable);
}

export function createDisclosureStore(deps: DisclosureStoreDeps): DisclosureStore {
  let state: DisclosureState = defaultState(false);
  let ready: Promise<void> | null = null;
  let settled = false;
  const listeners = new Set<() => void>();

  const notLoaded = (): DisclosureState => defaultState(false, { code: 'read-failed', raw: 'not-loaded' });
  const current = (): DisclosureState => (settled ? state : notLoaded());

  const validProfileDir = (): string | null => {
    const dir = deps.profileDir();
    return typeof dir === 'string' && dir.length > 0 && isAbsolute(dir) ? dir : null;
  };

  const notify = (): void => {
    try {
      deps.onChange?.();
    } catch {
      /* notification listeners must not break store settlement */
    }
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        /* listener errors stay contained */
      }
    }
  };

  const load = async (): Promise<void> => {
    if (ready !== null) return ready;
    ready = (async () => {
      try {
        const dir = validProfileDir();
        if (dir === null) {
          state = defaultState(false, { code: 'read-failed', raw: 'no-profile' });
          return;
        }
        state = await readDisclosureFile(dir);
      } catch (error) {
        state = readFailedState(error, 'unreadable');
      } finally {
        settled = true;
      }
    })();
    return ready;
  };

  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const commitIfUnchanged = async (profileDir: string, next: DisclosureState, base: DisclosureState): Promise<void> => {
    const fresh = await readDisclosureFile(profileDir);
    if (fresh.unreadable !== undefined || fresh.existed !== base.existed || fresh.revision !== base.revision) {
      throw conflictError();
    }
    let directory: string;
    try {
      directory = await profileStateDirectory(profileDir);
    } catch (error) {
      throw writeFailedError('disclosure-directory', 'could not prepare disclosure state directory', error);
    }
    try {
      await writeProfileState(directory, DISCLOSURE_FILE_NAME, {
        schema: DISCLOSURE_SCHEMA,
        revision: next.revision,
        mode: next.mode,
        threshold: next.threshold,
        servers: cloneServers(next.servers),
      });
    } catch (error) {
      throw writeFailedError('disclosure-write', 'disclosure configuration was not changed', error);
    }
    state = next;
    notify();
  };

  const toWriteResult = (written: DisclosureState): McpDisclosureWriteResult => ({
    revision: written.revision,
    mode: written.mode,
    threshold: written.threshold,
    servers: cloneServers(written.servers),
  });

  return {
    load,
    snapshot() {
      const truth = current();
      return {
        ...truth,
        servers: cloneServers(truth.servers),
      };
    },
    view(summary) {
      const truth = current();
      const result: McpDisclosureSnapshot = {
        schema: DISCLOSURE_SCHEMA,
        mode: truth.mode,
        threshold: truth.threshold,
        servers: cloneServers(truth.servers),
        revision: truth.revision,
        summary: {
          active: summary.active,
          totalTools: summary.totalTools,
          visibleTools: summary.visibleTools,
          hiddenTools: summary.hiddenTools,
          hiddenServers: [...summary.hiddenServers],
        },
      };
      if (truth.unreadable !== undefined) {
        result.unreadable = truth.unreadable;
      }
      return result;
    },
    async setConfig(input) {
      await load();
      return serialized(async () => {
        const dir = validProfileDir();
        if (dir === null || state.unreadable !== undefined) throw disclosureUnavailable();
        if (!Number.isSafeInteger(input?.revision) || input.revision !== state.revision) throw conflictError();
        if (input.mode === undefined && input.threshold === undefined) {
          throw invalidError('input', 'empty-update', 'at least one of mode or threshold must be provided');
        }
        const nextMode = input.mode !== undefined ? input.mode : state.mode;
        if (!isValidDisclosureMode(nextMode)) {
          throw invalidError('mode', 'invalid-mode', 'mode must be auto, always, or off');
        }
        const nextThreshold = input.threshold !== undefined ? input.threshold : state.threshold;
        if (!isValidDisclosureThreshold(nextThreshold)) {
          throw invalidError(
            'threshold',
            'out-of-range',
            `threshold must be an integer between ${DISCLOSURE_MIN_THRESHOLD} and ${DISCLOSURE_MAX_THRESHOLD}`,
          );
        }
        const next: DisclosureState = {
          schema: DISCLOSURE_SCHEMA,
          mode: nextMode,
          threshold: nextThreshold,
          servers: cloneServers(state.servers),
          revision: state.revision + 1,
          existed: true,
        };
        await commitIfUnchanged(dir, next, state);
        return toWriteResult(next);
      });
    },
    async setServerPolicy(serverName, policy, revision) {
      await load();
      return serialized(async () => {
        const dir = validProfileDir();
        if (dir === null || state.unreadable !== undefined) throw disclosureUnavailable();
        if (!Number.isSafeInteger(revision) || revision !== state.revision) throw conflictError();
        if (!isValidDisclosureServerName(serverName)) {
          throw invalidError('serverName', 'invalid-server-name', 'serverName must match /^[A-Za-z0-9_-]{1,64}$/');
        }
        if (!isValidDisclosurePolicy(policy)) {
          throw invalidError('policy', 'invalid-policy', 'policy must be default, always-visible, or on-demand');
        }
        const servers = cloneServers(state.servers);
        if (policy === 'default') {
          delete servers[serverName];
        } else {
          servers[serverName] = policy;
        }
        const next: DisclosureState = {
          schema: DISCLOSURE_SCHEMA,
          mode: state.mode,
          threshold: state.threshold,
          servers,
          revision: state.revision + 1,
          existed: true,
        };
        await commitIfUnchanged(dir, next, state);
        return toWriteResult(next);
      });
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
