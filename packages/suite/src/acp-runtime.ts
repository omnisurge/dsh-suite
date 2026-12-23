import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session/types';
import type { AcpInitializeResult, AcpConnectionOptions, AcpLaunchEnvironment } from './acp-protocol.js';
import { asObject } from './acp-shared.js';
import type {
  ACP_PLUGIN_RECORD_START, ACP_PLUGIN_RECORD_UPDATE, ACP_PLUGIN_RECORD_END, AcpRunStatus, AcpWaitingKind,
  AcpActivityPhase, AcpUsageInfo, AcpStepEntry, AcpAgentConfig,
} from './acp-types.js';

export interface AcpDurableRecordPayload {
  readonly runId: string;
  readonly acpSessionId: string | null;
  readonly childSessionId: string | null;
  readonly parentSessionId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly emblem: string;
  readonly title: string;
  readonly cwd: string;
  readonly status: AcpRunStatus;
  readonly waitingKind?: AcpWaitingKind;
  readonly activityPhase: AcpActivityPhase;
  readonly summary: string;
  readonly steps: AcpStepEntry[];
  readonly outputTail: string;
  readonly outputTruncated?: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly lastEventAt: number;
  readonly lastEventKind?: string;
  readonly eventCount: number;
  readonly turnCount: number;
  readonly stopReason?: string;
  readonly usage?: AcpUsageInfo;
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:omnisurge-acp/task-start': AcpDurableRecordPayload;
    'plugin:omnisurge-acp/task-update': AcpDurableRecordPayload;
    'plugin:omnisurge-acp/task-end': AcpDurableRecordPayload;
  }
}

export interface AcpCredentialProviderLike {
  resolve?: (ref: string) => Promise<{ readonly value: string; readonly source?: string } | undefined>;
  describe?: (ref: string) => Promise<{ readonly configured?: boolean; readonly writable?: boolean } | undefined>;
}

export class AcpServiceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message.startsWith(code) ? message : `${code}: ${message}`);
    this.name = 'AcpServiceError';
    this.code = code;
  }
}

export function apiKeyMethod(init: AcpInitializeResult, secrets: Readonly<Record<string, string>>): string | undefined {
  const apiKeyPattern = /api[-_]?key/i;
  const apiKeyBindings = Object.keys(secrets).filter(name => apiKeyPattern.test(name)).map(name => name.toUpperCase());
  if (apiKeyBindings.length === 0) return undefined;
  const available = init.authMethods.filter(method => method.type !== 'terminal');
  const exact = available.find(method =>
    apiKeyBindings.includes(method.id.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()));
  if (exact) return exact.id;
  const candidates = available.filter(method => apiKeyPattern.test(method.id));
  return candidates.length === 1 ? candidates[0].id : undefined;
}

export function extractSessionId(session: unknown): string {
  const rec = asObject(session);
  const header = asObject(rec?.header);
  const raw = typeof header?.id === 'string'
    ? header.id
    : typeof rec?.id === 'string'
      ? rec.id
      : '';
  return raw.trim();
}

export type AppendPluginRecordFn = (
  session: unknown,
  type: typeof ACP_PLUGIN_RECORD_START | typeof ACP_PLUGIN_RECORD_UPDATE | typeof ACP_PLUGIN_RECORD_END,
  data: AcpDurableRecordPayload,
) => number;

function tryPackageDir(dir: unknown): string | null {
  if (typeof dir !== 'string' || !isAbsolute(dir)) return null;
  try {
    return pathToFileURL(createRequire(join(dir, 'package.json')).resolve('.')).href;
  } catch {
    return null;
  }
}

