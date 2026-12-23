/**
 * 模型 Plus 的客户端交互（ADR-163 D）：settings.models.footer 的批量补齐入口。
 *
 * 只走官方 settings 的 Remote 读/写，不在 Client 复制 Host 的判定：预览只是把同一份
 * PlusCatalog 的字段摆出来，最终差异由 Host 在 apply 时按修订重建并回读确认。
 */
import * as React from 'react';
import {createClassificationWire} from './classification-wire.js';
import {ModelClassificationCard} from './classification.js';
import {en as classEn,zh as classZh,MODEL_CLASSIFICATION_LOCALE_NS as CLASSIFICATION_NS} from './classification-locale.js';
import {
  ActionGroup,
  Banner,
  Badge,
  Disclosure,
  TextInput,
  Button,
  Checkbox,
  Field,
  FormGrid,
  ListRow,
  Select,
  SettingsCard,
  StatusLine,
  injectStyles,
} from '@omnisurge/dsh-ui';
import {CLIENT_ACTION_TIMEOUT_MS} from '../remote-timeout.js';
import {createRemoteCaller} from '../shared/client-remote.js';
import {fillTemplate} from '../shared/client-copy.js';
import {MODEL_PLUS_LOCALE_NS, en, zh} from './locale.js';
import {ModelReferenceCard, ModelProviderQuota, MODEL_REFERENCE_PROVIDER_KEY} from './reference.js';
import {MODEL_REFERENCE_LOCALE_NS, en as referenceEn, zh as referenceZh} from './reference-locale.js';

export const MODEL_PLUS_SLOT_ID = 'omnisurge-model-plus';
export const MODEL_PLUS_FIELD_KEYS = ['contextWindow', 'maxTokens', 'input', 'reasoningEfforts'];
const DEFAULT_MASK = ['contextWindow', 'maxTokens'];
const h = React.createElement;

const say = (t, key, vars) => (vars === undefined ? t(key) : fillTemplate(t(key), vars));

const parseJson = text => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const INPUT_KEYS = {text: 'inputText', image: 'inputImage'};

/** Render a PlusField value for display; never throws on an unexpected value. */
export function formatModelPlusField(t, key, value) {
  const raw = value === undefined || value === null ? '' : String(value).trim();
  if (raw === '') return '';
  if (key === 'contextWindow' || key === 'maxTokens') {
    const digits = raw.replace(/,/gu, '');
    return /^\d+$/u.test(digits) ? digits.replace(/\B(?=(\d{3})+(?!\d))/gu, ',') : raw;
  }
  if (key === 'input') {
    const list = parseJson(raw);
    if (!Array.isArray(list)) return raw;
    if (list.length === 1 && list[0] === 'text') return t('inputTextOnly');
    return list.map(item => (Object.prototype.hasOwnProperty.call(INPUT_KEYS, item) ? t(INPUT_KEYS[item]) : String(item))).join(t('listJoin'));
  }
  if (key === 'reasoningEfforts') {
    const map = parseJson(raw);
    if (map === false) return t('reasoningOff');
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      return Object.keys(map).map(name => name + ' → ' + String(map[name])).join(' / ');
    }
    return raw;
  }
  return raw;
}

/** The ordered, copyable source fields of one saved model. */
function copyableFields(model) {
  const fields = Array.isArray(model?.fields) ? model.fields : [];
  const out = [];
  for (const key of MODEL_PLUS_FIELD_KEYS) {
    const hit = fields.find(field => field && field.key === key && field.copyable === true);
    if (hit) out.push(hit);
  }
  return out;
}

export function modelPlusSourceOptions(catalog) {
  const out = [];
  const providers = Array.isArray(catalog?.providers) ? catalog.providers : [];
  for (const provider of providers) {
    for (const model of Array.isArray(provider?.models) ? provider.models : []) {
      if (copyableFields(model).length === 0) continue;
      out.push({value: JSON.stringify([provider.id, model.id]), provider, model});
    }
  }
  return out;
}

function sourceOf(catalog, sourceKey) {
  let pair;
  try {
    pair = JSON.parse(sourceKey);
  } catch {
    return null;
  }
  if (!Array.isArray(pair) || pair.length !== 2) return null;
  const providers = Array.isArray(catalog?.providers) ? catalog.providers : [];
  const provider = providers.find(row => row && row.id === pair[0]);
  if (!provider) return null;
  const model = (Array.isArray(provider.models) ? provider.models : []).find(row => row && row.id === pair[1]);
  return model ? {provider, model} : null;
}

// 同一提供商的不同模型也是核心场景：允许同厂商，但目标模型不能是来源模型本身。
// 默认先把跨提供商的候选列在前面，让「另一个网关」是默认值。
function targetModelsFor(catalog, source, provider) {
  if (!provider || !Array.isArray(provider.models)) return [];
  return provider.models.filter(model => model && !(provider.id === source.provider.id && model.id === source.model.id));
}

