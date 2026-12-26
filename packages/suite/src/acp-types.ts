/**
 * Client-safe contracts, presets, and sanitization helpers for ADR-138 external ACP delegation (`shared` group).
 * Zero `node:*`, zero React, zero DSH SDK runtime imports.
 */

export const ACP_PLUGIN_RECORD_START = 'plugin:omnisurge-acp/task-start' as const;
export const ACP_PLUGIN_RECORD_UPDATE = 'plugin:omnisurge-acp/task-update' as const;
export const ACP_PLUGIN_RECORD_END = 'plugin:omnisurge-acp/task-end' as const;
export const ACP_CHAT_NODE_KIND = 'omnisurge-acp-task' as const;
export const ACP_HANDOFF_NODE_KIND = 'omnisurge-acp-handoff' as const;
export const ACP_SETTINGS_CARD_ID = 'omnisurge.acp' as const;
export const ACP_SETTINGS_ORDER = 45;

export const ACP_STORE_VERSION = 1;
export const ACP_PROBE_CACHE_VERSION = 1;
export const ACP_DEFAULT_MAX_CONCURRENT = 4;
export const ACP_DEFAULT_WARM_POOL_LIMIT = 2;
export const ACP_DEFAULT_WARM_TTL_MS = 3 * 60 * 1000;
export const ACP_LEAD_IDLE_TTL_MS = 15 * 60 * 1000;
export const ACP_LEAD_CHILD_IDLE_TTL_MS = 60 * 1000;
export const ACP_LEAD_MAX_LIVE_PROCESSES = 2;
export const ACP_LEAD_MAX_SESSIONS_PER_PROCESS = 4;
export const ACP_MAX_STEPS = 30;
export const ACP_MAX_OUTPUT_CHARS = 2048;
export const ACP_FLUSH_INTERVAL_MS = 2500;
export const ACP_MAX_THOUGHT_CHARS = 800;
export const ACP_MAX_PLAN_ENTRIES = 12;
export const ACP_MAX_PLAN_CONTENT_CHARS = 200;
export const ACP_STEER_SETTLE_TIMEOUT_MS = 15_000;

export const ACP_AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ACP_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const ACP_CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const ACP_MAX_ICON_DATA_URL_CHARS = 32 * 1024;
export const ACP_ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
export const ACP_MAX_ALIASES = 16;
export const ACP_MAX_ALIAS_CHARS = 48;

export const ACP_MCP_BRIDGE_ALLOWED_BUILTINS = [
  'environment_notes_read',
  'web_search',
  'web_fetch',
  'document_parse',
  'team_task_list',
  'team_task_get',
  'team_task_update',
] as const;

export const ACP_MCP_BRIDGE_DEFAULT_TOOLS = [
  'environment_notes_read',
  'web_search',
  'web_fetch',
  'document_parse',
  'team_task_list',
  'team_task_get',
] as const;

export const ACP_FORBIDDEN_ENV_VARS = new Set<string>([
  'PATH',
  'HOME',
  'SHELL',
  'USER',
  'LOGNAME',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
]);

export const ACP_SECRET_ENV_NAME_RE =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET_?KEY|PRIVATE_?KEY|AUTH_?TOKEN|KEY|TOKEN|SECRET|PASS|PASSWORD|PASSWD|PWD|CREDENTIAL|CRED|AUTH|PRIVATE|COOKIE|BEARER|CERT|PEM)(?:$|_)|(?:APIKEY|SECRET|PASSWORD|CREDENTIAL|TOKEN)/i;

export const ACP_SECRET_VALUE_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|Bearer\s+\S{12,})/i;

