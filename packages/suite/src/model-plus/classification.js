/**
 * 模型能力分类的客户端交互（ADR-163 D）：设置 → 模型页底与批量补齐卡并列的分类管理卡。
 *
 * 组件只使用调用方注入的 store 与翻译函数：
 * - 读：store.getSnapshot() 是稳定快照，store.subscribe 交给 useSyncExternalStore。
 * - 写：reload / refresh / save / toggle 返回 Promise<boolean>；失败时 store 写入 error。
 * - 文案：所有面向用户的句子只在 classification-locale.js，本文件只引用 key。
 */
import * as React from 'react';
import {
  ActionGroup,
  Badge,
  Banner,
  Button,
  Checkbox,
  Disclosure,
  Field,
  FormGrid,
  ListRow,
  SearchInput,
  Select,
  SettingsCard,
  StatusLine,
  Switch,
} from '@omnisurge/dsh-ui';
import {fillTemplate} from '../shared/client-copy.js';

const h = React.createElement;

export const CLASSIFICATION_PAGE_SIZE = 10;

const INPUT_KINDS = ['text', 'image', 'audio', 'video', 'file'];
const OUTPUT_KINDS = ['text', 'image', 'audio', 'video', 'vector', 'scores'];
const TASK_KINDS = [
  'chat', 'reasoning', 'code', 'translation', 'vision', 'ocr', 'document',
  'textToImage', 'imageEdit', 'textToVideo', 'videoEdit',
  'asr', 'audioQA', 'tts', 'music', 'videoQA', 'embedding', 'rerank',
];
const CHAT_VALUES = ['yes', 'no', 'unknown'];
const VISIBILITY_VALUES = ['auto', 'show', 'hide'];
const SOURCE_VALUES = ['manual', 'provider', 'catalog', 'rule', 'hint', 'unknown', 'conflict'];
const SOURCE_TONE = {manual: 'ok', provider: 'muted', catalog: 'muted', rule: 'muted', hint: 'muted', unknown: 'warn', conflict: 'warn'};
const EMPTY_VIEW = {rows: [], enabled: false, updatedAt: 0, available: false, busy: false, error: null, revision: 0};

const say = (t, key, vars) => (vars === undefined ? t(key) : fillTemplate(t(key), vars));
const listOf = value => (Array.isArray(value) ? value : []);
const textOf = value => (typeof value === 'string' ? value : '');
const oneOf = (allowed, value, fallback) => (allowed.includes(value) ? value : fallback);

function canonical(value, allowed) {
  const picked = new Set(listOf(value));
  return allowed.filter(item => picked.has(item));
}

function readTags(row) {
  return {
    inputs: canonical(row?.inputs, INPUT_KINDS),
    outputs: canonical(row?.outputs, OUTPUT_KINDS),
    tasks: canonical(row?.tasks, TASK_KINDS),
    chat: oneOf(CHAT_VALUES, row?.chat, 'unknown'),
    visibility: oneOf(VISIBILITY_VALUES, row?.visibility, 'auto'),
  };
}

function routeOf(row) {
  return {
    provider: textOf(row?.provider),
    id: textOf(row?.id),
    name: textOf(row?.name) || textOf(row?.id),
    providerName: textOf(row?.providerName),
  };
}

