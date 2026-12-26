import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  ACP_AGENT_ID_RE,
  ACP_BUILT_IN_PRESETS,
  ACP_CREDENTIAL_REF_RE,
  ACP_ENV_NAME_RE,
  ACP_ICON_DATA_URL_RE,
  ACP_MAX_ALIASES,
  ACP_MAX_ALIAS_CHARS,
  ACP_MAX_CONFIG_OPTIONS,
  ACP_MAX_ICON_DATA_URL_CHARS,
  ACP_MAX_OUTPUT_CHARS,
  ACP_MCP_BRIDGE_ALLOWED_BUILTINS,
  ACP_MCP_BRIDGE_DEFAULT_TOOLS,
  ACP_PROBE_CACHE_VERSION,
  ACP_SECRET_ENV_NAME_RE,
  ACP_SECRET_VALUE_RE,
  ACP_STORE_VERSION,
  acpRecoveryHintFor,
  hasAcpControlChars,
  hasAcpCredentialUrl,
  isAcpConfigId,
  isAcpSelectionId,
  isForbiddenAcpEnvName,
  sanitizeAcpDisplayText,
  sanitizeAcpEmblemText,
  stripAcpCodePrefix,
  type AcpAgentCapabilitiesView,
  type AcpAgentConfig,
  type AcpAuthMethod,
  type AcpCardAppearance,
  type AcpCliVersionInfo,
  type AcpConfigChoice,
  type AcpConfigFallbackKind,
  type AcpConfigGroup,
  type AcpConfigOptions,
  type AcpCredentialBinding,
  type AcpDiscoveredOption,
  type AcpLastError,
  type AcpMcpBridgeSettings,
  type AcpPresetDefinition,
  type AcpProbeState,
  type AcpReadiness,
  type AcpSettings,
} from './acp-types.js';

export class AcpStoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message.startsWith(code) ? message : `${code}: ${message}`);
    this.name = 'AcpStoreError';
    this.code = code;
  }
}

export interface AcpStoreState {
  readonly version: number;
  readonly settings: AcpSettings;
  readonly agents: AcpAgentConfig[];
}

export interface AcpStoreLoadResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly message?: string;
  readonly state: AcpStoreState;
}

const PRESET_MAP = new Map<string, AcpPresetDefinition>(
  ACP_BUILT_IN_PRESETS.map((preset) => [preset.id, preset]),
);

const MCP_BRIDGE_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MCP_BRIDGE_ALLOWED_BUILTINS_SET = new Set<string>(ACP_MCP_BRIDGE_ALLOWED_BUILTINS);

const DEFAULT_MCP_BRIDGE: AcpMcpBridgeSettings = Object.freeze({
  enabled: false,
  allowedTools: Object.freeze([...ACP_MCP_BRIDGE_DEFAULT_TOOLS]),
  allowedMcpServers: Object.freeze([]),
});

const DEFAULT_SETTINGS: AcpSettings = Object.freeze({
  leadAgentAutoApproveWorkspace: false,
  cardAppearance: 'satin',
  mcpBridge: DEFAULT_MCP_BRIDGE,
});

function cloneDefaultSettings(): AcpSettings {
  return {
    leadAgentAutoApproveWorkspace: DEFAULT_SETTINGS.leadAgentAutoApproveWorkspace,
    cardAppearance: DEFAULT_SETTINGS.cardAppearance,
    mcpBridge: {
      enabled: DEFAULT_MCP_BRIDGE.enabled,
      allowedTools: [...DEFAULT_MCP_BRIDGE.allowedTools],
      allowedMcpServers: [...DEFAULT_MCP_BRIDGE.allowedMcpServers],
    },
  };
}

export function acpStorePathOf(profileDir: string): string {
  return join(profileDir, 'omnisurge', 'acp-agents.json');
}

export function acpProbeCachePathOf(profileDir: string): string {
  return join(profileDir, 'omnisurge', 'acp-probe-cache.json');
}

export async function preparePrivateAcpGeminiHome(profileDir: string): Promise<string> {
  const storePath = await assertNoSymlinkEscape(acpStorePathOf(profileDir), true);
  const home = join(dirname(storePath), 'antigravity');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const info = await lstat(home);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o777) !== 0o700)) {
    throw new AcpStoreError('ACP_PROFILE_PATH_UNSAFE', 'Antigravity settings directory must be a private directory.');
  }
  return home;
}

export function defaultAgentFromPreset(preset: AcpPresetDefinition): AcpAgentConfig {
  return {
    id: preset.id,
    builtIn: true,
    enabled: true,
    displayName: preset.displayName,
    aliases: [...(preset.aliases ?? [])],
    emblem: preset.emblem,
    command: preset.defaultCommand,
    args: [...preset.defaultArgs],
    env: {},
    credentialBindings: [],
  };
}

export function createDefaultAcpStoreState(): AcpStoreState {
  return {
    version: ACP_STORE_VERSION,
    settings: cloneDefaultSettings(),
    agents: ACP_BUILT_IN_PRESETS.map(defaultAgentFromPreset),
  };
}

function asPlainObject(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function validateAcpAliases(
  raw: unknown,
  agentId: string,
  fallback?: readonly string[],
): string[] {
  if (raw === undefined) {
    return fallback ? [...fallback] : [];
  }
  if (!Array.isArray(raw)) {
    throw new AcpStoreError('ACP_AGENT_INVALID', `Agent "${agentId}" aliases must be an array of strings.`);
  }
  const seen = new Set<string>([agentId.toLowerCase()]);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new AcpStoreError('ACP_AGENT_INVALID', `Agent "${agentId}" aliases must be strings.`);
    }
    if (hasAcpControlChars(item)) {
      throw new AcpStoreError('ACP_AGENT_INVALID', `Agent "${agentId}" alias contains control characters.`);
    }
    if (ACP_SECRET_VALUE_RE.test(item) || hasAcpCredentialUrl(item)) {
      throw new AcpStoreError('ACP_AGENT_INVALID', `Agent "${agentId}" alias must not contain credentials or URLs.`);
    }
    const clean = sanitizeAcpDisplayText(item, ACP_MAX_ALIAS_CHARS);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (out.length < ACP_MAX_ALIASES) out.push(clean);
  }
  return out;
}

