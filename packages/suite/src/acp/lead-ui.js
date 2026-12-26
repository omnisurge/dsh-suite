import * as React from 'react';
import {
  Badge,
  Banner,
  Button,
  Card,
  Disclosure,
  Drawer,
  EmptyState,
  Field,
  IconButton,
  OVERLAY_DRAWER_EXIT_MS,
  Progress,
  QuotaRings,
  Select,
  Switch,
  TextInput,
  prefersReducedMotion,
  showConfirm,
  showToast,
} from '@omnisurge/dsh-ui';
import { ACP_LEAD_PROVIDER, resolveAcpReasoningControl } from '../acp-types.js';
import { fillTemplate } from '../shared/client-copy.js';
import { unwrapRemoteResult } from '../shared/client-remote.js';
import { AcpAgentBadgeIcon } from './agent-emblem.js';
import { formatClock } from './account.js';
import { useComposerFit, useHeaderFit } from './lead-layout.js';
import { LeadInfoSheet, formatCompactTokens } from './lead-info.js';
import { SLOT_NAMES, meters, plan, localizeCodexOption, sessionAccount, useLeadAccount, useLeadSwitch } from './lead-account.js';

const h = React.createElement;

function subscribeStore(liveStore) {
  const [snap, setSnap] = React.useState(() =>
    liveStore?.getSnapshot?.() ?? {
      loaded: false,
      remoteReady: false,
      enhancedEffortMounted: false,
      catalogAgents: [],
      agentVisualsById: new Map(),
      leadBySessionId: new Map(),
    },
  );
  React.useEffect(() => {
    if (!liveStore || typeof liveStore.subscribe !== 'function') return undefined;
    setSnap(liveStore.getSnapshot());
    return liveStore.subscribe(() => {
      setSnap(liveStore.getSnapshot());
    });
  }, [liveStore]);
  return snap;
}

function makeTranslator(propsT) {
  return (key, vars) => {
    const raw = typeof propsT === 'function' ? propsT(key) : key;
    const text = typeof raw === 'string' && raw.length > 0 ? raw : key;
    return vars ? fillTemplate(text, vars) : text;
  };
}

function resolveVisual(snap, agentId, fallbackEmblem, fallbackIconUrl) {
  const visual = agentId && snap?.agentVisualsById ? snap.agentVisualsById.get(agentId) : undefined;
  return {
    emblem: visual?.emblem || fallbackEmblem,
    iconDataUrl: visual !== undefined ? visual.iconDataUrl : (fallbackIconUrl || ''),
  };
}

function flattenChoices(option) {
  const choices = [];
  if (Array.isArray(option?.options)) {
    for (const c of option.options) {
      if (c && typeof c.value === 'string') {
        choices.push({ value: c.value, name: typeof c.name === 'string' && c.name ? c.name : c.value });
      }
    }
  }
  if (Array.isArray(option?.groups)) {
    for (const g of option.groups) {
      const groupName = typeof g?.name === 'string' && g.name ? g.name : '';
      if (Array.isArray(g?.options)) {
        for (const c of g.options) {
          if (c && typeof c.value === 'string') {
            const label = typeof c.name === 'string' && c.name ? c.name : c.value;
            choices.push({ value: c.value, name: groupName ? `${groupName} · ${label}` : label });
          }
        }
      }
    }
  }
  return choices;
}

function selectSessionHasHistory(s) {
  if (!s || typeof s !== 'object') return false;
  if (s.blank === false || s.promptAttempted === true || s.running === true) return true;
  const evs = typeof s.snapshotEvents === 'function'
    ? s.snapshotEvents()
    : Array.isArray(s.events)
      ? s.events
      : null;
  if (!Array.isArray(evs)) return false;
  return evs.some((ev) => ev?.type === 'user/message' || ev?.type === 'assistant/message' || ev?.role === 'user');
}

function useHasConversationHistory(props) {
  const fromSession = typeof props.useSession === 'function'
    ? props.useSession(selectSessionHasHistory)
    : false;
  const fromSummary = typeof props.useSessions === 'function' && props.sessionId
    ? props.useSessions((st) => Boolean(st?.byId?.[props.sessionId]?.blank === false)) === true
    : false;
  const modelProj = typeof props.useProjection === 'function'
    ? props.useProjection('modelSelection')
    : null;
  return Boolean(
    props.hasHistory === true ||
    fromSession ||
    fromSummary ||
    (modelProj && modelProj.lastUsed != null),
  );
}

function useIsSessionRunning(props) {
  const fromSession = typeof props.useSession === 'function'
    ? props.useSession((s) => Boolean(s?.running === true)) === true
    : false;
  return Boolean(props.sessionRunning === true || fromSession);
}

export function isAcpLeadRunning(lead, sessionRunning = false) {
  return Boolean(
    sessionRunning === true ||
    lead?.status === 'running' ||
    lead?.status === 'waiting_permission',
  );
}

export function needsAcpLeadRestoreConfirm(lead, hasHistory = false, sessionRunning = false) {
  return Boolean(
    isAcpLeadRunning(lead, sessionRunning) ||
    hasHistory === true ||
    (Array.isArray(lead?.steps) && lead.steps.length > 0),
  );
}

export function confirmAcpLeadRestore({
  lead,
  fallbackName,
  hasHistory = false,
  sessionRunning = false,
  tr,
  onRegisterCancel,
}) {
  if (!needsAcpLeadRestoreConfirm(lead, hasHistory, sessionRunning)) {
    return Promise.resolve(true);
  }
  const running = isAcpLeadRunning(lead, sessionRunning);
  const displayName = lead?.agentName || fallbackName || lead?.agentId || tr('leadTag');
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      onRegisterCancel?.(null);
      resolve(value);
    };
    const handle = showConfirm({
      tone: running ? 'danger' : 'default',
      title: tr(running ? 'leadRestoreRunningConfirmTitle' : 'leadRestoreConfirmTitle', { name: displayName }),
      text: tr(running ? 'leadRestoreRunningConfirmDesc' : 'leadRestoreConfirmDesc', { name: displayName }),
      cancelLabel: tr('cancelAction'),
      confirmLabel: tr(running ? 'leadRestoreRunningConfirmAction' : 'leadRestoreConfirmAction'),
      onConfirm: () => settle(true),
      onCancel: () => settle(false),
    });
    onRegisterCancel?.(() => {
      handle.close();
      settle(false);
    });
  });
}

function normalizeRemoteError(err) {
  const code = typeof err?.data?.code === 'string'
    ? err.data.code
    : typeof err?.code === 'string'
      ? err.code
      : '';
  const msg = typeof err?.message === 'string' ? err.message : String(err ?? 'Unknown error');
  return code ? `${code}: ${msg}` : msg;
}

function optionKindOf(opt) {
  const cat = typeof opt?.category === 'string' ? opt.category.toLowerCase().replaceAll('-', '_') : '';
  const id = typeof opt?.id === 'string' ? opt.id.toLowerCase().replaceAll('-', '_') : '';
  for (const candidate of [cat, id]) {
    if (candidate === 'model' || candidate === 'mode' || candidate === 'thought_level' || candidate === 'model_config') {
      return candidate;
    }
  }
  return '';
}

