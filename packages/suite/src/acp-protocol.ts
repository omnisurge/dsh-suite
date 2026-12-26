import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { acpAbsolutePathDirs, getBuiltInAcpPreset, resolveAcpBinary } from './acp-presets.js';
import { preparePrivateAcpGeminiHome } from './acp-store.js';
import { resolveDshHome } from './dsh-home.js';
import {
  accountCapabilities,
  isDeviceElicitationId,
  isDeviceLoginRequest,
  readDeviceCodeElicitation,
  type AccountCapabilities,
} from './acp-account-wire.js';
import {
  ACP_SECRET_VALUE_RE,
  hasAcpCredentialUrl,
  isAcpConfigId,
  isAcpSelectionId,
  isForbiddenAcpEnvName,
  normalizeAcpUsage,
  sanitizeAcpDisplayText,
  type AcpAgentCapabilitiesView,
  type AcpAuthMethod,
  type AcpConfigChoice,
  type AcpConfigFallbackKind,
  type AcpConfigGroup,
  type AcpDiscoveredOption,
  type AcpOptionValue,
  type AcpUsageInfo,
} from './acp-types.js';

export const ACP_DEFAULT_RPC_TIMEOUT_MS = 30_000;
export const ACP_DEFAULT_STEER_TIMEOUT_MS = 15_000;
const ACP_MAX_LINE_BYTES = 8 * 1024 * 1024;
const ACP_MAX_STDERR_BYTES = 4096;
const ACP_MAX_OUTBOUND_QUEUE_FRAMES = 256;
const ACP_MAX_OUTBOUND_QUEUE_BYTES = 1024 * 1024;
/** Adapter-authored error text is classified on a bounded prefix (see classifyAcpResumeFailure): the text is
 * never displayed, and its length is the adapter's to choose, up to a whole 8 MB JSON-RPC line. */
const RESUME_CLASSIFY_TEXT_LIMIT = 8 * 1024;

const CHILD_PROXY_ENV_ALLOWLIST = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
] as const;

const CHILD_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'COLORTERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  ...CHILD_PROXY_ENV_ALLOWLIST,
];

export class AcpProtocolError extends Error {
  readonly code: string;
  retryAfterMs?: number;
  /** Structured JSON-RPC error detail when this failure came from an adapter error response. */
  readonly rpc?: { readonly code: number | null; readonly message: string };

  constructor(code: string, message: string, rpc?: { readonly code: number | null; readonly message: string }) {
    super(message.startsWith(code) ? message : `${code}: ${message}`);
    this.name = 'AcpProtocolError';
    this.code = code;
    if (rpc) this.rpc = rpc;
  }
}

export interface AcpMcpServerHeader {
  readonly name: string;
  readonly value: string;
}

export interface AcpMcpServerEntry {
  readonly type: 'http';
  readonly name: string;
  readonly url: string;
  readonly headers: readonly AcpMcpServerHeader[];
}

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly authMethods: readonly AcpAuthMethod[];
  readonly capabilities: AcpAgentCapabilitiesView;
  /** What the same initialize response declared for account state, sign-in, sign-out, and quota. */
  readonly account?: AccountCapabilities;
}

export interface AcpNewSessionResult {
  readonly sessionId: string;
  readonly configOptions: readonly AcpDiscoveredOption[];
}

export interface AcpPromptResult {
  readonly stopReason: string;
  readonly usage?: AcpUsageInfo;
}

export type AcpPromptBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly data: string }
  | { readonly type: 'resource_link'; readonly uri: string; readonly name?: string; readonly mimeType?: string };

export interface AcpPermissionResponsePayload {
  readonly outcome:
    | { readonly outcome: 'selected'; readonly optionId: string }
    | { readonly outcome: 'cancelled' };
}

export interface AcpConnectionHandlers {
  readonly onSessionUpdate?: (params: Record<string, unknown>) => void;
  readonly onPermissionRequest?: (
    params: Record<string, unknown>,
  ) => Promise<AcpPermissionResponsePayload>;
  readonly onUnexpectedClose?: (error: Error) => void;
}

/** Optional public launch-environment snapshot; no production dependency on the launcher. */
export interface AcpLaunchEnvironment {
  get(name: string): { readonly value: string } | undefined;
}

export interface AcpConnectionOptions {
  readonly command: string;
  readonly configuredCommand: string;
  readonly agentId: string;
  readonly profileDir: string | null;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly secrets: Record<string, string>;
  readonly launchEnvironment?: AcpLaunchEnvironment;
  readonly graceEofMs?: number;
  readonly graceTermMs?: number;
  readonly handlers?: AcpConnectionHandlers;
  /** Account-only connections: declares URL elicitation so the official Codex device-code login can reach this sink.
   * The URL and one-time code are never logged, stored, or forwarded to a session. */
  readonly onDeviceCode?: (url: string, code: string) => void;
  /** A connection-level invalidation hint. The connection owner supplies account provenance. */
  readonly onQuotaUpdate?: () => void;
}

