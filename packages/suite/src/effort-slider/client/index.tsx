/**
 * ADR-020 effort slider: Codex-style reasoning-effort slider over the
 * official model seat (conversation.input.model, single slot).
 *
 * 视觉素材移植自 dsh-reasoning-effort（HanaAyane，MIT，署名保留）：
 * canvas 辐射光效、滑块轨道/辉光/粒子结构、模型菜单观感（见 styles.ts）；
 * 保留大肥鱼 chibi 资产；仅移除 host 诊断/指引面板（ADR-020）。
 * 交互：Pointer 捕获拖动 + snap-on-release + 乐观提交 + 失败回滚 + 键盘可达。
 */
import * as React from 'react'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react'
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type { ModelSelection, SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  ModelDirectory,
  ModelDirectoryState,
  ModelDirectoryResolver,
} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  chibiPaceForEffort,
  clampIndex,
  CLASSIC_EFFORT_THUMB_SKIN_ID,
  chatRouteSnapshotCanReplace,
  DEFAULT_EFFORT_THUMB_SKIN_ID,
  EFFORT_SEAT_SERVICE,
  createEffortSeatRegistry,
  effectiveEffortIndex,
  effortIndex,
  chatRouteUrl,
  parseChatRouteSnapshot,
  rawFromClientX,
  useChatReadOnlySeat,
  type EffortControlProvider,
  type EffortLevel,
  type EffortSeatControlSnapshot,
  type EffortSeatRegistry,
  type EffortSeatSelection,
  type EffortThumbSkin,
} from '../shared.js'
import { remoteSelectAccepted, tryDirectoryFor, unwrapCatalog, type CatalogGroup } from '../directory-bind.js'
import { ACP_LEAD_PROVIDER } from '../../acp-types.js'
import { injectStyles, showConfirm, showToast, Switch, Dialog, type ConfirmHandle } from '@omnisurge/dsh-ui'
import { resolveEffectiveEffortTrack, type AppearanceThemeConfig, type AppearanceThemePatch, type AppearanceThemeUpdateResult } from '../../appearance-types.js'
import { fillTemplate } from '../../shared/client-copy.js'
import { CSS } from './styles.js'
import { ContinuousQualityButton, createContinuousQualityFace, type ContinuousQualityFace } from './continuous-quality.js'
import type { SlotEntry, SlotHost } from './slot-host.js'
import {
  isOfficialModelEntry,
  MODEL_LABEL_SLOT,
  MODEL_TEAM_ICON_SLOT,
  MODEL_OPTIONS_SLOT,
  MODEL_PANE_SLOT,
  MODEL_SLOT,
  orderSlotEntries,
} from './slot-host.js'

export const EFFORT_SLIDER_LOCALE_NS = 'omnisurge.effort-slider'

/**
 * Effort slider copy. The namespace is registered from apply(); `en` and `zh` must stay
 * key-identical because the copy inventory gate pairs them by key and placeholder.
 */
export const en = {
  'level.off': 'Off',
  'level.minimal': 'Minimal',
  'level.xlow': 'Extra low',
  'level.low': 'Low',
  'level.medium': 'Medium',
  'level.thinking': 'Thinking',
  'level.high': 'High',
  'level.xhigh': 'Very high',
  'level.max': 'Max',
  'level.on': 'On',
  'level.standard': 'Standard',
  'toast.dismiss': 'Dismiss',
  'effort.caption': 'Thinking effort',
  'effort.ariaLabel': 'Thinking effort',
  'effort.title': 'Thinking effort · {name}',
  'effort.titleError': 'Thinking effort could not be set: {error}',
  'effort.rangeLow': 'Low',
  'effort.rangeHigh': 'High',
  'effort.default': 'Default',
  'effort.error.noLevels': 'The current model does not provide thinking effort levels',
  'effort.error.notApplied': 'The thinking effort change did not take effect',
  'effort.toast.failed': 'Could not change thinking effort and restored the previous level. Try again later or switch models.',
  'chat.status.loading': 'Reading current chat model…',
  'chat.status.failed': 'Could not read current chat model',
  'chat.status.stale': 'Current chat model status has expired',
  'chat.status.followDefault': 'Using the default',
  'chat.effort.unspecified': 'Effort not specified',
  'chat.phase.planned': 'Planned',
  'chat.phase.sessionOverride': 'Session override',
  'chat.phase.fallback': 'Fallback route',
  'chat.phase.appDefault': 'App default',
  'chat.phase.inherited': 'Inherited',
  'chat.phase.stale': 'Expired',
  'chat.ariaLabel': 'Current chat model {title}',
  'chat.unavailable': 'The conversation surface is not ready yet',
  'model.placeholder': 'Select a model',
  'cq.label': 'Continuous quality mode',
  'model.stale': 'Model unavailable',
  'model.replace': 'Choose another',
  'model.warning': 'Current model unavailable. Choose another.',
  'model.none': 'No models available',
  'model.settings': 'Model settings',
  'model.openSettings': 'Open settings',
  'model.reload': 'Reload',
  'model.failed': 'Could not load models',
  'model.search': 'Search models…',
  'model.noResults': 'No matching models',
  'model.loadFailed': 'Could not load the model list. Try again later: {error}',
  'model.loadErrorBanner': 'Could not load the model list. Please retry.',
  'model.retry': 'Retry',
  'model.selectFailed': 'Could not switch models. Try again later.',
  'model.selectFailedWithError': 'Could not switch models. Try again later: {error}',
  'model.ariaLabel': 'Model {model}',
  'model.loading': 'Loading models…',
  'model.empty': 'No models available',
  'model.menuAriaLabel': 'Model and thinking effort',
  'model.back': 'Select a model',
  'model.triggerAriaLabel': 'Model {model}, thinking effort {effort}',
  'team.saveFailed': 'Could not save the team mode setting. Please try again.',
  'team.confirmDisableTitle': 'Turn off team mode?',
  'team.confirmDisableText': 'This conversation is already using team mode. Turning it off stops shared task tools and team coordination for the rest of this conversation.',
  'team.cancel': 'Cancel',
  'team.confirmDisable': 'Turn off',
  'team.switchLabel': 'Enable team mode',
  'team.unavailable': 'Team mode is currently unavailable.',
  'team.saveFailedShort': 'Save failed',
  'catalog.unavailable': 'The model list is unavailable',
  'model.channelUnavailable': 'The model channel is unavailable',
  'skin.chibi': 'Fish',
  'skin.classic': 'Classic',
  'skin.switchAriaLabel': 'Switch slider character, current: {name}',
  'skin.saveFailed': 'Could not save the slider character. Try again.',
  'cq.ariaOn': 'Continuous quality mode: on. Click to turn off',
  'cq.ariaOff': 'Continuous quality mode: off. Click to turn on',
  'cq.unavailable': 'Continuous quality mode is unavailable',
  'cq.reading': 'Reading continuous quality mode…',
  'cq.noSession': 'This session cannot use continuous quality mode',
  'cq.readFailed': 'Could not read continuous quality mode; please retry',
  'cq.readInvalid': 'The continuous quality status reply was invalid; please retry',
  'cq.remoteUnavailable': 'The continuous quality plugin is not enabled or is reloading; enable it and retry',
  'cq.carrierFailed': 'The connection to continuous quality mode was interrupted; please retry',
  'cq.timeout': 'Continuous quality mode timed out; please retry',
  'cq.hostRefused': 'The continuous quality status request was refused; please retry',
  'cq.teamUnconfirmed': 'Continuous quality mode is off, but Agent Teams could not be turned back off',
  'cq.storageFailed': 'Could not confirm the saved setting. Check this session after restart',
} as const

export const zh = {
  'level.off': '关闭',
  'level.minimal': '极低',
  'level.xlow': '超低',
  'level.low': '低',
  'level.medium': '中',
  'level.thinking': '思考',
  'level.high': '高',
  'level.xhigh': '极高',
  'level.max': '最大',
  'level.on': '开启',
  'level.standard': '标准',
  'toast.dismiss': '关闭',
  'effort.caption': '思考强度',
  'effort.ariaLabel': '思考强度',
  'effort.title': '思考强度 · {name}',
  'effort.titleError': '思考强度设置失败：{error}',
  'effort.rangeLow': '低',
  'effort.rangeHigh': '高',
  'effort.default': '默认',
  'effort.error.noLevels': '当前模型未提供思考强度档位',
  'effort.error.notApplied': '思考强度切换未生效',
  'effort.toast.failed': '思考强度切换未成功，已恢复原档位；请稍后重试，或换用其他模型。',
  'chat.status.loading': '正在读取当前对话模型…',
  'chat.status.failed': '暂时无法获取当前对话模型',
  'chat.status.stale': '当前对话模型信息已过期',
  'chat.status.followDefault': '跟随默认',
  'chat.effort.unspecified': '未指定强度',
  'chat.phase.planned': '计划',
  'chat.phase.sessionOverride': '会话覆盖',
  'chat.phase.fallback': '后备路由',
  'chat.phase.appDefault': '应用默认',
  'chat.phase.inherited': '继承',
  'chat.phase.stale': '过期',
  'chat.ariaLabel': '当前对话模型 {title}',
  'chat.unavailable': '会话界面尚未就绪',
  'model.placeholder': '选择模型',
  'cq.label': '持续质量模式',
  'model.stale': '模型已失效',
  'model.replace': '重新选择',
  'model.warning': '当前模型已失效，请重新选择',
  'model.none': '暂无可用模型',
  'model.settings': '模型设置',
  'model.openSettings': '前往设置',
  'model.reload': '重新加载',
  'model.failed': '模型列表加载失败',
  'model.search': '搜索模型…',
  'model.noResults': '没有匹配的模型',
  'model.loadFailed': '模型清单读取失败，请稍后重试：{error}',
  'model.loadErrorBanner': '模型清单读取失败，请重试。',
  'model.retry': '重试',
  'model.selectFailed': '模型切换未成功，请稍后重试。',
  'model.selectFailedWithError': '模型切换未成功，请稍后重试：{error}',
  'model.ariaLabel': '模型 {model}',
  'model.loading': '正在加载模型…',
  'model.empty': '没有可用模型',
  'model.menuAriaLabel': '模型与思考强度',
  'model.back': '选择模型',
  'model.triggerAriaLabel': '模型 {model}，思考强度 {effort}',
  'team.saveFailed': '团队模式设置未保存成功，请重试。',
  'team.confirmDisableTitle': '停用团队模式？',
  'team.confirmDisableText': '当前会话已使用团队模式。停用后将停止共享任务工具与团队协调说明，未完成的协作不会继续。',
  'team.cancel': '取消',
  'team.confirmDisable': '停用',
  'team.switchLabel': '启用团队模式',
  'team.unavailable': '团队模式通道暂不可用',
  'team.saveFailedShort': '保存失败',
  'catalog.unavailable': '模型清单不可用',
  'model.channelUnavailable': '模型通道不可用',
  'skin.chibi': '大肥鱼',
  'skin.classic': '经典光点',
  'skin.switchAriaLabel': '切换滑块形象，当前：{name}',
  'skin.saveFailed': '无法保存滑块形象，请重试。',
  'cq.ariaOn': '持续质量模式：已开启，点击关闭',
  'cq.ariaOff': '持续质量模式：已关闭，点击开启',
  'cq.unavailable': '持续质量模式暂不可用',
  'cq.reading': '正在读取持续质量模式…',
  'cq.noSession': '当前会话不可用持续质量模式',
  'cq.readFailed': '持续质量模式读取失败，请重试',
  'cq.readInvalid': '持续质量模式状态返回无效，请重试',
  'cq.remoteUnavailable': '持续质量模式插件未启用或正在重载；启用后重试',
  'cq.carrierFailed': '与持续质量模式的连接中断，请重试',
  'cq.timeout': '持续质量模式读取超时，请重试',
  'cq.hostRefused': '持续质量模式状态查询被拒绝，请重试',
  'cq.teamUnconfirmed': '已关闭持续质量模式，但 Agent Teams 未能恢复关闭',
  'cq.storageFailed': '无法确认持续质量模式的保存状态，重启后请检查此会话的开关',
} as const

export type EffortSliderCopyKey = keyof typeof zh
export type EffortSliderTranslate = (key: EffortSliderCopyKey, vars?: Record<string, unknown>) => string

/** Translate through the shipped dictionaries; the fallback keeps the previous Chinese copy without a locale service. */
export function effortSliderTranslate(locale: 'en' | 'zh', key: EffortSliderCopyKey, vars?: Record<string, unknown>): string {
  const table = locale === 'en' ? en : zh
  return fillTemplate(table[key], vars)
}

export const defaultEffortSliderTranslate: EffortSliderTranslate = (key, vars) => effortSliderTranslate('zh', key, vars)

export const inject = ['slots', 'remote', 'remote.session', 'locale']

const SLOT = MODEL_SLOT
const CHAT_ROUTE_REQUEST_TIMEOUT_MS = 1_500

const LEVEL_KEYS: Record<string, EffortSliderCopyKey> = {
  off: 'level.off',
  minimal: 'level.minimal',
  xlow: 'level.xlow',
  low: 'level.low',
  medium: 'level.medium',
  thinking: 'level.thinking',
  high: 'level.high',
  xhigh: 'level.xhigh',
  max: 'level.max',
  on: 'level.on',
  standard: 'level.standard',
}

function levelName(level: string, t: EffortSliderTranslate): string {
  const key = LEVEL_KEYS[level]
  return key === undefined ? level : t(key)
}

function resolveEffortDisplayName(
  level: EffortLevel | undefined,
  fallbackEffort: string,
  t: EffortSliderTranslate,
  preferLocalizedCanonical: boolean,
): string {
  if (preferLocalizedCanonical && level !== undefined && LEVEL_KEYS[level.id] !== undefined) {
    return levelName(level.id, t)
  }
  return level?.name ?? levelName(fallbackEffort, t)
}

const NOOP_SEAT_SUBSCRIBE = () => () => undefined
const ZERO_SEAT_REVISION = () => 0
const NO_THEME = () => null

/** Hidden-model predicate published by the optional omnisurgeModelFilter client service. */
export type ModelFilterPredicate = (provider: string, id: string) => boolean

/** Narrow read face of the optional omnisurgeModelFilter client service. */
export interface ModelFilterFace {
  readonly getSnapshot: () => ModelFilterPredicate
  readonly subscribe: (listener: () => void) => () => void
  /** Report the unfiltered catalog snapshot so classification can cover models without explicit config. */
  readonly observe?: (groups: readonly CatalogGroup[]) => void
}

const SHOW_ALL_MODEL_FILTER: ModelFilterPredicate = () => false
const NO_MODEL_FILTER_SUBSCRIBE = () => () => undefined
const readShowAllModelFilter = (): ModelFilterPredicate => SHOW_ALL_MODEL_FILTER

function useModelFilterPredicate(modelFilter: ModelFilterFace | undefined): ModelFilterPredicate {
  const subscribe = useCallback(
    (listener: () => void) => modelFilter?.subscribe(listener) ?? NO_MODEL_FILTER_SUBSCRIBE(),
    [modelFilter],
  )
  const getSnapshot = useCallback(
    () => modelFilter?.getSnapshot() ?? readShowAllModelFilter(),
    [modelFilter],
  )
  return useSyncExternalStore(subscribe, getSnapshot)
}

type FilterableModel = { readonly id: string }
type FilterableGroup = { readonly id: string; readonly models: readonly FilterableModel[] }
type ModelFilterSelection = { readonly provider: string; readonly model: string }

/**
 * Project directory groups through the hidden-model predicate. The current and pending selections
 * stay listed even when classified hidden: removing them would orphan the saved selection and make
 * the official menu treat it as missing. Groups with no remaining model are dropped.
 */
export function filterModelGroups<G extends FilterableGroup>(
  groups: readonly G[],
  hidden: ModelFilterPredicate,
  keep: readonly (ModelFilterSelection | null | undefined)[] = [],
): readonly G[] {
  const kept = new Set<string>()
  for (const selection of keep) {
    if (selection !== null && selection !== undefined) kept.add(selection.provider + '\u0000' + selection.model)
  }
  let changed = false
  const next: G[] = []
  for (const group of groups) {
    const models = group.models.filter((model) => !hidden(group.id, model.id) || kept.has(group.id + '\u0000' + model.id))
    if (models.length === group.models.length) {
      next.push(group)
      continue
    }
    changed = true
    if (models.length > 0) next.push({ ...group, models })
  }
  return changed ? next : groups
}

function filterModelDirectoryState(state: ModelDirectoryState, hidden: ModelFilterPredicate): ModelDirectoryState {
  const groups = filterModelGroups(state.groups, hidden, [state.current, state.pending])
  return groups === state.groups ? state : { ...state, groups }
}

type SliderAppearanceService = {
  readonly getSnapshot: () => { loaded: boolean; available: boolean; remoteReady: boolean; config: AppearanceThemeConfig }
  readonly subscribe: (listener: () => void) => () => void
  readonly update: (patch: AppearanceThemePatch) => Promise<AppearanceThemeUpdateResult>
}
type SliderSeatRegistry = EffortSeatRegistry & {
  readonly theme?: {
    readonly getSnapshot: () => AppearanceThemeConfig | null
    readonly subscribe: (listener: () => void) => () => void
    readonly selectSkin: (skinId: string) => void
  }
}