function targetProvidersFor(catalog, source) {
  if (!source) return [];
  if (typeof source.provider.api !== 'string' || source.provider.api.length === 0) return [];
  const providers = Array.isArray(catalog?.providers) ? catalog.providers : [];
  const cross = providers.filter(provider => provider && provider.id !== source.provider.id && provider.api === source.provider.api && Array.isArray(provider.models) && provider.models.length > 0);
  const own = providers.filter(provider => provider && provider.id === source.provider.id && provider.api === source.provider.api && targetModelsFor(catalog, source, provider).length > 0);
  return [...cross, ...own];
}

export function computeModelPlusPlan(catalog, state) {
  const source = sourceOf(catalog, state.sourceKey);
  if (!source) return {rows: [], count: 0, affected: 0, fieldKeys: []};
  const mask = new Set(Array.isArray(state.mask) ? state.mask : []);
  const fields = copyableFields(source.model).filter(field => mask.has(field.key));
  const targetProvider = (Array.isArray(catalog?.providers) ? catalog.providers : []).find(provider => provider && provider.id === state.targetProviderId);
  if (!targetProvider) return {rows: [], count: 0, affected: 0, fieldKeys: fields.map(field => field.key)};
  const chosen = new Set(Array.isArray(state.targetIds) ? state.targetIds : []);
  const rows = (Array.isArray(targetProvider.models) ? targetProvider.models : [])
    .filter(model => model && chosen.has(model.id) && !(targetProvider.id === source.provider.id && model.id === source.model.id))
    .map(model => {
      const set = new Map();
      for (const field of Array.isArray(model.fields) ? model.fields : []) {
        if (field && MODEL_PLUS_FIELD_KEYS.includes(field.key)) set.set(field.key, field);
      }
      const adds = [];
      const keeps = [];
      for (const field of fields) {
        if (set.has(field.key)) keeps.push({key: field.key, value: set.get(field.key).value});
        else adds.push({key: field.key, value: field.value});
      }
      return {id: model.id, name: model.name || model.id, adds, keeps};
    });
  const count = rows.reduce((total, row) => total + row.adds.length, 0);
  const affected = rows.filter(row => row.adds.length > 0).length;
  return {rows, count, affected, fieldKeys: fields.map(field => field.key)};
}

/** Keep every choice that still exists after a reload; on a fresh load pick useful defaults. */
function reconcileSelection(prev, catalog, fresh) {
  const options = modelPlusSourceOptions(catalog);
  if (options.length === 0) return {sourceKey: '', targetProviderId: '', targetIds: [], mask: fresh ? DEFAULT_MASK.slice() : (prev.mask || DEFAULT_MASK.slice())};
  const sourceKey = options.some(option => option.value === prev.sourceKey) ? prev.sourceKey : options[0].value;
  const source = sourceOf(catalog, sourceKey);
  const providers = targetProvidersFor(catalog, source);
  const targetProviderId = providers.some(provider => provider.id === prev.targetProviderId) ? prev.targetProviderId : (providers[0]?.id ?? '');
  const targetProvider = providers.find(provider => provider.id === targetProviderId);
  const models = targetModelsFor(catalog, source, targetProvider);
  const targetIds = fresh ? models.map(model => model.id) : (Array.isArray(prev.targetIds) ? prev.targetIds : []).filter(id => models.some(model => model.id === id));
  const mask = fresh ? DEFAULT_MASK.slice() : (Array.isArray(prev.mask) && prev.mask.length > 0 ? prev.mask : DEFAULT_MASK.slice());
  return {sourceKey, targetProviderId, targetIds, mask};
}

function makeInitialState() {
  return {
    step: 'entry',
    catalog: null,
    load: 'idle',
    loadCode: null,
    sourceKey: '',
    targetProviderId: '',
    targetIds: [],
    mask: DEFAULT_MASK.slice(),
    busy: null,
    notice: null,
    outcome: null,
  };
}

function isModelPlusCatalog(value) {
  return Boolean(value) && typeof value === 'object' && Number.isSafeInteger(value.revision) && Array.isArray(value.providers) && (value.code === null || typeof value.code === 'string');
}

function isModelPlusReceipt(value) {
  return Boolean(value) && typeof value === 'object' && (value.code === null || typeof value.code === 'string')
    && Number.isSafeInteger(value.changed) && (value.token === null || typeof value.token === 'string');
}

function failureCode(issue) {
  const code = issue && typeof issue.code === 'string' && issue.code.length > 0 ? issue.code : null;
  if (code) return code;
  const text = String(issue?.message ?? issue ?? '');
  if (text.includes('SUITE_NAMESPACE_MISSING') || text.includes('cannot get property')) return 'UNAVAILABLE';
  if (text.includes('TIMEOUT')) return 'TIMEOUT';
  return 'FAILED';
}

const loadErrorText = (t, code) => code === 'INVALID_RESULT' ? t('loadInvalid') : code === 'UNAVAILABLE' ? t('loadUnavailable') : code === 'TIMEOUT' ? t('timeout') : t('loadFailed');