export function validateAcpIconDataUrl(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new AcpStoreError('ACP_ICON_INVALID', 'Agent icon must be a data URL string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > ACP_MAX_ICON_DATA_URL_CHARS || !ACP_ICON_DATA_URL_RE.test(trimmed)) {
    throw new AcpStoreError(
      'ACP_ICON_INVALID',
      `Agent icon must be a PNG, JPEG, or WebP base64 data URL within ${ACP_MAX_ICON_DATA_URL_CHARS} characters.`,
    );
  }
  const comma = trimmed.indexOf(',');
  const header = trimmed.slice(0, comma);
  const base64 = trimmed.slice(comma + 1);
  const bytes = Buffer.from(base64, 'base64');
  // Re-encoding rejects truncated or non-canonical base64 padding, and magic bytes block SVG/HTML smuggling.
  if (bytes.length === 0 || bytes.toString('base64') !== base64) {
    throw new AcpStoreError('ACP_ICON_INVALID', 'Agent icon contains malformed base64 data.');
  }
  if (header.startsWith('data:image/png;')) {
    if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new AcpStoreError('ACP_ICON_INVALID', 'Agent PNG icon header is invalid.');
    }
  } else if (header.startsWith('data:image/jpeg;')) {
    if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
      throw new AcpStoreError('ACP_ICON_INVALID', 'Agent JPEG icon header is invalid.');
    }
  } else if (header.startsWith('data:image/webp;')) {
    if (
      bytes.length < 12 ||
      bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.toString('ascii', 8, 12) !== 'WEBP'
    ) {
      throw new AcpStoreError('ACP_ICON_INVALID', 'Agent WebP icon header is invalid.');
    }
  } else {
    throw new AcpStoreError('ACP_ICON_INVALID', 'Unsupported agent icon format.');
  }
  return trimmed;
}

export function validateAcpConfigOptions(raw: unknown): AcpConfigOptions | undefined {
  if (raw === undefined) return undefined;
  const options = asPlainObject(raw);
  if (!options || (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)) {
    throw new AcpStoreError('ACP_CONFIG_OPTIONS_INVALID', 'ACP config options must be a map of non-secret option IDs to strings or booleans.');
  }
  const entries = Object.entries(options);
  if (entries.length > ACP_MAX_CONFIG_OPTIONS) {
    throw new AcpStoreError('ACP_CONFIG_OPTIONS_INVALID', `ACP config options cannot exceed ${ACP_MAX_CONFIG_OPTIONS} entries.`);
  }
  const validated: AcpConfigOptions = {};
  for (const [id, value] of entries) {
    if (!isAcpConfigId(id) || ACP_SECRET_VALUE_RE.test(id) || (typeof value !== 'boolean' && !isAcpSelectionId(value))) {
      throw new AcpStoreError('ACP_CONFIG_OPTIONS_INVALID', 'ACP config options contain an invalid or secret-like ID or value.');
    }
    validated[id] = value;
  }
  return validated;
}

function isWithinDirectory(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export async function assertNoSymlinkEscape(filePath: string, createParentDirs: boolean): Promise<string> {
  const targetAbs = resolve(filePath);
  const storeDir = dirname(targetAbs);
  const profileDir = dirname(storeDir);

  if (!profileDir || profileDir === storeDir) {
    throw new AcpStoreError('ACP_STORE_PATH_INVALID', 'Invalid ACP configuration directory.');
  }

  let profileStat;
  try {
    profileStat = await lstat(profileDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' && createParentDirs) {
      await mkdir(profileDir, { recursive: true, mode: 0o700 });
      profileStat = await lstat(profileDir);
    } else if (code === 'ENOENT') {
      return targetAbs;
    } else {
      throw new AcpStoreError('ACP_STORE_IO_FAILED', `Failed to access profile directory: ${String(code ?? err)}`);
    }
  }

  if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) {
    throw new AcpStoreError('ACP_STORE_SYMLINK_FORBIDDEN', 'Profile directory cannot be a symlink.');
  }
  const profileReal = await realpath(profileDir);

  let dirExists = false;
  try {
    const dirStat = await lstat(storeDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new AcpStoreError('ACP_STORE_SYMLINK_FORBIDDEN', 'ACP configuration directory cannot be a symlink.');
    }
    const dirReal = await realpath(storeDir);
    if (!isWithinDirectory(profileReal, dirReal)) {
      throw new AcpStoreError('ACP_STORE_SYMLINK_FORBIDDEN', 'ACP configuration directory escapes profile root.');
    }
    dirExists = true;
  } catch (err) {
    if (err instanceof AcpStoreError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new AcpStoreError('ACP_STORE_IO_FAILED', 'Failed to inspect ACP configuration directory.');
    }
    if (createParentDirs) {
      await mkdir(storeDir, { recursive: true, mode: 0o700 });
      const dirReal = await realpath(storeDir);
      if (!isWithinDirectory(profileReal, dirReal)) {
        throw new AcpStoreError('ACP_STORE_SYMLINK_FORBIDDEN', 'Created directory escaped profile root.');
      }
      dirExists = true;
    }
  }

  if (!dirExists) return targetAbs;

  try {
    const fileStat = await lstat(targetAbs);
    if (fileStat.isSymbolicLink()) {
      throw new AcpStoreError('ACP_STORE_SYMLINK_FORBIDDEN', 'ACP configuration file cannot be a symlink.');
    }
    if (!fileStat.isFile()) {
      throw new AcpStoreError('ACP_STORE_PATH_INVALID', 'ACP configuration target is not a regular file.');
    }
    const fileReal = await realpath(targetAbs);
    if (!isWithinDirectory(profileReal, fileReal)) {
      throw new AcpStoreError('ACP_STORE_SYMLINK_FORBIDDEN', 'ACP configuration file escapes profile root.');
    }
  } catch (err) {
    if (err instanceof AcpStoreError) throw err;
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new AcpStoreError('ACP_STORE_IO_FAILED', 'Failed to inspect ACP configuration file.');
    }
  }

  return targetAbs;
}