interface ResolvedSeatEffort {
  readonly provider: EffortControlProvider | null
  readonly control: EffortSeatControlSnapshot | null | undefined
}

function readSeatEffort(
  seatRegistry: EffortSeatRegistry | undefined,
  sessionId: SessionId | undefined,
  current: EffortSeatSelection | null | undefined,
): ResolvedSeatEffort {
  // ACP's directory is a union across sessions. Without the session provider it
  // can validate old selections, but cannot supply a label, choices or a write path.
  const fallback = current?.provider === ACP_LEAD_PROVIDER ? null : undefined
  if (seatRegistry === undefined || sessionId === undefined || current === null || current === undefined) {
    return { provider: null, control: fallback }
  }
  const sid = String(sessionId)
  const provider = seatRegistry.resolveEffortProvider(sid, current)
  if (provider === null) {
    return { provider: null, control: fallback }
  }
  try {
    return {
      provider,
      control: provider.getControl({ sessionId: sid, current }),
    }
  } catch {
    return { provider, control: fallback }
  }
}

function buildSeatControlKey(
  provider: EffortControlProvider | null,
  control: EffortSeatControlSnapshot | null | undefined,
): string {
  if (provider === null) return ''
  if (control === null) return `${provider.id}:none`
  if (control === undefined) return `${provider.id}:catalog`
  return `${provider.id}:${control.controlKey ?? ''}:${control.currentEffort ?? ''}:${control.efforts.map((e) => e.id).join(',')}`
}

function useSeatEffortControl(
  seatRegistry: EffortSeatRegistry | undefined,
  sessionId: SessionId | undefined,
  current: ModelDirectoryState['current'],
): ResolvedSeatEffort {
  const seatRevision = useSyncExternalStore(
    seatRegistry?.subscribe ?? NOOP_SEAT_SUBSCRIBE,
    seatRegistry?.getRevision ?? ZERO_SEAT_REVISION,
  )
  return React.useMemo(() => {
    void seatRevision
    return readSeatEffort(seatRegistry, sessionId, current)
  }, [seatRevision, seatRegistry, sessionId, current?.provider, current?.model, current?.reasoningEffort])
}

function seatEffortCaption(control: EffortSeatControlSnapshot | null | undefined, t: EffortSliderTranslate) {
  const id = control?.currentEffort
  if (!control || !id) return undefined
  return resolveEffortDisplayName(control.efforts.find(level => level.id === id), id, t, control.preferLocalizedLabels !== false)
}

function toastPluginError(t: EffortSliderTranslate, text: string): void {
  showToast({
    kind: 'omnieff-error',
    tone: 'danger',
    text,
    closeLabel: t('toast.dismiss'),
  })
}

function currentModel(state: ModelDirectoryState) {
  if (state.current === null) return undefined
  const group = state.groups.find((candidate) => candidate.id === state.current?.provider)
  return group?.models.find((candidate) => candidate.id === state.current?.model)
}

/** 当前模型声明的档位（适配器顺序）；<2 档坍缩为空。 */
function sliderLevels(state: ModelDirectoryState): readonly EffortLevel[] {
  const efforts = currentModel(state)?.reasoning?.efforts
  return efforts !== undefined && efforts.length >= 2 ? efforts : []
}

/**
 * The official ModelSelect only uses the model metadata to decide whether to
 * render its own effort row. The seat drops that metadata from the view the
 * official component sees; the original directory remains the write owner.
 */
function stripReasoning(state: ModelDirectoryState): ModelDirectoryState {
  return {
    ...state,
    groups: state.groups.map((group) => ({
      ...group,
      models: group.models.map((model) => {
        if (model.reasoning === undefined) return model
        const { reasoning: _reasoning, ...rest } = model
        return rest
      }),
    })),
  }
}

/** Built-in slider thumb skins (`chibi` 大肥鱼 Rev 7 default + `classic` orb) and localStorage persistence. */
const CHIBI_KEY = 'dsh-effort-slider.chibi-thumb'
const THUMB_SKIN_KEY = 'dsh-effort-slider.thumb-skin'

const BUILTIN_THUMB_SKINS: readonly EffortThumbSkin[] = [
  {
    id: DEFAULT_EFFORT_THUMB_SKIN_ID,
    label: { zh: zh['skin.chibi'], en: en['skin.chibi'] },
    priority: -100,
    rootClassName: 'is-chibi',
  },
  {
    id: CLASSIC_EFFORT_THUMB_SKIN_ID,
    label: { zh: zh['skin.classic'], en: en['skin.classic'] },
    priority: 0,
  },
]

function readThumbSkinPreference(): string {
  try {
    const saved = window.localStorage.getItem(THUMB_SKIN_KEY)
    if (saved && saved.trim()) return saved.trim()
    if (window.localStorage.getItem(CHIBI_KEY) === 'false') return CLASSIC_EFFORT_THUMB_SKIN_ID
    return DEFAULT_EFFORT_THUMB_SKIN_ID
  } catch {
    return DEFAULT_EFFORT_THUMB_SKIN_ID
  }
}

function writeThumbSkinPreference(skinId: string): void {
  try {
    window.localStorage.setItem(THUMB_SKIN_KEY, skinId)
    window.localStorage.setItem(CHIBI_KEY, String(skinId === DEFAULT_EFFORT_THUMB_SKIN_ID))
  } catch {
    /* page-local only */
  }
}

function resolveSkinLabel(skin: EffortThumbSkin, tr: EffortSliderTranslate): string {
  if (skin.id === DEFAULT_EFFORT_THUMB_SKIN_ID) return tr('skin.chibi')
  if (skin.id === CLASSIC_EFFORT_THUMB_SKIN_ID) return tr('skin.classic')
  if (typeof skin.label === 'string') return skin.label || skin.id
  const isEnglish = tr('skin.classic') === en['skin.classic']
  return (isEnglish ? skin.label?.en || skin.label?.zh : skin.label?.zh || skin.label?.en) || skin.id
}

let fallbackThumbSkinId = readThumbSkinPreference()
const fallbackThumbSkinListeners = new Set<() => void>()

const fallbackThumbSkinStore = {
  getSnapshot: () => fallbackThumbSkinId,
  subscribe: (listener: () => void) => {
    fallbackThumbSkinListeners.add(listener)
    return () => { fallbackThumbSkinListeners.delete(listener) }
  },
  set: (skinId: string) => {
    if (!skinId || fallbackThumbSkinId === skinId) return
    fallbackThumbSkinId = skinId
    writeThumbSkinPreference(skinId)
    fallbackThumbSkinListeners.forEach((listener) => listener())
  },
}

interface RadiationState {
  progress: number
  dragging: boolean
  /** 档位脉冲：commit 成功瞬间的时间戳（0 = 无）。 */
  pulseAt: number
}

/**
 * 辐射光效（canvas 像素级，移植自 dsh-reasoning-effort/HanaAyane，MIT）。
 * 左 clip 到 thumb，dark/light 双配色，reduced-motion 冻结为静态帧。
 */
function drawRadiation(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  time: number,
  state: RadiationState,
): void {
  const origin = state.progress * width
  const isDark = document.body.hasAttribute('data-ds-dark-theme')
  // 像素网格动效（0.6.2 原版风味）：cell=4 + 1px 间隙；胶囊圆角由
  // canvas border-radius + clip roundRect 保证（2026-08-18 修复）。
  const cell = 4
  const speed = state.dragging ? 2.8 : 1
  // 档位脉冲（600ms 衰减）：commit 成功瞬间整条轨道能量波扩散。
  const pulse = state.pulseAt > 0 ? Math.max(0, 1 - (time - state.pulseAt) / 600) : 0

  context.clearRect(0, 0, width, height)
  if (origin <= 0) return

  context.save()
  context.beginPath()
  // 先裁成完整轨道胶囊，再与静止态的进度矩形求交。此前按 origin
  // 缩小圆角会把 30px 高的左端画成小圆 + 斜边；拖动时又无法覆盖
  // 同级 CSS flare。外层 fx 另用 clip-path 裁整个合成层。
  const radius = Math.min(height / 2, width / 2)
  context.moveTo(radius, 0)
  context.lineTo(width - radius, 0)
  context.quadraticCurveTo(width, 0, width, radius)
  context.lineTo(width, height - radius)
  context.quadraticCurveTo(width, height, width - radius, height)
  context.lineTo(radius, height)
  context.quadraticCurveTo(0, height, 0, height - radius)
  context.lineTo(0, radius)
  context.quadraticCurveTo(0, 0, radius, 0)
  context.closePath()
  context.clip()
  if (!state.dragging) {
    context.beginPath()
    context.rect(0, 0, origin, height)
    context.clip()
  }

  for (let x = 0; x < origin; x += cell) {
    const delta = x + cell * 0.5 - origin
    const distance = Math.abs(delta)
    const phaseA = distance / 10 - time * 0.0074 * speed
    const phaseB = distance / 23 - time * 0.0041 * speed + 1.7
    const phaseC = distance / 40 - time * 0.0022 * speed + 3.4
    const sinA = Math.max(0, Math.sin(phaseA))
    const sinB = Math.max(0, Math.sin(phaseB))
    const sinC = Math.max(0, Math.sin(phaseC))
    const waveA = Math.pow(sinA, 2.6)
    const waveB = Math.pow(sinB, 3.2)
    const waveC = Math.pow(sinC, 4)
    const crest = Math.pow(sinA, 15) + Math.pow(sinB, 18) * 0.78
    const wave = Math.min(1, waveA * 0.76 + waveB * 0.58 + waveC * 0.32)
    const trail = 0.38 + 0.62 * Math.exp(-distance / Math.max(55, width * 0.72))
    const pillar = Math.pow(Math.max(0, Math.sin(x / 20 + time * 0.0016)), 3) * 0.27
    const columnEnergy = trail * (wave * 1.04 + pillar + crest * 0.32)

    if (columnEnergy > 0.012) {
      const nearness = Math.max(0, 1 - distance / Math.max(1, width * 0.78))
      const red = isDark
        ? Math.round(42 + 124 * nearness + 75 * wave)
        : Math.round(28 + 58 * nearness + 15 * wave)
      const green = isDark
        ? Math.round(56 + 58 * nearness + 44 * crest)
        : Math.round(88 + 72 * nearness + 30 * crest)
      const blue = isDark
        ? Math.round(175 + 72 * nearness + 8 * wave)
        : Math.round(182 + 62 * nearness)
      const alpha = isDark
        ? Math.min(0.88, columnEnergy * 0.72)
        : Math.min(0.62, columnEnergy * 0.54)
      context.fillStyle = `rgba(${red}, ${green}, ${blue}, ${alpha})`
      context.fillRect(x, 0, cell - 1, height)
    }

    for (let y = 0; y < height; y += cell) {
      const deltaY = y + cell * 0.5 - height * 0.5
      const radial = Math.hypot(delta / 38, deltaY / 11)
      const halo = Math.exp(-radial * 0.96) * 1.08
      const verticalShape = 0.58 + 0.42 * Math.cos((deltaY / height) * Math.PI)
      const grain = 0.72 + 0.28 * Math.sin(x * 0.73 + y * 1.31 + time * 0.006)
      const alpha = Math.min(0.96, (columnEnergy * 0.88 + halo + crest * 0.19) * verticalShape * grain)
      if (alpha < 0.035) continue

      const hot = Math.max(0, 1 - radial / 2.4)
      const red2 = isDark
        ? Math.round(54 + 148 * hot + 42 * wave + 35 * crest)
        : Math.round(25 + 72 * hot + 12 * wave)
      const green2 = isDark
        ? Math.round(68 + 78 * hot + 46 * crest)
        : Math.round(98 + 72 * hot + 24 * crest)
      const blue2 = isDark
        ? Math.round(186 + 64 * hot)
        : Math.round(194 + 56 * hot)
      context.fillStyle = `rgba(${red2}, ${green2}, ${blue2}, ${isDark ? alpha : alpha * 0.72})`
      context.fillRect(x, y, cell - 1, cell - 1)
    }
  }

  for (let i = 0; i < 14; i += 1) {
    const travel = (time * (state.dragging ? 0.16 : 0.065) * (0.78 + (i % 5) * 0.09) + i * 23) % Math.max(30, width + 64)
    // 拖拽时半数粒子向右侧迸射（thumb 两侧都有能量）；静止时全向左拖尾。
    const direction = state.dragging && i % 2 === 0 ? 1 : -1
    const particleX = origin + direction * travel
    if (particleX < -24 || particleX > width + 16) continue
    const particleY = 3 + ((i * 13 + Math.sin(time * 0.003 + i) * 5) % Math.max(7, height - 6))
    const length = 4 + (i % 4) * 4 + (state.dragging ? 6 : 0)
    const alpha = 0.28 + (i % 5) * 0.1
    const streak = context.createLinearGradient(particleX, 0, particleX + length, 0)
    streak.addColorStop(0, isDark ? 'rgba(72,118,255,0)' : 'rgba(24,94,184,0)')
    streak.addColorStop(0.68, isDark ? `rgba(112,135,255,${alpha})` : `rgba(36,108,202,${alpha * 0.72})`)
    streak.addColorStop(1, isDark ? `rgba(236,222,255,${Math.min(1, alpha + 0.26)})` : `rgba(103,175,248,${Math.min(0.82, alpha + 0.18)})`)
    context.fillStyle = streak
    context.fillRect(particleX, particleY, length, i % 3 === 0 ? 2 : 1)
  }

  const glow = context.createRadialGradient(origin, height / 2, 0, origin, height / 2, 24)
  glow.addColorStop(0, isDark ? 'rgba(255,255,255,.45)' : 'rgba(255,255,255,.5)')
  glow.addColorStop(0.14, isDark ? 'rgba(183,190,255,.54)' : 'rgba(162,210,255,.48)')
  glow.addColorStop(0.44, isDark ? 'rgba(103,74,255,.28)' : 'rgba(37,112,207,.22)')
  glow.addColorStop(1, isDark ? 'rgba(86,31,210,0)' : 'rgba(25,91,181,0)')
  context.fillStyle = glow
  context.fillRect(origin - 26, 0, 52, height)
  context.restore()

  // 档位脉冲：能量波从 thumb 向整条轨道扩散衰减（不受 clip 限制）。
  if (pulse > 0) {
    const half = pulse * width
    const beam = context.createLinearGradient(origin - half, 0, origin + half, 0)
    beam.addColorStop(0, 'rgba(255,255,255,0)')
    beam.addColorStop(0.5, 'rgba(255,255,255,' + 0.45 * pulse + ')')
    beam.addColorStop(1, 'rgba(255,255,255,0)')
    context.fillStyle = beam
    context.fillRect(origin - half, 0, half * 2, height)
    context.fillStyle = 'rgba(180,200,255,' + 0.6 * pulse + ')'
    context.fillRect(origin - half, 0, 2, height)
    context.fillRect(origin + half, 0, 2, height)
  }
}

