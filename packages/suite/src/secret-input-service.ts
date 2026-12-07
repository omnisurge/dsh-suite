import { randomBytes, randomUUID } from 'node:crypto';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import type {} from '@deepseek-ai/dsh-typert-protocol/types';
import {
  SECRET_EPHEMERAL_DEFAULT_TTL_MS,
  SECRET_FIELD_ID_RE,
  SECRET_HANDLE_RE,
  SECRET_INPUT_DEFAULT_TIMEOUT_MS,
  SECRET_INPUT_MAX_FIELDS,
  SECRET_INPUT_MAX_FIELD_DESC_CHARS,
  SECRET_INPUT_MAX_LABEL_CHARS,
  SECRET_INPUT_MAX_PLACEHOLDER_CHARS,
  SECRET_INPUT_MAX_PURPOSE_CHARS,
  SECRET_INPUT_MAX_TIMEOUT_MS,
  SECRET_INPUT_MAX_TITLE_CHARS,
  SECRET_INPUT_MIN_TIMEOUT_MS,
  SECRET_POSIX_REF_RE,
  sanitizeSecretDisplayText,
  type SecretCredentialTargetInfo,
  type SecretInputConsumer,
  type SecretInputFieldSpec,
  type SecretInspectRefResponse,
  type SecretManagedPreset,
  type SecretPendingRequestView,
  type SecretRejectRequest,
  type SecretRejectResponse,
  type SecretRequestsStreamFrame,
  type SecretSubmitRequest,
  type SecretSubmitResponse,
} from './secret-input-types.js';

declare module '@deepseek-ai/dsh-typert-protocol/types' {
  interface RemoteErrorDetailsMap {
    'secret/unavailable': Record<string, never>;
  }
}

export const SECRET_MAX_PENDING_PER_SESSION = 4;
const MAX_EPHEMERAL_PER_SESSION = 32;

export interface CredentialsServiceLike {
  describe?: (ref: string) => Promise<{ configured?: boolean; writable?: boolean } | undefined>;
  set?: (ref: string, value: string) => Promise<void>;
}

export interface EphemeralSecretEntry {
  readonly handle: string;
  readonly sessionId: string;
  readonly fieldId: string;
  readonly label: string;
  value: string;
  readonly singleUse: boolean;
  readonly createdAt: number;
  readonly expiresAt: number;
  consumed: boolean;
}

export type EphemeralResolveResult =
  | { readonly ok: true; readonly entry: Readonly<EphemeralSecretEntry> }
  | {
      readonly ok: false;
      readonly code:
        | 'SECRET_HANDLE_NOT_FOUND'
        | 'SECRET_HANDLE_SESSION_MISMATCH'
        | 'SECRET_HANDLE_CONSUMED'
        | 'SECRET_HANDLE_EXPIRED';
      readonly message: string;
    };

export class EphemeralSecretStore {
  private readonly entries = new Map<string, EphemeralSecretEntry>();
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly randomHex: (bytes: number) => string;

  constructor(options?: {
    now?: () => number;
    ttlMs?: number;
    randomHex?: (bytes: number) => string;
  }) {
    this.now = options?.now ?? (() => Date.now());
    this.defaultTtlMs = options?.ttlMs ?? SECRET_EPHEMERAL_DEFAULT_TTL_MS;
    this.randomHex = options?.randomHex ?? ((bytes) => randomBytes(bytes).toString('hex'));
  }

  private pruneExpired(): void {
    const ts = this.now();
    for (const [handle, entry] of this.entries) {
      if (ts >= entry.expiresAt) {
        entry.value = '';
        this.entries.delete(handle);
      }
    }
  }

  private trimSessionQuota(sessionId: string): void {
    const own = [...this.entries.values()].filter((entry) => entry.sessionId === sessionId);
    if (own.length < MAX_EPHEMERAL_PER_SESSION) return;
    // Drop consumed tombstones before evicting live handles.
    const ordered = own.sort((a, b) => {
      if (a.consumed !== b.consumed) return a.consumed ? -1 : 1;
      return a.createdAt - b.createdAt;
    });
    const toRemove = own.length - MAX_EPHEMERAL_PER_SESSION + 1;
    for (let i = 0; i < toRemove; i += 1) {
      const victim = ordered[i];
      if (!victim) continue;
      victim.value = '';
      this.entries.delete(victim.handle);
    }
  }

  issue(input: {
    sessionId: string;
    fieldId: string;
    label: string;
    value: string;
    singleUse: boolean;
    ttlMs?: number;
  }): { handle: string; singleUse: boolean; expiresAt: number } {
    this.pruneExpired();
    this.trimSessionQuota(input.sessionId);
    const createdAt = this.now();
    const ttl =
      typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
        ? input.ttlMs
        : this.defaultTtlMs;
    const expiresAt = createdAt + ttl;
    const handle = `sec_${this.randomHex(12)}`;
    this.entries.set(handle, {
      handle,
      sessionId: input.sessionId,
      fieldId: input.fieldId,
      label: input.label,
      value: input.value,
      singleUse: Boolean(input.singleUse),
      createdAt,
      expiresAt,
      consumed: false,
    });
    return { handle, singleUse: Boolean(input.singleUse), expiresAt };
  }

