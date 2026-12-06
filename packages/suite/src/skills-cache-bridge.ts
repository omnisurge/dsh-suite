/**
 * ADR-147: Controlled Host-side `skills/change` -> `plugin-manager/changed` cache-refresh bridge.
 *
 * Official `dsh-skill-filesystem` watches disk roots and emits `skills/change`, while
 * `dsh-api-remotes` does not forward `skills/change` to the browser. Meanwhile,
 * `dsh-client-ui-skill` clears all open sessions' `/` skill caches and lexicon on
 * `plugin-manager/changed`. This module bridges those two public events with strict
 * anti-loop, coalescing, and independent-switch guardrails (AGENTS §1.9 ③).
 */

export const DEFAULT_SKILL_CACHE_BRIDGE_DEBOUNCE_MS = 150;
export const DEFAULT_SKILL_CACHE_BRIDGE_MIN_INTERVAL_MS = 250;
export const DEFAULT_SKILL_CACHE_BRIDGE_SUPPRESS_EXTERNAL_MS = 500;

export interface SkillCacheBridgeContextLike {
  readonly get?: (name: string) => unknown;
  readonly on?: Function;
  readonly emit?: Function;
}

export interface SkillCacheBridgeOptions {
  readonly isEnabled: () => boolean;
  readonly debounceMs?: number;
  readonly minEmitIntervalMs?: number;
  readonly suppressAfterExternalMs?: number;
  readonly now?: () => number;
  readonly warn?: (message: string, detail?: Record<string, unknown>) => void;
}

export interface SkillCacheBridgeRuntimeStatus {
  readonly supported: boolean;
  readonly reason: string | null;
  readonly forwardedCount: number;
  readonly lastForwardedAt: string | null;
}

export interface SkillCacheBridgeHandle {
  status(): SkillCacheBridgeRuntimeStatus;
  cancelPending(): void;
  dispose(): void;
}

function clampNonNegativeMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function attachSkillCacheBridge(
  ctx: SkillCacheBridgeContextLike | null | undefined,
  options: SkillCacheBridgeOptions,
): SkillCacheBridgeHandle {
  if (!ctx || typeof ctx.on !== 'function' || typeof ctx.emit !== 'function') {
    return {
      status: () => ({
        supported: false,
        reason: 'EVENT_BUS_UNAVAILABLE',
        forwardedCount: 0,
        lastForwardedAt: null,
      }),
      cancelPending: () => {},
      dispose: () => {},
    };
  }

  const debounceMs = clampNonNegativeMs(options.debounceMs, DEFAULT_SKILL_CACHE_BRIDGE_DEBOUNCE_MS);
  const minEmitIntervalMs = clampNonNegativeMs(options.minEmitIntervalMs, DEFAULT_SKILL_CACHE_BRIDGE_MIN_INTERVAL_MS);
  const suppressAfterExternalMs = clampNonNegativeMs(
    options.suppressAfterExternalMs,
    DEFAULT_SKILL_CACHE_BRIDGE_SUPPRESS_EXTERNAL_MS,
  );
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  let disposed = false;
  let emittingSelf = false;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let lastExternalPmChangedAt: number | null = null;
  let lastSelfEmitAt: number | null = null;
  let forwardedCount = 0;
  let lastForwardedAt: string | null = null;

  const isSupported = (): boolean => {
    try {
      return typeof ctx.get === 'function' && ctx.get('skills') !== undefined;
    } catch {
      return false;
    }
  };

  const safeIsEnabled = (): boolean => {
    try {
      return options.isEnabled() === true;
    } catch (error) {
      options.warn?.('skills cache bridge failed reading enabled state', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };

  const clearPendingTimer = (): void => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
  };

  const isSuppressedByExternal = (timestamp: number): boolean => (
    lastExternalPmChangedAt !== null
    && suppressAfterExternalMs > 0
    && timestamp - lastExternalPmChangedAt >= 0
    && timestamp - lastExternalPmChangedAt < suppressAfterExternalMs
  );

  const flushEmit = (): void => {
    pendingTimer = null;
    if (disposed || emittingSelf || !isSupported() || !safeIsEnabled()) {
      return;
    }
    const timestamp = now();
    if (isSuppressedByExternal(timestamp)) {
      return;
    }
    if (lastSelfEmitAt !== null && timestamp - lastSelfEmitAt >= 0 && timestamp - lastSelfEmitAt < minEmitIntervalMs) {
      const waitMs = Math.max(1, minEmitIntervalMs - (timestamp - lastSelfEmitAt));
      scheduleTimer(waitMs);
      return;
    }
    emittingSelf = true;
    try {
      lastSelfEmitAt = timestamp;
      ctx.emit!('plugin-manager/changed', { reason: 'plugin' });
      forwardedCount += 1;
      lastForwardedAt = new Date(timestamp).toISOString();
    } catch (error) {
      options.warn?.('skills cache bridge failed to emit plugin-manager/changed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      emittingSelf = false;
    }
  };

  const scheduleTimer = (delayMs: number): void => {
    clearPendingTimer();
    const timer = setTimeout(flushEmit, delayMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    pendingTimer = timer;
  };

  const disposePm = ctx.on('plugin-manager/changed', () => {
    if (disposed || emittingSelf) return;
    lastExternalPmChangedAt = now();
    clearPendingTimer();
  });

  const disposeSkills = ctx.on('skills/change', () => {
    if (disposed || emittingSelf || !isSupported() || !safeIsEnabled()) return;
    const timestamp = now();
    if (isSuppressedByExternal(timestamp)) return;
    const remainingMinInterval =
      lastSelfEmitAt !== null && timestamp - lastSelfEmitAt >= 0
        ? Math.max(0, minEmitIntervalMs - (timestamp - lastSelfEmitAt))
        : 0;
    const delayMs = Math.max(debounceMs, remainingMinInterval);
    scheduleTimer(delayMs);
  });

  return {
    status: () => {
      const supported = isSupported();
      return {
        supported,
        reason: supported ? null : 'SKILLS_SERVICE_MISSING',
        forwardedCount,
        lastForwardedAt,
      };
    },
    cancelPending: clearPendingTimer,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearPendingTimer();
      for (const cleanup of [disposeSkills, disposePm]) {
        if (typeof cleanup === 'function') {
          try {
            cleanup();
          } catch {
            // Isolate listener disposal failures during Host teardown.
          }
        }
      }
    },
  };
}
