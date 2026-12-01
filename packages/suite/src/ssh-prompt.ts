import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import limits from './limits.json' with { type: 'json' };
import {
  SSH_DIRECTORY,
  SSH_REGISTRY_FILE,
  SSH_REGISTRY_VERSION,
  redactSshSecrets,
} from './ssh-store.js';
import type { StoredSshConnection } from './ssh-store.js';

export const SSH_PROMPT_SECTION = 'omnisurge:ssh';
export const SSH_PROMPT_ORDER = 58;

const rawMaxSshPromptBytes = (limits as Record<string, unknown>).maxSshPromptBytes;
export const SSH_PROMPT_MAX_BYTES =
  typeof rawMaxSshPromptBytes === 'number' &&
  Number.isInteger(rawMaxSshPromptBytes) &&
  rawMaxSshPromptBytes > 0
    ? rawMaxSshPromptBytes
    : 2048;

const HEADER_LINE =
  'Registered SSH servers (call `ssh_list` for host/port/user/fingerprint details; `ssh_run` requires agentAccess=on):';

export interface SshPromptSectionOptions {
  maxBytes?: number;
}

interface CachedRegistryEntry {
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
  size: number;
  ino: number;
  connections: readonly Partial<StoredSshConnection>[];
}

const parsedRegistryCache = new Map<string, CachedRegistryEntry>();

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return '';
  if (utf8Bytes(text) <= maxBytes) return text;
  let end = text.length;
  while (end > 0 && utf8Bytes(text.slice(0, end)) > maxBytes) {
    end = Math.floor(end * 0.85);
  }
  while (end < text.length && utf8Bytes(text.slice(0, end + 1)) <= maxBytes) {
    end += 1;
  }
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function sanitizeSingleLine(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  const redacted = redactSshSecrets(value).replace(/\[REDACTED_PRIVATE_KEY\]/gu, '[REDACTED]');
  return redacted
    .replace(/[\r\n\u0000-\u001f\u007f-\u009f]+/gu, ' ')
    .replace(/ {2,}/gu, ' ')
    .trim();
}

function omissionLine(omitted: number): string {
  return `... (${omitted} more SSH connections omitted; call ssh_list)`;
}

/**
 * Return the profile-scoped SSH connection registry path, or null when no profile directory is active.
 */
export function sshRegistryPathOf(profileDir: string | null): string | null {
  if (typeof profileDir !== 'string' || profileDir.trim().length === 0) {
    return null;
  }
  return join(profileDir, SSH_DIRECTORY, SSH_REGISTRY_FILE);
}

/**
 * Format non-secret L0 SSH summary lines capped strictly within `maxBytes` UTF-8 bytes.
 * Never includes host, port, user, host-key fingerprints, credentialKey, or secret payloads.
 */
export function formatSshPromptSection(
  connections: readonly Partial<StoredSshConnection>[],
  maxBytes: number = SSH_PROMPT_MAX_BYTES,
): string {
  if (!Array.isArray(connections) || connections.length === 0) {
    return '';
  }
  const budget = Number.isFinite(maxBytes) ? Math.floor(maxBytes) : SSH_PROMPT_MAX_BYTES;
  if (budget <= 0) {
    return '';
  }

  const lines: string[] = [];
  for (const conn of connections) {
    if (conn === null || typeof conn !== 'object') continue;
    const id = sanitizeSingleLine(conn.id);
    if (id.length === 0) continue;
    const label = sanitizeSingleLine(conn.label);
    const purpose = sanitizeSingleLine(conn.purpose);
    const access = conn.agentAccess === 'on' ? 'on' : 'off';
    const head = label.length > 0 ? `- [${id}] ${label}` : `- [${id}]`;
    const line =
      purpose.length > 0 ? `${head} — ${purpose} (agentAccess=${access})` : `${head} (agentAccess=${access})`;
    lines.push(line);
  }

  if (lines.length === 0) {
    return '';
  }

  const full = [HEADER_LINE, ...lines].join('\n');
  if (utf8Bytes(full) <= budget) {
    return full;
  }

  for (let keep = lines.length - 1; keep >= 0; keep -= 1) {
    const omitted = lines.length - keep;
    const candidate = [HEADER_LINE, ...lines.slice(0, keep), omissionLine(omitted)].join('\n');
    if (utf8Bytes(candidate) <= budget) {
      return candidate;
    }
  }

  const onlyOmission = omissionLine(lines.length);
  if (utf8Bytes(onlyOmission) <= budget) {
    return onlyOmission;
  }
  return truncateUtf8ToBytes(onlyOmission, budget);
}