export function validateAndNormalizeAgentConfig(
  raw: unknown,
  options?: { readonly requireNonEmptyCommand?: boolean },
): AcpAgentConfig {
  const rec = asPlainObject(raw);
  if (!rec) {
    throw new AcpStoreError('ACP_AGENT_INVALID', 'Agent configuration must be an object.');
  }

  const id = typeof rec.id === 'string' ? rec.id.trim() : '';
  if (!ACP_AGENT_ID_RE.test(id)) {
    throw new AcpStoreError(
      'ACP_AGENT_ID_INVALID',
      'Agent id must match ^[a-z0-9][a-z0-9._-]{0,63}$.',
    );
  }

  const preset = PRESET_MAP.get(id);
  const builtIn = Boolean(preset);

  const rawName = typeof rec.displayName === 'string' ? rec.displayName : (preset?.displayName ?? id);
  const displayName = sanitizeAcpDisplayText(rawName, 64);
  if (!displayName) {
    throw new AcpStoreError('ACP_AGENT_INVALID', 'Agent display name must not be empty.');
  }

  const aliases = validateAcpAliases(rec.aliases, id, preset?.aliases);

  const rawEmblem = typeof rec.emblem === 'string'
    ? rec.emblem
    : (preset?.emblem ?? displayName.slice(0, 2).toUpperCase());
  const emblem = sanitizeAcpEmblemText(rawEmblem, 4) || (preset?.emblem ?? 'AC');
  const iconDataUrl = validateAcpIconDataUrl(rec.iconDataUrl);

  const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : true;

  // Respect explicit empty string if already persisted cleanly; require non-empty on user save.
  if (typeof rec.command !== 'string') {
    throw new AcpStoreError('ACP_AGENT_INVALID', `Agent "${id}" command must be a string.`);
  }
  const command = rec.command.trim();
  if ((options?.requireNonEmptyCommand !== false || !builtIn) && !command) {
    throw new AcpStoreError('ACP_AGENT_COMMAND_EMPTY', `Agent "${id}" command cannot be empty.`);
  }
  if (/[\r\n\u0000]/.test(command)) {
    throw new AcpStoreError('ACP_AGENT_INVALID', 'Agent command contains control characters.');
  }

  if (!Array.isArray(rec.args)) {
    throw new AcpStoreError('ACP_AGENT_INVALID', `Agent "${id}" args must be an array of strings.`);
  }
  const args: string[] = [];
  for (const item of rec.args) {
    if (typeof item !== 'string' || /[\r\n\u0000]/.test(item)) {
      throw new AcpStoreError('ACP_AGENT_INVALID', `Agent "${id}" args contain invalid string entry.`);
    }
    args.push(item);
  }

  const rawEnv = rec.env === undefined ? {} : asPlainObject(rec.env);
  if (!rawEnv) {
    throw new AcpStoreError('ACP_AGENT_INVALID', `Agent "${id}" env must be a string map.`);
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (!ACP_ENV_NAME_RE.test(key) || isForbiddenAcpEnvName(key)) {
      throw new AcpStoreError(
        'ACP_ENV_KEY_FORBIDDEN',
        `Environment variable "${key}" is invalid or reserved for runtime isolation.`,
      );
    }
    if (ACP_SECRET_ENV_NAME_RE.test(key)) {
      throw new AcpStoreError(
        'ACP_ENV_SECRET_FORBIDDEN',
        `Plaintext secret env "${key}" is forbidden in acp-agents.json; use credentialBindings instead.`,
      );
    }
    if (typeof value !== 'string' || /[\u0000]/.test(value)) {
      throw new AcpStoreError('ACP_AGENT_INVALID', `Environment value for "${key}" must be a valid string.`);
    }
    if (ACP_SECRET_VALUE_RE.test(value)) {
      throw new AcpStoreError(
        'ACP_ENV_SECRET_FORBIDDEN',
        `Environment variable "${key}" looks like a plaintext credential or private key; store it in system credentials and bind via credentialBindings.`,
      );
    }
    env[key] = value;
  }

  if (rec.credentialBindings !== undefined && !Array.isArray(rec.credentialBindings)) {
    throw new AcpStoreError('ACP_AGENT_INVALID', `Agent "${id}" credentialBindings must be an array.`);
  }
  const credentialBindings: AcpCredentialBinding[] = [];
  const seenBindingVars = new Set<string>();
  for (const rawBinding of rec.credentialBindings ?? []) {
    const bindingRec = asPlainObject(rawBinding);
    if (!bindingRec) {
      throw new AcpStoreError('ACP_AGENT_INVALID', 'Credential binding must be an object.');
    }
    const envVar = typeof bindingRec.envVar === 'string' ? bindingRec.envVar.trim() : '';
    const credentialRef = typeof bindingRec.credentialRef === 'string' ? bindingRec.credentialRef.trim() : '';
    if (isForbiddenAcpEnvName(envVar)) {
      throw new AcpStoreError(
        'ACP_ENV_KEY_FORBIDDEN',
        `Credential binding envVar "${envVar}" is invalid or reserved.`,
      );
    }
    if (!ACP_CREDENTIAL_REF_RE.test(credentialRef)) {
      throw new AcpStoreError(
        'ACP_CREDENTIAL_REF_INVALID',
        `Credential reference "${credentialRef}" must match ^[A-Za-z_][A-Za-z0-9_]*$.`,
      );
    }
    if (seenBindingVars.has(envVar)) {
      throw new AcpStoreError(
        'ACP_AGENT_INVALID',
        `Duplicate credential binding target envVar "${envVar}".`,
      );
    }
    seenBindingVars.add(envVar);
    credentialBindings.push({ envVar, credentialRef });
  }

  const defaultConfigOptions = validateAcpConfigOptions(rec.defaultConfigOptions);
  function legacyDefault(raw: unknown, maxChars: number): string | undefined {
    if (typeof raw !== 'string' || !raw.trim()) return undefined;
    const value = sanitizeAcpDisplayText(raw, maxChars);
    if (hasAcpControlChars(raw) || ACP_SECRET_VALUE_RE.test(raw) || hasAcpCredentialUrl(raw) || !isAcpSelectionId(value)) {
      throw new AcpStoreError('ACP_CONFIG_OPTIONS_INVALID', 'An ACP default option contains control characters or looks like a plaintext credential.');
    }
    return value;
  }
  const defaultMode = legacyDefault(rec.defaultMode, 48);
  const defaultModel = legacyDefault(rec.defaultModel, 96);
  const note = typeof rec.note === 'string' && rec.note.trim()
    ? sanitizeAcpDisplayText(rec.note, 240)
    : undefined;

  return {
    id,
    builtIn,
    enabled,
    displayName,
    aliases,
    emblem,
    ...(iconDataUrl ? { iconDataUrl } : {}),
    command,
    args,
    env,
    credentialBindings,
    ...(defaultMode ? { defaultMode } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultConfigOptions ? { defaultConfigOptions } : {}),
    ...(note ? { note } : {}),
  };
}

