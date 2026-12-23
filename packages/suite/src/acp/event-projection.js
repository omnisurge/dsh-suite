import {
  ACP_CHAT_NODE_KIND,
  ACP_HANDOFF_NODE_KIND,
  ACP_LEAD_RECORD_HANDOFF,
  ACP_MAX_OUTPUT_CHARS,
  ACP_MAX_PLAN_ENTRIES,
  ACP_MAX_STEPS,
  ACP_PLUGIN_RECORD_END,
  ACP_PLUGIN_RECORD_START,
  ACP_PLUGIN_RECORD_UPDATE,
  normalizeAcpUsage,
} from '../acp-types.js';

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function normalizeStepCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function tailOutput(text) {
  if (typeof text !== 'string') return '';
  return text.length <= ACP_MAX_OUTPUT_CHARS ? text : text.slice(text.length - ACP_MAX_OUTPUT_CHARS);
}

function normalizeSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const out = [];
  for (const item of rawSteps) {
    const rec = asObject(item);
    if (!rec || typeof rec.id !== 'string') continue;
    out.push({
      id: rec.id,
      status: typeof rec.status === 'string' ? rec.status : 'running',
      kind: typeof rec.kind === 'string' ? rec.kind : '步骤',
      detail: typeof rec.detail === 'string' ? rec.detail : '',
      ...(typeof rec.meta === 'string' && rec.meta ? { meta: rec.meta } : {}),
      ...(typeof rec.startedAt === 'number' ? { startedAt: rec.startedAt } : {}),
      ...(typeof rec.elapsedMs === 'number' ? { elapsedMs: rec.elapsedMs } : {}),
    });
  }
  return out.length <= ACP_MAX_STEPS ? out : out.slice(out.length - ACP_MAX_STEPS);
}

function normalizePlan(rawPlan) {
  if (!Array.isArray(rawPlan)) return [];
  const out = [];
  for (const item of rawPlan) {
    const rec = asObject(item);
    if (!rec || typeof rec.content !== 'string') continue;
    out.push({
      content: rec.content,
      status: typeof rec.status === 'string' ? rec.status : 'pending',
      ...(typeof rec.priority === 'string' && rec.priority ? { priority: rec.priority } : {}),
    });
    if (out.length >= ACP_MAX_PLAN_ENTRIES) break;
  }
  return out;
}

export function normalizeDurableRun(raw) {
  const rec = asObject(raw);
  if (!rec || typeof rec.runId !== 'string' || !rec.runId.trim()) return null;
  const usage = normalizeAcpUsage(rec.usage);
  const stepCount = normalizeStepCount(rec.stepCount);
  return {
    runId: rec.runId.trim(),
    acpSessionId: typeof rec.acpSessionId === 'string' ? rec.acpSessionId : null,
    childSessionId: typeof rec.childSessionId === 'string' ? rec.childSessionId : null,
    parentSessionId: typeof rec.parentSessionId === 'string' ? rec.parentSessionId : '',
    agentId: typeof rec.agentId === 'string' ? rec.agentId : '',
    agentName: typeof rec.agentName === 'string' ? rec.agentName : 'ACP',
    emblem: typeof rec.emblem === 'string' ? rec.emblem : 'AC',
    title: typeof rec.title === 'string' ? rec.title : '',
    cwd: typeof rec.cwd === 'string' ? rec.cwd : '',
    status: typeof rec.status === 'string' ? rec.status : 'running',
    ...(typeof rec.waitingKind === 'string' ? { waitingKind: rec.waitingKind } : {}),
    activityPhase: typeof rec.activityPhase === 'string' ? rec.activityPhase : 'idle',
    summary: typeof rec.summary === 'string' ? rec.summary : '',
    steps: normalizeSteps(rec.steps),
    ...(stepCount !== undefined ? { stepCount } : {}),
    outputTail: tailOutput(rec.outputTail),
    ...(typeof rec.outputTruncated === 'boolean' ? { outputTruncated: rec.outputTruncated } : {}),
    ...(typeof rec.errorCode === 'string' && rec.errorCode ? { errorCode: rec.errorCode } : {}),
    ...(typeof rec.errorMessage === 'string' && rec.errorMessage ? { errorMessage: rec.errorMessage } : {}),
    pendingPermission: null,
    startedAt: typeof rec.startedAt === 'number' ? rec.startedAt : 0,
    updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
    lastEventAt: typeof rec.lastEventAt === 'number' ? rec.lastEventAt : 0,
    ...(typeof rec.lastEventKind === 'string' && rec.lastEventKind ? { lastEventKind: rec.lastEventKind } : {}),
    eventCount: typeof rec.eventCount === 'number' ? rec.eventCount : 0,
    ...(typeof rec.idleMs === 'number' ? { idleMs: rec.idleMs } : {}),
    turnCount: typeof rec.turnCount === 'number' ? rec.turnCount : 1,
    ...(typeof rec.stopReason === 'string' && rec.stopReason ? { stopReason: rec.stopReason } : {}),
    ...(usage ? { usage } : {}),
    ...(typeof rec.thoughtTail === 'string' ? { thoughtTail: rec.thoughtTail } : {}),
    ...(Array.isArray(rec.plan) ? { plan: normalizePlan(rec.plan) } : {}),
    revision: 0,
  };
}

