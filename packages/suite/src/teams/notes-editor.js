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
const MIGRATION_ACTIONS = [
  'keep',
  'convert-to-convention',
  'convert-to-path',
  'move-to-project-docs',
  'migrate-to-ssh',
  'archive',
  'delete',
];

const REASON_CODE_KEYS = new Map([
  ['SERVER_RETIRED_SSH_CANDIDATE', ['notesMigrationReasonSshCandidate', 'kind=server is retired in favor of SSH Connections; migrate directly to SSH.']],
  ['SERVER_RETIRED_SSH_MATCH', ['notesMigrationReasonSshMatch', 'Matches existing SSH connection; confirm migration to remove duplicate server note.']],
  ['SERVER_RETIRED_HISTORICAL', ['notesMigrationReasonServerHistorical', 'Historical retired server note without complete SSH address fields; archive or delete.']],
  ['SERVER_RETIRED_NO_SSH_FIELDS', ['notesMigrationReasonServerNoSsh', 'Retired server category; complete SSH fields to migrate or convert to convention.']],
  ['LEGACY_HISTORICAL', ['notesMigrationReasonLegacyHistorical', 'Historical record details; archive as historical convention.']],
  ['LEGACY_PROJECT_OR_LONG', ['notesMigrationReasonLegacyProject', 'Project-specific or lengthy text belongs in project docs.']],
  ['LEGACY_OVER_BLOCK_BYTES', ['notesMigrationReasonLegacyOverBytes', 'Formatted entry exceeds the 900-byte single-note limit; move to project docs or archive.']],
  ['LEGACY_REUSABLE_V2', ['notesMigrationReasonLegacyKeep', 'Reusable cross-project fact suitable for keeping as structured format.']],
]);

function tf(t, key, fallback) {
  const val = typeof t === 'function' ? t(key) : '';
  return typeof val === 'string' && val.length > 0 && val !== key ? val : fallback;
}

function migrationReasonText(t, item) {
  if (item && typeof item.reasonCode === 'string') {
    const entry = REASON_CODE_KEYS.get(item.reasonCode);
    if (entry) return tf(t, entry[0], item.reason || entry[1]);
  }
  return item?.reason || undefined;
}

function defaultSshDraftForItem(item) {
  const suggested = item?.sshCandidate?.suggestedDraft;
  return {
    id: typeof suggested?.id === 'string' ? suggested.id : '',
    label: typeof suggested?.label === 'string' ? suggested.label : String(item?.name ?? ''),
    host: typeof suggested?.host === 'string' ? suggested.host : '',
    port: typeof suggested?.port === 'number' && Number.isFinite(suggested.port) ? String(suggested.port) : '22',
    user: typeof suggested?.user === 'string' ? suggested.user : '',
    purpose: typeof suggested?.purpose === 'string' ? suggested.purpose : String(item?.preview ?? item?.name ?? ''),
  };
}

