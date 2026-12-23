/**
 * 模型参考（ADR-163、ADR-165）提供按需来源比对和额度查询。
 *
 * 只用官方 settings.models.footer 与 settings.models.provider-card 槽位。所有读取都来自用户动作：
 * - 比对：modelSourceProviders() 列本地提供商；点「比对模型」才调 modelSources(provider)。
 * - 额度：modelQuota(provider, 'snapshot') 只读内存快照；connect/read/refresh/disconnect 都由按钮触发。
 * Host 只传字段、枚举和错误码；所有句子来自 reference-locale.js。
 */
import * as React from 'react';
import {
  ActionGroup,
  Badge,
  Button,
  CapsuleSwitch,
  Disclosure,
  Field,
  ListGroup,
  ListRow,
  QuotaDisplay,
  Select,
  SettingsCard,
  StatusLine,
  TextInput,
} from '@omnisurge/dsh-ui';
import {createRemoteCaller} from '../shared/client-remote.js';
import {CLIENT_ACTION_TIMEOUT_MS} from '../remote-timeout.js';
import {fillTemplate} from '../shared/client-copy.js';

export const MODEL_REFERENCE_PROVIDER_KEY = 'llm-pi-ai';

const h = React.createElement;
const say = (t, key, vars) => (vars === undefined ? t(key) : fillTemplate(t(key), vars));
const asList = value => (Array.isArray(value) ? value : []);
const asText = value => (typeof value === 'string' ? value : '');

function failureCode(issue) {
  const code = issue && typeof issue.code === 'string' && issue.code.length > 0 ? issue.code : null;
  if (code) return code;
  const message = String(issue && issue.message !== undefined ? issue.message : issue ?? '');
  if (message.includes('SUITE_NAMESPACE_MISSING') || message.includes('cannot get property')) return 'UNAVAILABLE';
  if (message.includes('TIMEOUT')) return 'TIMEOUT';
  return 'FAILED';
}

const call = wire => createRemoteCaller(wire, {timeoutMs: CLIENT_ACTION_TIMEOUT_MS});

const isSourceReport = value => value !== null && typeof value === 'object'
  && Array.isArray(value.rows)
  && (value.code === null || typeof value.code === 'string')
  && typeof value.source === 'string';

const isQuotaResult = value => value !== null && typeof value === 'object'
  && typeof value.connected === 'boolean'
  && typeof value.state === 'string'
  && Array.isArray(value.cards);

const FIELD_LABEL_KEYS = {
  name: 'fieldName',
  contextWindow: 'fieldContextWindow',
  maxTokens: 'fieldMaxTokens',
  input: 'fieldInput',
};

const INPUT_KEYS = {text: 'inputText', image: 'inputImage', audio: 'inputAudio', video: 'inputVideo', file: 'inputFile'};

function fieldLabel(t, key) {
  const name = FIELD_LABEL_KEYS[key];
  return name === undefined ? String(key) : t(name);
}

export function formatModelReferenceTokens(value) {
  const raw = String(value).trim().replace(/,/gu, '');
  if (!/^\d+$/u.test(raw)) return String(value);
  const n = Number(raw);
  if (n >= 1024) {
    const k = n / 1024;
    return (Number.isInteger(k) ? String(k) : k.toFixed(1)) + 'K';
  }
  return raw;
}

export function formatModelReferenceValue(t, key, value) {
  if (value === null || value === undefined) return '';
  const raw = String(value).trim();
  if (raw === '') return '';
  if (key === 'contextWindow' || key === 'maxTokens') return formatModelReferenceTokens(raw);
  if (key === 'input') {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return raw;
    }
    if (!Array.isArray(parsed)) return raw;
    return parsed.map(item => (INPUT_KEYS[item] === undefined ? String(item) : t(INPUT_KEYS[item]))).join(t('listJoin'));
  }
  return raw;
}

export function formatModelReferenceClock(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const date = new Date(ms);
  return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
}

const sourceText = (t, source) => source === 'catalog' ? t('sourceCatalog') : source === 'gateway' ? t('sourceGateway') : t('sourceUnknown');

const BASIS_KEYS = {
  'catalog-answer': 'basisCatalogAnswer',
  'endpoint-answer': 'basisEndpointAnswer',
  'no-endpoint': 'basisNoEndpoint',
  'directory-unknown': 'basisDirectoryUnknown',
  'no-directory-entry': 'basisNoDirectoryEntry',
  'discovery-error': 'basisDiscoveryError',
  unavailable: 'basisUnavailable',
};

function basisText(t, basis) {
  const key = BASIS_KEYS[basis];
  return key === undefined ? String(basis ?? '') : t(key);
}

