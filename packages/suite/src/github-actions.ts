import type {Context, Volatile} from '@deepseek-ai/cordis';
import {credentialRef} from '@deepseek-ai/dsh-credentials';
import {defineTool} from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import type {ConnectorTask, ConnectorTasks} from './connector-tasks.js';
import type {GithubConnectionReply} from './types.js';
import {GithubReadError, githubLoginToken, validGithubLogin, withGithubCli, type GithubReads} from './github-cli.js';

type GithubReport = NonNullable<GithubConnectionReply['report']>;
const limit = 10;
const reference = /^OMNISURGE_GITHUB_ACTIONS(?:_[A-Z0-9_]+)?$/;
const defaults = {enabled: false, workspaceId: '', accountId: '', login: '', repository: '', repositoryId: '', credentialRef: ''};
export type GithubBinding = Readonly<typeof defaults>;
export const githubBindingSchema = z.object({
  enabled: z.boolean().default(false),
  workspaceId: z.string().default(''),
  accountId: z.string().default(''),
  login: z.string().default(''),
  repository: z.string().default(''),
  repositoryId: z.string().default(''),
  credentialRef: z.string().pattern(/^(?:OMNISURGE_GITHUB_ACTIONS(?:_[A-Z0-9_]+)?)?$/).role('credential-ref').default(''),
}).default(defaults).volatile();

export function validRepository(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/i.test(name);
}
export function usable(binding: GithubBinding): boolean {
  return binding.enabled === true && !!binding.workspaceId.trim() &&
    /^[1-9]\d*$/.test(binding.accountId) && /^[1-9]\d*$/.test(binding.repositoryId) &&
    validRepository(binding.repository) &&
    (binding.credentialRef ? !binding.login && reference.test(binding.credentialRef) : validGithubLogin(binding.login));
}

/** An existing named reference and an explicit local login are mutually exclusive. Neither is a fallback. */
export function resolveGithubAccess(ctx: Context, binding: GithubBinding, signal: AbortSignal, token = githubLoginToken) {
  if (binding.credentialRef) return ctx.get('credentials')?.resolve(credentialRef(binding.credentialRef)).then(item=>item?.value);
  return token(binding.login, signal);
}

