/**
 * 持续质量模式（ADR-169）的 Client 面：思考强度滑杆右端的 ∞ 入口。
 * 视觉来自用户选定的 GPT 设计稿（od-continuous-seat-gpt）：关 = 灰色 ∞ 字形（无圈无底），
 * 开 = 42 缕蓝紫丝线沿 ∞ 路径流动（持续流动、高光错速）。
 */
import * as React from 'react'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import { createRemoteCaller } from '../../shared/client-remote.js'

export interface ContinuousQualitySnapshot {
  readonly phase: 'unknown' | 'loading' | 'ready' | 'error'
  readonly available: boolean
  readonly enabled: boolean
  readonly busy: boolean
  /** Host 给的可读码（如 CONTINUOUS_QUALITY_NO_SESSION），用于把不可用原因说清楚。 */
  readonly code: string | null
}

const UNKNOWN: ContinuousQualitySnapshot = { phase: 'unknown', available: false, enabled: false, busy: false, code: null }

export interface ContinuousQualityFace {
  snapshot(sessionId: SessionId): ContinuousQualitySnapshot
  subscribe(listener: () => void): () => void
  watch(sessionId: SessionId): () => void
  refresh(sessionId: SessionId): void
  /** 命名空间晚到时让已经挂载的按钮重取真值（不是每个按钮各自轮询）。 */
  refreshAll(): void
  /** Remote 服务被撤下：已挂按钮立即不可用，不再等一次点击才变成不可用。 */
  detach(): void
  toggle(sessionId: SessionId): void
}

type RemoteCall = (method: string, ...args: unknown[]) => Promise<unknown>

const DETACHED: ContinuousQualitySnapshot = { phase: 'ready', available: false, enabled: false, busy: false, code: 'CONTINUOUS_QUALITY_REMOTE_DETACHED' }

const failureCode = (error: unknown): string => {
  const text = String((error as { message?: unknown } | undefined)?.message ?? error)
  for (const code of ['SUITE_NAMESPACE_MISSING', 'SUITE_CARRIER_FAILED', 'SUITE_RESULT_INVALID', 'SUITE_READ_TIMEOUT', 'SUITE_HOST_REFUSED']) {
    if (text.startsWith(code)) return code
  }
  return 'CONTINUOUS_QUALITY_READ_FAILED'
}

