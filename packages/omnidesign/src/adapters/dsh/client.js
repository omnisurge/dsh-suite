import * as React from 'react';
import { TYPERT_REMOTE as REMOTE } from '__OMNIDESIGN_TYPERT_REMOTE__';

export const OMNIDESIGN_TAB_ID = 'omnisurge-omnidesign';
export const OMNIDESIGN_TAB_KIND = 'omnisurge-omnidesign';
const REMOTE_NAMESPACE = 'omnisurgeOmniDesign';

// Replaced at bundle time by scripts/build.mjs with dist/stage-ui/app.html content.
const STAGE_UI_HTML =
  typeof __OMNIDESIGN_STAGE_HTML__ === 'string' ? __OMNIDESIGN_STAGE_HTML__ : '';

const h = React.createElement;

function injectDshHostFlag(rawHtml) {
  if (typeof rawHtml !== 'string' || !rawHtml) {
    return '<!doctype html><html><body>OmniDesign stage bundle missing.</body></html>';
  }
  const snippet = '<script>window.__OMNIDESIGN_HOST__ = "dsh";</script>';
  if (rawHtml.includes('<script id="od-bootstrap">')) {
    return rawHtml.replace('<script id="od-bootstrap">', snippet + '\n<script id="od-bootstrap">');
  }
  return snippet + '\n' + rawHtml;
}

function readThemeFromDocument() {
  try {
    const doc = globalThis.document;
    if (doc?.body?.hasAttribute('data-ds-dark-theme')) return 'dark';
    const root = doc?.documentElement;
    const raw =
      root?.getAttribute('data-theme') ||
      root?.getAttribute('data-color-scheme') ||
      '';
    if (raw.toLowerCase().includes('dark')) return 'dark';
  } catch {
    // Ignore DOM read errors in headless test environments.
  }
  return 'light';
}

function unwrapRemoteResult(res, method) {
  if (!res || typeof res !== 'object' || typeof res.ok !== 'boolean') {
    throw new Error(`OMNIDESIGN_REMOTE_INVALID ${method}`);
  }
  if (res.ok === true) return res.value;
  const code = res.error && typeof res.error.code === 'string' ? res.error.code : 'REMOTE_FAILED';
  const msg = res.error && typeof res.error.message === 'string' ? res.error.message : code;
  throw new Error(`${code}: ${msg}`);
}

