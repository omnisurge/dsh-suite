import { spawn, type ChildProcess } from 'node:child_process';
import { basename } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { AccountAction, AccountMeter, AccountView } from './acp-account.js';
import { ACP_SECRET_VALUE_RE, hasAcpCredentialUrl, sanitizeAcpDisplayText } from './acp-types.js';
import { launchEnvironment, type AcpConnectionOptions } from './acp-protocol.js';

/**
 * Native CLI account reads for assistants whose own binary can answer safely.
 *
 * Only the exact built-in command names below are ever executed, always with
 * fixed arguments, shell disabled, stdin ignored and the same sanitized launch
 * environment as the ACP run. The account commands only run when the selected
 * agent starts its ACP server with exactly `acp` and no bound secrets: an extra
 * `--profile` (or any other argument) may target another account, so it is
 * treated as having no safe CLI path instead of reading or changing the default
 * login. Nothing from stdout/stderr is returned: these helpers either parse a
 * documented JSON/marker shape or report that they could not read it.
 */

const STATUS_TIMEOUT_MS = 10_000;
const DEVIN_STATUS_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 20_000;
const USAGE_TIMEOUT_MS = 20_000;
const HELP_TIMEOUT_MS = 10_000;
const LOGIN_TIMEOUT_MS = 180_000;
const LOGOUT_TIMEOUT_MS = 20_000;
const KILL_GRACE_MS = 800;
const MAX_STDOUT_CHARS = 64 * 1024;
const MAX_STDERR_CHARS = 4 * 1024;
const MAX_METERS = 12;

export type CliAccountErrorCode =
  | 'unavailable'
  | 'unsupported'
  | 'failed'
  | 'busy'
  | 'timeout'
  | 'credentials'
  | 'cancelled';

/** A native account failure carrying the public AccountFrame error code. */
export class AcpAccountCliError extends Error {
  readonly code: CliAccountErrorCode;

  constructor(code: CliAccountErrorCode, message: string) {
    super(message);
    this.name = 'AcpAccountCliError';
    this.code = code;
  }
}

type CliAdapterKind = 'agy' | 'devin' | 'opencode' | 'cursor';

interface PreparedCli {
  readonly childEnv: Record<string, string>;
}

const AGY_COMMANDS = ['agy', 'agy.exe', 'agy.com'];
const DEVIN_COMMANDS = ['devin', 'devin.exe', 'devin.com'];
const OPENCODE_COMMANDS = ['opencode', 'opencode.exe', 'opencode.com'];
const CURSOR_COMMANDS = [
  'cursor-agent', 'cursor-agent.exe', 'cursor-agent.com',
  'agent', 'agent.exe', 'agent.com',
];

function commandName(command: string): string {
  return basename(command).toLowerCase();
}

function isTrustedCommand(command: string, names: readonly string[]): boolean {
  return names.includes(commandName(command));
}

/**
 * Match an assistant only when its configured executable is the built-in CLI
 * itself: an `agy_acp_server`, `claude-agent-acp` or `codex-acp` wrapper has no
 * account command of its own and must never borrow the system CLI's login.
 */
function resolveCliKind(options: AcpConnectionOptions): CliAdapterKind | null {
  switch (options.agentId) {
    case 'antigravity':
      return isTrustedCommand(options.command, AGY_COMMANDS) ? 'agy' : null;
    case 'devin':
      return isTrustedCommand(options.command, DEVIN_COMMANDS) ? 'devin' : null;
    case 'opencode':
      return isTrustedCommand(options.command, OPENCODE_COMMANDS) ? 'opencode' : null;
    case 'cursor-agent':
      return isTrustedCommand(options.command, CURSOR_COMMANDS) ? 'cursor' : null;
    default:
      return null;
  }
}

function cancelled(): never {
  throw new AcpAccountCliError('cancelled', 'The account operation was cancelled.');
}

/**
 * Resolve the one launch the whole account operation reuses. A bound secret or
 * an effective argument list other than [`acp`] means this configuration is
 * not the default account environment, so no CLI account command is safe.
 */
