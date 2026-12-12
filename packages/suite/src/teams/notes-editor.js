/**
 * Structured environment notes management views and Drawers (ADR-119 / Batch 2).
 * Pure ES module using React.createElement and @omnisurge/dsh-ui only (zero JSX, zero inline style).
 */

import * as React from 'react';
import {
  ActionGroup,
  Badge,
  Banner,
  Button,
  CapsuleSwitch,
  Disclosure,
  Drawer,
  EmptyState,
  Field,
  FormGrid,
  ListGroup,
  ListRow,
  SearchInput,
  Select,
  Switch,
  TextArea,
  TextInput,
  showConfirm,
  showToast,
  useListGroupCollapse,
} from '@omnisurge/dsh-ui';
import limits from '../limits.json' with { type: 'json' };
import { DiagnosticDisclosure } from '../shared/DiagnosticDisclosure.js';
import { fillTemplate as fill } from '../shared/client-copy.js';

const h = React.createElement;
const NS_TOAST = 'omnisurge-agent-teams-notes';

const NOTE_KINDS = ['cli', 'path', 'convention', 'project'];
function tf(t, key, fallback) {
  const val = typeof t === 'function' ? t(key) : '';
  return typeof val === 'string' && val.length > 0 && val !== key ? val : fallback;
}

const FIELD_KEYS = [
  'purpose',
  'command',
  'use',
  'caveat',
  'path',
  'rule',
  'projectKey',
  'pointer',
  'connectionId',
];

const KIND_FIELD_KEYS = {
  cli: ['command', 'use', 'caveat'],
  path: ['path', 'purpose', 'connectionId'],
  convention: ['rule', 'connectionId'],
  project: ['projectKey', 'pointer', 'connectionId'],
};

const KIND_LABEL_KEYS = {
  server: 'notesKindServer',
  cli: 'notesKindCli',
  path: 'notesKindPath',
  convention: 'notesKindConvention',
  project: 'notesKindProject',
};

const ERROR_CODE_KEYS = new Map([
  ['ENVIRONMENT_NOTE_TOO_VERBOSE', 'notesErrTooVerbose'],
  ['ENVIRONMENT_NOTE_SECRET_REJECTED', 'notesErrSecretRejected'],
  ['ENVIRONMENT_NOTE_PIN_LIMIT', 'notesErrPinLimit'],
  ['ENVIRONMENT_NOTE_SSH_CONNECTION_UNKNOWN', 'notesErrSshConnectionUnknown'],
  ['ENVIRONMENT_NOTE_SERVER_RETIRED', 'notesErrServerRetired'],
  ['ENVIRONMENT_NOTE_NOISE_REJECTED', 'notesErrNoiseRejected'],
  ['ENVIRONMENT_NOTE_ACTIVE_LIMIT', 'notesErrActiveLimit'],
  ['ENVIRONMENT_NOTE_INVALID_FIELDS', 'notesErrInvalidFields'],
  ['ENVIRONMENT_NOTE_CONFLICT', 'notesErrConflict'],
  ['ENVIRONMENT_NOTE_SSH_SERVICE_UNAVAILABLE', 'notesErrSshServiceUnavailable'],
  ['ENVIRONMENT_NOTES_TOO_LARGE', 'notesTooLarge'],
]);

function resolveLimits(override) {
  return {
    maxSummaryChars: override?.maxNoteSummaryChars ?? limits.maxNoteSummaryChars ?? 120,
    maxBodyChars: override?.maxNoteBodyChars ?? limits.maxNoteBodyChars ?? 400,
    maxFieldChars: override?.maxNoteFieldChars ?? limits.maxNoteFieldChars ?? 160,
    maxPinnedNotes: override?.maxPinnedNotes ?? limits.maxPinnedNotes ?? 5,
    maxActiveNotes: override?.maxActiveNotes ?? limits.maxActiveNotes ?? 30,
    maxNotesBytes: override?.maxNotesBytes ?? limits.maxNotesBytes ?? 32768,
  };
}

function captureOpener(explicitTarget) {
  if (explicitTarget && typeof explicitTarget.focus === 'function') {
    return explicitTarget;
  }
  if (typeof document !== 'undefined' && document.activeElement && typeof document.activeElement.focus === 'function') {
    return document.activeElement;
  }
  return null;
}

function restoreOpenerFocus(opener) {
  if (opener !== null && opener !== undefined && opener.isConnected && !opener.disabled && typeof opener.focus === 'function') {
    opener.focus({ preventScroll: true });
  }
}

function extractFailureInfo(err) {
  if (!err || typeof err !== 'object') {
    const text = String(err ?? '');
    return { code: extractCodeFromText(text), raw: text };
  }
  const directCode = typeof err.code === 'string' && err.code.length > 0 ? err.code : null;
  const detailCode = err.details && typeof err.details.code === 'string' && err.details.code.length > 0 ? err.details.code : null;
  const raw = typeof err.raw === 'string' && err.raw.length > 0
    ? err.raw
    : (typeof err.detail === 'string' && err.detail.length > 0
      ? (directCode && err.detail !== directCode ? `${directCode}\n${err.detail}` : err.detail)
      : (typeof err.message === 'string' && err.message.length > 0 ? err.message : String(err)));
  const resolvedCode = detailCode ?? (directCode && ERROR_CODE_KEYS.has(directCode) ? directCode : null) ?? extractCodeFromText(raw) ?? directCode;
  return { code: resolvedCode, raw };
}

