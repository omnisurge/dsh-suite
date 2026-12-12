import { createHash } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { AcpPermissionEvaluation } from './acp-permission.js';
import { ACP_MAX_STEPS, type AcpStepEntry } from './acp-types.js';

/** Narrow an unknown value to a non-null, non-array record. */
export function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** Compute a stable short SHA-256 digest of a resolved secrets map for connection pooling. */
export function computeSecretsDigest(secrets: Readonly<Record<string, string>>): string {
  const keys = Object.keys(secrets).sort();
  if (keys.length === 0) return 'none';
  const hash = createHash('sha256');
  for (const key of keys) {
    hash.update(key);
    hash.update('\0');
    hash.update(secrets[key] ?? '');
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/** Compute a short deterministic SHA-256 digest for arbitrary text change detection. */
export function computeTextDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * Query whether DSH Agent Team mode is currently enabled for the given agent.
 * Shared single source of truth across Lead and Worker ACP services.
 */
export function isAgentTeamEnabled(
  ctx: Context | undefined,
  agent: unknown,
  defaultWhenUnavailable = false,
): boolean {
  const teams = typeof ctx?.get === 'function'
    ? (ctx.get('agentTeams' as never) as { isEnabled?: (caller: unknown) => boolean } | undefined)
    : undefined;
  if (!teams || typeof teams.isEnabled !== 'function' || !agent) {
    return defaultWhenUnavailable;
  }
  try {
    return teams.isEnabled(agent) === true;
  } catch {
    return false;
  }
}

export const ACP_MAX_SEEN_STEP_IDS = 2048;

/** Map raw ACP tool call status string to normalized UI step status. */
export function mapAcpToolStepStatus(raw: unknown): AcpStepEntry['status'] {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'completed' || s === 'done' || s === 'ok') return 'ok';
  if (s === 'failed' || s === 'error') return 'err';
  if (s === 'cancelled' || s === 'canceled') return 'warn';
  return 'running';
}

let nextAnonymousStepSeq = 0;

function allocateAnonymousStepId(seenStepIds: Set<string>): string {
  let candidate: string;
  do {
    nextAnonymousStepSeq += 1;
    candidate = `anon-step-${nextAnonymousStepSeq}`;
  } while (seenStepIds.has(candidate));
  return candidate;
}

function recordSeenStepId(seenStepIds: Set<string>, id: string, maxSeen = ACP_MAX_SEEN_STEP_IDS): void {
  if (!id || seenStepIds.has(id)) return;
  seenStepIds.add(id);
  if (seenStepIds.size > maxSeen) {
    const oldest = seenStepIds.values().next().value;
    if (oldest !== undefined) {
      seenStepIds.delete(oldest);
    }
  }
}

/** Append or update a bounded ACP step entry in place. */
export function pushBoundedStep(
  steps: AcpStepEntry[],
  step: AcpStepEntry,
  maxSteps = ACP_MAX_STEPS,
  seenStepIds?: Set<string>,
): void {
  if (seenStepIds) {
    recordSeenStepId(seenStepIds, step.id);
  }
  const idx = steps.findIndex((s) => s.id === step.id);
  if (idx >= 0) {
    steps[idx] = step;
    return;
  }
  steps.push(step);
  if (steps.length > maxSteps) {
    steps.splice(0, steps.length - maxSteps);
  }
}

export interface ApplyAcpToolCallUpdateOptions {
  readonly eventKind: 'tool_call' | 'tool_call_update';
  readonly rawUpdate: Readonly<Record<string, unknown>>;
  readonly steps: AcpStepEntry[];
  readonly seenStepIds: Set<string>;
  readonly redact: (text: string) => string;
  readonly sanitizeDisplayText: (text: string, maxChars: number) => string;
  readonly now?: number;
  readonly maxSteps?: number;
}

export interface ApplyAcpToolCallUpdateResult {
  readonly applied: boolean;
  readonly summary?: string;
}

/**
 * Project an ACP `tool_call` or `tool_call_update` payload onto the bounded step window.
 * Drops `tool_call_update` deltas targeting evicted/prior-turn step IDs as well as titleless
 * orphan `tool_call_update` frames, while always accepting brand-new `tool_call` invocations.
 */
export function applyAcpToolCallUpdate(
  options: ApplyAcpToolCallUpdateOptions,
): ApplyAcpToolCallUpdateResult {
  const now = options.now ?? Date.now();
  const maxSteps = options.maxSteps ?? ACP_MAX_STEPS;
  const explicitCallId = typeof options.rawUpdate.toolCallId === 'string'
    ? options.redact(options.rawUpdate.toolCallId).trim()
    : '';
  const existingIdx = explicitCallId
    ? options.steps.findIndex((s) => s.id === explicitCallId)
    : -1;
  let existing = existingIdx >= 0 ? options.steps[existingIdx] : undefined;
  const cleanTitle = options.sanitizeDisplayText(
    typeof options.rawUpdate.title === 'string' ? options.redact(options.rawUpdate.title) : '',
    120,
  );
  const cleanKind = options.sanitizeDisplayText(
    typeof options.rawUpdate.kind === 'string' ? options.redact(options.rawUpdate.kind) : '',
    24,
  );

  if (options.eventKind === 'tool_call' && existing && existing.status !== 'running') {
    options.steps.splice(existingIdx, 1);
    existing = undefined;
  }

  if (!existing && options.eventKind === 'tool_call_update') {
    if ((explicitCallId && options.seenStepIds.has(explicitCallId)) || !cleanTitle) {
      return { applied: false };
    }
  }

  const callId = explicitCallId || allocateAnonymousStepId(options.seenStepIds);
  const detail = cleanTitle || existing?.detail || '执行动作';
  const stepKind = cleanKind || existing?.kind || '步骤';
  const status = typeof options.rawUpdate.status === 'string' && options.rawUpdate.status.trim()
    ? mapAcpToolStepStatus(options.rawUpdate.status)
    : (existing?.status ?? 'running');
  const startedAt = existing?.startedAt ?? now;
  const elapsedMs = status === 'running'
    ? undefined
    : (existing?.status === status && existing.elapsedMs !== undefined
      ? existing.elapsedMs
      : Math.max(0, now - startedAt));

  pushBoundedStep(
    options.steps,
    {
      id: callId,
      status,
      kind: stepKind,
      detail,
      startedAt,
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    },
    maxSteps,
    options.seenStepIds,
  );

  let latestRunning: AcpStepEntry | undefined;
  for (let i = options.steps.length - 1; i >= 0; i -= 1) {
    if (options.steps[i].status === 'running') {
      latestRunning = options.steps[i];
      break;
    }
  }
  const summary = latestRunning
    ? latestRunning.detail
    : (existing?.status === 'running' || options.steps[options.steps.length - 1]?.id === callId ? detail : undefined);

  return {
    applied: true,
    ...(summary !== undefined ? { summary } : {}),
  };
}

/**
 * Redact all user-visible and audit fields of an ACP permission evaluation.
 * Shared across Lead and Worker so neither path leaks secrets in targetPath/commandLine/hardguardReason.
 */
export function redactPermissionEvaluation(
  rawEval: AcpPermissionEvaluation,
  redact: (text: string) => string,
): AcpPermissionEvaluation {
  return {
    ...rawEval,
    title: redact(rawEval.title),
    detail: redact(rawEval.detail),
    auditText: redact(rawEval.auditText),
    ...(rawEval.targetPath ? { targetPath: redact(rawEval.targetPath) } : {}),
    ...(rawEval.commandLine ? { commandLine: redact(rawEval.commandLine) } : {}),
    ...(rawEval.hardguardReason ? { hardguardReason: redact(rawEval.hardguardReason) } : {}),
  };
}
