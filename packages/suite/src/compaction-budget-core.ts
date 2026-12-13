/** Budget-only checks around one unwrapped official summarize call (ADR-100, ADR-128).
 * No generation, routing defaults, session writes, or hook installation lives here.
 * TokenMeter is heuristic; these checks do not assert provider-exact token counts.
 */
export type CompactionReasoningEffort = 'inherit' | 'low' | 'off'
export interface BudgetPolicy {
  checkpointTokens: number
  safetyTokens: number
  timeoutMs: number
  idleTimeoutMs?: number
  adaptiveBudget?: boolean
  fallbackProvider?: string
  fallbackModel?: string
  compactionReasoningEffort?: CompactionReasoningEffort
}
export interface BudgetBlock { readonly type: string; readonly text?: string }
export interface BudgetMessage { readonly role: string; readonly content: readonly BudgetBlock[] }
export interface BudgetSummaryInput {
  readonly messages: readonly BudgetMessage[]
  readonly tools?: readonly unknown[]
}
export interface BudgetSummaryResult {
  readonly summary: readonly BudgetBlock[]
  readonly provider: string
  readonly model: string
  readonly maxTokens?: number
  readonly rawOutput?: readonly BudgetBlock[]
  readonly usage?: unknown
  readonly llmStreamCall?: true
}
export interface BudgetPhysicalOverflow {
  readonly window: number
  readonly overheadTokens: number
  readonly maxTokens: number
  readonly calibrationRatio?: number
}
interface Target { readonly provider: string; readonly model: string }
interface SummaryFields {
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
}
export interface BudgetTokenMeterMeasurement {
  readonly baseline?: { readonly kind?: string; readonly tokens?: number }
  readonly surfaceTokens?: number
  readonly surfaceDeltaTokens?: number
}
export interface BudgetTokenMeter {
  estimateMessage(message: BudgetMessage): number
  estimateTools?(tools: readonly unknown[]): number
  estimateText?(text: string): number
  measure?(session: unknown, header?: unknown): BudgetTokenMeterMeasurement
}
export interface BudgetModelInfo {
  readonly context?: { readonly contextWindow: number }
  readonly reasoning?: { readonly efforts?: readonly (string | { readonly id?: string })[] }
}
export interface BudgetService {
  readonly config: SummaryFields & {
    readonly modelPolicies: readonly (Target & Partial<SummaryFields>)[]
  }
  readonly ctx: {
    readonly sessionProjections?: { stateOf(session: unknown, key: 'compactionAnsweredRoute'): Target | null }
    readonly tokenMeter: BudgetTokenMeter
    readonly llm: {
      resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<BudgetModelInfo>
      stream?: (options: Record<string, unknown>) => AsyncIterable<unknown>
    }
  }
}
export interface BudgetAgent {
  readonly options: { readonly provider?: string; readonly model?: string }
  readonly session: {
    requestHeader(): { readonly config: Target & { readonly reasoningEffort?: string }; readonly tools?: readonly unknown[] } | undefined
  }
}
export type BudgetOriginalSummary<Result extends BudgetSummaryResult = BudgetSummaryResult> =
  (input: BudgetSummaryInput, agent: BudgetAgent, signal?: AbortSignal) => Promise<Result>

export const OFFICIAL_INSTRUCTION_RESERVE = 768 // Integration must validate the pinned instruction.
export const CHECKPOINT_FRAMING_RESERVE = 94 // Integration must validate the pinned official frame.
export const MINIMUM_BODY_TOKENS = 32 // Preferred body floor only, never a feasibility or acceptance limit.
export const SOURCE_TARGET_RATIO = 0.5 // Compatibility export: input-message heuristic for advice, not a source/hard limit.
export const DEFAULT_IDLE_TIMEOUT_MS = 60000
export const DEFAULT_L3_CALIBRATION_RATIO = 1.2
export const MAX_OBSERVED_CALIBRATION_RATIO = 1.35

