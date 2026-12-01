import { randomUUID } from 'node:crypto';
import { appendFile, chmod, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { credentialKey } from '@deepseek-ai/dsh-credentials';
import type { CredentialKey, CredentialProvider, GrantRecord } from '@deepseek-ai/dsh-credentials';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import type {} from '@deepseek-ai/dsh-typert-protocol/types';
import type {
  SshAgentAccess,
  SshAuditActor,
  SshAuthMode,
  SshConnectionDraft,
  SshConnectionSummary,
  SshHostKeyPin,
  SshSaveMode,
} from './ssh-types.js';

declare module '@deepseek-ai/dsh-typert-protocol/types' {
  interface RemoteErrorDetailsMap {
    'ssh/invalid-draft': { field?: string; reason?: string };
    'ssh/not-found': { connectionId?: string };
    'ssh/conflict': { connectionId?: string };
    'ssh/unavailable': {};
    'ssh/credential-unavailable': {};
    'ssh/host-key-mismatch': { expectedFingerprint?: string; actualFingerprint?: string };
    'ssh/host-key-unknown': { algorithm: string; fingerprint: string };
    'ssh/agent-denied': {};
    'ssh/command-failed': { code?: string };
  }
}

export const SSH_CREDENTIAL_SCOPE = 'omnisurge-ssh';
export const SSH_DIRECTORY = 'omnisurge';
export const SSH_REGISTRY_FILE = 'ssh-connections.json';
export const SSH_AUDIT_FILE = 'ssh-audit.jsonl';
export const SSH_REGISTRY_VERSION = 1;

export const SSH_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const SSH_USER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const HOSTNAME_PATTERN =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*\.?$/;
const UNSAFE_HOST_CHARS = /[\s\u0000-\u001f\u007f;|&$()`<>?*'"\\!~#%=/{}[\]]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const FORBIDDEN_RECORD_KEYS = new Set([
  'privateKey',
  'privateKeyPem',
  'passphrase',
  'password',
  'secret',
  'keyFilePath',
]);

export interface StoredSshConnection {
  id: string;
  label: string;
  host: string;
  port: number;
  user: string;
  purpose: string;
  authMode: SshAuthMode;
  credentialKey: string;
  hostKey: SshHostKeyPin | null;
  agentAccess: SshAgentAccess;
  verifiedAt: string | null;
  lastServerBanner: string | null;
  lastLatencyMs: number | null;
  lastErrorCode: string | null;
}

interface StoredRegistryDocument {
  version: 1;
  connections: StoredSshConnection[];
}

export interface SshGrantPayload {
  version: 1;
  privateKeyPem: string;
  passphrase?: string;
  publicKey?: string;
  updatedAt: string;
}

export interface SshAuditEntry {
  at: string;
  connectionId: string;
  action: 'save' | 'delete' | 'test' | 'trust_host_key' | 'agent_access' | 'keygen' | 'public_key' | 'run';
  actor?: SshAuditActor;
  sessionId?: string | null;
  callId?: string | null;
  commandSummary: string;
  ok: boolean;
  code: string | null;
  exitCode: number | null;
  durationMs: number;
}

export type CredentialProviderLike = Pick<
  CredentialProvider,
  'readRecord' | 'describeRecord' | 'modifyRecord' | 'deleteRecord'
>;

export interface SshStoreDeps {
  profileDir: () => string | null;
  credentials: () => CredentialProviderLike | undefined;
  now?: () => number;
}

export interface RegistryReadOutcome {
  available: boolean;
  code: string | null;
  connections: StoredSshConnection[];
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && typeof (error as NodeJS.ErrnoException).code === 'string'
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

export function invalidDraftError(
  field: string,
  reason: string,
  message: string,
): RemoteError<'ssh/invalid-draft'> {
  return new RemoteError('ssh/invalid-draft', `SSH_INVALID_DRAFT: ${message}`, { field, reason });
}

/**
 * Redact private keys, PEM blocks, and non-trivial passphrases before strings reach diagnostics, errors, or logs.
 */
export function redactSshSecrets(
  text: string,
  secrets: readonly (string | undefined | null)[] = [],
): string {
  let out = String(text ?? '');
  out = out.replace(PEM_BLOCK_RE, '[REDACTED_PRIVATE_KEY]');
  out = out.replace(PEM_HEADER_RE, '[REDACTED_PRIVATE_KEY]');
  for (const raw of secrets) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const trimmed = raw.trim();
    if (raw.includes('PRIVATE KEY') || raw.length >= 3) {
      out = out.split(raw).join('[REDACTED]');
      if (trimmed.length >= 3 && trimmed !== raw) {
        out = out.split(trimmed).join('[REDACTED]');
      }
    }
    if (raw.includes('\n')) {
      for (const line of raw.split(/\r?\n/)) {
        const cleanLine = line.trim();
        if (cleanLine.length >= 16 && !cleanLine.startsWith('-----')) {
          out = out.split(cleanLine).join('[REDACTED]');
        }
      }
    }
  }
  return out;
}

export function sshCredentialKey(id: string): CredentialKey {
  return credentialKey(SSH_CREDENTIAL_SCOPE, id);
}

export function validateSshId(value: unknown): string {
  if (typeof value !== 'string') throw invalidDraftError('id', 'wrong-type', 'connection id must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidDraftError('id', 'required', 'connection id is required');
  if (!SSH_ID_PATTERN.test(trimmed)) {
    throw invalidDraftError(
      'id',
      'pattern',
      'connection id must start with a lowercase letter and contain only [a-z0-9-], max 32 characters',
    );
  }
  return trimmed;
}

export function validateSshLabel(value: unknown): string {
  if (typeof value !== 'string') throw invalidDraftError('label', 'wrong-type', 'label must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidDraftError('label', 'required', 'label is required');
  if (trimmed.length > 128 || CONTROL_CHARS.test(trimmed)) {
    throw invalidDraftError('label', 'invalid-value', 'label contains invalid characters or exceeds 128 characters');
  }
  return trimmed;
}

export function validateSshPurpose(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalidDraftError('purpose', 'wrong-type', 'purpose must be a string');
  const trimmed = value.trim();
  if (trimmed.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) {
    throw invalidDraftError('purpose', 'invalid-value', 'purpose exceeds 500 characters or contains control characters');
  }
  return trimmed.replace(/[\r\n]+/g, ' ');
}

export function validateSshPort(value: unknown): number {
  if (value === undefined || value === null) return 22;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw invalidDraftError('port', 'out-of-range', 'port must be an integer between 1 and 65535');
  }
  return value;
}

export function validateSshHost(value: unknown): string {
  if (typeof value !== 'string') throw invalidDraftError('host', 'wrong-type', 'host must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidDraftError('host', 'required', 'host is required');
  if (trimmed.length > 253) {
    throw invalidDraftError('host', 'invalid-value', 'host exceeds 253 characters');
  }
  if (trimmed.startsWith('-')) {
    throw invalidDraftError('host', 'pattern', 'host must not start with "-"');
  }
  if (UNSAFE_HOST_CHARS.test(trimmed)) {
    throw invalidDraftError('host', 'pattern', 'host contains unsafe characters');
  }
  if (isIP(trimmed) !== 0) {
    return trimmed;
  }
  if (trimmed.includes(':')) {
    throw invalidDraftError('host', 'pattern', 'host is neither a valid IP address nor a valid hostname');
  }
  const normalized = trimmed.endsWith('.') && trimmed.length > 1 ? trimmed.slice(0, -1) : trimmed;
  if (!HOSTNAME_PATTERN.test(normalized) || /^\d+$/.test(normalized)) {
    throw invalidDraftError('host', 'pattern', 'host must be a valid hostname or IP address');
  }
  return trimmed;
}

export function validateSshUser(value: unknown): string {
  if (typeof value !== 'string') throw invalidDraftError('user', 'wrong-type', 'user must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidDraftError('user', 'required', 'user is required');
  if (trimmed.startsWith('-')) {
    throw invalidDraftError('user', 'pattern', 'user must not start with "-"');
  }
  if (trimmed === '.' || trimmed === '..' || !SSH_USER_PATTERN.test(trimmed)) {
    throw invalidDraftError('user', 'pattern', 'user contains invalid characters');
  }
  return trimmed;
}

export function validateAgentAccess(value: unknown): SshAgentAccess {
  if (value === undefined) return 'off';
  if (value !== 'off' && value !== 'on') {
    throw invalidDraftError('agentAccess', 'invalid-value', 'agentAccess must be "off" or "on"');
  }
  return value;
}

export function validateHostKeyInput(value: unknown): { algorithm: string; fingerprint: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalidDraftError('trustedHostKey', 'wrong-type', 'host key pin must be an object');
  }
  const rec = value as Record<string, unknown>;
  const algorithm = typeof rec.algorithm === 'string' ? rec.algorithm.trim() : '';
  const fingerprint = typeof rec.fingerprint === 'string' ? rec.fingerprint.trim() : '';
  if (!/^[A-Za-z0-9._@-]{1,64}$/.test(algorithm)) {
    throw invalidDraftError('trustedHostKey', 'invalid-value', 'host key algorithm is invalid');
  }
  if (!/^SHA256:[A-Za-z0-9+/=]{16,128}$/.test(fingerprint)) {
    throw invalidDraftError('trustedHostKey', 'invalid-value', 'host key fingerprint must be a SHA256 digest');
  }
  return { algorithm, fingerprint };
}

export function deriveSshId(label: string, host: string, existingIds: ReadonlySet<string>): string {
  const slugify = (raw: string): string =>
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  let base = slugify(label);
  if (!base) base = slugify(host);
  if (!base) base = 'conn';
  if (!/^[a-z]/.test(base)) base = `s-${base}`;
  base = base.slice(0, 32).replace(/-+$/g, '');
  if (!SSH_ID_PATTERN.test(base)) base = 'conn';
  if (!existingIds.has(base)) return base;
  for (let suffix = 2; suffix < 10000; suffix += 1) {
    const tag = `-${String(suffix)}`;
    const candidate = `${base.slice(0, Math.max(1, 32 - tag.length)).replace(/-+$/g, '')}${tag}`;
    if (SSH_ID_PATTERN.test(candidate) && !existingIds.has(candidate)) {
      return candidate;
    }
  }
  throw new RemoteError('ssh/conflict', 'SSH_CONNECTION_EXISTS: unable to allocate unique connection id', {});
}

const fileQueues = new Map<string, Promise<void>>();

function withFileQueue<T>(path: string, work: () => Promise<T>): Promise<T> {
  const prior = fileQueues.get(path) ?? Promise.resolve();
  const run = prior.then(work, work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  fileQueues.set(path, tail);
  void tail.then(() => {
    if (fileQueues.get(path) === tail) fileQueues.delete(path);
  });
  return run;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseStoredHostKey(raw: unknown): SshHostKeyPin | null {
  if (raw === null) return null;
  if (!isPlainRecord(raw)) throw new Error('hostKey must be an object or null');
  const { algorithm, fingerprint } = validateHostKeyInput(raw);
  if (typeof raw.trustedAt !== 'string' || raw.trustedAt.trim().length === 0) {
    throw new Error('hostKey.trustedAt must be a non-empty string');
  }
  return { algorithm, fingerprint, trustedAt: raw.trustedAt };
}

function parseStoredConnection(raw: unknown): StoredSshConnection {
  if (!isPlainRecord(raw)) throw new Error('connection entry must be an object');
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_RECORD_KEYS.has(key)) {
      throw new Error(`forbidden secret key "${key}" in registry`);
    }
  }
  const id = validateSshId(raw.id);
  const label = validateSshLabel(raw.label);
  const host = validateSshHost(raw.host);
  const port = validateSshPort(raw.port);
  const user = validateSshUser(raw.user);
  const purpose = typeof raw.purpose === 'string' ? validateSshPurpose(raw.purpose) : '';
  if (raw.authMode !== 'key') throw new Error('authMode must be "key"');
  const expectedKey = String(sshCredentialKey(id));
  if (raw.credentialKey !== expectedKey) throw new Error('credentialKey mismatch');
  const hostKey = parseStoredHostKey(raw.hostKey);
  const agentAccess = validateAgentAccess(raw.agentAccess);
  const verifiedAt = raw.verifiedAt === null || raw.verifiedAt === undefined ? null : raw.verifiedAt;
  if (verifiedAt !== null && typeof verifiedAt !== 'string') {
    throw new Error('verifiedAt must be string or null');
  }
  const lastServerBanner =
    raw.lastServerBanner === undefined || raw.lastServerBanner === null ? null : raw.lastServerBanner;
  if (lastServerBanner !== null && typeof lastServerBanner !== 'string') {
    throw new Error('lastServerBanner must be string or null');
  }
  const lastLatencyMs =
    raw.lastLatencyMs === undefined || raw.lastLatencyMs === null ? null : raw.lastLatencyMs;
  if (lastLatencyMs !== null && (typeof lastLatencyMs !== 'number' || !Number.isFinite(lastLatencyMs))) {
    throw new Error('lastLatencyMs must be finite number or null');
  }
  const lastErrorCode =
    raw.lastErrorCode === undefined || raw.lastErrorCode === null ? null : raw.lastErrorCode;
  if (lastErrorCode !== null && typeof lastErrorCode !== 'string') {
    throw new Error('lastErrorCode must be string or null');
  }
  return {
    id,
    label,
    host,
    port,
    user,
    purpose,
    authMode: 'key',
    credentialKey: expectedKey,
    hostKey,
    agentAccess,
    verifiedAt,
    lastServerBanner,
    lastLatencyMs,
    lastErrorCode,
  };
}

function parseRegistryText(text: string): StoredRegistryDocument {
  if (text.trim().length === 0) {
    return { version: SSH_REGISTRY_VERSION, connections: [] };
  }
  const parsed: unknown = JSON.parse(text);
  if (!isPlainRecord(parsed)) throw new Error('registry root must be an object');
  if (parsed.version !== SSH_REGISTRY_VERSION) throw new Error('unsupported registry version');
  if (!Array.isArray(parsed.connections)) throw new Error('registry connections must be an array');
  const seen = new Set<string>();
  const connections: StoredSshConnection[] = [];
  for (const item of parsed.connections) {
    const conn = parseStoredConnection(item);
    if (seen.has(conn.id)) throw new Error(`duplicate connection id "${conn.id}"`);
    seen.add(conn.id);
    connections.push(conn);
  }
  return { version: SSH_REGISTRY_VERSION, connections };
}

async function resolveSafePaths(
  profileDir: string,
  createDir: boolean,
): Promise<{ dir: string; registryPath: string; auditPath: string }> {
  const profileStat = await lstat(profileDir);
  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new Error('SSH_PATH_ESCAPE: profile directory must be a real directory');
  }
  const realProfile = await realpath(profileDir);
  const omnisurgeDir = join(realProfile, SSH_DIRECTORY);
  if (createDir) {
    await mkdir(omnisurgeDir, { recursive: true, mode: 0o700 });
  }
  let dirExists = false;
  try {
    const dirStat = await lstat(omnisurgeDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error('SSH_PATH_ESCAPE: omnisurge directory must not be a symlink');
    }
    dirExists = true;
  } catch (error) {
    if (errnoCode(error) !== 'ENOENT') throw error;
  }
  if (dirExists) {
    if ((await realpath(omnisurgeDir)) !== omnisurgeDir) {
      throw new Error('SSH_PATH_ESCAPE: omnisurge directory alias detected');
    }
    if (createDir && process.platform !== 'win32') {
      await chmod(omnisurgeDir, 0o700).catch(() => undefined);
    }
  }
  const checkFile = async (filename: string): Promise<string> => {
    const target = join(omnisurgeDir, filename);
    try {
      const fileStat = await lstat(target);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new Error(`SSH_PATH_ESCAPE: ${filename} must be a regular file`);
      }
      if ((await realpath(target)) !== target) {
        throw new Error(`SSH_PATH_ESCAPE: ${filename} resolved outside profile`);
      }
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error;
    }
    return target;
  };
  return {
    dir: omnisurgeDir,
    registryPath: await checkFile(SSH_REGISTRY_FILE),
    auditPath: await checkFile(SSH_AUDIT_FILE),
  };
}

export interface SshStore {
  readRegistry(): Promise<RegistryReadOutcome>;
  getConnection(id: string): Promise<StoredSshConnection | null>;
  saveConnection(
    draft: SshConnectionDraft,
    mode: SshSaveMode | undefined,
    mutateCredential?: (id: string, isNew: boolean) => Promise<void>,
  ): Promise<StoredSshConnection>;
  trustHostKey(input: {
    connectionId: string;
    algorithm: string;
    fingerprint: string;
    replaceMismatch?: boolean;
  }): Promise<StoredSshConnection>;
  setAgentAccess(connectionId: string, enabled: boolean): Promise<StoredSshConnection>;
  deleteConnection(connectionId: string, removeCredential: (id: string) => Promise<void>): Promise<boolean>;
  recordTestOutcome(
    connectionId: string,
    outcome: {
      ok: boolean;
      code: string;
      verifiedAt?: string | null;
      serverBanner?: string | null;
      latencyMs?: number | null;
      host?: string;
      port?: number;
      user?: string;
    },
  ): Promise<void>;
  describeCredential(id: string): Promise<boolean>;
  readCredential(id: string): Promise<SshGrantPayload | null>;
  writeCredential(
    id: string,
    payload: { privateKeyPem: string; passphrase?: string; publicKey?: string },
    options?: { createOnly?: boolean },
  ): Promise<void>;
  updatePassphrase(id: string, options: { passphrase?: string; clearPassphrase?: boolean }): Promise<void>;
  deleteCredential(id: string): Promise<void>;
  requireCredentials(): CredentialProviderLike;
  appendAudit(entry: SshAuditEntry): Promise<void>;
}

export function createSshStore(deps: SshStoreDeps): SshStore {
  const now = deps.now ?? (() => Date.now());

  const requireProfileDir = (): string => {
    const dir = deps.profileDir();
    if (typeof dir !== 'string' || dir.trim().length === 0) {
      throw new RemoteError('ssh/unavailable', 'SSH_PROFILE_UNAVAILABLE: no active profile directory', {});
    }
    return dir;
  };

  const requireCredentials = (): CredentialProviderLike => {
    const creds = deps.credentials();
    if (
      creds === undefined ||
      typeof creds.readRecord !== 'function' ||
      typeof creds.describeRecord !== 'function' ||
      typeof creds.modifyRecord !== 'function' ||
      typeof creds.deleteRecord !== 'function'
    ) {
      throw new RemoteError(
        'ssh/credential-unavailable',
        'SSH_CREDENTIAL_UNAVAILABLE: credential service is unavailable',
        {},
      );
    }
    return creds;
  };

  const readRegistryUnlocked = async (profileDir: string): Promise<RegistryReadOutcome> => {
    let paths: { dir: string; registryPath: string; auditPath: string };
    try {
      paths = await resolveSafePaths(profileDir, false);
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') {
        return { available: true, code: null, connections: [] };
      }
      return { available: false, code: 'SSH_REGISTRY_CORRUPTED', connections: [] };
    }
    let text: string;
    try {
      text = await readFile(paths.registryPath, 'utf8');
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') {
        return { available: true, code: null, connections: [] };
      }
      return { available: false, code: 'SSH_REGISTRY_UNREADABLE', connections: [] };
    }
    try {
      const doc = parseRegistryText(text);
      return { available: true, code: null, connections: doc.connections };
    } catch {
      return { available: false, code: 'SSH_REGISTRY_CORRUPTED', connections: [] };
    }
  };

  const writeRegistryAtomic = async (registryPath: string, connections: StoredSshConnection[]): Promise<void> => {
    const doc: StoredRegistryDocument = {
      version: SSH_REGISTRY_VERSION,
      connections,
    };
    const serialized = JSON.stringify(doc, null, 2) + '\n';
    const tempPath = `${registryPath}.tmp-${randomUUID()}`;
    try {
      await writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        await chmod(tempPath, 0o600);
      }
      await rename(tempPath, registryPath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw new RemoteError('ssh/unavailable', `SSH_REGISTRY_WRITE_FAILED: ${String((error as Error)?.message ?? error)}`, {});
    }
  };

  const withLockedRegistry = async <T>(
    createDir: boolean,
    fn: (paths: { dir: string; registryPath: string; auditPath: string }, current: StoredSshConnection[]) => Promise<T>,
  ): Promise<T> => {
    const profileDir = requireProfileDir();
    let paths: { dir: string; registryPath: string; auditPath: string };
    try {
      paths = await resolveSafePaths(profileDir, createDir);
    } catch (error) {
      throw new RemoteError('ssh/unavailable', String((error as Error)?.message ?? error), {});
    }
    return withFileQueue(paths.registryPath, async () => {
      const outcome = await readRegistryUnlocked(profileDir);
      if (!outcome.available) {
        throw new RemoteError(
          'ssh/unavailable',
          `${outcome.code ?? 'SSH_REGISTRY_CORRUPTED'}: SSH connection registry is corrupted or unsafe; refusing to overwrite`,
          {},
        );
      }
      return fn(paths, outcome.connections);
    });
  };

  return {
    async readRegistry(): Promise<RegistryReadOutcome> {
      const dir = deps.profileDir();
      if (typeof dir !== 'string' || dir.trim().length === 0) {
        return { available: false, code: 'SSH_PROFILE_UNAVAILABLE', connections: [] };
      }
      let queueKey = join(dir, SSH_DIRECTORY, SSH_REGISTRY_FILE);
      try {
        queueKey = join(await realpath(dir), SSH_DIRECTORY, SSH_REGISTRY_FILE);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') {
          return { available: false, code: 'SSH_REGISTRY_CORRUPTED', connections: [] };
        }
      }
      return withFileQueue(queueKey, () => readRegistryUnlocked(dir));
    },

    async getConnection(id: string): Promise<StoredSshConnection | null> {
      const validId = validateSshId(id);
      const reg = await this.readRegistry();
      if (!reg.available) {
        throw new RemoteError('ssh/unavailable', `${reg.code ?? 'SSH_REGISTRY_CORRUPTED'}: registry unavailable`, {});
      }
      return reg.connections.find((c) => c.id === validId) ?? null;
    },

    async saveConnection(draft, mode, mutateCredential): Promise<StoredSshConnection> {
      if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) {
        throw invalidDraftError('draft', 'wrong-type', 'connection draft must be an object');
      }
      const label = validateSshLabel(draft.label);
      const host = validateSshHost(draft.host);
      const port = validateSshPort(draft.port);
      const user = validateSshUser(draft.user);
      const purpose = validateSshPurpose(draft.purpose);
      const trustedPinInput = draft.trustedHostKey !== undefined ? validateHostKeyInput(draft.trustedHostKey) : null;
      const requestedId = typeof draft.id === 'string' && draft.id.trim().length > 0 ? validateSshId(draft.id) : null;
      if (draft.agentAccess !== undefined) {
        validateAgentAccess(draft.agentAccess);
      }

      return withLockedRegistry(true, async (paths, connections) => {
        const existingIndex = requestedId !== null ? connections.findIndex((c) => c.id === requestedId) : -1;
        const existing = existingIndex >= 0 ? connections[existingIndex]! : null;

        if (mode === 'create' && existing !== null) {
          throw new RemoteError('ssh/conflict', `SSH_CONNECTION_EXISTS: connection "${requestedId}" already exists`, {});
        }
        if (mode === 'update' && existing === null) {
          throw new RemoteError('ssh/not-found', `SSH_CONNECTION_NOT_FOUND: connection "${requestedId ?? ''}" not found`, {
            connectionId: requestedId ?? undefined,
          });
        }

        const isNew = existing === null;
        const existingIds = new Set(connections.map((c) => c.id));
        const id = requestedId ?? deriveSshId(label, host, existingIds);
        const credKey = String(sshCredentialKey(id));
        const nowIso = new Date(now()).toISOString();

        let nextHostKey: SshHostKeyPin | null;
        let nextVerifiedAt: string | null;
        let nextBanner: string | null;
        let nextLatency: number | null;
        let nextErrorCode: string | null;

        if (existing === null) {
          nextHostKey = trustedPinInput ? { ...trustedPinInput, trustedAt: nowIso } : null;
          nextVerifiedAt = null;
          nextBanner = null;
          nextLatency = null;
          nextErrorCode = null;
        } else {
          const endpointChanged = existing.host !== host || existing.port !== port;
          const userChanged = existing.user !== user;
          if (endpointChanged) {
            // Changing host or port MUST invalidate the old hostKey pin and verification receipt.
            nextHostKey = trustedPinInput ? { ...trustedPinInput, trustedAt: nowIso } : null;
            nextVerifiedAt = null;
            nextBanner = null;
            nextLatency = null;
            nextErrorCode = null;
          } else {
            if (
              trustedPinInput !== null &&
              existing.hostKey !== null &&
              (existing.hostKey.algorithm !== trustedPinInput.algorithm ||
                existing.hostKey.fingerprint !== trustedPinInput.fingerprint)
            ) {
              throw new RemoteError(
                'ssh/host-key-mismatch',
                'SSH_HOST_KEY_MISMATCH: stored host key fingerprint does not match',
                {
                  expectedFingerprint: existing.hostKey.fingerprint,
                  actualFingerprint: trustedPinInput.fingerprint,
                },
              );
            }
            if (userChanged) {
              nextHostKey = trustedPinInput ? { ...trustedPinInput, trustedAt: nowIso } : existing.hostKey;
              nextVerifiedAt = null;
              nextBanner = null;
              nextLatency = null;
              nextErrorCode = null;
            } else {
              nextHostKey = trustedPinInput ? { ...trustedPinInput, trustedAt: nowIso } : existing.hostKey;
              nextVerifiedAt = existing.verifiedAt;
              nextBanner = existing.lastServerBanner;
              nextLatency = existing.lastLatencyMs;
              nextErrorCode = existing.lastErrorCode;
            }
          }
        }

        const agentAccess: SshAgentAccess =
          draft.agentAccess !== undefined
            ? validateAgentAccess(draft.agentAccess)
            : existing !== null
              ? existing.agentAccess
              : 'off';

        const nextRecord: StoredSshConnection = {
          id,
          label,
          host,
          port,
          user,
          purpose,
          authMode: 'key',
          credentialKey: credKey,
          hostKey: nextHostKey,
          agentAccess,
          verifiedAt: nextVerifiedAt,
          lastServerBanner: nextBanner,
          lastLatencyMs: nextLatency,
          lastErrorCode: nextErrorCode,
        };

        if (mutateCredential !== undefined) {
          await mutateCredential(id, isNew);
        }

        const nextConnections = [...connections];
        if (existingIndex >= 0) {
          nextConnections[existingIndex] = nextRecord;
        } else {
          nextConnections.push(nextRecord);
        }
        try {
          await writeRegistryAtomic(paths.registryPath, nextConnections);
        } catch (error) {
          if (isNew && mutateCredential !== undefined) {
            await this.deleteCredential(id).catch(() => undefined);
          }
          throw error;
        }
        return nextRecord;
      });
    },

    async trustHostKey(input): Promise<StoredSshConnection> {
      const connectionId = validateSshId(input.connectionId);
      const pin = validateHostKeyInput({ algorithm: input.algorithm, fingerprint: input.fingerprint });
      return withLockedRegistry(true, async (paths, connections) => {
        const index = connections.findIndex((c) => c.id === connectionId);
        if (index < 0) {
          throw new RemoteError('ssh/not-found', `SSH_CONNECTION_NOT_FOUND: connection "${connectionId}" not found`, {
            connectionId,
          });
        }
        const current = connections[index]!;
        if (
          current.hostKey !== null &&
          (current.hostKey.algorithm !== pin.algorithm || current.hostKey.fingerprint !== pin.fingerprint) &&
          input.replaceMismatch !== true
        ) {
          throw new RemoteError(
            'ssh/host-key-mismatch',
            'SSH_HOST_KEY_MISMATCH: stored host key fingerprint does not match',
            {
              expectedFingerprint: current.hostKey.fingerprint,
              actualFingerprint: pin.fingerprint,
            },
          );
        }
        const changed =
          current.hostKey === null ||
          current.hostKey.algorithm !== pin.algorithm ||
          current.hostKey.fingerprint !== pin.fingerprint;
        const next: StoredSshConnection = {
          ...current,
          hostKey: {
            algorithm: pin.algorithm,
            fingerprint: pin.fingerprint,
            trustedAt: new Date(now()).toISOString(),
          },
          verifiedAt: changed ? null : current.verifiedAt,
          lastErrorCode: current.lastErrorCode === 'HOST_KEY_UNKNOWN' || current.lastErrorCode === 'HOST_KEY_MISMATCH'
            ? null
            : current.lastErrorCode,
        };
        const nextList = [...connections];
        nextList[index] = next;
        await writeRegistryAtomic(paths.registryPath, nextList);
        return next;
      });
    },

    async setAgentAccess(connectionId, enabled): Promise<StoredSshConnection> {
      const id = validateSshId(connectionId);
      return withLockedRegistry(true, async (paths, connections) => {
        const index = connections.findIndex((c) => c.id === id);
        if (index < 0) {
          throw new RemoteError('ssh/not-found', `SSH_CONNECTION_NOT_FOUND: connection "${id}" not found`, {
            connectionId: id,
          });
        }
        const next: StoredSshConnection = {
          ...connections[index]!,
          agentAccess: enabled === true ? 'on' : 'off',
        };
        const nextList = [...connections];
        nextList[index] = next;
        await writeRegistryAtomic(paths.registryPath, nextList);
        return next;
      });
    },

    async deleteConnection(connectionId, removeCredential): Promise<boolean> {
      const id = validateSshId(connectionId);
      return withLockedRegistry(true, async (paths, connections) => {
        const index = connections.findIndex((c) => c.id === id);
        if (index < 0) {
          throw new RemoteError('ssh/not-found', `SSH_CONNECTION_NOT_FOUND: connection "${id}" not found`, {
            connectionId: id,
          });
        }
        const nextList = connections.filter((c) => c.id !== id);
        await writeRegistryAtomic(paths.registryPath, nextList);
        try {
          await removeCredential(id);
        } catch (error) {
          await writeRegistryAtomic(paths.registryPath, connections).catch(() => undefined);
          throw error;
        }
        return true;
      });
    },

    async recordTestOutcome(connectionId, outcome): Promise<void> {
      if (!SSH_ID_PATTERN.test(connectionId)) return;
      await withLockedRegistry(true, async (paths, connections) => {
        const index = connections.findIndex((c) => c.id === connectionId);
        if (index < 0) return;
        const current = connections[index]!;
        if (
          (outcome.host !== undefined && outcome.host !== current.host) ||
          (outcome.port !== undefined && outcome.port !== current.port) ||
          (outcome.user !== undefined && outcome.user !== current.user)
        ) {
          return;
        }
        const next: StoredSshConnection = {
          ...current,
          verifiedAt: outcome.ok ? outcome.verifiedAt ?? new Date(now()).toISOString() : current.verifiedAt,
          lastServerBanner: outcome.serverBanner !== undefined ? outcome.serverBanner : current.lastServerBanner,
          lastLatencyMs: outcome.latencyMs !== undefined ? outcome.latencyMs : current.lastLatencyMs,
          lastErrorCode: outcome.ok ? null : outcome.code,
        };
        const nextList = [...connections];
        nextList[index] = next;
        await writeRegistryAtomic(paths.registryPath, nextList);
      });
    },

    async describeCredential(id: string): Promise<boolean> {
      const creds = deps.credentials();
      if (creds === undefined || typeof creds.describeRecord !== 'function') return false;
      try {
        const info = await creds.describeRecord(sshCredentialKey(id));
        return info.configured === true && (info.kind === undefined || info.kind === 'grant');
      } catch {
        return false;
      }
    },

    async readCredential(id: string): Promise<SshGrantPayload | null> {
      const creds = requireCredentials();
      const record = await creds.readRecord(sshCredentialKey(id));
      if (record === undefined || record.kind !== 'grant') return null;
      if (!isPlainRecord(record.payload)) return null;
      const payload = record.payload;
      if (payload.version !== 1 || typeof payload.privateKeyPem !== 'string' || payload.privateKeyPem.length === 0) {
        return null;
      }
      return {
        version: 1,
        privateKeyPem: payload.privateKeyPem,
        ...(typeof payload.passphrase === 'string' && payload.passphrase.length > 0
          ? { passphrase: payload.passphrase }
          : {}),
        ...(typeof payload.publicKey === 'string' && payload.publicKey.length > 0
          ? { publicKey: payload.publicKey }
          : {}),
        updatedAt: typeof payload.updatedAt === 'string' ? payload.updatedAt : new Date(now()).toISOString(),
      };
    },

    async writeCredential(id, data, options): Promise<void> {
      const creds = requireCredentials();
      const key = sshCredentialKey(id);
      const nextPayload: SshGrantPayload = {
        version: 1,
        privateKeyPem: data.privateKeyPem,
        ...(typeof data.passphrase === 'string' && data.passphrase.length > 0 ? { passphrase: data.passphrase } : {}),
        ...(typeof data.publicKey === 'string' && data.publicKey.length > 0 ? { publicKey: data.publicKey } : {}),
        updatedAt: new Date(now()).toISOString(),
      };
      const grant: GrantRecord = { kind: 'grant', payload: nextPayload };
      await creds.modifyRecord(key, async (current) => {
        if (options?.createOnly === true && current !== undefined) {
          throw new RemoteError(
            'ssh/conflict',
            `SSH_CREDENTIAL_EXISTS: connection "${id}" already has a stored private key; refuse overwrite`,
            {},
          );
        }
        return grant;
      });
    },

    async updatePassphrase(id, options): Promise<void> {
      const creds = requireCredentials();
      const key = sshCredentialKey(id);
      await creds.modifyRecord(key, async (current) => {
        if (current === undefined || current.kind !== 'grant' || !isPlainRecord(current.payload)) {
          throw invalidDraftError('privateKey', 'required', 'cannot update passphrase before a private key is stored');
        }
        const base = current.payload;
        if (typeof base.privateKeyPem !== 'string' || base.privateKeyPem.length === 0) {
          throw invalidDraftError('privateKey', 'required', 'cannot update passphrase before a private key is stored');
        }
        const nextPayload: SshGrantPayload = {
          version: 1,
          privateKeyPem: base.privateKeyPem,
          ...(typeof base.publicKey === 'string' && base.publicKey.length > 0 ? { publicKey: base.publicKey } : {}),
          ...(!options.clearPassphrase && typeof options.passphrase === 'string' && options.passphrase.length > 0
            ? { passphrase: options.passphrase }
            : {}),
          updatedAt: new Date(now()).toISOString(),
        };
        return { kind: 'grant', payload: nextPayload };
      });
    },

    async deleteCredential(id: string): Promise<void> {
      const creds = requireCredentials();
      await creds.deleteRecord(sshCredentialKey(id));
    },

    requireCredentials,

    async appendAudit(entry: SshAuditEntry): Promise<void> {
      const dir = deps.profileDir();
      if (typeof dir !== 'string' || dir.trim().length === 0) return;
      let paths: { dir: string; registryPath: string; auditPath: string };
      try {
        paths = await resolveSafePaths(dir, true);
      } catch (error) {
        throw new RemoteError('ssh/unavailable', String((error as Error)?.message ?? error), {});
      }
      const actor: SshAuditActor = entry.actor === 'agent' ? 'agent' : 'user';
      const sessionId =
        typeof entry.sessionId === 'string' && entry.sessionId.trim().length > 0 ? entry.sessionId.trim() : null;
      const callId = typeof entry.callId === 'string' && entry.callId.trim().length > 0 ? entry.callId.trim() : null;
      const line =
        JSON.stringify({
          at: entry.at,
          connectionId: entry.connectionId,
          action: entry.action,
          actor,
          sessionId,
          callId,
          commandSummary: redactSshSecrets(entry.commandSummary),
          ok: entry.ok,
          code: entry.code,
          exitCode: entry.exitCode,
          durationMs: entry.durationMs,
        }) + '\n';
      await withFileQueue(paths.auditPath, async () => {
        await appendFile(paths.auditPath, line, { encoding: 'utf8', mode: 0o600 });
        if (process.platform !== 'win32') {
          await chmod(paths.auditPath, 0o600).catch(() => undefined);
        }
      });
    },
  };
}

export function toConnectionSummary(
  conn: StoredSshConnection,
  credentialConfigured: boolean,
): SshConnectionSummary {
  return {
    id: conn.id,
    label: conn.label,
    host: conn.host,
    port: conn.port,
    user: conn.user,
    purpose: conn.purpose,
    authMode: conn.authMode,
    credentialKey: conn.credentialKey,
    credentialConfigured,
    hostKey: conn.hostKey,
    agentAccess: conn.agentAccess,
    verifiedAt: conn.verifiedAt,
    lastServerBanner: conn.lastServerBanner,
    lastLatencyMs: conn.lastLatencyMs,
    lastErrorCode: conn.lastErrorCode,
  };
}