async function prepareCli(
  options: AcpConnectionOptions,
  signal: AbortSignal,
): Promise<PreparedCli | null> {
  if (Object.keys(options.secrets).length > 0) return null;
  let childEnv: Record<string, string>;
  let args: readonly string[];
  try {
    ({ childEnv, args } = await launchEnvironment(options));
  } catch {
    return null;
  }
  if (signal.aborted) cancelled();
  return args.length === 1 && args[0] === 'acp' ? { childEnv } : null;
}

interface CliRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly spawnError: NodeJS.ErrnoException | null;
}

function terminateProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (process.platform !== 'win32' && typeof pid === 'number' && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to the direct child when the process group is already gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The process has already exited.
  }
}

function appendBounded(previous: string, chunk: string, maxChars: number): string {
  if (previous.length >= maxChars) return previous;
  return (previous + chunk).slice(0, maxChars);
}

/**
 * Run one fixed command. Cancellation and timeout both signal the process
 * group and resolve only after the child has closed, so no helper survives a
 * cancelled account operation. Output stays bounded and never leaves this
 * module.
 */
function runCli(
  prepared: PreparedCli,
  command: string,
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<CliRun> {
  if (signal.aborted) return Promise.reject(new AcpAccountCliError('cancelled', 'The account operation was cancelled.'));

  return new Promise<CliRun>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd,
        env: prepared.childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        detached: process.platform !== 'win32',
      });
    } catch {
      reject(new AcpAccountCliError('unavailable', 'The assistant CLI could not be started.'));
      return;
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let spawnError: NodeJS.ErrnoException | null = null;
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal.removeEventListener('abort', onAbort);
    };

    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      stdout = appendBounded(stdout, stdoutDecoder.end(), MAX_STDOUT_CHARS);
      stderr = appendBounded(stderr, stderrDecoder.end(), MAX_STDERR_CHARS);
      cleanup();
      resolve({ code, stdout, stderr, timedOut, aborted, spawnError });
    };

    const stop = (): void => {
      terminateProcess(child, 'SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => terminateProcess(child, 'SIGKILL'), KILL_GRACE_MS);
        killTimer.unref?.();
      }
    };

    const onAbort = (): void => {
      aborted = true;
      stop();
    };

    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref?.();

    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();

    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendBounded(stdout, stdoutDecoder.write(chunk), MAX_STDOUT_CHARS);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendBounded(stderr, stderrDecoder.write(chunk), MAX_STDERR_CHARS);
    });
    child.once('close', (code) => finish(code));
  });
}

function throwIfInterrupted(run: CliRun): void {
  if (run.aborted) cancelled();
  if (run.timedOut) {
    throw new AcpAccountCliError('timeout', 'The assistant account command timed out.');
  }
  if (run.spawnError) {
    throw new AcpAccountCliError('unavailable', 'The assistant CLI could not be started.');
  }
}

function accountView(
  guide: NonNullable<AccountView['guide']>,
  state: AccountView['state'],
  actions: readonly AccountAction[],
  meters: readonly AccountMeter[],
  quota: AccountView['quota'],
): AccountView {
  return {
    state,
    actions: [...actions],
    meters: [...meters],
    quota,
    checkedAt: Date.now(),
    guide,
  };
}

function meterText(raw: unknown, fallback: string): string {
  const text = sanitizeAcpDisplayText(raw, 64);
  if (!text || ACP_SECRET_VALUE_RE.test(text) || hasAcpCredentialUrl(text) || text.includes('@')) {
    return fallback;
  }
  return text;
}

