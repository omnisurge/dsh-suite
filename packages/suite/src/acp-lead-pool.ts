import { AcpClientConnection, type AcpLaunchEnvironment } from './acp-protocol.js';
import { acpConnectionOptions, apiKeyMethod } from './acp-runtime.js';
import {
  ACP_LEAD_CHILD_IDLE_TTL_MS,
  ACP_LEAD_IDLE_TTL_MS,
  ACP_LEAD_MAX_LIVE_PROCESSES,
  ACP_LEAD_MAX_SESSIONS_PER_PROCESS,
  type AcpAgentConfig,
} from './acp-types.js';

export class AcpLeadError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message.startsWith(code) ? message : `${code}: ${message}`);
    this.name = 'AcpLeadError';
    this.code = code;
  }
}

export interface SharedProcessEntry {
  readonly poolKey: string;
  readonly conn: AcpClientConnection;
  readonly activeSessions: Set<string>;
  /** PID health, decoupled from any external acpSessionId health. */
  state: AcpProcessEntryState;
  lastUsedAt: number;
  closing: boolean;
  /** Kept in sync with state !== 'ready' for callers that predate the explicit state. */
  retired: boolean;
  disposeCloseListener: (() => void) | null;
}

export type AcpProcessEntryState = 'ready' | 'draining' | 'closed';

/** A process may accept a new session only while ready, alive and still writable (a transport failure leaves the
 * process running but every session on it unable to send another turn). */
export function isSharedProcessEntryReady(entry: SharedProcessEntry): boolean {
  return entry.state === 'ready' && !entry.retired && !entry.closing && entry.conn.isUsable;
}

interface PendingProcessStart {
  readonly promise: Promise<SharedProcessEntry>;
  readonly controller: AbortController;
  waiters: number;
  invalidated: boolean;
}

interface PoolSession {
  readonly turnActive: boolean;
  readonly configUpdateActive: number;
  readonly isChildSession: boolean;
  readonly conn: AcpClientConnection | null;
  readonly processEntry: SharedProcessEntry | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface ProcessPoolOptions<Session extends PoolSession> {
  readonly idleConnectionTtlMs?: number;
  readonly childIdleConnectionTtlMs?: number;
  readonly maxLiveProcesses?: number;
  readonly maxSessionsPerProcess?: number;
  readonly getProfileDir: () => string | null;
  readonly getLaunchEnvironment: () => AcpLaunchEnvironment | undefined;
  readonly getSession: (sessionId: string) => Session | undefined;
  readonly closeSessionConnection: (session: Session) => Promise<void>;
  readonly onUnexpectedClose: (session: Session) => void;
}

export function createAcpLeadProcessPool<Session extends PoolSession>(options: ProcessPoolOptions<Session>) {
  const { closeSessionConnection } = options;
  const idleConnectionTtlMs = options.idleConnectionTtlMs ?? ACP_LEAD_IDLE_TTL_MS;
  const childIdleConnectionTtlMs = options.childIdleConnectionTtlMs ?? ACP_LEAD_CHILD_IDLE_TTL_MS;
  const maxLiveProcesses = Math.max(1, options.maxLiveProcesses ?? ACP_LEAD_MAX_LIVE_PROCESSES);
  const maxSessionsPerProcess = Math.max(1, options.maxSessionsPerProcess ?? ACP_LEAD_MAX_SESSIONS_PER_PROCESS);
  const processPool = new Set<SharedProcessEntry>();
  const startingProcesses = new Map<string, PendingProcessStart>();
  let disposed = false;

  function clearIdleTimer(state: Session): void {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  function armIdleTimer(state: Session): void {
    clearIdleTimer(state);
    if (disposed || state.turnActive || state.configUpdateActive > 0 || !state.conn) return;
    const ttlMs = state.isChildSession ? childIdleConnectionTtlMs : idleConnectionTtlMs;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (disposed || state.turnActive || state.configUpdateActive > 0 || !state.conn) return;
      void closeSessionConnection(state);
    }, ttlMs);
    state.idleTimer.unref?.();
  }

  function retireSharedProcessEntry(entry: SharedProcessEntry): void {
    if (entry.state === 'closed') return;
    entry.state = 'draining';
    entry.retired = true;
    // Keep a draining entry in the pool until its last attached session leaves: co-resident
    // sessions finish their current turn, then migrate to a fresh PID on their next turn.
    if (entry.activeSessions.size === 0) {
      void closeSharedProcessEntry(entry);
    }
  }

