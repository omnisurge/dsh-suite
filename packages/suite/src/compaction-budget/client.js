import * as React from 'react';
import { ActionGroup, Banner, Button, ConfigPage, Disclosure, Field, NumberInput, Select, StatusLine, Switch, injectStyles, latestRefresh, registerSettingsPluginCard, showToast, watchCatalog } from '@omnisurge/dsh-ui';
import { withTimeout } from '../remote-timeout.js';
import { assertRemoteEnvelope } from '../shared/client-remote.js';
import { registerCapabilityOnContext } from '../suite/capability-overview.js';

const NS = 'omnisurge-compaction-budget';
const CORE_FIELDS = ['checkpointTokens', 'safetyTokens', 'timeoutMs'];
const ALL_FIELDS = ['checkpointTokens', 'safetyTokens', 'timeoutMs', 'idleTimeoutMs', 'adaptiveBudget', 'fallbackProvider', 'fallbackModel', 'compactionReasoningEffort'];
const FIELD_KINDS = {
  checkpointTokens: 'int',
  safetyTokens: 'int',
  timeoutMs: 'seconds',
  idleTimeoutMs: 'int',
  adaptiveBudget: 'bool',
  fallbackProvider: 'string',
  fallbackModel: 'string',
  compactionReasoningEffort: 'select',
};
const SELECT_OPTIONS = {
  compactionReasoningEffort: ['inherit', 'low', 'off'],
};
const FALLBACK_DEFAULTS = {
  checkpointTokens: 2048,
  safetyTokens: 1024,
  timeoutMs: 180000,
  idleTimeoutMs: 60000,
  adaptiveBudget: true,
  fallbackProvider: '',
  fallbackModel: '',
  compactionReasoningEffort: 'inherit',
};
export const BUDGET_CARD_INJECT = ['slots', 'locale', 'configForms', 'settingsSchema'];
const h = React.createElement;
const fillTemplate = (template, values) => String(template).replace(/\{(\w+)\}/g, (_, key) => (values[key] ?? ''));
const formatWindowLabel = contextWindow => {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return '≤128K';
  if (contextWindow >= 1024 && contextWindow % 1024 === 0) return Math.round(contextWindow / 1024) + 'K';
  return Math.round(contextWindow / 1000) + 'K';
};
const en = {
  title: 'Summary compaction', summary: 'Defaults are usually sufficient. Use the switch on the official Plugins page to enable or disable.',
  description: 'Adjust summary parameters only; the model and output allowance are unchanged.',
  statusDefault: 'Using default summary strategy',
  statusCustom: 'Custom summary parameters applied',
  disabled: 'Disabled in advanced configuration. Saving parameters will not enable it.', advanced: 'Advanced settings (optional)',
  checkpointTokens: 'Summary size limit (estimated tokens)', checkpointTokensHint: 'Includes summary framing; not the model output allowance. Default: 2048.',
  safetyTokens: 'Capacity margin (estimated tokens)', safetyTokensHint: 'Extra input capacity reserved for a summary request. Default: 1024.',
  timeoutMs: 'Generation timeout (seconds)', timeoutMsHint: 'Total timeout including first token or long local prefill (up to 600 seconds / 600000 milliseconds). Default: 180 seconds (180000 milliseconds).',
  idleTimeoutMs: 'Stream idle timeout (milliseconds)', idleTimeoutMsHint: 'Start timing after the first streamed content arrives; cancel if no new chunk arrives within this interval (stalls before the first byte fall back to the generation timeout). Range: 0–600000 milliseconds (0 disables). Default: 60000.',
  adaptiveBudget: 'Adaptive context budget', adaptiveBudgetHint: 'Automatically scale summary limit and capacity margin by the active model context window.',
  fallbackEnabled: 'Use fallback large-window model', fallbackEnabledHint: 'Switch to a larger-window model when compaction reaches context limits. Switch off to keep disabled.',
  fallbackProvider: 'Fallback provider', fallbackProviderHint: 'Choose a configured provider; changing it updates the available models below.',
  fallbackModel: 'Fallback model', fallbackModelHint: 'Choose a model with a larger context window for fallback summaries.',
  fallbackSelectProviderPlaceholder: 'Select provider...', fallbackSelectModelPlaceholder: 'Select model...',
  fallbackOptionMissing: '{id} (deleted or unavailable)',
  fallbackModelWithWindow: '{name} ({window})',
  fallbackProviderMissingBanner: 'Saved fallback provider "{id}" was deleted or is unavailable. Choose another available model or switch off fallback.',
  fallbackModelMissingBanner: 'Saved fallback model "{id}" was deleted or is unavailable. Choose another available model or switch off fallback.',
  fallbackCatalogError: 'Model catalog is temporarily unavailable; saved values were preserved. Retry reading or switch off fallback.',
  fallbackCatalogRetry: 'Retry',
  fallbackCatalogEmpty: 'No configured providers with available models were found. Add a model first or switch off fallback.',
  fallbackSelectionIncomplete: 'Select both a fallback provider and model, or switch off fallback before saving.',
  compactionReasoningEffort: 'Summary reasoning effort', compactionReasoningEffortHint: 'Controls reasoning effort for summary requests when supported by the target model. Inherit keeps the conversation choice on the same model to preserve cache.',
  compactionReasoningEffort_inherit: 'Inherit conversation (recommended)',
  compactionReasoningEffort_low: 'Low',
  compactionReasoningEffort_off: 'Off',
  smallWindowText: 'Detected a smaller active model context window ({window}); default thresholds may trigger compaction too late.',
  smallWindowLegacyText: 'Detected a smaller active model context window ({window}) using the legacy 4096 summary output limit; upgrade to the 6144 small-window preset to prevent summary truncation.',
  smallWindowApply: 'Apply small-window preset',
  smallWindowApplied: 'Small-window compaction thresholds applied.',
  smallWindowFailed: 'Could not apply small-window preset. Check settings and try again.',
  resetDefaults: 'Reset to defaults',
  footerSaved: 'Using saved parameters',
  footerDirty: 'Unsaved changes',
  footerBlocked: 'Unsaved changes; reload before saving',
  cancel: 'Cancel', save: 'Save', saved: 'Parameters saved.',
  checkpointTokensInvalid: 'Not saved: the summary size limit must be an integer from 160 to 32768. Correct it and try again.',
  safetyTokensInvalid: 'Not saved: the capacity margin must be an integer from 0 to 65536. Correct it and try again.',
  timeoutMsInvalid: 'Not saved: generation timeout must be within the allowed second range, in whole milliseconds. Correct it and try again.',
  idleTimeoutMsInvalid: 'Not saved: stream idle timeout must be an integer from 0 to 600000 milliseconds. Correct it and try again.',
  adaptiveBudgetInvalid: 'Not saved: adaptive context budget must be on or off.',
  fallbackProviderInvalid: 'Not saved: fallback provider format is invalid. Correct it or leave blank.',
  fallbackModelInvalid: 'Not saved: fallback model format is invalid. Correct it or leave blank.',
  compactionReasoningEffortInvalid: 'Not saved: summary reasoning effort must be inherit, low, or off.',
  stale: 'Settings changed elsewhere; this edit was not saved. Reload before editing again.', reload: 'Reload',
  unavailable: 'Summary settings could not be read. Reopen plugin settings and try again.',
  refused: 'Parameters were not saved. Reopen plugin settings and try again.',
  unknown: 'The save result could not be confirmed. Reload and check the values.',
};
const zh = {
  title: '摘要压缩', summary: '一般保持默认即可；启停请用官方插件页开关。',
  description: '仅调整摘要参数，不修改模型或输出额度。',
  statusDefault: '当前使用默认摘要策略',
  statusCustom: '已应用自定义摘要参数',
  disabled: '已在高级配置中关闭；保存参数不会开启。', advanced: '高级设置（可选）',
  checkpointTokens: '摘要长度上限（估算 token）', checkpointTokensHint: '包含摘要外层说明；不是模型输出额度。默认 2048。',
  safetyTokens: '容量余量（估算 token）', safetyTokensHint: '为摘要请求额外预留输入空间。默认 1024。',
  timeoutMs: '生成超时（秒）', timeoutMsHint: '含首字响应或本地长预填充的总超时（最高 600 秒 / 600000 毫秒）；默认 180 秒（180000 毫秒）。',
  idleTimeoutMs: '流式空闲超时（毫秒）', idleTimeoutMsHint: '首个流式内容到达后开始计时，若在此间隔内无新内容则中止（首字节前卡死退回总生成超时兜底）。范围 0–600000 毫秒（0 表示不启用），默认 60000。',
  adaptiveBudget: '自适应上下文预算', adaptiveBudgetHint: '按模型上下文窗口自动缩放摘要长度与安全余量。',
  fallbackEnabled: '启用兜底大窗口模型', fallbackEnabledHint: '主压缩接近上下文上限时可选改用更大窗口模型；关闭则不启用。',
  fallbackProvider: '兜底模型供应商', fallbackProviderHint: '从已配置的供应商中选择；切换后会联动更新下方可选模型。',
  fallbackModel: '兜底模型名称', fallbackModelHint: '选择具有足够大上下文窗口的模型用于兜底摘要。',
  fallbackSelectProviderPlaceholder: '请选择供应商...', fallbackSelectModelPlaceholder: '请选择模型...',
  fallbackOptionMissing: '{id}（已删除或不可用）',
  fallbackModelWithWindow: '{name}（{window}）',
  fallbackProviderMissingBanner: '已保存的兜底供应商「{id}」已删除或不可用，无法继续使用。请改选其他可用模型，或关闭兜底开关。',
  fallbackModelMissingBanner: '已保存的兜底模型「{id}」已删除或不可用，无法继续使用。请改选其他可用模型，或关闭兜底开关。',
  fallbackCatalogError: '暂时无法读取模型目录，已保留当前配置。可重试读取或关闭兜底开关。',
  fallbackCatalogRetry: '重试读取',
  fallbackCatalogEmpty: '暂未检测到可用模型，请先配置模型或关闭兜底开关。',
  fallbackSelectionIncomplete: '请完整选择兜底供应商与模型，或关闭兜底开关后再保存。',
  compactionReasoningEffort: '摘要推理强度', compactionReasoningEffortHint: '仅当目标模型支持时生效。继承当前会话在同模型下保留对话推理强度，有助于命中前缀缓存。',
  compactionReasoningEffort_inherit: '继承会话设置（推荐）',
  compactionReasoningEffort_low: '低（Low）',
  compactionReasoningEffort_off: '关闭（Off）',
  smallWindowText: '检测到当前模型上下文窗口较小（{window}），默认阈值可能过晚触发压缩。',
  smallWindowLegacyText: '检测到当前模型上下文窗口较小（{window}），仍在沿用旧版 4096 摘要输出上限，可能导致摘要被截断；建议升级至 6144 小窗口推荐预设。',
  smallWindowApply: '应用小窗口推荐阈值',
  smallWindowApplied: '已应用小窗口推荐压缩阈值。',
  smallWindowFailed: '应用小窗口推荐阈值失败，请检查设置后重试。',
  resetDefaults: '恢复默认数值',
  footerSaved: '当前为已保存参数',
  footerDirty: '有未保存修改',
  footerBlocked: '有未保存的更改，请先重新载入',
  cancel: '取消', save: '保存', saved: '参数已保存。',
  checkpointTokensInvalid: '未保存：摘要长度上限须为 160–32768 的整数。请修改后重试。',
  safetyTokensInvalid: '未保存：容量余量须为 0–65536 的整数。请修改后重试。',
  timeoutMsInvalid: '未保存：生成超时须在允许的秒数范围内，且精确到毫秒。请修改后重试。',
  idleTimeoutMsInvalid: '未保存：流式空闲超时须为 0–600000 的整数毫秒。请修改后重试。',
  adaptiveBudgetInvalid: '未保存：自适应上下文预算开关值无效。',
  fallbackProviderInvalid: '未保存：兜底供应商格式无效，请修改或留空。',
  fallbackModelInvalid: '未保存：兜底模型名称格式无效，请修改或留空。',
  compactionReasoningEffortInvalid: '未保存：摘要推理强度须为继承、低或关闭。请修改后重试。',
  stale: '设置已在别处修改，本次未保存。请重新载入后再修改。', reload: '重新载入',
  unavailable: '暂时读不到摘要设置。请重新打开插件设置后重试。', refused: '参数未保存。请重新打开插件设置后重试。',
  unknown: '暂时无法确认是否保存。请重新载入后检查数值。',
};

