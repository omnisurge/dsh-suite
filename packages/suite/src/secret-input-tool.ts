import { isAbsolute, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveSessionApprovalGate } from './approval-policy.js';
import {
  redactSecretsInText,
  SecretInputError,
  type RequestSecretToolFieldInput,
  type RequestSecretToolInput,
  type SecretInputService,
} from './secret-input-service.js';
import {
  SECRET_POSIX_REF_RE,
  sanitizeSecretDisplayText,
  type SecretInputConsumer,
} from './secret-input-types.js';

const MAX_COMMAND_BYTES = 32 * 1024;
const DEFAULT_RUN_TIMEOUT_MS = 30_000;
const MIN_RUN_TIMEOUT_MS = 1_000;
const MAX_RUN_TIMEOUT_MS = 300_000;
const MAX_CAPTURE_BYTES = 128 * 1024;
const DEFAULT_GRACE_MS = 3_000;

const FORBIDDEN_ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'IFS',
  'ENV',
  'BASH_ENV',
  'ZDOTDIR',
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  'SSH_ASKPASS',
  'SSH_AUTH_SOCK',
  'COMSPEC',
  'PATHEXT',
  'PWD',
  'OLDPWD',
]);

const FORBIDDEN_ENV_PREFIXES = ['DSH_', 'DYLD_', 'LD_', 'OMNISURGE_'];

interface ApprovalRequesterLike {
  request?: (req: {
    agent: unknown;
    toolName: string;
    callId?: unknown;
    reason?: string;
    displayReason?: { en: string; zh: string };
    signal?: AbortSignal;
  }) => Promise<unknown>;
}

interface WorkingDirectoryLike {
  ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string>;
}

interface SandboxPolicyLike {
  resolve?: (request?: { session?: unknown }) => { mode?: string } & Record<string, unknown>;
}

interface SandboxLike {
  confine?: (
    argv: readonly string[],
    policy: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ argv: readonly string[] }>;
}

interface ShellEnvLike {
  collect?: (execution: unknown) => Record<string, string>;
}

interface SubprocessLike {
  spawn?: (spec: {
    argv: readonly string[];
    cwd: string;
    stdio: {
      stdin: 'ignore' | { readonly data: string };
      stdout: { maxBytes: number };
      stderr: { maxBytes: number };
    };
    graceMs: number;
    signal?: AbortSignal;
    env?: Record<string, string>;
  }) => Promise<{
    collected?: {
      stdout?: { readFrom: (fromByte: number) => { text: string; lossy?: boolean } };
      stderr?: { readFrom: (fromByte: number) => { text: string; lossy?: boolean } };
    };
    done: Promise<{ exitCode: number | null; signal: string | null }>;
  }>;
}

function getOptionalService<T>(ctx: Context, name: string): T | undefined {
  const getter = (ctx as unknown as { get?: (serviceName: string) => unknown }).get;
  if (typeof getter !== 'function') return undefined;
  try {
    return getter.call(ctx, name) as T | undefined;
  } catch {
    return undefined;
  }
}

function readAgentSessionIdentity(agent: unknown): {
  session: unknown;
  sessionId: string;
  isSubagent: boolean;
} {
  if (!agent || typeof agent !== 'object') {
    return { session: undefined, sessionId: '', isSubagent: false };
  }
  const session = (agent as { session?: unknown }).session;
  if (!session || typeof session !== 'object') {
    return { session: undefined, sessionId: '', isSubagent: false };
  }
  const rec = session as { id?: unknown; header?: { id?: unknown; origin?: unknown } };
  const rawId = typeof rec.header?.id === 'string' && rec.header.id.trim().length > 0
    ? rec.header.id.trim()
    : typeof rec.id === 'string'
      ? rec.id.trim()
      : '';
  const isSubagent = rec.header?.origin === 'subagent';
  return { session, sessionId: rawId, isSubagent };
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], toolName: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new SecretInputError('SECRET_ARGS_INVALID', `${toolName}: unsupported parameter "${key}"`);
    }
  }
}