  function closeSharedProcessEntry(entry: SharedProcessEntry): Promise<void> {
    if (entry.closing) {
      return entry.conn.close().catch(() => undefined);
    }
    entry.closing = true;
    entry.retired = true;
    entry.state = 'closed';
    processPool.delete(entry);
    entry.disposeCloseListener?.();
    entry.disposeCloseListener = null;
    entry.activeSessions.clear();
    return entry.conn.close().catch(() => undefined);
  }

  function isProcessEntryIdle(entry: SharedProcessEntry): boolean {
    for (const sid of entry.activeSessions) {
      const s = options.getSession(sid);
      if (s?.turnActive || (s?.configUpdateActive ?? 0) > 0) return false;
    }
    return true;
  }

  let evictionChain: Promise<void> = Promise.resolve();

  function evictIdleProcessesIfNeeded(): Promise<void> {
    const run = evictionChain.then(async () => {
      while (true) {
        const liveEntries = [...processPool].filter((entry) => !entry.closing && entry.conn.isAlive);
        const pendingSlots = Math.max(1, startingProcesses.size);
        if (liveEntries.length + pendingSlots <= maxLiveProcesses) return;
        const idleCandidates = liveEntries
          .filter((entry) => isProcessEntryIdle(entry))
          .sort((a, b) => {
            const aEmpty = a.activeSessions.size === 0 ? 0 : 1;
            const bEmpty = b.activeSessions.size === 0 ? 0 : 1;
            if (aEmpty !== bEmpty) return aEmpty - bEmpty;
            return a.lastUsedAt - b.lastUsedAt;
          });
        const victim = idleCandidates[0];
        if (!victim) return;
        const attachedIds = [...victim.activeSessions];
        if (attachedIds.length === 0) {
          await closeSharedProcessEntry(victim);
        } else {
          await Promise.allSettled(
            attachedIds.map((sid) => {
              const attached = options.getSession(sid);
              if (!attached || attached.processEntry !== victim) {
                victim.activeSessions.delete(sid);
                return Promise.resolve();
              }
              return closeSessionConnection(attached);
            }),
          );
          if (!victim.closing && victim.activeSessions.size === 0) {
            await closeSharedProcessEntry(victim);
          }
        }
      }
    });
    evictionChain = run.catch(() => undefined);
    return run;
  }

  function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  function findReusableProcessEntry(poolKey: string): SharedProcessEntry | null {
    let best: SharedProcessEntry | null = null;
    for (const entry of processPool) {
      if (!isSharedProcessEntryReady(entry)) continue;
      if (entry.poolKey !== poolKey) continue;
      if (entry.activeSessions.size >= maxSessionsPerProcess) continue;
      if (!best || entry.activeSessions.size < best.activeSessions.size) {
        best = entry;
      }
    }
    return best;
  }

  function startSharedProcess(
    poolKey: string,
    agentConfig: AcpAgentConfig,
    resolvedPath: string,
    cwd: string,
    secrets: Record<string, string>,
    onQuotaUpdate?: () => void,
  ): PendingProcessStart {
    const startController = new AbortController();
    const startPromise = (async (): Promise<SharedProcessEntry> => {
      // Yield a microtask so pendingRecord is visible in startingProcesses before eviction counts capacity.
      await Promise.resolve();
      await evictIdleProcessesIfNeeded();
      if (disposed || startController.signal.aborted) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }
      let owner: SharedProcessEntry | undefined;
      const conn = new AcpClientConnection({
        ...acpConnectionOptions(agentConfig, resolvedPath, cwd, secrets, options.getProfileDir(), options.getLaunchEnvironment()),
        onQuotaUpdate: onQuotaUpdate && (() => {
          if (!disposed && owner && isSharedProcessEntryReady(owner)) onQuotaUpdate();
        }),
      });
      try {
        await conn.start();
        if (disposed || startController.signal.aborted) {
          throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
        }
        const init = await conn.initialize({ signal: startController.signal });
        if (disposed || startController.signal.aborted) {
          throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
        }
        const methodId = apiKeyMethod(init, secrets);
        if (methodId) {
          await conn.authenticate(methodId, undefined, startController.signal);
          if (disposed || startController.signal.aborted) {
            throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
          }
        }
        const entry: SharedProcessEntry = {
          poolKey,
          conn,
          activeSessions: new Set<string>(),
          state: 'ready',
          lastUsedAt: Date.now(),
          closing: false,
          retired: false,
          disposeCloseListener: null,
        };
        entry.disposeCloseListener = conn.addUnexpectedCloseListener(() => {
          entry.closing = true;
          entry.retired = true;
          entry.state = 'closed';
          processPool.delete(entry);
          const attached = [...entry.activeSessions];
          entry.activeSessions.clear();
          for (const sid of attached) {
            const s = options.getSession(sid);
            if (!s || s.processEntry !== entry) continue;
            if (!s.turnActive) {
              options.onUnexpectedClose(s);
            }
          }
        });
        processPool.add(entry);
        owner = entry;
        return entry;
      } catch (err) {
        await conn.close().catch(() => undefined);
        throw err;
      }
    })();