function fail(code: string): never {
  // Machine-only diagnostics: no history, tools, or generated text.
  throw Object.assign(new Error(code), { code })
}
function integer(value: unknown, minimum: number, code: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) fail(code)
  return value
}
function add(left: number, right: number): number {
  return integer(left + right, 0, 'COMPACTION_BUDGET_ESTIMATE_INVALID')
}
function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value))
}
function pair(provider: unknown, model: unknown): Target | undefined {
  if (provider === undefined && model === undefined) return undefined
  if (provider === '' && model === '') return undefined
  if (typeof provider !== 'string' || typeof model !== 'string'
    || provider.trim().length === 0 || model.trim().length === 0) fail('COMPACTION_BUDGET_ROUTE_INVALID')
  return { provider, model }
}
function availableTarget(provider: unknown, model: unknown): Target | undefined {
  return typeof provider === 'string' && provider.trim().length > 0
    && typeof model === 'string' && model.trim().length > 0
    ? { provider: provider.trim(), model: model.trim() } : undefined
}
function textMessage(role: string, text: string): BudgetMessage {
  return { role, content: [{ type: 'text', text }] }
}
function envelope(service: BudgetService, agent: BudgetAgent, usesAnsweredRoute: boolean): Target & { maxTokens: number } {
  const latest = agent.session.requestHeader()?.config
  // Policy selection ignores incomplete committed/options pairs, as the
  // official conversationTarget does. An explicit summary may still be valid.
  const committed = latest === undefined ? undefined : availableTarget(latest.provider, latest.model)
  const options = availableTarget(agent.options.provider, agent.options.model)
  // The newer engine prefers the route that produced the last assistant message.
  // Read the registered session projection without reaching into the engine's private handle.
  const answered = usesAnsweredRoute ? service.ctx.sessionProjections?.stateOf(agent.session, 'compactionAnsweredRoute') : null
  if (answered === undefined) fail('COMPACTION_BUDGET_ROUTE_INVALID')
  const conversation = availableTarget(answered?.provider, answered?.model) ?? committed ?? options
  const config = service.config
  if (typeof config.summarizationProvider !== 'string' || typeof config.summarizationModel !== 'string'
    || !Array.isArray(config.modelPolicies)) fail('COMPACTION_BUDGET_CONFIG_INVALID')
  integer(config.maxTokens, 1, 'COMPACTION_BUDGET_CAP_INVALID')
  const override = conversation === undefined ? undefined : config.modelPolicies.find(row =>
    row.provider === conversation.provider && row.model === conversation.model)
  // Only the three already-resolved official summary fields are projected.
  const summary = pair(override?.summarizationProvider ?? config.summarizationProvider,
    override?.summarizationModel ?? config.summarizationModel)
  // Official summarizeWithLlm uses the present latest envelope (even when
  // unusable) before options. Do not silently reroute that invalid request.
  const target = summary ?? (usesAnsweredRoute ? conversation : latest === undefined ? options : committed)
  if (target === undefined) fail('COMPACTION_BUDGET_ROUTE_INVALID')
  return { ...target, maxTokens: integer(override?.maxTokens ?? config.maxTokens, 1, 'COMPACTION_BUDGET_CAP_INVALID') }
}

/** Adaptive checkpoint and safety tokens scaled to the target context window (ADR-128, ADR-131 D3). */
export function computeEffectiveBudget(
  contextWindow: number,
  policy: Pick<BudgetPolicy, 'checkpointTokens' | 'safetyTokens' | 'adaptiveBudget'>,
): { readonly checkpointTokens: number; readonly safetyTokens: number } {
  if (policy.adaptiveBudget === false) {
    return Object.freeze({ checkpointTokens: policy.checkpointTokens, safetyTokens: policy.safetyTokens })
  }
  return Object.freeze({
    checkpointTokens: clamp(Math.floor(contextWindow * 0.025), 2048, 6144),
    safetyTokens: clamp(Math.floor(contextWindow * 0.008), 512, 2048),
  })
}

/** Derive real/heuristic token ratio from tokenMeter.measure usage baseline when available (ADR-131 D3). */
export function computeObservedCalibrationRatio(
  tokenMeter: Pick<BudgetTokenMeter, 'measure'> | undefined,
  session: unknown,
  header: { readonly tools?: readonly unknown[] } | undefined,
): number | null {
  if (typeof tokenMeter?.measure !== 'function' || session === undefined || session === null) return null
  let measurement: BudgetTokenMeterMeasurement | undefined
  try {
    measurement = tokenMeter.measure(session, header)
  } catch {
    return null
  }
  const baseline = measurement?.baseline
  if (baseline?.kind !== 'usage' || typeof baseline.tokens !== 'number'
    || !Number.isFinite(baseline.tokens) || baseline.tokens <= 0) {
    return null
  }
  if (typeof measurement?.surfaceTokens !== 'number' || !Number.isFinite(measurement.surfaceTokens)
    || typeof measurement?.surfaceDeltaTokens !== 'number' || !Number.isFinite(measurement.surfaceDeltaTokens)) {
    return null
  }
  let headerToolsEst = 0
  if (Array.isArray(header?.tools) && header.tools.length > 0) {
    try {
      headerToolsEst = Math.ceil(JSON.stringify(header.tools).length / 4) + 4
    } catch {
      return null
    }
  }
  const anchorEst = headerToolsEst + measurement.surfaceTokens - measurement.surfaceDeltaTokens
  if (!Number.isFinite(anchorEst) || anchorEst <= 0) return null
  return clamp(baseline.tokens / anchorEst, 1.0, MAX_OBSERVED_CALIBRATION_RATIO)
}

