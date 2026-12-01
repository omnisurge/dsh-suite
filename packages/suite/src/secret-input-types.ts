/**
 * Client-safe Remote & UI boundary contracts for ADR-136 in-conversation secret input.
 * Pure types and display-text sanitization (`shared` group): zero `node:*`, zero React, zero SDK imports.
 */

export const SECRET_INPUT_MAX_FIELDS = 4;
export const SECRET_INPUT_MAX_TITLE_CHARS = 64;
export const SECRET_INPUT_MAX_PURPOSE_CHARS = 280;
export const SECRET_INPUT_MAX_LABEL_CHARS = 48;
export const SECRET_INPUT_MAX_FIELD_DESC_CHARS = 120;
export const SECRET_INPUT_MAX_PLACEHOLDER_CHARS = 64;

export const SECRET_INPUT_DEFAULT_TIMEOUT_MS = 300_000;
export const SECRET_INPUT_MIN_TIMEOUT_MS = 5_000;
export const SECRET_INPUT_MAX_TIMEOUT_MS = 600_000;
export const SECRET_EPHEMERAL_DEFAULT_TTL_MS = 30 * 60 * 1000;

export const SECRET_POSIX_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SECRET_FIELD_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
export const SECRET_HANDLE_RE = /^sec_[0-9a-f]{16,64}$/;

export const SECRET_TAB_ID = '@omnisurge/dsh-suite/secret-input';
export const SECRET_TAB_KIND = 'omnisurge-secret-input';

export type SecretInputConsumer = 'credential' | 'ephemeral' | 'both';
export type SecretStorageMode = 'ephemeral' | 'credential';

export interface SecretInputFieldSpec {
  id: string;
  label: string;
  description?: string;
  secret: boolean;
  required: boolean;
  placeholder?: string;
  credentialRefHint?: string;
}

export interface SecretManagedPreset {
  id: string;
  label: string;
  category: string;
  refs: string[];
}

export interface SecretCredentialTargetInfo {
  ref: string;
  configured: boolean;
  writable: boolean;
}

export interface SecretPendingRequestView {
  requestId: string;
  sessionId: string;
  title: string;
  purpose: string;
  consumer: SecretInputConsumer;
  suggestedPresetId?: string;
  createdAt: number;
  expiresAt: number;
  fields: SecretInputFieldSpec[];
  managedPresets: SecretManagedPreset[];
  credentialTargets: SecretCredentialTargetInfo[];
  credentialStoreWritable: boolean;
}

export interface SecretRequestsStreamFrame {
  type: 'snapshot';
  revision: number;
  requests: SecretPendingRequestView[];
}

export interface SecretSubmitFieldInput {
  id: string;
  value: string;
  credentialRef?: string;
}

export interface SecretSubmitRequest {
  requestId: string;
  storageMode: SecretStorageMode;
  singleUse?: boolean;
  managedPresetId?: string;
  customCredentialRef?: string;
  fields: SecretSubmitFieldInput[];
}

export interface SecretSubmitResponse {
  ok: boolean;
  requestId: string;
  status?: 'provided';
  code?: string;
  message?: string;
  fieldErrors?: Record<string, string>;
}

export interface SecretRejectRequest {
  requestId: string;
}

export interface SecretRejectResponse {
  ok: boolean;
  requestId: string;
  status?: 'cancelled';
  code?: string;
  message?: string;
}

export interface SecretInspectRefResponse {
  ref: string;
  valid: boolean;
  configured: boolean;
  writable: boolean;
  managedPresetId?: string;
}

const BIDI_AND_ZERO_WIDTH_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
const UNSAFE_CONTROL_RE = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

/**
 * Strip BiDi overrides, zero-width characters, and C0/C1 controls from Agent-supplied prompt labels,
 * normalizing CRLF/CR to LF and bounding length cleanly by Unicode code point.
 */
export function sanitizeSecretDisplayText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\r\n?/gu, '\n')
    .replace(BIDI_AND_ZERO_WIDTH_RE, '')
    .replace(UNSAFE_CONTROL_RE, ' ')
    .replace(/[ \t]+/gu, ' ')
    .trim();
  if (maxChars <= 0) return '';
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return chars.slice(0, maxChars).join('').trimEnd();
}