function validateMcpBridgeSettings(
  raw: unknown,
  base: AcpMcpBridgeSettings,
  errorCode: 'ACP_STORE_CORRUPT' | 'ACP_SETTINGS_INVALID',
): AcpMcpBridgeSettings {
  if (raw === undefined) {
    return {
      enabled: base.enabled,
      allowedTools: [...base.allowedTools],
      allowedMcpServers: [...base.allowedMcpServers],
    };
  }
  const rec = asPlainObject(raw);
  if (!rec) {
    throw new AcpStoreError(errorCode, 'mcpBridge settings must be an object.');
  }
  let enabled = base.enabled;
  if (rec.enabled !== undefined) {
    if (typeof rec.enabled !== 'boolean') {
      throw new AcpStoreError(errorCode, 'mcpBridge.enabled must be a boolean.');
    }
    enabled = rec.enabled;
  }
  let allowedTools = [...base.allowedTools];
  if (rec.allowedTools !== undefined) {
    if (!Array.isArray(rec.allowedTools)) {
      throw new AcpStoreError(errorCode, 'mcpBridge.allowedTools must be an array of tool names.');
    }
    const selected = new Set<string>();
    for (const item of rec.allowedTools) {
      if (typeof item !== 'string' || !MCP_BRIDGE_ALLOWED_BUILTINS_SET.has(item)) {
        throw new AcpStoreError(errorCode, `Unknown or disallowed MCP bridge built-in tool "${String(item)}".`);
      }
      selected.add(item);
    }
    allowedTools = ACP_MCP_BRIDGE_ALLOWED_BUILTINS.filter((name) => selected.has(name));
  }
  let allowedMcpServers = [...base.allowedMcpServers];
  if (rec.allowedMcpServers !== undefined) {
    if (!Array.isArray(rec.allowedMcpServers)) {
      throw new AcpStoreError(errorCode, 'mcpBridge.allowedMcpServers must be an array of server names.');
    }
    const seenServers = new Set<string>();
    const servers: string[] = [];
    for (const item of rec.allowedMcpServers) {
      if (typeof item !== 'string' || !MCP_BRIDGE_SERVER_NAME_RE.test(item)) {
        throw new AcpStoreError(errorCode, `Invalid MCP bridge server name "${String(item)}".`);
      }
      if (seenServers.has(item)) continue;
      seenServers.add(item);
      servers.push(item);
    }
    if (servers.length > 32) {
      throw new AcpStoreError(errorCode, 'mcpBridge.allowedMcpServers cannot exceed 32 servers.');
    }
    allowedMcpServers = servers;
  }
  return { enabled, allowedTools, allowedMcpServers };
}

function validateStoredSettings(raw: unknown): AcpSettings {
  const rec = raw === undefined ? {} : asPlainObject(raw);
  if (!rec) {
    throw new AcpStoreError('ACP_STORE_CORRUPT', 'Stored ACP settings must be an object.');
  }
  const leadAgentAutoApproveWorkspace =
    typeof rec.leadAgentAutoApproveWorkspace === 'boolean'
      ? rec.leadAgentAutoApproveWorkspace
      : DEFAULT_SETTINGS.leadAgentAutoApproveWorkspace;
  const rawAppearance = rec.cardAppearance;
  let cardAppearance: AcpCardAppearance = DEFAULT_SETTINGS.cardAppearance;
  if (rawAppearance !== undefined) {
    if (rawAppearance !== 'satin' && rawAppearance !== 'aurora') {
      throw new AcpStoreError('ACP_STORE_CORRUPT', `Unknown cardAppearance "${String(rawAppearance)}".`);
    }
    cardAppearance = rawAppearance;
  }
  const mcpBridge = validateMcpBridgeSettings(rec.mcpBridge, DEFAULT_MCP_BRIDGE, 'ACP_STORE_CORRUPT');
  return { leadAgentAutoApproveWorkspace, cardAppearance, mcpBridge };
}