export function describeModelSourceRow(t, row, translate) {
  const fields = asList(row && row.fields);
  const conflict = fields.filter(field => field && field.state === 'conflict');
  if (conflict.length > 0) {
    return {
      tone: 'warn',
      badge: t('badgeConflict'),
      description: conflict.map(field => say(t, 'diffConflict', {
        field: fieldLabel(t, field.key),
        saved: formatModelReferenceValue(t, field.key, field.saved),
        found: formatModelReferenceValue(t, field.key, field.found),
      }) + (field.manual === true ? t('manualSuffix') : '')).join(t('listJoin')),
    };
  }
  if (row && row.saved !== true && row.found === true) {
    const listed = fields
      .filter(field => field && field.found !== null && field.found !== undefined)
      .map(field => fieldLabel(t, field.key) + ' ' + formatModelReferenceValue(t, field.key, field.found))
      .join(t('listJoin'));
    return {tone: 'ok', badge: t('badgeNew'), description: say(t, 'diffNew', {fields: listed || String(row && row.id !== undefined ? row.id : '')})};
  }
  const gap = fields.filter(field => field && field.state === 'gap');
  if (gap.length > 0) {
    const purpose = row.specialty && (translate?.('task_' + row.specialty) || t('badgeSpecialized'));
    return {
      tone: purpose ? 'muted' : 'ok',
      badge: purpose || t('badgeGap'),
      description: gap.map(field => say(t, purpose ? 'diffFound' : 'diffGap', {
        field: fieldLabel(t, field.key),
        found: formatModelReferenceValue(t, field.key, field.found),
      })).join(t('listJoin')),
    };
  }
  if (row && row.saved === true && row.found === true) {
    return {tone: 'muted', badge: t('badgeSame'), description: t('diffSame')};
  }
  if (row && row.saved === true) {
    return {tone: 'muted', badge: t('badgeSavedOnly'), description: t('diffSavedOnly')};
  }
  return {tone: 'muted', badge: t('badgeSame'), description: t('diffSame')};
}

function sourceRowTitle(row) {
  const nameField = asList(row && row.fields).find(field => field && field.key === 'name');
  return (nameField && (nameField.saved || nameField.found)) || asText(row && row.id);
}

function SourceCompareSection({t, wire, translate}) {
  const [providers, setProviders] = React.useState(null);
  const [providerId, setProviderId] = React.useState('');
  const [report, setReport] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState(null);
  const seqRef = React.useRef(0);

  React.useEffect(() => () => { seqRef.current += 1; }, []);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const rows = await call(wire)('modelSourceProviders');
        if (cancelled) return;
        if (!Array.isArray(rows)) {
          setProviders([]);
          setNotice({tone: 'err', key: 'sourceProvidersFailed'});
          return;
        }
        const next = rows
          .filter(row => row && typeof row.id === 'string')
          .map(row => ({id: row.id, name: typeof row.name === 'string' && row.name.length > 0 ? row.name : row.id}));
        setProviders(next);
        setProviderId(previous => next.some(row => row.id === previous) ? previous : (next[0] ? next[0].id : ''));
      } catch {
        if (cancelled) return;
        setProviders([]);
        setNotice({tone: 'err', key: 'sourceProvidersFailed'});
      }
    })();
    return () => { cancelled = true; };
  }, [wire]);

  const run = async () => {
    if (!providerId || busy) return;
    const seq = ++seqRef.current;
    setBusy(true);
    setNotice(null);
    try {
      const result = await call(wire)('modelSources', providerId);
      if (seq !== seqRef.current) return;
      if (!isSourceReport(result)) {
        setReport(null);
        setNotice({tone: 'err', key: 'sourceInvalid'});
        return;
      }
      if (result.code !== null) {
        setReport(null);
        setNotice({tone: 'err', key: 'sourceFailed', vars: {code: String(result.code)}});
        return;
      }
      setReport(result);
    } catch (issue) {
      if (seq !== seqRef.current) return;
      setReport(null);
      setNotice({tone: 'err', key: 'sourceFailed', vars: {code: failureCode(issue)}});
    } finally {
      if (seq === seqRef.current) setBusy(false);
    }
  };

  const options = providers === null ? [] : providers;
  const rows = report === null ? [] : asList(report.rows);
  const savedCount = rows.filter(row => row && row.saved === true).length;
  const foundCount = rows.filter(row => row && row.found === true).length;

  return h('div', {className: 'omni-ui-stack', 'data-testid': 'model-reference-compare-section'},
    h(Field, {label: t('sourceProvider')},
      h(Select, {
        'data-testid': 'model-reference-source-provider',
        value: providerId,
        disabled: busy || options.length === 0,
        onChange: event => { setProviderId(event.target.value); setReport(null); setNotice(null); },
      }, options.map(row => h('option', {key: row.id, value: row.id}, row.name)))),
    h(ActionGroup, {align: 'start'},
      h(Button, {
        variant: 'primary', busy, disabled: busy || providerId === '',
        onClick: () => void run(), 'data-testid': 'model-reference-compare',
      }, t('sourceCompare'))),
    providers !== null && options.length === 0 && notice === null
      ? h(StatusLine, {tone: 'warn', 'data-testid': 'model-reference-source-empty'}, t('sourceNoProviders'))
      : null,
    busy ? h(StatusLine, {tone: 'loading', 'data-testid': 'model-reference-source-loading'}, t('sourceLoading')) : null,
    notice === null ? null : h(StatusLine, {tone: notice.tone, 'data-testid': 'model-reference-source-notice'}, say(t, notice.key, notice.vars)),
    report === null ? (busy || notice !== null ? null : h(StatusLine, {tone: 'neutral', 'data-testid': 'model-reference-source-hint'}, t('sourceHint'))) : h(React.Fragment, null,
      h(StatusLine, {tone: 'neutral', 'data-testid': 'model-reference-source-summary'},
        say(t, 'sourceSummary', {source: sourceText(t, report.source), saved: savedCount, found: foundCount})),
      h('p', {className: 'omni-ui-hint', 'data-testid': 'model-reference-source-basis'},
        say(t, 'sourceBasis', {basis: basisText(t, report.basis)})),
      rows.length === 0
        ? h(StatusLine, {tone: 'neutral', 'data-testid': 'model-reference-source-no-rows'}, t('sourceNoRows'))
        : h('ul', {className: 'omni-ui-list'}, rows.map((row, index) => {
          const view = describeModelSourceRow(t, row, translate);
          return h(ListRow, {
            key: asText(row && row.id) + '-' + index,
            title: sourceRowTitle(row),
            meta: asText(row && row.id),
            description: view.description,
            badge: h(Badge, {tone: view.tone}, view.badge),
            'data-testid': 'model-reference-source-row-' + index,
          });
        }))));
}

