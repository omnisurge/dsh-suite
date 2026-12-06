import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Context } from '@deepseek-ai/cordis';
import { projectToolSchema } from '@deepseek-ai/dsh-tools';
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline';
import type { AcpMcpServerEntry } from './acp-protocol.js';
import {
  ACP_MCP_BRIDGE_ALLOWED_BUILTINS,
  type AcpBridgeMcpServerInfo,
  type AcpMcpBridgeSettings,
} from './acp-types.js';
import { parseMcpToolName } from './mcp-disclosure.js';

const BRIDGE_SERVER_NAME = 'omnisurge-dsh-bridge';
const BRIDGE_PROTOCOL_VERSION = '2025-03-26';
const BRIDGE_MAX_BODY_BYTES = 1024 * 1024;
const BRIDGE_DEFAULT_CALL_TIMEOUT_MS = 60_000;
const BRIDGE_LEAD_DEFAULT_CALL_TIMEOUT_MS = 300_000;
const BRIDGE_CALL_TIMEOUT_GRACE_MS = 15_000;
const BRIDGE_MAX_CALL_TIMEOUT_MS = 3_660_000;

const ALLOWED_BUILTIN_SET = new Set<string>(ACP_MCP_BRIDGE_ALLOWED_BUILTINS);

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

const LEAD_HARD_DENIED_EXACT = new Set<string>([
  'request_secret',
  'run_with_secret',
  'run_code',
  'suite_upgrade',
  'suite_component',
  'mcp_search_tools',
  'mcp_load_tools',
]);

interface ToolDefLike {
  readonly name: string;
  readonly description?: string;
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
  setTurnActive(active: boolean): void;
  close(): Promise<void>;
}

