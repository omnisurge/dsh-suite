/**
 * ADR-165 E2 — Magpie 只读额度适配（Host only）。
 *
 * 已核对（2026-12-18，Magpie main）：
 * - usemagpie.ai/docs/zh/quota：magpie quota --json 与 GET /v1/magpie/quotas 同形；
 *   本机任意 key 或不要 key 都收，局域网共享需网关 key（Authorization: Bearer 或 x-api-key）；
 *   ?kept=1 取上次读数、不问供应商；不带 kept 才向供应商查询（最多约 12 秒）。
 * - internal/gateway/testdata/magpie-api/SKILL.md：Quota/QuotaSpan 字段与 403 gateway_key_held。
 * - internal/gateway/gateway.go quotas handler；internal/provider/quotas.go Quota/QuotaSpan。
 *
 * 两条网络路径，都是 GET，只对用户确认的网关 origin：
 * - read()    GET /v1/magpie/quotas?kept=1 — 官方缓存，不问供应商。
 * - refresh() GET /v1/magpie/quotas — 用户主动刷新，问供应商。
 * 不轮询、不发模型请求、不 reset/充值、不落盘；快照只在内存。
 *
 * 安全：target 必须是纯 origin（无 path/query/userinfo）；默认只接受 loopback，
 * 非回环必须 allowRemote=true 且配置凭据引用。凭据每次操作 resolve，只放
 * Authorization: Bearer 头，绝不缓存/返回；redirect:error、credentials:omit、
 * 超时与响应体上限。返回对象只按白名单重建字段，不带 user/email/alias/seat/pin/
 * 原始错误/原始响应。
 */

export const MAGPIE_DEFAULT_ORIGIN = 'http://127.0.0.1:3425';
export const MAGPIE_QUOTAS_PATH = '/v1/magpie/quotas';
export const MODEL_QUOTA_SOURCE = 'magpie';
export const MODEL_QUOTA_TIMEOUT_MS = 15_000;
export const MODEL_QUOTA_MAX_BYTES = 2 * 1024 * 1024;
export const MODEL_QUOTA_MAX_CARDS = 500;
export const MODEL_QUOTA_MAX_WINDOWS = 200;

export type ModelQuotaWindowStatus = 'available' | 'exhausted' | 'unlimited' | 'display' | 'unknown';

/** One usage window, rebuilt from Magpie's QuotaSpan into an allowlisted shape. */
export interface ModelQuotaWindow {
  /** Opaque id, unique within its card. Duplicate source window names stay separate. */
  readonly id: string;
  readonly name: string;
  readonly used: number | null;
  readonly remaining: number | null;
  readonly resetsAt: number | null;
  readonly unlimited: boolean;
  readonly display: string | null;
  /** Source marked this window as its display alone (text): used/remaining are no reading. */
  readonly displayOnly: boolean;
  readonly amount: number | null;
  readonly limit: number | null;
  readonly unit: string | null;
  readonly balance: number | null;
  readonly credits: boolean;
  /** Using this window up does not stop the account (source aside). */
  readonly aside: boolean;
  /** A user-named quota group (source group). */
  readonly group: boolean;
  readonly lane: string | null;
  /** The source-declared shared pool this window draws on; null when the source did not say. */
  readonly pool: string | null;
  readonly notReadSince: number | null;
  readonly status: ModelQuotaWindowStatus;
  /** Whether this window may take part in an availability choice; display-only windows may not. */
  readonly filterable: boolean;
}

export type ModelQuotaKind = 'subscription' | 'plan' | 'balance';
export type ModelQuotaShareKind = 'pool' | 'credits' | 'balance';