function windowName(t, value) {
  const name = asText(value);
  const duration = /^(\d+)\s*(h|d|hours?|days?)$/i.exec(name);
  if (duration) return say(t, /^h/i.test(duration[2]) ? 'windowHours' : 'windowDays', {count: duration[1]});
  const key = new Map([['weekly','windowWeekly'],['daily','windowDaily'],['monthly','windowMonthly'],['credits','windowCredits'],['total credits','windowTotal'],['seat usage','windowSeat']]).get(name.toLowerCase());
  return key ? t(key) : name;
}

function quotaWindowLine(t, win) {
  const name = windowName(t, win && win.name);
  if (win && win.unlimited === true) return say(t, 'quotaWindowUnlimited', {name});
  if (win && win.displayOnly === true) {
    return win.display ? say(t, 'quotaWindowDisplay', {name, display: String(win.display)}) : say(t, 'quotaWindowUnknown', {name});
  }
  if (win && typeof win.balance === 'number') {
    const unit = asText(win.unit);
    return say(t, 'quotaWindowBalance', {name, balance: String(win.balance), unit: unit === '' ? '' : ' ' + unit});
  }
  if (win && (win.status === 'unknown' || (win.notReadSince !== null && win.notReadSince !== undefined))) {
    return say(t, 'quotaWindowUnknown', {name});
  }
  if (win && typeof win.remaining === 'number') {
    const head = say(t, 'quotaWindowRemaining', {name, percent: formatQuotaPercent(win.remaining)});
    return head + ' · ' + (typeof win.resetsAt === 'number' ? say(t, 'quotaResetAt', {time: formatModelReferenceClock(win.resetsAt)}) : t('quotaNoReset'));
  }
  return say(t, 'quotaWindowUnknown', {name});
}

function formatQuotaPercent(value) {
  if (value === 0) return '0%';
  if (value > 0 && value < 0.1) return '<0.1%';
  if (value > 99.9 && value < 100) return '>99.9%';
  const rounded = Number(value.toFixed(1));
  if (rounded === 5 && value < 5) return '<5%';
  if (rounded === 20 && value > 20) return '>20%';
  return String(rounded) + '%';
}

function quotaResetLine(t, ms, now) {
  const date = new Date(ms);
  const current = new Date(now);
  if (!Number.isFinite(date.getTime()) || !Number.isFinite(current.getTime())) return t('quotaNoReset');
  const time = formatModelReferenceClock(ms);
  const day = value => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
  const offset = Math.round((day(date) - day(current)) / 86400000);
  if (offset === 0) return say(t, 'quotaResetToday', {time});
  if (offset === 1) return say(t, 'quotaResetTomorrow', {time});
  const vars = {year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), time};
  return say(t, date.getFullYear() === current.getFullYear() ? 'quotaResetDate' : 'quotaResetDateWithYear', vars);
}

