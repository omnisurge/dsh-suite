/**
 * ACP account and quota surface (docs/specs/acp-delegation.md §6).
 *
 * Codex observers share a profile snapshot. Explicit refresh and mutations use `acpAccount`. Both yield
 * raw `AccountFrame` values (`mode:'stream'` Host methods do not wrap frames in a RemoteResult
 * envelope), so frames are consumed as they arrive and never unwrapped.
 *
 * The device authorization URL is linked only when it parses as an official HTTPS page; any other
 * URL still shows the code but is never made clickable. No timer, no polling, no command execution.
 */
import * as React from 'react';
import {
  ActionGroup,
  Badge,
  Banner,
  Button,
  CapsuleSwitch,
  Card,
  Dialog,
  Drawer,
  QuotaDisplay,
  StatusLine,
  showToast,
} from '@omnisurge/dsh-ui';
import { fillTemplate } from '../shared/client-copy.js';

const h = React.createElement;

const GUIDE_BY_AGENT = {
  'claude-code': 'claude',
  opencode: 'opencode',
  'cursor-agent': 'cursor',
  devin: 'devin',
  antigravity: 'antigravity',
};

const GUIDE_COPY = {
  claude: 'accountGuideClaude',
  opencode: 'accountGuideOpencode',
  cursor: 'accountGuideCursor',
  devin: 'accountGuideDevin',
  antigravity: 'accountGuideAntigravity',
  key: 'accountGuideKey',
  generic: 'accountGuideGeneric',
};

const STATE_COPY = {
  authenticated: 'accountStateAuthenticated',
  unauthenticated: 'accountStateUnauthenticated',
  not_required: 'accountStateNotRequired',
  configured: 'accountStateConfigured',
  unknown: 'accountStateUnknown',
};

const QUOTA_COPY = {
  unavailable: 'accountQuotaUnavailable',
  session: 'accountQuotaSession',
  failed: 'accountQuotaFailed',
  unsupported: 'accountQuotaUnsupported',
};

const ERROR_COPY = {
  unavailable: 'accountErrorUnavailable',
  unsupported: 'accountErrorUnsupported',
  failed: 'accountErrorFailed',
  busy: 'accountErrorBusy',
  timeout: 'accountErrorTimeout',
  credentials: 'accountErrorCredentials',
  stale: 'accountErrorStale',
};

const LOGIN_SHORT_COPY = {
  claude: 'accountLoginShortClaude',
  opencode: 'accountLoginShortOpencode',
  cursor: 'accountLoginShortCursor',
  devin: 'accountLoginShortDevin',
  antigravity: 'accountLoginShortAntigravity',
  generic: 'accountLoginShortGeneric',
};

/** The exact device page the Codex adapter verifies in `acp-account-wire.ts`. */
const OFFICIAL_DEVICE_URL = 'https://auth.openai.com/codex/device';

const IDLE_ENTRY = { phase: 'idle', action: null, view: null, error: null, device: null };

/** Resolve the helper guide from the live view, the built-in preset, or the generic guidance. */
export function accountGuide(agent, entry) {
  const guide = entry && entry.view ? entry.view.guide : null;
  if (typeof guide === 'string' && Object.hasOwn(GUIDE_COPY, guide)) return guide;
  return (agent && GUIDE_BY_AGENT[agent.id]) || 'generic';
}

/** Accept only the exact official HTTPS device page; anything else stays inert. */
export function verifiedDeviceUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 256) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  return url.hostname.toLowerCase() === 'auth.openai.com' && url.port === '' && url.pathname === '/codex/device'
    ? OFFICIAL_DEVICE_URL
    : null;
}