// Unit conversion only, not a second policy parser. Business ranges/defaults come from the Host schema.
export function decimalUnits(text, places) {
  if (typeof text !== 'string' || !/^\d+(?:\.\d+)?$/.test(text)) return undefined;
  const [whole, fraction = ''] = text.split('.');
  if (/[^0]/.test(fraction.slice(places))) return undefined;
  const value = BigInt(whole) * (10n ** BigInt(places)) + BigInt((fraction.slice(0, places).padEnd(places, '0')) || '0');
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
}
export function millisecondsToSeconds(value) {
  if (!Number.isSafeInteger(value) || value < 0) return undefined;
  const digits = String(value).padStart(4, '0');
  const whole = digits.slice(0, -3), fraction = digits.slice(-3).replace(/0+$/, '');
  return whole + (fraction ? '.' + fraction : '');
}
const draftValueFor = (field, raw) => {
  const kind = FIELD_KINDS[field];
  if (kind === 'seconds') return millisecondsToSeconds(raw);
  if (kind === 'bool') return raw === true;
  if (kind === 'string' || kind === 'select') return typeof raw === 'string' ? raw : '';
  return String(raw);
};
const draftOf = (activeFields, value) => Object.fromEntries(activeFields.map(field => [field, draftValueFor(field, value?.[field])]));
const sameDraft = (activeFields, a, b) => activeFields.every(field => a?.[field] === b?.[field]);
const parseFieldDraft = (field, draftValue) => {
  const kind = FIELD_KINDS[field];
  if (kind === 'seconds') return decimalUnits(draftValue, 3);
  if (kind === 'int') return decimalUnits(draftValue, 0);
  if (kind === 'bool') return typeof draftValue === 'boolean' ? draftValue : undefined;
  if (kind === 'string') return typeof draftValue === 'string' ? draftValue.trim() : undefined;
  if (kind === 'select') return typeof draftValue === 'string' && (SELECT_OPTIONS[field] ?? []).includes(draftValue) ? draftValue : undefined;
  return undefined;
};
const selectOptionsForNode = (field, node, schema) => {
  const inner = node?.type === 'transform' ? node.inner : node;
  const unionConsts = inner?.type === 'union' && Array.isArray(inner.list)
    ? inner.list.filter(item => item?.type === 'const' && typeof item.value === 'string').map(item => item.value)
    : null;
  const candidates = unionConsts && unionConsts.length > 0 ? unionConsts : (SELECT_OPTIONS[field] ?? []);
  return candidates.filter(opt => schema.validate(node, opt) === undefined);
};