export function describeModelQuotaWindow(t, win) {
  return quotaWindowLine(t, win);
}

function quotaCardTitle(card) {
  return asText(card && (card.label || card.plan || card.provider || card.id)) || asText(card && card.id);
}

function quotaCardIsShared(card, snapshot) {
  if (asList(card && card.shareIds).length > 0) return true;
  return asList(snapshot && snapshot.shareGroups).some(group => asList(group && group.cards).includes(card && card.id));
}

const QUOTA_FRESH_MS = 15 * 60_000;
function staleQuotaCard(card, now) {
  return card.readError || card.hasError || card.fromCache || card.asOf != null || !Number.isFinite(card.readAt)
    || now - card.readAt > QUOTA_FRESH_MS || card.readAt > now + 60000;
}

function quotaStatus(t, snapshot, lastAction) {
  const state = snapshot.state;
  if (state === 'ready') {
    const at = snapshot.checkedAt !== null && snapshot.checkedAt !== undefined ? snapshot.checkedAt : snapshot.fetchedAt;
    return {tone: 'neutral', text: say(t, lastAction === 'refresh' ? 'quotaLive' : 'quotaCached', {time: formatModelReferenceClock(at)})};
  }
  if (state === 'stale') return {tone: 'warn', text: t('quotaStale')};
  const key = {
    no_reading: 'quotaNoReading',
    denied: 'quotaStateDenied',
    credential_missing: 'quotaStateCredentialMissing',
    invalid_target: 'quotaStateInvalidTarget',
    unavailable: 'quotaStateUnavailable',
    closed: 'quotaStateClosed',
  }[state];
  return {tone: state === 'no_reading' ? 'neutral' : 'err', text: key === undefined ? t('quotaStateUnknown') : t(key)};
}

const BUSY_TEXT = {connect: 'quotaConnecting', disconnect: 'quotaDisconnecting', read: 'quotaReading', refresh: 'quotaRefreshing'};

