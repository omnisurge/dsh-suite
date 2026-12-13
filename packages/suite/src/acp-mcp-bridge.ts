import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Context } from '@deepseek-ai/cordis';
import { projectToolSchema } from '@deepseek-ai/dsh-tools';
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline';
import type { AcpMcpServerEntry } from './acp-protocol.js';
import {
  type AcpBridgeMcpServerInfo,
  type AcpMcpBridgeSettings,
} from './acp-types.js';
import { bridgeToolGuidance, type AcpBridgeCatalogSnapshot, type AcpBridgeToolDigestItem } from './acp-lead-prompt.js';
import { parseMcpToolName } from './mcp-disclosure.js';
import { createToolCatalog, type ToolCatalog } from './tool-catalog.js';
import { resolveImageMediaType, resolveImageMediaTypeFromBase64 } from './mime-sniff.js';

const BRIDGE_SERVER_NAME = 'omnisurge-dsh-bridge';
const BRIDGE_UI_SERVER_NAME = 'omnisurge-dsh-ui';
const BRIDGE_HOST_SERVER_NAME = 'omnisurge-dsh-host';
const BRIDGE_DOWNSTREAM_SERVER_NAME = 'omnisurge-dsh-downstream';
const BRIDGE_PROTOCOL_VERSION = '2025-03-26';
const BRIDGE_MAX_BODY_BYTES = 1024 * 1024;
const BRIDGE_DEFAULT_CALL_TIMEOUT_MS = 60_000;
const BRIDGE_LEAD_DEFAULT_CALL_TIMEOUT_MS = 300_000;
const BRIDGE_CALL_TIMEOUT_GRACE_MS = 15_000;
const BRIDGE_MAX_CALL_TIMEOUT_MS = 3_660_000;

type BridgeEndpointScope = 'all' | 'ui' | 'host' | 'downstream';
type BridgeMode = 'worker' | 'lead';

interface BridgeEndpointSpec {
  readonly scope: BridgeEndpointScope;
  readonly serverName: string;
}

const BRIDGE_ENDPOINTS: Readonly<Record<string, BridgeEndpointSpec>> = {
  '/mcp': { scope: 'all', serverName: BRIDGE_SERVER_NAME },
  '/mcp/ui': { scope: 'ui', serverName: BRIDGE_UI_SERVER_NAME },
  '/mcp/host': { scope: 'host', serverName: BRIDGE_HOST_SERVER_NAME },
  '/mcp/downstream': { scope: 'downstream', serverName: BRIDGE_DOWNSTREAM_SERVER_NAME },
};

/**
 * Single source of truth for MCP `initialize.instructions` across Lead and Worker bridges.
 * Aligns guidance with the actual mode (worker vs lead) and runtime team-mode gate so agents
 * are never prompted to call tools denied by bridge policy.
 */
export function buildBridgeInstructions(
  scope: BridgeEndpointScope,
  mode: BridgeMode,
  teamEnabled: boolean,
  isSubagent = false,
  catalog?: AcpBridgeCatalogSnapshot,
): string {
  if (mode === 'worker') {
    const teamClause = teamEnabled
      ? ' Use team_task_* to coordinate shared tasks with the Lead agent.'
      : '';
    return (
      'Omnisurge DSH worker bridge exposing permitted DSH and downstream MCP tools for delegated tasks. ' +
      'Prefer your own native tools for local workspace file edits, search, and shell commands; ' +
      'use bridged tools such as environment_notes_read, document_parse, and downstream mcp__* tools directly by name.' +
      teamClause
    );
  }
  if (scope === 'downstream') {
    return (
      'External downstream MCP tools mounted inside DSH (named mcp__<server>__<tool>). ' +
      'Invoke directly by name; progressive mcp_search_tools and mcp_load_tools are not used.'
    );
  }
  const description = {
    ui: 'DSH native interactive UI, design and collaboration tools.',
    host: 'DSH host runtime capabilities.',
    all: 'Omnisurge DSH bridge for UI, host and downstream MCP tools.',
  };
  return [description[scope], bridgeToolGuidance(scope, teamEnabled, isSubagent, catalog)].filter(Boolean).join(' ');
}

const UI_BRIDGE_EXACT = new Set<string>([
  'request_secret',
  'present',
  'ask_user_question',
  'todo_write',
  'get_goal',
  'create_goal',
  'update_goal',
  'remember_environment',
  'environment_notes_read',
  'environment_note_delete',
]);

const UI_BRIDGE_PREFIXES = [
  'omnidesign_',
  'team_task_',
] as const;

const HARD_DENIED_EXACT = new Set<string>([
  'request_secret',
  'run_with_secret',
  'run_code',
  'suite_upgrade',
  'suite_component',
  'mcp_search_tools',
  'mcp_load_tools',
]);

const HARD_DENIED_PREFIXES = [
  'ssh_',
  'acp_',
] as const;

