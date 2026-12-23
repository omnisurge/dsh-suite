/**
 * ADR-127: permanent lightweight Agent tools (`mcp_search_tools` & `mcp_load_tools`) for
 * progressive on-demand MCP tool discovery and per-agent session unlocking.
 */
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { McpLoadToolsResult, McpSearchToolsResult } from './mcp-disclosure-types.js';

export interface McpDisclosureToolOwner {
  searchTools: (
    input: { query?: string; server?: string; limit?: number; includeLoaded?: boolean },
    agent?: unknown,
  ) => McpSearchToolsResult | Promise<McpSearchToolsResult>;
  loadTools: (
    agent: unknown,
    input: { servers?: readonly string[]; tools?: readonly string[] },
  ) => McpLoadToolsResult | Promise<McpLoadToolsResult>;
}

const SEARCH_ALLOWED_KEYS = new Set(['query', 'server', 'limit', 'includeLoaded']);
const LOAD_ALLOWED_KEYS = new Set(['servers', 'tools']);

function checkAllowedKeys(raw: Record<string, unknown>, allowed: ReadonlySet<string>, toolName: string): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new Error(`${toolName} does not accept unexpected argument "${key}"`);
    }
  }
}

function validateNonEmptyStringList(value: unknown, fieldName: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`mcp_load_tools "${fieldName}" must be an array of non-empty strings`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(`mcp_load_tools "${fieldName}" entries must be non-empty strings`);
    }
    out.push(item.trim());
  }
  return out;
}

/**
 * Register the two permanent lightweight disclosure tools (`mcp_search_tools` and `mcp_load_tools`)
 * on `ctx.tools` and return a combined disposer.
 */
export function registerMcpDisclosureTools(ctx: Context, owner: McpDisclosureToolOwner): () => void {
  const stopSearch = ctx.tools.register(
    defineTool({
      name: 'mcp_search_tools',
      description:
        'Search on-demand MCP tools by keyword/server; returns matching tool/server names, summaries, and load status without schemas. Read-only, concurrency-safe.',
      parameters: {
        query: {
          type: 'string',
          description: 'Case-insensitive keyword in name, server, description, or purpose.',
        },
        server: {
          type: 'string',
          description: 'Exact MCP server name.',
        },
        limit: {
          type: 'integer',
          description: 'Max matches (1..50, default 20).',
        },
        includeLoaded: {
          type: 'boolean',
          description: 'Also include already-loaded tools (default false).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            active: { type: 'boolean', required: true },
            totalHiddenTools: { type: 'integer', required: true },
            truncated: { type: 'boolean', required: true },
            matches: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  name: { type: 'string', required: true },
                  server: { type: 'string', required: true },
                  description: { type: 'string', required: true },
                  loaded: { type: 'boolean', required: true },
                },
              },
            },
            message: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 10_000,
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const raw = args as Record<string, unknown>;
        checkAllowedKeys(raw, SEARCH_ALLOWED_KEYS, 'mcp_search_tools');
        if (
          raw.limit !== undefined &&
          (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > 50)
        ) {
          throw new Error('mcp_search_tools limit must be an integer between 1 and 50');
        }
        const result = await owner.searchTools(
          {
            ...(typeof raw.query === 'string' ? { query: raw.query } : {}),
            ...(typeof raw.server === 'string' ? { server: raw.server } : {}),
            ...(typeof raw.limit === 'number' ? { limit: raw.limit } : {}),
            ...(typeof raw.includeLoaded === 'boolean' ? { includeLoaded: raw.includeLoaded } : {}),
          },
          exec.agent,
        );
        return JSON.parse(JSON.stringify(result));
      },
    }),
  );

  const stopLoad = ctx.tools.register(
    defineTool({
      name: 'mcp_load_tools',
      description:
        'Load hidden MCP tools for this session. Batch only known, needed names in "tools" for the next step; use "servers" only for whole servers.',
      parameters: {
        servers: {
          type: 'array',
          items: { type: 'string' },
          description: 'MCP server names to load all tools for.',
        },
        tools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Public MCP tool names ("mcp__<server>__<tool>") to load.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            active: { type: 'boolean', required: true },
            loadedTools: { type: 'array', required: true, items: { type: 'string' } },
            alreadyLoaded: { type: 'array', required: true, items: { type: 'string' } },
            loadedServers: { type: 'array', required: true, items: { type: 'string' } },
            unknownServers: { type: 'array', required: true, items: { type: 'string' } },
            unknownTools: { type: 'array', required: true, items: { type: 'string' } },
            remainingHiddenTools: { type: 'integer', required: true },
            message: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 10_000,
      isConcurrencySafe: () => false,
      execute: async (args, exec) => {
        const raw = args as Record<string, unknown>;
        checkAllowedKeys(raw, LOAD_ALLOWED_KEYS, 'mcp_load_tools');
        const servers = validateNonEmptyStringList(raw.servers, 'servers');
        const tools = validateNonEmptyStringList(raw.tools, 'tools');
        if ((servers === undefined || servers.length === 0) && (tools === undefined || tools.length === 0)) {
          throw new Error('mcp_load_tools requires at least one non-empty entry in servers or tools');
        }
        const result = await owner.loadTools(exec.agent, {
          ...(servers !== undefined ? { servers } : {}),
          ...(tools !== undefined ? { tools } : {}),
        });
        return JSON.parse(JSON.stringify(result));
      },
    }),
  );

  return () => {
    if (typeof stopSearch === 'function') stopSearch();
    if (typeof stopLoad === 'function') stopLoad();
  };
}