function QuotaSection({t, wire}) {
  const quotaVersion = React.useSyncExternalStore(wire.subscribeQuota, wire.getQuotaVersion);
  const [providers, setProviders] = React.useState(null);
  const [providerId, setProviderId] = React.useState('');
  const [snapshot, setSnapshot] = React.useState(null);
  const [loading, setLoading] = React.useState(false);
  const [busy, setBusy] = React.useState(null);
  const [notice, setNotice] = React.useState(null);
  const [lastAction, setLastAction] = React.useState(null);
  const seqRef = React.useRef(0);
  const skipQuotaVersionRef = React.useRef(null);

  React.useEffect(() => () => { seqRef.current += 1; }, []);

  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const catalog = await call(wire)('modelPlusCatalog');
        if (cancelled) return;
        const list = catalog && catalog.code === null && Array.isArray(catalog.providers) ? catalog.providers : [];
        const next = list
          .filter(row => row && typeof row.id === 'string')
          .map(row => ({id: row.id, name: typeof row.name === 'string' && row.name.length > 0 ? row.name : row.id}));
        setProviders(next);
        setProviderId(previous => next.some(row => row.id === previous) ? previous : (next[0] ? next[0].id : ''));
      } catch {
        if (cancelled) return;
        setProviders([]);
      }
    })();
    return () => { cancelled = true; };
  }, [wire]);

  React.useEffect(() => {
    if (providerId === '') { setSnapshot(null); return; }
    // A peer's snapshot must not supersede the in-flight action that owns busy.
    if (busy !== null) return;
    if (skipQuotaVersionRef.current && skipQuotaVersionRef.current.version === quotaVersion && skipQuotaVersionRef.current.providerId === providerId) {
      skipQuotaVersionRef.current = null;
      return;
    }
    const seq = ++seqRef.current;
    setSnapshot(null);
    setNotice(null);
    setLastAction(null);
    setLoading(true);
    (async () => {
      try {
        const result = await call(wire)('modelQuota', providerId, 'snapshot');
        if (seq !== seqRef.current) return;
        if (!isQuotaResult(result)) {
          setNotice({tone: 'err', key: 'quotaLoadFailed', vars: {code: 'INVALID_RESULT'}});
          return;
        }
        setSnapshot(result);
      } catch (issue) {
        if (seq !== seqRef.current) return;
        setNotice({tone: 'err', key: 'quotaLoadFailed', vars: {code: failureCode(issue)}});
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    })();
  }, [providerId, wire, quotaVersion]);

  const act = async action => {
    if (providerId === '' || busy !== null) return;
    const seq = ++seqRef.current;
    setBusy(action);
    setNotice(null);
    try {
      const result = await call(wire)('modelQuota', providerId, action);
      if (seq !== seqRef.current) return;
      if (!isQuotaResult(result)) {
        setNotice({tone: 'err', key: 'quotaActionFailed', vars: {code: 'INVALID_RESULT'}});
        return;
      }
      setSnapshot(result);
      if (action === 'read' || action === 'refresh') setLastAction(action);
      skipQuotaVersionRef.current = {version: wire.getQuotaVersion() + 1, providerId};
      wire.notifyQuota();
    } catch (issue) {
      if (seq !== seqRef.current) return;
      const key = action === 'read' ? 'quotaReadFailed' : action === 'refresh' ? 'quotaRefreshFailed' : action === 'connect' ? 'quotaConnectFailed' : action === 'disconnect' ? 'quotaDisconnectFailed' : 'quotaActionFailed';
      setNotice({tone: 'err', key, vars: {code: failureCode(issue)}});
    } finally {
      if (seq === seqRef.current) setBusy(null);
    }
  };

  const options = providers === null ? [] : providers;
  const status = snapshot === null ? null : quotaStatus(t, snapshot, lastAction);

  return h('div', {className: 'omni-ui-stack', 'data-testid': 'model-reference-quota'},
    options.length === 0 && providers !== null
      ? h(StatusLine, {tone: 'warn', 'data-testid': 'model-reference-quota-no-providers'}, t('quotaNoProviders'))
      : h(Field, {label: t('quotaProvider')},
        h(Select, {
          'data-testid': 'model-reference-quota-provider',
          value: providerId,
          disabled: busy !== null || options.length === 0,
          onChange: event => setProviderId(event.target.value),
        }, options.map(row => h('option', {key: row.id, value: row.id}, row.name)))),
    loading ? h(StatusLine, {tone: 'loading', 'data-testid': 'model-reference-quota-loading'}, t('quotaReading')) : null,
    busy !== null && BUSY_TEXT[busy] !== undefined
      ? h(StatusLine, {tone: 'loading', 'data-testid': 'model-reference-quota-busy'}, t(BUSY_TEXT[busy]))
      : null,
    snapshot !== null && snapshot.connected !== true ? h(React.Fragment, null,
      h(StatusLine, {tone: 'warn', 'data-testid': 'model-reference-quota-unconfirmed'}, snapshot.state === 'unconfigured' ? t('quotaUnconfirmed') : status.text),
      h('p', {className: 'omni-ui-hint', 'data-testid': 'model-reference-quota-confirm-hint'}, t('quotaConfirmHint')),
      h(ActionGroup, {align: 'start'},
        h(Button, {
          variant: 'primary', busy: busy === 'connect', disabled: busy !== null,
          onClick: () => void act('connect'), 'data-testid': 'model-reference-quota-confirm',
        }, t('quotaConfirm')))) : null,
    snapshot !== null && snapshot.connected === true ? h(React.Fragment, null,
      h(StatusLine, {tone: status.tone, 'data-testid': 'model-reference-quota-status'}, status.text + ' · ' + t('quotaShareNote')),
      h(ActionGroup, {align: 'start'},
        h(Button, {busy: busy === 'read', disabled: busy !== null, onClick: () => void act('read'), 'data-testid': 'model-reference-quota-read'}, t('quotaRead')),
        h(Button, {variant: 'primary', busy: busy === 'refresh', disabled: busy !== null, onClick: () => void act('refresh'), 'data-testid': 'model-reference-quota-refresh'}, t('quotaRefresh')),
        h(Button, {variant: 'ghost', busy: busy === 'disconnect', disabled: busy !== null, onClick: () => void act('disconnect'), 'data-testid': 'model-reference-quota-disconnect'}, t('quotaDisconnect'))),
      h('p', {className: 'omni-ui-hint', 'data-testid': 'model-reference-quota-disconnect-hint'}, t('quotaDisconnectHint')),
      h(QuotaLedger, {t, snapshot, prefix: 'model-reference-quota', defaultOpen: true})) : null,
    notice === null ? null : h(StatusLine, {tone: notice.tone, 'data-testid': 'model-reference-quota-notice'}, say(t, notice.key, notice.vars)));
}

function ReferenceBody({t, wire, translate}) {
  const [tab, setTab] = React.useState('compare');
  return h('div', {className: 'omni-ui-stack'},
    h(CapsuleSwitch, {
      fullWidth: true, value: tab, onChange: setTab, 'aria-label': t('tabsLabel'),
      options: [
        {id: 'compare', label: t('tabCompare')},
        {id: 'quota', label: t('tabQuota')},
      ],
    }),
    tab === 'compare' ? h(SourceCompareSection, {t, wire, translate}) : h(QuotaSection, {t, wire}));
}

