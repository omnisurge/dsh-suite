import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OmniDesignValidationError,
  type DesignPatch,
  type DesignSession,
  type DesignSessionSummary,
  type OpenSessionInput,
  type PatchInput,
  type UpdateSessionInput,
  type ViewportWidthPreset,
} from '../../core/schema.js';
import { OmniDesignStore } from '../../core/store.js';
import { verifySessionStage, type VerifySessionReport, type VerifyTheme } from '../../core/verify.js';
import type { DshStateFrame } from './types.js';

export type { DshStateFrame };

interface PendingReviewWaiter {
  designSessionId: string;
  resolve: (result: { status: 'submitted' | 'timeout' | 'cancelled'; sessionId: string; patch: DesignPatch; summary: string }) => void;
  timer: NodeJS.Timeout | null;
  abortHandler?: () => void;
  signal?: AbortSignal;
  fallbackPatch: DesignPatch;
  fallbackSummary: string;
}

export class OmniDesignDshService {
  readonly store: OmniDesignStore;
  readonly appHtmlPath: string;
  private readonly chatToDesignSession = new Map<string, string>();
  private readonly waiters = new Map<string, Set<PendingReviewWaiter>>();
  private readonly listeners = new Set<(frame: DshStateFrame) => void>();
  private readonly disposeController = new AbortController();
  private disposed = false;

  constructor(options: { dataDir?: string; appHtmlPath?: string } = {}) {
    const dir = options.dataDir?.trim() || join(homedir(), '.dsh', 'omnidesign');
    this.appHtmlPath =
      options.appHtmlPath?.trim() ||
      resolve(dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'app.html');
    this.store = new OmniDesignStore({ dataDir: dir });
  }

  get disposeSignal(): AbortSignal {
    return this.disposeController.signal;
  }