  resolveForSession(sessionId: string, handle: string): EphemeralResolveResult {
    if (typeof handle !== 'string' || !SECRET_HANDLE_RE.test(handle)) {
      return { ok: false, code: 'SECRET_HANDLE_NOT_FOUND', message: 'Secret handle not found or invalid' };
    }
    const entry = this.entries.get(handle);
    if (!entry) {
      return { ok: false, code: 'SECRET_HANDLE_NOT_FOUND', message: 'Secret handle not found or cleared' };
    }
    if (entry.sessionId !== sessionId) {
      return { ok: false, code: 'SECRET_HANDLE_SESSION_MISMATCH', message: 'Secret handle does not belong to this session' };
    }
    if (entry.consumed) {
      return { ok: false, code: 'SECRET_HANDLE_CONSUMED', message: 'Single-use secret handle has already been consumed' };
    }
    if (this.now() >= entry.expiresAt) {
      entry.value = '';
      this.entries.delete(handle);
      return { ok: false, code: 'SECRET_HANDLE_EXPIRED', message: 'Secret handle has expired' };
    }
    return { ok: true, entry };
  }

  consume(handle: string): void {
    const entry = this.entries.get(handle);
    if (!entry) return;
    entry.value = '';
    entry.consumed = true;
  }

  listSessionSecrets(sessionId: string): Array<{ fieldId: string; value: string }> {
    this.pruneExpired();
    const out: Array<{ fieldId: string; value: string }> = [];
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId || entry.consumed || entry.value.length === 0) continue;
      out.push({ fieldId: entry.fieldId, value: entry.value });
    }
    return out;
  }

  clearSession(sessionId: string): void {
    for (const [handle, entry] of this.entries) {
      if (entry.sessionId === sessionId) {
        entry.value = '';
        this.entries.delete(handle);
      }
    }
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      entry.value = '';
    }
    this.entries.clear();
  }
}

export interface SecretRedactionInput {
  readonly fieldId: string;
  readonly value: string;
}

/**
 * Redact raw secrets and common encoded variants (`trim`, `encodeURIComponent`, `base64`, JSON-escaped)
 * using zero-ReDoS literal split/join ordered longest-needle-first.
 */
export function redactSecretsInText(text: string, secrets: readonly SecretRedactionInput[]): string {
  if (typeof text !== 'string' || text.length === 0 || !Array.isArray(secrets) || secrets.length === 0) {
    return text;
  }
  const needleToMask = new Map<string, string>();
  const register = (needle: string, mask: string) => {
    if (typeof needle !== 'string' || needle.length < 3) return;
    if (!needleToMask.has(needle)) needleToMask.set(needle, mask);
  };

  for (const item of secrets) {
    if (!item || typeof item.value !== 'string' || item.value.length < 3) continue;
    const fieldId = sanitizeSecretDisplayText(item.fieldId || 'secret', 32).replace(/[^a-zA-Z0-9_-]/gu, '_') || 'secret';
    const mask = `[REDACTED:${fieldId}]`;
    const raw = item.value;
    register(raw, mask);
    if (raw.length >= 4) {
      const trimmed = raw.trim();
      if (trimmed.length >= 3 && trimmed !== raw) register(trimmed, mask);
      try {
        const uri = encodeURIComponent(raw);
        if (uri !== raw && uri.length >= 4) register(uri, mask);
      } catch {
        // Ignore malformed surrogate sequences when generating URI variants.
      }
      const b64 = Buffer.from(raw, 'utf8').toString('base64');
      if (b64.length >= 4) register(b64, mask);
      const jsonEscaped = JSON.stringify(raw).slice(1, -1);
      if (jsonEscaped !== raw && jsonEscaped.length >= 4) register(jsonEscaped, mask);
    }
  }

  if (needleToMask.size === 0) return text;
  const needles = [...needleToMask.keys()].sort((a, b) => b.length - a.length);
  let output = text;
  for (const needle of needles) {
    if (!output.includes(needle)) continue;
    output = output.split(needle).join(needleToMask.get(needle)!);
  }
  return output;
}

export interface RequestSecretToolFieldInput {
  id: string;
  label: string;
  description?: string;
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  credentialRefHint?: string;
}

export interface RequestSecretToolInput {
  title: string;
  purpose: string;
  consumer?: SecretInputConsumer;
  suggestedPresetId?: string;
  timeoutMs?: number;
  fields: RequestSecretToolFieldInput[];
}