/** Resolve safe compaction reasoningEffort for the selected model without emitting unsupported efforts. */
export function resolveCompactionReasoningEffort(
  policyEffort: CompactionReasoningEffort,
  selected: Target,
  selectedInfo: BudgetModelInfo | undefined,
  latestConfig: (Target & { readonly reasoningEffort?: string }) | undefined,
): string | undefined {
  const rawEfforts = selectedInfo?.reasoning?.efforts
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0) return undefined
  const supported = new Set<string>()
  for (const entry of rawEfforts) {
    if (typeof entry === 'string' && entry.length > 0) supported.add(entry)
    else if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id.length > 0) {
      supported.add(entry.id)
    }
  }
  supported.delete('none')
  if (supported.size === 0) return undefined

  if (policyEffort === 'inherit') {
    const committed = latestConfig === undefined ? undefined : availableTarget(latestConfig.provider, latestConfig.model)
    if (committed === undefined || selected.provider !== committed.provider || selected.model !== committed.model) {
      return undefined
    }
    const effort = typeof latestConfig?.reasoningEffort === 'string' ? latestConfig.reasoningEffort.trim() : ''
    if (effort.length === 0 || effort === 'none') return undefined
    return supported.has(effort) ? effort : undefined
  }
  if (policyEffort === 'low') {
    if (supported.has('low')) return 'low'
    if (supported.has('minimal')) return 'minimal'
    return undefined
  }
  if (policyEffort === 'off') {
    return supported.has('off') ? 'off' : undefined
  }
  return undefined
}

/** Estimate tools payload using tokenMeter (or char/4+4 heuristic) with 1.15x safety factor. */
export function estimateToolsTokens(
  tokenMeter: BudgetTokenMeter,
  tools: BudgetSummaryInput['tools'],
): number {
  if (tools === undefined || tools.length === 0) return 0
  const json = JSON.stringify(tools)
  let base: number
  if (typeof tokenMeter.estimateTools === 'function') {
    base = integer(tokenMeter.estimateTools(tools), 0, 'COMPACTION_BUDGET_ESTIMATE_INVALID')
  } else if (typeof tokenMeter.estimateText === 'function') {
    base = add(integer(tokenMeter.estimateText(json), 0, 'COMPACTION_BUDGET_ESTIMATE_INVALID'), 4)
  } else {
    const metered = integer(tokenMeter.estimateMessage(textMessage('system', json)), 0, 'COMPACTION_BUDGET_ESTIMATE_INVALID')
    base = Math.max(metered, Math.ceil(json.length / 4) + 4)
  }
  return Math.ceil((base * 115) / 100)
}

function buildBudgetInstruction(sourceTokens: number, checkpointTokens: number): BudgetMessage {
  // Target stays bounded by source size while respecting the user's hard checkpoint ceiling.
  const preferred = Math.min(checkpointTokens, Math.max(
    CHECKPOINT_FRAMING_RESERVE + MINIMUM_BODY_TOKENS, Math.floor(sourceTokens * SOURCE_TARGET_RATIO)))
  const bodyHardLimit = checkpointTokens - CHECKPOINT_FRAMING_RESERVE
  const preferredBody = preferred - CHECKPOINT_FRAMING_RESERVE
  return textMessage('user', [
    'Additional checkpoint budget constraint for the following official summarization request:',
    'Aim for a summary body within ' + preferredBody + ' estimated tokens (preferred, not a hard limit); '
      + 'the preferred complete checkpoint target is ' + preferred + '.',
    'The hard summary body limit is ' + bodyHardLimit + ' estimated tokens; the hard complete checkpoint limit is '
      + checkpointTokens + ', including ' + CHECKPOINT_FRAMING_RESERVE + ' tokens reserved for framing.',
    'Keep the required official structure. Use concise text only; do not emit images or tool calls.',
    'Preserve goals, authorization and prohibitions, corrections, unfinished work, exact identifiers and paths, and active resources.',
    'Consolidate any earlier checkpoint rather than copying it unchanged. Summarize the history selected by the official request.',
  ].join('\n'))
}

function buildCondensationInstruction(draftBodyTokens: number, checkpointTokens: number): BudgetMessage {
  const bodyHardLimit = checkpointTokens - CHECKPOINT_FRAMING_RESERVE
  return textMessage('user', [
    'Condense the draft summary above so it fits strictly within the checkpoint budget.',
    'Current draft summary body is about ' + draftBodyTokens + ' estimated tokens.',
    'The hard summary body limit is ' + bodyHardLimit + ' estimated tokens; the hard complete checkpoint limit is '
      + checkpointTokens + ', including ' + CHECKPOINT_FRAMING_RESERVE + ' tokens reserved for framing.',
    'Output only the condensed summary text with no meta-commentary; do not emit images or tool calls.',
    'Preserve goals, prohibitions, unresolved tasks, exact identifiers/paths, and key decisions while cutting redundancy.',
  ].join('\n'))
}

function buildCallInput(input: BudgetSummaryInput, instruction: BudgetMessage, stripTools: boolean): BudgetSummaryInput {
  const withInstruction = { ...input, messages: [...input.messages, instruction] }
  if (!stripTools) return withInstruction
  const { tools: _dropped, ...rest } = withInstruction
  return rest
}