function EffortSlider({ directory, sessionId, seatRegistry, locked: externallyLocked = false, t, continuousQuality }: { directory: ModelDirectory; readonly sessionId?: SessionId; readonly seatRegistry?: SliderSeatRegistry; readonly locked?: boolean; readonly t?: EffortSliderTranslate; readonly continuousQuality?: ContinuousQualityFace }) {
  const tr = t ?? defaultEffortSliderTranslate
  const directoryState = useSyncExternalStore(
    (notify) => directory.store.subscribe(notify),
    () => directory.store.getSnapshot(),
  )
  const seatEffort = useSeatEffortControl(seatRegistry, sessionId, directoryState.current)
  const continuousQualitySnapshot = useSyncExternalStore(
    useCallback(
      (notify: () => void) => (continuousQuality === undefined || sessionId === undefined ? () => undefined : continuousQuality.subscribe(notify)),
      [continuousQuality, sessionId],
    ),
    () => (continuousQuality === undefined || sessionId === undefined ? null : continuousQuality.snapshot(sessionId)),
  )
  const retainedOnly = seatEffort.control?.retainedOnly === true
  const locked = externallyLocked || continuousQualitySnapshot?.busy === true || retainedOnly
  const usingProviderSnapshot = seatEffort.control != null && (seatEffort.control.efforts.length >= 2 || retainedOnly)
  const levels = seatEffort.control !== undefined
    ? (usingProviderSnapshot ? seatEffort.control.efforts : [])
    : sliderLevels(directoryState)
  const preferLocalizedLabels = usingProviderSnapshot && seatEffort.control?.preferLocalizedLabels !== false
  const controlKey = buildSeatControlKey(seatEffort.provider, seatEffort.control)
  const available = directoryState.current !== null && (levels.length >= 2 || (retainedOnly && levels.length === 1))
  const storeActiveEffort = usingProviderSnapshot
    ? (seatEffort.control.currentEffort ?? directoryState.current?.reasoningEffort)
    : directoryState.current?.reasoningEffort
  const storeDefaultEffort = usingProviderSnapshot
    ? seatEffort.control.defaultEffort
    : currentModel(directoryState)?.reasoning?.defaultEffort
  const storeIndex = available
    ? Math.max(0, effectiveEffortIndex(
      levels,
      storeActiveEffort,
      storeDefaultEffort,
    ))
    : 0
  const storeEffort = available ? (levels[storeIndex]?.id ?? '') : ''
  const [override, setOverride] = useState<{
    readonly state: ModelDirectoryState
    readonly controlKey: string
    readonly effort: string
    readonly preview: number
  } | null>(null)
  const [committing, setCommitting] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const seatSkinRevision = useSyncExternalStore(
    seatRegistry?.subscribe ?? NOOP_SEAT_SUBSCRIBE,
    seatRegistry?.getRevision ?? ZERO_SEAT_REVISION,
  )
  const fallbackSkinId = useSyncExternalStore(
    fallbackThumbSkinStore.subscribe,
    fallbackThumbSkinStore.getSnapshot,
  )
  void seatSkinRevision
  const binding = seatRegistry?.theme
  const themeConfig = useSyncExternalStore(binding?.subscribe ?? NOOP_SEAT_SUBSCRIBE, binding?.getSnapshot ?? NO_THEME)
  const effectiveTrack = themeConfig ? resolveEffectiveEffortTrack(themeConfig) : 'nebula'
  const motionMode = themeConfig?.motion ?? 'system'
  const staticTrack = effectiveTrack !== 'nebula' || motionMode === 'off'
  const registrySkins = seatRegistry?.listThumbSkins() ?? []
  const availableSkins = registrySkins.length > 0 ? registrySkins : BUILTIN_THUMB_SKINS
  const activeSkin = (seatRegistry && registrySkins.length > 0
    ? seatRegistry.resolveThumbSkin()
    : availableSkins.find((skin) => skin.id === fallbackSkinId)) ?? availableSkins[0]
  const selectThumbSkin = useCallback((nextSkinId: string) => {
    if (binding) {
      binding.selectSkin(nextSkinId)
    } else if (seatRegistry) {
      seatRegistry.setActiveThumbSkinId(nextSkinId)
    } else {
      fallbackThumbSkinStore.set(nextSkinId)
    }
  }, [binding, seatRegistry])
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const committedRef = useRef(storeEffort)
  const committingRef = useRef(false)
  const lockedRef = useRef(locked)
  lockedRef.current = locked
  const previewRef = useRef(storeIndex)
  const draggingRef = useRef(false)
  const pointerActiveRef = useRef(false)
  const activePointerIdRef = useRef<number | null>(null)
  const globalPointerMoveRef = useRef<((event: PointerEvent) => void) | null>(null)
  const globalPointerEndRef = useRef<((event: PointerEvent) => void) | null>(null)
  const globalPointerCancelRef = useRef<((event: PointerEvent) => void) | null>(null)
  const radiationRef = useRef<RadiationState>({
    progress: levels.length >= 2 ? storeIndex / (levels.length - 1) : 0.5,
    dragging: false,
    pulseAt: 0,
  })
  const redrawRef = useRef<(() => void) | null>(null)

  const useOverride = override !== null && (dragging || committing || (override.state === directoryState && override.controlKey === controlKey))
  const effort = useOverride ? override.effort : storeEffort
  const preview = useOverride ? override.preview : storeIndex
  const busy = locked || committing || directoryState.status === 'selecting'
  const error = localError ?? directoryState.error
  const continuousQualityActive = continuousQualitySnapshot !== null && continuousQualitySnapshot.phase === 'ready' && continuousQualitySnapshot.available === true && continuousQualitySnapshot.enabled === true && continuousQualitySnapshot.busy !== true
  const continuousQualityForcesMax = continuousQualityActive && !dragging && !committing
  const shownEffort = continuousQualityForcesMax ? (levels[levels.length - 1]?.id ?? effort) : effort
  const shownPreview = continuousQualityForcesMax ? levels.length - 1 : preview

  if (!committingRef.current && !draggingRef.current && !useOverride) {
    committedRef.current = storeEffort
    previewRef.current = storeIndex
  }
  radiationRef.current.progress = levels.length >= 2 ? shownPreview / (levels.length - 1) : 0.5

  useEffect(() => {
    if (committingRef.current || draggingRef.current) return
    if (override !== null && (override.state !== directoryState || override.controlKey !== controlKey)) {
      setOverride(null)
      setLocalError(null)
    }
  }, [available, directoryState, controlKey, override, storeEffort, storeIndex])

  useEffect(() => {
    directory.load().catch(() => undefined)
  }, [directory])

  useEffect(() => {
    radiationRef.current.progress = levels.length >= 2 ? shownPreview / (levels.length - 1) : 0.5
    redrawRef.current?.()
  }, [shownPreview, levels.length])

  useEffect(() => {
    radiationRef.current.dragging = dragging
    redrawRef.current?.()
  }, [dragging])

  useEffect(() => {
    if (!available || effectiveTrack !== 'nebula') return
    const canvas = canvasRef.current
    if (canvas === null) return
    const context = canvas.getContext('2d')
    if (context === null) return

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let width = 1
    let height = 1
    let frame = 0

    const resize = () => {
      const bounds = canvas.getBoundingClientRect()
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      width = Math.max(1, bounds.width)
      height = Math.max(1, bounds.height)
      canvas.width = Math.max(1, Math.round(width * ratio))
      canvas.height = Math.max(1, Math.round(height * ratio))
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
    }

    const draw = (time = performance.now()) => {
      drawRadiation(context, width, height, time, radiationRef.current)
    }

    const loop = (time: number) => {
      frame = 0
      if (document.hidden || staticTrack || reducedMotion.matches) return
      draw(time)
      frame = window.requestAnimationFrame(loop)
    }

    const startLoop = () => {
      if (staticTrack || reducedMotion.matches || document.hidden || frame !== 0) return
      frame = window.requestAnimationFrame(loop)
    }

    const stopLoop = () => {
      if (frame === 0) return
      window.cancelAnimationFrame(frame)
      frame = 0
    }

    const onVisibilityChange = () => {
      if (document.hidden) {
        stopLoop()
      } else {
        draw()
        startLoop()
      }
    }

    const onReducedMotionChange = () => {
      if (reducedMotion.matches) {
        stopLoop()
        draw()
      } else {
        draw()
        startLoop()
      }
    }

    const redraw = () => {
      if (staticTrack || reducedMotion.matches) draw()
    }

    const resizeObserver = new ResizeObserver(() => {
      resize()
      draw()
    })
    const themeObserver = new MutationObserver(() => draw())
    resizeObserver.observe(canvas)
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    document.addEventListener('visibilitychange', onVisibilityChange)
    reducedMotion.addEventListener?.('change', onReducedMotionChange)
    redrawRef.current = redraw
    resize()
    draw()
    startLoop()

    return () => {
      stopLoop()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      reducedMotion.removeEventListener?.('change', onReducedMotionChange)
      resizeObserver.disconnect()
      themeObserver.disconnect()
      redrawRef.current = null
    }
  }, [available, effectiveTrack, staticTrack])

  const rollback = useCallback(() => {
    const previous = committedRef.current
    const index = Math.max(0, effortIndex(levels, previous))
    pointerActiveRef.current = false
    activePointerIdRef.current = null
    draggingRef.current = false
    previewRef.current = index
    setOverride({ state: directory.store.getSnapshot(), controlKey, effort: previous, preview: index })
    setDragging(false)
  }, [directory, levels, controlKey])

  const commit = useCallback(
    async (raw: number) => {
      if (committingRef.current) return
      if (lockedRef.current) {
        rollback()
        return
      }
      committingRef.current = true
      const startSnapshot = directory.store.getSnapshot()
      const startedProvider = startSnapshot.current?.provider
      const startedModel = startSnapshot.current?.model
      const previous = committedRef.current

      setDragging(false)
      setCommitting(true)
      setLocalError(null)

      // 乐观 snap 保持跟手；directory 往返后用新鲜数据再校验。
      const optimisticIndex = clampIndex(raw, levels.length)
      const optimistic = levels[optimisticIndex]?.id
      if (optimistic !== undefined) {
        previewRef.current = optimisticIndex
        setOverride({ state: startSnapshot, controlKey, effort: optimistic, preview: optimisticIndex })
      }

      try {
        const models = await directory.load()
        // A lock can arrive while the directory round-trip is in flight. The callback closure still sees the
        // old `locked` value; read the live ref before selecting so a late lock cannot start a write.
        if (lockedRef.current) {
          const restore = Math.max(0, effortIndex(levels, previous))
          committedRef.current = previous
          previewRef.current = restore
          setOverride({ state: directory.store.getSnapshot(), controlKey, effort: previous, preview: restore })
          return
        }
        const latest = directory.store.getSnapshot()
        const latestSeat = readSeatEffort(seatRegistry, sessionId, latest.current)
        const latestControlKey = buildSeatControlKey(latestSeat.provider, latestSeat.control)
        const modelChanged = startedProvider !== undefined && startedModel !== undefined && (
          models.current?.provider !== startedProvider ||
          models.current?.model !== startedModel ||
          latest.current?.provider !== startedProvider ||
          latest.current?.model !== startedModel
        )
        if (modelChanged) {
          // The raw index belongs to the model that was visible when the commit began. If another surface
          // switched the conversation to a different model while the directory request was in flight, that
          // index is not the new model's effort: restore the latest model's own level and do not select.
          const latestUsingProvider = latestSeat.provider !== null && latestSeat.control !== null && latestSeat.control !== undefined && latestSeat.control.efforts.length >= 2
          const latestLevels = latestSeat.control !== undefined
            ? (latestUsingProvider ? latestSeat.control.efforts : [])
            : sliderLevels(latest)
          const latestIndex = Math.max(0, effectiveEffortIndex(
            latestLevels,
            latestUsingProvider ? (latestSeat.control.currentEffort ?? latest.current?.reasoningEffort) : latest.current?.reasoningEffort,
            latestUsingProvider ? latestSeat.control.defaultEffort : currentModel(latest)?.reasoning?.defaultEffort,
          ))
          const latestId = latestLevels[latestIndex]?.id ?? ''
          committedRef.current = latestId
          previewRef.current = latestIndex
          setOverride({ state: latest, controlKey: latestControlKey, effort: latestId, preview: latestIndex })
          return
        }
        const fresh: ModelDirectoryState = {
          current: models.current,
          routable: models.routable,
          groups: models.groups,
          failures: models.failures,
          status: 'ready',
          error: null,
        }
        const freshSeat = readSeatEffort(seatRegistry, sessionId, models.current)
        const freshUsingProvider = freshSeat.provider !== null && freshSeat.control !== null && freshSeat.control !== undefined && freshSeat.control.efforts.length >= 2
        const freshLevels = freshSeat.control !== undefined
          ? (freshUsingProvider ? freshSeat.control.efforts : [])
          : sliderLevels(fresh)
        const freshControlKey = buildSeatControlKey(freshSeat.provider, freshSeat.control)
        const index = clampIndex(raw, freshLevels.length)
        const next = freshLevels[index]?.id
        if (next === undefined) throw new Error(tr('effort.error.noLevels'))

        previewRef.current = index
        setOverride({ state: latest, controlKey: freshControlKey, effort: next, preview: index })

        const beforeSelectEffort = freshUsingProvider
          ? (freshSeat.control.currentEffort ?? latest.current?.reasoningEffort)
          : latest.current?.reasoningEffort
        let selected: unknown
        if (freshSeat.provider !== null && sessionId !== undefined && models.current !== null) {
          selected = await freshSeat.provider.commit({
            sessionId: String(sessionId),
            current: models.current,
            reasoningEffort: next,
          })
        } else {
          selected = await directory.select({
            provider: models.current.provider,
            model: models.current.model,
            reasoningEffort: next,
          })
        }
        const acceptedSelection = remoteSelectAccepted(selected)
        if (!acceptedSelection.ok) throw new Error(acceptedSelection.error ?? tr('effort.error.notApplied'))
        if (freshSeat.provider !== null) {
          await directory.load().catch(() => undefined)
        }

        const snapshot = directory.store.getSnapshot()
        const settledSeat = readSeatEffort(seatRegistry, sessionId, snapshot.current ?? models.current)
        const settledUsingProvider = settledSeat.provider !== null && settledSeat.control !== null && settledSeat.control !== undefined && settledSeat.control.efforts.length >= 2
        const settledLevels = settledUsingProvider
          ? settledSeat.control.efforts
          : (settledSeat.control === null ? [] : freshLevels)
        const settledControlKey = buildSeatControlKey(settledSeat.provider, settledSeat.control)
        const observedEffort = settledUsingProvider
          ? (settledSeat.control.currentEffort ?? snapshot.current?.reasoningEffort)
          : snapshot.current?.reasoningEffort
        const accepted = observedEffort !== beforeSelectEffort
          ? effortIndex(settledLevels, observedEffort)
          : -1
        const settled = accepted >= 0 ? accepted : Math.min(index, Math.max(0, settledLevels.length - 1))
        const settledId = settledLevels[settled]?.id ?? next
        committedRef.current = settledId
        previewRef.current = settled
        setOverride({ state: snapshot, controlKey: settledControlKey, effort: settledId, preview: settled })
        // 换档成功脉冲（能量波扩散）。
        radiationRef.current.pulseAt = performance.now()
        redrawRef.current?.()
        // 持续质量模式下拖到最高档以下 = 退出持续质量（用户改的档位生效，不再被抬回最高）。
        if (continuousQuality !== undefined && sessionId !== undefined && settled < settledLevels.length - 1) {
          const cqNow = continuousQuality.snapshot(sessionId)
          if (cqNow.available === true && cqNow.enabled === true) continuousQuality.toggle(sessionId)
        }
      } catch (cause) {
        const catchSnap = directory.store.getSnapshot()
        const catchSeat = readSeatEffort(seatRegistry, sessionId, catchSnap.current)
        const catchControlKey = buildSeatControlKey(catchSeat.provider, catchSeat.control)
        const restore = Math.max(0, effortIndex(levels, previous))
        committedRef.current = previous
        previewRef.current = restore
        setOverride({ state: catchSnap, controlKey: catchControlKey, effort: previous, preview: restore })
        setLocalError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        committingRef.current = false
        setCommitting(false)
      }
    },
    [directory, levels, locked, sessionId, seatRegistry, tr, rollback, controlKey, continuousQuality],
  )

  const showPointerPreview = (raw: number) => {
    previewRef.current = raw
    setOverride({
      state: directory.store.getSnapshot(),
      controlKey,
      effort: levels[clampIndex(raw, levels.length)]?.id ?? '',
      preview: raw,
    })
  }

  const rawFromPointer = (input: HTMLInputElement, clientX: number) => {
    const bounds = input.getBoundingClientRect()
    return rawFromClientX({ left: bounds.left, width: bounds.width }, clientX, levels.length)
  }

  const beginDragging = (input: HTMLInputElement, pointerId: number, clientX: number) => {
    if (locked || committingRef.current) return
    pointerActiveRef.current = true
    activePointerIdRef.current = pointerId
    draggingRef.current = true
    setDragging(true)
    showPointerPreview(rawFromPointer(input, clientX))
    try {
      if (!input.hasPointerCapture(pointerId)) input.setPointerCapture(pointerId)
    } catch {
      // window 级监听兜底。
    }
  }

  const moveDragging = (input: HTMLInputElement, pointerId: number, clientX: number) => {
    if (!pointerActiveRef.current || activePointerIdRef.current !== pointerId) return
    showPointerPreview(rawFromPointer(input, clientX))
  }

  const stopDragging = (input: HTMLInputElement, pointerId?: number, clientX?: number) => {
    if (!pointerActiveRef.current) return
    if (pointerId !== undefined && activePointerIdRef.current !== pointerId) return
    const raw = clientX === undefined ? previewRef.current : rawFromPointer(input, clientX)
    pointerActiveRef.current = false
    activePointerIdRef.current = null
    draggingRef.current = false
    if (pointerId !== undefined && input.hasPointerCapture(pointerId)) {
      input.releasePointerCapture(pointerId)
    }
    if (lockedRef.current) {
      rollback()
      return
    }
    showPointerPreview(raw)
    void commit(raw)
  }

  globalPointerMoveRef.current = (event) => {
    const input = inputRef.current
    if (input !== null) moveDragging(input, event.pointerId, event.clientX)
  }
  globalPointerEndRef.current = (event) => {
    const input = inputRef.current
    if (input !== null) stopDragging(input, event.pointerId, event.clientX)
  }
  globalPointerCancelRef.current = (event) => {
    if (activePointerIdRef.current !== event.pointerId) return
    rollback()
  }

  useEffect(() => {
    const move = (event: PointerEvent) => globalPointerMoveRef.current?.(event)
    const end = (event: PointerEvent) => globalPointerEndRef.current?.(event)
    const cancel = (event: PointerEvent) => globalPointerCancelRef.current?.(event)
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', end, true)
    window.addEventListener('pointercancel', cancel, true)
    return () => {
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', end, true)
      window.removeEventListener('pointercancel', cancel, true)
    }
  }, [])

  useEffect(() => {
    if (!available || error === null) return
    toastPluginError(tr, tr('effort.toast.failed'))
  }, [available, error, tr])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (locked || committingRef.current) return
    const current = continuousQualityForcesMax ? levels.length - 1 : clampIndex(previewRef.current, levels.length)
    let target: number | undefined
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown' || event.key === 'PageDown') {
      target = Math.max(0, current - 1)
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'PageUp') {
      target = Math.min(levels.length - 1, current + 1)
    } else if (event.key === 'Home') {
      target = 0
    } else if (event.key === 'End') {
      target = levels.length - 1
    }
    if (target === undefined) return
    // The slider lives inside the official menu whose root handles arrow keys
    // for row focus; keep the slider's own keyboard semantics here.
    event.stopPropagation()
    event.preventDefault()
    void commit(target)
  }

  if (!available) {
    // ADR-169：只保留 ∞ 入口，不因为模型只有一档/没有推理档就把入口一起藏掉。
    if (continuousQuality === undefined || sessionId === undefined || currentModel(directoryState) === undefined) return null
    return (
      <div className="omnieff-compact">
        <span>{tr('cq.label')}</span>
        <ContinuousQualityButton sessionId={sessionId} face={continuousQuality} t={tr} sliderBusy={externallyLocked} />
      </div>
    )
  }

  const count = levels.length
  const currentIndex = effortIndex(levels, shownEffort)
  const effortName = resolveEffortDisplayName(levels[currentIndex], shownEffort, tr, preferLocalizedLabels)
  const isTop = !retainedOnly && currentIndex === count - 1
  const chibiPace = chibiPaceForEffort(levels, clampIndex(shownPreview, count))
  const progress = retainedOnly ? 50 : shownPreview / (count - 1) * 100
  const style = { '--omnieff-progress': progress + '%' } as CSSProperties
  const title = error === null ? tr('effort.title', { name: effortName }) : tr('effort.titleError', { error })

  const activeSkinLabel = resolveSkinLabel(activeSkin, tr)
  const hasCustomThumb = typeof activeSkin.renderThumb === 'function'
  let customThumbNode: ReactNode = null
  if (hasCustomThumb && activeSkin.renderThumb) {
    try {
      customThumbNode = activeSkin.renderThumb({
        pace: chibiPace,
        dragging,
        isTop,
        progress,
        effortId: shownEffort,
      }) as ReactNode
    } catch {
      customThumbNode = null
    }
  }
  const skinClass = activeSkin.rootClassName ? ` ${activeSkin.rootClassName}` : ''
  const cycleThumbSkin = () => {
    if (availableSkins.length < 2) return
    const currentSkinIndex = availableSkins.findIndex((skin) => skin.id === activeSkin.id)
    const nextSkin = availableSkins[(currentSkinIndex + 1) % availableSkins.length]
    if (nextSkin) selectThumbSkin(nextSkin.id)
  }

  return (
    <div
      className={'omni-ui-tokens omnieff-effort' + skinClass + (hasCustomThumb ? ' is-custom-skin' : '') + (dragging ? ' is-dragging' : '') + (busy ? ' is-busy' : '') + (error === null ? '' : ' is-error') + (continuousQuality !== undefined && sessionId !== undefined ? ' has-cq' : '')}
      title={title}
      data-track={effectiveTrack}
      data-motion={motionMode}
    >
      <div className="omnieff-effort-head">
        <span className="omnieff-effort-caption">{tr('effort.caption')}</span>
        <span className="omnieff-effort-head-meta">
          <span className="omnieff-effort-current">{effortName}</span>
          {availableSkins.length >= 2 ? (
            <button
              type="button"
              className="omnieff-skin-switch"
              aria-label={tr('skin.switchAriaLabel', { name: activeSkinLabel })}
              title={tr('skin.switchAriaLabel', { name: activeSkinLabel })}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation()
                cycleThumbSkin()
              }}
            >
              {activeSkinLabel}
            </button>
          ) : null}
        </span>
      </div>
      <div className="omnieff-effort-row">
      <div
        className="omnieff-effort-slider"
        data-top={isTop ? 'true' : undefined}
        data-zero={progress <= 0 ? 'true' : undefined}
        data-chibi-pace={chibiPace}
        data-thumb-skin={activeSkin.id}
        style={style}
      >
        <div className="omnieff-effort-track" aria-hidden="true" />
        <div className="omnieff-effort-fx" aria-hidden="true">
          <canvas ref={canvasRef} className="omnieff-effort-canvas" />
          <span className="omnieff-effort-flare" />
        </div>
        <div className="omnieff-effort-ticks" aria-hidden="true">
          {Array.from({length: count}, (_, index) => (
            <span
              key={levels[index]?.id ?? index}
              className="omnieff-effort-tick"
              data-active={index <= currentIndex ? 'true' : undefined}
              style={{left: `${count === 1 ? 50 : (index / (count - 1)) * 100}%`}}
            />
          ))}
        </div>
        <input
          ref={inputRef}
          className="omnieff-effort-input"
          type="range"
          disabled={retainedOnly}
          min="0"
          max={count - 1}
          step="0.01"
          value={shownPreview}
          // Keep the range focusable while our own commit is in flight: disabling it
          // blurs the official menu root, whose onBlur closes the whole menu.
          aria-disabled={busy ? 'true' : undefined}
          aria-label={tr('effort.ariaLabel')}
          aria-valuetext={effortName}
          onChange={(event) => {
            if (locked || committingRef.current) return
            showPointerPreview(Number(event.currentTarget.value))
          }}
          onPointerDown={(event) => {
            event.preventDefault()
            // 不 focus：pointer 拖动不需要焦点，避免 WKWebView 对 range input
            // 误判 :focus-visible 给 knob 画 outline 框（2026-08-18）。
            beginDragging(event.currentTarget, event.pointerId, event.clientX)
          }}
          onPointerMove={(event) => moveDragging(event.currentTarget, event.pointerId, event.clientX)}
          onPointerUp={(event) => {
            // Pointer dragging deliberately avoids stealing focus; return focus on release
            // so the same control remains reachable with Arrow/Home/End afterwards.
            try { event.currentTarget.focus({preventScroll: true}) } catch { /* focus is optional */ }
            stopDragging(event.currentTarget, event.pointerId, event.clientX)
          }}
          onPointerCancel={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
            rollback()
          }}
          onBlur={(event) => stopDragging(event.currentTarget)}
          onKeyDown={onKeyDown}
        />
        <span className="omnieff-effort-knob" aria-hidden="true">{customThumbNode}</span>
      </div>
      {continuousQuality !== undefined && sessionId !== undefined ? <ContinuousQualityButton sessionId={sessionId} face={continuousQuality} t={tr} sliderBusy={dragging || committing} /> : null}
      </div>
      <div className="omnieff-effort-endpoints" aria-hidden="true">
        <span>{tr('effort.rangeLow')}</span>
        <span>{tr('effort.rangeHigh')}</span>
      </div>
      {error === null ? null : <span className="omnieff-effort-sr" role="status">{error}</span>}
    </div>
  )
}

