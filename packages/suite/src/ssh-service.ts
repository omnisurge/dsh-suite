import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import {
  createSshStore,
  invalidDraftError,
  redactSshSecrets,
  toConnectionSummary,
  validateAgentAccess,
  validateHostKeyInput,
  validateSshHost,
  validateSshId,
  validateSshLabel,
  validateSshPort,
  validateSshPurpose,
  validateSshUser,
} from './ssh-store.js';
import type { CredentialProviderLike, SshGrantPayload, SshStore } from './ssh-store.js';
import {
  createSshTransport,
  DEFAULT_SSH_MAX_OUTPUT_BYTES,
  formatKnownHostTarget,
  pickPreferredHostKey,
} from './ssh-transport.js';
import type { SshTransport } from './ssh-transport.js';
import type {
  SshAgentExpectedState,
  SshAuditActor,
  SshConnectionDraft,
  SshConnectionsCatalog,
  SshDeleteResult,
  SshExecutionOptions,
  SshKeygenResult,
  SshPublicKeyResult,
  SshRunResult,
  SshSaveMode,
  SshSaveResult,
  SshTestInput,
  SshTestResult,
  SshTrustHostKeyInput,
  SshWriteOperationOptions,
} from './ssh-types.js';

export const MAX_KEY_FILE_BYTES = 256 * 1024;
const MAX_COMMAND_BYTES = 32 * 1024;

export interface SshServiceDeps {
  profileDir: () => string | null;
  credentials: () => CredentialProviderLike | undefined;
  transport?: SshTransport;
  now?: () => number;
  homeDir?: () => string;
}

export interface SshService {
  listConnections(): Promise<SshConnectionsCatalog>;
  saveConnection(
    draft: SshConnectionDraft,
    mode?: SshSaveMode,
    options?: SshWriteOperationOptions,
  ): Promise<SshSaveResult>;
  testConnection(input: SshTestInput, signal?: AbortSignal): Promise<SshTestResult>;
  trustHostKey(input: SshTrustHostKeyInput, options?: SshWriteOperationOptions): Promise<SshSaveResult>;
  setAgentAccess(
    connectionId: string,
    enabled: boolean,
    options?: SshWriteOperationOptions,
  ): Promise<SshSaveResult>;
  deleteConnection(connectionId: string, options?: SshWriteOperationOptions): Promise<SshDeleteResult>;
  keygenConnection(connectionId: string, signalOrOptions?: AbortSignal | SshExecutionOptions): Promise<SshKeygenResult>;
  readPublicKey(connectionId: string, signal?: AbortSignal): Promise<SshPublicKeyResult>;
  runCommand(
    input: { connectionId: string; command: string; timeoutMs?: number },
    signalOrOptions?: AbortSignal | SshExecutionOptions,
  ): Promise<SshRunResult>;
}

function expandHomePath(rawPath: string, homeDir: () => string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homeDir(), trimmed.slice(2));
  }
  return trimmed;
}

type AgentKeyFileErrorCode =
  | 'SSH_KEY_PATH_OUTSIDE_SSH_DIR'
  | 'SSH_KEY_FILE_UNREADABLE'
  | 'SSH_KEY_FILE_TOO_LARGE'
  | 'SSH_KEY_FILE_INVALID';

const AGENT_KEY_ERROR_MESSAGES: Record<AgentKeyFileErrorCode, string> = {
  SSH_KEY_PATH_OUTSIDE_SSH_DIR: 'SSH_KEY_PATH_OUTSIDE_SSH_DIR: key file must be a regular file inside ~/.ssh',
  SSH_KEY_FILE_UNREADABLE: 'SSH_KEY_FILE_UNREADABLE: key file could not be read',
  SSH_KEY_FILE_TOO_LARGE: 'SSH_KEY_FILE_TOO_LARGE: key file exceeds maximum size',
  SSH_KEY_FILE_INVALID: 'SSH_KEY_FILE_INVALID: key file is not a valid unencrypted private key',
};

function agentKeyFileError(code: AgentKeyFileErrorCode, reason: string): RemoteError<'ssh/invalid-draft'> {
  return new RemoteError('ssh/invalid-draft', AGENT_KEY_ERROR_MESSAGES[code], { field: 'keyFilePath', reason });
}