/**
 * 设置 → 模型页底的模型参考卡，默认折叠，展开可比对来源和查看额度。
 * @param {{t:Function, translate?:Function, wire:{subscribe:Function, getSnapshot:Function, namespace:object|null}}} props
 */
export function ModelReferenceCard({t, wire, translate}) {
  React.useSyncExternalStore(wire.subscribe, wire.getSnapshot);
  const connected = Boolean(wire.namespace);
  return h('div', {className: 'omni-ui omni-ui-tokens', 'data-testid': 'model-reference-card'},
    h(SettingsCard, {
      title: t('cardTitle'), description: t('cardDescription'),
      collapsible: true, defaultOpen: false, toggleTestId: 'model-reference-toggle',
    }, connected
      ? h(ReferenceBody, {t, wire, translate})
      : h(StatusLine, {tone: 'warn', 'data-testid': 'model-reference-unavailable'}, t('cardUnavailable'))));
}

function quotaItem(t, win, key, stale, now) {
  const label = [windowName(t, win.name), asText(win.pool), asText(win.lane)].filter(Boolean).join(' · ');
  const base = {key, label};
  const percent = win.remaining;
  const measurable = win.filterable === true && !win.displayOnly && !win.unlimited && win.balance == null
    && win.status !== 'unknown' && Number.isFinite(percent) && percent >= 0 && percent <= 100;
  if (Number.isFinite(win.resetsAt) && win.resetsAt <= now) {
    return {...base, muted: true, value: t('quotaPending'), hint: t('quotaWindowExpired')};
  }
  if (stale || win.notReadSince != null) {
    const value = measurable && win.notReadSince == null
      ? say(t, 'quotaLastRemaining', {percent: formatQuotaPercent(percent)}) : t('quotaCardStale');
    return {...base, muted: true, value, hint: t('quotaStaleWindow')};
  }
  if (win.displayOnly && win.display) return {...base, value: win.display};
  if (Number.isFinite(win.balance)) {
    const value = win.unit ? win.balance + ' ' + win.unit : String(win.balance);
    return {...base, value, money: true};
  }
  if (win.filterable && win.unlimited && !win.displayOnly) return {...base, value: t('quotaUnlimitedBadge'), unlimited: true};
  if (!measurable) return {...base, value: t('quotaPending'), muted: true};
  return {
    ...base, remaining: percent,
    value: percent === 0 ? t('quotaEmptyWindow') : say(t, 'quotaRemainingBadge', {percent: formatQuotaPercent(percent)}),
    hint: Number.isFinite(win.resetsAt) ? quotaResetLine(t, win.resetsAt, now) : undefined,
  };
}

function buildQuotaRows(t, snapshot, now) {
  const cards = asList(snapshot && snapshot.cards).filter(card => card && typeof card === 'object');
  const names = cards.map(card => quotaCardTitle(card) || t('quotaCardUnknown'));
  const totals = new Map();
  for (const name of names) totals.set(name, (totals.get(name) || 0) + 1);
  const seen = new Map();
  return cards.map((card, index) => {
    const group = names[index];
    const sequence = (seen.get(group) || 0) + 1;
    seen.set(group, sequence);
    const number = totals.get(group) > 1 ? '#' + String(sequence).padStart(2, '0') : '';
    const stale = snapshot.state !== 'ready' || staleQuotaCard(card, now);
    const items = [];
    const breakdown = [];
    const balance = asText(card.balance);
    asList(card.windows).forEach((win, i) => {
      if (!win) return;
      const item = quotaItem(t, win, String(i), stale, now);
      if (balance && card.kind === 'balance' && Number.isFinite(win.balance)) breakdown.push(item);
      else items.push(item);
    });
    if (balance) {
      items.push({key: 'balance', label: t('quotaBalanceLabel'), value: balance, muted: stale, money: true,
        hint: stale ? t('quotaStaleWindow') : undefined});
    }
    if (!items.length) items.push({key: 'unknown', label: t('quotaWindowUnavailable'), value: t('quotaPending'), muted: true});
    // Each account counts once. Amounts and old readings never establish availability.
    const status = items.some(item => item.remaining === 0) ? 'exhausted'
      : items.some(item => item.unlimited || item.remaining > 0) ? 'available' : 'unknown';
    return {group, number, index, items, breakdown, status, shared: quotaCardIsShared(card, snapshot)};
  });
}

