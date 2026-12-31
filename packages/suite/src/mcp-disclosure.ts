/**
 * ADR-127: MCP progressive tool disclosure controller, tool-name parser, L0 summary renderer, and
 * monotonic per-agent restriction manager.
 *
 * Official contract (dsh-mcp-client / dsh-tools / dsh-agent-loop):
 * - Public MCP tool names use `mcp__<serverName>__<rawName>` normalized to `[A-Za-z0-9_-]` (<= 64 chars)
 *   with `_<12-hex-sha256>` appended when normalized or truncated; `serverName` matches `/^[A-Za-z0-9_-]{1,32}$/`.
 * - `agent.ctx.tools.restrict({ deny })` appends intersective filters and returns a synchronous disposer.
 *   Never pass `deny: []` or tool names outside current global `restrictableNames` (throws).
 *   To relax restrictions after unlocking tools, replace by disposing the prior disposer and calling
 *   `restrict({ deny })` only when `deny.length > 0`.
 * - Per-agent unlock sets are monotonic (addition-only) so sessions never experience `tool-removal` KV cache rebases.
 */
import type { Context } from '@deepseek-ai/cordis';
import limits from './limits.json' with { type: 'json' };
import type { DisclosureStore } from './mcp-disclosure-store.js';
import type { McpPurposeRow } from './mcp-purpose.js';
import type {
  McpDisclosureMode,
  McpDisclosureSnapshot,
  McpDisclosureSummary,
  McpDisclosureUnreadable,
  McpLoadToolsResult,
  McpParsedToolName,
  McpSearchToolEntry,
  McpSearchToolsResult,
  McpServerDisclosurePolicy,
} from './mcp-disclosure-types.js';

export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export const MCP_PUBLIC_NAME_MAX_LENGTH = 64;
export const MCP_PUBLIC_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const DISCLOSURE_SECTION_NAME = 'omnisurge:mcp-disclosure';
export const DISCLOSURE_SECTION_ORDER = 3120;
export const MCP_DISCLOSURE_MAX_PROMPT_BYTES = limits.maxMcpDisclosurePromptBytes;
export const MCP_DISCLOSURE_HEADER_LINE = '# 按需加载的 MCP 服务器';
export const MCP_DISCLOSURE_INTRO_LINE =
  '以下 MCP 服务器当前处于按需披露状态，完整工具定义尚未载入以节省上下文：';
export const MCP_DISCLOSURE_FOOTER_LINE =
  '需要调用上述能力时，先使用 `mcp_search_tools` 按关键词或服务器检索工具名称与简述，再调用 `mcp_load_tools` 将目标服务器或工具加载到当前会话。';

const DISCLOSURE_SERVER_LINE_PATTERN = /^- ([A-Za-z0-9_-]{1,32})（([1-9]\d*) 个工具）(?:：([^\n]+))?$/u;
const DISCLOSURE_OMITTED_LINE_PATTERN =
  /^\.\.\. \(\+([1-9]\d*) more on-demand MCP servers omitted; use mcp_search_tools to browse all\)$/u;

export function isDisclosureServerLine(line: string): boolean {
  const match = DISCLOSURE_SERVER_LINE_PATTERN.exec(line);
  if (!match) return false;
  const count = Number(match[2]);
  if (!Number.isSafeInteger(count) || count < 1 || count > 0xffff_ffff) {
    return false;
  }
  const purpose = match[3];
  if (purpose !== undefined) {
    if (purpose.length > MAX_PURPOSE_CHARS || foldSingleLine(purpose, MAX_PURPOSE_CHARS) !== purpose) {
      return false;
    }
  }
  return true;
}

export function isDisclosureOmittedLine(line: string): boolean {
  const match = DISCLOSURE_OMITTED_LINE_PATTERN.exec(line);
  if (!match) return false;
  const count = Number(match[1]);
  return Number.isSafeInteger(count) && count >= 1 && count <= 0xffff_ffff;
}

const RESERVED_RUN_CODE = 'run_code';
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 50;
const MAX_DESCRIPTION_CHARS = 160;
const MAX_PURPOSE_CHARS = 200;

export interface DisclosureToolEntry {
  name: string;
  description?: string;
}