/** G1-testable domain editor; official ConfigForms remains the sole write queue and accepted-value owner. */
export function createBudgetEditor({ form, mirror, schema, refresh, notify }) {
  let disposed = false, lock = false, base = null, off = [], generation = 0;
  const pending = new Set();
  const bounded = promise => {
    const controller = new AbortController();
    pending.add(controller);
    return withTimeout(promise, 15000, { signal: controller.signal, code: 'SETTINGS_UNCONFIRMED', message: 'SETTINGS_UNCONFIRMED' })
      .finally(() => pending.delete(controller));
  };
  let state = { draft: null, savedDraft: null, defaultDraft: null, activeFields: CORE_FIELDS, ready: false, writable: false, busy: false, blocked: false, blockedReason: null, enabled: undefined, hints: {}, selectOptions: {}, acceptSeq: 0 };
  const listeners = new Set();
  const publish = patch => { if (disposed) return; state = { ...state, ...patch }; for (const listener of listeners) listener(); };
  const describe = () => mirror.getSnapshot().view?.namespaces.find(row => row.ns === NS);
  function read() {
    try { return readAccepted(); } catch { return null; }
  }
  function readAccepted() {
    const live = form.getSnapshot(), descriptor = describe();
    if (live.status !== 'ready' || !descriptor || !Number.isSafeInteger(live.revision) || descriptor.revision !== live.revision) return null;
    const root = schema.rehydrate(descriptor.schema), value = { ...live.value }, hints = {}, selectOptions = {}, defaults = {}, activeFields = [];
    for (const field of ALL_FIELDS) {
      const node = schema.nodeAtPath(root, [field]);
      if (!node) {
        if (CORE_FIELDS.includes(field)) return null;
        continue;
      }
      activeFields.push(field);
      const kind = FIELD_KINDS[field];
      const fieldDefault = node.meta?.default !== undefined ? node.meta.default : FALLBACK_DEFAULTS[field];
      defaults[field] = fieldDefault;
      if (value[field] === undefined) value[field] = fieldDefault;
      const validType = kind === 'bool'
        ? typeof value[field] === 'boolean'
        : (kind === 'string' || kind === 'select')
          ? typeof value[field] === 'string'
          : Number.isSafeInteger(value[field]);
      if (!validType || schema.validate(node, value[field]) !== undefined) return null;
      if (kind === 'select') {
        selectOptions[field] = selectOptionsForNode(field, node, schema);
      } else if (kind === 'seconds' || kind === 'int') {
        const unit = kind === 'seconds' ? 1000 : 1;
        hints[field] = { min: node.meta?.min === undefined ? undefined : node.meta.min / unit, max: node.meta?.max === undefined ? undefined : node.meta.max / unit, step: node.meta?.step === undefined ? undefined : node.meta.step / unit };
      }
    }
    if (schema.validate(root, value) !== undefined) return null;
    return { value, revision: live.revision, root, hints, selectOptions, defaults, activeFields, writable: live.writable === true };
  }
  function accept(next) {
    base = next;
    const savedDraft = draftOf(next.activeFields, next.value);
    const defaultDraft = draftOf(next.activeFields, next.defaults);
    publish({ draft: savedDraft, savedDraft, defaultDraft, activeFields: next.activeFields, ready: true, writable: next.writable, enabled: next.value.enabled, hints: next.hints, selectOptions: next.selectOptions, blocked: false, blockedReason: null, acceptSeq: (state.acceptSeq ?? 0) + 1 });
  }
  function sync() {
    const next = read();
    if (!next) { publish({ ready: false, writable: false }); return; }
    const dirty = base && !sameDraft(base.activeFields, state.draft, draftOf(base.activeFields, base.value));
    if (!base || (!dirty && !lock && !state.blocked)) accept(next);
    else publish({ ready: true, writable: state.blocked ? state.writable && next.writable : next.writable, enabled: next.value.enabled });
  }
  const announce = (key, reload = false) => { if (!disposed) notify(key, reload ? () => { void editor.reload(); } : undefined); };
  const editor = {
    getSnapshot: () => state,
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    start() { if (off.length) return; disposed = false; lock = false; state = { ...state, busy: false }; off = [form.subscribe(sync), mirror.subscribe(sync)]; sync(); },
    change(field, value) {
      editor.changeMany({ [field]: value });
    },
    changeMany(patch) {
      if (!patch || typeof patch !== 'object' || lock || !state.ready || !state.writable || state.blocked) return;
      const allowed = base ? base.activeFields : state.activeFields;
      const nextDraft = { ...state.draft };
      let changed = false;
      for (const [field, value] of Object.entries(patch)) {
        if (!allowed.includes(field)) continue;
        nextDraft[field] = FIELD_KINDS[field] === 'bool' ? Boolean(value) : String(value ?? '');
        changed = true;
      }
      if (changed) publish({ draft: nextDraft });
    },
    resetDefaults() {
      if (lock || !state.ready || !state.writable || state.blocked || !base) return;
      publish({ draft: draftOf(base.activeFields, base.defaults) });
    },
    cancel() { if (!lock && base) publish({ draft: draftOf(base.activeFields, base.value) }); },
    async reload() {
      if (lock || disposed) return;
      lock = true; publish({ busy: true }); const current = ++generation;
      try {
        // Only an explicit Reload abandons the draft and requests a fresh official read.
        const result = await bounded(refresh());
        if (disposed || current !== generation) return;
        // A refused/invalid reply blocks stale writes; a thrown carrier error follows the outer catch.
        let view;
        try { view = assertRemoteEnvelope(result, 'describe'); } catch { view = null; }
        if (!Array.isArray(view?.namespaces)) { publish({ blocked: true, blockedReason: 'unavailable' }); announce('unavailable'); return; }
        // acceptView folds one namespace, not document permissions. Compare the current official cut;
        // neither a fresh reply nor local state may become a second writable authority (ADR-106).
        const documentWritable = mirror.getSnapshot().view?.writable;
        if (typeof view.writable !== 'boolean' || typeof documentWritable !== 'boolean' || view.writable !== documentWritable) {
          publish({ blocked: true, blockedReason: 'unavailable' }); announce('unavailable'); return;
        }
        if (!documentWritable) { publish({ blocked: true, blockedReason: 'refused' }); announce('refused'); return; }
        const row = view.namespaces.find(item => item.ns === NS);
        if (!row) { publish({ ready: false, writable: false }); announce('unavailable'); return; }
        const latest = form.getSnapshot();
        if (Number.isSafeInteger(latest.revision) && latest.revision > row.revision) { publish({ blocked: true, blockedReason: 'unavailable' }); announce('unavailable'); return; }
        mirror.acceptView(row);
        const next = read();
        if (!next) { publish({ ready: false, writable: false }); announce('unavailable'); return; }
        accept(next);
      } catch { if (!disposed && current === generation) announce('unavailable'); }
      finally { if (!disposed && current === generation) { lock = false; publish({ busy: false }); } }
    },
    async save() {
      if (disposed || lock || !base || !state.ready || !state.writable || state.blocked || sameDraft(base.activeFields, state.draft, draftOf(base.activeFields, base.value))) return;
      const currentView = form.getSnapshot();
      if (currentView.status !== 'ready' || currentView.writable !== true) { announce('refused'); return; }
      if (currentView.revision !== base.revision) { publish({ blocked: true, blockedReason: 'stale' }); announce('stale', true); return; }
      const next = { ...base.value }, ops = [];
      for (const field of base.activeFields) {
        const value = parseFieldDraft(field, state.draft[field]);
        const node = schema.nodeAtPath(base.root, [field]);
        if (value === undefined || !node || schema.validate(node, value) !== undefined) { announce(field + 'Invalid'); return; }
        next[field] = value;
        if (value !== base.value[field]) ops.push({ op: 'set', path: [field], value });
      }
      if (schema.validate(base.root, next) !== undefined) { announce('refused'); return; }
      if (!ops.length) { publish({ draft: draftOf(base.activeFields, base.value) }); return; }
      lock = true; publish({ busy: true }); const current = ++generation;
      try {
        const accepted = await bounded(form.mutate(ops, base.revision));
        if (disposed || current !== generation) return;
        const after = read();
        if (accepted !== true) {
          const reason = after && after.revision !== base.revision ? 'stale' : 'refused';
          publish({ blocked: true, blockedReason: reason });
          announce(reason, true);
          return;
        }
        // A true acceptance is not enough: require the same official form's confirmed values.
        if (!after || after.revision <= base.revision || !base.activeFields.every(field => after.value[field] === next[field]) || after.value.enabled !== base.value.enabled) {
          publish({ blocked: true, blockedReason: 'unknown' }); announce('unknown', true); return;
        }
        accept(after); announce('saved');
      } catch { if (!disposed && current === generation) { publish({ blocked: true, blockedReason: 'unknown' }); announce('unknown', true); } }
      finally { if (!disposed && current === generation) { lock = false; publish({ busy: false }); } }
    },
    dispose() { disposed = true; generation++; for (const controller of pending) controller.abort(); pending.clear(); for (const dispose of off) dispose(); off = []; listeners.clear(); },
  };
  return editor;
}