const CONTROL_AND_BIDI_RE = /[\r\n\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/gu;
const EMBLEM_CONTROL_AND_BIDI_RE = /[\r\n\u0000-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/gu;

export type AcpCardAppearance = 'satin' | 'aurora';
export type AcpRunStatus = 'running' | 'waiting' | 'done' | 'error' | 'stopped';
export type AcpActivityPhase = 'thinking' | 'tool' | 'responding' | 'waiting_approval' | 'idle';
export type AcpWaitingKind = 'manual' | 'assistant' | 'hardguard';
export type AcpPermissionPolicyMode = 'full-access' | 'workspace-write' | 'read-only';
export type AcpProbeStatus = 'detected' | 'missing' | 'ready' | 'failed';
export type AcpReadiness = 'ready' | 'auth_required' | 'unreachable' | 'unverified' | 'missing' | 'failed';
export type AcpOptionValue = string | boolean;
export type AcpConfigOptions = Record<string, AcpOptionValue>;
export type AcpConfigFallbackKind = 'mode' | 'model';

export interface AcpConfigChoice {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpConfigGroup {
  readonly group: string;
  readonly name: string;
  readonly options: readonly AcpConfigChoice[];
}

export interface AcpDiscoveredOption {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly type: 'select' | 'boolean';
  readonly currentValue?: AcpOptionValue;
  readonly options?: readonly AcpConfigChoice[];
  readonly groups?: readonly AcpConfigGroup[];
  readonly fallbackKind?: AcpConfigFallbackKind;
}

export interface AcpAuthMethod {
  readonly id: string;
  readonly name?: string;
  /** How the client signs in. An omitted type is an agent-handled method, the protocol default. */
  readonly type?: 'agent' | 'terminal';
}

export interface AcpLastError {
  readonly code: string;
  readonly message: string;
  readonly at: number;
  readonly source: 'probe' | 'run';
}

export interface AcpProbeState {
  readonly readiness: AcpReadiness;
  readonly probeCode: string | null;
  readonly probeDetail: string | null;
  readonly authMethods: readonly AcpAuthMethod[];
  readonly discoveredOptions: readonly AcpDiscoveredOption[];
  readonly probedAt: number | null;
  readonly protocolVersion: number | null;
  readonly capabilities: AcpAgentCapabilitiesView | null;
  readonly lastError?: AcpLastError | null;
  readonly recoveryHint?: string | null;
}
export type AcpStepStatus = 'ok' | 'running' | 'warn' | 'err';
export type AcpBinarySource = 'explicit' | 'path' | 'common-dir' | 'app-bundle' | 'managed';

export interface AcpPresetDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly aliases?: readonly string[];
  readonly emblem: string;
  readonly defaultCommand: string;
  readonly commandCandidates: readonly string[];
  readonly defaultArgs: readonly string[];
  readonly recommendedCredentials: readonly string[];
  readonly installHints: readonly string[];
}

export const ACP_BUILT_IN_PRESETS: readonly AcpPresetDefinition[] = Object.freeze([
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    aliases: ['claude', 'cc'],
    emblem: 'CC',
    defaultCommand: 'claude-agent-acp',
    commandCandidates: ['claude-agent-acp', 'claude-code-acp'],
    defaultArgs: [],
    recommendedCredentials: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
    installHints: ['npm install -g @agentclientprotocol/claude-agent-acp'],
  },
  {
    id: 'codex',
    displayName: 'Codex CLI',
    aliases: ['codex-cli'],
    emblem: 'CX',
    defaultCommand: 'codex-acp',
    commandCandidates: ['codex-acp'],
    defaultArgs: [],
    recommendedCredentials: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    installHints: ['npm install -g @agentclientprotocol/codex-acp'],
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    aliases: ['oc'],
    emblem: 'OC',
    defaultCommand: 'opencode',
    commandCandidates: ['opencode'],
    defaultArgs: ['acp'],
    recommendedCredentials: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
    installHints: ['brew install opencode'],
  },
  {
    id: 'cursor-agent',
    displayName: 'Cursor Agent',
    aliases: ['cursor'],
    emblem: 'CR',
    defaultCommand: 'cursor-agent',
    commandCandidates: ['cursor-agent', 'agent'],
    defaultArgs: ['acp'],
    recommendedCredentials: ['CURSOR_API_KEY'],
    installHints: ['curl https://cursor.com/install -fsS | bash'],
  },
  {
    id: 'devin',
    displayName: 'Devin CLI',
    aliases: ['devin-cli'],
    emblem: 'DV',
    defaultCommand: 'devin',
    commandCandidates: ['devin'],
    defaultArgs: ['acp'],
    recommendedCredentials: ['DEVIN_API_KEY', 'ANTHROPIC_API_KEY'],
    installHints: [],
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    aliases: ['agy', '反重力'],
    emblem: 'AG',
    defaultCommand: 'agy_acp_server',
    commandCandidates: ['agy_acp_server', 'agy_acp_server.par', 'agy'],
    defaultArgs: [],
    recommendedCredentials: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    installHints: [],
  },
]);

export interface AcpCredentialBinding {
  readonly envVar: string;
  readonly credentialRef: string;
}

export interface AcpCredentialBindingView {
  readonly envVar: string;
  readonly credentialRef: string;
  readonly configured: boolean;
  readonly dangling: boolean;
  readonly writable: boolean;
}

export interface AcpCredentialTargetInfo {
  readonly ref: string;
  readonly configured: boolean;
  readonly writable: boolean;
}

export interface AcpAgentConfig {
  readonly id: string;
  readonly builtIn: boolean;
  readonly enabled: boolean;
  readonly displayName: string;
  readonly aliases?: readonly string[];
  readonly emblem: string;
  readonly iconDataUrl?: string;
  readonly command: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly credentialBindings: AcpCredentialBinding[];
  readonly defaultMode?: string;
  readonly defaultModel?: string;
  readonly defaultConfigOptions?: AcpConfigOptions;
  readonly note?: string;
}

export interface AcpAgentCapabilitiesView {
  readonly loadSession: boolean;
  readonly resumeSession: boolean;
  readonly closeSession?: boolean;
  readonly setTitle?: boolean;
  readonly mcpHttp?: boolean;
  readonly mcpSse?: boolean;
  readonly promptImage?: boolean;
  readonly steering?: boolean;
}

export type AcpCliUpdateStatus = 'unknown' | 'up-to-date' | 'update-available' | 'manual' | 'error';
export type AcpCliUpgradeMode = 'managed' | 'manual' | 'unsupported';

export interface AcpCliVersionInfo {
  readonly installedVersion: string | null;
  readonly latestVersion: string | null;
  readonly updateStatus: AcpCliUpdateStatus;
  readonly upgradeMode: AcpCliUpgradeMode;
  readonly upgradeHint: string | null;
  readonly checkedAt: number | null;
  readonly checkCode: string | null;
  readonly checkDetail: string | null;
}

export interface AcpAgentView extends AcpProbeState {
  readonly id: string;
  readonly builtIn: boolean;
  readonly enabled: boolean;
  readonly displayName: string;
  readonly aliases?: readonly string[];
  readonly emblem: string;
  readonly iconDataUrl?: string;
  readonly command: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly credentialBindings: AcpCredentialBindingView[];
  readonly recommendedCredentials: string[];
  readonly installHints: readonly string[];
  readonly defaultMode?: string;
  readonly defaultModel?: string;
  readonly defaultConfigOptions?: AcpConfigOptions;
  readonly note?: string;
  readonly detected: boolean;
  readonly resolvedCommand: string | null;
  readonly detectedSource: AcpBinarySource | null;
  readonly hasDanglingCredentials: boolean;
  readonly danglingRefs: string[];
  readonly probe: AcpProbeStatus;
  readonly probeMessage: string | null;
  readonly cliVersion?: AcpCliVersionInfo;
}

export interface AcpMcpBridgeSettings {
  readonly enabled: boolean;
  readonly allowedTools: readonly string[];
  readonly allowedMcpServers: readonly string[];
}

export interface AcpBridgeMcpServerInfo {
  readonly name: string;
  readonly toolCount: number;
}

export interface AcpSettings {
  readonly leadAgentAutoApproveWorkspace: boolean;
  readonly cardAppearance: AcpCardAppearance;
  readonly mcpBridge: AcpMcpBridgeSettings;
}

export interface AcpStepEntry {
  readonly id: string;
  readonly status: AcpStepStatus;
  readonly kind: string;
  readonly detail: string;
  readonly meta?: string;
  readonly startedAt?: number;
  readonly elapsedMs?: number;
}

export interface AcpPlanEntry {
  readonly content: string;
  readonly status: string;
  readonly priority?: string;
}

export interface AcpUsageInfo {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly thoughtTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly costUsd?: number;
}

const ACP_USAGE_FIELDS: readonly (keyof AcpUsageInfo)[] = [
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'thoughtTokens',
  'cachedReadTokens',
  'cachedWriteTokens',
  'costUsd',
];

/** Accept only finite non-negative numbers for known fields; omit usage entirely when the CLI reported nothing usable. */
export function normalizeAcpUsage(raw: unknown): AcpUsageInfo | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const usage: { -readonly [K in keyof AcpUsageInfo]?: number } = {};
  let usable = false;
  for (const field of ACP_USAGE_FIELDS) {
    const value = source[field];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      usage[field] = value;
      usable = true;
    }
  }
  return usable ? usage : undefined;
}

