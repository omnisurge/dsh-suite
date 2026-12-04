import * as React from 'react';
import { Badge, Button, ChatTaskCard } from '@omnisurge/dsh-ui';
import { ACP_MAX_OUTPUT_CHARS } from '../acp-types.js';
import { DiagnosticDisclosure } from '../shared/DiagnosticDisclosure.js';
import { fillTemplate } from '../shared/client-copy.js';
import { unwrapRemoteResult } from '../shared/client-remote.js';
import { resolveAcpAgentEmblem } from './agent-emblem.js';
import { mergeDurableAndLiveRun } from './event-projection.js';

const h = React.createElement;

function formatDisplayOutputTail(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  if (raw.length < ACP_MAX_OUTPUT_CHARS - 64) return raw;
  const nl = raw.indexOf('\n');
  if (nl >= 0 && nl < 160 && nl + 1 < raw.length) {
    return '…\n' + raw.slice(nl + 1);
  }
  return raw;
}

function statusLabelOf(t, status) {
  switch (status) {
    case 'running':
      return t('statusRunning');
    case 'waiting':
      return t('statusWaiting');
    case 'done':
      return t('statusDone');
    case 'error':
      return t('statusError');
    case 'stopped':
    default:
      return t('statusStopped');
  }
}

function waitingBadgeSpec(t, waitingKind, hardguard) {
  if (hardguard || waitingKind === 'hardguard') {
    return { tone: 'err', label: t('badgeHardguard') };
  }
  if (waitingKind === 'assistant') {
    return { tone: 'warn', label: t('badgeAssistant') };
  }
  return { tone: 'warn', label: t('badgeManual') };
}