const isTimeoutCode = code => typeof code === 'string' && (code.includes('TIMEOUT') || code === 'SUITE_READ_TIMEOUT');

function noticeForFailure(t, code, action) {
  if (code === 'SETTINGS_CONFLICT') return action === 'undo' ? {key: 'undoConflict', tone: 'err'} : {key: 'conflict', tone: 'warn'};
  if (code === 'INVALID_SELECTION') return {key: action === 'undo' ? 'undoInvalid' : 'invalidSelection', tone: 'err'};
  if (code === 'UNAVAILABLE' || code === 'SUITE_HOST_REFUSED') return {key: action === 'undo' ? 'undoUnavailable' : 'saveUnavailable', tone: 'err'};
  if (code === 'NOT_CONFIRMED') return {key: 'notConfirmed', tone: 'warn'};
  if (isTimeoutCode(code)) return {key: 'timeout', tone: 'err'};
  if (action === 'undo') return {key: 'undoFailed', tone: 'err', vars: {code: String(code ?? 'UNKNOWN')}};
  return {key: 'applyFailed', tone: 'err', vars: {code: String(code ?? 'UNKNOWN')}};
}

function noticeNode(t, notice) {
  if (!notice) return null;
  return h(Banner, {tone: notice.tone, role: notice.tone === 'warn' ? 'status' : 'alert', 'data-testid': 'model-plus-notice'},
    say(t, notice.key, notice.vars));
}

function fieldLabel(t, key) {
  return t('field_' + key);
}

function sourceLabel(t, source) {
  return (source.provider.name || source.provider.id) + ' · ' + (source.model.name || source.model.id);
}