function mergeWithMissingBuiltIns(parsedAgents: readonly AcpAgentConfig[]): AcpAgentConfig[] {
  const byId = new Map<string, AcpAgentConfig>();
  for (const agent of parsedAgents) {
    if (byId.has(agent.id)) {
      throw new AcpStoreError('ACP_STORE_CORRUPT', `Duplicate ACP agent id "${agent.id}".`);
    }
    byId.set(agent.id, agent);
  }
  const ordered: AcpAgentConfig[] = [];
  for (const preset of ACP_BUILT_IN_PRESETS) {
    // Only fill presets that were never persisted yet; explicit persisted values (even empty args/env) win.
    ordered.push(byId.get(preset.id) ?? defaultAgentFromPreset(preset));
    byId.delete(preset.id);
  }
  for (const custom of byId.values()) {
    ordered.push(custom);
  }
  return ordered;
}

export class AcpAgentStore {
  private readonly profileDir: () => string | null;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(profileDir: () => string | null) {
    this.profileDir = profileDir;
  }

  getProfileDir(): string | null {
    return this.profileDir();
  }

  filePath(): string | null {
    const dir = this.profileDir();
    return dir ? acpStorePathOf(dir) : null;
  }

  async load(): Promise<AcpStoreLoadResult> {
    return this.loadStoredState(true);
  }

  private async loadStoredState(interpretLegacyDevin: boolean): Promise<AcpStoreLoadResult> {
    const filePath = this.filePath();
    if (!filePath) {
      return {
        ok: false,
        code: 'ACP_PROFILE_UNAVAILABLE',
        message: 'Profile directory is unavailable.',
        state: createDefaultAcpStoreState(),
      };
    }
    try {
      await assertNoSymlinkEscape(filePath, false);
    } catch (err) {
      const storeErr = err instanceof AcpStoreError
        ? err
        : new AcpStoreError('ACP_STORE_IO_FAILED', String(err));
      return {
        ok: false,
        code: storeErr.code,
        message: storeErr.message,
        state: createDefaultAcpStoreState(),
      };
    }

    let rawText: string;
    try {
      rawText = await readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return {
          ok: true,
          code: null,
          state: createDefaultAcpStoreState(),
        };
      }
      return {
        ok: false,
        code: 'ACP_STORE_IO_FAILED',
        message: `Failed to read ${filePath}: ${String((err as Error)?.message ?? err)}`,
        state: createDefaultAcpStoreState(),
      };
    }

    try {
      const parsed = JSON.parse(rawText) as unknown;
      const root = asPlainObject(parsed);
      if (!root || root.version !== ACP_STORE_VERSION || !Array.isArray(root.agents)) {
        throw new AcpStoreError('ACP_STORE_CORRUPT', 'ACP configuration file header or agents list is invalid.');
      }
      const settings = validateStoredSettings(root.settings);
      const agents = root.agents.map((entry: unknown) => {
        const agent = validateAndNormalizeAgentConfig(entry, { requireNonEmptyCommand: false });
        const raw = asPlainObject(entry);
        // Only interpret the exact historical built-in tuple; loading does not write the file.
        return interpretLegacyDevin && raw?.id === 'devin' && raw.command === 'devin' &&
          agent.args.length === 1 && agent.args[0] === '--acp'
          ? { ...agent, args: ['acp'] }
          : agent;
      });
      return {
        ok: true,
        code: null,
        state: {
          version: ACP_STORE_VERSION,
          settings,
          agents: mergeWithMissingBuiltIns(agents),
        },
      };
    } catch (err) {
      const code = err instanceof AcpStoreError ? err.code : 'ACP_STORE_CORRUPT';
      const message = err instanceof Error ? err.message : 'ACP configuration file is corrupt.';
      return {
        ok: false,
        code,
        message,
        state: createDefaultAcpStoreState(),
      };
    }
  }

  private async enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  private async readStrictlyForMutation(): Promise<AcpStoreState> {
    const loaded = await this.loadStoredState(false);
    if (!loaded.ok) {
      throw new AcpStoreError(loaded.code ?? 'ACP_STORE_CORRUPT', loaded.message ?? 'Refusing to overwrite unreadable ACP store.');
    }
    return loaded.state;
  }

  private async writeStateAtomic(state: AcpStoreState): Promise<void> {
    const rawPath = this.filePath();
    if (!rawPath) {
      throw new AcpStoreError('ACP_PROFILE_UNAVAILABLE', 'Profile directory is unavailable.');
    }
    const filePath = await assertNoSymlinkEscape(rawPath, true);
    const dir = dirname(filePath);
    const tmpPath = join(dir, `.acp-agents.${process.pid}.${randomUUID()}.tmp`);
    const payload = JSON.stringify(
      {
        version: ACP_STORE_VERSION,
        settings: state.settings,
        agents: state.agents,
      },
      null,
      2,
    ) + '\n';
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, filePath);
      await chmod(filePath, 0o600);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  async saveAgent(rawAgent: AcpAgentConfig): Promise<AcpAgentConfig> {
    return this.enqueueWrite(async () => {
      const normalized = validateAndNormalizeAgentConfig(rawAgent, { requireNonEmptyCommand: true });
      const current = await this.readStrictlyForMutation();
      const idx = current.agents.findIndex((item) => item.id === normalized.id);
      const nextAgents =
        idx >= 0
          ? current.agents.map((item, i) => (i === idx ? normalized : item))
          : [...current.agents, normalized];
      await this.writeStateAtomic({
        ...current,
        agents: mergeWithMissingBuiltIns(nextAgents),
      });
      return normalized;
    });
  }

  async deleteAgent(rawId: string): Promise<void> {
    return this.enqueueWrite(async () => {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!ACP_AGENT_ID_RE.test(id)) {
        throw new AcpStoreError('ACP_AGENT_ID_INVALID', 'Invalid ACP agent id.');
      }
      if (PRESET_MAP.has(id)) {
        throw new AcpStoreError(
          'ACP_BUILTIN_DELETE_FORBIDDEN',
          `Built-in preset "${id}" cannot be deleted; disable it instead.`,
        );
      }
      const current = await this.readStrictlyForMutation();
      const exists = current.agents.some((item) => item.id === id);
      if (!exists) {
        throw new AcpStoreError('ACP_AGENT_NOT_FOUND', `Custom ACP agent "${id}" was not found.`);
      }
      const nextAgents = current.agents.filter((item) => item.id !== id);
      await this.writeStateAtomic({
        ...current,
        agents: mergeWithMissingBuiltIns(nextAgents),
      });
    });
  }

  async updateSettings(patch: {
    readonly leadAgentAutoApproveWorkspace?: boolean;
    readonly cardAppearance?: AcpCardAppearance;
    readonly mcpBridge?: Partial<AcpMcpBridgeSettings>;
  }): Promise<AcpSettings> {
    return this.enqueueWrite(async () => {
      if (
        patch.cardAppearance !== undefined &&
        patch.cardAppearance !== 'satin' &&
        patch.cardAppearance !== 'aurora'
      ) {
        throw new AcpStoreError('ACP_SETTINGS_INVALID', 'cardAppearance must be "satin" or "aurora".');
      }
      const current = await this.readStrictlyForMutation();
      const mcpBridge = validateMcpBridgeSettings(
        patch.mcpBridge,
        current.settings.mcpBridge,
        'ACP_SETTINGS_INVALID',
      );
      const nextSettings: AcpSettings = {
        leadAgentAutoApproveWorkspace:
          typeof patch.leadAgentAutoApproveWorkspace === 'boolean'
            ? patch.leadAgentAutoApproveWorkspace
            : current.settings.leadAgentAutoApproveWorkspace,
        cardAppearance: patch.cardAppearance ?? current.settings.cardAppearance,
        mcpBridge,
      };
      await this.writeStateAtomic({
        ...current,
        settings: nextSettings,
      });
      return nextSettings;
    });
  }
}