function formatAmount(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

function bucketResetAt(bucket: Record<string, unknown>, now: number): number | undefined {
  const resetTime = bucket.reset_time;
  if (typeof resetTime === 'string' && resetTime.trim()) {
    const parsed = Date.parse(resetTime);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (typeof resetTime === 'number' && Number.isFinite(resetTime) && resetTime > 0) {
    return resetTime < 1e12 ? Math.round(resetTime * 1000) : Math.round(resetTime);
  }
  const resetInSeconds = bucket.reset_in_seconds;
  if (typeof resetInSeconds === 'number' && Number.isFinite(resetInSeconds) && resetInSeconds >= 0) {
    return now + Math.round(resetInSeconds * 1000);
  }
  return undefined;
}

function bucketWindow(bucket: Record<string, unknown>): string {
  if (typeof bucket.window === 'string') return sanitizeAcpDisplayText(bucket.window, 24);
  const id = typeof bucket.id === 'string' ? bucket.id : '';
  if (id.endsWith('-weekly')) return 'weekly';
  if (id.endsWith('-5h')) return '5h';
  if (id.endsWith('-7d')) return '7d';
  return '';
}

function agyMeter(group: Record<string, unknown>, bucket: Record<string, unknown>, now: number): AccountMeter | null {
  if (bucket.disabled === true) return null;
  const groupName = meterText(group.name, '');
  const window = bucketWindow(bucket);
  const bucketId = meterText(bucket.id, '');
  const label = groupName && window ? `${groupName} (${window})`
    : groupName || (bucketId && window ? `${bucketId} (${window})` : bucketId || window || 'Quota');

  const meter: { label: string; remaining?: number; resetsAt?: number; balance?: string } = { label };
  const fraction = bucket.remaining_fraction;
  if (typeof fraction === 'number' && Number.isFinite(fraction)) {
    meter.remaining = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  }
  const amount = bucket.remaining_amount;
  if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
    meter.balance = formatAmount(amount);
  }
  const resetsAt = bucketResetAt(bucket, now);
  if (resetsAt !== undefined) meter.resetsAt = resetsAt;
  return meter.remaining !== undefined || meter.balance !== undefined ? meter : null;
}

/**
 * Parse the documented `agy usage --json` envelope:
 * { command: { data: { groups: [{ name, buckets: [{ id, window,
 *   remaining_fraction, reset_time }] }] } } }.
 * Returns null when the payload is not that envelope.
 */
function parseAgyUsage(stdout: string, now: number): AccountMeter[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root = parsed as Record<string, unknown>;
  if (typeof root.status === 'string' && root.status.toUpperCase() !== 'SUCCESS') return null;
  const command = root.command;
  const data = command && typeof command === 'object' ? (command as Record<string, unknown>).data : undefined;
  const groups = data && typeof data === 'object' ? (data as Record<string, unknown>).groups : undefined;
  if (!Array.isArray(groups)) return null;

  const meters: AccountMeter[] = [];
  for (const rawGroup of groups) {
    if (meters.length >= MAX_METERS) break;
    if (!rawGroup || typeof rawGroup !== 'object' || Array.isArray(rawGroup)) continue;
    const group = rawGroup as Record<string, unknown>;
    if (!Array.isArray(group.buckets)) continue;
    for (const rawBucket of group.buckets) {
      if (meters.length >= MAX_METERS) break;
      if (!rawBucket || typeof rawBucket !== 'object' || Array.isArray(rawBucket)) continue;
      const meter = agyMeter(group, rawBucket as Record<string, unknown>, now);
      if (meter) meters.push(meter);
    }
  }
  return meters;
}

async function readAgyAccount(
  options: AcpConnectionOptions,
  prepared: PreparedCli,
  signal: AbortSignal,
): Promise<AccountView> {
  const status = await runCli(prepared, options.command, options.cwd, ['login', '--status'], signal, STATUS_TIMEOUT_MS);
  if (status.aborted) cancelled();
  if (status.timedOut || status.spawnError) {
    return accountView('antigravity', 'unknown', ['read', 'browser'], [], 'failed');
  }
  if (status.code === 1) {
    return accountView('antigravity', 'unauthenticated', ['read', 'browser'], [], 'unavailable');
  }
  if (status.code !== 0) {
    return accountView('antigravity', 'unknown', ['read', 'browser'], [], 'failed');
  }

  const usage = await runCli(prepared, options.command, options.cwd, ['usage', '--json'], signal, USAGE_TIMEOUT_MS)
    .catch((error: unknown) => {
      if (error instanceof AcpAccountCliError && error.code === 'cancelled') throw error;
      return null;
    });
  if (!usage) {
    return accountView('antigravity', 'authenticated', ['read', 'browser', 'logout'], [], 'failed');
  }
  if (usage.aborted) cancelled();
  if (usage.timedOut || usage.spawnError) {
    return accountView('antigravity', 'authenticated', ['read', 'browser', 'logout'], [], 'failed');
  }
  if (usage.code !== 0) {
    const combined = usage.stdout + '\n' + usage.stderr;
    const quota = /\bapi[ _-]?key\b/i.test(combined) ? 'unsupported' : 'failed';
    return accountView('antigravity', 'authenticated', ['read', 'browser', 'logout'], [], quota);
  }
  const meters = parseAgyUsage(usage.stdout, Date.now());
  if (meters === null) {
    return accountView('antigravity', 'authenticated', ['read', 'browser', 'logout'], [], 'failed');
  }
  return accountView(
    'antigravity',
    'authenticated',
    ['read', 'browser', 'logout'],
    meters,
    meters.length > 0 ? 'ready' : 'unavailable',
  );
}

async function readDevinAccount(
  options: AcpConnectionOptions,
  prepared: PreparedCli,
  signal: AbortSignal,
): Promise<AccountView> {
  const status = await runCli(prepared, options.command, options.cwd, ['auth', 'status'], signal, DEVIN_STATUS_TIMEOUT_MS);
  if (status.aborted) cancelled();
  if (status.timedOut || status.spawnError) {
    return accountView('devin', 'unknown', ['read', 'browser'], [], 'unavailable');
  }
  const text = status.stdout + '\n' + status.stderr;
  if (/\bnot logged in\b/i.test(text) || /\bauthentication required\b/i.test(text)) {
    return accountView('devin', 'unauthenticated', ['read', 'browser'], [], 'unavailable');
  }
  if (/\blogged in\b/i.test(text)) {
    return accountView('devin', 'authenticated', ['read', 'browser', 'logout'], [], 'unavailable');
  }
  return accountView('devin', 'unknown', ['read', 'browser'], [], 'unavailable');
}

function opencodeProviderCount(stdout: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  let count = 0;
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const connections = (raw as Record<string, unknown>).connections;
    if (Array.isArray(connections) && connections.length > 0) count += 1;
  }
  return count;
}