function ModelPlusCard({t, wire}) {
  React.useSyncExternalStore(wire.subscribe, wire.getSnapshot);
  const connected = Boolean(wire.namespace);
  const [state, setState] = React.useState(makeInitialState);
  const seqRef = React.useRef(0);

  React.useEffect(() => () => { seqRef.current += 1; }, []);

  React.useEffect(() => {
    if (!connected) {
      seqRef.current += 1;
      setState(makeInitialState());
    }
  }, [connected]);

  const plan = computeModelPlusPlan(state.catalog, state);
  const source = sourceOf(state.catalog, state.sourceKey);
  const providers = targetProvidersFor(state.catalog, source);
  const targetProvider = providers.find(provider => provider.id === state.targetProviderId) ?? null;
  const sourceFields = source ? copyableFields(source.model) : [];
  const targetModels = source ? targetModelsFor(state.catalog, source, targetProvider) : [];
  const warning = Boolean(state.mask.includes('input') || state.mask.includes('reasoningEfforts'));

  const clearAndLoad = async () => {
    if (!wire.namespace || state.load === 'loading') return;
    const seq = ++seqRef.current;
    setState(prev => ({...prev, load: 'loading', loadCode: null, notice: null}));
    try {
      const catalog = await createRemoteCaller(wire, {timeoutMs: CLIENT_ACTION_TIMEOUT_MS})('modelPlusCatalog');
      if (seq !== seqRef.current) return;
      if (!isModelPlusCatalog(catalog)) {
        setState(prev => ({...prev, load: 'error', loadCode: 'INVALID_RESULT'}));
        return;
      }
      if (catalog.code !== null) {
        setState(prev => ({...prev, load: 'error', loadCode: catalog.code, catalog}));
        return;
      }
      setState(prev => {
        const fresh = prev.step === 'entry';
        const picked = reconcileSelection(prev, catalog, fresh);
        return {...prev, ...picked, catalog, step: 'select', load: 'idle', loadCode: null, notice: null, busy: null, outcome: null};
      });
    } catch (issue) {
      if (seq !== seqRef.current) return;
      setState(prev => ({...prev, load: 'error', loadCode: failureCode(issue)}));
    }
  };

  const chooseSource = value => setState(prev => {
    if (!prev.catalog) return prev;
    const nextSource = sourceOf(prev.catalog, value);
    const nextProviders = targetProvidersFor(prev.catalog, nextSource);
    const targetProviderId = nextProviders.some(provider => provider.id === prev.targetProviderId) ? prev.targetProviderId : (nextProviders[0]?.id ?? '');
    const target = nextProviders.find(provider => provider.id === targetProviderId);
    const targetIds = targetModelsFor(prev.catalog, nextSource, target).map(model => model.id);
    return {...prev, sourceKey: value, targetProviderId, targetIds, notice: null};
  });

  const chooseTargetProvider = value => setState(prev => {
    if (!prev.catalog) return prev;
    const target = (Array.isArray(prev.catalog.providers) ? prev.catalog.providers : []).find(provider => provider.id === value);
    const ownSource = sourceOf(prev.catalog, prev.sourceKey);
    return {...prev, targetProviderId: value, targetIds: ownSource ? targetModelsFor(prev.catalog, ownSource, target).map(model => model.id) : [], notice: null};
  });

  const toggleTarget = id => setState(prev => ({
    ...prev,
    targetIds: prev.targetIds.includes(id) ? prev.targetIds.filter(item => item !== id) : [...prev.targetIds, id],
  }));

  const toggleField = key => setState(prev => ({
    ...prev,
    mask: prev.mask.includes(key) ? prev.mask.filter(item => item !== key) : [...prev.mask, key],
  }));

  const cancel = () => {
    seqRef.current += 1;
    setState(makeInitialState());
  };

  const beginApply = async () => {
    if (!state.catalog || !source || !targetProvider || plan.count === 0 || state.busy) return;
    const seq = ++seqRef.current;
    const request = {
      revision: state.catalog.revision,
      sourceProvider: source.provider.id,
      sourceModel: source.model.id,
      targetProvider: targetProvider.id,
      targets: plan.rows.map(row => row.id),
      fields: plan.fieldKeys,
    };
    setState(prev => ({...prev, busy: 'apply', notice: null}));
    try {
      const receipt = await createRemoteCaller(wire, {timeoutMs: CLIENT_ACTION_TIMEOUT_MS})('modelPlusApply', request);
      if (seq !== seqRef.current) return;
      if (!isModelPlusReceipt(receipt)) {
        setState(prev => ({...prev, busy: null, notice: {key: 'invalidResult', tone: 'err'}}));
        return;
      }
      if (receipt.code === null) {
        setState(prev => ({...prev, busy: null, step: 'done', notice: null, outcome: {token: receipt.token, changed: receipt.changed, affected: plan.affected, providerName: targetProvider.name || targetProvider.id}}));
        return;
      }
      if (receipt.code === 'SETTINGS_CONFLICT' || receipt.code === 'INVALID_SELECTION') {
        // Conflict keeps the draft: re-read the new revision, then go back to the preview step.
        try {
          const next = await createRemoteCaller(wire, {timeoutMs: CLIENT_ACTION_TIMEOUT_MS})('modelPlusCatalog');
          if (seq !== seqRef.current) return;
          if (isModelPlusCatalog(next) && next.code === null) {
            setState(prev => {
              const picked = reconcileSelection(prev, next, false);
              return {...prev, ...picked, catalog: next, step: 'select', busy: null,
                notice: receipt.code === 'SETTINGS_CONFLICT' ? {key: 'conflict', tone: 'warn'} : {key: 'invalidSelection', tone: 'err'}};
            });
          } else {
            setState(prev => ({...prev, busy: null, notice: receipt.code === 'SETTINGS_CONFLICT' ? {key: 'conflictRetry', tone: 'warn'} : noticeForFailure(t, receipt.code, 'apply')}));
          }
        } catch {
          if (seq !== seqRef.current) return;
          setState(prev => ({...prev, busy: null, notice: receipt.code === 'SETTINGS_CONFLICT' ? {key: 'conflictRetry', tone: 'warn'} : noticeForFailure(t, receipt.code, 'apply')}));
        }
        return;
      }
      setState(prev => ({...prev, busy: null, notice: noticeForFailure(t, receipt.code, 'apply')}));
    } catch (issue) {
      if (seq !== seqRef.current) return;
      setState(prev => ({...prev, busy: null, notice: noticeForFailure(t, failureCode(issue), 'apply')}));
    }
  };

  const beginUndo = async () => {
    const token = state.outcome?.token;
    if (!token || state.busy) return;
    const seq = ++seqRef.current;
    setState(prev => ({...prev, busy: 'undo', notice: null}));
    try {
      const receipt = await createRemoteCaller(wire, {timeoutMs: CLIENT_ACTION_TIMEOUT_MS})('modelPlusUndo', token);
      if (seq !== seqRef.current) return;
      if (!isModelPlusReceipt(receipt)) {
        setState(prev => ({...prev, busy: null, notice: {key: 'invalidResult', tone: 'err'}}));
        return;
      }
      if (receipt.code === null) {
        setState(prev => ({...prev, busy: null, step: 'undone', notice: null, outcome: {...prev.outcome, undoneChanged: receipt.changed}}));
        return;
      }
      setState(prev => ({...prev, busy: null, notice: noticeForFailure(t, receipt.code, 'undo')}));
    } catch (issue) {
      if (seq !== seqRef.current) return;
      setState(prev => ({...prev, busy: null, notice: noticeForFailure(t, failureCode(issue), 'undo')}));
    }
  };

  let title = t('cardTitle');
  let description = t('cardDescription');
  if (state.step === 'select') { title = t('selectTitle'); description = t('selectDescription'); }
  if (state.step === 'confirm') {
    title = t('confirmTitle');
    description = source && targetProvider ? fillTemplate(t('confirmDescription'), {provider: source.provider.name || source.provider.id, model: source.model.name || source.model.id, target: targetProvider.name || targetProvider.id}) : '';
  }
  if (state.step === 'done') { title = t('appliedTitle'); description = t('appliedDescription'); }
  if (state.step === 'undone') { title = t('undoneTitle'); description = ''; }

  const headerActions = state.step === 'entry' && connected
    ? h(Button, {onClick: () => void clearAndLoad(), disabled: state.load === 'loading', busy: state.load === 'loading', 'data-testid': 'model-plus-start'}, t('start'))
    : undefined;

  let footer;
  if (state.step === 'select') {
    footer = h(ActionGroup, null,
      h(Button, {variant: 'ghost', disabled: Boolean(state.busy), onClick: cancel, 'data-testid': 'model-plus-cancel'}, t('cancel')),
      h(Button, {variant: 'primary', disabled: plan.count === 0 || Boolean(state.busy), onClick: () => setState(prev => ({...prev, step: 'confirm', notice: null})), 'data-testid': 'model-plus-preview'}, t('preview')));
  } else if (state.step === 'confirm') {
    footer = h(ActionGroup, null,
      h(Button, {variant: 'ghost', disabled: Boolean(state.busy), onClick: cancel, 'data-testid': 'model-plus-cancel'}, t('cancel')),
      h(Button, {variant: 'ghost', disabled: Boolean(state.busy), onClick: () => setState(prev => ({...prev, step: 'select', notice: null})), 'data-testid': 'model-plus-back'}, t('back')),
      h(Button, {variant: 'primary', disabled: plan.count === 0 || Boolean(state.busy), busy: state.busy === 'apply', onClick: () => void beginApply(), 'data-testid': 'model-plus-apply'}, say(t, 'applyCount', {count: plan.count})));
  } else if (state.step === 'done') {
    footer = h(ActionGroup, null,
      state.outcome?.token ? h(Button, {variant: 'ghost', disabled: Boolean(state.busy), busy: state.busy === 'undo', onClick: () => void beginUndo(), 'data-testid': 'model-plus-undo'}, t('undo')) : null,
      h(Button, {variant: 'primary', disabled: Boolean(state.busy), onClick: cancel, 'data-testid': 'model-plus-done'}, t('done')));
  } else if (state.step === 'undone') {
    footer = h(ActionGroup, null, h(Button, {variant: 'primary', onClick: cancel, 'data-testid': 'model-plus-done'}, t('done')));
  }

  const notice = noticeNode(t, state.notice);

  let body = null;
  if (state.step === 'entry') {
    body = h(React.Fragment, null,
      !connected ? h(Banner, {tone: 'warn', role: 'note', 'data-testid': 'model-plus-unavailable'}, t('unavailable')) : null,
      state.load === 'loading' ? h(StatusLine, {tone: 'loading', 'data-testid': 'model-plus-loading'}, t('loading')) : null,
      state.load === 'error' ? h(Banner, {tone: 'err', role: 'alert', 'data-testid': 'model-plus-load-error'},
        h('p', null, loadErrorText(t, state.loadCode)),
        h(ActionGroup, {align: 'start'}, h(Button, {onClick: () => void clearAndLoad(), 'data-testid': 'model-plus-retry'}, t('retry')))) : null,
      notice);
  } else if (state.step === 'select') {
    const sourceOptions = modelPlusSourceOptions(state.catalog);
    body = h('div', {className: 'omni-ui-stack', 'data-testid': 'model-plus-select'},
      sourceOptions.length === 0 ? h(Banner, {tone: 'warn', role: 'note'}, t('catalogEmpty')) : null,
      h(FormGrid, null,
        h(Field, {label: t('sourceModel')},
          h(Select, {'data-testid': 'model-plus-source', value: state.sourceKey, onChange: event => chooseSource(event.target.value)},
            sourceOptions.map(option => h('option', {key: option.value, value: option.value}, sourceLabel(t, option))))),
        h(Field, {label: t('targetProvider'), hint: t('targetProviderHint')},
          h(Select, {'data-testid': 'model-plus-target-provider', value: state.targetProviderId, onChange: event => chooseTargetProvider(event.target.value)},
            providers.map(provider => h('option', {key: provider.id, value: provider.id}, provider.name || provider.id))))),
      h(Field, {label: t('targetModels')},
        targetModels.length === 0
          ? h('p', {className: 'omni-ui-hint'}, t('noTargets'))
          : h(FormGrid, null, targetModels.map((model, index) => h(Checkbox, {key: model.id, label: model.name || model.id, checked: state.targetIds.includes(model.id), onChange: () => toggleTarget(model.id), 'data-testid': 'model-plus-target-' + index})))),
      h(Field, {label: t('copyFields')},
        h(FormGrid, null, sourceFields.map(field => h(Checkbox, {key: field.key, label: fieldLabel(t, field.key), description: formatModelPlusField(t, field.key, field.value), checked: state.mask.includes(field.key), onChange: () => toggleField(field.key), 'data-testid': 'model-plus-field-' + field.key})))),
      warning ? h(Banner, {tone: 'warn', role: 'note'}, t('copyWarning')) : null,
      h(StatusLine, {tone: 'neutral', 'data-testid': 'model-plus-selection-status'}, plan.count > 0 ? fillTemplate(t('selectionSummary'), {affected: plan.affected, count: plan.count}) : t('selectionEmpty')),
      notice);
  } else if (state.step === 'confirm') {
    body = h('div', {className: 'omni-ui-stack', 'data-testid': 'model-plus-confirm'},
      h(StatusLine, {tone: 'neutral', 'data-testid': 'model-plus-confirm-summary'}, fillTemplate(t('confirmSummary'), {affected: plan.affected, count: plan.count})),
      h('ul', {className: 'omni-ui-list'}, plan.rows.map(row => h(ListRow, {
        key: row.id,
        title: row.name,
        meta: row.keeps.length > 0
          ? fillTemplate(t('keepMeta'), {fields: row.keeps.map(item => fillTemplate(t('keepItem'), {field: fieldLabel(t, item.key), value: formatModelPlusField(t, item.key, item.value)})).join(t('listJoin'))})
          : undefined,
      }, row.adds.length > 0
        ? row.adds.map(item => h('p', {key: item.key, className: 'omni-ui-hint'}, fillTemplate(t('addItem'), {field: fieldLabel(t, item.key), value: formatModelPlusField(t, item.key, item.value)})))
        : h('p', {className: 'omni-ui-hint'}, t('skipped'))))),
      state.busy === 'apply' ? h(StatusLine, {tone: 'loading'}, t('applying')) : null,
      notice);
  } else if (state.step === 'done') {
    body = h('div', {className: 'omni-ui-stack', 'data-testid': 'model-plus-done'},
      h(StatusLine, {tone: 'ok', 'data-testid': 'model-plus-applied-status'},
        fillTemplate(t('appliedStatus'), {provider: state.outcome?.providerName ?? '', affected: state.outcome?.affected ?? 0, count: state.outcome?.changed ?? 0})),
      state.busy === 'undo' ? h(StatusLine, {tone: 'loading'}, t('undoing')) : null,
      notice);
  } else if (state.step === 'undone') {
    body = h('div', {className: 'omni-ui-stack', 'data-testid': 'model-plus-undone'},
      h(StatusLine, {tone: 'ok', 'data-testid': 'model-plus-undone-status'}, fillTemplate(t('undoneStatus'), {count: state.outcome?.undoneChanged ?? 0})),
      notice);
  }

  return h('div', {className: 'omni-ui omni-ui-tokens', 'data-testid': 'model-plus-card'},
    h(SettingsCard, {title: title, description, headerActions, footer}, body));
}

