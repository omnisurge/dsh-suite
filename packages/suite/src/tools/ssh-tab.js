/**
 * SSH connections management tab for the Tools panel (ADR-120 / ADR-125).
 * Pure ES module using React.createElement (node --check clean, zero JSX, zero inline style).
 */

import * as React from 'react';
import {
  ActionGroup,
  Badge,
  Banner,
  Button,
  CapsuleSwitch,
  Card,
  Checkbox,
  Disclosure,
  Drawer,
  EmptyState,
  Field,
  FormGrid,
  KeyValueList,
  ListGroup,
  ListRow,
  NumberInput,
  SearchInput,
  StatusLine,
  Switch,
  TextArea,
  TextInput,
  showConfirm,
  showToast,
  useListGroupCollapse,
} from '@omnisurge/dsh-ui';
import {fillTemplate as fill} from '../shared/client-copy.js';
import {DiagnosticDisclosure} from '../shared/DiagnosticDisclosure.js';
import {codeOf, mutationRaw} from './client-format.js';

const h = React.createElement;

const IDLE_SLOT = Object.freeze({
  data: null,
  lastRead: null,
  phase: 'idle',
  started: false,
  issue: null,
});

const TEST_CODE_KEYS = new Map([
  ['DNS_FAILED', 'sshTestDnsFailed'],
  ['TCP_TIMEOUT', 'sshTestTcpTimeout'],
  ['AUTH_FAILED', 'sshTestAuthFailed'],
  ['AUTH_METHOD_UNSUPPORTED', 'sshTestAuthUnsupported'],
  ['CREDENTIAL_MISSING', 'sshTestCredentialMissing'],
  ['UNCONFIGURED', 'sshTestUnconfigured'],
  ['REMOTE_COMMAND_FAILED', 'sshTestRemoteCmdFailed'],
  ['TIMEOUT', 'sshTestTimeout'],
  ['CONNECTION_UNKNOWN', 'sshTestConnectionUnknown'],
]);

const REMOTE_ERROR_KEYS = new Map([
  ['ssh/invalid-draft', 'sshErrInvalidDraft'],
  ['ssh/conflict', 'sshErrConflict'],
  ['ssh/not-found', 'sshErrNotFound'],
  ['ssh/credential-unavailable', 'sshErrCredentialUnavailable'],
  ['ssh/unavailable', 'sshErrUnavailable'],
]);

const SSH_GROUP_DEFS = [
  {key: 'attention', titleKey: 'sshGroupAttention', metaKey: 'sshGroupAttentionMeta'},
  {key: 'verified', titleKey: 'sshGroupVerified', metaKey: null},
];

const isSshVerified = conn => conn.hostKey !== null && conn.verifiedAt !== null && !conn.lastErrorCode;

/**
 * Build initial form state for either creating a new SSH connection (`null`)
 * or editing an existing summary (`SshConnectionSummary`).
 */
export function createSshFormState(connection) {
  if (!connection) {
    return {
      id: '',
      label: '',
      host: '',
      port: '22',
      user: '',
      purpose: '',
      privateKeySource: 'paste',
      privateKey: '',
      keyFilePath: '',
      passphrase: '',
      replaceKey: true,
      clearPassphrase: false,
      agentAccess: 'off',
    };
  }
  return {
    id: connection.id || '',
    label: connection.label || '',
    host: connection.host || '',
    port: String(connection.port || 22),
    user: connection.user || '',
    purpose: connection.purpose || '',
    privateKeySource: 'paste',
    privateKey: '',
    keyFilePath: '',
    passphrase: '',
    replaceKey: false,
    clearPassphrase: false,
    agentAccess: connection.agentAccess === 'on' ? 'on' : 'off',
  };
}

/**
 * Determine whether any form field or staged host-key confirmation differs from baseline.
 */
export function sshFormDirty(form, baseline, stagedTrust) {
  if (!form || !baseline) return false;
  if (stagedTrust !== null) return true;
  return (
    form.id !== baseline.id ||
    form.label !== baseline.label ||
    form.host !== baseline.host ||
    form.port !== baseline.port ||
    form.user !== baseline.user ||
    form.purpose !== baseline.purpose ||
    form.replaceKey !== baseline.replaceKey ||
    (form.replaceKey &&
      (form.privateKeySource !== baseline.privateKeySource ||
        form.privateKey !== baseline.privateKey ||
        form.keyFilePath !== baseline.keyFilePath)) ||
    form.passphrase !== baseline.passphrase ||
    form.clearPassphrase !== baseline.clearPassphrase ||
    form.agentAccess !== baseline.agentAccess
  );
}

/**
 * Build the `SshConnectionDraft` payload submitted for save or unsaved-draft connection test.
 */
export function buildSshDraft(form, mode, stagedTrust, editingId) {
  const rawPort = String(form.port ?? '').trim();
  const parsedPort = rawPort === '' ? 22 : Number(rawPort);
  const draft = {
    label: String(form.label ?? '').trim(),
    host: String(form.host ?? '').trim(),
    port: Number.isFinite(parsedPort) ? parsedPort : 0,
    user: String(form.user ?? '').trim(),
    purpose: String(form.purpose ?? '').trim(),
    agentAccess: form.agentAccess === 'on' ? 'on' : 'off',
  };

  if (mode === 'edit' && typeof editingId === 'string' && editingId.length > 0) {
    draft.id = editingId;
  } else if (typeof form.id === 'string' && form.id.trim().length > 0) {
    draft.id = form.id.trim();
  }

  if (mode === 'create' || form.replaceKey) {
    draft.privateKeySource = form.privateKeySource === 'file' ? 'file' : 'paste';
    if (draft.privateKeySource === 'paste') {
      draft.privateKey = String(form.privateKey ?? '');
    } else {
      draft.keyFilePath = String(form.keyFilePath ?? '').trim();
    }
  } else {
    draft.privateKeySource = 'keep';
  }

  if (mode === 'edit' && form.clearPassphrase) {
    draft.clearPassphrase = true;
  } else if (typeof form.passphrase === 'string' && form.passphrase.length > 0) {
    draft.passphrase = form.passphrase;
  }

  if (stagedTrust !== null) {
    draft.trustedHostKey = {
      algorithm: stagedTrust.algorithm,
      fingerprint: stagedTrust.fingerprint,
    };
  }

  return draft;
}

