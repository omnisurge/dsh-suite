/** 模型发现来源比对（ADR-163 E1）：复用官方发现入口，只补来源标签与差异，不写配置。
 *
 * 发现只调用官方 `llm.discoverModels('llm-pi-ai', ...)`：不读凭据、不传 apiKey、不省略 provider。
 * 官方 adapter 自己决定用目录知识作答还是按已保存的 baseURL 查询端点，也自己解析托管凭据。
 * 来源按官方调用的实际结果判定，不只看 `declared`（`declared` 是适配器的自述，且不代表它一定有目录模型）：
 * - 只带 `provider` 的官方 discoverModels 就成功：适配器用自有目录知识作答（llm-pi-ai 的
 *   `catalogModels(provider).size > 0` 短路，不询问端点）→ `catalog`，basis `catalog-answer`；
 * - 只带 provider 被拒，再带已保存的 baseURL/api 后官方 discoverModels 成功：端点实查 →
 *   `gateway`，basis `endpoint-answer`；
 * - 其余（无已保存端点、目录无条目、目录未给出 declared、官方报错、服务不可用）→ `unknown`，
 *   并带对应 basis。
 *
 * 差异只按 id 精确匹配（不猜别名）。本模块从不说要写回：值不同的字段标 conflict（保留现值），
 * 现值没有而发现值有的标 gap（仅候选），现值有而发现未披露的标 saved-only（保留）。
 * 报告只带六个字段的文本（name/contextWindow/maxTokens/input），绝不带地址、请求头、凭据引用等配置原文。
 */

/** 该提供商的一次发现答案的来源分类。 */
export type ModelDiscoverySource = 'catalog' | 'gateway' | 'unknown';

/** 来源分类的依据（Host 只传码，文案由 Client 本地化）。 */
export type ModelDiscoveryBasis =
  | 'catalog-answer'
  | 'endpoint-answer'
  | 'no-endpoint'
  | 'directory-unknown'
  | 'no-directory-entry'
  | 'discovery-error'
  | 'unavailable';

/** 可比对的模型字段。`input` 同时承载已保存的 input 与发现返回的 inputModalities。 */
export type ModelDiscoveryFieldKey = 'name' | 'contextWindow' | 'maxTokens' | 'input';

/** 一个字段的比对结论。 */
export type ModelDiscoveryFieldState = 'same' | 'gap' | 'conflict' | 'saved-only';

/** 一次用户主动的按需比对请求；不接受任何凭据或地址字段。 */
export interface ModelDiscoveryRequest {
  /** `llm-pi-ai` 设置里的提供商 id。 */
  provider: string;
}

/** 一个字段的并排比对。`saved`/`found` 都只在非空时给出文本形式。 */
export interface ModelDiscoveryField {
  key: ModelDiscoveryFieldKey;
  /** 当前已保存配置的文本值；null 表示现值未设置。 */
  saved: string | null;
  /** 本次官方发现答案的文本值；null 表示本次发现未披露。 */
  found: string | null;
  state: ModelDiscoveryFieldState;
  /** true 当该字段写在 user 层（显式手工值）。 */
  manual: boolean;
}

/** 一个模型 id 的并排比对行。 */
export interface ModelDiscoveryRow {
  id: string;
  /** 非聊天模型的用途；不改变原始字段差异。 */
  specialty?: string;
  /** 在已保存的生效模型清单里。 */
  saved: boolean;
  /** 在本次官方发现答案里。 */
  found: boolean;
  fields: ModelDiscoveryField[];
}

/** 一次按需来源比对的完整结果。 */
export interface ModelDiscoveryReport {
  /** null 成功；否则是稳定码（INVALID_REQUEST / UNAVAILABLE / 官方发现错误码）。 */
  code: string | null;
  provider: string;
  /** 来源分类（有依据才贴标签）。 */
  source: ModelDiscoverySource;
  basis: ModelDiscoveryBasis;
  /** `llm-pi-ai` 设置描述符的 revision（只读记录）。 */
  revision: number;
  rows: ModelDiscoveryRow[];
}

/** 宿主 Context 的最小只读入口（`this.ctx` 可直接传）。 */
export interface ModelDiscoveryContext {
  get(name: string): unknown;
}

/** `llm.listConfigurableProviders()` 一项里本模块用到的证据字段。 */
export interface ModelDiscoveryDirectoryEntry {
  /** false = 适配器自带目录路由；true = 配置声明路由；缺省 = 适配器不区分。 */
  declared?: boolean;
}

/** `modelSourceProviders` 的返回项：只给 id 和显示名。 */
export interface ModelSourceProvider {
  id: string;
  name: string;
}