// The official detail renders summary and page together; dispatch before any editor hooks.
function BudgetEntry({ view, ...props }) {
  if (view === 'summary') return props.t('summary');
  if (view === 'page') return h(BudgetPage, props);
  return null;
}

function BudgetPage({ t, budgetForm: form, mirror, schema, refresh, owner }) {
  const toast = React.useRef(null);
  const smallWindowToast = React.useRef(null);
  const editor = React.useMemo(() => createBudgetEditor({ form, mirror, schema, refresh, notify: (key, reload) => {
    toast.current?.close();
    toast.current = showToast({ kind: NS, text: t(key), tone: key === 'saved' ? 'ok' : 'warn', showClose: false,
      ...(reload ? { action: { label: t('reload'), run: reload } } : {}) });
  } }), [form, mirror, schema, refresh, t]);
  React.useEffect(() => {
    if (!owner.active) return;
    const dispose = () => { editor.dispose(); toast.current?.close(); smallWindowToast.current?.close(); };
    owner.editors.add(dispose); editor.start();
    return () => { owner.editors.delete(dispose); dispose(); };
  }, [editor, owner]);
  const state = React.useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot);
  const [smallWindow, setSmallWindow] = React.useState(null);
  const [smallWindowBusy, setSmallWindowBusy] = React.useState(false);
  const refreshSmallWindow = React.useCallback(async () => {
    if (typeof owner?.readCompactionBasicStatus !== 'function') return null;
    try {
      const status = await owner.readCompactionBasicStatus();
      return status && typeof status === 'object' ? status : null;
    } catch { return null; }
  }, [owner]);
  React.useEffect(() => {
    if (!state.ready) { setSmallWindow(null); return undefined; }
    let cancelled = false;
    void refreshSmallWindow().then(status => { if (!cancelled) setSmallWindow(status); });
    return () => { cancelled = true; };
  }, [state.ready, refreshSmallWindow]);
  const applySmallWindowPreset = async () => {
    if (smallWindowBusy || !state.ready || typeof owner?.applyCompactionSmallWindowPreset !== 'function') return;
    setSmallWindowBusy(true);
    try {
      await owner.applyCompactionSmallWindowPreset();
      smallWindowToast.current?.close();
      smallWindowToast.current = showToast({ kind: NS + '-small-window', text: t('smallWindowApplied'), tone: 'ok', showClose: false });
      const refreshed = await refreshSmallWindow();
      setSmallWindow(refreshed);
    } catch {
      smallWindowToast.current?.close();
      smallWindowToast.current = showToast({ kind: NS + '-small-window', text: t('smallWindowFailed'), tone: 'warn', showClose: false });
    } finally {
      setSmallWindowBusy(false);
    }
  };
  const activeFields = state.activeFields ?? CORE_FIELDS;
  const hasFallbackFields = activeFields.includes('fallbackProvider') && activeFields.includes('fallbackModel');
  const rawProvider = typeof state.draft?.fallbackProvider === 'string' ? state.draft.fallbackProvider : '';
  const rawModel = typeof state.draft?.fallbackModel === 'string' ? state.draft.fallbackModel : '';
  const providerVal = rawProvider.trim();
  const modelVal = rawModel.trim();
  const [fallbackEnabled, setFallbackEnabled] = React.useState(() => Boolean(providerVal || modelVal));
  const [catalogState, setCatalogState] = React.useState({ status: 'idle', catalog: null });
  const catalogRequesterRef = React.useRef(null);
  const triggerCatalogRefresh = React.useCallback(() => catalogRequesterRef.current?.request?.() ?? Promise.resolve(), []);
  React.useEffect(() => {
    if (!state.ready || !hasFallbackFields) { setFallbackEnabled(false); return; }
    setFallbackEnabled(Boolean(
      String(state.draft?.fallbackProvider ?? '').trim()
      || String(state.draft?.fallbackModel ?? '').trim(),
    ));
  }, [state.ready, hasFallbackFields, state.acceptSeq, state.savedDraft?.fallbackProvider, state.savedDraft?.fallbackModel]);
  React.useEffect(() => {
    if (hasFallbackFields && (providerVal || modelVal) && !fallbackEnabled) setFallbackEnabled(true);
  }, [hasFallbackFields, providerVal, modelVal, fallbackEnabled]);
  React.useEffect(() => {
    if (!state.ready || !hasFallbackFields || typeof owner?.readCompactionModelCatalog !== 'function') {
      catalogRequesterRef.current = null;
      setCatalogState({ status: 'idle', catalog: null });
      return undefined;
    }
    const requester = latestRefresh(
      () => owner.readCompactionModelCatalog(),
      res => {
        if (res && res.available === true) setCatalogState({ status: 'ready', catalog: res });
        else setCatalogState({ status: 'failed', catalog: res ?? null });
      },
      () => {
        setCatalogState(prev => ({ status: 'failed', catalog: prev.catalog?.available ? null : prev.catalog }));
      },
    );
    catalogRequesterRef.current = requester;
    void requester.request();
    const events = typeof owner?.getCatalogEvents === 'function' ? owner.getCatalogEvents() : owner?.catalogEvents;
    const stopWatch = typeof window !== 'undefined' && typeof document !== 'undefined'
      ? watchCatalog(events, () => requester.request())
      : () => {};
    return () => {
      if (catalogRequesterRef.current === requester) catalogRequesterRef.current = null;
      stopWatch();
      requester.dispose();
    };
  }, [state.ready, hasFallbackFields, owner]);

  const disabled = !state.ready || !state.writable || state.busy || state.blocked;
  const dirty = Boolean(state.draft && activeFields.some(field => state.draft[field] !== state.savedDraft?.[field]));
  const baselineDefaults = state.defaultDraft ?? FALLBACK_DEFAULTS;
  const isDefaultPolicy = state.savedDraft ? sameDraft(activeFields, state.savedDraft, baselineDefaults) : true;
  const atDefaults = state.draft ? sameDraft(activeFields, state.draft, baselineDefaults) : true;
  const footerStatusText = state.blocked ? t('footerBlocked') : dirty ? t('footerDirty') : t('footerSaved');

  const providers = catalogState.catalog?.available === true && Array.isArray(catalogState.catalog.providers)
    ? catalogState.catalog.providers
    : [];
  const failedProviders = Array.isArray(catalogState.catalog?.failedProviders)
    ? catalogState.catalog.failedProviders
    : [];
  const savedProviderReadFailed = Boolean(providerVal && failedProviders.includes(providerVal));
  const catalogFailed = catalogState.status === 'failed'
    || (catalogState.status === 'ready' && catalogState.catalog?.available !== true)
    || savedProviderReadFailed
    || (providers.length === 0 && failedProviders.length > 0);
  const catalogReadyOk = catalogState.status === 'ready' && catalogState.catalog?.available === true;
  const matchedProvider = providerVal ? (providers.find(provider => provider.id === providerVal) ?? null) : null;
  const providerMissing = catalogReadyOk && !savedProviderReadFailed && providerVal.length > 0 && matchedProvider === null;
  const availableModels = matchedProvider && Array.isArray(matchedProvider.models) ? matchedProvider.models : [];
  const matchedModel = matchedProvider && modelVal ? (availableModels.find(model => model.id === modelVal) ?? null) : null;
  const modelMissing = catalogReadyOk && !providerMissing && matchedProvider !== null && modelVal.length > 0 && matchedModel === null;
  const catalogEmpty = catalogReadyOk && providers.length === 0 && !catalogFailed;
  const fallbackOrphaned = providerMissing || modelMissing;
  const fallbackIncomplete = hasFallbackFields && fallbackEnabled && (!providerVal || !modelVal);
  const fallbackSaveBlocked = hasFallbackFields && fallbackEnabled && (fallbackIncomplete || fallbackOrphaned);

  const onToggleFallback = checked => {
    if (disabled) return;
    if (!checked) {
      setFallbackEnabled(false);
      editor.changeMany({ fallbackProvider: '', fallbackModel: '' });
      return;
    }
    setFallbackEnabled(true);
    if (!providerVal && !modelVal) {
      if (providers.length > 0) {
        const firstProvider = providers[0];
        const firstModelId = firstProvider.models[0]?.id ?? '';
        editor.changeMany({ fallbackProvider: firstProvider.id, fallbackModel: firstModelId });
      } else if (catalogState.status === 'idle' || catalogState.status === 'failed') {
        void triggerCatalogRefresh();
      }
    }
  };
  const handleCancel = () => {
    setFallbackEnabled(Boolean(
      String(state.savedDraft?.fallbackProvider ?? '').trim()
      || String(state.savedDraft?.fallbackModel ?? '').trim(),
    ));
    editor.cancel();
  };
  const handleResetDefaults = () => {
    setFallbackEnabled(Boolean(
      String(baselineDefaults.fallbackProvider ?? '').trim()
      || String(baselineDefaults.fallbackModel ?? '').trim(),
    ));
    editor.resetDefaults();
  };

  const renderFallbackSection = () => h('div', { key: 'fallback-section', className: 'omni-ui-stack' },
    h(Switch, {
      label: t('fallbackEnabled'),
      description: t('fallbackEnabledHint'),
      align: 'between',
      checked: fallbackEnabled,
      disabled,
      'data-testid': 'compaction-budget-fallbackEnabled',
      onChange: event => onToggleFallback(event.target.checked),
    }),
    fallbackEnabled && h('div', { className: 'omni-ui-subtlePanel omni-ui-stack', 'data-testid': 'compaction-fallback-panel' },
      catalogFailed && h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'compaction-fallback-catalog-error' },
        h('p', null, t('fallbackCatalogError')),
        h(ActionGroup, { align: 'start' },
          h(Button, { variant: 'default', size: 'sm', onClick: () => { void triggerCatalogRefresh(); }, 'data-testid': 'compaction-fallback-catalog-retry' }, t('fallbackCatalogRetry')))),
      catalogEmpty && !providerMissing && !modelMissing && h(Banner, { tone: 'neutral', role: 'status', 'data-testid': 'compaction-fallback-empty-catalog' },
        h('p', null, t('fallbackCatalogEmpty'))),
      fallbackOrphaned && h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'compaction-fallback-orphan-banner' },
        h('p', null, fillTemplate(t(providerMissing ? 'fallbackProviderMissingBanner' : 'fallbackModelMissingBanner'), { id: providerMissing ? providerVal : modelVal }))),
      fallbackIncomplete && !catalogFailed && !catalogEmpty && !fallbackOrphaned && h(Banner, { tone: 'neutral', role: 'status', 'data-testid': 'compaction-fallback-incomplete-banner' },
        h('p', null, t('fallbackSelectionIncomplete'))),
      h(Field, { label: t('fallbackProvider'), hint: t('fallbackProviderHint') },
        h(Select, {
          name: 'fallbackProvider',
          'aria-label': t('fallbackProvider'),
          value: rawProvider,
          disabled,
          'data-testid': 'compaction-budget-fallbackProvider',
          onChange: event => {
            const nextProviderId = event.target.value;
            const nextProvider = providers.find(provider => provider.id === nextProviderId);
            const nextModelId = nextProvider?.models?.[0]?.id ?? '';
            editor.changeMany({ fallbackProvider: nextProviderId, fallbackModel: nextModelId });
          },
        },
        providerVal && !matchedProvider
          ? h('option', { key: '__ghost_provider__', value: rawProvider, disabled: true }, fillTemplate(t('fallbackOptionMissing'), { id: providerVal }))
          : (!providerVal ? h('option', { key: '__empty_provider__', value: '' }, t('fallbackSelectProviderPlaceholder')) : null),
        ...providers.map(provider => h('option', { key: provider.id, value: provider.id }, provider.name)))),
      h(Field, { label: t('fallbackModel'), hint: t('fallbackModelHint') },
        h(Select, {
          name: 'fallbackModel',
          'aria-label': t('fallbackModel'),
          value: rawModel,
          disabled: disabled || !matchedProvider,
          'data-testid': 'compaction-budget-fallbackModel',
          onChange: event => editor.change('fallbackModel', event.target.value),
        },
        modelVal && !matchedModel
          ? h('option', { key: '__ghost_model__', value: rawModel, disabled: true }, fillTemplate(t('fallbackOptionMissing'), { id: modelVal }))
          : (!modelVal ? h('option', { key: '__empty_model__', value: '' }, t('fallbackSelectModelPlaceholder')) : null),
        ...availableModels.map(model => h('option', { key: model.id, value: model.id },
          typeof model.contextWindow === 'number' && Number.isFinite(model.contextWindow) && model.contextWindow > 0
            ? fillTemplate(t('fallbackModelWithWindow'), { name: model.name, window: formatWindowLabel(model.contextWindow) })
            : model.name))))));

  const renderField = field => {
    if (field === 'fallbackProvider') return renderFallbackSection();
    if (field === 'fallbackModel') return null;
    const kind = FIELD_KINDS[field];
    if (kind === 'bool') {
      return h(Switch, {
        key: field,
        label: t(field),
        description: t(field + 'Hint'),
        align: 'between',
        checked: state.draft?.[field] === true,
        disabled,
        'data-testid': 'compaction-budget-' + field,
        onChange: event => editor.change(field, event.target.checked),
      });
    }
    if (kind === 'select') {
      const options = state.selectOptions?.[field] ?? SELECT_OPTIONS[field] ?? [];
      return h(Field, { key: field, label: t(field), hint: t(field + 'Hint') }, h(Select, {
        name: field,
        'aria-label': t(field),
        value: typeof state.draft?.[field] === 'string' ? state.draft[field] : '',
        disabled,
        'data-testid': 'compaction-budget-' + field,
        onChange: event => editor.change(field, event.target.value),
      }, ...options.map(option => h('option', { key: option, value: option }, t(field + '_' + option)))));
    }
    return h(Field, { key: field, label: t(field), hint: t(field + 'Hint') }, h(NumberInput, {
      name: field,
      value: state.draft?.[field] ?? '',
      ...state.hints[field],
      disabled,
      'data-testid': 'compaction-budget-' + field,
      onChange: event => editor.change(field, event.target.value),
    }));
  };
  return h('div', { 'data-testid': 'compaction-budget-card' },
    h(ConfigPage, {
      available: state.ready,
      writable: state.writable,
      labels: { unavailable: t('unavailable'), readOnly: t('refused'), saveFailed: t('refused'), saving: t('save'), save: t('save') },
      footerLead: h(React.Fragment, null,
        h('p', { className: 'omni-ui-hint', 'data-testid': 'compaction-budget-footer-status' }, footerStatusText),
        h(ActionGroup, null,
          h(Button, { variant: 'ghost', disabled: state.busy || !dirty, onClick: handleCancel, 'data-testid': 'compaction-budget-cancel' }, t('cancel')),
          h(Button, { variant: 'primary', busy: state.busy, disabled: disabled || !dirty || fallbackSaveBlocked, onClick: () => { void editor.save(); }, 'data-testid': 'compaction-budget-save' }, t('save')))),
    },
    h(StatusLine, { tone: isDefaultPolicy ? 'ok' : 'neutral', 'data-testid': 'compaction-budget-status' }, isDefaultPolicy ? t('statusDefault') : t('statusCustom')),
    h('p', { className: 'omni-ui-hint', 'data-testid': 'compaction-budget-description' }, t('description')),
    state.blocked && h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'compaction-budget-stale' },
      h('p', null, t(state.blockedReason ?? 'stale')),
      h(ActionGroup, { align: 'start' },
        h(Button, { variant: 'default', size: 'sm', busy: state.busy, onClick: () => { void editor.reload(); }, 'data-testid': 'compaction-budget-reload' }, t('reload')))),
    state.ready && smallWindow?.available === true && smallWindow?.needsSmallWindowTuning === true && h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'compaction-small-window-banner' },
      h('p', null, fillTemplate(t(smallWindow?.isLegacyPreset === true ? 'smallWindowLegacyText' : 'smallWindowText'), { window: formatWindowLabel(smallWindow.contextWindow) })),
      h(ActionGroup, { align: 'start' },
        h(Button, { variant: 'default', size: 'sm', busy: smallWindowBusy, disabled: smallWindowBusy, onClick: () => { void applySmallWindowPreset(); }, 'data-testid': 'compaction-apply-small-window' }, t('smallWindowApply')))),
    h(Disclosure, { title: t('advanced'), defaultOpen: false, 'data-testid': 'compaction-budget-advanced' },
      ...activeFields.map(renderField),
      h(ActionGroup, { align: 'start' },
        h(Button, { variant: 'ghost', size: 'sm', disabled: disabled || atDefaults, onClick: handleResetDefaults, 'data-testid': 'compaction-budget-reset-defaults' }, t('resetDefaults'))))));
}