export interface AcpContextUsage {
  readonly used: number;
  readonly size: number;
  readonly costAmount?: number;
  readonly costCurrency?: string;
  readonly updatedAt?: number;
}

/** Normalize ACP `sessionUpdate: "usage_update"` wire payloads or persisted flat records. */
export function normalizeAcpContextUsage(raw: unknown): AcpContextUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const used = source.used;
  const size = source.size;
  if (
    typeof used !== 'number' ||
    !Number.isFinite(used) ||
    used < 0 ||
    typeof size !== 'number' ||
    !Number.isFinite(size) ||
    size <= 0
  ) {
    return undefined;
  }
  const roundedUsed = Math.round(used);
  const roundedSize = Math.round(size);
  if (roundedSize <= 0) return undefined;
  const costRec = source.cost && typeof source.cost === 'object' && !Array.isArray(source.cost)
    ? (source.cost as Record<string, unknown>)
    : null;
  const rawAmount = costRec ? costRec.amount : source.costAmount;
  const costAmount = typeof rawAmount === 'number' && Number.isFinite(rawAmount) && rawAmount >= 0
    ? rawAmount
    : undefined;
  const rawCurrency = costRec ? costRec.currency : source.costCurrency;
  const costCurrency = costAmount !== undefined && typeof rawCurrency === 'string'
    ? sanitizeAcpDisplayText(rawCurrency, 16) || undefined
    : undefined;
  const updatedAt = typeof source.updatedAt === 'number' && Number.isFinite(source.updatedAt) && source.updatedAt >= 0
    ? source.updatedAt
    : undefined;
  return {
    used: roundedUsed,
    size: roundedSize,
    ...(costAmount !== undefined ? { costAmount } : {}),
    ...(costCurrency !== undefined ? { costCurrency } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export interface AcpPendingPermissionView {
  readonly requestId: string;
  readonly kind: string;
  readonly title: string;
  readonly detail: string;
  readonly targetPath?: string;
  readonly commandLine?: string;
  readonly hardguard: boolean;
  readonly hardguardReason?: string;
  readonly leadAgentEligible: boolean;
  readonly waitingKind: AcpWaitingKind;
  readonly createdAt: number;
}

export interface AcpRunSnapshot {
  readonly runId: string;
  readonly acpSessionId: string | null;
  readonly childSessionId: string | null;
  readonly parentSessionId: string;
  readonly anchorSeq: number;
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
  readonly pendingPermission: AcpPendingPermissionView | null;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly lastEventAt: number;
  readonly lastEventKind?: string;
  readonly eventCount: number;
  readonly idleMs?: number;
  readonly turnCount: number;
  readonly stopReason?: string;
  readonly revision: number;
  readonly usage?: AcpUsageInfo;
  readonly thoughtTail?: string;
  readonly plan?: AcpPlanEntry[];
}

export interface AcpRunsStreamFrame {
  readonly type: 'snapshot';
  readonly revision: number;
  readonly runs: AcpRunSnapshot[];
}

export interface AcpAgentsCatalog {
  readonly available: boolean;
  readonly code: string | null;
  readonly message?: string;
  readonly settings: AcpSettings;
  readonly agents: AcpAgentView[];
  readonly knownCredentialRefs: AcpCredentialTargetInfo[];
  readonly availableBridgeTools?: readonly string[];
  readonly availableBridgeMcpServers?: readonly AcpBridgeMcpServerInfo[];
}

export type AccountAction = 'read' | 'browser' | 'device' | 'logout';
export type CodexSlot = 'local' | 'second';
export interface AccountRequest { id: string; action: AccountAction | 'switch'; revision?: string; slot?: CodexSlot }
export interface AccountMeter {
  label: string;
  remaining?: number;
  resetsAt?: number;
  balance?: string;
  /** Omitted for legacy readings. 'other' explicitly rules out label-based inference. */
  codexWindow?: 'fiveHour' | 'weekly' | 'other';
}
export interface AccountView extends AccountDetails {
  revision?: string;
  codexSlot?: CodexSlot;
  alternate?: AccountDetails;
}
export interface AccountDetails {
  lastSuccessAt?: number;
  staleMeters?: AccountMeter[];
  retryAt?: number;
  email?: string;
  state: 'authenticated' | 'unauthenticated' | 'unknown' | 'not_required' | 'configured';
  label?: string;
  providerCount?: number;
  actions: AccountAction[];
  meters: AccountMeter[];
  quota: 'ready' | 'unavailable' | 'session' | 'failed' | 'unsupported';
  checkedAt: number;
  guide?: 'claude' | 'opencode' | 'cursor' | 'devin' | 'antigravity' | 'key' | 'generic';
}
export type AccountFrame =
  | {kind:'result'; view:AccountView}
  | {kind:'device'; url:string; code:string}
  | {kind:'error'; code:'unavailable'|'unsupported'|'failed'|'busy'|'timeout'|'credentials'|'cancelled'|'stale'};

export interface AcpAgentSaveRequest {
  readonly agent: AcpAgentConfig;
}

export interface AcpAgentSaveResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly agent?: AcpAgentView;
}

export interface AcpAgentDeleteRequest {
  readonly id: string;
}

export interface AcpAgentDeleteResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface AcpSettingsUpdateRequest {
  readonly leadAgentAutoApproveWorkspace?: boolean;
  readonly cardAppearance?: AcpCardAppearance;
  readonly mcpBridge?: Partial<AcpMcpBridgeSettings>;
}

export interface AcpSettingsUpdateResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly settings?: AcpSettings;
}