function extractCodeFromText(text) {
  for (const known of ERROR_CODE_KEYS.keys()) {
    if (text.includes(known)) return known;
  }
  return null;
}

function resolveErrorBanner(t, err, fallbackKey, resolvedLimits = resolveLimits()) {
  const { code, raw } = extractFailureInfo(err);
  const key = code !== null ? ERROR_CODE_KEYS.get(code) : undefined;
  const max = code === 'ENVIRONMENT_NOTES_TOO_LARGE'
    ? String(resolvedLimits.maxNotesBytes)
    : code === 'ENVIRONMENT_NOTE_ACTIVE_LIMIT'
      ? String(resolvedLimits.maxActiveNotes)
      : String(resolvedLimits.maxPinnedNotes);
  const sentence = key === undefined
    ? t(fallbackKey)
    : fill(tf(t, key, t(fallbackKey)), { max });
  return { sentence, raw: raw || code || '' };
}

function scopeDisplay(t, scope) {
  if (scope === 'global') return t('notesScopeGlobal');
  if (typeof scope === 'string' && scope.startsWith('project:')) {
    return fill(t('notesScopeProjectLabel'), { key: scope.slice('project:'.length) });
  }
  return String(scope || t('notesScopeGlobal'));
}

function kindDisplay(t, kind) {
  const key = KIND_LABEL_KEYS[kind];
  return key ? t(key) : String(kind || '');
}

function compareScopes(a, b) {
  if (a === b) return 0;
  if (a === 'global') return -1;
  if (b === 'global') return 1;
  return a.localeCompare(b);
}

function groupActiveEntries(entries) {
  const scopeMap = new Map();
  for (const entry of entries) {
    if (!entry || entry.status === 'historical') continue;
    const scope = typeof entry.scope === 'string' && entry.scope.length > 0 ? entry.scope : 'global';
    const kind = typeof entry.kind === 'string' && entry.kind.length > 0 ? entry.kind : 'convention';
    if (!scopeMap.has(scope)) scopeMap.set(scope, new Map());
    const kindMap = scopeMap.get(scope);
    if (!kindMap.has(kind)) kindMap.set(kind, []);
    kindMap.get(kind).push(entry);
  }
  const scopes = [...scopeMap.keys()].sort(compareScopes);
  return scopes.map((scope) => {
    const kindMap = scopeMap.get(scope);
    const orderedKinds = [
      ...NOTE_KINDS.filter((kind) => kindMap.has(kind)),
      ...[...kindMap.keys()].filter((kind) => !NOTE_KINDS.includes(kind)).sort(),
    ];
    return {
      scope,
      groups: orderedKinds.map((kind) => ({
        kind,
        entries: kindMap.get(kind),
      })),
    };
  });
}

