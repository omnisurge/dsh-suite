import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-credentials';
import type {} from '@deepseek-ai/dsh-session/types';
import {
  AcpPermissionLatch,
  evaluateAcpPermissionRequest,
  isPathWithinWorkspace,
  resolveMainSessionPermissionMode,
  resolvePathRealSafe,
} from './acp-permission.js';
import { extractAcpCliVersion, getBuiltInAcpPreset, isAcpCliVersion, readPassiveAcpCliVersion, resolveAcpBinary } from './acp-presets.js';
import { AcpClientConnection, AcpProtocolError, acpConfigKind, redactAcpSecrets, type AcpInitializeResult, type AcpLaunchEnvironment, type AcpMcpServerEntry, type AcpPromptResult } from './acp-protocol.js';
import { computeBridgePolicyFingerprint, createAcpMcpBridge, inspectAvailableBridgeCapabilities, type AcpMcpBridgeHandle } from './acp-mcp-bridge.js';
import { applyAcpToolCallUpdate, asObject, isAgentTeamEnabled, pushBoundedStep, redactPermissionEvaluation } from './acp-shared.js';
import { AcpAgentStore, AcpProbeCacheStore, AcpStoreError, computeAcpAgentFingerprint, computeAcpCliFingerprint, validateAcpConfigOptions, type AcpPersistedProbeEntry } from './acp-store.js';
import { compareVersions } from './upgrade.js';
import {
  ACP_AGENT_ID_RE,
  ACP_BUILT_IN_PRESETS,
  ACP_CREDENTIAL_REF_RE,
  ACP_DEFAULT_MAX_CONCURRENT,
  ACP_DEFAULT_WARM_POOL_LIMIT,
  ACP_DEFAULT_WARM_TTL_MS,
  ACP_FLUSH_INTERVAL_MS,
  ACP_MAX_OUTPUT_CHARS,
  ACP_MAX_PLAN_CONTENT_CHARS,
  ACP_MAX_PLAN_ENTRIES,
  ACP_MAX_STEPS,
  ACP_MAX_THOUGHT_CHARS,
  ACP_PLUGIN_RECORD_END,
  ACP_PLUGIN_RECORD_START,
  ACP_PLUGIN_RECORD_UPDATE,
  ACP_STEER_SETTLE_TIMEOUT_MS,
  acpRecoveryHintFor,
  isAcpSelectionId,
  sanitizeAcpDisplayText,
  stripAcpCodePrefix,
  type AcpActivityPhase,
  type AcpAgentCapabilitiesView,
  type AcpAgentConfig,
  type AcpAgentDeleteResult,
  type AcpAgentSaveResult,
  type AcpAgentsCatalog,
  type AcpAgentView,
  type AcpBinarySource,
  type AcpCancelRunResult,
  type AcpCheckCliUpdatesRequest,
  type AcpCheckCliUpdatesResult,
  type AcpCliUpdateStatus,
  type AcpCliUpgradeMode,
  type AcpCliVersionInfo,
  type AcpConfigFallbackKind,
  type AcpConfigOptions,
  type AcpCredentialBindingView,
  type AcpCredentialTargetInfo,
  type AcpDecidePermissionResult,
  type AcpDiscoveredOption,
  type AcpLastError,
  type AcpOptionValue,
  type AcpInspectCredentialRefResult,
  type AcpPermissionPolicyMode,
  type AcpPlanEntry,
  type AcpProbeAgentResult,
  type AcpProbeState,
  type AcpProbeStatus,
  type AcpReadiness,
  type AcpRunSnapshot,
  type AcpRunsStreamFrame,
  type AcpRunStatus,
  type AcpSettings,
  type AcpSettingsUpdateRequest,
  type AcpSettingsUpdateResult,
  type AcpStepEntry,
  type AcpUpgradeCliRequest,
  type AcpUpgradeCliResult,
  type AcpUsageInfo,
  type AcpWaitingKind,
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

export interface AcpCliCommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export type AcpCliCommandRunner = (
  command: string,
  args: readonly string[],
  options: { readonly shell: false; readonly timeout: number },
) => Promise<AcpCliCommandResult>;

export interface AcpCliFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}

function runAcpCliCommand(command: string, args: readonly string[], options: { shell: false; timeout: number }): Promise<AcpCliCommandResult> {
  return new Promise((resolveResult) => {
    execFile(command, [...args], {
      shell: false, timeout: options.timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      const code = typeof error?.code === 'number' ? error.code : error ? null : 0;
      resolveResult({
        code, stdout: String(stdout), stderr: String(stderr || error?.message || ''),
        ...(error && 'killed' in error && error.killed ? { timedOut: true } : {}),
      });
    });
  });
}

export interface AcpServiceDeps {
  readonly ctx: Context;
  readonly profileDir: () => string | null;
  readonly credentials: () => AcpCredentialProviderLike | undefined;
  readonly knownMcpServers?: () => readonly string[];
  readonly appendRecord?: (
    session: unknown,
    type: typeof ACP_PLUGIN_RECORD_START | typeof ACP_PLUGIN_RECORD_UPDATE | typeof ACP_PLUGIN_RECORD_END,
    data: AcpDurableRecordPayload,
  ) => number;
  readonly maxConcurrent?: number;
  readonly warmPoolLimit?: number;
  readonly warmTtlMs?: number;
  readonly flushIntervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly steerSettleTimeoutMs?: number;
  readonly graceEofMs?: number;
  readonly graceTermMs?: number;
  readonly fetchImpl?: (url: string, init: { readonly signal: AbortSignal; readonly headers: Record<string, string> }) => Promise<AcpCliFetchResponse>;
  readonly execVersion?: AcpCliCommandRunner;
  readonly runUpgradeCommand?: AcpCliCommandRunner;
  readonly onCliMutated?: (agentId: string) => Promise<void> | void;
  readonly resolveBinary?: typeof resolveAcpBinary;
  readonly realpathImpl?: (filePath: string) => Promise<string>;
}

export class AcpServiceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message.startsWith(code) ? message : `${code}: ${message}`);
    this.name = 'AcpServiceError';
    this.code = code;
  }
}

interface CredentialTicket {
  credentialRefs: readonly string[];
  invalidated?: boolean;
}

interface WorkerTicket extends CredentialTicket {
  agentId: string;
}

interface ProbeTicket extends CredentialTicket {
  connection?: AcpClientConnection;
  observation?: { readonly path: string | null; readonly fingerprint: string; readonly state: AcpProbeState };
}

function uncheckedProbe(readiness: AcpReadiness, probeCode: string | null = null): AcpProbeState {
  return {
    readiness,
    probeCode,
    probeDetail: null,
    authMethods: [],
    discoveredOptions: [],
    probedAt: null,
    protocolVersion: null,
    capabilities: null,
    lastError: null,
    recoveryHint: acpRecoveryHintFor(probeCode, readiness),
  };
}

function legacyProbeStatus(readiness: AcpReadiness): AcpProbeStatus {
  switch (readiness) {
    case 'ready': case 'missing': return readiness;
    case 'unverified': return 'detected';
    default: return 'failed';
  }
}

export function apiKeyMethod(init: AcpInitializeResult, secrets: Readonly<Record<string, string>>): string | undefined {
  const apiKeyPattern = /api[-_]?key/i;
  const apiKeyBindings = Object.keys(secrets).filter(name => apiKeyPattern.test(name)).map(name => name.toUpperCase());
  if (apiKeyBindings.length === 0) return undefined;
  const exact = init.authMethods.find(method =>
    apiKeyBindings.includes(method.id.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()));
  if (exact) return exact.id;
  const candidates = init.authMethods.filter(method => apiKeyPattern.test(method.id));
  return candidates.length === 1 ? candidates[0].id : undefined;
}

function isAuthenticationFailure(code: string, message: string): boolean {
  return code === 'ACP_AUTH_REQUIRED' || /^(?:ACP_RPC_)?(?:401|403)$/.test(code) ||
    /\b(?:not (?:authenticated|logged in)|unauthori[sz]ed|authentication required|login required|(?:sign|log) in to continue|(?:missing|invalid|expired) (?:api[- _]?key|token|credentials?)|oauth|accounts\.google\.com|waiting for (?:browser |user )?(?:login|sign[- ]?in|authentication|authorization|callback)|(?:open|visit|complete)\b[^\n]{0,80}\b(?:browser|url|link)\b[^\n]{0,80}\b(?:sign[- ]?in|log[- ]?in|auth))\b/i.test(message);
}

function optionForKind(options: readonly AcpDiscoveredOption[], kind: AcpConfigFallbackKind) {
  return options.find(option => option.type === 'select' && acpConfigKind(option) === kind);
}

function optionAcceptsValue(option: AcpDiscoveredOption, value: AcpOptionValue): boolean {
  if (option.type === 'boolean') return typeof value === 'boolean';
  return typeof value === 'string' && ((!option.options && !option.groups) ||
    option.options?.some(choice => choice.value === value) === true ||
    option.groups?.some(group => group.options.some(choice => choice.value === value)) === true);
}

interface WarmWorkerEntry {
  readonly key: string;
  readonly parentSessionId: string;
  readonly agentId: string;
  readonly acpSessionId: string;
  readonly runId: string;
  readonly conn: AcpClientConnection;
  readonly credentialRefs: readonly string[];
  readonly capabilities: AcpAgentCapabilitiesView;
  readonly bridgePolicyFingerprint?: string;
  readonly timer: ReturnType<typeof setTimeout>;
  lastUsedAt: number;
}

interface InternalRunState {
  readonly runId: string;
  acpSessionId: string | null;
  childSessionId: string | null;
  readonly parentSessionId: string;
  readonly parentSession: unknown;
  parentAgent?: unknown;
  anchorSeq: number;
  readonly agentId: string;
  readonly agentName: string;
  readonly emblem: string;
  readonly title: string;
  readonly cwd: string;
  status: AcpRunStatus;
  waitingKind?: AcpWaitingKind;
  activityPhase: AcpActivityPhase;
  summary: string;
  steps: AcpStepEntry[];
  seenStepIds: Set<string>;
  outputTail: string;
  outputTruncated: boolean;
  errorCode?: string;
  errorMessage?: string;
  pendingLatch: AcpPermissionLatch | null;
  readonly startedAt: number;
  updatedAt: number;
  lastEventAt: number;
  lastEventKind?: string;
  eventCount: number;
  thoughtTail: string;
  plan: AcpPlanEntry[];
  usage?: AcpUsageInfo;
  turnCount: number;
  stopReason?: string;
  revision: number;
  activeConn: AcpClientConnection | null;
  cancelling: boolean;
  continuing: boolean;
  steering: boolean;
  steerInterrupting: boolean;
  /** True only between dispatching session/prompt and its settlement; acp_steer refuses earlier. */
  promptInFlight: boolean;
  /** Whether the current turn took a parked warm connection (steer fallback decision). */
  lastTurnWarm: boolean;
  cancelEpoch: number;
  permissionChain: Promise<unknown>;
  closePromise: Promise<void> | null;
  lastDurableFlushAt: number;
  durableTimer: ReturnType<typeof setTimeout> | null;
  turnPromise: Promise<AcpRunSnapshot> | null;
  readonly waiters: Set<(snapshot: AcpRunSnapshot) => void>;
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

function resolveAgentByIdOrAlias(agents: readonly AcpAgentConfig[], rawQuery: string): AcpAgentConfig {
  const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  if (!query) {
    throw new AcpServiceError('ACP_AGENT_NOT_FOUND', 'ACP agent was not found.');
  }
  const exact = agents.find((a) => a.id === query);
  if (exact) return exact;
  const lower = query.toLowerCase();
  const ciId = agents.find((a) => a.id.toLowerCase() === lower);
  if (ciId) return ciId;
  const matches = agents.filter(
    (a) =>
      a.displayName.trim().toLowerCase() === lower ||
      (a.aliases ?? []).some((alias) => alias.trim().toLowerCase() === lower),
  );
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new AcpServiceError(
      'ACP_AGENT_ALIAS_AMBIGUOUS',
      `ACP agent query "${query}" matched multiple assistants: ${matches.map((m) => m.id).join(', ')}. Specify an exact agent id.`,
    );
  }
  throw new AcpServiceError('ACP_AGENT_NOT_FOUND', `ACP agent "${rawQuery}" was not found.`);
}

