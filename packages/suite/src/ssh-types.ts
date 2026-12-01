/**
 * Client-safe Remote & UI boundary types for ADR-120 SSH connection management.
 * Pure types only (`shared` group): zero `node:*` imports, zero `@deepseek-ai/*` imports.
 */

export type SshAuthMode = 'key';
export type SshAgentAccess = 'off' | 'on';
export type SshSaveMode = 'create' | 'update';
export type SshAuditActor = 'agent' | 'user';

export interface SshAuditContext {
  actor?: SshAuditActor;
  sessionId?: string | null;
  callId?: string | null;
}

export interface SshAgentExpectedState {
  exists: boolean;
  host?: string;
  port?: number;
  user?: string;
  hostKey?: {
    algorithm: string;
    fingerprint: string;
  } | null;
  credentialConfigured?: boolean;
}

export interface SshExecutionOptions {
  audit?: SshAuditContext;
  signal?: AbortSignal;
}

export interface SshWriteOperationOptions {
  audit?: SshAuditContext;
  expectedState?: SshAgentExpectedState;
  restrictKeyFileToSshDir?: boolean;
  verifyHostKeyBeforeSave?: boolean;
  signal?: AbortSignal;
}

export interface SshHostKeyPin {
  algorithm: string;
  fingerprint: string;
  trustedAt: string;
}

export type SshTestCode =
  | 'OK'
  | 'DNS_FAILED'
  | 'TCP_TIMEOUT'
  | 'HOST_KEY_UNKNOWN'
  | 'HOST_KEY_MISMATCH'
  | 'AUTH_FAILED'
  | 'AUTH_METHOD_UNSUPPORTED'
  | 'REMOTE_COMMAND_FAILED'
  | 'CREDENTIAL_MISSING'
  | 'UNCONFIGURED'
  | 'CONNECTION_UNKNOWN'
  | 'AGENT_ACCESS_DISABLED'
  | 'TIMEOUT';

export interface SshNoteReference {
  id: string;
  name: string;
  kind: string;
  scope: string;
  summary: string;
}

export interface SshConnectionSummary {
  id: string;
  label: string;
  host: string;
  port: number;
  user: string;
  purpose: string;
  authMode: SshAuthMode;
  credentialKey: string;
  credentialConfigured: boolean;
  hostKey: SshHostKeyPin | null;
  agentAccess: SshAgentAccess;
  verifiedAt: string | null;
  lastServerBanner?: string | null;
  lastLatencyMs?: number | null;
  lastErrorCode?: string | null;
  referencedByNotes?: SshNoteReference[];
}

export interface SshConnectionsCatalog {
  available: boolean;
  code: string | null;
  connections: SshConnectionSummary[];
}

export interface SshConnectionDraft {
  id?: string;
  label: string;
  host: string;
  port?: number;
  user: string;
  purpose?: string;
  privateKeySource?: 'keep' | 'paste' | 'file';
  privateKey?: string;
  keyFilePath?: string;
  passphrase?: string;
  clearPassphrase?: boolean;
  trustedHostKey?: {
    algorithm: string;
    fingerprint: string;
  };
  agentAccess?: SshAgentAccess;
}

export interface SshTestInput {
  connectionId?: string;
  draft?: SshConnectionDraft;
}

export interface SshTestResult {
  ok: boolean;
  code: SshTestCode;
  connectionId: string | null;
  host: string;
  port: number;
  user: string;
  authMode: SshAuthMode;
  hostKey: {
    algorithm: string;
    fingerprint: string;
    publicKey: string;
  } | null;
  expectedFingerprint?: string | null;
  latencyMs: number | null;
  whoami: string | null;
  serverBanner: string | null;
  diagnostic?: string | null;
}

export interface SshTrustHostKeyInput {
  connectionId: string;
  algorithm: string;
  fingerprint: string;
  replaceMismatch?: boolean;
}

export interface SshSaveResult {
  connection: SshConnectionSummary;
  publicKeyFingerprint?: string;
}

export interface SshDeleteResult {
  deleted: boolean;
  connectionId: string;
}

export interface SshKeygenResult {
  connectionId: string;
  credentialKey: string;
  publicKey: string;
  fingerprint: string;
}

export interface SshPublicKeyResult {
  connectionId: string;
  publicKey: string;
  fingerprint: string;
}

export interface SshRunResult {
  ok: boolean;
  code: string | null;
  connectionId: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}