export function AcpTaskCardNode({ node, t, liveStore, readRemote }) {
  const [, setVersion] = React.useState(0);
  const [actionBusy, setActionBusy] = React.useState(false);
  const [actionError, setActionError] = React.useState('');

  React.useEffect(() => {
    if (!liveStore || typeof liveStore.subscribe !== 'function') return undefined;
    return liveStore.subscribe(() => {
      setVersion((v) => v + 1);
    });
  }, [liveStore]);

  const durable = node?.data ?? null;
  const runId = durable?.runId ?? node?.id ?? '';
  const snapshot = liveStore
    ? liveStore.getSnapshot()
    : { loaded: false, appearance: 'satin', runsById: new Map(), agentVisualsById: new Map() };
  const liveRun = runId && snapshot.runsById ? snapshot.runsById.get(runId) : undefined;
  const merged = mergeDurableAndLiveRun(
    durable,
    liveRun,
    snapshot.loaded,
    t('statusInterrupted'),
  );
  const status = merged && (
    merged.status === 'running' ||
    merged.status === 'waiting' ||
    merged.status === 'done' ||
    merged.status === 'error' ||
    merged.status === 'stopped'
  )
    ? merged.status
    : 'stopped';
  const pending = merged && status === 'waiting' ? merged.pendingPermission : null;
  const pendingRequestId = pending?.requestId ?? '';
  const activeStatus = status === 'running' || status === 'waiting';
  const actionRef = React.useRef({
    mounted: true,
    runId: '',
    pendingRequestId: '',
    active: false,
    sequence: 0,
  });

  React.useLayoutEffect(() => {
    actionRef.current.mounted = true;
    return () => {
      actionRef.current.mounted = false;
      actionRef.current.sequence += 1;
    };
  }, []);

  React.useLayoutEffect(() => {
    const ctx = actionRef.current;
    ctx.sequence += 1;
    ctx.runId = runId;
    ctx.pendingRequestId = pendingRequestId;
    ctx.active = activeStatus;
    setActionBusy(false);
  }, [runId, pendingRequestId, activeStatus]);

  React.useEffect(() => {
    setActionError('');
  }, [runId, pendingRequestId]);

  React.useEffect(() => {
    if (status === 'done' || status === 'error' || status === 'stopped') {
      setActionError('');
    }
  }, [status]);

  if (!merged) return null;

  const appearance = snapshot.appearance === 'aurora' ? 'aurora' : 'satin';

  const beginAction = () => {
    const sequence = actionRef.current.sequence;
    const capturedRunId = merged.runId;
    const capturedRequestId = pendingRequestId;
    const isCurrent = () =>
      actionRef.current.mounted &&
      actionRef.current.sequence === sequence &&
      actionRef.current.runId === capturedRunId &&
      actionRef.current.pendingRequestId === capturedRequestId &&
      actionRef.current.active;
    return { sequence, isCurrent };
  };

  const handleDecision = async (allow) => {
    if (!pending || actionBusy) return;
    const remote = readRemote();
    if (!remote || typeof remote.decideAcpPermission !== 'function') {
      setActionError(fillTemplate(t('actionFailed'), { code: 'REMOTE_UNAVAILABLE' }));
      return;
    }
    const { sequence, isCurrent } = beginAction();
    setActionBusy(true);
    setActionError('');
    try {
      const res = unwrapRemoteResult(
        await remote.decideAcpPermission({
          runId: merged.runId,
          requestId: pending.requestId,
          allow,
        }),
      );
      if (!isCurrent()) return;
      if (!res?.ok) {
        setActionError(fillTemplate(t('actionFailed'), { code: res?.code ?? 'REJECTED' }));
      }
    } catch (err) {
      if (!isCurrent()) return;
      const code = err?.code || 'RPC_ERROR';
      setActionError(fillTemplate(t('actionFailed'), { code }));
    } finally {
      if (actionRef.current.sequence === sequence) setActionBusy(false);
    }
  };

  const handleStop = async () => {
    if (actionBusy) return;
    const remote = readRemote();
    if (!remote || typeof remote.cancelAcpRun !== 'function') {
      setActionError(fillTemplate(t('actionFailed'), { code: 'REMOTE_UNAVAILABLE' }));
      return;
    }
    const { sequence, isCurrent } = beginAction();
    setActionBusy(true);
    setActionError('');
    try {
      const res = unwrapRemoteResult(await remote.cancelAcpRun({ runId: merged.runId }));
      if (!isCurrent()) return;
      if (!res?.ok) {
        setActionError(fillTemplate(t('actionFailed'), { code: res?.code ?? 'CANCEL_FAILED' }));
      }
    } catch (err) {
      if (!isCurrent()) return;
      const code = err?.code || 'RPC_ERROR';
      setActionError(fillTemplate(t('actionFailed'), { code }));
    } finally {
      if (actionRef.current.sequence === sequence) setActionBusy(false);
    }
  };

  let approvalProp;
  if (pending) {
    const spec = waitingBadgeSpec(t, pending.waitingKind ?? merged.waitingKind, pending.hardguard);
    approvalProp = {
      waitingKind: pending.hardguard ? 'hardguard' : (pending.waitingKind ?? merged.waitingKind ?? 'manual'),
      badge: h(Badge, { tone: spec.tone }, spec.label),
      title: pending.title,
      detail: pending.hardguardReason || pending.detail,
      actions: h(
        React.Fragment,
        null,
        h(
          Button,
          {
            variant: 'ghost',
            size: 'sm',
            disabled: actionBusy,
            'data-testid': `acp-deny-${merged.runId}`,
            onClick: () => {
              void handleDecision(false);
            },
          },
          t('denyAction'),
        ),
        h(
          Button,
          {
            variant: 'primary',
            size: 'sm',
            busy: actionBusy,
            disabled: actionBusy,
            'data-testid': `acp-allow-${merged.runId}`,
            onClick: () => {
              void handleDecision(true);
            },
          },
          t('allowOnce'),
        ),
      ),
    };
  }

  const diagnosticNode =
    status === 'error' && (merged.errorCode || merged.errorMessage)
      ? h(DiagnosticDisclosure, {
          title: t('diagnosticTitle'),
          text: [merged.errorCode, merged.errorMessage].filter(Boolean).join(': '),
          testId: `acp-diagnostic-${merged.runId}`,
        })
      : undefined;

  const steps = Array.isArray(merged.steps) ? merged.steps : [];
  const summary = typeof merged.summary === 'string' ? merged.summary : '';

  const stopControl =
    status === 'running' || status === 'waiting'
      ? {
          label: t('stopTask'),
          confirmLabel: t('stopConfirm'),
          confirmHint: t('stopConfirmHint'),
          onStop: () => {
            void handleStop();
          },
          busy: actionBusy,
          testId: 'acp-stop-' + merged.runId,
        }
      : undefined;

  const directory =
    typeof merged.cwd === 'string' && merged.cwd
      ? {
          path: merged.cwd,
          label: t('directoryLabel'),
          copyLabel: t('copyValue'),
          copiedLabel: t('copiedValue'),
          testId: 'acp-cwd-' + merged.runId,
          copyTestId: 'acp-copy-cwd-' + merged.runId,
        }
      : undefined;

  const summaryMuted = !summary && activeStatus
    ? merged.activityPhase === 'thinking'
      ? t('progressThinking')
      : t('progressPlaceholder')
    : undefined;

  const visual = snapshot.agentVisualsById?.get(merged.agentId);
  const resolvedEmblem = resolveAcpAgentEmblem({
    agentId: merged.agentId,
    emblem: visual?.emblem || merged.emblem || 'AC',
    iconDataUrl: visual?.iconDataUrl || undefined,
  });
  const rawOutput = typeof merged.outputTail === 'string' ? merged.outputTail : '';
  const displayOutput = formatDisplayOutputTail(rawOutput);
  const outputCopy = rawOutput
    ? {
        text: rawOutput,
        label: t('copyOutput'),
        copiedLabel: t('copiedValue'),
        testId: `acp-copy-output-${merged.runId}`,
      }
    : undefined;

  return h(ChatTaskCard, {
    appearance,
    state: status,
    waitingKind: status === 'waiting' ? (merged.waitingKind ?? (pending?.hardguard ? 'hardguard' : 'manual')) : undefined,
    defaultExpanded: status === 'error',
    emblem: resolvedEmblem.content,
    emblemTone: resolvedEmblem.tone,
    title: merged.agentName || 'ACP',
    subtitle: merged.title || '',
    statusLabel: statusLabelOf(t, status),
    meta: fillTemplate(t('turnMeta'), { count: String(merged.turnCount || 1) }),
    expandLabel: t('expandDetails'),
    collapseLabel: t('collapseDetails'),
    stopControl,
    progressLabel: t('expandDetails'),
    summary,
    summaryMuted,
    stepCount: fillTemplate(t('stepCount'), { count: String(steps.length) }),
    approval: approvalProp,
    stepsTitle: t('stepsTitle'),
    steps,
    outputTitle: t('outputTitle'),
    output: displayOutput,
    outputCopy,
    diagnostic: diagnosticNode,
    directory,
    error: actionError || undefined,
    toggleTestId: `acp-task-toggle-${merged.runId}`,
    'data-testid': `acp-task-card-${merged.runId}`,
  });
}