const LEAD_MAIN_SESSION_ONLY_EXACT = new Set<string>(['request_secret', 'run_with_secret']);

const LEAD_HARD_DENIED_EXACT = new Set<string>([
  'run_code',
  'suite_upgrade',
  'suite_component',
  'mcp_search_tools',
  'mcp_load_tools',
]);

/**
 * Local workspace file/search built-ins that every external ACP coding agent already provides
 * natively. Trimming them from the Lead host bridge shrinks MCP tool-schema overhead and avoids
 * tool-path confusion while preserving `read`, `read_image`, `bash`, `job_*` (paired with bridged
 * `bash` background jobs), and all DSH-exclusive tools.
 */
const LEAD_REDUNDANT_LOCAL_TOOLS = new Set<string>([
  'apply_patch',
  'write',
  'edit',
  'glob',
  'grep',
  'working_directory',
]);

interface ToolDefLike {
  readonly name: string;
  readonly description?: string;
  readonly timeoutMs?: number;
  readonly parameters?: unknown;
  readonly inputSchema?: unknown;
  readonly output?: {
    readonly render?: (args: Record<string, unknown>, value: unknown) => unknown;
  };
  readonly execute?: (args: Record<string, unknown>, exec: Record<string, unknown>) => Promise<unknown> | unknown;
}

interface ResolvedToolSetLike {
  dispose?: () => void;
  view?: (scope: unknown) => ReadonlyMap<string, ToolDefLike>;
}

interface ToolsServiceLike {
  getAll?: (scope?: unknown) => readonly ToolDefLike[];
  definitions?: (scope?: unknown, toolSet?: unknown) => readonly ToolDefLike[];
  get?: (name: string, scope?: unknown, toolSet?: unknown) => ToolDefLike | undefined;
  resolve?: (context: { readonly agent: unknown; readonly modelSelection: unknown; readonly signal: AbortSignal }) => Promise<ResolvedToolSetLike>;
  checkGuards?: (exec: unknown) => unknown;
  executable?: (name: string, scope?: unknown, toolSet?: unknown) => ToolDefLike | undefined;
}

/** Handle for a per-connection loopback HTTP MCP bridge server. */
export interface AcpMcpBridgeHandle {
  readonly token: string;
  readonly url: string;
  readonly port: number;
  readonly policyFingerprint: string;
  readonly mcpServerEntry: AcpMcpServerEntry;
  readonly mcpServerEntries: readonly AcpMcpServerEntry[];
  getCatalogSnapshot(signal: AbortSignal, disclosedPurposes?: ReadonlyMap<string, string>): Promise<AcpBridgeCatalogSnapshot>;
  setTurnActive(active: boolean): void;
  close(): Promise<void>;
}

/** Classify a permitted bridge tool into its logical MCP server group. */
export function classifyBridgeToolScope(
  toolName: string,
  knownServers?: readonly string[],
): Exclude<BridgeEndpointScope, 'all'> {
  if (parseMcpPublicServerName(toolName, knownServers)) {
    return 'downstream';
  }
  if (UI_BRIDGE_EXACT.has(toolName) || UI_BRIDGE_PREFIXES.some((prefix) => toolName.startsWith(prefix))) {
    return 'ui';
  }
  return 'host';
}

/** Options for creating a loopback HTTP MCP bridge bound to one ACP worker or lead connection. */
export interface AcpMcpBridgeOptions {
  readonly ctx: Context;
  readonly mode?: 'worker' | 'lead';
  readonly isSubagent?: boolean;
  readonly agent?: unknown;
  readonly policy: AcpMcpBridgeSettings;
  readonly knownMcpServers?: () => readonly string[];
  readonly isTeamModeEnabled?: () => boolean;
  readonly redact: (text: string) => string;
  readonly isTurnActive: () => boolean;
  readonly callTimeoutMs?: number;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  return value as Record<string, unknown>;
}