/** One account, coding plan or key card, with identities and raw errors left behind. */
export interface ModelQuotaCard {
  /** Opaque id, stable within one snapshot (never a user name or email). */
  readonly id: string;
  /** The prefix of the model ids this quota applies to: <provider>/model. */
  readonly provider: string;
  readonly label: string | null;
  readonly plan: string | null;
  readonly kind: ModelQuotaKind;
  readonly balance: string | null;
  readonly windows: ModelQuotaWindow[];
  readonly readAt: number | null;
  readonly asOf: number | null;
  readonly lastServedAt: number | null;
  readonly last: boolean;
  /** The source says this card could not be read: unknown, not empty. */
  readonly hasError: boolean;
  /** The source says the re-read failed and the shown reading is its older kept one. */
  readonly readError: boolean;
  /** The shown reading is an older kept one after a failed re-read (source asOf/readError). */
  readonly fromCache: boolean;
  /** Ids of the source-declared share groups this card belongs to. */
  readonly shareIds: string[];
}

/** A sharing relation the source explicitly named. Never inferred from aliases or traffic. */
export interface ModelQuotaShareGroup {
  readonly id: string;
  readonly kind: ModelQuotaShareKind;
  readonly label: string | null;
  readonly provider: string;
  readonly cards: string[];
}

export type ModelQuotaError =
  | 'INVALID_TARGET'
  | 'CREDENTIAL_MISSING'
  | 'DENIED'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE'
  | 'TOO_LARGE'
  | 'CLOSED';

export type ModelQuotaState =
  | 'unconfigured'
  | 'no_reading'
  | 'ready'
  | 'stale'
  | 'denied'
  | 'unavailable'
  | 'invalid_target'
  | 'credential_missing'
  | 'closed';

export type ModelQuotaSource = 'magpie';

export interface ModelQuotaSnapshot {
  readonly source: ModelQuotaSource;
  readonly state: ModelQuotaState;
  /** Stable code for the Client to localize; null unless the last attempt failed. */
  readonly error: ModelQuotaError | null;
  readonly origin: string | null;
  /** When the shown data was successfully received (ms epoch), null if never. */
  readonly fetchedAt: number | null;
  /** When the last attempt happened, success or not (ms epoch), null if none. */
  readonly checkedAt: number | null;
  readonly cards: ModelQuotaCard[];
  readonly shareGroups: ModelQuotaShareGroup[];
}

export interface MagpieTarget {
  readonly origin: string;
  readonly hostname: string;
  readonly loopback: boolean;
}

export type ModelQuotaFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface ModelQuotaServiceOptions {
  /** The user-confirmed Magpie gateway origin. null/undefined = not configured. */
  target?: string | null | (() => string | null | undefined);
  /** A credential reference NAME (never the value), read per operation. */
  credentialRef?: string | null | (() => string | null | undefined);
  /** Resolve a credential reference to its secret, at use time only. */
  resolveCredential?: (ref: string) => Promise<string | undefined | null> | string | undefined | null;
  /** Explicitly allow a LAN-shared gateway (non loopback). Loopback is always allowed. */
  allowRemote?: boolean;
  /** Exact origin from the saved provider after consent. Never supplied by a Remote caller. */
  savedHttpsOrigin?: string;
  fetch?: ModelQuotaFetch;
  now?: () => number;
  timeoutMs?: number;
  maxBytes?: number;
}

const MAX_TARGET_LENGTH = 2048;
const MAX_NAME_LENGTH = 120;
const MAX_DISPLAY_LENGTH = 300;
const MAX_BALANCE_LENGTH = 200;
const MAX_UNIT_LENGTH = 32;
const MAX_LANE_LENGTH = 80;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const cleanText = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim();
  if (/[@]|\bBearer\s|https?:\/\/|\bsk-[a-z0-9_-]{6}/iu.test(text)) return null;
  if (text.length === 0) return null;
  return text.length > max ? text.slice(0, max) : text;
};

const finiteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const percentage = (value: unknown): number | null => {
  const n = finiteNumber(value);
  return n !== null && n >= 0 && n <= 100 ? n : null;
};

const epochMs = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const hasText = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;

const ipv4 = (host: string): number[] | null => {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map(Number);
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : null;
};

