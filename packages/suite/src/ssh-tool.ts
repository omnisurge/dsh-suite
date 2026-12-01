import { isAbsolute } from 'node:path';
import { domainToASCII, domainToUnicode } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { resolveSessionApprovalGate } from './approval-policy.js';
import limits from './limits.json' with { type: 'json' };
import type { SshService } from './ssh-service.js';
import {
  validateHostKeyInput,
  validateSshHost,
  validateSshId,
  validateSshLabel,
  validateSshPort,
  validateSshPurpose,
  validateSshUser,
} from './ssh-store.js';
import type {
  SshAgentExpectedState,
  SshAuditContext,
  SshConnectionDraft,
  SshConnectionSummary,
  SshSaveMode,
  SshTrustHostKeyInput,
  SshWriteOperationOptions,
} from './ssh-types.js';

export type SshToolOwner = Pick<
  SshService,
  | 'listConnections'
  | 'testConnection'
  | 'keygenConnection'
  | 'readPublicKey'
  | 'runCommand'
  | 'saveConnection'
  | 'trustHostKey'
  | 'setAgentAccess'
  | 'deleteConnection'
>;

const SSH_POLICY_ERROR_NAME = 'SshApprovalPolicyError';
const SSH_WRITE_TOOLS = new Set(['ssh_save', 'ssh_trust_host_key', 'ssh_set_agent_access', 'ssh_delete']);
const FORBIDDEN_SECRET_KEYS = new Set(['privateKey', 'passphrase', 'clearPassphrase', 'privateKeySource']);
const SSH_SAVE_ALLOWED_KEYS = new Set([
  'mode',
  'id',
  'label',
  'host',
  'port',
  'user',
  'purpose',
  'keyFilePath',
  'trustedHostKey',
]);
const SSH_TRUST_ALLOWED_KEYS = new Set(['connection', 'algorithm', 'fingerprint', 'replaceMismatch']);
const SSH_ACCESS_ALLOWED_KEYS = new Set(['connection', 'enabled']);
const SSH_DELETE_ALLOWED_KEYS = new Set(['connection']);

const rawMaxSshDeletes = (limits as Record<string, unknown>).maxSshDeletesPerSession;
const MAX_SSH_DELETES_PER_SESSION =
  typeof rawMaxSshDeletes === 'number' && Number.isInteger(rawMaxSshDeletes) && rawMaxSshDeletes > 0
    ? rawMaxSshDeletes
    : 5;

const BIDI_AND_ZERO_WIDTH_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
const HAS_BIDI_AND_ZERO_WIDTH_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u;
const CONTROL_AND_BREAK_RE = /[\r\n\u0000-\u001f\u007f-\u009f]+/gu;

interface SshSessionQuotaState {
  deleteCount: number;
  reservedDeletes: number;
  rejectedCount: number;
}

type PendingSshApproval =
  | {
      toolName: 'ssh_save';
      state: SshSessionQuotaState;
      draft: SshConnectionDraft;
      mode: SshSaveMode;
      serviceOptions: SshWriteOperationOptions;
    }
  | {
      toolName: 'ssh_trust_host_key';
      state: SshSessionQuotaState;
      input: SshTrustHostKeyInput;
      serviceOptions: SshWriteOperationOptions;
    }
  | {
      toolName: 'ssh_set_agent_access';
      state: SshSessionQuotaState;
      connectionId: string;
      enabled: boolean;
      serviceOptions: SshWriteOperationOptions;
    }
  | {
      toolName: 'ssh_delete';
      state: SshSessionQuotaState;
      connectionId: string;
      serviceOptions: SshWriteOperationOptions;
    };

const SSH_CONNECTION_SUMMARY_PROPERTIES = {
  id: { type: 'string', required: true },
  label: { type: 'string', required: true },
  host: { type: 'string', required: true },
  port: { type: 'integer', required: true },
  user: { type: 'string', required: true },
  purpose: { type: 'string', required: true },
  authMode: { type: 'string', enum: ['key'], required: true },
  credentialKey: { type: 'string', required: true },
  credentialConfigured: { type: 'boolean', required: true },
  hostKey: {
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          algorithm: { type: 'string', required: true },
          fingerprint: { type: 'string', required: true },
          trustedAt: { type: 'string', required: true },
        },
      },
      { type: 'null' },
    ],
    required: true,
  },
  agentAccess: { type: 'string', enum: ['off', 'on'], required: true },
  verifiedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
  lastServerBanner: { oneOf: [{ type: 'string' }, { type: 'null' }] },
  lastLatencyMs: { oneOf: [{ type: 'number' }, { type: 'null' }] },
  lastErrorCode: { oneOf: [{ type: 'string' }, { type: 'null' }] },
} as const;

const SSH_SAVE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    connection: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: SSH_CONNECTION_SUMMARY_PROPERTIES,
    },
  },
} as const;

function getOptionalService<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as unknown as { get?: (serviceName: string) => unknown }).get;
  return typeof getter === 'function' ? (getter.call(ctx, name) as T | undefined) : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
  } else {
    for (const prop of Object.values(value as Record<string, unknown>)) {
      deepFreeze(prop);
    }
  }
  return Object.freeze(value);
}

function checkAllowedKeys(args: Record<string, unknown>, allowed: readonly string[], toolName: string): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new Error(`${toolName} does not accept unexpected argument "${key}"`);
    }
  }
}

function denyPolicy(code: string, reason: string) {
  return {
    kind: 'deny' as const,
    reason,
    info: { name: SSH_POLICY_ERROR_NAME, code },
  };
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function extractSessionId(agent: unknown): string | null {
  if (!agent || typeof agent !== 'object') return null;
  const session = (agent as { session?: unknown }).session;
  if (!session || typeof session !== 'object') return null;
  return nonEmptyString((session as Record<string, unknown>).id);
}

function readParentSessionId(session: unknown): string | null {
  if (!session || typeof session !== 'object') return null;
  const header = (session as { header?: unknown }).header;
  if (!header || typeof header !== 'object') return null;
  return nonEmptyString((header as Record<string, unknown>).parentSession);
}

function buildAgentAudit(exec: unknown): SshAuditContext {
  const rec = exec && typeof exec === 'object' ? (exec as { agent?: unknown; callId?: unknown }) : undefined;
  return {
    actor: 'agent',
    sessionId: extractSessionId(rec?.agent),
    callId: nonEmptyString(rec?.callId),
  };
}

function sanitizePromptText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return raw
    .replace(BIDI_AND_ZERO_WIDTH_RE, '')
    .replace(CONTROL_AND_BREAK_RE, ' ')
    .replace(/ {2,}/gu, ' ')
    .trim();
}