/** 已保存模型的文本视图（与 ModelDiscoveryField 的文本编码一致）。 */
export interface ModelDiscoverySavedModel {
  id: string;
  name?: string | null;
  contextWindow?: string | null;
  maxTokens?: string | null;
  input?: string | null;
  manual?: Partial<Record<ModelDiscoveryFieldKey, boolean>>;
}

/** 官方发现答案的文本视图（与 ModelDiscoveryField 的文本编码一致）。 */
export interface ModelDiscoveryFoundModel {
  id: string;
  name?: string | null;
  contextWindow?: string | null;
  maxTokens?: string | null;
  input?: string | null;
}

/** 本模块唯一读写的设置命名空间（只读 describe）。 */
export const MODEL_DISCOVERY_SETTINGS_NS = 'llm-pi-ai';

const SETTINGS_NS = MODEL_DISCOVERY_SETTINGS_NS;
const FIELD_KEYS: readonly ModelDiscoveryFieldKey[] = ['name', 'contextWindow', 'maxTokens', 'input'];
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;
const MAX_PROVIDER_LENGTH = 200;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const numberText = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : null;

/** 输入类型按集合比较：顺序无关，重复项无关。 */
function modalitiesText(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    items.push(item);
  }
  return JSON.stringify([...new Set(items)].sort());
}

/** 没有成功答案时，unknown 的来源依据：看目录条目有没有给出可用的 declared 事实。 */
function fallbackBasis(
  entry: ModelDiscoveryDirectoryEntry | null | undefined,
  hasEndpoint: boolean,
): ModelDiscoveryBasis {
  if (entry === null || entry === undefined) return 'no-directory-entry';
  if (entry.declared === undefined) return 'directory-unknown';
  if (!hasEndpoint) return 'no-endpoint';
  return 'unavailable';
}

function fieldsOf(
  saved: ModelDiscoverySavedModel | undefined,
  found: ModelDiscoveryFoundModel | undefined,
): ModelDiscoveryField[] {
  const fields: ModelDiscoveryField[] = [];
  for (const key of FIELD_KEYS) {
    const savedText = saved === undefined ? null : saved[key] ?? null;
    const foundText = found === undefined ? null : found[key] ?? null;
    if (savedText === null && foundText === null) continue;
    let state: ModelDiscoveryFieldState;
    if (savedText !== null && foundText !== null) state = savedText === foundText ? 'same' : 'conflict';
    else if (savedText === null) state = 'gap';
    else state = 'saved-only';
    fields.push({ key, saved: savedText, found: foundText, state, manual: saved?.manual?.[key] === true });
  }
  return fields;
}

/**
 * 差异比对纯函数：按 id 精确匹配，found 在前（发现顺序），saved-only 追加在后。不猜别名。
 * @param saved - 已保存模型的文本视图。
 * @param found - 官方发现答案的文本视图。
 * @returns 每个 id 一行，fields 只列有值的字段与它的 state。
 */
export function diffDiscoveryModels(
  saved: readonly ModelDiscoverySavedModel[],
  found: readonly ModelDiscoveryFoundModel[],
): ModelDiscoveryRow[] {
  const savedById = new Map<string, ModelDiscoverySavedModel>();
  for (const item of saved) if (!savedById.has(item.id)) savedById.set(item.id, item);
  const rendered = new Set<string>();
  const rows: ModelDiscoveryRow[] = [];
  for (const item of found) {
    if (rendered.has(item.id)) continue;
    rendered.add(item.id);
    const existing = savedById.get(item.id);
    rows.push({ id: item.id, saved: existing !== undefined, found: true, fields: fieldsOf(existing, item) });
  }
  for (const item of saved) {
    if (rendered.has(item.id)) continue;
    rendered.add(item.id);
    rows.push({ id: item.id, saved: true, found: false, fields: fieldsOf(item, undefined) });
  }
  return rows;
}

interface SettingsServiceLike {
  describe(options?: { redactSecrets?: boolean }): unknown;
}