type ChatChromeState = "chat" | "work" | "unavailable"

function useChatBodyGate(): ChatChromeState {
  const read = (): ChatChromeState => {
    const mode = document.body.dataset.omniwc
    if (mode === "unavailable") return "unavailable"
    return useChatReadOnlySeat(mode) ? "chat" : "work"
  }
  const [chat, setChat] = useState(read)
  useEffect(() => {
    const observer = new MutationObserver(() => setChat(read()))
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-omniwc'] })
    setChat(read())
    return () => observer.disconnect()
  }, [])
  return chat
}

function ChatReadOnlySeat({ sessionId, t }: { readonly sessionId: SessionId; readonly t?: EffortSliderTranslate }) {
  const tr = t ?? defaultEffortSliderTranslate
  const [snapshot, setSnapshot] = useState<ReturnType<typeof parseChatRouteSnapshot> | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const acceptedRef = useRef<ReturnType<typeof parseChatRouteSnapshot>>(undefined)

  useEffect(() => {
    let alive = true
    let loading = false
    let sequence = 0
    const requests = new Set<AbortController>()
    setSnapshot(null)
    setStatus('loading')
    acceptedRef.current = undefined
    const refresh = async (): Promise<void> => {
      if (!alive || loading) return
      loading = true
      const current = ++sequence
      const controller = new AbortController()
      requests.add(controller)
      const timeout = window.setTimeout(() => controller.abort(), CHAT_ROUTE_REQUEST_TIMEOUT_MS)
      if (acceptedRef.current === undefined) setStatus('loading')
      try {
        const response = await fetch(chatRouteUrl(sessionId), {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const next = parseChatRouteSnapshot(await response.json(), sessionId)
        if (next === undefined) throw new Error('invalid chat route snapshot')
        if (alive && current === sequence) {
          if (!chatRouteSnapshotCanReplace(acceptedRef.current, next)) {
            if (acceptedRef.current !== undefined) setSnapshot(acceptedRef.current)
            setStatus(acceptedRef.current === undefined ? 'unavailable' : 'ready')
          } else {
            acceptedRef.current = next
            setSnapshot(next)
            setStatus('ready')
          }
        }
      } catch {
        if (alive && current === sequence) {
          acceptedRef.current = undefined
          setSnapshot(null)
          setStatus('unavailable')
        }
      } finally {
        window.clearTimeout(timeout)
        requests.delete(controller)
        loading = false
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 2_000)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      sequence += 1
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      for (const controller of requests) controller.abort()
      requests.clear()
    }
  }, [sessionId])

  const route = snapshot?.status === 'planned'
    ? snapshot.planned
    : snapshot?.status === 'resolved'
      ? snapshot.resolved
      : undefined
  // 区分两种「没有路由」（2026-09-14 修）：
  //  - 服务端 status='unavailable' = **还没有路由决策**（空会话必然如此）——
  //    这是**正常状态**，语义就是「跟随默认」；此前一并写成「不可用」，
  //    把正常说成了故障（Windows 那条误报的直接来源）；
  //  - 客户端 status='unavailable' = 取不到/解析失败——**这才是真异常**。
  const model = status === 'loading'
    ? tr('chat.status.loading')
    : status === 'unavailable'
      ? tr('chat.status.failed')
      : snapshot?.status === 'stale'
        ? tr('chat.status.stale')
        : snapshot?.status === 'unavailable'
          ? tr('chat.status.followDefault')
          : route === undefined
            ? tr('chat.status.failed')
            : `${route.provider}/${route.model}`
  const effort = route?.effort === '' ? tr('chat.effort.unspecified') : route?.effort
  const phase = snapshot?.status === 'planned'
    ? tr('chat.phase.planned')
    : snapshot?.status === 'resolved'
      ? snapshot.routeKind === 'explicit'
        ? tr('chat.phase.sessionOverride')
        : snapshot.routeKind === 'fallback'
          ? tr('chat.phase.fallback')
          : snapshot.routeKind === 'host-default'
            ? tr('chat.phase.appDefault')
            : tr('chat.phase.inherited')
      : snapshot?.status === 'stale'
        ? tr('chat.phase.stale')
        : undefined
  const detail = [phase, effort].filter((item): item is string => item !== undefined).join(' · ')
  const title = detail === '' ? model : `${model} · ${detail}`
  return (
    <div
      className="omnieff-chat-readonly"
      data-chat-readonly="true"
      data-chat-route-status={status === 'ready' ? snapshot?.status ?? status : status}
      role="status"
      aria-label={tr('chat.ariaLabel', { title })}
      title={title}
    >
      <span className="omnieff-model-name">{model}</span>
      {detail === '' ? null : <span className="omnieff-model-effort">{detail}</span>}
    </div>
  )
}

interface TeamModeBinding {
  /** Whether the official agentTeams remote is reachable right now. */
  readonly available: () => boolean
  readonly subscribe: (listener: () => void) => () => void
  /** Save the Team selection through the official agentTeams remote. */
  readonly select: (enabled: boolean) => Promise<string | null>
  /** Called by the mounted row that owns this binding; an in-use binding is never evicted. */
  readonly retain?: () => void
  /** Called when that row unmounts; the binding becomes an idle cache entry again. */
  readonly release?: () => void
}

/**
 * Idle session bindings a long-lived Client keeps. A mounted row retains its own binding, so this cap
 * only bounds sessions nobody is using: a history of 257 sessions cannot grow the map without limit,
 * and an open Team switch can never lose the binding it subscribed to.
 */
export const TEAM_MODE_BINDING_CACHE_LIMIT = 64

interface TeamModeBindingEntry {
  readonly key: string
  binding: TeamModeBinding
  refs: number
}

/**
 * Session-keyed binding cache with an idle-only LRU bound.
 *
 * Map insertion order is the LRU order (oldest first); `touch` re-inserts at the young end and `trim`
 * only removes `refs === 0` entries. The size may therefore exceed the limit while that many rows are
 * mounted, which is the correct trade: evicting an in-use binding would hand the same session two live
 * bindings and lose the one the switch subscribed to. Exported so the focused test can pin the bound and
 * the in-use guarantee without mounting the whole slot.
 */
export class TeamModeBindingCache {
  private readonly entries = new Map<string, TeamModeBindingEntry>()

  constructor(private readonly limit: number = TEAM_MODE_BINDING_CACHE_LIMIT) {}

  get size(): number {
    return this.entries.size
  }

  /** Return the cached binding for a session, creating and trimming one when it is absent. */
  for(sessionId: string, create: () => TeamModeBinding): TeamModeBinding {
    const key = String(sessionId)
    const cached = this.entries.get(key)
    if (cached !== undefined) {
      this.touch(cached)
      return cached.binding
    }
    const entry: TeamModeBindingEntry = {
      key,
      refs: 0,
      binding: {
        ...create(),
        retain: () => this.retain(entry),
        release: () => this.release(entry),
      },
    }
    this.entries.set(key, entry)
    this.trim()
    return entry.binding
  }

  /** Drop every binding; the contribution's owner calls this when it is disposed. */
  clear(): void {
    this.entries.clear()
  }

  private retain(entry: TeamModeBindingEntry): void {
    entry.refs += 1
    const current = this.entries.get(entry.key)
    // A render can hold a binding the cache evicted before React ran the mount effect; re-admit it so
    // the row that is now using it is protected from the next trim. If a newer binding already owns the
    // slot, keep the detached one usable but never let it replace the current cache entry.
    if (current === undefined) this.entries.set(entry.key, entry)
    else if (current !== entry) return
    this.touch(entry)
    this.trim()
  }

  private release(entry: TeamModeBindingEntry): void {
    entry.refs = Math.max(0, entry.refs - 1)
    this.trim()
  }

  private touch(entry: TeamModeBindingEntry): void {
    this.entries.delete(entry.key)
    this.entries.set(entry.key, entry)
  }

  private trim(): void {
    if (this.entries.size <= this.limit) return
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.limit) break
      if (entry.refs === 0) this.entries.delete(key)
    }
  }
}

interface ModelSeatProps {
  readonly renderFactorySlot?: (key: 'settings.section.view', props: { id: string; close: () => void }, options: { fallback: ReactNode }) => ReactNode
  readonly locked: boolean
  readonly sessionId: SessionId
  /** Effort slider copy seat; absent only in standalone renders without a locale service. */
  readonly t?: EffortSliderTranslate
  readonly bind: () => ModelDirectory | undefined
  readonly loadCatalog: () => Promise<{ groups: readonly CatalogGroup[]; error?: string }>
  readonly selectRemote: (selection: ModelSelection) => Promise<{ ok: boolean; error?: string }>
  /** Mount hooks consumed by the official menu when it supports detail panes. */
  readonly useMobile?: () => boolean
  readonly useDocumentPortal?: () => React.FC<{ readonly children?: ReactNode }>
  /** Standard session projection/hook face supplied by the slot runtime. */
  readonly useProjection?: (name: 'agentTeam' | 'modelSelection') => { readonly enabled?: boolean; readonly lastUsed?: unknown } | undefined
  readonly useSession?: (selector: (snapshot: { readonly subagent?: unknown; readonly blank?: boolean; readonly promptAttempted?: boolean; readonly running?: boolean }) => unknown) => unknown
  readonly useSessions?: (selector: (state: { readonly byId?: Record<string, { readonly origin?: string; readonly blank?: boolean }> }) => unknown) => unknown
  /** Live binding to the official agentTeams remote; it may arrive after modelDirectories. */
  readonly teamMode?: TeamModeBinding
  /** Direct test/fallback face; production uses teamMode so a late remote is visible. */
  readonly selectTeamMode?: (enabled: boolean) => Promise<string | null>
  /** Read-only slot ledger used to put the official ModelSelect and its child entries back. */
  readonly slotHost?: SlotHost
  /** Context-scoped extension registry exposed via Cordis `omnisurgeEffortSeat`. */
  readonly seatRegistry?: SliderSeatRegistry
  /** ADR-169：持续质量模式的 per-session 开关面（∞ 按钮）。 */
  readonly continuousQuality?: ContinuousQualityFace
  /** Optional model classification filter; absent means every catalog model stays visible. */
  readonly modelFilter?: ModelFilterFace
}

