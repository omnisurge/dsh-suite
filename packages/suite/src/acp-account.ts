import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { computeAcpAgentFingerprint } from './acp-store.js';
import { AcpClientConnection, type AcpConnectionOptions } from './acp-protocol.js';
import { ACP_AGENT_ID_RE, type AcpAgentConfig } from './acp-types.js';
import { AcpAccountCliError, readCliAccount, changeCliAccount } from './acp-account-cli.js';
import { readWireAccount, changeWireAccount } from './acp-account-wire.js';

import type {AccountFrame, AccountRequest, AccountView} from './acp-types.js';
export type {AccountAction, AccountFrame, AccountRequest, AccountMeter, AccountView} from './acp-types.js';

interface AccountDeps {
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
  const active = new Map<string, { stop: AbortController; done: Promise<AccountFrame> }>();
  let disposed = false;
  // Settings windows can outlive a configuration edit or a login from another client.
  // Keep one opaque action revision per built-in agent, never any account fields or credentials.
  const revisions = new Map<string, {key:string; revision:string}>();

  async function execute(
    {id,action,revision}: AccountRequest, signal: AbortSignal, device: (url: string, code: string) => void,
  ): Promise<AccountFrame> {
    const agent = await deps.loadAgent(id);
    signal.throwIfAborted();
    if (!agent?.builtIn) return fail('unsupported');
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
    const key = computeAcpAgentFingerprint(agent, command, []);
    const prior = revisions.get(id);
    if (action !== 'read') {
      if (!prior || prior.key !== key || prior.revision !== revision) return fail('stale');
    }
    const snapshot = (view: AccountView) => {
      signal.throwIfAborted();
      const next = action === 'read' && prior?.key === key ? prior.revision : randomUUID();
      revisions.set(id, {key,revision:next});
      return result({...view,revision:next});
    };
    if (action === 'read' && id === 'claude-code') {
      // /usage data is scoped to a live query. Borrow only for reading and never close the conversation.
      const live = deps.liveClaude(agent, command);
      if (live?.isUsable && live.accountInit?.account?.quota) {
        return snapshot({guide:'claude', ...await readWireAccount(live, live.accountInit, id, signal)});
      }
    }
    const options = deps.options(agent, command, tmpdir(), {});
    const cli = await readCliAccount(options, signal);
    signal.throwIfAborted();
    if (cli) {
      if (action === 'read') return snapshot(cli);
      if (!cli.actions.includes(action)) return fail('unsupported');
      try {
        await changeCliAccount(options, action, signal);
        revisions.delete(id);
      } finally {
        await deps.changed(id);
      }
      signal.throwIfAborted();
      const updated = await readCliAccount(options, signal);
      return updated ? snapshot(updated) : fail('unavailable');
    }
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
        if (!caps?.[action]) return fail('unsupported');
        try {
          await changeWireAccount(conn, init, id, action, signal);
          revisions.delete(id);
        } finally {
          await deps.changed(id);
        }
        signal.throwIfAborted();
      }
      const guide: AccountView['guide'] = id === 'claude-code' ? 'claude'
        : id === 'cursor-agent' ? 'cursor' : id === 'antigravity' ? 'antigravity'
        : id === 'devin' || id === 'opencode' ? id : 'generic';
      return snapshot({guide, ...await readWireAccount(conn, init, id, signal)});
    } finally {
      signal.removeEventListener('abort', close);
      await conn.close();
    }
  }

  async function* follow(request: AccountRequest, signal?: AbortSignal): AsyncGenerator<AccountFrame> {
    if (disposed || signal?.aborted) return;
    if (!request || typeof request.id !== 'string' || !ACP_AGENT_ID_RE.test(request.id) ||
        !['read','browser','device','logout'].includes(request.action)) {
      yield fail('unsupported'); return;
    }
    const {id,action} = request;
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
    follow,
    busy: (id: string) => active.has(id),
    cancel(id: string) { revisions.delete(id); active.get(id)?.stop.abort(); },
    async dispose() {
      disposed = true;
      revisions.clear();
      const jobs = [...active.values()];
      for (const job of jobs) job.stop.abort();
      await Promise.all(jobs.map(job => job.done));
    },
  };
}