function quotaSummaryParts(t, snapshot, now = Date.now()) {
  const rows = buildQuotaRows(t, snapshot, now);
  const counts = {available: 0, exhausted: 0, unknown: 0};
  for (const row of rows) counts[row.status] += 1;
  const onlyMoney = rows.length === 1 && rows[0].items.every(item => item.money && !item.muted);
  const detail = onlyMoney ? '' : [
    counts.available > 0 ? say(t, 'providerQuotaAvailableCount', {count: counts.available}) : '',
    counts.exhausted > 0 ? say(t, 'providerQuotaExhaustedCount', {count: counts.exhausted}) : '',
    counts.unknown > 0 ? say(t, 'providerQuotaPendingCount', {count: counts.unknown}) : '',
  ].filter(Boolean).join(' · ');
  return {rows, counts, title: say(t, 'providerQuotaSummary', {count: rows.length}), detail};
}

/** 与实际展示一致地按卡片聚合最紧窗口状态，不拼接卡片大段说明。 */
export function describeProviderQuotaSummary(t, snapshot, now = Date.now()) {
  if (snapshot.state === 'no_reading') return t('providerQuotaNoReading');
  if (snapshot.state === 'stale') return t('providerQuotaStale');
  if (snapshot.state !== 'ready') return quotaStatus(t, snapshot, null).text;
  const {rows, title, detail} = quotaSummaryParts(t, snapshot, now);
  if (rows.length === 0) return t('providerQuotaNoQuota');
  return title + (detail === '' ? '' : ' · ' + detail);
}

function QuotaCardRow({t, row, prefix, searchActive}) {
  return h(ListRow, {
    title: row.number, badge: row.shared ? h(Badge, {tone: 'muted'}, t('quotaCardShared')) : undefined,
    'data-testid': prefix === 'model-reference-quota' ? prefix + '-card-' + row.index : prefix + '-row-' + row.index,
  }, h(QuotaDisplay, {items: row.items}),
  row.breakdown.length > 0 ? h(Disclosure, {title: t('quotaBalanceDetails'), defaultOpen: searchActive},
    h(QuotaDisplay, {items: row.breakdown})) : null);
}