function createModelPlusWire() {
  let namespace = null;
  let version = 0;
  let quotaVersion = 0;
  const listeners = new Set();
  const quotaListeners = new Set();
  return {
    get namespace() { return namespace; },
    providerSlot: false,
    setProviderSlot(present) {
      this.providerSlot = present;
      version += 1;
      for (const listener of [...listeners]) listener();
    },
    getSnapshot: () => version,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getQuotaVersion: () => quotaVersion,
    subscribeQuota(listener) { quotaListeners.add(listener); return () => quotaListeners.delete(listener); },
    notifyQuota() {
      quotaVersion += 1;
      for (const listener of [...quotaListeners]) listener();
    },
    setNamespace(next) {
      if (namespace === next) return;
      namespace = next;
      version += 1;
      for (const listener of [...listeners]) listener();
    },
  };
}

// Share one local catalog across all mounted provider cards. Only a button can contact upstream.
function createFillCatalog(wire) {
  let state = null;
  let generation = 0;
  const listeners = new Set();
  function publish(value) {state = value; for (const notify of listeners) notify();}
  async function reload() {
    const current = ++generation;
    if (!listeners.size || typeof wire.namespace?.modelFillCatalog !== 'function') {publish(null);return;}
    try {
      const list = await createRemoteCaller(wire)('modelFillCatalog');
      if (current === generation) publish(list?.code === null && Array.isArray(list.providers) ? list : null);
    } catch {if (current === generation) publish(null);}
  }
  function subscribe(fn) {
    listeners.add(fn);
    if (listeners.size===1) void reload();
    return () => {
      listeners.delete(fn);
      if (!listeners.size) {generation++;state=null;}
    };
  }
  return {reload, subscribe, getSnapshot: () => state};
}

