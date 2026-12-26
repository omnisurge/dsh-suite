import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { computeAcpAgentFingerprint } from './acp-store.js';
import { AcpClientConnection, type AcpConnectionOptions } from './acp-protocol.js';
import { ACP_AGENT_ID_RE, type AcpAgentConfig } from './acp-types.js';
import { AcpAccountCliError, readCliAccount, changeCliAccount } from './acp-account-cli.js';
import { readWireAccount, changeWireAccount } from './acp-account-wire.js';
import { createAccountSync } from './acp-account-sync.js';
import { codexSecondHome, prepareCodexHome, readCodexDefault, resolveCodexAccount, setCodexDefault, supportsCodexAccounts } from './acp-codex-accounts.js';

import type {AccountAction, AccountFrame, AccountRequest, AccountView, CodexSlot} from './acp-types.js';
export type {AccountAction, AccountFrame, AccountRequest, AccountMeter, AccountView} from './acp-types.js';

interface AccountDeps {
  profileDir?(): string | null;
  defaultChanged?(id: string): Promise<void>;
  loadAgent(id: string): Promise<AcpAgentConfig | undefined>;
  binary(agent: AcpAgentConfig): Promise<string | null>;
  resolveBindings(agent: AcpAgentConfig): Promise<Record<string, string>>;
  options(agent: AcpAgentConfig, command: string, cwd: string, secrets: Record<string, string>): AcpConnectionOptions;
  liveClaude(agent: AcpAgentConfig, command: string): AcpClientConnection | undefined;
  changed(id: string): Promise<void>;
  upgrading(id: string): boolean;
}

type Failure = Extract<AccountFrame, {kind:'error'}>['code'];
const fail = (code: Failure): AccountFrame => ({kind:'error',code});
const result = (view: AccountView): AccountFrame => ({kind:'result',view});

function errorFrame(error: unknown, signal: AbortSignal): AccountFrame {
  if (signal.aborted) return fail(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled');
  if (error instanceof AcpAccountCliError) return fail(error.code);
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 'ACP_CREDENTIAL_DANGLING') return fail('credentials');
  if (code === 'ACP_RPC_TIMEOUT' || code === 'ETIMEDOUT') return fail('timeout');
  if (code === 'ACP_METHOD_NOT_FOUND' || code === 'ACP_ACCOUNT_UNSUPPORTED') return fail('unsupported');
  return fail('failed');
}

