import {randomUUID} from 'node:crypto';
import type {Context, Volatile} from '@deepseek-ai/cordis';
import {githubActionsTask, resolveGithubAccess, usable, validRepository, type GithubBinding} from './github-actions.js';
import {githubLogins, githubLoginToken, GithubReadError, withGithubCli} from './github-cli.js';
import type {GithubConnectionInput, GithubConnectionReply} from './types.js';
interface Project {id: string; title: string}
interface Repository {id: string; name: string}

// The development SDK predates both services. No directory-derived project or unfiltered list.
interface Access {allows(resource: {kind: 'global'} | {kind: 'workspace'; id: string}): boolean}
interface Registry {list(): Project[]}
const local = {accounts: githubLogins, token: githubLoginToken, read: withGithubCli};
class Refusal extends Error {}
function deny(code: string): never { throw new Refusal(code); }
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function numericId(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
}
function repository(value: unknown): Repository {
  if (!record(value) || !validRepository(value.full_name)) deny('INVALID_RESPONSE');
  return {id: numericId(value.id) ?? deny('INVALID_RESPONSE'), name: value.full_name};
}
function projects(ctx: Context, access: Access): Project[] | undefined {
  const registry = ctx.get('workspaceRegistry' as never) as Registry | undefined;
  try {
    return registry?.list().filter(row => access.allows({kind: 'workspace', id: row.id}))
      .map(({id, title}) => ({id, title}));
  } catch {
    // An uninitialized registry throws. Keep the management action to disable a saved grant.
    return undefined;
  }
}

// One controller per loaded plugin. No grant or login cache survives its owner.
export class GithubConnection {
  private readonly instance = randomUUID();
  private generation = new AbortController();
  private readonly pending = new Set<{workspace: string; reference: string; abort: AbortController}>();

  constructor(owner: Context, private readonly ns: string, private readonly setting: Volatile<GithubBinding>,
    private readonly driver = local) {
    owner.on('loader/volatile-update', () => {
      this.generation.abort();
      this.generation = new AbortController();
    });
    owner.on('domain/changed' as never, (change: {domain: string; table: string; key: string; operation: string}) => {
      if (change.domain === 'workspace' && change.table === 'workspaces' && change.operation === 'deleted') {
        for (const item of this.pending) if (change.key === item.workspace) item.abort.abort();
      }
    }, {global: true});
    owner.on('credentials/reference-updated', ref => {
      for (const item of this.pending) if (ref === item.reference) item.abort.abort();
    }, {global: true});
    owner.effect(() => () => this.generation.abort());
  }