const FILL_ERRORS = {NOT_APPLICABLE:'notApplicable', NO_FIELDS:'noFields', NO_EXACT_MODEL:'noExact', NO_ENDPOINT:'noEndpoint', UNSUPPORTED:'noEndpoint',
  NO_CREDENTIAL:'noCredential', DENIED:'fillDenied', SETTINGS_CONFLICT:'staleFill', INVALID_SELECTION:'staleFill', INHERITED:'inherited', NOT_CONFIRMED:'unconfirmedFill'};
function missingFields(model) {
  if (model.specialty) return [];
  return MODEL_PLUS_FIELD_KEYS.filter(key => !model.fields.some(f => f.key === key));
}
function FillRows({t, translate, wire, catalog, provider, revision, showProvider}) {
  const [all,showAll] = React.useState(false);
  const [query,search] = React.useState('');
  const [result,setResult] = React.useState(null);
  const active = React.useRef(false);
  const models = provider.models;
  const pending = new Set(models.filter(m => missingFields(m).length));
  const multi = models.length > 1;
  const canSearch = models.length > 8;
  async function actOn(model, token) {
    if (active.current) return;
    active.current = true;
    const connection = wire.namespace;
    const id = model.id;
    const undoFailure = code => {
      const transient = !['SETTINGS_CONFLICT','INVALID_SELECTION','NOT_CONFIRMED'].includes(code);
      const notice = noticeForFailure(t, transient ? 'UNAVAILABLE' : code, 'undo');
      setResult({id,undoError:notice.key,token:transient ? token : null});
    };
    setResult({id,busy:true,undoing:!!token});
    try {
      const call = createRemoteCaller(wire,{timeoutMs: CLIENT_ACTION_TIMEOUT_MS});
      const receipt = token ? await call('modelPlusUndo',token) : await call('modelFill',provider.id,id,revision);
      if (connection !== wire.namespace) return;
      if (token && receipt?.code !== null) undoFailure(receipt?.code);
      else if (receipt?.code !== null) setResult({id,error:FILL_ERRORS[receipt?.code] || 'fillFailed'});
      else if (token) setResult({id,undone:true});
      else if (receipt.token && receipt.fields?.length) setResult({id,token:receipt.token,fields:receipt.fields});
      else setResult({id,error:'unconfirmedFill'});
    } catch {if (connection === wire.namespace) token ? undoFailure('UNAVAILABLE') : setResult({id,error:'fillFailed'});}
    finally {active.current = false; if (connection === wire.namespace) void catalog.reload();}
  }
  function render(model,index) {
    const missing = missingFields(model);
    const own = result?.id === model.id && !(model.specialty && result.error) ? result : null;
    const detail = own?.fields?.map(f => {
      const label = f.key==='reasoningEfforts' && f.value!=='false'
        ? t('efforts')+' '+Object.keys(parseJson(f.value) || {}).join(t('listJoin'))
        : fieldLabel(t,f.key)+' '+formatModelPlusField(t,f.key,f.value);
      const source = f.source==='dsh' ? t('directoryModels') : f.source==='openrouter' ? 'OpenRouter' : f.source==='models.dev' ? 'models.dev' : '';
      return source ? label+' ('+source+')' : label;
    }).join(' · ');
    const notes = missing.map(key=>key==='reasoningEfforts'?t('efforts'):fieldLabel(t,key)).join(t('listJoin'));
    const desc = own?.undoError ? t(own.undoError) : own?.busy ? t(own.undoing?'undoing':'readingModel') : own?.error ? t(own.error) : own?.undone ? t('fillUndone') : detail ? say(t,'filled',{detail}) : missing.length ? provider.inherited ? t('fromDirectory') : say(t,'missing',{fields:notes}) : undefined;
    const action = own?.token || missing.length ? h(Button,{size:'sm',variant:own?.token?'link':'default',busy:!!own?.busy,disabled:!!result?.busy,
      'data-testid':own?.token?'model-fill-undo':'model-fill-'+index,onClick:()=>void actOn(model,own?.token)},own?.token?t('revert'):own?.error?t('retry'):t('fill')) : null;
    return h(ListRow,{key:model.id,title:(showProvider&&!multi?(provider.name||provider.id)+' · ':'')+(model.name||model.id),description:desc,actions:action,
      meta:models.some(other=>other!==model&&other.name===model.name)?model.id:undefined,
      badge:model.specialty ? h(Badge,{tone:'muted'},translate('task_'+model.specialty))
        : own?.error ? h(Badge,{tone:'warn'},t('notFilled')) : !missing.length&&!own ? h(Badge,{tone:'muted'},t('complete')) : undefined,
      'data-testid':'model-fill-row-'+index});
  }
  const visible = all || query ? models : models.filter(m => m.specialty || pending.has(m) || m.id===result?.id);
  const matches = visible.filter(m=>(m.id+' '+m.name).toLowerCase().includes(query.toLowerCase().trim()));
  const body = h(React.Fragment,null,
    canSearch ? h(TextInput,{type:'search','aria-label':t('findModel'),placeholder:t('findModel'),value:query,onChange:e=>search(e.target.value)}) : null,
    h('ul',{className:'omni-ui-list omni-ui-list--flush'},matches.map(render)),
    query && !matches.length ? h(StatusLine,null,t('noResults')) : null,
    !query && (all || visible.length < models.length) ? h(ActionGroup,{align:'start'},h(Button,{size:'sm',variant:'link',onClick:()=>showAll(!all)},all?t('collapseOthers'):say(t,'moreModels',{count:models.length-visible.length}))) : null);
  if (!multi) return body;
  const meta = provider.inherited ? t('directoryModels')
    : pending.size ? say(t,'pendingModels',{count:pending.size})
    : models.every(m=>m.specialty) ? translate('task_specialized')
    : models.some(m=>m.specialty) ? t('noPending') : t('complete');
  return h(Disclosure,{title:showProvider?(provider.name||provider.id):t('modelSettings'),meta,'data-testid':'model-fill-group'},body);
}
function ProviderExtras({provider,configured,wire,t,fillT,translate,catalog}) {
  const version = React.useSyncExternalStore(wire.subscribe,wire.getSnapshot);
  const saved = React.useSyncExternalStore(catalog.subscribe,catalog.getSnapshot);
  if (!configured || !provider?.provider || !wire.namespace) return null;
  const item = saved?.providers.find(row => row.id===provider.provider);
  return h('div',{className:'omni-ui omni-ui-tokens'},
    item?.models.length ? h(FillRows,{key:version+'-'+item.id,provider:item,revision:saved.revision,catalog,wire,translate,t:fillT}) : null,
    h(ModelProviderQuota,{key:provider.provider,t,wire,provider,configured}));
}

