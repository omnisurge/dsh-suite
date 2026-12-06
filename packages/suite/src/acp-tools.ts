import { isAbsolute, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveMainSessionPermissionMode } from './acp-permission.js';
import { AcpServiceError, extractSessionId, type AcpService } from './acp-service.js';

interface WorkingDirectoryServiceLike {
  ensure?: (agent: unknown, signal: AbortSignal) => Promise<string>;
  get?: (session: unknown) => unknown;
  defaultDirectory?: string;
}

interface SessionProjectionsLike {
  stateOf?: (session: unknown, key: string) => unknown;
}

async function resolveSessionWorkspace(
  ctx: Context,
  exec: { readonly agent?: unknown; readonly session?: unknown; readonly signal: AbortSignal },
): Promise<string> {
  const wd = ctx.get('workingDirectory' as never) as WorkingDirectoryServiceLike | undefined;
  if (wd && typeof wd.ensure === 'function' && exec.agent) {
    try {
      const ensured = await wd.ensure(exec.agent, exec.signal);
      if (typeof ensured === 'string' && ensured.trim()) return ensured.trim();
    } catch {
      // Fall through to inspection fallbacks.
    }
  }
  const projections = ctx.get('sessionProjections' as never) as SessionProjectionsLike | undefined;
  if (projections && typeof projections.stateOf === 'function' && exec.session) {
    try {
      const dir = projections.stateOf(exec.session, 'workingDirectory');
      if (typeof dir === 'string' && dir.trim()) return dir.trim();
    } catch {
      // Ignore.
    }
  }
  if (wd && typeof wd.get === 'function' && exec.session) {
    try {
      const dir = wd.get(exec.session);
      if (typeof dir === 'string' && dir.trim()) return dir.trim();
    } catch {
      // Ignore.
    }
  }
  const agentRec = exec.agent as { workingDirectory?: unknown } | undefined;
  if (typeof agentRec?.workingDirectory === 'string' && agentRec.workingDirectory.trim()) {
    return agentRec.workingDirectory.trim();
  }
  if (typeof wd?.defaultDirectory === 'string' && wd.defaultDirectory.trim()) {
    return wd.defaultDirectory.trim();
  }
  throw new AcpServiceError(
    'ACP_WORKSPACE_UNAVAILABLE',
    'Current session working directory could not be resolved.',
  );
}

function resolveToolSession(exec: { readonly session?: unknown; readonly agent?: unknown }): unknown {
  if (exec.session !== undefined && exec.session !== null) return exec.session;
  const agentRec = exec.agent as { session?: unknown } | undefined;
  return agentRec?.session;
}

const STEP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    status: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    detail: { type: 'string', required: true },
    meta: { type: 'string' },
    startedAt: { type: 'number' },
    elapsedMs: { type: 'number' },
  },
} as const;

const PENDING_PERMISSION_SCHEMA = {
  oneOf: [
    { type: 'null' },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        requestId: { type: 'string', required: true },
        kind: { type: 'string', required: true },
        title: { type: 'string', required: true },
        detail: { type: 'string', required: true },
        targetPath: { type: 'string' },
        commandLine: { type: 'string' },
        hardguard: { type: 'boolean', required: true },
        hardguardReason: { type: 'string' },
        leadAgentEligible: { type: 'boolean', required: true },
        waitingKind: { type: 'string', required: true },
        createdAt: { type: 'number', required: true },
      },
    },
  ],
  required: true,
} as const;

