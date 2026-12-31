import { injectStyles, registerSettingsPluginCard, showConfirm, showToast } from '@omnisurge/dsh-ui';
import { ACP_HANDOFF_NODE_KIND, ACP_LEAD_PROVIDER, ACP_PLUGIN_RECORD_END, ACP_SETTINGS_CARD_ID, ACP_SETTINGS_ORDER, isAcpReasoningBooleanOption, isAcpReasoningSelectOption, resolveAcpReasoningControl } from '../acp-types.js';
import { resolveEffectiveAcpTaskCard } from '../appearance-types.js';
import { EFFORT_SEAT_SERVICE } from '../effort-slider/shared.js';
import { fillTemplate } from '../shared/client-copy.js';
import { unwrapRemoteResult } from '../shared/client-remote.js';
import { registerCapabilityOnContext } from '../suite/capability-overview.js';
import { createAcpConversationDefinition, createAcpHandoffConversationDefinition } from './event-projection.js';
import {
  AcpLeadHandoffNode,
  AcpLeadHeaderBadge,
  AcpLeadInfoButton,
  AcpLeadModelLabel,
  AcpLeadModelOption,
  AcpLeadRowBadge,
  AcpLeadStatusDock,
  AcpLeadQuotaDock,
  confirmAcpLeadRestore,
  needsAcpLeadRestoreConfirm,
} from './lead-ui.js';
import { ACP_LOCALE_NS, en, zh } from './locale.js';
import { AcpSettingsCard } from './settings-card.js';
import { createAcpQuotaFeed } from './account.js';
import { AcpTaskCardNode } from './task-card-node.js';

// A restored selection is a caption, not a list of available choices. In particular the
// provider-wide model directory also contains IDs retained for *other* DSH sessions.
function retainedEffort(lead, current) {
  const config = lead.configOptions ?? {};
  for (const [id, value] of Object.entries(config)) {
    if (typeof value === 'string' && value.trim() && isAcpReasoningSelectOption({ id, type: 'select' })) return value;
    if (typeof value === 'boolean' && isAcpReasoningBooleanOption({ id, type: 'boolean' })) return value ? 'on' : 'off';
  }
  return current.reasoningEffort;
}