function isInsideDirectory(dirPath: string, targetPath: string): boolean {
  const rel = relative(dirPath, targetPath);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

async function readKeyFilePem(
  rawPath: string,
  homeDir: () => string,
  restrictToSshDir = false,
): Promise<string> {
  const expanded = expandHomePath(rawPath, homeDir);
  if (!isAbsolute(expanded)) {
    if (restrictToSshDir) throw agentKeyFileError('SSH_KEY_PATH_OUTSIDE_SSH_DIR', 'invalid-value');
    throw invalidDraftError('keyFilePath', 'invalid-value', 'key file path must be absolute or start with "~/"');
  }

  let openPath = expanded;
  if (restrictToSshDir) {
    const sshDir = resolve(join(homeDir(), '.ssh'));
    const resolvedExpanded = resolve(expanded);
    if (!isInsideDirectory(sshDir, resolvedExpanded)) {
      throw agentKeyFileError('SSH_KEY_PATH_OUTSIDE_SSH_DIR', 'invalid-value');
    }
    let realSshDir: string;
    try {
      const sshDirStat = await lstat(sshDir);
      if (sshDirStat.isSymbolicLink() || !sshDirStat.isDirectory()) {
        throw agentKeyFileError('SSH_KEY_PATH_OUTSIDE_SSH_DIR', 'invalid-value');
      }
      realSshDir = await realpath(sshDir);
    } catch (error) {
      if (error instanceof RemoteError) throw error;
      throw agentKeyFileError('SSH_KEY_FILE_UNREADABLE', 'invalid-value');
    }

    let linkStat;
    try {
      linkStat = await lstat(resolvedExpanded);
    } catch {
      throw agentKeyFileError('SSH_KEY_FILE_UNREADABLE', 'invalid-value');
    }
    if (linkStat.isSymbolicLink()) {
      throw agentKeyFileError('SSH_KEY_PATH_OUTSIDE_SSH_DIR', 'invalid-value');
    }
    if (!linkStat.isFile()) {
      throw agentKeyFileError('SSH_KEY_FILE_UNREADABLE', 'invalid-value');
    }

    let realTarget: string;
    try {
      realTarget = await realpath(resolvedExpanded);
    } catch {
      throw agentKeyFileError('SSH_KEY_FILE_UNREADABLE', 'invalid-value');
    }
    if (!isInsideDirectory(realSshDir, realTarget)) {
      throw agentKeyFileError('SSH_KEY_PATH_OUTSIDE_SSH_DIR', 'invalid-value');
    }
    openPath = realTarget;

    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    let fh;
    try {
      fh = await open(openPath, constants.O_RDONLY | noFollow);
    } catch {
      throw agentKeyFileError('SSH_KEY_FILE_UNREADABLE', 'invalid-value');
    }
    try {
      const fdStat = await fh.stat();
      if (!fdStat.isFile()) {
        throw agentKeyFileError('SSH_KEY_FILE_UNREADABLE', 'invalid-value');
      }
      if (process.platform !== 'win32' && (fdStat.ino !== linkStat.ino || fdStat.dev !== linkStat.dev)) {
        throw agentKeyFileError('SSH_KEY_FILE_UNREADABLE', 'invalid-value');
      }
      if (fdStat.size === 0) {
        throw agentKeyFileError('SSH_KEY_FILE_INVALID', 'required');
      }
      if (fdStat.size < 0 || fdStat.size > MAX_KEY_FILE_BYTES) {
        throw agentKeyFileError('SSH_KEY_FILE_TOO_LARGE', 'out-of-range');
      }
      const buf = await fh.readFile();
      if (buf.byteLength === 0) {
        throw agentKeyFileError('SSH_KEY_FILE_INVALID', 'required');
      }
      if (buf.byteLength > MAX_KEY_FILE_BYTES) {
        throw agentKeyFileError('SSH_KEY_FILE_TOO_LARGE', 'out-of-range');
      }
      const pem = buf.toString('utf8');
      if (pem.trim().length === 0) {
        throw agentKeyFileError('SSH_KEY_FILE_INVALID', 'required');
      }
      return pem;
    } finally {
      await fh.close().catch(() => undefined);
    }
  }

  let info;
  try {
    info = await lstat(expanded);
  } catch (error) {
    throw invalidDraftError(
      'keyFilePath',
      'invalid-value',
      `unable to read key file: ${String((error as Error)?.message ?? error)}`,
    );
  }
  if (!info.isFile()) {
    throw invalidDraftError('keyFilePath', 'invalid-value', 'key file path must refer to a regular file');
  }
  if (info.size <= 0 || info.size > MAX_KEY_FILE_BYTES) {
    throw invalidDraftError(
      'keyFilePath',
      'out-of-range',
      `key file size must be between 1 and ${String(MAX_KEY_FILE_BYTES)} bytes`,
    );
  }
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const fh = await open(expanded, constants.O_RDONLY | noFollow);
  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      throw invalidDraftError('keyFilePath', 'invalid-value', 'key file path must refer to a regular file');
    }
    if (process.platform !== 'win32' && (fdStat.ino !== info.ino || fdStat.dev !== info.dev)) {
      throw invalidDraftError('keyFilePath', 'invalid-value', 'key file changed during read');
    }
    if (fdStat.size <= 0 || fdStat.size > MAX_KEY_FILE_BYTES) {
      throw invalidDraftError(
        'keyFilePath',
        'out-of-range',
        `key file size must be between 1 and ${String(MAX_KEY_FILE_BYTES)} bytes`,
      );
    }
    const pem = (await fh.readFile()).toString('utf8');
    if (pem.trim().length === 0) {
      throw invalidDraftError('keyFilePath', 'required', 'key file is empty');
    }
    return pem;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

function summarizeCommand(command: string): string {
  const compact = command.replace(/\s+/g, ' ').trim();
  return compact.length <= 120 ? compact : compact.slice(0, 117) + '...';
}

function normalizePemText(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  return normalized.length === 0 ? '' : `${normalized}\n`;
}

export function createSshService(deps: SshServiceDeps): SshService {
  const now = deps.now ?? (() => Date.now());
  const homeDir = deps.homeDir ?? homedir;
  const transport = deps.transport ?? createSshTransport({ now });
  const store: SshStore = createSshStore({
    profileDir: deps.profileDir,
    credentials: deps.credentials,
    now,
  });

  const safeAppendAudit = async (entry: Parameters<SshStore['appendAudit']>[0]): Promise<void> => {
    try {
      await store.appendAudit(entry);
    } catch {
      // Audit failures must not crash read/error classification paths after state handling.
    }
  };

  // Serialize mutating operations per connectionId to eliminate TOCTOU races between keygen/save/delete/trust/access.
  // None of the locked methods call another locked method (no reentrancy).
  const connectionLocks = new Map<string, Promise<void>>();
  const withConnectionLock = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const prior = connectionLocks.get(id) ?? Promise.resolve();
    const run = prior.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    connectionLocks.set(id, tail);
    void tail.then(() => {
      if (connectionLocks.get(id) === tail) connectionLocks.delete(id);
    });
    return run;
  };

  const auditMeta = (options?: { audit?: SshExecutionOptions['audit'] }): {
    actor: SshAuditActor;
    sessionId: string | null;
    callId: string | null;
  } => ({
    actor: options?.audit?.actor === 'agent' ? 'agent' : 'user',
    sessionId:
      typeof options?.audit?.sessionId === 'string' && options.audit.sessionId.trim().length > 0
        ? options.audit.sessionId.trim()
        : null,
    callId:
      typeof options?.audit?.callId === 'string' && options.audit.callId.trim().length > 0
        ? options.audit.callId.trim()
        : null,
  });

  const isAbortSignal = (value: unknown): value is AbortSignal =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { aborted?: unknown }).aborted === 'boolean' &&
    typeof (value as { addEventListener?: unknown }).addEventListener === 'function' &&
    !('audit' in value) &&
    !('signal' in value);

  const resolveExecutionOptions = (
    signalOrOptions?: AbortSignal | SshExecutionOptions,
  ): {
    signal: AbortSignal | undefined;
    audit: { actor: SshAuditActor; sessionId: string | null; callId: string | null };
  } => {
    if (signalOrOptions === undefined) {
      return { signal: undefined, audit: auditMeta(undefined) };
    }
    if (isAbortSignal(signalOrOptions)) {
      return { signal: signalOrOptions, audit: auditMeta(undefined) };
    }
    return {
      signal: signalOrOptions.signal,
      audit: auditMeta(signalOrOptions),
    };
  };

  const verifyExpectedState = async (
    id: string,
    expected: SshAgentExpectedState | undefined,
  ): Promise<void> => {
    if (expected === undefined) return;
    const live = await store.getConnection(id);
    const conflictError = () =>
      new RemoteError(
        'ssh/conflict',
        'SSH_APPROVAL_STALE: connection state changed while awaiting approval',
        { connectionId: id },
      );
    if (expected.exists === false) {
      if (live !== null) throw conflictError();
      if (expected.credentialConfigured !== undefined) {
        const credConfigured = await store.describeCredential(id);
        if (credConfigured !== expected.credentialConfigured) throw conflictError();
      }
      return;
    }
    if (live === null) throw conflictError();
    if (expected.host !== undefined && live.host !== expected.host) throw conflictError();
    if (expected.port !== undefined && live.port !== expected.port) throw conflictError();
    if (expected.user !== undefined && live.user !== expected.user) throw conflictError();
    if (expected.hostKey !== undefined) {
      if (expected.hostKey === null) {
        if (live.hostKey !== null) throw conflictError();
      } else {
        if (
          live.hostKey === null ||
          live.hostKey.algorithm !== expected.hostKey.algorithm ||
          live.hostKey.fingerprint !== expected.hostKey.fingerprint
        ) {
          throw conflictError();
        }
      }
    }
    if (expected.credentialConfigured !== undefined) {
      const credConfigured = await store.describeCredential(id);
      if (credConfigured !== expected.credentialConfigured) throw conflictError();
    }
  };

  const probeAndVerifyHostKey = async (
    host: string,
    port: number,
    pin: { algorithm: string; fingerprint: string },
    signal?: AbortSignal,
  ): Promise<void> => {
    const probe = await transport.probeHostKey(host, port, signal);
    if (!probe.ok) {
      throw new RemoteError('ssh/unavailable', 'SSH_HOST_KEY_PROBE_FAILED: failed to probe server host key', {});
    }
    const matched = probe.keys.find(
      (key) => key.algorithm === pin.algorithm && key.fingerprint === pin.fingerprint,
    );
    if (matched === undefined) {
      const actualFp = pickPreferredHostKey(probe.keys)?.fingerprint ?? probe.keys[0]?.fingerprint;
      throw new RemoteError(
        'ssh/host-key-mismatch',
        'SSH_HOST_KEY_CHANGED: server host key does not match approved fingerprint',
        {
          expectedFingerprint: pin.fingerprint,
          ...(actualFp !== undefined ? { actualFingerprint: actualFp } : {}),
        },
      );
    }
  };

  return {
    async listConnections(): Promise<SshConnectionsCatalog> {
      const reg = await store.readRegistry();
      if (!reg.available) {
        return { available: false, code: reg.code, connections: [] };
      }
      const summaries = await Promise.all(
        reg.connections.map(async (conn) => toConnectionSummary(conn, await store.describeCredential(conn.id))),
      );
      return { available: true, code: null, connections: summaries };
    },

    async saveConnection(draft, mode, options): Promise<SshSaveResult> {
      if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) {
        throw invalidDraftError('draft', 'wrong-type', 'connection draft must be an object');
      }
      const requestedId =
        typeof draft.id === 'string' && draft.id.trim().length > 0 ? validateSshId(draft.id) : null;
      if (options?.expectedState !== undefined && requestedId === null) {
        throw invalidDraftError('id', 'required', 'connection id is required when expectedState is specified');
      }
      const restrictKeyFile = options?.restrictKeyFileToSshDir === true;

      const runSave = async (): Promise<SshSaveResult> => {
        if (requestedId !== null) {
          await verifyExpectedState(requestedId, options?.expectedState);
        }

        const source =
          draft.privateKeySource !== undefined
            ? draft.privateKeySource
            : typeof draft.privateKey === 'string' && draft.privateKey.trim().length > 0
              ? 'paste'
              : typeof draft.keyFilePath === 'string' && draft.keyFilePath.trim().length > 0
                ? 'file'
                : 'keep';

        if (source !== 'keep' && source !== 'paste' && source !== 'file') {
          throw invalidDraftError('privateKeySource', 'invalid-value', 'privateKeySource must be keep, paste, or file');
        }

        const passphrase =
          typeof draft.passphrase === 'string' && draft.passphrase.length > 0 ? draft.passphrase : undefined;
        const clearPassphrase = draft.clearPassphrase === true;

        let preparedPem: string | null = null;
        let preparedPublicKey: string | undefined;
        let preparedFingerprint: string | undefined;

        if (source === 'paste') {
          if (typeof draft.privateKey !== 'string' || draft.privateKey.trim().length === 0) {
            throw invalidDraftError('privateKey', 'required', 'private key text is required');
          }
          if (Buffer.byteLength(draft.privateKey, 'utf8') > MAX_KEY_FILE_BYTES) {
            throw invalidDraftError('privateKey', 'out-of-range', 'private key exceeds maximum size');
          }
          preparedPem = normalizePemText(draft.privateKey);
        } else if (source === 'file') {
          if (typeof draft.keyFilePath !== 'string' || draft.keyFilePath.trim().length === 0) {
            if (restrictKeyFile) throw agentKeyFileError('SSH_KEY_FILE_INVALID', 'required');
            throw invalidDraftError('keyFilePath', 'required', 'key file path is required');
          }
          preparedPem = normalizePemText(await readKeyFilePem(draft.keyFilePath, homeDir, restrictKeyFile));
        }

        if (preparedPem !== null) {
          if (!preparedPem.includes('PRIVATE KEY')) {
            if (restrictKeyFile) throw agentKeyFileError('SSH_KEY_FILE_INVALID', 'pattern');
            throw invalidDraftError('privateKey', 'pattern', 'private key must be in PEM/OpenSSH private key format');
          }
          try {
            const extracted = await transport.extractPublicKeyAndFingerprint(
              preparedPem,
              passphrase,
              options?.signal,
            );
            preparedPublicKey = extracted.publicKey;
            preparedFingerprint = extracted.fingerprint;
          } catch (error) {
            if (restrictKeyFile) {
              throw agentKeyFileError('SSH_KEY_FILE_INVALID', 'invalid-value');
            }
            const msg = redactSshSecrets(String((error as Error)?.message ?? error), [preparedPem, passphrase]);
            throw invalidDraftError('privateKey', 'invalid-value', msg || 'invalid private key or passphrase');
          }
        }

        if (options?.verifyHostKeyBeforeSave === true && mode === 'create' && draft.trustedHostKey !== undefined) {
          validateSshLabel(draft.label);
          const validHost = validateSshHost(draft.host);
          const validPort = validateSshPort(draft.port);
          validateSshUser(draft.user);
          validateSshPurpose(draft.purpose);
          const validPin = validateHostKeyInput(draft.trustedHostKey);
          if (requestedId !== null && (await store.getConnection(requestedId)) !== null) {
            throw new RemoteError('ssh/conflict', `SSH_CONNECTION_EXISTS: connection "${requestedId}" already exists`, {
              connectionId: requestedId,
            });
          }
          await probeAndVerifyHostKey(validHost, validPort, validPin, options.signal);
        }

        const needsCredentialService = preparedPem !== null || passphrase !== undefined || clearPassphrase;
        if (needsCredentialService) {
          store.requireCredentials();
        }

        const backupState: {
          mutated: boolean;
          entry: { id: string; existed: boolean; payload: SshGrantPayload | null } | null;
        } = { mutated: false, entry: null };
        let saved;
        try {
          saved = await store.saveConnection(
            draft,
            mode,
            needsCredentialService
              ? async (id, isNew) => {
                  if (!isNew && backupState.entry === null) {
                    const prev = await store.readCredential(id);
                    backupState.entry = { id, existed: prev !== null, payload: prev };
                  }
                  if (preparedPem !== null) {
                    backupState.mutated = true;
                    await store.writeCredential(id, {
                      privateKeyPem: preparedPem,
                      passphrase,
                      publicKey: preparedPublicKey,
                    });
                    return;
                  }
                  if (clearPassphrase || passphrase !== undefined) {
                    const current = await store.readCredential(id);
                    if (current === null) {
                      throw invalidDraftError(
                        'privateKey',
                        'required',
                        'cannot update passphrase when no private key is stored',
                      );
                    }
                    if (!clearPassphrase && passphrase !== undefined) {
                      try {
                        await transport.extractPublicKeyAndFingerprint(current.privateKeyPem, passphrase);
                      } catch (error) {
                        const msg = redactSshSecrets(String((error as Error)?.message ?? error), [
                          current.privateKeyPem,
                          passphrase,
                        ]);
                        throw invalidDraftError('passphrase', 'invalid-value', msg || 'passphrase could not unlock key');
                      }
                    }
                    backupState.mutated = true;
                    await store.updatePassphrase(id, { passphrase, clearPassphrase });
                  }
                }
              : undefined,
          );
        } catch (error) {
          const backup = backupState.entry;
          if (backupState.mutated && backup !== null) {
            if (backup.existed && backup.payload !== null) {
              await store
                .writeCredential(backup.id, {
                  privateKeyPem: backup.payload.privateKeyPem,
                  passphrase: backup.payload.passphrase,
                  publicKey: backup.payload.publicKey,
                })
                .catch(() => undefined);
            } else {
              await store.deleteCredential(backup.id).catch(() => undefined);
            }
          }
          throw error;
        }

        const audit = auditMeta(options);
        await safeAppendAudit({
          at: new Date(now()).toISOString(),
          connectionId: saved.id,
          action: 'save',
          actor: audit.actor,
          sessionId: audit.sessionId,
          callId: audit.callId,
          commandSummary: `save:${saved.user}@${saved.host}:${String(saved.port)}`,
          ok: true,
          code: null,
          exitCode: null,
          durationMs: 0,
        });

        return {
          connection: toConnectionSummary(saved, await store.describeCredential(saved.id)),
          ...(preparedFingerprint !== undefined ? { publicKeyFingerprint: preparedFingerprint } : {}),
        };
      };

      return requestedId !== null ? withConnectionLock(requestedId, runSave) : runSave();
    },

    async testConnection(input, signal): Promise<SshTestResult> {
      const startedAt = now();
      if (input === null || typeof input !== 'object') {
        throw invalidDraftError('input', 'wrong-type', 'test input must be an object');
      }

      const hasConnectionId = typeof input.connectionId === 'string' && input.connectionId.trim().length > 0;
      const connectionId = hasConnectionId ? validateSshId(input.connectionId) : null;
      const stored = connectionId !== null ? await store.getConnection(connectionId) : null;

      if (connectionId !== null && input.draft === undefined && stored === null) {
        return {
          ok: false,
          code: 'CONNECTION_UNKNOWN',
          connectionId,
          host: '',
          port: 22,
          user: '',
          authMode: 'key',
          hostKey: null,
          latencyMs: null,
          whoami: null,
          serverBanner: null,
          diagnostic: `connection "${connectionId}" not found`,
        };
      }

      let host: string;
      let port: number;
      let user: string;
      let expectedPin: { algorithm: string; fingerprint: string } | null = null;
      let privateKeyPem: string | undefined;
      let passphrase: string | undefined;
      let canPersistOutcome = false;

      if (input.draft !== undefined) {
        host = validateSshHost(input.draft.host);
        port = validateSshPort(input.draft.port);
        user = validateSshUser(input.draft.user);
        if (input.draft.agentAccess !== undefined) validateAgentAccess(input.draft.agentAccess);

        const source =
          input.draft.privateKeySource !== undefined
            ? input.draft.privateKeySource
            : typeof input.draft.privateKey === 'string' && input.draft.privateKey.trim().length > 0
              ? 'paste'
              : typeof input.draft.keyFilePath === 'string' && input.draft.keyFilePath.trim().length > 0
                ? 'file'
                : 'keep';

        if (source === 'paste') {
          if (typeof input.draft.privateKey === 'string' && input.draft.privateKey.trim().length > 0) {
            privateKeyPem = normalizePemText(input.draft.privateKey);
          }
          passphrase =
            typeof input.draft.passphrase === 'string' && input.draft.passphrase.length > 0
              ? input.draft.passphrase
              : undefined;
        } else if (source === 'file') {
          if (typeof input.draft.keyFilePath !== 'string' || input.draft.keyFilePath.trim().length === 0) {
            return {
              ok: false,
              code: 'CREDENTIAL_MISSING',
              connectionId,
              host,
              port,
              user,
              authMode: 'key',
              hostKey: null,
              latencyMs: null,
              whoami: null,
              serverBanner: null,
              diagnostic: 'key file path is required',
            };
          }
          try {
            privateKeyPem = normalizePemText(await readKeyFilePem(input.draft.keyFilePath, homeDir));
          } catch (error) {
            return {
              ok: false,
              code: 'UNCONFIGURED',
              connectionId,
              host,
              port,
              user,
              authMode: 'key',
              hostKey: null,
              latencyMs: null,
              whoami: null,
              serverBanner: null,
              diagnostic: redactSshSecrets(String((error as Error)?.message ?? error)),
            };
          }
          passphrase =
            typeof input.draft.passphrase === 'string' && input.draft.passphrase.length > 0
              ? input.draft.passphrase
              : undefined;
        } else if (stored !== null) {
          const cred = await store.readCredential(stored.id);
          if (cred !== null) {
            privateKeyPem = cred.privateKeyPem;
            passphrase =
              input.draft.clearPassphrase === true
                ? undefined
                : typeof input.draft.passphrase === 'string' && input.draft.passphrase.length > 0
                  ? input.draft.passphrase
                  : cred.passphrase;
          }
        }

        if (input.draft.trustedHostKey !== undefined) {
          expectedPin = validateHostKeyInput(input.draft.trustedHostKey);
        } else if (stored !== null && stored.host === host && stored.port === port && stored.hostKey !== null) {
          expectedPin = { algorithm: stored.hostKey.algorithm, fingerprint: stored.hostKey.fingerprint };
          const overridesPassphrase =
            input.draft.clearPassphrase === true ||
            (typeof input.draft.passphrase === 'string' && input.draft.passphrase.length > 0);
          canPersistOutcome = stored.user === user && source === 'keep' && !overridesPassphrase;
        }
      } else if (stored !== null) {
        host = stored.host;
        port = stored.port;
        user = stored.user;
        expectedPin = stored.hostKey
          ? { algorithm: stored.hostKey.algorithm, fingerprint: stored.hostKey.fingerprint }
          : null;
        const cred = await store.readCredential(stored.id);
        if (cred !== null) {
          privateKeyPem = cred.privateKeyPem;
          passphrase = cred.passphrase;
        }
        canPersistOutcome = expectedPin !== null;
      } else {
        throw invalidDraftError('input', 'required', 'connectionId or draft is required');
      }

      if (privateKeyPem === undefined || privateKeyPem.trim().length === 0) {
        if (canPersistOutcome && stored !== null) {
          await store.recordTestOutcome(stored.id, {
            ok: false,
            code: 'CREDENTIAL_MISSING',
            host,
            port,
            user,
          });
        }
        return {
          ok: false,
          code: 'CREDENTIAL_MISSING',
          connectionId,
          host,
          port,
          user,
          authMode: 'key',
          hostKey: null,
          latencyMs: null,
          whoami: null,
          serverBanner: null,
          diagnostic: 'no private key configured for this connection',
        };
      }

      // Probe the server host key BEFORE sending any authentication material (ADR-120 D4).
      const probe = await transport.probeHostKey(host, port, signal);
      if (!probe.ok) {
        const latencyMs = Math.max(0, now() - startedAt);
        if (canPersistOutcome && stored !== null) {
          await store.recordTestOutcome(stored.id, {
            ok: false,
            code: probe.code,
            serverBanner: probe.banner,
            latencyMs,
            host,
            port,
            user,
          });
        }
        return {
          ok: false,
          code: probe.code,
          connectionId,
          host,
          port,
          user,
          authMode: 'key',
          hostKey: null,
          latencyMs,
          whoami: null,
          serverBanner: probe.banner,
          diagnostic: probe.diagnostic,
        };
      }

      const preferred = pickPreferredHostKey(probe.keys);
      if (preferred === null) {
        return {
          ok: false,
          code: 'TCP_TIMEOUT',
          connectionId,
          host,
          port,
          user,
          authMode: 'key',
          hostKey: null,
          latencyMs: Math.max(0, now() - startedAt),
          whoami: null,
          serverBanner: probe.banner,
          diagnostic: 'no SSH host keys returned by server',
        };
      }

      if (expectedPin === null) {
        const latencyMs = Math.max(0, now() - startedAt);
        if (stored !== null && stored.host === host && stored.port === port) {
          await store.recordTestOutcome(stored.id, {
            ok: false,
            code: 'HOST_KEY_UNKNOWN',
            serverBanner: probe.banner,
            latencyMs,
            host,
            port,
            user,
          });
        }
        return {
          ok: false,
          code: 'HOST_KEY_UNKNOWN',
          connectionId,
          host,
          port,
          user,
          authMode: 'key',
          hostKey: {
            algorithm: preferred.algorithm,
            fingerprint: preferred.fingerprint,
            publicKey: preferred.publicKey,
          },
          latencyMs,
          whoami: null,
          serverBanner: probe.banner,
          diagnostic: null,
        };
      }

      const matched = probe.keys.find(
        (key) => key.algorithm === expectedPin.algorithm && key.fingerprint === expectedPin.fingerprint,
      );
      if (matched === undefined) {
        const sameAlg = probe.keys.find((key) => key.algorithm === expectedPin.algorithm) ?? preferred;
        const latencyMs = Math.max(0, now() - startedAt);
        if (stored !== null && stored.host === host && stored.port === port) {
          await store.recordTestOutcome(stored.id, {
            ok: false,
            code: 'HOST_KEY_MISMATCH',
            serverBanner: probe.banner,
            latencyMs,
            host,
            port,
            user,
          });
        }
        return {
          ok: false,
          code: 'HOST_KEY_MISMATCH',
          connectionId,
          host,
          port,
          user,
          authMode: 'key',
          hostKey: {
            algorithm: sameAlg.algorithm,
            fingerprint: sameAlg.fingerprint,
            publicKey: sameAlg.publicKey,
          },
          expectedFingerprint: expectedPin.fingerprint,
          latencyMs,
          whoami: null,
          serverBanner: probe.banner,
          diagnostic: 'server host key fingerprint does not match the pinned fingerprint',
        };
      }

      const cmdResult = await transport.runSshCommand({
        host,
        port,
        user,
        knownHostLine: matched.knownHostLine,
        privateKeyPem,
        passphrase,
        // Use single cross-platform command (POSIX sh, Windows cmd.exe, PowerShell 5.1/7+).
        command: 'whoami',
        timeoutMs: 15_000,
        maxOutputBytes: 4096,
        signal,
      });

      const latencyMs = Math.max(0, now() - startedAt);
      const lines = cmdResult.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const whoami = cmdResult.ok ? lines[0] ?? null : null;
      const serverBanner = probe.banner ?? null;

      if (cmdResult.ok) {
        if (canPersistOutcome && stored !== null) {
          await store.recordTestOutcome(stored.id, {
            ok: true,
            code: 'OK',
            verifiedAt: new Date(now()).toISOString(),
            serverBanner,
            latencyMs,
            host,
            port,
            user,
          });
        }
        if (stored !== null) {
          await safeAppendAudit({
            at: new Date(now()).toISOString(),
            connectionId: stored.id,
            action: 'test',
            commandSummary: 'whoami',
            ok: true,
            code: 'OK',
            exitCode: 0,
            durationMs: latencyMs,
          });
        }
        return {
          ok: true,
          code: 'OK',
          connectionId,
          host,
          port,
          user,
          authMode: 'key',
          hostKey: {
            algorithm: matched.algorithm,
            fingerprint: matched.fingerprint,
            publicKey: matched.publicKey,
          },
          latencyMs,
          whoami,
          serverBanner,
          diagnostic: null,
        };
      }

      const failureCode = cmdResult.code ?? 'REMOTE_COMMAND_FAILED';
      if (canPersistOutcome && stored !== null) {
        await store.recordTestOutcome(stored.id, {
          ok: false,
          code: failureCode,
          serverBanner,
          latencyMs,
          host,
          port,
          user,
        });
      }
      if (stored !== null) {
        await safeAppendAudit({
          at: new Date(now()).toISOString(),
          connectionId: stored.id,
          action: 'test',
          commandSummary: 'whoami',
          ok: false,
          code: failureCode,
          exitCode: cmdResult.exitCode,
          durationMs: latencyMs,
        });
      }
      return {
        ok: false,
        code: failureCode,
        connectionId,
        host,
        port,
        user,
        authMode: 'key',
        hostKey: {
          algorithm: matched.algorithm,
          fingerprint: matched.fingerprint,
          publicKey: matched.publicKey,
        },
        ...(failureCode === 'HOST_KEY_MISMATCH' ? { expectedFingerprint: expectedPin.fingerprint } : {}),
        latencyMs,
        whoami: null,
        serverBanner,
        diagnostic: redactSshSecrets(cmdResult.diagnostic ?? cmdResult.stderr ?? '', [privateKeyPem, passphrase]) || null,
      };
    },

    async trustHostKey(input, options): Promise<SshSaveResult> {
      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        throw invalidDraftError('input', 'wrong-type', 'trust host key input must be an object');
      }
      const id = validateSshId(input.connectionId);
      const pin = validateHostKeyInput({ algorithm: input.algorithm, fingerprint: input.fingerprint });
      return withConnectionLock(id, async () => {
        await verifyExpectedState(id, options?.expectedState);
        const current = await store.getConnection(id);
        if (current === null) {
          throw new RemoteError('ssh/not-found', `SSH_CONNECTION_NOT_FOUND: connection "${id}" not found`, {
            connectionId: id,
          });
        }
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
        if (options?.verifyHostKeyBeforeSave === true) {
          await probeAndVerifyHostKey(current.host, current.port, pin, options.signal);
        }
        const updated = await store.trustHostKey({ ...input, connectionId: id });
        const audit = auditMeta(options);
        await safeAppendAudit({
          at: new Date(now()).toISOString(),
          connectionId: updated.id,
          action: 'trust_host_key',
          actor: audit.actor,
          sessionId: audit.sessionId,
          callId: audit.callId,
          commandSummary: `trust:${updated.hostKey?.algorithm ?? ''} ${updated.hostKey?.fingerprint ?? ''}`.trim(),
          ok: true,
          code: null,
          exitCode: null,
          durationMs: 0,
        });
        return {
          connection: toConnectionSummary(updated, await store.describeCredential(updated.id)),
        };
      });
    },

    async setAgentAccess(connectionId, enabled, options): Promise<SshSaveResult> {
      const id = validateSshId(connectionId);
      return withConnectionLock(id, async () => {
        await verifyExpectedState(id, options?.expectedState);
        const updated = await store.setAgentAccess(id, enabled);
        const audit = auditMeta(options);
        await safeAppendAudit({
          at: new Date(now()).toISOString(),
          connectionId: updated.id,
          action: 'agent_access',
          actor: audit.actor,
          sessionId: audit.sessionId,
          callId: audit.callId,
          commandSummary: `agentAccess:${updated.agentAccess}`,
          ok: true,
          code: null,
          exitCode: null,
          durationMs: 0,
        });
        return {
          connection: toConnectionSummary(updated, await store.describeCredential(updated.id)),
        };
      });
    },

    async deleteConnection(connectionId, options): Promise<SshDeleteResult> {
      const id = validateSshId(connectionId);
      return withConnectionLock(id, async () => {
        await verifyExpectedState(id, options?.expectedState);
        store.requireCredentials();
        await store.deleteConnection(id, (targetId) => store.deleteCredential(targetId));
        const audit = auditMeta(options);
        await safeAppendAudit({
          at: new Date(now()).toISOString(),
          connectionId: id,
          action: 'delete',
          actor: audit.actor,
          sessionId: audit.sessionId,
          callId: audit.callId,
          commandSummary: `delete:${id}`,
          ok: true,
          code: null,
          exitCode: null,
          durationMs: 0,
        });
        return { deleted: true, connectionId: id };
      });
    },

    async keygenConnection(connectionId, signalOrOptions): Promise<SshKeygenResult> {
      const id = validateSshId(connectionId);
      const { signal, audit } = resolveExecutionOptions(signalOrOptions);
      return withConnectionLock(id, async () => {
        const conn = await store.getConnection(id);
        if (conn === null) {
          throw new RemoteError('ssh/not-found', `SSH_CONNECTION_NOT_FOUND: connection "${id}" not found`, {
            connectionId: id,
          });
        }
        store.requireCredentials();
        if (await store.describeCredential(id)) {
          throw new RemoteError(
            'ssh/conflict',
            `SSH_CREDENTIAL_EXISTS: connection "${id}" already has a stored private key; refuse overwrite`,
            {},
          );
        }
        const pair = await transport.generateEd25519KeyPair(`omnisurge:${id}`, signal);
        const liveConn = await store.getConnection(id);
        if (liveConn === null) {
          throw new RemoteError('ssh/not-found', `SSH_CONNECTION_NOT_FOUND: connection "${id}" not found`, {
            connectionId: id,
          });
        }
        await store.writeCredential(
          id,
          {
            privateKeyPem: pair.privateKeyPem,
            publicKey: pair.publicKey,
          },
          { createOnly: true },
        );
        await safeAppendAudit({
          at: new Date(now()).toISOString(),
          connectionId: id,
          action: 'keygen',
          actor: audit.actor,
          sessionId: audit.sessionId,
          callId: audit.callId,
          commandSummary: `keygen:ed25519 ${pair.fingerprint}`,
          ok: true,
          code: null,
          exitCode: null,
          durationMs: 0,
        });
        return {
          connectionId: id,
          credentialKey: liveConn.credentialKey,
          publicKey: pair.publicKey,
          fingerprint: pair.fingerprint,
        };
      });
    },

    async readPublicKey(connectionId, signal): Promise<SshPublicKeyResult> {
      const id = validateSshId(connectionId);
      const conn = await store.getConnection(id);
      if (conn === null) {
        throw new RemoteError('ssh/not-found', `SSH_CONNECTION_NOT_FOUND: connection "${id}" not found`, {
          connectionId: id,
        });
      }
      const cred = await store.readCredential(id);
      if (cred === null) {
        throw new RemoteError('ssh/unavailable', `SSH_CREDENTIAL_MISSING: no private key stored for "${id}"`, {});
      }
      const extracted = await transport.extractPublicKeyAndFingerprint(cred.privateKeyPem, cred.passphrase, signal);
      return {
        connectionId: id,
        publicKey: extracted.publicKey,
        fingerprint: extracted.fingerprint,
      };
    },

    async runCommand(input, signalOrOptions): Promise<SshRunResult> {
      const startedAt = now();
      const { signal, audit } = resolveExecutionOptions(signalOrOptions);
      const id = validateSshId(input.connectionId);
      if (typeof input.command !== 'string' || input.command.trim().length === 0) {
        throw invalidDraftError('command', 'required', 'command is required');
      }
      if (input.command.includes('\0') || Buffer.byteLength(input.command, 'utf8') > MAX_COMMAND_BYTES) {
        throw invalidDraftError('command', 'invalid-value', 'command contains NUL byte or exceeds maximum length');
      }
      const summary = summarizeCommand(input.command);

      const finish = async (result: SshRunResult): Promise<SshRunResult> => {
        await safeAppendAudit({
          at: new Date(now()).toISOString(),
          connectionId: id,
          action: 'run',
          actor: audit.actor,
          sessionId: audit.sessionId,
          callId: audit.callId,
          commandSummary: summary,
          ok: result.ok,
          code: result.code,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
        });
        return result;
      };

      const conn = await store.getConnection(id);
      if (conn === null) {
        return finish({
          ok: false,
          code: 'SSH_CONNECTION_UNKNOWN',
          connectionId: id,
          exitCode: null,
          stdout: '',
          stderr: '',
          truncated: false,
          durationMs: Math.max(0, now() - startedAt),
        });
      }
      if (conn.agentAccess !== 'on') {
        return finish({
          ok: false,
          code: 'SSH_AGENT_ACCESS_DISABLED',
          connectionId: id,
          exitCode: null,
          stdout: '',
          stderr: '',
          truncated: false,
          durationMs: Math.max(0, now() - startedAt),
        });
      }
      if (conn.hostKey === null) {
        return finish({
          ok: false,
          code: 'SSH_HOST_KEY_UNKNOWN',
          connectionId: id,
          exitCode: null,
          stdout: '',
          stderr: '',
          truncated: false,
          durationMs: Math.max(0, now() - startedAt),
        });
      }
      let cred;
      try {
        cred = await store.readCredential(id);
      } catch (error) {
        const errCode = (error as { code?: string })?.code === 'ssh/credential-unavailable'
          ? 'SSH_CREDENTIAL_UNAVAILABLE'
          : 'SSH_NOT_CONFIGURED';
        return finish({
          ok: false,
          code: errCode,
          connectionId: id,
          exitCode: null,
          stdout: '',
          stderr: '',
          truncated: false,
          durationMs: Math.max(0, now() - startedAt),
        });
      }
      if (cred === null) {
        return finish({
          ok: false,
          code: 'SSH_NOT_CONFIGURED',
          connectionId: id,
          exitCode: null,
          stdout: '',
          stderr: '',
          truncated: false,
          durationMs: Math.max(0, now() - startedAt),
        });
      }

      const probe = await transport.probeHostKey(conn.host, conn.port, signal);
      if (!probe.ok) {
        const probeCode = probe.code === 'TIMEOUT' ? 'SSH_TIMEOUT' : `SSH_${probe.code}`;
        return finish({
          ok: false,
          code: probeCode,
          connectionId: id,
          exitCode: null,
          stdout: '',
          stderr: redactSshSecrets(probe.diagnostic ?? '', [cred.privateKeyPem, cred.passphrase]),
          truncated: false,
          durationMs: Math.max(0, now() - startedAt),
        });
      }

      const matched = probe.keys.find(
        (key) => key.algorithm === conn.hostKey!.algorithm && key.fingerprint === conn.hostKey!.fingerprint,
      );
      if (matched === undefined) {
        return finish({
          ok: false,
          code: 'SSH_HOST_KEY_MISMATCH',
          connectionId: id,
          exitCode: null,
          stdout: '',
          stderr: 'host key fingerprint mismatch',
          truncated: false,
          durationMs: Math.max(0, now() - startedAt),
        });
      }

      const knownHostLine = `${formatKnownHostTarget(conn.host, conn.port)} ${matched.algorithm} ${matched.publicKey.split(/\s+/)[1] ?? matched.publicKey}`;
      const execOut = await transport.runSshCommand({
        host: conn.host,
        port: conn.port,
        user: conn.user,
        knownHostLine: matched.knownHostLine || knownHostLine,
        privateKeyPem: cred.privateKeyPem,
        passphrase: cred.passphrase,
        command: input.command,
        timeoutMs: input.timeoutMs,
        maxOutputBytes: DEFAULT_SSH_MAX_OUTPUT_BYTES,
        signal,
      });

      const outCode = execOut.ok
        ? null
        : execOut.code === 'TIMEOUT'
          ? 'SSH_TIMEOUT'
          : execOut.code === 'HOST_KEY_MISMATCH'
            ? 'SSH_HOST_KEY_MISMATCH'
            : execOut.code === 'DNS_FAILED'
              ? 'SSH_DNS_FAILED'
              : execOut.code === 'TCP_TIMEOUT'
                ? 'SSH_TCP_TIMEOUT'
                : execOut.code === 'AUTH_FAILED'
                  ? 'SSH_AUTH_FAILED'
                  : 'SSH_COMMAND_FAILED';

      return finish({
        ok: execOut.ok,
        code: outCode,
        connectionId: id,
        exitCode: execOut.exitCode,
        stdout: redactSshSecrets(execOut.stdout, [cred.privateKeyPem, cred.passphrase]),
        stderr: redactSshSecrets(execOut.stderr, [cred.privateKeyPem, cred.passphrase]),
        truncated: execOut.truncated,
        durationMs:
          typeof execOut.durationMs === 'number' && Number.isFinite(execOut.durationMs)
            ? execOut.durationMs
            : Math.max(0, now() - startedAt),
      });
    },
  };
}