const RUN_SNAPSHOT_PROPERTIES = {
  runId: { type: 'string', required: true },
  acpSessionId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
  childSessionId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
  parentSessionId: { type: 'string', required: true },
  anchorSeq: { type: 'number', required: true },
  agentId: { type: 'string', required: true },
  agentName: { type: 'string', required: true },
  emblem: { type: 'string', required: true },
  title: { type: 'string', required: true },
  cwd: { type: 'string', required: true },
  status: { type: 'string', required: true },
  waitingKind: { type: 'string' },
  activityPhase: { type: 'string', required: true },
  summary: { type: 'string', required: true },
  steps: { type: 'array', required: true, items: STEP_SCHEMA },
  outputTail: { type: 'string', required: true },
  outputTruncated: { type: 'boolean' },
  errorCode: { type: 'string' },
  errorMessage: { type: 'string' },
  pendingPermission: PENDING_PERMISSION_SCHEMA,
  startedAt: { type: 'number', required: true },
  updatedAt: { type: 'number', required: true },
  lastEventAt: { type: 'number', required: true },
  lastEventKind: { type: 'string' },
  eventCount: { type: 'number', required: true },
  idleMs: { type: 'number' },
  turnCount: { type: 'number', required: true },
  stopReason: { type: 'string' },
  revision: { type: 'number', required: true },
  usage: {
    type: 'object',
    additionalProperties: false,
    properties: {
      inputTokens: { type: 'number' },
      outputTokens: { type: 'number' },
      totalTokens: { type: 'number' },
      thoughtTokens: { type: 'number' },
      cachedReadTokens: { type: 'number' },
      cachedWriteTokens: { type: 'number' },
      costUsd: { type: 'number' },
    },
  },
  thoughtTail: { type: 'string' },
  plan: {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        content: { type: 'string', required: true },
        status: { type: 'string', required: true },
        priority: { type: 'string' },
      },
    },
  },
} as const;

// The target tools SDK only accepts a boolean additionalProperties. The service validates map keys and values.
const CONFIG_OPTIONS_SCHEMA = { type: 'object', additionalProperties: true } as const;

const LAST_ERROR_SCHEMA = {
  oneOf: [
    { type: 'null' },
    {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string', required: true },
        message: { type: 'string', required: true },
        at: { type: 'number', required: true },
        source: { type: 'string', required: true },
      },
    },
  ],
  required: true,
} as const;

function summarizeAcpAgents(agents: readonly { readonly enabled: boolean; readonly readiness: string }[]): string {
  const counts = new Map<string, number>();
  let disabled = 0;
  for (const agent of agents) {
    if (!agent.enabled) disabled += 1;
    counts.set(agent.readiness, (counts.get(agent.readiness) ?? 0) + 1);
  }
  const order: readonly [string, string][] = [
    ['ready', 'ready'],
    ['auth_required', 'auth_required'],
    ['unreachable', 'unreachable'],
    ['unverified', 'unverified'],
    ['missing', 'missing'],
    ['failed', 'failed'],
  ];
  const parts = order
    .filter(([key]) => (counts.get(key) ?? 0) > 0)
    .map(([key, label]) => `${counts.get(key)} ${label}`);
  if (disabled > 0) parts.push(`${disabled} disabled`);
  return `${agents.length} total (${parts.join(', ') || 'none'})`;
}