export interface AcpPersistedProbeEntry {
  readonly fingerprint: string;
  readonly credentialRefs: readonly string[];
  readonly resolvedPath: string | null;
  readonly state: AcpProbeState;
  readonly cliFingerprint?: string;
  readonly cliVersion?: AcpCliVersionInfo;
}

const VALID_READINESS = new Set<AcpReadiness>([
  'ready',
  'auth_required',
  'unreachable',
  'unverified',
  'missing',
  'failed',
]);

function scrubProbeText(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== 'string') return null;
  const redacted = raw
    .replace(/\b(?:Bearer|Basic)\s+\S+/giu, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/giu, '$1[REDACTED]@')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/giu, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/gu, '[REDACTED]');
  const clean = sanitizeAcpDisplayText(redacted, maxChars);
  return clean || null;
}

function sanitizeAuthMethods(raw: unknown): AcpAuthMethod[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpAuthMethod[] = [];
  for (const item of raw.slice(0, 16)) {
    const rec = asPlainObject(item);
    if (!rec) continue;
    const id = scrubProbeText(rec.id, 128);
    if (!id || !isAcpSelectionId(id)) continue;
    const name = scrubProbeText(rec.name, 128);
    out.push(name ? { id, name } : { id });
  }
  return out;
}

function sanitizeChoices(raw: unknown): AcpConfigChoice[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AcpConfigChoice[] = [];
  for (const item of raw.slice(0, 200)) {
    const rec = asPlainObject(item);
    if (!rec) continue;
    const value = typeof rec.value === 'string' && isAcpSelectionId(rec.value) ? rec.value : null;
    const name = scrubProbeText(rec.name, 128);
    if (!value || !name) continue;
    const description = scrubProbeText(rec.description, 240);
    out.push(description ? { value, name, description } : { value, name });
  }
  return out;
}

function sanitizeGroups(raw: unknown): AcpConfigGroup[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AcpConfigGroup[] = [];
  for (const item of raw.slice(0, 32)) {
    const rec = asPlainObject(item);
    if (!rec) continue;
    const group = typeof rec.group === 'string' && isAcpSelectionId(rec.group) ? rec.group : null;
    const name = scrubProbeText(rec.name, 128);
    const options = sanitizeChoices(rec.options);
    if (!group || !name || !options) continue;
    out.push({ group, name, options });
  }
  return out;
}

function sanitizeDiscoveredOptions(raw: unknown): AcpDiscoveredOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpDiscoveredOption[] = [];
  for (const item of raw.slice(0, ACP_MAX_CONFIG_OPTIONS)) {
    const rec = asPlainObject(item);
    if (!rec) continue;
    const id = typeof rec.id === 'string' && isAcpConfigId(rec.id) ? rec.id : null;
    const name = scrubProbeText(rec.name, 128);
    const type = rec.type === 'select' || rec.type === 'boolean' ? rec.type : null;
    if (!id || !name || !type) continue;
    const description = scrubProbeText(rec.description, 240) ?? undefined;
    const category = typeof rec.category === 'string' && isAcpConfigId(rec.category) ? rec.category : undefined;
    const fallbackKind: AcpConfigFallbackKind | undefined =
      rec.fallbackKind === 'mode' || rec.fallbackKind === 'model' ? rec.fallbackKind : undefined;
    const currentValue =
      type === 'boolean'
        ? typeof rec.currentValue === 'boolean' ? rec.currentValue : undefined
        : isAcpSelectionId(rec.currentValue) ? rec.currentValue : undefined;
    const options = type === 'select' ? sanitizeChoices(rec.options) : undefined;
    const groups = type === 'select' ? sanitizeGroups(rec.groups) : undefined;
    out.push({
      id,
      name,
      type,
      ...(description ? { description } : {}),
      ...(category ? { category } : {}),
      ...(currentValue !== undefined ? { currentValue } : {}),
      ...(options ? { options } : {}),
      ...(groups ? { groups } : {}),
      ...(fallbackKind ? { fallbackKind } : {}),
    });
  }
  return out;
}