/** Return true for built-in or sensitive tools that the Phase 1 worker bridge refuses regardless of policy. */
export function isHardDeniedBridgeTool(toolName: string): boolean {
  if (typeof toolName !== 'string' || !toolName) return true;
  if (HARD_DENIED_EXACT.has(toolName)) return true;
  const lower = toolName.toLowerCase();
  return HARD_DENIED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/** Return true for security-critical tools that even the Phase 2 Lead session bridge never exposes. */
export function isHardDeniedLeadBridgeTool(toolName: string): boolean {
  if (typeof toolName !== 'string' || !toolName) return true;
  if (LEAD_HARD_DENIED_EXACT.has(toolName)) return true;
  return toolName.toLowerCase().startsWith('acp_');
}

/** Decide whether a tool is permitted on the Lead session bridge for the current team mode state. */
export function isToolAllowedInLeadBridge(toolName: string, teamModeEnabled: boolean, isSubagent = false): boolean {
  if (isSubagent && LEAD_MAIN_SESSION_ONLY_EXACT.has(toolName)) return false;
  if (isHardDeniedLeadBridgeTool(toolName)) return false;
  if (LEAD_REDUNDANT_LOCAL_TOOLS.has(toolName)) return false;
  if (toolName.toLowerCase().startsWith('team_task') && !teamModeEnabled) {
    return false;
  }
  return true;
}

/** Extract the MCP server name from a public tool name (`mcp__<server>__<tool>`). */
export function parseMcpPublicServerName(toolName: string, knownServers?: readonly string[]): string | null {
  return parseMcpToolName(toolName, knownServers)?.serverName ?? null;
}

/** Decide whether a tool name is permitted under the unified bridge policy. */
export function isToolAllowedByBridgePolicy(
  toolName: string,
  policy: AcpMcpBridgeSettings,
  _knownServers?: readonly string[],
  teamModeEnabled = true,
): boolean {
  if (!policy.enabled || isHardDeniedBridgeTool(toolName)) return false;
  if (toolName.toLowerCase().startsWith('team_task') && !teamModeEnabled) {
    return false;
  }
  return true;
}

/** Compute a deterministic fingerprint for policy comparison and warm-pool eviction. */
export function computeBridgePolicyFingerprint(policy: AcpMcpBridgeSettings): string {
  return JSON.stringify({
    enabled: Boolean(policy.enabled),
  });
}

const bridgeCatalog = Symbol('omnisurge.acp.toolCatalog');

/** Share one registration view across this plugin's lead and worker connections. The pipeline
 * always uses the original ctx.tools for policy, guards and approval. */
export function withBridgeCatalog(ctx: Context): Context {
  const catalog = createToolCatalog(ctx);
  return catalog ? ctx.extend({ [bridgeCatalog]: catalog }) : ctx;
}

function getToolsService(ctx: Context): ToolsServiceLike | undefined {
  return (ctx as Context & { [bridgeCatalog]?: ToolCatalog })[bridgeCatalog]
    ?? (ctx as unknown as { tools?: ToolsServiceLike }).tools;
}

/** Inspect currently registered DSH built-in tools and external MCP servers eligible for bridging. */
export function inspectAvailableBridgeCapabilities(
  ctx: Context,
  knownServers?: readonly string[],
): {
  readonly availableBridgeTools: string[];
  readonly availableBridgeMcpServers: AcpBridgeMcpServerInfo[];
} {
  const tools = getToolsService(ctx);
  if (!tools || (!tools.getAll && !tools.definitions)) {
    return { availableBridgeTools: [], availableBridgeMcpServers: [] };
  }
  const defs = tools.getAll ? tools.getAll() : tools.definitions!();
  const registeredBuiltins = new Set<string>();
  const serverCounts = new Map<string, number>();
  for (const def of defs) {
    if (!def || typeof def.name !== 'string') continue;
    if (isHardDeniedBridgeTool(def.name)) continue;
    const server = parseMcpPublicServerName(def.name, knownServers);
    if (server) {
      serverCounts.set(server, (serverCounts.get(server) ?? 0) + 1);
      continue;
    }
    registeredBuiltins.add(def.name);
  }
  const availableBridgeTools = [...registeredBuiltins].sort((a, b) => a.localeCompare(b));
  const availableBridgeMcpServers = [...serverCounts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, toolCount]) => ({ name, toolCount }));
  return { availableBridgeTools, availableBridgeMcpServers };
}

