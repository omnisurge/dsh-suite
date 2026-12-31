import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import type {Context} from '@deepseek-ai/cordis';
import type {ToolDispatchExecution, ToolExecutionResult} from '@deepseek-ai/dsh-tools';

// Only the public event and service fields shared by the supported hosts.
interface Notice {
  id: string;
  role: 'user';
  source: {kind: 'omnisurge-subagent-failure'; form: 'notice'; summary: string};
  content: {type: 'text'; text: string}[];
}
interface Agent {
  id: string;
  session: {id: string};
  status: 'idle' | 'running';
  inbox: {nextStep: readonly unknown[]; nextTurn: readonly unknown[]};
  followup(message: Notice): void;
  steer(message: Notice): void;
}
interface RunInfo {id: string; runId: string; local: boolean; parentSessionId: string}
interface TurnEvent {
  type: string;
  data: {turn: number; reason?: {kind: string; error?: {code?: string}}};
}
interface TeamContext {
  agents: {get(id: string): Agent | undefined};
  subagents: {rootOf(agent: Agent): Agent; namesOf(agent: Agent): {self: string}};
  agentTeams: {isEnabled(agent: Agent): boolean};
  on(key: 'tools/execute', fn: (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>): void;
  on(key: 'subagent/start' | 'subagent/end', fn: (info: RunInfo) => void): void;
  on(key: 'agent/disposed' | 'agent/status', fn: (event: {agent: Agent}) => void): void;
  on(key: 'agent/inbox/inserted', fn: (event: {agent: Agent; message: {source: {kind: string; senderSessionId?: string}}}) => void): void;
  on(key: 'session/event', fn: (session: Agent['session'], event: TurnEvent) => void): void;
}

interface Watch {
  runId: string;
  parent: Agent;
  child: Agent;
  lastTurn?: number;
  failure?: string;
  timer?: ReturnType<typeof setTimeout>;
}

function cancel(watch: Watch) {
  clearTimeout(watch.timer);
  watch.timer = undefined;
  watch.failure = undefined;
}

function pending(agent: Agent) {
  return agent.inbox.nextStep.length + agent.inbox.nextTurn.length;
}

/** A parked child can still resume. Never claim it settled or consume its input. */
export function registerSubagentFailureNotice(ctx: Context) {
  const host = ctx as unknown as TeamContext;
  const {agents, subagents, agentTeams} = host;
  if (typeof agents.get !== 'function' || typeof subagents.rootOf !== 'function' ||
      typeof subagents.namesOf !== 'function' || typeof agentTeams.isEnabled !== 'function') {
    ctx.logger.warn('SUITE_SUBAGENT_NOTICE_UNAVAILABLE');
    return;
  }
  const watches = new Map<string, Watch>();
  // The start event omits delivery. Only track background tool invocations,
  // never programmatic activations whose result belongs to the caller.
  const invocation = new AsyncLocalStorage<{parentId?: string}>();
  host.on('tools/execute', async (exec, next) => {
    if (!exec.agent || !['subagent', 'subagent_fork', 'send_message'].includes(exec.name)) return next();
    const call: {parentId?: string} = {parentId: exec.agent.session.id};
    try {
      return await invocation.run(call, next);
    } finally {
      call.parentId = undefined;
    }
  });
  host.on('subagent/start', info => {
    if (!info.local || invocation.getStore()?.parentId !== info.parentSessionId) return;
    const parent = agents.get(info.parentSessionId);
    const child = agents.get(info.id);
    if (!parent || !child) return;
    const previous = watches.get(info.id);
    if (previous) cancel(previous);
    watches.set(info.id, {runId: info.runId, parent, child});
  });

  function schedule(watch: Watch) {
    const {parent, child, failure} = watch;
    if (!failure || watch.timer || child.status !== 'idle') return;
    // Give native settlement, disposal and immediate continuations priority.
    watch.timer = setTimeout(() => {
      cancel(watch);
      try {
        if (watches.get(child.id) !== watch || agents.get(child.id) !== child || agents.get(parent.id) !== parent ||
            child.status !== 'idle' || subagents.rootOf(child) !== subagents.rootOf(parent) ||
            !agentTeams.isEnabled(parent)) return;
        const count = pending(child);
        if (!count) return;
        // DSH supplies the full model-facing address, including named ancestors.
        const {self} = subagents.namesOf(child);
        const summary = `Background subagent ${self} failed (${failure}).`;
        const text = `${summary} It is idle with ${count} pending ${count === 1 ? 'message' : 'messages'}. Check task status and ownership before deciding whether to resume it.`;
        const message: Notice = {
          id: randomUUID(), role: 'user', content: [{type: 'text', text}],
          source: {kind: 'omnisurge-subagent-failure', form: 'notice', summary: summary.length <= 120 ? summary : `A background subagent failed (${failure}).`},
        };
        if (parent.status === 'idle') parent.followup(message);
        else parent.steer(message);
      } catch {
        // A failed send may already have appended the message. Never retry it.
        ctx.logger.warn('SUITE_SUBAGENT_NOTICE_FAILED');
      }
    }, 500);
  }

  host.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' && event.type !== 'turn/start') return;
    const watch = watches.get(session.id);
    if (!watch || watch.child.session !== session) return;
    const {turn, reason} = event.data;
    if (watch.lastTurn !== undefined && turn <= watch.lastTurn) return;
    cancel(watch);
    if (event.type === 'turn/start') return;
    watch.lastTurn = turn;
    if (reason?.kind !== 'error' || !pending(watch.child)) return;
    const code = reason.error?.code;
    watch.failure = code && ['TRANSPORT', 'TIMEOUT', 'SERVER', 'RATE_LIMIT'].includes(code) ? code : 'UNKNOWN';
    schedule(watch);
  });
  host.on('agent/status', ({agent}) => {
    const watch = watches.get(agent.id);
    if (watch?.child === agent) schedule(watch);
  });
  host.on('agent/inbox/inserted', ({agent, message: {source}}) => {
    if (source.kind !== 'subagent-settled' || !source.senderSessionId) return;
    const watch = watches.get(source.senderSessionId);
    if (watch?.parent === agent) cancel(watch);
  });
  host.on('subagent/end', ({id, runId}) => {
    const watch = watches.get(id);
    if (watch?.runId !== runId) return;
    cancel(watch);
    watches.delete(id);
  });
  host.on('agent/disposed', ({agent}) => {
    for (const [id, watch] of watches) {
      if (agent !== watch.parent && agent !== watch.child) continue;
      cancel(watch);
      watches.delete(id);
    }
  });
  ctx.effect(() => () => {
    for (const watch of watches.values()) cancel(watch);
    watches.clear();
    invocation.disable();
  }, 'omnisurge: release subagent failure notices');
}
