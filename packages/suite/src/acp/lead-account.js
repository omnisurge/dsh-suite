import * as React from 'react';
import { ActionGroup, Badge, Banner, Button, Card, QuotaDisplay, StatusLine, showToast } from '@omnisurge/dsh-ui';
import { unwrapRemoteResult } from '../shared/client-remote.js';
import { formatClock, quotaReadings, quotaReceipt, useAcpAccount } from './account.js';

const h = React.createElement;
export const SLOT_NAMES = { local: 'accountSlotLocal', second: 'leadSecondAccount' };
const CODEX_OPTIONS = {
  model: ['leadModel', {}],
  speed: ['leadSpeed', { off: 'leadStandard', standard: 'leadStandard', fast: 'leadFast', ultrafast: 'leadUltrafast' }],
  mode: ['leadPermissions', {
    'read-only': 'leadReadOnly', 'workspace-write': 'leadWorkspace', agent: 'leadAutoReview',
    'agent-full-access': 'leadFullAccess', 'external-sandbox': 'leadSandbox',
  }],
  collaboration_mode: ['leadCollaboration', { default: 'leadDefaultMode', plan: 'leadPlanMode' }],
};

/** Preserve wire ids, arbitrary profiles and model names. Only Codex's known choices have translations. */
export function localizeCodexOption(opt, tr, configured) {
  const key = opt.id === 'fast-mode' ? 'speed' : opt.id;
  if (opt.type !== 'select' || !Object.hasOwn(CODEX_OPTIONS, key)) return opt;
  const [title, values] = CODEX_OPTIONS[key];
  const translate = (item) => Object.hasOwn(values, item.value) ? { ...item, name: tr(values[item.value]) } : item;
  const options = opt.options?.map(translate);
  const groups = opt.groups?.map(group => ({
    ...group,
    name: group.name === 'Sandbox Modes' ? tr('leadSandboxModes')
      : group.name === 'Permission Profiles' ? tr('leadProfiles') : group.name,
    options: group.options?.map(translate),
  }));
  const value = configured ?? opt.currentValue;
  const current = options?.find(item => item.value === value) ??
    groups?.flatMap(group => group.options ?? []).find(item => item.value === value);
  return {
    ...opt, name: tr(title), options, groups,
    description: current ? tr('leadCurrentValue', { name: current.name || current.value }) : undefined,
  };
}

export function sessionAccount(lead) {
  return lead?.active && lead.agentId === 'codex' && Object.hasOwn(SLOT_NAMES, lead.codexSlot) ? lead.codexSlot : null;
}

// A session chooses a physical slot. The profile stream outlives the individual views.
export function useLeadAccount(lead, readRemote, remoteReady, tr, quotaFeed) {
  const slot = sessionAccount(lead);
  const scope = slot && remoteReady ? `${lead.sessionId}:${slot}` : null;
  const { entries, read, reset, observe, catchUp } = useAcpAccount({ readRemote, remoteReady, quotaFeed });
  const owner = React.useRef(null);
  React.useLayoutEffect(() => {
    owner.current = scope;
    if (!scope) return;
    reset('codex');
    const detach = observe();
    if (!detach) void read('codex');
    return () => {
      detach?.();
      owner.current = null;
      reset('codex');
    };
  }, [scope, read, reset, observe]);
  const entry = scope && scope === owner.current ? entries.codex : null;
  const shared = scope && !entry ? quotaFeed?.current(readRemote?.()) : undefined;
  const translator = React.useRef(tr);
  translator.current = tr;
  const account = React.useMemo(() => {
    if (!slot) return null;
    const loading = Boolean(scope && ((!entry && !shared) || entry?.phase === 'loading'));
    const raw = shared ?? (entry?.phase === 'ready' || loading ? entry?.view : null);
    const view = raw && Object.hasOwn(SLOT_NAMES, raw.codexSlot) ? raw : null;
    const details = (side) => side === view?.codexSlot ? view : view?.alternate;
    const receipt = entry?.manual && entry.action === 'read' && !loading && translator.current
      ? quotaReceipt(view, translator.current, true) : null;
    return { slot, loading, view, details, catchUp, refresh: () => read('codex', true), error: entry?.error, receipt };
  }, [entry, shared, slot, scope, catchUp, read]);
  const receipt = account?.receipt;
  React.useEffect(() => {
    if (!receipt) return;
    const toast = showToast({...receipt, closeLabel:translator.current('drawerClose')});
    return () => toast.close();
  }, [receipt]);
  return account;
}