/** Use the installation's own Session implementation: appendPluginRecord uses a class-private method. */
export function resolveHostSessionModuleUrl(ctx: Context): string | null {
  const name = '@deepseek-ai/dsh-session-store';
  const get = typeof ctx?.get === 'function' ? (key: string) => ctx.get(key as never) : undefined;
  const profile = get?.('profileContext') as { installAnchor?: unknown } | undefined;
  const installAnchor =
    typeof profile?.installAnchor === 'string' && isAbsolute(profile.installAnchor)
      ? profile.installAnchor
      : null;

  const pluginPackages = get?.('pluginPackages') as
    | {
        packageOf?: (specifier: string, parentURL: string) => { dir?: unknown } | undefined;
        resolution?: { entries?: readonly { name?: unknown; packageDir?: unknown; scope?: unknown }[] };
      }
    | undefined;

  if (pluginPackages) {
    const entries = pluginPackages.resolution?.entries;
    if (Array.isArray(entries)) {
      const hit = entries.find(
        (entry) => entry?.name === name && entry?.scope === 'installation',
      );
      const fromEntry = tryPackageDir(hit?.packageDir);
      if (fromEntry) return fromEntry;
    }
    if (installAnchor && typeof pluginPackages.packageOf === 'function') {
      try {
        const record = pluginPackages.packageOf(
          name,
          pathToFileURL(installAnchor).href,
        );
        const fromPkg = tryPackageDir(record?.dir);
        if (fromPkg) return fromPkg;
      } catch {
        // Fall through to installAnchor resolution.
      }
    }
  }

  if (installAnchor) {
    try {
      return pathToFileURL(createRequire(installAnchor).resolve(name)).href;
    } catch {
      return null;
    }
  }

  return null;
}

export function createAppendPluginRecordLoader(
  ctx: Context,
  initial?: AppendPluginRecordFn,
): () => Promise<AppendPluginRecordFn | null> {
  let resolved: AppendPluginRecordFn | null = initial ?? null;
  let loading: Promise<AppendPluginRecordFn | null> | null = null;
  return async () => {
    if (resolved) return resolved;
    if (loading) return loading;
    loading = (async () => {
      try {
        const storeUrl = resolveHostSessionModuleUrl(ctx);
        const mod = storeUrl ? await import(storeUrl) : await import('@deepseek-ai/dsh-session-store');
        const fn = (mod as { appendPluginRecord?: unknown })?.appendPluginRecord;
        if (typeof fn === 'function') {
          resolved = fn as AppendPluginRecordFn;
          return resolved;
        }
        ctx.logger?.warn?.('acp: host session-store module does not export appendPluginRecord');
        return null;
      } catch (err) {
        ctx.logger?.warn?.('acp: failed to load host @deepseek-ai/dsh-session-store', {
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      } finally {
        loading = null;
      }
    })();
    return loading;
  };
}

export async function resolveAcpAgentSecrets(
  creds: AcpCredentialProviderLike | undefined,
  agent: AcpAgentConfig,
): Promise<Record<string, string>> {
  if (agent.credentialBindings.length === 0) return {};
  const resolved: Record<string, string> = {};
  const missingRefs: string[] = [];
  for (const binding of agent.credentialBindings) {
    if (!creds || typeof creds.resolve !== 'function') {
      missingRefs.push(binding.credentialRef);
      continue;
    }
    try {
      const entry = await creds.resolve(binding.credentialRef);
      if (!entry || typeof entry.value !== 'string' || entry.value.length === 0) {
        missingRefs.push(binding.credentialRef);
      } else {
        resolved[binding.envVar] = entry.value;
      }
    } catch {
      missingRefs.push(binding.credentialRef);
    }
  }
  if (missingRefs.length > 0) {
    throw new AcpServiceError(
      'ACP_CREDENTIAL_DANGLING',
      `Referenced credential(s) are missing or unreadable (${missingRefs.join(', ')}). Re-select or reconfigure them in ACP settings.`,
    );
  }
  return resolved;
}

/** The same resolved executable and child environment serve direct, delegated and account connections. */
export function acpConnectionOptions(
  agent: AcpAgentConfig, command: string, cwd: string, secrets: Record<string, string>,
  profileDir: string | null, launchEnvironment?: AcpLaunchEnvironment,
): AcpConnectionOptions {
  return {
    command, configuredCommand: agent.command, agentId: agent.id, profileDir,
    args: agent.args, cwd, env: agent.env, secrets, launchEnvironment,
  };
}
