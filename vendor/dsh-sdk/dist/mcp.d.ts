interface McpFiber {
    readonly state: number;
    readonly isLive?: boolean;
    readonly isReady?: boolean;
    readonly signal?: {
        readonly aborted: boolean;
    };
}
export interface McpEntry {
    readonly options: {
        readonly disabled?: boolean;
    };
    readonly fiber?: McpFiber | null;
}
export interface McpOwner {
    readonly fiber: McpFiber;
    readonly signal: McpFiber['signal'];
}
export type McpObservation = {
    readonly state: 'missing' | 'replaced' | 'pending' | 'running' | 'failed' | 'disabled' | 'unknown';
    readonly owner?: McpOwner;
};
/** A read-only observation, never a configuration write receipt. Keep the original owner across awaits. */
export declare function observeMcpEntry(entry: McpEntry | undefined, expected?: McpOwner): McpObservation;
export {};