export function createContinuousQualityFace(wire: { namespace: unknown }): ContinuousQualityFace {
  const states = new Map<string, ContinuousQualitySnapshot>()
  const listeners = new Set<() => void>()
  /** 同一会话的读与写串行：挂在写后面重挂重读，不会用旧快照盖掉新写入。 */
  const chains = new Map<string, Promise<unknown>>()
  let reading = new Set<string>()
  /** Remote 生命周期代次：detach 时递增，旧命名空间的所有在途回包都作废。 */
  let epoch = 0
  const call = createRemoteCaller(wire as never, { timeoutMs: 15000 }) as unknown as RemoteCall
  const attached = () => wire.namespace !== null && wire.namespace !== undefined
  const set = (id: string, next: ContinuousQualitySnapshot) => {
    states.set(id, next)
    for (const listener of listeners) listener()
  }
  const asStatus = (value: unknown): ContinuousQualitySnapshot => {
    const v = value as { available?: unknown; enabled?: unknown; code?: unknown } | null | undefined
    return { phase: 'ready', available: v?.available === true, enabled: v?.enabled === true, busy: false, code: typeof v?.code === 'string' ? v.code : null }
  }
  const enqueue = (id: string, atEpoch: number, operation: () => Promise<unknown>): Promise<unknown> => {
    const previous = chains.get(id) ?? Promise.resolve()
    // 代次检查前移到实际执行边界：detach 前排队、detach 后才轮到的旧 operation 在这里就丢弃，
    // 不会用旧参数打新服务；已经发出去的回包仍由每个 then/catch 里的 epoch 检查隔离。
    const run = () => (atEpoch === epoch ? operation() : Promise.resolve())
    const next = previous.then(run, run)
    const tracked: Promise<unknown> = next.finally(() => { if (chains.get(id) === tracked) chains.delete(id) })
    chains.set(id, tracked)
    return tracked
  }
  const readOnce = (id: string, atEpoch: number): Promise<unknown> => {
    const cur = states.get(id)
    if (cur === undefined || cur.phase === 'unknown' || cur.phase === 'error') set(id, { ...(cur ?? UNKNOWN), phase: 'loading' })
    return call('continuousQualityStatus', id)
      .then((value) => {
        if (atEpoch !== epoch) return
        if (!attached()) { set(id, DETACHED); return }
        const now = states.get(id)
        // 读可能在写后面排队；写没结束前不要把 busy 清掉。
        set(id, { ...asStatus(value), busy: now?.busy === true })
      })
      .catch((error) => {
        if (atEpoch !== epoch) return
        if (!attached()) { set(id, DETACHED); return }
        set(id, { ...(states.get(id) ?? UNKNOWN), phase: 'error', available: false, enabled: false, busy: false, code: failureCode(error) })
      })
  }
  const refresh = (sessionId: SessionId) => {
    const id = String(sessionId)
    if (reading.has(id)) return
    const atEpoch = epoch
    reading.add(id)
    void enqueue(id, atEpoch, () => readOnce(id, atEpoch)).finally(() => { if (atEpoch === epoch) reading.delete(id) })
  }
  const toggle = (sessionId: SessionId) => {
    const id = String(sessionId)
    const cur = states.get(id) ?? UNKNOWN
    if (cur.busy || cur.phase !== 'ready' || !cur.available) return
    const atEpoch = epoch
    set(id, { ...cur, busy: true })
    void enqueue(id, atEpoch, () => call('setContinuousQuality', id, !cur.enabled)
      .then((value) => {
        if (atEpoch !== epoch) return
        if (!attached()) { set(id, DETACHED); return }
        set(id, asStatus(value))
      })
      .catch((error) => {
        if (atEpoch !== epoch) return
        const now = states.get(id) ?? cur
        set(id, { ...now, busy: false })
        if (!attached()) { set(id, DETACHED); return }
        // 写失败后回读真值；refresh 会排在这条写之后。
        refresh(id)
      }))
  }
  return {
    snapshot: (sessionId) => states.get(String(sessionId)) ?? UNKNOWN,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    watch: (id) => {
      const remote = wire.namespace as { followContinuousQuality(id: string, signal: AbortSignal): AsyncIterable<ContinuousQualitySnapshot> & { dispose?(): void } }
      const ctrl = new AbortController()
      const generation = epoch
      let stream: ReturnType<typeof remote.followContinuousQuality> | undefined
      const current = () => !ctrl.signal.aborted && epoch === generation && states.get(id)?.enabled && !states.get(id)?.busy
      void (async () => {
        try {
          stream = remote.followContinuousQuality(id, ctrl.signal)
          for await (const frame of stream) {
            if (!current()) return
            if (typeof frame?.enabled !== 'boolean' || typeof frame.available !== 'boolean') throw new Error('SUITE_RESULT_INVALID')
            if (!frame.enabled || !frame.available) { set(id, asStatus(frame)); return }
          }
          if (current()) throw new Error('SUITE_CARRIER_FAILED')
        } catch (error) {
          if (current()) set(id, { ...UNKNOWN, phase: 'error', code: failureCode(error) })
        } finally { stream?.dispose?.() }
      })()
      return () => ctrl.abort()
    },
    refresh,
    refreshAll: () => { for (const id of states.keys()) refresh(id as SessionId) },
    detach: () => { epoch += 1; reading = new Set(); chains.clear(); for (const id of states.keys()) set(id, DETACHED) },
    toggle,
  }
}

const TAU = 2 * Math.PI

function strand(index: number): string {
  const phase = index * 2.39996, radius = index < 0 ? 0 : Math.sqrt((index + 1) / 42)
  const points: string[] = []
  for (let i = 0; i < 160; i++) {
    const t = TAU * i / 160, s = Math.sin(t), c = Math.cos(t)
    const x = 46 * s * (1 - .13 * c * c), y = -21 * Math.sin(2 * t)
    const dx = 46 * c * (.87 + .39 * s * s), dy = -42 * Math.cos(2 * t)
    const spread = 1.9 + 4.35 * s * s
    const wave = Math.cos(phase + 2 * t + .58 * Math.sin(4 * t + phase)) + .18 * Math.sin(7 * t - phase)
    const offset = radius * spread * wave / Math.hypot(dx, dy)
    points.push((x - dy * offset).toFixed(2) + ',' + (y + dx * offset).toFixed(2))
  }
  return 'M' + points.join('L') + 'Z'
}

const center = strand(-1)
const fibers = Array.from({ length: 42 }, (_, i) => strand(i))