function resolveChoiceLabel(opt, rawValue) {
  if (typeof rawValue !== 'string' || !rawValue) return '';
  const choices = flattenChoices(opt);
  const found = choices.find((c) => c.value === rawValue);
  return found?.name || rawValue;
}

function buildCompactParamsSummary(lead, discoveredOptions, tr) {
  const cfg = lead?.configOptions && typeof lead.configOptions === 'object' ? lead.configOptions : {};
  const opts = Array.isArray(discoveredOptions) ? discoveredOptions : [];
  const parts = [];
  for (const kind of ['model', 'mode']) {
    const opt = opts.find((o) => optionKindOf(o) === kind && o.type === 'select');
    const id = opt?.id ?? kind;
    const rawVal = typeof cfg[id] === 'string' && cfg[id]
      ? cfg[id]
      : (typeof opt?.currentValue === 'string' ? opt.currentValue : '');
    if (rawVal) {
      parts.push(resolveChoiceLabel(opt && lead.agentId === 'codex' ? localizeCodexOption(opt, tr) : opt, rawVal));
    }
  }
  return parts.length > 0 ? parts.join(' · ') : tr('leadParamsDefaultSummary');
}


function formatUsageCost(amount, currency) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return '';
  const num = amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2);
  const cur = typeof currency === 'string' ? currency.trim() : '';
  if (!cur) return '';
  if (cur.toUpperCase() === 'USD') return `$${num}`;
  return `${num} ${cur}`;
}

function describeContextUsage(contextUsage) {
  if (!contextUsage || typeof contextUsage !== 'object' || Array.isArray(contextUsage)) return null;
  const used = contextUsage.used;
  const size = contextUsage.size;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return null;
  const percent = Math.min(100, Math.round((used / size) * 100));
  const tone = percent >= 95 ? 'danger' : percent >= 80 ? 'warn' : 'default';
  return {
    percent,
    tone,
    usedText: formatCompactTokens(used),
    sizeText: formatCompactTokens(size),
    costText: formatUsageCost(contextUsage.costAmount, contextUsage.costCurrency),
  };
}

