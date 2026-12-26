import { createToolSync, type ListedTool } from "../common/tools.js";

export interface McpClientLike {
  request(
    req: { method: string; params?: Record<string, unknown> },
    options?: { signal?: AbortSignal; timeout?: number },
  ): Promise<unknown>;
}

export const syncTools = createToolSync<McpClientLike>({
  label: "mcp-dual-client",
  async list(client, cursor) {
    const value = await client.request({
      method: "tools/list",
      ...(cursor === undefined ? {} : { params: { cursor } }),
    });
    if (value === null || typeof value !== "object") {
      throw new Error("tools/list returned a non-object");
    }
    const record = value as Record<string, unknown>;
    if (!Array.isArray(record.tools)) {
      throw new Error("tools/list missing tools[]");
    }
    return {
      tools: record.tools as ListedTool[],
      ...(typeof record.nextCursor === "string" ? { nextCursor: record.nextCursor } : {}),
    };
  },
  parameters: tool => tool.inputSchema ?? { type: "object", properties: {} },
  call(client, name, args, options) {
    return client.request({ method: "tools/call", params: { name, arguments: args } }, options);
  },
});