export type RequestSecretToolResult =
  | {
      status: 'provided';
      requestId: string;
      secrets: Record<
        string,
        | { mode: 'ephemeral'; handle: string; singleUse: boolean }
        | { mode: 'credential'; credentialRef: string; saved: true }
      >;
      fields?: Record<string, string>;
    }
  | {
      status: 'cancelled';
      requestId: string;
      reason: 'user_declined' | 'timed_out' | 'aborted';
    };

export class SecretInputError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SecretInputError';
    this.code = code;
  }
}

interface PendingRequestRecord {
  readonly view: SecretPendingRequestView;
  readonly resolve: (result: RequestSecretToolResult) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
  busy: boolean;
  committing: boolean;
  deferredCancel?: 'timed_out' | 'aborted';
}

export interface SecretInputServiceDeps {
  credentials: () => CredentialsServiceLike | undefined;
  managedPresets: () => SecretManagedPreset[];
  now?: () => number;
  ttlMs?: number;
  randomHex?: (bytes: number) => string;
}

export interface SecretInputService {
  readonly ephemeralStore: EphemeralSecretStore;
  activeStreamCount(): number;
  followRequests(signal?: AbortSignal): AsyncIterable<SecretRequestsStreamFrame>;
  requestSecret(
    input: RequestSecretToolInput,
    context: { sessionId: string; isSubagent: boolean; signal?: AbortSignal },
  ): Promise<RequestSecretToolResult>;
  submitRequest(request: SecretSubmitRequest): Promise<SecretSubmitResponse>;
  rejectRequest(request: SecretRejectRequest): Promise<SecretRejectResponse>;
  inspectCredentialRef(ref: string): Promise<SecretInspectRefResponse>;
  clearSession(sessionId: string): void;
  dispose(): void;
}

function normalizeConsumer(raw: unknown): SecretInputConsumer {
  if (raw === 'credential' || raw === 'ephemeral' || raw === 'both') return raw;
  return 'both';
}

function normalizeFields(rawFields: unknown): SecretInputFieldSpec[] {
  if (!Array.isArray(rawFields) || rawFields.length === 0 || rawFields.length > SECRET_INPUT_MAX_FIELDS) {
    throw new SecretInputError(
      'SECRET_FIELDS_INVALID',
      `SECRET_FIELDS_INVALID: fields must contain 1 to ${SECRET_INPUT_MAX_FIELDS} entries`,
    );
  }
  const seenIds = new Set<string>();
  const normalized: SecretInputFieldSpec[] = [];
  for (let i = 0; i < rawFields.length; i += 1) {
    const raw = rawFields[i] as Record<string, unknown> | undefined;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new SecretInputError('SECRET_FIELDS_INVALID', `SECRET_FIELDS_INVALID: fields[${i}] must be an object`);
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!SECRET_FIELD_ID_RE.test(id)) {
      throw new SecretInputError('SECRET_FIELDS_INVALID', `SECRET_FIELDS_INVALID: fields[${i}].id is invalid`);
    }
    if (seenIds.has(id)) {
      throw new SecretInputError('SECRET_FIELDS_INVALID', `SECRET_FIELDS_INVALID: duplicate field id "${id}"`);
    }
    seenIds.add(id);

    const label = sanitizeSecretDisplayText(raw.label, SECRET_INPUT_MAX_LABEL_CHARS);
    if (!label) {
      throw new SecretInputError('SECRET_FIELDS_INVALID', `SECRET_FIELDS_INVALID: fields[${i}].label must be non-empty`);
    }
    const description = sanitizeSecretDisplayText(raw.description, SECRET_INPUT_MAX_FIELD_DESC_CHARS);
    const placeholder = sanitizeSecretDisplayText(raw.placeholder, SECRET_INPUT_MAX_PLACEHOLDER_CHARS);
    const refHintRaw = typeof raw.credentialRefHint === 'string' ? raw.credentialRefHint.trim() : '';
    const credentialRefHint = refHintRaw && SECRET_POSIX_REF_RE.test(refHintRaw) ? refHintRaw : undefined;
    const secret = raw.secret !== false;
    const required = raw.required !== false;

    normalized.push({
      id,
      label,
      ...(description ? { description } : {}),
      secret,
      required,
      ...(placeholder ? { placeholder } : {}),
      ...(credentialRefHint ? { credentialRefHint } : {}),
    });
  }
  if (!normalized.some((f) => f.secret)) {
    throw new SecretInputError(
      'SECRET_FIELDS_INVALID',
      'SECRET_FIELDS_INVALID: request_secret requires at least one field with secret: true',
    );
  }
  return normalized;
}