interface LlmServiceLike {
  listConfigurableProviders?: () => unknown;
  discoverModels?: (settingsNs: string, request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
}

function isSettingsService(value: unknown): value is SettingsServiceLike {
  return isRecord(value) && typeof value.describe === 'function';
}

function isLlmService(value: unknown): value is LlmServiceLike {
  return isRecord(value)
    && (typeof value.discoverModels === 'function' || typeof value.listConfigurableProviders === 'function');
}

interface DescriptorFacts {
  revision: number;
  value: Record<string, unknown>;
  user: Record<string, unknown>;
}

function readDescriptor(settings: SettingsServiceLike): DescriptorFacts | null {
  let rows: unknown;
  try {
    rows = settings.describe({ redactSecrets: true });
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const hits = rows.filter((row): row is Record<string, unknown> => isRecord(row) && row.ns === SETTINGS_NS);
  if (hits.length !== 1) return null;
  const row = hits[0]!;
  if (typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 0) return null;
  if (!isRecord(row.value)) return null;
  return { revision: row.revision, value: row.value, user: isRecord(row.user) ? row.user : {} };
}

function providerProfile(container: Record<string, unknown>, provider: string): Record<string, unknown> | null {
  if (!isRecord(container.providers)) return null;
  const profile = container.providers[provider];
  return isRecord(profile) ? profile : null;
}

function findDirectoryEntry(rows: readonly unknown[], provider: string): Record<string, unknown> | null {
  for (const row of rows) {
    if (!isRecord(row) || row.provider !== provider || row.settingsNs !== SETTINGS_NS) continue;
    if (!Array.isArray(row.settingsPath) || row.settingsPath.length !== 2) continue;
    if (row.settingsPath[0] === 'providers' && row.settingsPath[1] === provider) return row;
  }
  return null;
}

function toSavedModels(
  value: Record<string, unknown>,
  user: Record<string, unknown>,
  provider: string,
): ModelDiscoverySavedModel[] {
  const valueProfile = providerProfile(value, provider);
  const userProfile = providerProfile(user, provider);
  const valueModels = valueProfile !== null && Array.isArray(valueProfile.models) ? valueProfile.models : [];
  const userModels = userProfile !== null && Array.isArray(userProfile.models) ? userProfile.models : [];
  const manualById = new Map<string, Record<string, unknown>>();
  for (const item of userModels) {
    if (isRecord(item) && typeof item.id === 'string' && item.id.length > 0) manualById.set(item.id, item);
  }
  const out: ModelDiscoverySavedModel[] = [];
  for (const item of valueModels) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) continue;
    const manual = manualById.get(item.id);
    const owns = (key: ModelDiscoveryFieldKey): boolean => manual !== undefined && Object.hasOwn(manual, key);
    out.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name.length > 0 ? item.name : null,
      contextWindow: numberText(item.contextWindow),
      maxTokens: numberText(item.maxTokens),
      input: modalitiesText(item.input),
      manual: {
        name: owns('name'),
        contextWindow: owns('contextWindow'),
        maxTokens: owns('maxTokens'),
        input: owns('input'),
      },
    });
  }
  return out;
}

function toFoundModels(answer: unknown): ModelDiscoveryFoundModel[] {
  if (!Array.isArray(answer)) return [];
  const seen = new Set<string>();
  const out: ModelDiscoveryFoundModel[] = [];
  for (const item of answer) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name.length > 0 ? item.name : null,
      contextWindow: numberText(item.contextWindow),
      maxTokens: numberText(item.maxTokens),
      input: modalitiesText(item.inputModalities),
    });
  }
  return out;
}

function errorCodeOf(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const code = error.code;
  if (typeof code !== 'string' || !['DISCOVERY_FAILED','ABORTED','UNAVAILABLE','INVALID_REQUEST'].includes(code)) return null;
  return code;
}

/**
 * 宿主按需调用的只读来源比对：读一次 `llm-pi-ai` 设置描述符，先做只带 provider 的官方发现，
 * 得不到目录知识作答且已保存端点时，再做带端点的官方发现；最后给出逐字段差异。
 * 不写 settings、不创建文件、不缓存；同一请求重复调用就再发现一次。
 * @param ctx - 宿主 Context（只读服务定位，`this.ctx` 可直接传）。
 * @param request - `{provider}`；不接受的字段一概不读取。
 * @param signal - 调用方取消；传给官方 discoverModels，取消时返回 ABORTED。
 * @returns 带来源分类、依据和逐字段差异的报告；失败时 code 非 null、rows 为空。
 */