export function plan(details) {
  return details?.state === 'authenticated' && !details.label?.includes('@')
    ? details.label?.replace(/^ChatGPT\s+/i, '') : '';
}

function identity(details) {
  const [user, domain] = details?.email?.split('@') ?? [];
  return user && domain ? `${user.slice(0, Math.min(2, user.length - 1))}••@${domain}` : '';
}

function displayMeters(details) {
  const all = quotaReadings(details).map(meter => {
    // Older adapters and cached readings sometimes provide only a label.
    const period = meter.codexWindow ?? (/^(5h|5 hours?)( limit)?$/i.test(meter.label) ? 'fiveHour'
      : /^weekly( limit)?$/i.test(meter.label) ? 'weekly' : 'other');
    return { ...meter, period };
  });
  const windows = ['fiveHour', 'weekly'].map(period =>
    all.find(meter => meter.period === period && Number.isFinite(meter.remaining))).filter(Boolean);
  return [...windows, ...all.filter(meter => !windows.some(item => item.period === meter.period))].slice(0, 2);
}

export function meters(details, tr, resets = false) {
  return displayMeters(details).map((meter, i) => {
    const label = meter.period === 'fiveHour' ? tr('leadFiveHours')
      : meter.period === 'weekly' ? tr('leadWeekly') : meter.label;
    const date = resets && meter.resetsAt ? new Date(meter.resetsAt) : null;
    const time = date && Number.isFinite(date.getTime()) ? date.toLocaleString(undefined, {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }) : null;
    return {
      key: String(i), label, period: meter.period, remaining: meter.remaining,
      value: Number.isFinite(meter.remaining) ? `${Math.round(meter.remaining)}%` : meter.balance || tr('accountMeterUnknown'),
      hint: time ? tr('accountMeterResets', { time }) : undefined,
    };
  });
}

function missingQuota(details, tr, name, otherReady) {
  if (details?.state === 'unauthenticated') return tr('leadSignInHint');
  if (!details || details.state === 'unknown' || details.quota === 'failed') {
    return otherReady ? tr('leadQuotaSideFailure', {slot:name}) : tr('leadQuotaFirstFailure');
  }
  return tr(details.quota === 'unsupported' ? 'accountQuotaUnsupported' : 'accountQuotaUnavailable');
}