/** Strict: one bare http(s) origin, no path, query, fragment, userinfo or whitespace. */
export function parseMagpieTarget(raw: unknown): MagpieTarget | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TARGET_LENGTH) return null;
  if (raw !== raw.trim() || CONTROL_CHARS.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  if (url.pathname !== '/') return null;
  const hostname = url.hostname.toLowerCase();
  const loopback = hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]' || hostname === 'localhost';
  const v4 = ipv4(hostname);
  if (v4 !== null) {
    const [a, b] = v4;
    const blocked = a === 0 || a === 169 && b === 254 || a >= 224;
    if (blocked) return null;
  }
  if (hostname === '::' || hostname === '[::]' || hostname.startsWith('fe80:') || hostname.startsWith('[fe80:') || hostname.startsWith('[ff')) return null;
  return { origin: url.origin, hostname, loopback };
}

export function isLoopbackMagpieOrigin(origin: string): boolean {
  const parsed = parseMagpieTarget(origin);
  return parsed !== null && parsed.loopback;
}

/** Whether a non-loopback target looks like a LAN-shared gateway (private address or .local/.lan). */
function isLanMagpieHost(hostname: string): boolean {
  const v4 = ipv4(hostname);
  if (v4 !== null) {
    const [a, b] = v4;
    return a === 10
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127);
  }
  if (hostname.startsWith('[fc') || hostname.startsWith('[fd')) return true;
  return hostname.endsWith('.local') || hostname.endsWith('.lan') || hostname.endsWith('.internal');
}

function normalizeWindow(raw: unknown, id: string): ModelQuotaWindow | null {
  if (!isObject(raw)) return null;
  const name = cleanText(raw.name, MAX_NAME_LENGTH);
  if (name === null) return null;
  const unlimited = raw.unlimited === true;
  const displayOnly = raw.text === true;
  const windowBalance = finiteNumber(raw.balance);
  const notReadSince = epochMs(raw.notReadSince);
  let used = percentage(raw.used);
  let remaining = percentage(raw.remaining);
  if (remaining === null && used !== null) remaining = 100 - used;
  if (used === null && remaining !== null) used = 100 - remaining;
  if (displayOnly || windowBalance !== null || notReadSince !== null) { used = null; remaining = null; }
  const aside = raw.aside === true;
  let status: ModelQuotaWindowStatus;
  if (unlimited) status = 'unlimited';
  else if (displayOnly || windowBalance !== null) status = 'display';
  else if (notReadSince !== null) status = 'unknown';
  else if (remaining !== null) status = remaining <= 0 ? 'exhausted' : 'available';
  else status = 'unknown';
  const filterable = !displayOnly && windowBalance === null && !aside;
  return {
    id,
    name,
    used,
    remaining,
    resetsAt: epochMs(raw.resetsAt),
    unlimited,
    display: cleanText(raw.display, MAX_DISPLAY_LENGTH),
    displayOnly,
    amount: finiteNumber(raw.amount),
    limit: finiteNumber(raw.limit),
    unit: cleanText(raw.unit, MAX_UNIT_LENGTH),
    balance: windowBalance,
    credits: raw.credits === true,
    aside,
    group: raw.group === true,
    lane: cleanText(raw.lane, MAX_LANE_LENGTH),
    pool: cleanText(raw.pool, MAX_NAME_LENGTH),
    notReadSince,
    status,
    filterable,
  };
}

interface NormalizedCard {
  card: ModelQuotaCard;
  creditsPool: string | null;
  sharedBalance: string | null;
}