function idleTimeoutError(idleTimeoutMs: number): Error {
  const error = new DOMException(`Compaction stream idle timeout after ${idleTimeoutMs}ms`, 'TimeoutError')
  Object.defineProperty(error, 'code', {
    value: 'COMPACTION_BUDGET_IDLE_TIMEOUT',
    configurable: true,
    enumerable: true,
    writable: true,
  })
  return error
}

function streamOptionsForCall(
  options: Record<string, unknown>,
  stripToolHistory: boolean,
  signal: AbortSignal,
  reasoningEffort?: string,
): Record<string, unknown> {
  const shouldStrip = stripToolHistory || !Object.hasOwn(options, 'tools') || options.tools === undefined
  const base = shouldStrip
    ? (() => {
        // When tools are stripped (L1/L2 or absent `tools`), also omit `toolHistory` so dsh-llm's
        // `projectToolUpdates` cannot re-materialize full tool declarations on `in-history`/`addition-only` routes.
        const { toolHistory: _droppedHistory, tools: _droppedTools, ...rest } = options
        return rest
      })()
    : options
  const nextOptions: Record<string, unknown> = { ...base, signal }
  if (reasoningEffort !== undefined && options.reasoningEffort === undefined) {
    nextOptions.reasoningEffort = reasoningEffort
  }
  return nextOptions
}

function createIdleGuardedStream(
  origStream: (options: Record<string, unknown>) => AsyncIterable<unknown>,
  realLlm: object,
  idleTimeoutMs: number,
  deadlineController: AbortController,
  stripToolHistory: boolean,
  reasoningEffort?: string,
) {
  return async function* guardedStream(options: Record<string, unknown> = {}): AsyncIterable<unknown> {
    const combinedSignal = deadlineController.signal
    const innerSignal = options.signal as AbortSignal | undefined
    const streamController = new AbortController()
    const onCombined = () => streamController.abort(combinedSignal.reason)
    const onInner = () => streamController.abort(innerSignal?.reason)
    if (combinedSignal.aborted) streamController.abort(combinedSignal.reason)
    else combinedSignal.addEventListener('abort', onCombined, { once: true })
    if (innerSignal) {
      if (innerSignal.aborted) streamController.abort(innerSignal.reason)
      else innerSignal.addEventListener('abort', onInner, { once: true })
    }
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let rejectPendingAbort: ((err: unknown) => void) | undefined
    const clearIdle = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
    }
    const armIdle = () => {
      clearIdle()
      if (idleTimeoutMs <= 0) return
      idleTimer = setTimeout(() => {
        const err = idleTimeoutError(idleTimeoutMs)
        streamController.abort(err)
        deadlineController.abort(err)
        rejectPendingAbort?.(err)
      }, idleTimeoutMs)
    }
    const onStreamAbort = () => rejectPendingAbort?.(streamController.signal.reason)
    streamController.signal.addEventListener('abort', onStreamAbort, { once: true })
    const streamOptions = streamOptionsForCall(options, stripToolHistory, streamController.signal, reasoningEffort)
    const iterable = Reflect.apply(origStream, realLlm, [streamOptions]) as AsyncIterable<unknown>
    const iterator = iterable[Symbol.asyncIterator]()
    try {
      // Wait for first chunk under total timeoutMs; arm idleTimeoutMs only after streaming begins (ADR-131 D3 A1).
      while (true) {
        streamController.signal.throwIfAborted()
        const abortPromise = new Promise<never>((_, reject) => { rejectPendingAbort = reject })
        const nextPromise = iterator.next()
        nextPromise.catch(() => {}) // Avoid unhandled rejection if idle/deadline wins the race first.
        const nextResult = await Promise.race([nextPromise, abortPromise])
        rejectPendingAbort = undefined
        if (nextResult.done) break
        armIdle()
        yield nextResult.value
      }
    } finally {
      clearIdle()
      rejectPendingAbort = undefined
      streamController.signal.removeEventListener('abort', onStreamAbort)
      combinedSignal.removeEventListener('abort', onCombined)
      if (innerSignal) innerSignal.removeEventListener('abort', onInner)
      // Do not await return(): an adapter stuck ignoring signal would block cleanup indefinitely.
      try { void Promise.resolve(iterator.return?.()).catch(() => {}) } catch { /* ignore */ }
    }
  }
}

function createOverlayProxy<T extends object>(base: T, overrides: Record<PropertyKey, unknown>): T {
  // Use a fresh extensible prototype wrapper so frozen base objects cannot violate JS Proxy invariants.
  return new Proxy(Object.create(base) as T, {
    get(_target, prop) {
      if (Object.hasOwn(overrides, prop)) return overrides[prop]
      const value = Reflect.get(base, prop, base)
      // SDK registration handles are callable disposers with their own then().
      // Binding one creates a new function and loses the handle awaited by the engine.
      return typeof value === 'function' && typeof Reflect.get(value, 'then') !== 'function' ? value.bind(base) : value
    },
    has(_target, prop) {
      return Object.hasOwn(overrides, prop) || Reflect.has(base, prop)
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (Object.hasOwn(overrides, prop)) {
        return { value: overrides[prop], writable: false, enumerable: true, configurable: true }
      }
      const desc = Reflect.getOwnPropertyDescriptor(base, prop)
      return desc === undefined ? undefined : { ...desc, configurable: true }
    },
    ownKeys() {
      return [...new Set([...Reflect.ownKeys(base), ...Reflect.ownKeys(overrides)])]
    },
  })
}