function nameCountsOf(rows) {
  const counts = new Map();
  for (const row of rows) {
    const key = textOf(row?.name) || textOf(row?.id) || '';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function displayNameOf(row, counts, t) {
  const key = textOf(row?.name) || textOf(row?.id) || '';
  const parts = [key || t('unnamed')];
  const provider = textOf(row?.providerName) || textOf(row?.provider);
  if (provider !== '') parts.push(provider);
  if ((counts.get(key) ?? 0) > 1) {
    const id = textOf(row?.id);
    if (id !== '') parts.push(id);
  }
  return parts.join(' · ');
}

function joinLabels(t, prefix, values) {
  return values.length === 0 ? t('tagsUnknown') : values.map(value => t(prefix + value)).join(t('listJoin'));
}

function matchesQuery(row, query) {
  if (query === '') return true;
  const needle = query.toLocaleLowerCase();
  return [row?.name, row?.id, row?.providerName, row?.provider]
    .map(value => textOf(value).toLocaleLowerCase())
    .some(value => value.includes(needle));
}

function matchesFilter(tags, hidden, filter) {
  if (filter === '') return true;
  if (filter === 'hidden') return hidden;
  if (filter === 'unknown') return tags.chat === 'unknown';
  if (filter.startsWith('task:')) return tags.tasks.includes(filter.slice(5));
  if (filter.startsWith('input:')) return tags.inputs.includes(filter.slice(6));
  if (filter.startsWith('output:')) return tags.outputs.includes(filter.slice(7));
  return true;
}

function filterOptions(t) {
  return [
    h('option', {key: 'all', value: ''}, t('filterAll')),
    h('option', {key: 'hidden', value: 'hidden'}, t('filterHidden')),
    h('option', {key: 'unknown', value: 'unknown'}, t('filterUnknown')),
    ...TASK_KINDS.map(task => h('option', {key: 'task-' + task, value: 'task:' + task}, say(t, 'filterTaskOption', {name: t('task_' + task)}))),
    ...INPUT_KINDS.map(kind => h('option', {key: 'input-' + kind, value: 'input:' + kind}, say(t, 'filterInputOption', {name: t('input_' + kind)}))),
    ...OUTPUT_KINDS.map(kind => h('option', {key: 'output-' + kind, value: 'output:' + kind}, say(t, 'filterOutputOption', {name: t('output_' + kind)}))),
  ];
}

function draftTags(draft) {
  return {
    inputs: canonical(draft.inputs, INPUT_KINDS),
    outputs: canonical(draft.outputs, OUTPUT_KINDS),
    tasks: canonical(draft.tasks, TASK_KINDS),
    chat: oneOf(CHAT_VALUES, draft.chat, 'unknown'),
    visibility: oneOf(VISIBILITY_VALUES, draft.visibility, 'auto'),
  };
}

function formatTime(value) {
  try {
    return new Date(value).toLocaleString();
  } catch {
    return String(value);
  }
}

function noticeFor(code, action) {
  if (code === 'CONFLICT') return {key: 'conflict', tone: 'warn'};
  if (code === 'INVALID') return {key: 'invalid', tone: 'err'};
  if (code === 'UNAVAILABLE') return null;
  if (code === 'FETCH_FAILED') return {key: 'refreshFailed', tone: 'err'};
  if (action === 'restore') return {key: 'restoreFailed', tone: 'err', vars: {code: String(code ?? 'UNKNOWN')}};
  if (action === 'toggle') return {key: 'toggleFailed', tone: 'err', vars: {code: String(code ?? 'UNKNOWN')}};
  return {key: 'failed', tone: 'err', vars: {code: String(code ?? 'UNKNOWN')}};
}

/**
 * 分类管理卡。位于设置 → 模型页底，与批量补齐卡并列。
 * @param {{store:{getSnapshot:Function,subscribe:Function,reload:Function,refresh:Function,save:Function,toggle:Function}, t:Function}} props
 */
export function ModelClassificationCard({store, t}) {
  const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
  const view = snapshot !== null && typeof snapshot === 'object' ? snapshot : EMPTY_VIEW;
  const rows = listOf(view.rows);
  const available = view.available === true;
  const degraded = !available || view.error === 'UNAVAILABLE';

  const [step, setStep] = React.useState('entry');
  const [query, setQuery] = React.useState('');
  const [filter, setFilter] = React.useState('');
  const [limit, setLimit] = React.useState(CLASSIFICATION_PAGE_SIZE);
  const [notice, setNotice] = React.useState(null);
  const [pending, setPending] = React.useState(null);
  const [refreshReceipt, setRefreshReceipt] = React.useState(null);
  const [editing, setEditing] = React.useState(null);
  const seqRef = React.useRef(0);

  React.useEffect(() => () => { seqRef.current += 1; }, []);

  const busy = pending !== null || view.busy === true;
  const writesDisabled = degraded || busy;

  const decorated = rows.map(row => {
    const tags = readTags(row);
    return {row, tags, hidden: row?.hidden === true};
  });
  const filtered = decorated.filter(entry => matchesQuery(entry.row, query) && matchesFilter(entry.tags, entry.hidden, filter));
  const shown = filtered.slice(0, limit);
  const hiddenCount = decorated.filter(entry => entry.hidden).length;
  const unknownCount = decorated.filter(entry => entry.tags.chat === 'unknown').length;
  const updatedAt = Number.isFinite(view.updatedAt) && view.updatedAt > 0 ? view.updatedAt : 0;
  const nameCounts = nameCountsOf(rows);

  const nextToken = () => {
    seqRef.current += 1;
    return seqRef.current;
  };

  const reload = async announce => {
    if (pending !== null) return;
    const token = nextToken();
    setPending('reload');
    setNotice(null);
    let done = false;
    try {
      done = await store.reload();
    } catch {
      done = false;
    }
    if (token !== seqRef.current) return;
    setPending(null);
    if (done) {
      setEditing(prev => (prev === null ? prev : {...prev, revision: store.getSnapshot().revision}));
      if (announce) setNotice({key: 'reloaded', tone: 'ok'});
      return;
    }
    setNotice({key: 'loadFailed', tone: 'err'});
  };

  const open = () => {
    if (!available || busy) return;
    setStep('list');
    setEditing(null);
    setNotice(null);
    setRefreshReceipt(null);
    setQuery('');
    setFilter('');
    setLimit(CLASSIFICATION_PAGE_SIZE);
    void reload(false);
  };

  const close = () => {
    seqRef.current += 1;
    setPending(null);
    setStep('entry');
    setEditing(null);
    setNotice(null);
    setRefreshReceipt(null);
    setQuery('');
    setFilter('');
    setLimit(CLASSIFICATION_PAGE_SIZE);
  };

  const refresh = async () => {
    if (pending !== null || degraded) return;
    const token = nextToken();
    setPending('refresh');
    setRefreshReceipt({key: 'refreshing', tone: 'loading'});
    let done = false;
    try {
      done = await store.refresh();
    } catch {
      done = false;
    }
    if (token !== seqRef.current) return;
    setPending(null);
    setRefreshReceipt(done ? {key: 'refreshOk', tone: 'ok'} : {key: 'refreshFailed', tone: 'err'});
  };

  const toggle = async next => {
    if (writesDisabled) return;
    const token = nextToken();
    setPending('toggle');
    setNotice(null);
    let done = false;
    try {
      done = await store.toggle(next, store.getSnapshot().revision);
    } catch {
      done = false;
    }
    if (token !== seqRef.current) return;
    setPending(null);
    if (done) return;
    setNotice(noticeFor(store.getSnapshot()?.error ?? null, 'toggle'));
  };

  const submit = async (tags, action) => {
    if (editing === null || writesDisabled) return;
    const token = nextToken();
    setPending(action);
    setNotice(null);
    let done = false;
    try {
      done = await store.save(editing.route, tags, editing.revision);
    } catch {
      done = false;
    }
    if (token !== seqRef.current) return;
    setPending(null);
    if (done) {
      setStep('list');
      setEditing(null);
      setNotice({key: action === 'restore' ? 'restored' : 'saved', tone: 'ok'});
      return;
    }
    setNotice(noticeFor(store.getSnapshot()?.error ?? null, action));
  };

  const beginEdit = entry => {
    if (writesDisabled) return;
    setEditing({route: routeOf(entry.row), draft: {...entry.tags}, source: entry.row?.source ?? 'unknown', revision: store.getSnapshot().revision});
    setStep('edit');
    setNotice(null);
    setRefreshReceipt(null);
  };

  const cancelEdit = () => {
    if (pending !== null) return;
    setStep('list');
    setEditing(null);
    setNotice(null);
  };

  const updateDraft = patch => {
    setEditing(prev => (prev === null ? prev : {...prev, draft: {...prev.draft, ...patch}}));
  };

  const toggleTag = (field, value) => {
    setEditing(prev => {
      if (prev === null) return prev;
      const current = prev.draft[field];
      const next = current.includes(value) ? current.filter(item => item !== value) : [...current, value];
      return {...prev, draft: {...prev.draft, [field]: next}};
    });
  };

  const banner = degraded
    ? h(Banner, {tone: 'warn', role: 'note', 'data-testid': 'model-classification-unavailable'},
        h('p', null, available ? t('unavailableWrite') : t('unavailable')),
        h(ActionGroup, {align: 'start'},
          h(Button, {disabled: busy, busy: pending === 'reload', onClick: () => { void reload(true); }, 'data-testid': 'model-classification-retry'}, t('retry'))))
    : null;

  const noticeNode = notice === null
    ? null
    : h(Banner, {tone: notice.tone, role: notice.tone === 'err' ? 'alert' : 'status', 'data-testid': 'model-classification-notice'}, say(t, notice.key, notice.vars));

  const entryBody = h('div', {className: 'omni-ui-stack', 'data-testid': 'model-classification-entry-panel'},
    banner,
    noticeNode,
    h(Switch, {
      label: t('autoHide'),
      description: t('autoHideHint'),
      checked: view.enabled === true,
      disabled: writesDisabled,
      busy: pending === 'toggle',
      onChange: event => { void toggle(event.target.checked); },
      'data-testid': 'model-classification-auto',
    }),
    h(ActionGroup, {align: 'start'},
      h(Button, {variant: 'primary', disabled: busy || !available, busy: pending === 'reload', onClick: open, 'data-testid': 'model-classification-entry'}, t('entry'))));

  const rowNode = (entry, index) => {
    const source = SOURCE_VALUES.includes(entry.row?.source) ? entry.row.source : 'unknown';
    const visibility = entry.hidden && entry.tags.visibility === 'auto'
      ? say(t, 'visibilityAutoHidden', {visibility: t('visibility_auto')})
      : t('visibility_' + entry.tags.visibility);
    return h(ListRow, {
      key: textOf(entry.row?.provider) + '\u0000' + textOf(entry.row?.id),
      title: displayNameOf(entry.row, nameCounts, t),
      badge: h(Badge, {tone: SOURCE_TONE[source], 'data-testid': 'model-classification-source-' + index}, t('source_' + source)),
      description: say(t, 'rowTasks', {tasks: joinLabels(t, 'task_', entry.tags.tasks)}),
      meta: h('span', {'data-testid': 'model-classification-meta-' + index}, say(t, 'rowMeta', {
        inputs: joinLabels(t, 'input_', entry.tags.inputs),
        outputs: joinLabels(t, 'output_', entry.tags.outputs),
        visibility,
        chat: t('chat_' + entry.tags.chat),
      })),
      actions: h(Button, {size: 'sm', disabled: writesDisabled, onClick: () => beginEdit(entry), 'data-testid': 'model-classification-edit-' + index}, t('edit')),
      'data-testid': 'model-classification-row-' + index,
    });
  };

  const listBody = h('div', {className: 'omni-ui-stack', 'data-testid': 'model-classification-list'},
    banner,
    pending === 'reload' ? h(StatusLine, {tone: 'loading', 'data-testid': 'model-classification-loading'}, t('loading')) : null,
    h(FormGrid, null,
      h(Field, {label: t('searchLabel')},
        h(SearchInput, {'data-testid': 'model-classification-search', type: 'search', value: query, placeholder: t('searchPlaceholder'), onChange: event => { setQuery(event.target.value); setLimit(CLASSIFICATION_PAGE_SIZE); }})),
      h(Field, {label: t('filterLabel')},
        h(Select, {'data-testid': 'model-classification-filter', value: filter, onChange: event => { setFilter(event.target.value); setLimit(CLASSIFICATION_PAGE_SIZE); }}, filterOptions(t)))),
    h(ActionGroup, {align: 'start'},
      h(Button, {disabled: writesDisabled || pending === 'refresh', busy: pending === 'refresh', onClick: () => { void refresh(); }, 'data-testid': 'model-classification-refresh'}, t('refresh'))),
    refreshReceipt === null ? null : h(StatusLine, {tone: refreshReceipt.tone, 'data-testid': 'model-classification-refresh-status'}, t(refreshReceipt.key)),
    h(StatusLine, {tone: 'neutral', 'data-testid': 'model-classification-stats'}, say(t, 'stats', {total: rows.length, hidden: hiddenCount, unknown: unknownCount})),
    h('p', {className: 'omni-ui-hint', 'data-testid': 'model-classification-updated'}, updatedAt > 0 ? say(t, 'updatedAt', {time: formatTime(updatedAt)}) : t('updatedNever')),
    noticeNode,
    filtered.length === 0
      ? h(StatusLine, {tone: 'neutral', 'data-testid': 'model-classification-empty'}, t('empty'))
      : h('ul', {className: 'omni-ui-list'}, shown.map(rowNode)),
    filtered.length > limit
      ? h(ActionGroup, {align: 'start'},
          h(Button, {variant: 'ghost', onClick: () => setLimit(limit + CLASSIFICATION_PAGE_SIZE), 'data-testid': 'model-classification-more'}, say(t, 'more', {count: filtered.length - limit})))
      : null,
    h(Disclosure, {title: t('sourcesTitle'), 'data-testid': 'model-classification-sources'},
      h('div', {className: 'omni-ui-stack'},
        SOURCE_VALUES.map(source => h('p', {key: 'source-' + source, className: 'omni-ui-hint'}, t('source_' + source) + t('definitionJoin') + t('sourceHint_' + source))),
        h('p', {className: 'omni-ui-hint'}, t('visibilityTitle')),
        VISIBILITY_VALUES.map(value => h('p', {key: 'visibility-' + value, className: 'omni-ui-hint'}, t('visibility_' + value) + t('definitionJoin') + t('visibilityHint_' + value))))));

  const editName = editing === null ? '' : displayNameOf(editing.route, nameCounts, t);
  const editBody = editing === null ? null : h('div', {className: 'omni-ui-stack', 'data-testid': 'model-classification-edit'},
    banner,
    noticeNode,
    h(Field, {label: t('inputsField')},
      h(FormGrid, null, INPUT_KINDS.map(kind => h(Checkbox, {key: kind, label: t('input_' + kind), checked: editing.draft.inputs.includes(kind), disabled: writesDisabled, onChange: () => toggleTag('inputs', kind), 'data-testid': 'model-classification-input-' + kind})))),
    h(Field, {label: t('outputsField')},
      h(FormGrid, null, OUTPUT_KINDS.map(kind => h(Checkbox, {key: kind, label: t('output_' + kind), checked: editing.draft.outputs.includes(kind), disabled: writesDisabled, onChange: () => toggleTag('outputs', kind), 'data-testid': 'model-classification-output-' + kind})))),
    h(Field, {label: t('tasksField')},
      h(FormGrid, null, TASK_KINDS.map(task => h(Checkbox, {key: task, label: t('task_' + task), checked: editing.draft.tasks.includes(task), disabled: writesDisabled, onChange: () => toggleTag('tasks', task), 'data-testid': 'model-classification-task-' + task})))),
    h(Field, {label: t('chatField'), hint: t('chatHint')},
      h(Select, {'data-testid': 'model-classification-chat', value: editing.draft.chat, disabled: writesDisabled, onChange: event => updateDraft({chat: event.target.value})}, CHAT_VALUES.map(value => h('option', {key: value, value}, t('chat_' + value))))),
    h(Field, {label: t('visibilityField'), hint: t('visibilityHint')},
      h(Select, {'data-testid': 'model-classification-visibility', value: editing.draft.visibility, disabled: writesDisabled, onChange: event => updateDraft({visibility: event.target.value})}, VISIBILITY_VALUES.map(value => h('option', {key: value, value}, t('visibility_' + value))))),
    h(StatusLine, {tone: 'neutral', 'data-testid': 'model-classification-edit-hint'}, t('editHint')),
    pending === 'save' || pending === 'restore'
      ? h(StatusLine, {tone: 'loading', 'data-testid': 'model-classification-edit-loading'}, t(pending === 'restore' ? 'restoring' : 'saving'))
      : null,
    notice !== null && notice.key === 'conflict'
      ? h(ActionGroup, {align: 'start'}, h(Button, {disabled: busy, busy: pending === 'reload', onClick: () => { void reload(true); }, 'data-testid': 'model-classification-reload'}, t('reloadLatest')))
      : null);

  const footer = step === 'edit' && editing !== null
    ? h(ActionGroup, null,
        h(Button, {variant: 'ghost', disabled: busy, onClick: cancelEdit, 'data-testid': 'model-classification-cancel'}, t('cancel')),
        editing.source === 'manual'
          ? h(Button, {variant: 'ghost', disabled: writesDisabled, busy: pending === 'restore', onClick: () => { void submit(null, 'restore'); }, 'data-testid': 'model-classification-restore'}, t('restoreAuto'))
          : null,
        h(Button, {variant: 'primary', disabled: writesDisabled, busy: pending === 'save', onClick: () => { void submit(draftTags(editing.draft), 'save'); }, 'data-testid': 'model-classification-save'}, t('save')))
    : step === 'list'
      ? h(ActionGroup, null, h(Button, {variant: 'ghost', onClick: close, 'data-testid': 'model-classification-close'}, t('close')))
      : undefined;

  const title = step === 'edit' && editing !== null ? say(t, 'editTitle', {name: editName}) : t('cardTitle');
  const description = step === 'edit' ? t('editDescription') : t('cardDescription');
  const body = step === 'edit' ? editBody : step === 'list' ? listBody : entryBody;

  return h('div', {className: 'omni-ui omni-ui-tokens', 'data-testid': 'model-classification-card'},
    h(SettingsCard, {title: title, description: description, footer: footer}, body));
}
