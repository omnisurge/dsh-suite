import type { Client } from "@modelcontextprotocol/client";
import { createToolSync } from "../common/tools.js";

export const syncTools = createToolSync<Client>({
  label: "mcp-oauth-client",
  list(client, cursor) {
    // The SDK normally aggregates pages. Request fresh data even after list_changed.
    return client.listTools(cursor === undefined ? undefined : { cursor }, { cacheMode: "refresh" });
  },
  parameters: tool => tool.inputSchema,
  call(client, name, args, { signal, timeout }) {
    return client.callTool({ name, arguments: args }, {
      ...(signal === undefined ? {} : { signal }),
      timeout,
    });
  },
});