function formatHostForPrompt(rawHost: string): {
  hostDisplay: string;
  warningZh: string | null;
  warningEn: string | null;
} {
  const cleanHost = sanitizePromptText(rawHost);
  const ascii = domainToASCII(cleanHost) || cleanHost;
  const hasNonAscii = /[^\x20-\x7e]/u.test(cleanHost);
  const hasPunycode = cleanHost.toLowerCase().includes('xn--') || ascii.toLowerCase().includes('xn--');
  if (!hasNonAscii && !hasPunycode) {
    return { hostDisplay: cleanHost, warningZh: null, warningEn: null };
  }
  const unicode = domainToUnicode(ascii) || cleanHost;
  return {
    hostDisplay: ascii,
    warningZh: `警告：检测到 IDN/Punycode 主机名（ASCII: ${ascii}${unicode !== ascii ? `，Unicode: ${unicode}` : ''}），请核对防止同形字欺骗`,
    warningEn: `Warning: IDN/Punycode hostname detected (ASCII: ${ascii}${unicode !== ascii ? `, Unicode: ${unicode}` : ''}); verify against homograph spoofing`,
  };
}

function validateKeyFilePathSyntax(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('keyFilePath must be a non-empty string');
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 1024) {
    throw new Error('keyFilePath must be a non-empty path up to 1024 characters');
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed) || HAS_BIDI_AND_ZERO_WIDTH_RE.test(trimmed)) {
    throw new Error('keyFilePath contains forbidden control or invisible characters');
  }
  if (!isAbsolute(trimmed) && !trimmed.startsWith('~/') && !trimmed.startsWith('~\\')) {
    throw new Error('keyFilePath must be an absolute path or start with "~/"');
  }
  return trimmed;
}

function snapshotExistingState(existing: SshConnectionSummary): SshAgentExpectedState {
  return {
    exists: true,
    host: existing.host,
    port: existing.port,
    user: existing.user,
    hostKey: existing.hostKey
      ? { algorithm: existing.hostKey.algorithm, fingerprint: existing.hostKey.fingerprint }
      : null,
    credentialConfigured: existing.credentialConfigured,
  };
}

function rethrowAgentServiceError(error: unknown, signal?: AbortSignal): never {
  if (error instanceof RemoteError) {
    throw error;
  }
  if (signal?.aborted && error instanceof Error && (error.name === 'AbortError' || (error as { code?: unknown }).code === 'ABORT_ERR')) {
    throw error;
  }
  throw new Error('SSH_OPERATION_FAILED: SSH operation failed');
}

function buildSshSavePrompt(args: {
  mode: SshSaveMode;
  id: string;
  label: string;
  host: string;
  port: number;
  user: string;
  purpose: string;
  keyFilePath?: string;
  trustedHostKey?: { algorithm: string; fingerprint: string };
  existing?: SshConnectionSummary;
}): { reason: string; displayReason: { en: string; zh: string } } {
  const { hostDisplay, warningZh, warningEn } = formatHostForPrompt(args.host);
  const cleanUser = sanitizePromptText(args.user);
  const cleanId = sanitizePromptText(args.id);
  const cleanLabel = sanitizePromptText(args.label);
  const cleanPurpose = sanitizePromptText(args.purpose);
  const cleanKeyPath = args.keyFilePath !== undefined ? sanitizePromptText(args.keyFilePath) : null;
  const actionZh = args.mode === 'create' ? '新建' : '更新';
  const actionEn = args.mode === 'create' ? 'create' : 'update';

  const zhLines = [
    `SSH 连接批准（${actionZh} · ${cleanUser}@${hostDisplay}:${String(args.port)} · ${cleanId}）`,
  ];
  const enLines = [
    `SSH connection approval (${actionEn} · ${cleanUser}@${hostDisplay}:${String(args.port)} · ${cleanId})`,
  ];

  if (warningZh !== null && warningEn !== null) {
    zhLines.push(warningZh);
    enLines.push(warningEn);
  }

  if (
    args.mode === 'update' &&
    args.existing !== undefined &&
    (args.existing.host !== args.host || args.existing.port !== args.port) &&
    args.existing.hostKey !== null
  ) {
    const prevHost = formatHostForPrompt(args.existing.host).hostDisplay;
    zhLines.push(
      `提示：端点由 ${prevHost}:${String(args.existing.port)} 变更为 ${hostDisplay}:${String(args.port)}，保存后将清空旧主机指纹（需重新验证）`,
    );
    enLines.push(
      `Notice: endpoint changed from ${prevHost}:${String(args.existing.port)} to ${hostDisplay}:${String(args.port)}; saving will clear the previously pinned host key`,
    );
  }

  if (args.mode === 'update' && cleanKeyPath !== null && args.existing?.credentialConfigured === true) {
    zhLines.push('警告：将覆盖现有私钥（不可恢复）');
    enLines.push('Warning: this will overwrite the existing stored private key (irreversible)');
  }

  if (cleanKeyPath !== null) {
    zhLines.push(`私钥来源: 从 ~/.ssh 导入 (${cleanKeyPath})`);
    enLines.push(`Private key source: import from file (${cleanKeyPath})`);
  } else if (args.mode === 'create') {
    zhLines.push('私钥来源: 暂不导入（可后续通过 ssh_keygen 或设置页配置）');
    enLines.push('Private key source: none (configure later via ssh_keygen or UI)');
  } else {
    zhLines.push('私钥来源: 保留现有凭据');
    enLines.push('Private key source: keep existing');
  }

  if (args.trustedHostKey !== undefined) {
    const cleanAlg = sanitizePromptText(args.trustedHostKey.algorithm);
    const cleanFp = sanitizePromptText(args.trustedHostKey.fingerprint);
    zhLines.push(`主机指纹（保存时实时探测核验）: ${cleanAlg} ${cleanFp}`);
    enLines.push(`Host key (probed and verified on save): ${cleanAlg} ${cleanFp}`);
  }

  const accessZh =
    args.mode === 'create'
      ? '默认关闭 (off)'
      : `保持原状 (${args.existing?.agentAccess === 'on' ? 'on' : 'off'})`;
  const accessEn =
    args.mode === 'create'
      ? 'off (default)'
      : `unchanged (${args.existing?.agentAccess === 'on' ? 'on' : 'off'})`;
  zhLines.push(`Agent 执行权限: ${accessZh}`);
  enLines.push(`Agent execution access: ${accessEn}`);

  zhLines.push(`名称: ${cleanLabel}`);
  enLines.push(`Label: ${cleanLabel}`);
  if (cleanPurpose.length > 0) {
    zhLines.push(`用途: ${cleanPurpose}`);
    enLines.push(`Purpose: ${cleanPurpose}`);
  }

  return {
    reason: `Approve ${actionEn} SSH connection ${cleanId} (${cleanUser}@${hostDisplay}:${String(args.port)})`,
    displayReason: { en: enLines.join('\n'), zh: zhLines.join('\n') },
  };
}