interface PendingRpc {
  readonly method: string;
  /** True only for the official Codex device-code authenticate request that owns a URL elicitation. */
  readonly deviceLogin: boolean;
  readonly timer: ReturnType<typeof setTimeout> | null;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface QueuedFrame {
  readonly line: string;
  readonly bytes: number;
}

export type AcpResumeFailureKind =
  | 'unsupported'
  | 'auth'
  | 'transient'
  | 'busy'
  | 'invalid-request'
  | 'invalid-params'
  | 'session-missing'
  | 'unknown';

// Match the subject of the reason. A parent thread or a missing session field
// says nothing about whether the requested session can still be recovered.
const MISSING_SESSION = /^(?:session|thread)(?:\s+id)?\s+(?:(?:is |was |has been )?(?:not found|missing|expired|unknown)|(?:does not|doesn't|did not|no longer) exists?)(?=$|[.:!])/i;
const UNKNOWN_SESSION = /^(?:no such|unknown) (?:session|thread)(?=$|[.:!])/i;
const ACP_RESUME_BUSY_RE = /\b(?:lock(?:ed)?|in\s+use|another\s+(?:client|process|agent)|already\s+(?:in\s+use|open|active))\b/i;

/**
 * Classify a failed session/resume or session/load attempt without re-sending anything.
 * Lead recovery uses this to decide whether a new session may safely replace the old one:
 * only an explicitly missing/unsupported session may be replaced; auth and transient failures
 * must never silently overwrite a live external session.
 */
export function classifyAcpResumeFailure(err: unknown): AcpResumeFailureKind {
  const code = err instanceof AcpProtocolError ? err.code : '';
  if (code === 'ACP_RESUME_UNSUPPORTED' || code === 'ACP_METHOD_NOT_FOUND') return 'unsupported';
  if (code === 'ACP_AUTH_REQUIRED') return 'auth';
  if (
    code === 'ACP_RPC_TIMEOUT'
    || code === 'ACP_ABORTED'
    || code === 'ACP_CLOSED'
    || code === 'ACP_NOT_CONNECTED'
    || code === 'ACP_PROCESS_EXITED'
    || code === 'ACP_WRITE_FAILED'
    || code === 'ACP_WRITE_BACKPRESSURE'
  ) {
    return 'transient';
  }
  const rpc = err instanceof AcpProtocolError ? err.rpc : undefined;
  const rpcCode = rpc?.code ?? Number(/^ACP_RPC_(-?[0-9]+)$/.exec(code)?.[1]);
  // The composed message starts with ACP_RPC_<n>: <method>: <adapter reason>. The method is
  // session/resume or session/load, so matching the composed text let that prefix plus any later
  // invalid/expired/unknown word pretend the target session was missing. Classify only the adapter's
  // own reason text, bounded: evidence, not display (a long session list must not stall the Host).
  let message = rpc ? rpc.message : (err instanceof Error ? err.message : String(err));
  if (!rpc) {
    if (err instanceof AcpProtocolError && message.startsWith(err.code + ': ')) message = message.slice(err.code.length + 2);
    message = message.replace(/^(?:session\/resume|session\/load):\s*/i, '');
  }
  message = message.slice(0, RESUME_CLASSIFY_TEXT_LIMIT).trim();

  // A standard JSON-RPC rejection names the request layer, not the session's existence. Handle those
  // before any phrase match: a write-lock invalid request or malformed MCP params mentions the session.
  if (rpcCode === -32600) return ACP_RESUME_BUSY_RE.test(message) ? 'busy' : 'invalid-request';
  if (rpcCode === -32602) return 'invalid-params';
  if (rpcCode === -32000) return 'auth';
  if (/\b(?:auth(?:entication|orization)?|login|sign[ -]?in|unauthori[sz]ed|forbidden|401|403)\b/i.test(message)) return 'auth';
  if (MISSING_SESSION.test(message) || UNKNOWN_SESSION.test(message)) return 'session-missing';
  return 'unknown';
}

export function buildSanitizedChildEnv(
  agentEnv: Readonly<Record<string, string>>,
  resolvedSecrets: Readonly<Record<string, string>>,
  parentEnv: NodeJS.ProcessEnv = process.env,
  snapshot?: AcpLaunchEnvironment,
): { readonly childEnv: Record<string, string>; readonly secretValues: string[] } {
  const childEnv: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const val = parentEnv[key];
    if (typeof val === 'string') {
      childEnv[key] = val;
    }
  }
  for (const key of CHILD_PROXY_ENV_ALLOWLIST) {
    if (typeof childEnv[key] === 'string') continue;
    const value = snapshot?.get(key)?.value;
    // Fallback is limited to non-secret proxy settings. In particular, don't import proxy userinfo from .env.
    if (typeof value === 'string' && !value.includes('@') && !ACP_SECRET_VALUE_RE.test(value)) childEnv[key] = value;
  }
  for (const [key, val] of Object.entries(agentEnv)) {
    if (!isForbiddenAcpEnvName(key) && typeof val === 'string') {
      childEnv[key] = val;
    }
  }
  const secretValues: string[] = [];
  for (const [key, val] of Object.entries(resolvedSecrets)) {
    if (!isForbiddenAcpEnvName(key) && typeof val === 'string' && val.length > 0) {
      childEnv[key] = val;
      secretValues.push(val);
    }
  }
  return { childEnv, secretValues };
}

function proxySecretValues(childEnv: Readonly<Record<string, string>>): string[] {
  const values = new Set<string>();
  for (const key of CHILD_PROXY_ENV_ALLOWLIST) {
    const raw = childEnv[key];
    const userInfo = raw?.trim().match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/\s?#]+)@[^/\s@?#]+/i)?.[1];
    if (!userInfo) continue;
    const separator = userInfo.indexOf(':');
    const password = separator < 0 ? '' : userInfo.slice(separator + 1);
    // A username beside a password is not itself a secret. Without a password, it may be the token.
    const token = separator < 0 ? userInfo : userInfo.slice(0, separator);
    const parts = [[userInfo, password ? 1 : 4], [password || token, 4]] as const;
    for (const [part, minLength] of parts) {
      if (part.length >= minLength) values.add(part);
      try {
        const decoded = decodeURIComponent(part);
        if (decoded.length >= minLength) values.add(decoded);
      } catch { /* malformed escapes still match literally */ }
    }
  }
  return [...values];
}

export async function launchEnvironment(options: AcpConnectionOptions): Promise<{ childEnv: Record<string, string>; args: readonly string[] }> {
  const { childEnv } = buildSanitizedChildEnv(options.env, options.secrets, process.env, options.launchEnvironment);
  const node = await resolveAcpBinary('node');
  const path = new Set([
    dirname(options.command),
    ...(node.resolvedPath ? [dirname(node.resolvedPath)] : []),
    ...acpAbsolutePathDirs(childEnv.PATH),
  ]);
  childEnv.PATH = [...path].join(delimiter);

  let args = options.args;
  if (options.agentId === 'antigravity') {
    if (!childEnv.ANTIGRAVITY_HARNESS_PATH?.trim()) {
      const binary = await realpath(options.command);
      const harnessName = process.platform === 'win32' ? 'localharness_external.exe' : 'localharness_external';
      const harness = await resolveAcpBinary(join(dirname(binary), harnessName));
      if (harness.resolvedPath) childEnv.ANTIGRAVITY_HARNESS_PATH = harness.resolvedPath;
    }
    if (!childEnv.GEMINI_HOME?.trim()) {
      const previousHome = join(resolveDshHome(undefined, process.env), 'antigravity');
      const existingSettings = await stat(join(previousHome, 'antigravity-acp', 'settings.json')).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined;
        throw err;
      });
      if (existingSettings?.isFile()) {
        childEnv.GEMINI_HOME = previousHome;
      } else if (options.profileDir) {
        childEnv.GEMINI_HOME = await preparePrivateAcpGeminiHome(options.profileDir);
      } else {
        throw new AcpProtocolError('ACP_PROFILE_UNAVAILABLE', 'Antigravity needs a profile settings directory.');
      }
    }
    for (const key of ['AGY_ACP_FORCE_FILE_STORAGE', 'PYTHONUNBUFFERED', 'ELECTRON_RUN_AS_NODE']) {
      if (!childEnv[key]?.trim()) childEnv[key] = '1';
    }
    if (
      args.length === 0 && options.configuredCommand === getBuiltInAcpPreset(options.agentId)?.defaultCommand &&
      /^agy(?:\.(?:exe|com))?$/i.test(basename(options.command))
    ) {
      args = ['acp'];
    }
  }
  return { childEnv, args };
}

const ACP_URL_USERINFO = /(^|[^a-z0-9+.-])([0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const PEM_END_PREFIX = '-----END ';
const PEM_END_LABEL = 'PRIVATE KEY';
const ACP_TEXT_REDACTIONS = ([
  ['(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)[\\s\\S]*?(' + PEM_END_PREFIX + '[A-Z0-9 ]*' + PEM_END_LABEL + '-----|$)', '[REDACTED_PRIVATE_KEY]', 'pem'],
  [/(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})/.source, '[REDACTED_TOKEN]', 'token'],
  [/Bearer\s+\S{12,}/.source, 'Bearer [REDACTED]', 'bearer'],
] as const).map(([source, replacement, format]) => ({
  pattern: new RegExp((format === 'pem' ? '' : '(?<![A-Za-z0-9])') + source, 'gi'),
  afterKnown: format === 'pem' ? null : new RegExp(source, 'iy'),
  replacement,
  format,
}));

type StderrToken = 'token' | 'github' | 'slack' | 'bearer';
type StderrContinuation = { kind: StderrToken } | { kind: 'pem'; prefix: string; label: string | null; dashes: number };

/** Render a prefix without first destroying the text of an overlapping match. */
function projectStderr(raw: string, boundary: number, known: readonly string[], maskedPrefix: number,
  retainedEnds: readonly number[] = []) {
  const spans: { start: number; end: number; replacement: string; open?: StderrToken | 'pem'; pemBody?: number }[] = [];
  const visible = raw.slice(maskedPrefix);
  function* matchesInTail(pattern: RegExp) {
    if (maskedPrefix) {
      // A hidden prefix may be the start of a recognizable format completed in this chunk.
      for (const match of raw.matchAll(pattern)) {
        if (match.index >= maskedPrefix) break;
        if (match.index + match[0].length > maskedPrefix) yield { match, start: match.index };
      }
    }
    for (const match of visible.matchAll(pattern)) yield { match, start: maskedPrefix + match.index };
  }
  for (const { match, start } of matchesInTail(ACP_URL_USERINFO)) {
    spans.push({ start: start + match[1].length + match[2].length, end: start + match[0].length - 1,
      replacement: '[REDACTED]' });
  }
  const knownEnds = new Set(retainedEnds);
  for (const value of known) {
    if (!value) continue;
    const endsInWord = /[A-Za-z0-9]$/.test(value);
    for (let start = raw.indexOf(value); start !== -1; start = raw.indexOf(value, start + 1)) {
      const end = start + value.length;
      spans.push({ start, end, replacement: '[REDACTED]' });
      if (endsInWord) knownEnds.add(end);
    }
  }
  for (const { pattern, afterKnown, replacement, format } of ACP_TEXT_REDACTIONS) {
    const record = (match: RegExpExecArray, start: number) => {
      const end = start + match[0].length;
      const open = end !== raw.length || (format === 'pem' && match[2]) ? undefined
        : format !== 'token' ? format
          : /^xox[baprs]-/i.test(match[0]) ? 'slack' : /^gh[pousr]_/i.test(match[0]) ? 'github' : 'token';
      spans.push({ start, end, replacement, open,
        pemBody: open === 'pem' ? start + match[1].length : undefined });
    };
    for (const { match, start } of matchesInTail(pattern)) record(match, start);
    // A masked word ending is a boundary, but matching must still see the original spans.
    if (afterKnown) {
      for (const offset of knownEnds) {
        if (offset >= raw.length) continue;
        afterKnown.lastIndex = offset;
        const match = afterKnown.exec(raw);
        if (match && offset + match[0].length > maskedPrefix) record(match, offset);
      }
    }
  }
  let end = boundary;
  let cursor = maskedPrefix;
  let maskedFrom = 0;
  let open: StderrContinuation['kind'] | undefined;
  let pemBody: number | undefined;
  const parts: string[] = [];
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (span.start >= end) break;
    end = Math.max(end, span.end);
    if (span.start >= cursor) {
      parts.push(raw.slice(cursor, span.start), span.replacement);
      maskedFrom = span.start;
    }
    cursor = Math.max(cursor, span.end);
    // An inner token cannot shorten the still-open outer PEM or Bearer span.
    if (span.open && (!open || span.open === 'pem')) {
      open = span.open;
      pemBody = span.pemBody;
    }
  }
  parts.push(raw.slice(cursor, end));
  return { text: parts.join(''), end, maskedFrom: cursor === end ? maskedFrom : end, knownEnds, open, pemBody };
}