/**
 * Resolve a friendly copy sentence for a non-OK `SshTestResult` code.
 */
export function sshTestErrorSentence(t, code) {
  const key = TEST_CODE_KEYS.get(code) ?? 'sshTestGenericError';
  return t(key);
}

/**
 * Extract sentence + raw text from a Remote or catalog failure.
 */
export function sshFailureIssue(t, failed, fallbackKey = 'sshMutationFailed') {
  const remoteCode = codeOf(failed);
  const key = (remoteCode && REMOTE_ERROR_KEYS.get(remoteCode)) ?? fallbackKey;
  return {
    sentence: t(key),
    raw: mutationRaw(failed),
  };
}

function formatVerifiedStamp(isoString) {
  if (typeof isoString !== 'string' || isoString.length === 0) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function resolveRowBadge(t, conn) {
  if (conn.lastErrorCode === 'HOST_KEY_MISMATCH') {
    return {tone: 'err', text: t('sshStatusMismatch')};
  }
  if (conn.lastErrorCode && conn.lastErrorCode !== 'OK' && conn.lastErrorCode !== 'HOST_KEY_UNKNOWN') {
    return {tone: 'err', text: t('sshStatusError')};
  }
  if (!conn.credentialConfigured) {
    return {tone: 'muted', text: t('sshStatusNoKey')};
  }
  if (conn.hostKey && conn.verifiedAt) {
    return {tone: 'ok', text: t('sshStatusReady')};
  }
  if (conn.hostKey) {
    return {tone: 'muted', text: t('sshStatusPinned')};
  }
  return {tone: 'muted', text: t('sshStatusUntested')};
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

function isRemoteMutationSuccess(result) {
  return result !== null && typeof result === 'object';
}

export function SshTab(props) {
  const t = props.t;
  const slot = props.panel ?? IDLE_SLOT;
  const start = props.start;
  const mutate = props.mutate;

  const reading = slot.phase === 'loading';
  const catalog = slot.data && typeof slot.data === 'object' ? slot.data : null;
  const connections = catalog && Array.isArray(catalog.connections) ? catalog.connections : [];
  const catalogAvailable = catalog === null ? true : catalog.available !== false;
  const receipt =
    slot.lastRead === null || slot.lastRead === undefined
      ? null
      : h('span', {className: 'omni-ui-hint', 'data-testid': 'ssh-checked'}, fill(t('checkedAt'), {time: slot.lastRead}));

  const [formOpen, setFormOpen] = React.useState(false);
  const [sshFilter, setSshFilter] = React.useState('');
  const [sshStatusFilter, setSshStatusFilter] = React.useState('all');
  const [formMode, setFormMode] = React.useState('create');
  const [editingId, setEditingId] = React.useState(null);
  const [editingSnapshot, setEditingSnapshot] = React.useState(null);
  const [baseline, setBaseline] = React.useState(() => createSshFormState(null));
  const [form, setForm] = React.useState(() => createSshFormState(null));
  const [stagedTrust, setStagedTrust] = React.useState(null);
  const [replaceMismatchChecked, setReplaceMismatchChecked] = React.useState(false);
  const [drawerTestResult, setDrawerTestResult] = React.useState(null);
  const [formIssue, setFormIssue] = React.useState(null);
  const [actionIssue, setActionIssue] = React.useState(null);
  const [saving, setSaving] = React.useState(false);
  const [deleting, setDeleting] = React.useState(false);
  const [drawerTesting, setDrawerTesting] = React.useState(false);
  const [inlineTestingId, setInlineTestingId] = React.useState(null);

  const openerRef = React.useRef(null);
  const overviewErrorRef = React.useRef(null);
  const notifyActionFailure = sentence => {
    showToast({
      text: sentence,
      kind: 'ssh-inline-error',
      tone: 'danger',
      closeLabel: t('closeToast'),
      action: {
        label: t('viewDetails'),
        run: () => {
          const reduced =
            typeof window !== 'undefined' &&
            typeof window.matchMedia === 'function' &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          overviewErrorRef.current?.scrollIntoView?.({
            behavior: reduced ? 'auto' : 'smooth',
            block: 'center',
          });
        },
      },
    });
  };
  const wasFormOpenRef = React.useRef(false);
  const confirmRef = React.useRef(null);
  const onDirtyChangeRef = React.useRef(props.onDirtyChange);
  const testSeqRef = React.useRef(0);
  const unmountedRef = React.useRef(false);

  onDirtyChangeRef.current = props.onDirtyChange;

  const dirty = formOpen && sshFormDirty(form, baseline, stagedTrust);
  const drawerMutating = saving || deleting || drawerTesting;
  const anyMutating = drawerMutating || inlineTestingId !== null;

  React.useEffect(() => {
    onDirtyChangeRef.current?.(dirty);
  }, [dirty]);

  React.useEffect(() => {
    return () => {
      unmountedRef.current = true;
      onDirtyChangeRef.current?.(false);
      if (confirmRef.current !== null) {
        confirmRef.current.close();
        confirmRef.current = null;
      }
    };
  }, []);

  React.useEffect(() => {
    if (formOpen) {
      wasFormOpenRef.current = true;
      return;
    }
    if (!wasFormOpenRef.current) return;
    wasFormOpenRef.current = false;
    const opener = openerRef.current;
    openerRef.current = null;
    if (opener !== null && opener.isConnected && !opener.disabled && typeof opener.focus === 'function') {
      opener.focus({preventScroll: true});
    }
  }, [formOpen]);

  const liveEditingConn =
    editingId === null ? null : connections.find(c => c.id === editingId) ?? editingSnapshot;

  const endpointChanged =
    formMode === 'edit' &&
    liveEditingConn !== null &&
    (form.host.trim() !== liveEditingConn.host ||
      Number(String(form.port).trim() || 22) !== liveEditingConn.port);

  const resetDrawerSession = () => {
    testSeqRef.current += 1;
    setFormOpen(false);
    setEditingId(null);
    setEditingSnapshot(null);
    const empty = createSshFormState(null);
    setBaseline(empty);
    setForm(empty);
    setStagedTrust(null);
    setReplaceMismatchChecked(false);
    setDrawerTestResult(null);
    setFormIssue(null);
  };

  const requestClose = () => {
    if (drawerMutating) return;
    if (!dirty) {
      resetDrawerSession();
      return;
    }
    if (confirmRef.current !== null) confirmRef.current.close();
    confirmRef.current = showConfirm({
      title: t('unsavedTitle'),
      text: t('sshUnsavedText'),
      cancelLabel: t('keepEditing'),
      confirmLabel: t('discardChanges'),
      tone: 'danger',
      onCancel: () => {
        confirmRef.current = null;
      },
      onConfirm: () => {
        confirmRef.current = null;
        resetDrawerSession();
      },
    });
  };

  const openCreate = event => {
    openerRef.current = captureOpener(event?.currentTarget);
    testSeqRef.current += 1;
    const initial = createSshFormState(null);
    setFormMode('create');
    setEditingId(null);
    setEditingSnapshot(null);
    setBaseline(initial);
    setForm(initial);
    setStagedTrust(null);
    setReplaceMismatchChecked(false);
    setDrawerTestResult(null);
    setFormIssue(null);
    setFormOpen(true);
  };

  const openEdit = (conn, triggerEl, initialTestResult = null) => {
    openerRef.current = captureOpener(triggerEl);
    testSeqRef.current += 1;
    const initial = createSshFormState(conn);
    setFormMode('edit');
    setEditingId(conn.id);
    setEditingSnapshot(conn);
    setBaseline(initial);
    setForm(initial);
    setStagedTrust(null);
    setReplaceMismatchChecked(false);
    setDrawerTestResult(initialTestResult);
    setFormIssue(null);
    setFormOpen(true);
  };

  const updateField = (key, value) => {
    setForm(prev => {
      const next = {...prev, [key]: value};
      if (key === 'clearPassphrase' && value === true) {
        next.passphrase = '';
      }
      if (key === 'passphrase' && typeof value === 'string' && value.length > 0 && prev.clearPassphrase) {
        next.clearPassphrase = false;
      }
      if (key === 'replaceKey' && value === false) {
        next.privateKey = '';
        next.keyFilePath = '';
      }
      return next;
    });
    if (key === 'host' || key === 'port') {
      setStagedTrust(null);
      setDrawerTestResult(null);
      setReplaceMismatchChecked(false);
    }
    setFormIssue(null);
  };

  const handleInlineTest = async (conn, triggerEl) => {
    if (anyMutating) return;
    setActionIssue(null);
    setInlineTestingId(conn.id);
    const seq = (testSeqRef.current += 1);
    try {
      const res = await mutate('testSshConnection', {connectionId: conn.id});
      if (unmountedRef.current || testSeqRef.current !== seq) return;
      start?.();
      if (res && res.ok) {
        showToast({
          text: fill(t('sshTestToastOk'), {
            name: conn.label,
            whoami: res.whoami || conn.user,
            latency: String(res.latencyMs ?? 0),
          }),
          kind: 'ssh-test',
          tone: 'ok',
          closeLabel: t('closeToast'),
        });
        return;
      }
      if (res && (res.code === 'HOST_KEY_UNKNOWN' || res.code === 'HOST_KEY_MISMATCH')) {
        openEdit(conn, triggerEl, res);
        return;
      }
      const issue = {
        sentence: sshTestErrorSentence(t, res?.code),
        raw: res?.diagnostic ?? (res?.code ? String(res.code) : t('sshTestGenericError')),
      };
      setActionIssue(issue);
      notifyActionFailure(issue.sentence);
    } catch (failed) {
      if (unmountedRef.current || testSeqRef.current !== seq) return;
      const issue = sshFailureIssue(t, failed, 'sshTestGenericError');
      setActionIssue(issue);
      notifyActionFailure(issue.sentence);
    } finally {
      if (!unmountedRef.current) setInlineTestingId(null);
    }
  };

  const handleDrawerTest = async () => {
    if (drawerMutating) return;
    setFormIssue(null);
    setReplaceMismatchChecked(false);
    setDrawerTesting(true);
    const seq = (testSeqRef.current += 1);
    try {
      const useStoredOnly = formMode === 'edit' && !dirty && editingId !== null;
      const input = useStoredOnly
        ? {connectionId: editingId}
        : {
            ...(editingId ? {connectionId: editingId} : {}),
            draft: buildSshDraft(form, formMode, stagedTrust, editingId),
          };
      const res = await mutate('testSshConnection', input);
      if (unmountedRef.current || testSeqRef.current !== seq) return;
      setDrawerTestResult(res);
      if (useStoredOnly || (res && res.ok && editingId !== null && !dirty)) {
        start?.();
      }
    } catch (failed) {
      if (unmountedRef.current || testSeqRef.current !== seq) return;
      setFormIssue(sshFailureIssue(t, failed, 'sshTestGenericError'));
    } finally {
      if (!unmountedRef.current) setDrawerTesting(false);
    }
  };

  const handleTrustUnknownHostKey = () => {
    if (drawerMutating || !drawerTestResult || !drawerTestResult.hostKey) return;
    setStagedTrust({
      algorithm: drawerTestResult.hostKey.algorithm,
      fingerprint: drawerTestResult.hostKey.fingerprint,
    });
    setDrawerTestResult(null);
    setFormIssue(null);
  };

  const handleReplaceMismatchHostKey = async () => {
    if (drawerMutating || !replaceMismatchChecked || !drawerTestResult || !drawerTestResult.hostKey) return;
    const {algorithm, fingerprint} = drawerTestResult.hostKey;
    if (formMode === 'edit' && editingId !== null && !endpointChanged) {
      setSaving(true);
      setFormIssue(null);
      try {
        const res = await mutate('trustSshHostKey', {
          connectionId: editingId,
          algorithm,
          fingerprint,
          replaceMismatch: true,
        });
        if (unmountedRef.current) return;
        if (isRemoteMutationSuccess(res) && res.connection) {
          setEditingSnapshot(res.connection);
        }
        setDrawerTestResult(null);
        setStagedTrust(null);
        setReplaceMismatchChecked(false);
        start?.();
        showToast({
          text: fill(t('sshHostKeyReplacedToast'), {
            name: liveEditingConn?.label ?? editingId,
          }),
          kind: 'ssh-hostkey',
          tone: 'ok',
          closeLabel: t('closeToast'),
        });
      } catch (failed) {
        if (!unmountedRef.current) setFormIssue(sshFailureIssue(t, failed));
      } finally {
        if (!unmountedRef.current) setSaving(false);
      }
      return;
    }
    setStagedTrust({algorithm, fingerprint});
    setDrawerTestResult(null);
    setReplaceMismatchChecked(false);
  };

  const handleSave = async () => {
    if (drawerMutating) return;
    setFormIssue(null);
    setSaving(true);
    try {
      const draft = buildSshDraft(form, formMode, stagedTrust, editingId);
      const saveMode = formMode === 'edit' ? 'update' : 'create';
      const res = await mutate('saveSshConnection', draft, saveMode);
      if (unmountedRef.current) return;
      const savedName = (res && res.connection && res.connection.label) || draft.label || draft.host;
      resetDrawerSession();
      start?.();
      showToast({
        text: fill(t('sshSavedToast'), {name: savedName}),
        kind: 'ssh-save',
        tone: 'ok',
        closeLabel: t('closeToast'),
      });
    } catch (failed) {
      if (!unmountedRef.current) setFormIssue(sshFailureIssue(t, failed));
    } finally {
      if (!unmountedRef.current) setSaving(false);
    }
  };

  const handleDeleteClick = () => {
    if (drawerMutating || formMode !== 'edit' || editingId === null) return;
    const targetId = editingId;
    const targetName = liveEditingConn?.label ?? targetId;
    const noteRefs = Array.isArray(liveEditingConn?.referencedByNotes) ? liveEditingConn.referencedByNotes : [];
    if (confirmRef.current !== null) confirmRef.current.close();
    confirmRef.current = showConfirm({
      title: t('sshDeleteConfirmTitle'),
      text: noteRefs.length > 0
        ? fill(t('sshDeleteConfirmWithNotesText'), {name: targetName, count: String(noteRefs.length)})
        : fill(t('sshDeleteConfirmText'), {name: targetName}),
      ...(noteRefs.length > 0
        ? {
            items: noteRefs.map(ref => ({
              primary: ref.name,
              ...(ref.summary ? {secondary: ref.summary} : {}),
              ...(ref.kind ? {meta: ref.kind} : {}),
            })),
          }
        : {}),
      cancelLabel: t('cancel'),
      confirmLabel: t('remove'),
      tone: 'danger',
      onCancel: () => {
        confirmRef.current = null;
      },
      onConfirm: async () => {
        confirmRef.current = null;
        setDeleting(true);
        setFormIssue(null);
        try {
          await mutate('deleteSshConnection', targetId);
          if (unmountedRef.current) return;
          resetDrawerSession();
          start?.();
          showToast({
            text: fill(t('sshDeletedToast'), {name: targetName}),
            kind: 'ssh-delete',
            tone: 'neutral',
            closeLabel: t('closeToast'),
          });
        } catch (failed) {
          if (!unmountedRef.current) setFormIssue(sshFailureIssue(t, failed));
        } finally {
          if (!unmountedRef.current) setDeleting(false);
        }
      },
    });
  };

  const overviewIssue =
    slot.issue !== null && slot.issue !== undefined
      ? sshFailureIssue(t, slot.issue, 'sshCatalogUnreadable')
      : !catalogAvailable
        ? {sentence: t('sshCatalogUnreadable'), raw: String(catalog?.code ?? 'SSH_UNAVAILABLE')}
        : actionIssue;

  const verifiedCount = connections.filter(isSshVerified).length;
  const agentCount = connections.filter(c => c.agentAccess === 'on').length;
  const showSshFilter = connections.length >= 6;
  const statusFiltered =
    showSshFilter && sshStatusFilter !== 'all'
      ? connections.filter(conn => (sshStatusFilter === 'verified') === isSshVerified(conn))
      : connections;
  const q = showSshFilter ? sshFilter.trim().toLowerCase() : '';
  const visibleConnections =
    q.length === 0
      ? statusFiltered
      : statusFiltered.filter(conn => {
          const haystack = [conn.label, conn.id, conn.host, conn.user, conn.purpose]
            .filter(val => typeof val === 'string' && val.length > 0)
            .join('\n')
            .toLowerCase();
          return haystack.includes(q);
        });
  const visibleSshGroups = SSH_GROUP_DEFS
    .map(def => ({
      key: def.key,
      title: t(def.titleKey),
      meta: def.metaKey ? t(def.metaKey) : undefined,
      items: visibleConnections.filter(conn => (isSshVerified(conn) ? 'verified' : 'attention') === def.key),
    }))
    .filter(group => group.items.length > 0);
  const sshGrouped = (showSshFilter ? sshStatusFilter === 'all' : true) && visibleSshGroups.length >= 2;
  const sshCollapse = useListGroupCollapse({
    groupKeys: visibleSshGroups.map(group => group.key),
    defaultCollapsedKeys: [],
    searchActive: q.length > 0,
  });

  let overviewTone = 'neutral';
  let overviewText = t('summaryPending');
  if (reading && catalog === null) {
    overviewTone = 'loading';
    overviewText = t('refreshing');
  } else if (overviewIssue !== null) {
    overviewTone = 'err';
    overviewText = overviewIssue.sentence;
  } else if (catalog !== null) {
    overviewTone = connections.length === 0 ? 'neutral' : verifiedCount === connections.length ? 'ok' : 'neutral';
    overviewText = fill(t('sshOverviewSummary'), {
      total: String(connections.length),
      verified: String(verifiedCount),
      agent: String(agentCount),
    });
  }

  const overviewCard = h(
    Card,
    {
      'data-testid': 'ssh-overview-card',
      title: t('sshCardTitle'),
      meta: receipt,
      headerActions: h(
        Button,
        {
          size: 'sm',
          busy: reading,
          disabled: reading || anyMutating,
          onClick: () => start?.(),
          'data-testid': 'ssh-refresh-btn',
        },
        reading ? t('refreshing') : t('refresh'),
      ),
    },
    h(
      'div',
      {className: 'omni-ui-stack'},
      h(
        StatusLine,
        {
          tone: overviewTone,
          role: overviewTone === 'err' ? 'alert' : 'status',
          'data-testid': 'ssh-overview-status',
        },
        overviewText,
      ),
      h(
        Banner,
        {
          tone: 'neutral',
          role: 'note',
          'data-testid': 'ssh-security-banner',
        },
        t('sshSecurityNote'),
      ),
      h('p', {className: 'omni-ui-hint', 'data-testid': 'ssh-agent-tools-hint'}, t('sshAgentToolsHint')),
      overviewIssue !== null
        ? h(
            'div',
            {ref: overviewErrorRef, className: 'omni-ui-stack'},
            h(
              Banner,
              {
                tone: 'err',
                role: 'alert',
                'data-testid': 'ssh-error-banner',
              },
              h(
                'div',
                {className: 'omni-ui-stack'},
                h('span', null, overviewIssue.sentence),
                h(DiagnosticDisclosure, {
                  title: t('rawDetails'),
                  text: overviewIssue.raw,
                  testId: 'ssh-error-raw',
                }),
              ),
            ),
          )
        : null,
    ),
  );

  let listBody = null;
  if (reading && catalog === null && slot.issue === null) {
    listBody = h(
      'ul',
      {className: 'omni-ui-list omni-ui-list--flush', 'data-testid': 'ssh-list-loading'},
      h(ListRow, {key: 'sk-1', loading: true}),
      h(ListRow, {key: 'sk-2', loading: true}),
      h(ListRow, {key: 'sk-3', loading: true}),
    );
  } else if (!catalogAvailable || (slot.issue !== null && connections.length === 0)) {
    listBody = h(
      StatusLine,
      {tone: 'err', role: 'alert', 'data-testid': 'ssh-list-unreadable'},
      overviewIssue ? overviewIssue.sentence : t('sshCatalogUnreadable'),
    );
  } else if (connections.length === 0) {
    listBody = h(EmptyState, {
      surface: 'inline',
      align: 'center',
      title: t('sshEmptyTitle'),
      description: t('sshEmptyDesc'),
      action: h(
        Button,
        {
          variant: 'primary',
          size: 'sm',
          disabled: reading || anyMutating,
          onClick: openCreate,
          'data-testid': 'ssh-add-btn',
        },
        t('sshAddAction'),
      ),
      'data-testid': 'ssh-empty-state',
    });
  } else {
    const renderSshRow = conn => {
      const badgeSpec = resolveRowBadge(t, conn);
      const descriptionText = conn.purpose || (conn.id !== conn.label ? conn.id : undefined);
      const metaParts = [];
      if (conn.id !== conn.label && conn.purpose) metaParts.push(conn.id);
      metaParts.push(`${conn.user}@${conn.host}:${String(conn.port)}`);
      if (conn.verifiedAt) {
        metaParts.push(fill(t('sshRowVerifiedAt'), {time: formatVerifiedStamp(conn.verifiedAt)}));
      }
      if (conn.lastLatencyMs !== null && conn.lastLatencyMs !== undefined) {
        metaParts.push(`${String(conn.lastLatencyMs)} ms`);
      }
      if (conn.agentAccess === 'on') metaParts.push(t('sshAgentEnabledMeta'));
      const noteRefs = Array.isArray(conn.referencedByNotes) ? conn.referencedByNotes : [];
      const hasTechDetails = Boolean(conn.lastServerBanner || conn.hostKey || noteRefs.length > 0);
      const techItems = [];
      if (hasTechDetails) {
        techItems.push({label: t('sshDetailIdLabel'), value: conn.id, mono: true});
        if (conn.lastServerBanner) {
          techItems.push({label: t('sshDetailBannerLabel'), value: conn.lastServerBanner, mono: true});
        }
        if (conn.hostKey) {
          techItems.push({
            label: t('sshDetailFingerprintLabel'),
            value: conn.hostKey.fingerprint,
            mono: true,
            copy: conn.hostKey.fingerprint,
            copyLabel: t('sshCopyFingerprint'),
            copiedLabel: t('sshCopiedFingerprint'),
          });
        }
        if (noteRefs.length > 0) {
          techItems.push({
            label: t('sshDetailNotesLabel'),
            value: noteRefs.map(n => n.name).join('、'),
            'data-value-testid': `ssh-row-notes-${conn.id}`,
          });
        }
      }

      return h(ListRow, {
        key: conn.id,
        'data-testid': `ssh-row-${conn.id}`,
        title: conn.label,
        description: descriptionText,
        meta: metaParts.join(' · '),
        badge: h(
          Badge,
          {
            tone: badgeSpec.tone,
            dot: true,
            'data-testid': `ssh-row-badge-${conn.id}`,
          },
          badgeSpec.text,
        ),
        selected: formOpen && formMode === 'edit' && editingId === conn.id,
        actions: h(
          ActionGroup,
          null,
          h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              busy: inlineTestingId === conn.id,
              disabled: anyMutating || reading,
              onClick: event => handleInlineTest(conn, event.currentTarget),
              'data-testid': `ssh-row-test-${conn.id}`,
            },
            inlineTestingId === conn.id ? t('sshTestingAction') : t('sshTestAction'),
          ),
          h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              disabled: anyMutating || reading,
              onClick: event => openEdit(conn, event.currentTarget),
              'data-testid': `ssh-row-edit-${conn.id}`,
            },
            t('sshConfigureAction'),
          ),
        ),
      },
        hasTechDetails
          ? h('div', {className: 'omni-ui-listFacts'},
              h(Disclosure, {
                'data-testid': `ssh-row-details-${conn.id}`,
                defaultOpen: false,
                title: t('sshRowDetailsTitle'),
                meta: noteRefs.length > 0 ? fill(t('sshRowDetailsNotesMeta'), {count: String(noteRefs.length)}) : undefined,
              },
                h(KeyValueList, {items: techItems})))
          : null);
    };
    const toggleAllBtn = sshGrouped && q.length === 0
      ? h(Button, {
          variant: 'ghost',
          size: 'sm',
          onClick: () => (sshCollapse.anyExpanded ? sshCollapse.collapseAll() : sshCollapse.expandAll()),
          'data-testid': 'ssh-toggle-all',
        }, sshCollapse.anyExpanded ? t('collapseAllGroups') : t('expandAllGroups'))
      : null;
    const filterBar = showSshFilter
      ? h(
          'div',
          {className: 'omni-ui-filterBar', 'data-testid': 'ssh-filter-bar'},
          h(SearchInput, {
            name: 'ssh-filter',
            'aria-label': t('sshFilterPlaceholder'),
            placeholder: t('sshFilterPlaceholder'),
            value: sshFilter,
            onChange: event => setSshFilter(event.target.value),
            'data-testid': 'ssh-filter',
          }),
          h(
            'div',
            {className: 'omni-ui-filterRow'},
            h(
              'div',
              {'data-testid': 'ssh-status-filter'},
              h(CapsuleSwitch, {
                value: sshStatusFilter,
                'aria-label': t('sshFilterStatusLabel'),
                options: [
                  {id: 'all', label: fill(t('sshFilterAll'), {count: String(connections.length)})},
                  {id: 'verified', label: fill(t('sshFilterVerified'), {count: String(verifiedCount)})},
                  {id: 'unverified', label: fill(t('sshFilterUnverified'), {count: String(connections.length - verifiedCount)})},
                ],
                onChange: id => setSshStatusFilter(id),
              }),
            ),
            toggleAllBtn,
          ),
        )
      : (toggleAllBtn !== null ? h(ActionGroup, {align: 'end'}, toggleAllBtn) : null);
    listBody = h(
      React.Fragment,
      null,
      filterBar,
      visibleConnections.length > 0
        ? (sshGrouped
            ? h('div', {className: 'omni-ui-stack', 'data-testid': 'ssh-list'},
                visibleSshGroups.map(group => h(ListGroup, {
                  key: group.key,
                  'data-testid': `ssh-group-${group.key}`,
                  titleTestId: `ssh-group-label-${group.key}`,
                  collapsible: true,
                  collapsed: sshCollapse.isCollapsed(group.key),
                  onCollapsedChange: c => sshCollapse.setCollapsed(group.key, c),
                  title: group.title,
                  count: group.items.length,
                  meta: group.meta,
                },
                  h('ul', {className: 'omni-ui-list omni-ui-list--flush', 'data-testid': `ssh-list-${group.key}`},
                    group.items.map(renderSshRow)))))
            : h('ul', {className: 'omni-ui-list omni-ui-list--flush', 'data-testid': 'ssh-list'},
                visibleConnections.map(renderSshRow)))
        : h(
            'div',
            {'data-testid': 'ssh-filter-empty'},
            h(EmptyState, {
              surface: 'inline',
              align: 'center',
              title: t('sshFilterEmptyTitle'),
              description: t('sshFilterEmptyDesc'),
              action: h(
                Button,
                {
                  variant: 'default',
                  onClick: () => {
                    setSshFilter('');
                    setSshStatusFilter('all');
                  },
                  'data-testid': 'ssh-filter-clear',
                },
                t('sshClearFilter'),
              ),
            }),
          ),
    );
  }

  const listCard = h(
    Card,
    {
      'data-testid': 'ssh-list-card',
      title: t('sshListTitle'),
      headerActions:
        connections.length > 0
          ? h(
              Button,
              {
                variant: 'primary',
                size: 'sm',
                disabled: reading || anyMutating,
                onClick: openCreate,
                'data-testid': 'ssh-add-btn',
              },
              t('sshAddAction'),
            )
          : null,
    },
    listBody,
  );

  const renderTestOutcome = () => {
    const blocks = [];
    if (stagedTrust !== null) {
      blocks.push(
        h(
          Banner,
          {
            key: 'staged',
            tone: 'ok',
            role: 'status',
            'data-testid': 'ssh-hostkey-staged-banner',
          },
          fill(t('sshHostKeyStagedDesc'), {
            algorithm: stagedTrust.algorithm,
            fingerprint: stagedTrust.fingerprint,
          }),
        ),
      );
    }
    if (drawerTestResult === null) return blocks;

    if (drawerTestResult.ok) {
      blocks.push(
        h(
          Banner,
          {
            key: 'ok-banner',
            tone: 'ok',
            role: 'status',
            'data-testid': 'ssh-test-ok-banner',
          },
          fill(t('sshTestOkSummary'), {
            whoami: drawerTestResult.whoami || form.user.trim() || '-',
            latency: String(drawerTestResult.latencyMs ?? 0),
          }),
        ),
      );
      blocks.push(
        h(KeyValueList, {
          key: 'ok-kv',
          'data-testid': 'ssh-test-kv',
          items: [
            {label: t('sshTestWhoamiLabel'), value: drawerTestResult.whoami, mono: true},
            {label: t('sshTestBannerLabel'), value: drawerTestResult.serverBanner, mono: true},
            {
              label: t('sshHostKeyFingerprintLabel'),
              value: drawerTestResult.hostKey ? drawerTestResult.hostKey.fingerprint : null,
              mono: true,
              copy: true,
              copyLabel: t('sshCopyFingerprint'),
              copiedLabel: t('sshCopiedFingerprint'),
            },
            {
              label: t('sshTestLatencyLabel'),
              value:
                drawerTestResult.latencyMs !== null && drawerTestResult.latencyMs !== undefined
                  ? `${String(drawerTestResult.latencyMs)} ms`
                  : null,
              mono: true,
            },
          ],
        }),
      );
      return blocks;
    }

    if (drawerTestResult.code === 'HOST_KEY_UNKNOWN' && drawerTestResult.hostKey) {
      blocks.push(
        h(
          Banner,
          {
            key: 'unknown',
            tone: 'warn',
            role: 'status',
            'data-testid': 'ssh-hostkey-unknown-banner',
          },
          h(
            'div',
            {className: 'omni-ui-stack'},
            h('span', null, t('sshHostKeyUnknownTitle')),
            h(KeyValueList, {
              items: [
                {label: t('sshHostKeyAlgorithmLabel'), value: drawerTestResult.hostKey.algorithm, mono: true},
                {label: t('sshHostKeyFingerprintLabel'), value: drawerTestResult.hostKey.fingerprint, mono: true},
              ],
            }),
            h(
              ActionGroup,
              {align: 'start'},
              h(
                Button,
                {
                  variant: 'primary',
                  size: 'sm',
                  disabled: drawerMutating,
                  onClick: handleTrustUnknownHostKey,
                  'data-testid': 'ssh-trust-hostkey-btn',
                },
                t('sshTrustHostKeyAction'),
              ),
            ),
          ),
        ),
      );
      return blocks;
    }

    if (drawerTestResult.code === 'HOST_KEY_MISMATCH') {
      const expectedFp =
        drawerTestResult.expectedFingerprint ?? liveEditingConn?.hostKey?.fingerprint ?? '';
      const receivedFp = drawerTestResult.hostKey ? drawerTestResult.hostKey.fingerprint : '';
      blocks.push(
        h(
          Banner,
          {
            key: 'mismatch',
            tone: 'err',
            role: 'alert',
            'data-testid': 'ssh-hostkey-mismatch-banner',
          },
          h(
            'div',
            {className: 'omni-ui-stack'},
            h('span', null, t('sshHostKeyMismatchDesc')),
            h(KeyValueList, {
              items: [
                {
                  label: t('sshExpectedFingerprintLabel'),
                  value: expectedFp || null,
                  mono: true,
                  'data-value-testid': 'ssh-expected-fingerprint',
                },
                {
                  label: t('sshReceivedFingerprintLabel'),
                  value: receivedFp || null,
                  mono: true,
                  'data-value-testid': 'ssh-received-fingerprint',
                },
              ],
            }),
            drawerTestResult.hostKey
              ? h(Checkbox, {
                  checked: replaceMismatchChecked,
                  disabled: drawerMutating,
                  label: t('sshConfirmReplaceHostKeyLabel'),
                  onChange: event => setReplaceMismatchChecked(event.target.checked),
                  'data-testid': 'ssh-confirm-replace-hostkey',
                })
              : null,
            drawerTestResult.hostKey
              ? h(
                  ActionGroup,
                  {align: 'start'},
                  h(
                    Button,
                    {
                      variant: 'danger',
                      size: 'sm',
                      disabled: drawerMutating || !replaceMismatchChecked,
                      onClick: handleReplaceMismatchHostKey,
                      'data-testid': 'ssh-replace-hostkey-btn',
                    },
                    t('sshReplaceHostKeyAction'),
                  ),
                )
              : null,
          ),
        ),
      );
      return blocks;
    }

    blocks.push(
      h(
        Banner,
        {
          key: 'test-err',
          tone: 'err',
          role: 'alert',
          'data-testid': 'ssh-test-err-banner',
        },
        h(
          'div',
          {className: 'omni-ui-stack'},
          h('span', null, sshTestErrorSentence(t, drawerTestResult.code)),
          drawerTestResult.diagnostic
            ? h(DiagnosticDisclosure, {
                title: t('rawDetails'),
                text: drawerTestResult.diagnostic,
                testId: 'ssh-test-diagnostic',
              })
            : null,
        ),
      ),
    );
    return blocks;
  };

  const renderDrawer = () => {
    if (!formOpen) return null;
    const editCredentialItems =
      formMode === 'edit' && liveEditingConn !== null
        ? [
            {label: t('sshCredKeyLabel'), value: liveEditingConn.credentialKey, mono: true},
            {
              label: t('sshCredStatusLabel'),
              value: liveEditingConn.credentialConfigured ? t('sshCredSaved') : t('sshCredMissing'),
            },
            ...(liveEditingConn.hostKey
              ? [
                  {
                    label: t('sshPinnedHostKeyLabel'),
                    value: `${liveEditingConn.hostKey.algorithm} · ${liveEditingConn.hostKey.fingerprint}`,
                    mono: true,
                    copy: true,
                    copyLabel: t('sshCopyFingerprint'),
                    copiedLabel: t('sshCopiedFingerprint'),
                  },
                ]
              : []),
            ...(endpointChanged
              ? [{label: t('sshEndpointChangedLabel'), value: t('sshEndpointChangedNotice')}]
              : []),
          ]
        : [];

    return h(
      Drawer,
      {
        open: true,
        onClose: requestClose,
        title:
          formMode === 'create'
            ? t('sshDrawerAddTitle')
            : fill(t('sshDrawerEditTitle'), {name: liveEditingConn?.label ?? editingId ?? ''}),
        description: t('sshDrawerDesc'),
        eyebrow: t('sshDrawerEyebrow'),
        badge: h(
          'span',
          {
            hidden: !dirty,
            'data-testid': 'ssh-unsaved-badge',
          },
          h(Badge, {tone: 'warn'}, t('unsavedBadge')),
        ),
      closeLabel: t('sshCloseDialog'),
      size: 'lg',
      placement: 'right',
      dismissible: !drawerMutating,
      busy: drawerMutating,
      'data-testid': 'ssh-form-section',
      footerNotice:
        formIssue !== null
          ? h(
              Banner,
              {
                tone: 'err',
                role: 'alert',
                'data-testid': 'ssh-form-error-banner',
              },
              h(
                'div',
                {className: 'omni-ui-stack'},
                h('span', null, formIssue.sentence),
                h(DiagnosticDisclosure, {
                  title: t('rawDetails'),
                  text: formIssue.raw,
                  testId: 'ssh-form-error-raw',
                }),
              ),
            )
          : undefined,
      footer: h(
        ActionGroup,
        {align: 'between'},
        formMode === 'edit'
          ? h(
              Button,
              {
                variant: 'danger',
                disabled: drawerMutating,
                onClick: handleDeleteClick,
                'data-testid': 'ssh-delete-btn',
              },
              t('sshDeleteAction'),
            )
          : h('span', null),
        h(
          ActionGroup,
          null,
          h(
            Button,
            {
              variant: 'ghost',
              disabled: drawerMutating,
              onClick: requestClose,
              'data-testid': 'ssh-cancel-btn',
            },
            t('cancel'),
          ),
          h(
            Button,
            {
              variant: 'primary',
              busy: saving,
              disabled: drawerMutating,
              onClick: handleSave,
              'data-testid': 'ssh-save-btn',
            },
            saving ? t('saving') : t('save'),
          ),
        ),
      ),
    },
    h(
      'div',
      {className: 'omni-ui-stack'},
      h(
        Card,
        {
          as: 'section',
          variant: 'subtle',
          title: t('sshSectionBasicTitle'),
          'data-testid': 'ssh-section-basic',
        },
        h(
          FormGrid,
          {columns: '2'},
          h(
            Field,
            {label: t('sshFieldLabel'), required: true},
            h(TextInput, {
              value: form.label,
              placeholder: t('sshFieldLabelPlaceholder'),
              disabled: drawerMutating,
              onChange: event => updateField('label', event.target.value),
              'data-testid': 'ssh-input-label',
            }),
          ),
          h(
            Field,
            {
              label: t('sshFieldId'),
              ...(formMode === 'create' ? {optionalLabel: t('optional')} : {}),
            },
            h(TextInput, {
              value: form.id,
              className: 'omni-ui-mono',
              placeholder: t('sshFieldIdPlaceholder'),
              disabled: drawerMutating || formMode === 'edit',
              readOnly: formMode === 'edit',
              onChange: event => updateField('id', event.target.value),
              'data-testid': 'ssh-input-id',
            }),
          ),
          h(
            Field,
            {label: t('sshFieldHost'), required: true},
            h(TextInput, {
              value: form.host,
              className: 'omni-ui-mono',
              placeholder: '192.0.2.10',
              disabled: drawerMutating,
              onChange: event => updateField('host', event.target.value),
              'data-testid': 'ssh-input-host',
            }),
          ),
          h(
            Field,
            {label: t('sshFieldPort')},
            h(NumberInput, {
              value: form.port,
              min: 1,
              max: 65535,
              className: 'omni-ui-mono',
              disabled: drawerMutating,
              onChange: event => updateField('port', event.target.value),
              'data-testid': 'ssh-input-port',
            }),
          ),
          h(
            Field,
            {label: t('sshFieldUser'), required: true},
            h(TextInput, {
              value: form.user,
              className: 'omni-ui-mono',
              placeholder: 'deploy',
              disabled: drawerMutating,
              onChange: event => updateField('user', event.target.value),
              'data-testid': 'ssh-input-user',
            }),
          ),
          h(
            Field,
            {label: t('sshFieldPurpose'), optionalLabel: t('optional')},
            h(TextInput, {
              value: form.purpose,
              placeholder: t('sshFieldPurposePlaceholder'),
              disabled: drawerMutating,
              onChange: event => updateField('purpose', event.target.value),
              'data-testid': 'ssh-input-purpose',
            }),
          ),
        ),
      ),
      h(
        Card,
        {
          as: 'section',
          variant: 'subtle',
          title: t('sshSectionAuthTitle'),
          'data-testid': 'ssh-section-auth',
        },
        h(
          'div',
          {className: 'omni-ui-stack'},
          editCredentialItems.length > 0
            ? h(KeyValueList, {
                items: editCredentialItems,
                'data-testid': 'ssh-edit-credential-kv',
              })
            : null,
          formMode === 'edit'
            ? h(Switch, {
                label: t('sshReplaceKeyLabel'),
                description: t('sshReplaceKeyDesc'),
                align: 'between',
                checked: form.replaceKey,
                disabled: drawerMutating,
                onChange: event => updateField('replaceKey', event.target.checked),
                'data-testid': 'ssh-replace-key-switch',
              })
            : null,
          formMode === 'create' || form.replaceKey
            ? h(
                'div',
                {className: 'omni-ui-stack'},
                h(
                  Field,
                  {label: t('sshKeySourceLabel')},
                  h(
                    'div',
                    {'data-testid': 'ssh-key-source-switch'},
                    h(CapsuleSwitch, {
                      options: [
                        {id: 'paste', label: t('sshKeySourcePaste')},
                        {id: 'file', label: t('sshKeySourceFile')},
                      ],
                      value: form.privateKeySource,
                      disabled: drawerMutating,
                      onChange: value => updateField('privateKeySource', value),
                      'aria-label': t('sshKeySourceLabel'),
                    }),
                  ),
                ),
                form.privateKeySource === 'paste'
                  ? h(
                      Field,
                      {
                        label: t('sshPrivateKeyLabel'),
                        required: true,
                        hint: t('sshPrivateKeyHint'),
                      },
                      h(TextArea, {
                        rows: 5,
                        value: form.privateKey,
                        className: 'omni-ui-mono',
                        placeholder: t('sshPrivateKeyPlaceholder'),
                        disabled: drawerMutating,
                        onChange: event => updateField('privateKey', event.target.value),
                        'data-testid': 'ssh-input-private-key',
                      }),
                    )
                  : h(
                      Field,
                      {
                        label: t('sshKeyFilePathLabel'),
                        required: true,
                        hint: t('sshKeyFilePathHint'),
                      },
                      h(TextInput, {
                        value: form.keyFilePath,
                        className: 'omni-ui-mono',
                        placeholder: '~/.ssh/id_ed25519',
                        disabled: drawerMutating,
                        onChange: event => updateField('keyFilePath', event.target.value),
                        'data-testid': 'ssh-input-key-file',
                      }),
                    ),
              )
            : null,
          h(
            Field,
            {
              label: t('sshPassphraseLabel'),
              optionalLabel: t('optional'),
              hint: formMode === 'edit' && !form.replaceKey ? t('sshPassphraseEditHint') : t('sshPassphraseHint'),
            },
            h(TextInput, {
              type: 'password',
              value: form.passphrase,
              autoComplete: 'new-password',
              disabled: drawerMutating || form.clearPassphrase,
              onChange: event => updateField('passphrase', event.target.value),
              'data-testid': 'ssh-input-passphrase',
            }),
          ),
          formMode === 'edit'
            ? h(Checkbox, {
                checked: form.clearPassphrase,
                disabled: drawerMutating,
                label: t('sshClearPassphraseLabel'),
                description: t('sshClearPassphraseDesc'),
                onChange: event => updateField('clearPassphrase', event.target.checked),
                'data-testid': 'ssh-clear-passphrase-checkbox',
              })
            : null,
          h(
            ActionGroup,
            {align: 'start'},
            h(
              Button,
              {
                variant: 'default',
                size: 'sm',
                busy: drawerTesting,
                disabled: drawerMutating,
                onClick: handleDrawerTest,
                'data-testid': 'ssh-test-btn',
              },
              drawerTesting ? t('sshTestingAction') : t('sshTestAction'),
            ),
          ),
          ...renderTestOutcome(),
        ),
      ),
      h(
        Card,
        {
          as: 'section',
          variant: 'subtle',
          title: t('sshSectionAgentTitle'),
          'data-testid': 'ssh-section-agent',
        },
        h(Switch, {
          label: t('sshAgentAccessLabel'),
          description: t('sshAgentAccessDesc'),
          align: 'between',
          checked: form.agentAccess === 'on',
          disabled: drawerMutating,
          onChange: event => updateField('agentAccess', event.target.checked ? 'on' : 'off'),
          'data-testid': 'ssh-agent-access-switch',
        }),
      ),
    ),
    );
  };

  return h('div', {className: 'omni-ui-stack', 'data-testid': 'ssh-tab-root'}, overviewCard, listCard, formOpen ? renderDrawer() : null);
}