function deriveCustomRefs(
  baseRef: string,
  secretFields: readonly SecretInputFieldSpec[],
): { ok: true; refs: string[] } | { ok: false; message: string } {
  const trimmed = baseRef.trim();
  if (!trimmed || !SECRET_POSIX_REF_RE.test(trimmed)) {
    return {
      ok: false,
      message: 'Credential reference name must match /^[A-Za-z_][A-Za-z0-9_]*$/',
    };
  }
  if (secretFields.length <= 1) {
    return { ok: true, refs: [trimmed] };
  }
  const refs: string[] = [];
  const used = new Set<string>();
  for (let i = 0; i < secretFields.length; i += 1) {
    const field = secretFields[i]!;
    const ref =
      i === 0
        ? trimmed
        : `${trimmed}_${field.id.toUpperCase().replace(/[^A-Z0-9_]/gu, '_')}`;
    if (!SECRET_POSIX_REF_RE.test(ref) || used.has(ref)) {
      return {
        ok: false,
        message: `Derived credential reference "${ref}" is invalid or collides`,
      };
    }
    used.add(ref);
    refs.push(ref);
  }
  return { ok: true, refs };
}

function resolveCustomFieldRefs(
  request: SecretSubmitRequest,
  nonEmptySecretFields: readonly SecretInputFieldSpec[],
): { ok: true; refs: string[] } | { ok: false; errors: Record<string, string> } {
  const perFieldRaw = new Map<string, string>();
  for (const item of Array.isArray(request.fields) ? request.fields : []) {
    if (!item || typeof item.id !== 'string') continue;
    if (typeof item.credentialRef === 'string') {
      perFieldRaw.set(item.id, item.credentialRef.trim());
    }
  }
  const hasAnyPerFieldRef = nonEmptySecretFields.some((field) => (perFieldRaw.get(field.id) ?? '').length > 0);
  const fallbackBaseRef = typeof request.customCredentialRef === 'string' ? request.customCredentialRef.trim() : '';

  if (!hasAnyPerFieldRef && fallbackBaseRef.length > 0) {
    const derived = deriveCustomRefs(fallbackBaseRef, nonEmptySecretFields);
    if (derived.ok) return { ok: true, refs: derived.refs };
    return {
      ok: false,
      errors: nonEmptySecretFields.length === 1
        ? { _customRef: derived.message, [`_customRef_${nonEmptySecretFields[0]!.id}`]: derived.message }
        : { _customRef: derived.message },
    };
  }

  const errors: Record<string, string> = {};
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const field of nonEmptySecretFields) {
    const ref = perFieldRaw.get(field.id) ?? (nonEmptySecretFields.length === 1 ? fallbackBaseRef : '');
    if (!ref || !SECRET_POSIX_REF_RE.test(ref)) {
      const msg = 'Credential reference name must match /^[A-Za-z_][A-Za-z0-9_]*$/';
      errors[`_customRef_${field.id}`] = msg;
      if (nonEmptySecretFields.length === 1) errors._customRef = msg;
      continue;
    }
    if (seen.has(ref)) {
      errors[`_customRef_${field.id}`] = `Duplicate credential reference "${ref}"`;
      continue;
    }
    seen.add(ref);
    refs.push(ref);
  }
  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, refs };
}

