import {AsyncLocalStorage} from 'node:async_hooks';
import type {Context} from '@deepseek-ai/cordis';
import type {ToolDispatchExecution, ToolExecutionResult} from '@deepseek-ai/dsh-tools';
import type {ForkBudget} from './ptc-plus-budget.js';

interface ForkGuardSlot {
  parent: string;
  token: symbol;
  release: () => void;
  runId?: string;
}

interface SubagentStartInfo {
  readonly provider?: string;
  readonly parentSessionId?: string;
  readonly runId?: string;
}
interface SubagentEndInfo { readonly runId: string }
interface DisposedSession { readonly id: string }

// The subagent events are not declared by the installed public types; keep the
// structural slice this guard reads next to the real Context it narrows.
interface ForkGuardContext {
  readonly agentPresets: {composedPreset(context: unknown): unknown};
  on(name: 'subagent/start', listener: (info: SubagentStartInfo) => void): () => boolean;
  on(name: 'subagent/end', listener: (info: SubagentEndInfo) => void): () => boolean;
  on(name: 'session/disposed', listener: (session: DisposedSession) => void): () => boolean;
  on(name: 'tools/execute', listener: (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>): () => boolean;
}

// Mount once per isolated host, alongside both presets. The current live agent
// composition is authoritative even when the session header predates a selection.
export function forkGuard(budget: ForkBudget) {
  return {
    name: 'omnisurge-ptc-plus-guard',
    inject: ['agentPresets', 'tools'],
    apply(ctx: Context) {
      const guard = ctx as unknown as ForkGuardContext;
      const active = new Set<ForkGuardSlot>();
      // A start event has the run id, the tool result only has a display name.
      // Pass an opaque token down the call chain, never the session or arguments.
      const invocation = new AsyncLocalStorage<symbol>();
      function release(slot: ForkGuardSlot) {
        if (active.delete(slot)) slot.release();
      }
      guard.on('subagent/start', info => {
        if (info.provider !== 'fork') return;
        const token = invocation.getStore();
        for (const slot of active) {
          if (slot.token === token && slot.parent === info.parentSessionId && !slot.runId) slot.runId = info.runId;
        }
      });
      guard.on('subagent/end', ({runId}) => {
        for (const slot of active) if (slot.runId === runId) release(slot);
      });
      guard.on('session/disposed', session => {
        for (const slot of active) if (slot.parent === session.id) release(slot);
      });
      ctx.effect(() => () => {
        for (const slot of active) release(slot);
        invocation.disable();
      });

      // The around hook runs after approval and before the tool body. Reserving
      // during pre-execute would leak slots on a later guard/approval refusal.
      guard.on('tools/execute', async (exec, next) => {
        // ACP tools/call enters the same pipeline without a run_code parent.
        if (exec.name !== 'subagent_fork' || !exec.agent ||
            guard.agentPresets.composedPreset(exec.agent.ctx) !== 'ptc-plus') return next();
        const {session} = exec.agent;
        const ticket = budget.tryReserve(session);
        if (!ticket.ok) {
          throw Error(`PTC_PLUS_FORK_LIMIT (${ticket.reason}). Wait for a child to finish or use subagent with a self-contained prompt.`);
        }
        const slot: ForkGuardSlot = {parent: session.id, token: Symbol(), release: ticket.release};
        active.add(slot);
        try {
          return await invocation.run(slot.token, next);
        } finally {
          if (!slot.runId) release(slot);
        }
      });
    },
  };
}