export interface AcpProbeAgentRequest {
  readonly id: string;
  readonly previewModel?: string;
}

export interface AcpProbeAgentResult extends AcpProbeState {
  readonly ok: boolean;
  readonly id: string;
  readonly code?: string;
  readonly message: string;
  readonly probe: AcpProbeStatus;
  readonly detected: boolean;
  readonly resolvedCommand: string | null;
  readonly detectedSource: AcpBinarySource | null;
  readonly cliVersion?: AcpCliVersionInfo;
}

export interface AcpCheckCliUpdatesRequest {
  readonly ids?: string[];
  readonly force?: boolean;
}

export interface AcpCheckCliUpdatesResult {
  readonly ok: boolean;
  readonly checkedAt: number;
  readonly results: Record<string, AcpCliVersionInfo>;
  readonly code?: string;
  readonly message?: string;
}

export interface AcpUpgradeCliRequest {
  readonly id: string;
}

export interface AcpUpgradeCliResult {
  readonly ok: boolean;
  readonly id: string;
  readonly previousVersion: string | null;
  readonly currentVersion: string | null;
  readonly cliVersion?: AcpCliVersionInfo;
  readonly code?: string;
  readonly message?: string;
  readonly diagnostic?: string;
}

export interface AcpInspectCredentialRefRequest {
  readonly ref: string;
}

export interface AcpInspectCredentialRefResult {
  readonly ref: string;
  readonly valid: boolean;
  readonly configured: boolean;
  readonly writable: boolean;
}

export interface AcpDecidePermissionRequest {
  readonly runId: string;
  readonly requestId: string;
  readonly allow: boolean;
  readonly reason?: string;
}

export interface AcpDecidePermissionResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface AcpCancelRunRequest {
  readonly runId: string;
}

export interface AcpCancelRunResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

export const ACP_LEAD_PROVIDER = 'omnisurge-acp';
export const ACP_LEAD_RECORD_STATE = 'plugin:omnisurge-acp/lead-state';
export const ACP_LEAD_RECORD_HANDOFF = 'plugin:omnisurge-acp/lead-handoff';

export interface AcpLeadNativeModelRef {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface AcpLeadActivateRequest {
  readonly sessionId: string;
  readonly agentId: string;
  readonly configOptions?: AcpConfigOptions;
  readonly reasoningEffort?: string;
}

export interface AcpLeadSwitchAccountRequest {
  readonly sessionId: string;
  readonly fromSlot: CodexSlot;
  readonly slot: CodexSlot;
  readonly revision: string;
  readonly carryContext: true;
}

export interface AcpLeadRestoreRequest {
  readonly sessionId: string;
  readonly targetModel?: AcpLeadNativeModelRef;
}

export interface AcpLeadConfigUpdateRequest {
  readonly sessionId: string;
  readonly configOptions?: AcpConfigOptions;
  readonly reasoningEffort?: string;
}

export interface AcpLeadPermissionDecisionRequest {
  readonly sessionId: string;
  readonly requestId: string;
  readonly allow: boolean;
  readonly reason?: string;
}

export interface AcpLeadPermissionDecisionResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
}

export interface AcpLeadPendingPermission {
  readonly requestId: string;
  readonly title: string;
  readonly detail: string;
  readonly kind: string;
  readonly hardguard: boolean;
}

export type AcpLeadStatus = 'idle' | 'running' | 'waiting_permission' | 'error' | 'disconnected';

export interface AcpLeadSessionView {
  readonly sessionId: string;
  readonly codexSlot?: CodexSlot;
  readonly active: boolean;
  readonly agentId: string | null;
  readonly agentName: string | null;
  readonly emblem: string | null;
  readonly status: AcpLeadStatus;
  readonly waitingKind?: AcpWaitingKind;
  readonly pendingPermission?: AcpLeadPendingPermission | null;
  readonly summary: string;
  readonly steps: AcpStepEntry[];
  /** Total distinct steps in the current Lead turn (includes steps evicted from the recent-30 `steps` window). */
  readonly stepCount?: number;
  readonly plan: AcpPlanEntry[];
  readonly configOptions: AcpConfigOptions;
  /** Only explicit session selections. Missing keys follow the assistant defaults. */
  readonly configOverrides?: AcpConfigOptions;
  readonly discoveredOptions?: readonly AcpDiscoveredOption[];
  readonly nativeFallbackSelection: AcpLeadNativeModelRef | null;
  readonly contextUsage?: AcpContextUsage | null;
  readonly currentRunId?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly updatedAt: number;
}

export interface AcpLeadStreamFrame {
  readonly revision: number;
  readonly sessions: AcpLeadSessionView[];
}

export function sanitizeAcpDisplayText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(CONTROL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, Math.max(0, maxChars - 1)) + '…';
}

const ACP_MAX_EMBLEM_UTF16 = 32;

/** Cap badge text to 4 grapheme clusters and <= 32 UTF-16 code units so compound emojis keep ZWJ without unbounded combining-mark spam or stray/whitespace-adjacent ZWJs. */
export function sanitizeAcpEmblemText(raw: unknown, maxGraphemes = 4): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(EMBLEM_CONTROL_AND_BIDI_RE, ' ')
    .replace(/\u200d+/gu, '\u200d')
    .replace(/(?<=^|\s)\u200d+|\u200d+(?=\s|$)/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const Segmenter = (Intl as { Segmenter?: new (locale?: string, opts?: { granularity: string }) => { segment: (s: string) => Iterable<{ segment: string }> } }).Segmenter;
  const units = typeof Segmenter === 'function'
    ? [...new Segmenter(undefined, { granularity: 'grapheme' }).segment(cleaned)].map((item) => item.segment)
    : [...cleaned];
  const limit = Math.max(1, maxGraphemes);
  let out = '';
  let count = 0;
  for (const unit of units) {
    if (count >= limit) break;
    if (out.length + unit.length > ACP_MAX_EMBLEM_UTF16) {
      if (out.length === 0) {
        out = [...unit].slice(0, 8).join('').slice(0, ACP_MAX_EMBLEM_UTF16);
      }
      break;
    }
    out += unit;
    count += 1;
  }
  return out.replace(/(?<=^|\s)\u200d+|\u200d+(?=\s|$)/gu, '').trim();
}