function sanitizeCapabilities(raw: unknown): AcpAgentCapabilitiesView | null {
  const rec = asPlainObject(raw);
  if (!rec) return null;
  return {
    loadSession: Boolean(rec.loadSession),
    resumeSession: Boolean(rec.resumeSession),
    ...(typeof rec.mcpHttp === 'boolean' ? { mcpHttp: rec.mcpHttp } : {}),
    ...(typeof rec.mcpSse === 'boolean' ? { mcpSse: rec.mcpSse } : {}),
  };
}

function sanitizeLastError(raw: unknown): AcpLastError | null {
  const rec = asPlainObject(raw);
  if (!rec) return null;
  const code = scrubProbeText(rec.code, 96);
  const at = typeof rec.at === 'number' && Number.isFinite(rec.at) && rec.at > 0 ? Math.trunc(rec.at) : null;
  const source = rec.source === 'probe' || rec.source === 'run' ? rec.source : null;
  if (!code || at === null || !source) return null;
  const rawMessage = scrubProbeText(rec.message, ACP_MAX_OUTPUT_CHARS) ?? code;
  const stripped = stripAcpCodePrefix(code, rawMessage) ?? rawMessage;
  return { code, message: stripped, at, source };
}

function sanitizeProbeState(raw: unknown): AcpProbeState | null {
  const rec = asPlainObject(raw);
  if (!rec) return null;
  const readiness = typeof rec.readiness === 'string' && VALID_READINESS.has(rec.readiness as AcpReadiness)
    ? (rec.readiness as AcpReadiness)
    : null;
  if (!readiness) return null;
  const probeCode = scrubProbeText(rec.probeCode, 96);
  const rawDetail = scrubProbeText(rec.probeDetail, ACP_MAX_OUTPUT_CHARS);
  const probeDetail = stripAcpCodePrefix(probeCode, rawDetail) ?? rawDetail;
  const probedAt =
    typeof rec.probedAt === 'number' && Number.isFinite(rec.probedAt) && rec.probedAt > 0
      ? Math.trunc(rec.probedAt)
      : null;
  const protocolVersion =
    typeof rec.protocolVersion === 'number' && Number.isFinite(rec.protocolVersion)
      ? Math.trunc(rec.protocolVersion)
      : null;
  const lastError = sanitizeLastError(rec.lastError);
  const recoveryHint = scrubProbeText(rec.recoveryHint, 512) ?? acpRecoveryHintFor(probeCode, readiness);
  return {
    readiness,
    probeCode,
    probeDetail,
    authMethods: sanitizeAuthMethods(rec.authMethods),
    discoveredOptions: sanitizeDiscoveredOptions(rec.discoveredOptions),
    probedAt,
    protocolVersion,
    capabilities: sanitizeCapabilities(rec.capabilities),
    lastError,
    recoveryHint,
  };
}

const CLI_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const CLI_UPDATE_STATUSES = new Set(['unknown', 'up-to-date', 'update-available', 'manual', 'error']);
const CLI_UPGRADE_MODES = new Set(['managed', 'manual', 'unsupported']);

function sanitizeCliVersion(raw: unknown): AcpCliVersionInfo | null {
  const rec = asPlainObject(raw);
  if (!rec || typeof rec.updateStatus !== 'string' || !CLI_UPDATE_STATUSES.has(rec.updateStatus) ||
    typeof rec.upgradeMode !== 'string' || !CLI_UPGRADE_MODES.has(rec.upgradeMode)) return null;
  const version = (value: unknown) => typeof value === 'string' && CLI_VERSION_RE.test(value) ? value : null;
  const updateStatus = rec.updateStatus as AcpCliVersionInfo['updateStatus'];
  const checkedAt = typeof rec.checkedAt === 'number' && Number.isFinite(rec.checkedAt) && rec.checkedAt > 0
    ? Math.trunc(rec.checkedAt) : null;
  return {
    installedVersion: version(rec.installedVersion),
    latestVersion: version(rec.latestVersion),
    updateStatus,
    upgradeMode: rec.upgradeMode as AcpCliVersionInfo['upgradeMode'],
    upgradeHint: scrubProbeText(rec.upgradeHint, 512),
    checkedAt,
    checkCode: updateStatus === 'error' ? scrubProbeText(rec.checkCode, 96) : null,
    checkDetail: updateStatus === 'error' ? scrubProbeText(rec.checkDetail, ACP_MAX_OUTPUT_CHARS) : null,
  };
}

function sanitizePersistedEntry(raw: unknown): AcpPersistedProbeEntry | null {
  const rec = asPlainObject(raw);
  if (!rec) return null;
  const fingerprint = typeof rec.fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(rec.fingerprint)
    ? rec.fingerprint
    : null;
  if (!fingerprint) return null;
  const resolvedPath = typeof rec.resolvedPath === 'string' && rec.resolvedPath.trim()
    ? sanitizeAcpDisplayText(rec.resolvedPath, 1024)
    : null;
  const credentialRefs = Array.isArray(rec.credentialRefs)
    ? rec.credentialRefs.filter((r): r is string => typeof r === 'string' && ACP_CREDENTIAL_REF_RE.test(r))
    : [];
  const state = sanitizeProbeState(rec.state);
  if (!state) return null;
  const cliVersion = sanitizeCliVersion(rec.cliVersion);
  const cliFingerprint = typeof rec.cliFingerprint === 'string' && /^[a-f0-9]{64}$/u.test(rec.cliFingerprint)
    ? rec.cliFingerprint : null;
  return {
    fingerprint, credentialRefs: [...new Set(credentialRefs)].sort(), resolvedPath, state,
    ...(cliVersion && cliFingerprint ? { cliVersion, cliFingerprint } : {}),
  };
}