export function createAcpLiveStore(readEvents) {
  const { match } = createAcpConversationDefinition();
  const quotaFeed = createAcpQuotaFeed();
  const listeners = new Set();
  let appearanceEpoch = 0;
  let visualsEpoch = 0;
  const conversations = new Map();
  let state = {
    loaded: false,
    leadLoaded: false,
    remoteReady: false,
    enhancedEffortMounted: false,
    legacyAppearance: 'satin',
    themeConfig: null,
    appearance: 'satin',
    runsById: new Map(),
    agentVisualsById: new Map(),
    catalogAgents: [],
    leadBySessionId: new Map(),
    quotaBySessionId: new Map(),
    compactQuota: new Set(),
    narrowHeader: new Set(),
    drawerRequest: null,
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
    return changed;
  }

  return {
    quotaFeed,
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
      if (!state.loaded || state.runsById.size > 0) {
        state = { ...state, loaded: true, runsById: new Map() };
        emit();
      }
    },
    markLeadLoaded() {
      if (!state.leadLoaded) {
        state = { ...state, leadLoaded: true };
        emit();
      }
    },
    markLeadStreamUnavailable() {
      quotaFeed.dispose();
      if (
        !state.leadLoaded ||
        state.leadBySessionId.size > 0 ||
        state.drawerRequest !== null ||
        state.remoteReady
      ) {
        state = {
          ...state,
          leadLoaded: true,
          remoteReady: false,
          leadBySessionId: new Map(),
          quotaBySessionId: new Map(),
          compactQuota: new Set(),
          narrowHeader: new Set(),
          drawerRequest: null,
        };
        emit();
      }
    },
    setLegacyAppearance(nextAppearance, expectedEpoch) {
      if (expectedEpoch !== undefined && expectedEpoch !== appearanceEpoch) return;
      appearanceEpoch += 1;
      const normalized = nextAppearance === 'aurora' ? 'aurora' : 'satin';
      if (state.legacyAppearance !== normalized) {
        const appearance = state.themeConfig ? resolveEffectiveAcpTaskCard(state.themeConfig, normalized) : normalized;
        state = { ...state, legacyAppearance: normalized, appearance };
        emit();
      }
    },
    setThemeConfig(themeConfig) {
      if (state.themeConfig === themeConfig) return;
      const appearance = themeConfig ? resolveEffectiveAcpTaskCard(themeConfig, state.legacyAppearance) : state.legacyAppearance;
      state = { ...state, themeConfig, appearance };
      emit();
    },
    setCatalogVisuals(agents, expectedEpoch) {
      if (expectedEpoch !== undefined && expectedEpoch !== visualsEpoch) return;
      if (!Array.isArray(agents)) return;
      visualsEpoch += 1;
      const nextVisuals = new Map();
      const nextCatalog = [];
      for (const agent of agents) {
        if (!agent || typeof agent.id !== 'string') continue;
        nextVisuals.set(agent.id, {
          emblem: typeof agent.emblem === 'string' ? agent.emblem : '',
          iconDataUrl: typeof agent.iconDataUrl === 'string' ? agent.iconDataUrl : '',
        });
        nextCatalog.push(agent);
      }
      state = { ...state, catalogAgents: nextCatalog };
      const visualsChanged = applyVisualsMap(nextVisuals);
      if (!visualsChanged) emit();
    },
    upsertAgentVisual(agent) {
      if (!agent || typeof agent.id !== 'string') return;
      visualsEpoch += 1;
      const normalizedEmblem = typeof agent.emblem === 'string' ? agent.emblem : '';
      const normalizedIcon = typeof agent.iconDataUrl === 'string' ? agent.iconDataUrl : '';
      const nextVisuals = new Map(state.agentVisualsById);
      nextVisuals.set(agent.id, {
        emblem: normalizedEmblem,
        iconDataUrl: normalizedIcon,
      });
      const existingIdx = state.catalogAgents.findIndex((item) => item?.id === agent.id);
      const nextCatalog = [...state.catalogAgents];
      if (existingIdx >= 0) {
        nextCatalog[existingIdx] = {
          ...nextCatalog[existingIdx],
          ...agent,
          iconDataUrl: normalizedIcon,
        };
      } else {
        nextCatalog.push({
          ...agent,
          emblem: normalizedEmblem,
          iconDataUrl: normalizedIcon,
        });
      }
      state = { ...state, catalogAgents: nextCatalog };
      const visualsChanged = applyVisualsMap(nextVisuals);
      if (!visualsChanged) emit();
    },
    removeAgentVisual(agentId) {
      if (typeof agentId !== 'string' || !agentId) return;
      visualsEpoch += 1;
      const nextCatalog = state.catalogAgents.filter((item) => item?.id !== agentId);
      state = { ...state, catalogAgents: nextCatalog };
      if (!state.agentVisualsById.has(agentId)) {
        emit();
        return;
      }
      const nextVisuals = new Map(state.agentVisualsById);
      nextVisuals.delete(agentId);
      applyVisualsMap(nextVisuals);
    },
    updateAgentDiscoveredOptions(agentId, discoveredOptions) {
      if (typeof agentId !== 'string' || !agentId || !Array.isArray(discoveredOptions)) return;
      const cloned = [...discoveredOptions];
      let changed = false;
      const existingIdx = state.catalogAgents.findIndex((item) => item?.id === agentId);
      let nextCatalog = state.catalogAgents;
      if (existingIdx >= 0) {
        nextCatalog = [...state.catalogAgents];
        nextCatalog[existingIdx] = {
          ...nextCatalog[existingIdx],
          discoveredOptions: cloned,
        };
        changed = true;
      }
      let nextLeadMap = state.leadBySessionId;
      for (const [sid, view] of state.leadBySessionId) {
        if (view && view.agentId === agentId && !view.codexSlot) {
          if (nextLeadMap === state.leadBySessionId) {
            nextLeadMap = new Map(state.leadBySessionId);
          }
          nextLeadMap.set(sid, { ...view, discoveredOptions: cloned });
          changed = true;
        }
      }
      if (changed) {
        state = { ...state, catalogAgents: nextCatalog, leadBySessionId: nextLeadMap };
        emit();
      }
    },
    applyLeadFrame(frame) {
      if (!frame || !Array.isArray(frame.sessions)) return;
      const nextLeadMap = new Map();
      for (const view of frame.sessions) {
        if (view && typeof view.sessionId === 'string') {
          nextLeadMap.set(view.sessionId, view);
        }
      }
      state = { ...state, leadLoaded: true, remoteReady: true, leadBySessionId: nextLeadMap };
      emit();
    },
    upsertLeadView(view) {
      if (!view || typeof view.sessionId !== 'string') return;
      const nextLeadMap = new Map(state.leadBySessionId);
      nextLeadMap.set(view.sessionId, view);
      state = { ...state, leadBySessionId: nextLeadMap };
      emit();
    },
    // Only live appends may enter. Restores, backfill and recycled DOM rows are not new tasks.
    claimCardEntry(sessionId, runId) {
      return conversations.get(sessionId)?.pending.delete(runId) === true;
    },
    // The input dock owns the account subscription. The composer and header only render it.
    publishQuota(sessionId, account) {
      const quotaBySessionId = new Map(state.quotaBySessionId);
      if (account) quotaBySessionId.set(sessionId, account);
      else if (!quotaBySessionId.delete(sessionId)) return;
      state = { ...state, quotaBySessionId };
      emit();
    },
    setCompactQuota(sessionId, compact) {
      if (state.compactQuota.has(sessionId) === compact) return;
      const compactQuota = new Set(state.compactQuota);
      if (compact) compactQuota.add(sessionId);
      else compactQuota.delete(sessionId);
      state = { ...state, compactQuota };
      emit();
    },
    setNarrowHeader(sessionId, narrow) {
      if (state.narrowHeader.has(sessionId) === narrow) return;
      const narrowHeader = new Set(state.narrowHeader);
      if (narrow) narrowHeader.add(sessionId);
      else narrowHeader.delete(sessionId);
      state = { ...state, narrowHeader };
      emit();
    },
    registerDrawerHost(sessionId) {
      let view = conversations.get(sessionId);
      if (!view) {
        const pending = new Set();
        const source = readEvents?.(sessionId);
        const stop = source?.subscribe(() => {
          const { change } = source.getSnapshot();
          if (change.kind === 'replace') pending.clear();
          if (change.kind !== 'append') return;
          for (const { event } of change.entries) {
            const task = match(event);
            if (task?.role === 'start') pending.add(task.id);
            else if (task && event.type === ACP_PLUGIN_RECORD_END) pending.delete(task.id);
          }
        });
        view = { pending, stop, hosts: 0 };
        conversations.set(sessionId, view);
      }
      view.hosts += 1;
      return () => {
        if (--view.hosts !== 0) return;
        view.stop?.();
        conversations.delete(sessionId);
      };
    },
    hasDrawerHost(sessionId) {
      return sessionId ? conversations.has(sessionId) : conversations.size > 0;
    },
    openLeadDrawer(req) {
      if (!req || typeof req.sessionId !== 'string') return;
      state = {
        ...state,
        drawerRequest: {
          sessionId: req.sessionId,
          ...(req.info ? { info: true } : {}),
          hasHistory: Boolean(req.hasHistory),
          sessionRunning: Boolean(req.sessionRunning),
          ...(typeof req.agentId === 'string' && req.agentId ? { agentId: req.agentId } : {}),
        },
      };
      emit();
    },
    closeLeadDrawer(expectedSessionId) {
      if (!state.drawerRequest) return;
      if (expectedSessionId && state.drawerRequest.sessionId !== expectedSessionId) return;
      state = { ...state, drawerRequest: null };
      emit();
    },
    setRemoteReady(nextReady) {
      const ready = Boolean(nextReady);
      if (state.remoteReady !== ready) {
        state = { ...state, remoteReady: ready };
        emit();
      }
    },
    setEnhancedEffortMounted(mounted) {
      const next = Boolean(mounted);
      if (state.enhancedEffortMounted !== next) {
        state = { ...state, enhancedEffortMounted: next };
        emit();
      }
    },
  };
}