export function stripAcpCodePrefix(code: string | null | undefined, detail: string | null | undefined): string | null {
  if (typeof detail !== 'string') return null;
  let text = detail.trim();
  if (!text) return null;
  const trimmedCode = typeof code === 'string' ? code.trim() : '';
  if (trimmedCode) {
    const escaped = trimmedCode.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const re = new RegExp(`^(?:${escaped}\\s*:\\s*)+`, 'u');
    text = text.replace(re, '').trim();
    if (text === trimmedCode) return null;
  }
  return text || null;
}

export function acpRecoveryHintFor(code: string | null | undefined, readiness?: AcpReadiness | null): string | null {
  if (readiness === 'ready' && !code) return null;
  if (code === 'ACP_CREDENTIAL_DANGLING') {
    return 'Bind or repair the missing credential reference in External Coding Agents settings before running.';
  }
  if (code === 'ACP_AUTH_REQUIRED' || readiness === 'auth_required') {
    return 'Complete CLI sign-in / OAuth login or bind a valid API key in External Coding Agents settings, then test connection again.';
  }
  if (code === 'ACP_BINARY_NOT_FOUND' || readiness === 'missing') {
    return 'Install the CLI using its installHints or configure its executable path in External Coding Agents settings.';
  }
  if (code === 'ACP_RPC_TIMEOUT') {
    return 'The CLI timed out while starting or creating a session; inspect lastError / stderr, verify network or proxy settings (HTTPS_PROXY / ALL_PROXY), or complete pending browser sign-in.';
  }
  if (code === 'ACP_RPC_-32603' || code === 'ACP_PROCESS_EXITED') {
    return 'The CLI exited or returned an internal error; inspect lastError / stderr and verify your credentials, proxy, or local CLI configuration.';
  }
  if (readiness === 'unreachable') {
    return 'Verify network connectivity or proxy settings (HTTPS_PROXY / ALL_PROXY), then run Test connection in settings.';
  }
  if (readiness === 'failed') {
    return 'Check the startup command, environment variables, and lastError details in External Coding Agents settings.';
  }
  return null;
}

export const ACP_MAX_CONFIG_OPTIONS = 32;

export function isAcpConfigId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(id) && id !== 'constructor' && id !== 'prototype' &&
    !ACP_SECRET_ENV_NAME_RE.test(id.replace(/[.:-]/g, '_'));
}

export function hasAcpCredentialUrl(value: string): boolean {
  // The authority marker covers both absolute and protocol-relative URLs. For bare
  // userinfo, require a dotted host or port so vendor:model@revision remains a valid ID.
  return /\/\/[^\s/@]*@/.test(value) ||
    /(?:^|[\s/@])[^\s/@:]*:[^\s/@]+@[^\s/@.:]+[.:][^\s/@]+/.test(value);
}

export function hasAcpControlChars(value: string): boolean {
  return value.search(CONTROL_AND_BIDI_RE) !== -1;
}

export function isAcpSelectionId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value === value.trim() && !hasAcpControlChars(value) &&
    !ACP_SECRET_VALUE_RE.test(value) && !hasAcpCredentialUrl(value);
}

export function isForbiddenAcpEnvName(name: string): boolean {
  if (!ACP_ENV_NAME_RE.test(name)) return true;
  const upper = name.toUpperCase();
  if (ACP_FORBIDDEN_ENV_VARS.has(upper)) return true;
  if (
    upper.startsWith('DSH_') ||
    upper.startsWith('OMNISURGE_') ||
    upper.startsWith('DYLD_') ||
    upper.startsWith('LD_')
  ) {
    return true;
  }
  return false;
}

export type AcpReasoningSource = 'native_select' | 'native_boolean' | 'model_variant';

export interface AcpReasoningEffortTier {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly targetValue: AcpOptionValue;
}

export interface AcpReasoningControl {
  readonly source: AcpReasoningSource;
  readonly optionId: string;
  readonly efforts: readonly AcpReasoningEffortTier[];
  readonly currentEffort?: string;
  readonly defaultEffort?: string;
  readonly baseModelName?: string;
}

interface ParsedAcpEffortToken {
  readonly id: string;
  readonly rank: number;
  readonly label: string;
  readonly kind: 'off' | 'level' | 'toggle_on' | 'neutral';
}

const ACP_NON_REASONING_CATEGORIES = new Set(['model', 'mode', 'model_config', 'speed']);
const ACP_EXPLICIT_REASONING_SELECT_IDS = new Set([
  'thought_level',
  'reasoning_effort',
  'thinking_level',
  'thinking_effort',
  'effort_level',
  'effort',
  'reasoning_level',
  'reasoning',
]);
const ACP_AMBIGUOUS_REASONING_SELECT_IDS = new Set([
  'variant',
  'thinking',
  'extended_thinking',
  'thinking_mode',
  'reasoning_mode',
]);
const ACP_REASONING_BOOLEAN_IDS = new Set([
  'thought_level',
  'thinking',
  'extended_thinking',
  'reasoning',
  'enable_thinking',
  'thinking_enabled',
  'deep_thinking',
]);

const ACP_EFFORT_TOKEN_MAP = new Map<string, ParsedAcpEffortToken>();
const ACP_EFFORT_BOOLEAN_TOKEN_MAP = new Map<string, ParsedAcpEffortToken>();
const ACP_EFFORT_NEUTRAL_TOKEN_MAP = new Map<string, ParsedAcpEffortToken>();

