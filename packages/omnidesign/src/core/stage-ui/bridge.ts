import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { formatPatchSummary, type DesignPatch, type DesignSession, type DesignSessionSummary } from '../schema.js';

export interface HostCapabilities {
  canUpdateModelContext: boolean;
  canSendMessage: boolean;
  canCopyPrompt: boolean;
  canSubmitReview: boolean;
  canPersist: boolean;
}

export interface SessionRevisionCheck {
  sessionId: string | null;
  revision: number | null;
  updatedAt: string | null;
  sessions: DesignSessionSummary[];
}

export interface SavePatchResult {
  patch: DesignPatch;
  sessionRevision?: number;
}

export interface BridgeHandlers {
  onSession: (session: DesignSession | null, sessions: DesignSessionSummary[]) => void;
  onSessionList: (sessions: DesignSessionSummary[]) => void;
  onTheme: (theme: 'light' | 'dark') => void;
  onReviewWaiting: (waitingSessionIds: string[]) => void;
  onCapabilities: (caps: HostCapabilities) => void;
}

export interface StageHostBridge {
  readonly hostKind: 'antigravity' | 'dsh' | 'standalone';
  getCapabilities(): HostCapabilities;
  connect(handlers: BridgeHandlers): Promise<void>;
  loadSession(sessionId?: string): Promise<{ session: DesignSession | null; sessions: DesignSessionSummary[] }>;
  checkRevision?(sessionId?: string): Promise<SessionRevisionCheck>;
  savePatch(sessionId: string, patch: DesignPatch & { expectedRevision?: number }): Promise<SavePatchResult | null>;
  updateModelContext(session: DesignSession, patch: DesignPatch): Promise<void>;
  sendMessage(session: DesignSession, patch: DesignPatch): Promise<void>;
  submitReview(sessionId: string, patch: DesignPatch): Promise<void>;
  copyText(text: string): Promise<boolean>;
}

declare global {
  interface Window {
    __OMNIDESIGN_HOST__?: 'dsh' | 'antigravity' | 'standalone';
    __OMNIDESIGN_INITIAL_SESSION__?: DesignSession | null;
    __OMNIDESIGN_STAGE_TEMPLATE__?: { css: string; js: string; runtimeJs: string };
    __OMNIDESIGN_POLL_MS__?: number;
  }
}

