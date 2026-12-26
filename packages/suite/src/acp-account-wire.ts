import type { AccountAction, AccountMeter, AccountView } from './acp-account.js';
import type { AcpClientConnection, AcpInitializeResult } from './acp-protocol.js';
import { ACP_SECRET_VALUE_RE, hasAcpCredentialUrl, sanitizeAcpDisplayText } from './acp-types.js';

/** What the adapter declared in its initialize response for the account surface. */
export interface AccountCapabilities {
  readonly status: boolean;
  readonly logout: boolean;
  readonly quota: boolean;
  readonly browser: boolean;
  readonly device: boolean;
}

const NO_ACCOUNT_CAPABILITIES: AccountCapabilities = {
  status: false,
  logout: false,
  quota: false,
  browser: false,
  device: false,
};

/** The one interactive browser flow each adapter drives through a declared agent method. */
const BROWSER_LOGIN_METHODS: Readonly<Record<string, string>> = {
  codex: 'chat-gpt',
  antigravity: 'oauth-personal',
};
const DEVICE_LOGIN_METHOD = 'chat-gpt-device-code';

/** codex-rs builds this exact page as `${issuer}/codex/device`; a query, fragment, or other path is not it. */
const OFFICIAL_DEVICE_URL = 'https://auth.openai.com/codex/device';
const DEVICE_CODE_RE = /^[A-Z0-9]{4,16}(?:-[A-Z0-9]{4,16})?$/;
const DEVICE_MESSAGE_RE = /^Sign in to ChatGPT and enter this code: ([A-Za-z0-9-]{4,40})$/i;
const DEVICE_ELICITATION_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

/** A read waits for the adapter once; the connection neither polls nor caches account data. */
const AUTH_STATUS_TIMEOUT_MS = 6_000;
const QUOTA_STATUS_TIMEOUT_MS = 8_000;
const AUTH_STATUS_UPDATE_WAIT_MS = 3_000;

/** Sign-in waits for the user; the settings stream's own deadline bounds it. */
const LOGIN_TIMEOUT_MS = 180_000;
const LOGOUT_TIMEOUT_MS = 30_000;

/** Display budget: the drawer shows a short list, never an adapter-authored unbounded one. */
const MAX_ACCOUNT_METERS = 12;

const CLAUDE_AGENT_ID = 'claude-code';

/**
 * Read only what the initialize response declared. An omitted or null capability is unsupported;
 * `{}` advertises it. Browser and device flows come from the advertised auth methods, so a client
 * that never declared URL elicitation is not offered a device-code login.
 */
export function accountCapabilities(rawInitializeResult: unknown): AccountCapabilities {
  const raw = asObject(rawInitializeResult);
  const capabilities = asObject(raw?.agentCapabilities);
  const auth = asObject(capabilities?.auth);
  const methods = Array.isArray(raw?.authMethods) ? raw.authMethods : [];
  let browser = false;
  let device = false;
  for (const entry of methods) {
    const method = asObject(entry);
    if (!method || typeof method.id !== 'string' || method.type === 'terminal') continue;
    if (Object.values(BROWSER_LOGIN_METHODS).includes(method.id)) browser = true;
    if (method.id === DEVICE_LOGIN_METHOD) device = true;
  }
  return {
    status: advertised(auth?.status),
    logout: advertised(auth?.logout),
    quota: advertised(capabilities?.quota),
    browser,
    device,
  };
}

/** The pending request that owns an official Codex device-code login, and only that request. */
export function isDeviceLoginRequest(method: string, params: unknown): boolean {
  return method === 'authenticate' && asObject(params)?.methodId === DEVICE_LOGIN_METHOD;
}

/**
 * Accept a URL elicitation only when it is the official verification page with no query or
 * fragment, and the code matches Codex's own message. Returns nothing for anything else.
 */
export function readDeviceCodeElicitation(params: unknown): { readonly url: string; readonly code: string } | null {
  const request = asObject(params);
  if (!request || request.mode !== 'url' || request.sessionId !== undefined) return null;
  const url = typeof request.url === 'string' ? officialDeviceUrl(request.url) : null;
  const code = typeof request.message === 'string' ? deviceCodeFromMessage(request.message) : null;
  return url && code ? { url, code } : null;
}

