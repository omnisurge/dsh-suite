/**
 * ACP account and quota surface (docs/specs/acp-delegation.md §6).
 *
 * One entry point per detected built-in assistant. Account data is read only when the user acts:
 * opening the drawer or pressing refresh starts one short-lived `acpAccount` stream. The stream yields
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

function formatClock(ts) {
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
 * In-memory account reads keyed by assistant id. No timer and no background read: `read` and
 * `perform` run only from explicit UI actions, and unmount / remote loss aborts every flight.
 */
export function useAcpAccount({ readRemote, remoteReady = true } = {}) {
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

  const start = React.useCallback((id, action, revision) => {
    const remote = readRemoteRef.current ? readRemoteRef.current() : null;
    const previous = flightsRef.current.get(id);
    if (previous) {
      flightsRef.current.delete(id);
      previous.controller.abort();
    }
    if (!remote || typeof remote.acpAccount !== 'function') {
      patchEntry(id, { phase: 'error', action, error: 'unavailable', device: null });
      return Promise.resolve();
    }
    const controller = new AbortController();
    const flight = { controller, promise: null };
    flightsRef.current.set(id, flight);
    patchEntry(id, { phase: 'loading', action, error: null, device: null });
    const inScope = () =>
      mountedRef.current &&
      flightsRef.current.get(id) === flight &&
      !controller.signal.aborted &&
      Boolean(readRemoteRef.current) &&
      readRemoteRef.current() === remote;
    const run = async () => {
      try {
        const stream = remote.acpAccount({ id, action, ...(revision ? {revision} : {}) }, controller.signal);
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

  const read = React.useCallback((id) => start(id, 'read'), [start]);
  const perform = React.useCallback((id, action) => start(id, action, entries[id]?.view?.revision), [start,entries]);

  return { entries, read, perform, reset, resetAll, cancel, cancelAll };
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
      h(QuotaDisplay, {
        items: meters.map((meter, index) => ({
          key: String(index) + ':' + (meter && meter.label ? meter.label : index),
          label: meter && typeof meter.label === 'string' && meter.label ? meter.label : t('accountMeterFallback'),
          value: meterValue(t, meter),
          hint: meterHint(t, meter),
          ...(meter && typeof meter.remaining === 'number' ? { remaining: meter.remaining } : {}),
        })),
      }),
    );
  }
  const key = QUOTA_COPY[view.quota];
  if (!key) return h(StatusLine, { tone: 'neutral', 'data-testid': 'acp-account-quota' }, t('accountMeterUnknown'));
  return h(StatusLine, { tone: view.quota === 'failed' ? 'warn' : 'neutral', 'data-testid': 'acp-account-quota' }, t(key));
}

/** Drawer plus its two confirmations. The parent keeps the open flag; every close cancels the read. */
export function AcpAccountDrawer({ open, t, agent, entry, onClose, onRead, onAction, onCancel }) {
  const [loginOpen, setLoginOpen] = React.useState(false);
  const [logoutOpen, setLogoutOpen] = React.useState(false);
  const [method, setMethod] = React.useState('browser');
  const [submitted, setSubmitted] = React.useState(false);
  const agentId = agent && agent.id ? agent.id : null;

  React.useEffect(() => {
    setLoginOpen(false);
    setLogoutOpen(false);
    setSubmitted(false);
    setMethod('browser');
  }, [agentId]);

  const view = entry && entry.view ? entry.view : null;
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

  const closeLogin = () => {
    if (agentId && submitted && loading) onCancel(agentId);
    setLoginOpen(false);
    setSubmitted(false);
  };

  const beginSignIn = () => {
    if (!agentId || loading) return;
    const next = method === 'device' && canDevice ? 'device' : canBrowser ? 'browser' : 'device';
    setMethod(next);
    setSubmitted(true);
    onAction(agentId, next);
  };

  const confirmLogout = () => {
    setLogoutOpen(false);
    if (agentId) onAction(agentId, 'logout');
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

  let body = null;
  if (view) {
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
      title: fillTemplate(t(guide === 'opencode' ? 'accountLoginProvidersTitle' : 'accountLoginTitle'), { name }),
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
      canBrowser && canDevice && h(CapsuleSwitch, {
        value: method,
        disabled: submitted && loading,
        options: [{ id: 'browser', label: t('accountMethodBrowser') }, { id: 'device', label: t('accountMethodDevice') }],
        'aria-label': t('accountLoginMethodLabel'),
        onChange: (next) => setMethod(next === 'device' ? 'device' : 'browser'),
      }),
      h('p', null, t(GUIDE_COPY[guide])),
      submitted && canDevice && method === 'device' ? deviceCard : null,
      h('span', { className: 'omni-ui-hint' }, t('accountLoginHint')),
    ),
  );

  const logoutDialog = h(
    Dialog,
    {
      role: 'alertdialog',
      open: logoutOpen,
      onClose: () => setLogoutOpen(false),
      title: fillTemplate(t('accountLogoutTitle'), { name }),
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
    h('p', null, t('accountLogoutDesc')),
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
  );
}
