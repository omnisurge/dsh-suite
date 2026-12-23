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
  readonly newStep?: boolean;
  /** True when projecting this frame changed the visible step content (ignores repeat snapshots). */
  readonly changed?: boolean;
  readonly status?: AcpStepEntry['status'];
  /** The step id this frame resolved to; used to count distinct steps per turn. */
  readonly stepId?: string;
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

  const nextStep: AcpStepEntry = {
    id: callId,
    status,
    kind: stepKind,
    detail,
    startedAt,
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  };
  const changed = !existing
    || existing.status !== nextStep.status
    || existing.kind !== nextStep.kind
    || existing.detail !== nextStep.detail
    || existing.startedAt !== nextStep.startedAt
    || existing.elapsedMs !== nextStep.elapsedMs;
  pushBoundedStep(options.steps, nextStep, maxSteps, options.seenStepIds);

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
    newStep: !existing,
    changed,
    status,
    stepId: callId,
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

/**
 * ADR-167 Phase A turn lifecycle. A turn is owned by exactly one instance:
 *
 *   preparing -> running -> cancelling -> settled | abandoned -> released
 *
 * Cancellation is idempotent: the wire effects (stop streaming, deactivate the MCP bridge,
 * settle pending permissions, send one session/cancel) run exactly once, and the original
 * session/prompt RPC retains its pending entry for a bounded grace window so a healthy
 * adapter can still answer with stopReason cancelled. Only a grace timeout (or an explicit
 * forced stop) aborts the RPC; a late ACK is never fabricated by this module.
 */
export type AcpTurnPhase = 'preparing' | 'running' | 'cancelling' | 'settled' | 'abandoned' | 'released';

export type AcpTurnCancelReason = 'stop' | 'consumer' | 'steer' | 'steer-failure' | 'switch' | 'dispose';

export type AcpTurnPromptOutcome = 'cancelled' | 'normal' | 'rejected' | 'transport';

export type AcpTurnCancelOutcomeKind =
  | 'pre-dispatch'
  | 'ack-cancelled'
  | 'normal-terminal'
  | 'rpc-rejected'
  | 'transport'
  | 'timeout'
  | 'forced';

export interface AcpTurnCancelOutcome {
  readonly reason: AcpTurnCancelReason;
  readonly kind: AcpTurnCancelOutcomeKind;
  /** Epoch millis when the idempotent cancel began, or null when the turn was never cancelled. */
  readonly cancelRequestedAt: number | null;
  /** Time between session/cancel and a stopReason cancelled ACK; null when not observed. */
  readonly ackLatencyMs: number | null;
  /** Grace window that was granted to the adapter, in millis. */
  readonly graceMs: number;
  /** A forced stop aborted the RPC before the grace window elapsed. */
  readonly forced: boolean;
}

export interface AcpTurnCancelOptions {
  readonly graceMs: number;
  /** Abort the prompt RPC immediately instead of waiting for the grace window. */
  readonly force?: boolean;
}

export interface AcpTurnOwnerOptions {
  /** Idempotent wire side effects: stop output, deactivate bridge, cancel permissions, send session/cancel once. */
  readonly onCancel: (reason: AcpTurnCancelReason) => void;
  /** Called once when the grace window expires (or a forced stop is requested) to abort the RPC pending entry. */
  readonly onGraceTimeout: (reason: AcpTurnCancelReason) => void;
  readonly now?: () => number;
  readonly onPhaseChange?: (phase: AcpTurnPhase, previous: AcpTurnPhase) => void;
}

export interface AcpTurnOwner {
  readonly phase: AcpTurnPhase;
  readonly cancelReason: AcpTurnCancelReason | null;
  readonly cancelled: boolean;
  readonly terminal: boolean;
  /** Resolves when the turn reaches a terminal phase; null when the turn never needed cancellation. */
  readonly completion: Promise<AcpTurnCancelOutcome | null>;
  markRunning(): void;
  cancelOnce(reason: AcpTurnCancelReason, options: AcpTurnCancelOptions): Promise<AcpTurnCancelOutcome | null>;
  /** Record the transport fact of the original session/prompt RPC. Safe to call after a grace timeout. */
  markPromptSettled(outcome: AcpTurnPromptOutcome): void;
  settle(): void;
  release(): void;
}

const ACP_TURN_TERMINAL_PHASES: ReadonlySet<AcpTurnPhase> = new Set(['settled', 'abandoned', 'released']);

