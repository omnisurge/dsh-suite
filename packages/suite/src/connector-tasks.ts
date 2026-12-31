import type {Context} from '@deepseek-ai/cordis';
import {defineTool, type InferArgs, type InferValue, type ParameterSchemaSpec, type ToolRunContext} from '@deepseek-ai/dsh-tools';
import {isAbsolute} from 'node:path';
import {resolveSessionApprovalGate} from './approval-policy.js';

const resultSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    status: {type: 'string', required: true, enum: ['ok', 'empty', 'partial', 'blocked', 'cancelled', 'failed']},
    code: {type: 'string', required: true},
    data: {type: 'json'},
  },
} as const;

export type ConnectorResult = InferValue<typeof resultSchema>;
export interface ConnectorTask<S extends ParameterSchemaSpec, R extends ConnectorResult = ConnectorResult> {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly parameters: S;
  readonly workspaceId: string;
  readonly credentialRef: string;
  readonly reason: {zh: string; en: string};
  run(args: InferArgs<S>, signal: AbortSignal, check: () => void): Promise<R>;
}
export interface ConnectorTasks {
  /** One registration represents one committed grant. Dispose it before replacing the grant. */
  register<const S extends ParameterSchemaSpec>(task: ConnectorTask<S>): () => void;
}
declare module '@deepseek-ai/cordis' {interface Context {omnisurgeConnectors: ConnectorTasks}}

interface Project {id: string; sessionIds: readonly string[]}
interface WorkspaceRegistry {
  resolveBySession?(id: string): Project | undefined;
  list?(): readonly Project[];
}
function sessionProject(registry: WorkspaceRegistry | undefined, id: string): Project | undefined {
  if (registry?.resolveBySession) return registry.resolveBySession(id);
  // Older registries publish membership on the workspace entities only.
  const matches = registry?.list?.().filter(row => row.sessionIds.includes(id));
  return matches?.length === 1 ? matches[0] : undefined;
}
function localProject(ctx: Context, exec: ToolRunContext, workspaceId: string): string | undefined {
  const session = exec.agent?.session;
  if (!session || session.header.origin === 'subagent' || exec.host || exec.parent?.host) return;
  if (ctx.get('sessions')?.get(session.id) !== session) return;
  const registry = ctx.get('workspaceRegistry' as never) as WorkspaceRegistry | undefined;
  const project = sessionProject(registry, session.id);
  if (!workspaceId || project?.id !== workspaceId || !project.sessionIds?.includes(session.id)) return;
  const view = session.readonlyView();
  const dir = view.getState('workingDirectory');
  const host = view.getState('workingDirectoryHost');
  if (dir?.meta.registered && dir.meta.error === false && host?.meta.registered && host.meta.error === false &&
      host.value === null && typeof dir.value === 'string' && isAbsolute(dir.value)) return dir.value;
}

interface ActiveRead {
  session: {id: string};
  workspaceId: string;
  reference: string;
  abort: AbortController;
}

/** The registry owns the tool lifetime, independent of the catalog and any one provider. */
export function createConnectorTasks(ctx: Context): ConnectorTasks {
  const registrations = new Map<string, () => void>();
  const pending = new Map<ToolRunContext['token'], ActiveRead>();
  function cancelSession(session: object) {
    for (const read of pending.values()) if (read.session === session) read.abort.abort();
  }
  ctx.on('session/event', (session, event: {type: string}) => {
    if (event.type === 'workspace-root/change') cancelSession(session);
  }, {global: true});
  ctx.on('session/disposed', cancelSession, {global: true});
  // A detach preserves the session and its directory. The committed record arrives before
  // the workspace entity refreshes, so use its membership, even when immediately reattached.
  ctx.on('domain/changed' as never, (change: {
    domain: string; table: string; key: string; operation: string; value?: {sessionIds?: readonly string[]};
  }) => {
    if (change.domain !== 'workspace' || change.table !== 'workspaces') return;
    for (const read of pending.values()) {
      if (read.workspaceId === change.key &&
          (change.operation === 'deleted' || !change.value?.sessionIds?.includes(read.session.id))) read.abort.abort();
    }
  }, {global: true});
  ctx.on('credentials/reference-updated', ref => {
    for (const read of pending.values()) if (read.reference === ref) read.abort.abort();
  }, {global: true});
  let closed = false;
  ctx.effect(() => () => {
    closed = true;
    for (const release of registrations.values()) release();
  });

  return {
    register(task) {
      if (closed || registrations.has(task.id)) throw new Error('CONNECTOR_REGISTRATION_UNAVAILABLE');
      const lifetime = new AbortController();
      const unregister = ctx.tools.register(defineTool({
        name: task.name, description: task.description, parameters: task.parameters,
        output: {schema: resultSchema, render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}]},
        isConcurrencySafe: () => false,
        async execute(args, exec): Promise<ConnectorResult> {
          if (Object.keys(args).some(k => !Object.hasOwn(task.parameters, k))) {
            return {status: 'blocked', code: 'UNSUPPORTED_INPUT'};
          }
          if (pending.has(exec.token)) return {status: 'blocked', code: 'ALREADY_RUNNING'};
          const session = exec.agent?.session;
          const cancelled = {status: 'cancelled', code: 'REQUEST_EXPIRED'} as const;
          if (lifetime.signal.aborted || exec.signal.aborted) return cancelled;
          if (!session) return {status: 'blocked', code: 'PROJECT_UNVERIFIED'};
          const abort = new AbortController();
          const signal = AbortSignal.any([abort.signal, exec.signal, lifetime.signal]);
          pending.set(exec.token, {abort, session, workspaceId: task.workspaceId, reference: task.credentialRef});
          try {
            const dir = localProject(ctx, exec, task.workspaceId);
            if (!dir) return {status: 'blocked', code: 'PROJECT_UNVERIFIED'};
            const current = () => !signal.aborted && exec.agent?.session === session &&
              localProject(ctx, exec, task.workspaceId) === dir;
            const gate = resolveSessionApprovalGate(ctx, session);
            if (gate.kind === 'ask') {
              const decision = await ctx.get('approval')?.request({
                agent: exec.agent, toolName: task.name, callId: exec.callId, signal,
                reason: task.reason.zh, displayReason: task.reason,
              });
              if (!current()) return cancelled;
              if (decision === 'cancelled') return {status: 'cancelled', code: 'APPROVAL_CANCELLED'};
              if (decision === 'rejected') return {status: 'blocked', code: 'APPROVAL_DENIED'};
              if (decision !== 'allowed-once') return {status: 'blocked', code: 'APPROVAL_UNAVAILABLE'};
            } else if (gate.kind !== 'allow-full-access') {
              return {status: 'blocked', code: 'APPROVAL_UNAVAILABLE'};
            }
            const check = () => {
              if (!current()) abort.abort();
              signal.throwIfAborted();
            };
            check();
            const result = await task.run(args, signal, check);
            return current() ? result : cancelled;
          } catch {
            // Service errors can include workspace paths, process arguments or credential details.
            return signal.aborted ? cancelled : {status: 'failed', code: 'CONNECTOR_UNAVAILABLE'};
          } finally {
            pending.delete(exec.token);
          }
        },
      }));
      const release = () => {
        if (lifetime.signal.aborted) return;
        lifetime.abort();
        registrations.delete(task.id);
        unregister();
      };
      registrations.set(task.id, release);
      return release;
    },
  };
}