function registerEffortTokens(
  tokens: readonly string[],
  descriptor: ParsedAcpEffortToken,
  target: Map<string, ParsedAcpEffortToken> = ACP_EFFORT_TOKEN_MAP,
): void {
  for (const token of tokens) {
    target.set(token, descriptor);
  }
}

function registerScaledEffortRoots(
  roots: readonly string[],
  descriptor: ParsedAcpEffortToken,
): void {
  for (const root of roots) {
    registerEffortTokens(
      [
        root,
        `${root} thinking`,
        `${root} reasoning`,
        `${root} effort`,
        `thinking ${root}`,
        `reasoning ${root}`,
        `effort ${root}`,
      ],
      descriptor,
    );
  }
}

registerEffortTokens(
  ['off', 'none', 'disabled', 'no thinking', 'non thinking', 'without thinking', 'thinking off', 'no reasoning', 'reasoning off', 'effort off'],
  { id: 'off', rank: 0, label: 'Off', kind: 'off' },
);
registerScaledEffortRoots(['minimal', 'min', 'lowest'], { id: 'minimal', rank: 10, label: 'Minimal', kind: 'level' });
registerScaledEffortRoots(['xlow', 'x low', 'extra low', 'very low'], { id: 'xlow', rank: 15, label: 'Extra Low', kind: 'level' });
registerScaledEffortRoots(['low'], { id: 'low', rank: 20, label: 'Low', kind: 'level' });
registerScaledEffortRoots(['medium', 'med', 'mid', 'moderate', 'balanced'], { id: 'medium', rank: 30, label: 'Medium', kind: 'level' });
registerEffortTokens(
  ['thinking', 'think', 'extended thinking', 'deep thinking', 'reasoning', 'thinking on', 'reasoning on'],
  { id: 'thinking', rank: 35, label: 'Thinking', kind: 'toggle_on' },
);
registerScaledEffortRoots(['high'], { id: 'high', rank: 40, label: 'High', kind: 'level' });
registerScaledEffortRoots(['xhigh', 'x high', 'extra high', 'very high'], { id: 'xhigh', rank: 50, label: 'XHigh', kind: 'level' });
registerScaledEffortRoots(['max', 'maximum', 'highest'], { id: 'max', rank: 60, label: 'Max', kind: 'level' });

registerEffortTokens(['false', 'no'], { id: 'off', rank: 0, label: 'Off', kind: 'off' }, ACP_EFFORT_BOOLEAN_TOKEN_MAP);
registerEffortTokens(['true', 'on', 'enabled', 'yes'], { id: 'thinking', rank: 35, label: 'Thinking', kind: 'toggle_on' }, ACP_EFFORT_BOOLEAN_TOKEN_MAP);

for (const neutral of ['default', 'standard', 'normal', 'auto'] as const) {
  ACP_EFFORT_NEUTRAL_TOKEN_MAP.set(neutral, { id: neutral, rank: 5, label: 'Standard', kind: 'neutral' });
}

export function normalizeAcpOptionKey(raw: string | undefined): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[-.\s]+/gu, '_') : '';
}

function parseAcpEffortToken(
  raw: string | undefined,
  opts?: { readonly allowBooleanWords?: boolean; readonly allowNeutral?: boolean },
): ParsedAcpEffortToken | null {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase().replace(/[-_\s]+/gu, ' ');
  if (!norm) return null;
  const base = ACP_EFFORT_TOKEN_MAP.get(norm);
  if (base) return base;
  if (opts?.allowBooleanWords) {
    const boolTok = ACP_EFFORT_BOOLEAN_TOKEN_MAP.get(norm);
    if (boolTok) return boolTok;
  }
  if (opts?.allowNeutral) {
    const neutralTok = ACP_EFFORT_NEUTRAL_TOKEN_MAP.get(norm);
    if (neutralTok) return neutralTok;
  }
  return null;
}

export function flattenAcpOptionChoices(opt: AcpDiscoveredOption | null | undefined): AcpConfigChoice[] {
  if (!opt) return [];
  const seen = new Set<string>();
  const out: AcpConfigChoice[] = [];
  const pushChoice = (c: AcpConfigChoice | null | undefined) => {
    if (!c || typeof c.value !== 'string' || !c.value || seen.has(c.value)) return;
    seen.add(c.value);
    out.push({
      value: c.value,
      name: typeof c.name === 'string' && c.name ? c.name : c.value,
      ...(typeof c.description === 'string' && c.description ? { description: c.description } : {}),
    });
  };
  for (const c of opt.options ?? []) pushChoice(c);
  for (const g of opt.groups ?? []) {
    for (const c of g?.options ?? []) pushChoice(c);
  }
  return out;
}

export function isAcpReasoningSelectOption(opt: AcpDiscoveredOption | null | undefined): boolean {
  if (!opt || opt.type !== 'select') return false;
  const cat = normalizeAcpOptionKey(opt.category);
  if (cat === 'thought_level') return true;
  if (cat && ACP_NON_REASONING_CATEGORIES.has(cat)) return false;
  const id = normalizeAcpOptionKey(opt.id);
  if (ACP_EXPLICIT_REASONING_SELECT_IDS.has(id)) return true;
  if (ACP_AMBIGUOUS_REASONING_SELECT_IDS.has(id)) {
    const choices = flattenAcpOptionChoices(opt);
    if (choices.length < 2) return false;
    return choices.every(
      (c) =>
        parseAcpEffortToken(c.value, { allowBooleanWords: true, allowNeutral: true }) !== null ||
        parseAcpEffortToken(c.name, { allowBooleanWords: true, allowNeutral: true }) !== null,
    );
  }
  return false;
}

export function isAcpReasoningBooleanOption(opt: AcpDiscoveredOption | null | undefined): boolean {
  if (!opt || opt.type !== 'boolean') return false;
  const cat = normalizeAcpOptionKey(opt.category);
  if (cat === 'thought_level') return true;
  if (cat && ACP_NON_REASONING_CATEGORIES.has(cat)) return false;
  return ACP_REASONING_BOOLEAN_IDS.has(normalizeAcpOptionKey(opt.id));
}

