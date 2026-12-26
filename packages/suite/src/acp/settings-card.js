import * as React from 'react';
import {
  ActionGroup,
  Badge,
  Banner,
  Button,
  CapsuleSwitch,
  Dialog,
  Disclosure,
  Drawer,
  EmptyState,
  Field,
  FilePickButton,
  KeyValueList,
  ListRow,
  SearchInput,
  Select,
  StatusLine,
  Switch,
  TextArea,
  TextInput,
  showConfirm,
  showToast,
} from '@omnisurge/dsh-ui';
import { ACP_CREDENTIAL_REF_RE, stripAcpCodePrefix } from '../acp-types.js';
import { DiagnosticDisclosure } from '../shared/DiagnosticDisclosure.js';
import { fillTemplate } from '../shared/client-copy.js';
import { assertRemoteEnvelope } from '../shared/client-remote.js';
import { AcpAgentBadgeIcon, encodeAgentIconFile } from './agent-emblem.js';
import { AcpAccountDrawer, accountButtonLabel, accountRowSummary, useAcpAccount } from './account.js';

const h = React.createElement;
const DISCOVERY_SOURCE_LABEL = {
  explicit: 'sourceExplicit',
  path: 'sourcePath',
  'common-dir': 'sourceCommon',
  'app-bundle': 'sourceApp',
  managed: 'sourceManaged',
};

function parseArgsText(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function formatArgsText(args) {
  return Array.isArray(args) ? args.join('\n') : '';
}

function parseEnvText(text) {
  const env = {};
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const eq = line.indexOf('=');
    if (eq <= 0) return null;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1);
    env[key] = val;
  }
  return env;
}

