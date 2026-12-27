/**
 * ADR-020: reasoning-effort slider — pure helpers shared by client and tests.
 * 档位语义全部来自目录（适配器声明），本文件不做任何硬编码档位。
 */

/** One selectable effort exactly as the owning adapter advertised it. */
export interface EffortLevel {
  readonly id: string;
  readonly name: string;
}

export const CHAT_ROUTE_PATH = '/plugin-security/channel/route'
export const CHAT_ROUTE_API_VERSION = 1

export function chatRouteUrl(sessionId: string): string {
  return `${CHAT_ROUTE_PATH}?sessionId=${encodeURIComponent(sessionId)}`
}

export type ChatRouteStatus = 'planned' | 'resolved' | 'unavailable' | 'stale'
export type ChatRouteKind = 'inherit' | 'explicit' | 'fallback' | 'host-default'
export type ChatRouteEvidenceSource = 'request/context'

export interface ChatRouteModel {
  readonly provider: string;
  readonly model: string;
  readonly effort: string;
}

export interface ChatRouteEvidence {
  readonly requestId?: string;
  readonly turn?: number;
  readonly step?: number;
  readonly source: ChatRouteEvidenceSource;
  readonly observedAt: number;
}

export interface ChatRouteSnapshot {
  readonly version: 1;
  readonly status: ChatRouteStatus;
  readonly instance: { readonly channelId: string; readonly accountId: string };
  readonly scope?: string;
  readonly conversationId?: string;
  readonly configRevision: string;
  readonly sessionId: string;
  readonly transportId?: string;
  readonly generation?: number;
  readonly routeKind?: ChatRouteKind;
  readonly decisionAt?: number;
  readonly planned?: ChatRouteModel;
  readonly resolved?: ChatRouteModel;
  readonly evidence?: ChatRouteEvidence;
  readonly staleOf?: string;
  readonly error?: { readonly code: string; readonly message: string };
}

