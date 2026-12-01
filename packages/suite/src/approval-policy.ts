import type { Context } from '@deepseek-ai/cordis';

/** Minimal runtime surface of `@deepseek-ai/dsh-user-approval` used by Suite approval gates. */
export interface ApprovalServiceLike {
  request?: (req: unknown) => Promise<unknown>;
  effectivePolicy?: (session: unknown) => string;
}

interface SandboxPolicyServiceLike {
  resolve?: (request?: { session?: unknown }) => { mode?: unknown } | undefined;
}

interface PermissionPresetsServiceLike {
  current?: (session: unknown) => unknown;
}

/**
 * Closed routing decision for Suite approval-gated tools under the official DSH permission knobs:
 * - `'unavailable'`: missing approval service/request method, missing session, or policy read failure.
 * - `'disabled'`: `approval.effectivePolicy(session) === 'never'` outside verified non-`auto` `danger-full-access`.
 * - `'allow-full-access'`: session is verified in non-`auto` `danger-full-access` (`sandboxPolicy` mode is
 *   `'danger-full-access'`, `approval` policy is `'never'`, and `permissionPresets.current(session)` is not `'auto'`).
 * - `'ask'`: interactive approval is required via `tools/pre-execute` `{ kind: 'ask' }`.
 */
export type SessionApprovalGate =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'disabled' }
  | { readonly kind: 'allow-full-access' }
  | { readonly kind: 'ask' };

const MAX_SUBAGENT_ANCESTRY_DEPTH = 64;

interface SessionLookupAgentsLike {
  get?: (id: string) => { session?: unknown } | undefined;
}

interface SessionLookupSessionsLike {
  get?: (id: string) => unknown;
}

function getOptionalService<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as unknown as { get?: (serviceName: string) => unknown }).get;
  if (typeof getter !== 'function') return undefined;
  try {
    return getter.call(ctx, name) as T | undefined;
  } catch {
    return undefined;
  }
}

function nonEmptyTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isSubagentSession(session: unknown): boolean {
  if (!session || typeof session !== 'object') return false;
  const header = (session as { header?: unknown }).header;
  return Boolean(header && typeof header === 'object' && (header as Record<string, unknown>).origin === 'subagent');
}

function readSessionId(session: unknown): string | null {
  if (!session || typeof session !== 'object') return null;
  const record = session as Record<string, unknown>;
  const topId = nonEmptyTrimmedString(record.id);
  if (topId !== null) return topId;
  const header = record.header;
  if (!header || typeof header !== 'object') return null;
  return nonEmptyTrimmedString((header as Record<string, unknown>).id);
}

function readSubagentParentId(session: unknown): string | null {
  if (!session || typeof session !== 'object') return null;
  const header = (session as { header?: unknown }).header;
  if (!header || typeof header !== 'object') return null;
  return nonEmptyTrimmedString((header as Record<string, unknown>).parentSession);
}

function lookupSessionById(ctx: Context, sessionId: string): unknown {
  const agents = getOptionalService<SessionLookupAgentsLike>(ctx, 'agents');
  if (agents && typeof agents.get === 'function') {
    try {
      const fromAgent = agents.get(sessionId)?.session;
      if (fromAgent && typeof fromAgent === 'object') return fromAgent;
    } catch {
      // Fall through to sessions lookup.
    }
  }
  const sessions = getOptionalService<SessionLookupSessionsLike>(ctx, 'sessions');
  if (sessions && typeof sessions.get === 'function') {
    try {
      const fromSessions = sessions.get(sessionId);
      if (fromSessions && typeof fromSessions === 'object') return fromSessions;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function evaluateSingleSessionGate(ctx: Context, session: unknown): SessionApprovalGate {
  const approval = getOptionalService<ApprovalServiceLike>(ctx, 'approval');
  if (!approval || typeof approval.request !== 'function' || session === undefined || session === null) {
    return { kind: 'unavailable' };
  }

  let policy: string | undefined;
  if (typeof approval.effectivePolicy === 'function') {
    try {
      policy = approval.effectivePolicy(session);
    } catch {
      return { kind: 'unavailable' };
    }
  }

  if (policy !== 'never') {
    return { kind: 'ask' };
  }

  const sandboxPolicy = getOptionalService<SandboxPolicyServiceLike>(ctx, 'sandboxPolicy');
  if (!sandboxPolicy || typeof sandboxPolicy.resolve !== 'function') {
    return { kind: 'disabled' };
  }
  let resolvedSandboxMode: unknown;
  try {
    resolvedSandboxMode = sandboxPolicy.resolve({ session })?.mode;
  } catch {
    return { kind: 'disabled' };
  }
  if (resolvedSandboxMode !== 'danger-full-access') {
    return { kind: 'disabled' };
  }

  const permissionPresets = getOptionalService<PermissionPresetsServiceLike>(ctx, 'permissionPresets');
  if (permissionPresets !== undefined) {
    if (typeof permissionPresets.current !== 'function') {
      return { kind: 'disabled' };
    }
    let preset: unknown;
    try {
      preset = permissionPresets.current(session);
    } catch {
      return { kind: 'disabled' };
    }
    if (typeof preset !== 'string' || preset === 'auto') {
      return { kind: 'disabled' };
    }
  }

  return { kind: 'allow-full-access' };
}

/**
 * Resolve whether an approval-gated Suite tool should prompt (`ask`), auto-allow under official
 * Full Access (`allow-full-access`), or fail closed (`unavailable` / `disabled`).
 * Delegated subagents (`header.origin === 'subagent'`) fail closed unless every ancestor up to a
 * resolvable non-subagent root session also resolves to `'allow-full-access'`.
 */
export function resolveSessionApprovalGate(ctx: Context, session: unknown): SessionApprovalGate {
  const selfGate = evaluateSingleSessionGate(ctx, session);
  if (selfGate.kind !== 'allow-full-access' || !isSubagentSession(session)) {
    return selfGate;
  }

  // Delegated subagents always pin approval='never' (dsh-subagent), which strips custom presets like
  // danger-full-access+ask into preset='danger-full-access'/'custom'. Require the root session itself
  // to be resolvable and verified in Full Access before allowing prompt-free subagent execution.
  const visitedIds = new Set<string>();
  const selfId = readSessionId(session);
  if (selfId !== null) visitedIds.add(selfId);
  const visitedObjects = new WeakSet<object>();
  if (session && typeof session === 'object') visitedObjects.add(session);

  let current: unknown = session;
  for (let depth = 0; depth < MAX_SUBAGENT_ANCESTRY_DEPTH; depth += 1) {
    const parentId = readSubagentParentId(current);
    if (parentId === null || visitedIds.has(parentId)) {
      return { kind: 'disabled' };
    }
    visitedIds.add(parentId);
    const parentSession = lookupSessionById(ctx, parentId);
    if (!parentSession || typeof parentSession !== 'object' || visitedObjects.has(parentSession)) {
      return { kind: 'disabled' };
    }
    visitedObjects.add(parentSession);
    if (evaluateSingleSessionGate(ctx, parentSession).kind !== 'allow-full-access') {
      return { kind: 'disabled' };
    }
    if (!isSubagentSession(parentSession)) {
      return selfGate;
    }
    current = parentSession;
  }

  return { kind: 'disabled' };
}