function formatEnvText(env) {
  if (!env || typeof env !== 'object') return '';
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function parseAliasesText(text) {
  return String(text ?? '')
    .split(/[,，、\n]/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

function formatAliasesText(aliases) {
  return Array.isArray(aliases) ? aliases.join(', ') : '';
}

function remoteFailure(issue, fallbackCode = 'REMOTE_FAILED') {
  const code = issue?.code || issue?.name || fallbackCode;
  return Object.assign(new Error(issue?.message || code), { code });
}

function failureDiagnostic(issue, fallbackCode) {
  const code = issue?.code || fallbackCode;
  const detail = typeof issue === 'string' ? issue : issue?.message;
  if (!detail || detail === code) return code;
  return detail.startsWith(code + ':') ? detail : code + ': ' + detail;
}

const PROBE_LABELS = {
  ready: { tone: 'ok', badge: 'badgeReady', count: 'countReady', advice: 'probeReady' },
  auth_required: { tone: 'warn', badge: 'badgeAuth', count: 'countAuth', advice: 'probeAuth' },
  unreachable: { tone: 'err', badge: 'badgeUnreachable', count: 'countUnreachable', advice: 'probeUnreachable' },
  unverified: { tone: 'muted', badge: 'badgeUnverified', count: 'countUnverified', advice: 'probeUnverified' },
  missing: { tone: 'muted', badge: 'badgeMissing', count: 'countMissing', advice: 'probeMissing' },
  failed: { tone: 'err', badge: 'badgeFailed', count: 'countFailed', advice: 'probeFailed' },
  dangling: { tone: 'err', badge: 'badgeDangling', advice: 'danglingShort' },
  disabled: { tone: 'muted', badge: 'badgeDisabled' },
};

const PROBE_COUNTS = ['ready', 'auth_required', 'unreachable', 'failed', 'unverified', 'missing', 'transport'];
const MODEL_PREVIEW_DELAY_MS = 320;
const DANGLING_CODE = 'ACP_CREDENTIAL_DANGLING';

function agentReadiness(agent) {
  // Old catalog only distinguished a handshake from passive discovery.
  return agent.readiness ?? ({ ready: 'unverified', detected: 'unverified', failed: 'failed', missing: 'missing' }[agent.probe] ||
    (agent.detected ? 'unverified' : 'missing'));
}

function singleRowBadgeSpec(t, agent) {
  const cli = agent.cliVersion;
  if (agent.enabled && !agent.hasDanglingCredentials && agent.probeCode !== DANGLING_CODE && cli?.updateStatus === 'update-available') {
    return {
      tone: 'warn',
      label: fillTemplate(t('cliUpdateBadge'), {
        current: cli.installedVersion ?? t('cliVersionUnknown'), latest: cli.latestVersion ?? t('cliVersionUnknown'),
      }),
    };
  }
  const status = agent.hasDanglingCredentials || agent.probeCode === DANGLING_CODE ? 'dangling'
    : !agent.enabled ? 'disabled' : agentReadiness(agent);
  const { tone, badge } = PROBE_LABELS[status];
  return { tone, label: t(badge) };
}

function summarizeReadiness(t, statuses) {
  const counts = new Map();
  for (const status of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
  return PROBE_COUNTS.filter((status) => counts.has(status)).map((status) =>
    fillTemplate(t(status === 'transport' ? 'countTransport' : PROBE_LABELS[status].count), {
      count: counts.get(status),
    }),
  ).join(' · ');
}

function commandSummaryPart(arg) {
  // Retain the executable/argument name, not configured paths.
  const i = arg.startsWith('-') ? arg.indexOf('=') + 1 : 0;
  const value = arg.slice(i);
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\|(?:~|\.{1,2})[\\/])/u.test(value)
    ? arg.slice(0, i) + (value.split(/[\\/]/u).filter(Boolean).at(-1) ?? value)
    : arg;
}

function formatProbedAt(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null;
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return sameDay ? hhmm : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`;
}

function buildRowMeta(t, agent) {
  const command = fillTemplate(t('metaCommand'), {
    cmd: [agent.command, ...(agent.args ?? [])].map(commandSummaryPart).join(' '),
  });
  const readiness = agentReadiness(agent);
  const problem = agent.hasDanglingCredentials || agent.probeCode === DANGLING_CODE ? 'dangling' : readiness;
  const warning = { dangling: 'danglingShort', auth_required: 'authShort', unreachable: 'unreachableShort', failed: 'failedShort' }[problem];
  if (warning) {
    const prefix = t(warning);
    return h('span', { className: 'omni-ui-metaLine', title: [prefix, command].join(' · ') },
      h('span', { className: problem === 'auth_required' ? 'omni-ui-metaWarn' : 'omni-ui-metaErr' }, prefix),
      ' · ', command,
    );
  }
  const parts = [agent.builtIn ? t('metaBuiltIn') : t('metaCustom'), command];
  if (agent.cliVersion?.installedVersion && agent.cliVersion.updateStatus !== 'update-available') {
    parts.push(fillTemplate(t('metaCliVersion'), { version: agent.cliVersion.installedVersion }));
  }
  const options = agent.discoveredOptions ?? [];
  const defaults = Object.entries(agent.defaultConfigOptions ?? {});
  const mappedKinds = new Set(defaults
    .filter(([, value]) => typeof value === 'string')
    .map(([id]) => optionKind(options.find((option) => option.id === id) ?? { id })));
  for (const [kind, key] of Object.entries(LEGACY_DEFAULT)) {
    if (agent[key] && !mappedKinds.has(kind)) {
      defaults.push([kind, agent[key]]);
    }
  }
  if (defaults.length) {
    const values = defaults.map(([id, value]) => {
      if (typeof value === 'boolean') return fillTemplate(t('metaBooleanDefault'), {
        name: options.find((opt) => opt.id === id)?.name ?? id, value: t(value ? 'booleanOn' : 'booleanOff'),
      });
      return value;
    });
    parts.push(fillTemplate(t('metaDefaults'), { values: values.join(', ') }));
  }
  if (agent.capabilities?.resumeSession || agent.capabilities?.loadSession) parts.push(t('metaCapsResume'));
  const probedTime = formatProbedAt(agent.probedAt);
  if (probedTime && readiness === 'ready') parts.push(fillTemplate(t('metaProbedAt'), { time: probedTime }));
  const text = parts.join(' · ');
  return h('span', { className: 'omni-ui-metaLine', title: text }, text);
}

const LEGACY_DEFAULT = { model: 'defaultModel', mode: 'defaultMode' };
const OPTION_KIND = new Map([
  ['model', 'model'], ['mode', 'mode'], ['thought_level', 'thought'], ['model_config', 'context'],
]);
const optionKind = (option) => option.type === 'boolean' ? undefined : [option.category, option.id, option.fallbackKind]
  .map((name) => OPTION_KIND.get(name?.toLowerCase().replaceAll('-', '_'))).find(Boolean);
const modelOption = (options) => options.find((option) => option.type === 'select' && optionKind(option) === 'model');
const listsChoices = (option) => option.options !== undefined || option.groups !== undefined;
const ungroupedChoices = (option) => (option.options ?? []).filter((item) =>
  !option.groups?.some((group) => group.options.some((grouped) => grouped.value === item.value)));
const optionChoices = (option) => [...(option.groups ?? []).flatMap((group) => group.options), ...ungroupedChoices(option)];

const mappedKeysForKind = (defaults, kind, knownOptions) => Object.entries(defaults ?? {})
  .filter(([id, value]) => typeof value === 'string' && optionKind({ id }) === kind &&
    !knownOptions.some((option) => option.id === id && option.type === 'boolean'))
  .map(([id]) => id);

function optionValue(draft, option, kind = option && optionKind(option), knownOptions) {
  const key = option?.id ?? mappedKeysForKind(draft.defaultConfigOptions, kind, knownOptions)[0];
  if (key !== undefined && Object.hasOwn(draft.defaultConfigOptions ?? {}, key)) return draft.defaultConfigOptions[key];
  const legacy = LEGACY_DEFAULT[kind];
  return legacy && draft[legacy] ? draft[legacy] : undefined;
}

function withOptionValue(draft, option, value, kind, knownOptions) {
  const legacy = LEGACY_DEFAULT[kind];
  const defaultConfigOptions = { ...draft.defaultConfigOptions };
  const keys = option ? [option.id] : mappedKeysForKind(defaultConfigOptions, kind, knownOptions);
  for (const key of keys) {
    if (value === '') delete defaultConfigOptions[key];
    else defaultConfigOptions[key] = value;
  }
  return { ...draft, defaultConfigOptions, ...(legacy ? { [legacy]: option ? '' : value } : {}) };
}

function selectDefault(t, { label, hint, value, items, groups, disabled, testId, onChange, boolean = false }) {
  const ghost = value !== undefined && !items.some((item) => item.value === value);
  const selected = boolean && ghost ? 'retained' : String(value ?? '');
  const nativeOptions = (choices) => choices.map(({ value, name, description }) =>
    h('option', { key: String(value), value: String(value), title: description }, name),
  );
  return h(Field, { key: testId, label, hint },
    h(Select, { value: selected, disabled, 'data-testid': testId, onChange: (event) => onChange(event.target.value) },
      h('option', { value: '' }, t('followAssistantDefault')),
      ghost && h('option', { value: selected, disabled: true }, fillTemplate(t('retainedValue'), { value })),
      groups?.map((group) => h('optgroup', { key: group.group, label: group.name }, ...nativeOptions(group.options))),
      nativeOptions(ungroupedChoices({ options: items, groups })),
    ),
  );
}

function createDraftFromAgent(agent) {
  if (!agent) {
    return {
      isNew: true,
      builtIn: false,
      id: '',
      displayName: '',
      aliasesText: '',
      emblem: 'AC',
      iconDataUrl: '',
      enabled: true,
      command: '',
      argsText: '',
      envText: '',
      credentialBindings: [],
      defaultMode: '',
      defaultModel: '',
      defaultConfigOptions: {},
    };
  }
  return {
    isNew: false,
    builtIn: Boolean(agent.builtIn),
    id: agent.id,
    displayName: agent.displayName ?? '',
    aliasesText: formatAliasesText(agent.aliases),
    emblem: agent.emblem ?? 'AC',
    iconDataUrl: agent.iconDataUrl ?? '',
    enabled: Boolean(agent.enabled),
    command: agent.command ?? '',
    argsText: formatArgsText(agent.args),
    envText: formatEnvText(agent.env),
    credentialBindings: Array.isArray(agent.credentialBindings)
      ? agent.credentialBindings.map((b) => ({
          envVar: b.envVar,
          credentialRef: b.credentialRef,
          configured: Boolean(b.configured),
          dangling: Boolean(b.dangling),
        }))
      : [],
    defaultMode: agent.defaultMode ?? '',
    defaultModel: agent.defaultModel ?? '',
    defaultConfigOptions: { ...agent.defaultConfigOptions },
  };
}

function AcpDefaultParameters({ t, draft, agent, busy, probeBusy, preview, onRefresh, onSelect }) {
  const baseOptions = agent?.discoveredOptions ?? [];
  const options = preview?.options ?? baseOptions;
  // A model preview can hide a boolean without turning its key into a legacy alias.
  const knownOptions = preview?.options ? [...baseOptions, ...options] : baseOptions;
  const baseModel = modelOption(baseOptions);
  const model = modelOption(options) ?? baseModel;
  // Preview refreshes choices, not the key used to configure a new session.
  const modelSetting = baseModel ?? model;
  const modelValue = optionValue(draft, modelSetting, 'model', knownOptions);
  // An empty override cannot be previewed; a standard probe still uses the saved model.
  const awaitingDefault = modelValue === undefined && agent && typeof optionValue(agent, modelSetting, 'model', knownOptions) === 'string';
  const groups = model?.groups ?? [];
  const group = groups.find((group) => group.options.some((item) => item.value === modelValue));
  const models = group ? group.options : model ? ungroupedChoices(model) : [];
  const others = options.filter((option) => optionKind(option) !== 'model' || option.type !== 'select');
  const mode = others.find((option) => optionKind(option) === 'mode' && option.type === 'select');
  const isPreviewing = preview?.phase === 'pending';
  const readiness = agent && agentReadiness(agent);
  const dangling = agent?.hasDanglingCredentials || agent?.probeCode === DANGLING_CODE;
  const bannerStatus = !dangling && ['auth_required', 'unreachable', 'failed'].includes(readiness) ? readiness : null;
  const hasOptionIssue = readiness === 'ready' && Boolean(agent.probeCode || agent.probeDetail);
  const diagCode = agent?.probeCode ?? agent?.lastError?.code ?? null;
  const diagRaw = agent?.probeDetail ?? agent?.lastError?.message ?? agent?.probeMessage ?? null;
  const diagBody = stripAcpCodePrefix(diagCode, diagRaw);
  const diag = (readiness !== 'ready' || hasOptionIssue) && readiness !== 'unverified' &&
    [diagCode, diagBody].filter(Boolean).join(': ');

  const retained = [];
  if (model && listsChoices(model) && modelValue !== undefined && !models.some((item) => item.value === modelValue)) {
    retained.push(modelValue);
  }
  for (const option of others) {
    const value = optionValue(draft, option);
    if (value !== undefined && (option.type === 'boolean' ? typeof value !== 'boolean'
      : listsChoices(option) && !optionChoices(option).some((item) => item.value === value))) retained.push(value);
  }
  if (options.length > 0 && (readiness === 'ready' || preview?.phase === 'ready')) {
    const knownIds = new Set([modelSetting?.id, ...others.map((option) => option.id)]);
    for (const [id, value] of Object.entries(draft.defaultConfigOptions)) {
      if (!knownIds.has(id)) retained.push(id + ': ' + String(value));
    }
    if (!model && draft.defaultModel) retained.push(draft.defaultModel);
    if (!mode && draft.defaultMode) retained.push(draft.defaultMode);
  }

  const modelField = model && listsChoices(model) && selectDefault(t, {
    label: t('defaultModelLabel'), value: modelValue, items: models, testId: 'acp-default-model',
    hint: groups.length && !group && !models.length ? t('chooseProviderHint') : undefined,
    disabled: busy || (!models.length && modelValue === undefined),
    onChange: (value) => onSelect(modelSetting, value, 'model'),
  });
  const canEnterModel = !model || !listsChoices(model);
  const canEnterMode = !mode || !listsChoices(mode);
  return h('section', { className: 'omni-ui-subtlePanel', 'aria-label': t('defaultParameters') },
    h(ActionGroup, { align: 'between' },
      h('strong', null, t('defaultParameters')),
      h(Button, {
        variant: 'default', size: 'sm', disabled: busy || !agent, orbit: probeBusy || isPreviewing,
        'data-testid': 'acp-refresh-options', onClick: onRefresh,
      }, t('refreshOptions')),
    ),
    isPreviewing && h(StatusLine, { tone: 'loading', role: 'status' }, t('previewLoading')),
    preview?.phase === 'ready' && h(StatusLine, { tone: 'ok', role: 'status' }, t('previewReady')),
    awaitingDefault && h(StatusLine, { tone: 'neutral' }, t('defaultAfterSave')),
    (preview?.phase === 'failed' || (hasOptionIssue && !preview)) &&
      h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'acp-preview-error' }, h('p', null, t('previewFailed'))),
    retained.length > 0 && h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'acp-defaults-warning' },
      h('p', null, fillTemplate(t('retainedDefaults'), { values: [...new Set(retained)].join(', ') })),
    ),
    bannerStatus && h(Banner, {
      tone: PROBE_LABELS[bannerStatus].tone, role: bannerStatus === 'auth_required' ? 'status' : 'alert',
      'data-testid': 'acp-drawer-probe-banner',
    },
      h('p', null, t(PROBE_LABELS[bannerStatus].advice)),
      bannerStatus === 'auth_required' && agent.authMethods?.length > 0 &&
        h('div', { className: 'omni-ui-chipGroup' }, ...agent.authMethods.map((method) =>
          h('span', { key: method.id, className: 'omni-ui-chip' },
            fillTemplate(t('authMethod'), { name: method.name || method.id }),
          ),
        )),
    ),
    groups.length > 0 ? h('div', { className: 'omni-ui-selectRow' },
      selectDefault(t, {
        label: t('defaultProviderLabel'), value: group?.group, items: groups.map((entry) => ({ value: entry.group, name: entry.name })),
        testId: 'acp-default-provider', disabled: busy,
        onChange: (value) => onSelect(modelSetting, groups.find((entry) => entry.group === value)?.options[0]?.value ?? '', 'model'),
      }),
      modelField,
    ) : modelField,
    ...others.map((option) => {
      const kind = optionKind(option);
      const value = optionValue(draft, option);
      const disabled = busy || awaitingDefault || isPreviewing || preview?.phase === 'failed' || (hasOptionIssue && !preview);
      if (option.type === 'boolean') {
        return selectDefault(t, {
          label: option.name, hint: option.description, value, disabled, boolean: true,
          items: [{ value: true, name: t('booleanOn') }, { value: false, name: t('booleanOff') }],
          testId: 'acp-option-' + option.id,
          onChange: (next) => onSelect(option, next === '' ? '' : next === 'true'),
        });
      }
      if (!listsChoices(option)) return null;
      const label = ({ mode: 'defaultModeLabel', thought: 'thoughtLabel', context: 'contextLabel' })[kind];
      return selectDefault(t, {
        label: label ? t(label) : option.name, hint: option.description || undefined, value,
        items: optionChoices(option), groups: option.groups, disabled,
        testId: kind === 'mode' ? 'acp-default-mode' : 'acp-option-' + option.id,
        onChange: (next) => onSelect(option, next, kind),
      });
    }),
    diag && h(DiagnosticDisclosure, { title: t('diagnosticTitle'), text: diag, testId: 'acp-probe-diagnostic' }),
    h(Disclosure, { title: t('manualDefaults'), defaultOpen: false, 'data-testid': 'acp-manual-defaults' },
      h('p', { className: 'omni-ui-hint' }, t(canEnterModel || canEnterMode ? 'manualDefaultsHint' : 'manualCatalogHint')),
      canEnterModel && h(Field, { label: t('manualModelLabel') },
        // @omni-ui-enumerable-fallback: Some assistants do not provide a model catalog.
        h(TextInput, {
          name: 'defaultModel', value: modelValue ?? '', disabled: busy,
          onChange: (event) => onSelect(modelSetting, event.target.value, 'model', { manual: true, knownOptions }),
        }),
      ),
      canEnterMode && h(Field, { label: t('manualModeLabel') },
        // @omni-ui-enumerable-fallback: Some assistants do not list their modes.
        h(TextInput, {
          name: 'defaultMode', value: optionValue(draft, mode, 'mode', knownOptions) ?? '', disabled: busy,
          onChange: (event) => onSelect(mode, event.target.value, 'mode', { manual: true, knownOptions }),
        }),
      ),
    ),
  );
}

function AcpSettingsPage({ t, readRemote, liveStore }) {
  const [catalog, setCatalog] = React.useState(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [filter, setFilter] = React.useState('all');
  const probeFlights = React.useRef(new Map());
  const [probingIds, setProbingIds] = React.useState(() => new Set());
  const [batchBusy, setBatchBusy] = React.useState(false);
  const [cliCheckBusy, setCliCheckBusy] = React.useState(false);
  const [upgradingIds, setUpgradingIds] = React.useState(() => new Set());
  const cliCheckFlightRef = React.useRef(null);
  const upgradeFlightsRef = React.useRef(new Map());
  const upgradeConfirmRef = React.useRef(null);
  const [settingsBusy, setSettingsBusy] = React.useState(false);
  const [settingsDiagnostic, setSettingsDiagnostic] = React.useState('');
  const mountedRef = React.useRef(false);
  const settingsScopeTicketRef = React.useRef(0);
  const settingsQueuesRef = React.useRef(new Map());
  const settingsPendingCountsRef = React.useRef(new Map());
  const remoteSessionRef = React.useRef({ remote: undefined, epoch: 0 });
  const latestSettingsRef = React.useRef(null);
  const catalogScopeRef = React.useRef(null);

  const syncRemoteEpoch = React.useCallback((currentRemote) => {
    if (remoteSessionRef.current.remote !== currentRemote) {
      upgradeConfirmRef.current?.close?.();
      upgradeConfirmRef.current = null;
      remoteSessionRef.current = {
        remote: currentRemote,
        epoch: remoteSessionRef.current.epoch + 1,
      };
    }
    return remoteSessionRef.current.epoch;
  }, []);

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [draft, setDraft] = React.useState(() => createDraftFromAgent(null));
  const [drawerIssue, setDrawerIssue] = React.useState(null);
  const [drawerBusy, setDrawerBusy] = React.useState(false);
  const [newBindEnv, setNewBindEnv] = React.useState('');
  const [newBindRefSelect, setNewBindRefSelect] = React.useState('');
  const [newBindCustomRef, setNewBindCustomRef] = React.useState('');
  const [refCheckResult, setRefCheckResult] = React.useState(null);
  const [preview, setPreview] = React.useState(null);
  const previewWork = React.useRef({ ticket: 0, timer: null });
  const drawerTicket = React.useRef(0);
  const iconPickTicket = React.useRef(0);
  const catalogTicket = React.useRef(0);

  const [deleteTarget, setDeleteTarget] = React.useState(null);
  const [deleteBusy, setDeleteBusy] = React.useState(false);
  const [deleteDiagnostic, setDeleteDiagnostic] = React.useState('');

  const toastRef = React.useRef(null);
  const prevRemoteReadyRef = React.useRef(Boolean(liveStore?.getSnapshot?.().remoteReady));
  const account = useAcpAccount({ readRemote, remoteReady: Boolean(liveStore?.getSnapshot?.().remoteReady), quotaFeed: liveStore?.quotaFeed });
  const accountRef = React.useRef(account);
  accountRef.current = account;
  const [accountAgentId, setAccountAgentId] = React.useState(null);
  React.useEffect(() => {
    if (accountAgentId === 'codex') return account.observe(true);
  }, [accountAgentId, account.observe]);

  const notify = React.useCallback((text, tone = 'neutral') => {
    toastRef.current?.close?.();
    toastRef.current = showToast({
      text,
      tone: tone === 'err' ? 'danger' : tone,
    });
  }, []);

  const callUnary = React.useCallback(
    async (method, ...args) => {
      const remote = readRemote();
      if (!remote || typeof remote[method] !== 'function') {
        throw Object.assign(new Error(t('remoteUnavailable')), { code: 'REMOTE_UNAVAILABLE' });
      }
      return assertRemoteEnvelope(await remote[method](...args), method, {
        onInvalid: () => remoteFailure(),
        onRefused: (error) => remoteFailure(error),
      });
    },
    [readRemote, t],
  );

  const refresh = React.useCallback(async () => {
    const ticket = ++catalogTicket.current;
    const epochs = liveStore?.captureSyncEpochs?.();
    const remote = readRemote();
    const remoteEpoch = syncRemoteEpoch(remote);
    if (!remote || typeof remote.acpAgentsCatalog !== 'function') {
      catalogScopeRef.current = null;
      setCatalog(null);
      setSettingsBusy((settingsPendingCountsRef.current.get(remoteEpoch) ?? 0) > 0);
      setLoadError(t('remoteUnavailable'));
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError('');
    try {
      const cat = await callUnary('acpAgentsCatalog');
      if (catalogTicket.current !== ticket || readRemote() !== remote || syncRemoteEpoch(readRemote()) !== remoteEpoch) return;
      catalogScopeRef.current = { remote, epoch: remoteEpoch };
      setCatalog(cat);
      if ((settingsPendingCountsRef.current.get(remoteEpoch) ?? 0) === 0 && cat?.settings) {
        latestSettingsRef.current = { remote, epoch: remoteEpoch, settings: cat.settings };
      }
      setSettingsBusy((settingsPendingCountsRef.current.get(remoteEpoch) ?? 0) > 0);
      if (cat?.settings?.cardAppearance && liveStore?.setLegacyAppearance) {
        liveStore.setLegacyAppearance(cat.settings.cardAppearance, epochs?.appearanceEpoch);
      }
      if (Array.isArray(cat?.agents) && liveStore?.setCatalogVisuals) {
        liveStore.setCatalogVisuals(cat.agents, epochs?.visualsEpoch);
      }
    } catch (err) {
      if (catalogTicket.current !== ticket || readRemote() !== remote || syncRemoteEpoch(readRemote()) !== remoteEpoch) return;
      catalogScopeRef.current = null;
      setCatalog(null);
      setSettingsBusy((settingsPendingCountsRef.current.get(remoteEpoch) ?? 0) > 0);
      setLoadError(err?.code || (err instanceof Error ? err.message : t('remoteUnavailable')));
    } finally {
      if (catalogTicket.current === ticket) setLoading(false);
    }
  }, [callUnary, liveStore, readRemote, syncRemoteEpoch, t]);

  const discardPreview = React.useCallback(() => {
    const work = previewWork.current;
    clearTimeout(work.timer);
    work.timer = null;
    work.ticket += 1;
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      settingsScopeTicketRef.current += 1;
      settingsQueuesRef.current.clear();
      settingsPendingCountsRef.current.clear();
      latestSettingsRef.current = null;
      catalogScopeRef.current = null;
      catalogTicket.current += 1;
      drawerTicket.current += 1;
      probeFlights.current.clear();
      cliCheckFlightRef.current = null;
      upgradeFlightsRef.current.clear();
      upgradeConfirmRef.current?.close?.();
      upgradeConfirmRef.current = null;
      discardPreview();
      toastRef.current?.close?.();
    };
  }, [discardPreview]);

  React.useEffect(() => {
    void refresh();
    return () => {
      catalogTicket.current += 1;
    };
  }, [refresh]);

  React.useEffect(() => {
    if (!liveStore || typeof liveStore.subscribe !== 'function') return undefined;
    return liveStore.subscribe(() => {
      const nextReady = Boolean(liveStore.getSnapshot?.().remoteReady);
      const nextEpoch = syncRemoteEpoch(readRemote());
      if (!nextReady) {
        setSettingsBusy((settingsPendingCountsRef.current.get(nextEpoch) ?? 0) > 0);
        if (prevRemoteReadyRef.current) {
          catalogScopeRef.current = null;
          catalogTicket.current += 1;
          drawerTicket.current += 1;
          discardPreview();
          setCatalog(null);
          setDrawerOpen(false);
          setDeleteTarget(null);
          accountRef.current?.resetAll();
          setAccountAgentId(null);
          setLoadError(t('remoteUnavailable'));
          setLoading(false);
        }
      }
      if (nextReady && !prevRemoteReadyRef.current) {
        prevRemoteReadyRef.current = true;
        void refresh();
      } else {
        prevRemoteReadyRef.current = nextReady;
      }
    });
  }, [discardPreview, liveStore, readRemote, refresh, syncRemoteEpoch, t]);

  const handleSettingsPatch = (patchOrFn) => {
    const mountTicket = settingsScopeTicketRef.current;
    const remote = readRemote();
    const remoteEpoch = syncRemoteEpoch(remote);
    const inScope = () =>
      mountedRef.current &&
      settingsScopeTicketRef.current === mountTicket &&
      readRemote() === remote &&
      syncRemoteEpoch(readRemote()) === remoteEpoch;
    settingsPendingCountsRef.current.set(remoteEpoch, (settingsPendingCountsRef.current.get(remoteEpoch) ?? 0) + 1);
    setSettingsBusy(true);
    setSettingsDiagnostic('');
    const prevQueue = settingsQueuesRef.current.get(remoteEpoch) ?? Promise.resolve();
    const run = async () => {
      let finished = false;
      const finishPending = () => {
        if (finished) return;
        finished = true;
        if (settingsScopeTicketRef.current !== mountTicket) return;
        const prev = settingsPendingCountsRef.current.get(remoteEpoch) ?? 0;
        if (prev <= 1) settingsPendingCountsRef.current.delete(remoteEpoch);
        else settingsPendingCountsRef.current.set(remoteEpoch, prev - 1);
        if (mountedRef.current) {
          const activeEpoch = syncRemoteEpoch(readRemote());
          setSettingsBusy((settingsPendingCountsRef.current.get(activeEpoch) ?? 0) > 0);
        }
      };
      try {
        if (!inScope()) return;
        const scopedLatest =
          latestSettingsRef.current?.remote === remote && latestSettingsRef.current?.epoch === remoteEpoch
            ? latestSettingsRef.current.settings
            : null;
        const scopedCatalog =
          catalogScopeRef.current?.remote === remote && catalogScopeRef.current?.epoch === remoteEpoch
            ? catalog?.settings
            : null;
        const baseSettings = scopedLatest ?? scopedCatalog;
        if (typeof patchOrFn === 'function' && !baseSettings) {
          throw remoteFailure({ code: 'ACP_SETTINGS_UNREADY' }, 'ACP_SETTINGS_UNREADY');
        }
        const patch = typeof patchOrFn === 'function' ? patchOrFn(baseSettings) : patchOrFn;
        if (!patch || typeof patch !== 'object') {
          throw remoteFailure({ code: 'ACP_SETTINGS_INVALID' }, 'ACP_SETTINGS_INVALID');
        }
        if (!inScope()) return;
        const res = await callUnary('updateAcpSettings', patch);
        if (!inScope()) return;
        if (!res?.ok || !res.settings) throw remoteFailure(res, 'ACP_SETTINGS_FAILED');
        latestSettingsRef.current = { remote, epoch: remoteEpoch, settings: res.settings };
        setCatalog((prev) => (prev ? { ...prev, settings: res.settings } : prev));
        if (res.settings.cardAppearance && liveStore?.setLegacyAppearance) {
          liveStore.setLegacyAppearance(res.settings.cardAppearance);
        }
        notify(t('toastSettingsSaved'), 'ok');
      } catch (err) {
        if (!inScope()) return;
        setSettingsDiagnostic(failureDiagnostic(err, 'ACP_SETTINGS_FAILED'));
        notify(t('settingsWriteFailed'), 'danger');
      } finally {
        finishPending();
      }
    };
    const next = prevQueue.then(run, run);
    settingsQueuesRef.current.set(remoteEpoch, next);
    void next.finally(() => {
      if (settingsQueuesRef.current.get(remoteEpoch) === next) {
        settingsQueuesRef.current.delete(remoteEpoch);
      }
    });
    return next;
  };

  const forgetProbe = (id) => {
    if (probeFlights.current.delete(id)) setProbingIds(new Set(probeFlights.current.keys()));
  };

  const probeAgent = (id) => {
    const remote = readRemote();
    const current = probeFlights.current.get(id);
    if (current && current.remote === remote) return current.promise;
    const flight = { remote, promise: null };
    const inScope = () => probeFlights.current.get(id) === flight && readRemote() === remote;
    flight.promise = (async () => {
      try {
        const { ok, code, message, id: resultId, ...facts } = await callUnary('probeAcpAgent', { id });
        if (!inScope()) return undefined;
        if (resultId !== id || typeof ok !== 'boolean') return 'transport';
        const readiness = facts.readiness ?? (ok ? 'unverified' : facts.detected ? 'failed' : 'missing');
        const probeCode = facts.probeCode ?? code ?? null;
        const probeDetail = facts.probeDetail ?? (readiness === 'ready' ? null : message ?? null);
        // A session attempt or successful initialization proved all saved bindings resolved.
        const credentialsChecked = facts.protocolVersion != null || ['ready', 'auth_required', 'unreachable'].includes(readiness);
        setCatalog((prev) => prev && {
          ...prev,
          agents: prev.agents.map((agent) => agent.id !== id ? agent : {
            ...agent, ...facts, readiness, probeCode, probeDetail,
            ...(readiness === 'missing' ? { detected: false, resolvedCommand: null, detectedSource: null } : {}),
            ...(credentialsChecked && agent.hasDanglingCredentials ? {
              credentialBindings: agent.credentialBindings.map((binding) => ({ ...binding, configured: true, dangling: false })),
              danglingRefs: [],
            } : {}),
            hasDanglingCredentials: probeCode === DANGLING_CODE || (!credentialsChecked && agent.hasDanglingCredentials),
          }),
        });
        return probeCode === DANGLING_CODE ? 'dangling' : readiness;
      } catch {
        return inScope() ? 'transport' : undefined;
      } finally {
        if (probeFlights.current.get(id) === flight) forgetProbe(id);
      }
    })();
    probeFlights.current.set(id, flight);
    setProbingIds(new Set(probeFlights.current.keys()));
    return flight.promise;
  };

  const notifyProbe = (agent, outcome) => {
    if (!outcome) return;
    const advice = PROBE_LABELS[outcome]?.advice ?? (outcome === 'transport' ? 'remoteUnavailable' : 'probeFailed');
    notify(fillTemplate(t('toastProbeResult'), { name: agent.displayName, message: t(advice) }),
      outcome === 'ready' ? 'ok' : 'warn');
  };

  const handleProbe = async (agent) => notifyProbe(agent, await probeAgent(agent.id));

  const handleBatchProbe = async () => {
    setBatchBusy(true);
    try {
      const outcomes = await Promise.all(installedAgents.map((agent) => probeAgent(agent.id)));
      if (outcomes.every((outcome) => outcome === undefined)) return;
      const checked = outcomes.map((outcome) => outcome === 'dangling' ? 'failed' : outcome ?? 'transport');
      notify(fillTemplate(t('toastBatchResult'), { summary: summarizeReadiness(t, checked) }),
        checked.every((outcome) => outcome === 'ready') ? 'ok' : 'warn');
    } finally {
      setBatchBusy(false);
    }
  };

  const handleCheckCliUpdates = async () => {
    const remote = readRemote();
    if (cliCheckFlightRef.current?.remote === remote) return cliCheckFlightRef.current.promise;
    const flight = { remote, promise: null };
    const inScope = () => mountedRef.current && cliCheckFlightRef.current === flight && readRemote() === remote;
    flight.promise = (async () => {
      setCliCheckBusy(true);
      try {
        const result = await callUnary('checkAcpCliUpdates', { force: true });
        if (!inScope()) return;
        if (!result || typeof result.results !== 'object' || result.results === null) {
          throw remoteFailure({ code: 'ACP_CLI_CHECK_INVALID' }, 'ACP_CLI_CHECK_INVALID');
        }
        setCatalog((prev) => prev && {
          ...prev,
          agents: prev.agents.map((agent) => result.results[agent.id]
            ? { ...agent, cliVersion: result.results[agent.id] } : agent),
        });
        const values = Object.values(result.results);
        const updates = values.filter((info) => info?.updateStatus === 'update-available').length;
        const errors = values.filter((info) => info?.updateStatus === 'error').length;
        notify(fillTemplate(t('toastCliCheckResult'), { checked: values.length, updates, errors }), errors ? 'warn' : 'ok');
      } catch {
        if (inScope()) notify(t('cliCheckFailed'), 'danger');
      } finally {
        if (cliCheckFlightRef.current === flight) {
          cliCheckFlightRef.current = null;
          if (mountedRef.current) setCliCheckBusy(false);
        }
      }
    })();
    cliCheckFlightRef.current = flight;
    return flight.promise;
  };

  const performCliUpgrade = (id) => {
    const remote = readRemote();
    const existing = upgradeFlightsRef.current.get(id);
    if (existing?.remote === remote) return existing.promise;
    const flight = { remote, promise: null };
    const drawerTicketAtStart = drawerTicket.current;
    const inScope = () => mountedRef.current && upgradeFlightsRef.current.get(id) === flight && readRemote() === remote;
    flight.promise = (async () => {
      setUpgradingIds((prev) => new Set(prev).add(id));
      try {
        const result = await callUnary('upgradeAcpCli', { id });
        if (!inScope()) return;
        if (!result || result.id !== id || typeof result.ok !== 'boolean') {
          throw remoteFailure({ code: 'ACP_CLI_UPGRADE_FAILED' }, 'ACP_CLI_UPGRADE_FAILED');
        }
        if (result.cliVersion) {
          setCatalog((prev) => prev && {
            ...prev,
            agents: prev.agents.map((agent) => agent.id === id ? { ...agent, cliVersion: result.cliVersion } : agent),
          });
        }
        if (!result.ok) {
          if (drawerTicket.current === drawerTicketAtStart && draft.id === id) {
            setDrawerIssue({
              summary: 'cliUpgradeFailed',
              diagnostic: [result.code, result.diagnostic ?? result.message].filter(Boolean).join(': '),
            });
          }
          notify(t('cliUpgradeFailed'), 'danger');
          return;
        }
        notify(fillTemplate(t('toastCliUpgraded'), {
          name: allAgents.find((agent) => agent.id === id)?.displayName ?? id,
          version: result.currentVersion ?? t('cliVersionUnknown'),
        }), 'ok');
        await refresh();
      } catch (err) {
        if (!inScope()) return;
        if (drawerTicket.current === drawerTicketAtStart && draft.id === id) {
          setDrawerIssue({ summary: 'cliUpgradeFailed', diagnostic: failureDiagnostic(err, 'ACP_CLI_UPGRADE_FAILED') });
        }
        notify(t('cliUpgradeFailed'), 'danger');
      } finally {
        if (upgradeFlightsRef.current.get(id) === flight) {
          upgradeFlightsRef.current.delete(id);
          if (mountedRef.current) {
            setUpgradingIds((prev) => {
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          }
        }
      }
    })();
    upgradeFlightsRef.current.set(id, flight);
    return flight.promise;
  };

  const handleCliUpgrade = (agent) => {
    const cli = agent.cliVersion;
    if (!cli || cli.upgradeMode !== 'managed') return;
    upgradeConfirmRef.current?.close?.();
    upgradeConfirmRef.current = showConfirm({
      title: fillTemplate(t('cliUpgradeConfirmTitle'), { name: agent.displayName }),
      text: fillTemplate(t('cliUpgradeConfirmText'), {
        current: cli.installedVersion ?? t('cliVersionUnknown'),
        target: cli.latestVersion ?? t('cliUpgradeTargetLatest'),
        command: cli.upgradeHint ?? t('cliUpgradeTargetLatest'),
      }),
      items: cli.upgradeHint ? [{ primary: cli.upgradeHint }] : [],
      cancelLabel: t('cancelAction'),
      confirmLabel: t('cliUpgradeConfirmAction'),
      onConfirm: () => {
        upgradeConfirmRef.current = null;
        void performCliUpgrade(agent.id);
      },
    });
  };

  const resetPreview = () => {
    discardPreview();
    setPreview(null);
  };

  const schedulePreview = (model, delay = MODEL_PREVIEW_DELAY_MS) => {
    const options = preview?.model === model ? preview.options : undefined;
    resetPreview();
    if (!drawerAgent?.detected) return;
    const id = drawerAgent.id;
    const remote = readRemote();
    const work = previewWork.current;
    const ticket = work.ticket;
    setPreview({ phase: 'pending', model, options });
    const run = async () => {
      work.timer = null;
      if (readRemote() !== remote) {
        setPreview({ phase: 'failed', model, options });
        return;
      }
      try {
        const result = await callUnary('probeAcpAgent', { id, previewModel: model });
        if (work.ticket !== ticket) return;
        if (readRemote() === remote && result?.ok && result.id === id && Array.isArray(result.discoveredOptions)) {
          setPreview({ phase: 'ready', model, options: result.discoveredOptions });
          return;
        }
      } catch {
        if (work.ticket !== ticket) return;
      }
      setPreview({ phase: 'failed', model, options });
    };
    if (delay > 0) work.timer = setTimeout(run, delay);
    else void run();
  };

  const handleRefreshOptions = async () => {
    if (preview?.model) {
      schedulePreview(preview.model, 0);
      return;
    }
    const ticket = drawerTicket.current;
    const outcome = await probeAgent(drawerAgent.id);
    if (drawerTicket.current === ticket) notifyProbe(drawerAgent, outcome);
  };

  const closeEditor = () => {
    upgradeConfirmRef.current?.close?.();
    upgradeConfirmRef.current = null;
    drawerTicket.current += 1;
    iconPickTicket.current += 1;
    resetPreview();
    setDrawerOpen(false);
  };

  const openEditor = (agent) => {
    if (accountAgentId) {
      account.reset(accountAgentId);
      setAccountAgentId(null);
    }
    drawerTicket.current += 1;
    iconPickTicket.current += 1;
    resetPreview();
    setDraft(createDraftFromAgent(agent));
    setDrawerIssue(null);
    setNewBindEnv('');
    const firstRef = catalog?.knownCredentialRefs?.[0]?.ref ?? '__custom__';
    setNewBindRefSelect(firstRef);
    setNewBindCustomRef('');
    setRefCheckResult(null);
    setDrawerOpen(true);
  };

  const resolvedSelectedRef =
    newBindRefSelect === '__custom__' ? newBindCustomRef.trim() : newBindRefSelect.trim();

  const handleCheckRef = async () => {
    const ticket = drawerTicket.current;
    if (!ACP_CREDENTIAL_REF_RE.test(resolvedSelectedRef)) {
      setRefCheckResult({ valid: false, configured: false, ref: resolvedSelectedRef });
      return;
    }
    try {
      const res = await callUnary('inspectAcpCredentialRef', { ref: resolvedSelectedRef });
      if (drawerTicket.current === ticket) setRefCheckResult(res);
    } catch {
      if (drawerTicket.current === ticket) setDrawerIssue({ summary: 'remoteUnavailable' });
    }
  };

  const handleAddBinding = async () => {
    const ticket = drawerTicket.current;
    const envVar = newBindEnv.trim();
    const ref = resolvedSelectedRef;
    if (!envVar || !ACP_CREDENTIAL_REF_RE.test(ref)) {
      setDrawerIssue({ summary: 'credInvalidRef' });
      return;
    }
    if (draft.credentialBindings.some((b) => b.envVar === envVar)) {
      setDrawerIssue({ summary: 'credEnvDuplicate' });
      return;
    }
    let configured = false;
    try {
      const res = await callUnary('inspectAcpCredentialRef', { ref });
      configured = Boolean(res?.configured);
    } catch {
      if (drawerTicket.current === ticket) setDrawerIssue({ summary: 'remoteUnavailable' });
      return;
    }
    if (drawerTicket.current !== ticket) return;
    setDraft((prev) => prev.credentialBindings.some((b) => b.envVar === envVar) ? prev : ({
      ...prev,
      credentialBindings: [
        ...prev.credentialBindings,
        { envVar, credentialRef: ref, configured, dangling: !configured },
      ],
    }));
    setNewBindEnv('');
    setDrawerIssue(null);
  };

  const handlePickIcon = async (file) => {
    const dTicket = drawerTicket.current;
    const pTicket = ++iconPickTicket.current;
    setDrawerIssue(null);
    try {
      const encoded = await encodeAgentIconFile(file);
      if (drawerTicket.current !== dTicket || iconPickTicket.current !== pTicket) return;
      setDraft((prev) => ({ ...prev, iconDataUrl: encoded }));
    } catch (err) {
      if (drawerTicket.current !== dTicket || iconPickTicket.current !== pTicket) return;
      const code = err?.code || 'ACP_ICON_INVALID';
      setDrawerIssue({
        summary: code === 'ACP_ICON_TOO_LARGE' ? 'iconTooLarge' : 'iconInvalid',
        diagnostic: code,
      });
    }
  };

  const handleSaveAgent = async () => {
    const env = parseEnvText(draft.envText);
    if (env === null) {
      setDrawerIssue({ summary: 'envFormatInvalid', diagnostic: 'ACP_ENV_FORMAT_INVALID' });
      return;
    }
    const defaultConfigOptions = Object.fromEntries(Object.entries(draft.defaultConfigOptions)
      .map(([id, value]) => [id, typeof value === 'string' ? value.trim() : value])
      .filter(([, value]) => value !== ''));
    setDrawerBusy(true);
    setDrawerIssue(null);
    const agentPayload = {
      id: draft.id.trim(),
      builtIn: draft.builtIn,
      enabled: draft.enabled,
      displayName: draft.displayName.trim(),
      aliases: parseAliasesText(draft.aliasesText),
      emblem: draft.emblem.trim(),
      iconDataUrl: draft.iconDataUrl || '',
      command: draft.command.trim(),
      args: parseArgsText(draft.argsText),
      env,
      credentialBindings: draft.credentialBindings.map((b) => ({
        envVar: b.envVar,
        credentialRef: b.credentialRef,
      })),
      ...(draft.defaultMode.trim() ? { defaultMode: draft.defaultMode.trim() } : {}),
      ...(draft.defaultModel.trim() ? { defaultModel: draft.defaultModel.trim() } : {}),
      ...(Object.keys(defaultConfigOptions).length ? { defaultConfigOptions } : {}),
    };
    try {
      const res = await callUnary('saveAcpAgent', { agent: agentPayload });
      if (!res?.ok) throw remoteFailure(res, 'ACP_SAVE_FAILED');
      liveStore?.upsertAgentVisual?.(res.agent ?? agentPayload);
      forgetProbe(draft.id);
      accountRef.current?.reset(draft.id);
      closeEditor();
      notify(t('toastSaved'), 'ok');
      await refresh();
    } catch (err) {
      setDrawerIssue({ summary: 'agentSaveFailed', diagnostic: failureDiagnostic(err, 'ACP_SAVE_FAILED') });
    } finally {
      setDrawerBusy(false);
    }
  };

  const closeDelete = () => {
    setDeleteTarget(null);
    setDeleteDiagnostic('');
  };

  const openAccount = (agent) => {
    const id = agent.id;
    if (accountAgentId && accountAgentId !== id) account.reset(accountAgentId);
    setAccountAgentId(id);
    const entry = account.entries[id];
    if ((!entry || !entry.view) && (id !== 'codex' || typeof readRemote()?.followAcpQuota !== 'function')) {
      void account.read(id);
    }
  };

  const closeAccount = () => {
    if (accountAgentId) account.cancel(accountAgentId);
    setAccountAgentId(null);
  };

  const handleDeleteCustom = async () => {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteDiagnostic('');
    try {
      const res = await callUnary('deleteAcpAgent', { id: deleteTarget.id });
      if (!res?.ok) throw remoteFailure(res, 'ACP_DELETE_FAILED');
      liveStore?.removeAgentVisual?.(deleteTarget.id);
      forgetProbe(deleteTarget.id);
      closeDelete();
      notify(t('toastDeleted'), 'ok');
      await refresh();
    } catch (err) {
      setDeleteDiagnostic(failureDiagnostic(err, 'ACP_DELETE_FAILED'));
      notify(t('agentDeleteFailed'), 'danger');
    } finally {
      setDeleteBusy(false);
    }
  };

  const settings = catalog?.settings ?? {
    leadAgentAutoApproveWorkspace: false,
    mcpBridge: { enabled: false, allowedTools: [], allowedMcpServers: [] },
  };
  const mcpBridge = settings.mcpBridge ?? { enabled: false, allowedTools: [], allowedMcpServers: [] };
  const allAgents = Array.isArray(catalog?.agents) ? catalog.agents : [];
  const installedAgents = allAgents.filter((agent) => agent.detected);
  const normQuery = query.trim().toLowerCase();
  const filteredAgents = allAgents.filter((agent) => {
    if (filter === 'detected' && !agent.detected) return false;
    if (filter === 'enabled' && !agent.enabled) return false;
    if (!normQuery) return true;
    return (
      agent.id.toLowerCase().includes(normQuery) ||
      agent.displayName.toLowerCase().includes(normQuery) ||
      agent.command.toLowerCase().includes(normQuery) ||
      (agent.aliases ?? []).some((alias) => alias.toLowerCase().includes(normQuery))
    );
  });

  const accountAgent = accountAgentId
    ? allAgents.find((agent) => agent.id === accountAgentId) ?? null
    : null;

  React.useEffect(() => {
    if (!accountAgentId) return;
    if (allAgents.some((agent) => agent.id === accountAgentId)) return;
    account.cancel(accountAgentId);
    setAccountAgentId(null);
  }, [account, accountAgentId, allAgents]);

  const knownRefs = Array.isArray(catalog?.knownCredentialRefs) ? catalog.knownCredentialRefs : [];
  const drawerAgent = draft.isNew ? null : allAgents.find((agent) => agent.id === draft.id);
  const drawerBindings = draft.credentialBindings.map((binding) => drawerAgent?.credentialBindings.find((saved) =>
    saved.envVar === binding.envVar && saved.credentialRef === binding.credentialRef) ?? binding);
  const danglingInDraft = drawerBindings.filter((binding) => binding.dangling).map((binding) => binding.credentialRef);
  const sourceLabel = DISCOVERY_SOURCE_LABEL[drawerAgent?.detectedSource];
  const installHints = drawerAgent?.builtIn && !drawerAgent.detected ? drawerAgent.installHints ?? [] : [];
  const cliVersion = drawerAgent?.cliVersion ?? {
    installedVersion: null, latestVersion: null, updateStatus: 'unknown', upgradeMode: 'unsupported',
    upgradeHint: null, checkedAt: null, checkCode: null, checkDetail: null,
  };
  const cliStatusKey = {
    unknown: 'cliStatusUnknown', 'up-to-date': 'cliStatusCurrent', 'update-available': 'cliStatusAvailable',
    manual: 'cliStatusManual', error: 'cliStatusError',
  }[cliVersion.updateStatus] ?? 'cliStatusUnknown';
  const copyProps = { mono: true, copyLabel: t('copyValue'), copiedLabel: t('copiedValue') };
  const drawerBadge = drawerAgent && singleRowBadgeSpec(t, drawerAgent);
  const installedSummary = summarizeReadiness(t, installedAgents.map(agentReadiness));

  const handleSelectDefault = (option, value, kind, { manual = false, knownOptions } = {}) => {
    setDraft((prev) => withOptionValue(prev, option, value, kind, knownOptions));
    if (kind === 'model' && option?.type !== 'boolean' && typeof value === 'string') {
      if (manual || value === '') resetPreview();
      else schedulePreview(value);
    }
  };

  const storeBlocked = loading || !catalog || catalog.available === false;

  return h(
    'div',
    { className: 'omni-ui-tokens omni-ui-stack', 'data-testid': 'acp-settings-card' },
    loadError
      ? h(
          Banner,
          { tone: 'warn', role: 'status', 'data-testid': 'acp-load-error' },
          h('p', null, t('remoteUnavailable')),
          h(DiagnosticDisclosure, { title: t('diagnosticTitle'), text: loadError }),
          h(
            ActionGroup,
            { align: 'start' },
            h(
              Button,
              {
                variant: 'default',
                size: 'sm',
                onClick: () => {
                  void refresh();
                },
              },
              t('retryAction'),
            ),
          ),
        )
      : null,
    catalog && catalog.available === false
      ? h(
          Banner,
          { tone: 'err', role: 'alert', 'data-testid': 'acp-store-error' },
          h('p', null, t('storeErrorTitle')),
          h(DiagnosticDisclosure, {
            title: t('diagnosticTitle'),
            text: [catalog.code, catalog.message].filter(Boolean).join(': '),
          }),
        )
      : null,
    h(Switch, {
      label: t('workspaceApproveLabel'),
      description: t('workspaceApproveHint'),
      align: 'between',
      checked: settings.leadAgentAutoApproveWorkspace === true,
      busy: settingsBusy,
      disabled: storeBlocked,
      'data-testid': 'acp-workspace-auto-approve-switch',
      onChange: (event) => {
        void handleSettingsPatch({ leadAgentAutoApproveWorkspace: event.target.checked });
      },
    }),
    h(Switch, {
      label: t('mcpBridgeLabel'),
      description: t('mcpBridgeHint'),
      align: 'between',
      checked: mcpBridge.enabled === true,
      busy: settingsBusy,
      disabled: storeBlocked,
      'data-testid': 'acp-mcp-bridge-switch',
      onChange: (event) => {
        void handleSettingsPatch({ mcpBridge: { enabled: event.target.checked } });
      },
    }),
    settingsDiagnostic && h(DiagnosticDisclosure, {
      title: t('diagnosticTitle'), text: settingsDiagnostic, testId: 'acp-settings-diagnostic',
    }),
    h(
      'div',
      { className: 'omni-ui-toolbar' },
      h(SearchInput, {
        value: query,
        placeholder: t('searchPlaceholder'),
        'aria-label': t('searchAriaLabel'),
        'data-testid': 'acp-agent-search',
        onChange: (event) => setQuery(event.target.value),
      }),
      h(Button, {
        variant: 'default', orbit: batchBusy, disabled: storeBlocked || installedAgents.length === 0,
        'aria-label': batchBusy ? t('probingInstalled') : undefined,
        'data-testid': 'acp-probe-all', onClick: () => void handleBatchProbe(),
      }, fillTemplate(t('probeInstalled'), { count: installedAgents.length })),
      h(Button, {
        variant: 'default', orbit: cliCheckBusy, disabled: storeBlocked || cliCheckBusy || installedAgents.length === 0,
        'aria-label': cliCheckBusy ? t('checkingCliUpdates') : undefined,
        'data-testid': 'acp-check-cli-updates', onClick: () => void handleCheckCliUpdates(),
      }, t('checkCliUpdates')),
      h(Button, {
        variant: 'default', disabled: storeBlocked, 'data-testid': 'acp-add-custom-btn',
        onClick: () => openEditor(null),
      }, t('addCustomAgent')),
    ),
    h(
      'div',
      { className: 'omni-ui-filterRow' },
      h(CapsuleSwitch, {
        'aria-label': t('filterLabel'),
        value: filter,
        options: [
          { id: 'all', label: t('filterAll') },
          { id: 'detected', label: t('filterDetected') },
          { id: 'enabled', label: t('filterEnabled') },
        ],
        onChange: (next) => setFilter(next),
      }),
      h('span', { className: 'omni-ui-hint omni-ui-readinessSummary', role: 'status', 'data-testid': 'acp-readiness-summary' },
        loading ? t('catalogLoading') : !storeBlocked && (installedSummary
          ? fillTemplate(t('readinessSummary'), { count: installedAgents.length, summary: installedSummary })
          : t('noneInstalled')),
      ),
    ),
    filteredAgents.length === 0
      ? h(EmptyState, { title: t('emptyFiltered') })
      : h(
          'ul',
          { className: 'omni-ui-list omni-ui-list--compact' },
          ...filteredAgents.map((agent) => {
            const badgeSpec = singleRowBadgeSpec(t, agent);
            const accountEntry = agent.builtIn && agent.detected ? account.entries[agent.id] : null;
            const accountSummary = accountEntry ? accountRowSummary(t, agent, accountEntry) : null;
            return h(ListRow, {
              key: agent.id,
              'data-testid': `acp-agent-row-${agent.id}`,
              title: h(
                'span',
                { className: 'omni-ui-agentTitleRow' },
                h(AcpAgentBadgeIcon, {
                  agentId: agent.id,
                  emblem: agent.emblem,
                  iconDataUrl: agent.iconDataUrl,
                  size: 'sm',
                }),
                h('span', { className: 'omni-ui-agentTitleText' }, agent.displayName),
              ),
              badge: h(Badge, { tone: badgeSpec.tone }, badgeSpec.label),
              children: h(
                React.Fragment,
                null,
                buildRowMeta(t, agent),
                accountSummary && h('span', {
                  className: 'omni-ui-hint',
                  'data-testid': `acp-account-summary-${agent.id}`,
                }, accountSummary),
              ),
              error: agent.hasDanglingCredentials,
              actions: h(
                ActionGroup,
                null,
                agent.builtIn && agent.detected && h(
                  Button,
                  {
                    variant: 'default',
                    size: 'sm',
                    orbit: accountEntry?.phase === 'loading',
                    disabled: storeBlocked,
                    'data-testid': `acp-account-${agent.id}`,
                    onClick: () => {
                      openAccount(agent);
                    },
                  },
                  accountButtonLabel(t, agent, accountEntry),
                ),
                h(
                  Button,
                  {
                    variant: 'default',
                    size: 'sm',
                    orbit: probingIds.has(agent.id),
                    disabled: storeBlocked,
                    'data-testid': `acp-probe-${agent.id}`,
                    onClick: () => {
                      void handleProbe(agent);
                    },
                  },
                  t('probeAction'),
                ),
                h(
                  Button,
                  {
                    variant: 'ghost',
                    size: 'sm',
                    disabled: storeBlocked,
                    'data-testid': `acp-edit-${agent.id}`,
                    onClick: () => openEditor(agent),
                  },
                  t('editAction'),
                ),
                !agent.builtIn
                  ? h(
                      Button,
                      {
                        variant: 'ghost',
                        size: 'sm',
                        disabled: storeBlocked,
                        'data-testid': `acp-delete-${agent.id}`,
                        onClick: () => setDeleteTarget(agent),
                      },
                      t('deleteAction'),
                    )
                  : null,
              ),
            });
          }),
        ),
    h(
      Drawer,
      {
        open: drawerOpen,
        onClose: () => {
          if (!drawerBusy) closeEditor();
        },
        eyebrow: t('drawerEyebrow'),
        title: draft.isNew
          ? t('drawerCreateTitle')
          : fillTemplate(t('drawerEditTitle'), { name: draft.displayName || draft.id }),
        closeLabel: t('drawerClose'),
        size: 'md',
        busy: drawerBusy,
        footerNotice: drawerIssue && h(Banner, { tone: 'err', role: 'alert' },
          h('p', null, t(drawerIssue.summary)),
          drawerIssue.diagnostic && h(DiagnosticDisclosure, {
            title: t('diagnosticTitle'), text: drawerIssue.diagnostic, testId: 'acp-save-diagnostic',
          }),
        ),
        footer: h(
          ActionGroup,
          null,
          h(
            Button,
            {
              variant: 'ghost',
              disabled: drawerBusy,
              onClick: closeEditor,
            },
            t('cancelAction'),
          ),
          h(
            Button,
            {
              variant: 'primary',
              busy: drawerBusy,
              disabled: drawerBusy,
              'data-testid': 'acp-drawer-save',
              onClick: () => {
                void handleSaveAgent();
              },
            },
            t('saveAction'),
          ),
        ),
      },
      h(
        'div',
        { className: 'omni-ui-stack' },
        drawerAgent && h(KeyValueList, {
          key: drawerAgent.id,
          items: [
            {
              label: t('discoveryLabel'),
              value: h(Badge, { tone: drawerAgent.detected ? 'ok' : 'muted' },
                drawerAgent.detected && sourceLabel
                  ? [t('badgeDetected'), t(sourceLabel)].join(' · ')
                  : t(drawerAgent.detected ? 'badgeDetected' : 'badgeMissing')),
              'data-value-testid': 'acp-drawer-discovery-source',
            },
            {
              label: t('readinessLabel'),
              value: h(Badge, { tone: drawerBadge.tone }, drawerBadge.label),
              'data-value-testid': 'acp-drawer-readiness',
            },
            ...(formatProbedAt(drawerAgent.probedAt) ? [{
              label: t('lastProbedLabel'),
              value: formatProbedAt(drawerAgent.probedAt),
              'data-value-testid': 'acp-drawer-probed-at',
            }] : []),
          ],
        }),
        drawerAgent?.detected && h(
          'div',
          { className: 'omni-ui-stack', 'data-testid': 'acp-cli-version-section' },
          h('strong', null, t('cliVersionHeading')),
          h(KeyValueList, {
            key: `${drawerAgent.id}-cli-version`,
            items: [
              {
                label: t('cliCurrentVersion'), value: cliVersion.installedVersion ?? t('cliVersionUnknown'),
                'data-value-testid': 'acp-cli-current-version',
              },
              ...(cliVersion.latestVersion ? [{
                label: t('cliLatestVersion'), value: cliVersion.latestVersion,
                'data-value-testid': 'acp-cli-latest-version',
              }] : []),
              {
                label: t('cliUpdateStatus'), value: t(cliStatusKey),
                'data-value-testid': 'acp-cli-update-status',
              },
              {
                label: t('discoveryPath'), value: drawerAgent.resolvedCommand, ...copyProps,
                'data-value-testid': 'acp-drawer-discovery-path',
              },
            ],
          }),
          cliVersion.updateStatus === 'error' && h(DiagnosticDisclosure, {
            title: t('diagnosticTitle'),
            text: [cliVersion.checkCode, cliVersion.checkDetail].filter(Boolean).join(': ') || t('cliStatusError'),
            testId: 'acp-cli-update-diagnostic',
          }),
          cliVersion.upgradeMode === 'managed' && h(ActionGroup, { align: 'start' },
            h(Button, {
              variant: 'default', size: 'sm', orbit: upgradingIds.has(drawerAgent.id),
              disabled: drawerBusy || upgradingIds.has(drawerAgent.id),
              'data-testid': 'acp-upgrade-cli-btn', onClick: () => handleCliUpgrade(drawerAgent),
            }, t('upgradeCliAction')),
          ),
          cliVersion.upgradeHint && h(KeyValueList, {
            key: `${drawerAgent.id}-cli-upgrade-hint`,
            items: [{
              label: t('cliUpgradeHint'), value: cliVersion.upgradeHint, ...copyProps,
              'data-value-testid': 'acp-cli-upgrade-hint',
            }],
          }),
        ),
        installHints.length > 0 && h(
          'div',
          { className: 'omni-ui-stack' },
          h('strong', null, t('installHeading')),
          h(KeyValueList, {
            key: `${drawerAgent.id}-hints`,
            items: installHints.map((command, index) => ({
              label: t('installCommand'),
              value: command,
              ...copyProps,
              'data-value-testid': `acp-install-hint-${index}`,
            })),
          }),
        ),
        (danglingInDraft.length > 0 || drawerAgent?.probeCode === DANGLING_CODE) && h(
          Banner,
          { tone: 'warn', role: 'status', 'data-testid': 'acp-drawer-dangling-banner' },
          h('p', null, danglingInDraft.length > 0
            ? fillTemplate(t('danglingBanner'), { refs: danglingInDraft.join(', ') })
            : t('danglingShort')),
        ),
        h(AcpDefaultParameters, {
          key: drawerTicket.current, t, draft, agent: drawerAgent, busy: drawerBusy || storeBlocked,
          probeBusy: probingIds.has(draft.id), preview,
          onRefresh: () => void handleRefreshOptions(), onSelect: handleSelectDefault,
        }),
        h(
          Disclosure,
          { key: 'launch-' + drawerTicket.current, title: t('launchDetails'), defaultOpen: draft.isNew },
          h(
            Field,
            { label: t('agentIdLabel'), hint: t('agentIdHint'), required: true },
            h(TextInput, {
              value: draft.id,
              disabled: !draft.isNew || drawerBusy,
              'data-testid': 'acp-field-id',
              onChange: (event) => setDraft((prev) => ({ ...prev, id: event.target.value })),
            }),
          ),
          h(
            Field,
            { label: t('displayNameLabel'), required: true },
            h(TextInput, {
              value: draft.displayName,
              disabled: drawerBusy,
              'data-testid': 'acp-field-name',
              onChange: (event) => setDraft((prev) => ({ ...prev, displayName: event.target.value })),
            }),
          ),
          h(
            Field,
            { label: t('aliasesLabel'), hint: t('aliasesHint') },
            h(TextInput, {
              value: draft.aliasesText,
              placeholder: t('aliasesPlaceholder'),
              disabled: drawerBusy,
              'data-testid': 'acp-field-aliases',
              onChange: (event) => setDraft((prev) => ({ ...prev, aliasesText: event.target.value })),
            }),
          ),
          h(
            Field,
            { label: t('emblemLabel'), hint: t('iconHint') },
            h(
              'div',
              { className: 'omni-ui-emblemEditor' },
              h(
                'span',
                { 'data-testid': 'acp-emblem-preview', 'aria-label': t('emblemPreviewLabel') },
                h(AcpAgentBadgeIcon, {
                  agentId: draft.id.trim(),
                  emblem: draft.emblem,
                  iconDataUrl: draft.iconDataUrl,
                  size: 'md',
                }),
              ),
              h(TextInput, {
                className: 'omni-ui-emblemEditorInput',
                value: draft.emblem,
                disabled: drawerBusy,
                maxLength: 16,
                'data-testid': 'acp-field-emblem',
                onChange: (event) => setDraft((prev) => ({ ...prev, emblem: event.target.value })),
              }),
              h(
                FilePickButton,
                {
                  accept: 'image/png,image/jpeg,image/webp',
                  variant: 'default',
                  size: 'sm',
                  disabled: drawerBusy,
                  'data-testid': 'acp-icon-upload',
                  inputTestId: 'acp-icon-file-input',
                  onFile: (file) => {
                    void handlePickIcon(file);
                  },
                },
                t('uploadIcon'),
              ),
              draft.iconDataUrl
                ? h(
                    Button,
                    {
                      variant: 'ghost',
                      size: 'sm',
                      disabled: drawerBusy,
                      'data-testid': 'acp-icon-reset',
                      onClick: () => {
                        iconPickTicket.current += 1;
                        setDraft((prev) => ({ ...prev, iconDataUrl: '' }));
                      },
                    },
                    t('resetIcon'),
                  )
                : null,
            ),
          ),
          h(Switch, {
            label: t('enabledLabel'),
            checked: draft.enabled,
            disabled: drawerBusy,
            onChange: (event) => setDraft((prev) => ({ ...prev, enabled: event.target.checked })),
          }),
          h(
            Field,
            { label: t('commandLabel'), required: true },
            h(TextInput, {
              value: draft.command,
              disabled: drawerBusy,
              'data-testid': 'acp-field-command',
              onChange: (event) => setDraft((prev) => ({ ...prev, command: event.target.value })),
            }),
          ),
          h(
            Field,
            { label: t('argsLabel'), hint: t('argsHint') },
            h(TextArea, {
              rows: 3,
              value: draft.argsText,
              disabled: drawerBusy,
              onChange: (event) => setDraft((prev) => ({ ...prev, argsText: event.target.value })),
            }),
          ),
          h(
            Field,
            { label: t('envLabel'), hint: t('envHint') },
            h(TextArea, {
              rows: 3,
              value: draft.envText,
              disabled: drawerBusy,
              'data-testid': 'acp-field-env',
              onChange: (event) => setDraft((prev) => ({ ...prev, envText: event.target.value })),
            }),
          ),
          h(
            'div',
            { className: 'omni-ui-stack' },
            h('strong', null, t('credTitle')),
            h('p', { className: 'omni-ui-hint' }, t('credHint')),
            ...drawerBindings.map((binding, idx) =>
              h(
                ActionGroup,
                { key: `${binding.envVar}-${idx}`, align: 'between' },
                h(
                  StatusLine,
                  { tone: binding.dangling ? 'err' : 'ok' },
                  `${binding.envVar} -> ${binding.credentialRef} (${binding.dangling ? t('credMissing') : t('credConfigured')})`,
                ),
                h(
                  Button,
                  {
                    variant: 'ghost',
                    size: 'sm',
                    disabled: drawerBusy,
                    onClick: () =>
                      setDraft((prev) => ({
                        ...prev,
                        credentialBindings: prev.credentialBindings.filter((_, i) => i !== idx),
                      })),
                  },
                  t('credRemoveBtn'),
                ),
              ),
            ),
            h(
              Field,
              { label: t('credEnvVarLabel') },
              h(TextInput, {
                value: newBindEnv,
                placeholder: t('credEnvVarPlaceholder'),
                disabled: drawerBusy,
                'data-testid': 'acp-bind-env',
                onChange: (event) => setNewBindEnv(event.target.value),
              }),
            ),
            h(
              Field,
              { label: t('credRefLabel') },
              h(
                Select,
                {
                  value: newBindRefSelect,
                  disabled: drawerBusy,
                  'data-testid': 'acp-bind-ref-select',
                  onChange: (event) => {
                    setNewBindRefSelect(event.target.value);
                    setRefCheckResult(null);
                  },
                },
                ...knownRefs.map((item) =>
                  h(
                    'option',
                    { key: item.ref, value: item.ref },
                    `${item.ref} (${item.configured ? t('credConfigured') : t('credMissing')})`,
                  ),
                ),
                h('option', { key: '__custom__', value: '__custom__' }, t('credCustomOption')),
              ),
            ),
            newBindRefSelect === '__custom__'
              ? h(
                  Field,
                  { label: t('credCustomRefLabel') },
                  h(TextInput, {
                    value: newBindCustomRef,
                    placeholder: t('credCustomRefPlaceholder'),
                    disabled: drawerBusy,
                    'data-testid': 'acp-bind-custom-ref',
                    onChange: (event) => {
                      setNewBindCustomRef(event.target.value);
                      setRefCheckResult(null);
                    },
                  }),
                )
              : null,
            refCheckResult
              ? h(
                  StatusLine,
                  { tone: !refCheckResult.valid ? 'err' : refCheckResult.configured ? 'ok' : 'warn' },
                  !refCheckResult.valid
                    ? t('credInvalidRef')
                    : `${refCheckResult.ref}: ${refCheckResult.configured ? t('credConfigured') : t('credMissing')}`,
                )
              : null,
            h(
              ActionGroup,
              null,
              h(
                Button,
                {
                  variant: 'default',
                  size: 'sm',
                  disabled: drawerBusy || !resolvedSelectedRef,
                  onClick: () => {
                    void handleCheckRef();
                  },
                },
                t('credCheckBtn'),
              ),
              h(
                Button,
                {
                  variant: 'default',
                  size: 'sm',
                  disabled: drawerBusy,
                  'data-testid': 'acp-bind-add-btn',
                  onClick: () => {
                    void handleAddBinding();
                  },
                },
                t('credAddBtn'),
              ),
            ),
          ),
        ),
      ),
    ),
    h(AcpAccountDrawer, {
      key: 'acp-account-drawer',
      open: Boolean(accountAgent),
      t,
      agent: accountAgent,
      entry: accountAgent ? account.entries[accountAgent.id] : null,
      onClose: closeAccount,
      onRead: (id) => {
        void account.read(id);
      },
      onAction: (id, action, slot) => {
        void account.perform(id, action, slot);
      },
      onCancel: (id) => account.cancel(id),
    }),
    h(
      Dialog,
      {
        role: 'alertdialog',
        open: Boolean(deleteTarget),
        onClose: () => {
          if (!deleteBusy) closeDelete();
        },
        title: deleteTarget ? fillTemplate(t('deleteConfirmTitle'), { name: deleteTarget.displayName }) : '',
        description: t('deleteConfirmDesc'),
        closeLabel: t('drawerClose'),
        busy: deleteBusy,
        footerNotice: deleteDiagnostic && h(DiagnosticDisclosure, {
          title: t('diagnosticTitle'), text: deleteDiagnostic, testId: 'acp-delete-diagnostic',
        }),
        footer: h(
          ActionGroup,
          null,
          h(
            Button,
            {
              variant: 'ghost',
              disabled: deleteBusy,
              onClick: closeDelete,
            },
            t('cancelAction'),
          ),
          h(
            Button,
            {
              variant: 'danger',
              busy: deleteBusy,
              disabled: deleteBusy,
              'data-testid': 'acp-delete-confirm',
              onClick: () => {
                void handleDeleteCustom();
              },
            },
            t('deleteConfirmAction'),
          ),
        ),
      },
    ),
  );
}

export function AcpSettingsCard({ view, ...props }) {
  if (view === 'summary') return props.t('cardSummary');
  if (view === 'page') return h(AcpSettingsPage, props);
  return null;
}