export function registerAcpTools(ctx: Context, service: AcpService): () => void {
  const stopAgents = ctx.tools.register(
    defineTool({
      name: 'acp_agents',
      description:
        'List available external ACP coding assistants (built-in presets such as Antigravity（反重力 / agy）, Claude Code（claude / cc）, Codex, OpenCode, Cursor Agent, Devin, plus custom agents), their aliases, binary detection, persisted probe readiness/lastError, credential health (never secret values), installHints, capability boundaries (external independent sandbox, optional controlled read-only MCP bridge status, plain text output, no parent context inheritance), and current session permission mode.',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            available: { type: 'boolean', required: true },
            code: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            summary: { type: 'string', required: true },
            permissionMode: { type: 'string', required: true },
            leadAgentAutoApproveWorkspace: { type: 'boolean', required: true },
            mcpBridgeEnabled: { type: 'boolean', required: true },
            mcpBridgeTools: { type: 'array', required: true, items: { type: 'string' } },
            agents: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  builtIn: { type: 'boolean', required: true },
                  enabled: { type: 'boolean', required: true },
                  displayName: { type: 'string', required: true },
                  aliases: { type: 'array', required: true, items: { type: 'string' } },
                  command: { type: 'string', required: true },
                  detected: { type: 'boolean', required: true },
                  resolvedCommand: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                  hasDanglingCredentials: { type: 'boolean', required: true },
                  danglingRefs: { type: 'array', required: true, items: { type: 'string' } },
                  probe: { type: 'string', required: true },
                  readiness: { type: 'string', required: true },
                  probedAt: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
                  probeCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                  probeDetail: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                  recoveryHint: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
                  lastError: LAST_ERROR_SCHEMA,
                  installHints: { type: 'array', required: true, items: { type: 'string' } },
                  authMethods: {
                    type: 'array',
                    required: true,
                    items: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        id: { type: 'string', required: true },
                        name: { type: 'string' },
                      },
                    },
                  },
                  capabilities: {
                    type: 'object',
                    additionalProperties: false,
                    required: true,
                    properties: {
                      loadSession: { type: 'boolean', required: true },
                      resumeSession: { type: 'boolean', required: true },
                      mcpHttp: { type: 'boolean' },
                      mcpSse: { type: 'boolean' },
                      outputSchema: { type: 'boolean', required: true },
                      inheritsParentContext: { type: 'boolean', required: true },
                      independentSandbox: { type: 'boolean', required: true },
                    },
                  },
                  defaultMode: { type: 'string' },
                  defaultModel: { type: 'string' },
                  defaultConfigOptions: CONFIG_OPTIONS_SCHEMA,
                  availableOptions: { type: 'array', required: true, items: {
                    type: 'object', additionalProperties: false, properties: {
                      id: { type: 'string', required: true }, name: { type: 'string', required: true },
                      type: { type: 'string', required: true }, category: { type: 'string' },
                      values: { type: 'array', required: true, items: { type: 'string' } },
                      truncated: { type: 'boolean', required: true },
                    },
                  } },
                },
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 10_000,
      isConcurrencySafe: () => true,
      execute: async (_args, exec) => {
        const session = resolveToolSession(exec as never);
        const cat = await service.catalog();
        const permissionMode = resolveMainSessionPermissionMode(ctx, session);
        const bridge = cat.settings.mcpBridge;
        const mcpBridgeEnabled = Boolean(bridge?.enabled);
        const mcpBridgeTools = mcpBridgeEnabled
          ? [
              ...(cat.availableBridgeTools ?? []),
              ...(cat.availableBridgeMcpServers ?? []).map((server) => `mcp__${server.name}__*`),
            ]
          : [];
        return {
          available: cat.available,
          code: cat.code,
          summary: summarizeAcpAgents(cat.agents),
          permissionMode,
          leadAgentAutoApproveWorkspace: cat.settings.leadAgentAutoApproveWorkspace,
          mcpBridgeEnabled,
          mcpBridgeTools,
          agents: cat.agents.map((a) => ({
            id: a.id,
            builtIn: a.builtIn,
            enabled: a.enabled,
            displayName: a.displayName,
            aliases: [...(a.aliases ?? [])],
            command: a.command,
            detected: a.detected,
            resolvedCommand: a.resolvedCommand,
            hasDanglingCredentials: a.hasDanglingCredentials,
            danglingRefs: a.danglingRefs,
            probe: a.probe,
            readiness: a.readiness,
            probedAt: a.probedAt ?? null,
            probeCode: a.probeCode ?? null,
            probeDetail: a.probeDetail ?? null,
            recoveryHint: a.recoveryHint ?? null,
            lastError: a.lastError ?? null,
            installHints: a.builtIn && !a.detected ? [...a.installHints] : [],
            authMethods: a.authMethods.map((m) => (m.name ? { id: m.id, name: m.name } : { id: m.id })),
            capabilities: {
              loadSession: Boolean(a.capabilities?.loadSession),
              resumeSession: Boolean(a.capabilities?.resumeSession),
              ...(typeof a.capabilities?.mcpHttp === 'boolean' ? { mcpHttp: a.capabilities.mcpHttp } : {}),
              ...(typeof a.capabilities?.mcpSse === 'boolean' ? { mcpSse: a.capabilities.mcpSse } : {}),
              outputSchema: false,
              inheritsParentContext: false,
              independentSandbox: true,
            },
            ...(a.defaultMode ? { defaultMode: a.defaultMode } : {}),
            ...(a.defaultModel ? { defaultModel: a.defaultModel } : {}),
            ...(a.defaultConfigOptions ? { defaultConfigOptions: a.defaultConfigOptions } : {}),
            availableOptions: a.discoveredOptions.slice(0, 12).map(option => {
              const values = [...new Set([
                ...(option.options ?? []).map(choice => choice.value),
                ...(option.groups ?? []).flatMap(group => group.options.map(choice => choice.value)),
              ])];
              return { id: option.id, name: option.name, type: option.type,
                ...(option.category ? { category: option.category } : {}), values: values.slice(0, 8), truncated: values.length > 8 };
            }),
          })),
        };
      },
    }),
  );

  const stopDelegate = ctx.tools.register(
    defineTool({
      name: 'acp_delegate',
      description:
        'Start an external ACP coding assistant task in the current conversation. Streams progress to an inline task card in the chat and supports multi-turn follow-up via acp_continue.',
      parameters: {
        agentId: { type: 'string', required: true, description: 'Canonical ID or unique alias/name of the enabled ACP assistant (from acp_agents, e.g. "antigravity", "反重力", "agy", "codex", "claude").' },
        prompt: { type: 'string', required: true, description: 'Initial task instruction sent to the external assistant.' },
        title: { type: 'string', description: 'Optional short display title for the inline task card.' },
        cwd: { type: 'string', description: 'Optional working directory (defaults to current session workspace).' },
        mode: { type: 'string', description: 'Optional ACP session mode override.' },
        model: { type: 'string', description: 'Optional ACP model override.' },
        configOptions: { ...CONFIG_OPTIONS_SCHEMA, description: 'Optional per-task ACP config overrides: map discovered option IDs to non-secret strings or booleans.' },
        waitMs: { type: 'number', description: 'Optional initial wait budget in milliseconds (0-120000).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: RUN_SNAPSHOT_PROPERTIES,
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 130_000,
      execute: async (args, exec) => {
        const session = resolveToolSession(exec as never);
        const workspaceDir = await resolveSessionWorkspace(ctx, exec as never);
        const rawCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '';
        const targetCwd = rawCwd ? (isAbsolute(rawCwd) ? rawCwd : resolve(workspaceDir, rawCwd)) : workspaceDir;
        const snapshot = await service.startDelegate({
          agentId: args.agentId,
          prompt: args.prompt,
          ...(args.title ? { title: args.title } : {}),
          cwd: targetCwd,
          workspaceDir,
          session,
          agent: (exec as { agent?: unknown }).agent,
          ...(args.mode ? { mode: args.mode } : {}),
          ...(args.model ? { model: args.model } : {}),
          ...(args.configOptions ? { configOptions: args.configOptions } : {}),
          ...(typeof args.waitMs === 'number' ? { waitMs: args.waitMs } : {}),
          signal: exec.signal,
        });
        return JSON.parse(JSON.stringify(snapshot));
      },
    }),
  );

  const stopContinue = ctx.tools.register(
    defineTool({
      name: 'acp_continue',
      description:
        'Continue an existing ACP task run in the same conversation session using its warm worker or session/resume.',
      parameters: {
        runId: { type: 'string', required: true, description: 'Run ID returned by acp_delegate.' },
        prompt: { type: 'string', required: true, description: 'Follow-up instruction for the next turn.' },
        mode: { type: 'string', description: 'Optional ACP session mode override.' },
        model: { type: 'string', description: 'Optional ACP model override.' },
        waitMs: { type: 'number', description: 'Optional initial wait budget in milliseconds (0-120000).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: RUN_SNAPSHOT_PROPERTIES,
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 130_000,
      execute: async (args, exec) => {
        const session = resolveToolSession(exec as never);
        const snapshot = await service.continueRun({
          runId: args.runId,
          prompt: args.prompt,
          session,
          agent: (exec as { agent?: unknown }).agent,
          ...(args.mode ? { mode: args.mode } : {}),
          ...(args.model ? { model: args.model } : {}),
          ...(typeof args.waitMs === 'number' ? { waitMs: args.waitMs } : {}),
          signal: exec.signal,
        });
        return JSON.parse(JSON.stringify(snapshot));
      },
    }),
  );

  const stopSteer = ctx.tools.register(
    defineTool({
      name: 'acp_steer',
      description:
        'Soft-interrupt the in-flight turn of an active ACP task without killing the external process: sends session/cancel, waits for the current turn to settle, then starts exactly one new turn on the same external session (turnCount + 1). The next turn reuses the warm connection when the cancelled turn settles cleanly; when the CLI exited on cancel, that same turn path reconnects and calls session/resume on the original session id. No automatic retry. acp_cancel remains the hard stop that terminates the process.',
      parameters: {
        runId: { type: 'string', required: true, description: 'Run ID returned by acp_delegate.' },
        prompt: { type: 'string', required: true, description: 'Corrective instruction for the next turn.' },
        waitMs: { type: 'number', description: 'Optional initial wait budget in milliseconds (0-120000).' },
        mode: { type: 'string', description: 'Optional ACP session mode override.' },
        model: { type: 'string', description: 'Optional ACP model override.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: RUN_SNAPSHOT_PROPERTIES,
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 130_000,
      execute: async (args, exec) => {
        const session = resolveToolSession(exec as never);
        const snapshot = await service.steerRun({
          runId: args.runId,
          prompt: args.prompt,
          session,
          agent: (exec as { agent?: unknown }).agent,
          ...(args.mode ? { mode: args.mode } : {}),
          ...(args.model ? { model: args.model } : {}),
          ...(typeof args.waitMs === 'number' ? { waitMs: args.waitMs } : {}),
          signal: exec.signal,
        });
        return JSON.parse(JSON.stringify(snapshot));
      },
    }),
  );

  const stopWait = ctx.tools.register(
    defineTool({
      name: 'acp_wait',
      description:
        'Wait for an active ACP task run to emit a pending permission request or reach completion/error/stopped state.',
      parameters: {
        runId: { type: 'string', required: true, description: 'Run ID returned by acp_delegate.' },
        timeoutMs: { type: 'number', description: 'Wait timeout in milliseconds (0-120000, default 25000).' },
        includeThought: { type: 'boolean', description: 'Include the bounded, redacted recent reasoning tail (thoughtTail, max 800 chars).' },
        includePlan: { type: 'boolean', description: 'Include the bounded structured plan list (plan, max 12 entries).' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            timedOut: { type: 'boolean', required: true },
            run: {
              type: 'object',
              required: true,
              additionalProperties: false,
              properties: RUN_SNAPSHOT_PROPERTIES,
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 130_000,
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const session = resolveToolSession(exec as never);
        const sessionId = extractSessionId(session);
        const res = await service.waitRun({
          runId: args.runId,
          sessionId,
          ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
          ...(typeof args.includeThought === 'boolean' ? { includeThought: args.includeThought } : {}),
          ...(typeof args.includePlan === 'boolean' ? { includePlan: args.includePlan } : {}),
          signal: exec.signal,
        });
        return JSON.parse(JSON.stringify({ timedOut: res.timedOut, run: res.snapshot }));
      },
    }),
  );

  const stopDecide = ctx.tools.register(
    defineTool({
      name: 'acp_decide_permission',
      description:
        'Approve or reject an eligible workspace-mode ACP permission request (where waitingKind is "assistant" and hardguard is false). Human-only hardguard or manual requests are always rejected.',
      parameters: {
        runId: { type: 'string', required: true, description: 'Run ID waiting for approval.' },
        requestId: { type: 'string', required: true, description: 'Pending permission requestId from acp_wait.' },
        allow: { type: 'boolean', required: true, description: 'Whether to allow once (true) or reject (false).' },
        reason: { type: 'string', description: 'Short justification recorded in the task audit trail.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            code: { type: 'string' },
            message: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 10_000,
      execute: async (args, exec) => {
        const session = resolveToolSession(exec as never);
        const callerSessionId = extractSessionId(session);
        const res = service.decidePermission({
          runId: args.runId,
          requestId: args.requestId,
          allow: args.allow,
          ...(args.reason ? { reason: args.reason } : {}),
          actor: 'assistant',
          callerSessionId,
        });
        if (!res.ok) {
          throw new AcpServiceError(res.code ?? 'ACP_PERMISSION_DENIED', res.message ?? 'Permission decision rejected.');
        }
        return res;
      },
    }),
  );

  const stopCancel = ctx.tools.register(
    defineTool({
      name: 'acp_cancel',
      description: 'Cancel an active ACP task run owned by the current session and clean up its external process.',
      parameters: {
        runId: { type: 'string', required: true, description: 'Run ID to cancel.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            code: { type: 'string' },
            message: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 15_000,
      execute: async (args, exec) => {
        const session = resolveToolSession(exec as never);
        const callerSessionId = extractSessionId(session);
        const res = await service.cancelRun({
          runId: args.runId,
          callerSessionId,
          enforceSession: true,
        });
        if (!res.ok) {
          throw new AcpServiceError(res.code ?? 'ACP_CANCEL_FAILED', res.message ?? 'Failed to cancel ACP run.');
        }
        return res;
      },
    }),
  );

  return () => {
    stopAgents();
    stopDelegate();
    stopContinue();
    stopSteer();
    stopWait();
    stopDecide();
    stopCancel();
  };
}