function createObservable(initial) {
  let value = initial;
  const subs = new Set();
  return {
    get: () => value,
    set(next) {
      value = next;
      for (const fn of [...subs]) {
        try {
          fn(value);
        } catch {
          // Isolate UI subscriber exceptions.
        }
      }
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

export const inject = ['slots', 'remote', 'sidebarRight', 'sidebarRightTabs'];

function applyOmniDesignClient(rootCtx, testOverrides = null) {
  const overrideStageHtml =
    testOverrides && typeof testOverrides.stageHtml === 'string' && testOverrides.stageHtml.length > 0
      ? testOverrides.stageHtml
      : '';
  const overrideRemoteNamespace =
    testOverrides && typeof testOverrides.remoteNamespace === 'object' && testOverrides.remoteNamespace !== null
      ? testOverrides.remoteNamespace
      : null;

  const stageHtml = injectDshHostFlag(overrideStageHtml || STAGE_UI_HTML);
  const store = createObservable({
    session: null,
    sessions: [],
    waitingSessionIds: [],
    theme: readThemeFromDocument(),
  });

  let disposed = false;
  let remoteNamespace = overrideRemoteNamespace;
  const activeFrames = new Set();
  const designSessions = new Set();
  const stopDisposers = [];

  const pushDisposer = (disposer) => {
    if (typeof disposer === 'function') {
      stopDisposers.push(disposer);
    } else if (disposer && typeof disposer.dispose === 'function') {
      stopDisposers.push(() => disposer.dispose());
    }
  };

  const getRemote = () => (disposed ? null : remoteNamespace);

  const broadcastPush = (payload) => {
    for (const frame of [...activeFrames]) {
      try {
        frame.contentWindow?.postMessage({ type: 'od-dsh:push', ...payload }, '*');
      } catch {
        // Ignore detached frame errors.
      }
    }
  };

  const openSidebarForSession = (sessionId) => {
    if (disposed || !sessionId) return;
    designSessions.add(sessionId);
    const sidebarRight = rootCtx.get?.('sidebarRight') ?? rootCtx.sidebarRight;
    if (!sidebarRight) return;
    if (typeof sidebarRight.openTabIn === 'function') {
      sidebarRight.openTabIn(sessionId, OMNIDESIGN_TAB_KIND, { revealIfOpened: true });
      return;
    }
    const mounted = sidebarRight.mounted?.getSnapshot?.();
    if (mounted === sessionId && typeof sidebarRight.openTab === 'function') {
      sidebarRight.openTab(OMNIDESIGN_TAB_KIND, { revealIfOpened: true });
    }
  };

  const applyFrame = (frame) => {
    if (!frame || typeof frame !== 'object') return;
    const prev = store.get();
    const nextWaiting = Array.isArray(frame.waitingSessionIds)
      ? frame.waitingSessionIds
      : prev.waitingSessionIds;
    const nextTheme = readThemeFromDocument();
    store.set({
      session: 'session' in frame ? frame.session : prev.session,
      sessions: Array.isArray(frame.sessions) ? frame.sessions : prev.sessions,
      waitingSessionIds: nextWaiting,
      theme: nextTheme,
    });
    broadcastPush({
      ...(frame.session !== undefined ? { session: frame.session } : {}),
      ...(Array.isArray(frame.sessions) ? { sessions: frame.sessions } : {}),
      waitingSessionIds: nextWaiting,
      theme: nextTheme,
    });
    if ((frame.type === 'open' || frame.type === 'update') && frame.chatSessionId) {
      openSidebarForSession(frame.chatSessionId);
    }
  };

  const handleMessage = async (ev) => {
    if (disposed) return;
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.type !== 'od-dsh:req') return;
    // Reject spoofed messages from nested variant sandboxes or foreign windows.
    const isKnownStageFrame = Array.from(activeFrames).some((f) => f.contentWindow === ev.source);
    if (!isKnownStageFrame) return;

    const sourceWin = ev.source;
    const reply = (ok, value, error) => {
      if (disposed) return;
      try {
        sourceWin?.postMessage({ type: 'od-dsh:res', id: msg.id, ok, value, error }, '*');
      } catch {
        // Ignore closed window.
      }
    };

    const ns = getRemote();
    const method = msg.method;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    try {
      if (method === 'init') {
        if (ns && typeof ns.snapshot === 'function') {
          const snap = unwrapRemoteResult(await ns.snapshot(undefined, undefined), 'snapshot');
          reply(true, {
            session: snap.session ?? null,
            sessions: snap.sessions ?? [],
            waitingSessionIds: Array.isArray(snap.waitingSessionIds) ? snap.waitingSessionIds : [],
            theme: readThemeFromDocument(),
          });
        } else {
          const snap = store.get();
          reply(true, {
            session: snap.session ?? null,
            sessions: snap.sessions ?? [],
            waitingSessionIds: snap.waitingSessionIds ?? [],
            theme: readThemeFromDocument(),
          });
        }
        return;
      }
      if (!ns) {
        reply(false, null, 'OMNIDESIGN_REMOTE_UNAVAILABLE');
        return;
      }
      if (method === 'loadSession') {
        const res = unwrapRemoteResult(await ns.loadSession(params.sessionId, undefined), 'loadSession');
        reply(true, res);
        return;
      }
      if (method === 'savePatch') {
        const res = unwrapRemoteResult(await ns.savePatch(params.sessionId, params.patch, undefined), 'savePatch');
        reply(true, res);
        return;
      }
      if (method === 'submitReview') {
        const res = unwrapRemoteResult(await ns.submitReview(params.sessionId, params.patch, undefined), 'submitReview');
        reply(true, res);
        return;
      }
      reply(false, null, `Unsupported RPC method: ${String(method)}`);
    } catch (err) {
      reply(false, null, err instanceof Error ? err.message : String(err));
    }
  };

  if (typeof globalThis.window !== 'undefined') {
    globalThis.window.addEventListener('message', handleMessage);
  }

  // Watch DSH body[data-ds-dark-theme] changes live.
  if (typeof globalThis.MutationObserver === 'function' && globalThis.document?.body) {
    const themeObserver = new globalThis.MutationObserver(() => {
      const nextTheme = readThemeFromDocument();
      const prev = store.get();
      if (nextTheme !== prev.theme) {
        store.set({ ...prev, theme: nextTheme });
        broadcastPush({ theme: nextTheme });
      }
    });
    themeObserver.observe(globalThis.document.body, {
      attributes: true,
      attributeFilter: ['data-ds-dark-theme'],
    });
    stopDisposers.push(() => themeObserver.disconnect());
  }

  // Mount generated Typert Remote contribution into official api-gateway.
  const remoteService = rootCtx.get?.('remote') ?? rootCtx.remote;
  if (!overrideRemoteNamespace && REMOTE && typeof remoteService?.$mount === 'function') {
    const mountWork = async () => {
      if (disposed) return;
      try {
        await remoteService.$mount(REMOTE);
      } catch (err) {
        if (!disposed) {
          console.error('[omnidesign] Remote $mount failed:', err instanceof Error ? err.message : String(err));
        }
      }
    };
    if (typeof rootCtx.effect === 'function') {
      pushDisposer(rootCtx.effect(() => {
        void mountWork();
      }, 'omnisurge: mount omnidesign remote'));
    } else {
      void mountWork();
    }
  }

  const startStream = (ns) => {
    if (disposed || !ns || typeof ns.streamState !== 'function') {
      return () => {};
    }
    const stopController = new AbortController();
    let backoffTimer = null;

    const sleepAbortable = (ms) =>
      new Promise((resolveSleep) => {
        if (disposed || stopController.signal.aborted) {
          resolveSleep();
          return;
        }
        const onStop = () => {
          if (backoffTimer !== null) {
            clearTimeout(backoffTimer);
            backoffTimer = null;
          }
          resolveSleep();
        };
        stopController.signal.addEventListener('abort', onStop, { once: true });
        backoffTimer = setTimeout(() => {
          backoffTimer = null;
          stopController.signal.removeEventListener('abort', onStop);
          resolveSleep();
        }, ms);
      });

    void (async () => {
      while (!disposed && !stopController.signal.aborted) {
        try {
          for await (const frame of ns.streamState(stopController.signal)) {
            if (disposed || stopController.signal.aborted) break;
            applyFrame(frame);
          }
        } catch {
          // Retry with abortable backoff unless stopped.
        }
        if (disposed || stopController.signal.aborted) break;
        await sleepAbortable(800);
      }
    })();

    return () => {
      stopController.abort();
      if (backoffTimer !== null) {
        clearTimeout(backoffTimer);
        backoffTimer = null;
      }
    };
  };

  if (overrideRemoteNamespace) {
    stopDisposers.push(startStream(overrideRemoteNamespace));
  } else if (typeof rootCtx.inject === 'function') {
    const fiber = rootCtx.inject(['remote', `remote.${REMOTE_NAMESPACE}`], (inner) => {
      const ns = inner.remote?.[REMOTE_NAMESPACE] ?? null;
      remoteNamespace = ns;
      const stopStream = startStream(ns);
      return () => {
        stopStream();
        if (remoteNamespace === ns) {
          remoteNamespace = null;
        }
      };
    });
    pushDisposer(fiber);
  }

  const sidebarRightTabs = rootCtx.get?.('sidebarRightTabs') ?? rootCtx.sidebarRightTabs;
  if (sidebarRightTabs && typeof sidebarRightTabs.register === 'function') {
    pushDisposer(sidebarRightTabs.register({
      id: OMNIDESIGN_TAB_ID,
      kind: OMNIDESIGN_TAB_KIND,
      priority: 'extension',
      title: () => 'OmniDesign',
    }));
  }

  const OmniDesignTabTitle = () => h('span', null, 'OmniDesign');

  const OmniDesignPane = ({ sessionId } = {}) => {
    const ref = React.useRef(null);
    React.useEffect(() => {
      if (sessionId) designSessions.add(sessionId);
      const node = ref.current;
      if (node) activeFrames.add(node);
      return () => {
        if (node) activeFrames.delete(node);
      };
    }, []);
    return h('div', { style: { width: '100%', height: '100%', display: 'flex', flexDirection: 'column' } },
      h('iframe', {
        ref,
        title: 'OmniDesign Stage',
        sandbox: 'allow-scripts',
        srcDoc: stageHtml,
        style: { width: '100%', flex: '1 1 auto', border: 'none', minHeight: '420px' },
      }),
    );
  };

  const slots = rootCtx.get?.('slots') ?? rootCtx.slots;
  if (slots && typeof slots.register === 'function') {
    const registerBody = () => slots.register(
      {
        name: 'sidebar.right.pane.tab',
        key: OMNIDESIGN_TAB_ID,
        inject: (sessionId) => ({ sessionId }),
      },
      OmniDesignPane,
    );
    const registerTitle = () => slots.register(
      {
        name: 'sidebar.right.pane.tab.title',
        key: OMNIDESIGN_TAB_ID,
        inject: (sessionId) => ({ sessionId }),
      },
      OmniDesignTabTitle,
    );
    if (typeof slots.inject === 'function') {
      pushDisposer(slots.inject('sidebar.right.pane.tab', registerBody));
      pushDisposer(slots.inject('sidebar.right.pane.tab.title', registerTitle));
    } else {
      pushDisposer(registerBody());
      pushDisposer(registerTitle());
    }
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    remoteNamespace = null;
    if (typeof globalThis.window !== 'undefined') {
      globalThis.window.removeEventListener('message', handleMessage);
    }
    activeFrames.clear();
    const sidebar = rootCtx.get?.('sidebarRight') ?? rootCtx.sidebarRight;
    const remote = rootCtx.get?.('remote') ?? rootCtx.remote;
    const pendingSessions = [...designSessions];
    designSessions.clear();
    // A transient Client reload disposes and immediately re-applies this adapter; closing saved tabs here
    // would destroy the user's layout on every Suite bundle reconciliation. Read the official provider
    // inventory before closing, and keep the tabs while any OmniDesign provider is still enabled. An
    // unreadable inventory falls back to closing, preserving the legacy uninstall cleanup.
    Promise.resolve().then(() => {
      void (async () => {
        let providerStillEnabled = false;
        try {
          const inventory = await remote?.pluginManager?.listPlugins?.();
          providerStillEnabled = Boolean(inventory?.ok) && inventory.value.some(
            (row) => (row.moduleName === '@omnisurge/dsh-suite/omnidesign' && row.enabled) || (row.moduleName === '@omnisurge/dsh-plugin-omnidesign' && row.enabled),
          );
        } catch {
          providerStillEnabled = false;
        }
        if (providerStillEnabled) return;
        for (const id of pendingSessions) {
          for (const tab of sidebar?.tabsIn?.(id) ?? []) {
            if (tab.kind === OMNIDESIGN_TAB_KIND) sidebar.closeIn(id, tab.id);
          }
        }
      })();
    });
    for (const stop of stopDisposers.splice(0)) {
      try {
        stop();
      } catch {
        // Ignore cleanup errors.
      }
    }
  };

  if (typeof rootCtx.effect === 'function') {
    rootCtx.effect(() => dispose, 'omnisurge: omnidesign client');
  } else if (typeof rootCtx.on === 'function') {
    rootCtx.on('dispose', dispose);
  }

  return dispose;
}

// Production DSH client entry: ignores host SyncedConfigEntry so undeclared config refs
// can never shadow the built-in stage HTML or official Remote namespace.
export function apply(rootCtx) {
  return applyOmniDesignClient(rootCtx, null);
}

// Explicit test-only entry for injecting custom stageHtml or remoteNamespace fixtures.
export function applyForTest(rootCtx, overrides = {}) {
  return applyOmniDesignClient(rootCtx, overrides);
}

export default { inject, apply };
