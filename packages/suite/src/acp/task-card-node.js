import * as React from 'react';
import { Badge, Button, ChatTaskCard } from '@omnisurge/dsh-ui';
import { ACP_MAX_OUTPUT_CHARS, ACP_MAX_STEPS } from '../acp-types.js';
import { DiagnosticDisclosure } from '../shared/DiagnosticDisclosure.js';
import { fillTemplate } from '../shared/client-copy.js';
import { unwrapRemoteResult } from '../shared/client-remote.js';
import { resolveAcpAgentEmblem } from './agent-emblem.js';
import { mergeDurableAndLiveRun } from './event-projection.js';

const h = React.createElement;

export const ACP_SILENCE_HINT_MS = 30_000;
const REAL_EPOCH_MS_FLOOR = 1_000_000_000_000;

function isRealEpochMs(ts) {
  return typeof ts === 'number' && Number.isFinite(ts) && ts >= REAL_EPOCH_MS_FLOOR;
}

function formatWaitDuration(t, elapsedMs) {
  const totalSec = Math.max(1, Math.floor(elapsedMs / 1_000));
  if (totalSec < 60) {
    return fillTemplate(t('waitingDurationSec'), { sec: String(totalSec) });
  }
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) {
    return fillTemplate(t('waitingDurationMin'), {
      min: String(totalMin),
      sec: String(totalSec % 60),
    });
  }
  return fillTemplate(t('waitingDurationHour'), {
    hour: String(Math.floor(totalMin / 60)),
    min: String(totalMin % 60),
  });
}

function formatDisplayOutputTail(raw, truncated) {
  if (typeof raw !== 'string' || !raw) return '';
  if (!truncated) return raw;
  const nl = raw.indexOf('\n');
  if (nl >= 0 && nl < 160 && nl + 1 < raw.length) {
    return raw.slice(nl + 1);
  }
  return raw;
}