  // ctx is the caller's invocation context. Never reuse a previous caller's Remote grants.
  async request(ctx: Context, input: GithubConnectionInput, signal?: AbortSignal): Promise<GithubConnectionReply> {
    const previous = this.setting.get();
    const entry = {workspace: input.workspaceId ?? '', reference: previous.credentialRef, abort: new AbortController()};
    this.pending.add(entry);
    const deadline = AbortSignal.timeout(30_000);
    const active = AbortSignal.any([entry.abort.signal, this.generation.signal, deadline, ...(signal ? [signal] : [])]);
    try {
      const access = ctx.get('remoteAccess' as never) as Access | undefined;
      if (!access?.allows?.({kind: 'global'})) deny('ACCESS_DENIED');
      const settings = ctx.get('settings');
      if (!settings || !this.ns) deny('SETTINGS_UNAVAILABLE');
      const readRevision = (): number => settings.describe({redactSecrets: true}).find((item: {ns: string}) => item.ns === this.ns)?.revision
        ?? deny('SETTINGS_UNAVAILABLE');
      const rev = readRevision();
      const revision = this.instance + '/' + rev;
      if (previous.enabled && !access.allows({kind: 'workspace', id: previous.workspaceId})) deny('ACCESS_DENIED');
      if (active.aborted) deny('REQUEST_EXPIRED');
      if (input.action === 'status') {
        const list = projects(ctx, access);
        return {
          code: list ? 'OK' : 'PROJECT_UNAVAILABLE', revision, projects: list,
          binding: previous.enabled ? {workspaceId: previous.workspaceId, login: previous.login, repository: previous.repository} : undefined,
        };
      }
      if (input.revision !== revision) deny('REQUEST_EXPIRED');
      const save = async (value: GithubBinding) => {
        try {
          await settings.mutate(this.ns, [{op: 'set', path: ['githubActions'], value}], rev);
        } catch {
          deny(readRevision() === rev ? 'SAVE_FAILED' : 'REQUEST_EXPIRED');
        }
      };
      if (input.action === 'disable') {
        if (!previous.enabled || entry.workspace !== previous.workspaceId) deny('REQUEST_EXPIRED');
        await save({...previous, enabled: false});
        return {code: 'DISABLED'};
      }

      const check = () => {
        if (active.aborted) deny(deadline.aborted ? 'READ_TIMEOUT' : 'REQUEST_EXPIRED');
        if (!entry.workspace || (previous.enabled && previous.workspaceId !== entry.workspace) ||
            !access.allows({kind: 'global'}) || !projects(ctx, access)?.some(p => p.id === entry.workspace)) {
          deny('PROJECT_UNAVAILABLE');
        }
      };
      check();
      if (input.action === 'accounts') {
        const accounts = await this.driver.accounts(active);
        check();
        return {code: 'OK', accounts};
      }
      if (input.action === 'check') {
        if (!usable(previous)) deny('INVALID_BINDING');
        const task = githubActionsTask(previous, async signal =>
          resolveGithubAccess(ctx, previous, signal, this.driver.token), this.driver.read);
        const report = await task.run({}, active, check);
        check();
        return {code: 'OK', report};
      }

      const {action, login, page = 1} = input;
      if (!login || (action !== 'repositories' && action !== 'connect')) deny('INVALID_REQUEST');
      if (!Number.isInteger(page) || page < 1 || page > 20) deny('READ_LIMIT');
      if (action === 'connect' && (!validRepository(input.repository) || !input.accountId || !input.repositoryId)) {
        deny('INVALID_REQUEST');
      }
      const token = await this.driver.token(login, active);
      check();
      const target = action === 'connect' ? input.repository! : '';
      const result = await this.driver.read(target, token, active, async api => {
        const user = await api.user();
        if (!record(user) || user.login !== login) deny('ACCOUNT_MISMATCH');
        const accountId = numericId(user.id) ?? deny('ACCOUNT_MISMATCH');
        if (action === 'repositories') {
          const rows = await api.listRepositories(page);
          if (!Array.isArray(rows) || rows.length > 50) deny('INVALID_RESPONSE');
          return {code: 'OK', accountId, repositories: rows.map(repository)};
        }
        if (accountId !== input.accountId) deny('ACCOUNT_MISMATCH');
        const repo = repository(await api.repository());
        if (repo.id !== input.repositoryId || repo.name !== target) deny('REPOSITORY_MISMATCH');
        const runs = await api.listRuns(1);
        if (!record(runs) || !Array.isArray(runs.workflow_runs) || runs.workflow_runs.length > 1 ||
            !Number.isSafeInteger(runs.total_count) || runs.workflow_runs.length !== Math.min(Number(runs.total_count), 1)) {
          deny('INVALID_RUN_LIST');
        }
        for (const run of runs.workflow_runs) {
          if (!record(run) || !record(run.repository) || numericId(run.repository.id) !== repo.id) deny('REPOSITORY_MISMATCH');
        }
        return {code: 'VERIFIED', accountId};
      }, check);
      check();
      if (action === 'repositories') return result;

      const next = {enabled: true, workspaceId: entry.workspace, login, accountId: result.accountId,
        repository: target, repositoryId: input.repositoryId!, credentialRef: ''};
      await save(next);
      // The editor may have waited for another write. A commit invalidates its own generation;
      // read the committed target and the current project separately before reporting success.
      const saved = this.setting.get();
      if (!usable(saved) || saved.workspaceId !== next.workspaceId || saved.accountId !== next.accountId ||
          saved.repositoryId !== next.repositoryId || saved.repository !== next.repository) deny('REQUEST_EXPIRED');
      if (entry.abort.signal.aborted || !access.allows({kind: 'global'}) ||
          !projects(ctx, access)?.some(p => p.id === saved.workspaceId)) deny('SAVED_INACTIVE');
      return {code: 'CONNECTED'};
    } catch (error) {
      if (error instanceof Refusal) return {code: error.message};
      if (active.aborted) return {code: deadline.aborted ? 'READ_TIMEOUT' : 'REQUEST_EXPIRED'};
      return {code: error instanceof GithubReadError ? error.code : 'READ_FAILED'};
    } finally {
      this.pending.delete(entry);
    }
  }
}