export function applyAcpClient(ctx, settingsHost) {
  ctx.effect(() => {
    injectStyles();
  }, 'omnisurge acp styles');
  ctx.effect(() => ctx.locale.register(ACP_LOCALE_NS, { en, zh }), 'omnisurge acp locale');
  ctx.effect(() => registerCapabilityOnContext(ctx, { id: 'acp', order: 30, titleKey: 'capAcpTitle', entryKey: 'capAcpEntry', badgeKey: 'capBadgeReady', tone: 'ok' }), 'omnisurge acp capability');

  const t = ctx.locale.bind(ACP_LOCALE_NS);
  const liveStore = createAcpLiveStore(id => ctx.get?.('sessions')?.binding(id)?.eventSource);
  ctx.inject(['omnisurgeAppearance'], inner => {
    const service = typeof inner?.get === 'function' ? inner.get('omnisurgeAppearance') : inner?.omnisurgeAppearance;
    if (!service) return;
    const sync = () => {
      const snapshot = service.getSnapshot();
      liveStore.setThemeConfig(snapshot.loaded && snapshot.available ? snapshot.config : null);
    };
    const unsubscribe = service.subscribe(sync);
    sync();
    return () => {unsubscribe(); liveStore.setThemeConfig(null);};
  });
  let remoteNamespace = null;

  const readRemote = () => remoteNamespace;
  let activeConfirm = null;
  const cancelActiveConfirm = () => {
    activeConfirm?.cancel?.();
    activeConfirm = null;
  };

  const activateAgent = async ({ sessionId, agentId, hasHistory, reasoningEffort }) => {
    const remote = readRemote();
    if (!remote || typeof remote.activateAcpLead !== 'function') {
      return { ok: false, error: 'ACP_LEAD_UNAVAILABLE', notified: false };
    }
    const snap = liveStore.getSnapshot();
    const agent = snap.catalogAgents.find((a) => a?.id === agentId);
    const displayName = agent?.displayName || agentId;
    const currentlyActive = Boolean(snap.leadBySessionId.get(String(sessionId))?.active);
    if (hasHistory && !currentlyActive) {
      const confirmed = await new Promise((resolve) => {
        cancelActiveConfirm();
        let settled = false;
        const settle = (value) => {
          if (settled) return;
          settled = true;
          activeConfirm = null;
          resolve(value);
        };
        const handle = showConfirm({
          title: fillTemplate(t('leadConfirmTitle'), { name: displayName }),
          text: t('leadConfirmDesc'),
          cancelLabel: t('cancelAction'),
          confirmLabel: t('leadConfirmAction'),
          onConfirm: () => settle(true),
          onCancel: () => settle(false),
        });
        activeConfirm = {
          cancel: () => {
            handle.close();
            settle(false);
          },
        };
      });
      if (!confirmed || readRemote() !== remote) {
        return { ok: true, cancelled: true };
      }
    }
    try {
      const view = unwrapRemoteResult(
        await remote.activateAcpLead({
          sessionId,
          agentId,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        }),
      );
      if (view) liveStore.upsertLeadView(view);
      showToast({
        tone: 'ok',
        text: fillTemplate(t('leadToastActivated'), { name: displayName }),
        closeLabel: t('drawerClose'),
      });
      return { ok: true };
    } catch (err) {
      const detail = err?.message ? String(err.message) : 'ACP_LEAD_ACTIVATE_FAILED';
      showToast({
        tone: 'danger',
        text: fillTemplate(t('leadActionFailed'), { detail }),
        closeLabel: t('drawerClose'),
      });
      return { ok: false, error: detail, notified: true };
    }
  };

  const setReasoningEffort = async ({ sessionId, reasoningEffort }) => {
    const remote = readRemote();
    if (!remote || typeof remote.updateAcpLeadConfig !== 'function') {
      return { ok: false, error: 'ACP_LEAD_UNAVAILABLE' };
    }
    try {
      const view = unwrapRemoteResult(
        await remote.updateAcpLeadConfig({ sessionId, reasoningEffort }),
      );
      if (view) liveStore.upsertLeadView(view);
      return { ok: true };
    } catch (err) {
      const detail = err?.message ? String(err.message) : 'ACP_LEAD_CONFIG_FAILED';
      return { ok: false, error: detail };
    }
  };

  const tr = (key, vars) => (vars ? fillTemplate(t(key), vars) : t(key));

  const confirmRestoreNative = async ({
    sessionId,
    hasHistory = false,
    sessionRunning = false,
    fallbackName,
    onRegisterLocalCancel,
  } = {}) => {
    const snap = liveStore.getSnapshot();
    const lead = sessionId ? snap.leadBySessionId.get(String(sessionId)) : undefined;
    if (!needsAcpLeadRestoreConfirm(lead, hasHistory, sessionRunning)) {
      return true;
    }
    const catalogMatch = lead?.agentId
      ? snap.catalogAgents.find((a) => a?.id === lead.agentId)
      : undefined;
    cancelActiveConfirm();
    return confirmAcpLeadRestore({
      lead,
      fallbackName: fallbackName || catalogMatch?.displayName,
      hasHistory,
      sessionRunning,
      tr,
      onRegisterCancel: (cancelFn) => {
        activeConfirm = cancelFn ? { cancel: cancelFn } : null;
        onRegisterLocalCancel?.(cancelFn);
      },
    });
  };

  const requestRestoreNative = async ({
    sessionId,
    targetModel,
    hasHistory = false,
    sessionRunning = false,
    notifySuccess = true,
    notifyError = 'always',
  } = {}) => {
    const remote = readRemote();
    if (!remote || typeof remote.restoreAcpLeadNative !== 'function') {
      return { ok: false, error: 'ACP_LEAD_UNAVAILABLE', notified: false };
    }
    const snap = liveStore.getSnapshot();
    const lead = sessionId ? snap.leadBySessionId.get(String(sessionId)) : undefined;
    const needsConfirm = needsAcpLeadRestoreConfirm(lead, hasHistory, sessionRunning);
    if (needsConfirm) {
      const confirmed = await confirmRestoreNative({ sessionId, hasHistory, sessionRunning });
      if (!confirmed || readRemote() !== remote) {
        return { ok: true, cancelled: true };
      }
    }
    try {
      const view = unwrapRemoteResult(
        await remote.restoreAcpLeadNative({
          sessionId,
          ...(targetModel ? { targetModel } : {}),
        }),
      );
      if (view) liveStore.upsertLeadView(view);
      if (notifySuccess) {
        showToast({
          tone: 'ok',
          text: t('leadToastRestored'),
          closeLabel: t('drawerClose'),
        });
      }
      return { ok: true };
    } catch (err) {
      const detail = err?.message ? String(err.message) : 'ACP_LEAD_RESTORE_FAILED';
      const shouldToast = notifyError === 'always' || (notifyError === 'whenConfirmed' && needsConfirm);
      if (shouldToast) {
        showToast({
          tone: 'danger',
          text: fillTemplate(t('leadActionFailed'), { detail }),
          closeLabel: t('drawerClose'),
        });
      }
      return { ok: false, error: detail, notified: shouldToast };
    }
  };

  // Scoped Remote namespace inject so we never trigger Cordis's undeclared-namespace trap
  // while keeping plugins.item and conversation.chat.node mounted even if Remote mounts later or fails.
  ctx.effect(() => {
    let fallbackTimer = setTimeout(() => {
      liveStore.markStreamUnavailable();
      liveStore.markLeadStreamUnavailable();
    }, 1500);
    fallbackTimer.unref?.();

    const scope = ctx.inject(['remote', 'remote.omnisurgeAcp'], (inner) => {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
      remoteNamespace = inner.remote?.omnisurgeAcp ?? null;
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
            liveStore.setLegacyAppearance(cat.settings.cardAppearance, epochs.appearanceEpoch);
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
            // Reconnect gracefully after Host disable or transient run stream errors.
          }
          if (!disposed && !controller.signal.aborted) {
            liveStore.markStreamUnavailable();
            await sleep(backoffMs, controller.signal);
            backoffMs = Math.min(5000, Math.round(backoffMs * 1.5));
          }
        }
      };

      const runLeadLoop = async () => {
        let leadBackoffMs = 400;
        while (!disposed && !controller.signal.aborted) {
          const remote = remoteNamespace;
          if (!remote || typeof remote.followAcpLeadStates !== 'function') {
            liveStore.markLeadLoaded();
            await sleep(leadBackoffMs, controller.signal);
            leadBackoffMs = Math.min(5000, Math.round(leadBackoffMs * 1.5));
            continue;
          }
          try {
            const stream = remote.followAcpLeadStates(controller.signal);
            leadBackoffMs = 400;
            for await (const frame of stream) {
              if (disposed || controller.signal.aborted) break;
              const wasReady = liveStore.getSnapshot().remoteReady;
              liveStore.applyLeadFrame(frame);
              if (!wasReady) void syncCatalogAppearance();
            }
          } catch {
            // Reconnect gracefully after Host disable or transient lead stream errors.
          }
          if (!disposed && !controller.signal.aborted) {
            cancelActiveConfirm();
            liveStore.markLeadStreamUnavailable();
            await sleep(leadBackoffMs, controller.signal);
            leadBackoffMs = Math.min(5000, Math.round(leadBackoffMs * 1.5));
          }
        }
      };

      void syncCatalogAppearance();
      void runLoop();
      void runLeadLoop();

      return () => {
        disposed = true;
        cancelActiveConfirm();
        remoteNamespace = null;
        liveStore.markStreamUnavailable();
        liveStore.markLeadStreamUnavailable();
        controller.abort();
      };
    });
    return () => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      cancelActiveConfirm();
      remoteNamespace = null;
      liveStore.markStreamUnavailable();
      liveStore.markLeadStreamUnavailable();
      void scope.dispose();
    };
  }, 'omnisurge acp live stream');

  // Optional Cordis extension: when effort-slider provides `omnisurgeEffortSeat`, register ACP's
  // effort provider and single-session model-select interceptor; when absent or disposed, fall back
  // gracefully to basic mode inside AcpLeadDrawer (single owner, zero duplicate controls).
  ctx.effect(() => {
    const seatScope = ctx.inject([EFFORT_SEAT_SERVICE], (innerSeat) => {
      const seat = typeof innerSeat?.get === 'function'
        ? innerSeat.get(EFFORT_SEAT_SERVICE)
        : innerSeat?.[EFFORT_SEAT_SERVICE];
      if (!seat || typeof seat.registerEffortProvider !== 'function' || typeof seat.registerSelectInterceptor !== 'function') {
        return undefined;
      }
      liveStore.setEnhancedEffortMounted(true);
      const unregEffort = seat.registerEffortProvider({
        id: 'omnisurge-acp-lead',
        matches: ({ current }) => liveStore.getSnapshot().remoteReady && current?.provider === ACP_LEAD_PROVIDER,
        subscribe: (listener) => liveStore.subscribe(listener),
        getControl: ({ sessionId, current }) => {
          const snap = liveStore.getSnapshot();
          if (!snap.remoteReady) return null;
          const lead = sessionId ? snap.leadBySessionId.get(String(sessionId)) : undefined;
          if (!lead?.active || lead.agentId !== current.model) return null;
          if (!lead.discoveredOptions?.length) {
            const id = retainedEffort(lead, current);
            return id ? {
              efforts: [{ id, name: id }], currentEffort: id, retainedOnly: true,
              controlKey: 'retained', preferLocalizedLabels: true,
            } : null;
          }
          const resolved = resolveAcpReasoningControl(lead.discoveredOptions, lead.configOptions);
          if (!resolved) return null;
          return {
            efforts: resolved.efforts,
            currentEffort: resolved.currentEffort,
            defaultEffort: resolved.defaultEffort,
            controlKey: `${resolved.source}:${resolved.optionId}`,
            preferLocalizedLabels: true,
          };
        },
        commit: ({ sessionId, reasoningEffort }) => setReasoningEffort({ sessionId, reasoningEffort }),
      });
      const unregSelect = seat.registerSelectInterceptor({
        id: 'omnisurge-acp-lead',
        intercept: async ({ sessionId, current, next, hasHistory, sessionRunning, surface, dismissMenu }) => {
          const snap = liveStore.getSnapshot();
          if (!snap.remoteReady) {
            if (next.provider === ACP_LEAD_PROVIDER) {
              return {
                handled: true,
                ok: false,
                error: 'ACP_LEAD_UNAVAILABLE',
                reloadDirectory: false,
                closeMenu: false,
              };
            }
            return { handled: false };
          }
          if (next.provider === ACP_LEAD_PROVIDER) {
            const sameAgent = current?.provider === ACP_LEAD_PROVIDER && current.model === next.model;
            if (sameAgent) {
              // Reselecting the same assistant can carry a directory default from another session.
              // Only the active session's own choices are eligible for a write.
              const lead = snap.leadBySessionId.get(String(sessionId));
              const control = lead?.active && lead.agentId === next.model
                ? resolveAcpReasoningControl(lead.discoveredOptions, lead.configOptions)
                : null;
              if (next.reasoningEffort !== undefined && next.reasoningEffort !== current?.reasoningEffort &&
                  control?.efforts.some(tier => tier.id === next.reasoningEffort)) {
                const effortRes = await setReasoningEffort({ sessionId, reasoningEffort: next.reasoningEffort });
                return {
                  handled: true,
                  ok: effortRes.ok,
                  error: effortRes.error,
                  reloadDirectory: effortRes.ok,
                  closeMenu: effortRes.ok,
                };
              }
              return { handled: true, ok: true, reloadDirectory: false, closeMenu: true };
            }
            if (surface !== 'official') dismissMenu?.();
            const actRes = await activateAgent({
              sessionId,
              agentId: next.model,
              hasHistory,
              ...(next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort }),
            });
            return {
              handled: true,
              ok: actRes.ok,
              cancelled: actRes.cancelled,
              error: actRes.error,
              reloadDirectory: Boolean(actRes.ok && !actRes.cancelled),
              closeMenu: Boolean(actRes.ok && !actRes.cancelled),
              notified: Boolean(actRes.notified),
            };
          }
          const isCurrentlyLead = current?.provider === ACP_LEAD_PROVIDER || Boolean(snap.leadBySessionId.get(String(sessionId))?.active);
          if (isCurrentlyLead) {
            const lead = snap.leadBySessionId.get(String(sessionId));
            const needsConfirm = needsAcpLeadRestoreConfirm(lead, hasHistory, sessionRunning);
            if (needsConfirm && surface !== 'official') dismissMenu?.();
            const res = await requestRestoreNative({
              sessionId,
              targetModel: next,
              hasHistory,
              sessionRunning,
              notifySuccess: true,
              notifyError: 'whenConfirmed',
            });
            return {
              handled: true,
              ok: res.ok,
              ...(res.cancelled ? { cancelled: true } : {}),
              ...(res.error ? { error: res.error } : {}),
              reloadDirectory: Boolean(res.ok && !res.cancelled),
              closeMenu: Boolean(res.ok && !res.cancelled),
              notified: Boolean(res.notified),
            };
          }
          return { handled: false };
        },
      });
      return () => {
        cancelActiveConfirm();
        unregSelect?.();
        unregEffort?.();
        liveStore.setEnhancedEffortMounted(false);
      };
    });
    return () => {
      cancelActiveConfirm();
      liveStore.setEnhancedEffortMounted(false);
      void seatScope?.dispose?.();
    };
  }, 'omnisurge acp effort-seat bridge');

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
        settingsHost,
      ),
    'omnisurge acp settings card',
  );

  // Scope conversation timeline projection cleanly so absence of uiConversation in composition checks never fails settings.
  ctx.effect(() => {
    const scope = ctx.inject(['uiConversation'], (inner) => {
      const disposeEvent = inner.uiConversation?.events?.register?.(createAcpConversationDefinition());
      const disposeHandoff = inner.uiConversation?.events?.register?.(createAcpHandoffConversationDefinition());
      return () => {
        if (typeof disposeEvent === 'function') disposeEvent();
        if (typeof disposeHandoff === 'function') disposeHandoff();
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

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.chat.node', () =>
        ctx.slots.register({name:'conversation.chat.node',key:ACP_HANDOFF_NODE_KIND,locale:ACP_LOCALE_NS,inject:()=>({t,liveStore})},AcpLeadHandoffNode),
      ),
    'omnisurge acp lead handoff node slot',
  );

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register({name:'conversation.session.header.utilities',id:'omnisurge-acp-lead-header',order:20,locale:ACP_LOCALE_NS,inject:(sessionId)=>({sessionId,t,liveStore,readRemote,confirmRestoreNative})},AcpLeadHeaderBadge),
      ),
    'omnisurge acp lead header utility slot',
  );

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.session.row.leading', () =>
        ctx.slots.register({name:'sidebar.session.row.leading',id:'omnisurge-acp-lead-row',order:10,locale:ACP_LOCALE_NS,inject:()=>({t,liveStore})},AcpLeadRowBadge),
      ),
    'omnisurge acp lead sidebar row badge slot',
  );

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.input.model.label', () =>
        ctx.slots.register({name:'conversation.input.model.label',locale:ACP_LOCALE_NS,inject:()=>({t,liveStore})},AcpLeadModelLabel),
      ),
    'omnisurge acp lead model label slot',
  );

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.input.model.options', () =>
        ctx.slots.register({name:'conversation.input.model.options',id:'omnisurge-acp-lead-option',order:20,locale:ACP_LOCALE_NS,inject:(sessionId)=>({sessionId,t,liveStore,readRemote,requestRestoreNative,confirmRestoreNative})},AcpLeadModelOption),
      ),
    'omnisurge acp lead model options slot',
  );

  ctx.effect(
    () =>
      ctx.slots.inject('conversation.input.dock', () =>
        ctx.slots.register({name:'conversation.input.dock',id:'omnisurge-acp-lead-dock',order:20,locale:ACP_LOCALE_NS,inject:(sessionId)=>({sessionId,t,liveStore,readRemote,confirmRestoreNative})},AcpLeadStatusDock),
      ),
    'omnisurge acp lead dock slot',
  );
  ctx.effect(
    () => ctx.slots.inject('conversation.input.left', () =>
      ctx.slots.register({name:'conversation.input.left',id:'omnisurge-acp-info',order:20,locale:ACP_LOCALE_NS,inject:(sessionId)=>({sessionId,t,liveStore})},AcpLeadInfoButton),
    ),
    'omnisurge acp conversation info',
  );
  ctx.effect(
    () => ctx.slots.inject('conversation.composer.dock', () =>
      ctx.slots.register({name:'conversation.composer.dock',id:'omnisurge-acp-quota-dock',order:2,locale:ACP_LOCALE_NS,inject:(sessionId)=>({sessionId,t,liveStore})},AcpLeadQuotaDock),
    ),
    'omnisurge acp composer quota',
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
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