function buildSshTrustPrompt(args: {
  existing: SshConnectionSummary;
  algorithm: string;
  fingerprint: string;
  isMismatch: boolean;
}): { reason: string; displayReason: { en: string; zh: string } } {
  const { existing } = args;
  const { hostDisplay, warningZh, warningEn } = formatHostForPrompt(existing.host);
  const cleanUser = sanitizePromptText(existing.user);
  const cleanId = sanitizePromptText(existing.id);
  const cleanLabel = sanitizePromptText(existing.label);
  const cleanAlg = sanitizePromptText(args.algorithm);
  const cleanFp = sanitizePromptText(args.fingerprint);

  const zhLines = [
    `SSH 主机指纹信任批准（${args.isMismatch ? '替换变更指纹' : '首次固定'} · ${cleanUser}@${hostDisplay}:${String(existing.port)} · ${cleanId}）`,
  ];
  const enLines = [
    `SSH host key approval (${args.isMismatch ? 'replace mismatched pin' : 'pin host key'} · ${cleanUser}@${hostDisplay}:${String(existing.port)} · ${cleanId})`,
  ];

  if (warningZh !== null && warningEn !== null) {
    zhLines.push(warningZh);
    enLines.push(warningEn);
  }
  if (args.isMismatch && existing.hostKey !== null) {
    zhLines.push('警告：将替换已有主机指纹（请核实并非中间人攻击）');
    enLines.push('Warning: replacing an existing pinned host key (verify against MITM risk)');
    zhLines.push(
      `原指纹: ${sanitizePromptText(existing.hostKey.algorithm)} ${sanitizePromptText(existing.hostKey.fingerprint)}`,
    );
    enLines.push(
      `Previous fingerprint: ${sanitizePromptText(existing.hostKey.algorithm)} ${sanitizePromptText(existing.hostKey.fingerprint)}`,
    );
  }
  zhLines.push(`目标指纹（保存前实时探测核验）: ${cleanAlg} ${cleanFp}`);
  enLines.push(`Target fingerprint (probed on save): ${cleanAlg} ${cleanFp}`);
  zhLines.push(`名称: ${cleanLabel}`);
  enLines.push(`Label: ${cleanLabel}`);

  return {
    reason: `Approve trusting host key for SSH connection ${cleanId} (${cleanUser}@${hostDisplay}:${String(existing.port)})`,
    displayReason: { en: enLines.join('\n'), zh: zhLines.join('\n') },
  };
}

function buildSshAccessPrompt(args: {
  existing: SshConnectionSummary;
  enabled: boolean;
}): { reason: string; displayReason: { en: string; zh: string } } {
  const { existing, enabled } = args;
  const { hostDisplay, warningZh, warningEn } = formatHostForPrompt(existing.host);
  const cleanUser = sanitizePromptText(existing.user);
  const cleanId = sanitizePromptText(existing.id);
  const cleanLabel = sanitizePromptText(existing.label);

  const zhLines = [
    `SSH Agent 授权批准（${enabled ? '开启远程执行权限' : '关闭远程执行权限'} · ${cleanUser}@${hostDisplay}:${String(existing.port)} · ${cleanId}）`,
  ];
  const enLines = [
    `SSH Agent access approval (${enabled ? 'enable remote execution' : 'disable remote execution'} · ${cleanUser}@${hostDisplay}:${String(existing.port)} · ${cleanId})`,
  ];

  if (warningZh !== null && warningEn !== null) {
    zhLines.push(warningZh);
    enLines.push(warningEn);
  }
  if (enabled) {
    zhLines.push('警告：同意后将授予 Agent 通过 ssh_run 在此连接上执行远程命令的权限');
    enLines.push('Warning: approving grants the Agent permission to run remote commands via ssh_run on this connection');
  } else {
    zhLines.push('变更：将撤销 Agent 通过 ssh_run 在此连接上执行远程命令的权限');
    enLines.push('Change: revokes Agent permission to run remote commands via ssh_run on this connection');
  }
  zhLines.push(`名称: ${cleanLabel}`);
  enLines.push(`Label: ${cleanLabel}`);

  return {
    reason: `Approve setting agentAccess=${enabled ? 'on' : 'off'} for SSH connection ${cleanId} (${cleanUser}@${hostDisplay}:${String(existing.port)})`,
    displayReason: { en: enLines.join('\n'), zh: zhLines.join('\n') },
  };
}

function buildSshDeletePrompt(args: {
  existing: SshConnectionSummary;
  usedDeletes: number;
  maxDeletes: number;
}): { reason: string; displayReason: { en: string; zh: string } } {
  const { existing, usedDeletes, maxDeletes } = args;
  const { hostDisplay, warningZh, warningEn } = formatHostForPrompt(existing.host);
  const cleanUser = sanitizePromptText(existing.user);
  const cleanId = sanitizePromptText(existing.id);
  const cleanLabel = sanitizePromptText(existing.label);
  const cleanPurpose = sanitizePromptText(existing.purpose);

  const zhLines = [
    `SSH 连接删除批准（删除连接与密钥 · ${cleanUser}@${hostDisplay}:${String(existing.port)} · ${cleanId}）`,
  ];
  const enLines = [
    `SSH connection deletion approval (delete connection & key · ${cleanUser}@${hostDisplay}:${String(existing.port)} · ${cleanId})`,
  ];

  if (warningZh !== null && warningEn !== null) {
    zhLines.push(warningZh);
    enLines.push(warningEn);
  }
  zhLines.push('警告：同意后将永久删除该连接配置，并从系统凭据库移除保存的私钥与口令（不可恢复）');
  enLines.push('Warning: approving permanently removes the connection and deletes its stored private key and passphrase (irreversible)');
  zhLines.push(`名称: ${cleanLabel}`);
  enLines.push(`Label: ${cleanLabel}`);
  if (cleanPurpose.length > 0) {
    zhLines.push(`用途: ${cleanPurpose}`);
    enLines.push(`Purpose: ${cleanPurpose}`);
  }
  zhLines.push(`本会话已删/上限: ${String(usedDeletes)}/${String(maxDeletes)}`);
  enLines.push(`Session deletions used/limit: ${String(usedDeletes)}/${String(maxDeletes)}`);

  return {
    reason: `Approve deleting SSH connection ${cleanId} (${cleanUser}@${hostDisplay}:${String(existing.port)})`,
    displayReason: { en: enLines.join('\n'), zh: zhLines.join('\n') },
  };
}