/** Only the connector is conditional. Losing a dependency revokes any previous registration. */
export function attachGithubActions(ctx: Context, tasks: ConnectorTasks, setting: Volatile<GithubBinding>) {
  // No project, account or request is carried by this guide. Opening settings is a fresh user gesture.
  ctx.tools.register(defineTool({
    name: 'omnisurge_github_connection',
    description: 'Show the user how to connect GitHub builds in Suite settings. Use when setup is requested or the build tool is unavailable. This does not sign in, grant access or start a query. Wait for the user to ask again.',
    parameters: {},
    output: {
      schema: {type: 'object', properties: {code: {type: 'string', required: true}}, additionalProperties: false},
      render: (_args, value) => [{type: 'text', text: JSON.stringify(value)}],
    },
    isConcurrencySafe: () => true,
    async execute() { return {code: 'USER_CONNECTION_REQUIRED'}; },
  }));
  let scope: Context | undefined;
  let release: (() => void) | undefined;
  function refresh() {
    release?.();
    release = undefined;
    const current = scope;
    if (!current) return;
    const binding = {...setting.get()};
    if (!usable(binding)) return;
    release = tasks.register(githubActionsTask(binding, async signal => resolveGithubAccess(current, binding, signal)));
  }
  ctx.on('loader/volatile-update', refresh);
  ctx.inject(['sessions', 'workspaceRegistry' as never], child => {
    child.effect(() => {
      scope = child;
      refresh();
      return () => {
        scope = undefined;
        refresh();
      };
    });
  });
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function id(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function fault(error: unknown): string {
  return error instanceof GithubReadError ? error.code : 'READ_FAILED';
}

// GitHub reports step times in seconds. Exclude the two boundary seconds, where adjacent
// steps can overlap. A full job log by itself is not evidence about the failed step.
function diagnostic(log: string, step: Record<string, unknown>) {
  if (typeof step.started_at !== 'string' || typeof step.completed_at !== 'string') return;
  const start = Date.parse(step.started_at) + 1000;
  const end = Date.parse(step.completed_at);
  const errors = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ##\[error\]([^\r\n]*)/gm;
  for (const [, stamp, message] of log.matchAll(errors)) {
    const time = Date.parse(stamp);
    if (!(time >= start && time < end)) continue;
    const signature = /\b(?:MSB\d{4}|TS\d{4,5}|ENOENT|EACCES|ETIMEDOUT|ECONNRESET)\b/.exec(message);
    if (signature) return signature[0];
    const exit = /\bexit code (\d{1,3})\b/i.exec(message);
    if (exit) return 'EXIT_' + exit[1];
  }
}

/** A bounded snapshot of completed runs, newest first. Each jobs request pins a single attempt. */
export async function explainFailure(target: GithubBinding, api: GithubReads): Promise<GithubReport> {
  const user = await api.user();
  if (!object(user) || !id(user.id) || String(user.id) !== target.accountId || (target.login && target.login !== user.login)) {
    return {status: 'blocked', code: 'ACCOUNT_MISMATCH'};
  }
  const repo = await api.repository();
  if (!object(repo) || !id(repo.id) || String(repo.id) !== target.repositoryId ||
      typeof repo.full_name !== 'string' || repo.full_name.toLowerCase() !== target.repository.toLowerCase()) {
    return {status: 'blocked', code: 'REPOSITORY_MISMATCH'};
  }
  const list = await api.listRuns(limit);
  if (!object(list) || !Array.isArray(list.workflow_runs) || list.workflow_runs.length > limit ||
      !Number.isSafeInteger(list.total_count) || list.workflow_runs.length !== Math.min(Number(list.total_count), limit)) {
    return {status: 'failed', code: 'INVALID_RUN_LIST'};
  }

  const coverage = {limit, listed: list.workflow_runs.length, checked: 0, passed: 0, cancelled: 0, windowsJobs: 0};
  for (const run of list.workflow_runs) {
    if (!object(run) || !object(run.repository) || run.repository.id !== repo.id) {
      return {status: 'blocked', code: 'REPOSITORY_MISMATCH'};
    }
    if (!id(run.id) || !id(run.run_attempt) || run.status !== 'completed') {
      return {status: 'partial', code: 'INVALID_RUN', data: coverage};
    }
    const base = 'https://github.com/' + target.repository + '/actions/runs/' + run.id;
    const runData = {runId: run.id, attempt: run.run_attempt, url: base + '/attempts/' + run.run_attempt};
    let page;
    try { page = await api.listJobs(run.id, run.run_attempt); }
    catch (error) { return {status: 'partial', code: fault(error), data: {...coverage, ...runData}}; }
    if (!object(page) || !Array.isArray(page.jobs) || page.jobs.length > 100 || page.jobs.length !== page.total_count) {
      return {status: 'partial', code: 'INCOMPLETE_JOBS', data: {...coverage, ...runData}};
    }
    const failed = [];
    let failedStep: Record<string, unknown> | undefined;
    for (const job of page.jobs) {
      if (!object(job) || !id(job.id) || job.run_id !== run.id || job.status !== 'completed' ||
          (job.run_attempt !== undefined && job.run_attempt !== run.run_attempt) ||
          !Array.isArray(job.labels) || !job.labels.every(label => typeof label === 'string')) {
        return {status: 'partial', code: 'INVALID_JOB', data: {...coverage, ...runData}};
      }
      if (!job.labels.some(label => /^windows(?:-|$)/i.test(label))) continue;
      coverage.windowsJobs++;
      if (job.conclusion === 'success') coverage.passed++;
      else if (job.conclusion === 'cancelled') coverage.cancelled++;
      else if (job.conclusion === 'failure' || job.conclusion === 'timed_out') {
        const steps: number[] = [];
        if (Array.isArray(job.steps)) for (const step of job.steps) {
          if (object(step) && id(step.number) && (step.conclusion === 'failure' || step.conclusion === 'timed_out')) {
            steps.push(step.number);
            failedStep = step;
          }
        }
        failed.push({jobId: job.id, steps: steps.slice(0, 10), url: base + '/job/' + job.id});
      } else if (job.conclusion !== 'skipped' && job.conclusion !== 'neutral') {
        return {status: 'partial', code: 'UNKNOWN_CONCLUSION', data: {...coverage, ...runData}};
      }
    }
    coverage.checked++;
    if (!failed.length) continue;
    const data = {...coverage, ...runData, failures: failed.length, jobs: failed.slice(0, 10)};
    if (failed.length > 1) return {status: 'partial', code: 'MULTIPLE_JOBS', data};
    if (!failedStep) return {status: 'partial', code: 'STEP_UNAVAILABLE', data};
    if (failed[0].steps.length > 1) return {status: 'partial', code: 'MULTIPLE_STEPS', data};
    try {
      const evidence = diagnostic(await api.readLog(failed[0].jobId), failedStep);
      return evidence ? {status: 'ok', code: 'FAILED_JOB', data: {...data, evidence}}
        : {status: 'partial', code: 'NO_SAFE_DIAGNOSTIC', data};
    } catch (error) {
      return {status: 'partial', code: fault(error), data};
    }
  }
  return {status: 'empty', code: coverage.windowsJobs ? 'NO_FAILED_JOB' : 'NO_MATCHING_JOB', data: coverage};
}

export function githubActionsTask(
  target: GithubBinding, resolve: (signal: AbortSignal) => Promise<string | undefined>, driver = withGithubCli,
): ConnectorTask<{}, GithubReport> {
  return {
    id: 'github.actions.explainFailure', name: 'omnisurge_github_explain_failure',
    description: 'Find a failed Windows-labelled GitHub Actions job in the latest 10 completed runs for the authorized project. Read-only. Report checked scope, failed steps and any missing evidence. A log code alone does not establish a cause.',
    parameters: {}, workspaceId: target.workspaceId, credentialRef: target.credentialRef,
    reason: {
      zh: '读取 ' + target.repository + ' 最近 10 次已完成的构建、Windows 作业和一次失败日志',
      en: 'Read the latest 10 completed runs, Windows jobs and one failed job log for ' + target.repository,
    },
    async run(_args, signal, check) {
      if (!usable(target)) return {status: 'blocked', code: 'INVALID_BINDING'};
      const deadline = AbortSignal.timeout(30_000);
      const active = AbortSignal.any([signal, deadline]);
      let token;
      try { token = await resolve(active); }
      catch (error) { return {status: 'blocked', code: error instanceof GithubReadError ? error.code : 'CREDENTIAL_UNAVAILABLE'}; }
      if (!token?.trim()) return {status: 'blocked', code: 'CREDENTIAL_UNAVAILABLE'};
      check();
      try {
        return await driver(target.repository, token, active, api => explainFailure(target, api), check);
      } catch (error) {
        const code = deadline.aborted ? 'READ_TIMEOUT' : fault(error);
        return {status: code === 'CLI_MISSING' || code === 'AUTH_REQUIRED' ? 'blocked' : 'failed', code};
      }
    },
  };
}