function extractToolErrorText(res: { isError?: boolean; content?: Array<{ type?: string; text?: string }> }): string {
  const parts = Array.isArray(res.content)
    ? res.content
        .map((c) => (c && typeof c.text === 'string' ? c.text.trim() : ''))
        .filter(Boolean)
    : [];
  return parts.join('\n') || 'MCP tool returned isError=true';
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below for sandboxed frames without clipboard-write permission.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

declare const __OMNIDESIGN_VERSION__: string | undefined;

const BRIDGE_VERSION =
  typeof __OMNIDESIGN_VERSION__ === 'string' && __OMNIDESIGN_VERSION__.trim()
    ? __OMNIDESIGN_VERSION__.trim()
    : '0.2.1';

function createAntigravityBridge(): StageHostBridge {
  const app = new App({ name: 'OmniDesign', version: BRIDGE_VERSION }, {});
  let caps: HostCapabilities = {
    canUpdateModelContext: false,
    canSendMessage: false,
    canCopyPrompt: true,
    canSubmitReview: false,
    canPersist: true,
  };
  let handlers: BridgeHandlers | null = null;

  const extractPayload = async (result: { structuredContent?: Record<string, unknown> }) => {
    const sc = result?.structuredContent;
    if (!sc || typeof sc !== 'object') return;
    if (sc.loadViaAppTool === true) {
      const targetId =
        sc.session && typeof sc.session === 'object' && typeof (sc.session as { id?: unknown }).id === 'string'
          ? ((sc.session as { id: string }).id)
          : undefined;
      const loaded = await loadSession(targetId);
      handlers?.onSession(loaded.session, loaded.sessions);
      return;
    }
    const sessions = Array.isArray(sc.sessions) ? (sc.sessions as DesignSessionSummary[]) : [];
    if ('session' in sc) {
      handlers?.onSession((sc.session as DesignSession | null) ?? null, sessions);
    } else if (sessions.length > 0) {
      handlers?.onSessionList(sessions);
    }
  };

  const loadSession = async (
    sessionId?: string,
  ): Promise<{ session: DesignSession | null; sessions: DesignSessionSummary[] }> => {
    const res = await app.callServerTool({
      name: 'app_load_session',
      arguments: sessionId ? { sessionId } : {},
    });
    if (res.isError) {
      throw new Error(extractToolErrorText(res as { isError?: boolean; content?: Array<{ text?: string }> }));
    }
    const sc = (res.structuredContent ?? {}) as {
      session?: DesignSession | null;
      sessions?: DesignSessionSummary[];
    };
    return {
      session: sc.session ?? null,
      sessions: Array.isArray(sc.sessions) ? sc.sessions : [],
    };
  };

  return {
    hostKind: 'antigravity',
    getCapabilities: () => caps,
    async connect(nextHandlers) {
      handlers = nextHandlers;

      app.ontoolresult = (result) => {
        void extractPayload(result as { structuredContent?: Record<string, unknown> });
      };

      app.onhostcontextchanged = (ctx) => {
        if (ctx.theme) {
          applyDocumentTheme(ctx.theme);
          if (ctx.theme === 'light' || ctx.theme === 'dark') {
            handlers?.onTheme(ctx.theme);
          }
        }
        if (ctx.styles?.variables) {
          applyHostStyleVariables(ctx.styles.variables);
        }
      };

      await app.connect();

      const hostCaps = app.getHostCapabilities();
      caps = {
        canUpdateModelContext: Boolean(hostCaps?.updateModelContext),
        canSendMessage: Boolean(hostCaps?.message),
        canCopyPrompt: true,
        canSubmitReview: false,
        canPersist: Boolean(hostCaps?.serverTools),
      };
      handlers.onCapabilities(caps);

      const ctx = app.getHostContext();
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
        if (ctx.theme === 'light' || ctx.theme === 'dark') {
          handlers.onTheme(ctx.theme);
        }
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    },
    loadSession,
    async checkRevision(sessionId?: string): Promise<SessionRevisionCheck> {
      const res = await app.callServerTool({
        name: 'app_check_revision',
        arguments: sessionId ? { sessionId } : {},
      });
      if (res.isError) {
        throw new Error(extractToolErrorText(res as { isError?: boolean; content?: Array<{ text?: string }> }));
      }
      const sc = (res.structuredContent ?? {}) as Partial<SessionRevisionCheck>;
      return {
        sessionId: typeof sc.sessionId === 'string' ? sc.sessionId : null,
        revision: typeof sc.revision === 'number' ? sc.revision : null,
        updatedAt: typeof sc.updatedAt === 'string' ? sc.updatedAt : null,
        sessions: Array.isArray(sc.sessions) ? sc.sessions : [],
      };
    },
    async savePatch(sessionId, patch) {
      const res = await app.callServerTool({
        name: 'app_save_patch',
        arguments: { sessionId, patch },
      });
      if (res.isError) {
        throw new Error(extractToolErrorText(res as { isError?: boolean; content?: Array<{ text?: string }> }));
      }
      const sc = (res.structuredContent ?? {}) as { patch?: DesignPatch; sessionRevision?: number };
      return sc.patch
        ? {
            patch: sc.patch,
            ...(typeof sc.sessionRevision === 'number' ? { sessionRevision: sc.sessionRevision } : {}),
          }
        : null;
    },
    async updateModelContext(session, patch) {
      const summary = formatPatchSummary(session, patch);
      const res = await app.updateModelContext({
        content: [
          {
            type: 'text',
            text: `${summary}\n\n\`\`\`json\n${JSON.stringify(patch, null, 2)}\n\`\`\``,
          },
        ],
      });
      if ((res as { isError?: boolean } | undefined)?.isError) {
        throw new Error(extractToolErrorText(res as { isError?: boolean; content?: Array<{ text?: string }> }));
      }
    },
    async sendMessage(session, patch) {
      const summary = formatPatchSummary(session, patch);
      const res = await app.sendMessage({
        role: 'user',
        content: [
          {
            type: 'text',
            text: `请根据以下 OmniDesign 评审变更同步更新设计/实现（会话 ${session.id}，可直接调用 \`omnidesign_get_patch\` 获取完整 JSON）：\n\n${summary}`,
          },
        ],
      });
      if ((res as { isError?: boolean } | undefined)?.isError) {
        throw new Error(extractToolErrorText(res as { isError?: boolean; content?: Array<{ text?: string }> }));
      }
    },
    async submitReview() {
      // Unused on Antigravity surface.
    },
    copyText: copyToClipboard,
  };
}

function createDshBridge(): StageHostBridge {
  let reqSeq = 0;
  const pending = new Map<string, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
  let handlers: BridgeHandlers | null = null;
  let caps: HostCapabilities = {
    canUpdateModelContext: false,
    canSendMessage: false,
    canCopyPrompt: true,
    canSubmitReview: false,
    canPersist: true,
  };

  const rpc = <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const id = `od-${++reqSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`DSH bridge timeout: ${method}`));
        }
      }, 15000);
      pending.set(id, {
        resolve: (val) => {
          window.clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          window.clearTimeout(timer);
          reject(err);
        },
      });
      window.parent.postMessage({ type: 'od-dsh:req', id, method, params }, '*');
    });
  };

  return {
    hostKind: 'dsh',
    getCapabilities: () => caps,
    async connect(nextHandlers) {
      handlers = nextHandlers;
      window.addEventListener('message', (ev) => {
        if (ev.source !== window.parent) return;
        const msg = ev.data as {
          type?: string;
          id?: string;
          ok?: boolean;
          value?: unknown;
          error?: string;
          session?: DesignSession | null;
          sessions?: DesignSessionSummary[];
          theme?: 'light' | 'dark';
          waitingSessionIds?: string[];
        } | null;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'od-dsh:res' && typeof msg.id === 'string') {
          const entry = pending.get(msg.id);
          if (!entry) return;
          pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg.value);
          else entry.reject(new Error(msg.error || 'DSH RPC error'));
          return;
        }
        if (msg.type === 'od-dsh:push') {
          if (msg.theme === 'light' || msg.theme === 'dark') {
            handlers?.onTheme(msg.theme);
          }
          if (Array.isArray(msg.waitingSessionIds)) {
            caps = { ...caps, canSubmitReview: msg.waitingSessionIds.length > 0 };
            handlers?.onCapabilities(caps);
            handlers?.onReviewWaiting(msg.waitingSessionIds);
          }
          if ('session' in msg) {
            handlers?.onSession(msg.session ?? null, Array.isArray(msg.sessions) ? msg.sessions : []);
          } else if (Array.isArray(msg.sessions)) {
            handlers?.onSessionList(msg.sessions);
          }
        }
      });

      handlers.onCapabilities(caps);
      const initState = await rpc<{
        session: DesignSession | null;
        sessions: DesignSessionSummary[];
        theme?: 'light' | 'dark';
        waitingSessionIds?: string[];
      }>('init');

      if (initState.theme === 'light' || initState.theme === 'dark') {
        handlers.onTheme(initState.theme);
      }
      if (Array.isArray(initState.waitingSessionIds)) {
        caps = { ...caps, canSubmitReview: initState.waitingSessionIds.length > 0 };
        handlers.onCapabilities(caps);
        handlers.onReviewWaiting(initState.waitingSessionIds);
      }
      handlers.onSession(initState.session ?? null, initState.sessions ?? []);
    },
    loadSession(sessionId) {
      return rpc('loadSession', sessionId ? { sessionId } : {});
    },
    async savePatch(sessionId, patch) {
      const res = await rpc<{ patch?: DesignPatch }>('savePatch', { sessionId, patch });
      return res?.patch ? { patch: res.patch } : null;
    },
    async updateModelContext() {},
    async sendMessage() {},
    async submitReview(sessionId, patch) {
      await rpc('submitReview', { sessionId, patch });
    },
    copyText: copyToClipboard,
  };
}

function createStandaloneBridge(): StageHostBridge {
  const initial = window.__OMNIDESIGN_INITIAL_SESSION__ ?? null;
  const caps: HostCapabilities = {
    canUpdateModelContext: false,
    canSendMessage: false,
    canCopyPrompt: true,
    canSubmitReview: false,
    canPersist: false,
  };
  return {
    hostKind: 'standalone',
    getCapabilities: () => caps,
    async connect(handlers) {
      handlers.onCapabilities(caps);
      const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
      handlers.onTheme(dark ? 'dark' : 'light');
      handlers.onSession(initial, initial ? [{
        id: initial.id,
        title: initial.title,
        variantCount: initial.variants.length,
        editCount: initial.patch.edits.length,
        unresolvedCommentCount: initial.patch.comments.filter((c) => !c.resolved).length,
        selectedVariantId: initial.patch.selectedVariantId,
        updatedAt: initial.updatedAt,
        revision: initial.revision,
      }] : []);
    },
    async loadSession() {
      return { session: initial, sessions: [] };
    },
    async savePatch(_sessionId, patch) {
      return { patch };
    },
    async updateModelContext() {},
    async sendMessage() {},
    async submitReview() {},
    copyText: copyToClipboard,
  };
}

export function createHostBridge(): StageHostBridge {
  if (window.__OMNIDESIGN_HOST__ === 'dsh') {
    return createDshBridge();
  }
  if (window.__OMNIDESIGN_INITIAL_SESSION__ !== undefined) {
    return createStandaloneBridge();
  }
  if (window.parent !== window) {
    return createAntigravityBridge();
  }
  return createStandaloneBridge();
}