export function mergeDurableUpdate(prev, rawUpdate, isEnd) {
  const next = normalizeDurableRun(rawUpdate);
  if (!next) return prev;
  let status = next.status;
  if (isEnd && (status === 'running' || status === 'waiting')) {
    status = 'stopped';
  }
  // A durable update is a complete record for that moment: carrying keys the new record omits would
  // resurrect a previous turn's errorCode, waitingKind or plan.
  return {
    ...next,
    status,
    pendingPermission: null,
    revision: (typeof prev.revision === 'number' ? prev.revision : 0) + 1,
  };
}

export function mergeDurableAndLiveRun(durableData, liveRun, liveLoaded, interruptedSummary) {
  if (!durableData) return liveRun ?? null;
  if (liveRun) {
    const preferLive =
      liveRun.updatedAt >= durableData.updatedAt ||
      liveRun.turnCount > durableData.turnCount ||
      liveRun.pendingPermission !== null;
    const sameTurn = liveRun.runId === durableData.runId && liveRun.turnCount === durableData.turnCount;
    // steps is only the latest 30; stepCount is the optional real total. A live frame or durable
    // record written before the field existed can lack it, so a same-turn twin may lend its count.
    const inheritedStepCount = sameTurn
      ? normalizeStepCount(preferLive ? durableData.stepCount : liveRun.stepCount)
      : undefined;
    if (preferLive) {
      // The live snapshot is complete for its moment; merging the durable record underneath it would
      // keep a finished turn's errorCode or waitingKind alive into the next turn.
      if (normalizeStepCount(liveRun.stepCount) === undefined && inheritedStepCount !== undefined) {
        return { ...liveRun, stepCount: inheritedStepCount };
      }
      return { ...liveRun };
    }
    if (normalizeStepCount(durableData.stepCount) === undefined && inheritedStepCount !== undefined) {
      return { ...durableData, stepCount: inheritedStepCount };
    }
  }
  // Only a run that is absent from the live stream is orphaned. A live snapshot that is merely a
  // little older than the durable record (durable writes are synchronous, the stream is debounced)
  // must keep the card running instead of flashing "interrupted" every flush interval.
  if (!liveRun && liveLoaded === true && (durableData.status === 'running' || durableData.status === 'waiting')) {
    const { idleMs: _staleIdleMs, ...rest } = durableData;
    return {
      ...rest,
      status: 'stopped',
      waitingKind: undefined,
      pendingPermission: null,
      activityPhase: 'idle',
      summary: interruptedSummary || durableData.summary,
    };
  }
  return durableData;
}