function ModelSeat(props: ModelSeatProps) {
  const t = props.t ?? defaultEffortSliderTranslate
  const mode = useChatBodyGate()
  if (mode === "unavailable") return <span className="omni-ui-heroChip" role="status">{t('chat.unavailable')}</span>
  return mode === "chat"
    ? <ChatReadOnlySeat sessionId={props.sessionId} t={t} />
    : <WorkModelSeat key={props.sessionId} {...props} t={t} />
}

export interface FallbackMenuPlacement {
  readonly left: number
  readonly right: number
  readonly width: number
  readonly bottom?: number
  readonly top?: number
}

/** Compute viewport-clamped fixed positioning for the fallback model menu on narrow viewports (<= 520px). */
export function computeFallbackMenuPlacement(
  triggerRect: { readonly left: number; readonly top?: number; readonly bottom?: number } | null | undefined,
  viewportWidth: number,
  viewportHeight?: number,
): FallbackMenuPlacement | null {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0 || viewportWidth > 520) return null
  const gutter = 12
  const flooredWidth = Math.floor(viewportWidth)
  const width = Math.min(312, Math.max(0, flooredWidth - gutter * 2))
  const maxLeft = Math.max(gutter, flooredWidth - gutter - width)
  const rawLeft = triggerRect !== null && triggerRect !== undefined && Number.isFinite(triggerRect.left) ? triggerRect.left : gutter
  const left = Math.min(Math.max(gutter, Math.round(rawLeft)), maxLeft)
  const right = left + width
  if (
    triggerRect !== null
    && triggerRect !== undefined
    && Number.isFinite(viewportHeight)
    && (viewportHeight as number) > 0
    && Number.isFinite(triggerRect.top)
    && Number.isFinite(triggerRect.bottom)
  ) {
    const vh = viewportHeight as number
    const topVal = triggerRect.top as number
    const bottomVal = triggerRect.bottom as number
    if (topVal === 0 && bottomVal === 0) {
      return { left, right, width, bottom: gutter }
    }
    if (topVal >= vh - bottomVal) {
      return { left, right, width, bottom: Math.max(gutter, Math.round(vh - topVal + 8)) }
    }
    return { left, right, width, top: Math.max(gutter, Math.round(bottomVal + 8)) }
  }
  return { left, right, width, bottom: gutter }
}

function useFallbackMenuStyle(open: boolean, triggerRef: RefObject<HTMLButtonElement | null>): CSSProperties | undefined {
  const [placement, setPlacement] = useState<FallbackMenuPlacement | null>(null)
  useEffect(() => {
    if (!open) {
      setPlacement(null)
      return
    }
    const measure = () => {
      const rect = triggerRef.current?.getBoundingClientRect() ?? null
      setPlacement(computeFallbackMenuPlacement(rect, window.innerWidth, window.innerHeight))
    }
    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [open, triggerRef])
  if (placement === null) return undefined
  return {
    position: 'fixed',
    left: `${placement.left}px`,
    right: 'auto',
    width: `${placement.width}px`,
    ...(placement.bottom === undefined ? {} : { bottom: `${placement.bottom}px`, top: 'auto' }),
    ...(placement.top === undefined ? {} : { top: `${placement.top}px`, bottom: 'auto' }),
  }
}

function getMenuFocusables(menu: HTMLElement | null): HTMLElement[] {
  if (menu === null) return []
  return Array.from(menu.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]):not([type="search"])'))
}

function getPrimaryMenuFocusTarget(menu: HTMLElement | null): HTMLElement | undefined {
  const focusables = getMenuFocusables(menu)
  return focusables.find((el) => !el.classList.contains('omnieff-skin-switch')) ?? focusables[0]
}

function useRestoreMenuFocusAfterLoadError(open: boolean, modelsOpen: boolean, loadError: string | null, menuRef: RefObject<HTMLDivElement | null>): void {
  const previousError = useRef<string | null>(null)
  useEffect(() => {
    const wasError = previousError.current !== null
    previousError.current = loadError
    if (!open || !modelsOpen || !wasError || loadError !== null) return
    const menu = menuRef.current
    if (menu === null) return
    const active = document.activeElement
    if (active instanceof HTMLElement && menu.contains(active)) return
    // Only recover focus when it was actually lost (body/null) or the old Retry button was detached. If the
    // user has deliberately tabbed to another live control outside the menu, do not pull focus back.
    if (active instanceof HTMLElement && active !== document.body && active.isConnected) return
    // The retry button that owned focus disappears on a successful load. Put focus back in the still-open
    // menu so Esc and the menu's arrow-key navigation keep working; do not send it to the body.
    getPrimaryMenuFocusTarget(menu)?.focus({ preventScroll: true })
  }, [open, modelsOpen, loadError, menuRef])
}

function useMenuFocusManagement(open: boolean, modelsOpen: boolean, menuRef: RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    if (!open) return
    const target = getPrimaryMenuFocusTarget(menuRef.current)
    if (target === undefined) return
    if (!menuRef.current?.contains(document.activeElement) || modelsOpen) {
      target.focus({ preventScroll: true })
    }
  }, [open, modelsOpen, menuRef])
}

function handleMenuKeyDown(
  event: ReactKeyboardEvent<HTMLDivElement>,
  menuRef: RefObject<HTMLDivElement | null>,
  onClose: (restoreFocus: boolean) => void,
): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    onClose(true)
    return
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
  const focusables = getMenuFocusables(menuRef.current)
  if (focusables.length === 0) return
  event.preventDefault()
  event.stopPropagation()
  if (event.key === 'Home') {
    focusables[0]?.focus({ preventScroll: true })
    return
  }
  if (event.key === 'End') {
    focusables[focusables.length - 1]?.focus({ preventScroll: true })
    return
  }
  const active = document.activeElement
  const currentIndex = active instanceof HTMLElement ? focusables.indexOf(active) : -1
  const step = event.key === 'ArrowDown' ? 1 : -1
  const nextIndex = currentIndex < 0
    ? (step > 0 ? 0 : focusables.length - 1)
    : (currentIndex + step + focusables.length) % focusables.length
  focusables[nextIndex]?.focus({ preventScroll: true })
}

function WorkModelSeat({ sessionId, locked, bind, renderFactorySlot, loadCatalog, selectRemote, ...rest }: ModelSeatProps) {
  const [controller, setController] = useState<ModelDirectory | undefined>(() => bind())

  useEffect(() => {
    if (controller !== undefined) return
    const tick = () => {
      const next = bind()
      if (next !== undefined) setController(next)
    }
    tick()
    const timer = window.setInterval(tick, 400)
    return () => window.clearInterval(timer)
  }, [bind, controller])

  const [settingsOpen, setSettingsOpen] = useState(false)
  const sections = useSlotEntries(renderFactorySlot ? rest.slotHost : undefined, 'settings.section', true)
  const hasModels = sections.some(section => section.options.id === 'models')
  const closeSettings = () => setSettingsOpen(false)
  const tr = rest.t ?? defaultEffortSliderTranslate
  const openModelSettings = renderFactorySlot && hasModels ? () => setSettingsOpen(true) : undefined
  return (
    <>
      {controller !== undefined
        ? <WorkModelReady controller={controller} sessionId={sessionId} locked={locked} {...rest} openModelSettings={openModelSettings} />
        : <WorkModelRemoteSeat sessionId={sessionId} locked={locked} loadCatalog={loadCatalog} selectRemote={selectRemote} {...rest} openModelSettings={openModelSettings} />}
      {settingsOpen && renderFactorySlot && (
        <Dialog open size="lg" title={tr('model.settings')} closeLabel={tr('toast.dismiss')} onClose={closeSettings}>
          {hasModels ? renderFactorySlot('settings.section.view', { id: 'models', close: closeSettings }, { fallback: tr('catalog.unavailable') })
            : tr('catalog.unavailable')}
        </Dialog>
      )}
    </>
  )
}

function useMenuDismiss(open: boolean, rootRef: RefObject<HTMLDivElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent) => {
      const target = event.target
      if (target instanceof Element && target.closest('dialog[open], dialog[data-open="true"], .omni-ui-confirmScrim') !== null) {
        return
      }
      if (!rootRef.current?.contains(target as Node)) close()
    }
    document.addEventListener('mousedown', closeOutside)
    return () => document.removeEventListener('mousedown', closeOutside)
  }, [close, open, rootRef])
}

type WorkModelRemoteSeatProps = {
  readonly openModelSettings?: () => void
  readonly locked: boolean
  readonly sessionId?: SessionId
  readonly loadCatalog: () => Promise<{ groups: readonly CatalogGroup[]; error?: string }>
  readonly selectRemote: (selection: ModelSelection) => Promise<{ ok: boolean; error?: string }>
  readonly t?: EffortSliderTranslate
} & Partial<Pick<ModelSeatProps, 'useProjection' | 'useSession' | 'useSessions' | 'teamMode' | 'selectTeamMode' | 'seatRegistry' | 'continuousQuality' | 'modelFilter' | 'slotHost'>>