function normalizeCard(raw: unknown, id: string): NormalizedCard | null {
  if (!isObject(raw)) return null;
  const provider = cleanText(raw.provider, MAX_NAME_LENGTH);
  if (provider === null) return null;
  const kind = raw.kind === 'plan' || raw.kind === 'balance' || raw.kind === 'subscription' ? raw.kind : null;
  if (kind === null) return null;
  const rawWindows = Array.isArray(raw.windows) ? raw.windows.slice(0, MODEL_QUOTA_MAX_WINDOWS) : [];
  const windows: ModelQuotaWindow[] = [];
  for (const item of rawWindows) {
    const window = normalizeWindow(item, id + '.w' + windows.length);
    if (window !== null) windows.push(window);
  }
  const card: ModelQuotaCard = {
    id,
    provider,
    label: cleanText(raw.name, MAX_NAME_LENGTH),
    plan: cleanText(raw.plan, MAX_NAME_LENGTH),
    kind,
    balance: cleanText(raw.balance, MAX_BALANCE_LENGTH),
    windows,
    readAt: epochMs(raw.readAt),
    asOf: epochMs(raw.asOf),
    lastServedAt: epochMs(raw.lastServedAt),
    last: raw.last === true,
    hasError: hasText(raw.error),
    readError: hasText(raw.readError),
    fromCache: epochMs(raw.asOf) !== null || hasText(raw.readError),
    shareIds: [],
  };
  return {
    card,
    // Group identifiers may be account names. Compare them only in memory and never expose them.
    creditsPool: typeof raw.creditsPool === 'string' && raw.creditsPool.trim() ? raw.creditsPool : null,
    sharedBalance: typeof raw.sharedBalance === 'string' && raw.sharedBalance.trim() ? raw.sharedBalance : null,
  };
}

/** Rebuild the official GET /v1/magpie/quotas JSON into allowlisted shapes only. */
export function normalizeQuotaReport(raw: unknown): { cards: ModelQuotaCard[]; shareGroups: ModelQuotaShareGroup[] } | null {
  if (!isObject(raw) || raw.object !== 'list' || !Array.isArray(raw.data)) return null;
  const entries = raw.data.slice(0, MODEL_QUOTA_MAX_CARDS);
  const normalized: NormalizedCard[] = [];
  for (const entry of entries) {
    const card = normalizeCard(entry, 'q' + normalized.length);
    if (card !== null) normalized.push(card);
  }
  const cards = normalized.map((item) => item.card);
  const shareIds = cards.map(() => new Set<string>());
  const shareGroups: ModelQuotaShareGroup[] = [];
  let nextGroup = 0;
  const addGroup = (kind: ModelQuotaShareKind, label: string | null, index: number, members: number[]): void => {
    const id = 'g' + nextGroup++;
    shareGroups.push({ id, kind, label, provider: cards[index].provider, cards: members.map((i) => cards[i].id) });
    for (const i of members) shareIds[i].add(id);
  };
  for (let i = 0; i < cards.length; i += 1) {
    const pools = new Set<string>();
    for (const window of cards[i].windows) if (window.pool !== null) pools.add(window.pool);
    for (const pool of pools) addGroup('pool', pool, i, [i]);
  }
  const byCredits = new Map<string, number[]>();
  const byBalance = new Map<string, number[]>();
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i].creditsPool !== null) {
      const list = byCredits.get(normalized[i].creditsPool as string) ?? [];
      list.push(i);
      byCredits.set(normalized[i].creditsPool as string, list);
    }
    if (normalized[i].sharedBalance !== null) {
      const list = byBalance.get(normalized[i].sharedBalance as string) ?? [];
      list.push(i);
      byBalance.set(normalized[i].sharedBalance as string, list);
    }
  }
  for (const members of byCredits.values()) if (members.length > 1) addGroup('credits', null, members[0], members);
  for (const members of byBalance.values()) if (members.length > 1) addGroup('balance', null, members[0], members);
  for (let i = 0; i < cards.length; i += 1) cards[i].shareIds.push(...shareIds[i]);
  return { cards, shareGroups };
}

const stateForError = (error: ModelQuotaError): ModelQuotaState => {
  if (error === 'INVALID_TARGET') return 'invalid_target';
  if (error === 'CREDENTIAL_MISSING') return 'credential_missing';
  if (error === 'DENIED') return 'denied';
  if (error === 'CLOSED') return 'closed';
  return 'unavailable';
};

const emptySnapshot = (state: ModelQuotaState, error: ModelQuotaError | null, origin: string | null = null): ModelQuotaSnapshot => ({
  source: MODEL_QUOTA_SOURCE,
  state,
  error,
  origin,
  fetchedAt: null,
  checkedAt: null,
  cards: [],
  shareGroups: [],
});