/** Whether an elicitation id is safe to keep for the matching completion notification. */
export function isDeviceElicitationId(raw: unknown): raw is string {
  return typeof raw === 'string' && DEVICE_ELICITATION_ID_RE.test(raw);
}

/**
 * Read the account and quota of a connection that declared them. Read failures become a view state
 * (unknown/failed/session), never a thrown error; only the caller's abort propagates. No login is
 * started here.
 */
export async function readWireAccount(
  conn: AcpClientConnection,
  init: AcpInitializeResult,
  agentId: string,
  signal: AbortSignal,
): Promise<AccountView> {
  signal.throwIfAborted();
  const capabilities = init.account ?? NO_ACCOUNT_CAPABILITIES;
  const [auth, quota] = await Promise.all([
    capabilities.status ? readAuthState(conn, signal) : Promise.resolve(UNKNOWN_AUTH_STATE),
    capabilities.quota ? readQuotaState(conn, agentId, signal) : Promise.resolve(UNSUPPORTED_QUOTA_STATE),
  ]);
  signal.throwIfAborted();
  const state = quota.authRequired && auth.state === 'unknown' ? 'unauthenticated' : auth.state;
  const unauthenticated = state === 'unauthenticated';
  // Claude reads usage through its first live query, so an authenticated account with no pools
  // still needs a session. A signed-out or undetermined account is a different state.
  let quotaState = quota.quota === 'session' && state !== 'authenticated' ? 'unavailable' : quota.quota;
  if (unauthenticated && quotaState === 'ready') quotaState = 'unavailable';
  const actions: AccountAction[] = ['read'];
  if (declaredBrowserMethod(init, agentId)) actions.push('browser');
  if (declaredDeviceMethod(init, agentId)) actions.push('device');
  if (capabilities.logout && state === 'authenticated') actions.push('logout');
  return {
    state,
    ...(!unauthenticated && auth.label ? { label: auth.label } : {}),
    ...(agentId === 'codex' && state === 'authenticated' && auth.email ? { email:auth.email } : {}),
    actions,
    meters: unauthenticated ? [] : quota.meters,
    quota: quotaState,
    ...(quota.retryAt && !unauthenticated ? {retryAt:quota.retryAt} : {}),
    checkedAt: Date.now(),
  };
}

/**
 * Drive one declared account change. Every method is capability-gated by this connection's own
 * initialize response and matched to the agent; an undeclared flow is an error, never a guessed RPC.
 * Failures throw.
 */
export async function changeWireAccount(
  conn: AcpClientConnection,
  init: AcpInitializeResult,
  agentId: string,
  action: AccountAction,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const capabilities = init.account ?? NO_ACCOUNT_CAPABILITIES;
  if (action === 'browser') {
    const methodId = declaredBrowserMethod(init, agentId);
    if (!methodId) throw accountError('ACP_ACCOUNT_UNSUPPORTED', 'The assistant did not declare a browser sign-in method.');
    await conn.request('authenticate', { methodId }, { timeoutMs: LOGIN_TIMEOUT_MS, signal });
    return;
  }
  if (action === 'device') {
    if (!declaredDeviceMethod(init, agentId)) {
      throw accountError('ACP_ACCOUNT_UNSUPPORTED', 'The assistant did not declare a device-code sign-in method.');
    }
    await conn.request('authenticate', { methodId: DEVICE_LOGIN_METHOD }, { timeoutMs: LOGIN_TIMEOUT_MS, signal });
    return;
  }
  if (action === 'logout') {
    if (!capabilities.logout) throw accountError('ACP_ACCOUNT_UNSUPPORTED', 'The assistant did not declare sign-out.');
    await conn.request('logout', {}, { timeoutMs: LOGOUT_TIMEOUT_MS, signal });
    return;
  }
  throw accountError('ACP_ACCOUNT_UNSUPPORTED', 'Only sign-in and sign-out are account changes.');
}

// An adapter may localize labels or report the same windows for a model-specific pool.
// Only the ordinary account windows belong in the two compact rings.
function codexWindow(poolId: unknown, meter: Record<string, unknown>): AccountMeter['codexWindow'] {
  if ((poolId != null && poolId !== 'codex') || meter.unit != null) return 'other';
  if (meter.window == null) return undefined;
  switch (meter.window) {
    case 'PT5H': case 'PT300M': return 'fiveHour';
    case 'P7D': case 'P1W': case 'PT168H': return 'weekly';
    default: return 'other';
  }
}