export function createSecretInputService(deps: SecretInputServiceDeps): SecretInputService {
  const now = deps.now ?? (() => Date.now());
  const ephemeralStore = new EphemeralSecretStore({
    now,
    ttlMs: deps.ttlMs,
    randomHex: deps.randomHex,
  });
  const lifetime = new AbortController();
  const pendingRequests = new Map<string, PendingRequestRecord>();
  const inFlightPerSession = new Map<string, number>();
  const sessionGenerations = new Map<string, number>();
  const subscribers = new Set<() => void>();
  let revision = 0;

  const snapshotRequests = (): SecretPendingRequestView[] =>
    [...pendingRequests.values()]
      .sort((a, b) => a.view.createdAt - b.view.createdAt)
      .map((item) => ({
        ...item.view,
        fields: item.view.fields.map((f) => ({ ...f })),
        managedPresets: item.view.managedPresets.map((p) => ({ ...p, refs: [...p.refs] })),
        credentialTargets: item.view.credentialTargets.map((t) => ({ ...t })),
      }));

  const broadcast = () => {
    revision += 1;
    for (const wake of subscribers) {
      try {
        wake();
      } catch {
        // Ignore subscriber wake failures.
      }
    }
  };

  const inspectManagedTargets = async (
    presets: readonly SecretManagedPreset[],
    fields: readonly SecretInputFieldSpec[],
  ): Promise<{ targets: SecretCredentialTargetInfo[]; storeWritable: boolean }> => {
    const creds = deps.credentials();
    if (!creds || typeof creds.describe !== 'function') {
      return { targets: [], storeWritable: false };
    }
    const refs = new Set<string>();
    for (const preset of presets) {
      for (const r of preset.refs) {
        if (SECRET_POSIX_REF_RE.test(r)) refs.add(r);
      }
    }
    for (const f of fields) {
      if (f.credentialRefHint && SECRET_POSIX_REF_RE.test(f.credentialRefHint)) {
        refs.add(f.credentialRefHint);
      }
    }
    if (refs.size === 0) {
      refs.add('OMNISURGE_SECRET_PROBE');
    }
    const targets: SecretCredentialTargetInfo[] = [];
    let anyWritable = false;
    for (const ref of refs) {
      try {
        const info = await creds.describe(ref);
        const writable = info?.writable === true && typeof creds.set === 'function';
        if (writable) anyWritable = true;
        if (ref !== 'OMNISURGE_SECRET_PROBE') {
          targets.push({ ref, configured: info?.configured === true, writable });
        }
      } catch {
        if (ref !== 'OMNISURGE_SECRET_PROBE') {
          targets.push({ ref, configured: false, writable: false });
        }
      }
    }
    return { targets, storeWritable: anyWritable && typeof creds.set === 'function' };
  };

  async function* followRequests(signal?: AbortSignal): AsyncIterable<SecretRequestsStreamFrame> {
    if (lifetime.signal.aborted) {
      throw new RemoteError('secret/unavailable', 'Secret input service is closing', {});
    }
    const combined = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
    combined.throwIfAborted();

    let wakePending: (() => void) | null = null;
    const wake = () => {
      const fn = wakePending;
      wakePending = null;
      fn?.();
    };
    subscribers.add(wake);

    try {
      let lastSent = revision;
      yield { type: 'snapshot', revision: lastSent, requests: snapshotRequests() };
      while (!combined.aborted) {
        if (revision !== lastSent) {
          lastSent = revision;
          yield { type: 'snapshot', revision: lastSent, requests: snapshotRequests() };
          continue;
        }
        await new Promise<void>((resolve) => {
          if (combined.aborted || revision !== lastSent) {
            resolve();
            return;
          }
          const onAbort = () => {
            combined.removeEventListener('abort', onAbort);
            wakePending = null;
            resolve();
          };
          wakePending = () => {
            combined.removeEventListener('abort', onAbort);
            resolve();
          };
          combined.addEventListener('abort', onAbort, { once: true });
        });
      }
    } finally {
      wakePending = null;
      subscribers.delete(wake);
    }
  }

  async function requestSecret(
    input: RequestSecretToolInput,
    context: { sessionId: string; isSubagent: boolean; signal?: AbortSignal },
  ): Promise<RequestSecretToolResult> {
    if (lifetime.signal.aborted) {
      throw new SecretInputError('SECRET_SERVICE_CLOSING', 'Secret input service is stopping');
    }
    if (context.isSubagent) {
      throw new SecretInputError(
        'SECRET_SUBAGENT_FORBIDDEN',
        'SECRET_SUBAGENT_FORBIDDEN: subagents cannot open secret input prompts directly; delegate secret collection to the main session agent',
      );
    }
    const sessionId = typeof context.sessionId === 'string' ? context.sessionId.trim() : '';
    if (!sessionId) {
      throw new SecretInputError('SECRET_SESSION_REQUIRED', 'SECRET_SESSION_REQUIRED: an active main session is required');
    }
    if (subscribers.size === 0) {
      throw new SecretInputError(
        'SECRET_UI_UNAVAILABLE',
        'SECRET_UI_UNAVAILABLE: no active desktop/web frontend is connected to show the secret input sidebar',
      );
    }

    const title = sanitizeSecretDisplayText(input?.title, SECRET_INPUT_MAX_TITLE_CHARS);
    const purpose = sanitizeSecretDisplayText(input?.purpose, SECRET_INPUT_MAX_PURPOSE_CHARS);
    if (!title) {
      throw new SecretInputError('SECRET_TITLE_REQUIRED', 'SECRET_TITLE_REQUIRED: title must be non-empty');
    }
    if (!purpose) {
      throw new SecretInputError('SECRET_PURPOSE_REQUIRED', 'SECRET_PURPOSE_REQUIRED: purpose must be non-empty');
    }
    const fields = normalizeFields(input?.fields);
    const consumer = normalizeConsumer(input?.consumer);

    const ownPending = [...pendingRequests.values()].filter((p) => p.view.sessionId === sessionId);
    const inFlight = inFlightPerSession.get(sessionId) ?? 0;
    if (ownPending.length + inFlight >= SECRET_MAX_PENDING_PER_SESSION) {
      throw new SecretInputError(
        'SECRET_REQUEST_QUEUE_FULL',
        `SECRET_REQUEST_QUEUE_FULL: at most ${SECRET_MAX_PENDING_PER_SESSION} pending secret requests may coexist per session`,
      );
    }

    const startGeneration = sessionGenerations.get(sessionId) ?? 0;
    let reservationHeld = true;
    inFlightPerSession.set(sessionId, inFlight + 1);
    const releaseReservation = () => {
      if (!reservationHeld) return;
      reservationHeld = false;
      const current = inFlightPerSession.get(sessionId) ?? 0;
      if (current <= 1) inFlightPerSession.delete(sessionId);
      else inFlightPerSession.set(sessionId, current - 1);
    };

    try {
      const rawTimeout =
        typeof input?.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
          ? Math.floor(input.timeoutMs)
          : SECRET_INPUT_DEFAULT_TIMEOUT_MS;
      const timeoutMs = Math.max(
        SECRET_INPUT_MIN_TIMEOUT_MS,
        Math.min(SECRET_INPUT_MAX_TIMEOUT_MS, rawTimeout),
      );

      const presets = deps.managedPresets();
      const { targets, storeWritable } = await inspectManagedTargets(presets, fields);
      if (subscribers.size === 0 || lifetime.signal.aborted) {
        releaseReservation();
        throw new SecretInputError(
          'SECRET_UI_UNAVAILABLE',
          'SECRET_UI_UNAVAILABLE: frontend disconnected before the secret prompt could open',
        );
      }

      const suggestedPresetId =
        typeof input?.suggestedPresetId === 'string' &&
        presets.some((preset) => preset.id === input.suggestedPresetId)
          ? input.suggestedPresetId
          : undefined;

      const createdAt = now();
      const requestId = `sec_req_${randomUUID()}`;
      const view: SecretPendingRequestView = {
        requestId,
        sessionId,
        title,
        purpose,
        consumer,
        ...(suggestedPresetId ? { suggestedPresetId } : {}),
        createdAt,
        expiresAt: createdAt + timeoutMs,
        fields,
        managedPresets: presets,
        credentialTargets: targets,
        credentialStoreWritable: storeWritable,
      };

      return await new Promise<RequestSecretToolResult>((resolve, reject) => {
        let settled = false;
        let record: PendingRequestRecord;
        const combinedSignal = context.signal
          ? AbortSignal.any([context.signal, lifetime.signal])
          : lifetime.signal;

        const onAbort = () => {
          if (settled) return;
          if (record?.committing && !lifetime.signal.aborted) {
            record.deferredCancel = 'aborted';
            return;
          }
          settled = true;
          cleanup();
          pendingRequests.delete(requestId);
          broadcast();
          resolve({ status: 'cancelled', requestId, reason: 'aborted' });
        };

        const timer = setTimeout(() => {
          if (settled) return;
          if (record?.committing) {
            record.deferredCancel = 'timed_out';
            return;
          }
          settled = true;
          cleanup();
          pendingRequests.delete(requestId);
          broadcast();
          resolve({ status: 'cancelled', requestId, reason: 'timed_out' });
        }, timeoutMs);

        const cleanup = () => {
          clearTimeout(timer);
          combinedSignal.removeEventListener('abort', onAbort);
        };

        record = {
          view,
          resolve: (result) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
          },
          reject: (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
          },
          cleanup,
          busy: false,
          committing: false,
        };

        if (combinedSignal.aborted || (sessionGenerations.get(sessionId) ?? 0) !== startGeneration) {
          releaseReservation();
          cleanup();
          settled = true;
          resolve({ status: 'cancelled', requestId, reason: 'aborted' });
          return;
        }

        combinedSignal.addEventListener('abort', onAbort, { once: true });

        pendingRequests.set(requestId, record);
        releaseReservation();
        broadcast();
      });
    } catch (err) {
      releaseReservation();
      throw err;
    }
  }

  async function submitRequest(request: SecretSubmitRequest): Promise<SecretSubmitResponse> {
    const requestId = typeof request?.requestId === 'string' ? request.requestId.trim() : '';
    const record = pendingRequests.get(requestId);
    if (!record) {
      return {
        ok: false,
        requestId,
        code: 'SECRET_REQUEST_NOT_FOUND',
        message: 'This secret input request is no longer active.',
      };
    }
    if (record.busy) {
      return {
        ok: false,
        requestId,
        code: 'SECRET_REQUEST_BUSY',
        message: 'Submission is already in progress.',
      };
    }

    const fieldErrors: Record<string, string> = {};
    const valuesById = new Map<string, string>();
    for (const item of Array.isArray(request.fields) ? request.fields : []) {
      if (!item || typeof item.id !== 'string') continue;
      valuesById.set(item.id, typeof item.value === 'string' ? item.value : '');
    }

    for (const field of record.view.fields) {
      const value = valuesById.get(field.id) ?? '';
      if (field.required && value.trim().length === 0) {
        fieldErrors[field.id] = `Please fill "${field.label}"`;
      }
    }

    const storageMode = request.storageMode === 'credential' ? 'credential' : 'ephemeral';
    const allSecretFields = record.view.fields.filter((field) => field.secret);
    const nonEmptySecretFields = allSecretFields.filter((field) => {
      const value = valuesById.get(field.id) ?? '';
      return value.trim().length > 0;
    });

    interface CredentialWriteTarget {
      readonly field: SecretInputFieldSpec;
      readonly ref: string;
    }
    let credentialWrites: CredentialWriteTarget[] = [];
    if (storageMode === 'credential' && nonEmptySecretFields.length > 0) {
      const presetId = typeof request.managedPresetId === 'string' ? request.managedPresetId.trim() : '';
      if (presetId && presetId !== 'custom') {
        const preset = record.view.managedPresets.find((item) => item.id === presetId);
        if (!preset) {
          return {
            ok: false,
            requestId,
            code: 'SECRET_PRESET_UNKNOWN',
            message: 'Selected credential preset does not exist.',
          };
        }
        if (preset.refs.length !== allSecretFields.length) {
          return {
            ok: false,
            requestId,
            code: 'SECRET_CREDENTIAL_REF_MISMATCH',
            message: `Selected preset expects ${preset.refs.length} field(s), but ${allSecretFields.length} secret field(s) exist on this prompt.`,
          };
        }
        credentialWrites = allSecretFields.flatMap((field, index) => {
          const value = valuesById.get(field.id) ?? '';
          return value.trim().length > 0 ? [{ field, ref: preset.refs[index]! }] : [];
        });
      } else {
        const custom = resolveCustomFieldRefs(request, nonEmptySecretFields);
        if (!custom.ok) {
          Object.assign(fieldErrors, custom.errors);
        } else {
          credentialWrites = nonEmptySecretFields.map((field, index) => ({
            field,
            ref: custom.refs[index]!,
          }));
        }
      }
    }

    if (Object.keys(fieldErrors).length > 0) {
      return {
        ok: false,
        requestId,
        code: 'SECRET_VALIDATION_FAILED',
        message: 'Required fields are missing or invalid.',
        fieldErrors,
      };
    }

    record.busy = true;
    let committedProvided = false;
    try {
      const secretsResult: Extract<RequestSecretToolResult, { status: 'provided' }>['secrets'] = {};
      const plainResult: Record<string, string> = {};

      if (storageMode === 'credential' && credentialWrites.length > 0) {
        const creds = deps.credentials();
        if (!creds || typeof creds.describe !== 'function' || typeof creds.set !== 'function') {
          return {
            ok: false,
            requestId,
            code: 'SECRET_CREDENTIAL_READ_ONLY',
            message: 'Local credential storage is unavailable or read-only.',
          };
        }
        for (const { ref } of credentialWrites) {
          if (lifetime.signal.aborted || !pendingRequests.has(requestId)) {
            return {
              ok: false,
              requestId,
              code: 'SECRET_REQUEST_NOT_FOUND',
              message: 'This secret input request is no longer active.',
            };
          }
          let described: { configured?: boolean; writable?: boolean } | undefined;
          try {
            described = await creds.describe(ref);
          } catch {
            described = undefined;
          }
          if (lifetime.signal.aborted || !pendingRequests.has(requestId)) {
            return {
              ok: false,
              requestId,
              code: 'SECRET_REQUEST_NOT_FOUND',
              message: 'This secret input request is no longer active.',
            };
          }
          if (!described || described.writable !== true) {
            return {
              ok: false,
              requestId,
              code: 'SECRET_CREDENTIAL_READ_ONLY',
              message: `Credential storage is read-only for "${ref}".`,
            };
          }
        }
        if (lifetime.signal.aborted || !pendingRequests.has(requestId)) {
          return {
            ok: false,
            requestId,
            code: 'SECRET_REQUEST_NOT_FOUND',
            message: 'This secret input request is no longer active.',
          };
        }
        record.committing = true;
        for (const { field, ref } of credentialWrites) {
          if (lifetime.signal.aborted || !pendingRequests.has(requestId)) {
            return {
              ok: false,
              requestId,
              code: 'SECRET_REQUEST_NOT_FOUND',
              message: 'This secret input request is no longer active.',
            };
          }
          const rawVal = valuesById.get(field.id) ?? '';
          try {
            await creds.set(ref, rawVal);
          } catch {
            if (lifetime.signal.aborted || !pendingRequests.has(requestId)) {
              return {
                ok: false,
                requestId,
                code: 'SECRET_REQUEST_NOT_FOUND',
                message: 'This secret input request is no longer active.',
              };
            }
            return {
              ok: false,
              requestId,
              code: 'SECRET_CREDENTIAL_WRITE_FAILED',
              message: `Failed to store credential reference "${ref}".`,
            };
          }
          secretsResult[field.id] = { mode: 'credential', credentialRef: ref, saved: true };
        }
        if (lifetime.signal.aborted || !pendingRequests.has(requestId)) {
          return {
            ok: false,
            requestId,
            code: 'SECRET_REQUEST_NOT_FOUND',
            message: 'This secret input request is no longer active.',
          };
        }
      } else {
        for (const field of nonEmptySecretFields) {
          const rawVal = valuesById.get(field.id) ?? '';
          const issued = ephemeralStore.issue({
            sessionId: record.view.sessionId,
            fieldId: field.id,
            label: field.label,
            value: rawVal,
            singleUse: request.singleUse === true,
          });
          secretsResult[field.id] = {
            mode: 'ephemeral',
            handle: issued.handle,
            singleUse: issued.singleUse,
          };
        }
      }

      for (const field of record.view.fields) {
        if (field.secret) continue;
        const val = (valuesById.get(field.id) ?? '').trim();
        if (val.length > 0) plainResult[field.id] = val;
      }

      committedProvided = true;
      pendingRequests.delete(requestId);
      broadcast();
      record.resolve({
        status: 'provided',
        requestId,
        secrets: secretsResult,
        ...(Object.keys(plainResult).length > 0 ? { fields: plainResult } : {}),
      });
      return { ok: true, requestId, status: 'provided' };
    } finally {
      record.committing = false;
      record.busy = false;
      if (!committedProvided && record.deferredCancel && pendingRequests.has(requestId)) {
        const reason = record.deferredCancel;
        pendingRequests.delete(requestId);
        broadcast();
        record.resolve({ status: 'cancelled', requestId, reason });
      }
    }
  }

  async function rejectRequest(request: SecretRejectRequest): Promise<SecretRejectResponse> {
    const requestId = typeof request?.requestId === 'string' ? request.requestId.trim() : '';
    const record = pendingRequests.get(requestId);
    if (!record) {
      return {
        ok: false,
        requestId,
        code: 'SECRET_REQUEST_NOT_FOUND',
        message: 'This secret input request is no longer active.',
      };
    }
    if (record.busy) {
      return {
        ok: false,
        requestId,
        code: 'SECRET_REQUEST_BUSY',
        message: 'Submission is already in progress.',
      };
    }
    pendingRequests.delete(requestId);
    broadcast();
    record.resolve({ status: 'cancelled', requestId, reason: 'user_declined' });
    return { ok: true, requestId, status: 'cancelled' };
  }

  async function inspectCredentialRef(rawRef: string): Promise<SecretInspectRefResponse> {
    const ref = typeof rawRef === 'string' ? rawRef.trim() : '';
    if (!ref || !SECRET_POSIX_REF_RE.test(ref)) {
      return { ref, valid: false, configured: false, writable: false };
    }
    const preset = deps.managedPresets().find((item) => item.refs.includes(ref));
    const creds = deps.credentials();
    if (!creds || typeof creds.describe !== 'function' || typeof creds.set !== 'function') {
      return {
        ref,
        valid: true,
        configured: false,
        writable: false,
        ...(preset ? { managedPresetId: preset.id } : {}),
      };
    }
    try {
      const info = await creds.describe(ref);
      return {
        ref,
        valid: true,
        configured: info?.configured === true,
        writable: info?.writable === true,
        ...(preset ? { managedPresetId: preset.id } : {}),
      };
    } catch {
      return {
        ref,
        valid: true,
        configured: false,
        writable: false,
        ...(preset ? { managedPresetId: preset.id } : {}),
      };
    }
  }

  function clearSession(sessionId: string): void {
    sessionGenerations.set(sessionId, (sessionGenerations.get(sessionId) ?? 0) + 1);
    let changed = false;
    for (const [requestId, record] of pendingRequests) {
      if (record.view.sessionId === sessionId) {
        if (record.committing) {
          record.deferredCancel = 'aborted';
          continue;
        }
        pendingRequests.delete(requestId);
        record.resolve({ status: 'cancelled', requestId, reason: 'aborted' });
        changed = true;
      }
    }
    ephemeralStore.clearSession(sessionId);
    if (changed) broadcast();
  }

  function dispose(): void {
    lifetime.abort(new Error('Secret input service disposed'));
    for (const [requestId, record] of pendingRequests) {
      pendingRequests.delete(requestId);
      record.resolve({ status: 'cancelled', requestId, reason: 'aborted' });
    }
    for (const wake of subscribers) {
      try {
        wake();
      } catch {
        // Ignore cleanup wake failures.
      }
    }
    subscribers.clear();
    ephemeralStore.dispose();
  }

  return {
    ephemeralStore,
    activeStreamCount: () => subscribers.size,
    followRequests,
    requestSecret,
    submitRequest,
    rejectRequest,
    inspectCredentialRef,
    clearSession,
    dispose,
  };
}