export class ModelQuotaService {
  private readonly options: ModelQuotaServiceOptions;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchImpl: ModelQuotaFetch;
  private readonly lifetime = new AbortController();
  private good: { cards: ModelQuotaCard[]; shareGroups: ModelQuotaShareGroup[]; fetchedAt: number; origin: string } | null = null;
  private failure: ModelQuotaError | null = null;
  private checkedAt: number | null = null;
  private closed = false;
  private inflight: Promise<ModelQuotaSnapshot> | null = null;
  private refreshing = false;

  constructor(options: ModelQuotaServiceOptions = {}) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? MODEL_QUOTA_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? MODEL_QUOTA_MAX_BYTES;
    const fetchImpl = options.fetch;
    this.fetchImpl = fetchImpl ?? ((url, init) => fetch(url, init));
  }

  /** Current in-memory snapshot. Never touches the network. */
  snapshot(): ModelQuotaSnapshot {
    const check = this.checkTarget();
    if (this.closed) return this.view('closed', this.failure, null);
    if (check.kind === 'unconfigured') return emptySnapshot('unconfigured', null);
    if (check.kind === 'invalid_target') return emptySnapshot('invalid_target', 'INVALID_TARGET');
    const origin = check.target.origin;
    if (this.good !== null) {
      return {
        source: MODEL_QUOTA_SOURCE,
        state: this.failure !== null ? 'stale' : this.good.cards.length > 0 ? 'ready' : 'no_reading',
        error: this.failure,
        origin,
        fetchedAt: this.good.fetchedAt,
        checkedAt: this.checkedAt,
        cards: this.good.cards,
        shareGroups: this.good.shareGroups,
      };
    }
    if (this.failure !== null) return this.view(stateForError(this.failure), this.failure, origin);
    return emptySnapshot('no_reading', null, origin);
  }

  /** On-demand read of what Magpie last saw: GET /v1/magpie/quotas?kept=1. */
  read(): Promise<ModelQuotaSnapshot> {
    return this.start('read');
  }

  /** User-initiated refresh: GET /v1/magpie/quotas (asks vendors; up to about 12s). */
  refresh(): Promise<ModelQuotaSnapshot> {
    return this.start('refresh');
  }

  /** Forget readings and errors; the next call starts as after construction. */
  clear(): void {
    this.good = null;
    this.failure = null;
    this.checkedAt = null;
  }

  /** Stop an in-flight request; this instance stays closed. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
  }

  private view(state: ModelQuotaState, error: ModelQuotaError | null, origin: string | null): ModelQuotaSnapshot {
    return {
      source: MODEL_QUOTA_SOURCE,
      state,
      error,
      origin,
      fetchedAt: this.good?.fetchedAt ?? null,
      checkedAt: this.checkedAt,
      cards: this.good?.cards ?? [],
      shareGroups: this.good?.shareGroups ?? [],
    };
  }

  private optionValue<T>(value: T | (() => T) | undefined): T | undefined {
    if (typeof value !== 'function') return value;
    try {
      return (value as () => T)();
    } catch {
      return undefined;
    }
  }

  private checkTarget(): { kind: 'ok'; target: MagpieTarget } | { kind: 'unconfigured' } | { kind: 'invalid_target' } {
    const rawValue = this.optionValue(this.options.target);
    const raw = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
    if (raw === undefined || raw === null || raw === '') return { kind: 'unconfigured' };
    const target = parseMagpieTarget(raw);
    if (target === null) return { kind: 'invalid_target' };
    if (!target.loopback) {
      const savedHttps = target.origin.startsWith('https://') && target.origin === this.options.savedHttpsOrigin;
      if (this.options.allowRemote !== true || !(isLanMagpieHost(target.hostname) || savedHttps)) return { kind: 'invalid_target' };
    }
    return { kind: 'ok', target };
  }

  private async credential(remote: boolean): Promise<{ ok: true; header: string | null } | { ok: false; error: ModelQuotaError }> {
    const rawValue = this.optionValue(this.options.credentialRef);
    const ref = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
    if (ref === undefined || ref === null || ref === '') {
      if (remote) return { ok: false, error: 'CREDENTIAL_MISSING' };
      return { ok: true, header: null };
    }
    if (typeof this.options.resolveCredential !== 'function') return { ok: false, error: 'CREDENTIAL_MISSING' };
    let secret: string | undefined | null;
    try {
      secret = await this.options.resolveCredential(ref);
    } catch {
      return { ok: false, error: 'CREDENTIAL_MISSING' };
    }
    if (typeof secret !== 'string' || secret.trim().length === 0) return { ok: false, error: 'CREDENTIAL_MISSING' };
    if (/[\r\n]/u.test(secret)) return { ok: false, error: 'CREDENTIAL_MISSING' };
    return { ok: true, header: 'Bearer ' + secret };
  }

  private start(mode: 'read' | 'refresh'): Promise<ModelQuotaSnapshot> {
    if (this.closed) return Promise.resolve(this.snapshot());
    if (this.inflight !== null) {
      if (mode === 'refresh' && !this.refreshing) return this.inflight.then(() => this.refresh());
      return this.inflight;
    }
    this.refreshing = mode === 'refresh';
    const run = this.attempt(mode).finally(() => {
      if (this.inflight === run) this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  private async attempt(mode: 'read' | 'refresh'): Promise<ModelQuotaSnapshot> {
    if (this.closed) return this.snapshot();
    const check = this.checkTarget();
    if (check.kind === 'unconfigured') return this.snapshot();
    if (check.kind === 'invalid_target') return this.fail('INVALID_TARGET');
    const target = check.target;
    const credential = await this.credential(!target.loopback);
    if (this.closed) return this.snapshot();
    if (!credential.ok) return this.fail(credential.error);
    const url = mode === 'read' ? target.origin + MAGPIE_QUOTAS_PATH + '?kept=1' : target.origin + MAGPIE_QUOTAS_PATH;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (credential.header !== null) headers.authorization = credential.header;
    const controller = new AbortController();
    const onClose = (): void => controller.abort();
    this.lifetime.signal.addEventListener('abort', onClose, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.timeoutMs);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(url, { method: 'GET', headers, redirect: 'error', credentials: 'omit', signal: controller.signal });
      if (this.closed) return this.snapshot();
      if (response.status === 401 || response.status === 403) return this.fail('DENIED');
      if (response.status !== 200) return this.fail('HTTP_ERROR');
      const bytes = await this.readCapped(response);
      if (bytes === null) return this.fail('TOO_LARGE');
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        return this.fail('INVALID_RESPONSE');
      }
      const normalized = normalizeQuotaReport(raw);
      if (normalized === null) return this.fail('INVALID_RESPONSE');
      const at = this.now();
      this.good = { ...normalized, fetchedAt: at, origin: target.origin };
      this.failure = null;
      this.checkedAt = at;
      return this.snapshot();
    } catch {
      if (this.closed) return this.snapshot();
      return this.fail(timedOut ? 'TIMEOUT' : 'NETWORK');
    } finally {
      clearTimeout(timer);
      this.lifetime.signal.removeEventListener('abort', onClose);
    }
  }

  private async readCapped(response: Response): Promise<Uint8Array | null> {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > this.maxBytes) return null;
    if (response.body === null) {
      const buffer = new Uint8Array(await response.arrayBuffer());
      return buffer.byteLength > this.maxBytes ? null : buffer;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > this.maxBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return out;
  }

  private fail(error: ModelQuotaError): ModelQuotaSnapshot {
    this.failure = error;
    this.checkedAt = this.now();
    const check = this.checkTarget();
    const origin = check.kind === 'ok' ? check.target.origin : null;
    if (this.good !== null) return this.snapshot();
    return { ...emptySnapshot(stateForError(error), error, origin), checkedAt: this.checkedAt };
  }
}

export function createModelQuotaService(options: ModelQuotaServiceOptions = {}): ModelQuotaService {
  return new ModelQuotaService(options);
}