const ACP_BRACKET_EFFORT_KEYS = new Set([
  'effort',
  'reasoning_effort',
  'reasoning',
  'thought_level',
  'thinking_level',
  'thinking',
]);

interface ParsedModelVariant {
  readonly strategy: 'name' | 'bracket' | 'val';
  readonly baseKey: string;
  readonly baseDisplay: string;
  readonly token: ParsedAcpEffortToken;
}

function parseModelVariantChoice(choice: AcpConfigChoice): ParsedModelVariant | null {
  const rawName = choice.name.trim();
  const parenMatch = rawName.match(/^(.+?)\s*\(([^()]{1,64})\)\s*$/u);
  if (parenMatch) {
    const prefix = parenMatch[1].trim();
    const clauses = parenMatch[2].split(/\s*[,·•;]\s*/u).map((s) => s.trim()).filter(Boolean);
    if (prefix && clauses.length > 0) {
      let matchedIdx = -1;
      let matchedToken: ParsedAcpEffortToken | null = null;
      let matchCount = 0;
      for (let i = 0; i < clauses.length; i += 1) {
        const tok = parseAcpEffortToken(clauses[i], { allowBooleanWords: false, allowNeutral: false });
        if (tok) {
          matchedIdx = i;
          matchedToken = tok;
          matchCount += 1;
        }
      }
      if (matchCount === 1 && matchedToken && matchedIdx >= 0) {
        const remaining = clauses.filter((_, i) => i !== matchedIdx);
        const baseDisplay = remaining.length > 0 ? `${prefix} (${remaining.join(', ')})` : prefix;
        const baseKey = `name:${baseDisplay.trim().toLowerCase().replace(/\s+/gu, ' ')}`;
        return { strategy: 'name', baseKey, baseDisplay, token: matchedToken };
      }
    }
  }

  const rawVal = choice.value.trim();
  const bracketMatch = rawVal.match(/^(.+?)\[([^\[\]]{1,128})\]$/u);
  if (bracketMatch) {
    const prefix = bracketMatch[1].trim();
    const pairs = bracketMatch[2].split(',').map((s) => s.trim()).filter(Boolean);
    if (prefix && pairs.length > 0) {
      let matchedIdx = -1;
      let matchedToken: ParsedAcpEffortToken | null = null;
      let matchCount = 0;
      let invalidPair = false;
      const normalizedPairs: { readonly k: string; readonly raw: string }[] = [];
      for (let i = 0; i < pairs.length; i += 1) {
        const eqIdx = pairs[i].indexOf('=');
        if (eqIdx <= 0) {
          invalidPair = true;
          break;
        }
        const keyRaw = pairs[i].slice(0, eqIdx).trim();
        const valRaw = pairs[i].slice(eqIdx + 1).trim();
        const normKey = normalizeAcpOptionKey(keyRaw);
        normalizedPairs.push({ k: normKey, raw: `${keyRaw.toLowerCase()}=${valRaw.toLowerCase()}` });
        if (ACP_BRACKET_EFFORT_KEYS.has(normKey)) {
          const allowBool = normKey === 'thinking' || normKey === 'reasoning';
          const tok = parseAcpEffortToken(valRaw, { allowBooleanWords: allowBool, allowNeutral: false });
          if (tok) {
            matchedIdx = i;
            matchedToken = tok;
            matchCount += 1;
          }
        }
      }
      if (!invalidPair && matchCount === 1 && matchedToken && matchedIdx >= 0) {
        const remaining = normalizedPairs
          .filter((_, i) => i !== matchedIdx)
          .sort((a, b) => a.k.localeCompare(b.k))
          .map((p) => p.raw);
        const baseKey = `bracket:${prefix.toLowerCase()}${remaining.length ? `[${remaining.join(',')}]` : ''}`;
        return { strategy: 'bracket', baseKey, baseDisplay: prefix, token: matchedToken };
      }
    }
  }

  const suffixMatch = rawVal.match(
    /^(.+?)([:/@_-])(minimal|x[-_]?low|extra[-_]?low|low|medium|high|x[-_]?high|extra[-_]?high|max|thinking|no[-_]?thinking)$/iu,
  );
  if (suffixMatch) {
    const prefix = suffixMatch[1].trim();
    const suffixToken = parseAcpEffortToken(suffixMatch[3], { allowBooleanWords: false, allowNeutral: false });
    if (prefix && suffixToken && !/(?:^|[:/@_-])(?:extra|very|no|x)$/iu.test(prefix)) {
      return {
        strategy: 'val',
        baseKey: `val:${prefix.toLowerCase()}`,
        baseDisplay: prefix,
        token: suffixToken,
      };
    }
  }

  return null;
}

/**
 * Resolve unified single-session reasoning control from discovered ACP configOptions.
 * Priority:
 *  1) Native reasoning select (`category: 'thought_level'` or recognized reasoning ID)
 *  2) Native reasoning boolean toggle (`type: 'boolean'` for thinking/reasoning)
 *  3) Generic zero-hardcoded model-variant family synthesis from `model` select choices
 */