function createOperationReceiver(
  service: BudgetService,
  overrideConfig: (BudgetService['config'] & Record<string, unknown>) | undefined,
  idleTimeoutMs: number,
  deadlineController: AbortController,
  stripToolHistory: boolean,
  reasoningEffort?: string,
): BudgetService {
  const realCtx = service.ctx
  const realLlm = realCtx?.llm
  const wrapStream = (idleTimeoutMs > 0 || stripToolHistory || reasoningEffort !== undefined)
    && realLlm !== undefined
    && typeof realLlm.stream === 'function'
  if (overrideConfig === undefined && !wrapStream) return service

  const wrappedLlm = wrapStream
    ? createOverlayProxy(realLlm, {
        stream: createIdleGuardedStream(realLlm.stream!, realLlm, idleTimeoutMs, deadlineController, stripToolHistory, reasoningEffort),
      })
    : realLlm

  const wrappedCtx = wrapStream
    ? createOverlayProxy(realCtx, { llm: wrappedLlm })
    : realCtx

  const overrides: Record<PropertyKey, unknown> = {}
  if (overrideConfig !== undefined) overrides.config = overrideConfig
  if (wrapStream) overrides.ctx = wrappedCtx
  return createOverlayProxy(service, overrides)
}

const CONDENSE_MIN_REMAINING_MS = 15_000

function extractOutputTokens(usage: unknown, fallbackBodyTokens: number): number {
  if (usage !== null && typeof usage === 'object') {
    const record = usage as Record<string, unknown>
    for (const key of ['output', 'outputTokens', 'completionTokens'] as const) {
      const value = record[key]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
    }
  }
  return fallbackBodyTokens
}

interface RoutePlan {
  readonly provider: string
  readonly model: string
  readonly maxTokens: number
  readonly checkpointTokens: number
  readonly safetyTokens: number
  readonly window: number
  readonly info: BudgetModelInfo
  readonly stripTools: boolean
  readonly callInput: BudgetSummaryInput
  readonly overrideConfig: (BudgetService['config'] & Record<string, unknown>) | undefined
}

function validateBudgetResult(
  result: BudgetSummaryResult,
  selected: Pick<RoutePlan, 'provider' | 'model' | 'maxTokens'>,
  estimate: (message: BudgetMessage) => number,
): { readonly body: number; readonly total: number } {
  if (result.provider !== selected.provider || result.model !== selected.model || result.maxTokens !== selected.maxTokens)
    fail('COMPACTION_BUDGET_ENVELOPE_MISMATCH')
  if (!Array.isArray(result.summary) || result.summary.length === 0
    || result.summary.some(block => block.type !== 'text' || typeof block.text !== 'string')
    || !result.summary.some(block => block.text!.trim().length > 0)) fail('COMPACTION_BUDGET_SUMMARY_INVALID')
  if (!Array.isArray(result.rawOutput) || result.rawOutput.length === 0
    || result.rawOutput.some(block => block.type !== 'text' && block.type !== 'reasoning')
    || !result.rawOutput.some(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0))
    fail('COMPACTION_BUDGET_RAW_OUTPUT_INVALID')
  const body = estimate({ role: 'user', content: result.summary })
  return { body, total: add(body, CHECKPOINT_FRAMING_RESERVE) }
}

