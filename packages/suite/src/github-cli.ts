import {execFile} from 'node:child_process';
import {constants} from 'node:fs';
import {access, mkdtemp, rm} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import {isAbsolute, join} from 'node:path';

export interface GithubReads {
  user(): Promise<unknown>;
  repository(): Promise<unknown>;
  listRepositories(page: number): Promise<unknown>;
  listRuns(limit: number): Promise<unknown>;
  listJobs(run: number, attempt: number): Promise<unknown>;
  readLog(job: number): Promise<string>;
}

type Fault = 'CLI_MISSING' | 'READ_LIMIT' | 'READ_TIMEOUT' | 'NOT_FOUND_OR_PRIVATE' |
  'AUTH_REQUIRED' | 'ACCESS_DENIED' | 'RATE_LIMIT' | 'READ_FAILED' | 'INVALID_RESPONSE';
export class GithubReadError extends Error {
  constructor(readonly code: Fault) { super(code); }
}

// Never search the calling project's directory, aliases, or its PATH.
export function githubCliPaths(platform: NodeJS.Platform): readonly string[] {
  return platform === 'darwin' ? ['/opt/homebrew/bin/gh', '/usr/local/bin/gh']
    : platform === 'win32' ? ['C:\\Program Files\\GitHub CLI\\gh.exe'] : ['/usr/bin/gh', '/usr/local/bin/gh'];
}
async function installedCli(): Promise<string> {
  for (const path of githubCliPaths(process.platform)) {
    try {
      await access(path, constants.X_OK);
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new GithubReadError('CLI_MISSING');
    }
  }
  throw new GithubReadError('CLI_MISSING');
}

function classify(stderr: string): Fault {
  if (/HTTP 429\b|rate limit exceeded/i.test(stderr)) return 'RATE_LIMIT';
  if (/HTTP 401\b/.test(stderr)) return 'AUTH_REQUIRED';
  if (/HTTP 403\b/.test(stderr)) return 'ACCESS_DENIED';
  if (/HTTP 404\b/.test(stderr)) return 'NOT_FOUND_OR_PRIVATE';
  return 'READ_FAILED';
}

// A login is the only caller-supplied value that may reach an argument vector: no spaces, slashes or option prefixes.
const LOGIN_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
export function validGithubLogin(login: unknown): login is string {
  return typeof login === 'string' && LOGIN_NAME.test(login);
}
// gh reports an unusable account itself instead of an empty list; a broken invocation is not the same fact.
const NO_LOGIN = /not logged (?:in|into)|no accounts?|no oauth token|no token|authentication required|not authenticated|invalid token|bad credentials|HTTP 401|no such user|unknown user/i;
const UNSUPPORTED = /unknown flag|unknown command|flag provided but not defined|invalid argument/i;
const ACCOUNT_TIMEOUT_MS = 20_000;

// Account discovery reads the operator's own gh config: absolute locations only, never a token, a caller path, or the project cwd.
function accountEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
  };
  for (const name of ['HOME', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'SystemRoot']) {
    const value = process.env[name];
    if (value && isAbsolute(value)) env[name] = value;
  }
  return env;
}

interface AccountRun { failed: boolean; stdout: string; stderr: string; }

// One bounded, cancellable gh auth subprocess; credentials are never inherited or written.
function runAccount(gh: string, args: string[], signal: AbortSignal): Promise<AccountRun> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new GithubReadError('READ_TIMEOUT')); return; }
    const child = execFile(gh, args, {
      cwd: homedir(), env: accountEnv(), windowsHide: true, maxBuffer: 1024 * 1024,
      timeout: ACCOUNT_TIMEOUT_MS, killSignal: 'SIGKILL', encoding: 'utf8',
    }, (error, stdout, stderr) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(new GithubReadError('READ_TIMEOUT'));
      else if (error?.code === 'ENOENT') reject(new GithubReadError('CLI_MISSING'));
      else if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') reject(new GithubReadError('READ_LIMIT'));
      else if (error?.killed) reject(new GithubReadError('READ_TIMEOUT'));
      else resolve({failed: error != null, stdout, stderr});
    });
    function stop() { child.kill('SIGKILL'); }
    signal.addEventListener('abort', stop, {once: true});
    child.stdin?.end();
  });
}

interface HostAccount { host: unknown; login: unknown; state: unknown; }

// github.com entries of the status document; undefined when the reply is not that document.
function parseHostAccounts(stdout: string): HostAccount[] | undefined {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const hosts = (value as {hosts?: unknown}).hosts;
  if (!hosts || typeof hosts !== 'object' || Array.isArray(hosts)) return undefined;
  const list = (hosts as Record<string, unknown>)['github.com'];
  if (list === undefined) return [];
  if (!Array.isArray(list)) return undefined;
  return list.filter((entry): entry is HostAccount => !!entry && typeof entry === 'object');
}