    const pendingRecord: PendingProcessStart = {
      promise: startPromise,
      controller: startController,
      waiters: 0,
      invalidated: false,
    };
    startingProcesses.set(poolKey, pendingRecord);
    startPromise.finally(() => {
      if (startingProcesses.get(poolKey) === pendingRecord) {
        startingProcesses.delete(poolKey);
      }
    }).catch(() => undefined);

    return pendingRecord;
  }

  async function acquireSharedProcess(
    sessionId: string,
    poolKey: string,
    agentConfig: AcpAgentConfig,
    resolvedPath: string,
    cwd: string,
    secrets: Record<string, string>,
    signal?: AbortSignal,
    onQuotaUpdate?: () => void,
  ): Promise<SharedProcessEntry> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (disposed || signal?.aborted) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }
      const reusable = findReusableProcessEntry(poolKey);
      if (reusable) {
        reusable.activeSessions.add(sessionId);
        reusable.lastUsedAt = Date.now();
        return reusable;
      }

      const pending = startingProcesses.get(poolKey)
        ?? startSharedProcess(poolKey, agentConfig, resolvedPath, cwd, secrets, onQuotaUpdate);
      pending.waiters += 1;
      let settled = false;
      try {
        const entry = await raceWithAbort(pending.promise, signal);
        if (disposed || signal?.aborted) {
          throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
        }
        settled = true;
        if (isSharedProcessEntryReady(entry) && entry.activeSessions.size < maxSessionsPerProcess) {
          entry.activeSessions.add(sessionId);
          entry.lastUsedAt = Date.now();
          return entry;
        }
      } catch (err) {
        if (pending.invalidated && !disposed && !signal?.aborted) {
          continue;
        }
        throw err;
      } finally {
        pending.waiters -= 1;
        if (!settled && pending.waiters === 0) {
          pending.controller.abort();
        }
      }
    }

    throw new AcpLeadError('ACP_POOL_UNAVAILABLE', 'Unable to acquire an ACP process from the pool.');
  }

  async function invalidateAgent(agentId: string): Promise<void> {
    const prefix = `${agentId}\0`;
    const ops: Promise<unknown>[] = [];
    for (const [poolKey, pending] of [...startingProcesses.entries()]) {
      if (!poolKey.startsWith(prefix)) continue;
      pending.invalidated = true;
      startingProcesses.delete(poolKey);
      pending.controller.abort();
      ops.push(pending.promise);
    }
    for (const entry of [...processPool]) {
      if (!entry.poolKey.startsWith(prefix)) continue;
      const alreadyIdle = entry.activeSessions.size === 0;
      retireSharedProcessEntry(entry);
      if (alreadyIdle) ops.push(closeSharedProcessEntry(entry));
    }
    await Promise.allSettled(ops);
  }

  async function dispose(): Promise<void> {
    disposed = true;
    const pendingStarts = [...startingProcesses.values()];
    for (const pending of pendingStarts) {
      pending.controller.abort();
    }
    startingProcesses.clear();
    await Promise.allSettled([
      ...pendingStarts.map((pending) => pending.promise),
      ...[...processPool].map(closeSharedProcessEntry),
    ]);
  }

  return {
    acquireSharedProcess,
    retireSharedProcessEntry,
    closeSharedProcessEntry,
    raceWithAbort,
    clearIdleTimer,
    armIdleTimer,
    invalidateAgent,
    dispose,
  };
}