function InfinityMark(): React.ReactElement {
  const key = React.useId().replace(/:/g, '')
  const ink = 'url(#' + key + '-ink)', blur = 'url(#' + key + '-blur)'
  return (
    <svg aria-hidden="true" viewBox="-56 -37.333 112 74.666" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <defs>
        <linearGradient id={key + '-ink'}><stop stopColor="var(--omnieff-cq-left)" /><stop offset=".48" stopColor="var(--omnieff-cq-mid)" /><stop offset="1" stopColor="var(--omnieff-cq-right)" /></linearGradient>
        <filter id={key + '-blur'} x="-60%" y="-100%" width="220%" height="300%" colorInterpolationFilters="sRGB"><feGaussianBlur stdDeviation="5" /></filter>
      </defs>
      <path className="omnieff-cq-quiet" d={center} stroke="currentColor" strokeWidth="6.6" />
      <g className="omnieff-cq-alive" stroke={ink}>
        <path d={center} strokeWidth="11" opacity="var(--omnieff-cq-bloom)" filter={blur} />
        <path d={center} strokeWidth="5.6" opacity=".52" />
        <g opacity="var(--omnieff-cq-thread)">{fibers.map((d, i) => <path key={i} d={d} strokeWidth={i % 5 === 0 ? .51 : .30} opacity={.88 - i * .013} />)}</g>
        {fibers.map((d, i) => <path key={i} className="omnieff-cq-running" style={{ '--time': (2.1 + (i % 9) * .105) + 's', '--delay': (-i * .381) + 's' } as React.CSSProperties} d={d} pathLength="100" stroke={i % 4 === 1 ? '#ffdcff' : i % 4 === 2 ? '#aaaaff' : ink} strokeWidth={i % 5 === 0 ? .86 : .51} opacity=".85" strokeDasharray="12 18 4 17 18 31" />)}
        <g stroke="var(--omnieff-cq-shine)">
          {[0, 2, 6, 9, 15, 21, 30, 38].map((k, i) => <path key={k} d={fibers[k]} pathLength="100" className="omnieff-cq-running" style={{ '--delay': (-.022 * i) + 's' } as React.CSSProperties} strokeWidth={i === 0 ? 1.28 : .69} strokeDasharray={i === 0 ? '7 40 4 49' : '4 43 1 52'} opacity={1 - i * .075} />)}
          <path d={center} pathLength="100" strokeWidth="1.3" strokeDasharray=".25 20 .35 31 .2 30 .33 17.87" className="omnieff-cq-running" style={{ '--time': '1.85s' } as React.CSSProperties} />
        </g>
      </g>
    </svg>
  )
}

export function ContinuousQualityButton({ sessionId, face, t, sliderBusy = false }: { readonly sessionId: SessionId; readonly face: ContinuousQualityFace; readonly sliderBusy?: boolean; readonly t: (key: string) => string }) {
  const snapshot = React.useSyncExternalStore(face.subscribe, () => face.snapshot(sessionId))
  React.useEffect(() => { face.refresh(sessionId) }, [face, sessionId])
  const active = snapshot.enabled === true
  React.useEffect(() => {
    if (active && !snapshot.busy) return face.watch(sessionId)
  }, [active, snapshot.busy, face, sessionId])
  const disabled = sliderBusy || snapshot.busy || snapshot.phase !== 'ready' || !snapshot.available
  const label = active ? t('cq.ariaOn') : t('cq.ariaOff')
  const warning = snapshot.available && snapshot.code !== null
  const reason = snapshot.code === 'CONTINUOUS_QUALITY_NO_SESSION'
    ? t('cq.noSession')
    : snapshot.code === 'CONTINUOUS_QUALITY_STORAGE_FAILED' ? t('cq.storageFailed')
    : snapshot.code === 'CONTINUOUS_QUALITY_TEAM_RESTORE_UNCONFIRMED'
      ? t('cq.teamUnconfirmed')
      : snapshot.code === 'CONTINUOUS_QUALITY_REMOTE_DETACHED' || snapshot.code === 'SUITE_NAMESPACE_MISSING'
        ? t('cq.remoteUnavailable')
        : snapshot.code === 'SUITE_RESULT_INVALID'
          ? t('cq.readInvalid')
          : snapshot.code === 'SUITE_CARRIER_FAILED'
            ? t('cq.carrierFailed')
            : snapshot.code === 'SUITE_READ_TIMEOUT'
              ? t('cq.timeout')
              : snapshot.code === 'SUITE_HOST_REFUSED'
                ? t('cq.hostRefused')
                : snapshot.code === 'CONTINUOUS_QUALITY_READ_FAILED'
                  ? t('cq.readFailed')
                  : snapshot.code
  const title = disabled
    ? (snapshot.phase === 'loading' || snapshot.phase === 'unknown' ? t('cq.reading') : (reason ?? t('cq.unavailable')))
    : warning
      ? label + ' · ' + (reason ?? t('cq.unavailable'))
      : label
  const ariaLabel = warning ? label + '. ' + (reason ?? '') : label
  return (
    <button
      type="button"
      className="omnieff-cq"
      data-testid="omnieff-cq"
      data-on={active ? 'true' : 'false'}
      data-warning={warning ? 'true' : undefined}
      aria-pressed={active}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => { event.stopPropagation(); face.toggle(sessionId) }}
    >
      <InfinityMark />
    </button>
  )
}