export function AcpLeadDrawer(props) {
  const { open, onClose, sessionId, initialAgentId, liveStore, readRemote } = props;
  const tr = makeTranslator(props.t);
  const snap = subscribeStore(liveStore);
  const lead = sessionId && snap.leadBySessionId ? snap.leadBySessionId.get(sessionId) : undefined;
  const catalogList = Array.isArray(snap.catalogAgents) ? snap.catalogAgents : [];

  const [draftOptions, setDraftOptions] = React.useState({});
  const [refreshedOptions, setRefreshedOptions] = React.useState(null);
  const [refreshing, setRefreshing] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [errorText, setErrorText] = React.useState('');
  const mountedRef = React.useRef(true);
  const confirmingRef = React.useRef(false);
  const confirmSeqRef = React.useRef(0);
  const localConfirmCancelRef = React.useRef(null);
  const drawerHasHistory = useHasConversationHistory(props);
  const sessionRunning = useIsSessionRunning(props);
  const initKeyRef = React.useRef('');
  const refreshSeqRef = React.useRef(0);
  const activeAgentId = lead?.active ? (lead.agentId || '') : (initialAgentId || '');
  const slot = sessionAccount(lead);
  const fallbackAccount = useLeadAccount(open && !props.account ? lead : null, readRemote, snap.remoteReady, tr, liveStore?.quotaFeed);
  const account = props.account ?? fallbackAccount;
  const savedOptions = lead?.configOverrides ?? lead?.configOptions ?? {};
  const dirty = Object.keys(savedOptions).length !== Object.keys(draftOptions).length ||
    Object.keys(draftOptions).some(key => draftOptions[key] !== savedOptions[key]);
  const change = useLeadSwitch({
    account, open, sessionId, liveStore, readRemote, tr, dirty, ready: snap.remoteReady,
    running: isAcpLeadRunning(lead, sessionRunning), busy: saving || refreshing,
  });
  const busy = Boolean(saving || change.switching || change.confirming);
  const openTargetRef = React.useRef({ open: false, sessionId: '', agentId: '' });
  openTargetRef.current = {
    open: Boolean(open),
    sessionId: sessionId || '',
    agentId: activeAgentId || '',
  };

  const cancelLocalConfirm = React.useCallback(() => {
    confirmSeqRef.current += 1;
    localConfirmCancelRef.current?.();
    localConfirmCancelRef.current = null;
    confirmingRef.current = false;
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelLocalConfirm();
    };
  }, [cancelLocalConfirm]);

  React.useEffect(() => {
    refreshSeqRef.current += 1;
    setRefreshedOptions(null);
    setRefreshing(false);
    cancelLocalConfirm();
    if (!open) {
      initKeyRef.current = '';
    }
    return cancelLocalConfirm;
  }, [open, sessionId, activeAgentId, slot, cancelLocalConfirm]);
  const activeCatalogAgent = React.useMemo(
    () => (activeAgentId ? catalogList.find((a) => a && a.id === activeAgentId) ?? null : null),
    [catalogList, activeAgentId],
  );

  React.useEffect(() => {
    if (!open || activeCatalogAgent || !snap.remoteReady) return undefined;
    const remote = typeof readRemote === 'function' ? readRemote() : null;
    if (!remote || typeof remote.acpAgentsCatalog !== 'function' || typeof liveStore?.setCatalogVisuals !== 'function') {
      return undefined;
    }
    let cancelled = false;
    const epochs = liveStore.captureSyncEpochs?.();
    void (async () => {
      try {
        const cat = unwrapRemoteResult(await remote.acpAgentsCatalog());
        if (!cancelled && Array.isArray(cat?.agents)) {
          liveStore.setCatalogVisuals(cat.agents, epochs?.visualsEpoch);
        }
      } catch {
        // Ignore transient catalog lookup failure on drawer open.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, activeCatalogAgent, snap.remoteReady, readRemote, liveStore]);

  React.useEffect(() => {
    if (!open) return;
    const desiredKey = `${sessionId ?? ''}:${activeAgentId}:${slot ?? ''}`;
    if (initKeyRef.current === desiredKey) return;
    initKeyRef.current = desiredKey;
    setErrorText('');
    setDraftOptions(lead?.active ? { ...(lead.configOverrides ?? lead.configOptions) } : {});
  }, [open, sessionId, activeAgentId, slot, lead?.active, lead?.configOverrides, lead?.configOptions]);

  // A catalog probe always belongs to the default account. Bound sessions receive their
  // options from their own lead stream, never from a possibly different account's catalog.
  const canProbe = !slot || account?.view?.codexSlot === slot;
  const rawDiscovered = (!slot ? refreshedOptions : null)
    ?? (Array.isArray(lead?.discoveredOptions) && lead.discoveredOptions.length > 0
      ? lead.discoveredOptions
      : (!slot && Array.isArray(activeCatalogAgent?.discoveredOptions) ? activeCatalogAgent.discoveredOptions : []));
  const activeReasoningControl = resolveAcpReasoningControl(rawDiscovered, lead?.active ? lead.configOptions : draftOptions);
  const hasEnhancedEffort = snap.enhancedEffortMounted === true;
  const nativeSliderOptionId = hasEnhancedEffort &&
    activeReasoningControl &&
    (activeReasoningControl.source === 'native_select' || activeReasoningControl.source === 'native_boolean')
    ? activeReasoningControl.optionId
    : null;
  const editableOptions = rawDiscovered.filter((opt) => opt && opt.id !== nativeSliderOptionId)
    .map(opt => activeAgentId === 'codex' ? localizeCodexOption(opt, tr, lead?.configOptions?.[opt.id]) : opt);
  const modelOptId = editableOptions.find((o) => optionKindOf(o) === 'model')?.id ?? 'model';
  const modeOptId = editableOptions.find((o) => optionKindOf(o) === 'mode')?.id ?? 'mode';

  const displayName = lead?.agentName || activeCatalogAgent?.displayName || activeAgentId || tr('leadTag');
  const vis = activeAgentId
    ? resolveVisual(snap, activeAgentId, lead?.emblem || activeCatalogAgent?.emblem, activeCatalogAgent?.iconDataUrl)
    : null;
  const drawerCtxUsage = lead?.active ? describeContextUsage(lead.contextUsage) : null;

  const handleRefreshOptions = async () => {
    const remote = typeof readRemote === 'function' ? readRemote() : null;
    if (!remote || typeof remote.probeAcpAgent !== 'function' || !activeAgentId || refreshing || busy || !canProbe) return;
    const reqAgentId = activeAgentId;
    const reqSessionId = sessionId || '';
    const seq = ++refreshSeqRef.current;
    setRefreshing(true);
    setErrorText('');
    try {
      const res = unwrapRemoteResult(await remote.probeAcpAgent({ id: reqAgentId }));
      const nextOpts = Array.isArray(res?.discoveredOptions) ? res.discoveredOptions : [];
      if (mountedRef.current) {
        if (!slot && res?.ok && nextOpts.length > 0) {
          liveStore?.updateAgentDiscoveredOptions?.(reqAgentId, nextOpts);
        }
        const cur = openTargetRef.current;
        const stillTarget = cur.open && cur.sessionId === reqSessionId && cur.agentId === reqAgentId && refreshSeqRef.current === seq;
        if (stillTarget) {
          if (!slot && res?.ok && nextOpts.length > 0) {
            setRefreshedOptions(nextOpts);
          }
          if (res?.ok) {
            showToast({ tone: 'ok', text: tr('leadRefreshOptionsOk'), closeLabel: tr('drawerClose') });
          } else {
            setErrorText(tr('leadActionFailed', { detail: res?.message || 'ACP_PROBE_FAILED' }));
          }
        }
      }
    } catch (err) {
      const cur = openTargetRef.current;
      if (mountedRef.current && cur.open && cur.sessionId === reqSessionId && cur.agentId === reqAgentId && refreshSeqRef.current === seq) {
        setErrorText(tr('leadActionFailed', { detail: normalizeRemoteError(err) }));
      }
    } finally {
      if (mountedRef.current && refreshSeqRef.current === seq) setRefreshing(false);
    }
  };

  const handleApplyParams = async () => {
    const remote = typeof readRemote === 'function' ? readRemote() : null;
    if (!remote || typeof remote.updateAcpLeadConfig !== 'function' || !sessionId || !lead?.active || busy) return;
    setSaving(true);
    setErrorText('');
    try {
      const cleanedDraft = {};
      const editableHasThoughtId = editableOptions.some((opt) => opt.id === 'thought_level');
      for (const [key, val] of Object.entries(draftOptions)) {
        if (nativeSliderOptionId && key === nativeSliderOptionId) continue;
        if (hasEnhancedEffort && !nativeSliderOptionId && !editableHasThoughtId && key.toLowerCase().replaceAll('-', '_') === 'thought_level') continue;
        cleanedDraft[key] = val;
      }
      const view = unwrapRemoteResult(
        await remote.updateAcpLeadConfig({
          sessionId,
          configOptions: cleanedDraft,
        }),
      );
      if (view && typeof liveStore?.upsertLeadView === 'function') {
        liveStore.upsertLeadView(view);
      }
      showToast({
        tone: 'ok',
        text: tr('leadToastUpdated', { name: displayName }),
        closeLabel: tr('drawerClose'),
      });
      if (mountedRef.current) onClose?.();
    } catch (err) {
      if (mountedRef.current) {
        setErrorText(tr('leadActionFailed', { detail: normalizeRemoteError(err) }));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleRestoreNative = async () => {
    const remote = typeof readRemote === 'function' ? readRemote() : null;
    if (!remote || typeof remote.restoreAcpLeadNative !== 'function' || !sessionId || busy || confirmingRef.current) return;
    if (needsAcpLeadRestoreConfirm(lead, drawerHasHistory, sessionRunning)) {
      const reqSessionId = sessionId;
      const reqAgentId = activeAgentId;
      const seq = ++confirmSeqRef.current;
      confirmingRef.current = true;
      let confirmed = false;
      try {
        confirmed = typeof props.confirmRestoreNative === 'function'
          ? await props.confirmRestoreNative({
              sessionId: reqSessionId,
              hasHistory: drawerHasHistory,
              sessionRunning,
              fallbackName: displayName,
              onRegisterLocalCancel: (fn) => {
                if (confirmSeqRef.current === seq) localConfirmCancelRef.current = fn;
              },
            })
          : await confirmAcpLeadRestore({
              lead,
              fallbackName: displayName,
              hasHistory: drawerHasHistory,
              sessionRunning,
              tr,
              onRegisterCancel: (fn) => {
                if (confirmSeqRef.current === seq) localConfirmCancelRef.current = fn;
              },
            });
      } finally {
        if (confirmSeqRef.current === seq) {
          confirmingRef.current = false;
          localConfirmCancelRef.current = null;
        }
      }
      if (
        !confirmed ||
        confirmSeqRef.current !== seq ||
        !mountedRef.current ||
        !openTargetRef.current.open ||
        openTargetRef.current.sessionId !== reqSessionId ||
        openTargetRef.current.agentId !== reqAgentId
      ) {
        return;
      }
    }
    setSaving(true);
    setErrorText('');
    try {
      const view = unwrapRemoteResult(await remote.restoreAcpLeadNative({ sessionId }));
      if (view && typeof liveStore?.upsertLeadView === 'function') {
        liveStore.upsertLeadView(view);
      }
      showToast({
        tone: 'ok',
        text: tr('leadToastRestored'),
        closeLabel: tr('drawerClose'),
      });
      if (mountedRef.current) onClose?.();
    } catch (err) {
      if (mountedRef.current) {
        setErrorText(tr('leadActionFailed', { detail: normalizeRemoteError(err) }));
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const footer = h(
    'div',
    { className: 'omni-ui-acpLeadFooter' },
    h(
      'div',
      { className: 'omni-ui-acpLeadFooterActions' },
      lead?.active
        ? h(
            Button,
            {
              variant: 'ghost',
              disabled: busy || refreshing,
              'data-testid': 'acp-lead-restore-btn',
              onClick: () => { void handleRestoreNative(); },
            },
            tr('leadRestoreBtn'),
          )
        : null,
      h(
        Button,
        {
          variant: 'ghost',
          disabled: busy,
          onClick: () => onClose?.(),
        },
        tr('cancelAction'),
      ),
      h(
        Button,
        {
          variant: 'primary',
          busy,
          disabled: busy || refreshing || !lead?.active || !snap.remoteReady,
          'data-testid': 'acp-lead-confirm-btn',
          onClick: () => { void handleApplyParams(); },
        },
        tr('leadApplyBtn'),
      ),
    ),
    h('p', { className: 'omni-ui-acpLeadFooterHint' }, tr('leadDrawerFooterHint')),
  );

  const drawerTitle = lead?.active && vis
    ? h(
        'span',
        { className: 'omni-ui-acpLeadDrawerTitleRow' },
        h(AcpAgentBadgeIcon, {
          agentId: activeAgentId,
          emblem: vis.emblem,
          iconDataUrl: vis.iconDataUrl,
          size: 'sm',
        }),
        h('span', null, tr('leadDrawerParamsTitle', { name: displayName })),
      )
    : tr('leadDrawerTitle');

  const drawerDescription = !lead?.active
    ? tr('leadDrawerParamsDescNoEffort')
    : !hasEnhancedEffort
      ? (activeReasoningControl ? tr('leadDrawerParamsDescBasic') : tr('leadDrawerParamsDescNoEffort'))
      : activeReasoningControl?.source === 'native_select' || activeReasoningControl?.source === 'native_boolean'
        ? tr('leadDrawerParamsDesc')
        : activeReasoningControl?.source === 'model_variant'
          ? tr('leadDrawerParamsDescVariant')
          : tr('leadDrawerParamsDescNoEffort');

  return h(
    Drawer,
    {
      open: Boolean(open),
      onClose,
      eyebrow: slot ? undefined : tr('leadDrawerParamsEyebrow'),
      title: drawerTitle,
      description: slot ? undefined : drawerDescription,
      closeLabel: tr('drawerClose'),
      size: 'md',
      busy: Boolean(saving || change.switching),
      footer: change.footer || footer,
    },
    h(
      'div',
      { className: 'omni-ui-acpLeadDrawerBody', 'data-testid': 'acp-lead-drawer-body' },
      errorText
        ? h(Banner, { tone: 'err' }, errorText)
        : null,
      !lead?.active || !activeAgentId
        ? h(EmptyState, {
            title: tr('leadDrawerNoActiveTitle'),
            description: tr('leadDrawerNoActiveDesc'),
            surface: 'card',
          })
        : h(
            React.Fragment,
            null,
            change.cards,
            drawerCtxUsage
              ? h(
                  Card,
                  {
                    variant: 'subtle',
                    tone: drawerCtxUsage.tone === 'danger' ? 'err' : drawerCtxUsage.tone === 'warn' ? 'warn' : 'neutral',
                    className: 'omni-ui-acpLeadContextCard',
                    'data-testid': 'acp-lead-context-usage',
                  },
                  h(Progress, {
                    label: tr('leadContextUsageTitle', { percent: String(drawerCtxUsage.percent) }),
                    value: drawerCtxUsage.percent,
                    max: 100,
                  }),
                  h(
                    'p',
                    {
                      className: 'omni-ui-acpLeadFooterHint',
                      'data-testid': 'acp-lead-context-usage-detail',
                    },
                    drawerCtxUsage.costText
                      ? tr('leadContextUsageDetailWithCost', {
                          used: drawerCtxUsage.usedText,
                          size: drawerCtxUsage.sizeText,
                          cost: drawerCtxUsage.costText,
                        })
                      : tr('leadContextUsageDetail', {
                          used: drawerCtxUsage.usedText,
                          size: drawerCtxUsage.sizeText,
                        }),
                  ),
                )
              : null,
            h(
              'div',
              { className: 'omni-ui-acpLeadDrawerRefreshRow' },
              h(
                'span',
                { className: 'omni-ui-acpLeadFooterHint' },
                refreshing ? tr('leadRefreshingOptions') : slot ? tr('leadParamsLabel') : tr('leadDrawerOptionsTitle', { name: displayName }),
              ),
              canProbe ? h(
                Button,
                {
                  variant: 'default',
                  size: 'sm',
                  orbit: refreshing,
                  disabled: busy || refreshing || !snap.remoteReady,
                  'data-testid': 'acp-lead-refresh-options',
                  onClick: () => { void handleRefreshOptions(); },
                },
                tr('leadRefreshOptionsBtn'),
              ) : h('span', { className: 'omni-ui-acpLeadFooterHint' }, tr('leadSessionOptions')),
            ),
            h(
              'div',
              { className: slot && editableOptions.length > 1 ? 'omni-ui-formGrid omni-ui-formGrid--2' : 'omni-ui-acpLeadConfigGroup' },
              editableOptions.length === 0
                ? h('p', { className: 'omni-ui-acpLeadFooterHint' }, tr('leadDrawerOptionsEmpty'))
                : editableOptions.map((opt) => {
                    if (opt.type === 'boolean') {
                      const checked = typeof draftOptions[opt.id] === 'boolean'
                        ? draftOptions[opt.id]
                        : (lead?.configOptions?.[opt.id] ?? opt.currentValue) === true;
                      return h(Switch, {
                        key: opt.id,
                        label: opt.name || opt.id,
                        description: opt.description,
                        align: 'between',
                        checked,
                        disabled: busy || refreshing,
                        onChange: (ev) => {
                          const nextVal = Boolean(ev?.target?.checked);
                          setDraftOptions((prev) => ({ ...prev, [opt.id]: nextVal }));
                        },
                      });
                    }
                    const choices = flattenChoices(opt);
                    if (choices.length === 0) return null;
                    const currentVal = typeof draftOptions[opt.id] === 'string' ? draftOptions[opt.id] : '';
                    return h(
                      Field,
                      { key: opt.id, label: opt.name || opt.id, hint: opt.description },
                      h(
                        Select,
                        {
                          value: currentVal,
                          disabled: busy || refreshing,
                          'data-testid': `acp-lead-opt-${opt.id}`,
                          onChange: (ev) => {
                            const nextVal = String(ev?.target?.value ?? '');
                            setDraftOptions((prev) => {
                              const copy = { ...prev };
                              if (nextVal) copy[opt.id] = nextVal;
                              else delete copy[opt.id];
                              return copy;
                            });
                          },
                        },
                        h('option', { value: '' }, tr('followAssistantDefault')),
                        choices.map((c) => h('option', { key: c.value, value: c.value }, c.name)),
                      ),
                    );
                  }),
            ),
            h(
              Disclosure,
              {
                title: tr('leadManualFallbackTitle'),
                defaultOpen: false,
                'data-testid': 'acp-lead-manual-fallback',
              },
              h(
                'div',
                { className: 'omni-ui-acpLeadConfigGroup' },
                h('p', { className: 'omni-ui-acpLeadFooterHint' }, tr('leadManualFallbackHint')),
                h(
                  Field,
                  { label: tr('leadManualModelLabel') },
                  // @omni-ui-enumerable-fallback: External ACP assistant may omit dynamic model list before probe completes.
                  h(TextInput, {
                    value: typeof draftOptions[modelOptId] === 'string' ? draftOptions[modelOptId] : '',
                    disabled: busy || refreshing,
                    'data-testid': 'acp-lead-manual-model',
                    onChange: (ev) => {
                      const nextVal = String(ev?.target?.value ?? '');
                      setDraftOptions((prev) => {
                        const copy = { ...prev };
                        if (nextVal) copy[modelOptId] = nextVal;
                        else delete copy[modelOptId];
                        return copy;
                      });
                    },
                  }),
                ),
                h(
                  Field,
                  { label: tr('leadManualModeLabel') },
                  // @omni-ui-enumerable-fallback: External ACP assistant may omit dynamic execution mode list before probe completes.
                  h(TextInput, {
                    value: typeof draftOptions[modeOptId] === 'string' ? draftOptions[modeOptId] : '',
                    disabled: busy || refreshing,
                    'data-testid': 'acp-lead-manual-mode',
                    onChange: (ev) => {
                      const nextVal = String(ev?.target?.value ?? '');
                      setDraftOptions((prev) => {
                        const copy = { ...prev };
                        if (nextVal) copy[modeOptId] = nextVal;
                        else delete copy[modeOptId];
                        return copy;
                      });
                    },
                  }),
                ),
              ),
            ),
          ),
    ),
  );
}

function quotaSummary(account, tr) {
  const {slot, details, loading} = account;
  const current = details(slot);
  const items = meters(current, tr);
  const stale = Boolean(current?.staleMeters?.length);
  const time = stale ? formatClock(current.lastSuccessAt) : null;
  const name = [tr(SLOT_NAMES[slot]), plan(current)].filter(Boolean).join(' · ');
  const missing = loading ? tr('accountReadingShort') : current?.state === 'unauthenticated' ? tr('accountNeedsLogin') : tr('leadQuotaRetry');
  const fiveHour = items.find(item => item.period === 'fiveHour');
  const weekly = items.find(item => item.period === 'weekly');
  const hasWindow = Number.isFinite(fiveHour?.remaining) || Number.isFinite(weekly?.remaining);
  const readings = items.map(item => item.label + ' ' + item.value);
  if (hasWindow && !fiveHour) readings.unshift(tr('leadFiveHours') + ' ' + tr('leadQuotaNoReading'));
  if (hasWindow && !weekly) readings.push(tr('leadWeekly') + ' ' + tr('leadQuotaNoReading'));
  const summary = items.length ? [tr('leadRemaining'), ...readings].join('  ') : missing;
  const warning = stale ? [tr('leadQuotaStale'), time].filter(Boolean).join(' ') : '';
  const title = [name, summary, warning].filter(Boolean).join(' · ');
  const compact = hasWindow
    ? h(QuotaRings, {fiveHour: fiveHour?.remaining ?? null, weekly: weekly?.remaining ?? null, stale})
    : h('span', null, tr(loading ? 'accountReadingShort' : 'leadQuotaNoReading'));
  return { name, items, missing, stale, time, title, compact, fiveHour, weekly, hasWindow };
}

function ComposerQuota({sessionId, liveStore, account, tr}) {
  const q = quotaSummary(account, tr);
  const {anchor, wide, hidden} = useComposerFit(sessionId, liveStore, q.title);
  if (hidden) return null;
  return h('span', {ref: anchor, className: 'omni-ui-acpQuotaDock', 'data-stale': q.stale || undefined},
    h(Button, {
      variant: 'ghost', size: 'sm', className: 'omni-ui-acpQuotaPill',
      title: q.title, 'aria-label': q.title,
      'data-testid': 'acp-lead-quota-summary',
      onClick: () => liveStore.openLeadDrawer({sessionId, agentId: 'codex'}),
    }, h('span', null, wide ? q.name : tr(account.slot === 'local' ? 'leadQuotaLocal' : 'leadQuotaSecond')),
    wide ? (q.items.length ? h(React.Fragment, null,
      h('span', null, tr('leadRemaining')),
      q.items.map(({ key, label, value, remaining }) => h('span', { key }, label, ' ',
        h('strong', { 'data-level': remaining < 5 ? 'low' : remaining <= 20 ? 'warn' : 'normal' }, value))),
    ) : h('span', null, q.missing)) : q.compact,
    wide && q.stale && h(Badge, {tone:'warn'}, tr('leadQuotaStale')),
    wide && q.time && h('span', null, q.time)),
    wide && (q.stale || !q.items.length || account.loading) && h(Button, {
      variant: 'ghost', size: 'sm', className: 'omni-ui-acpQuotaRefresh',
      orbit: account.loading, disabled: account.loading, onClick: account.refresh,
    }, tr(q.stale || account.loading ? 'accountRefresh' : 'retryAction')));
}

export function AcpLeadQuotaDock({sessionId, liveStore, t}) {
  const snap = subscribeStore(liveStore);
  const account = snap.quotaBySessionId?.get(sessionId);
  if (snap.narrowHeader?.has(sessionId)) return null;
  if (!account || account.slot !== sessionAccount(snap.leadBySessionId.get(sessionId))) return null;
  return h(ComposerQuota, { key: sessionId, sessionId, liveStore, account, tr: makeTranslator(t) });
}

export function AcpLeadInfoButton({sessionId, liveStore, t}) {
  const snap = subscribeStore(liveStore);
  const lead = snap.leadBySessionId?.get(sessionId);
  if (!lead?.active || !snap.narrowHeader?.has(sessionId)) return null;
  const vis = resolveVisual(snap, lead.agentId, lead.emblem);
  const title = makeTranslator(t)('leadInfoTitle') + ' · ' + (lead.agentName || lead.agentId);
  return h(IconButton, {
    className: 'omni-ui-acpInfoButton', title, 'aria-label': title, 'aria-haspopup':'dialog',
    'aria-expanded': Boolean(snap.drawerRequest?.info && snap.drawerRequest.sessionId === sessionId),
    'data-testid': 'acp-lead-info-button',
    onClick: () => liveStore.openLeadDrawer({sessionId, agentId:lead.agentId, info:true}),
  }, h(AcpAgentBadgeIcon, {agentId:lead.agentId, ...vis, size:'sm'}),
     h('span', {className:'omni-ui-acpInfoMark', 'aria-hidden':true}, 'ⓘ'));
}

export function AcpLeadHeaderBadge(props) {
  const { sessionId, liveStore, readRemote } = props;
  const tr = makeTranslator(props.t);
  const snap = subscribeStore(liveStore);
  const hasHistory = useHasConversationHistory(props);
  const sessionRunning = useIsSessionRunning(props);
  const [drawerOpen, setDrawerOpen] = React.useState(false);

  const lead = sessionId && snap.leadBySessionId ? snap.leadBySessionId.get(sessionId) : undefined;
  const { seat, room, narrow } = useHeaderFit(sessionId, liveStore, Boolean(lead?.active));
  React.useEffect(() => {
    if (!lead?.active && drawerOpen) {
      setDrawerOpen(false);
    }
  }, [lead?.active, drawerOpen]);
  if (!lead?.active) return null;

  const vis = resolveVisual(snap, lead.agentId, lead.emblem, undefined);
  const displayName = lead.agentName || lead.agentId || tr('leadTag');
  const status = lead.status || 'idle';
  const ctxUsage = describeContextUsage(lead.contextUsage);
  const headerTitle = ctxUsage
    ? (ctxUsage.costText
        ? tr('leadHeaderTitleWithContextCost', {
            name: displayName,
            percent: String(ctxUsage.percent),
            used: ctxUsage.usedText,
            size: ctxUsage.sizeText,
            cost: ctxUsage.costText,
          })
        : tr('leadHeaderTitleWithContext', {
            name: displayName,
            percent: String(ctxUsage.percent),
            used: ctxUsage.usedText,
            size: ctxUsage.sizeText,
          }))
    : tr('leadHeaderTitle', { name: displayName });
  const account = (narrow || snap.compactQuota?.has(sessionId)) && snap.quotaBySessionId?.get(sessionId);
  const quota = account && account.slot === sessionAccount(lead) ? quotaSummary(account, tr) : null;
  const title = quota ? headerTitle + '\n' + quota.title : headerTitle;
  const hidden = narrow && (room < 48 || !quota?.hasWindow);
  const text = narrow && room >= 178 && !quota?.stale
    && Number.isFinite(quota?.fiveHour?.remaining) && Number.isFinite(quota?.weekly?.remaining);

  return h(
    React.Fragment,
    null,
    h('span', {ref:seat, className:'omni-ui-acpHeaderSeat', hidden},
    !hidden && h(
      Button,
      {
        variant: 'ghost',
        size: 'sm',
        className: 'omni-ui-acpLeadHeaderBadge',
        'data-fit': narrow ? (text ? 'text' : 'rings') : undefined,
        'data-state': status,
        'data-testid': `acp-lead-header-${sessionId}`,
        title,
        'data-quota': quota ? 'compact' : undefined,
        'aria-label': quota ? title : undefined,
        onClick: () => {
          if (sessionAccount(lead) && liveStore?.hasDrawerHost?.(sessionId)) {
            liveStore.openLeadDrawer({ sessionId, agentId: lead.agentId, hasHistory, sessionRunning, info:narrow });
          } else setDrawerOpen(true);
        },
      },
      narrow ? (text ? [quota.fiveHour, quota.weekly].map(item => item.label + ' ' + item.value).join(' · ') : quota.compact)
      : h(React.Fragment, null, h(AcpAgentBadgeIcon, {
        agentId: lead.agentId,
        emblem: vis.emblem,
        iconDataUrl: vis.iconDataUrl,
        size: 'sm',
      }),
      quota ? quota.compact : h('span', { className: 'omni-ui-acpLeadHeaderName' }, displayName),
      ctxUsage
        ? h('span', {
            className: 'omni-ui-acpLeadHeaderContext',
            'data-tone': ctxUsage.tone,
            'data-testid': 'acp-lead-header-context',
          }, `${ctxUsage.percent}%`)
        : null,
      h('span', {
        className: `omni-ui-acpLeadHeaderDot omni-ui-acpLeadHeaderDot--${status}`,
        'aria-hidden': 'true',
      })),
    )),
    (drawerOpen || !sessionAccount(lead) || !liveStore?.hasDrawerHost?.(sessionId)) && h(AcpLeadDrawer, {
      open: drawerOpen,
      onClose: () => setDrawerOpen(false),
      sessionId,
      hasHistory,
      sessionRunning,
      t: props.t,
      liveStore,
      readRemote,
      confirmRestoreNative: props.confirmRestoreNative,
    }),
  );
}

export function AcpLeadRowBadge(props) {
  const { sessionId, liveStore } = props;
  const tr = makeTranslator(props.t);
  const snap = subscribeStore(liveStore);
  if (!sessionId) return null;
  const lead = snap.leadBySessionId ? snap.leadBySessionId.get(sessionId) : undefined;
  if (!lead?.active) return null;

  const vis = resolveVisual(snap, lead.agentId, lead.emblem, undefined);
  const displayName = lead.agentName || lead.agentId || tr('leadTag');

  return h(
    'span',
    {
      className: 'omni-ui-acpLeadRowBadge',
      title: tr('leadRowBadgeTitle', { name: displayName }),
      'data-testid': `acp-lead-row-${sessionId}`,
    },
    h(AcpAgentBadgeIcon, {
      agentId: lead.agentId,
      emblem: vis.emblem,
      iconDataUrl: vis.iconDataUrl,
      size: 'sm',
    }),
  );
}

export function AcpLeadModelLabel(props) {
  const { provider, model, placement = 'trigger', selected = false, liveStore } = props;
  const tr = makeTranslator(props.t);
  const snap = subscribeStore(liveStore);

  if (provider?.id !== ACP_LEAD_PROVIDER) {
    return h('span', { className: 'omni-ui-acpLeadLabelName' }, model?.name || model?.id || '');
  }

  const agentId = model?.id || '';
  const catalogMatch = Array.isArray(snap.catalogAgents) ? snap.catalogAgents.find((a) => a?.id === agentId) : undefined;
  const vis = resolveVisual(snap, agentId, catalogMatch?.emblem, catalogMatch?.iconDataUrl);
  const displayName = catalogMatch?.displayName || model?.name || agentId;

  return h(
    'span',
    {
      className: 'omni-ui-acpLeadLabel',
      'data-placement': placement,
      'data-selected': selected ? 'true' : undefined,
      'data-testid': `acp-lead-model-label-${placement}`,
    },
    h(AcpAgentBadgeIcon, {
      agentId,
      emblem: vis.emblem,
      iconDataUrl: vis.iconDataUrl,
      size: 'sm',
    }),
    h('span', { className: 'omni-ui-acpLeadLabelName' }, displayName),
    h('span', { className: 'omni-ui-acpLeadLabelTag' }, tr('leadTag')),
  );
}

export function AcpLeadModelOption(props) {
  const { sessionId, locked = false, dismiss, liveStore, readRemote } = props;
  const tr = makeTranslator(props.t);
  const snap = subscribeStore(liveStore);
  const hasHistory = useHasConversationHistory(props);
  const sessionRunning = useIsSessionRunning(props);
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [restoring, setRestoring] = React.useState(false);
  const mountedRef = React.useRef(true);
  const localConfirmCancelRef = React.useRef(null);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      localConfirmCancelRef.current?.();
      localConfirmCancelRef.current = null;
    };
  }, []);

  const lead = sessionId && snap.leadBySessionId ? snap.leadBySessionId.get(sessionId) : undefined;
  if (!lead?.active) return null;

  const catalogMatch = Array.isArray(snap.catalogAgents)
    ? snap.catalogAgents.find((a) => a?.id === lead.agentId)
    : undefined;
  const discovered = (Array.isArray(lead.discoveredOptions) && lead.discoveredOptions.length > 0)
    ? lead.discoveredOptions
    : sessionAccount(lead) ? [] : (catalogMatch?.discoveredOptions ?? []);
  const paramsSummary = buildCompactParamsSummary(lead, discovered, tr);

  const handleOpenDrawer = () => {
    if (typeof liveStore?.openLeadDrawer === 'function' && liveStore?.hasDrawerHost?.(sessionId)) {
      dismiss?.();
      liveStore.openLeadDrawer({ sessionId, hasHistory, sessionRunning, agentId: lead.agentId || undefined });
    } else {
      setDrawerOpen(true);
    }
  };

  const handleQuickRestore = async () => {
    if (!sessionId || restoring) return;
    const needsConfirm = needsAcpLeadRestoreConfirm(lead, hasHistory, sessionRunning);
    if (typeof props.requestRestoreNative === 'function') {
      if (needsConfirm) {
        dismiss?.();
        void props.requestRestoreNative({
          sessionId,
          hasHistory,
          sessionRunning,
          notifySuccess: true,
          notifyError: 'always',
        });
        return;
      }
      setRestoring(true);
      try {
        const res = await props.requestRestoreNative({
          sessionId,
          hasHistory: false,
          sessionRunning: false,
          notifySuccess: true,
          notifyError: 'return',
        });
        if (res?.ok) {
          dismiss?.();
        } else if (!res?.notified) {
          props.reportFailure?.(tr('leadActionFailed', { detail: res?.error || 'ACP_LEAD_RESTORE_FAILED' }));
        }
      } finally {
        if (mountedRef.current) setRestoring(false);
      }
      return;
    }
    const remote = typeof readRemote === 'function' ? readRemote() : null;
    if (!remote || typeof remote.restoreAcpLeadNative !== 'function') return;
    if (needsConfirm) {
      const confirmed = await confirmAcpLeadRestore({
        lead,
        fallbackName: lead?.agentName || catalogMatch?.displayName,
        hasHistory,
        sessionRunning,
        tr,
        onRegisterCancel: (fn) => {
          localConfirmCancelRef.current = fn;
        },
      });
      localConfirmCancelRef.current = null;
      if (!confirmed || !mountedRef.current) return;
    }
    setRestoring(true);
    try {
      const view = unwrapRemoteResult(await remote.restoreAcpLeadNative({ sessionId }));
      if (view && typeof liveStore?.upsertLeadView === 'function') {
        liveStore.upsertLeadView(view);
      }
      showToast({
        tone: 'ok',
        text: tr('leadToastRestored'),
        closeLabel: tr('drawerClose'),
      });
      dismiss?.();
    } catch (err) {
      props.reportFailure?.(tr('leadActionFailed', { detail: normalizeRemoteError(err) }));
    } finally {
      if (mountedRef.current) setRestoring(false);
    }
  };

  return h(
    React.Fragment,
    null,
    h(
      'div',
      { className: 'omni-ui-tokens omni-ui-acpLeadMenuParamsWrap', 'data-testid': 'acp-lead-menu-option' },
      h(
        Button,
        {
          variant: 'ghost',
          className: 'omni-ui-acpLeadMenuParams',
          disabled: locked || restoring,
          'data-testid': 'acp-lead-option-open',
          onClick: handleOpenDrawer,
        },
        h('span', { className: 'omni-ui-acpLeadMenuParamsLabel' }, tr('leadParamsLabel')),
        h('span', { className: 'omni-ui-acpLeadMenuParamsVal', title: paramsSummary }, paramsSummary),
        h('span', { className: 'omni-ui-acpLeadMenuParamsChevron', 'aria-hidden': 'true' }, '›'),
      ),
      h(
        'div',
        { className: 'omni-ui-acpLeadMenuFoot' },
        h('span', { className: 'omni-ui-acpLeadMenuFootScope', title: tr('leadMenuFooterScope') }, tr('leadMenuFooterScope')),
        h(
          Button,
          {
            variant: 'link',
            size: 'sm',
            className: 'omni-ui-acpLeadMenuFootLink',
            disabled: locked || restoring,
            'data-testid': 'acp-lead-option-restore',
            onClick: () => { void handleQuickRestore(); },
          },
          tr('leadRestoreBtn'),
        ),
      ),
    ),
    (drawerOpen || !sessionAccount(lead) || !liveStore?.hasDrawerHost?.(sessionId)) && h(AcpLeadDrawer, {
      open: drawerOpen,
      onClose: () => {
        setDrawerOpen(false);
        const usingHost = typeof liveStore?.openLeadDrawer === 'function' && liveStore?.hasDrawerHost?.(sessionId);
        if (!usingHost) dismiss?.();
      },
      sessionId,
      hasHistory,
      sessionRunning,
      t: props.t,
      liveStore,
      readRemote,
      confirmRestoreNative: props.confirmRestoreNative,
    }),
  );
}

export function AcpLeadStatusDock(props) {
  const { sessionId, liveStore, readRemote } = props;
  const tr = makeTranslator(props.t);
  const snap = subscribeStore(liveStore);
  const dockHasHistory = useHasConversationHistory(props);
  const dockSessionRunning = useIsSessionRunning(props);
  const [busy, setBusy] = React.useState(false);
  const [keepDrawerMounted, setKeepDrawerMounted] = React.useState(false);
  const mountedRef = React.useRef(true);

  const lead = sessionId && snap.leadBySessionId ? snap.leadBySessionId.get(sessionId) : undefined;
  const drawerReq = snap.drawerRequest && snap.drawerRequest.sessionId === sessionId ? snap.drawerRequest : null;
  const account = useLeadAccount(lead, readRemote, snap.remoteReady, tr, liveStore?.quotaFeed);
  React.useLayoutEffect(() => {
    liveStore?.publishQuota?.(sessionId, account);
  }, [liveStore, sessionId, account]);
  React.useLayoutEffect(() => () => liveStore?.publishQuota?.(sessionId, null), [liveStore, sessionId]);
  const lastDrawerReqRef = React.useRef(null);
  if (drawerReq) {
    lastDrawerReqRef.current = drawerReq;
  }

  React.useEffect(() => {
    mountedRef.current = true;
    const unreg = typeof liveStore?.registerDrawerHost === 'function'
      ? liveStore.registerDrawerHost(sessionId)
      : undefined;
    return () => {
      mountedRef.current = false;
      unreg?.();
      liveStore?.closeLeadDrawer?.(sessionId);
    };
  }, [liveStore, sessionId]);

  React.useEffect(() => {
    if (drawerReq) {
      setKeepDrawerMounted(true);
      return undefined;
    }
    if (!keepDrawerMounted) return undefined;
    if (prefersReducedMotion()) {
      setKeepDrawerMounted(false);
      return undefined;
    }
    const timer = setTimeout(() => {
      if (mountedRef.current) setKeepDrawerMounted(false);
    }, OVERLAY_DRAWER_EXIT_MS + 40);
    timer.unref?.();
    return () => clearTimeout(timer);
  }, [drawerReq, keepDrawerMounted]);

  const activeReq = drawerReq ?? lastDrawerReqRef.current;
  const sameAssistant = lead?.active && activeReq?.agentId === lead.agentId;
  React.useEffect(() => {
    if (drawerReq?.info && !sameAssistant) liveStore.closeLeadDrawer(sessionId);
  }, [drawerReq, sameAssistant, liveStore, sessionId]);
  const showDrawer = (drawerReq || keepDrawerMounted) && activeReq?.sessionId === sessionId;
  const drawerEl = !showDrawer ? null : activeReq.info
    ? sameAssistant && h(LeadInfoSheet, {
        key: sessionId, open: Boolean(drawerReq),
        onClose: () => liveStore.closeLeadDrawer(sessionId),
        lead, tr, useProjection: props.useProjection, context: describeContextUsage(lead.contextUsage),
        slot: sessionAccount(lead), quota: account && account.slot === sessionAccount(lead) ? quotaSummary(account, tr) : null,
      })
    : h(AcpLeadDrawer, {
        key: sessionId,
        account,
        open: Boolean(drawerReq),
        onClose: () => liveStore?.closeLeadDrawer?.(sessionId),
        sessionId,
        hasHistory: Boolean(activeReq.hasHistory || dockHasHistory),
        sessionRunning: Boolean(activeReq.sessionRunning || dockSessionRunning),
        initialAgentId: activeReq.agentId,
        t: props.t,
        liveStore,
        readRemote,
        confirmRestoreNative: props.confirmRestoreNative,
      });

  if (!lead?.active || lead.status === 'idle' || lead.status === 'running') {
    // Keep the drawer in the same child position across permission and connection updates.
    return h(React.Fragment, null, null, drawerEl);
  }

  const displayName = lead.agentName || lead.agentId || tr('leadTag');
  const vis = resolveVisual(snap, lead.agentId, lead.emblem, undefined);
  const pending = lead.status === 'waiting_permission' ? lead.pendingPermission : null;
  const isErrorState = lead.status === 'error' || lead.status === 'disconnected';

  if (!pending && !isErrorState) {
    return h(React.Fragment, null, null, drawerEl);
  }

  const decide = async (allow) => {
    const remote = typeof readRemote === 'function' ? readRemote() : null;
    if (!remote || typeof remote.decideAcpLeadPermission !== 'function' || !pending || busy) return;
    setBusy(true);
    try {
      const res = unwrapRemoteResult(
        await remote.decideAcpLeadPermission({
          sessionId,
          requestId: pending.requestId,
          allow,
        }),
      );
      if (!res?.ok) {
        throw Object.assign(
          new Error(res?.message || res?.code || 'ACP_PERMISSION_FAILED'),
          ...(res?.code ? [{ code: res.code }] : []),
        );
      }
    } catch (err) {
      showToast({
        tone: 'danger',
        text: tr('leadActionFailed', { detail: normalizeRemoteError(err) }),
        closeLabel: tr('drawerClose'),
      });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const restoreNative = async () => {
    const remote = typeof readRemote === 'function' ? readRemote() : null;
    if (!remote || typeof remote.restoreAcpLeadNative !== 'function' || busy) return;
    setBusy(true);
    try {
      const view = unwrapRemoteResult(await remote.restoreAcpLeadNative({ sessionId }));
      if (view && typeof liveStore?.upsertLeadView === 'function') {
        liveStore.upsertLeadView(view);
      }
    } catch (err) {
      showToast({
        tone: 'danger',
        text: tr('leadActionFailed', { detail: normalizeRemoteError(err) }),
        closeLabel: tr('drawerClose'),
      });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  return h(
    React.Fragment,
    null,
    h(
      'div',
      {
        className: 'omni-ui-acpLeadDock',
        'data-tone': isErrorState ? 'err' : 'warn',
        'data-testid': `acp-lead-dock-${sessionId}`,
      },
      h(
        'div',
        { className: 'omni-ui-acpLeadDockLead' },
        h(AcpAgentBadgeIcon, {
          agentId: lead.agentId,
          emblem: vis.emblem,
          iconDataUrl: vis.iconDataUrl,
          size: 'sm',
        }),
        h(
          'div',
          { className: 'omni-ui-acpLeadDockCopy' },
          h(
            'span',
            { className: 'omni-ui-acpLeadDockTitle' },
            pending
              ? (pending.title || tr('leadDockWaiting', { name: displayName }))
              : tr('leadDockDisconnected', { name: displayName }),
          ),
          h(
            'span',
            { className: 'omni-ui-acpLeadDockDetail' },
            pending
              ? (pending.detail || tr('leadDockWaiting', { name: displayName }))
              : (lead.errorMessage || lead.summary || ''),
          ),
        ),
      ),
      h(
        'div',
        { className: 'omni-ui-acpLeadDockActions' },
        pending
          ? h(
              React.Fragment,
              null,
              h(
                Button,
                {
                  size: 'sm',
                  variant: 'primary',
                  busy,
                  disabled: busy || !snap.remoteReady,
                  'data-testid': `acp-lead-perm-allow-${sessionId}`,
                  onClick: () => { void decide(true); },
                },
                tr('allowOnce'),
              ),
              h(
                Button,
                {
                  size: 'sm',
                  variant: 'danger-ghost',
                  disabled: busy || !snap.remoteReady,
                  'data-testid': `acp-lead-perm-deny-${sessionId}`,
                  onClick: () => { void decide(false); },
                },
                tr('denyAction'),
              ),
            )
          : h(
              Button,
              {
                size: 'sm',
                variant: 'default',
                busy,
                disabled: busy || !snap.remoteReady,
                'data-testid': `acp-lead-dock-restore-${sessionId}`,
                onClick: () => { void restoreNative(); },
              },
              tr('leadRestoreBtn'),
            ),
      ),
    ),
    drawerEl,
  );
}

function resolveHandoffPresetLabel(data, tr) {
  if (typeof data?.agentPresetName === 'string' && data.agentPresetName.trim()) {
    return data.agentPresetName.trim();
  }
  const presetId = typeof data?.agentPresetId === 'string' ? data.agentPresetId.trim() : '';
  if (!presetId) return '';
  if (presetId === 'standard') return tr('leadHandoffPresetStandard');
  if (presetId === 'ptc') return tr('leadHandoffPresetPtc');
  if (presetId === 'minimal') return tr('leadHandoffPresetMinimal');
  if (presetId === 'cordis') return tr('leadHandoffPresetCordis');
  return presetId;
}

export function AcpLeadHandoffNode(props) {
  const { node, liveStore } = props;
  const tr = makeTranslator(props.t);
  const snap = subscribeStore(liveStore);
  const data = node?.data ?? null;
  if (!data) return null;

  const isExit = data.direction === 'exit';
  const displayName = data.agentName || data.agentId || tr('leadTag');
  const vis = resolveVisual(snap, data.agentId, data.emblem, undefined);
  const label = isExit
    ? tr('leadHandoffExit', { name: displayName })
    : tr('leadHandoffEnter', { name: displayName });
  const targetModel = data.targetModel?.model ? tr('leadHandoffExitDetail', { model: data.targetModel.model }) : '';
  const primaryText = targetModel ? `${label} · ${targetModel}` : label;
  const presetLabel = resolveHandoffPresetLabel(data, tr);
  const secondaryText = isExit
    ? (presetLabel
        ? tr('leadHandoffExitPresetSub', { preset: presetLabel })
        : tr('leadHandoffExitPresetSubGeneric'))
    : (presetLabel
        ? tr('leadHandoffEnterPresetSub', { preset: presetLabel })
        : tr('leadHandoffEnterPresetSubGeneric'));

  return h(
    'div',
    {
      className: 'omni-ui-acpLeadDivider',
      'data-direction': data.direction || 'enter',
      'data-testid': `acp-lead-handoff-${data.direction || 'enter'}`,
    },
    h('span', { className: 'omni-ui-acpLeadDividerLine', 'aria-hidden': 'true' }),
    h(
      'span',
      { className: 'omni-ui-acpLeadDividerPill' },
      h(AcpAgentBadgeIcon, {
        agentId: data.agentId,
        emblem: vis.emblem,
        iconDataUrl: vis.iconDataUrl,
        size: 'sm',
      }),
      h(
        'span',
        { className: 'omni-ui-acpLeadDividerCopy' },
        h('span', { className: 'omni-ui-acpLeadDividerTitle', 'data-testid': 'acp-lead-handoff-title' }, primaryText),
        h('span', { className: 'omni-ui-acpLeadDividerSub', 'data-testid': 'acp-lead-handoff-sub' }, secondaryText),
      ),
    ),
    h('span', { className: 'omni-ui-acpLeadDividerLine', 'aria-hidden': 'true' }),
  );
}