// If another plugin owns the keyed card, reuse the same per-model actions at the footer.
function FooterModels({wire,t,translate,catalog}) {
  const saved = React.useSyncExternalStore(catalog.subscribe,catalog.getSnapshot);
  return saved?.providers.filter(p=>p.models.length).map(provider=>h(FillRows,{
    key:provider.id,provider,revision:saved.revision,wire,t,translate,catalog,showProvider:true,
  })) ?? null;
}

function ModelPlusPanel({t,wire,catalog,store,translate,referenceT}) {
  React.useSyncExternalStore(wire.subscribe,wire.getSnapshot);
  // Older hosts do not have the per-model endpoints. Keep their original flow until reconnect.
  const inline = typeof wire.namespace?.modelFillCatalog === 'function';
  return h('div',{className:'omni-ui omni-ui-stack'},
    inline ? (wire.providerSlot ? null : h(FooterModels,{key:wire.getSnapshot(),wire,t,translate,catalog})) : h(ModelPlusCard,{t,wire}),
    h(ModelClassificationCard,{store,t:translate}),
    h(ModelReferenceCard,{t:referenceT,wire,translate}));
}


export function applyModelPlus(ctx) {
  const wire = createModelPlusWire();
  const catalog = createFillCatalog(wire);
  const classes=createClassificationWire(catalog.reload);
  ctx.provide('omnisurgeModelFilter',classes.filter);
  ctx.effect(()=>ctx.locale.register(CLASSIFICATION_NS,{en:classEn,zh:classZh}),'omnisurge model classification: locale');
  ctx.effect(() => ctx.locale.register(MODEL_PLUS_LOCALE_NS, {en, zh}), 'omnisurge model plus: locale');
  ctx.effect(() => ctx.locale.register(MODEL_REFERENCE_LOCALE_NS, {en: referenceEn, zh: referenceZh}), 'omnisurge model reference: locale');
  ctx.effect(() => { injectStyles(); }, 'omnisurge model plus: token sheet');
  ctx.effect(() => {
    const scoped = ctx.inject(['remote', 'remote.omnisurgeModelPlus'], inner => {
      wire.setNamespace(inner.remote.omnisurgeModelPlus ?? null);
      void catalog.reload();
      const detach=classes.attach(wire.namespace);
      return () => {detach?.();wire.setNamespace(null);void catalog.reload();};
    });
    return () => { wire.setNamespace(null); void scoped?.dispose?.(); };
  }, 'omnisurge model plus: hold the Remote namespace');
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer',
    id: MODEL_PLUS_SLOT_ID,
    order: 20,
    label: () => ctx.locale.bind(MODEL_PLUS_LOCALE_NS)('cardTitle'),
    locale: MODEL_PLUS_LOCALE_NS,
    inject: () => ({t: ctx.locale.bind(MODEL_PLUS_LOCALE_NS), wire,catalog,store:classes.store,translate:ctx.locale.bind(CLASSIFICATION_NS),referenceT:ctx.locale.bind(MODEL_REFERENCE_LOCALE_NS)}),
  }, ModelPlusPanel));
  // llm-pi-ai 的提供商卡扩展：有槽才注入；已有同键贡献时保留对方，不抢。占用的判定读官方 slot 仓库的 entries。
  ctx.slots.inject('settings.models.provider-card', () => {
    const entries = typeof ctx.slots.entries === 'function' ? ctx.slots.entries('settings.models.provider-card') : null;
    const taken = Array.isArray(entries) && entries.some(entry => entry && entry.options && entry.options.key === MODEL_REFERENCE_PROVIDER_KEY);
    if (taken) return undefined;
    const unregister = ctx.slots.register({
      name: 'settings.models.provider-card',
      key: MODEL_REFERENCE_PROVIDER_KEY,
      locale: MODEL_REFERENCE_LOCALE_NS,
      inject: () => ({t: ctx.locale.bind(MODEL_REFERENCE_LOCALE_NS), fillT:ctx.locale.bind(MODEL_PLUS_LOCALE_NS),translate:ctx.locale.bind(CLASSIFICATION_NS),wire,catalog}),
    }, ProviderExtras);
    wire.setProviderSlot(true);
    return () => {wire.setProviderSlot(false); unregister?.();};
  });
  return wire;
}