export async function runBudgetSummary<Result extends BudgetSummaryResult>(
  service: BudgetService,
  original: BudgetOriginalSummary<Result>,
  input: BudgetSummaryInput,
  agent: BudgetAgent,
  policy: BudgetPolicy,
  signal?: AbortSignal,
  usesAnsweredRoute = false,
): Promise<Result> {
  signal?.throwIfAborted()
  if (policy.adaptiveBudget !== undefined && typeof policy.adaptiveBudget !== 'boolean') {
    fail('COMPACTION_BUDGET_POLICY_INVALID')
  }
  if (policy.compactionReasoningEffort !== undefined
    && policy.compactionReasoningEffort !== 'inherit'
    && policy.compactionReasoningEffort !== 'low'
    && policy.compactionReasoningEffort !== 'off') {
    fail('COMPACTION_BUDGET_POLICY_INVALID')
  }
  for (const fb of [policy.fallbackProvider, policy.fallbackModel]) {
    if (fb !== undefined && (typeof fb !== 'string' || /[\u0000-\u001f\u007f]/.test(fb))) {
      fail('COMPACTION_BUDGET_POLICY_INVALID')
    }
  }
  const idleTimeoutMs = policy.idleTimeoutMs === undefined
    ? DEFAULT_IDLE_TIMEOUT_MS
    : integer(policy.idleTimeoutMs, 0, 'COMPACTION_BUDGET_POLICY_INVALID')
  if (idleTimeoutMs > 2_147_483_647) fail('COMPACTION_BUDGET_POLICY_INVALID')

  const snapshot = Object.freeze({
    checkpointTokens: integer(policy.checkpointTokens, 1, 'COMPACTION_BUDGET_POLICY_INVALID'),
    safetyTokens: integer(policy.safetyTokens, 0, 'COMPACTION_BUDGET_POLICY_INVALID'),
    timeoutMs: integer(policy.timeoutMs, 1, 'COMPACTION_BUDGET_POLICY_INVALID'),
    idleTimeoutMs,
    adaptiveBudget: policy.adaptiveBudget ?? true,
    fallbackProvider: (policy.fallbackProvider ?? '').trim(),
    fallbackModel: (policy.fallbackModel ?? '').trim(),
    compactionReasoningEffort: policy.compactionReasoningEffort ?? 'inherit',
  })
  if (snapshot.timeoutMs > 2_147_483_647) fail('COMPACTION_BUDGET_POLICY_INVALID')

  const controller = new AbortController()
  const combinedSignal = controller.signal
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  const deadlineAt = Date.now() + snapshot.timeoutMs
  const timer = setTimeout(() => controller.abort(new DOMException('Compaction budget deadline exceeded', 'TimeoutError')),
    snapshot.timeoutMs)

  try {
    const predicted = envelope(service, agent, usesAnsweredRoute)
    const info = await service.ctx.llm.resolveModelInfo(predicted.provider, predicted.model, combinedSignal)
    combinedSignal.throwIfAborted()
    const window = integer(info.context?.contextWindow, 1, 'COMPACTION_BUDGET_WINDOW_INVALID')
    const primaryBudget = computeEffectiveBudget(window, snapshot)
    const estimate = (message: BudgetMessage) => integer(service.ctx.tokenMeter.estimateMessage(message),
      0, 'COMPACTION_BUDGET_ESTIMATE_INVALID')
    // Under the pinned meter/frame a nonempty text checkpoint needs at least
    // 8 message tokens + ceil(1 / 4) text token + 94 framing tokens. This is
    // only mechanical space, not a guarantee of the required semantic fidelity.
    if (primaryBudget.checkpointTokens < 103) fail('COMPACTION_BUDGET_TARGET_TOO_SMALL')

    let messagesTokens = 0
    let leadingSystemTokens = 0
    for (let i = 0; i < input.messages.length; i += 1) {
      const msgTokens = estimate(input.messages[i])
      messagesTokens = add(messagesTokens, msgTokens)
      if (i === 0 && input.messages[i].role === 'system') {
        leadingSystemTokens = msgTokens
      }
    }
    // Official dsh-compaction-basic compares framed summary tokens against shadowedRouteTokenCount
    // (region messages only, excluding the prepended system head). Keep messagesTokens for API
    // feasibility & L3, and align A3 dual-floor net-shrink S with the shadowed region alone.
    const dualFloorSourceTokens = messagesTokens - leadingSystemTokens
    const toolsTokens = estimateToolsTokens(service.ctx.tokenMeter, input.tools)
    const latestHeader = agent.session.requestHeader()
    const observedRatio = computeObservedCalibrationRatio(service.ctx.tokenMeter, agent.session, latestHeader)
    const feasibilityRatio = observedRatio ?? 1.0
    const calibratedMessagesTokens = feasibilityRatio > 1 ? Math.ceil(messagesTokens * feasibilityRatio) : messagesTokens

    const primaryInstruction = buildBudgetInstruction(messagesTokens, primaryBudget.checkpointTokens)
    const primaryInstructionTokens = estimate(primaryInstruction)

    let selected: RoutePlan | undefined

    // L0: primary route with estimated tools, configured/adaptive safety budget, and capped maxTokens.
    const l0MaxTokens = Math.min(predicted.maxTokens, Math.max(primaryBudget.checkpointTokens * 2, 4096))
    const l0Required = add(
      add(add(add(calibratedMessagesTokens, primaryInstructionTokens), toolsTokens), OFFICIAL_INSTRUCTION_RESERVE),
      add(primaryBudget.safetyTokens, l0MaxTokens),
    )
    if (l0Required <= window) {
      const needL0ConfigOverride = l0MaxTokens !== predicted.maxTokens
      selected = {
        provider: predicted.provider,
        model: predicted.model,
        maxTokens: l0MaxTokens,
        checkpointTokens: primaryBudget.checkpointTokens,
        safetyTokens: primaryBudget.safetyTokens,
        window,
        info,
        stripTools: false,
        callInput: buildCallInput(input, primaryInstruction, false),
        overrideConfig: needL0ConfigOverride
          ? {
              ...service.config,
              summarizationProvider: predicted.provider,
              summarizationModel: predicted.model,
              maxTokens: l0MaxTokens,
              modelPolicies: [],
            }
          : undefined,
      }
    }

    // L1: configured complete fallback provider+model when primary overflows L0.
    if (selected === undefined) {
      const fallback = availableTarget(snapshot.fallbackProvider, snapshot.fallbackModel)
      if (fallback !== undefined && (fallback.provider !== predicted.provider || fallback.model !== predicted.model)) {
        try {
          const fbInfo = await service.ctx.llm.resolveModelInfo(fallback.provider, fallback.model, combinedSignal)
          combinedSignal.throwIfAborted()
          const fbWindow = integer(fbInfo.context?.contextWindow, 1, 'COMPACTION_BUDGET_WINDOW_INVALID')
          const fbBudget = computeEffectiveBudget(fbWindow, snapshot)
          if (fbBudget.checkpointTokens >= 103) {
            const fbInstruction = buildBudgetInstruction(messagesTokens, fbBudget.checkpointTokens)
            const fbInstructionTokens = estimate(fbInstruction)
            const fbMaxTokens = Math.min(predicted.maxTokens, Math.max(fbBudget.checkpointTokens * 2, 4096))
            const l1Required = add(
              add(add(calibratedMessagesTokens, fbInstructionTokens), OFFICIAL_INSTRUCTION_RESERVE),
              add(fbBudget.safetyTokens, fbMaxTokens),
            )
            if (l1Required <= fbWindow) {
              selected = {
                provider: fallback.provider,
                model: fallback.model,
                maxTokens: fbMaxTokens,
                checkpointTokens: fbBudget.checkpointTokens,
                safetyTokens: fbBudget.safetyTokens,
                window: fbWindow,
                info: fbInfo,
                stripTools: true,
                callInput: buildCallInput(input, fbInstruction, true),
                overrideConfig: {
                  ...service.config,
                  summarizationProvider: fallback.provider,
                  summarizationModel: fallback.model,
                  maxTokens: fbMaxTokens,
                  modelPolicies: [],
                },
              }
            }
          }
        } catch (error) {
          combinedSignal.throwIfAborted()
          if (error instanceof Error && (error as { code?: unknown }).code === 'COMPACTION_BUDGET_ESTIMATE_INVALID') {
            throw error
          }
          // Unresolvable fallback model should fall through to L2/L3 rather than masking same-route recovery.
        }
      }
    }

    // L2: same-route tightening (strip tools, tighten safety <= 256, cap maxTokens).
    const l2Safety = Math.min(primaryBudget.safetyTokens, 256)
    const l2MaxTokens = Math.min(predicted.maxTokens, Math.max(primaryBudget.checkpointTokens * 2, 4096))
    if (selected === undefined) {
      const l2Required = add(
        add(add(calibratedMessagesTokens, primaryInstructionTokens), OFFICIAL_INSTRUCTION_RESERVE),
        add(l2Safety, l2MaxTokens),
      )
      if (l2Required <= window) {
        const needConfigOverride = l2MaxTokens !== predicted.maxTokens
        selected = {
          provider: predicted.provider,
          model: predicted.model,
          maxTokens: l2MaxTokens,
          checkpointTokens: primaryBudget.checkpointTokens,
          safetyTokens: l2Safety,
          window,
          info,
          stripTools: true,
          callInput: buildCallInput(input, primaryInstruction, true),
          overrideConfig: needConfigOverride
            ? {
                ...service.config,
                summarizationProvider: predicted.provider,
                summarizationModel: predicted.model,
                maxTokens: l2MaxTokens,
                modelPolicies: [],
              }
            : undefined,
        }
      }
    }

    // L3: physical window overflow — signal wrapper to perform balanced prefix split.
    if (selected === undefined) {
      const overheadTokens = add(add(primaryInstructionTokens, OFFICIAL_INSTRUCTION_RESERVE), add(l2Safety, l2MaxTokens))
      throw Object.assign(new Error('COMPACTION_BUDGET_INPUT_TOO_LARGE'), {
        code: 'COMPACTION_BUDGET_INPUT_TOO_LARGE',
        physicalOverflow: Object.freeze<BudgetPhysicalOverflow>({
          window,
          overheadTokens,
          maxTokens: l2MaxTokens,
          calibrationRatio: observedRatio ?? DEFAULT_L3_CALIBRATION_RATIO,
        }),
      })
    }

    combinedSignal.throwIfAborted()
    const resolvedReasoningEffort = resolveCompactionReasoningEffort(
      snapshot.compactionReasoningEffort,
      selected,
      selected.info,
      latestHeader?.config,
    )
    const callReceiver = createOperationReceiver(
      service,
      selected.overrideConfig,
      snapshot.idleTimeoutMs,
      controller,
      selected.stripTools,
      resolvedReasoningEffort,
    )
    const primaryStartedAt = Date.now()
    const result = await Reflect.apply(original, callReceiver, [selected.callInput, agent, combinedSignal]) as Result
    const primaryElapsedMs = Math.max(1, Date.now() - primaryStartedAt)
    // Await first, then reject abandoned candidates; no Promise.race orphan.
    combinedSignal.throwIfAborted()
    let chosenResult = result
    let chosen = validateBudgetResult(result, selected, estimate)
    let condensedOnce = false

    const dualFloorNetCeiling = snapshot.adaptiveBudget
      ? Math.floor(dualFloorSourceTokens * 0.50)
      : Math.floor(dualFloorSourceTokens * 0.35)
    const dualFloorHardCeiling = snapshot.adaptiveBudget
      ? Math.min(
          Math.min(Math.floor(selected.window * 0.06), 16384),
          Math.max(selected.checkpointTokens, selected.maxTokens - CHECKPOINT_FRAMING_RESERVE),
        )
      : Math.min(Math.floor(selected.checkpointTokens * 1.5), Math.floor(selected.window * 0.05))

    const acceptDualFloorIfEligible = (): Result | undefined => {
      const withinDualFloor = chosen.total > selected.checkpointTokens
        && chosen.total < dualFloorSourceTokens
        && chosen.total <= dualFloorNetCeiling
        && chosen.total <= dualFloorHardCeiling
      if (!withinDualFloor) return undefined
      try {
        ;(service.ctx as { logger?: { warn?: (code: string, facts?: Record<string, unknown>) => void } }).logger?.warn?.(
          'COMPACTION_BUDGET_DUAL_FLOOR_ACCEPTED',
          {
            checkpointTokens: selected.checkpointTokens,
            bodyPlusFrameTokens: chosen.total,
            sourceTokens: dualFloorSourceTokens,
            contextWindow: selected.window,
            condensedOnce,
          },
        )
      } catch { /* best-effort diagnostic */ }
      return chosenResult
    }

    if (chosen.total > selected.checkpointTokens) {
      const primaryDualFloor = acceptDualFloorIfEligible()
      if (primaryDualFloor !== undefined) return primaryDualFloor

      // At most one short-context draft condensation call when the primary summary exceeds dual-floor
      // and sufficient deadline budget remains based on primary measured decode rate (ADR-131 D3).
      const outTokens = extractOutputTokens(result.usage, chosen.body)
      const rate = outTokens / primaryElapsedMs
      const estimatedCondenseMs = rate > 0 ? Math.ceil(selected.checkpointTokens / rate) : CONDENSE_MIN_REMAINING_MS
      const requiredRemainingMs = Math.max(CONDENSE_MIN_REMAINING_MS, estimatedCondenseMs)
      if (!combinedSignal.aborted && (deadlineAt - Date.now()) >= requiredRemainingMs) {
        const draftText = result.summary.map(block => block.text ?? '').join('\n\n')
        const draftMessage = textMessage('user', draftText)
        const condenseInstruction = buildCondensationInstruction(chosen.body, selected.checkpointTokens)
        const draftTokens = estimate(draftMessage)
        const condenseInstructionTokens = estimate(condenseInstruction)
        const condenseSafety = Math.min(selected.safetyTokens, 256)
        const condenseRequired = add(
          add(draftTokens, condenseInstructionTokens),
          add(OFFICIAL_INSTRUCTION_RESERVE, add(condenseSafety, selected.maxTokens)),
        )
        if (condenseRequired <= selected.window) {
          condensedOnce = true
          const condenseReceiver = createOperationReceiver(
            service,
            selected.overrideConfig,
            snapshot.idleTimeoutMs,
            controller,
            true,
            resolvedReasoningEffort,
          )
          const condenseInput: BudgetSummaryInput = { messages: [draftMessage, condenseInstruction] }
          try {
            const condensedResult = await Reflect.apply(original, condenseReceiver, [condenseInput, agent, combinedSignal]) as Result
            combinedSignal.throwIfAborted()
            const condensed = validateBudgetResult(condensedResult, selected, estimate)
            if (condensed.body < chosen.body) {
              chosenResult = condensedResult
              chosen = condensed
            }
          } catch (error) {
            combinedSignal.throwIfAborted()
            const errorCode = error instanceof Error ? (error as { code?: unknown }).code : undefined
            if (errorCode === 'COMPACTION_BUDGET_ENVELOPE_MISMATCH' || errorCode === 'COMPACTION_BUDGET_ESTIMATE_INVALID') {
              throw error
            }
            // Non-fatal condensation error falls back to evaluating primary draft under dual-floor / fail-closed gate.
          }
        }
      }

      const condensedDualFloor = acceptDualFloorIfEligible()
      if (condensedDualFloor !== undefined) return condensedDualFloor
    }

    const body = chosen.body
    if (add(body, CHECKPOINT_FRAMING_RESERVE) > selected.checkpointTokens) fail('COMPACTION_BUDGET_SUMMARY_TOO_LARGE')
    return chosenResult // Preserve official result identity, usage, output, call provenance.
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

;(runBudgetSummary as { computeObservedCalibrationRatio?: typeof computeObservedCalibrationRatio }).computeObservedCalibrationRatio =
  computeObservedCalibrationRatio