function WorkModelRemoteSeat({
  openModelSettings,
  locked,
  slotHost,
  sessionId,
  loadCatalog,
  selectRemote,
  useProjection,
  useSession,
  useSessions,
  teamMode,
  selectTeamMode,
  seatRegistry,
  continuousQuality,
  modelFilter,
  t,
}: WorkModelRemoteSeatProps) {
  const tr = t ?? defaultEffortSliderTranslate
  const [open, setOpen] = useState(false)
  const [modelsOpen, setModelsOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [groups, setGroups] = useState<readonly CatalogGroup[]>([])
  const [loadedOnce, setLoadedOnce] = useState(false)
  const [current, setCurrent] = useState<ModelSelection | undefined>(undefined)
  const interceptLockRef = useRef(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const loadSeq = useRef(0)
  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    setModelsOpen(false)
    if (restoreFocus) {
      queueMicrotask(() => {
        const trigger = triggerRef.current
        if (trigger !== null && trigger.isConnected && !trigger.disabled) {
          trigger.focus({ preventScroll: true })
        }
      })
    }
  }, [])
  const dismiss = useCallback(() => close(false), [close])
  useMenuDismiss(open, rootRef, dismiss)
  useMenuFocusManagement(open, modelsOpen, menuRef)
  useRestoreMenuFocusAfterLoadError(open, modelsOpen, loadError, menuRef)
  const menuStyle = useFallbackMenuStyle(open, triggerRef)
  const busy = loading || selecting
  const hiddenModels = useModelFilterPredicate(modelFilter)
  const visibleGroups = React.useMemo(
    () => filterModelGroups(groups, hiddenModels, current === undefined ? [] : [current]),
    [groups, hiddenModels, current],
  )
  useEffect(() => {
    modelFilter?.observe?.(groups)
  }, [modelFilter, groups])
  const selectedGroup = current === undefined ? undefined : groups.find((group) => group.id === current.provider)
  const selectedModel = selectedGroup?.models.find((model) => model.id === current?.model)
  const modelLabel = selectedModel?.name ?? current?.model ?? tr('model.placeholder')
  const seat = useSeatEffortControl(seatRegistry, sessionId, current ?? null)
  const effortLabel = (() => {
    if (seat.control !== undefined) return seatEffortCaption(seat.control, tr) ?? null
    if (current?.reasoningEffort !== undefined) {
      const matched = selectedModel?.reasoning?.efforts?.find((level) => level.id === current.reasoningEffort)
      return matched?.name ?? levelName(current.reasoningEffort, tr)
    }
    return selectedModel === undefined ? null : tr('effort.default')
  })()
  const hasTeamBinding = teamMode !== undefined || selectTeamMode !== undefined
  const empty = !loading && loadedOnce && loadError === null && visibleGroups.every(group => !group.models.length)
  const extensions = useMenuExtensions(slotHost, { sessionId: sessionId ?? '', useProjection: useProjection ?? fallbackProjection,
    useSession: useSession ?? fallbackSession, useSessions: useSessions ?? fallbackSessions }, open, locked || selecting, dismiss, menuRef, tr)
  const sessionRunning = (useSession ?? fallbackSession)(
    (snapshot) => Boolean(snapshot && snapshot.running === true),
  ) === true
  const sessionHasHistory = (useSession ?? fallbackSession)(
    (snapshot) => Boolean(snapshot && (snapshot.blank === false || snapshot.promptAttempted === true || snapshot.running === true)),
  ) === true
  const summaryHasHistory = (useSessions ?? fallbackSessions)(
    (state) => Boolean(sessionId !== undefined && state?.byId?.[String(sessionId)]?.blank === false),
  ) === true
  const modelProj = (useProjection ?? fallbackProjection)('modelSelection')
  const effectiveHasHistory = Boolean(sessionHasHistory || summaryHasHistory || (modelProj && modelProj.lastUsed != null))

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const loaded = await loadCatalog()
      // Opening, closing and opening again can leave two requests in flight. Only the newest answer may
      // update the menu; an older failure must not overwrite a newer success.
      if (seq !== loadSeq.current) return
      setLoadedOnce(true)
      if (loaded.groups.length > 0 || loaded.error === undefined) {
        setGroups(loaded.groups)
      }
      if (typeof loaded.error === 'string' && loaded.error.length > 0) {
        setLoadError(loaded.error)
      } else {
        setLoadError(null)
      }
    } catch (cause) {
      if (seq !== loadSeq.current) return
      setLoadError(cause instanceof Error ? cause.message : tr('catalog.unavailable'))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [loadCatalog, tr])

  const choose = async (provider: string, model: string, defaultEffort?: string) => {
    const selection = {
      provider,
      model,
      ...(defaultEffort === undefined ? {} : { reasoningEffort: defaultEffort }),
    }
    if (seatRegistry !== undefined && sessionId !== undefined) {
      if (interceptLockRef.current) return
      interceptLockRef.current = true
      setSelecting(true)
      try {
        const intercepted = await seatRegistry.runSelectInterceptors({
          sessionId: String(sessionId),
          current,
          next: selection,
          hasHistory: effectiveHasHistory,
          sessionRunning,
          surface: 'remote',
          dismissMenu: () => close(false),
        })
        if (intercepted.handled) {
          if (intercepted.ok && !intercepted.cancelled) {
            setCurrent(selection)
            if (intercepted.closeMenu !== false) {
              close(false)
            }
          } else if (!intercepted.ok && !intercepted.notified) {
            toastPluginError(
              tr,
              intercepted.error === undefined
                ? tr('model.selectFailed')
                : tr('model.selectFailedWithError', { error: intercepted.error }),
            )
          }
          return
        }
      } finally {
        interceptLockRef.current = false
        setSelecting(false)
      }
    }
    setSelecting(true)
    try {
      const accepted = await selectRemote(selection)
      if (accepted.ok) {
        setCurrent(selection)
        close(false)
        return
      }
      toastPluginError(tr, accepted.error === undefined ? tr('model.selectFailed') : tr('model.selectFailedWithError', { error: accepted.error }))
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      toastPluginError(tr, message ? tr('model.selectFailedWithError', { error: message }) : tr('model.selectFailed'))
    } finally {
      setSelecting(false)
    }
  }

  return (
    <div ref={rootRef} className="omni-ui-tokens omnieff-model-root">
      <button
        ref={triggerRef}
        type="button"
        className="omnieff-model-trigger"
        aria-label={tr('model.ariaLabel', { model: modelLabel })}
        aria-haspopup="menu"
        aria-expanded={open}
        title={modelLabel}
        disabled={locked}
        onClick={() => {
          if (open) {
            close(false)
            return
          }
          setOpen(true)
          setModelsOpen(false)
          void load()
        }}
      >
        <span className="omnieff-model-name">{modelLabel}</span>
        <span className="omnieff-model-chevron" aria-hidden="true" />
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="omnieff-model-menu omni-ui-floatingSurface"
          role="menu"
          aria-label={tr('model.menuAriaLabel')}
          aria-busy={busy}
          style={menuStyle}
          onKeyDown={(event) => {
            if (event.target instanceof HTMLElement && event.target.matches('input[type=search]') && (event.key === 'Home' || event.key === 'End')) return
            handleMenuKeyDown(event, menuRef, extensions.content ? extensions.back : close)
          }}
        >
          {extensions.content ?? (modelsOpen ? (
            <div className="omnieff-model-pane">
              <button type="button" className="omnieff-model-back" onClick={() => setModelsOpen(false)}>
                <span aria-hidden="true">‹</span>
                <span>{tr('model.back')}</span>
              </button>
              {loadError === null ? null : (
                <div role="alert" className="omnieff-model-error">
                  <span>{tr('model.loadErrorBanner')}</span>
                  <button type="button" className="omnieff-model-retry" disabled={busy || locked} onClick={() => void load()}>
                    {tr('model.retry')}
                  </button>
                </div>
              )}
              {loading && visibleGroups.every((group) => group.models.length === 0) ? <div className="omnieff-model-status">{tr('model.loading')}</div> : null}
              {visibleGroups.map((group) => (
                <section key={group.id}>
                  <div className="omnieff-model-group-title">{group.name}</div>
                  {group.models.map((model) => {
                    const selected = current?.provider === group.id && current.model === model.id
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className="omnieff-model-option"
                        disabled={busy || locked}
                        onClick={() => void choose(group.id, model.id, model.reasoning?.defaultEffort)}
                      >
                        <span className="omnieff-model-option-copy">
                          <span className="omnieff-model-option-name">{extensions.label(group, model, selected)}</span>
                          {model.description === undefined ? null : (
                            <span className="omnieff-model-option-desc">{model.description}</span>
                          )}
                        </span>
                        <span className="omnieff-model-check" aria-hidden="true">{selected ? '✓' : ''}</span>
                      </button>
                    )
                  })}
                </section>
              ))}
              {!loading && loadError === null && visibleGroups.every((group) => group.models.length === 0) ? (
                <div className="omnieff-model-status">{tr('model.empty')}</div>
              ) : null}
            </div>
          ) : (
            <>
              {empty && openModelSettings && <div role="status" className="omnieff-recovery">{tr('model.none')}</div>}
              <button
                type="button"
                role="menuitem"
                className="omnieff-model-row"
                disabled={locked || selecting}
                onClick={() => {
                  if (empty && openModelSettings) { dismiss(); openModelSettings() }
                  else setModelsOpen(true)
                }}
              >
                <span className="omnieff-model-row-name">{empty && openModelSettings ? tr('model.settings') : modelLabel}</span>
                {empty && openModelSettings ? <span className="omnieff-model-row-effort">{tr('model.openSettings')}</span>
                  : effortLabel === null ? null : <span className="omnieff-model-row-effort">{effortLabel}</span>}
                <span className="omnieff-row-chevron" aria-hidden="true">›</span>
              </button>
              {hasTeamBinding && !extensions.ownsTeam ? (
                <TeamModeRow
                  sessionId={sessionId ?? ''}
                  locked={locked || selecting}
                  onDismiss={dismiss}
                  returnFocusTo={triggerRef}
                  useProjection={useProjection}
                  useSession={useSession}
                  useSessions={useSessions}
                  teamMode={teamMode}
                  selectTeamMode={selectTeamMode}
                  t={tr}
                />
              ) : null}
              {extensions.items}
            </>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function TeamModeRow({ sessionId, locked, onDismiss, returnFocusTo, useProjection, useSession, useSessions, teamMode, selectTeamMode, t }: Pick<ModelSeatProps, 'sessionId' | 't' | 'useProjection' | 'useSession' | 'useSessions' | 'teamMode' | 'selectTeamMode'> & { readonly locked: boolean; readonly onDismiss: () => void; readonly returnFocusTo?: RefObject<HTMLButtonElement | null> }) {
  const tr = t ?? defaultEffortSliderTranslate
  const addressed = useSession === undefined ? false : useSession(snapshot => snapshot.subagent !== null && snapshot.subagent !== undefined) === true
  const listed = useSessions === undefined ? false : useSessions(state => state.byId?.[sessionId]?.origin === 'subagent') === true
  const mode = useProjection === undefined ? undefined : useProjection('agentTeam')
  const selection = useProjection === undefined ? undefined : useProjection('modelSelection')
  const binding = teamMode ?? alwaysTeamMode
  const teamModeAvailable = useSyncExternalStore(binding.subscribe, binding.available)
  const select = teamMode === undefined ? selectTeamMode : binding.select
  const [pending, setPending] = useState(false)
  const confirmRef = useRef<ConfirmHandle | null>(null)
  // The idle cache may only evict bindings nobody is using. This row owns its binding for as long as it
  // is mounted; closing the menu (or losing the seat) releases it back to the idle LRU. Hooks run before
  // the early return below so a hidden switch keeps a stable hook order.
  useEffect(() => {
    teamMode?.retain?.()
    return () => { teamMode?.release?.() }
  }, [teamMode])
  useEffect(() => () => {
    confirmRef.current?.close()
    confirmRef.current = null
  }, [])
  if (addressed || listed || mode === undefined || !teamModeAvailable || select === undefined) return null
  const change = (enabled: boolean): Promise<void> => {
    setPending(true)
    return select(enabled).then(failure => {
      if (failure !== null) toastPluginError(tr, tr('team.saveFailed'))
    }, () => {
      toastPluginError(tr, tr('team.saveFailed'))
    }).finally(() => setPending(false))
  }
  const choose = (enabled: boolean) => {
    if (!enabled && selection !== undefined && (selection.lastUsed ?? null) !== null) {
      confirmRef.current?.close()
      confirmRef.current = showConfirm({
        title: tr('team.confirmDisableTitle'),
        text: tr('team.confirmDisableText'),
        cancelLabel: tr('team.cancel'),
        confirmLabel: tr('team.confirmDisable'),
        tone: 'danger',
        returnFocusTo: returnFocusTo?.current ?? null,
        onCancel: () => {
          confirmRef.current = null
          onDismiss()
        },
        onConfirm: () => {
          confirmRef.current = null
          // Keep the row mounted until the switch request settles; otherwise a failed team change loses
          // its pending state and the parent menu closes over a still-running write.
          void change(false).finally(onDismiss)
        },
      })
      return
    }
    void change(enabled)
  }
  return (
    <>
      <div className="omnieff-menu-separator" />
      <Switch className="omnieff-team-row" label={tr('team.switchLabel')} checked={mode.enabled === true} disabled={locked || pending || selection === undefined} onChange={event => choose(event.currentTarget.checked)} />
    </>
  )
}

type WorkModelReadyProps = {
  readonly openModelSettings?: () => void
  readonly controller: ModelDirectory
  readonly sessionId: SessionId
  readonly locked: boolean
  readonly slotHost?: SlotHost
  /** Effort slider copy seat; the official slot runtime supplies it from the locale namespace. */
  readonly t?: EffortSliderTranslate
} & Pick<ModelSeatProps, 'useMobile' | 'useDocumentPortal' | 'useProjection' | 'useSession' | 'useSessions' | 'teamMode' | 'selectTeamMode' | 'seatRegistry' | 'continuousQuality' | 'modelFilter'>

type RenderSlotOptions = { readonly entryKey?: string; readonly fallback?: ReactNode }

type SlotStandardProps = {
  readonly sessionId: SessionId
  readonly useProjection: NonNullable<ModelSeatProps['useProjection']>
  readonly useSession: NonNullable<ModelSeatProps['useSession']>
  readonly useSessions: NonNullable<ModelSeatProps['useSessions']>
}

const fallbackProjection: NonNullable<ModelSeatProps['useProjection']> = () => undefined
const fallbackSession: NonNullable<ModelSeatProps['useSession']> = () => false
const fallbackSessions: NonNullable<ModelSeatProps['useSessions']> = () => false
const alwaysTeamMode: TeamModeBinding = {
  available: () => true,
  subscribe: () => () => undefined,
  select: async () => null,
}

function useSlotEntries(host: SlotHost | undefined, key: string, winners: boolean): readonly SlotEntry[] {
  const read = useCallback(
    () => (host === undefined ? [] : winners ? host.entriesOfSlot(key) : host.entries(key)),
    [host, key, winners],
  )
  const [entries, setEntries] = useState<readonly SlotEntry[]>(() => read())
  useEffect(() => {
    const sync = () => setEntries(read())
    sync()
    return host === undefined ? () => undefined : host.subscribe(key, sync)
  }, [host, key, read])
  return entries
}

function renderSlotEntry(
  entry: SlotEntry,
  sessionId: SessionId,
  owner: Record<string, unknown>,
  host: SlotHost,
  standard: SlotStandardProps,
): ReactNode {
  if (typeof entry.component !== 'function') return null
  let injected: Record<string, unknown> = {}
  if (entry.inject !== undefined) {
    try {
      injected = entry.inject(String(sessionId))
    } catch {
      return null
    }
  }
  const t = entry.locale === undefined ? undefined : host.bindLocale(entry.locale)
  return React.createElement(entry.component as React.ComponentType<Record<string, unknown>>, {
    ...standard,
    ...injected,
    ...owner,
    ...(t === undefined ? {} : { t }),
  })
}

function renderSlotEntries(
  entries: readonly SlotEntry[],
  sessionId: SessionId,
  owner: Record<string, unknown>,
  host: SlotHost,
  standard: SlotStandardProps,
): ReactNode {
  return orderSlotEntries(entries).map((entry, index) => (
    <React.Fragment key={String(entry.options.id ?? entry.locale ?? 'entry') + ':' + index}>
      <OfficialSeatBoundary fallback={null} resetKey={entry}>
        {renderSlotEntry(entry, sessionId, owner, host, standard)}
      </OfficialSeatBoundary>
    </React.Fragment>
  ))
}

function EffortSliderOption({ controller, sessionId, seatRegistry, locked, t, continuousQuality }: { readonly controller?: ModelDirectory; readonly sessionId?: SessionId; readonly seatRegistry?: SliderSeatRegistry; readonly locked: boolean; readonly t?: EffortSliderTranslate; readonly continuousQuality?: ContinuousQualityFace }) {
  if (controller === undefined) return null
  return (
    <div className="omnieff-advanced">
      <EffortSlider directory={controller} sessionId={sessionId} seatRegistry={seatRegistry} locked={locked} t={t} continuousQuality={continuousQuality} />
    </div>
  )
}

interface OfficialSeatBoundaryProps {
  readonly fallback: ReactNode
  readonly children: ReactNode
  /** Changes when the official entry is replaced; a failed boundary then retries the new entry. */
  readonly resetKey?: unknown
}

interface OfficialSeatBoundaryState {
  readonly failed: boolean
}

let OfficialSeatBoundaryImplementation: React.ComponentType<OfficialSeatBoundaryProps> | undefined

/** A future official component change must degrade to the local menu, never take the seat down. */
function OfficialSeatBoundary(props: OfficialSeatBoundaryProps): ReactNode {
  // React.Component is a browser external; resolve it only when a real renderer
  // asks for the seat. The module-loader inspection fixture supplies a minimal
  // React stub without Component and must still be able to load the bundle.
  if (OfficialSeatBoundaryImplementation === undefined) {
    OfficialSeatBoundaryImplementation = class extends React.Component<OfficialSeatBoundaryProps, OfficialSeatBoundaryState> {
      state: OfficialSeatBoundaryState = { failed: false }

      static getDerivedStateFromError(): OfficialSeatBoundaryState {
        return { failed: true }
      }

      componentDidCatch(error: unknown): void {
        console.warn('[effort-slider] official ModelSelect rejected the seat entry; using the local menu', error)
      }

      componentDidUpdate(previous: OfficialSeatBoundaryProps): void {
        if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false })
      }

      render(): ReactNode {
        return this.state.failed ? this.props.fallback : this.props.children
      }
    }
  }
  const Boundary = OfficialSeatBoundaryImplementation
  return <Boundary {...props} />
}

function OfficialModelSeat(props: WorkModelReadyProps & { readonly slotHost: SlotHost }) {
  const { controller, sessionId, slotHost } = props
  const entries = useSlotEntries(slotHost, MODEL_SLOT, false)
  const official = entries.find(isOfficialModelEntry)
  const state = useSyncExternalStore(
    (notify) => controller.store.subscribe(notify),
    () => controller.store.getSnapshot(),
  )
  const currentChoice = state.current !== null && state.groups.some((group) => (
    group.id === state.current?.provider && group.models.some((model) => model.id === state.current?.model)
  ))
  // The official ModelSelect opens its model chooser directly when no
  // resolvable selection exists. Keep the existing full menu in that state so
  // the Team switch remains reachable; the official entry takes over as soon
  // as the current model is present in the loaded catalog.
  const fallback = <FallbackWorkModelReady {...props} />
  if (official === undefined || !currentChoice) return fallback
  return (
    <OfficialSeatBoundary key={String(official.options.id ?? official.locale ?? 'model') + ':' + String(sessionId)} fallback={fallback} resetKey={official}>
      <OfficialModelSeatBody {...props} entry={official} />
    </OfficialSeatBoundary>
  )
}

function OfficialModelSeatBody({ entry, controller, sessionId, locked, slotHost, useMobile, useDocumentPortal, useProjection, useSession, useSessions, seatRegistry, modelFilter, t: seatT }: WorkModelReadyProps & { readonly entry: SlotEntry; readonly slotHost: SlotHost }) {
  const original = controller.store
  const originalState = useSyncExternalStore(
    (notify) => original.subscribe(notify),
    () => original.getSnapshot(),
  )
  const hiddenModels = useModelFilterPredicate(modelFilter)
  const seat = useSeatEffortControl(seatRegistry, sessionId, originalState.current)
  const retainedEffort = seat.control === undefined
    ? originalState.retainedEffort
    : seatEffortCaption(seat.control, seatT ?? defaultEffortSliderTranslate)
  const strippedState = React.useMemo(() => ({ ...stripReasoning(originalState), retainedEffort }), [originalState, retainedEffort])
  const filteredState = React.useMemo(() => filterModelDirectoryState(strippedState, hiddenModels), [strippedState, hiddenModels])
  useEffect(() => {
    modelFilter?.observe?.(originalState.groups)
  }, [modelFilter, originalState.groups])
  const interceptLockRef = useRef(false)
  const interceptPendingRef = useRef<ModelSelection | null>(null)
  const pendingListenersRef = useRef<Set<() => void>>(new Set())
  const pendingSnapshotCacheRef = useRef<{
    base: ModelDirectoryState
    pending: ModelSelection
    snapshot: ModelDirectoryState
  } | null>(null)
  const setInterceptPending = useCallback((pending: ModelSelection | null) => {
    interceptPendingRef.current = pending
    if (pending === null) pendingSnapshotCacheRef.current = null
    for (const listener of pendingListenersRef.current) listener()
  }, [])
  const directory = React.useMemo(() => ({
    subscribe: (notify: () => void) => {
      pendingListenersRef.current.add(notify)
      const unsub = original.subscribe(notify)
      return () => {
        pendingListenersRef.current.delete(notify)
        unsub()
      }
    },
    getSnapshot: () => {
      const pending = interceptPendingRef.current
      if (pending === null) return filteredState
      const cached = pendingSnapshotCacheRef.current
      if (cached !== null && cached.base === filteredState && cached.pending === pending) {
        return cached.snapshot
      }
      const snapshot = { ...filteredState, pending, status: 'selecting' as const }
      pendingSnapshotCacheRef.current = { base: filteredState, pending, snapshot }
      return snapshot
    },
  }), [original, filteredState])
  const injected = React.useMemo<Record<string, unknown>>(() => {
    if (entry.inject === undefined) return {}
    try {
      return entry.inject(String(sessionId))
    } catch {
      return {}
    }
  }, [entry, sessionId])
  const t = React.useMemo(
    () => (entry.locale === undefined ? (key: string) => key : slotHost.bindLocale(entry.locale)),
    [entry.locale, slotHost],
  )
  const labelEntries = useSlotEntries(slotHost, MODEL_LABEL_SLOT, true)
  const teamIcons = useSlotEntries(entry.children?.[MODEL_TEAM_ICON_SLOT] ? slotHost : undefined, MODEL_TEAM_ICON_SLOT, true)
  const optionEntries = useSlotEntries(slotHost, MODEL_OPTIONS_SLOT, true)
  const paneEntries = useSlotEntries(entry.children?.[MODEL_PANE_SLOT] ? slotHost : undefined, MODEL_PANE_SLOT, true)
  const standard = React.useMemo<SlotStandardProps>(() => ({
    sessionId,
    useProjection: useProjection ?? fallbackProjection,
    useSession: useSession ?? fallbackSession,
    useSessions: useSessions ?? fallbackSessions,
  }), [sessionId, useProjection, useSession, useSessions])
  const sessionRunning = (useSession ?? fallbackSession)(
    (snapshot) => Boolean(snapshot && snapshot.running === true),
  ) === true
  const sessionHasHistory = (useSession ?? fallbackSession)(
    (snapshot) => Boolean(snapshot && (snapshot.blank === false || snapshot.promptAttempted === true || snapshot.running === true)),
  ) === true
  const summaryHasHistory = (useSessions ?? fallbackSessions)(
    (state) => Boolean(sessionId !== undefined && state?.byId?.[String(sessionId)]?.blank === false),
  ) === true
  const modelProj = (useProjection ?? fallbackProjection)('modelSelection')
  const effectiveHasHistory = Boolean(sessionHasHistory || summaryHasHistory || (modelProj && modelProj.lastUsed != null))
  const renderSlot = useCallback((key: string, owner?: Record<string, unknown>, opts?: RenderSlotOptions): ReactNode => {
    if (key === MODEL_LABEL_SLOT || key === MODEL_TEAM_ICON_SLOT || key === MODEL_PANE_SLOT) {
      const entry = key === MODEL_PANE_SLOT ? paneEntries.find(item => item.options.key === opts?.entryKey)
        : key === MODEL_TEAM_ICON_SLOT ? teamIcons[0] : labelEntries[0]
      return entry === undefined
        ? (opts?.fallback ?? null)
        : renderSlotEntry(entry, sessionId, owner ?? {}, slotHost, standard)
    }
    if (key === MODEL_OPTIONS_SLOT) {
      return renderSlotEntries(optionEntries, sessionId, owner ?? {}, slotHost, standard)
    }
    return opts?.fallback ?? null
  }, [labelEntries, teamIcons, optionEntries, paneEntries, sessionId, slotHost, standard])
  const select = useCallback(async (selection: ModelSelection) => {
    const state = original.getSnapshot()
    const group = state.groups.find((candidate) => candidate.id === selection.provider)
    const model = group?.models.find((candidate) => candidate.id === selection.model)
    const levels = model?.reasoning?.efforts ?? []
    let effort = selection.reasoningEffort
    if (levels.length > 0) {
      const sameRoute = state.current?.provider === selection.provider && state.current.model === selection.model
      const preferred = selection.reasoningEffort
        ?? (sameRoute ? state.current?.reasoningEffort : undefined)
        ?? model?.reasoning?.defaultEffort
      // Preserve the official directory semantics: when the target model has no
      // default effort and the caller did not choose one, omit the field rather
      // than silently forcing the first catalogue level.
      effort = preferred !== undefined && levels.some((level) => level.id === preferred)
        ? preferred
        : undefined
    } else {
      effort = undefined
    }
    const next = {
      ...selection,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    }
    if (seatRegistry !== undefined) {
      if (interceptLockRef.current) {
        return { ok: true, cancelled: true }
      }
      interceptLockRef.current = true
      setInterceptPending(next)
      try {
        const intercepted = await seatRegistry.runSelectInterceptors({
          sessionId: String(sessionId),
          current: state.current,
          next,
          hasHistory: effectiveHasHistory,
          sessionRunning,
          surface: 'official',
        })
        if (intercepted.handled) {
          if (intercepted.ok && !intercepted.cancelled && intercepted.reloadDirectory !== false) {
            await controller.load().catch(() => undefined)
          }
          if (!intercepted.ok) {
            if (intercepted.notified === true) return undefined
            return {
              ok: false,
              error: {
                code: 'INTERCEPT_FAILED',
                message: intercepted.error ?? (seatT ?? defaultEffortSliderTranslate)('model.selectFailed'),
              },
            }
          }
          return {
            ok: true,
            ...(intercepted.cancelled ? { cancelled: true } : {}),
          }
        }
      } finally {
        interceptLockRef.current = false
        setInterceptPending(null)
      }
    }
    const officialSelect = injected.select
    if (typeof officialSelect === 'function') {
      return (officialSelect as (value: ModelSelection) => Promise<unknown>)(next)
    }
    return controller.select(next)
  }, [original, injected, controller, sessionId, effectiveHasHistory, sessionRunning, seatRegistry, seatT])
  const load = useCallback(() => {
    const officialLoad = injected.load
    if (typeof officialLoad === 'function') {
      ;(officialLoad as () => void)()
      return
    }
    void controller.load().catch(() => undefined)
  }, [injected, controller])
  const resolveText = typeof injected.resolveText === 'function'
    ? injected.resolveText as (text: string) => string
    : (text: string) => text
  const available = injected.available !== false
  return React.createElement(entry.component as React.ComponentType<Record<string, unknown>>, {
    locked,
    available,
    directory,
    load,
    select,
    resolveText,
    t,
    useProjection: standard.useProjection,
    useMobile,
    useDocumentPortal,
    renderSlot,
  })
}

type MenuPane = { key: string; title: string }

// Both temporary menus consume the official parent's live child entries. Never register a competing child namespace.
function useMenuExtensions(host: SlotHost | undefined, standard: SlotStandardProps, open: boolean, locked: boolean,
  dismiss: () => void, menu: RefObject<HTMLDivElement | null>, tr: EffortSliderTranslate) {
  const entries = useSlotEntries(host, MODEL_SLOT, false)
  const parent = entries.find(isOfficialModelEntry)
  const labels = useSlotEntries(parent?.children?.[MODEL_LABEL_SLOT] ? host : undefined, MODEL_LABEL_SLOT, true)
  const options = useSlotEntries(host, MODEL_OPTIONS_SLOT, true)
  const panes = useSlotEntries(parent?.children?.[MODEL_PANE_SLOT] ? host : undefined, MODEL_PANE_SLOT, true)
  const [pane, setPane] = useState<MenuPane | null>(null)
  const detail = pane ? panes.find(item => item.options.key === pane.key) : undefined
  const hasPane = (key: string) => panes.some(item => item.options.key === key)
  const ownsTeam = Boolean(parent?.children?.[MODEL_PANE_SLOT])
  const extras = options.filter(item => item.options.id !== 'omnisurge-effort-slider' && (item.options.id !== 'agent-team' || hasPane('agent-team')))
  const active = pane && detail && open ? pane : null
  const returnKey = useRef<string | null>(null)
  useEffect(() => {
    if (active) {
      returnKey.current = active.key
      menu.current?.querySelector('button')?.focus({ preventScroll: true })
    } else {
      if (pane) setPane(null)
      if (open && returnKey.current) {
        const buttons = getMenuFocusables(menu.current)
        const previous = buttons.find(el => el.dataset.modelMenuPane === returnKey.current)
        const target = previous ?? buttons[0]
        target?.focus({ preventScroll: true })
      }
      returnKey.current = null
    }
  }, [active, pane, open, menu])
  const controls = { locked, dismiss, reportFailure: (message: string) => toastPluginError(tr, message) }
  const openPane = (next: MenuPane) => {
    if (hasPane(next.key)) setPane(next)
    else controls.reportFailure(tr('catalog.unavailable'))
  }
  const back = () => setPane(null)
  const { sessionId } = standard
  const content = active && detail && host ? (
    <div className="omnieff-model-pane" role="group" aria-label={active.title}>
      <button type="button" className="omnieff-model-back" onClick={back}>‹ {active.title}</button>
      {renderSlotEntries([detail], sessionId, controls, host, standard)}
    </div>
  ) : null
  const items = open && !active && host && extras.length ? (
    <div className="omnieff-extra-options">
      {renderSlotEntries(extras, sessionId, { ...controls, openPane }, host, standard)}
    </div>
  ) : null
  function label(group: CatalogGroup, model: CatalogGroup['models'][number], selected: boolean) {
    const entry = labels[0]
    if (!entry || !host) return model.name
    const owner = { provider: { id: group.id, name: group.name }, model, selected, placement: 'option' }
    return <OfficialSeatBoundary fallback={model.name} resetKey={entry}>
      {renderSlotEntry(entry, sessionId, owner, host, standard) ?? model.name}
    </OfficialSeatBoundary>
  }
  return { ownsTeam, content, items, label, back }
}

export function WorkModelReady(props: WorkModelReadyProps) {
  return props.slotHost === undefined
    ? <FallbackWorkModelReady {...props} />
    : <OfficialModelSeat {...props} slotHost={props.slotHost} />
}

function FallbackWorkModelReady({ controller, openModelSettings, sessionId, locked, slotHost, useProjection, useSession, useSessions, teamMode, selectTeamMode, seatRegistry, continuousQuality, modelFilter, t }: WorkModelReadyProps) {
  const tr = t ?? defaultEffortSliderTranslate
  const directory = controller.store
  const state = useSyncExternalStore(
    (notify) => directory.subscribe(notify),
    () => directory.getSnapshot(),
  )
  const fallbackStandard = React.useMemo<SlotStandardProps>(() => ({
    sessionId,
    useProjection: useProjection ?? fallbackProjection,
    useSession: useSession ?? fallbackSession,
    useSessions: useSessions ?? fallbackSessions,
  }), [sessionId, useProjection, useSession, useSessions])
  const sessionRunning = (useSession ?? fallbackSession)(
    (snapshot) => Boolean(snapshot && snapshot.running === true),
  ) === true
  const sessionHasHistory = (useSession ?? fallbackSession)(
    (snapshot) => Boolean(snapshot && (snapshot.blank === false || snapshot.promptAttempted === true || snapshot.running === true)),
  ) === true
  const summaryHasHistory = (useSessions ?? fallbackSessions)(
    (state) => Boolean(sessionId !== undefined && state?.byId?.[String(sessionId)]?.blank === false),
  ) === true
  const modelProj = (useProjection ?? fallbackProjection)('modelSelection')
  const effectiveHasHistory = Boolean(sessionHasHistory || summaryHasHistory || (modelProj && modelProj.lastUsed != null))
  const [open, setOpen] = useState(false)
  const [modelsOpen, setModelsOpen] = useState(false)
  const [loadBusy, setLoadBusy] = useState(false)
  const [intercepting, setIntercepting] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [cachedGroups, setCachedGroups] = useState<readonly CatalogGroup[]>(() => state.groups)
  const interceptLockRef = useRef(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const loadSeq = useRef(0)
  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoadBusy(true)
    try {
      const result = await controller.load() as Partial<ModelDirectoryState> | undefined
      // Same newest-request-wins rule as the remote menu: a stale rejected load must not put an old error
      // banner over a newer successful answer.
      if (seq !== loadSeq.current) return
      const snapshot = controller.store.getSnapshot()
      const nextGroups = Array.isArray(result?.groups) ? result.groups : snapshot.groups
      // `snapshot.error` can be a failed model *selection*, not a catalog read. Only the load answer
      // carries load semantics here; a rejected load is handled by the catch below.
      const nextError = typeof result?.error === 'string' && result.error.length > 0 ? result.error : null
      if (nextGroups.length > 0 || nextError === null || nextError === undefined) {
        setCachedGroups(nextGroups)
      }
      setLoadError(nextError ?? null)
    } catch (cause) {
      if (seq !== loadSeq.current) return
      setLoadError(cause instanceof Error ? cause.message : tr('catalog.unavailable'))
    } finally {
      if (seq === loadSeq.current) setLoadBusy(false)
    }
  }, [controller, tr])
  const select = useCallback(
    async (selection: ModelSelection) => {
      try {
        return remoteSelectAccepted(await controller.select(selection))
      } catch (error) {
        return {ok: false as const, error: error instanceof Error ? error.message : undefined}
      }
    },
    [controller],
  )
  const choice = currentModel(state)
  const seatEffort = useSeatEffortControl(seatRegistry, sessionId, state.current)
  const usingProviderSnapshot = seatEffort.provider !== null && seatEffort.control !== null && seatEffort.control !== undefined && seatEffort.control.efforts.length >= 2
  const levels = seatEffort.control !== undefined
    ? (usingProviderSnapshot ? seatEffort.control.efforts : [])
    : sliderLevels(state)
  const preferLocalizedLabels = usingProviderSnapshot && seatEffort.control?.preferLocalizedLabels !== false
  const effortName = (() => {
    if (seatEffort.control?.retainedOnly) return seatEffortCaption(seatEffort.control, tr) ?? tr('effort.default')
    const activeEffort = usingProviderSnapshot ? (seatEffort.control.currentEffort ?? state.current?.reasoningEffort) : state.current?.reasoningEffort
    const defaultEffort = usingProviderSnapshot ? seatEffort.control.defaultEffort : choice?.reasoning?.defaultEffort
    const index = effectiveEffortIndex(levels, activeEffort, defaultEffort)
    const level = index >= 0 ? levels[index] : undefined
    return level === undefined
      ? tr('effort.default')
      : resolveEffortDisplayName(level, level.id, tr, preferLocalizedLabels)
  })()
  const modelLabel = choice?.name ?? state.current?.model ?? tr('model.placeholder')
  const selecting = state.status === 'selecting' || intercepting
  const busy = loadBusy || state.status === 'loading' || selecting
  // A failed load may still have a usable last-good list; a successful empty load must show empty instead
  // of resurrecting that cache. `state.error` is also set by a failed model *selection*, so it must never
  // be treated as a catalog-load failure here.
  const displayGroups = loadError === null ? state.groups : state.groups.length > 0 ? state.groups : cachedGroups
  const hiddenModels = useModelFilterPredicate(modelFilter)
  const visibleDisplayGroups = React.useMemo(
    () => filterModelGroups(displayGroups, hiddenModels, [state.current, state.pending]),
    [displayGroups, hiddenModels, state.current, state.pending],
  )

  useEffect(() => {
    modelFilter?.observe?.(state.groups)
  }, [modelFilter, state.groups])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (state.groups.length > 0) setCachedGroups(state.groups)
  }, [state.groups])

  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    setModelsOpen(false)
    if (restoreFocus) {
      queueMicrotask(() => {
        const trigger = triggerRef.current
        if (trigger !== null && trigger.isConnected && !trigger.disabled) {
          trigger.focus({ preventScroll: true })
        }
      })
    }
  }, [])
  const dismiss = useCallback(() => close(false), [close])
  useMenuDismiss(open, rootRef, dismiss)
  useMenuFocusManagement(open, modelsOpen, menuRef)
  useRestoreMenuFocusAfterLoadError(open, modelsOpen, loadError, menuRef)
  const menuStyle = useFallbackMenuStyle(open, triggerRef)

  const chooseModel = async (provider: string, model: string, defaultEffort?: string) => {
    if (state.current?.provider === provider && state.current.model === model) {
      setModelsOpen(false)
      return
    }
    const selectionPayload = {
      provider,
      model,
      ...(defaultEffort === undefined ? {} : { reasoningEffort: defaultEffort }),
    }
    if (seatRegistry !== undefined) {
      if (interceptLockRef.current) return
      interceptLockRef.current = true
      setIntercepting(true)
      try {
        const intercepted = await seatRegistry.runSelectInterceptors({
          sessionId: String(sessionId),
          current: state.current,
          next: selectionPayload,
          hasHistory: effectiveHasHistory,
          sessionRunning,
          surface: 'fallback',
          dismissMenu: dismiss,
        })
        if (intercepted.handled) {
          if (intercepted.ok && !intercepted.cancelled) {
            if (intercepted.reloadDirectory !== false) {
              await controller.load().catch(() => undefined)
            }
            if (intercepted.closeMenu !== false) {
              setModelsOpen(false)
            }
          } else if (!intercepted.ok && !intercepted.notified) {
            toastPluginError(
              tr,
              intercepted.error === undefined
                ? tr('model.selectFailed')
                : tr('model.selectFailedWithError', { error: intercepted.error }),
            )
          }
          return
        }
      } finally {
        interceptLockRef.current = false
        setIntercepting(false)
      }
    }
    const accepted = await select(selectionPayload)
    if (accepted.ok) {
      setModelsOpen(false)
      return
    }
    toastPluginError(tr, accepted.error === undefined ? tr('model.selectFailed') : tr('model.selectFailedWithError', { error: accepted.error }))
  }

  const extensions = useMenuExtensions(slotHost, fallbackStandard, open, locked || selecting, dismiss, menuRef, tr)
  const [query, setQuery] = useState('')
  const loading = loadBusy || state.status === 'loading' || state.status === 'idle'
  const noChoices = visibleDisplayGroups.every(group => group.models.length === 0)
  const partialFailure = !choice && state.failures.some(item => item.id === state.current?.provider || noChoices)
  const failed = !loading && (loadError !== null || partialFailure || (state.status === 'error' && state.routable === null))
  const retryOnly = failed && noChoices && state.current !== null
  const settled = !failed && !loading && !selecting && !state.pending && state.routable !== null
  const empty = settled && noChoices
  const missing = settled && !empty && state.current !== null && !usingProviderSnapshot && !choice
  const notice = failed ? tr('model.failed') : empty ? tr('model.none') : missing ? tr('model.warning') : null
  const trigger = missing ? tr('model.stale') : empty ? tr('model.placeholder') : modelLabel
  const action = missing ? tr('model.replace') : empty && openModelSettings ? tr('model.openSettings')
    : retryOnly ? tr('model.reload') : choice && levels.length < 2 ? effortName : null
  const needle = query.trim().toLowerCase()
  const results = !modelsOpen || !needle ? visibleDisplayGroups : visibleDisplayGroups.map(group => ({ ...group,
    models: group.models.filter(model => [model.id, model.name, group.id, group.name].some(text => text.toLowerCase().includes(needle))),
  })).filter(group => group.models.length > 0)
  const openModels = () => {
    if (empty && openModelSettings) { dismiss(); openModelSettings(); return }
    if (retryOnly) { void load(); return }
    setQuery('')
    setModelsOpen(true)
  }

  return (
    <div ref={rootRef} className="omni-ui-tokens omnieff-model-root">
      <button
        ref={triggerRef}
        type="button"
        className={'omnieff-model-trigger' + (missing ? ' is-missing' : '')}
        aria-label={choice ? tr('model.triggerAriaLabel', { model: trigger, effort: effortName }) : notice ?? trigger}
        aria-haspopup="menu"
        aria-expanded={open}
        title={notice ?? (choice ? modelLabel + ' · ' + effortName : trigger)}
        disabled={locked}
        onClick={() => {
          if (open) close(false)
          else {
            setOpen(true)
            setModelsOpen(false)
            void load()
          }
        }}
      >
        <span className="omnieff-model-name">{trigger}</span>
        {choice || missing ? <span className="omnieff-model-effort">{missing ? tr('model.replace') : effortName}</span> : null}
        <span className="omnieff-model-chevron" aria-hidden="true" />
      </button>

      {open ? (
        <div
          ref={menuRef}
          className="omnieff-model-menu omni-ui-floatingSurface"
          role="menu"
          aria-label={tr('model.menuAriaLabel')}
          aria-busy={busy}
          style={menuStyle}
          onKeyDown={(event) => {
            if (event.target instanceof HTMLElement && event.target.matches('input[type=search]') && (event.key === 'Home' || event.key === 'End')) return
            handleMenuKeyDown(event, menuRef, extensions.content ? extensions.back : close)
          }}
        >
          {extensions.content ?? (modelsOpen ? (
            <div className="omnieff-model-pane">
              <button type="button" className="omnieff-model-back" onClick={() => setModelsOpen(false)}>
                <span aria-hidden="true">‹</span>
                <span>{tr('model.back')}</span>
              </button>
              {loadError === null ? null : (
                <div role="alert" className="omnieff-model-error">
                  <span>{tr('model.loadErrorBanner')}</span>
                  <button type="button" className="omnieff-model-retry" disabled={busy || locked} onClick={() => void load()}>
                    {tr('model.retry')}
                  </button>
                </div>
              )}
              {(loadBusy || state.status === 'loading') && visibleDisplayGroups.every((group) => group.models.length === 0) ? (
                <div className="omnieff-model-status">{tr('model.loading')}</div>
              ) : null}
              {visibleDisplayGroups.some(group => group.models.length > 0) && (
                <input type="search" className="omnieff-model-search" placeholder={tr('model.search')} aria-label={tr('model.search')}
                  value={query} onChange={event => setQuery(event.currentTarget.value)} />
              )}
              {needle && results.length === 0 ? <div className="omnieff-model-status">{tr('model.noResults')}</div> : null}
              {results.map((group) => (
                <section key={group.id}>
                  <div className="omnieff-model-group-title">{group.name}</div>
                  {group.models.map((model) => {
                    const selected = state.current?.provider === group.id && state.current.model === model.id
                    return (
                      <button
                        key={model.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className="omnieff-model-option"
                        disabled={busy || locked}
                        onClick={() => void chooseModel(group.id, model.id, model.reasoning?.defaultEffort)}
                      >
                        <span className="omnieff-model-option-copy">
                          <span className="omnieff-model-option-name">{extensions.label(group, model, selected)}</span>
                          {model.description === undefined ? null : (
                            <span className="omnieff-model-option-desc">{model.description}</span>
                          )}
                        </span>
                        <span className="omnieff-model-check" aria-hidden="true">{selected ? '✓' : ''}</span>
                      </button>
                    )
                  })}
                </section>
              ))}
              {!loading && !failed && noChoices ? (
                <div className="omnieff-model-status">{tr('model.empty')}</div>
              ) : null}
            </div>
          ) : (
            <>
              {notice ? (
                <div className="omnieff-recovery" role="status">
                  <svg width="16" height="16" viewBox="0 0 20 20" stroke="currentColor" fill="none" strokeWidth="1.7" aria-hidden="true">
                    <path d="M9 3Q10 1 11 3L18 16Q19 18 17 18H3Q1 18 2 16Z"/><path d="M10 7v5m0 1.7v1.7"/>
                  </svg>
                  {notice}
                  {failed && !retryOnly && (
                    <button type="button" className="omnieff-model-retry" disabled={busy || locked} onClick={() => void load()}>{tr('model.reload')}</button>
                  )}
                </div>
              ) : loading && !choice ? <div className="omnieff-model-status">{tr('model.loading')}</div>
                : choice || usingProviderSnapshot ? (
                  <div className="omnieff-advanced">
                    <EffortSlider directory={controller} sessionId={sessionId} seatRegistry={seatRegistry} locked={locked || busy} t={tr} continuousQuality={continuousQuality} />
                  </div>
                ) : null}
              {notice || levels.length >= 2 || (choice && continuousQuality) ? <div className="omnieff-menu-separator" /> : null}
              <button
                type="button"
                role="menuitem"
                className={'omnieff-model-row' + (action === null ? ' has-slider' : '')}
                disabled={locked || selecting}
                onClick={openModels}
              >
                <span className="omnieff-model-row-name" title={modelLabel}>{empty && openModelSettings ? tr('model.settings') : modelLabel}</span>
                {action === null ? null : <span className="omnieff-model-row-effort">{action}</span>}
                <span className="omnieff-row-chevron" aria-hidden="true">›</span>
              </button>
              {!extensions.ownsTeam && (
                <TeamModeRow sessionId={sessionId} locked={locked || selecting} onDismiss={dismiss} returnFocusTo={triggerRef} useProjection={useProjection} useSession={useSession} useSessions={useSessions} teamMode={teamMode} selectTeamMode={selectTeamMode} t={tr} />
              )}
              {extensions.items}
            </>
          ))}
        </div>
      ) : null}
    </div>
  )
}