export function computeAcpAgentFingerprint(
  agent: AcpAgentConfig,
  resolvedPath: string | null,
  danglingRefs: readonly string[],
): string {
  const sortedEnv = Object.entries(agent.env ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const sortedBindings = [...(agent.credentialBindings ?? [])]
    .map((b) => [b.envVar, b.credentialRef] as const)
    .sort(([a, ar], [b, br]) => a.localeCompare(b) || ar.localeCompare(br));
  const sortedDefaults = Object.entries(agent.defaultConfigOptions ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const sortedDangling = [...new Set(danglingRefs)].sort();
  return createHash('sha256')
    .update(JSON.stringify({
      command: agent.command,
      args: agent.args,
      env: sortedEnv,
      credentialBindings: sortedBindings,
      defaultMode: agent.defaultMode ?? null,
      defaultModel: agent.defaultModel ?? null,
      defaultConfigOptions: sortedDefaults,
      resolvedPath: resolvedPath ?? null,
      danglingRefs: sortedDangling,
    }))
    .digest('hex');
}

// Session options are applied over ACP. They do not change the executable or its environment.
export function computeAcpLeadProcessFingerprint(agent: AcpAgentConfig, resolvedPath: string): string {
  const { defaultMode, defaultModel, defaultConfigOptions, ...launch } = agent;
  return computeAcpAgentFingerprint(launch, resolvedPath, []);
}

export function computeAcpCliFingerprint(agentId: string, resolvedPath: string): string {
  return createHash('sha256').update(JSON.stringify({ agentId, resolvedPath })).digest('hex');
}

export class AcpProbeCacheStore {
  private readonly profileDir: () => string | null;
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(profileDir: () => string | null) {
    this.profileDir = profileDir;
  }

  getProfileDir(): string | null {
    return this.profileDir();
  }

  filePath(): string | null {
    const dir = this.profileDir();
    return dir ? acpProbeCachePathOf(dir) : null;
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  private async readEntriesMap(createParentDirs = false): Promise<Map<string, AcpPersistedProbeEntry>> {
    const rawPath = this.filePath();
    if (!rawPath) return new Map();
    try {
      const filePath = await assertNoSymlinkEscape(rawPath, createParentDirs);
      const rawText = await readFile(filePath, 'utf8');
      const parsed = asPlainObject(JSON.parse(rawText) as unknown);
      if (!parsed || parsed.version !== ACP_PROBE_CACHE_VERSION) return new Map();
      const rawEntries = asPlainObject(parsed.entries);
      if (!rawEntries) return new Map();
      const map = new Map<string, AcpPersistedProbeEntry>();
      for (const [id, rawEntry] of Object.entries(rawEntries)) {
        if (!ACP_AGENT_ID_RE.test(id)) continue;
        const entry = sanitizePersistedEntry(rawEntry);
        if (entry) map.set(id, entry);
      }
      return map;
    } catch {
      return new Map();
    }
  }

  private async writeEntriesMap(entries: ReadonlyMap<string, AcpPersistedProbeEntry>): Promise<void> {
    const rawPath = this.filePath();
    if (!rawPath) return;
    const filePath = await assertNoSymlinkEscape(rawPath, true);
    const dir = dirname(filePath);
    const tmpPath = join(dir, `.acp-probe-cache.${process.pid}.${randomUUID()}.tmp`);
    const sortedEntries: Record<string, AcpPersistedProbeEntry> = {};
    for (const key of [...entries.keys()].sort()) {
      const entry = entries.get(key);
      if (entry) sortedEntries[key] = entry;
    }
    const payload = JSON.stringify(
      {
        version: ACP_PROBE_CACHE_VERSION,
        entries: sortedEntries,
      },
      null,
      2,
    ) + '\n';
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, filePath);
      await chmod(filePath, 0o600);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  async load(): Promise<Map<string, AcpPersistedProbeEntry>> {
    return this.readEntriesMap(false);
  }

  async setEntry(rawId: string, rawEntry: AcpPersistedProbeEntry): Promise<void> {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!ACP_AGENT_ID_RE.test(id)) return;
    const entry = sanitizePersistedEntry(rawEntry);
    if (!entry) return;
    await this.enqueueWrite(async () => {
      try {
        const entries = await this.readEntriesMap(false);
        entries.set(id, entry);
        await this.writeEntriesMap(entries);
      } catch {
        // Cache persistence is best-effort and must never mask probes or runs.
      }
    });
  }

  async deleteEntry(rawId: string): Promise<void> {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!ACP_AGENT_ID_RE.test(id)) return;
    await this.enqueueWrite(async () => {
      try {
        const rawPath = this.filePath();
        if (!rawPath) return;
        const filePath = await assertNoSymlinkEscape(rawPath, false);
        const rawText = await readFile(filePath, 'utf8').catch(() => null);
        if (rawText === null) return;
        const entries = await this.readEntriesMap(false);
        if (!entries.delete(id)) return;
        await this.writeEntriesMap(entries);
      } catch {
        // Best-effort invalidation.
      }
    });
  }

  async deleteByCredentialRef(rawRef: string): Promise<void> {
    const ref = typeof rawRef === 'string' ? rawRef.trim() : '';
    if (!ACP_CREDENTIAL_REF_RE.test(ref)) return;
    await this.enqueueWrite(async () => {
      try {
        const rawPath = this.filePath();
        if (!rawPath) return;
        const filePath = await assertNoSymlinkEscape(rawPath, false);
        const rawText = await readFile(filePath, 'utf8').catch(() => null);
        if (rawText === null) return;
        const entries = await this.readEntriesMap(false);
        let changed = false;
        for (const [id, entry] of entries) {
          if (entry.credentialRefs.includes(ref)) {
            entries.delete(id);
            changed = true;
          }
        }
        if (changed) await this.writeEntriesMap(entries);
      } catch {
        // Best-effort invalidation.
      }
    });
  }
}