export function useChatReadOnlySeat(omniwc: string | undefined): boolean {
  return omniwc === "chat";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function modelRoute(value: unknown): ChatRouteModel | undefined {
  const body = record(value)
  if (!body || !nonEmptyString(body.provider) || !nonEmptyString(body.model)
    || typeof body.effort !== 'string') return undefined
  return {
    provider: body.provider,
    model: body.model,
    effort: body.effort,
  }
}

function routeEvidence(value: unknown): ChatRouteEvidence | undefined {
  const body = record(value)
  if (!body || !finiteNumber(body.observedAt)
    || body.source !== 'request/context') return undefined
  if (body.requestId !== undefined && !nonEmptyString(body.requestId)) return undefined
  if (body.turn !== undefined && !nonNegativeInteger(body.turn)) return undefined
  if (body.step !== undefined && !nonNegativeInteger(body.step)) return undefined
  return {
    ...(body.requestId === undefined ? {} : { requestId: body.requestId }),
    ...(body.turn === undefined ? {} : { turn: body.turn }),
    ...(body.step === undefined ? {} : { step: body.step }),
    source: body.source,
    observedAt: body.observedAt,
  }
}

function sameRouteLineage(left: ChatRouteSnapshot, right: ChatRouteSnapshot): boolean {
  return left.configRevision === right.configRevision
    && left.transportId === right.transportId
    && left.generation === right.generation
}

/**
 * Accept a snapshot only when the contract carries enough facts to prove that
 * it is not older than the currently rendered decision. Config revisions are
 * opaque identifiers: equality is meaningful, lexical ordering is not.
 */
export function chatRouteSnapshotCanReplace(
  previous: ChatRouteSnapshot | undefined,
  next: ChatRouteSnapshot,
): boolean {
  if (previous === undefined) return true
  if (previous.sessionId !== next.sessionId) return false

  // A failure is an explicit invalidation. It must not retain an older
  // resolved model merely because its opaque revision cannot be ordered.
  if (next.status === 'stale' || next.status === 'unavailable') return true

  if (previous.decisionAt !== undefined && next.decisionAt !== undefined) {
    if (next.decisionAt < previous.decisionAt) return false
    if (next.decisionAt === previous.decisionAt && !sameRouteLineage(previous, next)) return false
    return true
  }

  return previous.status === 'stale' || previous.status === 'unavailable'
}

function chatRouteKind(value: unknown): value is ChatRouteKind {
  return value === 'inherit' || value === 'explicit'
    || value === 'fallback' || value === 'host-default'
}

/**
 * Parse the versioned route projection. A legacy primary/runtime payload is
 * deliberately rejected: it cannot prove which model the current request used.
 */
export function parseChatRouteSnapshot(
  value: unknown,
  expectedSessionId: string,
): ChatRouteSnapshot | undefined {
  const body = record(value)
  const instance = record(body?.instance)
  if (!body || body.version !== CHAT_ROUTE_API_VERSION
    || (body.status !== 'planned' && body.status !== 'resolved'
      && body.status !== 'unavailable' && body.status !== 'stale')
    || !instance || !nonEmptyString(instance.channelId) || !nonEmptyString(instance.accountId)
    || !nonEmptyString(body.configRevision) || !nonEmptyString(body.sessionId)
    || body.sessionId !== expectedSessionId) return undefined

  if (body.scope !== undefined && !nonEmptyString(body.scope)) return undefined
  if (body.conversationId !== undefined && !nonEmptyString(body.conversationId)) return undefined
  if (body.transportId !== undefined && !nonEmptyString(body.transportId)) return undefined
  if (body.generation !== undefined && !nonNegativeInteger(body.generation)) return undefined
  if ((body.transportId === undefined) !== (body.generation === undefined)) return undefined
  const routeKind = body.routeKind
  if (routeKind !== undefined && !chatRouteKind(routeKind)) return undefined
  if (body.decisionAt !== undefined && !finiteNumber(body.decisionAt)) return undefined

  const base = {
    version: 1 as const,
    status: body.status,
    instance: { channelId: instance.channelId, accountId: instance.accountId },
    ...(body.scope === undefined ? {} : { scope: body.scope }),
    ...(body.conversationId === undefined ? {} : { conversationId: body.conversationId }),
    configRevision: body.configRevision,
    sessionId: body.sessionId,
    ...(body.transportId === undefined ? {} : { transportId: body.transportId, generation: body.generation }),
    ...(routeKind === undefined ? {} : { routeKind }),
    ...(body.decisionAt === undefined ? {} : { decisionAt: body.decisionAt }),
  } as const

  if (body.status === 'planned') {
    const planned = modelRoute(body.planned)
    if (!planned || routeKind === undefined || body.decisionAt === undefined) return undefined
    return { ...base, status: 'planned', planned }
  }

  if (body.status === 'resolved') {
    const resolved = modelRoute(body.resolved)
    const evidence = routeEvidence(body.evidence)
    if (!resolved || !evidence || routeKind === undefined || body.decisionAt === undefined) return undefined
    return { ...base, status: 'resolved', resolved, evidence }
  }

  if (body.status === 'stale') {
    if (!nonEmptyString(body.staleOf)) return undefined
    return { ...base, status: 'stale', staleOf: body.staleOf }
  }

  if (body.error !== undefined) {
    const error = record(body.error)
    if (!error || !nonEmptyString(error.code) || !nonEmptyString(error.message)) return undefined
    return { ...base, status: 'unavailable', error: { code: error.code, message: error.message } }
  }
  return { ...base, status: 'unavailable' }
}

/** 档位够不够显示滑块：至少两档才有滑的意义（官方 label 同理）。 */
export function sliderEligible(levels: readonly EffortLevel[]): boolean {
  return levels.length >= 2;
}

/** 档位 id → 在列表中的下标；-1 = 不在。 */
export function effortIndex(levels: readonly EffortLevel[], id: string | undefined): number {
  return levels.findIndex((level) => level.id === id);
}

/** 连续值吸附到最近档位（snap-on-release）。 */
export function clampIndex(value: number, count: number): number {
  return Math.max(0, Math.min(count - 1, Math.round(value)));
}

/**
 * 滑块应停留的档位：当前会话档位 > 适配器默认档 > 中间档。
 * 目录为空/未声明时返回 -1（调用方自行隐藏）。
 */
export function effectiveEffortIndex(
  levels: readonly EffortLevel[],
  currentEffort: string | undefined,
  defaultEffort: string | undefined,
): number {
  const current = effortIndex(levels, currentEffort);
  if (current >= 0) return current;
  const fallback = effortIndex(levels, defaultEffort);
  if (fallback >= 0) return fallback;
  if (levels.length === 0) return -1;
  return Math.floor((levels.length - 1) / 2);
}

export type ChibiPace = 'idle' | 'slow' | 'medium' | 'fast';

function isOffEffortId(id: string | undefined): boolean {
  const normalized = id?.trim().toLowerCase();
  return normalized === 'off' || normalized === 'none';
}

/**
 * 思考强度档位 → 大肥鱼奔跑节奏：
 * - `off` / `none` 原地静止（idle，定格站立帧 F0）；
 * - 其余激活档位按区间均匀分摊为 slow / medium / fast 三档跑速，不硬编码模型档位列表。
 */
export function chibiPaceForEffort(
  levels: readonly EffortLevel[],
  index: number,
): ChibiPace {
  if (levels.length === 0) return 'idle';
  const clamped = clampIndex(index, levels.length);
  if (isOffEffortId(levels[clamped]?.id)) return 'idle';

  const activeIndices: number[] = [];
  for (let i = 0; i < levels.length; i += 1) {
    if (!isOffEffortId(levels[i]?.id)) activeIndices.push(i);
  }
  const activeCount = activeIndices.length;
  if (activeCount <= 1) return 'medium';
  const activePos = activeIndices.indexOf(clamped);
  if (activePos < 0) return 'idle';
  const ratio = activePos / (activeCount - 1);
  if (ratio < 1 / 3) return 'slow';
  if (ratio <= 2 / 3) return 'medium';
  return 'fast';
}

/** 指针横向位置 → 连续档位值（不做吸附，吸附在释放时）。 */
export function rawFromClientX(
  bounds: { left: number; width: number },
  clientX: number,
  count: number,
): number {
  if (bounds.width <= 0 || count < 2) return 0;
  return Math.max(0, Math.min(count - 1, ((clientX - bounds.left) / bounds.width) * (count - 1)));
}

/** Cordis service name provided by `effort-slider` for sibling plugins to extend the model seat. */
export const EFFORT_SEAT_SERVICE = 'omnisurgeEffortSeat';

/** Capability overview descriptor for the Thinking Effort surface (ADR-151 D3). */
export const EFFORT_SLIDER_CAPABILITY = Object.freeze({
  id: 'effort-slider',
  order: 80,
  titleKey: 'capEffortTitle',
  entryKey: 'capEffortEntry',
  badgeKey: 'capBadgeReady',
  tone: 'ok',
});

export interface EffortSeatSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface EffortSeatControlSnapshot {
  readonly efforts: readonly EffortLevel[];
  /** A single saved value to display while the session's choices are unknown. Never selectable. */
  readonly retainedOnly?: boolean;
  readonly currentEffort?: string;
  readonly defaultEffort?: string;
  readonly controlKey?: string;
  readonly preferLocalizedLabels?: boolean;
}

export interface EffortControlProvider {
  readonly id: string;
  /** Lower values take precedence, matching Cordis slot priority; registration order breaks ties. */
  readonly priority?: number;
  readonly matches: (args: {
    readonly sessionId: string;
    readonly current: EffortSeatSelection | null;
  }) => boolean;
  readonly subscribe?: (listener: () => void) => () => void;
  /**
   * Tri-state control lookup:
   * - `EffortSeatControlSnapshot`: live tiers (at least two), or a read-only retained selection.
   * - `null`: authoritative "no effort tiers for this session/model" (hides slider without falling back to catalog).
   * - `undefined`: provider has no live override yet; falls back to catalog tiers while keeping `commit` ownership.
   */
  readonly getControl: (args: {
    readonly sessionId: string;
    readonly current: EffortSeatSelection;
  }) => EffortSeatControlSnapshot | null | undefined;
  readonly commit: (args: {
    readonly sessionId: string;
    readonly current: EffortSeatSelection;
    readonly reasoningEffort: string;
  }) => Promise<{ readonly ok: boolean; readonly error?: string }>;
}

export interface ModelSelectInterceptArgs {
  readonly sessionId: string;
  readonly current: EffortSeatSelection | null | undefined;
  readonly next: EffortSeatSelection;
  readonly hasHistory: boolean;
  readonly sessionRunning?: boolean;
  readonly surface: 'official' | 'fallback' | 'remote';
  readonly dismissMenu?: () => void;
}

export type ModelSelectInterceptOutcome =
  | { readonly handled: false }
  | {
      readonly handled: true;
      readonly ok: boolean;
      readonly cancelled?: boolean;
      readonly error?: string;
      readonly reloadDirectory?: boolean;
      readonly closeMenu?: boolean;
      readonly notified?: boolean;
    };

export interface ModelSelectInterceptor {
  readonly id: string;
  /** Lower values run first, matching Cordis slot priority; registration order breaks ties. */
  readonly priority?: number;
  readonly intercept: (args: ModelSelectInterceptArgs) => Promise<ModelSelectInterceptOutcome>;
}

/** Built-in effort slider thumb skin identifiers. */
export const DEFAULT_EFFORT_THUMB_SKIN_ID = 'chibi';
export const CLASSIC_EFFORT_THUMB_SKIN_ID = 'classic';

/** Live slider state passed to a custom effort thumb skin renderer. */
export interface EffortThumbRenderProps {
  readonly pace: ChibiPace;
  readonly dragging: boolean;
  readonly isTop: boolean;
  readonly progress: number;
  readonly effortId: string;
}

/** Pluggable effort slider character / thumb skin descriptor. */
export interface EffortThumbSkin {
  readonly id: string;
  readonly label?: string | { readonly zh?: string; readonly en?: string };
  /** Lower values appear first in the switcher; registration order breaks ties. */
  readonly priority?: number;
  /** Optional class added to `.omnieff-effort` when this skin is active (e.g. `'is-chibi'`). */
  readonly rootClassName?: string;
  /** Optional custom React element rendered inside `.omnieff-effort-knob`. */
  readonly renderThumb?: (props: EffortThumbRenderProps) => unknown;
}

export interface EffortSeatService {
  readonly registerEffortProvider: (provider: EffortControlProvider) => () => void;
  readonly registerSelectInterceptor: (interceptor: ModelSelectInterceptor) => () => void;
  readonly registerThumbSkin: (skin: EffortThumbSkin) => () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getRevision: () => number;
  readonly listThumbSkins: () => readonly EffortThumbSkin[];
  readonly getActiveThumbSkinId: () => string;
  readonly setActiveThumbSkinId: (skinId: string) => void;
}

export interface EffortSeatRegistry {
  readonly service: EffortSeatService;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getRevision: () => number;
  readonly resolveEffortProvider: (
    sessionId: string,
    current: EffortSeatSelection | null,
  ) => EffortControlProvider | null;
  readonly runSelectInterceptors: (
    args: ModelSelectInterceptArgs,
  ) => Promise<ModelSelectInterceptOutcome>;
  readonly listThumbSkins: () => readonly EffortThumbSkin[];
  readonly getActiveThumbSkinId: () => string;
  readonly setActiveThumbSkinId: (skinId: string) => void;
  readonly resolveThumbSkin: (preferredId?: string) => EffortThumbSkin | null;
  readonly clear: () => void;
}

/**
 * Create a context-scoped `omnisurgeEffortSeat` registry owned by one `apply(ctx)` instance.
 * Multiple Cordis Contexts and HMR reloads stay completely isolated with zero global state.
 */
export function createEffortSeatRegistry(initialActiveSkinId = DEFAULT_EFFORT_THUMB_SKIN_ID): EffortSeatRegistry {
  let revision = 0;
  let disposed = false;
  let nextOrder = 0;
  let activeSkinId = typeof initialActiveSkinId === 'string' && initialActiveSkinId.trim()
    ? initialActiveSkinId.trim()
    : DEFAULT_EFFORT_THUMB_SKIN_ID;
  const listeners = new Set<() => void>();
  const effortProviders = new Map<
    string,
    { readonly provider: EffortControlProvider; readonly order: number; readonly unsub?: () => void }
  >();
  const selectInterceptors = new Map<
    string,
    { readonly interceptor: ModelSelectInterceptor; readonly order: number }
  >();
  const thumbSkins = new Map<
    string,
    Array<{ readonly skin: EffortThumbSkin; readonly order: number }>
  >();

  const notify = (): void => {
    revision += 1;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber render errors.
      }
    }
  };

  const listThumbSkins = (): readonly EffortThumbSkin[] => {
    if (disposed || thumbSkins.size === 0) return [];
    const activeEntries: Array<{ readonly skin: EffortThumbSkin; readonly order: number }> = [];
    for (const stack of thumbSkins.values()) {
      const top = stack[stack.length - 1];
      if (top) activeEntries.push(top);
    }
    return activeEntries
      .sort((a, b) => (a.skin.priority ?? 0) - (b.skin.priority ?? 0) || a.order - b.order)
      .map((entry) => entry.skin);
  };

  const getActiveThumbSkinId = (): string => activeSkinId;

  const setActiveThumbSkinId = (skinId: string): void => {
    if (disposed || typeof skinId !== 'string') return;
    const trimmed = skinId.trim();
    if (!trimmed || trimmed === activeSkinId) return;
    activeSkinId = trimmed;
    notify();
  };

  const service: EffortSeatService = {
    registerEffortProvider(provider) {
      if (
        disposed ||
        !provider ||
        typeof provider.id !== 'string' ||
        !provider.id ||
        typeof provider.matches !== 'function' ||
        typeof provider.getControl !== 'function' ||
        typeof provider.commit !== 'function'
      ) {
        return () => undefined;
      }
      const existing = effortProviders.get(provider.id);
      if (existing?.unsub) {
        try {
          existing.unsub();
        } catch {
          // Ignore cleanup failure from superseded provider.
        }
      }
      let unsub: (() => void) | undefined;
      if (typeof provider.subscribe === 'function') {
        try {
          const rawUnsub = provider.subscribe(() => notify());
          if (typeof rawUnsub === 'function') {
            unsub = rawUnsub;
          }
        } catch {
          unsub = undefined;
        }
      }
      const entry = { provider, order: nextOrder++, unsub };
      effortProviders.set(provider.id, entry);
      notify();
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        if (entry.unsub) {
          try {
            entry.unsub();
          } catch {
            // Ignore cleanup failure on provider dispose.
          }
        }
        if (effortProviders.get(provider.id) === entry) {
          effortProviders.delete(provider.id);
          notify();
        }
      };
    },

    registerSelectInterceptor(interceptor) {
      if (
        disposed ||
        !interceptor ||
        typeof interceptor.id !== 'string' ||
        !interceptor.id ||
        typeof interceptor.intercept !== 'function'
      ) {
        return () => undefined;
      }
      const entry = { interceptor, order: nextOrder++ };
      selectInterceptors.set(interceptor.id, entry);
      notify();
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        if (selectInterceptors.get(interceptor.id) === entry) {
          selectInterceptors.delete(interceptor.id);
          notify();
        }
      };
    },

    registerThumbSkin(skin) {
      if (disposed || !skin || typeof skin.id !== 'string' || !skin.id.trim()) {
        return () => undefined;
      }
      const normalizedId = skin.id.trim();
      const normalizedSkin: EffortThumbSkin = normalizedId === skin.id ? skin : { ...skin, id: normalizedId };
      const entry = { skin: normalizedSkin, order: nextOrder++ };
      const stack = thumbSkins.get(normalizedId);
      if (stack) {
        stack.push(entry);
      } else {
        thumbSkins.set(normalizedId, [entry]);
      }
      notify();
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        const currentStack = thumbSkins.get(normalizedId);
        if (!currentStack) return;
        const idx = currentStack.indexOf(entry);
        if (idx < 0) return;
        currentStack.splice(idx, 1);
        if (currentStack.length === 0) {
          thumbSkins.delete(normalizedId);
        }
        notify();
      };
    },

    listThumbSkins,
    getActiveThumbSkinId,
    setActiveThumbSkinId,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getRevision: () => revision,
  };

  return {
    service,
    subscribe: service.subscribe,
    getRevision: service.getRevision,
    resolveEffortProvider(sessionId, current) {
      if (disposed || effortProviders.size === 0) return null;
      const ordered = [...effortProviders.values()].sort(
        (a, b) => (a.provider.priority ?? 0) - (b.provider.priority ?? 0) || a.order - b.order,
      );
      for (const entry of ordered) {
        try {
          if (entry.provider.matches({ sessionId, current })) {
            return entry.provider;
          }
        } catch {
          // Isolate faulty provider matcher so other providers and native models continue working.
        }
      }
      return null;
    },
    async runSelectInterceptors(args) {
      if (disposed || selectInterceptors.size === 0) {
        return { handled: false };
      }
      const ordered = [...selectInterceptors.values()].sort(
        (a, b) => (a.interceptor.priority ?? 0) - (b.interceptor.priority ?? 0) || a.order - b.order,
      );
      for (const entry of ordered) {
        try {
          const outcome = await entry.interceptor.intercept(args);
          if (outcome && outcome.handled === true) {
            return outcome;
          }
        } catch (err) {
          console.warn('[effort-slider] select interceptor failed; continuing', err);
        }
      }
      return { handled: false };
    },
    listThumbSkins,
    getActiveThumbSkinId,
    setActiveThumbSkinId,
    resolveThumbSkin(preferredId) {
      if (disposed || thumbSkins.size === 0) return null;
      const targetId = typeof preferredId === 'string' && preferredId.trim()
        ? preferredId.trim()
        : activeSkinId;
      const stack = thumbSkins.get(targetId);
      const matched = stack && stack.length > 0 ? stack[stack.length - 1] : undefined;
      if (matched) return matched.skin;
      return listThumbSkins()[0] ?? null;
    },
    clear() {
      disposed = true;
      for (const entry of effortProviders.values()) {
        if (entry.unsub) {
          try {
            entry.unsub();
          } catch {
            // Ignore cleanup failure during registry disposal.
          }
        }
      }
      effortProviders.clear();
      selectInterceptors.clear();
      thumbSkins.clear();
      notify();
      listeners.clear();
    },
  };
}