function QuotaLedger({t, snapshot, prefix, defaultOpen, controls = null}) {
  const [query, setQuery] = React.useState('');
  const [filter, setFilter] = React.useState('all');
  const [, updateTime] = React.useReducer(value => value + 1, 0);
  const now = Date.now();
  const {rows, counts, title, detail} = quotaSummaryParts(t, snapshot, now);
  // Expire the current reading locally. Only the existing user actions fetch quota.
  React.useEffect(() => {
    if (snapshot.state !== 'ready') return;
    let next = Infinity;
    for (const card of asList(snapshot.cards)) {
      if (!card || staleQuotaCard(card, now)) continue;
      next = Math.min(next, card.readAt + QUOTA_FRESH_MS + 1);
      for (const win of asList(card.windows)) {
        if (win && win.resetsAt > now) next = Math.min(next, win.resetsAt);
      }
    }
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(updateTime, Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [snapshot, now]);
  if (rows.length === 0 && controls === null) return null;
  const canFilter = defaultOpen || rows.length > 1;
  const normalized = canFilter ? query.trim().toLowerCase() : '';
  const filtered = rows.filter(row => (!canFilter || filter === 'all' || row.status === filter)
    && (!normalized || row.items.concat(row.breakdown).some(item => (row.group + ' ' + item.label).toLowerCase().includes(normalized))));
  const groups = [];
  const byName = new Map();
  for (const row of filtered) {
    if (!byName.has(row.group)) {
      const group = {name: row.group, rows: []};
      byName.set(row.group, group);
      groups.push(group);
    }
    byName.get(row.group).rows.push(row);
  }
  const searchActive = normalized !== '' || (canFilter && filter !== 'all');
  const filters = [
    {id: 'all', label: say(t, 'quotaFilterAll', {count: rows.length})},
    {id: 'available', label: say(t, 'quotaFilterAvailable', {count: counts.available})},
    {id: 'exhausted', label: say(t, 'quotaFilterExhausted', {count: counts.exhausted})},
    {id: 'unknown', label: say(t, 'quotaFilterPending', {count: counts.unknown})},
  ];
  return h(Disclosure, {title, meta: detail || undefined, defaultOpen, 'data-testid': prefix + '-details'},
    controls,
    canFilter && rows.length > 0 ? h(ActionGroup, {align: 'start'},
      h(TextInput, {
        type: 'search', 'aria-label': t('quotaSearchLabel'), placeholder: t('quotaSearchLabel'),
        value: query, onChange: event => setQuery(event.target.value), 'data-testid': prefix + '-search',
      }),
      h(Select, {'aria-label': t('quotaFilterLabel'), value: filter, onChange: event => setFilter(event.target.value), 'data-testid': prefix + '-filter'},
        filters.map(item => h('option', {key: item.id, value: item.id}, item.label)))) : null,
    groups.map((group, groupIndex) => {
      const available = group.rows.filter(row => row.status === 'available').length;
      const exhausted = group.rows.filter(row => row.status === 'exhausted').length;
      const meta = available || exhausted
        ? [available ? say(t, 'providerQuotaAvailableCount', {count: available}) : '', exhausted ? say(t, 'providerQuotaExhaustedCount', {count: exhausted}) : ''].filter(Boolean).join(' · ')
        : t('quotaPending');
      return h(ListGroup, {
        key: group.name + query + filter, title: group.name,
        count: rows.length > 1 ? group.rows.length : undefined, meta: rows.length > 1 ? meta : undefined,
        collapsible: canFilter, defaultCollapsed: canFilter && !searchActive && !(defaultOpen && groupIndex === 0),
        'data-testid': prefix + '-group-' + groupIndex,
      }, h('ul', {className: 'omni-ui-list omni-ui-list--flush'}, group.rows.map(row => h(QuotaCardRow, {
        key: row.index, t, row, prefix, searchActive,
      }))));
    }),
    rows.length > 0 && groups.length === 0 ? h(StatusLine, {tone: 'neutral', 'data-testid': prefix + '-empty'}, t('quotaNoMatches')) : null,
    rows.some(row => row.number) ? h('p', {className: 'omni-ui-hint'}, t('quotaNumberHint')) : null);
}

/**
 * settings.models.provider-card 的 llm-pi-ai 扩展：只在用户已确认的提供商卡上显示简洁额度摘要与按需读取。
 * 未确认或未保存的卡返回 null（不占视觉）。
 */
export function ModelProviderQuota({t, wire, provider, configured}) {
  React.useSyncExternalStore(wire.subscribe, wire.getSnapshot);
  const quotaVersion = React.useSyncExternalStore(wire.subscribeQuota, wire.getQuotaVersion);
  const connected = Boolean(wire.namespace);
  const providerId = provider && typeof provider.provider === 'string' ? provider.provider : '';
  const [snapshot, setSnapshot] = React.useState(null);
  const [busy, setBusy] = React.useState(null);
  const [notice, setNotice] = React.useState(null);
  const [lastAction, setLastAction] = React.useState(null);
  const skipQuotaVersionRef = React.useRef(null);

  React.useEffect(() => {
    if (configured !== true || !connected || providerId === '') return;
    if (skipQuotaVersionRef.current && skipQuotaVersionRef.current.version === quotaVersion && skipQuotaVersionRef.current.providerId === providerId) {
      skipQuotaVersionRef.current = null;
      return;
    }
    setLastAction(null);
    let cancelled = false;
    (async () => {
      try {
        const result = await call(wire)('modelQuota', providerId, 'snapshot');
        if (cancelled) return;
        if (isQuotaResult(result)) setSnapshot(result);
      } catch {
        // A snapshot failure keeps the provider card quiet; the footer card reports the state.
      }
    })();
    return () => { cancelled = true; };
  }, [configured, connected, providerId, wire, quotaVersion]);

  const act = async action => {
    if (busy !== null) return;
    setBusy(action);
    setNotice(null);
    try {
      const result = await call(wire)('modelQuota', providerId, action);
      // A concurrent refresh or revocation already changed the shared snapshot.
      if (quotaVersion !== wire.getQuotaVersion()) {wire.notifyQuota();return;}
      if (!isQuotaResult(result)) {
        setNotice(t('providerQuotaFailed'));
        return;
      }
      setSnapshot(result);
      if (action === 'read' || action === 'refresh') setLastAction(action);
      skipQuotaVersionRef.current = {version: wire.getQuotaVersion() + 1, providerId};
      wire.notifyQuota();
    } catch {
      setNotice(t('providerQuotaFailed'));
    } finally {
      setBusy(null);
    }
  };

  if (configured !== true || !connected || snapshot === null || snapshot.connected !== true) return null;

  const status = quotaStatus(t, snapshot, lastAction);

  const controls = h(React.Fragment, null,
    h(ActionGroup, {align: 'start'},
      h(StatusLine, {tone: status.tone, 'data-testid': 'model-provider-quota-status'}, status.text),
      h(Button, {busy: busy === 'read', disabled: busy !== null, onClick: () => void act('read'), 'data-testid': 'model-provider-quota-read'}, t('providerQuotaRead')),
      h(Button, {busy: busy === 'refresh', disabled: busy !== null, onClick: () => void act('refresh'), 'data-testid': 'model-provider-quota-refresh'}, t('providerQuotaRefresh'))),
    busy === null ? null : h(StatusLine, {tone: 'loading'}, t('providerQuotaReading')),
    notice === null ? null : h(StatusLine, {tone: 'err'}, notice));
  return h('div', {className: 'omni-ui-stack', 'data-testid': 'model-provider-quota'},
    h(QuotaLedger, {t, snapshot, prefix: 'model-provider-quota', defaultOpen: false, controls}));
}