export function resolveAcpReasoningControl(
  options: readonly AcpDiscoveredOption[] | null | undefined,
  activeConfigOptions?: Readonly<AcpConfigOptions> | null,
): AcpReasoningControl | null {
  if (!Array.isArray(options) || options.length === 0) return null;

  // Priority 1: Native reasoning select option
  const explicitCatThought = options.find(
    (opt) => opt?.type === 'select' && normalizeAcpOptionKey(opt.category) === 'thought_level',
  );
  const thoughtSelectOpt = explicitCatThought ?? options.find((opt) => isAcpReasoningSelectOption(opt));
  if (thoughtSelectOpt) {
    const choices = flattenAcpOptionChoices(thoughtSelectOpt);
    if (choices.length < 2) return null;
    const valueSet = new Set(choices.map((c) => c.value));
    const defaultEffort = typeof thoughtSelectOpt.currentValue === 'string' && valueSet.has(thoughtSelectOpt.currentValue)
      ? thoughtSelectOpt.currentValue
      : undefined;
    const activeRaw = activeConfigOptions?.[thoughtSelectOpt.id];
    const currentEffort = typeof activeRaw === 'string' && valueSet.has(activeRaw) ? activeRaw : defaultEffort;
    return {
      source: 'native_select',
      optionId: thoughtSelectOpt.id,
      efforts: choices.map((c) => ({
        id: c.value,
        name: c.name,
        ...(c.description ? { description: c.description } : {}),
        targetValue: c.value,
      })),
      ...(currentEffort ? { currentEffort } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  // Priority 2: Native reasoning boolean option
  const boolCatOpt = options.find(
    (opt) => opt?.type === 'boolean' && normalizeAcpOptionKey(opt.category) === 'thought_level',
  );
  const thoughtBoolOpt = boolCatOpt ?? options.find((opt) => isAcpReasoningBooleanOption(opt));
  if (thoughtBoolOpt) {
    const defaultEffort = typeof thoughtBoolOpt.currentValue === 'boolean'
      ? (thoughtBoolOpt.currentValue ? 'on' : 'off')
      : undefined;
    const activeRaw = activeConfigOptions?.[thoughtBoolOpt.id];
    const currentEffort = typeof activeRaw === 'boolean'
      ? (activeRaw ? 'on' : 'off')
      : defaultEffort;
    return {
      source: 'native_boolean',
      optionId: thoughtBoolOpt.id,
      efforts: [
        { id: 'off', name: 'Off', targetValue: false },
        { id: 'on', name: 'On', targetValue: true },
      ],
      ...(currentEffort ? { currentEffort } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  // Priority 3: Generic model-variant family grouping from `model` select options
  const modelOpt = options.find(
    (opt) =>
      opt?.type === 'select' &&
      (normalizeAcpOptionKey(opt.category) === 'model' ||
        (!opt.category && normalizeAcpOptionKey(opt.id) === 'model')),
  );
  if (!modelOpt) return null;
  const modelChoices = flattenAcpOptionChoices(modelOpt);
  if (modelChoices.length < 2) return null;

  const choiceByValue = new Map(modelChoices.map((c) => [c.value, c] as const));
  const explicitModelVal = activeConfigOptions?.[modelOpt.id];
  const activeModelValue = typeof explicitModelVal === 'string' && choiceByValue.has(explicitModelVal)
    ? explicitModelVal
    : typeof modelOpt.currentValue === 'string' && choiceByValue.has(modelOpt.currentValue)
      ? modelOpt.currentValue
      : undefined;
  if (!activeModelValue) return null;

  interface VariantEntry {
    readonly choice: AcpConfigChoice;
    readonly token: ParsedAcpEffortToken;
  }
  interface VariantGroup {
    readonly strategy: 'name' | 'bracket' | 'val';
    readonly baseKey: string;
    readonly baseDisplay: string;
    readonly entries: VariantEntry[];
  }

  const groups = new Map<string, VariantGroup>();
  const bareChoices: AcpConfigChoice[] = [];

  for (const choice of modelChoices) {
    const parsed = parseModelVariantChoice(choice);
    if (!parsed) {
      bareChoices.push(choice);
      continue;
    }
    let group = groups.get(parsed.baseKey);
    if (!group) {
      group = {
        strategy: parsed.strategy,
        baseKey: parsed.baseKey,
        baseDisplay: parsed.baseDisplay,
        entries: [],
      };
      groups.set(parsed.baseKey, group);
    }
    group.entries.push({ choice, token: parsed.token });
  }

  // Drop bare `val:` groups that contain ONLY `max` (e.g. `qwen-max` next to `qwen`).
  for (const [key, group] of groups) {
    if (group.strategy === 'val' && group.entries.every((e) => e.token.id === 'max')) {
      groups.delete(key);
    }
  }

  // Attach unsuffixed base siblings only when the family has a toggle_on variant or >= 2 suffixed siblings.
  const STANDARD_BASE_TOKEN: ParsedAcpEffortToken = { id: 'standard', rank: 5, label: 'Standard', kind: 'neutral' };
  for (const bare of bareChoices) {
    const bareNameKey = `name:${bare.name.trim().toLowerCase().replace(/\s+/gu, ' ')}`;
    const bareValLower = bare.value.trim().toLowerCase();
    const candidates = [bareNameKey, `bracket:${bareValLower}`, `val:${bareValLower}`];
    for (const candidateKey of candidates) {
      const group = groups.get(candidateKey);
      if (!group) continue;
      const hasToggle = group.entries.some((e) => e.token.kind === 'toggle_on');
      if (hasToggle || group.entries.length >= 2) {
        group.entries.push({ choice: bare, token: STANDARD_BASE_TOKEN });
        break;
      }
    }
  }

  let activeGroup: VariantGroup | null = null;
  let activeEntry: VariantEntry | null = null;
  for (const group of groups.values()) {
    const found = group.entries.find((e) => e.choice.value === activeModelValue);
    if (found) {
      activeGroup = group;
      activeEntry = found;
      break;
    }
  }
  if (!activeGroup || !activeEntry || activeGroup.entries.length < 2) return null;

  const seenTierIds = new Set<string>();
  for (const entry of activeGroup.entries) {
    if (seenTierIds.has(entry.token.id)) {
      // Fail closed on ambiguous effort collisions within the same group.
      return null;
    }
    seenTierIds.add(entry.token.id);
  }

  const sorted = [...activeGroup.entries].sort((a, b) => a.token.rank - b.token.rank);
  const currentEffort = activeEntry.token.id;
  const defaultEntry = typeof modelOpt.currentValue === 'string'
    ? sorted.find((e) => e.choice.value === modelOpt.currentValue)
    : undefined;
  const defaultEffort = defaultEntry ? defaultEntry.token.id : currentEffort;

  return {
    source: 'model_variant',
    optionId: modelOpt.id,
    baseModelName: activeGroup.baseDisplay,
    efforts: sorted.map((e) => ({
      id: e.token.id,
      name: e.token.label,
      ...(e.choice.description ? { description: e.choice.description } : {}),
      targetValue: e.choice.value,
    })),
    currentEffort,
    defaultEffort,
  };
}