async function readOpencodeAccount(
  options: AcpConnectionOptions,
  prepared: PreparedCli,
  signal: AbortSignal,
): Promise<AccountView> {
  const list = await runCli(
    prepared, options.command, options.cwd, ['auth', 'list', '--format', 'json'], signal, LIST_TIMEOUT_MS,
  );
  if (list.aborted) cancelled();
  if (list.timedOut || list.spawnError) return accountView('opencode', 'unknown', ['read'], [], 'failed');
  if (list.code !== 0) return accountView('opencode', 'unknown', ['read'], [], 'failed');
  const count = opencodeProviderCount(list.stdout);
  if (count === null) return accountView('opencode', 'unknown', ['read'], [], 'failed');
  if (count === 0) return accountView('opencode', 'unauthenticated', ['read'], [], 'unsupported');
  return { ...accountView('opencode', 'configured', ['read'], [], 'unsupported'), providerCount: count };
}

interface CursorCommandSupport {
  readonly status: boolean;
  readonly login: boolean;
  readonly logout: boolean;
}

/** Detect explicitly listed subcommands; a mention inside a description is not support. */
function cursorCommandSupport(help: string): CursorCommandSupport {
  const found = new Set<string>();
  for (const line of help.split(/\r?\n/)) {
    const match = /^\s{1,12}([a-z][a-z0-9-]{0,32})\b/.exec(line);
    const name = match?.[1];
    if (name === 'status' || name === 'login' || name === 'logout') found.add(name);
  }
  return { status: found.has('status'), login: found.has('login'), logout: found.has('logout') };
}

async function cursorSupport(
  options: AcpConnectionOptions,
  prepared: PreparedCli,
  signal: AbortSignal,
): Promise<CursorCommandSupport> {
  const help = await runCli(prepared, options.command, options.cwd, ['--help'], signal, HELP_TIMEOUT_MS);
  if (help.aborted) cancelled();
  if (help.timedOut || help.spawnError || help.code !== 0) {
    return { status: false, login: false, logout: false };
  }
  return cursorCommandSupport(help.stdout + '\n' + help.stderr);
}