/**
 * Register all 9 Agent-facing SSH tools (ADR-120 + ADR-132):
 * 5 read/exec tools (`ssh_list`, `ssh_test`, `ssh_keygen`, `ssh_public_key`, `ssh_run`)
 * + 4 per-call 2B approval-gated write tools (`ssh_save`, `ssh_trust_host_key`, `ssh_set_agent_access`, `ssh_delete`).
 */
export function registerSshTools(ctx: Context, service: SshToolOwner): () => void {
  const parentSessionById = new Map<string, string>();
  const deleteStatesByLeadId = new Map<string, SshSessionQuotaState>();
  const deleteStatesByAgent = new WeakMap<object, SshSessionQuotaState>();
  const pendingApprovals = new WeakMap<object, PendingSshApproval>();
  const reservedDeleteExecs = new WeakMap<object, SshSessionQuotaState>();

  const releaseDeleteReservation = (exec: unknown): void => {
    if (!exec || typeof exec !== 'object') return;
    const state = reservedDeleteExecs.get(exec);
    if (!state) return;
    reservedDeleteExecs.delete(exec);
    state.reservedDeletes = Math.max(0, state.reservedDeletes - 1);
  };

  const lookupSessionById = (sessionId: string): unknown => {
    const agents = getOptionalService<{ get?: (id: string) => { session?: unknown } | undefined }>(ctx, 'agents');
    const fromAgent = typeof agents?.get === 'function' ? agents.get(sessionId)?.session : undefined;
    if (fromAgent && typeof fromAgent === 'object') return fromAgent;
    const sessions = getOptionalService<{ get?: (id: string) => unknown }>(ctx, 'sessions');
    const fromSessions = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined;
    return fromSessions && typeof fromSessions === 'object' ? fromSessions : undefined;
  };

  const resolveLeadSessionKey = (agent: unknown): string | null => {
    if (!agent || typeof agent !== 'object') return null;
    const session = (agent as { session?: unknown }).session;
    const sessionId = extractSessionId(agent);
    if (sessionId === null) return null;
    const directParent = readParentSessionId(session);
    if (directParent !== null && directParent !== sessionId) {
      parentSessionById.set(sessionId, directParent);
    }
    let current = sessionId;
    const visited = new Set<string>([current]);
    for (let depth = 0; depth < 64; depth += 1) {
      let nextParent = parentSessionById.get(current) ?? null;
      if (nextParent === null) {
        nextParent = readParentSessionId(lookupSessionById(current));
        if (nextParent !== null && nextParent !== current) {
          parentSessionById.set(current, nextParent);
        }
      }
      if (nextParent === null || visited.has(nextParent)) break;
      visited.add(nextParent);
      current = nextParent;
    }
    return current;
  };

  const getQuotaState = (agent: object): SshSessionQuotaState => {
    const leadKey = resolveLeadSessionKey(agent);
    if (leadKey !== null) {
      let state = deleteStatesByLeadId.get(leadKey);
      if (!state) {
        state = { deleteCount: 0, reservedDeletes: 0, rejectedCount: 0 };
        deleteStatesByLeadId.set(leadKey, state);
      }
      return state;
    }
    let state = deleteStatesByAgent.get(agent);
    if (!state) {
      state = { deleteCount: 0, reservedDeletes: 0, rejectedCount: 0 };
      deleteStatesByAgent.set(agent, state);
    }
    return state;
  };

  const consumePendingApproval = <T extends PendingSshApproval['toolName']>(
    exec: unknown,
    toolName: T,
  ): Extract<PendingSshApproval, { toolName: T }> => {
    const pending = exec && typeof exec === 'object' ? pendingApprovals.get(exec) : undefined;
    if (exec && typeof exec === 'object') {
      pendingApprovals.delete(exec);
    }
    if (!pending || pending.toolName !== toolName) {
      throw Object.assign(
        new Error(`SSH_APPROVAL_REQUIRED: ${toolName} requires pre-execute user approval before execution`),
        { code: 'SSH_APPROVAL_REQUIRED' },
      );
    }
    return pending as Extract<PendingSshApproval, { toolName: T }>;
  };

  const stopPreExecute = ctx.on(
    'tools/pre-execute',
    async (exec, next) => {
      if (!SSH_WRITE_TOOLS.has(exec.name)) {
        return next();
      }

      const args = exec.arguments;
      if (!isPlainRecord(args)) {
        return denyPolicy('SSH_INVALID_DRAFT', `${exec.name} arguments must be an object`);
      }

      // Parse & validate arguments strictly before checking or prompting approval.
      let prepared:
        | {
            kind: 'ssh_save';
            draft: SshConnectionDraft;
            mode: SshSaveMode;
            expectedState: SshAgentExpectedState;
            verifyHostKeyBeforeSave: boolean;
            prompt: { reason: string; displayReason: { en: string; zh: string } };
          }
        | {
            kind: 'ssh_trust_host_key';
            input: SshTrustHostKeyInput;
            expectedState: SshAgentExpectedState;
            prompt: { reason: string; displayReason: { en: string; zh: string } };
          }
        | {
            kind: 'ssh_set_agent_access';
            connectionId: string;
            enabled: boolean;
            expectedState: SshAgentExpectedState;
            prompt: { reason: string; displayReason: { en: string; zh: string } };
          }
        | {
            kind: 'ssh_delete';
            connectionId: string;
            existing: SshConnectionSummary;
            expectedState: SshAgentExpectedState;
          };

      if (exec.name === 'ssh_save') {
        for (const key of Object.keys(args)) {
          if (FORBIDDEN_SECRET_KEYS.has(key)) {
            return denyPolicy(
              'SSH_AGENT_SECRET_ARG_FORBIDDEN',
              'SSH_AGENT_SECRET_ARG_FORBIDDEN: ssh_save does not accept privateKey, passphrase, clearPassphrase, or privateKeySource. Use Capabilities & Connections -> SSH settings drawer to paste keys or enter passphrases, pass keyFilePath under ~/.ssh, or run ssh_keygen.',
            );
          }
        }
        if (Object.hasOwn(args, 'agentAccess')) {
          return denyPolicy(
            'SSH_AGENT_ACCESS_USE_DEDICATED_TOOL',
            'SSH_AGENT_ACCESS_USE_DEDICATED_TOOL: ssh_save cannot set agentAccess; new connections default to off and updates preserve existing access. Use ssh_set_agent_access instead.',
          );
        }
        for (const key of Object.keys(args)) {
          if (!SSH_SAVE_ALLOWED_KEYS.has(key)) {
            return denyPolicy('SSH_INVALID_DRAFT', `ssh_save does not accept unexpected argument "${key}"`);
          }
        }
        if (args.mode !== 'create' && args.mode !== 'update') {
          return denyPolicy('SSH_INVALID_DRAFT', 'ssh_save mode must be "create" or "update"');
        }
        const mode: SshSaveMode = args.mode;
        if (mode === 'update' && args.trustedHostKey !== undefined) {
          return denyPolicy(
            'SSH_TRUST_USE_DEDICATED_TOOL',
            'SSH_TRUST_USE_DEDICATED_TOOL: ssh_save(mode:"update") cannot modify trustedHostKey; use ssh_trust_host_key instead.',
          );
        }

        let id: string;
        let label: string;
        let host: string;
        let port: number;
        let user: string;
        let purpose: string;
        let trustedHostKey: { algorithm: string; fingerprint: string } | undefined;
        let keyFilePath: string | undefined;
        try {
          id = validateSshId(args.id);
          label = validateSshLabel(args.label);
          host = validateSshHost(args.host);
          port = validateSshPort(args.port);
          user = validateSshUser(args.user);
          purpose = validateSshPurpose(args.purpose);
          if (args.trustedHostKey !== undefined) {
            trustedHostKey = validateHostKeyInput(args.trustedHostKey);
          }
          if (args.keyFilePath !== undefined) {
            keyFilePath = validateKeyFilePathSyntax(args.keyFilePath);
          }
        } catch (error) {
          return denyPolicy('SSH_INVALID_DRAFT', String((error as Error)?.message ?? error));
        }

        const catalog = await service.listConnections();
        if (!catalog.available) {
          return denyPolicy(catalog.code ?? 'SSH_REGISTRY_UNAVAILABLE', 'SSH connection registry is unavailable');
        }
        const existing = catalog.connections.find((c) => c.id === id);
        if (mode === 'create' && existing !== undefined) {
          return denyPolicy('SSH_CONNECTION_EXISTS', `SSH_CONNECTION_EXISTS: connection "${id}" already exists`);
        }
        if (mode === 'update' && existing === undefined) {
          return denyPolicy('SSH_CONNECTION_NOT_FOUND', `SSH_CONNECTION_NOT_FOUND: connection "${id}" not found`);
        }

        const draft: SshConnectionDraft = {
          id,
          label,
          host,
          port,
          user,
          purpose,
          privateKeySource: keyFilePath !== undefined ? 'file' : 'keep',
          ...(keyFilePath !== undefined ? { keyFilePath } : {}),
          ...(trustedHostKey !== undefined ? { trustedHostKey } : {}),
        };
        const expectedState: SshAgentExpectedState =
          mode === 'create' ? { exists: false } : snapshotExistingState(existing!);
        const prompt = buildSshSavePrompt({
          mode,
          id,
          label,
          host,
          port,
          user,
          purpose,
          keyFilePath,
          trustedHostKey,
          existing,
        });
        prepared = {
          kind: 'ssh_save',
          draft,
          mode,
          expectedState,
          verifyHostKeyBeforeSave: mode === 'create' && trustedHostKey !== undefined,
          prompt,
        };
      } else if (exec.name === 'ssh_trust_host_key') {
        for (const key of Object.keys(args)) {
          if (!SSH_TRUST_ALLOWED_KEYS.has(key)) {
            return denyPolicy('SSH_INVALID_DRAFT', `ssh_trust_host_key does not accept unexpected argument "${key}"`);
          }
        }
        if (args.replaceMismatch !== undefined && typeof args.replaceMismatch !== 'boolean') {
          return denyPolicy('SSH_INVALID_DRAFT', 'ssh_trust_host_key replaceMismatch must be a boolean');
        }
        let connectionId: string;
        let pin: { algorithm: string; fingerprint: string };
        try {
          connectionId = validateSshId(args.connection);
          pin = validateHostKeyInput({ algorithm: args.algorithm, fingerprint: args.fingerprint });
        } catch (error) {
          return denyPolicy('SSH_INVALID_DRAFT', String((error as Error)?.message ?? error));
        }

        const catalog = await service.listConnections();
        if (!catalog.available) {
          return denyPolicy(catalog.code ?? 'SSH_REGISTRY_UNAVAILABLE', 'SSH connection registry is unavailable');
        }
        const existing = catalog.connections.find((c) => c.id === connectionId);
        if (existing === undefined) {
          return denyPolicy(
            'SSH_CONNECTION_NOT_FOUND',
            `SSH_CONNECTION_NOT_FOUND: connection "${connectionId}" not found`,
          );
        }
        const isMismatch =
          existing.hostKey !== null &&
          (existing.hostKey.algorithm !== pin.algorithm || existing.hostKey.fingerprint !== pin.fingerprint);
        if (isMismatch && args.replaceMismatch !== true) {
          return denyPolicy(
            'SSH_HOST_KEY_MISMATCH',
            'SSH_HOST_KEY_MISMATCH: stored host key fingerprint differs; pass replaceMismatch: true to request replacement',
          );
        }

        const input: SshTrustHostKeyInput = {
          connectionId,
          algorithm: pin.algorithm,
          fingerprint: pin.fingerprint,
          ...(args.replaceMismatch === true ? { replaceMismatch: true } : {}),
        };
        const expectedState = snapshotExistingState(existing);
        const prompt = buildSshTrustPrompt({
          existing,
          algorithm: pin.algorithm,
          fingerprint: pin.fingerprint,
          isMismatch,
        });
        prepared = { kind: 'ssh_trust_host_key', input, expectedState, prompt };
      } else if (exec.name === 'ssh_set_agent_access') {
        for (const key of Object.keys(args)) {
          if (!SSH_ACCESS_ALLOWED_KEYS.has(key)) {
            return denyPolicy(
              'SSH_INVALID_DRAFT',
              `ssh_set_agent_access does not accept unexpected argument "${key}"`,
            );
          }
        }
        if (typeof args.enabled !== 'boolean') {
          return denyPolicy('SSH_INVALID_DRAFT', 'ssh_set_agent_access requires boolean enabled');
        }
        let connectionId: string;
        try {
          connectionId = validateSshId(args.connection);
        } catch (error) {
          return denyPolicy('SSH_INVALID_DRAFT', String((error as Error)?.message ?? error));
        }

        const catalog = await service.listConnections();
        if (!catalog.available) {
          return denyPolicy(catalog.code ?? 'SSH_REGISTRY_UNAVAILABLE', 'SSH connection registry is unavailable');
        }
        const existing = catalog.connections.find((c) => c.id === connectionId);
        if (existing === undefined) {
          return denyPolicy(
            'SSH_CONNECTION_NOT_FOUND',
            `SSH_CONNECTION_NOT_FOUND: connection "${connectionId}" not found`,
          );
        }
        const expectedState = snapshotExistingState(existing);
        const prompt = buildSshAccessPrompt({ existing, enabled: args.enabled });
        prepared = {
          kind: 'ssh_set_agent_access',
          connectionId,
          enabled: args.enabled,
          expectedState,
          prompt,
        };
      } else {
        // ssh_delete
        for (const key of Object.keys(args)) {
          if (!SSH_DELETE_ALLOWED_KEYS.has(key)) {
            return denyPolicy('SSH_INVALID_DRAFT', `ssh_delete does not accept unexpected argument "${key}"`);
          }
        }
        let connectionId: string;
        try {
          connectionId = validateSshId(args.connection);
        } catch (error) {
          return denyPolicy('SSH_INVALID_DRAFT', String((error as Error)?.message ?? error));
        }

        const catalog = await service.listConnections();
        if (!catalog.available) {
          return denyPolicy(catalog.code ?? 'SSH_REGISTRY_UNAVAILABLE', 'SSH connection registry is unavailable');
        }
        const existing = catalog.connections.find((c) => c.id === connectionId);
        if (existing === undefined) {
          return denyPolicy(
            'SSH_CONNECTION_NOT_FOUND',
            `SSH_CONNECTION_NOT_FOUND: connection "${connectionId}" not found`,
          );
        }
        prepared = {
          kind: 'ssh_delete',
          connectionId,
          existing,
          expectedState: snapshotExistingState(existing),
        };
      }

      // Check agent/session context, delete quota, approval availability, and policy === 'never'.
      const agent = exec.agent;
      if (!agent || typeof agent !== 'object') {
        return denyPolicy(
          'SSH_APPROVAL_UNAVAILABLE',
          `SSH_APPROVAL_UNAVAILABLE: ${exec.name} requires an agent session for approval.`,
        );
      }
      // Zero awaits from getQuotaState -> reservedDeletes += 1 so concurrent deletions in a tree cannot overshoot MAX_SSH_DELETES_PER_SESSION.
      const quotaState = getQuotaState(agent);
      if (
        prepared.kind === 'ssh_delete' &&
        quotaState.deleteCount + quotaState.reservedDeletes >= MAX_SSH_DELETES_PER_SESSION
      ) {
        return denyPolicy(
          'SSH_DELETE_QUOTA_EXCEEDED',
          `SSH_DELETE_QUOTA_EXCEEDED: reached max ${String(MAX_SSH_DELETES_PER_SESSION)} SSH deletions in this session tree.`,
        );
      }

      const session = (agent as { session?: unknown }).session;
      const approvalGate = resolveSessionApprovalGate(ctx, session);
      if (approvalGate.kind === 'unavailable') {
        return denyPolicy(
          'SSH_APPROVAL_UNAVAILABLE',
          `SSH_APPROVAL_UNAVAILABLE: approval service or session is unavailable for ${exec.name}.`,
        );
      }
      if (approvalGate.kind === 'disabled') {
        return denyPolicy(
          'SSH_APPROVAL_DISABLED',
          `SSH_APPROVAL_DISABLED: session approval policy is "never", so ${exec.name} cannot prompt for confirmation.`,
        );
      }

      const audit = buildAgentAudit(exec);

      let prompt: { reason: string; displayReason: { en: string; zh: string } };
      if (prepared.kind === 'ssh_save') {
        prompt = prepared.prompt;
        pendingApprovals.set(
          exec,
          Object.freeze({
            toolName: 'ssh_save',
            state: quotaState,
            draft: deepFreeze(prepared.draft),
            mode: prepared.mode,
            serviceOptions: deepFreeze({
              audit,
              expectedState: prepared.expectedState,
              restrictKeyFileToSshDir: true,
              verifyHostKeyBeforeSave: prepared.verifyHostKeyBeforeSave,
            }),
          }),
        );
      } else if (prepared.kind === 'ssh_trust_host_key') {
        prompt = prepared.prompt;
        pendingApprovals.set(
          exec,
          Object.freeze({
            toolName: 'ssh_trust_host_key',
            state: quotaState,
            input: deepFreeze(prepared.input),
            serviceOptions: deepFreeze({
              audit,
              expectedState: prepared.expectedState,
              verifyHostKeyBeforeSave: true,
            }),
          }),
        );
      } else if (prepared.kind === 'ssh_set_agent_access') {
        prompt = prepared.prompt;
        pendingApprovals.set(
          exec,
          Object.freeze({
            toolName: 'ssh_set_agent_access',
            state: quotaState,
            connectionId: prepared.connectionId,
            enabled: prepared.enabled,
            serviceOptions: deepFreeze({
              audit,
              expectedState: prepared.expectedState,
            }),
          }),
        );
      } else {
        prompt = buildSshDeletePrompt({
          existing: prepared.existing,
          usedDeletes: quotaState.deleteCount,
          maxDeletes: MAX_SSH_DELETES_PER_SESSION,
        });
        quotaState.reservedDeletes += 1;
        reservedDeleteExecs.set(exec, quotaState);
        pendingApprovals.set(
          exec,
          Object.freeze({
            toolName: 'ssh_delete',
            state: quotaState,
            connectionId: prepared.connectionId,
            serviceOptions: deepFreeze({
              audit,
              expectedState: prepared.expectedState,
            }),
          }),
        );
      }

      if (approvalGate.kind === 'allow-full-access') {
        return { kind: 'allow' };
      }

      return {
        kind: 'ask',
        reason: prompt.reason,
        displayReason: prompt.displayReason,
      };
    },
    { prepend: true },
  );

  const stopPostExecute = ctx.on(
    'tools/post-execute',
    async (exec, result, next) => {
      if (!SSH_WRITE_TOOLS.has(exec.name)) {
        return next();
      }
      releaseDeleteReservation(exec);
      const pending = pendingApprovals.get(exec);
      pendingApprovals.delete(exec);
      const code = result.isError ? result.error?.info?.code : undefined;
      if (pending && code === 'APPROVAL_REJECTED') {
        pending.state.rejectedCount += 1;
      }
      return next();
    },
    { prepend: true },
  );

  const stopResult = ctx.on('tools/result', (exec) => {
    if (!SSH_WRITE_TOOLS.has(exec.name)) {
      return;
    }
    releaseDeleteReservation(exec);
    if (typeof exec === 'object' && exec !== null) {
      pendingApprovals.delete(exec);
    }
  });

  const stopList = ctx.tools.register(
    defineTool({
      name: 'ssh_list',
      description:
        'List registered SSH connections (non-secret metadata only; never private keys or passphrases).',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            available: { type: 'boolean', required: true },
            code: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            connections: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: SSH_CONNECTION_SUMMARY_PROPERTIES,
              },
            },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 10_000,
      isConcurrencySafe: () => true,
      execute: async (args) => {
        checkAllowedKeys(args as Record<string, unknown>, [], 'ssh_list');
        return JSON.parse(JSON.stringify(await service.listConnections()));
      },
    }),
  );

  const stopTest = ctx.tools.register(
    defineTool({
      name: 'ssh_test',
      description:
        'Test a registered SSH connection (DNS/TCP, pinned host key, key auth, read-only whoami). Never returns private keys.',
      parameters: {
        connection: {
          type: 'string',
          required: true,
          description: 'Connection id from ssh_list.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            code: { type: 'string', required: true },
            connectionId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            host: { type: 'string', required: true },
            port: { type: 'integer', required: true },
            user: { type: 'string', required: true },
            authMode: { type: 'string', enum: ['key'], required: true },
            hostKey: {
              oneOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    algorithm: { type: 'string', required: true },
                    fingerprint: { type: 'string', required: true },
                    publicKey: { type: 'string', required: true },
                  },
                },
                { type: 'null' },
              ],
              required: true,
            },
            expectedFingerprint: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            latencyMs: { oneOf: [{ type: 'number' }, { type: 'null' }], required: true },
            whoami: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            serverBanner: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            diagnostic: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        checkAllowedKeys(args as Record<string, unknown>, ['connection'], 'ssh_test');
        const connection = String(args.connection).trim();
        if (!connection) throw new Error('ssh_test requires a non-empty connection id');
        return JSON.parse(JSON.stringify(await service.testConnection({ connectionId: connection }, exec.signal)));
      },
    }),
  );

  const stopKeygen = ctx.tools.register(
    defineTool({
      name: 'ssh_keygen',
      description:
        'Generate Ed25519 key pair for a connection, store private key in credentials, return public key and SHA256 fingerprint.',
      parameters: {
        connection: {
          type: 'string',
          required: true,
          description: 'Connection id from ssh_list.',
        },
        type: {
          type: 'string',
          enum: ['ed25519'],
          description: 'Defaults to ed25519.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            connectionId: { type: 'string', required: true },
            credentialKey: { type: 'string', required: true },
            publicKey: { type: 'string', required: true },
            fingerprint: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      execute: async (args, exec) => {
        checkAllowedKeys(args as Record<string, unknown>, ['connection', 'type'], 'ssh_keygen');
        const connection = String(args.connection).trim();
        if (!connection) throw new Error('ssh_keygen requires a non-empty connection id');
        if (args.type !== undefined && args.type !== 'ed25519') {
          throw new Error('ssh_keygen supports only type "ed25519"');
        }
        const generated = await service.keygenConnection(connection, {
          signal: exec.signal,
          audit: buildAgentAudit(exec),
        });
        return {
          connectionId: generated.connectionId,
          credentialKey: generated.credentialKey,
          publicKey: generated.publicKey,
          fingerprint: generated.fingerprint,
        };
      },
    }),
  );

  const stopPublicKey = ctx.tools.register(
    defineTool({
      name: 'ssh_public_key',
      description:
        'Read stored SSH public key and SHA256 fingerprint (no private key).',
      parameters: {
        connection: {
          type: 'string',
          required: true,
          description: 'Connection id from ssh_list.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            connectionId: { type: 'string', required: true },
            publicKey: { type: 'string', required: true },
            fingerprint: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 10_000,
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        checkAllowedKeys(args as Record<string, unknown>, ['connection'], 'ssh_public_key');
        const connection = String(args.connection).trim();
        if (!connection) throw new Error('ssh_public_key requires a non-empty connection id');
        const pub = await service.readPublicKey(connection, exec.signal);
        return {
          connectionId: pub.connectionId,
          publicKey: pub.publicKey,
          fingerprint: pub.fingerprint,
        };
      },
    }),
  );

  const stopRun = ctx.tools.register(
    defineTool({
      name: 'ssh_run',
      description:
        'Run command on a registered SSH connection with agentAccess=on and pinned host key. Bounded output/timeout; refuses unknown, unauthorized, or mismatched.',
      parameters: {
        connection: {
          type: 'string',
          required: true,
          description: 'Connection id from ssh_list.',
        },
        command: {
          type: 'string',
          required: true,
          description: 'Remote command to execute.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Timeout ms (1000..120000, default 30000).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            code: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            connectionId: { type: 'string', required: true },
            exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
            stdout: { type: 'string', required: true },
            stderr: { type: 'string', required: true },
            truncated: { type: 'boolean', required: true },
            durationMs: { type: 'number', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 130_000,
      isConcurrencySafe: () => false,
      execute: async (args, exec) => {
        checkAllowedKeys(args as Record<string, unknown>, ['connection', 'command', 'timeoutMs'], 'ssh_run');
        const connection = String(args.connection).trim();
        const command = String(args.command);
        if (!connection) throw new Error('ssh_run requires a non-empty connection id');
        if (!command.trim()) throw new Error('ssh_run requires a non-empty command');
        return JSON.parse(
          JSON.stringify(
            await service.runCommand(
              {
                connectionId: connection,
                command,
                timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
              },
              {
                signal: exec.signal,
                audit: buildAgentAudit(exec),
              },
            ),
          ),
        );
      },
    }),
  );

  const stopSave = ctx.tools.register(
    defineTool({
      name: 'ssh_save',
      description:
        'Create/update SSH connection with user approval. Rejects plaintext keys, passphrases, or agentAccess; keyFilePath imports unencrypted key under ~/.ssh once after approval. Update preserves host key pins (use ssh_trust_host_key).',
      parameters: {
        mode: {
          type: 'string',
          enum: ['create', 'update'],
          required: true,
          description: '"create" (new) or "update" (existing).',
        },
        id: {
          type: 'string',
          required: true,
          description: 'Connection id (/^[a-z][a-z0-9-]{0,31}$/).',
        },
        label: {
          type: 'string',
          required: true,
          description: 'Display label.',
        },
        host: {
          type: 'string',
          required: true,
          description: 'Hostname or IP.',
        },
        port: {
          type: 'integer',
          description: 'TCP port (1..65535, default 22).',
        },
        user: {
          type: 'string',
          required: true,
          description: 'SSH username.',
        },
        purpose: {
          type: 'string',
          description: 'Connection purpose.',
        },
        keyFilePath: {
          type: 'string',
          description:
            '~/.ssh path to unencrypted PEM/OpenSSH key imported once after approval.',
        },
        trustedHostKey: {
          type: 'object',
          additionalProperties: false,
          description: 'Initial host key pin (create only; verified on save).',
          properties: {
            algorithm: { type: 'string', required: true },
            fingerprint: { type: 'string', required: true },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            connection: SSH_SAVE_RESULT_SCHEMA.properties.connection,
            publicKeyFingerprint: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      execute: async (_args, exec) => {
        const pending = consumePendingApproval(exec, 'ssh_save');
        try {
          const saved = await service.saveConnection(pending.draft, pending.mode, {
            ...pending.serviceOptions,
            signal: exec.signal,
          });
          return JSON.parse(JSON.stringify(saved));
        } catch (error) {
          rethrowAgentServiceError(error, exec.signal);
        }
      },
    }),
  );

  const stopTrustHostKey = ctx.tools.register(
    defineTool({
      name: 'ssh_trust_host_key',
      description:
        'Pin/replace server SSH host key fingerprint with user approval; probes under lock and fails closed on mismatch.',
      parameters: {
        connection: {
          type: 'string',
          required: true,
          description: 'Connection id from ssh_list.',
        },
        algorithm: {
          type: 'string',
          required: true,
          description: 'Algorithm (e.g. ssh-ed25519).',
        },
        fingerprint: {
          type: 'string',
          required: true,
          description: 'Expected SHA256 fingerprint.',
        },
        replaceMismatch: {
          type: 'boolean',
          description: 'Must be true to replace differing pinned fingerprint.',
        },
      },
      output: {
        schema: SSH_SAVE_RESULT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      execute: async (_args, exec) => {
        const pending = consumePendingApproval(exec, 'ssh_trust_host_key');
        try {
          const updated = await service.trustHostKey(pending.input, {
            ...pending.serviceOptions,
            signal: exec.signal,
          });
          return JSON.parse(JSON.stringify(updated));
        } catch (error) {
          rethrowAgentServiceError(error, exec.signal);
        }
      },
    }),
  );

  const stopSetAgentAccess = ctx.tools.register(
    defineTool({
      name: 'ssh_set_agent_access',
      description:
        'Enable/disable Agent ssh_run access with per-call user approval.',
      parameters: {
        connection: {
          type: 'string',
          required: true,
          description: 'Connection id from ssh_list.',
        },
        enabled: {
          type: 'boolean',
          required: true,
          description: 'true enables ssh_run; false disables.',
        },
      },
      output: {
        schema: SSH_SAVE_RESULT_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 20_000,
      isConcurrencySafe: () => false,
      execute: async (_args, exec) => {
        const pending = consumePendingApproval(exec, 'ssh_set_agent_access');
        try {
          const updated = await service.setAgentAccess(
            pending.connectionId,
            pending.enabled,
            pending.serviceOptions,
          );
          return JSON.parse(JSON.stringify(updated));
        } catch (error) {
          rethrowAgentServiceError(error, exec.signal);
        }
      },
    }),
  );

  const stopDelete = ctx.tools.register(
    defineTool({
      name: 'ssh_delete',
      description:
        'Permanently delete SSH connection and stored key/passphrase with user approval (session-tree capped).',
      parameters: {
        connection: {
          type: 'string',
          required: true,
          description: 'Connection id from ssh_list.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            deleted: { type: 'boolean', required: true },
            connectionId: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 20_000,
      isConcurrencySafe: () => false,
      execute: async (_args, exec) => {
        try {
          const pending = consumePendingApproval(exec, 'ssh_delete');
          if (pending.state.deleteCount >= MAX_SSH_DELETES_PER_SESSION) {
            throw Object.assign(
              new Error(
                `SSH_DELETE_QUOTA_EXCEEDED: reached max ${String(MAX_SSH_DELETES_PER_SESSION)} SSH deletions in this session tree.`,
              ),
              { code: 'SSH_DELETE_QUOTA_EXCEEDED' },
            );
          }
          try {
            const deleted = await service.deleteConnection(pending.connectionId, pending.serviceOptions);
            if (deleted.deleted) {
              pending.state.deleteCount += 1;
            }
            return JSON.parse(JSON.stringify(deleted));
          } catch (error) {
            rethrowAgentServiceError(error, exec.signal);
          }
        } finally {
          releaseDeleteReservation(exec);
        }
      },
    }),
  );

  return () => {
    stopPreExecute();
    stopPostExecute();
    stopResult();
    stopList();
    stopTest();
    stopKeygen();
    stopPublicKey();
    stopRun();
    stopSave();
    stopTrustHostKey();
    stopSetAgentAccess();
    stopDelete();
  };
}