export function isForbiddenSecretEnvName(name: string): boolean {
  if (!SECRET_POSIX_REF_RE.test(name)) return true;
  const upper = name.toUpperCase();
  if (FORBIDDEN_ENV_NAMES.has(upper)) return true;
  return FORBIDDEN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

interface ParsedSecretBinding {
  handle: string;
  mode: 'env' | 'stdin';
  envName?: string;
}

function parseRunWithSecretArgs(rawArgs: unknown): {
  command: string;
  description: string;
  workdir?: string;
  timeoutMs: number;
  secrets: ParsedSecretBinding[];
} {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new SecretInputError('SECRET_ARGS_INVALID', 'run_with_secret arguments must be an object');
  }
  const args = rawArgs as Record<string, unknown>;
  checkAllowedKeys(args, ['command', 'description', 'workdir', 'timeoutMs', 'secrets'], 'run_with_secret');

  const command = typeof args.command === 'string' ? args.command : '';
  if (command.trim().length === 0) {
    throw new SecretInputError('SECRET_ARGS_INVALID', 'run_with_secret requires a non-empty command');
  }
  if (Buffer.byteLength(command, 'utf8') > MAX_COMMAND_BYTES) {
    throw new SecretInputError('SECRET_ARGS_INVALID', `run_with_secret command exceeds ${MAX_COMMAND_BYTES} bytes`);
  }
  const description = typeof args.description === 'string' ? args.description.trim() : '';
  if (description.length === 0) {
    throw new SecretInputError('SECRET_ARGS_INVALID', 'run_with_secret requires a non-empty description');
  }

  let workdir: string | undefined;
  if (args.workdir !== undefined) {
    if (
      typeof args.workdir !== 'string' ||
      /[\0\r\n\u2028\u2029]/u.test(args.workdir) ||
      args.workdir.trim().length === 0
    ) {
      throw new SecretInputError('SECRET_EXEC_WORKDIR_INVALID', 'run_with_secret workdir must be a non-empty valid path');
    }
    workdir = args.workdir.trim();
  }

  let timeoutMs = DEFAULT_RUN_TIMEOUT_MS;
  if (args.timeoutMs !== undefined) {
    if (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs)) {
      throw new SecretInputError('SECRET_ARGS_INVALID', 'run_with_secret timeoutMs must be a finite number');
    }
    timeoutMs = Math.max(MIN_RUN_TIMEOUT_MS, Math.min(MAX_RUN_TIMEOUT_MS, Math.floor(args.timeoutMs)));
  }

  if (!Array.isArray(args.secrets) || args.secrets.length === 0 || args.secrets.length > 4) {
    throw new SecretInputError('SECRET_ARGS_INVALID', 'run_with_secret requires 1 to 4 entries in secrets');
  }

  const parsedBindings: ParsedSecretBinding[] = [];
  const usedEnvNames = new Set<string>();
  let stdinCount = 0;

  for (let i = 0; i < args.secrets.length; i += 1) {
    const item = args.secrets[i] as Record<string, unknown> | undefined;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new SecretInputError('SECRET_ARGS_INVALID', `run_with_secret secrets[${i}] must be an object`);
    }
    checkAllowedKeys(item, ['handle', 'mode', 'envName'], `run_with_secret.secrets[${i}]`);
    const handle = typeof item.handle === 'string' ? item.handle.trim() : '';
    if (!handle) {
      throw new SecretInputError('SECRET_ARGS_INVALID', `run_with_secret secrets[${i}].handle is required`);
    }
    const mode = item.mode;
    if (mode !== 'env' && mode !== 'stdin') {
      throw new SecretInputError('SECRET_ARGS_INVALID', `run_with_secret secrets[${i}].mode must be "env" or "stdin"`);
    }
    if (mode === 'stdin') {
      if (item.envName !== undefined) {
        throw new SecretInputError('SECRET_ARGS_INVALID', 'run_with_secret mode "stdin" must not set envName');
      }
      stdinCount += 1;
      if (stdinCount > 1) {
        throw new SecretInputError('SECRET_ARGS_INVALID', 'run_with_secret allows at most one secret in mode "stdin"');
      }
      parsedBindings.push({ handle, mode: 'stdin' });
      continue;
    }

    const envName = typeof item.envName === 'string' ? item.envName.trim() : '';
    if (!envName || isForbiddenSecretEnvName(envName)) {
      throw new SecretInputError(
        'SECRET_EXEC_ENV_FORBIDDEN',
        `SECRET_EXEC_ENV_FORBIDDEN: environment variable "${envName || '<empty>'}" is invalid or reserved`,
      );
    }
    const envUpper = envName.toUpperCase();
    if (usedEnvNames.has(envUpper)) {
      throw new SecretInputError('SECRET_ARGS_INVALID', `Duplicate envName "${envName}" in secrets`);
    }
    usedEnvNames.add(envUpper);
    parsedBindings.push({ handle, mode: 'env', envName });
  }

  return { command, description, workdir, timeoutMs, secrets: parsedBindings };
}