interface SessionRemote {
  modelCatalog?: () => Promise<unknown>
  selectModel?: (request: { sessionId: SessionId } & ModelSelection) => Promise<unknown>
}

interface AgentTeamsRemote {
  setEnabled: (sessionId: SessionId, enabled: boolean) => Promise<{ ok: boolean; error?: { message?: string } }>
}

interface SlotRegistryFace {
  readonly entries: (key: string) => readonly unknown[]
  readonly entriesOfSlot: (key: string) => readonly unknown[]
  readonly subscribe: (key: string, listener: () => void) => () => void
}

interface LocaleFace {
  readonly bind: (namespace: string) => (key: string, vars?: Record<string, unknown>) => string
}

function createSlotHost(scope: unknown, root: unknown): SlotHost | undefined {
  const local = scope as { readonly slots: SlotRegistryFace; readonly locale?: LocaleFace }
  const top = root as { readonly locale?: LocaleFace }
  if (typeof local.slots.entries !== 'function' || typeof local.slots.entriesOfSlot !== 'function' || typeof local.slots.subscribe !== 'function') return undefined
  const locale = local.locale ?? top.locale
  return {
    entries: (key) => local.slots.entries(key) as readonly SlotEntry[],
    entriesOfSlot: (key) => local.slots.entriesOfSlot(key) as readonly SlotEntry[],
    subscribe: (key, listener) => local.slots.subscribe(key, listener),
    bindLocale: (namespace) => locale === undefined
      ? (key: string) => key
      : locale.bind(namespace),
  }
}

