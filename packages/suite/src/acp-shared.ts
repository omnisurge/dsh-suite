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

/** Append or update a bounded ACP step entry in place. */
export function pushBoundedStep(
  steps: AcpStepEntry[],
  step: AcpStepEntry,
  maxSteps = ACP_MAX_STEPS,
): void {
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