function normalizeStepCountValue(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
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
  const [, setClockTick] = React.useState(0);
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
  const isLeadRun = typeof runId === 'string' && runId.startsWith('acp-lead-');
  const snapshot = liveStore
    ? liveStore.getSnapshot()
    : { loaded: false, leadLoaded: false, appearance: 'satin', runsById: new Map(), agentVisualsById: new Map(), leadBySessionId: new Map() };
  const leadSessionId = typeof durable?.parentSessionId === 'string' ? durable.parentSessionId : '';
  const leadView = isLeadRun && leadSessionId && snapshot.leadBySessionId
    ? snapshot.leadBySessionId.get(leadSessionId)
    : undefined;
  const durableIsTerminal = durable?.status === 'done' || durable?.status === 'error' || durable?.status === 'stopped';
  const leadViewActive = Boolean(leadView && (leadView.status === 'running' || leadView.status === 'waiting_permission'));
  const syntheticLeadRun = leadView && leadView.currentRunId && leadView.currentRunId === runId && (!durableIsTerminal || leadViewActive)
    ? {
        ...durable,
        runId,
        agentId: leadView.agentId ?? durable?.agentId ?? '',
        agentName: leadView.agentName ?? durable?.agentName ?? 'ACP',
        emblem: leadView.emblem ?? durable?.emblem ?? 'AC',
        status: leadView.status === 'waiting_permission'
          ? 'waiting'
          : leadView.status === 'running'
            ? 'running'
            : leadView.status === 'error'
              ? 'error'
              : leadView.status === 'disconnected'
                ? 'stopped'
                : 'done',
        waitingKind: leadView.waitingKind,
        pendingPermission: leadView.pendingPermission
          ? {
              requestId: leadView.pendingPermission.requestId,
              title: leadView.pendingPermission.title,
              detail: leadView.pendingPermission.detail,
              kind: leadView.pendingPermission.kind,
              hardguard: leadView.pendingPermission.hardguard,
              leadAgentEligible: false,
              waitingKind: leadView.waitingKind ?? 'manual',
              createdAt: leadView.updatedAt ?? 0,
            }
          : null,
        summary: leadView.summary || durable?.summary || '',
        steps: Array.isArray(leadView.steps) && leadView.steps.length > 0 ? leadView.steps : (durable?.steps ?? []),
        stepCount: normalizeStepCountValue(leadView.stepCount) ?? durable?.stepCount,
        plan: Array.isArray(leadView.plan) && leadView.plan.length > 0 ? leadView.plan : durable?.plan,
        errorCode: leadView.errorCode ?? durable?.errorCode,
        errorMessage: leadView.errorMessage ?? durable?.errorMessage,
        updatedAt: leadView.updatedAt || durable?.updatedAt || 0,
        lastEventAt: Math.max(
          typeof leadView.updatedAt === 'number' ? leadView.updatedAt : 0,
          typeof durable?.lastEventAt === 'number' ? durable.lastEventAt : 0,
        ),
      }
    : undefined;
  const liveRun = (runId && snapshot.runsById ? snapshot.runsById.get(runId) : undefined) ?? syntheticLeadRun;
  const liveLoaded = isLeadRun ? Boolean(snapshot.leadLoaded) : Boolean(snapshot.loaded);
  const merged = mergeDurableAndLiveRun(
    durable,
    liveRun,
    liveLoaded,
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

  React.useEffect(() => {
    if (status !== 'running') return undefined;
    const timer = setInterval(() => {
      setClockTick((tick) => tick + 1);
    }, 1_000);
    return () => clearInterval(timer);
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
    const useLeadRpc = isLeadRun && leadSessionId && typeof remote?.decideAcpLeadPermission === 'function';
    if (!remote || (!useLeadRpc && typeof remote.decideAcpPermission !== 'function')) {
      setActionError(fillTemplate(t('actionFailed'), { code: 'REMOTE_UNAVAILABLE' }));
      return;
    }
    const { sequence, isCurrent } = beginAction();
    setActionBusy(true);
    setActionError('');
    try {
      const raw = useLeadRpc
        ? await remote.decideAcpLeadPermission({
            sessionId: leadSessionId,
            requestId: pending.requestId,
            allow,
          })
        : await remote.decideAcpPermission({
            runId: merged.runId,
            requestId: pending.requestId,
            allow,
          });
      const res = unwrapRemoteResult(raw);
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
  const nowMs = Date.now();
  const lastActivityAt = Math.max(
    isRealEpochMs(merged.lastEventAt) ? merged.lastEventAt : 0,
    isRealEpochMs(merged.updatedAt) ? merged.updatedAt : 0,
  );
  const silenceMs = status === 'running' && lastActivityAt > 0
    ? Math.max(0, nowMs - lastActivityAt)
    : 0;
  const showSilenceHint = status === 'running' && silenceMs >= ACP_SILENCE_HINT_MS;
  let activeRunningStepIndex = -1;
  if (status === 'running') {
    for (let idx = steps.length - 1; idx >= 0; idx -= 1) {
      if (steps[idx]?.status === 'running') {
        activeRunningStepIndex = idx;
        break;
      }
    }
  }
  let displaySummary = summary;
  let displaySteps = steps;
  if (showSilenceHint) {
    if (activeRunningStepIndex >= 0) {
      const activeStep = steps[activeRunningStepIndex];
      const activeStepWaitMs = isRealEpochMs(activeStep?.startedAt)
        ? Math.max(silenceMs, nowMs - activeStep.startedAt)
        : silenceMs;
      const stepLabel = (typeof activeStep?.detail === 'string' && activeStep.detail)
        || (typeof activeStep?.kind === 'string' && activeStep.kind)
        || summary;
      displaySummary = stepLabel
        ? fillTemplate(t('progressWaitingStep'), {
            detail: stepLabel,
            duration: formatWaitDuration(t, activeStepWaitMs),
          })
        : fillTemplate(t('progressWaitingNoUpdate'), {
            duration: formatWaitDuration(t, silenceMs),
          });
      displaySteps = steps.map((step, idx) => {
        if (step?.status !== 'running') return step;
        const stepWaitMs = isRealEpochMs(step.startedAt)
          ? Math.max(0, nowMs - step.startedAt)
          : (idx === activeRunningStepIndex ? silenceMs : 0);
        if (idx !== activeRunningStepIndex && stepWaitMs < ACP_SILENCE_HINT_MS) return step;
        const effectiveWaitMs = idx === activeRunningStepIndex
          ? Math.max(silenceMs, stepWaitMs)
          : stepWaitMs;
        const waitMeta = fillTemplate(t('stepWaitingMeta'), {
          duration: formatWaitDuration(t, effectiveWaitMs),
        });
        return {
          ...step,
          meta: typeof step.meta === 'string' && step.meta ? `${step.meta} · ${waitMeta}` : waitMeta,
        };
      });
    } else {
      displaySummary = fillTemplate(t('progressWaitingNoUpdate'), {
        duration: formatWaitDuration(t, silenceMs),
      });
    }
  }

  const stopControl =
    !isLeadRun && (status === 'running' || status === 'waiting')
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

  const summaryMuted = !displaySummary && activeStatus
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
  const isOutputTruncated = Boolean(rawOutput) &&
    (typeof merged.outputTruncated === 'boolean' ? merged.outputTruncated : rawOutput.length >= ACP_MAX_OUTPUT_CHARS);
  const displayOutput = formatDisplayOutputTail(rawOutput, isOutputTruncated);
  const outputCopy = rawOutput
    ? {
        text: rawOutput,
        label: t('copyOutput'),
        copiedLabel: t('copiedValue'),
        testId: `acp-copy-output-${merged.runId}`,
      }
    : undefined;

  const reportedStepCount = normalizeStepCountValue(merged.stepCount);
  const stepTotal = reportedStepCount !== undefined
    ? Math.max(reportedStepCount, steps.length)
    : (steps.length < ACP_MAX_STEPS ? steps.length : undefined);
  const stepCountTruncated = stepTotal !== undefined && stepTotal > steps.length;
  const stepCountText = stepCountTruncated
    ? fillTemplate(t('stepCountTruncated'), { total: String(stepTotal), shown: String(steps.length) })
    : stepTotal !== undefined
      ? fillTemplate(t('stepCount'), { count: String(stepTotal) })
      : steps.length > 0
        ? fillTemplate(t('stepCountRecent'), { count: String(steps.length) })
        : undefined;
  const hasDualDetailViews = !isLeadRun && steps.length > 0 && displayOutput !== '';
  const compactTurnCount = String(merged.turnCount || 1);
  const compactLeadMetaText = stepTotal === undefined
    ? fillTemplate(t('leadCompactMetaRecent'), { count: compactTurnCount, steps: String(steps.length) })
    : stepCountTruncated
      ? fillTemplate(t('leadCompactMetaTruncated'), {
          count: compactTurnCount,
          total: String(stepTotal),
          shown: String(steps.length),
        })
      : fillTemplate(t('leadCompactMeta'), { count: compactTurnCount, steps: String(stepTotal) });

  const compactLead = isLeadRun && status === 'done';
  return h(ChatTaskCard, {
    key: runId,
    claimEntry: () => liveStore?.claimCardEntry?.(leadSessionId, runId) === true,
    collapseOnDone: isLeadRun,
    appearance,
    className: compactLead ? 'omni-ui-chatTaskCard--leadCompact' : undefined,
    state: status,
    waitingKind: status === 'waiting' ? (merged.waitingKind ?? (pending?.hardguard ? 'hardguard' : 'manual')) : undefined,
    defaultExpanded: status === 'error',
    emblem: resolvedEmblem.content,
    emblemTone: resolvedEmblem.tone,
    title: compactLead
      ? fillTemplate(t('leadProcessTitle'), { name: merged.agentName || 'ACP' })
      : (merged.agentName || 'ACP'),
    subtitle: isLeadRun ? '' : (merged.title || ''),
    statusLabel: statusLabelOf(t, status),
    meta: compactLead
      ? compactLeadMetaText
      : fillTemplate(t('turnMeta'), { count: compactTurnCount }),
    expandLabel: t('expandDetails'),
    collapseLabel: t('collapseDetails'),
    stopControl,
    progressLabel: t('expandDetails'),
    summary: compactLead ? '' : displaySummary,
    summaryMuted: compactLead ? undefined : summaryMuted,
    stepCount: compactLead ? undefined : stepCountText,
    approval: approvalProp,
    stepsMeta: !compactLead && !hasDualDetailViews && stepCountTruncated ? stepCountText : undefined,
    stepsTitle: t('stepsTitle'),
    steps: displaySteps,
    outputTitle: isLeadRun ? undefined : t('outputTitle'),
    outputMeta: isLeadRun ? undefined : (isOutputTruncated ? t('outputTailNotice') : undefined),
    output: isLeadRun ? '' : displayOutput,
    outputCopy: isLeadRun ? undefined : outputCopy,
    diagnostic: diagnosticNode,
    directory,
    error: actionError || undefined,
    toggleTestId: `acp-task-toggle-${merged.runId}`,
    'data-testid': `acp-task-card-${merged.runId}`,
  });
}
