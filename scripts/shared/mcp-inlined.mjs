// Check the generated JS, where esbuild emits literal module specifiers.
export function assertMcpInlined(source){
 if(/['"`]@omnisurge\/dsh-(?:sdk|testing)(?:\/|['"`])/.test(source))throw Error('UNBUNDLED_MCP_SDK');
}