export function createAcpConversationDefinition() {
  return {
    kind: ACP_CHAT_NODE_KIND,
    target: 'chat',
    match(event) {
      if (!event || typeof event !== 'object') return null;
      if (Object.prototype.hasOwnProperty.call(event, 'ignorable') && event.ignorable !== true) {
        return null;
      }
      const type = event.type;
      if (
        type !== ACP_PLUGIN_RECORD_START &&
        type !== ACP_PLUGIN_RECORD_UPDATE &&
        type !== ACP_PLUGIN_RECORD_END
      ) {
        return null;
      }
      const data = asObject(event.data);
      const runId = typeof data?.runId === 'string' ? data.runId.trim() : '';
      if (!runId) return null;
      return {
        id: runId,
        role: type === ACP_PLUGIN_RECORD_START ? 'start' : 'update',
        exclusive: true,
      };
    },
    start(_context, match) {
      return normalizeDurableRun(match?.event?.data);
    },
    update(context, match) {
      if (!context?.state) return normalizeDurableRun(match?.event?.data);
      return mergeDurableUpdate(
        context.state,
        match?.event?.data,
        match?.event?.type === ACP_PLUGIN_RECORD_END,
      );
    },
    buildViewNode(context) {
      if (!context?.start || !context.state) return null;
      const { event, location } = context.start;
      const stepStart = location?.kind === 'step' ? location.step.start?.seq : undefined;
      const after = event.data.leadAfterSeq;
      // Only Lead owns the entire reply. The first live chunk sits at +0.5 in this gap.
      // Keep the actual task event as the anchor for delegates and incomplete history.
      const anchorSeq = context.id.startsWith('acp-lead-') && Number.isSafeInteger(after)
        && after >= stepStart && after < event.seq
        ? after + 0.25 : event.seq;
      return {
        key: context.key,
        kind: ACP_CHAT_NODE_KIND,
        id: context.id,
        target: 'chat',
        anchorSeq,
        location,
        visibility: 'visible',
        groupTree: 'turn',
        data: context.state,
      };
    },
  };
}

export function normalizeHandoffRecord(raw) {
  const rec = asObject(raw);
  if (!rec) return null;
  const direction = rec.direction === 'exit' ? 'exit' : 'enter';
  const target = asObject(rec.targetModel);
  const targetModel = target && typeof target.provider === 'string' && typeof target.model === 'string'
    ? {
        provider: target.provider,
        model: target.model,
        ...(typeof target.reasoningEffort === 'string' ? { reasoningEffort: target.reasoningEffort } : {}),
      }
    : null;
  const agentPresetId = typeof rec.agentPresetId === 'string' && rec.agentPresetId.trim()
    ? rec.agentPresetId.trim()
    : '';
  const agentPresetName = typeof rec.agentPresetName === 'string' && rec.agentPresetName.trim()
    ? rec.agentPresetName.trim()
    : '';
  return {
    sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : '',
    direction,
    agentId: typeof rec.agentId === 'string' ? rec.agentId : '',
    agentName: typeof rec.agentName === 'string' && rec.agentName ? rec.agentName : (typeof rec.agentId === 'string' ? rec.agentId : 'ACP'),
    emblem: typeof rec.emblem === 'string' && rec.emblem ? rec.emblem : 'AC',
    targetModel,
    ...(agentPresetId ? { agentPresetId } : {}),
    ...(agentPresetName ? { agentPresetName } : {}),
    at: typeof rec.at === 'number' ? rec.at : 0,
  };
}

export function createAcpHandoffConversationDefinition() {
  return {
    kind: ACP_HANDOFF_NODE_KIND,
    target: 'chat',
    match(event) {
      if (!event || typeof event !== 'object') return null;
      if (Object.prototype.hasOwnProperty.call(event, 'ignorable') && event.ignorable !== true) {
        return null;
      }
      if (event.type !== ACP_LEAD_RECORD_HANDOFF) return null;
      const seq = typeof event.seq === 'number' ? event.seq : 0;
      return {
        id: `handoff-${seq}`,
        role: 'start',
        exclusive: true,
      };
    },
    start(_context, match) {
      return normalizeHandoffRecord(match?.event?.data);
    },
    buildViewNode(context) {
      if (!context?.start || !context.state) return null;
      return {
        key: context.key,
        kind: ACP_HANDOFF_NODE_KIND,
        id: context.id,
        target: 'chat',
        anchorSeq: context.start.event.seq,
        location: context.start.location,
        visibility: 'visible',
        groupTree: 'turn',
        data: context.state,
      };
    },
  };
}