function AccountCards({ account, tr, target, disabled, onSelect, hint, onRefresh }) {
  const [resets, setResets] = React.useState(false);
  const { slot, view, loading, details } = account;
  const slots = view?.alternate ? ['local', 'second'] : [slot];
  const hasResets = slots.some(side => displayMeters(details(side)).some(m => m.resetsAt));
  return h('section', { className: 'omni-ui-acpLeadAgentList', 'data-testid': 'acp-lead-accounts' },
    h('div', { className: 'omni-ui-acpLeadDrawerRefreshRow' },
      h('strong', null, tr('leadQuotaTitle')),
      h(ActionGroup, null,
        hasResets && h(Button, { size: 'sm', variant: 'ghost', 'aria-pressed': resets,
          onClick: () => setResets(!resets) }, tr(resets ? 'leadHideResets' : 'leadResets')),
        h(Button, { size: 'sm', orbit: loading, disabled: loading || disabled || !!target, onClick: onRefresh,
          'data-testid': 'acp-lead-refresh-quota' }, tr('leadRefreshQuota')))),
    loading && !view ? h(StatusLine, { tone: 'loading', role: 'status' }, tr('accountReading'))
      : !details(slot) ? h(Banner, { tone: 'warn' }, tr(account.error === 'busy' ? 'accountErrorBusy'
        : account.error === 'unavailable' ? 'accountErrorUnavailable' : 'accountQuotaFailed'))
        : h('div', { className: 'omni-ui-acpQuotaCardGrid' }, slots.map(side => {
            const data = details(side);
            const current = slot === side;
            const items = meters(data, tr, resets);
            const stale = Boolean(data.staleMeters?.length);
            const time = formatClock(data.lastSuccessAt ?? (!stale && data.checkedAt));
            const available = !current && !hint && !disabled && !loading && !stale &&
              data.state === 'authenticated' && items.length > 0;
            const name = tr(SLOT_NAMES[side]);
            const label = [plan(data), identity(data), view.codexSlot === side && tr('accountDefaultBadge')].filter(Boolean).join(' · ');
            return h('div', {
              key: side, className: 'omni-ui-acpQuotaCardWrap', 'data-testid': 'acp-lead-account-' + side,
              ...(current ? { 'aria-current': 'true' } : {
                role: 'button', tabIndex: available ? 0 : -1, 'aria-disabled': !available,
                'aria-pressed': target === side,
                onClick: available ? () => onSelect(side) : undefined,
                onKeyDown: available ? event => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect(side);
                  }
                } : undefined,
              }),
            }, h(Card, {
              variant: available ? 'interactive' : current ? 'default' : 'subtle', selected: current,
              className: 'omni-ui-acpLeadContextCard omni-ui-acpQuotaCard',
            }, h('div', { className: 'omni-ui-acpLeadDrawerRefreshRow' },
              h('strong', { className: 'omni-ui-label' }, name),
              current ? h(Badge, { tone: 'ok' }, tr('leadThisSession'))
                : available ? h('span', { className: 'omni-ui-hint' }, tr(target === side ? 'leadSelected' : 'accountSwitchAction')) : null),
            label && h('p', { className: 'omni-ui-acpLeadFooterHint' }, label),
            stale && h(StatusLine, { tone:'warn' }, time ? tr('leadQuotaLastSuccess', {time}) : tr('leadQuotaStale')),
            items.length ? h(QuotaDisplay, { items }) : h('p', { className: 'omni-ui-hint' },
              missingQuota(data, tr, name, slots.some(s => s !== side && quotaReadings(details(s)).length))),
            !stale && items.length > 0 && time && h('p', {className:'omni-ui-acpLeadFooterHint'},tr('leadQuotaUpdatedAt',{time}))));
          })),
    loading && view ? h(StatusLine, {tone:'loading',role:'status'},tr('leadQuotaRefreshing'))
      : account.receipt && view ? h(StatusLine, {tone:account.receipt.tone,role:'status'},account.receipt.text) : null,
    hint && view?.alternate ? h(StatusLine, { tone: 'neutral' }, hint) : null,
    h('p', {className:'omni-ui-acpLeadFooterHint'},tr('leadQuotaBackground')),
    view?.alternate && h('p', {className:'omni-ui-acpLeadFooterHint'},tr('accountDefaultHint')));
}

