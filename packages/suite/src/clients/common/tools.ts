/** Statically bundled into each MCP entry. All live state belongs to a server instance. */
import { publicToolName } from "./names.js";

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

interface ToolAdapter<Client> {
  label: string;
  list(client: Client, cursor: string | undefined): Promise<{ tools: ListedTool[]; nextCursor?: string }>;
  parameters(tool: ListedTool): unknown;
  call(client: Client, name: string, args: Record<string, unknown>, options: { signal?: AbortSignal; timeout: number }): Promise<unknown>;
}

export interface ToolsLike {
  register(definition: {
    name: string;
    description: string;
    parameters: unknown;
    output: unknown;
    execute: (args: unknown, exec: { signal?: AbortSignal }) => Promise<unknown>;
  }): () => void;
}

export interface SyncOpts {
  readonly serverName: string;
  readonly toolCallTimeoutMs: number;
  readonly registrationFailure: "throw" | "contain";
}

/** Run list_changed re-syncs one at a time so a failed pass cannot race a working set. */
export function createSerializedResync(run: () => Promise<void>): { schedule(): Promise<void> } {
  let tail: Promise<void> = Promise.resolve();
  return {
    schedule() {
      const next = tail.then(run, run);
      tail = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}

function extractText(mcpContent: unknown, toolName: string): string {
  if (!Array.isArray(mcpContent)) return `(${toolName} returned no text content)`;
  const parts: string[] = [];
  for (const value of mcpContent) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      parts.push("[unsupported content type: unknown]");
      continue;
    }
    const block = value as Record<string, unknown>;
    switch (block.type) {
      case "text":
        if (typeof block.text === "string") parts.push(block.text);
        break;
      case "image":
        parts.push(`[image: ${typeof block.mimeType === "string" ? block.mimeType : "unknown"}, content discarded]`);
        break;
      case "audio":
        parts.push(`[audio: ${typeof block.mimeType === "string" ? block.mimeType : "unknown"}, content discarded]`);
        break;
      case "resource":
      case "resource_link":
        parts.push("[resource: content discarded]");
        break;
      default:
        parts.push(`[unsupported content type: ${String(block.type)}]`);
    }
  }
  return parts.join("\n") || `(${toolName} returned no text content)`;
}

function createOutput(rawName: string) {
  return {
    schema: {
      type: "object",
      properties: {
        content: { type: "array", items: {} },
        structuredContent: {},
      },
      required: ["content"],
      additionalProperties: false,
    },
    render(_args: unknown, value: { content?: unknown }) {
      return [{ type: "text", text: extractText(value.content, rawName) }];
    },
  };
}

function toolOutput(rawName: string, value: unknown) {
  const result = value as {
    content?: unknown;
    structuredContent?: unknown;
    isError?: boolean;
    toolResult?: unknown;
  };
  if (!Array.isArray(result.content)) {
    const rendered = "toolResult" in result ? JSON.stringify(result.toolResult) : "(no output)";
    const text = typeof rendered === "string" ? rendered : "(no output)";
    if (result.isError === true) throw new Error(text);
    return {
      content: [{ type: "text", text }],
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    };
  }
  const text = extractText(result.content, rawName);
  if (result.isError === true) throw new Error(text);
  return {
    content: result.content,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
  };
}

/** Resolve every page before replacing registrations. A failed listing leaves previous tools active. */
export function createToolSync<Client>(adapter: ToolAdapter<Client>) {
  return async function syncTools(
    client: Client,
    tools: ToolsLike,
    opts: SyncOpts,
    previous: Map<string, () => void>,
    log: { error: (message: string) => void },
  ): Promise<Map<string, () => void>> {
    const label = `${adapter.label}(${opts.serverName})`;
    const definitions = new Map<string, Parameters<ToolsLike["register"]>[0]>();
    let cursor: string | undefined;
    do {
      const response = await adapter.list(client, cursor);
      for (const tool of response.tools) {
        const rawName = tool.name;
        const publicName = publicToolName(opts.serverName, rawName);
        if (definitions.has(publicName)) {
          throw new Error(`${label}: duplicate tool "${rawName}"`);
        }
        definitions.set(publicName, {
          name: publicName,
          description: tool.description ?? "",
          parameters: adapter.parameters(tool),
          output: createOutput(rawName),
          async execute(args, exec) {
            const input = typeof args === "object" && args !== null ? args as Record<string, unknown> : {};
            const result = await adapter.call(client, rawName, input, {
              signal: exec.signal,
              timeout: opts.toolCallTimeoutMs,
            });
            return toolOutput(rawName, result);
          },
        });
      }
      cursor = response.nextCursor;
    } while (cursor !== undefined);

    for (const dispose of previous.values()) dispose();
    const disposers = new Map<string, () => void>();
    try {
      for (const [publicName, definition] of definitions) {
        disposers.set(publicName, tools.register(definition));
      }
    } catch (error) {
      for (const dispose of disposers.values()) dispose();
      log.error(`${label}: tool registration failed: ${String(error)}`);
      if (opts.registrationFailure === "throw") throw error;
      return new Map();
    }
    return disposers;
  };
}
