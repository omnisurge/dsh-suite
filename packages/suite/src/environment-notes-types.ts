/**
 * Client-safe Remote & UI boundary types for ADR-119 Environment Notes 2.0.
 * Pure types only (`shared` group): zero Node built-in imports, zero SDK imports.
 */

export type EnvironmentNoteWritableKind = 'cli' | 'path' | 'convention' | 'project';
export type EnvironmentNoteKind = EnvironmentNoteWritableKind | 'server';
export type EnvironmentNoteStatus = 'active' | 'historical';
export type EnvironmentNoteServerAuth = 'key' | 'agent' | 'password-ref' | 'ssh-connection';

export interface EnvironmentNoteSshOption {
  id: string;
  label: string;
  host: string;
  port: number;
  user: string;
  agentAccess: 'on' | 'off';
}

export type EnvironmentNotesSshOption = EnvironmentNoteSshOption;

export interface EnvironmentNoteSshLink {
  connectionId: string;
  known: boolean;
  label: string | null;
  host: string | null;
  port: number | null;
  user: string | null;
  agentAccess: 'on' | 'off' | null;
}

export interface EnvironmentNoteEntry {
  id: string;
  kind: EnvironmentNoteKind;
  name: string;
  scope: string;
  status: EnvironmentNoteStatus;
  pinned: boolean;
  summary: string;
  fields: Record<string, string>;
  body: string;
  format: 'v2' | 'legacy';
  rawBlock?: string;
}

export interface EnvironmentNoteDraft {
  previousId?: string;
  kind: EnvironmentNoteKind;
  name: string;
  scope?: string;
  status?: EnvironmentNoteStatus;
  pinned?: boolean;
  summary: string;
  fields: Record<string, string>;
  body?: string;
}

export interface EnvironmentNoteReadFilter {
  id?: string;
  kind?: EnvironmentNoteKind;
  scope?: 'all' | 'global' | 'current' | string;
  status?: 'active' | 'historical' | 'all';
  query?: string;
  limit?: number;
}

export type EnvironmentNoteReadEntry = EnvironmentNoteEntry & {
  sshLink?: EnvironmentNoteSshLink;
};

export interface EnvironmentNoteReadResult {
  available: boolean;
  code: string | null;
  totalMatched: number;
  truncated: boolean;
  entries: EnvironmentNoteReadEntry[];
  sshConnections?: EnvironmentNoteSshOption[];
}

export interface EnvironmentNoteRememberResult {
  saved: boolean;
  code: string | null;
  bytes: number;
  id?: string;
  message?: string;
}

export interface EnvironmentNotePreviewResult {
  ok: boolean;
  code?: string | null;
  message?: string;
  entry?: EnvironmentNoteEntry;
  existingEntry?: EnvironmentNoteEntry;
  isUpdate?: boolean;
  sshLink?: EnvironmentNoteSshLink;
  fingerprint?: string;
}

export type EnvironmentNoteMigrationAction =
  | 'keep'
  | 'move-to-project-docs'
  | 'archive'
  | 'convert-to-convention'
  | 'convert-to-path'
  | 'migrate-to-ssh'
  | 'delete';

export type EnvironmentNoteMigrationReasonCode =
  | 'SERVER_RETIRED_SSH_CANDIDATE'
  | 'SERVER_RETIRED_SSH_MATCH'
  | 'SERVER_RETIRED_HISTORICAL'
  | 'SERVER_RETIRED_NO_SSH_FIELDS'
  | 'LEGACY_HISTORICAL'
  | 'LEGACY_PROJECT_OR_LONG'
  | 'LEGACY_OVER_BLOCK_BYTES'
  | 'LEGACY_REUSABLE_V2';

export interface EnvironmentNoteMigrationSshDraft {
  id?: string;
  label: string;
  host: string;
  port: number;
  user: string;
  purpose: string;
}

export interface EnvironmentNoteSshCandidate {
  canCreate: boolean;
  matchedExisting: boolean;
  existingConnectionId?: string;
  hasInlineSecretHint: boolean;
  suggestedDraft?: EnvironmentNoteMigrationSshDraft;
  missingFields: string[];
}

export interface EnvironmentNoteMigrationItem {
  id: string;
  kind: EnvironmentNoteKind;
  name: string;
  scope: string;
  format: 'v2' | 'legacy';
  recommendedAction: EnvironmentNoteMigrationAction;
  reason: string;
  reasonCode?: EnvironmentNoteMigrationReasonCode;
  preview: string;
  sshCandidate?: EnvironmentNoteSshCandidate;
}

export interface EnvironmentNoteMigrationPreview {
  available: boolean;
  code: string | null;
  totalLegacy: number;
  retiredServerCount?: number;
  migrationNeededCount?: number;
  items: EnvironmentNoteMigrationItem[];
}

export interface EnvironmentNoteMigrationDecision {
  id: string;
  action: EnvironmentNoteMigrationAction;
  targetScope?: string;
  sshDraft?: EnvironmentNoteMigrationSshDraft;
}

export interface EnvironmentNoteMigrationResult {
  available: boolean;
  code: string | null;
  backupName: string | null;
  applied: number;
  text: string;
  bytes: number;
  entries: EnvironmentNoteReadEntry[];
  preamble: string;
  legacyCount: number;
  retiredServerCount?: number;
  migrationNeededCount?: number;
  sshConnections?: EnvironmentNoteSshOption[];
  migratedSshIds?: string[];
  deletedCount?: number;
  failedEntryId?: string;
  failedEntryName?: string;
  message?: string;
}

export interface EnvironmentNotesDocument {
  preamble: string;
  entries: EnvironmentNoteEntry[];
  legacyCount: number;
  retiredServerCount?: number;
  migrationNeededCount?: number;
}

export interface EnvironmentNoteDeleteResult {
  deleted: boolean;
  code: string | null;
  bytes: number;
  text: string;
  entries: EnvironmentNoteEntry[];
  preamble: string;
  legacyCount: number;
  retiredServerCount?: number;
  migrationNeededCount?: number;
  message?: string;
}

export interface EnvironmentNotesStatePayload {
  available: boolean;
  code: string | null;
  text: string;
  bytes: number;
  entries: EnvironmentNoteReadEntry[];
  preamble: string;
  legacyCount: number;
  retiredServerCount?: number;
  migrationNeededCount?: number;
  sshConnections?: EnvironmentNoteSshOption[];
  id?: string;
  message?: string;
}