export function redactAcpSecrets(text: string, secretValues: readonly string[]): string {
  if (!text) return '';
  return projectStderr(text, text.length, [...new Set(secretValues.filter(Boolean))], 0).text;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

const ACP_PROTOCOL_REASONING_IDS = new Set([
  'thought_level',
  'reasoning_effort',
  'thinking_level',
  'thinking_effort',
  'effort_level',
  'effort',
  'reasoning_level',
  'reasoning',
]);

export function acpConfigKind(option: Pick<AcpDiscoveredOption, 'category' | 'id'>): 'mode' | 'model' | 'thought_level' | 'model_config' | undefined {
  const rawCat = option.category?.trim().toLowerCase().replace(/[-.\s]+/gu, '_');
  if (rawCat) {
    if (rawCat === 'model' || rawCat === 'mode' || rawCat === 'thought_level' || rawCat === 'model_config') {
      return rawCat;
    }
    if (rawCat !== 'other') {
      return undefined;
    }
  }
  const idKind = option.id?.trim().toLowerCase().replace(/[-.\s]+/gu, '_');
  if (!idKind) return undefined;
  if (idKind === 'model' || idKind === 'mode' || idKind === 'model_config') return idKind;
  if (ACP_PROTOCOL_REASONING_IDS.has(idKind)) return 'thought_level';
  return undefined;
}

function acpWireSelection(raw: unknown, secrets: readonly string[]): string | undefined {
  return isAcpSelectionId(raw) && redactAcpSecrets(raw, secrets) === raw ? raw : undefined;
}

function acpWireText(raw: unknown, secrets: readonly string[], max: number): string | undefined {
  return typeof raw === 'string' ? sanitizeAcpDisplayText(redactAcpSecrets(raw, secrets), max) || undefined : undefined;
}

/** Convert current and legacy ACP catalogues into safe, exact selectable identifiers. */
function normalizeConfigOptions(res: Record<string, unknown> | null, secrets: readonly string[]): AcpDiscoveredOption[] | undefined {
  const modes = asObject(res?.modes);
  const models = asObject(res?.models);
  if (!Array.isArray(res?.configOptions) && !modes && !models) return undefined;

  function choice(raw: Record<string, unknown>, candidate: unknown): AcpConfigChoice | undefined {
    const value = acpWireSelection(candidate, secrets);
    if (!value) return undefined;
    const name = acpWireText(raw.name, secrets, 160) ?? value;
    const description = acpWireText(raw.description, secrets, 500);
    return { value, name, ...(description ? { description } : {}) };
  }

  function choices(raw: unknown, field: 'value' | 'id' | 'modelId'): AcpConfigChoice[] {
    if (!Array.isArray(raw)) return [];
    return raw.flatMap(item => {
      const parsed = asObject(item);
      const result = parsed && choice(parsed, parsed[field] ?? (field === 'modelId' ? parsed.id : undefined));
      return result ? [result] : [];
    });
  }

  const options = new Map<string, AcpDiscoveredOption>();
  for (const item of (Array.isArray(res?.configOptions) ? res.configOptions : [])) {
    const wire = asObject(item);
    if (!wire || (wire.type !== 'select' && wire.type !== 'boolean')) continue;
    const id = acpWireSelection(wire.id ?? wire.configId, secrets);
    if (!id || !isAcpConfigId(id) || options.has(id)) continue;
    const name = acpWireText(wire.name, secrets, 160) ?? id;
    const description = acpWireText(wire.description, secrets, 500);
    const category = acpWireSelection(wire.category, secrets);
    const common = { id, name, ...(description ? { description } : {}), ...(category ? { category } : {}) };
    if (wire.type === 'boolean') {
      options.set(id, { ...common, type: 'boolean', ...(typeof wire.currentValue === 'boolean' ? { currentValue: wire.currentValue } : {}) });
      continue;
    }
    const currentValue = acpWireSelection(wire.currentValue, secrets);
    const flat = choices(wire.options, 'value');
    const groups = new Map<string, AcpConfigGroup>();
    // ACP groups are normally embedded in options; also accept a separate groups list.
    for (const item of [...(Array.isArray(wire.options) ? wire.options : []), ...(Array.isArray(wire.groups) ? wire.groups : [])]) {
      const rawGroup = asObject(item);
      const group = acpWireSelection(rawGroup?.group, secrets);
      if (!group || !rawGroup || groups.has(group)) continue;
      const items = choices(rawGroup.options, 'value');
      if (items.length) groups.set(group, { group, name: acpWireText(rawGroup.name, secrets, 160) ?? group, options: items });
    }
    options.set(id, {
      ...common, type: 'select', ...(currentValue ? { currentValue } : {}),
      ...(Array.isArray(wire.options) && (flat.length || !groups.size) ? { options: flat } : {}),
      ...(groups.size || Array.isArray(wire.groups) ? { groups: [...groups.values()] } : {}),
    });
  }

  function addLegacy(kind: AcpConfigFallbackKind, name: string, available: unknown, current: unknown, field: 'id' | 'modelId') {
    if (options.has(kind) || [...options.values()].some(option => acpConfigKind(option) === kind)) return;
    const entries = choices(available, field);
    const currentValue = acpWireSelection(current, secrets);
    options.set(kind, {
      id: kind, category: kind, name, type: 'select', fallbackKind: kind,
      ...(currentValue ? { currentValue } : {}), ...(Array.isArray(available) ? { options: entries } : {}),
    });
  }
  if (modes) addLegacy('mode', 'Mode', modes.availableModes, modes.currentModeId, 'id');
  if (models) addLegacy('model', 'Model', models.availableModels, models.currentModelId, 'modelId');
  return [...options.values()];
}

function hasRpcId(msg: Record<string, unknown>): msg is Record<string, unknown> & { id: string | number } {
  return (
    Object.prototype.hasOwnProperty.call(msg, 'id') &&
    (typeof msg.id === 'number' || typeof msg.id === 'string')
  );
}

function signalChildProcess(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // Ignore ESRCH if the process group already exited.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore if already dead.
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === 'win32' || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

async function teardownPosixProcessGroup(pid: number, graceTermMs: number): Promise<void> {
  if (!isProcessGroupAlive(pid)) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + Math.max(50, graceTermMs);
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!isProcessGroupAlive(pid)) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Ignore ESRCH if already exited.
  }
  const killDeadline = Date.now() + 500;
  while (Date.now() < killDeadline && isProcessGroupAlive(pid)) {
    await new Promise((r) => setTimeout(r, 30));
  }
}