function firstLine(text) {
  if (typeof text !== 'string') return '';
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

function entrySummaryText(t, entry) {
  if (typeof entry?.summary === 'string' && entry.summary.trim().length > 0) {
    return entry.summary.trim();
  }
  const fallback = firstLine(entry?.body) || firstLine(entry?.rawBlock);
  return fallback.length > 0 ? fallback : t('notesNoSummary');
}

function shouldSkipDuplicateMeta(token, entryName, summaryText) {
  const trimmed = typeof token === 'string' ? token.trim() : '';
  if (!trimmed) return true;
  const normToken = trimmed.toLowerCase();
  if (normToken === String(entryName ?? '').trim().toLowerCase()) return true;
  if (String(summaryText ?? '').trim().toLowerCase().includes(normToken)) return true;
  return false;
}

function isDanglingSshEntry(entry) {
  return typeof entry?.fields?.connectionId === 'string'
    && entry.fields.connectionId.trim().length > 0
    && entry?.sshLink?.known === false;
}

function entryMetaNode(t, entry, summaryText) {
  const tokens = [];
  const pushToken = (raw, mono = true, warn = false) => {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return;
    tokens.push({ text, mono, warn });
  };
  const fields = entry && entry.fields && typeof entry.fields === 'object' ? entry.fields : {};
  const normSummary = String(summaryText ?? '').trim().toLowerCase();
  if (entry?.kind === 'server') {
    if (typeof fields.connectionId === 'string' && fields.connectionId.trim().length > 0) {
      const sshText = `SSH: ${fields.connectionId.trim()}`;
      if (!normSummary.includes(sshText.toLowerCase())) {
        pushToken(sshText, true);
      }
    } else if (typeof fields.host === 'string' && fields.host.trim().length > 0) {
      const user = typeof fields.user === 'string' && fields.user.trim().length > 0 ? `${fields.user.trim()}@` : '';
      const port = typeof fields.port === 'string' && fields.port.trim().length > 0 ? `:${fields.port.trim()}` : '';
      const addr = `${user}${fields.host.trim()}${port}`;
      if (!shouldSkipDuplicateMeta(addr, entry.name, summaryText)) {
        pushToken(addr, true);
      }
    }
  } else if (entry?.kind === 'cli' && typeof fields.command === 'string') {
    if (!shouldSkipDuplicateMeta(fields.command, entry.name, summaryText)) {
      pushToken(fields.command, true);
    }
  } else if (entry?.kind === 'path' && typeof fields.path === 'string') {
    if (!shouldSkipDuplicateMeta(fields.path, entry.name, summaryText)) {
      pushToken(fields.path, true);
    }
  } else if (entry?.kind === 'project' && typeof fields.pointer === 'string') {
    if (!shouldSkipDuplicateMeta(fields.pointer, entry.name, summaryText)) {
      pushToken(fields.pointer, true);
    }
  }
  if (entry?.kind === 'path' || entry?.kind === 'convention' || entry?.kind === 'project') {
    const connId = typeof fields.connectionId === 'string' ? fields.connectionId.trim() : '';
    if (connId.length > 0) {
      const dangling = isDanglingSshEntry(entry);
      pushToken(
        dangling ? fill(t('notesSshMetaDangling'), { id: connId }) : `SSH: ${connId}`,
        true,
        dangling,
      );
    }
  }
  if (entry?.status === 'active' && isDanglingSshEntry(entry) && entry?.pinned === true) {
    pushToken(t('notesBadgePinned'), false, false);
  }
  if (entry?.status === 'historical' && typeof entry?.scope === 'string' && entry.scope.length > 0) {
    pushToken(scopeDisplay(t, entry.scope), false);
  }
  if (entry?.format === 'legacy' && entry?.pinned === true) {
    pushToken(t('notesLegacyMeta'), false);
  }
  if (tokens.length === 0) return undefined;
  if (tokens.length === 1 && !tokens[0].mono) return tokens[0].text;
  const children = [];
  tokens.forEach((item, index) => {
    if (index > 0) children.push(' · ');
    children.push(item.mono
      ? h('span', { key: `m-${index}`, className: item.warn ? 'omni-ui-monoTag omni-ui-monoTag--warn' : 'omni-ui-monoTag' }, item.text)
      : item.text);
  });
  return h(React.Fragment, null, ...children);
}

function entryBadge(t, entry) {
  if (entry?.kind === 'server') {
    return h(Badge, { tone: 'muted', 'data-testid': `notes-entry-badge-${entry.id}` }, t('notesBadgeServerRetired'));
  }
  if (entry?.status === 'historical') {
    return h(Badge, { tone: 'muted', 'data-testid': `notes-entry-badge-${entry.id}` }, t('notesStatusHistorical'));
  }
  if (isDanglingSshEntry(entry)) {
    return h(Badge, { tone: 'warn', 'data-testid': `notes-entry-badge-${entry.id}` }, t('notesBadgeSshDangling'));
  }
  if (entry?.pinned === true) {
    return h(Badge, { tone: 'ok', 'data-testid': `notes-entry-badge-${entry.id}` }, t('notesBadgePinned'));
  }
  if (entry?.format === 'legacy') {
    return h(Badge, { tone: 'muted', 'data-testid': `notes-entry-badge-${entry.id}` }, t('notesBadgeLegacy'));
  }
  return undefined;
}

/** Build initial form state for creating a new note (`null`) or editing an existing `EnvironmentNoteEntry`. */
export function createNoteFormState(entry) {
  const emptyFields = Object.fromEntries(FIELD_KEYS.map((key) => [key, '']));
  if (!entry || typeof entry !== 'object') {
    return {
      previousId: null,
      kind: 'cli',
      name: '',
      scopeType: 'global',
      scopeProjectKey: '',
      status: 'active',
      pinned: false,
      summary: '',
      body: '',
      fields: emptyFields,
    };
  }
  const rawScope = typeof entry.scope === 'string' && entry.scope.trim().length > 0 ? entry.scope.trim() : 'global';
  const isProjectScope = rawScope.startsWith('project:');
  const incomingFields = entry.fields && typeof entry.fields === 'object' ? entry.fields : {};
  const fields = { ...emptyFields };
  for (const key of FIELD_KEYS) {
    const val = incomingFields[key];
    fields[key] = typeof val === 'string' ? val : (typeof val === 'number' ? String(val) : '');
  }
  return {
    previousId: typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : null,
    kind: NOTE_KINDS.includes(entry.kind) ? entry.kind : 'convention',
    name: typeof entry.name === 'string' ? entry.name : '',
    scopeType: isProjectScope ? 'project' : 'global',
    scopeProjectKey: isProjectScope ? rawScope.slice('project:'.length) : '',
    status: entry.status === 'historical' ? 'historical' : 'active',
    pinned: entry.pinned === true,
    summary: typeof entry.summary === 'string' ? entry.summary : '',
    body: typeof entry.body === 'string' ? entry.body : '',
    fields,
  };
}

/** Return true when any editable field in the note form differs from its initial baseline. */
export function noteFormDirty(form, baseline) {
  if (!form || !baseline) return false;
  if (
    form.kind !== baseline.kind ||
    form.name !== baseline.name ||
    form.scopeType !== baseline.scopeType ||
    (form.scopeType === 'project' && form.scopeProjectKey !== baseline.scopeProjectKey) ||
    form.status !== baseline.status ||
    form.pinned !== baseline.pinned ||
    form.summary !== baseline.summary ||
    form.body !== baseline.body
  ) {
    return true;
  }
  const left = form.fields || {};
  const right = baseline.fields || {};
  return FIELD_KEYS.some((key) => (left[key] ?? '') !== (right[key] ?? ''));
}

/** Build the `EnvironmentNoteDraft` payload sent to `upsertEnvironmentNoteEntry(draft)`. */
export function buildNoteDraft(form) {
  const kind = NOTE_KINDS.includes(form?.kind) ? form.kind : 'convention';
  const rawFields = form?.fields && typeof form.fields === 'object' ? form.fields : {};
  const allowedKeys = KIND_FIELD_KEYS[kind] ?? [];
  const fields = {};
  for (const key of allowedKeys) {
    const val = typeof rawFields[key] === 'string' ? rawFields[key].trim() : '';
    if (val.length > 0) {
      fields[key] = val;
    }
  }
  const scopeType = form?.scopeType === 'project' ? 'project' : 'global';
  const scopeKey = typeof form?.scopeProjectKey === 'string' ? form.scopeProjectKey.trim() : '';
  const scope = scopeType === 'project' ? `project:${scopeKey}` : 'global';
  const draft = {
    ...(typeof form?.previousId === 'string' && form.previousId.length > 0 ? { previousId: form.previousId } : {}),
    kind,
    name: typeof form?.name === 'string' ? form.name.trim() : '',
    scope,
    status: form?.status === 'historical' ? 'historical' : 'active',
    pinned: form?.pinned === true,
    summary: typeof form?.summary === 'string' ? form.summary.trim() : '',
    fields,
  };
  const body = typeof form?.body === 'string' ? form.body.trim() : '';
  if (body.length > 0) {
    draft.body = body;
  }
  return draft;
}

/** Grouped structured view rendered above the raw Markdown fallback inside NotesCard. */
export function NotesStructuredView({
  t,
  entries = [],
  preamble = '',
  editingEntryId = null,
  busy = false,
  onAdd,
  onEdit,
  onDelete,
}) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const activeEntries = safeEntries.filter((entry) => entry && entry.status !== 'historical');
  const historicalEntries = safeEntries.filter((entry) => entry && entry.status === 'historical');
  const danglingActiveEntries = activeEntries.filter(isDanglingSshEntry);
  const preambleTrimmed = typeof preamble === 'string' ? preamble.trim() : '';
  const preambleBytes = preambleTrimmed.length > 0 ? new TextEncoder().encode(preambleTrimmed).length : 0;
  const showPreambleBanner = preambleBytes > 0 && safeEntries.length > 0;
  const [searchQuery, setSearchQuery] = React.useState('');
  const [kindFilter, setKindFilter] = React.useState('all');
  const hasActiveServer = activeEntries.some((entry) => entry && entry.kind === 'server');
  const effectiveKindFilter = kindFilter === 'server' && !hasActiveServer ? 'all' : kindFilter;
  const filterKinds = hasActiveServer ? [...NOTE_KINDS, 'server'] : NOTE_KINDS;
  const kindCounts = new Map();
  for (const entry of activeEntries) {
    const kind = typeof entry?.kind === 'string' && entry.kind.length > 0 ? entry.kind : 'convention';
    kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
  }
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredActiveEntries = activeEntries.filter((entry) => {
    if (effectiveKindFilter !== 'all' && entry.kind !== effectiveKindFilter) return false;
    if (!normalizedQuery) return true;
    const fields = entry && entry.fields && typeof entry.fields === 'object' ? Object.values(entry.fields) : [];
    const haystack = [
      entry.name,
      entry.summary,
      entry.body,
      entry.scope,
      ...fields,
    ].filter((value) => typeof value === 'string' && value.length > 0).join('\n').toLowerCase();
    return haystack.includes(normalizedQuery);
  });
  const scopeGroups = groupActiveEntries(filteredActiveEntries);
  const groupKeys = scopeGroups.flatMap(({ scope, groups }) => groups.map(({ kind }) => `${scope}:${kind}`));
  const collapse = useListGroupCollapse({
    groupKeys,
    defaultCollapsedKeys: [],
    searchActive: normalizedQuery.length > 0,
  });
  const filterOptions = [
    { id: 'all', label: fill(t('notesFilterAll'), { count: String(activeEntries.length) }) },
    ...filterKinds.map((kind) => ({
      id: kind,
      label: fill(t('notesKindFilterOption'), {
        label: kindDisplay(t, kind),
        count: String(kindCounts.get(kind) ?? 0),
      }),
    })),
  ];
  const renderRow = (entry, { allowInlineDelete = false } = {}) => {
    const isRetiredServer = entry?.kind === 'server';
    const summaryText = entrySummaryText(t, entry);
    const primaryAction = isRetiredServer
      ? null
      : h(Button, {
          key: 'edit',
          variant: 'ghost',
          size: 'sm',
          disabled: busy,
          'data-testid': `notes-entry-edit-${entry.id}`,
          onClick: (event) => onEdit?.(entry, event.currentTarget),
        }, t('notesEditEntry'));
    const deleteBtn = (allowInlineDelete || isRetiredServer) && typeof onDelete === 'function'
      ? h(Button, {
        key: 'delete',
        variant: 'danger-ghost',
        size: 'sm',
        disabled: busy,
        'data-testid': `notes-entry-delete-${entry.id}`,
        onClick: (event) => onDelete(entry, event.currentTarget),
      }, t('notesDeleteAction'))
      : null;
    return h(ListRow, {
      key: entry.id,
      'data-testid': `notes-entry-${entry.id}`,
      selected: !isRetiredServer && editingEntryId === entry.id,
      title: entry.name,
      badge: entryBadge(t, entry),
      description: summaryText,
      meta: entryMetaNode(t, entry, summaryText),
      actions: h(ActionGroup, { danger: deleteBtn }, primaryAction),
    });
  };

  return h('section', { className: 'omni-ui-stack', 'data-testid': 'notes-structured-view' },
    h('div', { className: 'omni-ui-actionGroup omni-ui-actionGroup--align-between', 'data-testid': 'notes-structured-header' },
      h('p', { className: 'omni-ui-hint', 'data-testid': 'notes-structured-count' },
        fill(t('notesStructuredCount'), {
          active: String(activeEntries.length),
          historical: String(historicalEntries.length),
        })),
      h(ActionGroup, null,
        h(Button, {
          variant: 'primary',
          size: 'sm',
          disabled: busy,
          'data-testid': 'notes-add-entry',
          onClick: (event) => onAdd?.(event.currentTarget),
        }, t('notesAddEntry')))),
    danglingActiveEntries.length > 0
      ? h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'notes-dangling-ssh-banner' },
          h('p', null, fill(t('notesDanglingSshBanner'), {
            count: String(danglingActiveEntries.length),
            example: String(danglingActiveEntries[0].fields?.connectionId ?? ''),
          })))
      : null,
    showPreambleBanner
      ? h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'notes-preamble-banner' },
          h('p', null, fill(t('notesPreambleBanner'), { bytes: String(preambleBytes) })))
      : null,
    activeEntries.length > 0
      ? h('div', { className: 'omni-ui-filterBar', 'data-testid': 'notes-filter-bar' },
          h(SearchInput, {
            value: searchQuery,
            placeholder: t('notesSearchPlaceholder'),
            'aria-label': t('notesSearchPlaceholder'),
            'data-testid': 'notes-search-input',
            onChange: (event) => setSearchQuery(event.target.value),
          }),
          h('div', { className: 'omni-ui-filterRow' },
            h('div', { 'data-testid': 'notes-kind-filter' },
              h(CapsuleSwitch, {
                value: effectiveKindFilter,
                options: filterOptions,
                'aria-label': t('notesFieldKind'),
                onChange: (id) => setKindFilter(id),
              })),
            groupKeys.length >= 2 && normalizedQuery.length === 0
              ? h(Button, {
                  variant: 'ghost',
                  size: 'sm',
                  'data-testid': 'notes-toggle-all',
                  onClick: () => (collapse.anyExpanded ? collapse.collapseAll() : collapse.expandAll()),
                }, collapse.anyExpanded ? t('notesCollapseAll') : t('notesExpandAll'))
              : null))
      : null,
    safeEntries.length === 0
      ? h(EmptyState, {
          surface: 'inline',
          align: 'start',
          title: t('notesEmptyTitle'),
          description: t('notesEmptyDesc'),
          'data-testid': 'notes-structured-empty',
        })
      : activeEntries.length === 0
        ? h('p', { className: 'omni-ui-hint', 'data-testid': 'notes-active-empty' }, t('notesActiveEmpty'))
        : scopeGroups.length === 0
          ? h(EmptyState, {
              surface: 'inline',
              align: 'start',
              title: t('notesFilterEmptyTitle'),
              description: t('notesFilterEmptyDesc'),
              'data-testid': 'notes-filter-empty',
              action: h(Button, {
                variant: 'ghost',
                size: 'sm',
                'data-testid': 'notes-filter-clear',
                onClick: () => { setSearchQuery(''); setKindFilter('all'); },
              }, t('notesClearFilter')),
            })
          : scopeGroups.map(({ scope, groups }) => {
              const scopeCount = groups.reduce((acc, item) => acc + item.entries.length, 0);
              return h('section', {
                key: scope,
                className: 'omni-ui-scopeSection',
                'data-testid': `notes-scope-${scope}`,
              },
              h('div', { className: 'omni-ui-scopeHeader' },
                h('span', { className: 'omni-ui-scopeTitle', 'data-testid': `notes-scope-label-${scope}` }, scopeDisplay(t, scope)),
                h('span', { className: 'omni-ui-countPill', 'data-testid': `notes-scope-count-${scope}` }, String(scopeCount))),
              groups.map(({ kind, entries: kindEntries }) => {
                const groupKey = `${scope}:${kind}`;
                return h(ListGroup, {
                  key: kind,
                  collapsible: true,
                  collapsed: collapse.isCollapsed(groupKey),
                  onCollapsedChange: (c) => collapse.setCollapsed(groupKey, c),
                  count: kindEntries.length,
                  title: kindDisplay(t, kind),
                  titleTestId: `notes-kind-label-${scope}-${kind}`,
                  'data-testid': `notes-group-${scope}-${kind}`,
                },
                h('ul', {
                  className: 'omni-ui-list omni-ui-list--flush',
                  'data-testid': `notes-list-${scope}-${kind}`,
                }, kindEntries.map((entry) => renderRow(entry))));
              }));
            }),
    historicalEntries.length > 0
      ? h(Disclosure, {
          'data-testid': 'notes-historical-disclosure',
          defaultOpen: false,
          title: fill(t('notesHistoricalTitle'), { count: String(historicalEntries.length) }),
          meta: t('notesHistoricalNotLoaded'),
        },
        h('ul', {
          className: 'omni-ui-list omni-ui-list--flush',
          'data-testid': 'notes-historical-list',
        }, historicalEntries.map((entry) => renderRow(entry, { allowInlineDelete: true }))))
      : null);
}