function truncateTail(text: string, maxChars = ACP_MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

function resolveActivityPhase(run: InternalRunState): AcpActivityPhase {
  if (run.status === 'done' || run.status === 'error' || run.status === 'stopped') return 'idle';
  if (run.pendingLatch) return 'waiting_approval';
  return run.activityPhase;
}

function resetTurnTelemetry(run: InternalRunState): void {
  run.activityPhase = 'thinking';
  run.lastEventAt = Date.now();
  run.lastEventKind = undefined;
  run.eventCount = 0;
  run.thoughtTail = '';
  run.plan = [];
}

/** A steer soft-cancel ends the turn, not the run: freeze its in-flight step as cancelled. */
function freezeInterruptedStep(step: AcpStepEntry): AcpStepEntry {
  return {
    ...step,
    status: 'warn',
    ...(step.elapsedMs === undefined && typeof step.startedAt === 'number'
      ? { elapsedMs: Math.max(0, Date.now() - step.startedAt) }
      : {}),
  };
}

function snapshotSteps(run: InternalRunState): AcpStepEntry[] {
  const now = Date.now();
  const active = run.status === 'running' || run.status === 'waiting';
  return run.steps.map((step) => {
    if (active && step.status === 'running' && typeof step.startedAt === 'number') {
      return { ...step, elapsedMs: Math.max(0, now - step.startedAt) };
    }
    return { ...step };
  });
}

const STEER_CONTINUE_UNSUPPORTED_MESSAGE =
  'The external assistant supports neither session/resume nor session/load, so the steered instruction cannot continue the existing session. Use acp_cancel and start a new acp_delegate instead.';

async function settleSteerTurn(
  turn: Promise<AcpRunSnapshot> | null,
  timeoutMs = ACP_STEER_SETTLE_TIMEOUT_MS,
): Promise<boolean> {
  if (!turn) return true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const settled = await Promise.race([turn.then(() => true, () => true), timedOut]);
  if (timer) clearTimeout(timer);
  return settled;
}

type AppendPluginRecordFn = NonNullable<AcpServiceDeps['appendRecord']>;

function tryPackageDir(dir: unknown): string | null {
  if (typeof dir !== 'string' || !isAbsolute(dir)) return null;
  try {
    return pathToFileURL(createRequire(join(dir, 'package.json')).resolve('.')).href;
  } catch {
    return null;
  }
}

/** Use the installation's own Session implementation: appendPluginRecord uses a class-private method. */
export function resolveHostSessionModuleUrl(ctx: Context, name: '@deepseek-ai/dsh-session' | '@deepseek-ai/dsh-session-store' = '@deepseek-ai/dsh-session'): string | null {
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
        const hostUrl = resolveHostSessionModuleUrl(ctx);
        // The split SDK moved Session and its appender together into the store package. Only
        // consult it when the installation's original package no longer owns the function.
        const legacy = hostUrl ? await import(hostUrl) : undefined;
        const storeUrl = typeof legacy?.appendPluginRecord === 'function'
          ? null : resolveHostSessionModuleUrl(ctx, '@deepseek-ai/dsh-session-store');
        const mod = storeUrl ? await import(storeUrl) : legacy ?? await import('@deepseek-ai/dsh-session');
        const fn = (mod as { appendPluginRecord?: unknown })?.appendPluginRecord;
        if (typeof fn === 'function') {
          resolved = fn as AppendPluginRecordFn;
          return resolved;
        }
        ctx.logger?.warn?.('acp: host session module does not export appendPluginRecord');
        return null;
      } catch (err) {
        ctx.logger?.warn?.('acp: failed to load host @deepseek-ai/dsh-session', {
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

function classifyOpencodeInstall(canonicalPath: string | null): 'npm' | 'homebrew' | 'manual' {
  if (!canonicalPath) return 'manual';
  if (canonicalPath.split(/[\\/]/u).includes('node_modules')) return 'npm';
  if (/^\/(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/(?:Cellar|opt)\//u.test(canonicalPath)) {
    return 'homebrew';
  }
  return 'manual';
}

function cliUpgradeSummary(agentId: string, canonicalPath: string | null): { mode: AcpCliUpgradeMode; hint: string | null } {
  switch (agentId) {
    case 'claude-code':
      return { mode: 'managed', hint: 'npm install -g @agentclientprotocol/claude-agent-acp@latest' };
    case 'codex':
      return { mode: 'managed', hint: 'npm install -g @agentclientprotocol/codex-acp@latest' };
    case 'opencode': {
      const layout = classifyOpencodeInstall(canonicalPath);
      return {
        mode: layout === 'manual' ? 'manual' : 'managed',
        hint: layout === 'npm' ? 'npm install -g @opencode/cli@latest' : 'brew upgrade opencode',
      };
    }
    case 'devin': return { mode: 'managed', hint: 'devin update' };
    case 'cursor-agent': return { mode: 'unsupported', hint: 'curl https://cursor.com/install -fsS | bash' };
    default: return { mode: 'unsupported', hint: null };
  }
}

function compareCliStatus(installedVersion: string | null, latestVersion: string | null): AcpCliUpdateStatus {
  if (!installedVersion || !latestVersion) return 'unknown';
  return compareVersions(latestVersion, installedVersion) > 0 ? 'update-available' : 'up-to-date';
}

function redactCliDiagnostic(raw: unknown, maxChars = ACP_MAX_OUTPUT_CHARS): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? '');
  const redacted = text
    .replace(/\b(?:Bearer|Basic)\s+\S+/giu, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/giu, '$1[REDACTED]@')
    .replace(/(\/\/(?:[^/\s]+\/)?:_authToken=)[^\s]+/giu, '$1[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|npm_[A-Za-z0-9]{16,})\b/gu, '[REDACTED]');
  const cleaned = sanitizeAcpDisplayText(redacted, Math.max(1, redacted.length));
  return cleaned.length <= maxChars ? cleaned : '…' + cleaned.slice(-(maxChars - 1));
}

export function createAcpService(deps: AcpServiceDeps) {
  const store = new AcpAgentStore(deps.profileDir);
  let resolvedAppendRecord: AppendPluginRecordFn | null = deps.appendRecord ?? null;
  const loadAppendRecord = createAppendPluginRecordLoader(deps.ctx, deps.appendRecord);

  async function ensureAppendRecord(): Promise<AppendPluginRecordFn | null> {
    if (!resolvedAppendRecord) {
      resolvedAppendRecord = await loadAppendRecord();
    }
    return resolvedAppendRecord;
  }
  const maxConcurrent = deps.maxConcurrent ?? ACP_DEFAULT_MAX_CONCURRENT;
  const warmPoolLimit = deps.warmPoolLimit ?? ACP_DEFAULT_WARM_POOL_LIMIT;
  const warmTtlMs = deps.warmTtlMs ?? ACP_DEFAULT_WARM_TTL_MS;
  const flushIntervalMs = deps.flushIntervalMs ?? ACP_FLUSH_INTERVAL_MS;
  const probeTimeoutMs = deps.probeTimeoutMs ?? 30_000;
  const steerSettleTimeoutMs = deps.steerSettleTimeoutMs ?? ACP_STEER_SETTLE_TIMEOUT_MS;

  const probeCache = new Map<string, ProbeTicket>();
  const probeCacheStore = new AcpProbeCacheStore(deps.profileDir);
  const persistedProbeCache = new Map<string, AcpPersistedProbeEntry>();
  const cliUpdateCache = new Map<string, { fingerprint: string; resolvedPath: string; info: AcpCliVersionInfo }>();
  const upgradingAgents = new Set<string>();
  const execVersion = deps.execVersion ?? runAcpCliCommand;
  const runUpgradeCommand = deps.runUpgradeCommand ?? runAcpCliCommand;
  const fetchImpl = deps.fetchImpl ?? ((url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => fetch(url, init));
  const resolveBinary = deps.resolveBinary ?? resolveAcpBinary;
  const realpathImpl = deps.realpathImpl ?? realpath;
  async function canonicalizeCliPath(resolvedPath: string | null): Promise<string | null> {
    if (!resolvedPath) return null;
    return realpathImpl(resolvedPath).catch(() => resolvedPath);
  }
  let persistedCacheLoaded = false;
  let persistedCachePromise: Promise<void> | null = null;
  const preLoadInvalidatedIds = new Set<string>();
  const preLoadInvalidatedRefs = new Set<string>();

  async function ensurePersistedCacheLoaded(): Promise<void> {
    if (persistedCacheLoaded) return;
    if (!persistedCachePromise) {
      persistedCachePromise = probeCacheStore.load().then((loadedMap) => {
        for (const [entryId, entry] of loadedMap) {
          if (preLoadInvalidatedIds.has(entryId)) continue;
          if (entry.credentialRefs.some((credRef) => preLoadInvalidatedRefs.has(credRef))) continue;
          if (!persistedProbeCache.has(entryId)) persistedProbeCache.set(entryId, entry);
          if (entry.cliVersion && entry.cliFingerprint && entry.resolvedPath) {
            cliUpdateCache.set(entryId, {
              fingerprint: entry.cliFingerprint, resolvedPath: entry.resolvedPath, info: entry.cliVersion,
            });
          }
        }
        persistedCacheLoaded = true;
      }).catch(() => {
        persistedCacheLoaded = true;
      }).finally(() => {
        persistedCachePromise = null;
      });
    }
    await persistedCachePromise;
  }

  const runs = new Map<string, InternalRunState>();
  const warmPool = new Map<string, WarmWorkerEntry>();
  const connBridges = new WeakMap<AcpClientConnection, AcpMcpBridgeHandle>();
  const activeBridges = new Set<AcpMcpBridgeHandle>();
  const activeProbes = new Set<ProbeTicket>();
  const activeWorkerTickets = new Set<WorkerTicket>();
  const stopCredentialUpdates = deps.ctx.on('credentials/reference-updated', ref => {
    preLoadInvalidatedRefs.add(ref);
    for (const ticket of activeProbes) {
      if (ticket.credentialRefs.includes(ref)) ticket.invalidated = true;
    }
    for (const [id, ticket] of probeCache) {
      if (ticket.credentialRefs.includes(ref)) probeCache.delete(id);
    }
    for (const [id, entry] of persistedProbeCache) {
      if (entry.credentialRefs.includes(ref)) persistedProbeCache.delete(id);
    }
    void probeCacheStore.deleteByCredentialRef(ref);
    for (const ticket of activeWorkerTickets) {
      // Active turns finish normally; an invalidated connection must not become reusable again.
      if (ticket.credentialRefs.includes(ref)) ticket.invalidated = true;
    }
    for (const [key, entry] of warmPool) {
      // Eviction detaches the worker synchronously, before its asynchronous close.
      if (entry.credentialRefs.includes(ref)) void evictWarmEntry(key);
    }
  });
  const streamSubscribers = new Set<() => void>();

  let globalRevision = 1;
  let configGeneration = 0;
  let streamBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
  let reservedSlots = 0;
  let disposed = false;

  async function closeBridgeForConn(conn: AcpClientConnection | null | undefined): Promise<void> {
    if (!conn) return;
    const bridge = connBridges.get(conn);
    if (!bridge) return;
    connBridges.delete(conn);
    activeBridges.delete(bridge);
    await bridge.close().catch(() => undefined);
  }

  function toSnapshot(
    run: InternalRunState,
    options?: { readonly includeThought?: boolean; readonly includePlan?: boolean },
  ): AcpRunSnapshot {
    const now = Date.now();
    const active = run.status === 'running' || run.status === 'waiting';
    return {
      runId: run.runId,
      acpSessionId: run.acpSessionId,
      childSessionId: run.childSessionId,
      parentSessionId: run.parentSessionId,
      anchorSeq: run.anchorSeq,
      agentId: run.agentId,
      agentName: run.agentName,
      emblem: run.emblem,
      title: run.title,
      cwd: run.cwd,
      status: run.status,
      ...(run.waitingKind ? { waitingKind: run.waitingKind } : {}),
      activityPhase: resolveActivityPhase(run),
      summary: run.summary,
      steps: snapshotSteps(run),
      outputTail: run.outputTail,
      outputTruncated: run.outputTruncated,
      ...(run.errorCode ? { errorCode: run.errorCode } : {}),
      ...(run.errorMessage ? { errorMessage: run.errorMessage } : {}),
      pendingPermission: run.pendingLatch ? { ...run.pendingLatch.view } : null,
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      lastEventAt: run.lastEventAt,
      ...(run.lastEventKind ? { lastEventKind: run.lastEventKind } : {}),
      eventCount: run.eventCount,
      ...(active ? { idleMs: Math.max(0, now - run.lastEventAt) } : {}),
      turnCount: run.turnCount,
      ...(run.stopReason ? { stopReason: run.stopReason } : {}),
      revision: run.revision,
      ...(run.usage ? { usage: { ...run.usage } } : {}),
      ...(options?.includeThought
        ? { thoughtTail: sanitizeAcpDisplayText(run.thoughtTail, ACP_MAX_THOUGHT_CHARS) }
        : {}),
      ...(options?.includePlan ? { plan: run.plan.map((entry) => ({ ...entry })) } : {}),
    };
  }

  function toDurablePayload(run: InternalRunState): AcpDurableRecordPayload {
    return {
      runId: run.runId,
      acpSessionId: run.acpSessionId,
      childSessionId: run.childSessionId,
      parentSessionId: run.parentSessionId,
      agentId: run.agentId,
      agentName: run.agentName,
      emblem: run.emblem,
      title: run.title,
      cwd: run.cwd,
      status: run.status,
      ...(run.waitingKind ? { waitingKind: run.waitingKind } : {}),
      activityPhase: resolveActivityPhase(run),
      summary: run.summary,
      steps: run.steps.slice(-ACP_MAX_STEPS).map((s) => ({ ...s })),
      outputTail: truncateTail(run.outputTail),
      outputTruncated: run.outputTruncated,
      ...(run.errorCode ? { errorCode: run.errorCode } : {}),
      ...(run.errorMessage ? { errorMessage: run.errorMessage } : {}),
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      lastEventAt: run.lastEventAt,
      ...(run.lastEventKind ? { lastEventKind: run.lastEventKind } : {}),
      eventCount: run.eventCount,
      turnCount: run.turnCount,
      ...(run.stopReason ? { stopReason: run.stopReason } : {}),
      ...(run.usage ? { usage: { ...run.usage } } : {}),
    };
  }

  function buildFrame(): AcpRunsStreamFrame {
    const ordered = [...runs.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 64)
      .map((run) => toSnapshot(run));
    return {
      type: 'snapshot',
      revision: globalRevision,
      runs: ordered,
    };
  }

  function notifyStreamNow(): void {
    if (streamBroadcastTimer) {
      clearTimeout(streamBroadcastTimer);
      streamBroadcastTimer = null;
    }
    for (const wake of streamSubscribers) {
      try {
        wake();
      } catch {
        // Ignore wake errors.
      }
    }
  }

  function scheduleStreamNotify(immediate: boolean): void {
    globalRevision += 1;
    if (immediate) {
      notifyStreamNow();
      return;
    }
    if (!streamBroadcastTimer) {
      streamBroadcastTimer = setTimeout(() => {
        streamBroadcastTimer = null;
        notifyStreamNow();
      }, 60);
    }
  }

  function notifyWaiters(run: InternalRunState): void {
    if (run.waiters.size === 0) return;
    const snap = toSnapshot(run);
    for (const wake of run.waiters) {
      try {
        wake(snap);
      } catch {
        // Ignore waiter errors.
      }
    }
  }

  function writeDurableMilestone(
    run: InternalRunState,
    type: typeof ACP_PLUGIN_RECORD_START | typeof ACP_PLUGIN_RECORD_UPDATE | typeof ACP_PLUGIN_RECORD_END,
  ): void {
    if (!run.parentSession || !resolvedAppendRecord) return;
    try {
      const seq = resolvedAppendRecord(run.parentSession, type, toDurablePayload(run));
      if (type === ACP_PLUGIN_RECORD_START && typeof seq === 'number' && Number.isFinite(seq)) {
        run.anchorSeq = seq;
      }
      run.lastDurableFlushAt = Date.now();
    } catch (err) {
      deps.ctx.logger?.warn?.('acp: failed to append durable session plugin record', {
        runId: run.runId,
        type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function flushDurableUpdate(run: InternalRunState, immediate: boolean, type: typeof ACP_PLUGIN_RECORD_UPDATE | typeof ACP_PLUGIN_RECORD_END = ACP_PLUGIN_RECORD_UPDATE): void {
    if (run.durableTimer && immediate) {
      clearTimeout(run.durableTimer);
      run.durableTimer = null;
    }
    if (immediate) {
      writeDurableMilestone(run, type);
      return;
    }
    const elapsed = Date.now() - run.lastDurableFlushAt;
    if (elapsed >= flushIntervalMs) {
      writeDurableMilestone(run, type);
      return;
    }
    if (!run.durableTimer) {
      const delay = Math.max(50, flushIntervalMs - elapsed);
      run.durableTimer = setTimeout(() => {
        run.durableTimer = null;
        writeDurableMilestone(run, ACP_PLUGIN_RECORD_UPDATE);
      }, delay);
    }
  }

  function pushStep(run: InternalRunState, step: AcpStepEntry): void {
    pushBoundedStep(run.steps, step, ACP_MAX_STEPS, run.seenStepIds);
  }

  function warmKeyOf(parentSessionId: string, agentId: string, acpSessionId: string): string {
    return `${parentSessionId}\0${agentId}\0${acpSessionId}`;
  }

  async function evictWarmEntry(key: string): Promise<void> {
    const entry = warmPool.get(key);
    if (!entry) return;
    warmPool.delete(key);
    clearTimeout(entry.timer);
    const closeBridge = closeBridgeForConn(entry.conn);
    const closeConn = entry.conn.close().catch(() => undefined);
    await Promise.all([closeBridge, closeConn]);
  }

  function parkWarmWorker(
    run: InternalRunState,
    conn: AcpClientConnection,
    ticket: CredentialTicket,
  ): void {
    const bridge = connBridges.get(conn);
    bridge?.setTurnActive(false);
    if (disposed || ticket.invalidated || !run.acpSessionId || !conn.isAlive) {
      void closeBridgeForConn(conn);
      void conn.close().catch(() => undefined);
      return;
    }
    const key = warmKeyOf(run.parentSessionId, run.agentId, run.acpSessionId);
    const prev = warmPool.get(key);
    if (prev) {
      warmPool.delete(key);
      clearTimeout(prev.timer);
      void closeBridgeForConn(prev.conn);
      void prev.conn.close();
    }
    while (warmPool.size >= warmPoolLimit) {
      let oldestKey: string | null = null;
      let oldestTime = Infinity;
      for (const [k, v] of warmPool) {
        if (v.lastUsedAt < oldestTime) {
          oldestTime = v.lastUsedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      void evictWarmEntry(oldestKey);
    }
    const timer = setTimeout(() => {
      void evictWarmEntry(key);
    }, warmTtlMs);
    timer.unref?.();
    conn.setHandlers({
      onUnexpectedClose: () => {
        void evictWarmEntry(key);
      },
    });
    warmPool.set(key, {
      key,
      parentSessionId: run.parentSessionId,
      agentId: run.agentId,
      acpSessionId: run.acpSessionId,
      runId: run.runId,
      conn,
      credentialRefs: ticket.credentialRefs,
      capabilities: conn.capabilities,
      ...(bridge ? { bridgePolicyFingerprint: bridge.policyFingerprint } : {}),
      timer,
      lastUsedAt: Date.now(),
    });
  }

  function trackWorkerTicket(agentId: string): WorkerTicket {
    const ticket: WorkerTicket = { agentId, credentialRefs: [] };
    activeWorkerTickets.add(ticket);
    return ticket;
  }

  async function invalidateWorkersForAgent(agentId: string): Promise<void> {
    for (const ticket of activeWorkerTickets) {
      if (ticket.agentId === agentId) ticket.invalidated = true;
    }
    const ops: Promise<void>[] = [];
    for (const [k, entry] of warmPool) {
      if (entry.agentId === agentId) {
        ops.push(evictWarmEntry(k));
      }
    }
    await Promise.allSettled(ops);
  }

  function takeWarmWorker(parentSessionId: string, agentId: string, acpSessionId: string): WarmWorkerEntry | null {
    const key = warmKeyOf(parentSessionId, agentId, acpSessionId);
    const entry = warmPool.get(key);
    if (!entry) return null;
    warmPool.delete(key);
    clearTimeout(entry.timer);
    if (!entry.conn.isAlive) {
      void closeBridgeForConn(entry.conn);
      void entry.conn.close();
      return null;
    }
    return entry;
  }

  async function inspectCredentialRef(rawRef: string): Promise<AcpInspectCredentialRefResult> {
    const ref = typeof rawRef === 'string' ? rawRef.trim() : '';
    if (!ref || !ACP_CREDENTIAL_REF_RE.test(ref)) {
      return { ref, valid: false, configured: false, writable: false };
    }
    const creds = deps.credentials();
    if (!creds || typeof creds.describe !== 'function') {
      return { ref, valid: true, configured: false, writable: false };
    }
    try {
      const info = await creds.describe(ref);
      return {
        ref,
        valid: true,
        configured: info?.configured === true,
        writable: info?.writable === true,
      };
    } catch {
      return { ref, valid: true, configured: false, writable: false };
    }
  }

  async function resolveAgentSecretsOrThrow(agent: AcpAgentConfig): Promise<Record<string, string>> {
    return resolveAcpAgentSecrets(deps.credentials(), agent);
  }

  function connectAgent(agent: AcpAgentConfig, command: string, cwd: string, secrets: Record<string, string>) {
    return new AcpClientConnection({
      command, configuredCommand: agent.command, agentId: agent.id, profileDir: deps.profileDir(),
      args: agent.args, cwd, env: agent.env, secrets,
      // Cordis get() is the same optional lookup used by the launch-environment SDK, not a hard inject.
      launchEnvironment: deps.ctx.get('launchEnvironment' as never) as AcpLaunchEnvironment | undefined,
      graceEofMs: deps.graceEofMs, graceTermMs: deps.graceTermMs,
    });
  }

  async function persistAgentObservation(
    agent: AcpAgentConfig,
    resolvedPath: string | null,
    credentialRefs: readonly string[],
    state: AcpProbeState,
    existingTicket?: ProbeTicket,
  ): Promise<void> {
    if (disposed || !resolvedPath) return;
    const fingerprint = computeAcpAgentFingerprint(agent, resolvedPath, []);
    const cachedCli = cliUpdateCache.get(agent.id);
    const cliFingerprint = computeAcpCliFingerprint(agent.id, resolvedPath);
    const entry: AcpPersistedProbeEntry = {
      fingerprint,
      credentialRefs: [...new Set(credentialRefs)].sort(),
      resolvedPath,
      state,
      ...(cachedCli?.fingerprint === cliFingerprint && cachedCli.resolvedPath === resolvedPath
        ? { cliFingerprint, cliVersion: cachedCli.info } : {}),
    };
    persistedProbeCache.set(agent.id, entry);
    const current = probeCache.get(agent.id);
    if (existingTicket) {
      if (current === existingTicket) {
        existingTicket.observation = { path: resolvedPath, fingerprint, state };
      }
    } else if (!current || !activeProbes.has(current)) {
      probeCache.set(agent.id, {
        credentialRefs: entry.credentialRefs,
        observation: { path: resolvedPath, fingerprint, state },
      });
    }
    await probeCacheStore.setEntry(agent.id, entry);
  }

  function currentCliVersion(
    agent: AcpAgentConfig,
    resolvedPath: string,
    installedVersion: string | null,
    canonicalPath: string | null = resolvedPath,
  ): AcpCliVersionInfo {
    const recipe = cliUpgradeSummary(agent.id, canonicalPath);
    const fingerprint = computeAcpCliFingerprint(agent.id, resolvedPath);
    const cached = cliUpdateCache.get(agent.id);
    const matched = cached?.fingerprint === fingerprint && cached.resolvedPath === resolvedPath ? cached.info : undefined;
    const latestVersion = matched?.latestVersion ?? null;
    const preserved = matched?.updateStatus === 'error' || matched?.updateStatus === 'manual';
    return {
      installedVersion,
      latestVersion,
      updateStatus: matched && preserved ? matched.updateStatus : compareCliStatus(installedVersion, latestVersion),
      upgradeMode: recipe.mode,
      upgradeHint: recipe.hint,
      checkedAt: matched?.checkedAt ?? null,
      checkCode: matched?.updateStatus === 'error' ? matched.checkCode : null,
      checkDetail: matched?.updateStatus === 'error' ? matched.checkDetail : null,
    };
  }

  async function readActiveCliVersion(agent: AcpAgentConfig, resolvedPath: string): Promise<string | null> {
    const passive = await readPassiveAcpCliVersion(agent.id, resolvedPath);
    if (passive) return passive;
    try {
      const result = await execVersion(resolvedPath, ['--version'], { shell: false, timeout: 4_000 });
      return extractAcpCliVersion(`${result.stdout}\n${result.stderr}`);
    } catch {
      // Version fallback is supplementary; an unreadable local version stays unknown.
      return null;
    }
  }

  async function persistCliVersion(
    agent: AcpAgentConfig,
    resolvedPath: string,
    info: AcpCliVersionInfo,
  ): Promise<void> {
    if (disposed) return;
    const cliFingerprint = computeAcpCliFingerprint(agent.id, resolvedPath);
    cliUpdateCache.set(agent.id, { fingerprint: cliFingerprint, resolvedPath, info });
    const prior = persistedProbeCache.get(agent.id);
    const entry: AcpPersistedProbeEntry = {
      fingerprint: computeAcpAgentFingerprint(agent, resolvedPath, []),
      credentialRefs: prior?.credentialRefs ?? agent.credentialBindings.map(binding => binding.credentialRef),
      resolvedPath,
      state: prior?.resolvedPath === resolvedPath ? prior.state : uncheckedProbe('unverified'),
      cliFingerprint,
      cliVersion: info,
    };
    persistedProbeCache.set(agent.id, entry);
    await probeCacheStore.setEntry(agent.id, entry);
  }

  async function buildAgentView(agent: AcpAgentConfig): Promise<AcpAgentView> {
    await ensurePersistedCacheLoaded();
    const preset = getBuiltInAcpPreset(agent.id);
    const detected = await resolveBinary(agent.command, { agentId: agent.id });
    const credentialBindings: AcpCredentialBindingView[] = [];
    const danglingRefs: string[] = [];
    for (const binding of agent.credentialBindings) {
      const inspected = await inspectCredentialRef(binding.credentialRef);
      const dangling = !inspected.configured;
      if (dangling) danglingRefs.push(binding.credentialRef);
      credentialBindings.push({
        envVar: binding.envVar,
        credentialRef: binding.credentialRef,
        configured: inspected.configured,
        dangling,
        writable: inspected.writable,
      });
    }
    const fingerprint = computeAcpAgentFingerprint(agent, detected.resolvedPath, danglingRefs);
    const slot = probeCache.get(agent.id);
    if (slot?.observation && slot.observation.fingerprint !== fingerprint) {
      slot.observation = undefined;
    }
    const persisted = persistedProbeCache.get(agent.id);
    if (persisted && persisted.fingerprint !== fingerprint) {
      persistedProbeCache.delete(agent.id);
    }
    const matchedPersisted = persisted && persisted.fingerprint === fingerprint ? persisted.state : undefined;
    const rawState = slot?.observation?.state ?? matchedPersisted ?? (detected.found
      ? danglingRefs.length ? uncheckedProbe('failed', 'ACP_CREDENTIAL_DANGLING') : uncheckedProbe('unverified')
      : uncheckedProbe('missing'));
    const state: AcpProbeState = {
      ...rawState,
      lastError: rawState.lastError ?? null,
      recoveryHint: rawState.recoveryHint ?? acpRecoveryHintFor(rawState.probeCode, rawState.readiness),
    };
    const [installedVersion, canonicalPath] = detected.resolvedPath
      ? await Promise.all([
          readPassiveAcpCliVersion(agent.id, detected.resolvedPath),
          canonicalizeCliPath(detected.resolvedPath),
        ])
      : [null, null];
    return {
      ...agent,
      aliases: [...(agent.aliases ?? [])],
      credentialBindings,
      recommendedCredentials: preset ? [...preset.recommendedCredentials] : [],
      installHints: preset ? [...preset.installHints] : [],
      detected: detected.found,
      resolvedCommand: detected.resolvedPath,
      detectedSource: detected.source,
      hasDanglingCredentials: danglingRefs.length > 0,
      danglingRefs,
      ...state,
      probe: legacyProbeStatus(state.readiness),
      probeMessage: state.probeDetail ?? (state.readiness === 'ready' ? 'ACP session created successfully.' : null),
      ...(detected.resolvedPath ? { cliVersion: currentCliVersion(agent, detected.resolvedPath, installedVersion, canonicalPath) } : {}),
    };
  }

  async function catalog(): Promise<AcpAgentsCatalog> {
    const loaded = await store.load();
    const agents: AcpAgentView[] = [];
    const refNames = new Set<string>();
    for (const preset of ACP_BUILT_IN_PRESETS) {
      for (const r of preset.recommendedCredentials) refNames.add(r);
    }
    for (const agent of loaded.state.agents) {
      for (const b of agent.credentialBindings) refNames.add(b.credentialRef);
      agents.push(await buildAgentView(agent));
    }
    const knownCredentialRefs: AcpCredentialTargetInfo[] = [];
    for (const ref of [...refNames].sort()) {
      const info = await inspectCredentialRef(ref);
      knownCredentialRefs.push({
        ref: info.ref,
        configured: info.configured,
        writable: info.writable,
      });
    }
    const bridgeCaps = inspectAvailableBridgeCapabilities(deps.ctx, deps.knownMcpServers?.());
    return {
      available: loaded.ok,
      code: loaded.code,
      ...(loaded.message ? { message: loaded.message } : {}),
      settings: loaded.state.settings,
      agents,
      knownCredentialRefs,
      availableBridgeTools: bridgeCaps.availableBridgeTools,
      availableBridgeMcpServers: bridgeCaps.availableBridgeMcpServers,
    };
  }

  async function saveAgent(rawAgent: AcpAgentConfig): Promise<AcpAgentSaveResult> {
    try {
      const saved = await store.saveAgent(rawAgent);
      configGeneration += 1;
      preLoadInvalidatedIds.add(saved.id);
      probeCache.delete(saved.id);
      persistedProbeCache.delete(saved.id);
      cliUpdateCache.delete(saved.id);
      await invalidateWorkersForAgent(saved.id);
      await probeCacheStore.deleteEntry(saved.id);
      return {
        ok: true,
        agent: await buildAgentView(saved),
      };
    } catch (err) {
      if (err instanceof AcpStoreError) {
        return { ok: false, code: err.code, message: err.message };
      }
      return {
        ok: false,
        code: 'ACP_SAVE_FAILED',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function deleteAgent(rawId: string): Promise<AcpAgentDeleteResult> {
    try {
      await store.deleteAgent(rawId);
      configGeneration += 1;
      const id = rawId.trim();
      preLoadInvalidatedIds.add(id);
      probeCache.delete(id);
      persistedProbeCache.delete(id);
      cliUpdateCache.delete(id);
      await invalidateWorkersForAgent(id);
      await probeCacheStore.deleteEntry(id);
      return { ok: true };
    } catch (err) {
      if (err instanceof AcpStoreError) {
        return { ok: false, code: err.code, message: err.message };
      }
      return {
        ok: false,
        code: 'ACP_DELETE_FAILED',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function updateSettings(patch: AcpSettingsUpdateRequest): Promise<AcpSettingsUpdateResult> {
    try {
      const next = await store.updateSettings(patch);
      configGeneration += 1;
      if (patch.mcpBridge !== undefined) {
        const nextFingerprint = computeBridgePolicyFingerprint(next.mcpBridge);
        for (const ticket of activeWorkerTickets) {
          ticket.invalidated = true;
        }
        const evictions: Promise<void>[] = [];
        for (const [k, entry] of warmPool) {
          if (entry.bridgePolicyFingerprint !== undefined && entry.bridgePolicyFingerprint !== nextFingerprint) {
            evictions.push(evictWarmEntry(k));
          } else if (entry.bridgePolicyFingerprint === undefined && next.mcpBridge.enabled) {
            evictions.push(evictWarmEntry(k));
          }
        }
        await Promise.allSettled(evictions);
      }
      return { ok: true, settings: next };
    } catch (err) {
      if (err instanceof AcpStoreError) {
        return { ok: false, code: err.code, message: err.message };
      }
      return {
        ok: false,
        code: 'ACP_SETTINGS_FAILED',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const CLI_UPDATE_TTL_MS = 24 * 60 * 60 * 1000;
  const CLI_REMOTE_SOURCES: Readonly<Record<string, { url: string; field: 'version' | 'tag_name' }>> = {
    'claude-code': { url: 'https://registry.npmjs.org/@agentclientprotocol%2Fclaude-agent-acp/latest', field: 'version' },
    codex: { url: 'https://registry.npmjs.org/@agentclientprotocol%2Fcodex-acp/latest', field: 'version' },
    opencode: { url: 'https://api.github.com/repos/anomalyco/opencode/releases/latest', field: 'tag_name' },
  };

  async function fetchLatestCliVersion(agentId: string): Promise<string> {
    const source = CLI_REMOTE_SOURCES[agentId];
    if (!source) throw new AcpServiceError('ACP_CLI_CHECK_INVALID', 'No remote version source is declared for this assistant.');
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 10_000);
    timer.unref?.();
    try {
      const response = await fetchImpl(source.url, {
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'omnisurge-dsh-suite' },
      });
      if (!response.ok || response.status < 200 || response.status >= 300) {
        throw new AcpServiceError('ACP_CLI_CHECK_HTTP_' + response.status, 'Version endpoint returned HTTP ' + response.status + '.');
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new AcpServiceError('ACP_CLI_CHECK_INVALID', 'Version endpoint returned invalid JSON.');
      }
      const record = asObject(payload);
      const rawVersion = record?.[source.field];
      const latest = typeof rawVersion === 'string'
        ? source.field === 'tag_name' ? rawVersion.replace(/^v/u, '') : rawVersion.trim()
        : null;
      if (!isAcpCliVersion(latest)) {
        throw new AcpServiceError('ACP_CLI_CHECK_INVALID', 'Version endpoint did not return a valid semantic version.');
      }
      return latest;
    } catch (error) {
      if (error instanceof AcpServiceError) throw error;
      if (timedOut) throw new AcpServiceError('ACP_CLI_CHECK_TIMEOUT', 'Version endpoint timed out.');
      throw new AcpServiceError('ACP_CLI_CHECK_NETWORK', redactCliDiagnostic(error, 512) || 'Version endpoint is unreachable.');
    } finally {
      clearTimeout(timer);
    }
  }

  async function checkAcpCliUpdates(request: AcpCheckCliUpdatesRequest = {}): Promise<AcpCheckCliUpdatesResult> {
    await ensurePersistedCacheLoaded();
    const checkedAt = Date.now();
    const loaded = await store.load();
    if (!loaded.ok) {
      return { ok: false, checkedAt, results: {}, code: loaded.code ?? 'ACP_STORE_CORRUPT', message: loaded.message };
    }
    const generation = configGeneration;
    const requested = request.ids === undefined ? null : new Set(request.ids);
    const agents = loaded.state.agents.filter(agent => requested === null || requested.has(agent.id));
    const entries = await Promise.all(agents.map(async (agent): Promise<readonly [string, AcpCliVersionInfo]> => {
      const detected = await resolveBinary(agent.command, { agentId: agent.id });
      const path = detected.resolvedPath;
      const canonicalPath = await canonicalizeCliPath(path);
      const recipe = cliUpgradeSummary(agent.id, canonicalPath);
      if (!path) {
        return [agent.id, {
          installedVersion: null, latestVersion: null, updateStatus: 'unknown', upgradeMode: recipe.mode,
          upgradeHint: recipe.hint, checkedAt, checkCode: null, checkDetail: null,
        }];
      }
      const passive = await readPassiveAcpCliVersion(agent.id, path);
      const fingerprint = computeAcpCliFingerprint(agent.id, path);
      const cached = cliUpdateCache.get(agent.id);
      const age = cached ? checkedAt - (cached.info.checkedAt ?? 0) : Infinity;
      if (!forceRequest(request) && cached?.fingerprint === fingerprint && cached.resolvedPath === path &&
        cached.info.checkedAt !== null && age >= 0 && age < CLI_UPDATE_TTL_MS) {
        return [agent.id, currentCliVersion(agent, path, passive ?? cached.info.installedVersion, canonicalPath)];
      }
      const installedVersion = passive ?? await readActiveCliVersion(agent, path);
      let info: AcpCliVersionInfo;
      if (!CLI_REMOTE_SOURCES[agent.id]) {
        info = {
          installedVersion, latestVersion: null, updateStatus: 'manual', upgradeMode: recipe.mode,
          upgradeHint: recipe.hint, checkedAt, checkCode: null, checkDetail: null,
        };
      } else {
        try {
          const latestVersion = await fetchLatestCliVersion(agent.id);
          info = {
            installedVersion, latestVersion, updateStatus: compareCliStatus(installedVersion, latestVersion),
            upgradeMode: recipe.mode, upgradeHint: recipe.hint, checkedAt, checkCode: null, checkDetail: null,
          };
        } catch (error) {
          const code = error instanceof AcpServiceError ? error.code : 'ACP_CLI_CHECK_NETWORK';
          info = {
            installedVersion, latestVersion: null, updateStatus: 'error', upgradeMode: recipe.mode,
            upgradeHint: recipe.hint, checkedAt, checkCode: code,
            checkDetail: redactCliDiagnostic(error, 1024) || code,
          };
        }
      }
      if (!disposed && configGeneration === generation) await persistCliVersion(agent, path, info);
      return [agent.id, info];
    }));
    const results = Object.fromEntries(entries);
    const failed = Object.values(results).some(info => info.updateStatus === 'error');
    return {
      ok: !failed, checkedAt, results,
      ...(failed ? { code: 'ACP_CLI_CHECK_FAILED', message: 'One or more CLI update checks failed.' } : {}),
    };
  }

  function forceRequest(request: AcpCheckCliUpdatesRequest): boolean {
    return request.force === true;
  }

  async function findUpgradeExecutable(name: string, siblingDir?: string, allowPath = true): Promise<string | null> {
    if (siblingDir) {
      const sibling = await resolveBinary(join(siblingDir, name), { usePresetCandidates: false });
      if (sibling.resolvedPath) return sibling.resolvedPath;
    }
    if (!allowPath) return null;
    return (await resolveBinary(name, { usePresetCandidates: false })).resolvedPath;
  }

  async function resolveUpgradeRecipe(
    agent: AcpAgentConfig,
    resolvedPath: string,
    canonicalPath: string | null,
  ): Promise<{ command: string; args: readonly string[]; hint: string } | { code: string; hint: string | null }> {
    if (!agent.builtIn) return { code: 'ACP_CLI_UPGRADE_UNSUPPORTED', hint: null };
    if (agent.id === 'claude-code' || agent.id === 'codex') {
      const pkg = agent.id === 'claude-code' ? '@agentclientprotocol/claude-agent-acp' : '@agentclientprotocol/codex-acp';
      const hint = 'npm install -g ' + pkg + '@latest';
      const npm = await findUpgradeExecutable('npm', dirname(resolvedPath));
      return npm ? { command: npm, args: ['install', '-g', pkg + '@latest'], hint } : { code: 'ACP_CLI_UPGRADE_MANUAL_ONLY', hint };
    }
    if (agent.id === 'opencode') {
      const layout = classifyOpencodeInstall(canonicalPath);
      if (layout === 'npm') {
        const canonicalDir = canonicalPath ? dirname(canonicalPath) : undefined;
        const npm = await findUpgradeExecutable('npm', dirname(resolvedPath), false)
          ?? (canonicalDir && canonicalDir !== dirname(resolvedPath)
            ? await findUpgradeExecutable('npm', canonicalDir, false)
            : null);
        return npm ? { command: npm, args: ['install', '-g', '@opencode/cli@latest'], hint: 'npm install -g @opencode/cli@latest' }
          : { code: 'ACP_CLI_UPGRADE_MANUAL_ONLY', hint: 'npm install -g @opencode/cli@latest' };
      }
      if (layout === 'homebrew') {
        const brew = await findUpgradeExecutable('brew', dirname(resolvedPath));
        return brew ? { command: brew, args: ['upgrade', 'opencode'], hint: 'brew upgrade opencode' }
          : { code: 'ACP_CLI_UPGRADE_MANUAL_ONLY', hint: 'brew upgrade opencode' };
      }
      return { code: 'ACP_CLI_UPGRADE_MANUAL_ONLY', hint: 'brew upgrade opencode' };
    }
    if (agent.id === 'devin') return { command: resolvedPath, args: ['update'], hint: 'devin update' };
    return { code: 'ACP_CLI_UPGRADE_UNSUPPORTED', hint: cliUpgradeSummary(agent.id, canonicalPath).hint };
  }

  async function upgradeAcpCli(request: AcpUpgradeCliRequest): Promise<AcpUpgradeCliResult> {
    const id = typeof request.id === 'string' ? request.id.trim() : '';
    if (upgradingAgents.has(id)) {
      return { ok: false, id, previousVersion: null, currentVersion: null, code: 'ACP_CLI_UPGRADE_IN_PROGRESS', message: 'This CLI upgrade is already running.' };
    }
    upgradingAgents.add(id);
    try {
      await ensurePersistedCacheLoaded();
      const loaded = await store.load();
      const agent = loaded.ok ? loaded.state.agents.find(item => item.id === id) : undefined;
      if (!agent) return { ok: false, id, previousVersion: null, currentVersion: null, code: 'ACP_AGENT_NOT_FOUND', message: 'ACP agent was not found.' };
      const generation = configGeneration;
      const detected = await resolveBinary(agent.command, { agentId: agent.id });
      const path = detected.resolvedPath;
      if (!path) return { ok: false, id, previousVersion: null, currentVersion: null, code: 'ACP_BINARY_NOT_FOUND', message: 'CLI executable was not found.' };
      const canonicalPath = await canonicalizeCliPath(path);
      const previousVersion = await readPassiveAcpCliVersion(agent.id, path) ?? await readActiveCliVersion(agent, path);
      const previousInfo = currentCliVersion(agent, path, previousVersion, canonicalPath);
      const recipe = await resolveUpgradeRecipe(agent, path, canonicalPath);
      if ('code' in recipe) {
        return {
          ok: false, id, previousVersion, currentVersion: previousVersion, cliVersion: previousInfo,
          code: recipe.code, message: recipe.hint ? 'Run the documented manual command instead: ' + recipe.hint : 'This CLI cannot be upgraded by the plugin.',
        };
      }

      let commandResult: AcpCliCommandResult;
      let commandError: unknown = null;
      try {
        commandResult = await runUpgradeCommand(recipe.command, recipe.args, { shell: false, timeout: 180_000 });
      } catch (error) {
        commandError = error;
        commandResult = { code: null, stdout: '', stderr: redactCliDiagnostic(error, 1024) };
      }
      const output = redactCliDiagnostic([commandResult.stdout, commandResult.stderr].filter(Boolean).join('\n')) ||
        (commandError ? redactCliDiagnostic(commandError) : '');
      const failureCode = commandResult.timedOut ? 'ACP_CLI_UPGRADE_TIMEOUT'
        : commandResult.code === 0 && !commandError ? null : 'ACP_CLI_UPGRADE_FAILED';

      probeCache.delete(id);
      persistedProbeCache.delete(id);
      cliUpdateCache.delete(id);
      preLoadInvalidatedIds.add(id);
      await probeCacheStore.deleteEntry(id);
      await invalidateWorkersForAgent(id);
      await deps.onCliMutated?.(id);
      const currentVersion = await readActiveCliVersion(agent, path);
      const nextCanonicalPath = await canonicalizeCliPath(path);
      const nextRecipe = cliUpgradeSummary(agent.id, nextCanonicalPath);
      const hasRemoteSource = Boolean(CLI_REMOTE_SOURCES[agent.id]);
      const cliVersion: AcpCliVersionInfo = {
        installedVersion: currentVersion,
        latestVersion: hasRemoteSource ? previousInfo.latestVersion : null,
        updateStatus: !hasRemoteSource
          ? 'manual'
          : failureCode && previousInfo.updateStatus === 'error'
            ? 'error'
            : compareCliStatus(currentVersion, previousInfo.latestVersion),
        upgradeMode: nextRecipe.mode,
        upgradeHint: nextRecipe.hint,
        checkedAt: previousInfo.checkedAt,
        checkCode: hasRemoteSource && failureCode && previousInfo.updateStatus === 'error' ? previousInfo.checkCode : null,
        checkDetail: hasRemoteSource && failureCode && previousInfo.updateStatus === 'error' ? previousInfo.checkDetail : null,
      };
      if (!disposed && configGeneration === generation) await persistCliVersion(agent, path, cliVersion);
      if (failureCode) {
        return {
          ok: false, id, previousVersion, currentVersion, cliVersion, code: failureCode,
          message: commandResult.timedOut ? 'CLI upgrade timed out.' : 'CLI upgrade command failed.', diagnostic: output || failureCode,
        };
      }
      return { ok: true, id, previousVersion, currentVersion, cliVersion, diagnostic: output || undefined };
    } catch (error) {
      return {
        ok: false, id, previousVersion: null, currentVersion: null,
        code: error instanceof AcpServiceError ? error.code : 'ACP_CLI_UPGRADE_FAILED',
        message: 'CLI upgrade could not be completed.', diagnostic: redactCliDiagnostic(error),
      };
    } finally {
      upgradingAgents.delete(id);
    }
  }

  async function probeAgent(rawId: string, previewModel?: string): Promise<AcpProbeAgentResult> {
    await ensurePersistedCacheLoaded();
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    const preview = previewModel !== undefined;
    let state = uncheckedProbe('failed');
    let path: string | null = null;
    let source: AcpBinarySource | null = null;
    let conn: AcpClientConnection | undefined;
    let secrets: Record<string, string> = {};
    let stage: 'startup' | 'authentication' | 'session' | 'options' = 'startup';
    let resolvedAgent: AcpAgentConfig | null = null;
    let cliVersion: AcpCliVersionInfo | undefined;
    const validId = ACP_AGENT_ID_RE.test(id);
    const previous = !preview ? probeCache.get(id) : undefined;
    const ticket: ProbeTicket = { credentialRefs: previous?.credentialRefs ?? [], observation: previous?.observation };
    // Only the current standard ticket can publish; active previews can be invalidated but never populate the cache.
    if (!disposed && validId) {
      activeProbes.add(ticket);
      if (!preview) probeCache.set(id, ticket);
    }
    try {
      if (disposed) throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');
      if (!validId) throw new AcpServiceError('ACP_AGENT_NOT_FOUND', 'ACP agent was not found.');
      if (preview && !isAcpSelectionId(previewModel)) {
        throw new AcpServiceError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid preview model identifier.');
      }
      const loaded = await store.load();
      if (!loaded.ok) throw new AcpServiceError(loaded.code ?? 'ACP_STORE_CORRUPT', loaded.message ?? 'ACP store unavailable.');
      const agent = loaded.state.agents.find(item => item.id === id);
      if (!agent) throw new AcpServiceError('ACP_AGENT_NOT_FOUND', 'ACP agent was not found.');
      resolvedAgent = agent;
      ticket.credentialRefs = agent.credentialBindings.map(binding => binding.credentialRef);
      const detected = await resolveBinary(agent.command, { agentId: agent.id });
      path = detected.resolvedPath;
      source = detected.source;
      if (!path) throw new AcpServiceError('ACP_BINARY_NOT_FOUND', 'Command was not found on PATH or standard install locations.');
      const [activeVersion, canonicalPath] = await Promise.all([
        readActiveCliVersion(agent, path),
        canonicalizeCliPath(path),
      ]);
      cliVersion = currentCliVersion(agent, path, activeVersion, canonicalPath);
      await persistCliVersion(agent, path, cliVersion);
      secrets = await resolveAgentSecretsOrThrow(agent);
      if (disposed) throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');

      const cwd = tmpdir();
      conn = connectAgent(agent, path, cwd, secrets);
      ticket.connection = conn;
      const deadline = Date.now() + probeTimeoutMs;
      const remaining = () => Math.max(1, deadline - Date.now());
      await conn.start();
      const init = await conn.initialize({ timeoutMs: remaining() });
      state = { ...state, protocolVersion: init.protocolVersion, capabilities: init.capabilities, authMethods: init.authMethods };
      const method = apiKeyMethod(init, secrets);
      if (method) {
        stage = 'authentication';
        await conn.authenticate(method, remaining());
      }
      stage = 'session';
      const session = await conn.newSession(cwd, remaining());
      state = {
        ...state,
        readiness: 'ready',
        discoveredOptions: session.configOptions,
        lastError: null,
        recoveryHint: null,
      };

      stage = 'options';
      const model = optionForKind(session.configOptions, 'model');
      const modelId = model?.id ?? 'model';
      const saved = agent.defaultConfigOptions?.[modelId] ?? agent.defaultModel;
      const target = preview ? previewModel : saved;
      if (preview && !model && conn.hasConfigCatalogue) {
        throw new AcpServiceError('ACP_CONFIG_OPTION_UNAVAILABLE', 'The assistant does not advertise a model selector.');
      }
      if (typeof target === 'string' && (preview || (model ? optionAcceptsValue(model, target) : !conn.hasConfigCatalogue))) {
        state = {
          ...state,
          discoveredOptions: await conn.setConfigOption(session.sessionId,
            modelId, target, remaining(), model?.fallbackKind ?? 'model'),
        };
      }
    } catch (err) {
      const code = disposed ? 'ACP_DISPOSED'
        : err instanceof AcpProtocolError || err instanceof AcpServiceError || err instanceof AcpStoreError ? err.code : 'ACP_PROBE_FAILED';
      const message = err instanceof Error ? err.message : String(err);
      const detail = conn ? conn.redact(message) : redactAcpSecrets(message, Object.values(secrets));
      const authFailure = code !== 'ACP_DISPOSED' && stage !== 'options' &&
        (code === 'ACP_AUTH_REQUIRED' || ((stage === 'session' || stage === 'authentication' || Boolean(conn)) && isAuthenticationFailure(code, detail)));
      const probeCode = authFailure ? 'ACP_AUTH_REQUIRED' : code;
      const strippedDetail = stripAcpCodePrefix(probeCode, stripAcpCodePrefix(code, detail)) ?? detail;
      const sanitizedDetail = sanitizeAcpDisplayText(strippedDetail, ACP_MAX_OUTPUT_CHARS);
      const readiness: AcpReadiness = code === 'ACP_DISPOSED' ? 'failed'
        : stage === 'options' ? 'ready'
          : !path && code === 'ACP_BINARY_NOT_FOUND' ? 'missing'
            : authFailure ? 'auth_required'
              : stage === 'session' || stage === 'authentication' ? 'unreachable'
                : 'failed';
      const errorAt = Date.now();
      state = {
        ...state,
        readiness,
        probeCode,
        ...(stage === 'options' && conn ? { discoveredOptions: conn.discoveredOptions } : {}),
        probeDetail: sanitizedDetail,
        lastError: { code: probeCode, message: sanitizedDetail, at: errorAt, source: 'probe' },
        recoveryHint: acpRecoveryHintFor(probeCode, readiness),
      };
    } finally {
      // Cleanup must not hide the probe's classified fault.
      if (conn) await conn.close().catch(() => undefined);
      ticket.connection = undefined;
      activeProbes.delete(ticket);
    }

    if (ticket.invalidated) {
      state = {
        ...uncheckedProbe(path ? 'unverified' : 'missing', 'ACP_PROBE_INVALIDATED'),
        probeDetail: 'An assistant credential changed during this check. Run a new check.',
      };
    } else {
      state = {
        ...state,
        probedAt: Date.now(),
        lastError: state.lastError ?? null,
        recoveryHint: state.recoveryHint ?? acpRecoveryHintFor(state.probeCode, state.readiness),
      };
      if (!preview && probeCache.get(id) === ticket && !disposed) {
        if (resolvedAgent) {
          const danglingRefs = state.probeCode === 'ACP_CREDENTIAL_DANGLING'
            ? resolvedAgent.credentialBindings.map(b => b.credentialRef)
            : [];
          const fingerprint = computeAcpAgentFingerprint(resolvedAgent, path, danglingRefs);
          ticket.observation = { path, fingerprint, state };
          if (path !== null && state.probeCode !== 'ACP_CREDENTIAL_DANGLING' && state.probeCode !== 'ACP_DISPOSED') {
            await persistAgentObservation(resolvedAgent, path, ticket.credentialRefs, state, ticket);
          }
        } else {
          probeCache.delete(id);
        }
      }
    }
    return {
      ...state,
      id: validId ? id : '',
      probe: legacyProbeStatus(state.readiness),
      ok: state.readiness === 'ready' && (!preview || state.probeCode === null),
      ...(state.probeCode ? { code: state.probeCode } : {}),
      message: state.probeDetail ?? 'ACP session created successfully.',
      detected: path !== null,
      resolvedCommand: path,
      detectedSource: source,
      ...(cliVersion ? { cliVersion } : {}),
    };
  }

  function applySessionUpdate(
    run: InternalRunState,
    params: Record<string, unknown>,
    redact: (text: string) => string,
  ): boolean {
    if (run.cancelling || run.status === 'stopped') return false;
    const rawUpdate = asObject(params.update) ?? params;
    const kind = typeof rawUpdate.sessionUpdate === 'string' ? rawUpdate.sessionUpdate : '';
    const now = Date.now();

    let meaningful = false;
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const projected = applyAcpToolCallUpdate({
        eventKind: kind,
        rawUpdate,
        steps: run.steps,
        seenStepIds: run.seenStepIds,
        redact,
        sanitizeDisplayText: sanitizeAcpDisplayText,
        now,
      });
      if (!projected.applied) {
        return false;
      }
      run.activityPhase = 'tool';
      meaningful = true;
      if (projected.summary !== undefined) {
        run.summary = projected.summary;
      }
    }

    run.lastEventAt = now;
    run.lastEventKind = sanitizeAcpDisplayText(redact(kind), 40) || undefined;
    run.eventCount += 1;
    if (kind === 'agent_thought_chunk' || kind === 'plan') run.activityPhase = 'thinking';
    else if (kind === 'agent_message_chunk') run.activityPhase = 'responding';

    if (kind === 'agent_message_chunk') {
      const content = asObject(rawUpdate.content);
      const rawChunk = typeof content?.text === 'string'
        ? content.text
        : typeof rawUpdate.text === 'string'
          ? rawUpdate.text
          : '';
      const chunkText = redact(rawChunk);
      if (chunkText) {
        const combined = redact(run.outputTail + chunkText);
        if (combined.length > ACP_MAX_OUTPUT_CHARS) {
          run.outputTruncated = true;
        }
        run.outputTail = truncateTail(combined);
        if (!run.summary || run.summary.startsWith('正在准备') || run.summary.startsWith('正在启动') || run.summary.startsWith('正在继续')) {
          run.summary = sanitizeAcpDisplayText(run.outputTail, 120) || run.summary;
        }
      }
    } else if (kind === 'agent_thought_chunk') {
      const content = asObject(rawUpdate.content);
      const rawThought = typeof content?.text === 'string' ? content.text : String(rawUpdate.text ?? '');
      if (rawThought) {
        // Join first, then redact: a credential split across two chunks is only recognizable once the
        // pieces are adjacent, and cleaning each chunk separately also welds words together.
        run.thoughtTail = truncateTail(redact(run.thoughtTail + rawThought), ACP_MAX_THOUGHT_CHARS);
      }
      // Derive the visible summary from the joined-and-redacted tail: a credential split across two
      // chunks must never reappear through the single-chunk path.
      const thought = sanitizeAcpDisplayText(run.thoughtTail, 100);
      if (thought && run.steps.every((s) => s.status !== 'running')) {
        run.summary = thought;
      }
    } else if (kind === 'plan' && Array.isArray(rawUpdate.entries)) {
      meaningful = true;
      const entries: AcpPlanEntry[] = [];
      for (const item of rawUpdate.entries) {
        const entry = asObject(item);
        if (!entry) continue;
        const content = sanitizeAcpDisplayText(
          redact(typeof entry.content === 'string' ? entry.content : ''),
          ACP_MAX_PLAN_CONTENT_CHARS,
        );
        if (!content) continue;
        const status = sanitizeAcpDisplayText(redact(typeof entry.status === 'string' ? entry.status : ''), 32) || 'pending';
        const priority = sanitizeAcpDisplayText(redact(typeof entry.priority === 'string' ? entry.priority : ''), 32);
        entries.push({ content, status, ...(priority ? { priority } : {}) });
        if (entries.length >= ACP_MAX_PLAN_ENTRIES) break;
      }
      run.plan = entries;
      const firstActive = rawUpdate.entries
        .map(asObject)
        .find((e) => e && e.status !== 'completed');
      const planText = sanitizeAcpDisplayText(
        redact(typeof firstActive?.content === 'string' ? firstActive.content : ''),
        120,
      );
      if (planText) run.summary = planText;
    }

    run.updatedAt = now;
    run.revision += 1;
    scheduleStreamNotify(meaningful);
    flushDurableUpdate(run, meaningful, ACP_PLUGIN_RECORD_UPDATE);
    return true;
  }

  function createPermissionHandler(
    run: InternalRunState,
    redact: (text: string) => string,
    loadSettings: () => Promise<AcpSettings>,
    isTurnDead: () => boolean,
    markActivity: () => void,
  ) {
    const handleSingle = async (params: Record<string, unknown>) => {
      // A queued request must not resurrect a turn that already ended (process exit, hard cancel,
      // steer, or a newer turn on the same run).
      if (isTurnDead()) {
        return { outcome: { outcome: 'cancelled' as const } };
      }
      markActivity();
      const settings = await loadSettings();
      if (isTurnDead()) {
        return { outcome: { outcome: 'cancelled' as const } };
      }
      const policyMode: AcpPermissionPolicyMode = resolveMainSessionPermissionMode(deps.ctx, run.parentSession);
      const rawEval = evaluateAcpPermissionRequest({
        policyMode,
        cwd: run.cwd,
        leadAgentAutoApproveWorkspace: settings.leadAgentAutoApproveWorkspace,
        params,
      });
      const evalResult = redactPermissionEvaluation(rawEval, redact);

      const stepId = `perm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      if (evalResult.decision === 'allow') {
        pushStep(run, {
          id: stepId,
          status: 'ok',
          kind: '权限',
          detail: evalResult.auditText,
        });
        run.summary = evalResult.auditText;
        run.updatedAt = Date.now();
        run.revision += 1;
        scheduleStreamNotify(true);
        flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_UPDATE);
        return evalResult.allowOptionId
          ? { outcome: { outcome: 'selected' as const, optionId: evalResult.allowOptionId } }
          : { outcome: { outcome: 'cancelled' as const } };
      }

      if (evalResult.decision === 'reject') {
        pushStep(run, {
          id: stepId,
          status: 'err',
          kind: '权限',
          detail: evalResult.auditText,
        });
        run.summary = evalResult.auditText;
        run.updatedAt = Date.now();
        run.revision += 1;
        scheduleStreamNotify(true);
        flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_UPDATE);
        return evalResult.rejectOptionId
          ? { outcome: { outcome: 'selected' as const, optionId: evalResult.rejectOptionId } }
          : { outcome: { outcome: 'cancelled' as const } };
      }

      // Waiting state: expose latch and park external request until human click, lead agent decision, or cancel.
      const requestId = `req-${randomUUID().slice(0, 8)}`;
      let latch: AcpPermissionLatch | null = null;
      const outcomePromise = new Promise<{
        readonly allow: boolean;
        readonly optionId: string | null;
        readonly actor: 'human' | 'assistant' | 'cancel';
        readonly reason?: string;
      }>((resolve) => {
        latch = new AcpPermissionLatch(requestId, evalResult, resolve, Date.now());
        run.pendingLatch = latch;
      });

      run.status = 'waiting';
      run.waitingKind = evalResult.waitingKind ?? 'manual';
      run.summary = evalResult.auditText;
      run.activityPhase = 'waiting_approval';
      run.lastEventKind = 'session/request_permission';
      run.lastEventAt = Date.now();
      run.eventCount += 1;
      pushStep(run, {
        id: stepId,
        status: 'warn',
        kind: evalResult.hardguard ? '硬护栏' : '审批',
        detail: evalResult.auditText,
      });
      run.updatedAt = Date.now();
      run.revision += 1;
      scheduleStreamNotify(true);
      flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_UPDATE);
      notifyWaiters(run);

      const resolved = await outcomePromise;
      if (run.pendingLatch === latch) run.pendingLatch = null;
      if (isTurnDead() || resolved.actor === 'cancel') {
        return { outcome: { outcome: 'cancelled' as const } };
      }

      run.status = 'running';
      run.waitingKind = undefined;
      run.activityPhase = 'thinking';
      const actorText = resolved.actor === 'human' ? '人工确认' : '主助手代审';
      const decisionLabel = resolved.allow ? '允许' : '拒绝';
      const reasonSuffix = resolved.reason
        ? ` (${sanitizeAcpDisplayText(redact(resolved.reason), 80)})`
        : '';
      const settledText = redact(`${actorText}${decisionLabel}: ${evalResult.title}${reasonSuffix}`);
      pushStep(run, {
        id: stepId,
        status: resolved.allow ? 'ok' : 'warn',
        kind: '审批',
        detail: settledText,
      });
      run.summary = settledText;
      run.updatedAt = Date.now();
      run.revision += 1;
      scheduleStreamNotify(true);
      flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_UPDATE);

      return resolved.optionId
        ? { outcome: { outcome: 'selected' as const, optionId: resolved.optionId } }
        : { outcome: { outcome: 'cancelled' as const } };
    };

    return (params: Record<string, unknown>) => {
      const next = run.permissionChain.then(() => handleSingle(params), () => handleSingle(params));
      run.permissionChain = next.catch(() => undefined);
      return next;
    };
  }

  function countActiveRuns(): number {
    let active = 0;
    for (const run of runs.values()) {
      if (run.status === 'running' || run.status === 'waiting') active += 1;
    }
    return active;
  }

  async function ensureDirectoryValid(cwd: string): Promise<void> {
    try {
      const info = await stat(cwd);
      if (!info.isDirectory()) {
        throw new AcpServiceError('ACP_CWD_INVALID', `Working directory "${cwd}" is not a directory.`);
      }
    } catch (err) {
      if (err instanceof AcpServiceError) throw err;
      throw new AcpServiceError('ACP_CWD_INVALID', `Working directory "${cwd}" does not exist.`);
    }
  }

  async function applyTurnConfig(
    run: InternalRunState,
    conn: AcpClientConnection,
    sessionId: string,
    agent: AcpAgentConfig,
    overrides: { readonly mode?: string; readonly model?: string; readonly configOptions?: AcpConfigOptions },
    isResume: boolean,
    isStopped: () => boolean,
  ): Promise<void> {
    // A resumed session already owns its applied choices. Profile defaults are only for a new session.
    const defaults = isResume ? undefined : agent;
    const pending = new Map<string, { value: AcpOptionValue; explicit: boolean }>();
    for (const [id, value] of Object.entries(defaults?.defaultConfigOptions ?? {})) pending.set(id, { value, explicit: false });
    for (const [id, value] of Object.entries(overrides.configOptions ?? {})) pending.set(id, { value, explicit: true });

    function unavailable(id: string, explicit: boolean) {
      if (explicit) throw new AcpServiceError('ACP_CONFIG_OPTION_UNAVAILABLE', 'The assistant does not offer the requested config option or value.');
      pushStep(run, { id: 'config-' + id, status: 'warn', kind: '默认参数', detail: '已保存的参数不可用，保留助手设置：' + id });
    }

    for (const kind of ['model', 'thought_level', 'model_config', 'mode', undefined] as const) {
      if (kind === 'model' || kind === 'mode') {
        const legacyOverride = overrides[kind];
        const legacyDefault = kind === 'model' ? defaults?.defaultModel : defaults?.defaultMode;
        const legacyValue = legacyOverride ?? legacyDefault;
        if (legacyValue) {
          const declared = optionForKind(conn.discoveredOptions, kind);
          const id = declared?.id ?? kind;
          const configured = pending.get(id);
          // Prefer exact IDs in the map at each tier. Legacy mode/model keys remain compatible.
          if (!configured?.explicit && (legacyOverride || !configured)) {
            if (!declared && conn.hasConfigCatalogue) unavailable(id, Boolean(legacyOverride));
            else pending.set(id, { value: legacyValue, explicit: Boolean(legacyOverride) });
          }
        }
      }
      for (const [id, { value, explicit }] of pending) {
        if (isStopped()) return;
        const catalogue = conn.discoveredOptions;
        const option = catalogue.find(candidate => candidate.id === id);
        if (acpConfigKind(option ?? { id }) !== kind) continue;
        pending.delete(id);
        if (conn.hasConfigCatalogue && (!option || !optionAcceptsValue(option, value))) {
          unavailable(id, explicit);
          continue;
        }
        const fallback = (kind === 'mode' || kind === 'model') && typeof value === 'string' ? kind : undefined;
        try {
          await conn.setConfigOption(sessionId, id, value, undefined, option?.fallbackKind ?? fallback);
        } catch (err) {
          if (explicit || !(err instanceof AcpProtocolError) ||
            (err.code !== 'ACP_METHOD_NOT_FOUND' && err.code !== 'ACP_RPC_-32602')) throw err;
          unavailable(id, false);
        }
      }
    }
  }

  async function recordRunOutcome(
    agent: AcpAgentConfig,
    resolvedPath: string,
    conn: AcpClientConnection,
    ticket: WorkerTicket,
    preserveCachedOptions: boolean,
    failure?: { readonly code: string; readonly message: string },
  ): Promise<void> {
    if (disposed || ticket.invalidated) return;
    await ensurePersistedCacheLoaded();
    if (disposed || ticket.invalidated) return;
    const fingerprint = computeAcpAgentFingerprint(agent, resolvedPath, []);
    const prior = probeCache.get(agent.id)?.observation?.fingerprint === fingerprint
      ? probeCache.get(agent.id)?.observation?.state
      : persistedProbeCache.get(agent.id)?.fingerprint === fingerprint
        ? persistedProbeCache.get(agent.id)?.state
        : undefined;
    const now = Date.now();
    const protocolVersion = conn.protocolVersion ?? prior?.protocolVersion ?? null;
    const capabilities = conn.protocolVersion !== null ? conn.capabilities : (prior?.capabilities ?? null);
    const discoveredOptions = !preserveCachedOptions && conn.hasConfigCatalogue
      ? conn.discoveredOptions
      : (prior?.discoveredOptions ?? []);
    const authMethods = prior?.authMethods ?? [];
    if (!failure) {
      const nextProbeCode = prior?.readiness === 'ready' ? prior.probeCode : null;
      await persistAgentObservation(agent, resolvedPath, ticket.credentialRefs, {
        readiness: 'ready',
        probeCode: nextProbeCode,
        probeDetail: prior?.readiness === 'ready' ? prior.probeDetail : null,
        authMethods,
        discoveredOptions,
        probedAt: now,
        protocolVersion,
        capabilities,
        lastError: null,
        recoveryHint: acpRecoveryHintFor(nextProbeCode, 'ready'),
      });
      return;
    }
    const authFailure = isAuthenticationFailure(failure.code, failure.message);
    const effectiveCode = authFailure ? 'ACP_AUTH_REQUIRED' : failure.code;
    const stripped = stripAcpCodePrefix(effectiveCode, stripAcpCodePrefix(failure.code, failure.message)) ?? failure.message;
    const message = sanitizeAcpDisplayText(stripped, ACP_MAX_OUTPUT_CHARS);
    const lastError: AcpLastError = { code: effectiveCode, message, at: now, source: 'run' };
    const nextReadiness: AcpReadiness = authFailure
      ? 'auth_required'
      : prior?.readiness && prior.readiness !== 'unverified'
        ? prior.readiness
        : 'failed';
    await persistAgentObservation(agent, resolvedPath, ticket.credentialRefs, {
      readiness: nextReadiness,
      probeCode: authFailure ? 'ACP_AUTH_REQUIRED' : (prior?.readiness === 'ready' ? prior.probeCode : (prior?.probeCode ?? effectiveCode)),
      probeDetail: authFailure ? message : (prior?.readiness === 'ready' ? prior.probeDetail : (prior?.probeDetail ?? message)),
      authMethods,
      discoveredOptions,
      probedAt: prior?.probedAt ?? now,
      protocolVersion,
      capabilities,
      lastError,
      recoveryHint: acpRecoveryHintFor(effectiveCode, nextReadiness),
    });
  }

  async function runTurn(
    run: InternalRunState,
    agent: AcpAgentConfig,
    ticket: WorkerTicket,
    promptText: string,
    options: {
      readonly mode?: string;
      readonly model?: string;
      readonly configOptions?: AcpConfigOptions;
      readonly isResume: boolean;
      readonly isSteer?: boolean;
    },
  ): Promise<AcpRunSnapshot> {
    // Bind the turn to the cancel epoch it started in: a hard cancel followed by acp_continue resets
    // cancelling/status synchronously, and without this the old turn would overwrite the new one.
    const turnEpoch = run.cancelEpoch;
    const isRunStopped = (): boolean =>
      disposed || run.cancelling || run.status === 'stopped' || run.cancelEpoch !== turnEpoch;
    const preserveCachedOptions = options.isResume || Boolean(
      options.model || options.mode || (options.configOptions && Object.keys(options.configOptions).length > 0),
    );
    let connection: AcpClientConnection | undefined;
    let resolvedBinaryPath: string | null = null;
    let promptFinishedCleanly = false;
    // A turn is dead once it settled or another turn/cancel owns the run: late session updates,
    // queued permission requests and process-exit callbacks must not touch the run any more.
    let turnSettled = false;
    let turnHadActivity = false;
    // Redaction follows whichever connection currently owns the turn; the warm refusal retry swaps it.
    let redact = (text: string): string => text;
    const turnIsCurrent = (): boolean => !turnSettled && run.cancelEpoch === turnEpoch;
    const isTurnDead = (): boolean =>
      disposed ||
      !turnIsCurrent() ||
      run.cancelling ||
      run.steerInterrupting ||
      connection === undefined ||
      !connection.isAlive ||
      (run.status !== 'running' && run.status !== 'waiting');
    try {
      const resolved = await resolveAcpBinary(agent.command, { agentId: agent.id });
      if (isRunStopped()) return toSnapshot(run);
      if (!resolved.found || !resolved.resolvedPath) {
        throw new AcpServiceError(
          'ACP_BINARY_NOT_FOUND',
          `External ACP command "${agent.command}" was not found.`,
        );
      }
      resolvedBinaryPath = resolved.resolvedPath;

      const secrets = await resolveAgentSecretsOrThrow(agent);
      if (isRunStopped()) return toSnapshot(run);
      const warm = !ticket.invalidated && options.isResume && run.acpSessionId
        ? takeWarmWorker(run.parentSessionId, agent.id, run.acpSessionId) : null;
      if (warm) ticket.credentialRefs = warm.credentialRefs;
      // A cancelled turn can still be unwinding while acp_continue has already started the next one;
      // never let the old turn write state that belongs to the new turn.
      if (run.cancelEpoch === turnEpoch) run.lastTurnWarm = Boolean(warm);

      const loadSettings = async () => {
        const loaded = await store.load();
        return loaded.state.settings;
      };
      const openConnection = async (warmEntry: ReturnType<typeof takeWarmWorker>): Promise<AcpClientConnection | null> => {
        const conn = warmEntry?.conn ?? connectAgent(agent, resolvedBinaryPath!, run.cwd, secrets);
        const connRedact = (text: string) => conn.redact(text);
        redact = connRedact;
        conn.setHandlers({
          onSessionUpdate: params => {
            if (!turnIsCurrent()) return;
            if (applySessionUpdate(run, params, connRedact)) {
              turnHadActivity = true;
            }
          },
          onPermissionRequest: createPermissionHandler(run, connRedact, loadSettings, isTurnDead, () => {
            turnHadActivity = true;
          }),
          onUnexpectedClose: () => {
            if (!turnIsCurrent()) return;
            if (run.pendingLatch && !run.pendingLatch.isSettled) {
              run.pendingLatch.cancel('Process exited');
            }
          },
        });
        connection = conn;
        run.activeConn = conn;
        if (!warmEntry) {
          await conn.start();
          if (isRunStopped()) return null;
          const init = await conn.initialize();
          if (isRunStopped()) return null;
          const methodId = apiKeyMethod(init, secrets);
          if (methodId) {
            await conn.authenticate(methodId);
            if (isRunStopped()) return null;
          }
          let mcpServers: AcpMcpServerEntry[] = [];
          const settings = await loadSettings();
          if (isRunStopped()) return null;
          const bridgePolicy = settings.mcpBridge;
          if (
            bridgePolicy.enabled &&
            conn.capabilities.mcpHttp === true
          ) {
            const bridge = await createAcpMcpBridge({
              ctx: deps.ctx,
              mode: 'worker',
              agent: run.parentAgent,
              policy: bridgePolicy,
              ...(deps.knownMcpServers ? { knownMcpServers: deps.knownMcpServers } : {}),
              isTeamModeEnabled: () => isAgentTeamEnabled(deps.ctx, run.parentAgent, true),
              redact: connRedact,
              isTurnActive: () =>
                !disposed &&
                !run.cancelling &&
                !run.steerInterrupting &&
                (run.status === 'running' || run.status === 'waiting'),
            });
            if (isRunStopped()) {
              await bridge.close().catch(() => undefined);
              return null;
            }
            conn.addRedactedSecrets([bridge.token]);
            connBridges.set(conn, bridge);
            activeBridges.add(bridge);
            mcpServers = [bridge.mcpServerEntry];
          }
          if (options.isResume && run.acpSessionId) {
            await conn.resumeOrLoadSession(run.acpSessionId, run.cwd, undefined, mcpServers);
          } else {
            const created = await conn.newSession(run.cwd, undefined, mcpServers);
            run.acpSessionId = created.sessionId;
          }
          if (isRunStopped()) return null;
        } else {
          connBridges.get(conn)?.setTurnActive(true);
        }
        return conn;
      };

      let conn = await openConnection(warm);
      if (!conn) return toSnapshot(run);
      let sessionId = run.acpSessionId!;
      await applyTurnConfig(run, conn, sessionId, agent, options, options.isResume, isRunStopped);
      if (isRunStopped()) return toSnapshot(run);

      if (run.cancelEpoch === turnEpoch) run.promptInFlight = true;
      run.lastEventAt = Date.now();
      let promptRes: AcpPromptResult;
      try {
        promptRes = await conn.prompt(sessionId, promptText);
      } catch (err) {
        // ADR-145 D2: a warm connection that survived session/cancel can still refuse the next
        // prompt. Retry once on a cold connection, but only when this attempt produced neither a
        // session update nor a permission request, and was not itself interrupted by acp_steer.
        if (!warm || turnHadActivity || isRunStopped() || run.steerInterrupting) throw err;
        await closeBridgeForConn(conn);
        await conn.close().catch(() => undefined);
        if (run.activeConn === conn) run.activeConn = null;
        connection = undefined;
        if (run.cancelEpoch === turnEpoch) {
          run.lastTurnWarm = false;
          run.promptInFlight = false;
        }
        const cold = await openConnection(null);
        if (!cold) return toSnapshot(run);
        conn = cold;
        sessionId = run.acpSessionId!;
        await applyTurnConfig(run, conn, sessionId, agent, options, true, isRunStopped);
        if (isRunStopped()) return toSnapshot(run);
        if (run.steerInterrupting) throw err;
        if (run.cancelEpoch === turnEpoch) run.promptInFlight = true;
        promptRes = await conn.prompt(sessionId, promptText);
      }
      if (isRunStopped()) return toSnapshot(run);
      if (promptRes.usage) run.usage = promptRes.usage;
      if (isRunStopped()) return toSnapshot(run);
      await recordRunOutcome(agent, resolvedBinaryPath!, conn, ticket, preserveCachedOptions);
      if (isRunStopped()) return toSnapshot(run);
      promptFinishedCleanly = true;
      run.activeConn = null;
      if (run.steerInterrupting) {
        // A steer soft-cancel ends the turn, not the run: keep the run active, park the warm
        // connection for the next turn, and never write a durable task END here.
        if (run.pendingLatch && !run.pendingLatch.isSettled) {
          run.pendingLatch.cancel('Soft interrupt: steering the current turn');
        }
        run.pendingLatch = null;
        run.steps = run.steps.map((s) => (s.status === 'running' ? freezeInterruptedStep(s) : s));
        run.updatedAt = Date.now();
        run.revision += 1;
        parkWarmWorker(run, conn, ticket);
        scheduleStreamNotify(true);
        notifyWaiters(run);
        return toSnapshot(run);
      }
      run.status = 'done';
      run.waitingKind = undefined;
      run.stopReason = redact(promptRes.stopReason);
      run.summary = sanitizeAcpDisplayText(redact(run.outputTail), 120) || '外部编程助手已完成本轮任务';
      run.updatedAt = Date.now();
      run.revision += 1;
      run.steps = run.steps.map((s) => (s.status === 'running'
        ? {
          ...s,
          status: 'ok',
          ...(s.elapsedMs === undefined && typeof s.startedAt === 'number'
            ? { elapsedMs: Math.max(0, Date.now() - s.startedAt) }
            : {}),
        }
        : s));
      parkWarmWorker(run, conn, ticket);
      scheduleStreamNotify(true);
      flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_UPDATE);
      notifyWaiters(run);
      return toSnapshot(run);
    } catch (err) {
      // A superseded turn must not cancel the new turn's latch or rethrow into an outer catch that
      // would mark the new turn failed.
      if (isRunStopped()) {
        notifyWaiters(run);
        return toSnapshot(run);
      }
      if (!connection) throw err;
      if (run.pendingLatch && !run.pendingLatch.isSettled) {
        run.pendingLatch.cancel('Turn aborted');
        run.pendingLatch = null;
      }
      await closeBridgeForConn(connection);
      await connection.close().catch(() => undefined);
      if (run.activeConn === connection) run.activeConn = null;
      if (isRunStopped()) {
        notifyWaiters(run);
        return toSnapshot(run);
      }
      if (run.steerInterrupting) {
        // The connection died on a steer-initiated cancel; the run stays active and the next turn
        // reconnects through session/resume. Suppress the terminal status and durable END.
        run.steps = run.steps.map((s) => (s.status === 'running' ? freezeInterruptedStep(s) : s));
        run.updatedAt = Date.now();
        run.revision += 1;
        scheduleStreamNotify(true);
        notifyWaiters(run);
        return toSnapshot(run);
      }
      const rawCode = err instanceof AcpProtocolError ? err.code : err instanceof AcpServiceError ? err.code : 'ACP_RUN_FAILED';
      // A steered turn that cannot continue the session must surface the steer code, and its failure is
      // not a probe result about the assistant.
      const code = options.isSteer === true && rawCode === 'ACP_RESUME_UNSUPPORTED'
        ? 'ACP_STEER_CONTINUE_UNSUPPORTED'
        : rawCode;
      const msg = connection.redact(err instanceof Error ? err.message : String(err));
      if (resolvedBinaryPath && !run.steering && options.isSteer !== true) {
        await recordRunOutcome(agent, resolvedBinaryPath, connection, ticket, preserveCachedOptions, { code: rawCode, message: msg });
      }
      if (isRunStopped()) {
        notifyWaiters(run);
        return toSnapshot(run);
      }
      run.status = 'error';
      run.waitingKind = undefined;
      run.errorCode = code;
      run.errorMessage = code === 'ACP_STEER_CONTINUE_UNSUPPORTED' ? STEER_CONTINUE_UNSUPPORTED_MESSAGE : msg;
      run.summary = sanitizeAcpDisplayText(run.errorMessage, 120) || '执行失败';
      run.updatedAt = Date.now();
      run.revision += 1;
      pushStep(run, {
        id: `err-${Date.now()}`,
        status: 'err',
        kind: '错误',
        detail: run.summary,
      });
      scheduleStreamNotify(true);
      flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_END);
      notifyWaiters(run);
      return toSnapshot(run);
    } finally {
      turnSettled = true;
      if (run.cancelEpoch === turnEpoch) run.promptInFlight = false;
      activeWorkerTickets.delete(ticket);
      // Close every connection this turn opened: a newer turn may already own run.activeConn, and
      // leaving the old process open leaks it.
      if (connection && !promptFinishedCleanly) {
        connection.setHandlers({});
        await closeBridgeForConn(connection);
        await connection.close().catch(() => undefined);
        if (run.activeConn === connection) run.activeConn = null;
      }
    }
  }

  async function startDelegate(input: {
    readonly agentId: string;
    readonly prompt: string;
    readonly title?: string;
    readonly cwd: string;
    readonly workspaceDir: string;
    readonly session: unknown;
    readonly agent?: unknown;
    readonly mode?: string;
    readonly model?: string;
    readonly configOptions?: unknown;
    readonly waitMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<AcpRunSnapshot> {
    if (disposed) {
      throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');
    }
    const configOptions = validateAcpConfigOptions(input.configOptions);
    const parentSessionId = extractSessionId(input.session);
    if (!parentSessionId) {
      throw new AcpServiceError('ACP_SESSION_REQUIRED', 'Parent session identity is required.');
    }
    if (countActiveRuns() + reservedSlots >= maxConcurrent) {
      throw new AcpServiceError(
        'ACP_CONCURRENCY_LIMIT',
        `Active ACP tasks reached the concurrency cap (${maxConcurrent}). Wait for or stop an active task first.`,
      );
    }
    // Claim the ticket before any store read can capture the pre-mutation configuration.
    const startConfigGen = configGeneration;
    const ticket = trackWorkerTicket(input.agentId.trim());
    reservedSlots += 1;
    let run: InternalRunState;
    let agent: AcpAgentConfig;
    try {
      const loaded = await store.load();
      if (disposed) {
        throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');
      }
      if (!loaded.ok) {
        throw new AcpServiceError(loaded.code ?? 'ACP_STORE_CORRUPT', loaded.message ?? 'ACP store is unreadable.');
      }
      const foundAgent = resolveAgentByIdOrAlias(loaded.state.agents, input.agentId);
      ticket.agentId = foundAgent.id;
      if (configGeneration !== startConfigGen) ticket.invalidated = true;
      if (!foundAgent.enabled) {
        throw new AcpServiceError('ACP_AGENT_DISABLED', `ACP agent "${foundAgent.id}" is disabled in settings.`);
      }
      agent = foundAgent;
      ticket.credentialRefs = agent.credentialBindings.map(binding => binding.credentialRef);

      const realCwd = resolvePathRealSafe(input.cwd, input.workspaceDir);
      const policyMode = resolveMainSessionPermissionMode(deps.ctx, input.session);
      if (policyMode !== 'full-access' && !isPathWithinWorkspace(realCwd, input.workspaceDir)) {
        throw new AcpServiceError(
          'ACP_CWD_OUTSIDE_WORKSPACE',
          'Delegated working directory must stay inside the current session workspace under non-full-access policy.',
        );
      }
      await ensureDirectoryValid(realCwd);
      await resolveAgentSecretsOrThrow(agent);
      if (disposed) {
        throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');
      }

      const detected = await resolveAcpBinary(agent.command, { agentId: agent.id });
      if (!detected.found || !detected.resolvedPath) {
        throw new AcpServiceError('ACP_BINARY_NOT_FOUND', `External ACP command "${agent.command}" was not found.`);
      }

      await ensureAppendRecord();
      if (disposed) {
        throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');
      }

      const now = Date.now();
      const runId = `acp-${randomUUID().slice(0, 10)}`;
      const title = sanitizeAcpDisplayText(input.title || input.prompt, 80) || `${agent.displayName} 任务`;
      run = {
        runId,
        acpSessionId: null,
        childSessionId: null,
        parentSessionId,
        parentSession: input.session,
        ...(input.agent !== undefined ? { parentAgent: input.agent } : {}),
        anchorSeq: 0,
        agentId: agent.id,
        agentName: agent.displayName,
        emblem: agent.emblem,
        title,
        cwd: realCwd,
        status: 'running',
        activityPhase: 'thinking',
        summary: '正在启动外部编程助手…',
        steps: [],
        seenStepIds: new Set<string>(),
        outputTail: '',
        outputTruncated: false,
        pendingLatch: null,
        startedAt: now,
        updatedAt: now,
        lastEventAt: now,
        eventCount: 0,
        thoughtTail: '',
        plan: [],
        turnCount: 1,
        revision: 1,
        activeConn: null,
        cancelling: false,
        continuing: false,
        steering: false,
        steerInterrupting: false,
        promptInFlight: false,
        lastTurnWarm: false,
        cancelEpoch: 0,
        permissionChain: Promise.resolve(),
        closePromise: null,
        lastDurableFlushAt: now,
        durableTimer: null,
        turnPromise: null,
        waiters: new Set(),
      };
      runs.set(runId, run);
    } catch (err) {
      activeWorkerTickets.delete(ticket);
      throw err;
    } finally {
      reservedSlots -= 1;
    }

    writeDurableMilestone(run, ACP_PLUGIN_RECORD_START);
    scheduleStreamNotify(true);

    const startEpoch = run.cancelEpoch;
    const turnPromise = runTurn(run, agent, ticket, input.prompt, {
      mode: input.mode,
      model: input.model,
      configOptions,
      isResume: false,
    }).catch((err) => {
      if (disposed || run.cancelling || run.status === 'stopped' || run.cancelEpoch !== startEpoch) {
        notifyWaiters(run);
        return toSnapshot(run);
      }
      const code = err instanceof AcpServiceError ? err.code : err instanceof AcpProtocolError ? err.code : 'ACP_RUN_FAILED';
      const message = redactAcpSecrets(err instanceof Error ? err.message : String(err), []);
      run.status = 'error';
      run.waitingKind = undefined;
      run.errorCode = code;
      run.errorMessage = message;
      run.summary = sanitizeAcpDisplayText(message, 120);
      run.updatedAt = Date.now();
      run.revision += 1;
      scheduleStreamNotify(true);
      flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_END);
      notifyWaiters(run);
      return toSnapshot(run);
    });
    run.turnPromise = turnPromise;

    const waitMs = Math.max(0, Math.min(120_000, input.waitMs ?? 5_000));
    if (waitMs > 0) {
      await waitRun({ runId: run.runId, sessionId: parentSessionId, timeoutMs: waitMs, signal: input.signal });
    }
    return toSnapshot(run);
  }

  async function advanceRunTurn(input: {
    readonly run: InternalRunState;
    readonly prompt: string;
    readonly agent?: unknown;
    readonly mode?: string;
    readonly model?: string;
    readonly waitMs?: number;
    readonly signal?: AbortSignal;
    readonly callerSessionId: string;
    readonly summary: string;
    readonly expectCancelEpoch: number;
    readonly isSteer?: boolean;
  }): Promise<AcpRunSnapshot> {
    const run = input.run;
    if (input.agent !== undefined) {
      run.parentAgent = input.agent;
    }
    // A steered run is already counted by countActiveRuns(); reserving again would reject a delegate
    // that legitimately fits under the cap while this store read is in flight.
    const reserveSlot = run.status !== 'running' && run.status !== 'waiting';
    const ticket = trackWorkerTicket(run.agentId);
    run.continuing = true;
    if (reserveSlot) reservedSlots += 1;
    let agent: AcpAgentConfig;
    try {
      const loaded = await store.load();
      if (disposed) {
        throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');
      }
      if (run.cancelEpoch !== input.expectCancelEpoch) {
        throw new AcpServiceError('ACP_RUN_CANCELLED', `ACP run "${run.runId}" was cancelled while resuming.`);
      }
      if (!loaded.ok) {
        throw new AcpServiceError(loaded.code ?? 'ACP_STORE_CORRUPT', loaded.message ?? 'ACP store is unreadable.');
      }
      const foundAgent = loaded.state.agents.find((a) => a.id === run.agentId);
      if (!foundAgent || !foundAgent.enabled) {
        throw new AcpServiceError('ACP_AGENT_DISABLED', `ACP agent "${run.agentId}" is unavailable or disabled.`);
      }
      agent = foundAgent;
      ticket.credentialRefs = agent.credentialBindings.map(binding => binding.credentialRef);

      await ensureAppendRecord();
      if (disposed) {
        throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');
      }
      if (run.cancelEpoch !== input.expectCancelEpoch) {
        throw new AcpServiceError('ACP_RUN_CANCELLED', `ACP run "${run.runId}" was cancelled while resuming.`);
      }

      run.cancelling = false;
      run.status = 'running';
      run.waitingKind = undefined;
      run.errorCode = undefined;
      run.errorMessage = undefined;
      run.stopReason = undefined;
      run.turnCount += 1;
      run.summary = input.summary;
      resetTurnTelemetry(run);
      run.updatedAt = Date.now();
      run.revision += 1;
    } catch (err) {
      activeWorkerTickets.delete(ticket);
      throw err;
    } finally {
      run.continuing = false;
      if (reserveSlot) reservedSlots -= 1;
    }
    scheduleStreamNotify(true);
    flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_UPDATE);

    const turnPromise = runTurn(run, agent, ticket, input.prompt, {
      mode: input.mode,
      model: input.model,
      isResume: true,
      ...(input.isSteer === true ? { isSteer: true } : {}),
    }).catch((err) => {
      if (disposed || run.cancelling || run.status === 'stopped' || run.cancelEpoch !== input.expectCancelEpoch) {
        notifyWaiters(run);
        return toSnapshot(run);
      }
      const code = err instanceof AcpServiceError ? err.code : err instanceof AcpProtocolError ? err.code : 'ACP_RUN_FAILED';
      const message = redactAcpSecrets(err instanceof Error ? err.message : String(err), []);
      run.status = 'error';
      run.errorCode = code;
      run.errorMessage = message;
      run.summary = sanitizeAcpDisplayText(message, 120);
      run.updatedAt = Date.now();
      run.revision += 1;
      scheduleStreamNotify(true);
      flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_END);
      notifyWaiters(run);
      return toSnapshot(run);
    });
    run.turnPromise = turnPromise;

    const waitMs = Math.max(0, Math.min(120_000, input.waitMs ?? 5_000));
    if (waitMs > 0) {
      await waitRun({ runId: run.runId, sessionId: input.callerSessionId, timeoutMs: waitMs, signal: input.signal });
    }
    return toSnapshot(run);
  }

  async function continueRun(input: {
    readonly runId: string;
    readonly prompt: string;
    readonly session: unknown;
    readonly agent?: unknown;
    readonly mode?: string;
    readonly model?: string;
    readonly waitMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<AcpRunSnapshot> {
    if (disposed) {
      throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');
    }
    const callerSessionId = extractSessionId(input.session);
    const run = runs.get(input.runId);
    if (!run) {
      throw new AcpServiceError('ACP_RUN_NOT_FOUND', `ACP run "${input.runId}" was not found.`);
    }
    if (!callerSessionId || run.parentSessionId !== callerSessionId) {
      throw new AcpServiceError('ACP_RUN_SESSION_MISMATCH', 'ACP run belongs to another session.');
    }
    if (run.steering) {
      throw new AcpServiceError('ACP_RUN_STEERING', `ACP run "${input.runId}" is being steered.`);
    }
    if (run.continuing || run.closePromise || run.status === 'running' || run.status === 'waiting') {
      throw new AcpServiceError('ACP_RUN_BUSY', `ACP run "${input.runId}" is still active.`);
    }
    if (!run.acpSessionId) {
      throw new AcpServiceError('ACP_RESUME_UNSUPPORTED', `ACP run "${input.runId}" has no external session ID to continue.`);
    }
    if (countActiveRuns() + reservedSlots >= maxConcurrent) {
      throw new AcpServiceError(
        'ACP_CONCURRENCY_LIMIT',
        `Active ACP tasks reached the concurrency cap (${maxConcurrent}).`,
      );
    }

    return advanceRunTurn({
      run,
      prompt: input.prompt,
      agent: input.agent,
      mode: input.mode,
      model: input.model,
      waitMs: input.waitMs,
      signal: input.signal,
      callerSessionId,
      summary: `正在继续第 ${run.turnCount + 1} 轮任务…`,
      expectCancelEpoch: run.cancelEpoch,
    });
  }

  async function steerRun(input: {
    readonly runId: string;
    readonly prompt: string;
    readonly session: unknown;
    readonly agent?: unknown;
    readonly mode?: string;
    readonly model?: string;
    readonly waitMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<AcpRunSnapshot> {
    if (disposed) {
      throw new AcpServiceError('ACP_DISPOSED', 'ACP service has been disposed.');
    }
    const callerSessionId = extractSessionId(input.session);
    const run = runs.get(input.runId);
    if (!run) {
      throw new AcpServiceError('ACP_RUN_NOT_FOUND', `ACP run "${input.runId}" was not found.`);
    }
    if (!callerSessionId || run.parentSessionId !== callerSessionId) {
      throw new AcpServiceError('ACP_RUN_SESSION_MISMATCH', 'ACP run belongs to another session.');
    }
    if (run.steering) {
      throw new AcpServiceError('ACP_RUN_STEERING', `ACP run "${input.runId}" is already being steered.`);
    }
    if (run.status !== 'running' && run.status !== 'waiting') {
      throw new AcpServiceError(
        'ACP_RUN_NOT_ACTIVE',
        `ACP run "${input.runId}" is not active; use acp_continue to start a new turn on a finished run.`,
      );
    }
    if (run.closePromise) {
      throw new AcpServiceError('ACP_RUN_BUSY', `ACP run "${input.runId}" is still shutting down.`);
    }
    const conn = run.activeConn;
    const acpSessionId = run.acpSessionId;
    if (!conn || !conn.isAlive || !acpSessionId) {
      throw new AcpServiceError(
        'ACP_RUN_NOT_ACTIVE',
        `ACP run "${input.runId}" has no live external session yet; wait for the first event via acp_wait, or use acp_cancel.`,
      );
    }

    if (!run.promptInFlight) {
      throw new AcpServiceError(
        'ACP_RUN_NOT_ACTIVE',
        `ACP run "${input.runId}" has not dispatched its turn yet; wait for the first event via acp_wait, then steer.`,
      );
    }

    // Capture the epoch once: an acp_cancel that lands during the settle or the store read must
    // invalidate this steer instead of being adopted by a lazily re-read run.cancelEpoch.
    const steerEpoch = run.cancelEpoch;
    const interruptedTurn = run.turnPromise;
    run.steering = true;
    run.steerInterrupting = true;
    connBridges.get(conn)?.setTurnActive(false);
    try {
      if (run.pendingLatch && !run.pendingLatch.isSettled) {
        run.pendingLatch.cancel('Soft interrupt: steering the current turn');
        run.pendingLatch = null;
      }
      if (run.status === 'waiting') {
        run.status = 'running';
        run.waitingKind = undefined;
        run.activityPhase = 'thinking';
      }
      conn.cancel(acpSessionId);
      const settled = await settleSteerTurn(interruptedTurn, steerSettleTimeoutMs);
      run.steerInterrupting = false;
      if (!settled) {
        if (
          !disposed &&
          !run.cancelling &&
          run.cancelEpoch === steerEpoch &&
          run.activeConn === conn &&
          (run.status === 'running' || run.status === 'waiting')
        ) {
          connBridges.get(conn)?.setTurnActive(true);
        }
        throw new AcpServiceError(
          'ACP_STEER_TIMEOUT',
          `ACP run "${input.runId}" did not settle within ${steerSettleTimeoutMs}ms after session/cancel; the run and its connection stay active, so retry acp_steer or use acp_cancel.`,
        );
      }
      // The hard stop mutates this state asynchronously; the narrowed literal would hide it from the checker.
      if (disposed || run.cancelling || (run.status as AcpRunStatus) === 'stopped') {
        throw new AcpServiceError('ACP_RUN_CANCELLED', `ACP run "${input.runId}" was stopped while steering.`);
      }
      if (!run.acpSessionId) {
        throw failSteerContinueUnsupported(run);
      }

      const summary = '已纠偏，正在执行新一轮指令…';
      let snapshot: AcpRunSnapshot;
      try {
        // The warm-refusal fallback lives inside runTurn, before it writes any terminal state, so a
        // waitMs: 0 caller, a concurrent acp_wait and the durable log never observe a failed attempt.
        snapshot = await advanceRunTurn({
          run,
          prompt: input.prompt,
          agent: input.agent,
          mode: input.mode,
          model: input.model,
          waitMs: input.waitMs,
          signal: input.signal,
          callerSessionId,
          summary,
          expectCancelEpoch: steerEpoch,
          isSteer: true,
        });
      } catch (err) {
        // The interrupted turn already left a non-terminal snapshot; when the next turn could not be
        // installed at all, the run must become terminal instead of spinning forever with no turn.
        // The hard stop mutates this state asynchronously; the narrowed literal would hide it from the checker.
        if (!disposed && !run.cancelling && (run.status as AcpRunStatus) !== 'stopped' && run.turnPromise === interruptedTurn) {
          const code = err instanceof AcpServiceError ? err.code : err instanceof AcpProtocolError ? err.code : 'ACP_RUN_FAILED';
          const message = redactAcpSecrets(err instanceof Error ? err.message : String(err), []);
          run.status = 'error';
          run.waitingKind = undefined;
          run.errorCode = code;
          run.errorMessage = message;
          run.summary = sanitizeAcpDisplayText(message, 120) || '执行失败';
          run.updatedAt = Date.now();
          run.revision += 1;
          flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_END);
          scheduleStreamNotify(true);
          notifyWaiters(run);
        }
        throw err;
      }
      if (
        snapshot.status === 'error' &&
        (snapshot.errorCode === 'ACP_STEER_CONTINUE_UNSUPPORTED' || snapshot.errorCode === 'ACP_RESUME_UNSUPPORTED')
      ) {
        // runTurn already recorded the terminal state and the single durable END for a steered turn;
        // only surface the actionable code to the caller.
        throw new AcpServiceError('ACP_STEER_CONTINUE_UNSUPPORTED', STEER_CONTINUE_UNSUPPORTED_MESSAGE);
      }
      return snapshot;
    } finally {
      run.steerInterrupting = false;
      run.steering = false;
    }
  }

  function failSteerContinueUnsupported(run: InternalRunState): AcpServiceError {
    const message = STEER_CONTINUE_UNSUPPORTED_MESSAGE;
    run.status = 'error';
    run.waitingKind = undefined;
    run.errorCode = 'ACP_STEER_CONTINUE_UNSUPPORTED';
    run.errorMessage = message;
    run.summary = sanitizeAcpDisplayText(message, 120);
    run.updatedAt = Date.now();
    run.revision += 1;
    scheduleStreamNotify(true);
    flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_END);
    notifyWaiters(run);
    return new AcpServiceError('ACP_STEER_CONTINUE_UNSUPPORTED', message);
  }

  async function waitRun(input: {
    readonly runId: string;
    readonly sessionId: string;
    readonly timeoutMs?: number;
    readonly includeThought?: boolean;
    readonly includePlan?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly snapshot: AcpRunSnapshot; readonly timedOut: boolean }> {
    const run = runs.get(input.runId);
    if (!run) {
      throw new AcpServiceError('ACP_RUN_NOT_FOUND', `ACP run "${input.runId}" was not found.`);
    }
    if (!input.sessionId || run.parentSessionId !== input.sessionId) {
      throw new AcpServiceError('ACP_RUN_SESSION_MISMATCH', 'ACP run belongs to another session.');
    }
    const snapshot = () => toSnapshot(run, {
      includeThought: input.includeThought === true,
      includePlan: input.includePlan === true,
    });
    if (run.status !== 'running') {
      return { snapshot: snapshot(), timedOut: false };
    }
    if (input.signal?.aborted) {
      return { snapshot: snapshot(), timedOut: true };
    }

    const timeoutMs = Math.max(0, Math.min(120_000, input.timeoutMs ?? 25_000));
    if (timeoutMs === 0) {
      return { snapshot: snapshot(), timedOut: true };
    }

    return new Promise((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        run.waiters.delete(onWake);
        if (timer) clearTimeout(timer);
        input.signal?.removeEventListener('abort', onAbort);
      };

      const finish = (timedOut: boolean) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve({ snapshot: snapshot(), timedOut });
      };

      const onWake = (snap: AcpRunSnapshot) => {
        if (snap.status !== 'running') {
          finish(false);
        }
      };

      const onAbort = () => {
        finish(true);
      };

      run.waiters.add(onWake);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish(true), timeoutMs);

      // Re-check synchronously in case state changed before registration.
      if (run.status !== 'running') {
        finish(false);
      }
    });
  }

  function decidePermission(input: {
    readonly runId: string;
    readonly requestId: string;
    readonly allow: boolean;
    readonly reason?: string;
    readonly actor: 'human' | 'assistant';
    readonly callerSessionId?: string;
  }): AcpDecidePermissionResult {
    const run = runs.get(input.runId);
    if (!run) {
      return {
        ok: false,
        code: 'ACP_RUN_NOT_FOUND',
        message: `ACP run "${input.runId}" was not found.`,
      };
    }
    if (input.actor === 'assistant') {
      if (!input.callerSessionId || run.parentSessionId !== input.callerSessionId) {
        return {
          ok: false,
          code: 'ACP_RUN_SESSION_MISMATCH',
          message: 'ACP run belongs to another session.',
        };
      }
    }
    const latch = run.pendingLatch;
    if (!latch || latch.requestId !== input.requestId) {
      return {
        ok: false,
        code: 'ACP_PERMISSION_ALREADY_RESOLVED',
        message: 'Permission request is missing or already resolved.',
      };
    }
    const res = latch.decide(input.actor, input.allow, input.reason);
    if (!res.ok) {
      return { ok: false, code: res.code, message: res.message };
    }
    // Transition out of waiting synchronously so immediate acp_wait or stream frames never see stale pending state.
    run.pendingLatch = null;
    if (run.status === 'waiting') {
      run.status = 'running';
      run.waitingKind = undefined;
      run.activityPhase = 'thinking';
      run.updatedAt = Date.now();
      run.revision += 1;
      scheduleStreamNotify(true);
    }
    return { ok: true };
  }

  async function cancelRunInternal(
    run: InternalRunState,
    summaryText: string,
  ): Promise<void> {
    run.cancelEpoch += 1;
    if (run.closePromise) {
      await run.closePromise;
      return;
    }
    if (run.durableTimer) {
      clearTimeout(run.durableTimer);
      run.durableTimer = null;
    }
    if (!run.continuing && !run.steering && (run.status === 'done' || run.status === 'error' || run.status === 'stopped')) {
      if (run.acpSessionId) {
        const key = warmKeyOf(run.parentSessionId, run.agentId, run.acpSessionId);
        if (warmPool.has(key)) {
          const evictTask = evictWarmEntry(key);
          run.closePromise = evictTask;
          try {
            await evictTask;
          } finally {
            run.closePromise = null;
          }
        }
      }
      return;
    }
    run.cancelling = true;
    run.status = 'stopped';
    run.promptInFlight = false;
    run.waitingKind = undefined;
    run.stopReason = 'cancelled';
    run.summary = summaryText;
    run.updatedAt = Date.now();
    run.revision += 1;
    if (run.pendingLatch && !run.pendingLatch.isSettled) {
      run.pendingLatch.cancel(summaryText);
      run.pendingLatch = null;
    }
    const closeTask = (async () => {
      if (run.acpSessionId) {
        await evictWarmEntry(warmKeyOf(run.parentSessionId, run.agentId, run.acpSessionId));
      }
      const conn = run.activeConn;
      if (conn) {
        if (run.acpSessionId) {
          conn.cancel(run.acpSessionId);
        }
        await closeBridgeForConn(conn);
        await conn.close().catch(() => undefined);
      }
    })();
    run.closePromise = closeTask;
    try {
      await closeTask;
    } finally {
      run.closePromise = null;
    }
    pushStep(run, {
      id: `stop-${Date.now()}`,
      status: 'warn',
      kind: '停止',
      detail: summaryText,
    });
    scheduleStreamNotify(true);
    flushDurableUpdate(run, true, ACP_PLUGIN_RECORD_END);
    notifyWaiters(run);
  }

  async function cancelRun(input: {
    readonly runId: string;
    readonly callerSessionId?: string;
    readonly enforceSession: boolean;
  }): Promise<AcpCancelRunResult> {
    const run = runs.get(input.runId);
    if (!run) {
      return { ok: false, code: 'ACP_RUN_NOT_FOUND', message: `ACP run "${input.runId}" was not found.` };
    }
    if (input.enforceSession && (!input.callerSessionId || run.parentSessionId !== input.callerSessionId)) {
      return { ok: false, code: 'ACP_RUN_SESSION_MISMATCH', message: 'ACP run belongs to another session.' };
    }
    await cancelRunInternal(run, '已停止外部编程助手任务');
    return { ok: true };
  }

  async function clearSession(sessionId: string): Promise<void> {
    const ops: Promise<unknown>[] = [];
    for (const run of runs.values()) {
      if (run.parentSessionId === sessionId) {
        ops.push(cancelRunInternal(run, '父会话已关闭'));
      }
    }
    for (const [k, entry] of warmPool) {
      if (entry.parentSessionId === sessionId) {
        ops.push(evictWarmEntry(k));
      }
    }
    await Promise.allSettled(ops);
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    stopCredentialUpdates();
    if (streamBroadcastTimer) {
      clearTimeout(streamBroadcastTimer);
      streamBroadcastTimer = null;
    }
    const ops: Promise<unknown>[] = [];
    for (const run of runs.values()) {
      ops.push(cancelRunInternal(run, '插件服务正在停止'));
    }
    for (const { connection } of activeProbes) {
      if (connection) ops.push(connection.close().catch(() => undefined));
    }
    for (const key of [...warmPool.keys()]) {
      ops.push(evictWarmEntry(key));
    }
    for (const bridge of [...activeBridges]) {
      activeBridges.delete(bridge);
      ops.push(bridge.close().catch(() => undefined));
    }
    await Promise.allSettled(ops);
    notifyStreamNow();
    streamSubscribers.clear();
  }

  async function* followRuns(signal?: AbortSignal): AsyncIterable<AcpRunsStreamFrame> {
    if (signal?.aborted || disposed) return;
    yield buildFrame();

    let lastSentRev = globalRevision;
    while (!signal?.aborted && !disposed) {
      if (globalRevision === lastSentRev) {
        await new Promise<void>((resolve) => {
          let done = false;
          const wake = () => {
            if (done) return;
            done = true;
            streamSubscribers.delete(wake);
            signal?.removeEventListener('abort', wake);
            resolve();
          };
          streamSubscribers.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
      }
      if (signal?.aborted || disposed) break;
      lastSentRev = globalRevision;
      yield buildFrame();
    }
  }

  return {
    store,
    catalog,
    saveAgent,
    deleteAgent,
    updateSettings,
    checkAcpCliUpdates,
    upgradeAcpCli,
    probeAgent,
    inspectCredentialRef,
    startDelegate,
    continueRun,
    steerRun,
    waitRun,
    decidePermission,
    cancelRun,
    followRuns,
    clearSession,
    dispose,
    getRunSnapshot: (runId: string) => {
      const run = runs.get(runId);
      return run ? toSnapshot(run) : undefined;
    },
    getCachedDiscoveredOptions: async (agentId: string): Promise<readonly AcpDiscoveredOption[]> => {
      await ensurePersistedCacheLoaded();
      const loaded = await store.load();
      const agent = loaded.ok ? loaded.state.agents.find((item) => item.id === agentId) : undefined;
      if (agent) {
        const detected = await resolveAcpBinary(agent.command, { agentId: agent.id });
        const fingerprint = computeAcpAgentFingerprint(agent, detected.resolvedPath, []);
        const mem = probeCache.get(agentId)?.observation;
        if (mem && mem.fingerprint === fingerprint && mem.state.discoveredOptions.length > 0) {
          return mem.state.discoveredOptions;
        }
        const persisted = persistedProbeCache.get(agentId);
        if (persisted && persisted.fingerprint === fingerprint && persisted.state.discoveredOptions.length > 0) {
          return persisted.state.discoveredOptions;
        }
      }
      return probeCache.get(agentId)?.observation?.state?.discoveredOptions
        ?? persistedProbeCache.get(agentId)?.state?.discoveredOptions
        ?? [];
    },
    recordDiscoveredOptions: async (
      agent: AcpAgentConfig,
      resolvedPath: string | null,
      options: readonly AcpDiscoveredOption[],
      capabilities?: AcpAgentCapabilitiesView | null,
      protocolVersion?: number | null,
    ): Promise<void> => {
      if (disposed || !resolvedPath || options.length === 0) return;
      await ensurePersistedCacheLoaded();
      if (disposed) return;
      const fingerprint = computeAcpAgentFingerprint(agent, resolvedPath, []);
      const prior = probeCache.get(agent.id)?.observation?.fingerprint === fingerprint
        ? probeCache.get(agent.id)?.observation?.state
        : persistedProbeCache.get(agent.id)?.fingerprint === fingerprint
          ? persistedProbeCache.get(agent.id)?.state
          : undefined;
      const credentialRefs = agent.credentialBindings.map((b) => b.credentialRef);
      await persistAgentObservation(agent, resolvedPath, credentialRefs, {
        readiness: 'ready',
        probeCode: null,
        probeDetail: prior?.readiness === 'ready' ? prior.probeDetail : null,
        authMethods: prior?.authMethods ?? [],
        discoveredOptions: [...options],
        probedAt: Date.now(),
        protocolVersion: protocolVersion ?? prior?.protocolVersion ?? null,
        capabilities: capabilities ?? prior?.capabilities ?? null,
        lastError: null,
        recoveryHint: null,
      });
    },
    warmCount: () => warmPool.size,
  };
}

export type AcpService = ReturnType<typeof createAcpService>;