  subscribe(listener: (frame: DshStateFrame) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private waitingSessionIds(): string[] {
    const out: string[] = [];
    for (const [sid, set] of this.waiters.entries()) {
      if (set.size > 0) out.push(sid);
    }
    return out;
  }

  private async emitState(
    type: DshStateFrame['type'],
    session: DesignSession | null,
    chatSessionId?: string,
  ): Promise<void> {
    const sessions = await this.store.listSessions();
    const waitingIds = this.waitingSessionIds();
    const frame: DshStateFrame = {
      type,
      ...(chatSessionId ? { chatSessionId } : {}),
      ...(session ? { sessionId: session.id, revision: session.revision } : { revision: 0 }),
      session,
      sessions,
      waitingReview: waitingIds.length > 0,
      waitingSessionIds: waitingIds,
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(frame);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  async snapshot(sessionId?: string, chatSessionId?: string): Promise<DshStateFrame> {
    const targetId = sessionId ?? (chatSessionId ? this.chatToDesignSession.get(chatSessionId) : undefined);
    const { session, sessions } = await this.store.loadSession(targetId);
    const waitingIds = this.waitingSessionIds();
    return {
      type: 'snapshot',
      ...(chatSessionId ? { chatSessionId } : {}),
      ...(session ? { sessionId: session.id, revision: session.revision } : { revision: 0 }),
      session,
      sessions,
      waitingReview: waitingIds.length > 0,
      waitingSessionIds: waitingIds,
    };
  }

  async open(
    input: OpenSessionInput = {},
    chatSessionId?: string,
  ): Promise<{ session: DesignSession | null; created: boolean; sessions: DesignSessionSummary[] }> {
    const res = await this.store.openSession(input);
    if (res.session && chatSessionId) {
      this.chatToDesignSession.set(chatSessionId, res.session.id);
    }
    await this.emitState('open', res.session, chatSessionId);
    return res;
  }

  async update(input: UpdateSessionInput, chatSessionId?: string): Promise<DesignSession> {
    const session = await this.store.updateSession(input);
    if (chatSessionId) {
      this.chatToDesignSession.set(chatSessionId, session.id);
    }
    await this.emitState('update', session, chatSessionId);
    return session;
  }

  async savePatch(
    sessionId: string,
    patchInput: PatchInput,
    chatSessionId?: string,
  ): Promise<{ session: DesignSession; patch: DesignPatch }> {
    const res = await this.store.savePatch(sessionId, patchInput);
    await this.emitState('patch', res.session, chatSessionId);
    return res;
  }

  async getPatch(
    sessionId?: string,
    chatSessionId?: string,
  ): Promise<{ session: DesignSession; patch: DesignPatch; summary: string }> {
    const effectiveId = sessionId ?? (chatSessionId ? this.chatToDesignSession.get(chatSessionId) : undefined);
    return this.store.getPatch(effectiveId);
  }

  async list(): Promise<DesignSessionSummary[]> {
    return this.store.listSessions();
  }

  async verify(options: {
    sessionId?: string;
    chatSessionId?: string;
    widths?: ViewportWidthPreset[];
    themes?: VerifyTheme[];
    checkControls?: boolean;
  } = {}): Promise<VerifySessionReport> {
    const effectiveId =
      options.sessionId ?? (options.chatSessionId ? this.chatToDesignSession.get(options.chatSessionId) : undefined);
    const { session } = await this.store.loadSession(effectiveId);
    if (!session) {
      throw new OmniDesignValidationError('SESSION_NOT_FOUND', 'No OmniDesign session found');
    }
    return verifySessionStage({
      session,
      appHtmlPath: this.appHtmlPath,
      widths: options.widths,
      themes: options.themes,
      checkControls: options.checkControls,
    });
  }

  async loadSession(
    sessionId?: string,
    chatSessionId?: string,
  ): Promise<{ session: DesignSession | null; sessions: DesignSessionSummary[] }> {
    const effectiveId = sessionId ?? (chatSessionId ? this.chatToDesignSession.get(chatSessionId) : undefined);
    return this.store.loadSession(effectiveId);
  }

  async waitReview(options: {
    sessionId?: string;
    chatSessionId?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{ status: 'submitted' | 'timeout' | 'cancelled'; sessionId: string; patch: DesignPatch; summary: string }> {
    const { session, patch, summary } = await this.getPatch(options.sessionId, options.chatSessionId);
    const designSessionId = session.id;

    if (this.disposed || options.signal?.aborted) {
      return { status: 'cancelled', sessionId: designSessionId, patch, summary };
    }

    const timeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? Math.max(500, Math.min(600_000, Math.round(options.timeoutMs)))
        : 300_000;

    return new Promise((resolve) => {
      const waiter: PendingReviewWaiter = {
        designSessionId,
        timer: null,
        signal: options.signal,
        resolve,
        fallbackPatch: patch,
        fallbackSummary: summary,
      };

      const cleanup = () => {
        if (waiter.timer !== null) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        if (waiter.signal && waiter.abortHandler) {
          waiter.signal.removeEventListener('abort', waiter.abortHandler);
        }
        const set = this.waiters.get(designSessionId);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this.waiters.delete(designSessionId);
        }
      };

      waiter.abortHandler = () => {
        cleanup();
        void this.store
          .getPatch(designSessionId)
          .then((latest) => {
            resolve({ status: 'cancelled', sessionId: designSessionId, patch: latest.patch, summary: latest.summary });
            void this.emitState('review-submit', latest.session, options.chatSessionId);
          })
          .catch(() => {
            resolve({ status: 'cancelled', sessionId: designSessionId, patch, summary });
          });
      };

      waiter.timer = setTimeout(() => {
        cleanup();
        void this.store
          .getPatch(designSessionId)
          .then((latest) => {
            resolve({ status: 'timeout', sessionId: designSessionId, patch: latest.patch, summary: latest.summary });
            void this.emitState('review-submit', latest.session, options.chatSessionId);
          })
          .catch(() => {
            resolve({ status: 'timeout', sessionId: designSessionId, patch, summary });
          });
      }, timeoutMs);

      if (options.signal) {
        options.signal.addEventListener('abort', waiter.abortHandler, { once: true });
      }

      let set = this.waiters.get(designSessionId);
      if (!set) {
        set = new Set();
        this.waiters.set(designSessionId, set);
      }
      set.add(waiter);

      void this.emitState('review-wait', session, options.chatSessionId);
    });
  }

  async submitReview(
    sessionId: string,
    patchInput?: PatchInput,
    chatSessionId?: string,
  ): Promise<{ session: DesignSession; patch: DesignPatch; summary: string; resolvedWaiters: number }> {
    if (patchInput) {
      await this.store.savePatch(sessionId, patchInput);
    }
    const latest = await this.store.getPatch(sessionId);
    const activeSet = this.waiters.get(latest.session.id);
    let resolvedWaiters = 0;

    if (activeSet) {
      for (const waiter of [...activeSet]) {
        if (waiter.timer !== null) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        if (waiter.signal && waiter.abortHandler) {
          waiter.signal.removeEventListener('abort', waiter.abortHandler);
        }
        activeSet.delete(waiter);
        resolvedWaiters += 1;
        waiter.resolve({
          status: 'submitted',
          sessionId: latest.session.id,
          patch: latest.patch,
          summary: latest.summary,
        });
      }
      if (activeSet.size === 0) this.waiters.delete(latest.session.id);
    }

    await this.emitState('review-submit', latest.session, chatSessionId);
    return { ...latest, resolvedWaiters };
  }

  dispose(): void {
    this.disposed = true;
    this.disposeController.abort();
    for (const [, set] of this.waiters.entries()) {
      for (const waiter of [...set]) {
        if (waiter.timer !== null) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        if (waiter.signal && waiter.abortHandler) {
          waiter.signal.removeEventListener('abort', waiter.abortHandler);
        }
        set.delete(waiter);
        waiter.resolve({
          status: 'cancelled',
          sessionId: waiter.designSessionId,
          patch: waiter.fallbackPatch,
          summary: waiter.fallbackSummary,
        });
      }
    }
    this.waiters.clear();
    this.listeners.clear();
  }
}

export { OmniDesignValidationError };