/** A provider count is only trusted as a small non-negative integer. */
function providerCountOf(view) {
  const value = view ? view.providerCount : null;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

export function formatClock(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  const clock = pad(date.getHours()) + ':' + pad(date.getMinutes());
  return date.toDateString() === now.toDateString()
    ? clock
    : pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + clock;
}

export function quotaReadings(details) {
  if (!details || details.state === 'unauthenticated') return [];
  if (details.staleMeters?.length) return details.staleMeters;
  return details.state === 'authenticated' && Array.isArray(details.meters) ? details.meters : [];
}

export function quotaReceipt(view, t, lead = false) {
  const accounts = [view, view?.alternate].filter(side => side && side.state !== 'unauthenticated');
  const fresh = accounts.filter(side => !side.staleMeters?.length && quotaReadings(side).length);
  if (!fresh.length) return { tone:'warn', text:t('accountQuotaFailed') };
  if (fresh.length !== accounts.length) return { tone:'warn', text:t('leadQuotaPartial') };
  const time = formatClock(view.checkedAt ?? fresh[0].lastSuccessAt ?? Date.now());
  return { tone:'ok', text:fillTemplate(t(lead ? 'leadQuotaRefreshDone' : 'accountRefreshedAt'), {time}) };
}

function meterValue(t, meter) {
  if (meter && typeof meter.remaining === 'number' && Number.isFinite(meter.remaining)) {
    return fillTemplate(t('accountMeterRemaining'), { percent: Math.round(meter.remaining) });
  }
  if (meter && typeof meter.balance === 'string' && meter.balance.trim()) return meter.balance;
  return t('accountMeterUnknown');
}

function meterHint(t, meter) {
  const time = meter ? formatClock(meter.resetsAt) : null;
  return time ? fillTemplate(t('accountMeterResets'), { time }) : undefined;
}

function meterSummary(t, meters) {
  return meters.slice(0, 2).map((meter) => {
    const label = meter && typeof meter.label === 'string' && meter.label ? meter.label : t('accountMeterFallback');
    return fillTemplate(t('accountSummaryMeter'), { label, value: meterValue(t, meter) });
  }).join(' · ');
}

/** One-line row summary shown only after a user-triggered read. */
export function accountRowSummary(t, agent, entry) {
  if (!entry) return null;
  if (entry.phase === 'loading') return entry.action === 'read' ? t('accountReadingShort') : t('accountUpdatingShort');
  if (entry.phase === 'error') return entry.view ? t('accountActionFailedShort') : t('accountErrorShort');
  const view = entry.view;
  if (!view) return null;
  if (view.staleMeters?.length) {
    const time = formatClock(view.lastSuccessAt);
    return time ? fillTemplate(t('leadQuotaLastSuccess'), {time}) : t('leadQuotaStale');
  }
  if (view.state === 'unauthenticated' && agent && agent.id === 'codex' && codexSlotOf(view) && view.alternate?.state === 'authenticated') {
    return t('accountSummarySwitchAvailable');
  }
  if (view.state === 'unauthenticated') return t(LOGIN_SHORT_COPY[accountGuide(agent, entry)] || 'accountLoginShortGeneric');
  if (view.state === 'not_required') return t('accountSummaryNotRequired');
  const providers = providerCountOf(view);
  if (providers !== null) return fillTemplate(t('accountProvidersLine'), { count: String(providers) });
  const meters = Array.isArray(view.meters) ? view.meters : [];
  if (meters.length > 0) return meterSummary(t, meters);
  if (view.state === 'configured') return t('accountSummaryConfigured');
  if (view.state === 'unknown') return t('accountSummaryUnknown');
  if (view.quota === 'session') return t('accountSummarySession');
  if (view.quota === 'ready') return t('accountSummarySession');
  return t('accountSummarySignedIn');
}

/** Compact row action label; adapts once a read says the account is not signed in. */
export function accountButtonLabel(t, agent, entry) {
  const view = entry ? entry.view : null;
  if (!view) return t('accountOpen');
  const guide = accountGuide(agent, entry);
  if (guide === 'opencode') return t('accountProvidersAction');
  if ((view.state === 'unauthenticated' || view.state === 'unknown') && view.actions?.some(action => action === 'browser' || action === 'device')) return t('accountLoginAction');
  if (guide === 'cursor') return t('accountDetailsAction');
  return t('accountOpen');
}

/**
 * The Host owns the clock. A Codex subscription is independent of explicit user operations.
 */
export function createAcpQuotaFeed() {
  const listeners = new Set();
  let remote, controller, latest;
  function publish(frame) {
    latest = frame;
    for (const receive of listeners) receive(frame);
  }
  async function connect() {
    if (!remote) return;
    controller?.abort();
    controller = new AbortController();
    const {signal} = controller;
    let received = false;
    try {
      for await (const frame of remote.followAcpQuota(signal)) {
        if (signal.aborted) return;
        if (frame?.kind !== 'error' && !(frame?.kind === 'result' && frame.view && typeof frame.view === 'object')) continue;
        received = true;
        publish(frame);
      }
      if (!signal.aborted && !received) publish({kind:'error',code:'failed'});
    } catch {
      if (!signal.aborted) publish({kind:'error',code:'unavailable'});
    } finally {
      if (!signal.aborted) controller.abort();
    }
  }
  function dispose() {
    controller?.abort();
    if (remote) {
      window.removeEventListener('online',connect);
      window.removeEventListener('focus',connect);
      window.removeEventListener('pageshow',connect);
    }
    listeners.clear();
    remote = controller = latest = undefined;
  }
  return {
    dispose,
    current(source) {
      return source === remote && !controller?.signal.aborted && latest?.kind === 'result' ? latest.view : undefined;
    },
    subscribe(source, receive) {
      if (source !== remote) {
        dispose();
        remote = source;
        window.addEventListener('online',connect);
        window.addEventListener('focus',connect);
        window.addEventListener('pageshow',connect);
      }
      listeners.add(receive);
      if (!controller || controller.signal.aborted) void connect();
      else if (latest) receive(latest);
      // Keep the profile stream alive across session and assistant navigation.
      return () => listeners.delete(receive);
    },
    catchUp() {
      const view = latest?.view;
      if (controller?.signal.aborted || latest?.kind === 'error' ||
          [view,view?.alternate].some(side => side?.quota === 'failed' || side?.quota === 'unavailable')) void connect();
    },
  };
}

export function useAcpAccount({ readRemote, remoteReady = true, quotaFeed } = {}) {
  const [entries, setEntries] = React.useState({});
  const flightsRef = React.useRef(new Map());
  const mountedRef = React.useRef(true);
  const readRemoteRef = React.useRef(readRemote);
  readRemoteRef.current = readRemote;

  const patchEntry = React.useCallback((id, patch) => {
    if (!mountedRef.current) return;
    setEntries((prev) => ({ ...prev, [id]: { ...IDLE_ENTRY, ...(prev[id] || {}), ...patch } }));
  }, []);

  const abortAll = React.useCallback(() => {
    const flights = [...flightsRef.current.values()];
    flightsRef.current.clear();
    for (const flight of flights) flight.controller.abort();
  }, []);

  const cancel = React.useCallback((id) => {
    const flight = flightsRef.current.get(id);
    if (!flight) return;
    flightsRef.current.delete(id);
    flight.controller.abort();
    if (!mountedRef.current) return;
    setEntries((prev) => {
      const current = prev[id];
      if (!current || current.phase !== 'loading') return prev;
      return { ...prev, [id]: { ...current, phase: current.view ? 'ready' : 'idle', error: null, device: null, action: null } };
    });
  }, []);

  const cancelAll = React.useCallback(() => {
    if (flightsRef.current.size === 0) return;
    abortAll();
    if (!mountedRef.current) return;
    setEntries((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [id, current] of Object.entries(prev)) {
        if (current.phase !== 'loading') continue;
        changed = true;
        next[id] = { ...current, phase: current.view ? 'ready' : 'idle', error: null, device: null, action: null };
      }
      return changed ? next : prev;
    });
  }, [abortAll]);

  /** Drop one assistant's identity: abort its read and forget the cached view. */
  const reset = React.useCallback((id) => {
    const flight = flightsRef.current.get(id);
    if (flight) {
      flightsRef.current.delete(id);
      flight.controller.abort();
    }
    if (!mountedRef.current) return;
    setEntries((prev) => {
      if (!Object.hasOwn(prev, id)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  /** Forget every cached identity, e.g. after the Remote endpoint changes. */
  const resetAll = React.useCallback(() => {
    abortAll();
    if (!mountedRef.current) return;
    setEntries((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, [abortAll]);

  const start = React.useCallback((id, action, revision, slot, manual = false) => {
    const remote = readRemoteRef.current ? readRemoteRef.current() : null;
    const previous = flightsRef.current.get(id);
    if (previous) {
      flightsRef.current.delete(id);
      previous.controller.abort();
    }
    if (!remote || typeof remote.acpAccount !== 'function') {
      patchEntry(id, { phase: 'error', action, manual, error: 'unavailable', device: null });
      return Promise.resolve();
    }
    const controller = new AbortController();
    const flight = { controller, promise: null };
    flightsRef.current.set(id, flight);
    patchEntry(id, { phase: 'loading', action, manual, error: null, device: null });
    const inScope = () =>
      mountedRef.current &&
      flightsRef.current.get(id) === flight &&
      !controller.signal.aborted &&
      Boolean(readRemoteRef.current) &&
      readRemoteRef.current() === remote;
    const run = async () => {
      try {
        const request = {
          id,
          action,
          ...(action !== 'read' && (slot === 'local' || slot === 'second') ? { slot } : {}),
          ...(revision ? { revision } : {}),
        };
        const stream = remote.acpAccount(request, controller.signal);
        if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
          if (inScope()) patchEntry(id, { phase: 'error', error: 'failed', device: null });
          return;
        }
        for await (const frame of stream) {
          if (!inScope()) break;
          if (!frame || typeof frame !== 'object') continue;
          if (frame.kind === 'device') {
            if (action !== 'device') continue;
            patchEntry(id, {
              device: {
                code: typeof frame.code === 'string' ? frame.code : '',
                url: verifiedDeviceUrl(frame.url),
              },
            });
            continue;
          }
          if (frame.kind === 'result' && frame.view && typeof frame.view === 'object') {
            patchEntry(id, { phase: 'ready', view: frame.view, error: null, device: null });
            continue;
          }
          if (frame.kind === 'error') {
            const code = typeof frame.code === 'string' ? frame.code : 'failed';
            if (code === 'cancelled') {
              patchEntry(id, { phase: 'idle', error: null, device: null });
              continue;
            }
            patchEntry(id, { phase: 'error', error: code, device: null, ...(code === 'stale' ? {view:null} : {}) });
          }
        }
      } catch {
        if (inScope()) patchEntry(id, { phase: 'error', error: 'failed', device: null });
      } finally {
        if (flightsRef.current.get(id) === flight) {
          flightsRef.current.delete(id);
          const remoteAlive = Boolean(readRemoteRef.current) && readRemoteRef.current() === remote;
          if (mountedRef.current) {
            setEntries((prev) => {
              const current = prev[id];
              if (!current || current.phase !== 'loading') return prev;
              if (controller.signal.aborted || !remoteAlive) {
                return { ...prev, [id]: { ...current, phase: current.view ? 'ready' : 'idle', error: null, device: null, action: null } };
              }
              return { ...prev, [id]: { ...current, phase: 'error', error: current.error || 'failed', device: null } };
            });
          }
        }
      }
    };
    flight.promise = run();
    return flight.promise;
  }, [patchEntry]);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortAll();
    };
  }, [abortAll]);

  React.useEffect(() => {
    if (remoteReady) return;
    cancelAll();
  }, [remoteReady, cancelAll]);

  const read = React.useCallback((id, manual = false) => start(id, 'read', undefined, undefined, manual), [start]);
  const perform = React.useCallback((id, action, slot) => start(id, action, entries[id]?.view?.revision, slot), [start,entries]);

  const reconnect = React.useRef(null);
  const catchUp = React.useCallback(() => reconnect.current?.(), []);
  const observe = React.useCallback((explicit = false) => {
    const remote = readRemoteRef.current?.();
    if (typeof remote?.followAcpQuota !== 'function') return;
    const feed = quotaFeed ?? createAcpQuotaFeed();
    let first = true;
    const detach = feed.subscribe(remote, frame => {
      if (!mountedRef.current || readRemoteRef.current?.() !== remote || flightsRef.current.has('codex')) return;
      const initial = first;
      first = false;
      if (frame.kind === 'result') {
        patchEntry('codex', { phase:'ready', action:null, view:frame.view, error:null, device:null });
      } else if (frame.code === 'unsupported' && explicit && initial) {
        // Custom Codex environments and credential bindings only support an explicit settings read.
        void read('codex');
      } else {
        patchEntry('codex', { phase:'error', action:null, view:null, error:frame.code, device:null });
      }
    });
    reconnect.current = feed.catchUp;
    return () => {
      reconnect.current = null;
      detach();
      if (!quotaFeed) feed.dispose();
    };
  }, [quotaFeed, patchEntry, read]);

  return { entries, read, perform, reset, resetAll, cancel, cancelAll, observe, catchUp };
}

/** Dual-account mode exists only when the host marks the default slot explicitly. */
function codexSlotOf(view) {
  return view && (view.codexSlot === 'local' || view.codexSlot === 'second') ? view.codexSlot : null;
}

function slotLabelOf(t, slot) {
  return slot === 'local' ? t('accountSlotLocal') : t('accountSlotSecond');
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Project a dual view into fixed physical slots. view is always the current default slot's details
 * and view.alternate (no revision/codexSlot/alternate of its own) is the other physical slot.
 * Presence of alternate means that slot was added, even when its state is now unauthenticated.
 */
function dualSidesOf(agent, view) {
  const defaultSlot = agent && agent.id === 'codex' ? codexSlotOf(view) : null;
  if (!defaultSlot) return null;
  const otherSlot = defaultSlot === 'local' ? 'second' : 'local';
  const alt = view.alternate && typeof view.alternate === 'object' && !Array.isArray(view.alternate)
    ? view.alternate
    : null;
  return {
    defaultSlot,
    otherSlot,
    primary: { slot: defaultSlot, isDefault: true, added: true, details: view },
    secondary: alt
      ? { slot: otherSlot, isDefault: false, added: true, details: alt }
      : { slot: otherSlot, isDefault: false, added: false, details: null },
  };
}

function sideForSlot(sides, slot) {
  return slot === sides.defaultSlot ? sides.primary : sides.secondary;
}

/** Login methods for a slot: an unadded slot borrows the main account's browser/device actions. */
function sideSupportOf(view, side) {
  const mainActions = Array.isArray(view.actions) ? view.actions : [];
  const sideActions = side.details && Array.isArray(side.details.actions) ? side.details.actions : [];
  const state = side.details ? side.details.state : null;
  const borrowLogin = !side.added || state === 'unauthenticated' || (state === 'unknown' && !slotReadFailed(side.details));
  return {
    canBrowser: sideActions.includes('browser') || (borrowLogin && mainActions.includes('browser')),
    canDevice: sideActions.includes('device') || (borrowLogin && mainActions.includes('device')),
    canLogout: state === 'authenticated' && sideActions.includes('logout'),
  };
}

/** A slot read failure returned inside a combined view: state unknown + quota failed. */
function slotReadFailed(details) {
  return Boolean(details && details.state === 'unknown' && details.quota === 'failed');
}

function renderSlotQuota(t, details, slot) {
  const meters = quotaReadings(details);
  if (meters.length > 0) {
    const stale = Boolean(details.staleMeters?.length);
    const time = formatClock(details.lastSuccessAt);
    return h('div', { 'data-testid': 'acp-account-quota-' + slot },
      stale && h(StatusLine, {tone:'warn'}, time ? fillTemplate(t('leadQuotaLastSuccess'), {time}) : t('leadQuotaStale')),
      h(QuotaDisplay, { items: meterItems(t, meters) }),
      !stale && time && h('p', {className:'omni-ui-hint'}, fillTemplate(t('leadQuotaUpdatedAt'), {time})));
  }
  if (details.quota === 'ready') {
    return h(StatusLine, { tone: 'neutral', 'data-testid': 'acp-account-quota-' + slot }, t('accountMeterUnknown'));
  }
  const key = QUOTA_COPY[details.quota];
  if (!key) return null;
  return h(StatusLine, { tone: details.quota === 'failed' ? 'warn' : 'neutral', 'data-testid': 'acp-account-quota-' + slot }, t(key));
}

function renderQuota(t, view) {
  const providers = providerCountOf(view);
  if (providers !== null) {
    return h(
      StatusLine,
      { tone: 'neutral', 'data-testid': 'acp-account-providers' },
      fillTemplate(t('accountProvidersLine'), { count: String(providers) }),
    );
  }
  const meters = Array.isArray(view.meters) ? view.meters : [];
  if (meters.length > 0 || view.quota === 'ready') {
    if (meters.length === 0) {
      return h(StatusLine, { tone: 'neutral', 'data-testid': 'acp-account-quota' }, t('accountMeterUnknown'));
    }
    return h(
      'div',
      { className: 'omni-ui-stack', 'data-testid': 'acp-account-quota' },
      h('strong', null, t('accountQuotaTitle')),
      h(QuotaDisplay, { items: meterItems(t, meters) }),
    );
  }
  const key = QUOTA_COPY[view.quota];
  if (!key) return h(StatusLine, { tone: 'neutral', 'data-testid': 'acp-account-quota' }, t('accountMeterUnknown'));
  return h(StatusLine, { tone: view.quota === 'failed' ? 'warn' : 'neutral', 'data-testid': 'acp-account-quota' }, t(key));
}

/** Shared meter-to-QuotaDisplay item mapping for both single and dual views. */
function meterItems(t, meters) {
  return meters.map((meter, index) => ({
    key: String(index) + ':' + (meter && meter.label ? meter.label : index),
    label: meter && typeof meter.label === 'string' && meter.label ? meter.label : t('accountMeterFallback'),
    value: meterValue(t, meter),
    hint: meterHint(t, meter),
    ...(meter && typeof meter.remaining === 'number' ? { remaining: meter.remaining } : {}),
  }));
}

/** Drawer plus its two confirmations. The parent keeps the open flag; every close cancels the read. */
export function AcpAccountDrawer({ open, t, agent, entry, onClose, onRead, onAction, onCancel }) {
  const [loginOpen, setLoginOpen] = React.useState(false);
  const [logoutOpen, setLogoutOpen] = React.useState(false);
  const [method, setMethod] = React.useState('browser');
  const [submitted, setSubmitted] = React.useState(false);
  const [loginSlot, setLoginSlot] = React.useState(null);
  const [logoutSlot, setLogoutSlot] = React.useState(null);
  const [switchTarget, setSwitchTarget] = React.useState(null);
  const [receipt, setReceipt] = React.useState(null);
  const receiptIntentRef = React.useRef(null);
  const refreshToast = React.useRef(null);
  const agentId = agent && agent.id ? agent.id : null;

  React.useEffect(() => {
    setLoginOpen(false);
    setLogoutOpen(false);
    setSubmitted(false);
    setMethod('browser');
    setLoginSlot(null);
    setLogoutSlot(null);
    setSwitchTarget(null);
    setReceipt(null);
    receiptIntentRef.current = null;
    return () => refreshToast.current?.close();
  }, [agentId]);

  const view = entry && entry.view ? entry.view : null;
  const dual = view ? dualSidesOf(agent, view) : null;
  const guide = accountGuide(agent, entry);
  const actions = view && Array.isArray(view.actions) ? view.actions : [];
  const canBrowser = actions.includes('browser');
  const canDevice = actions.includes('device');
  const canLogout = actions.includes('logout');
  // A second CLI login does not switch an already signed-in account, so no sign-in prompt is offered then.
  const canSignIn = (canBrowser || canDevice) && (view.state === 'unauthenticated' || view.state === 'unknown');
  const phase = entry && entry.phase ? entry.phase : 'idle';
  const loading = phase === 'loading';
  const errorKey = entry && entry.error ? ERROR_COPY[entry.error] || 'accountErrorFailed' : null;

  React.useEffect(() => {
    if (submitted && !loading) {
      setLoginOpen(false);
      setSubmitted(false);
    }
  }, [submitted, loading]);

  // Only explicit actions own receipts. Background snapshots never produce a toast.
  React.useEffect(() => {
    const intent = receiptIntentRef.current;
    if (!intent) {
      if (!entry?.action) setReceipt(null);
      return;
    }
    if (loading) {
      intent.sawLoading = true;
      return;
    }
    if (!intent.sawLoading) return;
    receiptIntentRef.current = null;
    if (intent.action === 'read' && entry?.action === 'read' && (phase === 'ready' || phase === 'error')) {
      const result = quotaReceipt(phase === 'ready' ? view : null, t);
      setReceipt(result.text);
      refreshToast.current?.close();
      refreshToast.current = showToast({...result, closeLabel:t('drawerClose')});
      return;
    }
    // Cancellation restores the previous ready view without completing the action.
    if (!dual || phase !== 'ready' || entry.action !== intent.action) {
      setReceipt(null);
      return;
    }
    const target = intent.slot && sideForSlot(dual, intent.slot).details;
    let next = null;
    if (intent.action === 'switch' && view.codexSlot === intent.slot) {
      next = fillTemplate(t('accountSwitchDone'), { slot: slotLabelOf(t, view.codexSlot) });
    } else if ((intent.action === 'browser' || intent.action === 'device') && target?.state === 'authenticated') {
      next = intent.slot !== view.codexSlot ? t('accountAddDone') : t('accountReloginDone');
    } else if (intent.action === 'logout' && target?.state === 'unauthenticated') {
      next = fillTemplate(t('accountLogoutDone'), { slot: slotLabelOf(t, intent.slot) });
    }
    setReceipt(next);
  }, [loading, phase, entry, view, dual, t]);

  const closeLogin = () => {
    if (agentId && submitted && loading) onCancel(agentId);
    setLoginOpen(false);
    setSubmitted(false);
  };

  const effectiveLoginSlot = dual
    ? (loginSlot === 'local' || loginSlot === 'second' ? loginSlot : dual.defaultSlot)
    : null;
  const loginSide = dual && effectiveLoginSlot ? sideForSlot(dual, effectiveLoginSlot) : null;
  const loginSupport = loginSide ? sideSupportOf(view, loginSide) : null;
  const loginCanBrowser = loginSupport ? loginSupport.canBrowser : canBrowser;
  const loginCanDevice = loginSupport ? loginSupport.canDevice : canDevice;

  const effectiveLogoutSlot = dual
    ? (logoutSlot === 'local' || logoutSlot === 'second' ? logoutSlot : dual.defaultSlot)
    : null;

  const openLogin = (slot) => {
    setSubmitted(false);
    setMethod('browser');
    setLoginSlot(dual ? slot : null);
    setLoginOpen(true);
  };

  const openLogout = (slot) => {
    setLogoutSlot(dual ? slot : null);
    setLogoutOpen(true);
  };

  const beginIntent = (action, slot) => {
    receiptIntentRef.current = { action, slot, sawLoading: false };
    setReceipt(null);
  };

  const beginSignIn = () => {
    if (!agentId || loading) return;
    const next = method === 'device' && loginCanDevice ? 'device' : loginCanBrowser ? 'browser' : 'device';
    setMethod(next);
    setSubmitted(true);
    beginIntent(next, dual ? effectiveLoginSlot : null);
    onAction(agentId, next, dual ? effectiveLoginSlot : undefined);
  };

  const confirmLogout = () => {
    setLogoutOpen(false);
    beginIntent('logout', dual ? effectiveLogoutSlot : null);
    if (agentId) onAction(agentId, 'logout', dual ? effectiveLogoutSlot : undefined);
  };

  const confirmSwitch = () => {
    const target = switchTarget;
    setSwitchTarget(null);
    if (!agentId || !target || loading) return;
    beginIntent('switch', target);
    onAction(agentId, 'switch', target);
  };

  const name = agent ? agent.displayName || agent.id : '';
  const stateLabel = view ? t(STATE_COPY[view.state] || 'accountStateUnknown') : '';
  const stateTone = view && (view.state === 'authenticated' || view.state === 'configured' || view.state === 'not_required')
    ? 'ok'
    : view && view.state === 'unauthenticated' ? 'warn' : 'muted';
  const checked = view ? formatClock(view.checkedAt) : null;

  const errorBanner = errorKey && h(
    Banner,
    { tone: phase === 'error' ? 'err' : 'warn', role: 'status', 'data-testid': 'acp-account-error' },
    h('p', null, t(errorKey)),
  );

  const identityCard = view && h(
    Card,
    {
      title: view.label || name || t('accountStateUnknown'),
      badge: h(Badge, { tone: stateTone }, stateLabel),
      description: t(GUIDE_COPY[guide]),
      'data-testid': 'acp-account-identity',
    },
    renderQuota(t, view),
  );

  const loginCard = h(
    Card,
    {
      title: fillTemplate(t(guide === 'opencode' ? 'accountLoginProvidersTitle' : 'accountLoginTitle'), { name }),
      description: t(GUIDE_COPY[guide]),
      'data-testid': 'acp-account-login-card',
    },
  );

  const checkedLine = checked && h(
    StatusLine,
    { tone: 'neutral', 'data-testid': 'acp-account-checked' },
    fillTemplate(t('accountCheckedAt'), { time: checked }),
  );

  const busyText = entry && entry.action === 'logout' ? t('accountSigningOut')
    : entry && entry.action === 'switch' ? t('accountSwitching')
    : entry && entry.action === 'read' ? t('accountReading') : t('accountWaitingAuthorization');

  const busyLine = loading && !loginOpen && h(
    StatusLine,
    { tone: 'loading', role: 'status', 'data-testid': 'acp-account-busy' },
    busyText,
  );

  const signInLabel = canBrowser && canDevice
    ? t('accountSignIn')
    : canDevice ? t('accountUseDeviceCode') : t('accountUseBrowser');

  const actionsRow = view && h(
    ActionGroup,
    { align: 'start', 'data-testid': 'acp-account-actions' },
    h(Button, {
      variant: 'default', size: 'sm', orbit: loading && entry.action === 'read', disabled: loading,
      'data-testid': 'acp-account-refresh', onClick: () => { if (agentId) onRead(agentId); },
    }, t('accountRefresh')),
    canSignIn && h(Button, {
      variant: view.state === 'authenticated' ? 'default' : 'primary', size: 'sm', disabled: loading,
      'data-testid': 'acp-account-login', onClick: () => { setSubmitted(false); setLoginOpen(true); },
    }, signInLabel),
    canLogout && h(Button, {
      variant: 'danger-ghost', size: 'sm', disabled: loading,
      'data-testid': 'acp-account-logout', onClick: () => setLogoutOpen(true),
    }, t('accountLogoutAction')),
  );

  const unreadCard = h(
    Card,
    {
      title: t(phase === 'error' ? 'accountReadFailedTitle' : 'accountNotReadTitle'),
      description: t(phase === 'error' ? 'accountReadFailedDesc' : 'accountNotReadDesc'),
      'data-testid': 'acp-account-unread',
    },
    h(Button, {
      variant: 'primary', size: 'sm', disabled: loading,
      'data-testid': 'acp-account-read', onClick: () => { if (agentId) onRead(agentId); },
    }, t(phase === 'error' ? 'accountRetryReadAction' : 'accountReadAction')),
  );

  const renderDualCard = (side) => {
    const details = side.details;
    const slot = side.slot;
    const slotLabel = slotLabelOf(t, slot);
    const signedIn = details.state === 'authenticated';
    const failed = slotReadFailed(details);
    const email = signedIn ? textOrNull(details.email) : null;
    const plan = textOrNull(details.label);
    const support = sideSupportOf(view, side);
    const signedInDesc = email ? [slotLabel, plan].filter(Boolean).join(' · ') : plan || slotLabel;
    const description = signedIn
      ? signedInDesc
      : failed ? slotLabel
        : side.isDefault ? t('accountDefaultSignedOutDesc')
          : [slotLabel, details.state === 'unauthenticated' ? t('accountStateUnauthenticated') : t('accountStateUnknown')].join(' · ');
    const badge = side.isDefault
      ? signedIn
        ? h(Badge, { tone: 'ok' }, t('accountDefaultBadge'))
        : details.state === 'unauthenticated'
          ? h(Badge, { tone: 'warn' }, t('accountNeedsLogin'))
          : h(Badge, { tone: 'muted' }, t('accountStateUnknown'))
      : undefined;

    const canReloginSide = (details.state === 'unauthenticated' || details.state === 'unknown') && !failed &&
      (support.canBrowser || support.canDevice);
    const loginLabel = details.state === 'unauthenticated' ? t('accountReloginAction') : t('accountSignIn');

    let headerActions = null;
    if (side.isDefault) {
      if (canReloginSide) {
        headerActions = h(ActionGroup, null, h(Button, {
          variant: 'primary', size: 'sm', disabled: loading,
          'data-testid': 'acp-account-login-' + slot, onClick: () => openLogin(slot),
        }, loginLabel));
      } else if (support.canLogout) {
        headerActions = h(ActionGroup, null, h(Button, {
          variant: 'danger-ghost', size: 'sm', disabled: loading,
          'data-testid': 'acp-account-logout-' + slot, onClick: () => openLogout(slot),
        }, t('accountLogoutAction')));
      }
    } else {
      // r4 second card: switch plus re-login when signed out; no extra sign-out button.
      headerActions = h(ActionGroup, null,
        canReloginSide && h(Button, {
          variant: 'default', size: 'sm', disabled: loading,
          'data-testid': 'acp-account-login-' + slot, onClick: () => openLogin(slot),
        }, loginLabel),
        h(Button, {
          variant: 'primary', size: 'sm', disabled: loading || details.state !== 'authenticated',
          'data-testid': 'acp-account-switch-' + slot, onClick: () => setSwitchTarget(slot),
        }, t('accountSwitchAction')),
      );
    }

    const content = failed && !details.staleMeters?.length
      ? h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'acp-account-slot-error-' + slot },
          h('p', null, fillTemplate(t('accountSlotReadFailed'), { slot: slotLabel })))
      : signedIn || details.staleMeters?.length
        ? renderSlotQuota(t, details, slot)
        : !canReloginSide
          ? h('p', { className: 'omni-ui-hint', 'data-testid': 'acp-account-slot-hint-' + slot }, t('accountSignInFallbackHint'))
          : null;

    return h(Card, {
      key: slot,
      title: signedIn ? email || slotLabel : slotLabel,
      badge,
      description,
      headerActions,
      'data-testid': 'acp-account-card-' + slot,
    }, content);
  };

  const dualAddSupport = dual ? sideSupportOf(view, dual.secondary) : null;
  const dualBody = dual && h(React.Fragment, null,
    renderDualCard(dual.primary),
    dual.secondary.added
      ? renderDualCard(dual.secondary)
      : h(ActionGroup, { align: 'start', 'data-testid': 'acp-account-add-row' }, h(Button, {
          variant: 'default', size: 'sm',
          disabled: loading || !(dualAddSupport.canBrowser || dualAddSupport.canDevice),
          'data-testid': 'acp-account-add', onClick: () => openLogin(dual.otherSlot),
        }, dual.otherSlot === 'second' ? t('accountAddAction') : t('accountLoginLocalAction'))),
    h('span', { className: 'omni-ui-hint', 'data-testid': 'acp-account-switch-hint' }, t('accountDefaultHint')),
    h(ActionGroup, { align: 'start', 'data-testid': 'acp-account-actions' },
      h(Button, {
        variant: 'default', size: 'sm', orbit: loading && entry.action === 'read', disabled: loading,
        'data-testid': 'acp-account-refresh',
        onClick: () => { if (agentId) { beginIntent('read', null); onRead(agentId); } },
      }, dual.secondary.added ? t('accountRefreshAll') : t('accountRefresh')),
      loading
        ? h(StatusLine, { tone: 'loading', role: 'status', 'data-testid': 'acp-account-busy' }, busyText)
        : receipt
          ? h(StatusLine, { tone: 'neutral', role: 'status', 'data-testid': 'acp-account-checked' }, receipt)
          : checkedLine,
    ),
  );

  let body = null;
  if (dualBody) {
    body = dualBody;
  } else if (view) {
    body = h(React.Fragment, null,
      view.state === 'unauthenticated' || view.state === 'unknown' ? loginCard : identityCard,
      checkedLine,
      actionsRow,
      busyLine,
    );
  } else if (loading) {
    body = busyLine;
  } else {
    body = unreadCard;
  }

  const device = entry && entry.device ? entry.device : null;
  const deviceCard = device && h(
    Card,
    {
      title: device.code || t('accountMeterUnknown'),
      description: t('accountDeviceCardHint'),
      'data-testid': 'acp-account-device-code',
    },
    device.url
      ? h('a', {
          className: 'omni-ui-link', href: device.url, target: '_blank', rel: 'noreferrer noopener',
          'data-testid': 'acp-account-device-link',
        }, t('accountDeviceOpen'))
      : h('span', { className: 'omni-ui-hint', 'data-testid': 'acp-account-device-blocked' }, t('accountDeviceUrlBlocked')),
  );

  const loginDialog = h(
    Dialog,
    {
      open: loginOpen,
      onClose: closeLogin,
      title: dual
        ? (!loginSide || !loginSide.added
            ? t('accountAddAction')
            : fillTemplate(t('accountLoginSlotTitle'), { slot: slotLabelOf(t, effectiveLoginSlot) }))
        : fillTemplate(t(guide === 'opencode' ? 'accountLoginProvidersTitle' : 'accountLoginTitle'), { name }),
      closeLabel: t('drawerClose'),
      'data-testid': 'acp-account-login-dialog',
      footer: h(ActionGroup, null,
        h(Button, {
          variant: 'ghost', onClick: closeLogin, 'data-testid': 'acp-account-login-cancel',
        }, t('cancelAction')),
        h(Button, {
          variant: 'primary', busy: submitted && loading, disabled: submitted && loading,
          'data-testid': 'acp-account-login-start', onClick: beginSignIn,
        }, submitted && loading ? t('accountWaitingAuthorization') : t('accountStartAction')),
      ),
    },
    h('div', { className: 'omni-ui-stack' },
      loginCanBrowser && loginCanDevice && h(CapsuleSwitch, {
        value: method,
        disabled: submitted && loading,
        options: [{ id: 'browser', label: t('accountMethodBrowser') }, { id: 'device', label: t('accountMethodDevice') }],
        'aria-label': t('accountLoginMethodLabel'),
        onChange: (next) => setMethod(next === 'device' ? 'device' : 'browser'),
      }),
      h('p', null, dual
        ? (!loginSide || !loginSide.added ? t('accountAddHint') : t('accountReloginHint'))
        : t(GUIDE_COPY[guide])),
      submitted && loginCanDevice && method === 'device' ? deviceCard : null,
      h('span', { className: 'omni-ui-hint' }, t('accountLoginHint')),
    ),
  );

  const switchSide = dual && switchTarget ? sideForSlot(dual, switchTarget) : null;
  const switchEmail = switchSide && switchSide.details && switchSide.details.state === 'authenticated'
    ? textOrNull(switchSide.details.email)
    : null;
  const switchDialog = h(
    Dialog,
    {
      role: 'alertdialog',
      open: Boolean(switchTarget),
      onClose: () => setSwitchTarget(null),
      title: t('accountSwitchTitle'),
      closeLabel: t('drawerClose'),
      'data-testid': 'acp-account-switch-dialog',
      footer: h(ActionGroup, null,
        h(Button, {
          variant: 'ghost', onClick: () => setSwitchTarget(null), 'data-testid': 'acp-account-switch-cancel',
        }, t('cancelAction')),
        h(Button, {
          variant: 'primary', disabled: loading, 'data-testid': 'acp-account-switch-confirm', onClick: confirmSwitch,
        }, t('accountSwitchConfirm')),
      ),
    },
    switchTarget && h('p', null, fillTemplate(t('accountSwitchDesc'), {
      account: switchEmail || slotLabelOf(t, switchTarget),
    })),
  );

  const logoutDialog = h(
    Dialog,
    {
      role: 'alertdialog',
      open: logoutOpen,
      onClose: () => setLogoutOpen(false),
      title: dual
        ? fillTemplate(t('accountLogoutSlotTitle'), { slot: slotLabelOf(t, effectiveLogoutSlot) })
        : fillTemplate(t('accountLogoutTitle'), { name }),
      closeLabel: t('drawerClose'),
      'data-testid': 'acp-account-logout-dialog',
      footer: h(ActionGroup, null,
        h(Button, {
          variant: 'ghost', onClick: () => setLogoutOpen(false), 'data-testid': 'acp-account-logout-cancel',
        }, t('cancelAction')),
        h(Button, {
          variant: 'danger', disabled: loading, 'data-testid': 'acp-account-logout-confirm', onClick: confirmLogout,
        }, t('accountLogoutConfirm')),
      ),
    },
    h('p', null, dual
      ? (effectiveLogoutSlot === 'local' ? t('accountLogoutLocalDesc') : t('accountLogoutSecondDesc'))
      : t('accountLogoutDesc')),
  );

  return h(React.Fragment, null,
    h(Drawer, {
      open,
      onClose,
      eyebrow: guide === 'opencode' ? t('accountEyebrowProviders') : t('accountEyebrow'),
      title: name,
      closeLabel: t('drawerClose'),
      size: 'md',
      'data-testid': 'acp-account-drawer',
      footer: h(ActionGroup, null,
        h(Button, { variant: 'default', onClick: onClose, 'data-testid': 'acp-account-done' }, t('accountDoneAction')),
      ),
    },
      h('div', { className: 'omni-ui-stack' }, errorBanner, body),
    ),
    loginDialog,
    logoutDialog,
    switchDialog,
  );
}