function defaultActionForItem(item) {
  const rec = item?.recommendedAction;
  if (MIGRATION_ACTIONS.includes(rec) && !(item?.kind === 'server' && rec === 'keep')) {
    return rec;
  }
  if (item?.kind === 'server') {
    return item?.sshCandidate?.canCreate ? 'migrate-to-ssh' : 'convert-to-convention';
  }
  return 'keep';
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
  ['ENVIRONMENT_NOTE_SSH_INVALID_DRAFT', 'notesErrSshInvalidDraft'],
  ['ENVIRONMENT_NOTE_SSH_CREATE_FAILED', 'notesErrSshCreateFailed'],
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
  const failedEntryId = typeof err.failedEntryId === 'string' && err.failedEntryId.length > 0 ? err.failedEntryId : null;
  const failedEntryName = typeof err.failedEntryName === 'string' && err.failedEntryName.length > 0 ? err.failedEntryName : null;
  return { code: resolvedCode, raw, failedEntryId, failedEntryName };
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
  legacyCount,
  retiredServerCount,
  migrationNeededCount,
  editingEntryId = null,
  busy = false,
  onAdd,
  onEdit,
  onDelete,
  onOpenMigration,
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
  const computedLegacyCount = safeEntries.filter((entry) => entry && entry.format === 'legacy').length;
  const computedRetiredServerCount = safeEntries.filter((entry) => entry && entry.kind === 'server').length;
  const deduplicatedEntriesCount = safeEntries.length > 0
    ? safeEntries.filter((entry) => entry && (entry.format === 'legacy' || entry.kind === 'server')).length
    : null;
  const effectiveLegacyCount = typeof legacyCount === 'number' ? legacyCount : computedLegacyCount;
  const effectiveRetiredServerCount = typeof retiredServerCount === 'number' ? retiredServerCount : computedRetiredServerCount;
  const hasMigrationNeeded =
    (typeof migrationNeededCount === 'number' && migrationNeededCount > 0)
    || effectiveLegacyCount > 0
    || effectiveRetiredServerCount > 0;
  const migrationBannerCount = typeof migrationNeededCount === 'number'
    ? migrationNeededCount
    : (deduplicatedEntriesCount !== null ? deduplicatedEntriesCount : effectiveLegacyCount + effectiveRetiredServerCount);

  const renderRow = (entry, { allowInlineDelete = false } = {}) => {
    const isRetiredServer = entry?.kind === 'server';
    const summaryText = entrySummaryText(t, entry);
    const primaryAction = isRetiredServer
      ? h(Button, {
          key: 'migrate',
          variant: 'ghost',
          size: 'sm',
          disabled: busy,
          'data-testid': `notes-entry-migrate-${entry.id}`,
          onClick: (event) => onOpenMigration?.(event.currentTarget),
        }, t('notesEntryMigrateAction'))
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
    hasMigrationNeeded
      ? h(Banner, { tone: 'warn', role: 'status', 'data-testid': 'notes-migration-banner' },
          h('p', null, fill(t('notesMigrationBanner'), { count: String(migrationBannerCount) })),
          h(ActionGroup, { align: 'start' },
            h(Button, {
              variant: 'default',
              size: 'sm',
              disabled: busy,
              'data-testid': 'notes-open-migration',
              onClick: (event) => onOpenMigration?.(event.currentTarget),
            }, t('notesOpenMigration'))))
      : null,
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

/** Legacy notes migration wizard Drawer. Mounts Drawer only when open. */
export function NotesMigrationDrawer({
  open,
  t,
  returnFocusTo = null,
  onClose,
  onApplied,
  previewMigration,
  applyMigration,
}) {
  const [phase, setPhase] = React.useState('loading');
  const [items, setItems] = React.useState([]);
  const [decisions, setDecisions] = React.useState({});
  const [sshDrafts, setSshDrafts] = React.useState({});
  const [issue, setIssue] = React.useState(null);
  const [applying, setApplying] = React.useState(false);
  const [failedHighlightId, setFailedHighlightId] = React.useState(null);

  const openerRef = React.useRef(null);
  const wasOpenRef = React.useRef(false);
  const seqRef = React.useRef(0);
  const listRef = React.useRef(null);
  const unmountedRef = React.useRef(false);
  const previewMigrationRef = React.useRef(previewMigration);
  previewMigrationRef.current = previewMigration;
  const tRef = React.useRef(t);
  tRef.current = t;
  const returnFocusToRef = React.useRef(returnFocusTo);
  returnFocusToRef.current = returnFocusTo;

  React.useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const clearEntryError = React.useCallback((entryId) => {
    setFailedHighlightId((prev) => (prev === entryId ? null : prev));
    setIssue((prev) => (prev && prev.failedEntryId === entryId ? null : prev));
  }, []);

  const locateFailedEntry = React.useCallback((targetId) => {
    if (!targetId) return;
    setFailedHighlightId(targetId);
    const testId = `notes-migration-item-${targetId}`;
    let rowEl = null;
    const listEl = listRef.current;
    if (listEl && listEl.children) {
      for (const child of listEl.children) {
        if (child && typeof child.getAttribute === 'function' && child.getAttribute('data-testid') === testId) {
          rowEl = child;
          break;
        }
      }
    }
    if (!rowEl && typeof document !== 'undefined') {
      for (const el of document.querySelectorAll('[data-testid]')) {
        if (el.getAttribute('data-testid') === testId) {
          rowEl = el;
          break;
        }
      }
    }
    if (!rowEl) return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    rowEl.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' });
    const selectTestId = `notes-migration-action-${targetId}`;
    let selectEl = null;
    for (const candidate of rowEl.querySelectorAll?.('select, [data-testid]') ?? []) {
      if (candidate.getAttribute?.('data-testid') === selectTestId) {
        selectEl = candidate;
        break;
      }
    }
    if (!selectEl && typeof rowEl.querySelector === 'function') {
      selectEl = rowEl.querySelector('select');
    }
    if (selectEl && typeof selectEl.focus === 'function') {
      selectEl.focus({ preventScroll: true });
    }
  }, []);

  const loadPreview = React.useCallback(async () => {
    const seq = (seqRef.current += 1);
    setPhase('loading');
    setIssue(null);
    setFailedHighlightId(null);
    try {
      const res = await previewMigrationRef.current?.();
      if (unmountedRef.current || seqRef.current !== seq) return;
      if (!res || res.available === false) {
        setPhase('failed');
        setIssue({
          sentence: tRef.current('notesMigrationPreviewFailed'),
          raw: String(res?.code ?? 'ENVIRONMENT_NOTES_UNREADABLE'),
        });
        return;
      }
      const nextItems = Array.isArray(res.items) ? res.items : [];
      const initialDecisions = {};
      const initialSshDrafts = {};
      for (const item of nextItems) {
        if (!item || typeof item.id !== 'string') continue;
        initialDecisions[item.id] = defaultActionForItem(item);
        if (item.kind === 'server') {
          initialSshDrafts[item.id] = defaultSshDraftForItem(item);
        }
      }
      setItems(nextItems);
      setDecisions(initialDecisions);
      setSshDrafts(initialSshDrafts);
      setPhase('ready');
    } catch (err) {
      if (unmountedRef.current || seqRef.current !== seq) return;
      setPhase('failed');
      setIssue({
        sentence: tRef.current('notesMigrationPreviewFailed'),
        raw: extractFailureInfo(err).raw,
      });
    }
  }, []);

  React.useEffect(() => {
    if (open) {
      if (!wasOpenRef.current) {
        openerRef.current = captureOpener(returnFocusToRef.current);
        wasOpenRef.current = true;
        void loadPreview();
      }
      return;
    }
    if (!wasOpenRef.current) return;
    wasOpenRef.current = false;
    seqRef.current += 1;
    setApplying(false);
    setFailedHighlightId(null);
    const opener = openerRef.current;
    openerRef.current = null;
    restoreOpenerFocus(opener);
  }, [open, loadPreview]);

  if (!open) return null;

  const requestClose = () => {
    if (applying) return;
    onClose?.();
  };

  const handleApply = async () => {
    if (applying || phase !== 'ready' || items.length === 0) return;
    setApplying(true);
    setIssue(null);
    setFailedHighlightId(null);
    const payload = items.map((item) => {
      const action = decisions[item.id] ?? defaultActionForItem(item);
      const entry = {
        id: item.id,
        action,
        ...(typeof item.scope === 'string' && item.scope.startsWith('project:') ? { targetScope: item.scope } : {}),
      };
      if (action === 'migrate-to-ssh') {
        const draft = sshDrafts[item.id] ?? defaultSshDraftForItem(item);
        const suggested = item?.sshCandidate?.suggestedDraft;
        const parsedPort = Number.parseInt(String(draft.port ?? '').trim(), 10);
        const unchangedId = suggested
          && suggested.label === String(draft.label ?? '').trim()
          && suggested.host === String(draft.host ?? '').trim()
          && !item?.sshCandidate?.matchedExisting
          && typeof suggested.id === 'string' && suggested.id.length > 0;
        entry.sshDraft = {
          ...(unchangedId ? { id: suggested.id } : {}),
          label: String(draft.label ?? '').trim(),
          host: String(draft.host ?? '').trim(),
          port: Number.isFinite(parsedPort) ? parsedPort : 0,
          user: String(draft.user ?? '').trim(),
          purpose: String(draft.purpose ?? '').trim(),
        };
      }
      return entry;
    });
    try {
      const res = await applyMigration?.(payload);
      if (unmountedRef.current) return;
      if (res && res.available === false) {
        const failure = new Error(typeof res.message === 'string' && res.message.length > 0 ? res.message : String(res.code ?? 'ENVIRONMENT_NOTES_WRITE_FAILED'));
        failure.code = res.code;
        failure.failedEntryId = res.failedEntryId;
        failure.failedEntryName = res.failedEntryName;
        throw failure;
      }
      await onApplied?.(res);
      if (unmountedRef.current) return;
      const appliedCount = typeof res?.applied === 'number' ? res.applied : payload.length;
      showToast({
        kind: NS_TOAST,
        text: typeof res?.backupName === 'string' && res.backupName.length > 0
          ? fill(t('notesMigrationDoneWithBackup'), { count: String(appliedCount), backup: res.backupName })
          : fill(t('notesMigrationDone'), { count: String(appliedCount) }),
        tone: 'ok',
        closeLabel: t('closeToast'),
      });
      onClose?.();
    } catch (err) {
      if (!unmountedRef.current) {
        const banner = resolveErrorBanner(t, err, 'notesMigrationApplyFailed');
        const info = extractFailureInfo(err);
        setIssue({
          sentence: banner.sentence,
          raw: banner.raw,
          failedEntryId: info.failedEntryId,
          failedEntryName: info.failedEntryName,
        });
        setFailedHighlightId(info.failedEntryId ?? null);
      }
    } finally {
      if (!unmountedRef.current) setApplying(false);
    }
  };

  const canLocateFailed = Boolean(
    phase === 'ready' &&
    issue?.failedEntryId &&
    items.some((item) => item.id === issue.failedEntryId),
  );

  const renderIssueBanner = () => (
    issue !== null
      ? h(Banner, { tone: 'err', role: 'alert', 'data-testid': 'notes-migration-error' },
          h('div', { className: 'omni-ui-stack' },
            h('p', null, issue.sentence),
            issue.failedEntryId
              ? h('p', { 'data-testid': 'notes-migration-failed-entry' },
                  fill(tf(t, 'notesMigrationFailedEntry', 'Failed entry: {name} ({id})'), {
                    name: issue.failedEntryName ?? issue.failedEntryId,
                    id: issue.failedEntryId,
                  }))
              : null,
            canLocateFailed
              ? h(ActionGroup, { align: 'start' },
                  h(Button, {
                    variant: 'default',
                    size: 'sm',
                    'data-testid': 'notes-migration-locate-failed',
                    onClick: () => locateFailedEntry(issue.failedEntryId),
                  }, tf(t, 'notesMigrationLocateFailed', 'Locate failed entry')))
              : null,
            issue.raw
              ? h(DiagnosticDisclosure, {
                  testId: 'notes-migration-error-raw',
                  title: t('rawDetails'),
                  text: issue.raw,
                })
              : null,
            phase === 'failed'
              ? h(ActionGroup, { align: 'start' },
                  h(Button, {
                    variant: 'default',
                    size: 'sm',
                    'data-testid': 'notes-migration-retry',
                    onClick: () => void loadPreview(),
                  }, t('reload')))
              : null))
      : null
  );

  return h(Drawer, {
    open: true,
    size: 'lg',
    placement: 'right',
    onClose: requestClose,
    title: t('notesMigrationTitle'),
    description: t('notesMigrationDesc'),
    eyebrow: t('notesTitle'),
    closeLabel: t('notesCloseDrawer'),
    dismissible: !applying,
    busy: applying,
    loading: phase === 'loading',
    'data-testid': 'notes-migration-drawer',
    footerNotice: phase === 'ready' && issue !== null ? renderIssueBanner() : undefined,
    footer: h(ActionGroup, { align: 'end' },
      h(Button, {
        variant: 'ghost',
        disabled: applying,
        'data-testid': 'notes-migration-cancel',
        onClick: requestClose,
      }, t('cancel')),
      h(Button, {
        variant: 'primary',
        busy: applying,
        disabled: applying || phase !== 'ready' || items.length === 0,
        'data-testid': 'notes-migration-apply',
        onClick: () => void handleApply(),
      }, applying ? t('saving') : t('notesMigrationApply'))),
  },
  h('div', { className: 'omni-ui-stack' },
    h(Banner, { tone: 'neutral', role: 'note', 'data-testid': 'notes-migration-safety-banner' },
      h('p', null, t('notesMigrationSafetyNotice'))),
    phase === 'failed' ? renderIssueBanner() : null,
    phase === 'ready' && items.length === 0
      ? h(EmptyState, {
          surface: 'inline',
          align: 'start',
          title: t('notesMigrationEmptyTitle'),
          description: t('notesMigrationEmptyDesc'),
          'data-testid': 'notes-migration-empty',
        })
      : phase === 'ready'
        ? h('ul', { ref: listRef, className: 'omni-ui-list omni-ui-list--flush', 'data-testid': 'notes-migration-list' },
            items.map((item) => {
              const selectedAction = decisions[item.id] ?? defaultActionForItem(item);
              const sshDraft = sshDrafts[item.id] ?? defaultSshDraftForItem(item);
              const isHighlighted = failedHighlightId === item.id;
              const updateSshDraft = (field, val) => {
                clearEntryError(item.id);
                setSshDrafts((prev) => ({
                  ...prev,
                  [item.id]: { ...(prev[item.id] ?? defaultSshDraftForItem(item)), [field]: val },
                }));
              };
              return h(ListRow, {
                key: item.id,
                'data-testid': `notes-migration-item-${item.id}`,
                error: isHighlighted,
                title: item.name,
                badge: isHighlighted
                  ? h(Badge, { tone: 'err', 'data-testid': `notes-migration-failed-badge-${item.id}` }, tf(t, 'notesMigrationFailedBadge', 'Needs adjustment'))
                  : h(Badge, { tone: 'muted' }, kindDisplay(t, item.kind)),
                description: item.preview || undefined,
                meta: migrationReasonText(t, item),
              },
                h('div', { className: 'omni-ui-stack' },
                  h(Field, { label: t('notesMigrationActionLabel') },
                    h(Select, {
                      value: selectedAction,
                      disabled: applying,
                      'data-testid': `notes-migration-action-${item.id}`,
                      onChange: (event) => {
                        const nextAction = event.target.value;
                        clearEntryError(item.id);
                        setDecisions((prev) => ({ ...prev, [item.id]: nextAction }));
                        if (nextAction === 'migrate-to-ssh' && !sshDrafts[item.id]) {
                          setSshDrafts((prev) => ({ ...prev, [item.id]: defaultSshDraftForItem(item) }));
                        }
                      },
                    },
                    item.kind === 'server' ? null : h('option', { value: 'keep' }, t('notesMigrationActionKeep')),
                    item.kind === 'server'
                      ? h('option', { value: 'migrate-to-ssh' }, tf(t, 'notesMigrationActionMigrateSsh', 'Migrate to SSH connection'))
                      : null,
                    h('option', { value: 'convert-to-convention' }, t('notesMigrationActionConvertConvention')),
                    h('option', { value: 'convert-to-path' }, t('notesMigrationActionConvertPath')),
                    h('option', { value: 'move-to-project-docs' }, t('notesMigrationActionMove')),
                    h('option', { value: 'archive' }, t('notesMigrationActionArchive')),
                    h('option', { value: 'delete' }, tf(t, 'notesMigrationActionDelete', 'Delete note')))),
                  item.kind === 'server' && selectedAction === 'migrate-to-ssh'
                    ? h('div', { className: 'omni-ui-stack', 'data-testid': `notes-migration-ssh-fields-${item.id}` },
                        (() => {
                          const suggested = item.sshCandidate?.suggestedDraft;
                          const draftPort = Number.parseInt(String(sshDraft.port ?? '').trim(), 10);
                          const sameEndpoint = Boolean(
                            suggested
                            && String(sshDraft.host ?? '').trim() === suggested.host
                            && draftPort === suggested.port
                            && String(sshDraft.user ?? '').trim() === suggested.user,
                          );
                          return item.sshCandidate?.matchedExisting && item.sshCandidate?.existingConnectionId && sameEndpoint
                            ? h('p', { className: 'omni-ui-hint', 'data-testid': `notes-migration-ssh-match-${item.id}` },
                                fill(tf(t, 'notesMigrationSshExistingMatch', 'Matches existing SSH connection ({id}); confirm migration to remove duplicate server note.'), { id: item.sshCandidate.existingConnectionId }))
                            : null;
                        })(),
                        h(FormGrid, { columns: 2 },
                          h(Field, { label: tf(t, 'notesMigrationSshLabel', 'Display label'), required: true },
                            h(TextInput, {
                              value: sshDraft.label,
                              disabled: applying,
                              'data-testid': `notes-migration-ssh-label-${item.id}`,
                              onChange: (event) => updateSshDraft('label', event.target.value),
                            })),
                          h(Field, { label: tf(t, 'notesMigrationSshHost', 'Host address'), required: true },
                            h(TextInput, {
                              value: sshDraft.host,
                              disabled: applying,
                              'data-testid': `notes-migration-ssh-host-${item.id}`,
                              onChange: (event) => updateSshDraft('host', event.target.value),
                            })),
                          h(Field, { label: tf(t, 'notesMigrationSshUser', 'Username'), required: true },
                            h(TextInput, {
                              value: sshDraft.user,
                              disabled: applying,
                              'data-testid': `notes-migration-ssh-user-${item.id}`,
                              onChange: (event) => updateSshDraft('user', event.target.value),
                            })),
                          h(Field, { label: tf(t, 'notesMigrationSshPort', 'Port'), required: true },
                            h(TextInput, {
                              value: sshDraft.port,
                              disabled: applying,
                              'data-testid': `notes-migration-ssh-port-${item.id}`,
                              onChange: (event) => updateSshDraft('port', event.target.value),
                            }))),
                        h(Field, { label: tf(t, 'notesMigrationSshPurpose', 'Purpose'), required: true },
                          h(TextInput, {
                            value: sshDraft.purpose,
                            disabled: applying,
                            'data-testid': `notes-migration-ssh-purpose-${item.id}`,
                            onChange: (event) => updateSshDraft('purpose', event.target.value),
                          })),
                        h('p', { className: 'omni-ui-hint' },
                          tf(t, 'notesMigrationSshSecretReminder', 'Only non-secret address fields are migrated here; configure keys or passphrases later under Capabilities & Connections → SSH.')))
                    : null));
            }))
        : null));
}