export function apply(ctx: ClientContext) {
  ctx.effect(() => ctx.locale.register(EFFORT_SLIDER_LOCALE_NS, { en, zh }), 'effort-slider: locale dictionaries')
  const t = ctx.locale.bind(EFFORT_SLIDER_LOCALE_NS)
  // Optional model-classification filter (a sibling client service). The face is always handed to
  // the seats; while no service is attached it reads a stable show-all predicate. The service can
  // mount late or withdraw, and withdrawal restores the unfiltered directory in the same turn.
  const modelFilterListeners = new Set<() => void>()
  let modelFilterService: ModelFilterFace | undefined
  let modelFilterHidden: ModelFilterPredicate = SHOW_ALL_MODEL_FILTER
  const announceModelFilter = () => { for (const listener of modelFilterListeners) listener() }
  const modelFilter: ModelFilterFace = {
    getSnapshot: () => modelFilterHidden,
    subscribe: (listener) => {
      modelFilterListeners.add(listener)
      return () => { modelFilterListeners.delete(listener) }
    },
    observe: (groups) => { modelFilterService?.observe?.(groups) },
  }
  if (typeof ctx.inject === 'function' && typeof ctx.get === 'function') {
    ctx.inject(['omnisurgeModelFilter'], (scope) => {
      const service = scope.get('omnisurgeModelFilter') as ModelFilterFace | undefined
      if (service === undefined) return
      modelFilterService = service
      modelFilterHidden = service.getSnapshot()
      const sync = () => {
        const next = service.getSnapshot()
        if (next === modelFilterHidden) return
        modelFilterHidden = next
        announceModelFilter()
      }
      const unsubscribe = service.subscribe(sync)
      announceModelFilter()
      return () => {
        unsubscribe()
        if (modelFilterService === service) {
          modelFilterService = undefined
          modelFilterHidden = SHOW_ALL_MODEL_FILTER
          announceModelFilter()
        }
      }
    })
  }
  ctx.effect(() => () => {
    modelFilterListeners.clear()
    modelFilterService = undefined
    modelFilterHidden = SHOW_ALL_MODEL_FILTER
  }, 'effort-slider: model filter listeners')
  // ADR-169：持续质量模式（omnisurgeAgentTeams 命名空间，晚到也可见）。
  const continuousQualityWire = { namespace: null as unknown }
  const continuousQuality = createContinuousQualityFace(continuousQualityWire)
  ctx.inject(['remote', 'remote.omnisurgeAgentTeams'], (scope) => {
    const namespace = scope.get('remote.omnisurgeAgentTeams') as unknown
    continuousQualityWire.namespace = namespace
    if (namespace !== null && namespace !== undefined) continuousQuality.refreshAll()
    return () => {
      if (continuousQualityWire.namespace === namespace) {
        continuousQualityWire.namespace = null
        continuousQuality.detach()
      }
    }
  })
  // The official agent-team Client plugin owns this Remote face. Read it through a declared inject
  // scope; the seat only presents the same projection and writes through the same endpoint. The
  // service can arrive after modelDirectories, so the binding reads the live variable at call time
  // and notifies the rendered switch when the service is attached or detached.
  let teamRemote: AgentTeamsRemote | undefined
  const teamModeListeners = new Set<() => void>()
  const teamModeBindings = new TeamModeBindingCache()
  const announceTeamMode = () => { for (const listener of teamModeListeners) listener() }
  ctx.inject(['remote', 'remote.agentTeams'], (scope) => {
    const service = scope.get('remote.agentTeams') as AgentTeamsRemote | undefined
    if (service === undefined) return
    teamRemote = service
    announceTeamMode()
    return () => {
      if (teamRemote === service) {
        teamRemote = undefined
        announceTeamMode()
      }
    }
  })
  // Bindings are session-keyed but must not accumulate for the lifetime of the Client. The cache keeps
  // only idle history bounded (TEAM_MODE_BINDING_CACHE_LIMIT); the row that is actually rendered retains
  // its binding, so the Team switch never loses the live face it subscribed to.
  const teamModeFor = (sessionId: SessionId): TeamModeBinding =>
    teamModeBindings.for(String(sessionId), () => ({
      available: () => teamRemote !== undefined,
      subscribe: (listener) => {
        teamModeListeners.add(listener)
        return () => teamModeListeners.delete(listener)
      },
      select: async (enabled: boolean) => {
        const service = teamRemote
        if (service === undefined) return t('team.unavailable')
        try {
          const result = await service.setEnabled(sessionId, enabled)
          return result.ok ? null : (result.error?.message ?? t('team.saveFailedShort'))
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      },
    }))
  // rc.2's official model-selection plugin publishes modelDirectories from its own apply; a sibling
  // client can be mounted before that service exists. Wait for the service instead of reading once at
  // mount, otherwise the seat silently never registers. If the service never appears, no registration
  // happens and the official model seat stays in charge.
  ctx.inject(['modelDirectories'], (scope) => {
    const modelDirectories = scope.get('modelDirectories') as ModelDirectoryResolver | undefined
    if (modelDirectories === undefined) return
    const sessionRemote = scope.get('remote.session') as SessionRemote | undefined
    const slotHost = createSlotHost(scope, ctx)
    const bindDirectory = (sessionId: SessionId) => tryDirectoryFor((id) => modelDirectories.directoryFor(id), sessionId)
    const initialSkinId = readThumbSkinPreference()
    const registry = createEffortSeatRegistry(initialSkinId)
    let appearanceSvc: SliderAppearanceService | undefined
    let themeConfig: AppearanceThemeConfig | null = null
    let disposed = false
    const themeListeners = new Set<() => void>()
    const syncAppearance = () => {
      const snapshot = appearanceSvc?.getSnapshot()
      const next = snapshot?.loaded && snapshot.available ? snapshot.config : null
      if (next) {
        const id = next.surfaces.effortSliderThumb
        registry.setActiveThumbSkinId(id)
        if (readThumbSkinPreference() !== id) writeThumbSkinPreference(id)
      }
      if (themeConfig === next) return
      themeConfig = next
      themeListeners.forEach(listener => listener())
    }
    const theme: NonNullable<SliderSeatRegistry['theme']> = {
      getSnapshot: () => themeConfig,
      subscribe(listener) {
        themeListeners.add(listener)
        return () => { themeListeners.delete(listener) }
      },
      selectSkin(id) {
        const service = appearanceSvc
        const snapshot = service?.getSnapshot()
        if (!service || !snapshot?.loaded || !snapshot.available || !snapshot.remoteReady) {
          registry.setActiveThumbSkinId(id)
          return
        }
        // An available theme is authoritative; only a confirmed write changes the seat.
        void service.update({ surfaces: { effortSliderThumb: id } }).then(result => {
          if (disposed || appearanceSvc !== service) return
          syncAppearance()
          if (!result.ok) showToast({text: t('skin.saveFailed'), tone: 'danger', closeLabel: t('toast.dismiss')})
        })
      },
    }
    const seatRegistry = Object.assign(registry, { theme })
    scope.inject(['omnisurgeAppearance'], inner => {
      const service = (typeof inner.get === 'function' ? inner.get('omnisurgeAppearance') : (inner as unknown as { omnisurgeAppearance?: unknown }).omnisurgeAppearance) as SliderAppearanceService | undefined
      if (!service) return
      appearanceSvc = service
      const unsubscribe = service.subscribe(syncAppearance)
      syncAppearance()
      return () => { unsubscribe(); appearanceSvc = undefined; syncAppearance() }
    })
    for (const skin of BUILTIN_THUMB_SKINS) {
      seatRegistry.service.registerThumbSkin(skin)
    }
    let lastPersistedSkinId = seatRegistry.getActiveThumbSkinId()
    const unsubSkinPersist = seatRegistry.subscribe(() => {
      const nextSkinId = seatRegistry.getActiveThumbSkinId()
      if (nextSkinId !== lastPersistedSkinId) {
        lastPersistedSkinId = nextSkinId
        writeThumbSkinPreference(nextSkinId)
      }
    })
    ;(scope as unknown as { provide?: (name: string, value: unknown) => void }).provide?.(EFFORT_SEAT_SERVICE, {
      ...seatRegistry.service,
      setActiveThumbSkinId(skinId: string) {
        if (typeof skinId === 'string' && skinId.trim()) theme.selectSkin(skinId.trim())
      },
    })
    scope.effect(() => () => {
      disposed = true
      themeListeners.clear()
      unsubSkinPersist()
      seatRegistry.clear()
    }, 'effort-slider: seat registry')

    // The official ModelSelect parent entry declares this list slot. Our
    // contribution is an ordinary child entry, not a second parent seat.
    scope.slots.inject(MODEL_OPTIONS_SLOT, () =>
      scope.slots.register(
        {
          name: MODEL_OPTIONS_SLOT,
          id: 'omnisurge-effort-slider',
          order: -10,
          registrant: '@omnisurge/dsh-effort-slider',
          locale: EFFORT_SLIDER_LOCALE_NS,
          inject: (sessionId: SessionId) => ({ controller: bindDirectory(sessionId), sessionId, seatRegistry, t, continuousQuality, modelFilter }),
        },
        EffortSliderOption,
      ),
    )

    scope.effect(() => {
      injectStyles()
      const style = document.createElement('style')
      style.dataset.plugin = 'dsh-effort-slider'
      style.textContent = CSS
      document.head.appendChild(style)
      return () => style.remove()
    }, 'effort-slider: styles')

    // The binding cache is plugin-scoped memory: when this contribution goes away, its idle history and
    // its listener set go with it instead of outliving the slot owner.
    scope.effect(() => () => {
      teamModeBindings.clear()
      teamModeListeners.clear()
    }, 'effort-slider: team mode bindings')

    scope.slots.inject(SLOT, () =>
      scope.slots.register(
        {
          name: SLOT,
          // Above the official ModelSelect (priority 0) so the suite can
          // provide the effort wrapper, but below the official
          // experimental-liveshare ViewerModelSeat (-10) so viewer sessions
          // keep their read-only seat.
          priority: -1,
          registrant: '@omnisurge/dsh-effort-slider',
          locale: EFFORT_SLIDER_LOCALE_NS,
          inject: (sessionId: SessionId) => ({
            sessionId,
            t,
            bind: () => bindDirectory(sessionId),
            slotHost,
            loadCatalog: async () => {
              if (sessionRemote?.modelCatalog === undefined) return { groups: [], error: t('catalog.unavailable') }
              try {
                return unwrapCatalog(await sessionRemote.modelCatalog(), t('catalog.unavailable'))
              } catch (error) {
                return { groups: [], error: error instanceof Error ? error.message : t('catalog.unavailable') }
              }
            },
            selectRemote: async (selection: ModelSelection) => {
              if (sessionRemote?.selectModel === undefined) return { ok: false, error: t('model.channelUnavailable') }
              try {
                return remoteSelectAccepted(await sessionRemote.selectModel({ sessionId, ...selection }))
              } catch (error) {
                return { ok: false, error: error instanceof Error ? error.message : undefined }
              }
            },
            // The live binding hides the switch until the official owner is reachable and makes a
            // late-mounted remote visible without re-registering the seat.
            teamMode: teamModeFor(sessionId),
            seatRegistry,
            continuousQuality,
            modelFilter,
          }),
        },
        ModelSeat,
      ),
    )
  })
}