function extractModelSelection(agent: unknown): unknown {
  const model = (agent as { model?: { current?: () => unknown } } | undefined)?.model;
  if (model && typeof model.current === 'function') {
    try {
      return model.current();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function resolveAllowedBridgeToolMap(
  ctx: Context,
  agent: unknown,
  policy: AcpMcpBridgeSettings,
  signal: AbortSignal,
  knownServers?: readonly string[],
  mode: 'worker' | 'lead' = 'worker',
  teamModeEnabled = false,
  isSubagent = false,
): Promise<Map<string, ToolDefLike>> {
  const allowed = new Map<string, ToolDefLike>();
  if (mode === 'worker' && !policy.enabled) return allowed;
  const tools = getToolsService(ctx);
  if (!tools) return allowed;

  const modelSelection = extractModelSelection(agent);
  let resolvedToolSet: ResolvedToolSetLike | undefined;
  try {
    if (agent && modelSelection !== undefined && typeof tools.resolve === 'function') {
      resolvedToolSet = await tools.resolve({ agent, modelSelection, signal });
    }
    if (tools.getAll || tools.definitions) {
      const scopedDefs = tools.getAll ? tools.getAll(agent) : tools.definitions!(agent, resolvedToolSet);
      for (const def of scopedDefs) {
        if (!def || typeof def.name !== 'string') continue;
        const ok = mode === 'lead'
          ? isToolAllowedInLeadBridge(def.name, teamModeEnabled, isSubagent)
          : isToolAllowedByBridgePolicy(def.name, policy, knownServers, teamModeEnabled);
        if (ok) allowed.set(def.name, def);
      }
      // Only the legacy bridge supplements its resolved set for progressive disclosure. Registry
      // scopes can deny inherited MCP entries, so never widen that view from a global listing.
      if (tools.getAll || !tools.definitions || !agent) return allowed;
      const globalDefs = tools.definitions();
      for (const def of globalDefs) {
        if (!def || typeof def.name !== 'string' || allowed.has(def.name)) continue;
        if (!parseMcpPublicServerName(def.name, knownServers)) continue;
        const ok = mode === 'lead'
          ? isToolAllowedInLeadBridge(def.name, teamModeEnabled, isSubagent)
          : isToolAllowedByBridgePolicy(def.name, policy, knownServers, teamModeEnabled);
        if (ok) allowed.set(def.name, def);
      }
    }
  } finally {
    resolvedToolSet?.dispose?.();
  }
  return allowed;
}

function toMcpInputSchema(def: ToolDefLike): Record<string, unknown> {
  let raw: unknown = def.inputSchema;
  if (raw === undefined) {
    try {
      raw = projectToolSchema(def as never, false).parameters;
    } catch {
      raw = def.parameters;
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (rec.type === 'object') {
      return rec;
    }
  }
  return { type: 'object', properties: {} };
}

interface AttachmentsServiceLike {
  readonly readImage?: (
    ref: unknown,
    signal?: AbortSignal,
  ) => Promise<{ readonly data: Uint8Array; readonly ref?: { readonly mediaType?: string } }>;
}

type McpToolContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

export function resolveEffectiveCallTimeoutMs(
  explicitTimeoutMs: number | undefined,
  bridgeMode: 'worker' | 'lead',
  toolArgs: Record<string, unknown>,
  toolDefTimeoutMs?: number,
): number {
  if (typeof explicitTimeoutMs === 'number' && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return explicitTimeoutMs;
  }
  if (bridgeMode !== 'lead') return BRIDGE_DEFAULT_CALL_TIMEOUT_MS;
  const defFloorMs = typeof toolDefTimeoutMs === 'number' && Number.isFinite(toolDefTimeoutMs) && toolDefTimeoutMs > 0
    ? Math.max(BRIDGE_LEAD_DEFAULT_CALL_TIMEOUT_MS, Math.ceil(toolDefTimeoutMs) + BRIDGE_CALL_TIMEOUT_GRACE_MS)
    : BRIDGE_LEAD_DEFAULT_CALL_TIMEOUT_MS;
  const requested = [toolArgs.timeout_ms, toolArgs.timeoutMs].find(
    (value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0,
  );
  return Math.min(BRIDGE_MAX_CALL_TIMEOUT_MS, Math.max(defFloorMs, requested === undefined ? 0 : Math.ceil(requested) + BRIDGE_CALL_TIMEOUT_GRACE_MS));
}

async function formatContentBlocks(
  rawBlocks: unknown,
  redact: (text: string) => string,
  attachments?: AttachmentsServiceLike,
  signal?: AbortSignal,
): Promise<McpToolContentBlock[]> {
  if (!Array.isArray(rawBlocks)) {
    const text = typeof rawBlocks === 'string' ? rawBlocks : JSON.stringify(rawBlocks ?? '');
    return [{ type: 'text', text: redact(text) }];
  }
  const out: McpToolContentBlock[] = [];
  for (const item of rawBlocks) {
    const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
    if (rec?.type === 'text' && typeof rec.text === 'string') {
      out.push({ type: 'text', text: redact(rec.text) });
    } else if (rec?.type === 'image') {
      if (typeof rec.data === 'string' && rec.data.length > 0 && typeof rec.mimeType === 'string' && rec.mimeType.length > 0) {
        const mimeType = resolveImageMediaTypeFromBase64(rec.data, rec.mimeType);
        out.push({ type: 'image', data: rec.data, mimeType });
        continue;
      }
      const attRec = rec.attachment && typeof rec.attachment === 'object' && !Array.isArray(rec.attachment)
        ? (rec.attachment as Record<string, unknown>)
        : null;
      if (attRec && typeof attachments?.readImage === 'function') {
        try {
          const stored = await attachments.readImage(attRec, signal);
          const declaredMediaType = stored.ref?.mediaType
            ?? (typeof attRec.mediaType === 'string' ? attRec.mediaType : undefined);
          const mimeType = resolveImageMediaType(stored.data, declaredMediaType);
          const data = Buffer.from(stored.data).toString('base64');
          out.push({ type: 'image', data, mimeType });
          continue;
        } catch (err) {
          if (signal?.aborted) throw err;
          const detail = redact(err instanceof Error ? err.message : String(err));
          out.push({ type: 'text', text: `[image unavailable: ${detail}]` });
          continue;
        }
      }
      out.push({ type: 'text', text: redact(JSON.stringify(rec)) });
    } else if (rec !== null) {
      out.push({ type: 'text', text: redact(JSON.stringify(rec)) });
    } else if (item !== undefined) {
      out.push({ type: 'text', text: redact(String(item)) });
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '' }];
}

function timingSafeBearerMatch(headerValue: string | string[] | undefined, expectedToken: string): boolean {
  if (typeof headerValue !== 'string') return false;
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  if (!match) return false;
  const provided = Buffer.from(match[1], 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function isLoopbackHostHeader(host: string | undefined, port: number): boolean {
  if (typeof host !== 'string') return false;
  const normalized = host.trim().toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<{ readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly status: number; readonly error: string }> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > BRIDGE_MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Payload too large.' };
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > BRIDGE_MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Payload too large.' };
    }
    chunks.push(buf);
  }
  const rawText = Buffer.concat(chunks).toString('utf8');
  try {
    return { ok: true, data: JSON.parse(rawText) };
  } catch {
    return { ok: false, status: 400, error: 'Malformed JSON body.' };
  }
}

/**
 * Start a loopback-only HTTP MCP bridge scoped to one ACP worker connection.
 * Authenticated via per-connection bearer token; never exposes `ctx.tools.execute` under PTC
 * and never appends `tool/call` or `tool/result` records to the parent session.
 */
export async function createAcpMcpBridge(options: AcpMcpBridgeOptions): Promise<AcpMcpBridgeHandle> {
  const token = randomBytes(32).toString('hex');
  const policy: AcpMcpBridgeSettings = {
    enabled: Boolean(options.policy.enabled),
    allowedTools: [...options.policy.allowedTools],
    allowedMcpServers: [...options.policy.allowedMcpServers],
  };
  const policyFingerprint = computeBridgePolicyFingerprint(policy);
  const redactAll = (text: string): string => {
    const scrubbed = options.redact(text);
    return scrubbed.includes(token) ? scrubbed.split(token).join('[REDACTED]') : scrubbed;
  };
  const bridgeMode = options.mode ?? 'worker';
  const isSubagent = options.isSubagent ?? false;
  const explicitCallTimeoutMs = options.callTimeoutMs;

  let turnActive = true;
  let closed = false;
  let boundPort = 0;
  let closePromise: Promise<void> | null = null;
  const openSockets = new Set<Socket>();
  const inFlightCallControllers = new Set<AbortController>();
  const inFlightDiscoveryControllers = new Set<AbortController>();
  const BRIDGE_TOOL_MAP_CACHE_TTL_MS = 2_000;
  let cacheEpoch = 0;
  let toolMapCache: {
    readonly key: string;
    readonly expiresAt: number;
    readonly map: Map<string, ToolDefLike>;
  } | null = null;
  let inFlightToolMap: {
    readonly key: string;
    readonly epoch: number;
    readonly controller: AbortController;
    readonly waiters: Set<AbortSignal>;
    readonly promise: Promise<Map<string, ToolDefLike>>;
  } | null = null;

  const attachDiscoveryWaiter = (
    tracked: NonNullable<typeof inFlightToolMap>,
    signal: AbortSignal,
  ): Promise<Map<string, ToolDefLike>> => {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new Error('Discovery request aborted.'));
    }
    tracked.waiters.add(signal);
    return new Promise<Map<string, ToolDefLike>>((resolve, reject) => {
      const onAbort = () => {
        tracked.waiters.delete(signal);
        if (tracked.waiters.size === 0 && !tracked.controller.signal.aborted) {
          tracked.controller.abort(new Error('All tools/list waiters disconnected.'));
          if (inFlightToolMap === tracked) {
            inFlightToolMap = null;
          }
        }
        reject(signal.reason ?? new Error('Discovery request aborted.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      tracked.promise.then(
        (map) => {
          signal.removeEventListener('abort', onAbort);
          tracked.waiters.delete(signal);
          resolve(map);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          tracked.waiters.delete(signal);
          reject(err);
        },
      );
    });
  };

  const resolveCachedToolMap = async (
    teamEnabled: boolean,
    knownServers: readonly string[] | undefined,
    signal: AbortSignal,
    forceRefresh = false,
  ): Promise<Map<string, ToolDefLike>> => {
    const cacheKey = `${bridgeMode}\0${isSubagent}\0${teamEnabled ? '1' : '0'}\0${(knownServers ?? []).join('\u001f')}`;
    const myEpoch = cacheEpoch;
    const now = Date.now();
    if (!forceRefresh && toolMapCache && toolMapCache.key === cacheKey && toolMapCache.expiresAt > now) {
      return toolMapCache.map;
    }
    if (!forceRefresh && inFlightToolMap && inFlightToolMap.key === cacheKey && inFlightToolMap.epoch === myEpoch) {
      return attachDiscoveryWaiter(inFlightToolMap, signal);
    }
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new Error('Discovery request aborted.'));
    }
    const effectiveController = !forceRefresh ? new AbortController() : null;
    if (effectiveController) {
      inFlightDiscoveryControllers.add(effectiveController);
    }
    const resolvePromise = resolveAllowedBridgeToolMap(
      options.ctx,
      options.agent,
      policy,
      effectiveController ? effectiveController.signal : signal,
      knownServers,
      bridgeMode,
      teamEnabled,
      isSubagent,
    ).then((map) => {
      const effectiveSignal = effectiveController ? effectiveController.signal : signal;
      if (!effectiveSignal.aborted && !closed && cacheEpoch === myEpoch) {
        toolMapCache = {
          key: cacheKey,
          expiresAt: Date.now() + BRIDGE_TOOL_MAP_CACHE_TTL_MS,
          map,
        };
      }
      return map;
    });
    if (effectiveController) {
      const tracked = {
        key: cacheKey,
        epoch: myEpoch,
        controller: effectiveController,
        waiters: new Set<AbortSignal>(),
        promise: resolvePromise,
      };
      inFlightToolMap = tracked;
      resolvePromise.finally(() => {
        inFlightDiscoveryControllers.delete(effectiveController);
        if (inFlightToolMap === tracked) {
          inFlightToolMap = null;
        }
      }).catch(() => undefined);
      return attachDiscoveryWaiter(tracked, signal);
    }
    return resolvePromise;
  };

  const getCatalogSnapshot = async (signal: AbortSignal, disclosedPurposes?: ReadonlyMap<string, string>): Promise<AcpBridgeCatalogSnapshot> => {
    const teamEnabled = options.isTeamModeEnabled?.() === true;
    const knownServers = options.knownMcpServers?.();
    const map = await resolveCachedToolMap(teamEnabled, knownServers, signal);
    signal.throwIfAborted();
    const uiTools: AcpBridgeToolDigestItem[] = [];
    const hostTools: AcpBridgeToolDigestItem[] = [];
    const counts = new Map<string, number>();
    const activeNames = new Set([...map.keys()].sort());
    for (const name of activeNames) {
      const scope = classifyBridgeToolScope(name, knownServers);
      if (scope === 'downstream') {
        const server = parseMcpPublicServerName(name, knownServers)!;
        counts.set(server, (counts.get(server) ?? 0) + 1);
      } else {
        const description = redactAll(map.get(name)!.description ?? '').replace(/\s+/gu, ' ').trim();
        const firstSentence = description.split(/(?<=[。！？])|(?<=[.!?])\s/u, 1)[0];
        const characters = [...firstSentence].slice(0, 96);
        let summary = characters.join('');
        if (name === 'request_secret' && !summary.includes('secret-input')) {
          const prefix = '[secret-input] ';
          summary = prefix + characters.slice(0, 96 - prefix.length).join('');
        }
        (scope === 'ui' ? uiTools : hostTools).push({ name, scope, summary });
      }
    }
    const downstreamServers = [...counts].map(([serverName, toolCount]) => {
      const purpose = disclosedPurposes?.get(serverName);
      return { serverName, toolCount, ...(purpose && { purpose: redactAll(purpose) }) };
    });
    return { bridgeConnected: true, isSubagent, teamEnabled, uiTools, hostTools, downstreamServers, activeNames };
  };

  const abortControllers = (controllers: Set<AbortController>, reason: string): void => {
    for (const controller of controllers) {
      controller.abort(new Error(reason));
    }
  };

  const getAttachmentsService = (): AttachmentsServiceLike | undefined => {
    const ctxAny = options.ctx as unknown as {
      get?: (name: string) => unknown;
      attachments?: AttachmentsServiceLike;
    };
    const svc = typeof ctxAny?.get === 'function' ? ctxAny.get('attachments') : ctxAny?.attachments;
    return svc && typeof svc === 'object' ? (svc as AttachmentsServiceLike) : undefined;
  };

  const executeAllowedTool = async (
    toolName: string,
    def: ToolDefLike | undefined,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ readonly content: readonly McpToolContentBlock[]; readonly isError: boolean }> => {
    if (!def) {
      return {
        content: [{ type: 'text', text: `Tool "${toolName}" is unavailable or not permitted by bridge policy.` }],
        isError: true,
      };
    }

    const ctxAny = options.ctx as unknown as {
      waterfall?: unknown;
      tools?: ToolsServiceLike;
    };
    const canUsePipeline =
      typeof ctxAny.waterfall === 'function' &&
      typeof ctxAny.tools?.checkGuards === 'function' &&
      typeof ctxAny.tools?.get === 'function';

    const attachments = getAttachmentsService();
    const callId = `acp-bridge-${randomUUID().slice(0, 12)}`;
    if (canUsePipeline) {
      const pipeline = new ToolExecutionPipeline(options.ctx, {
        get: (requestedName) => (requestedName === toolName ? (def as never) : undefined),
      });
      // Omit `log` deliberately: bridge calls must never append tool/call or tool/result to parent session.
      const batch = await executeToolBatch(
        {
          calls: [{ type: 'tool-call', id: callId as never, name: toolName, arguments: JSON.stringify(args) }],
          signal,
          maxParallelToolCalls: 1,
          ...(options.agent !== undefined ? { agent: options.agent as never } : {}),
        },
        pipeline,
        () => 1,
      );
      const outcome = batch.results[0]?.result;
      if (!outcome) {
        return { content: [{ type: 'text', text: 'Tool execution returned no outcome.' }], isError: true };
      }
      return {
        content: await formatContentBlocks(outcome.content, redactAll, attachments, signal),
        isError: Boolean(outcome.isError),
      };
    }

    if (typeof def.execute !== 'function') {
      return {
        content: [{ type: 'text', text: `Tool "${toolName}" cannot execute in this runtime.` }],
        isError: true,
      };
    }
    const agentRec = options.agent as { session?: unknown } | undefined;
    const rawValue = await def.execute(args, {
      callId,
      name: toolName,
      signal,
      ...(options.agent !== undefined ? { agent: options.agent } : {}),
      ...(agentRec?.session !== undefined ? { session: agentRec.session } : {}),
    });
    const rendered = typeof def.output?.render === 'function'
      ? def.output.render(args, rawValue)
      : [{ type: 'text', text: typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue ?? null) }];
    return {
      content: await formatContentBlocks(rendered, redactAll, attachments, signal),
      isError: false,
    };
  };

  const server = createServer(async (req, res) => {
    try {
      if (closed) {
        sendJson(res, 503, { error: 'Bridge is closing.' });
        return;
      }
      if (!isLoopbackHostHeader(req.headers.host, boundPort)) {
        sendJson(res, 403, { error: 'Forbidden host.' });
        return;
      }
      if (!timingSafeBearerMatch(req.headers.authorization, token)) {
        sendJson(
          res,
          401,
          { error: 'Unauthorized.' },
          { 'WWW-Authenticate': 'Bearer realm="omnisurge-acp-bridge"' },
        );
        return;
      }
      const pathname = (req.url ?? '').split('?')[0];
      const endpoint = Object.hasOwn(BRIDGE_ENDPOINTS, pathname) ? BRIDGE_ENDPOINTS[pathname] : undefined;
      if (!endpoint) {
        sendJson(res, 404, { error: 'Not found.' });
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed.' }, { Allow: 'POST, DELETE' });
        return;
      }

      const parsedBody = await readJsonBody(req);
      if (!parsedBody.ok) {
        if (parsedBody.status === 400) {
          sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: parsedBody.error } });
        } else {
          sendJson(
            res,
            parsedBody.status,
            { error: parsedBody.error },
            parsedBody.status === 413 ? { Connection: 'close' } : undefined,
          );
          if (parsedBody.status === 413) req.destroy();
        }
        return;
      }

      const rpc = asPlainObject(parsedBody.data);
      if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
        });
        return;
      }

      const hasId = Object.hasOwn(rpc, 'id') && (typeof rpc.id === 'string' || typeof rpc.id === 'number');
      if (!hasId) {
        res.writeHead(202, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const id = rpc.id as string | number;
      const params = rpc.params === undefined ? {} : asPlainObject(rpc.params);
      if (rpc.params !== undefined && !params) {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: expected object.' },
        });
        return;
      }

      if (rpc.method === 'ping') {
        sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (rpc.method === 'tools/list' || rpc.method === 'initialize') {
        const listController = new AbortController();
        const onListClose = () => listController.abort(new Error('HTTP client disconnected.'));
        res.once('close', onListClose);
        try {
          const teamEnabled = options.isTeamModeEnabled?.() === true;
          if (rpc.method === 'initialize') {
            const catalog = bridgeMode === 'lead' ? await getCatalogSnapshot(listController.signal) : undefined;
            sendJson(res, 200, {
              jsonrpc: '2.0', id,
              result: {
                protocolVersion: BRIDGE_PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: { name: endpoint.serverName, version: '1.0.0' },
                instructions: buildBridgeInstructions(endpoint.scope, bridgeMode, teamEnabled, isSubagent, catalog),
              },
            });
            return;
          }
          const knownServers = options.knownMcpServers?.();
          const allowedMap = await resolveCachedToolMap(
            teamEnabled,
            knownServers,
            listController.signal,
            false,
          );
          const toolsList = [...allowedMap.values()]
            .filter((def) => endpoint.scope === 'all' || classifyBridgeToolScope(def.name, knownServers) === endpoint.scope)
            .map((def) => ({
              name: def.name,
              description: typeof def.description === 'string' ? redactAll(def.description) : '',
              inputSchema: toMcpInputSchema(def),
            }));
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: toolsList } });
        } finally {
          res.removeListener('close', onListClose);
        }
        return;
      }

      if (rpc.method === 'tools/call') {
        if (closed || !turnActive || !options.isTurnActive()) {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: 'ACP MCP bridge is idle outside an active turn.' },
          });
          return;
        }
        const toolName = typeof params?.name === 'string' ? params.name.trim() : '';
        const teamEnabled = options.isTeamModeEnabled?.() === true;
        const knownServers = options.knownMcpServers?.();
        const permitted = bridgeMode === 'lead'
          ? isToolAllowedInLeadBridge(toolName, teamEnabled, isSubagent)
          : isToolAllowedByBridgePolicy(toolName, policy, knownServers, teamEnabled);
        const scopeMatches = endpoint.scope === 'all' || classifyBridgeToolScope(toolName, knownServers) === endpoint.scope;
        if (!toolName || !permitted || !scopeMatches) {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Tool is not permitted by ACP MCP bridge policy.' },
          });
          return;
        }
        const rawArgs = params?.arguments;
        const toolArgs = rawArgs === undefined ? {} : asPlainObject(rawArgs);
        if (!toolArgs) {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Tool arguments must be a JSON object.' },
          });
          return;
        }

        const callController = new AbortController();
        inFlightCallControllers.add(callController);
        let timer: NodeJS.Timeout | undefined;
        const onSocketClose = () => {
          callController.abort(new Error('HTTP client disconnected.'));
        };
        res.once('close', onSocketClose);
        try {
          const allowedMap = await resolveCachedToolMap(teamEnabled, knownServers, callController.signal, true);
          callController.signal.throwIfAborted();
          if (closed || !turnActive || !options.isTurnActive()) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'ACP MCP bridge is idle outside an active turn.' },
            });
            return;
          }
          const def = allowedMap.get(toolName);
          const effectiveCallTimeoutMs = resolveEffectiveCallTimeoutMs(explicitCallTimeoutMs, bridgeMode, toolArgs, def?.timeoutMs);
          timer = setTimeout(() => {
            callController.abort(new Error(`Bridge tool call "${toolName}" timed out after ${effectiveCallTimeoutMs}ms.`));
          }, effectiveCallTimeoutMs);
          timer.unref?.();
          const result = await executeAllowedTool(toolName, def, toolArgs, callController.signal);
          sendJson(res, 200, { jsonrpc: '2.0', id, result });
        } catch (err) {
          const message = redactAll(err instanceof Error ? err.message : String(err));
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: message || 'Tool execution failed.' }],
              isError: true,
            },
          });
        } finally {
          clearTimeout(timer);
          res.removeListener('close', onSocketClose);
          inFlightCallControllers.delete(callController);
        }
        return;
      }

      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${rpc.method}` },
      });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: redactAll(err instanceof Error ? err.message : 'Internal bridge error') });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.once('close', () => {
      openSockets.delete(socket);
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onErr = (err: Error) => {
      server.removeListener('listening', onListen);
      rejectListen(err);
    };
    const onListen = () => {
      server.removeListener('error', onErr);
      resolveListen();
    };
    server.once('error', onErr);
    server.once('listening', onListen);
    server.listen(0, '127.0.0.1');
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    throw new Error('ACP_BRIDGE_BIND_FAILED: Failed to resolve loopback bridge port.');
  }
  boundPort = addr.port;
  const url = `http://127.0.0.1:${boundPort}/mcp`;

  const authHeaders = [{ name: 'Authorization', value: `Bearer ${token}` }] as const;
  const mcpServerEntry: AcpMcpServerEntry = {
    type: 'http',
    name: BRIDGE_SERVER_NAME,
    url,
    headers: [...authHeaders],
  };
  const mcpServerEntries: readonly AcpMcpServerEntry[] = [
    {
      type: 'http',
      name: BRIDGE_UI_SERVER_NAME,
      url: `http://127.0.0.1:${boundPort}/mcp/ui`,
      headers: [...authHeaders],
    },
    {
      type: 'http',
      name: BRIDGE_HOST_SERVER_NAME,
      url: `http://127.0.0.1:${boundPort}/mcp/host`,
      headers: [...authHeaders],
    },
    {
      type: 'http',
      name: BRIDGE_DOWNSTREAM_SERVER_NAME,
      url: `http://127.0.0.1:${boundPort}/mcp/downstream`,
      headers: [...authHeaders],
    },
  ];

  return {
    token,
    url,
    port: boundPort,
    policyFingerprint,
    mcpServerEntry,
    mcpServerEntries,
    getCatalogSnapshot,
    setTurnActive(active: boolean) {
      turnActive = active;
      cacheEpoch += 1;
      toolMapCache = null;
      inFlightToolMap = null;
      if (!active) {
        abortControllers(inFlightCallControllers, 'ACP turn is no longer active.');
      }
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      turnActive = false;
      cacheEpoch += 1;
      toolMapCache = null;
      inFlightToolMap = null;
      abortControllers(inFlightCallControllers, 'ACP MCP bridge closed.');
      abortControllers(inFlightDiscoveryControllers, 'ACP MCP bridge closed.');
      closePromise = new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
        for (const socket of openSockets) {
          socket.destroy();
        }
        openSockets.clear();
      });
      return closePromise;
    },
  };
}