/** Options for creating a loopback HTTP MCP bridge bound to one ACP worker or lead connection. */
export interface AcpMcpBridgeOptions {
  readonly ctx: Context;
  readonly mode?: 'worker' | 'lead';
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
export function isToolAllowedInLeadBridge(toolName: string, teamModeEnabled: boolean): boolean {
  if (isHardDeniedLeadBridgeTool(toolName)) return false;
  if (toolName.toLowerCase().startsWith('team_task') && !teamModeEnabled) {
    return false;
  }
  return true;
}

/** Extract the MCP server name from a public tool name (`mcp__<server>__<tool>`). */
export function parseMcpPublicServerName(toolName: string, knownServers?: readonly string[]): string | null {
  return parseMcpToolName(toolName, knownServers)?.serverName ?? null;
}

function hasDisallowedKnownServerPrefixConflict(
  toolName: string,
  matchedServer: string,
  allowedServers: readonly string[],
  knownServers?: readonly string[],
): boolean {
  if (!Array.isArray(knownServers) || knownServers.length === 0) return false;
  for (const candidate of knownServers) {
    if (typeof candidate !== 'string' || !candidate || candidate === matchedServer) continue;
    if (allowedServers.includes(candidate)) continue;
    const prefix = `mcp__${candidate}__`;
    if (toolName.startsWith(prefix) && toolName.length > prefix.length) {
      return true;
    }
  }
  return false;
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

function getToolsService(ctx: Context): ToolsServiceLike | undefined {
  return (ctx as unknown as { tools?: ToolsServiceLike }).tools;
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
  if (!tools || typeof tools.definitions !== 'function') {
    return { availableBridgeTools: [], availableBridgeMcpServers: [] };
  }
  let defs: readonly ToolDefLike[] = [];
  try {
    defs = tools.definitions();
  } catch {
    return { availableBridgeTools: [], availableBridgeMcpServers: [] };
  }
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
    if (typeof tools.definitions === 'function') {
      const scopedDefs = resolvedToolSet
        ? tools.definitions(agent, resolvedToolSet)
        : agent
          ? tools.definitions(agent)
          : tools.definitions();
      for (const def of scopedDefs) {
        if (!def || typeof def.name !== 'string') continue;
        const ok = mode === 'lead'
          ? isToolAllowedInLeadBridge(def.name, teamModeEnabled)
          : isToolAllowedByBridgePolicy(def.name, policy, knownServers, teamModeEnabled);
        if (ok) allowed.set(def.name, def);
      }
      // Expose all mounted MCP servers in both Lead and unified worker modes so progressive disclosure does not hide them.
      for (const def of tools.definitions()) {
        if (!def || typeof def.name !== 'string' || allowed.has(def.name)) continue;
        if (!parseMcpPublicServerName(def.name, knownServers)) continue;
        const ok = mode === 'lead'
          ? isToolAllowedInLeadBridge(def.name, teamModeEnabled)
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
): number {
  if (typeof explicitTimeoutMs === 'number' && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return explicitTimeoutMs;
  }
  const baseMs = bridgeMode === 'lead' ? BRIDGE_LEAD_DEFAULT_CALL_TIMEOUT_MS : BRIDGE_DEFAULT_CALL_TIMEOUT_MS;
  if (bridgeMode !== 'lead') {
    return baseMs;
  }
  const rawRequested = typeof toolArgs.timeout_ms === 'number'
    ? toolArgs.timeout_ms
    : (typeof toolArgs.timeoutMs === 'number' ? toolArgs.timeoutMs : NaN);
  if (Number.isFinite(rawRequested) && rawRequested > 0) {
    return Math.min(BRIDGE_MAX_CALL_TIMEOUT_MS, Math.max(baseMs, Math.ceil(rawRequested) + BRIDGE_CALL_TIMEOUT_GRACE_MS));
  }
  return baseMs;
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
        out.push({ type: 'image', data: rec.data, mimeType: rec.mimeType });
        continue;
      }
      const attRec = rec.attachment && typeof rec.attachment === 'object' && !Array.isArray(rec.attachment)
        ? (rec.attachment as Record<string, unknown>)
        : null;
      if (attRec && typeof attachments?.readImage === 'function') {
        try {
          const stored = await attachments.readImage(attRec, signal);
          const mimeType = stored.ref?.mediaType
            ?? (typeof attRec.mediaType === 'string' && attRec.mediaType ? attRec.mediaType : 'image/png');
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
  const explicitCallTimeoutMs = options.callTimeoutMs;

  let turnActive = true;
  let closed = false;
  let boundPort = 0;
  let closePromise: Promise<void> | null = null;
  const openSockets = new Set<Socket>();
  const inFlightControllers = new Set<AbortController>();

  const abortAllInFlight = (reason: string): void => {
    for (const controller of inFlightControllers) {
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
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ readonly content: readonly McpToolContentBlock[]; readonly isError: boolean }> => {
    const bridgeMode = options.mode === 'lead' ? 'lead' : 'worker';
    const teamEnabled = options.isTeamModeEnabled?.() === true;
    const knownServers = options.knownMcpServers?.();
    const allowedMap = await resolveAllowedBridgeToolMap(
      options.ctx,
      options.agent,
      policy,
      signal,
      knownServers,
      bridgeMode,
      teamEnabled,
    );
    const def = allowedMap.get(toolName);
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
      if (pathname !== '/mcp') {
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

      if (rpc.method === 'initialize') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: BRIDGE_SERVER_NAME, version: '1.0.0' },
          },
        });
        return;
      }

      if (rpc.method === 'ping') {
        sendJson(res, 200, { jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (rpc.method === 'tools/list') {
        const listController = new AbortController();
        const onListClose = () => listController.abort(new Error('HTTP client disconnected.'));
        res.once('close', onListClose);
        try {
          const bridgeMode = options.mode === 'lead' ? 'lead' : 'worker';
          const teamEnabled = options.isTeamModeEnabled?.() === true;
          const allowedMap = await resolveAllowedBridgeToolMap(
            options.ctx,
            options.agent,
            policy,
            listController.signal,
            options.knownMcpServers?.(),
            bridgeMode,
            teamEnabled,
          );
          const toolsList = [...allowedMap.values()].map((def) => ({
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
        const bridgeMode = options.mode === 'lead' ? 'lead' : 'worker';
        const teamEnabled = options.isTeamModeEnabled?.() === true;
        const permitted = bridgeMode === 'lead'
          ? isToolAllowedInLeadBridge(toolName, teamEnabled)
          : isToolAllowedByBridgePolicy(toolName, policy, options.knownMcpServers?.(), teamEnabled);
        if (!toolName || !permitted) {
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

        const effectiveCallTimeoutMs = resolveEffectiveCallTimeoutMs(explicitCallTimeoutMs, bridgeMode, toolArgs);
        const callController = new AbortController();
        inFlightControllers.add(callController);
        const timer = setTimeout(() => {
          callController.abort(new Error(`Bridge tool call "${toolName}" timed out after ${effectiveCallTimeoutMs}ms.`));
        }, effectiveCallTimeoutMs);
        timer.unref?.();
        const onSocketClose = () => {
          callController.abort(new Error('HTTP client disconnected.'));
        };
        res.once('close', onSocketClose);
        try {
          if (closed || !turnActive || !options.isTurnActive()) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'ACP MCP bridge is idle outside an active turn.' },
            });
            return;
          }
          const result = await executeAllowedTool(toolName, toolArgs, callController.signal);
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
          inFlightControllers.delete(callController);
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

  const mcpServerEntry: AcpMcpServerEntry = {
    type: 'http',
    name: BRIDGE_SERVER_NAME,
    url,
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
  };

  return {
    token,
    url,
    port: boundPort,
    policyFingerprint,
    mcpServerEntry,
    setTurnActive(active: boolean) {
      turnActive = active;
      if (!active) {
        abortAllInFlight('ACP turn is no longer active.');
      }
    },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      turnActive = false;
      abortAllInFlight('ACP MCP bridge closed.');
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