/** Only the initiating settings stream sees the challenge. No account data in the catalog or the run log. */
export function createAcpAccounts(deps: AccountDeps) {
  const active = new Map<string, { stop: AbortController; done: Promise<AccountFrame>; reads?: Set<CodexSlot> }>();
  const quota = createAccountSync(readCodex);
  let disposed = false;
  // Settings windows can outlive a configuration edit or a login from another client.
  // Keep one opaque action revision per built-in agent, never any account fields or credentials.
  const revisions = new Map<string, {key:string; revision:string}>();

  async function execute(
    {id,action,revision,slot}: AccountRequest, signal: AbortSignal, device: (url: string, code: string) => void,
    reads?: Set<CodexSlot>, background = false,
  ): Promise<AccountFrame> {
    const started = Date.now();
    const agent = await deps.loadAgent(id);
    signal.throwIfAborted();
    if (!agent?.builtIn) return fail('unsupported');
    if (background && (!agent.enabled || !supportsCodexAccounts(agent) || !deps.profileDir?.())) return fail('unsupported');
    const command = await deps.binary(agent);
    signal.throwIfAborted();
    if (!command) return fail('unavailable');

    // An explicit credential binding takes precedence over the CLI’s ambient login. Never expose a different account.
    if (agent.credentialBindings.length) {
      if (action !== 'read') return fail('unsupported');
      await deps.resolveBindings(agent);
      signal.throwIfAborted();
      return result({state:'configured',guide:'key',meters:[],quota:'unsupported',actions:[],checkedAt:Date.now()});
    }
    const profile = supportsCodexAccounts(agent) ? deps.profileDir?.() : null;
    const selected = profile ? await readCodexDefault(profile) : undefined;
    const fingerprint = computeAcpAgentFingerprint(agent, command, []);
    const key = fingerprint + ':' + (selected ?? '');
    const prior = revisions.get(id);
    if (action !== 'read') {
      if (!prior || prior.key !== key || prior.revision !== revision) return fail('stale');
    }
    const snapshot = (view: AccountView, identityChanged = false) => {
      signal.throwIfAborted();
      const next = action === 'read' && !identityChanged && prior?.key === key ? prior.revision : randomUUID();
      revisions.set(id, {key:fingerprint + ':' + (view.codexSlot ?? ''),revision:next});
      return {...view,revision:next};
    };
    if (profile && selected) {
      if (action === 'switch' && (!slot || slot === selected)) return fail('unsupported');
      if (action !== 'read' && !slot && selected !== 'local') return fail('stale');
      const target = slot ?? selected;
      const refreshed = new Set<CodexSlot>();
      const readSlot = async (which: CodexSlot): Promise<AccountView | undefined> => {
        const change = which === target && action !== 'switch' && action !== 'read' ? action : 'read';
        const cached = quota.cached(which);
        if (change === 'read' && ((cached?.retryAt ?? 0) > Date.now() || (reads && !reads.has(which)))) return cached;
        refreshed.add(which);
        if (which === 'second') {
          if (change === 'browser' || change === 'device') await prepareCodexHome(profile);
          else if (!await codexSecondHome(profile)) {
            if (change !== 'read') throw new AcpAccountCliError('unsupported', 'Missing Codex account.');
            return undefined;
          }
        }
        const resolved = await resolveCodexAccount(agent, profile, which);
        return wire(deps.options(resolved.agent, command, tmpdir(), {}), id, change, signal, device, which);
      };
      // A failed sibling read must not hide a usable account. Never downgrade a failed mutation.
      const inspect = async (which: CodexSlot): Promise<AccountView | undefined> => {
        try { return await readSlot(which); }
        catch (error) {
          if (signal.aborted || (which === target && action !== 'read')) throw error;
          return {state:'unknown', actions:['read'], meters:[], quota:'failed', checkedAt:Date.now()};
        }
      };
      const [a, b] = await Promise.allSettled([inspect('local'), inspect('second')]);
      if (a.status === 'rejected') throw a.reason;
      if (b.status === 'rejected') throw b.reason;
      const local = a.value, second = b.value;
      signal.throwIfAborted();
      const current = action === 'switch' ? target : selected;
      const primary = current === 'local' ? local : second;
      const alternate = current === 'local' ? second : local;
      if (action === 'switch') {
        if (primary?.state !== 'authenticated') return fail('unavailable');
        if (await readCodexDefault(profile) !== selected) return fail('stale');
        signal.throwIfAborted();
        await setCodexDefault(profile, current);
        revisions.delete(id);
        await deps.defaultChanged?.(id);
      }
      const identityChanged = (['local','second'] as const).some(which => {
        const before = quota.cached(which);
        const after = which === 'local' ? local : second;
        return before && after?.state !== 'unknown' &&
          (before.state !== after?.state || before.email !== after?.email);
      });
      const view = snapshot({
        ...(primary ?? {state:'unauthenticated', actions:local?.actions.filter(a=>a!=='logout') ?? [], meters:[], quota:'unavailable', checkedAt:Date.now()}),
        codexSlot:current, ...(alternate ? {alternate} : {}),
      },identityChanged);
      return quota.publish(view,started,refreshed,action !== 'read' && action !== 'switch' ? target : undefined);
    }
    if (slot !== undefined || action === 'switch') return fail('unsupported');
    if (action === 'read' && id === 'claude-code') {
      // /usage data is scoped to a live query. Borrow only for reading and never close the conversation.
      const live = deps.liveClaude(agent, command);
      if (live?.isUsable && live.accountInit?.account?.quota) {
        return result(snapshot({guide:'claude', ...await readWireAccount(live, live.accountInit, id, signal)}));
      }
    }
    const options = deps.options(agent, command, tmpdir(), {});
    const cli = await readCliAccount(options, signal);
    signal.throwIfAborted();
    if (cli) {
      if (action === 'read') return result(snapshot(cli));
      if (!cli.actions.includes(action)) return fail('unsupported');
      try {
        await changeCliAccount(options, action, signal);
        revisions.delete(id);
      } finally {
        await deps.changed(id);
      }
      signal.throwIfAborted();
      const updated = await readCliAccount(options, signal);
      return updated ? result(snapshot(updated)) : fail('unavailable');
    }
    return result(snapshot(await wire(options, id, action, signal, device)));
  }

  async function wire(options: AcpConnectionOptions, id: string, action: AccountAction,
    signal: AbortSignal, device: (url: string, code: string) => void, slot?: CodexSlot): Promise<AccountView> {
    signal.throwIfAborted();
    const conn = new AcpClientConnection({...options, ...(id === 'codex' ? {onDeviceCode: device} : {})});
    const close = () => { void conn.close(); };
    signal.addEventListener('abort', close, {once:true});
    try {
      await conn.start();
      signal.throwIfAborted();
      const init = await conn.initialize({signal,timeoutMs:15_000});
      signal.throwIfAborted();
      if (action !== 'read') {
        const caps = init.account;
        if (!caps?.[action]) throw new AcpAccountCliError('unsupported', 'Account action unavailable.');
        try {
          await changeWireAccount(conn, init, id, action, signal);
          revisions.delete(id);
          if (slot && !disposed) quota.invalidate(slot);
        } finally {
          await deps.changed(id);
        }
        signal.throwIfAborted();
      }
      const guide: AccountView['guide'] = id === 'claude-code' ? 'claude'
        : id === 'cursor-agent' ? 'cursor' : id === 'antigravity' ? 'antigravity'
        : id === 'devin' || id === 'opencode' ? id : 'generic';
      return {guide, ...await readWireAccount(conn, init, id, signal)};
    } finally {
      signal.removeEventListener('abort', close);
      await conn.close();
    }
  }

  // A shared read belongs to this service. Closing one of several clients cannot abort the others.
  async function readCodex(slots: Set<CodexSlot>, foreground: boolean): Promise<AccountFrame> {
    const id = 'codex';
    if (disposed) return fail('cancelled');
    const job = active.get(id);
    if (job?.reads) {
      const frame = await job.done;
      const missing = [...slots].filter(slot => !job.reads!.has(slot));
      return frame.kind === 'result' && missing.length ? readCodex(new Set(missing),foreground) : frame;
    }
    if (job || deps.upgrading(id)) return fail('busy');
    const stop = new AbortController();
    const abort = AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]);
    const done = execute({id,action:'read'},abort,()=>{},slots,!foreground)
      .catch(error => errorFrame(error,abort)).finally(() => active.delete(id));
    active.set(id,{stop,done,reads:slots});
    return done;
  }

  async function* follow(request: AccountRequest, signal?: AbortSignal): AsyncGenerator<AccountFrame> {
    if (disposed || signal?.aborted) return;
    if (!request || typeof request.id !== 'string' || !ACP_AGENT_ID_RE.test(request.id) ||
        (request.slot !== undefined && (request.id !== 'codex' || !['local','second'].includes(request.slot))) ||
        !['read','browser','device','logout','switch'].includes(request.action)) {
      yield fail('unsupported'); return;
    }
    const {id,action,revision} = request;
    if (id === 'codex' && action === 'read') {
      const frame = await readCodex(new Set(['local','second']),true);
      if (!disposed && !signal?.aborted) yield frame;
      return;
    }
    const previous = active.get(id);
    if (previous?.reads && action === 'logout' && revision && revision === revisions.get(id)?.revision) {
      previous.stop.abort();
      await previous.done;
      if (disposed || signal?.aborted) return;
    }
    if (active.has(id) || deps.upgrading(id)) { yield fail('busy'); return; }
    const stop = new AbortController();
    const deadline = AbortSignal.timeout(action === 'read' ? 30_000 : 180_000);
    const abort = AbortSignal.any(signal ? [stop.signal,deadline,signal] : [stop.signal,deadline]);
    let deliver!: (frame: AccountFrame) => void;
    const challenge = new Promise<AccountFrame>(resolve => { deliver = resolve; });
    const done = execute(request, abort, (url,code) => {
      if (!abort.aborted && action === 'device') deliver({kind:'device',url,code});
    }).catch(error => errorFrame(error, abort)).finally(() => active.delete(id));
    active.set(id, {stop,done});
    try {
      const first = action === 'device' ? await Promise.race([done,challenge]) : await done;
      if (signal?.aborted || disposed) return;
      if (!abort.aborted && first.kind === 'device') yield first;
      const final = await done;
      if (!signal?.aborted && !disposed) yield abort.aborted ? errorFrame(null,abort) : final;
    } finally {
      stop.abort();
      await done;
    }
  }

  return {
    follow, quota,
    busy: (id: string) => active.has(id),
    cancel(id: string) {
      revisions.delete(id);
      active.get(id)?.stop.abort();
      if (id === 'codex') quota.invalidate();
    },
    async dispose() {
      disposed = true;
      quota.dispose();
      revisions.clear();
      const jobs = [...active.values()];
      for (const job of jobs) job.stop.abort();
      await Promise.all(jobs.map(job => job.done));
    },
  };
}