export async function modelDiscoveryReport(
  ctx: ModelDiscoveryContext,
  request: ModelDiscoveryRequest,
  signal?: AbortSignal,
): Promise<ModelDiscoveryReport> {
  const provider = isRecord(request) && typeof request.provider === 'string' ? request.provider : '';
  const invalid = provider.length === 0 || provider.length > MAX_PROVIDER_LENGTH
    || provider !== provider.trim() || CONTROL_CHARS.test(provider);
  if (invalid) {
    return { code: 'INVALID_REQUEST', provider, source: 'unknown', basis: 'unavailable', revision: 0, rows: [] };
  }
  const unavailable = (revision = 0): ModelDiscoveryReport =>
    ({ code: 'UNAVAILABLE', provider, source: 'unknown', basis: 'unavailable', revision, rows: [] });
  let settingsRaw: unknown;
  let llmRaw: unknown;
  try {
    settingsRaw = ctx.get('settings');
    llmRaw = ctx.get('llm');
  } catch {
    return unavailable();
  }
  if (!isSettingsService(settingsRaw)) return unavailable();
  const settings = settingsRaw;
  const facts = readDescriptor(settings);
  if (facts === null) return unavailable();
  const profile = providerProfile(facts.value, provider);
  const baseURL = profile !== null && typeof profile.baseURL === 'string' && profile.baseURL.length > 0 ? profile.baseURL : null;
  const api = profile !== null && typeof profile.api === 'string' && profile.api.length > 0 ? profile.api : null;
  const hasEndpoint = baseURL !== null;
  const llm: LlmServiceLike | null = isLlmService(llmRaw) ? llmRaw : null;
  let directoryRows: unknown[] | null = null;
  if (llm !== null && typeof llm.listConfigurableProviders === 'function') {
    try {
      const listed = llm.listConfigurableProviders();
      if (Array.isArray(listed)) directoryRows = listed;
    } catch {
      directoryRows = null;
    }
  }
  let basis: ModelDiscoveryBasis = 'unavailable';
  if (directoryRows !== null) {
    const entry = findDirectoryEntry(directoryRows, provider);
    const declared = entry === null ? undefined : (typeof entry.declared === 'boolean' ? entry.declared : undefined);
    basis = fallbackBasis(entry === null ? null : { declared }, hasEndpoint);
  }
  if (llm === null || typeof llm.discoverModels !== 'function') return unavailable(facts.revision);
  const finish = (code: string | null, rows: ModelDiscoveryRow[], resolved: ModelDiscoverySource, why: ModelDiscoveryBasis): ModelDiscoveryReport =>
    ({ code, provider, source: resolved, basis: why, revision: facts.revision, rows });
  const failed = (error: unknown): ModelDiscoveryReport => {
    const code = signal?.aborted === true ? 'ABORTED' : (errorCodeOf(error) ?? 'DISCOVERY_FAILED');
    return finish(code, [], 'unknown', basis === 'unavailable' ? 'discovery-error' : basis);
  };
  // 第一步只带 provider：官方契约说适配器已知的模型可以自有用知识作答、不询问端点。
  let answer: unknown;
  try {
    answer = await llm.discoverModels(SETTINGS_NS, { provider }, signal);
  } catch (error) {
    if (signal?.aborted === true || !hasEndpoint) return failed(error);
    try {
      answer = await llm.discoverModels(SETTINGS_NS, { provider, baseURL, api }, signal);
    } catch (retryError) {
      return failed(retryError);
    }
    if (!Array.isArray(answer)) return finish('DISCOVERY_FAILED', [], 'unknown', 'discovery-error');
    return finish(null, diffDiscoveryModels(toSavedModels(facts.value, facts.user, provider), toFoundModels(answer)), 'gateway', 'endpoint-answer');
  }
  if (!Array.isArray(answer)) return finish('DISCOVERY_FAILED', [], 'unknown', 'discovery-error');
  return finish(null, diffDiscoveryModels(toSavedModels(facts.value, facts.user, provider), toFoundModels(answer)), 'catalog', 'catalog-answer');
}

/**
 * 安全列出可发现提供商：只读 `llm.listConfigurableProviders()` 中 `llm-pi-ai` 命名空间、
 * 以 `['providers', <id>]` 寻址的条目（官方目录 + 配置声明的自定义路由），只回 id 与显示名。
 * 不调用发现、不读凭据、不回传地址或其他配置。
 * @param ctx - 宿主 Context。
 * @returns 目录顺序的 `{id, name}` 列表；读不到目录时为空数组。
 */
export function modelSourceProviders(ctx: ModelDiscoveryContext): ModelSourceProvider[] {
  let llmRaw: unknown;
  try {
    llmRaw = ctx.get('llm');
  } catch {
    return [];
  }
  if (!isRecord(llmRaw) || typeof llmRaw.listConfigurableProviders !== 'function') return [];
  let listed: unknown;
  try {
    listed = llmRaw.listConfigurableProviders();
  } catch {
    return [];
  }
  if (!Array.isArray(listed)) return [];
  const seen = new Set<string>();
  const out: ModelSourceProvider[] = [];
  for (const row of listed) {
    if (!isRecord(row) || row.settingsNs !== SETTINGS_NS) continue;
    if (typeof row.provider !== 'string' || row.provider.length === 0 || seen.has(row.provider)) continue;
    if (!Array.isArray(row.settingsPath) || row.settingsPath.length !== 2) continue;
    if (row.settingsPath[0] !== 'providers' || row.settingsPath[1] !== row.provider) continue;
    const displayName = typeof row.displayName === 'string' ? row.displayName : '';
    seen.add(row.provider);
    out.push({ id: row.provider, name: displayName.length > 0 ? displayName : row.provider });
  }
  return out;
}