/**
 * Synchronously read `<profileDir>/omnisurge/ssh-connections.json` with symlink/escape checks
 * and `(path, mtimeMs, size, ino)` caching, failing closed to `''` on any error or invalid state.
 */
export function sshSectionTextSync(
  profileDir: string | null,
  opts?: SshPromptSectionOptions,
): string {
  const rawRegistryPath = sshRegistryPathOf(profileDir);
  if (rawRegistryPath === null || profileDir === null) {
    return '';
  }
  const cleanProfileDir = resolve(profileDir);
  const registryPath = join(cleanProfileDir, SSH_DIRECTORY, SSH_REGISTRY_FILE);
  const clearCache = (): void => {
    parsedRegistryCache.delete(registryPath);
    if (rawRegistryPath !== registryPath) {
      parsedRegistryCache.delete(rawRegistryPath);
    }
  };

  try {
    const profileStat = lstatSync(cleanProfileDir);
    if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
      clearCache();
      return '';
    }
    const realProfile = realpathSync(cleanProfileDir);
    const omnisurgeDir = join(realProfile, SSH_DIRECTORY);
    const dirStat = lstatSync(omnisurgeDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      clearCache();
      return '';
    }
    if (realpathSync(omnisurgeDir) !== omnisurgeDir) {
      clearCache();
      return '';
    }

    const safeRegistryPath = join(omnisurgeDir, SSH_REGISTRY_FILE);
    const fileStat = lstatSync(safeRegistryPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      clearCache();
      return '';
    }
    const realRegistryPath = realpathSync(safeRegistryPath);
    if (
      realRegistryPath !== safeRegistryPath ||
      relative(realProfile, realRegistryPath) !== join(SSH_DIRECTORY, SSH_REGISTRY_FILE)
    ) {
      clearCache();
      return '';
    }

    const noFollowFlag = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    let fd: number | undefined;
    let connections: readonly Partial<StoredSshConnection>[];
    try {
      fd = openSync(safeRegistryPath, constants.O_RDONLY | noFollowFlag);
      const fdStat = fstatSync(fd);
      if (!fdStat.isFile() || fdStat.ino !== fileStat.ino || fdStat.dev !== fileStat.dev) {
        clearCache();
        return '';
      }

      const cached = parsedRegistryCache.get(registryPath);
      if (
        cached !== undefined &&
        cached.mtimeMs === fdStat.mtimeMs &&
        cached.ctimeMs === fdStat.ctimeMs &&
        cached.mode === fdStat.mode &&
        cached.size === fdStat.size &&
        cached.ino === fdStat.ino
      ) {
        connections = cached.connections;
      } else {
        const text = readFileSync(fd, 'utf8');
        if (text.trim().length === 0) {
          clearCache();
          return '';
        }
        const parsed: unknown = JSON.parse(text);
        if (
          parsed === null ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          (parsed as Record<string, unknown>).version !== SSH_REGISTRY_VERSION ||
          !Array.isArray((parsed as Record<string, unknown>).connections)
        ) {
          clearCache();
          return '';
        }

        const rawConnections = (parsed as { connections: unknown[] }).connections;
        const sanitized: Partial<StoredSshConnection>[] = [];
        for (const entry of rawConnections) {
          if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const rec = entry as Record<string, unknown>;
          sanitized.push({
            id: typeof rec.id === 'string' ? rec.id : undefined,
            label: typeof rec.label === 'string' ? rec.label : undefined,
            purpose: typeof rec.purpose === 'string' ? rec.purpose : undefined,
            agentAccess: rec.agentAccess === 'on' ? 'on' : 'off',
          });
        }

        parsedRegistryCache.set(registryPath, {
          mtimeMs: fdStat.mtimeMs,
          ctimeMs: fdStat.ctimeMs,
          mode: fdStat.mode,
          size: fdStat.size,
          ino: fdStat.ino,
          connections: sanitized,
        });
        connections = sanitized;
      }
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // best-effort fd close
        }
      }
    }

    if (connections.length === 0) {
      return '';
    }
    return formatSshPromptSection(connections, opts?.maxBytes);
  } catch {
    clearCache();
    return '';
  }
}