export function useLeadSwitch({ account, open, sessionId, liveStore, readRemote, running, dirty, busy, ready, tr }) {
  const catchUp = account?.catchUp;
  React.useEffect(() => {
    if (open) catchUp?.();
  }, [open, catchUp]);
  const [intent, setIntent] = React.useState(null);
  const [switching, setSwitching] = React.useState(false);
  const [issue, setIssue] = React.useState(null);
  const flight = React.useRef(null);
  const slot = account?.slot;
  const view = account?.view;
  const hint = running ? tr('leadSwitchRunning') : dirty ? tr('leadSwitchDirty')
    : view && !view.revision ? tr('accountErrorStale') : null;
  const target = intent && intent.view === view && intent.fromSlot === slot && intent.sessionId === sessionId &&
    open && ready && !hint && !busy ? intent.slot : null;
  React.useEffect(() => {
    if (!target) setIntent(null);
  }, [target]);
  React.useEffect(() => {
    setIssue(null);
    setSwitching(false);
    return () => { flight.current = null; };
  }, [open, sessionId, Boolean(slot), ready]);
  if (!account) return {};

  const confirm = async () => {
    if (!target || flight.current || account.details(target)?.state !== 'authenticated') return;
    const remote = readRemote?.();
    const getSession = () => liveStore.getSnapshot().leadBySessionId.get(sessionId);
    const source = getSession();
    if (sessionAccount(source) !== slot) return;
    const current = () => flight.current === intent && ready && remote === readRemote?.();
    flight.current = intent;
    setSwitching(true);
    setIssue(null);
    let failure = 'leadSwitchUnavailable';
    try {
      if (typeof remote?.switchAcpLeadAccount !== 'function') throw new Error(failure);
      failure = 'leadSwitchConnection';
      const reply = await remote.switchAcpLeadAccount({
        sessionId, fromSlot: slot, slot: target, revision: view.revision, carryContext: true,
      });
      if (!current()) return;
      failure = reply?.ok === false ? 'leadSwitchFailed' : 'leadSwitchInvalid';
      const result = unwrapRemoteResult(reply);
      if (result?.sessionId !== sessionId || sessionAccount(result) !== target) throw new Error(failure);
      // A newer stream frame wins, including a switch published before the RPC returns.
      const latest = getSession();
      if (sessionAccount(latest) !== target) {
        if (sessionAccount(latest) !== slot || latest.updatedAt > result.updatedAt) return;
        liveStore.upsertLeadView(result);
      }
      showToast({ tone: 'ok', text: tr('leadSwitchDone', { name: tr(SLOT_NAMES[target]) }), closeLabel: tr('drawerClose') });
    } catch (error) {
      if (!current() || sessionAccount(getSession()) !== slot) return;
      const key = error?.code === 'ACP_ACCOUNT_STALE' || error?.code === 'ACP_ACCOUNT_UNAVAILABLE'
        ? 'accountErrorStale' : failure;
      setIssue(key);
      showToast({ tone: 'danger', text: tr(key), closeLabel: tr('drawerClose') });
    } finally {
      if (flight.current === intent) {
        flight.current = null;
        setIntent(null);
        setSwitching(false);
      }
    }
  };
  const cards = h(React.Fragment, null,
    h(AccountCards, {
      key: sessionId + slot, account, tr, target, hint, disabled: busy || switching || !ready,
      onSelect: side => {
        setIssue(null);
        setIntent({ sessionId, fromSlot: slot, slot: side, view });
      },
      onRefresh: () => { setIssue(null); void account.refresh(); },
    }),
    issue && h(Banner, { tone: 'err', role: 'alert' }, tr(issue)));
  const footer = target && h('div', { className: 'omni-ui-acpLeadFooter', 'data-testid': 'acp-lead-switch-prompt' },
    h('strong', null, tr('leadSwitchTitle', { name: tr(SLOT_NAMES[target]) })),
    h('p', { className: 'omni-ui-hint' }, tr('leadSwitchDescription')),
    h(ActionGroup, null,
      h(Button, { variant: 'ghost', disabled: switching, 'data-testid': 'acp-lead-switch-cancel',
        onClick: () => setIntent(null) }, tr('cancelAction')),
      h(Button, { variant: 'primary', busy: switching, 'data-testid': 'acp-lead-switch-confirm',
        onClick: () => void confirm() }, tr(switching ? 'leadSwitching' : 'leadSwitchConfirm'))));
  return { cards, footer, switching, confirming: Boolean(target) };
}