export function createAcpTurnOwner(options: AcpTurnOwnerOptions): AcpTurnOwner {
  const now = options.now ?? (() => Date.now());
  let phase: AcpTurnPhase = 'preparing';
  let cancelReason: AcpTurnCancelReason | null = null;
  let cancelRequestedAt: number | null = null;
  let graceMs = 0;
  let graceDeadline = 0;
  let forced = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let completionSettled = false;
  let resolveCompletion!: (value: AcpTurnCancelOutcome | null) => void;
  const completion = new Promise<AcpTurnCancelOutcome | null>((resolve) => {
    resolveCompletion = resolve;
  });

  const transition = (next: AcpTurnPhase): void => {
    if (next === phase) return;
    const previous = phase;
    phase = next;
    try {
      options.onPhaseChange?.(next, previous);
    } catch {
      // Observability must never break the turn.
    }
  };

  const clearGraceTimer = (): void => {
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  };

  const finish = (outcome: AcpTurnCancelOutcome | null): void => {
    clearGraceTimer();
    if (completionSettled) return;
    completionSettled = true;
    resolveCompletion(outcome);
  };

  const armGraceTimer = (): void => {
    clearGraceTimer();
    const remaining = Math.max(0, graceDeadline - now());
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (phase !== 'cancelling') return;
      forced = true;
      transition('abandoned');
      try {
        options.onGraceTimeout(cancelReason ?? 'stop');
      } catch {
        // The hard abort path must not throw into the timer.
      }
      finish({
        reason: cancelReason ?? 'stop',
        kind: 'timeout',
        cancelRequestedAt,
        ackLatencyMs: null,
        graceMs,
        forced: true,
      });
    }, remaining);
    graceTimer.unref?.();
  };

  return {
    get phase() {
      return phase;
    },
    get cancelReason() {
      return cancelReason;
    },
    get cancelled() {
      return cancelReason !== null;
    },
    get terminal() {
      return ACP_TURN_TERMINAL_PHASES.has(phase);
    },
    completion,
    markRunning(): void {
      if (phase === 'preparing') transition('running');
    },
    cancelOnce(reason, cancelOptions): Promise<AcpTurnCancelOutcome | null> {
      if (ACP_TURN_TERMINAL_PHASES.has(phase)) {
        return completion;
      }
      if (phase === 'preparing') {
        cancelReason = reason;
        cancelRequestedAt = now();
        graceMs = Math.max(0, cancelOptions.graceMs);
        transition('cancelling');
        try {
          options.onCancel(reason);
        } catch {
          // Cancellation effects are best-effort; the lifecycle still settles.
        }
        transition('abandoned');
        finish({
          reason,
          kind: 'pre-dispatch',
          cancelRequestedAt,
          ackLatencyMs: null,
          graceMs,
          forced: false,
        });
        return completion;
      }

      // phase === 'running' or already 'cancelling'.
      const isNewCancel = phase === 'running';
      if (isNewCancel) {
        cancelReason = reason;
        cancelRequestedAt = now();
        graceMs = Math.max(0, cancelOptions.graceMs);
        graceDeadline = (cancelRequestedAt ?? now()) + graceMs;
        transition('cancelling');
        try {
          options.onCancel(reason);
        } catch {
          // Keep settling even if a wire effect failed.
        }
      } else {
        // Idempotent second cancel (typically a Stop after a steer handoff): keep the first
        // reason for observability, but honor a shorter grace window and forced escalation.
        const requestedGrace = Math.max(0, cancelOptions.graceMs);
        const requestedDeadline = now() + requestedGrace;
        if (requestedDeadline < graceDeadline) {
          graceMs = requestedGrace;
          graceDeadline = requestedDeadline;
        }
        if (reason === 'stop' && cancelReason !== 'stop') {
          cancelReason = 'stop';
        }
      }

      if (cancelOptions.force) {
        forced = true;
        transition('abandoned');
        try {
          options.onGraceTimeout(cancelReason ?? reason);
        } catch {
          // Forced abort is best-effort.
        }
        finish({
          reason: cancelReason ?? reason,
          kind: 'forced',
          cancelRequestedAt,
          ackLatencyMs: null,
          graceMs,
          forced: true,
        });
        return completion;
      }

      if (graceMs <= 0) {
        forced = true;
        transition('abandoned');
        try {
          options.onGraceTimeout(cancelReason ?? reason);
        } catch {
          // Hard abort is best-effort.
        }
        finish({
          reason: cancelReason ?? reason,
          kind: 'timeout',
          cancelRequestedAt,
          ackLatencyMs: null,
          graceMs,
          forced: true,
        });
        return completion;
      }

      armGraceTimer();
      return completion;
    },
    markPromptSettled(outcome: AcpTurnPromptOutcome): void {
      if (completionSettled) return;
      if (phase !== 'cancelling') {
        if (outcome === 'cancelled' || outcome === 'normal') {
          transition('settled');
        } else {
          transition('abandoned');
        }
        finish(null);
        return;
      }
      const latency = cancelRequestedAt === null ? null : Math.max(0, now() - cancelRequestedAt);
      switch (outcome) {
        case 'cancelled':
          transition('settled');
          finish({
            reason: cancelReason ?? 'stop',
            kind: 'ack-cancelled',
            cancelRequestedAt,
            ackLatencyMs: latency,
            graceMs,
            forced,
          });
          return;
        case 'normal':
          transition('settled');
          finish({
            reason: cancelReason ?? 'stop',
            kind: 'normal-terminal',
            cancelRequestedAt,
            ackLatencyMs: null,
            graceMs,
            forced,
          });
          return;
        case 'transport':
          transition('abandoned');
          finish({
            reason: cancelReason ?? 'stop',
            kind: 'transport',
            cancelRequestedAt,
            ackLatencyMs: null,
            graceMs,
            forced,
          });
          return;
        default:
          transition('abandoned');
          finish({
            reason: cancelReason ?? 'stop',
            kind: 'rpc-rejected',
            cancelRequestedAt,
            ackLatencyMs: null,
            graceMs,
            forced,
          });
      }
    },
    settle(): void {
      // A normal settle is a no-op once cancellation owns the outcome: the completion must
      // stay pending until the adapter ACK, a transport failure, or the grace timeout.
      if (ACP_TURN_TERMINAL_PHASES.has(phase) || phase === 'cancelling') return;
      transition('settled');
      finish(null);
    },
    release(): void {
      clearGraceTimer();
      finish(null);
      transition('released');
    },
  };
}