export class AcpClientConnection {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private secretValues: readonly string[];
  private handlers: AcpConnectionHandlers;
  private readonly sessionHandlers = new Map<string, AcpConnectionHandlers>();
  private readonly namedSessions = new Set<string>();
  private readonly unexpectedCloseListeners = new Set<(error: Error) => void>();
  private readonly sessionConfigOptions = new Map<string, readonly AcpDiscoveredOption[] | undefined>();
  private readonly graceEofMs: number;
  private readonly graceTermMs: number;
  private readonly decoder = new StringDecoder('utf8');
  private readonly stderrDecoder = new StringDecoder('utf8');
  private stdoutLineBuffer = '';
  private stderrTail = '';
  private stderrPending = '';
  // An already hidden suffix can also begin the next known credential. Never render it.
  private stderrMaskedSuffix = '';
  private stderrKnownEnds: number[] = [];
  private stderrSecretOverlap = 0;
  private stderrOpen: StderrContinuation | undefined;
  private closed = false;
  private exited = false;
  private exitResolve: (() => void) | null = null;
  private readonly exitPromise: Promise<void>;
  private closePromise: Promise<void> | null = null;
  private writeBlocked = false;
  private transportFailure: AcpProtocolError | null = null;
  private readonly outboundQueue: QueuedFrame[] = [];
  private outboundQueueBytes = 0;
  private configOptions: readonly AcpDiscoveredOption[] | undefined;
  capabilities: AcpAgentCapabilitiesView = { loadSession: false, resumeSession: false };
  protocolVersion: number | null = null;
  private initializeResult: AcpInitializeResult | undefined;
  private readonly authStatusWaiters = new Set<(snapshot: Record<string, unknown> | null) => void>();
  private openDeviceElicitationId: string | null = null;

  constructor(private readonly options: AcpConnectionOptions) {
    this.handlers = options.handlers ?? {};
    this.graceEofMs = options.graceEofMs ?? 250;
    this.graceTermMs = options.graceTermMs ?? 600;
    this.secretValues = Object.values(options.secrets).filter(Boolean);
    this.exitPromise = new Promise<void>((resolve) => {
      this.exitResolve = resolve;
    });
  }

  get isAlive(): boolean {
    return this.child !== null && !this.closed && !this.exited;
  }

  /** A connection may serve another turn only while the process is alive AND its transport still works: after a
   * stdin write failure every session sharing it is dead for new turns, even though the process has not exited. */
  get isUsable(): boolean {
    return this.isAlive && this.transportFailure === null;
  }

  /** The negotiated initialize result, kept so a live connection can answer capability-gated account reads. */
  get accountInit(): AcpInitializeResult | undefined {
    return this.initializeResult;
  }

  setHandlers(next: AcpConnectionHandlers): void {
    this.handlers = next;
  }

  registerSessionHandlers(acpSessionId: string, handlers: AcpConnectionHandlers): () => void {
    this.sessionHandlers.set(acpSessionId, handlers);
    const closeListener = handlers.onUnexpectedClose;
    if (closeListener) {
      this.unexpectedCloseListeners.add(closeListener);
    }
    return () => {
      if (this.sessionHandlers.get(acpSessionId) === handlers) {
        this.sessionHandlers.delete(acpSessionId);
      }
      if (closeListener) {
        this.unexpectedCloseListeners.delete(closeListener);
      }
    };
  }

  addUnexpectedCloseListener(listener: (error: Error) => void): () => void {
    this.unexpectedCloseListeners.add(listener);
    return () => {
      this.unexpectedCloseListeners.delete(listener);
    };
  }

  private emitUnexpectedClose(err: Error): void {
    try {
      this.handlers.onUnexpectedClose?.(err);
    } catch {
      // Isolate close listener failures.
    }
    for (const listener of [...this.unexpectedCloseListeners]) {
      try {
        listener(err);
      } catch {
        // Isolate close listener failures.
      }
    }
  }

  get discoveredOptions(): readonly AcpDiscoveredOption[] {
    return this.configOptions ?? [];
  }

  get hasConfigCatalogue(): boolean {
    return this.configOptions !== undefined;
  }

  getSessionDiscoveredOptions(acpSessionId: string): readonly AcpDiscoveredOption[] {
    return this.sessionConfigOptions.get(acpSessionId) ?? [];
  }

  hasSessionConfigCatalogue(acpSessionId: string): boolean {
    return this.sessionConfigOptions.get(acpSessionId) !== undefined;
  }

  redact(text: string): string {
    return redactAcpSecrets(text, this.secretValues);
  }

  addRedactedSecrets(values: readonly string[]): void {
    const extra = values.filter((v) => typeof v === 'string' && v.length > 0);
    if (extra.length === 0) return;
    this.secretValues = [...new Set([...this.secretValues, ...extra])];
    this.stderrSecretOverlap = this.secretValues.reduce((size, value) => Math.max(size, value.length - 1), 0);
  }

  stderrSummary(): string {
    const raw = this.stderrMaskedSuffix + this.stderrPending;
    const pending = projectStderr(raw, raw.length, this.secretValues, this.stderrMaskedSuffix.length, this.stderrKnownEnds).text;
    return (this.stderrTail + pending).slice(-ACP_MAX_STDERR_BYTES).trim();
  }

  /** Discard a protected continuation without retaining the body. Return the first ordinary byte. */
  private skipStderrPrefix(chunk: string): number {
    const open = this.stderrOpen;
    if (!open) return 0;
    if (open.kind !== 'pem') {
      const continuation = open.kind === 'bearer' ? /^\S*/u : open.kind === 'slack' ? /^[A-Za-z0-9-]*/u
        : open.kind === 'github' ? /^[A-Za-z0-9]*/u : /^[A-Za-z0-9_-]*/u;
      const offset = continuation.exec(chunk)![0].length;
      if (offset < chunk.length) this.stderrOpen = undefined;
      return offset;
    }
    for (let i = 0; i < chunk.length; i++) {
      const char = /[a-z]/.test(chunk[i]) ? chunk[i].toUpperCase() : chunk[i];
      if (open.label !== null) {
        if (char === '-' && open.label === PEM_END_LABEL) {
          if (++open.dashes === 5) {
            this.stderrOpen = undefined;
            return i + 1;
          }
        } else if (open.dashes === 0 && /^[A-Z0-9 ]$/u.test(char)) {
          open.label = (open.label + char).slice(-PEM_END_LABEL.length);
        } else {
          open.label = null;
        }
      }
      open.prefix = (open.prefix + char).slice(-PEM_END_PREFIX.length);
      if (open.prefix === PEM_END_PREFIX) {
        open.label = '';
        open.dashes = 0;
      }
    }
    return chunk.length;
  }

  private rememberMaskedSuffix(raw: string, from: number, end: number, knownEnds: Iterable<number>): void {
    const start = Math.max(from, end - this.stderrSecretOverlap);
    this.stderrMaskedSuffix = raw.slice(start, end);
    // Preserve only confirmed boundaries inside the bounded hidden context; the prefix is never rendered.
    this.stderrKnownEnds = start === end ? [] : [...knownEnds].filter(offset => offset >= start && offset <= end)
      .map(offset => offset - start);
  }

  private appendStderr(chunk: string, final = false): void {
    const skip = this.skipStderrPrefix(chunk);
    if (skip > 0) {
      const rawSuffix = this.stderrMaskedSuffix + chunk.slice(0, skip);
      this.rememberMaskedSuffix(rawSuffix, 0, rawSuffix.length, this.stderrKnownEnds);
    }
    this.stderrPending += chunk.slice(skip);
    // Raw overlap is bounded by the diagnostic window and the longest known secret.
    const overlap = Math.max(ACP_MAX_STDERR_BYTES, this.stderrSecretOverlap);
    const boundary = final ? this.stderrPending.length : this.stderrPending.length - overlap;
    if (boundary <= 0) return;
    const prefix = this.stderrMaskedSuffix.length;
    const raw = this.stderrMaskedSuffix + this.stderrPending;
    const { text, end, maskedFrom, knownEnds, open, pemBody } = projectStderr(raw, prefix + boundary, this.secretValues, prefix, this.stderrKnownEnds);
    this.stderrTail = (this.stderrTail + text).slice(-ACP_MAX_STDERR_BYTES);
    this.stderrPending = raw.slice(end);
    this.rememberMaskedSuffix(raw, maskedFrom, end, knownEnds);
    if (final || !open) return;
    if (open === 'pem') {
      this.stderrOpen = { kind: 'pem', prefix: '', label: null, dashes: 0 };
      // Remember a partial END marker already present in this chunk.
      this.skipStderrPrefix(raw.slice(pemBody));
    } else {
      this.stderrOpen = { kind: open };
    }
  }

