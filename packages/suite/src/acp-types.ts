/**
 * Client-safe contracts, presets, and sanitization helpers for ADR-138 external ACP delegation (`shared` group).
 * Zero `node:*`, zero React, zero DSH SDK runtime imports.
 */

export const ACP_PLUGIN_RECORD_START = 'plugin:omnisurge-acp/task-start' as const;
export const ACP_PLUGIN_RECORD_UPDATE = 'plugin:omnisurge-acp/task-update' as const;
export const ACP_PLUGIN_RECORD_END = 'plugin:omnisurge-acp/task-end' as const;
export const ACP_CHAT_NODE_KIND = 'omnisurge-acp-task' as const;
export const ACP_SETTINGS_CARD_ID = 'omnisurge.acp' as const;
export const ACP_SETTINGS_ORDER = 45;

export const ACP_STORE_VERSION = 1;
export const ACP_PROBE_CACHE_VERSION = 1;
export const ACP_DEFAULT_MAX_CONCURRENT = 4;
export const ACP_DEFAULT_WARM_POOL_LIMIT = 4;
export const ACP_DEFAULT_WARM_TTL_MS = 10 * 60 * 1000;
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
    emblem: 'CC',
    defaultCommand: 'claude-agent-acp',
    commandCandidates: ['claude-agent-acp', 'claude-code-acp'],
    defaultArgs: [],
    recommendedCredentials: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
    installHints: ['npm install -g @zed-industries/claude-agent-acp'],
  },
  {
    id: 'codex',
    displayName: 'Codex CLI',
    emblem: 'CX',
    defaultCommand: 'codex-acp',
    commandCandidates: ['codex-acp'],
    defaultArgs: [],
    recommendedCredentials: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    installHints: ['npm install -g @zed-industries/codex-acp'],
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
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
}

export interface AcpAgentView extends AcpProbeState {
  readonly id: string;
  readonly builtIn: boolean;
  readonly enabled: boolean;
  readonly displayName: string;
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
}

export interface AcpSettings {
  readonly leadAgentAutoApproveWorkspace: boolean;
  readonly cardAppearance: AcpCardAppearance;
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
  readonly costUsd?: number;
}

const ACP_USAGE_FIELDS: readonly (keyof AcpUsageInfo)[] = [
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'thoughtTokens',
  'cachedReadTokens',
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
}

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