/** Create/Edit Drawer for a single structured environment note entry. Mounts Drawer only when open. */
export function NotesEntryDrawer({
  open,
  t,
  entry = null,
  sshConnections = undefined,
  returnFocusTo = null,
  limits: limitsOverride,
  onClose,
  onSaved,
  onDeleted,
  saveEntry,
  deleteEntry,
}) {
  const resolvedLimits = React.useMemo(() => resolveLimits(limitsOverride), [limitsOverride]);
  const [baseline, setBaseline] = React.useState(() => createNoteFormState(entry));
  const [form, setForm] = React.useState(() => createNoteFormState(entry));
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [submitIssue, setSubmitIssue] = React.useState(null);

  const openerRef = React.useRef(null);
  const wasOpenRef = React.useRef(false);
  const lastEntryIdRef = React.useRef(null);
  const confirmRef = React.useRef(null);
  const unmountedRef = React.useRef(false);

  React.useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (confirmRef.current !== null) {
        confirmRef.current.close();
        confirmRef.current = null;
      }
    };
  }, []);

  const currentEntryId = entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : null;

  React.useEffect(() => {
    if (open) {
      const openingFresh = !wasOpenRef.current;
      const entryChanged = lastEntryIdRef.current !== currentEntryId;
      if (openingFresh) {
        openerRef.current = captureOpener(returnFocusTo);
      }
      wasOpenRef.current = true;
      lastEntryIdRef.current = currentEntryId;
      if (openingFresh || entryChanged) {
        const initial = createNoteFormState(entry);
        setBaseline(initial);
        setForm(initial);
        setSubmitIssue(null);
        setSaving(false);
        setDeleting(false);
      }
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    lastEntryIdRef.current = null;
    if (confirmRef.current !== null) {
      confirmRef.current.close();
      confirmRef.current = null;
    }
    const opener = openerRef.current;
    openerRef.current = null;
    restoreOpenerFocus(opener);
  }, [open, currentEntryId, entry, returnFocusTo]);

  if (!open || entry?.kind === 'server') return null;

  const isEdit = entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.length > 0;
  const submitting = saving || deleting;
  const dirty = noteFormDirty(form, baseline);
  const summaryLen = form.summary.length;
  const bodyLen = form.body.length;
  const summaryOver = summaryLen > resolvedLimits.maxSummaryChars;
  const bodyOver = bodyLen > resolvedLimits.maxBodyChars;
  const activeFieldKeys = KIND_FIELD_KEYS[form.kind] ?? [];
  const fieldOver = activeFieldKeys.some((key) => (form.fields[key] ?? '').length > resolvedLimits.maxFieldChars);
  const localBlocked = summaryOver || bodyOver || fieldOver;

  const updateForm = (key, value) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setSubmitIssue(null);
  };

  const updateField = (key, value) => {
    setForm((prev) => ({ ...prev, fields: { ...prev.fields, [key]: value } }));
    setSubmitIssue(null);
  };

  const requestClose = () => {
    if (submitting) return;
    if (!dirty) {
      onClose?.();
      return;
    }
    if (confirmRef.current !== null) confirmRef.current.close();
    confirmRef.current = showConfirm({
      title: t('notesUnsavedTitle'),
      text: t('notesUnsavedText'),
      cancelLabel: t('notesKeepEditing'),
      confirmLabel: t('notesDiscardChanges'),
      tone: 'danger',
      onCancel: () => {
        confirmRef.current = null;
      },
      onConfirm: () => {
        confirmRef.current = null;
        onClose?.();
      },
    });
  };

  const handleSave = async () => {
    if (submitting || localBlocked) return;
    setSubmitIssue(null);
    setSaving(true);
    try {
      const draft = buildNoteDraft(form);
      const res = await saveEntry?.(draft);
      if (unmountedRef.current) return;
      await onSaved?.(res);
      if (unmountedRef.current) return;
      showToast({
        kind: NS_TOAST,
        text: fill(t('notesEntrySavedToast'), { name: draft.name || entry?.name || '' }),
        tone: 'ok',
        closeLabel: t('closeToast'),
      });
      onClose?.();
    } catch (err) {
      if (!unmountedRef.current) {
        setSubmitIssue(resolveErrorBanner(t, err, 'notesEntrySaveFailed', resolvedLimits));
      }
    } finally {
      if (!unmountedRef.current) setSaving(false);
    }
  };

  const handleDeleteClick = () => {
    if (submitting || !isEdit) return;
    const targetId = entry.id;
    const targetName = entry.name || targetId;
    if (confirmRef.current !== null) confirmRef.current.close();
    confirmRef.current = showConfirm({
      title: t('notesDeleteConfirmTitle'),
      text: fill(t('notesDeleteConfirmText'), { name: targetName }),
      cancelLabel: t('cancel'),
      confirmLabel: t('notesDeleteAction'),
      tone: 'danger',
      onCancel: () => {
        confirmRef.current = null;
      },
      onConfirm: async () => {
        confirmRef.current = null;
        setDeleting(true);
        setSubmitIssue(null);
        try {
          const res = await deleteEntry?.(targetId);
          if (unmountedRef.current) return;
          await onDeleted?.(res);
          if (unmountedRef.current) return;
          showToast({
            kind: NS_TOAST,
            text: fill(t('notesEntryDeletedToast'), { name: targetName }),
            tone: 'neutral',
            closeLabel: t('closeToast'),
          });
          onClose?.();
        } catch (err) {
          if (!unmountedRef.current) {
            setSubmitIssue(resolveErrorBanner(t, err, 'notesEntryDeleteFailed', resolvedLimits));
          }
        } finally {
          if (!unmountedRef.current) setDeleting(false);
        }
      },
    });
  };

  const fieldError = (key) => ((form.fields[key] ?? '').length > resolvedLimits.maxFieldChars
    ? fill(t('notesFieldTooLong'), { max: String(resolvedLimits.maxFieldChars) })
    : undefined);

  const renderKindFields = () => {
    if (form.kind === 'cli') {
      return h('div', { className: 'omni-ui-stack', 'data-testid': 'notes-kind-fields' },
        h(Field, { label: t('notesFieldCommand'), required: true, error: fieldError('command') },
          h(TextInput, {
            value: form.fields.command,
            className: 'omni-ui-mono',
            disabled: submitting,
            'data-testid': 'notes-field-command',
            onChange: (event) => updateField('command', event.target.value),
          })),
        h(Field, { label: t('notesFieldUse'), required: true, error: fieldError('use') },
          h(TextInput, {
            value: form.fields.use,
            disabled: submitting,
            'data-testid': 'notes-field-use',
            onChange: (event) => updateField('use', event.target.value),
          })),
        h(Field, { label: t('notesFieldCaveat'), optionalLabel: t('notesOptional'), error: fieldError('caveat') },
          h(TextInput, {
            value: form.fields.caveat,
            disabled: submitting,
            'data-testid': 'notes-field-caveat',
            onChange: (event) => updateField('caveat', event.target.value),
          })));
    }
    if (form.kind === 'path') {
      return h('div', { className: 'omni-ui-stack', 'data-testid': 'notes-kind-fields' },
        h(Field, { label: t('notesFieldPath'), required: true, error: fieldError('path') },
          h(TextInput, {
            value: form.fields.path,
            className: 'omni-ui-mono',
            disabled: submitting,
            'data-testid': 'notes-field-path',
            onChange: (event) => updateField('path', event.target.value),
          })),
        h(Field, { label: t('notesFieldPurpose'), required: true, error: fieldError('purpose') },
          h(TextInput, {
            value: form.fields.purpose,
            disabled: submitting,
            'data-testid': 'notes-field-purpose',
            onChange: (event) => updateField('purpose', event.target.value),
          })));
    }
    if (form.kind === 'project') {
      return h('div', { className: 'omni-ui-stack', 'data-testid': 'notes-kind-fields' },
        h(Field, { label: t('notesFieldProjectKey'), required: true, error: fieldError('projectKey') },
          h(TextInput, {
            value: form.fields.projectKey,
            className: 'omni-ui-mono',
            disabled: submitting,
            'data-testid': 'notes-field-projectKey',
            onChange: (event) => updateField('projectKey', event.target.value),
          })),
        h(Field, { label: t('notesFieldPointer'), required: true, error: fieldError('pointer') },
          h(TextInput, {
            value: form.fields.pointer,
            disabled: submitting,
            'data-testid': 'notes-field-pointer',
            onChange: (event) => updateField('pointer', event.target.value),
          })));
    }
    return h('div', { className: 'omni-ui-stack', 'data-testid': 'notes-kind-fields' },
      h(Field, { label: t('notesFieldRule'), required: true, error: fieldError('rule') },
        h(TextInput, {
          value: form.fields.rule,
          disabled: submitting,
          'data-testid': 'notes-field-rule',
          onChange: (event) => updateField('rule', event.target.value),
        })));
  };

  const renderConnectionField = () => {
    if (form.kind !== 'path' && form.kind !== 'convention' && form.kind !== 'project') {
      return null;
    }
    const hasSshCatalog = Array.isArray(sshConnections);
    const validSshList = hasSshCatalog ? sshConnections : [];
    const selectedSsh = typeof form.fields.connectionId === 'string' ? form.fields.connectionId.trim() : '';
    const knownIds = new Set(validSshList.map((conn) => conn.id));
    const entryWasDangling = entry?.sshLink?.known === false
      && typeof entry?.fields?.connectionId === 'string'
      && entry.fields.connectionId.trim() === selectedSsh;
    const isDangling = selectedSsh.length > 0 && ((hasSshCatalog && !knownIds.has(selectedSsh)) || entryWasDangling);
    const keepUnlisted = selectedSsh.length > 0 && !isDangling && !knownIds.has(selectedSsh);
    return h(React.Fragment, null,
      isDangling
        ? h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'notes-ssh-dangling-banner' },
            h('p', null, fill(t('notesSshDanglingDrawerBanner'), { id: selectedSsh })))
        : null,
      h(Field, {
        label: t('notesFieldConnectionId'),
        optionalLabel: t('notesOptional'),
        hint: t('notesFieldConnectionIdHint'),
      },
      h(Select, {
        value: selectedSsh,
        disabled: submitting,
        'aria-invalid': isDangling ? 'true' : undefined,
        'data-testid': 'notes-field-connectionId',
        onChange: (event) => updateField('connectionId', event.target.value),
      },
      h('option', { value: '' }, t('notesSshNoneOption')),
      isDangling
        ? h('option', { value: selectedSsh, disabled: true }, fill(t('notesSshDanglingOption'), { id: selectedSsh }))
        : null,
      keepUnlisted
        ? h('option', { value: selectedSsh }, selectedSsh)
        : null,
      validSshList.map((conn) => h('option', { key: conn.id, value: conn.id }, `${conn.label}（${conn.id}）`)))));
  };

  return h(Drawer, {
    open: true,
    size: 'lg',
    placement: 'right',
    onClose: requestClose,
    title: isEdit ? fill(t('notesDrawerEditTitle'), { name: entry.name || '' }) : t('notesDrawerAddTitle'),
    description: t('notesDrawerDesc'),
    eyebrow: t('notesTitle'),
    badge: h('span', { hidden: !dirty, 'data-testid': 'notes-entry-unsaved-badge' },
      h(Badge, { tone: 'warn' }, t('notesUnsavedBadge'))),
    closeLabel: t('notesCloseDrawer'),
    dismissible: !submitting,
    busy: submitting,
    'data-testid': 'notes-entry-drawer',
    footerNotice: submitIssue !== null
      ? h(Banner, { tone: 'err', role: 'alert', 'data-testid': 'notes-entry-error' },
          h('div', { className: 'omni-ui-stack' },
            h('p', null, submitIssue.sentence),
            submitIssue.raw
              ? h(DiagnosticDisclosure, {
                  testId: 'notes-entry-error-raw',
                  title: t('rawDetails'),
                  text: submitIssue.raw,
                })
              : null))
      : undefined,
    footer: h(ActionGroup, { align: 'between' },
      isEdit
        ? h(Button, {
            variant: 'danger',
            disabled: submitting,
            'data-testid': 'notes-entry-delete',
            onClick: handleDeleteClick,
          }, t('notesDeleteAction'))
        : h('span', null),
      h(ActionGroup, null,
        h(Button, {
          variant: 'ghost',
          disabled: submitting,
          'data-testid': 'notes-entry-cancel',
          onClick: requestClose,
        }, t('cancel')),
        h(Button, {
          variant: 'primary',
          busy: saving,
          disabled: submitting || localBlocked,
          'data-testid': 'notes-entry-save',
          onClick: () => void handleSave(),
        }, saving ? t('saving') : t('save')))),
  },
  h('div', { className: 'omni-ui-stack' },
    h(FormGrid, { columns: '2' },
      h(Field, { label: t('notesFieldKind'), required: true },
        h(Select, {
          value: form.kind,
          disabled: submitting,
          'data-testid': 'notes-field-kind',
          onChange: (event) => updateForm('kind', event.target.value),
        }, NOTE_KINDS.map((kind) => h('option', { key: kind, value: kind }, kindDisplay(t, kind))))),
      h(Field, { label: t('notesFieldName'), required: true },
        h(TextInput, {
          value: form.name,
          placeholder: t('notesFieldNamePlaceholder'),
          disabled: submitting,
          'data-testid': 'notes-field-name',
          onChange: (event) => updateForm('name', event.target.value),
        }))),
    h(Field, { label: t('notesFieldScope') },
      h('div', { 'data-testid': 'notes-field-scope' },
        h(CapsuleSwitch, {
          options: [
            { id: 'global', label: t('notesScopeGlobal') },
            { id: 'project', label: t('notesScopeProject') },
          ],
          value: form.scopeType,
          disabled: submitting,
          'aria-label': t('notesFieldScope'),
          onChange: (value) => updateForm('scopeType', value),
        }))),
    form.scopeType === 'project'
      ? h(Field, {
          label: t('notesFieldProjectKey'),
          required: true,
          hint: t('notesFieldProjectKeyHint'),
        },
        h(TextInput, {
          value: form.scopeProjectKey,
          className: 'omni-ui-mono',
          placeholder: 'my-project',
          disabled: submitting,
          'data-testid': 'notes-field-scope-project',
          onChange: (event) => updateForm('scopeProjectKey', event.target.value),
        }))
      : null,
    h(FormGrid, { columns: '2' },
      h(Field, { label: t('notesFieldStatus') },
        h(Select, {
          value: form.status,
          disabled: submitting,
          'data-testid': 'notes-field-status',
          onChange: (event) => updateForm('status', event.target.value),
        },
        h('option', { value: 'active' }, t('notesStatusActive')),
        h('option', { value: 'historical' }, t('notesStatusHistorical')))),
      h('div', { className: 'omni-ui-stack' },
        h(Switch, {
          align: 'between',
          label: t('notesPinnedLabel'),
          description: fill(t('notesPinnedDesc'), { max: String(resolvedLimits.maxPinnedNotes) }),
          checked: form.pinned,
          disabled: submitting,
          'data-testid': 'notes-field-pinned',
          onChange: (event) => updateForm('pinned', event.target.checked),
        }))),
    h(Field, {
      label: t('notesFieldSummary'),
      required: true,
      hint: fill(t('notesFieldSummaryHint'), { max: String(resolvedLimits.maxSummaryChars) }),
      error: summaryOver ? fill(t('notesSummaryOverLimit'), { max: String(resolvedLimits.maxSummaryChars) }) : undefined,
      counter: h('span', {
        className: summaryOver ? 'omni-ui-notesCountOver' : undefined,
        'data-testid': 'notes-summary-count',
      }, `${String(summaryLen)} / ${String(resolvedLimits.maxSummaryChars)}`),
    },
    h(TextInput, {
      value: form.summary,
      disabled: submitting,
      'aria-invalid': summaryOver ? 'true' : undefined,
      'data-testid': 'notes-field-summary',
      onChange: (event) => updateForm('summary', event.target.value),
    })),
    renderKindFields(),
    renderConnectionField(),
    h(Field, {
      label: t('notesFieldBody'),
      optionalLabel: t('notesOptional'),
      hint: fill(t('notesFieldBodyHint'), { max: String(resolvedLimits.maxBodyChars) }),
      error: bodyOver ? fill(t('notesBodyOverLimit'), { max: String(resolvedLimits.maxBodyChars) }) : undefined,
      counter: h('span', {
        className: bodyOver ? 'omni-ui-notesCountOver' : undefined,
        'data-testid': 'notes-body-count',
      }, `${String(bodyLen)} / ${String(resolvedLimits.maxBodyChars)}`),
    },
    h(TextArea, {
      rows: 4,
      value: form.body,
      disabled: submitting,
      'aria-invalid': bodyOver ? 'true' : undefined,
      'data-testid': 'notes-field-body',
      onChange: (event) => updateForm('body', event.target.value),
    }))));
}
