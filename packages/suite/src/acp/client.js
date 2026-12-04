import { injectStyles, registerSettingsPluginCard } from '@omnisurge/dsh-ui';
import { ACP_SETTINGS_CARD_ID, ACP_SETTINGS_ORDER } from '../acp-types.js';
import { unwrapRemoteResult } from '../shared/client-remote.js';
import { createAcpConversationDefinition } from './event-projection.js';
import { ACP_LOCALE_NS, en, zh } from './locale.js';
import { AcpSettingsCard } from './settings-card.js';
import { AcpTaskCardNode } from './task-card-node.js';

export function createAcpLiveStore() {
  const listeners = new Set();
  let appearanceEpoch = 0;
  let visualsEpoch = 0;
  let state = {
    loaded: false,
    remoteReady: false,
    appearance: 'satin',
    runsById: new Map(),
    agentVisualsById: new Map(),
  };

  function emit() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber render failures.
      }
    }
  }

  function applyVisualsMap(nextVisuals) {
    let changed = nextVisuals.size !== state.agentVisualsById.size;
    if (!changed) {
      for (const [id, entry] of nextVisuals) {
        const prev = state.agentVisualsById.get(id);
        if (!prev || prev.emblem !== entry.emblem || prev.iconDataUrl !== entry.iconDataUrl) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      state = { ...state, agentVisualsById: nextVisuals };
      emit();
    }
  }

  return {
    getSnapshot() {
      return state;
    },
    captureSyncEpochs() {
      return { appearanceEpoch, visualsEpoch };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    applyFrame(frame) {
      if (!frame || frame.type !== 'snapshot' || !Array.isArray(frame.runs)) return;
      const nextMap = new Map();
      for (const run of frame.runs) {
        if (run && typeof run.runId === 'string') {
          nextMap.set(run.runId, run);
        }
      }
      state = { ...state, loaded: true, runsById: nextMap };
      emit();
    },
    markStreamUnavailable() {
      if (!state.loaded) {
        state = { ...state, loaded: true };
        emit();
      }
    },
    setAppearance(nextAppearance, expectedEpoch) {
      if (expectedEpoch !== undefined && expectedEpoch !== appearanceEpoch) return;
      appearanceEpoch += 1;
      const normalized = nextAppearance === 'aurora' ? 'aurora' : 'satin';
      if (state.appearance !== normalized) {
        state = { ...state, appearance: normalized };
        emit();
      }
    },
    setCatalogVisuals(agents, expectedEpoch) {
      if (expectedEpoch !== undefined && expectedEpoch !== visualsEpoch) return;
      if (!Array.isArray(agents)) return;
      visualsEpoch += 1;
      const nextVisuals = new Map();
      for (const agent of agents) {
        if (!agent || typeof agent.id !== 'string') continue;
        nextVisuals.set(agent.id, {
          emblem: typeof agent.emblem === 'string' ? agent.emblem : '',
          iconDataUrl: typeof agent.iconDataUrl === 'string' ? agent.iconDataUrl : '',
        });
      }
      applyVisualsMap(nextVisuals);
    },
    upsertAgentVisual(agent) {
      if (!agent || typeof agent.id !== 'string') return;
      visualsEpoch += 1;
      const nextVisuals = new Map(state.agentVisualsById);
      nextVisuals.set(agent.id, {
        emblem: typeof agent.emblem === 'string' ? agent.emblem : '',
        iconDataUrl: typeof agent.iconDataUrl === 'string' ? agent.iconDataUrl : '',
      });
      applyVisualsMap(nextVisuals);
    },
    removeAgentVisual(agentId) {
      if (typeof agentId !== 'string' || !agentId) return;
      visualsEpoch += 1;
      if (!state.agentVisualsById.has(agentId)) return;
      const nextVisuals = new Map(state.agentVisualsById);
      nextVisuals.delete(agentId);
      applyVisualsMap(nextVisuals);
    },
    setRemoteReady(nextReady) {
      const ready = Boolean(nextReady);
      if (state.remoteReady !== ready) {
        state = { ...state, remoteReady: ready };
        emit();
      }
    },
  };
}

export function applyAcpClient(ctx) {
  ctx.effect(() => {
    injectStyles();
  }, 'omnisurge acp styles');
  ctx.effect(() => ctx.locale.register(ACP_LOCALE_NS, { en, zh }), 'omnisurge acp locale');

  const t = ctx.locale.bind(ACP_LOCALE_NS);
  const liveStore = createAcpLiveStore();
  let remoteNamespace = null;

  const readRemote = () => remoteNamespace;

  // Scoped Remote namespace inject so we never trigger Cordis's undeclared-namespace trap
  // while keeping plugins.item and conversation.chat.node mounted even if Remote mounts later or fails.
  ctx.effect(() => {
    let fallbackTimer = setTimeout(() => {
      liveStore.markStreamUnavailable();
    }, 1500);
    fallbackTimer.unref?.();

    const scope = ctx.inject(['remote', 'remote.omnisurgeSuiteDev'], (inner) => {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
      remoteNamespace = inner.remote?.omnisurgeSuiteDev ?? null;
      liveStore.setRemoteReady(Boolean(remoteNamespace));

      let disposed = false;
      const controller = new AbortController();
      let backoffMs = 400;

      const syncCatalogAppearance = async () => {
        if (!remoteNamespace || typeof remoteNamespace.acpAgentsCatalog !== 'function') return;
        const epochs = liveStore.captureSyncEpochs();
        try {
          const cat = unwrapRemoteResult(await remoteNamespace.acpAgentsCatalog());
          if (disposed || !cat) return;
          if (cat.settings?.cardAppearance) {
            liveStore.setAppearance(cat.settings.cardAppearance, epochs.appearanceEpoch);
          }
          if (Array.isArray(cat.agents)) {
            liveStore.setCatalogVisuals(cat.agents, epochs.visualsEpoch);
          }
        } catch {
          // Ignore catalog sync error on background warm-up.
        }
      };

      const runLoop = async () => {
        while (!disposed && !controller.signal.aborted) {
          const remote = remoteNamespace;
          if (!remote || typeof remote.followAcpRuns !== 'function') {
            liveStore.markStreamUnavailable();
            await sleep(backoffMs, controller.signal);
            backoffMs = Math.min(5000, Math.round(backoffMs * 1.5));
            continue;
          }
          try {
            const stream = remote.followAcpRuns(controller.signal);
            backoffMs = 400;
            for await (const frame of stream) {
              if (disposed || controller.signal.aborted) break;
              liveStore.applyFrame(frame);
            }
          } catch {
            liveStore.markStreamUnavailable();
          }
          if (!disposed && !controller.signal.aborted) {
            await sleep(backoffMs, controller.signal);
            backoffMs = Math.min(5000, Math.round(backoffMs * 1.5));
          }
        }
      };

      void syncCatalogAppearance();
      void runLoop();

      return () => {
        disposed = true;
        remoteNamespace = null;
        liveStore.setRemoteReady(false);
        controller.abort();
      };
    });
    return () => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      remoteNamespace = null;
      liveStore.setRemoteReady(false);
      void scope.dispose();
    };
  }, 'omnisurge acp live stream');

  // Always mount the official settings plugin card regardless of uiConversation availability.
  ctx.effect(
    () =>
      registerSettingsPluginCard(
        ctx,
        {
          id: ACP_SETTINGS_CARD_ID,
          order: ACP_SETTINGS_ORDER,
          label: () => t('cardTitle'),
          locale: ACP_LOCALE_NS,
          inject: () => ({ t, readRemote, liveStore }),
        },
        AcpSettingsCard,
      ),
    'omnisurge acp settings card',
  );

  // Scope conversation timeline projection cleanly so absence of uiConversation in composition checks never fails settings.
  ctx.effect(() => {
    const scope = ctx.inject(['uiConversation'], (inner) => {
      const disposeEvent = inner.uiConversation?.events?.register?.(createAcpConversationDefinition());
      return () => {
        if (typeof disposeEvent === 'function') disposeEvent();
      };
    });
    return () => {
      void scope.dispose();
    };
  }, 'omnisurge acp conversation event projection');

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.chat.node', () =>
        ctx.slots.register({name:'conversation.chat.node',key:'omnisurge-acp-task',locale:ACP_LOCALE_NS,inject:()=>({t,liveStore,readRemote})},AcpTaskCardNode),
      ),
    'omnisurge acp chat node slot',
  );
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
