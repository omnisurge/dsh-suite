/**
 * Client-safe Remote & UI boundary types for ADR-127 MCP progressive tool disclosure.
 * Pure types only (`shared` group): zero `node:*` imports, zero `@deepseek-ai/*` imports.
 */

export type McpDisclosureMode = 'auto' | 'always' | 'off';

export type McpServerDisclosurePolicy = 'default' | 'always-visible' | 'on-demand';

export type McpDisclosureUnreadableCode = 'bad-json' | 'bad-shape' | 'version-unknown' | 'read-failed';

export interface McpDisclosureUnreadable {
  code: McpDisclosureUnreadableCode;
  raw: string;
}

export interface McpDisclosureSummary {
  active: boolean;
  totalTools: number;
  visibleTools: number;
  hiddenTools: number;
  hiddenServers: string[];
}

export interface McpDisclosureSnapshot {
  schema: 1;
  mode: McpDisclosureMode;
  threshold: number;
  servers: Record<string, McpServerDisclosurePolicy>;
  revision: number;
  summary: McpDisclosureSummary;
  unreadable?: McpDisclosureUnreadable;
}

export interface McpDisclosureWriteResult {
  revision: number;
  mode: McpDisclosureMode;
  threshold: number;
  servers: Record<string, McpServerDisclosurePolicy>;
}

export interface McpDisclosureConfigInput {
  mode?: McpDisclosureMode;
  threshold?: number;
  revision: number;
}

export interface McpDisclosureWriteFailureDetail {
  step: 'disclosure-directory' | 'disclosure-write';
  code: string;
  message: string;
}

export interface McpParsedToolName {
  publicName: string;
  serverName: string;
  toolName: string;
  hasHashSuffix: boolean;
}

export interface McpSearchToolEntry {
  name: string;
  server: string;
  description: string;
  loaded: boolean;
}

export interface McpSearchToolsResult {
  active: boolean;
  totalHiddenTools: number;
  matches: McpSearchToolEntry[];
  truncated: boolean;
  message?: string;
}

export interface McpLoadToolsResult {
  active: boolean;
  loadedTools: string[];
  alreadyLoaded: string[];
  loadedServers: string[];
  unknownServers: string[];
  unknownTools: string[];
  remainingHiddenTools: number;
  message: string;
}