export function applyCompactionBudgetCard(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'summary settings locale');
  ctx.effect(() => registerCapabilityOnContext(ctx, { id: 'compaction-budget', order: 90, titleKey: 'capBudgetTitle', entryKey: 'capBudgetEntry' }), 'summary settings capability');
  ctx.effect(() => { injectStyles(); }, 'summary settings controls');
  const readSuiteDev = () => {
    try {
      if (typeof ctx.get !== 'function') return null;
      return ctx.get('remote.omnisurgeSuiteDev') ?? ctx.get('remote')?.omnisurgeSuiteDev ?? null;
    } catch { return null; }
  };
  const readCatalogEvents = () => {
    try {
      const remote = typeof ctx.get === 'function' ? ctx.get('remote') : null;
      return remote && typeof remote.$on === 'function' ? remote : undefined;
    } catch { return undefined; }
  };
  const owner = {
    active: true,
    editors: new Set(),
    getCatalogEvents: readCatalogEvents,
    async readCompactionBasicStatus() {
      const handle = readSuiteDev();
      if (!handle || typeof handle.readCompactionBasicStatus !== 'function') return null;
      const result = await withTimeout(() => handle.readCompactionBasicStatus(), 15000, { code: 'SUITE_READ_TIMEOUT', message: 'SUITE_READ_TIMEOUT readCompactionBasicStatus' });
      return assertRemoteEnvelope(result, 'readCompactionBasicStatus');
    },
    async readCompactionModelCatalog() {
      const handle = readSuiteDev();
      if (!handle || typeof handle.readCompactionModelCatalog !== 'function') {
        return { available: false, code: 'LLM_CATALOG_UNAVAILABLE', providers: [] };
      }
      const result = await withTimeout(() => handle.readCompactionModelCatalog(), 15000, { code: 'SUITE_READ_TIMEOUT', message: 'SUITE_READ_TIMEOUT readCompactionModelCatalog' });
      return assertRemoteEnvelope(result, 'readCompactionModelCatalog');
    },
    async applyCompactionSmallWindowPreset() {
      const handle = readSuiteDev();
      if (!handle || typeof handle.applyCompactionSmallWindowPreset !== 'function') throw new Error('SUITE_NAMESPACE_MISSING applyCompactionSmallWindowPreset');
      const result = await withTimeout(() => handle.applyCompactionSmallWindowPreset(), 15000, { code: 'SUITE_READ_TIMEOUT', message: 'SUITE_READ_TIMEOUT applyCompactionSmallWindowPreset' });
      return assertRemoteEnvelope(result, 'applyCompactionSmallWindowPreset');
    },
  };
  const form = ctx.configForms.get(NS), mirror = ctx.configForms.describe(), schema = ctx.settingsSchema;
  let readRemote = null;
  // Namespace reads are scoped separately; losing connectivity must not remove the card.
  ctx.effect(() => {
    const scope = ctx.inject(['remote', 'remote.settings'], inner => {
      const handle = inner.remote.settings;
      readRemote = () => handle.describe();
      return () => { readRemote = null; };
    });
    return () => { readRemote = null; void scope.dispose(); };
  }, 'summary settings explicit reload');
  const refresh = () => { if (!readRemote) return Promise.reject(new Error('SETTINGS_UNAVAILABLE')); return readRemote(); };
  const t = ctx.locale.bind(NS);
  ctx.effect(() => () => { owner.active = false; for (const dispose of owner.editors) dispose(); owner.editors.clear(); }, 'summary settings editor lifetime');
  ctx.effect(() => registerSettingsPluginCard(ctx, { id: NS, order: 33, label: () => t('title'), locale: NS,
    inject: () => ({ t, budgetForm: form, mirror, schema, refresh, owner }) }, BudgetEntry), 'summary settings card');
}