/**
 * Project quota pools into display meters: a remaining percentage when the adapter reports usage, a
 * balance with its explicit unit for credits and other absolute amounts, and a reset time in Unix ms.
 * Labels are display text only; anything carrying a credential-shaped value is dropped.
 */
export function normalizeAccountMeters(raw: unknown, agentId?: string): AccountMeter[] {
  const pools = asObject(raw)?.pools;
  if (!Array.isArray(pools)) return [];
  const meters: AccountMeter[] = [];
  // Apply the display budget to the account first, irrespective of the adapter's pool ordering.
  const primary = agentId === 'codex' ? pools.find(pool => asObject(pool)?.poolId === 'codex') : undefined;
  const ordered = primary && primary !== pools[0] ? [primary, ...pools.filter(pool => pool !== primary)] : pools;
  for (const poolValue of ordered) {
    if (meters.length >= MAX_ACCOUNT_METERS) break;
    const pool = asObject(poolValue);
    if (!pool) continue;
    const poolLabel = displayText(pool.label, 80) ?? displayText(pool.poolId, 80);
    const entries = Array.isArray(pool.meters) ? pool.meters : [];
    for (const entry of entries) {
      if (meters.length >= MAX_ACCOUNT_METERS) break;
      const meter = asObject(entry);
      if (!meter) continue;
      const label = displayText(meter.label, 80) ?? poolLabel;
      if (!label) continue;
      const remaining = remainingPercent(meter);
      const resetsAt = resetTimestamp(meter.resetsAt);
      const balance = balanceText(meter);
      if (remaining === undefined && resetsAt === undefined && balance === undefined) continue;
      const period = agentId === 'codex' ? codexWindow(pool.poolId, meter) : undefined;
      meters.push({
        label,
        ...(period ? { codexWindow: period } : {}),
        ...(remaining !== undefined ? { remaining } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(balance !== undefined ? { balance } : {}),
      });
    }
  }
  return meters;
}

type AuthRead = { readonly state: AccountView['state']; readonly label?: string; readonly email?: string };
type QuotaRead = { readonly quota: AccountView['quota']; readonly meters: AccountMeter[]; readonly authRequired?: boolean; readonly retryAt?: number };

const UNKNOWN_AUTH_STATE: AuthRead = { state: 'unknown' };
const UNSUPPORTED_QUOTA_STATE: QuotaRead = { quota: 'unsupported', meters: [] };

function declaredBrowserMethod(init: AcpInitializeResult, agentId: string): string | null {
  const methodId = BROWSER_LOGIN_METHODS[agentId];
  return methodId && agentMethodDeclared(init, methodId) ? methodId : null;
}

function declaredDeviceMethod(init: AcpInitializeResult, agentId: string): boolean {
  return agentId === 'codex' && agentMethodDeclared(init, DEVICE_LOGIN_METHOD);
}

function agentMethodDeclared(init: AcpInitializeResult, methodId: string): boolean {
  return init.authMethods.some((method) => method.id === methodId && method.type !== 'terminal');
}

async function readAuthState(conn: AcpClientConnection, signal: AbortSignal): Promise<AuthRead> {
  // Arms the one-shot wait before the request so a status update that lands first is not missed.
  const stopWait = new AbortController();
  const waitSignal = AbortSignal.any([signal, stopWait.signal]);
  const nextUpdate = conn.waitAuthStatusUpdate(AUTH_STATUS_UPDATE_WAIT_MS, waitSignal);
  try {
    let raw = asObject(await conn.request('auth/status', {}, { timeoutMs: AUTH_STATUS_TIMEOUT_MS, signal }));
    let state = authState(raw?.state);
    if (state === 'unknown') {
      // The adapter reported an in-flight check; its full snapshot follows as a status update.
      const update = asObject(await nextUpdate);
      if (update) {
        raw = update;
        state = authState(update.state);
      }
    }
    const accounts = Array.isArray(raw?.accounts) ? raw.accounts.map(asObject) : [];
    const active = accounts.find(account => account?.active === true);
    const current = active ?? accounts.find(account => displayText(account?.label, 120));
    const email = displayText(active?.email, 254);
    return { state, label:displayText(current?.label, 120),
      ...(email && /^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/u.test(email) ? {email} : {}) };
  } catch (error) {
    if (signal.aborted) throw error;
    return UNKNOWN_AUTH_STATE;
  } finally {
    stopWait.abort();
  }
}

async function readQuotaState(conn: AcpClientConnection, agentId: string, signal: AbortSignal): Promise<QuotaRead> {
  try {
    const meters = normalizeAccountMeters(await conn.request('quota/status', {}, { timeoutMs: QUOTA_STATUS_TIMEOUT_MS, signal }), agentId);
    if (meters.length > 0) return { quota: 'ready', meters };
    // Claude reads usage through a live query, so before the first session there are no pools.
    return { quota: agentId === CLAUDE_AGENT_ID ? 'session' : 'unavailable', meters };
  } catch (error) {
    if (signal.aborted) throw error;
    const code = errorCode(error);
    if (code === 'ACP_AUTH_REQUIRED') return { quota: 'unavailable', meters: [], authRequired: true };
    if (code === 'ACP_METHOD_NOT_FOUND') return { quota: 'unsupported', meters: [] };
    const detail = asObject(error);
    const message = asObject(detail?.rpc)?.message;
    const wait = typeof message === 'string' ? /\bRetry-After:\s*(\d+)\b/i.exec(message)?.[1] : undefined;
    const delay = detail?.retryAfterMs ?? (wait ? Number(wait) * 1000 : undefined);
    if (typeof delay === 'number' && Number.isSafeInteger(delay) && delay > 0) {
      return {quota:'failed', meters:[], retryAt:Date.now()+delay};
    }
    return { quota: 'failed', meters: [] };
  }
}

function authState(raw: unknown): AccountView['state'] {
  return raw === 'authenticated' || raw === 'unauthenticated' || raw === 'not_required' ? raw : 'unknown';
}


function remainingPercent(meter: Record<string, unknown>): number | undefined {
  const usedPercent = finiteNumber(meter.usedPercent);
  if (usedPercent !== undefined) return clampPercent(100 - usedPercent);
  const used = finiteNumber(meter.used);
  const limit = finiteNumber(meter.limit);
  if (used === undefined || limit === undefined || limit <= 0 || used < 0) return undefined;
  return clampPercent((1 - used / limit) * 100);
}

function clampPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

function balanceText(meter: Record<string, unknown>): string | undefined {
  const unit = displayUnit(meter.unit);
  if (!unit) return undefined;
  const remaining = finiteNumber(meter.remaining);
  if (remaining !== undefined) return `${formatAmount(Math.max(0, remaining))} ${unit}`;
  const used = finiteNumber(meter.used);
  const limit = finiteNumber(meter.limit);
  if (used !== undefined && limit !== undefined) return `${formatAmount(Math.max(0, limit - used))} / ${formatAmount(limit)} ${unit}`;
  return undefined;
}

function formatAmount(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

function resetTimestamp(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = Date.parse(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function displayText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string' || ACP_SECRET_VALUE_RE.test(raw) || hasAcpCredentialUrl(raw)) return undefined;
  return sanitizeAcpDisplayText(raw, max) || undefined;
}

function displayUnit(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !/^[A-Za-z][A-Za-z0-9 ]{0,15}$/.test(raw)) return undefined;
  return raw;
}

function finiteNumber(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function advertised(value: unknown): boolean {
  // An omitted or null capability is unsupported; an object such as `{}` advertises it.
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function officialDeviceUrl(raw: string): string | null {
  if (raw.length > 256) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  return url.hostname.toLowerCase() === 'auth.openai.com' && url.port === '' && url.pathname === '/codex/device'
    ? OFFICIAL_DEVICE_URL
    : null;
}

/** Codex phrases the code exactly as "Sign in to ChatGPT and enter this code: <code>". */
function deviceCodeFromMessage(message: string): string | null {
  if (message.length > 300) return null;
  const match = DEVICE_MESSAGE_RE.exec(message.trim());
  if (!match) return null;
  const code = match[1].toUpperCase();
  return DEVICE_CODE_RE.test(code) ? code : null;
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function accountError(code: string, message: string): Error {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