export interface ParsedDisclosureTool extends McpParsedToolName {
  description: string;
}

export interface DisclosureServerBucket {
  serverName: string;
  policy: McpServerDisclosurePolicy;
  hidden: boolean;
  tools: ParsedDisclosureTool[];
}

export interface DisclosureEvaluation {
  mode: McpDisclosureMode;
  threshold: number;
  servers: Record<string, McpServerDisclosurePolicy>;
  allTools: ParsedDisclosureTool[];
  byServer: Map<string, DisclosureServerBucket>;
  hiddenToolNames: Set<string>;
  summary: McpDisclosureSummary;
  unreadable?: McpDisclosureUnreadable;
}

export interface DisclosureAgentToolsLike {
  restrict?: (filter: { allow?: readonly string[]; deny?: readonly string[] }) => () => void;
  getAll?: () => readonly DisclosureToolEntry[];
}

export interface DisclosureAgentLike {
  id?: string;
  ctx?: {
    get?: (name: string) => unknown;
    tools?: DisclosureAgentToolsLike;
  };
}

export interface McpDisclosureControllerDeps {
  store: DisclosureStore;
  globalTools?: () => readonly DisclosureToolEntry[];
  tools?: DisclosureAgentToolsLike;
  serverRows?: () => readonly McpPurposeRow[];
  purposesByServer?: (rows: readonly McpPurposeRow[]) => Readonly<Record<string, string>>;
  warn?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface McpDisclosureAgentSyncResult {
  restricted: boolean;
  deny: string[];
}

export interface McpDisclosureController {
  attach(ctx: Context): () => void;
  evaluation(): DisclosureEvaluation;
  snapshot(): McpDisclosureSnapshot;
  readSnapshot(): Promise<McpDisclosureSnapshot>;
  sectionText(): string;
  syncAgent(agent: DisclosureAgentLike): McpDisclosureAgentSyncResult;
  syncAllAgents(): void;
  markAgentStepTools(agent: DisclosureAgentLike): void;
  unlockServers(agent: DisclosureAgentLike | undefined, serverNames: readonly string[]): McpLoadToolsResult;
  unlockTools(agent: DisclosureAgentLike | undefined, toolNames: readonly string[]): McpLoadToolsResult;
  loadTools(
    agent: DisclosureAgentLike | undefined,
    input: { servers?: readonly string[]; tools?: readonly string[] },
  ): McpLoadToolsResult;
  searchTools(
    input: { query?: string; server?: string; limit?: number; includeLoaded?: boolean },
    agent?: DisclosureAgentLike,
  ): McpSearchToolsResult;
  releaseAgent(agent: DisclosureAgentLike): void;
  dispose(): void;
}

interface AgentDisclosureState {
  unlockedServers: Set<string>;
  unlockedTools: Set<string>;
  exposedTools: Set<string>;
  lastAppliedDeny: string[];
  disposeRestriction: (() => void) | null;
  syncing: boolean;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function foldSingleLine(text: string | undefined, maxChars: number): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  const folded = text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replace(/ {2,}/gu, ' ').trim();
  if (folded.length <= maxChars) return folded;
  return folded.slice(0, Math.max(0, maxChars - 3)) + '...';
}

function normalizeKnownServers(knownServers?: readonly string[]): string[] {
  if (!Array.isArray(knownServers) || knownServers.length === 0) return [];
  const unique = new Set<string>();
  for (const name of knownServers) {
    if (typeof name === 'string' && MCP_SERVER_NAME_PATTERN.test(name)) {
      unique.add(name);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length || compareCodeUnit(a, b));
}

/**
 * Parse a global tool name under the official `dsh-mcp-client` public naming contract.
 *
 * When `knownServers` is provided, matches the longest `mcp__<serverName>__` prefix first so
 * valid server names containing `__` (e.g. `team__alpha`) never collapse or collide with raw
 * tool names containing `__`.
 */
export function parseMcpToolName(toolName: string, knownServers?: readonly string[]): McpParsedToolName | null {
  if (typeof toolName !== 'string' || toolName.length === 0 || toolName.length > MCP_PUBLIC_NAME_MAX_LENGTH) {
    return null;
  }
  if (!toolName.startsWith('mcp__') || !MCP_PUBLIC_NAME_PATTERN.test(toolName)) {
    return null;
  }

  const candidates = normalizeKnownServers(knownServers);
  for (const serverName of candidates) {
    const prefix = `mcp__${serverName}__`;
    if (toolName.startsWith(prefix) && toolName.length > prefix.length) {
      const toolPart = toolName.slice(prefix.length);
      return {
        publicName: toolName,
        serverName,
        toolName: toolPart,
        hasHashSuffix: /_[0-9a-f]{12}$/.test(toolPart),
      };
    }
  }

  const rest = toolName.slice(5);
  const sep = rest.indexOf('__');
  if (sep <= 0) return null;
  const serverName = rest.slice(0, sep);
  if (!MCP_SERVER_NAME_PATTERN.test(serverName)) return null;
  const toolPart = rest.slice(sep + 2);
  if (toolPart.length === 0) return null;
  return {
    publicName: toolName,
    serverName,
    toolName: toolPart,
    hasHashSuffix: /_[0-9a-f]{12}$/.test(toolPart),
  };
}

export function evaluateDisclosurePolicy(input: {
  mode: McpDisclosureMode;
  threshold: number;
  servers: Readonly<Record<string, McpServerDisclosurePolicy>>;
  tools: readonly DisclosureToolEntry[];
  knownServers?: readonly string[];
  unreadable?: McpDisclosureUnreadable;
}): DisclosureEvaluation {
  const known = [...(input.knownServers ?? []), ...Object.keys(input.servers)];
  const parsedMap = new Map<string, ParsedDisclosureTool>();
  for (const entry of input.tools) {
    if (!entry || typeof entry.name !== 'string' || entry.name === RESERVED_RUN_CODE) continue;
    const parsed = parseMcpToolName(entry.name, known);
    if (parsed === null) continue;
    if (!parsedMap.has(parsed.publicName)) {
      parsedMap.set(parsed.publicName, {
        ...parsed,
        description: foldSingleLine(entry.description, MAX_DESCRIPTION_CHARS),
      });
    }
  }

  const allTools = [...parsedMap.values()].sort((a, b) => compareCodeUnit(a.publicName, b.publicName));
  const totalTools = allTools.length;
  const failSafeVisible = input.unreadable !== undefined || input.mode === 'off';
  const autoHideDefault =
    !failSafeVisible && (input.mode === 'always' || (input.mode === 'auto' && totalTools > input.threshold));

  const grouped = new Map<string, ParsedDisclosureTool[]>();
  for (const tool of allTools) {
    const list = grouped.get(tool.serverName) ?? [];
    list.push(tool);
    grouped.set(tool.serverName, list);
  }

  const byServer = new Map<string, DisclosureServerBucket>();
  const hiddenToolNames = new Set<string>();
  const hiddenServers: string[] = [];

  for (const serverName of [...grouped.keys()].sort(compareCodeUnit)) {
    const tools = grouped.get(serverName) ?? [];
    const policy = input.servers[serverName] ?? 'default';
    let hidden = false;
    if (!failSafeVisible) {
      if (policy === 'on-demand') hidden = true;
      else if (policy === 'always-visible') hidden = false;
      else hidden = autoHideDefault;
    }
    byServer.set(serverName, { serverName, policy, hidden, tools });
    if (hidden && tools.length > 0) {
      hiddenServers.push(serverName);
      for (const tool of tools) hiddenToolNames.add(tool.publicName);
    }
  }

  const hiddenCount = hiddenToolNames.size;
  return {
    mode: input.mode,
    threshold: input.threshold,
    servers: { ...input.servers },
    allTools,
    byServer,
    hiddenToolNames,
    summary: {
      active: hiddenCount > 0,
      totalTools,
      visibleTools: totalTools - hiddenCount,
      hiddenTools: hiddenCount,
      hiddenServers,
    },
    ...(input.unreadable !== undefined ? { unreadable: input.unreadable } : {}),
  };
}

/**
 * Render the L0 system prompt summary section for currently hidden on-demand MCP servers.
 * Never reads disk, never throws, and carries no secrets, endpoints, or parameter schemas.
 */
export function renderDisclosureSection(input: {
  evaluation: DisclosureEvaluation;
  purposesByServer?: Readonly<Record<string, string>>;
}): string {
  const { evaluation, purposesByServer } = input;
  if (evaluation.unreadable !== undefined || !evaluation.summary.active) return '';
  const headerLines: string[] = [
    MCP_DISCLOSURE_HEADER_LINE,
    MCP_DISCLOSURE_INTRO_LINE,
  ];
  const serverLines: string[] = [];
  for (const serverName of evaluation.summary.hiddenServers) {
    const bucket = evaluation.byServer.get(serverName);
    const count = bucket?.tools.length ?? 0;
    if (count <= 0) continue;
    const rawPurpose = purposesByServer?.[serverName];
    const purpose = foldSingleLine(rawPurpose, MAX_PURPOSE_CHARS);
    const line =
      purpose.length > 0
        ? `- ${serverName}（${count} 个工具）：${purpose}`
        : `- ${serverName}（${count} 个工具）`;
    serverLines.push(line);
  }
  const lineBytes = serverLines.map((line) => Buffer.byteLength(line, 'utf8'));
  let allServerBytes = 0;
  for (const b of lineBytes) allServerBytes += 1 + b;
  const headerBytes =
    Buffer.byteLength(MCP_DISCLOSURE_HEADER_LINE, 'utf8') +
    1 +
    Buffer.byteLength(MCP_DISCLOSURE_INTRO_LINE, 'utf8');
  const footerBytes = Buffer.byteLength(MCP_DISCLOSURE_FOOTER_LINE, 'utf8');
  if (headerBytes + allServerBytes + 1 + footerBytes <= MCP_DISCLOSURE_MAX_PROMPT_BYTES) {
    return [...headerLines, ...serverLines, MCP_DISCLOSURE_FOOTER_LINE].join('\n');
  }
  let bestKeep = -1;
  let keptServerBytes = 0;
  for (let keep = 0; keep < serverLines.length; keep += 1) {
    const omitted = serverLines.length - keep;
    const omittedBytes = Buffer.byteLength(
      `... (+${omitted} more on-demand MCP servers omitted; use mcp_search_tools to browse all)`,
      'utf8',
    );
    if (headerBytes + keptServerBytes + 1 + omittedBytes + 1 + footerBytes <= MCP_DISCLOSURE_MAX_PROMPT_BYTES) {
      bestKeep = keep;
    } else {
      break;
    }
    keptServerBytes += 1 + lineBytes[keep];
  }
  if (bestKeep >= 0) {
    const omitted = serverLines.length - bestKeep;
    const omittedLine = `... (+${omitted} more on-demand MCP servers omitted; use mcp_search_tools to browse all)`;
    return [...headerLines, ...serverLines.slice(0, bestKeep), omittedLine, MCP_DISCLOSURE_FOOTER_LINE].join('\n');
  }
  return [...headerLines, MCP_DISCLOSURE_FOOTER_LINE].join('\n');
}

function sameSortedList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function dedupeStrings(values: readonly string[] | undefined): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function createMcpDisclosureController(deps: McpDisclosureControllerDeps): McpDisclosureController {
  const agentStates = new WeakMap<object, AgentDisclosureState>();
  const liveAgents = new Set<DisclosureAgentLike>();
  let disposed = false;

  const readGlobalTools = (): readonly DisclosureToolEntry[] => {
    try {
      if (typeof deps.globalTools === 'function') return deps.globalTools() ?? [];
      if (typeof deps.tools?.getAll === 'function') return deps.tools.getAll() ?? [];
      return [];
    } catch {
      return [];
    }
  };

  const readServerRows = (): readonly McpPurposeRow[] => {
    try {
      return deps.serverRows?.() ?? [];
    } catch {
      deps.warn?.('SUITE_MCP_TOOL_DIRECTORY_UNAVAILABLE');
      return [];
    }
  };

  const readPurposesByServer = (rows: readonly McpPurposeRow[]): Readonly<Record<string, string>> | undefined => {
    try {
      return deps.purposesByServer?.(rows);
    } catch {
      return undefined;
    }
  };

  const evaluation = (rows = readServerRows()): DisclosureEvaluation => {
    const state = deps.store.snapshot();
    return evaluateDisclosurePolicy({
      mode: state.mode,
      threshold: state.threshold,
      servers: state.servers,
      tools: readGlobalTools(),
      knownServers: rows.map(row => row.serverName),
      ...(state.unreadable !== undefined ? { unreadable: state.unreadable } : {}),
    });
  };

  const getOrCreateAgentState = (agent: DisclosureAgentLike): AgentDisclosureState => {
    let state = agentStates.get(agent);
    if (state === undefined) {
      state = {
        unlockedServers: new Set(),
        unlockedTools: new Set(),
        exposedTools: new Set(),
        lastAppliedDeny: [],
        disposeRestriction: null,
        syncing: false,
      };
      agentStates.set(agent, state);
    }
    liveAgents.add(agent);
    return state;
  };

  const isToolUnlockedForAgent = (
    state: AgentDisclosureState | undefined,
    tool: ParsedDisclosureTool,
  ): boolean => {
    if (state === undefined) return false;
    return (
      state.unlockedServers.has(tool.serverName) ||
      state.unlockedTools.has(tool.publicName) ||
      state.exposedTools.has(tool.publicName)
    );
  };

  const applyRestrictionFor = (
    agent: DisclosureAgentLike,
    state: AgentDisclosureState,
    evalResult: DisclosureEvaluation,
  ): McpDisclosureAgentSyncResult & { readonly applied: boolean } => {
    const nextDeny = evalResult.allTools
      .filter((tool) => evalResult.hiddenToolNames.has(tool.publicName) && !isToolUnlockedForAgent(state, tool))
      .map((tool) => tool.publicName)
      .sort(compareCodeUnit);

    if (sameSortedList(state.lastAppliedDeny, nextDeny)) {
      return { restricted: state.lastAppliedDeny.length > 0, deny: [...state.lastAppliedDeny], applied: true };
    }

    if (nextDeny.length === 0) {
      state.syncing = true;
      try {
        const prev = state.disposeRestriction;
        state.disposeRestriction = null;
        state.lastAppliedDeny = [];
        prev?.();
      } finally {
        state.syncing = false;
      }
      return { restricted: false, deny: [], applied: true };
    }

    const agentCtx = agent.ctx;
    let agentTools: DisclosureAgentToolsLike | undefined;
    if (typeof agentCtx?.get === 'function') {
      agentTools = agentCtx.get('tools') as DisclosureAgentToolsLike | undefined;
    } else if (agentCtx) {
      try {
        agentTools = agentCtx.tools;
      } catch {
        agentTools = undefined;
      }
    }
    const restrictFn = agentTools?.restrict;
    if (typeof restrictFn !== 'function') {
      return { restricted: false, deny: nextDeny, applied: false };
    }

    state.syncing = true;
    const prev = state.disposeRestriction;
    try {
      // ADR-127 D4.3: install the stricter/next restriction before disposing `prev` so `tools/change`
      // observers never observe a transient window exposing hidden tools and failures keep `prev` active.
      const nextDisposer = restrictFn.call(agentTools, { deny: nextDeny });
      state.disposeRestriction = typeof nextDisposer === 'function' ? nextDisposer : null;
      state.lastAppliedDeny = nextDeny;
      prev?.();
      return { restricted: true, deny: [...nextDeny], applied: true };
    } catch (error) {
      deps.warn?.('MCP_DISCLOSURE_RESTRICT_FAILED', {
        agentId: agent.id ?? null,
        message: error instanceof Error ? error.message : String(error),
      });
      return {
        restricted: state.disposeRestriction !== null && state.lastAppliedDeny.length > 0,
        deny: [...state.lastAppliedDeny],
        applied: false,
      };
    } finally {
      state.syncing = false;
    }
  };

  const syncAgent = (agent: DisclosureAgentLike): McpDisclosureAgentSyncResult => {
    if (disposed || !agent || typeof agent !== 'object') {
      return { restricted: false, deny: [] };
    }
    const state = getOrCreateAgentState(agent);
    if (state.syncing) {
      return { restricted: state.lastAppliedDeny.length > 0, deny: [...state.lastAppliedDeny] };
    }
    const res = applyRestrictionFor(agent, state, evaluation());
    return { restricted: res.restricted, deny: res.deny };
  };

  const syncAllAgents = (): void => {
    if (disposed) return;
    // Installing a restriction can emit tools/change while the only agent is already syncing.
    let evalResult: DisclosureEvaluation | undefined;
    for (const agent of [...liveAgents]) {
      const state = agentStates.get(agent);
      if (state === undefined || state.syncing) continue;
      evalResult ??= evaluation();
      applyRestrictionFor(agent, state, evalResult);
    }
  };

  const markAgentStepTools = (agent: DisclosureAgentLike): void => {
    if (disposed || !agent || typeof agent !== 'object') return;
    const state = getOrCreateAgentState(agent);
    if (state.syncing) return;
    const evalResult = evaluation();
    if (evalResult.unreadable !== undefined) return;
    const res = applyRestrictionFor(agent, state, evalResult);
    if (!res.applied) return;
    const deniedSet = new Set(state.lastAppliedDeny);
    for (const tool of evalResult.allTools) {
      if (!deniedSet.has(tool.publicName)) {
        state.exposedTools.add(tool.publicName);
      }
    }
  };

  const releaseAgent = (agent: DisclosureAgentLike): void => {
    if (!agent || typeof agent !== 'object') return;
    liveAgents.delete(agent);
    const state = agentStates.get(agent);
    if (state === undefined) return;
    agentStates.delete(agent);
    const prev = state.disposeRestriction;
    state.disposeRestriction = null;
    state.lastAppliedDeny = [];
    try {
      prev?.();
    } catch {
      /* agent disposal may already have unwound its scope */
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const agent of [...liveAgents]) {
      releaseAgent(agent);
    }
    liveAgents.clear();
  };

  const loadTools = (
    agent: DisclosureAgentLike | undefined,
    input: { servers?: readonly string[]; tools?: readonly string[] },
  ): McpLoadToolsResult => {
    const requestedServers = dedupeStrings(input.servers);
    const requestedTools = dedupeStrings(input.tools);
    const evalResult = evaluation();

    const state = agent && typeof agent === 'object' ? getOrCreateAgentState(agent) : undefined;
    const toolByName = new Map(evalResult.allTools.map((tool) => [tool.publicName, tool] as const));

    const previouslyDenied = new Set(
      evalResult.allTools
        .filter((tool) => evalResult.hiddenToolNames.has(tool.publicName) && !isToolUnlockedForAgent(state, tool))
        .map((tool) => tool.publicName),
    );
    const agentActiveBefore = previouslyDenied.size > 0;

    const loadedServers: string[] = [];
    const unknownServers: string[] = [];
    const unknownTools: string[] = [];
    const matchedToolNames = new Set<string>();
    const candidateServers = new Set<string>();

    for (const serverName of requestedServers) {
      const bucket = evalResult.byServer.get(serverName);
      if (bucket === undefined || bucket.tools.length === 0) {
        unknownServers.push(serverName);
        continue;
      }
      candidateServers.add(serverName);
      for (const tool of bucket.tools) {
        matchedToolNames.add(tool.publicName);
      }
    }

    for (const toolName of requestedTools) {
      const tool = toolByName.get(toolName);
      if (tool === undefined) {
        unknownTools.push(toolName);
        continue;
      }
      matchedToolNames.add(tool.publicName);
    }

    if (!agent || !state) {
      const parts: string[] = [];
      if (agentActiveBefore) {
        parts.push('Session context is unavailable; no MCP tools were loaded.');
      } else {
        parts.push('All MCP tools are already available in this session; no on-demand loading was required.');
      }
      if (unknownServers.length > 0) {
        parts.push(`Rejected unknown server(s): ${unknownServers.join(', ')}.`);
      }
      if (unknownTools.length > 0) {
        parts.push(`Rejected unknown tool(s): ${unknownTools.join(', ')}.`);
      }
      return {
        active: agentActiveBefore,
        loadedTools: [],
        alreadyLoaded: [],
        loadedServers: [],
        unknownServers,
        unknownTools,
        remainingHiddenTools: previouslyDenied.size,
        message: parts.join(' '),
      };
    }

    const prevUnlockedServers = new Set(state.unlockedServers);
    const prevUnlockedTools = new Set(state.unlockedTools);
    for (const serverName of candidateServers) {
      state.unlockedServers.add(serverName);
    }
    for (const toolName of matchedToolNames) {
      state.unlockedTools.add(toolName);
    }

    const applyResult = applyRestrictionFor(agent, state, evalResult);
    if (!applyResult.applied) {
      state.unlockedServers.clear();
      for (const s of prevUnlockedServers) state.unlockedServers.add(s);
      state.unlockedTools.clear();
      for (const t of prevUnlockedTools) state.unlockedTools.add(t);
    }

    const activeDenySet = new Set(state.lastAppliedDeny);
    if (applyResult.applied) {
      for (const serverName of candidateServers) {
        const bucket = evalResult.byServer.get(serverName);
        if (bucket && bucket.tools.some((tool) => previouslyDenied.has(tool.publicName) && !activeDenySet.has(tool.publicName))) {
          loadedServers.push(serverName);
        }
      }
    }

    const loadedTools: string[] = [];
    const alreadyLoaded: string[] = [];
    for (const toolName of [...matchedToolNames].sort(compareCodeUnit)) {
      if (previouslyDenied.has(toolName)) {
        if (applyResult.applied && !activeDenySet.has(toolName)) {
          loadedTools.push(toolName);
        }
      } else {
        alreadyLoaded.push(toolName);
      }
    }

    const remainingHiddenTools = evalResult.allTools.filter(
      (tool) => evalResult.hiddenToolNames.has(tool.publicName) && (!isToolUnlockedForAgent(state, tool) || activeDenySet.has(tool.publicName)),
    ).length;

    const parts: string[] = [];
    if (!applyResult.applied && agentActiveBefore) {
      parts.push('Failed to apply MCP tool visibility update; existing tool restrictions remain active.');
    } else if (!agentActiveBefore) {
      parts.push('All MCP tools are already available in this session; no on-demand loading was required.');
    } else if (loadedTools.length > 0) {
      parts.push(`Loaded ${loadedTools.length} MCP tool(s) into this session: ${loadedTools.join(', ')}.`);
    } else if (alreadyLoaded.length > 0) {
      parts.push(`Requested MCP tool(s) were already loaded in this session: ${alreadyLoaded.join(', ')}.`);
    } else {
      parts.push('No matching MCP tools were loaded.');
    }
    if (unknownServers.length > 0) {
      parts.push(`Rejected unknown server(s): ${unknownServers.join(', ')}.`);
    }
    if (unknownTools.length > 0) {
      parts.push(`Rejected unknown tool(s): ${unknownTools.join(', ')}.`);
    }

    return {
      active: remainingHiddenTools > 0,
      loadedTools,
      alreadyLoaded,
      loadedServers,
      unknownServers,
      unknownTools,
      remainingHiddenTools,
      message: parts.join(' '),
    };
  };

  const searchTools = (
    input: { query?: string; server?: string; limit?: number; includeLoaded?: boolean },
    agent?: DisclosureAgentLike,
  ): McpSearchToolsResult => {
    const rows = readServerRows();
    const evalResult = evaluation(rows);
    const state = agent && typeof agent === 'object' ? agentStates.get(agent) : undefined;

    const isHiddenForAgent = (tool: ParsedDisclosureTool): boolean =>
      evalResult.hiddenToolNames.has(tool.publicName) && !isToolUnlockedForAgent(state, tool);

    const hiddenForAgent = evalResult.allTools.filter(isHiddenForAgent);
    const totalHiddenTools = hiddenForAgent.length;
    const active = totalHiddenTools > 0;
    const includeLoaded = input.includeLoaded === true;
    const limit =
      typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit >= 1
        ? Math.min(input.limit, MAX_SEARCH_LIMIT)
        : DEFAULT_SEARCH_LIMIT;
    const serverFilter = typeof input.server === 'string' && input.server.trim().length > 0 ? input.server.trim() : null;
    const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';

    if (!active && !includeLoaded) {
      return {
        active: false,
        totalHiddenTools: 0,
        matches: [],
        truncated: false,
        message: 'All MCP tools are already available in this session; no on-demand loading is needed.',
      };
    }

    const candidates = includeLoaded ? evalResult.allTools : hiddenForAgent;
    const purposes = readPurposesByServer(rows);
    const filtered: McpSearchToolEntry[] = [];
    for (const tool of candidates) {
      if (serverFilter !== null && tool.serverName !== serverFilter) continue;
      const serverPurpose = foldSingleLine(purposes?.[tool.serverName], MAX_PURPOSE_CHARS);
      if (query.length > 0) {
        const haystack = [tool.publicName, tool.toolName, tool.serverName, tool.description, serverPurpose]
          .join('\n')
          .toLowerCase();
        if (!haystack.includes(query)) continue;
      }
      filtered.push({
        name: tool.publicName,
        server: tool.serverName,
        description: tool.description,
        loaded: !isHiddenForAgent(tool),
      });
    }

    const truncated = filtered.length > limit;
    const matches = filtered.slice(0, limit);
    const message =
      !active
        ? 'All MCP tools are already available in this session; showing matching loaded tools.'
        : matches.length === 0
          ? 'No hidden MCP tools matched the search criteria.'
          : undefined;

    return {
      active,
      totalHiddenTools,
      matches,
      truncated,
      ...(message !== undefined ? { message } : {}),
    };
  };

  return {
    attach(ctx: Context) {
      const eventHost = ctx as unknown as {
        on(name: string, listener: (...args: unknown[]) => unknown): () => void;
        get?(name: string): unknown;
        effect(callback: () => () => void, label?: string): () => void;
      };
      return eventHost.effect(() => {
        const stopStore = deps.store.onChange(() => syncAllAgents());
        const stopTools = eventHost.on('tools/change', () => syncAllAgents());
        const stopCreated = eventHost.on('agent/created', async (payload: unknown) => {
          await deps.store.load();
          const agent = (payload as { agent?: DisclosureAgentLike } | undefined)?.agent;
          if (agent) syncAgent(agent);
        });
        const stopPreStep = eventHost.on('agent/pre-step', async (payload: unknown, next: unknown) => {
          await deps.store.load().catch(() => undefined);
          const agent = (payload as { agent?: DisclosureAgentLike } | undefined)?.agent;
          if (agent) markAgentStepTools(agent);
          return typeof next === 'function' ? (next as () => unknown)() : undefined;
        });
        const stopDisposed = eventHost.on('agent/disposed', (payload: unknown) => {
          const agent = (payload as { agent?: DisclosureAgentLike } | undefined)?.agent;
          if (agent) releaseAgent(agent);
        });

        void deps.store
          .load()
          .then(() => {
            if (disposed) return;
            const agentsSvc = eventHost.get?.('agents') as { list?: () => DisclosureAgentLike[] } | undefined;
            if (typeof agentsSvc?.list === 'function') {
              for (const agent of agentsSvc.list()) {
                syncAgent(agent);
              }
            }
          })
          .catch(() => undefined);

        return () => {
          stopStore();
          stopTools();
          stopCreated();
          stopPreStep();
          stopDisposed();
          dispose();
        };
      }, 'omnisurge:mcp-disclosure-controller');
    },
    evaluation,
    snapshot() {
      return deps.store.view(evaluation().summary);
    },
    async readSnapshot() {
      await deps.store.load();
      return deps.store.view(evaluation().summary);
    },
    sectionText() {
      try {
        const rows = readServerRows();
        return renderDisclosureSection({
          evaluation: evaluation(rows),
          purposesByServer: readPurposesByServer(rows),
        });
      } catch {
        return '';
      }
    },
    syncAgent,
    syncAllAgents,
    markAgentStepTools,
    unlockServers(agent, serverNames) {
      return loadTools(agent, { servers: serverNames });
    },
    unlockTools(agent, toolNames) {
      return loadTools(agent, { tools: toolNames });
    },
    loadTools,
    searchTools,
    releaseAgent,
    dispose,
  };
}