function authFault(stderr: string): Fault {
  if (UNSUPPORTED.test(stderr)) return 'READ_FAILED';
  if (NO_LOGIN.test(stderr)) return 'AUTH_REQUIRED';
  return classify(stderr);
}

// Strictly successful github.com logins, in gh order and without duplicates. Never picks a default account.
export async function githubLogins(signal: AbortSignal, executable?: string): Promise<string[]> {
  const gh = executable ?? await installedCli();
  const result = await runAccount(gh, ['auth', 'status', '--hostname', 'github.com', '--json', 'hosts'], signal);
  const accounts = parseHostAccounts(result.stdout);
  if (accounts === undefined) {
    // gh exits non-zero whenever any stored account is unusable; only a missing login is an auth error.
    throw new GithubReadError(result.failed ? authFault(result.stderr) : 'INVALID_RESPONSE');
  }
  const logins: string[] = [];
  for (const account of accounts) {
    if (account.host !== 'github.com' || account.state !== 'success') continue;
    if (!validGithubLogin(account.login)) continue;
    if (!logins.includes(account.login)) logins.push(account.login);
  }
  if (logins.length === 0) throw new GithubReadError('AUTH_REQUIRED');
  return logins;
}

// The token of exactly one caller-selected login, read from the local gh config and handed only to the Host.
export async function githubLoginToken(login: string, signal: AbortSignal, executable?: string): Promise<string> {
  if (!validGithubLogin(login)) throw new GithubReadError('AUTH_REQUIRED');
  const gh = executable ?? await installedCli();
  const result = await runAccount(gh, ['auth', 'token', '--hostname', 'github.com', '--user', login], signal);
  if (result.failed) throw new GithubReadError(authFault(result.stderr));
  const token = result.stdout.trim();
  if (!token) throw new GithubReadError('AUTH_REQUIRED');
  if (/\s/.test(token)) throw new GithubReadError('INVALID_RESPONSE');
  return token;
}

// One isolated gh home per query. The caller supplies a validated github.com owner/repo.
export async function withGithubCli<T>(
  repository: string, token: string, signal: AbortSignal, read: (api: GithubReads) => Promise<T>,
  check: () => void, executable?: string,
): Promise<T> {
  const gh = executable ?? await installedCli();
  signal.throwIfAborted();
  const home = await mkdtemp(join(tmpdir(), 'omnisurge-gh-'));
  try {
    const env = {
      HOME: home, GH_CONFIG_DIR: home, GH_CACHE_DIR: home,
      GH_TOKEN: token, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
      ...(process.platform === 'win32' ? {SystemRoot: process.env.SystemRoot, USERPROFILE: home} : {}),
    };
    const get = (endpoint: string) => new Promise<string>((resolve, reject) => {
      check();
      signal.throwIfAborted();
      // Wait for close even on cancellation so cleanup cannot race a running child.
      const child = execFile(gh, ['api', '--hostname', 'github.com', '--method', 'GET', endpoint], {
        cwd: home, env, windowsHide: true, maxBuffer: 2 * 1024 * 1024, killSignal: 'SIGKILL', encoding: 'utf8',
      }, (error, stdout, stderr) => {
        signal.removeEventListener('abort', stop);
        if (signal.aborted) reject(new GithubReadError('READ_TIMEOUT'));
        else if (error) reject(new GithubReadError(error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          ? 'READ_LIMIT' : error.code === 'ENOENT' ? 'CLI_MISSING' : classify(stderr)));
        else resolve(stdout);
      });
      function stop() { child.kill('SIGKILL'); }
      signal.addEventListener('abort', stop, {once: true});
      child.stdin?.end();
    });
    const json = async (endpoint: string): Promise<unknown> => {
      const response = await get(endpoint);
      try { return JSON.parse(response); }
      catch { throw new GithubReadError('INVALID_RESPONSE'); }
    };
    const target = 'repos/' + repository;
    return await read({
      user: () => json('user'),
      repository: () => json(target),
      // 50 per page across the 20 declared pages is the whole read budget; an empty page is a valid answer.
      listRepositories: async page => {
        if (!Number.isInteger(page) || page < 1 || page > 20) throw new GithubReadError('READ_LIMIT');
        return json('user/repos?per_page=50&page=' + page + '&sort=full_name&direction=asc');
      },
      listRuns: limit => json(target + '/actions/runs?status=completed&per_page=' + limit),
      listJobs: (run, attempt) => json(target + '/actions/runs/' + run + '/attempts/' + attempt + '/jobs?per_page=100'),
      readLog: job => get(target + '/actions/jobs/' + job + '/logs'),
    });
  } finally {
    await rm(home, {recursive: true, force: true});
  }
}