  async start(): Promise<void> {
    if (this.child || this.closed) return;
    const { childEnv, args } = await launchEnvironment(this.options);
    if (this.closed) return;
    this.secretValues = [...new Set([...this.secretValues, ...proxySecretValues(childEnv)].filter(Boolean))];
    this.stderrSecretOverlap = this.secretValues.reduce((size, value) => Math.max(size, value.length - 1), 0);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const child = spawn(this.options.command, args, {
        cwd: this.options.cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
      });
      this.child = child;

      child.once('error', (err) => {
        const enoent = (err as NodeJS.ErrnoException)?.code === 'ENOENT';
        const wrapped = new AcpProtocolError(
          enoent ? 'ACP_BINARY_NOT_FOUND' : 'ACP_SPAWN_FAILED',
          this.redact(err.message),
        );
        this.exited = true;
        this.exitResolve?.();
        this.failAllPending(wrapped);
        this.settleAuthStatusWaiters();
        if (!settled) {
          settled = true;
          reject(wrapped);
        } else if (!this.closed) {
          this.emitUnexpectedClose(wrapped);
        }
      });

      child.once('spawn', () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      child.stdout.on('data', (chunk: Buffer) => {
        this.onStdoutChunk(chunk);
      });

      child.stderr.on('data', (chunk: Buffer) => {
        this.appendStderr(this.stderrDecoder.write(chunk));
      });

      child.stdin.on('error', (error: Error) => {
        // EPIPE during close/teardown is expected; a broken pipe while the turn is live must
        // settle every pending RPC explicitly instead of leaving it pending forever.
        if (this.closed || this.exited) return;
        this.failTransport(new AcpProtocolError('ACP_WRITE_FAILED', this.redact(error.message || 'ACP stdin write failed.')));
      });

      child.stdin.on('drain', () => {
        this.writeBlocked = false;
        this.flushOutboundQueue();
      });

      child.once('close', (code, signal) => {
        this.appendStderr(this.stderrDecoder.end(), true);
        this.stderrMaskedSuffix = '';
        this.stderrKnownEnds = [];
        this.stderrOpen = undefined;
        this.flushStdoutTrailing();
        this.exited = true;
        this.exitResolve?.();
        const detail = this.stderrSummary();
        const exitMsg = `ACP process exited (code=${String(code)}, signal=${String(signal)})${detail ? `: ${detail}` : ''}`;
        const err = new AcpProtocolError('ACP_PROCESS_EXITED', exitMsg);
        this.failAllPending(err);
        this.settleAuthStatusWaiters();
        if (!settled) {
          settled = true;
          reject(err);
        } else if (!this.closed) {
          this.emitUnexpectedClose(err);
        }
      });
    });
  }

  private onStdoutChunk(chunk: Buffer): void {
    const decoded = this.decoder.write(chunk);
    this.stdoutLineBuffer += decoded;
    if (this.stdoutLineBuffer.length > ACP_MAX_LINE_BYTES) {
      const err = new AcpProtocolError('ACP_FRAME_TOO_LARGE', 'ACP stdout message exceeded 8MB safety limit.');
      this.stdoutLineBuffer = '';
      this.failAllPending(err);
      void this.close();
      return;
    }
    let nlIdx = this.stdoutLineBuffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = this.stdoutLineBuffer.slice(0, nlIdx).replace(/\r$/, '').trim();
      this.stdoutLineBuffer = this.stdoutLineBuffer.slice(nlIdx + 1);
      if (line.length > 0) {
        this.handleLine(line);
      }
      nlIdx = this.stdoutLineBuffer.indexOf('\n');
    }
  }

  private flushStdoutTrailing(): void {
    const rest = (this.stdoutLineBuffer + this.decoder.end()).replace(/\r$/, '').trim();
    this.stdoutLineBuffer = '';
    if (rest.length > 0) {
      this.handleLine(rest);
    }
  }

  private handleLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    const msg = asObject(raw);
    if (!msg) return;

    const method = typeof msg.method === 'string' ? msg.method : undefined;
    if (method && hasRpcId(msg)) {
      void this.handleIncomingRequest(msg.id, method, asObject(msg.params) ?? {});
      return;
    }
    if (method && !hasRpcId(msg)) {
      if (method === 'session/update') {
        const params = asObject(msg.params) ?? {};
        const sessionId = typeof params.sessionId === 'string' && params.sessionId.trim() ? params.sessionId.trim() : undefined;
        const rawUpdate = asObject(params.update) ?? params;
        if (sessionId && rawUpdate.sessionUpdate === 'session_info_update' && typeof rawUpdate.title === 'string' && rawUpdate.title.trim()) {
          this.namedSessions.add(sessionId);
        }
        if (rawUpdate.sessionUpdate === 'config_option_update') {
          const prevOptions = sessionId
            ? this.sessionConfigOptions.get(sessionId)
            : this.configOptions;
          let nextOptions = prevOptions;
          if (Array.isArray(rawUpdate.configOptions)) {
            const latest = normalizeConfigOptions(rawUpdate, this.secretValues);
            if (latest) {
              const legacy = (prevOptions ?? []).filter((option) => {
                const kind = option.fallbackKind;
                return kind && !Object.hasOwn(rawUpdate, kind === 'model' ? 'models' : 'modes') &&
                  !latest.some((candidate) => acpConfigKind(candidate) === kind);
              });
              nextOptions = [...latest, ...legacy];
            }
          } else {
            const targetId = acpWireSelection(rawUpdate.configId ?? rawUpdate.id, this.secretValues);
            if (targetId && prevOptions) {
              const rawVal = rawUpdate.value ?? rawUpdate.currentValue;
              const validVal = typeof rawVal === 'boolean'
                ? rawVal
                : acpWireSelection(rawVal, this.secretValues);
              if (validVal !== undefined) {
                nextOptions = prevOptions.map((opt) =>
                  opt.id === targetId ? { ...opt, currentValue: validVal } : opt,
                );
              }
            }
          }
          if (sessionId) {
            this.sessionConfigOptions.set(sessionId, nextOptions);
          }
          this.configOptions = nextOptions;
        }
        try {
          const sessionHandler = sessionId ? this.sessionHandlers.get(sessionId) : undefined;
          if (sessionHandler) {
            sessionHandler.onSessionUpdate?.(params);
          } else {
            this.handlers.onSessionUpdate?.(params);
          }
        } catch {
          // Isolate update listener failures.
        }
      } else if (method === 'quota/status_update') {
        if (this.isUsable && this.accountInit?.account?.quota) this.options.onQuotaUpdate?.();
      } else if (method === 'auth/status_update') {
        // A live read that got an unknown state waits once for this snapshot; nothing is cached or replayed.
        const snapshot = asObject(msg.params) ?? {};
        const waiters = [...this.authStatusWaiters];
        this.authStatusWaiters.clear();
        for (const waiter of waiters) waiter(snapshot);
      } else if (method === 'elicitation/complete') {
        const elicitationId = asObject(msg.params)?.elicitationId;
        if (typeof elicitationId === 'string' && elicitationId === this.openDeviceElicitationId) {
          this.openDeviceElicitationId = null;
        }
      }
      return;
    }
    if (hasRpcId(msg) && typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      const rpcErr = asObject(msg.error);
      if (rpcErr) {
        const rpcCode = typeof rpcErr.code === 'number' ? rpcErr.code : null;
        const rpcMessage = this.redact(typeof rpcErr.message === 'string' ? rpcErr.message : 'ACP JSON-RPC error');
        const mappedCode =
          rpcCode === -32601 ? 'ACP_METHOD_NOT_FOUND' : rpcCode === -32000 ? 'ACP_AUTH_REQUIRED'
            : rpcCode === null ? 'ACP_RPC_REJECTED' : `ACP_RPC_${rpcCode}`;
        const failure = new AcpProtocolError(mappedCode, `${entry.method}: ${rpcMessage}`, { code: rpcCode, message: rpcMessage });
        // Only project an explicit duration, never the adapter's arbitrary error data.
        const delay = asObject(rpcErr.data)?.retryAfterMs;
        if (entry.method === 'quota/status' && typeof delay === 'number' && Number.isSafeInteger(delay) && delay > 0) {
          failure.retryAfterMs = delay;
        }
        entry.reject(failure);
        return;
      }
      entry.resolve(msg.result);
    }
  }

  private async handleIncomingRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (method === 'session/request_permission') {
      try {
        const sessionId = typeof params.sessionId === 'string' && params.sessionId.trim() ? params.sessionId.trim() : undefined;
        const permHandler = (sessionId ? this.sessionHandlers.get(sessionId)?.onPermissionRequest : undefined)
          ?? this.handlers.onPermissionRequest;
        const result = permHandler
          ? await permHandler(params)
          : ({ outcome: { outcome: 'cancelled' } } satisfies AcpPermissionResponsePayload);
        this.writeFrame({ jsonrpc: '2.0', id, result });
      } catch {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          result: { outcome: { outcome: 'cancelled' } },
        });
      }
      return;
    }

    if (method === 'elicitation/create') {
      this.handleDeviceCodeElicitation(id, params);
      return;
    }

    // Explicitly reject filesystem/terminal delegation and unknown host methods so external agents never stall.
    this.writeFrame({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Client method not supported: ${method}`,
      },
    });
  }

  /**
   * Answer only the official Codex device-code challenge of this connection's own pending login.
   * The request must be scoped to the authenticate request this client sent, carry the official
   * https verification page, and include a well-formed one-time code. Anything else is declined.
   * The URL and code go to the account sink and nowhere else: no frame, log, error, or session.
   */
  private handleDeviceCodeElicitation(id: string | number, params: Record<string, unknown>): void {
    const onDeviceCode = this.options.onDeviceCode;
    if (!onDeviceCode) {
      // This connection never declared URL elicitation; answer like any other unsupported client method.
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Client method not supported: elicitation/create' },
      });
      return;
    }
    const requestId = params.requestId;
    const pendingRpc = typeof requestId === 'number' ? this.pending.get(requestId) : undefined;
    const challenge = pendingRpc?.deviceLogin ? readDeviceCodeElicitation(params) : null;
    if (!challenge) {
      // URL mode was advertised, so an unsolicited or malformed challenge is a decline, not a fake success.
      this.writeFrame({ jsonrpc: '2.0', id, result: { action: 'decline' } });
      return;
    }
    try {
      onDeviceCode(challenge.url, challenge.code);
    } catch {
      this.writeFrame({ jsonrpc: '2.0', id, result: { action: 'decline' } });
      return;
    }
    this.openDeviceElicitationId = isDeviceElicitationId(params.elicitationId) ? params.elicitationId : null;
    this.writeFrame({ jsonrpc: '2.0', id, result: { action: 'accept' } });
  }

  /** Mark the transport unusable, settle every pending RPC, and stop accepting new writes. */
  private failTransport(err: AcpProtocolError): void {
    if (this.transportFailure || this.closed || this.exited) return;
    this.transportFailure = err;
    this.writeBlocked = false;
    this.outboundQueue.length = 0;
    this.outboundQueueBytes = 0;
    this.failAllPending(err);
  }

  private writeLine(child: ChildProcessWithoutNullStreams, line: string): boolean {
    try {
      const accepted = child.stdin.write(line, (error?: Error | null) => {
        if (error) {
          this.failTransport(new AcpProtocolError('ACP_WRITE_FAILED', this.redact(error.message || 'ACP stdin write failed.')));
        }
      });
      if (!accepted) this.writeBlocked = true;
      return true;
    } catch (error) {
      this.failTransport(new AcpProtocolError(
        'ACP_WRITE_FAILED',
        this.redact(error instanceof Error ? error.message : 'ACP stdin write failed.'),
      ));
      return false;
    }
  }

  private flushOutboundQueue(): void {
    if (this.closed || this.exited || this.transportFailure || this.writeBlocked) return;
    const child = this.child;
    if (!child || !child.stdin.writable || child.stdin.destroyed) {
      this.failTransport(new AcpProtocolError('ACP_WRITE_FAILED', 'ACP transport stdin is not writable.'));
      return;
    }
    while (this.outboundQueue.length > 0) {
      const next = this.outboundQueue.shift()!;
      this.outboundQueueBytes -= next.bytes;
      if (!this.writeLine(child, next.line)) return;
      if (this.writeBlocked) return;
    }
  }

  private writeFrame(payload: Record<string, unknown>): boolean {
    const child = this.child;
    if (
      !child
      || this.closed
      || this.exited
      || this.transportFailure
      || !child.stdin.writable
      || child.stdin.destroyed
    ) {
      if (!this.closed && !this.exited && !this.transportFailure) {
        this.failTransport(new AcpProtocolError('ACP_WRITE_FAILED', 'ACP transport stdin is not writable.'));
      }
      return false;
    }
    let line: string;
    try {
      line = JSON.stringify(payload) + '\n';
    } catch {
      this.failTransport(new AcpProtocolError('ACP_WRITE_FAILED', 'ACP frame could not be serialized.'));
      return false;
    }
    const bytes = Buffer.byteLength(line);
    if (this.writeBlocked) {
      if (
        this.outboundQueue.length + 1 > ACP_MAX_OUTBOUND_QUEUE_FRAMES
        || this.outboundQueueBytes + bytes > ACP_MAX_OUTBOUND_QUEUE_BYTES
      ) {
        this.failTransport(new AcpProtocolError(
          'ACP_WRITE_BACKPRESSURE',
          'ACP transport backpressure queue exceeded its bounded capacity.',
        ));
        return false;
      }
      this.outboundQueue.push({ line, bytes });
      this.outboundQueueBytes += bytes;
      return true;
    }
    return this.writeLine(child, line);
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  request(
    method: string,
    params: Record<string, unknown>,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<unknown> {
    if (!this.isAlive) {
      return Promise.reject(new AcpProtocolError('ACP_NOT_CONNECTED', 'ACP process is not running.'));
    }
    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new AcpProtocolError('ACP_ABORTED', `${method}: aborted`));
        return;
      }

      const onAbort = () => {
        const item = this.pending.get(id);
        if (!item) return;
        this.pending.delete(id);
        if (item.timer) clearTimeout(item.timer);
        reject(new AcpProtocolError('ACP_ABORTED', `${method}: aborted`));
      };

      let timer: ReturnType<typeof setTimeout> | null = null;
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        timer = setTimeout(() => {
          const item = this.pending.get(id);
          if (!item) return;
          this.pending.delete(id);
          options?.signal?.removeEventListener('abort', onAbort);
          const stderr = this.stderrSummary();
          reject(new AcpProtocolError('ACP_RPC_TIMEOUT', `${method} timed out after ${timeoutMs}ms${stderr ? `: ${stderr}` : ''}`));
        }, timeoutMs);
      }

      options?.signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        method,
        deviceLogin: isDeviceLoginRequest(method, params),
        timer,
        resolve: (val) => {
          options?.signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          options?.signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });

      if (!this.writeFrame({ jsonrpc: '2.0', id, method, params })) {
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          if (pending.timer) clearTimeout(pending.timer);
          // writeFrame already failed every pending entry through failTransport when it
          // returned false; only reject here if that did not cover this entry so the
          // original reason (write failure or backpressure) is never masked.
          pending.reject(this.transportFailure ?? new AcpProtocolError('ACP_WRITE_FAILED', method + ': request could not be written.'));
        }
      }
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.writeFrame({ jsonrpc: '2.0', method, params });
  }

  /** Resolve with the next auth/status_update snapshot, or null when the bounded wait ends first
   * (timeout, abort, close). One wait per call; the connection caches nothing. */
  waitAuthStatusUpdate(timeoutMs: number, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    if (this.closed || this.exited) return Promise.resolve(null);
    return new Promise<Record<string, unknown> | null>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (snapshot: Record<string, unknown> | null): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.authStatusWaiters.delete(finish);
        signal?.removeEventListener('abort', onAbort);
        resolve(snapshot);
      };
      const onAbort = (): void => finish(null);
      this.authStatusWaiters.add(finish);
      timer = setTimeout(() => finish(null), Math.max(1, timeoutMs));
      if (signal?.aborted) {
        finish(null);
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private settleAuthStatusWaiters(): void {
    const waiters = [...this.authStatusWaiters];
    this.authStatusWaiters.clear();
    for (const waiter of waiters) waiter(null);
  }

  async initialize(options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }): Promise<AcpInitializeResult> {
    const clientCapabilities: Record<string, unknown> = {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { configOptions: { boolean: {} } },
    };
    // Only an account connection declares URL elicitation, and only to drive the official Codex
    // device-code login. Ordinary connections must not advertise a flow they cannot present.
    if (this.options.onDeviceCode) clientCapabilities.elicitation = { url: {} };
    const res = asObject(
      await this.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities,
          clientInfo: {
            name: 'omnisurge-acp',
            version: '1.0.0',
          },
        },
        { timeoutMs: options?.timeoutMs ?? ACP_DEFAULT_RPC_TIMEOUT_MS, signal: options?.signal },
      ),
    );
    const protocolVersion = res?.protocolVersion;
    if (typeof protocolVersion !== 'number' || !Number.isSafeInteger(protocolVersion) || protocolVersion < 1) {
      throw new AcpProtocolError('ACP_INITIALIZE_INVALID', 'initialize did not return a valid protocolVersion.');
    }
    if (protocolVersion !== 1) {
      throw new AcpProtocolError('ACP_PROTOCOL_UNSUPPORTED', 'The assistant did not negotiate ACP protocol version 1.');
    }
    const rawAuth = Array.isArray(res?.authMethods) ? res.authMethods : [];
    const authMethods = rawAuth.flatMap(item => {
      const method = asObject(item);
      const id = acpWireSelection(method?.id, this.secretValues);
      if (!id) return [];
      const name = acpWireText(method?.name, this.secretValues, 160);
      const type = method?.type === 'terminal' ? 'terminal' as const : method?.type === 'agent' ? 'agent' as const : undefined;
      return [{ id, ...(name ? { name } : {}), ...(type ? { type } : {}) }];
    });
    const caps = asObject(res?.agentCapabilities);
    const sessionCaps = asObject(caps?.sessionCapabilities);
    const mcpCaps = asObject(caps?.mcpCapabilities);
    const promptCaps = asObject(caps?.promptCapabilities);
    const steering = asObject(asObject(res?._meta)?.steering)?.supported === true
      || asObject(asObject(caps?._meta)?.steering)?.supported === true;
    const capabilities: AcpAgentCapabilitiesView = {
      loadSession: caps?.loadSession === true,
      resumeSession: Boolean(sessionCaps?.resume),
      ...(sessionCaps?.close ? { closeSession: true } : {}),
      ...(asObject(sessionCaps?.title) ? { setTitle: true } : {}),
      mcpHttp: mcpCaps?.http === true,
      mcpSse: mcpCaps?.sse === true,
      ...(promptCaps?.image === true ? { promptImage: true } : {}),
      ...(steering ? { steering: true } : {}),
    };
    this.protocolVersion = protocolVersion;
    this.capabilities = capabilities;
    this.initializeResult = { protocolVersion, authMethods, capabilities, account: accountCapabilities(res) };
    return this.initializeResult;
  }

  async authenticate(methodId: string, timeoutMs = ACP_DEFAULT_RPC_TIMEOUT_MS, signal?: AbortSignal): Promise<void> {
    await this.request('authenticate', { methodId }, { timeoutMs, signal });
  }

  async newSession(
    cwd: string,
    timeoutMs = ACP_DEFAULT_RPC_TIMEOUT_MS,
    mcpServers: readonly AcpMcpServerEntry[] = [],
    signal?: AbortSignal,
  ): Promise<AcpNewSessionResult> {
    const res = asObject(await this.request('session/new', { cwd, mcpServers: [...mcpServers] }, { timeoutMs, signal }));
    const sessionId = typeof res?.sessionId === 'string' ? res.sessionId.trim() : '';
    if (!sessionId) {
      throw new AcpProtocolError('ACP_SESSION_INVALID', 'session/new did not return a sessionId.');
    }
    const normalized = normalizeConfigOptions(res, this.secretValues);
    this.configOptions = normalized;
    this.sessionConfigOptions.set(sessionId, normalized);
    if (typeof res?.title === 'string' && res.title.trim()) this.namedSessions.add(sessionId);
    return { sessionId, configOptions: normalized ?? [] };
  }

  /** Metadata is optional. Its failure must never retry session/new or replay a turn. */
  async trySetInitialTitle(sessionId: string, raw: string | undefined, signal?: AbortSignal): Promise<void> {
    if (!this.capabilities.setTitle || !raw || signal?.aborted || this.namedSessions.has(sessionId)) return;
    if (this.redact(raw) !== raw || ACP_SECRET_VALUE_RE.test(raw) || hasAcpCredentialUrl(raw)) return;
    const title = sanitizeAcpDisplayText(raw, 80);
    if (!title || this.redact(title) !== title || hasAcpCredentialUrl(title)) return;
    try {
      await this.request('session/set_title', { sessionId, title }, { timeoutMs: 1500, signal });
    } catch (error) {
      // A rejected, unsupported, or slow title request leaves naming to the adapter.
      if (!(error instanceof AcpProtocolError)) throw error;
    }
  }

  async resumeOrLoadSession(
    acpSessionId: string,
    cwd: string,
    timeoutMs = ACP_DEFAULT_RPC_TIMEOUT_MS,
    mcpServers: readonly AcpMcpServerEntry[] = [],
    signal?: AbortSignal,
  ): Promise<void> {
    // Strictly obey the handshake: when neither capability is declared, do not blind-probe
    // both methods. A declared method may still fall back to the other declared method when
    // the adapter reports METHOD_NOT_FOUND (some CLIs advertise a capability they gate off).
    const tryOrder: ('session/resume' | 'session/load')[] = [];
    if (this.capabilities.resumeSession) tryOrder.push('session/resume');
    if (this.capabilities.loadSession) tryOrder.push('session/load');
    if (tryOrder.length === 0) {
      throw new AcpProtocolError(
        'ACP_RESUME_UNSUPPORTED',
        'External ACP agent declares neither session/resume nor session/load; refusing to probe undocumented methods.',
      );
    }

    let lastErr: unknown = null;
    for (const method of tryOrder) {
      try {
        const result = await this.request(
          method,
          { sessionId: acpSessionId, cwd, mcpServers: [...mcpServers] },
          { timeoutMs, signal },
        );
        const normalized = normalizeConfigOptions(asObject(result), this.secretValues);
        const resolved = normalized ?? this.sessionConfigOptions.get(acpSessionId);
        if (resolved) {
          this.configOptions = resolved;
          this.sessionConfigOptions.set(acpSessionId, resolved);
        }
        return;
      } catch (err) {
        lastErr = err;
        if (err instanceof AcpProtocolError && err.code === 'ACP_METHOD_NOT_FOUND') {
          continue;
        }
        throw err;
      }
    }
    if (lastErr instanceof AcpProtocolError && lastErr.code === 'ACP_METHOD_NOT_FOUND') {
      throw new AcpProtocolError(
        'ACP_RESUME_UNSUPPORTED',
        'External ACP agent advertised a resume capability but does not implement it.',
      );
    }
    throw lastErr instanceof Error
      ? lastErr
      : new AcpProtocolError('ACP_RESUME_FAILED', 'Failed to resume external ACP session.');
  }

  async closeSession(
    acpSessionId: string,
    timeoutMs = 5_000,
    signal?: AbortSignal,
  ): Promise<void> {
    this.sessionConfigOptions.delete(acpSessionId);
    this.namedSessions.delete(acpSessionId);
    const existingHandlers = this.sessionHandlers.get(acpSessionId);
    this.sessionHandlers.delete(acpSessionId);
    if (existingHandlers?.onUnexpectedClose) {
      this.unexpectedCloseListeners.delete(existingHandlers.onUnexpectedClose);
    }
    if (!this.isAlive) return;
    await this.request('session/close', { sessionId: acpSessionId }, { timeoutMs, signal });
  }

  async setConfigOption(
    acpSessionId: string,
    configId: string,
    value: AcpOptionValue,
    timeoutMs = ACP_DEFAULT_RPC_TIMEOUT_MS,
    fallbackKind?: AcpConfigFallbackKind,
    signal?: AbortSignal,
  ): Promise<readonly AcpDiscoveredOption[]> {
    if (!isAcpConfigId(configId) || !acpWireSelection(configId, this.secretValues) ||
      (typeof value === 'string' && !acpWireSelection(value, this.secretValues))) {
      throw new AcpProtocolError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid or secret-like option ID or value.');
    }
    const fallback = fallbackKind ?? (configId === 'model' || configId === 'mode' ? configId : undefined);
    const currentOptions = this.sessionConfigOptions.has(acpSessionId)
      ? this.sessionConfigOptions.get(acpSessionId)
      : this.configOptions;
    const selected = currentOptions?.find(option => option.id === configId);
    let usedLegacyFallback = false;
    let result: unknown;
    try {
      result = await this.request('session/set_config_option', {
        sessionId: acpSessionId, configId, value, ...(typeof value === 'boolean' ? { type: 'boolean' } : {}),
      }, { timeoutMs, signal });
    } catch (err) {
      if (!fallback || typeof value !== 'string' || !(err instanceof AcpProtocolError) || err.code !== 'ACP_METHOD_NOT_FOUND') throw err;
      result = fallback === 'mode'
        ? await this.request('session/set_mode', { sessionId: acpSessionId, modeId: value }, { timeoutMs, signal })
        : await this.request('session/set_model', { sessionId: acpSessionId, modelId: value }, { timeoutMs, signal });
      usedLegacyFallback = true;
    }
    const response = asObject(result);
    const latest = normalizeConfigOptions(response, this.secretValues);
    const settingModel = fallback === 'model' || (selected && acpConfigKind(selected) === 'model');
    const withSelectedValue = (option: AcpDiscoveredOption) => option.id === configId ? { ...option, currentValue: value } : option;
    let nextOptions: readonly AcpDiscoveredOption[] | undefined = currentOptions;
    if (latest) {
      // A modern list is authoritative for modern fields, not for a separate legacy catalogue.
      const legacy = (currentOptions ?? []).filter(option => {
        const kind = option.fallbackKind;
        return kind && response && !Object.hasOwn(response, kind === 'model' ? 'models' : 'modes') &&
          !latest.some(candidate => acpConfigKind(candidate) === kind);
      });
      nextOptions = [...latest, ...legacy.map(withSelectedValue)];
      this.configOptions = nextOptions;
      this.sessionConfigOptions.set(acpSessionId, nextOptions);
      if (settingModel) {
        const model = latest.find(option => option.id === configId) ?? latest.find(option => acpConfigKind(option) === 'model');
        if (model?.currentValue !== undefined && model.currentValue !== value) {
          throw new AcpProtocolError('ACP_CONFIG_SELECTION_UNCONFIRMED', 'The assistant reported a different selected model.');
        }
      }
    } else {
      const legacyAck = selected?.fallbackKind || usedLegacyFallback;
      if (settingModel && selected?.currentValue !== value) {
        if (selected && !legacyAck) {
          this.configOptions = undefined;
          this.sessionConfigOptions.set(acpSessionId, undefined);
          throw new AcpProtocolError('ACP_CONFIG_OPTIONS_MISSING', 'Model changed but the assistant did not return the updated options.');
        }
        // The ACK confirms the model, not its modern dependents. Keep the session mode's own setter.
        if (legacyAck) nextOptions = nextOptions?.filter(option =>
          option.id === configId || option.fallbackKind || acpConfigKind(option) === 'mode');
      }
      nextOptions = nextOptions?.map(withSelectedValue);
      this.configOptions = nextOptions;
      this.sessionConfigOptions.set(acpSessionId, nextOptions);
    }
    return nextOptions ?? [];
  }

  async promptBlocks(
    acpSessionId: string,
    blocks: readonly AcpPromptBlock[],
    signal?: AbortSignal,
  ): Promise<AcpPromptResult> {
    const res = asObject(
      await this.request(
        'session/prompt',
        { sessionId: acpSessionId, prompt: [...blocks] },
        { signal },
      ),
    );
    const stopReason = typeof res?.stopReason === 'string' ? res.stopReason : 'end_turn';
    const usage = normalizeAcpUsage(res?.usage);
    return { stopReason, ...(usage ? { usage } : {}) };
  }

  async prompt(
    acpSessionId: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<AcpPromptResult> {
    return this.promptBlocks(acpSessionId, [{ type: 'text', text }], signal);
  }

  async steerSession(
    acpSessionId: string,
    prompt: readonly AcpPromptBlock[],
    options?: { readonly idleBehavior?: 'promptRequired' | 'startTurn'; readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<{ readonly outcome: 'injected' | 'promptRequired' | 'startedNewTurn' | 'failed'; readonly message?: string }> {
    const result = asObject(await this.request('_session/steering', {
      sessionId: acpSessionId,
      prompt: [...prompt],
      _meta: { steering: { idleBehavior: options?.idleBehavior ?? 'promptRequired' } },
    }, { timeoutMs: options?.timeoutMs ?? ACP_DEFAULT_STEER_TIMEOUT_MS, signal: options?.signal }));
    const outcome = result?.outcome;
    if (outcome !== 'injected' && outcome !== 'promptRequired' && outcome !== 'startedNewTurn' && outcome !== 'failed') {
      throw new AcpProtocolError('ACP_STEERING_INVALID', '_session/steering returned an invalid outcome.');
    }
    const message = acpWireText(result?.message, this.secretValues, 240);
    return { outcome, ...(message ? { message } : {}) };
  }

  cancel(acpSessionId: string): void {
    this.notify('session/cancel', { sessionId: acpSessionId });
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.outboundQueue.length = 0;
    this.outboundQueueBytes = 0;
    this.writeBlocked = false;
    this.sessionHandlers.clear();
    this.unexpectedCloseListeners.clear();
    this.sessionConfigOptions.clear();
    this.namedSessions.clear();
    this.settleAuthStatusWaiters();
    this.openDeviceElicitationId = null;
    this.closePromise = (async () => {
      const child = this.child;
      const pid = typeof child?.pid === 'number' && child.pid > 0 ? child.pid : null;
      if (!child || this.exited) {
        this.failAllPending(new AcpProtocolError('ACP_CLOSED', 'ACP connection closed.'));
        if (pid !== null) {
          await teardownPosixProcessGroup(pid, this.graceTermMs);
        }
        return;
      }
      this.failAllPending(new AcpProtocolError('ACP_CLOSED', 'ACP connection closing.'));

      // Escalation: EOF -> SIGTERM -> SIGKILL, signaling the POSIX process group so descendant workers exit too.
      try {
        if (!child.stdin.destroyed) child.stdin.end();
      } catch {
        // Ignore.
      }
      const exitedAfterEof = await waitRace(this.exitPromise, this.graceEofMs);
      if (exitedAfterEof || this.exited) {
        if (pid !== null) {
          await teardownPosixProcessGroup(pid, this.graceTermMs);
        }
        return;
      }

      signalChildProcess(child, 'SIGTERM');
      const exitedAfterTerm = await waitRace(this.exitPromise, this.graceTermMs);
      if (exitedAfterTerm || this.exited) {
        if (pid !== null) {
          await teardownPosixProcessGroup(pid, 200);
        }
        return;
      }

      signalChildProcess(child, 'SIGKILL');
      await waitRace(this.exitPromise, 500);
      if (pid !== null) {
        await teardownPosixProcessGroup(pid, 100);
      }
    })();
    return this.closePromise;
  }
}

async function waitRace(target: Promise<void>, timeoutMs: number): Promise<boolean> {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const result = await Promise.race([
    target.then(() => {
      done = true;
      return true;
    }),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(done), timeoutMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return result;
}