async function readCursorAccount(
  options: AcpConnectionOptions,
  prepared: PreparedCli,
  signal: AbortSignal,
): Promise<AccountView> {
  const support = await cursorSupport(options, prepared, signal);
  if (!support.status) return accountView('cursor', 'unknown', ['read'], [], 'unsupported');

  const status = await runCli(
    prepared, options.command, options.cwd, ['status'], signal, STATUS_TIMEOUT_MS,
  );
  if (status.aborted) cancelled();
  const actions: AccountAction[] = ['read'];
  if (support.login) actions.push('browser');
  if (support.logout) actions.push('logout');
  if (status.timedOut || status.spawnError || status.code !== 0) {
    return accountView('cursor', 'unknown', actions, [], 'failed');
  }

  let authenticated: boolean | null = null;
  try {
    const parsed = JSON.parse(status.stdout) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>).isAuthenticated;
      if (typeof value === 'boolean') authenticated = value;
    }
  } catch {
    authenticated = null;
  }
  if (authenticated === null) {
    const text = status.stdout + '\n' + status.stderr;
    if (/\bnot logged in\b/i.test(text) || /\bnot authenticated\b/i.test(text)) authenticated = false;
    else if (/\blogged in\b/i.test(text) || /\bauthenticated\b/i.test(text)) authenticated = true;
  }
  if (authenticated === null) return accountView('cursor', 'unknown', actions, [], 'failed');
  return accountView('cursor', authenticated ? 'authenticated' : 'unauthenticated', actions, [], 'unavailable');
}

/**
 * Read one assistant's native account state without starting an ACP session.
 * Returns null when the assistant has no CLI command that can answer safely or
 * when its configuration is not the default [`acp`] environment.
 */
export async function readCliAccount(
  options: AcpConnectionOptions,
  signal: AbortSignal,
): Promise<AccountView | null> {
  const kind = resolveCliKind(options);
  if (!kind) return null;
  const prepared = await prepareCli(options, signal);
  if (!prepared) return null;
  switch (kind) {
    case 'agy':
      return readAgyAccount(options, prepared, signal);
    case 'devin':
      return readDevinAccount(options, prepared, signal);
    case 'opencode':
      return readOpencodeAccount(options, prepared, signal);
    case 'cursor':
      return readCursorAccount(options, prepared, signal);
  }
}

async function runChange(
  options: AcpConnectionOptions,
  prepared: PreparedCli,
  args: readonly string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<void> {
  const result = await runCli(prepared, options.command, options.cwd, args, signal, timeoutMs);
  throwIfInterrupted(result);
  if (result.code !== 0) {
    throw new AcpAccountCliError('failed', 'The assistant account command failed.');
  }
}

/**
 * Run one controlled login or logout path. Only commands documented as
 * non-interactive (or browser-driven) are allowed; interactive provider
 * selection stays in the terminal guide.
 */
export async function changeCliAccount(
  options: AcpConnectionOptions,
  action: AccountAction,
  signal: AbortSignal,
): Promise<void> {
  const kind = resolveCliKind(options);
  if (!kind || (action !== 'browser' && action !== 'logout')) {
    throw new AcpAccountCliError('unsupported', 'This assistant has no controlled account command for that action.');
  }
  const prepared = await prepareCli(options, signal);
  if (!prepared) {
    throw new AcpAccountCliError('unsupported', 'This assistant is not running in its default account environment.');
  }

  switch (kind) {
    case 'agy':
      await runChange(options, prepared, action === 'logout' ? ['logout'] : ['login'], signal,
        action === 'logout' ? LOGOUT_TIMEOUT_MS : LOGIN_TIMEOUT_MS);
      return;
    case 'devin':
      await runChange(options, prepared, ['auth', action === 'logout' ? 'logout' : 'login'], signal,
        action === 'logout' ? LOGOUT_TIMEOUT_MS : LOGIN_TIMEOUT_MS);
      return;
    case 'cursor': {
      const support = await cursorSupport(options, prepared, signal);
      const supported = action === 'logout' ? support.logout : support.login;
      if (!supported) {
        throw new AcpAccountCliError('unsupported', 'This assistant CLI does not offer that account command.');
      }
      await runChange(options, prepared, [action === 'logout' ? 'logout' : 'login'], signal,
        action === 'logout' ? LOGOUT_TIMEOUT_MS : LOGIN_TIMEOUT_MS);
      return;
    }
    case 'opencode':
      throw new AcpAccountCliError('unsupported', 'OpenCode account changes require the terminal.');
  }
}