function compactSingleLine(raw: string, maxLen: number): string {
  const clean = sanitizeSecretDisplayText(raw, maxLen).replace(/\n+/gu, ' ');
  return clean.length > 0 ? clean : '—';
}

/**
 * Register ADR-136 Agent tools (`request_secret` and `run_with_secret`) on `ctx.tools`.
 */
export function registerSecretInputTools(ctx: Context, service: SecretInputService): () => void {
  const stopRequestSecret = ctx.tools.register(
    defineTool({
      name: 'request_secret',
      description:
        'Open a local human-only secure input form in the right sidebar so the user can enter sensitive values (passwords, API keys, tokens) or update local credential references without exposing secret text in conversation history or model context. Purely local user interaction; secrets with secret=true are NEVER returned to the model (only opaque ephemeral handles or credential references are returned) and NEVER transmitted externally.',
      parameters: {
        title: {
          type: 'string',
          required: true,
          description: 'Concise heading shown in the secure input panel (max 64 chars).',
        },
        purpose: {
          type: 'string',
          required: true,
          description: 'Clear explanation of why this information is needed and where it will be used (max 280 chars).',
        },
        consumer: {
          type: 'string',
          enum: ['credential', 'ephemeral', 'both'],
          description: 'Intended usage mode; when "credential" with explicit unused target refs (suggestedPresetId or all-field credentialRefHint), the panel pre-selects saving to local credentials cleanly, while the user still owns the final choice.',
        },
        suggestedPresetId: {
          type: 'string',
          description: 'Optional managed credential preset id to pre-select when the user chooses to save.',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Optional timeout in milliseconds (5000..600000, default 300000).',
        },
        fields: {
          type: 'array',
          required: true,
          description: '1 to 4 input fields. Set secret=false only for non-sensitive context like username/host.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', required: true, description: 'Stable field key (e.g. password, token).' },
              label: { type: 'string', required: true, description: 'Human-readable field label.' },
              description: { type: 'string', description: 'Optional helper hint for this field.' },
              secret: { type: 'boolean', description: 'true (default) isolates value from context; false returns plain text.' },
              required: { type: 'boolean', description: 'true (default) requires non-empty input.' },
              placeholder: { type: 'string', description: 'Optional input placeholder.' },
              credentialRefHint: { type: 'string', description: 'Optional suggested POSIX CredentialRef name for this secret field (each secret field can declare its own variable name).' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            status: { type: 'string', enum: ['provided', 'cancelled'], required: true },
            requestId: { type: 'string', required: true },
            reason: { type: 'string' },
            secrets: { type: 'json' },
            fields: { type: 'json' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 610_000,
      isConcurrencySafe: () => true,
      execute: async (rawArgs, exec) => {
        if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
          throw new SecretInputError('SECRET_ARGS_INVALID', 'request_secret arguments must be an object');
        }
        const args = rawArgs as Record<string, unknown>;
        checkAllowedKeys(
          args,
          ['title', 'purpose', 'consumer', 'suggestedPresetId', 'timeoutMs', 'fields'],
          'request_secret',
        );
        const { sessionId, isSubagent } = readAgentSessionIdentity(exec.agent);
        const input: RequestSecretToolInput = {
          title: typeof args.title === 'string' ? args.title : '',
          purpose: typeof args.purpose === 'string' ? args.purpose : '',
          consumer: args.consumer as SecretInputConsumer | undefined,
          suggestedPresetId: typeof args.suggestedPresetId === 'string' ? args.suggestedPresetId : undefined,
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
          fields: Array.isArray(args.fields) ? (args.fields as RequestSecretToolFieldInput[]) : [],
        };
        const outcome = await service.requestSecret(input, {
          sessionId,
          isSubagent,
          signal: exec.signal,
        });
        return JSON.parse(JSON.stringify(outcome));
      },
    }),
  );

  const stopRunWithSecret = ctx.tools.register(
    defineTool({
      name: 'run_with_secret',
      description:
        'Execute a controlled one-shot command with session ephemeral secret handles bound strictly to that subprocess environment or stdin. Enforces current session sandbox and approval policy, forbids overwriting dangerous OS/DSH variables, consumes single-use handles, and redacts secret values from stdout/stderr/errors before returning.',
      parameters: {
        command: {
          type: 'string',
          required: true,
          description: 'Shell command to execute inside the session sandbox.',
        },
        description: {
          type: 'string',
          required: true,
          description: 'Concise description of why this command needs the secret handle(s).',
        },
        workdir: {
          type: 'string',
          description: 'Optional working directory (absolute or relative to session working directory).',
        },
        timeoutMs: {
          type: 'integer',
          description: 'Optional timeout in milliseconds (1000..300000, default 30000).',
        },
        secrets: {
          type: 'array',
          required: true,
          description: '1 to 4 ephemeral handles issued by request_secret in this session.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              handle: { type: 'string', required: true, description: 'Opaque secret handle (sec_...).' },
              mode: { type: 'string', enum: ['env', 'stdin'], required: true, description: 'Bind into single subprocess env or stdin.' },
              envName: { type: 'string', description: 'POSIX env var name (required when mode="env").' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
            signal: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            timedOut: { type: 'boolean', required: true },
            aborted: { type: 'boolean', required: true },
            sandboxMode: { type: 'string', required: true },
            stdout: { type: 'string', required: true },
            stderr: { type: 'string', required: true },
            redacted: { type: 'boolean', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: MAX_RUN_TIMEOUT_MS + 10_000,
      isConcurrencySafe: () => false,
      execute: async (rawArgs, exec) => {
        const parsed = parseRunWithSecretArgs(rawArgs);
        const { session, sessionId } = readAgentSessionIdentity(exec.agent);
        if (!sessionId || !session) {
          throw new SecretInputError('SECRET_SESSION_REQUIRED', 'SECRET_SESSION_REQUIRED: run_with_secret requires an active session');
        }

        // 1. Verify all handles exist for this session BEFORE prompting approval.
        for (const binding of parsed.secrets) {
          const check = service.ephemeralStore.resolveForSession(sessionId, binding.handle);
          if (!check.ok) {
            throw new SecretInputError(check.code, `${check.code}: ${check.message}`);
          }
        }

        // 2. Enforce session approval policy cleanly without ever exposing secret values.
        const gate = resolveSessionApprovalGate(ctx, session);
        if (gate.kind === 'unavailable') {
          throw new SecretInputError(
            'SECRET_EXEC_APPROVAL_UNAVAILABLE',
            'SECRET_EXEC_APPROVAL_UNAVAILABLE: approval service or session unavailable',
          );
        }
        if (gate.kind === 'disabled') {
          throw new SecretInputError(
            'SECRET_EXEC_APPROVAL_DISABLED',
            'SECRET_EXEC_APPROVAL_DISABLED: session approval policy forbids interactive approval outside verified full access',
          );
        }

        const wdService = getOptionalService<WorkingDirectoryLike>(ctx, 'workingDirectory');
        let baseCwd: string | undefined;
        if (typeof wdService?.ensure === 'function') {
          baseCwd = await wdService.ensure(exec.agent, exec.signal);
        }
        const cwd = parsed.workdir
          ? isAbsolute(parsed.workdir)
            ? parsed.workdir
            : baseCwd
              ? resolve(baseCwd, parsed.workdir)
              : undefined
          : baseCwd;
        if (!cwd) {
          throw new SecretInputError(
            'SECRET_EXEC_WORKDIR_UNAVAILABLE',
            'SECRET_EXEC_WORKDIR_UNAVAILABLE: session working directory unavailable',
          );
        }

        const sandboxPolicy = getOptionalService<SandboxPolicyLike>(ctx, 'sandboxPolicy');
        if (typeof sandboxPolicy?.resolve !== 'function') {
          throw new SecretInputError(
            'SECRET_EXEC_SANDBOX_UNAVAILABLE',
            'SECRET_EXEC_SANDBOX_UNAVAILABLE: sandbox policy service unavailable',
          );
        }
        const policy = sandboxPolicy.resolve({ session });
        const sandboxMode = typeof policy?.mode === 'string' ? policy.mode : 'read-only';

        if (gate.kind === 'ask') {
          const approval = getOptionalService<ApprovalRequesterLike>(ctx, 'approval');
          if (typeof approval?.request !== 'function') {
            throw new SecretInputError(
              'SECRET_EXEC_APPROVAL_UNAVAILABLE',
              'SECRET_EXEC_APPROVAL_UNAVAILABLE: approval service unavailable',
            );
          }
          const bindingLabels = parsed.secrets
            .map((b) => (b.mode === 'env' ? b.envName! : '[stdin]'))
            .join(', ');
          const cmdPreview = compactSingleLine(parsed.command, 140);
          const descPreview = compactSingleLine(parsed.description, 100);
          const safeCwd = compactSingleLine(cwd, 200);
          const zhReason = `使用密文句柄执行命令：${descPreview}\n命令: ${cmdPreview}\n工作目录: ${safeCwd}\n使用密文变量: ${bindingLabels}（权限模式: ${sandboxMode}）`;
          const enReason = `Run command with secret binding(s): ${descPreview}\nCommand: ${cmdPreview}\nWorkdir: ${safeCwd}\nBindings: ${bindingLabels} (sandbox: ${sandboxMode})`;
          const outcome = await approval.request({
            agent: exec.agent,
            toolName: 'run_with_secret',
            callId: (exec as { callId?: unknown }).callId,
            reason: zhReason,
            displayReason: { zh: zhReason, en: enReason },
            signal: exec.signal,
          });
          if (outcome !== 'allowed-once') {
            throw new SecretInputError(
              'SECRET_EXEC_APPROVAL_REJECTED',
              `SECRET_EXEC_APPROVAL_REJECTED: execution approval outcome was ${String(outcome)}`,
            );
          }
        }

        // 3. Re-resolve handles right after approval and before spawn.
        const resolvedBindings = parsed.secrets.map((binding) => {
          const resolved = service.ephemeralStore.resolveForSession(sessionId, binding.handle);
          if (!resolved.ok) {
            throw new SecretInputError(resolved.code, `${resolved.code}: ${resolved.message}`);
          }
          return { binding, entry: resolved.entry };
        });

        const shellArgv: readonly string[] =
          process.platform === 'win32'
            ? ['pwsh', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', parsed.command]
            : ['bash', '-c', parsed.command];

        let spawnArgv = shellArgv;
        if (sandboxMode !== 'danger-full-access') {
          const sandbox = getOptionalService<SandboxLike>(ctx, 'sandbox');
          if (typeof sandbox?.confine !== 'function') {
            throw new SecretInputError(
              'SECRET_EXEC_SANDBOX_UNAVAILABLE',
              'SECRET_EXEC_SANDBOX_UNAVAILABLE: sandbox confinement provider unavailable',
            );
          }
          const confined = await sandbox.confine(shellArgv, policy, exec.signal);
          if (!confined || !Array.isArray(confined.argv) || confined.argv.length === 0) {
            throw new SecretInputError(
              'SECRET_EXEC_SANDBOX_UNAVAILABLE',
              'SECRET_EXEC_SANDBOX_UNAVAILABLE: sandbox confinement returned empty argv',
            );
          }
          spawnArgv = confined.argv;
        }

        const subprocess = getOptionalService<SubprocessLike>(ctx, 'subprocess');
        if (typeof subprocess?.spawn !== 'function') {
          throw new SecretInputError(
            'SECRET_EXEC_SUBPROCESS_UNAVAILABLE',
            'SECRET_EXEC_SUBPROCESS_UNAVAILABLE: subprocess execution service unavailable',
          );
        }

        // Capture redaction table before consuming single-use handles inside finally.
        const redactionPairs = [
          ...resolvedBindings.map(({ entry }) => ({ fieldId: entry.fieldId, value: entry.value })),
          ...service.ephemeralStore.listSessionSecrets(sessionId),
        ];

        const shellEnvService = getOptionalService<ShellEnvLike>(ctx, 'shellEnv');
        const baseDshEnv = typeof shellEnvService?.collect === 'function' ? shellEnvService.collect(exec) : {};
        const childEnvOverlay: Record<string, string> = {
          NO_COLOR: '1',
          TERM: 'dumb',
          PAGER: 'cat',
          GIT_PAGER: 'cat',
          ...baseDshEnv,
        };
        let stdinData: string | undefined;
        for (const { binding, entry } of resolvedBindings) {
          if (binding.mode === 'stdin') {
            stdinData = entry.value;
          } else if (binding.envName) {
            childEnvOverlay[binding.envName] = entry.value;
          }
        }

        const timeoutController = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          timeoutController.abort(new Error(`run_with_secret timed out after ${parsed.timeoutMs} ms`));
        }, parsed.timeoutMs);
        const combinedSignal = exec.signal
          ? AbortSignal.any([exec.signal, timeoutController.signal])
          : timeoutController.signal;

        try {
          const proc = await subprocess.spawn({
            argv: spawnArgv,
            cwd,
            stdio: {
              stdin: stdinData !== undefined ? { data: stdinData } : 'ignore',
              stdout: { maxBytes: MAX_CAPTURE_BYTES },
              stderr: { maxBytes: MAX_CAPTURE_BYTES },
            },
            graceMs: DEFAULT_GRACE_MS,
            signal: combinedSignal,
            env: childEnvOverlay,
          });
          const outcome = await proc.done;
          const rawStdout = proc.collected?.stdout?.readFrom(0)?.text ?? '';
          const rawStderr = proc.collected?.stderr?.readFrom(0)?.text ?? '';
          return {
            exitCode: outcome?.exitCode ?? null,
            signal: outcome?.signal ?? null,
            timedOut,
            aborted: Boolean(exec.signal?.aborted) && !timedOut,
            sandboxMode,
            stdout: redactSecretsInText(rawStdout, redactionPairs),
            stderr: redactSecretsInText(rawStderr, redactionPairs),
            redacted: true,
          };
        } catch (error) {
          const rawMessage = error instanceof Error ? error.message : String(error);
          const safeMessage = redactSecretsInText(rawMessage, redactionPairs);
          if (error instanceof SecretInputError) {
            throw new SecretInputError(error.code, safeMessage);
          }
          throw new SecretInputError('SECRET_EXEC_FAILED', safeMessage);
        } finally {
          clearTimeout(timer);
          stdinData = undefined;
          for (const key of Object.keys(childEnvOverlay)) {
            if (resolvedBindings.some(({ binding }) => binding.envName === key)) {
              childEnvOverlay[key] = '';
            }
          }
          for (const { entry } of resolvedBindings) {
            if (entry.singleUse) {
              service.ephemeralStore.consume(entry.handle);
            }
          }
          redactionPairs.length = 0;
        }
      },
    }),
  );

  return () => {
    stopRequestSecret();
    stopRunWithSecret();
  };
}
