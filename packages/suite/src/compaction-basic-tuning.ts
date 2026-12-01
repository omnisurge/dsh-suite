/** Small-window detection and minimal override tuning for @deepseek-ai/dsh-compaction-basic (ADR-128). */
import type {
  CompactionBasicApplyResult,
  CompactionBasicEffectiveConfig,
  CompactionBasicStatus,
  CompactionModelCatalog,
  CompactionModelOption,
  CompactionModelProviderGroup,
} from './types.js';
export type {
  CompactionBasicApplyResult,
  CompactionBasicEffectiveConfig,
  CompactionBasicStatus,
  CompactionModelCatalog,
  CompactionModelOption,
  CompactionModelProviderGroup,
} from './types.js';

export const COMPACTION_BASIC_PACKAGE = '@deepseek-ai/dsh-compaction-basic';
export const AGENT_PRESET_PACKAGE = '@deepseek-ai/dsh-agent-preset';
export const SMALL_WINDOW_THRESHOLD = 131072;
const LEGACY_SMALL_WINDOW_PRESET = Object.freeze({
  thresholdRatio: 0.70,
  maxTokens: 4096,
  headroomTokens: 16384,
});
export const SMALL_WINDOW_PRESET = Object.freeze({
  thresholdRatio: 0.70,
  maxTokens: 6144,
  headroomTokens: 16384,
});

export interface ConfigEditorEntryLike {
  readonly id?: string;
  readonly options?: {
    readonly id?: string;
    readonly name?: string;
    readonly disabled?: boolean;
    readonly config?: Record<string, unknown>;
  };
}

export interface ConfigEditorLayerLike {
  readonly entry: ConfigEditorEntryLike;
  readonly inherited?: Record<string, unknown> | null;
  readonly override?: Record<string, unknown> | null;
}

export interface ConfigEditorLike {
  configuration(): readonly ConfigEditorLayerLike[];
  edit(
    entry: ConfigEditorEntryLike,
    updater: (
      current: Record<string, unknown>,
      inherited?: Record<string, unknown> | null,
    ) => Record<string, unknown>,
  ): Promise<void> | void;
}

export interface CompactionBasicTuningDeps {
  readonly configEditor?: ConfigEditorLike | null;
  readonly agents?: { list(): Iterable<unknown> } | null;
  readonly agentPresets?: {
    readonly defaultId?: string;
    serviceFor?(agent: unknown, name: string): unknown;
  } | null;
  readonly agentDefaultModel?: {
    currentSelection?(): { readonly provider?: unknown; readonly model?: unknown } | undefined;
    defaultSelection?(): { readonly provider?: unknown; readonly model?: unknown } | undefined;
    readonly selection?: { readonly provider?: unknown; readonly model?: unknown };
  } | null;
  readonly sessionProjections?: {
    stateOf?(session: unknown, id: string): unknown;
  } | null;
  readonly llm?: {
    listProviders?(): readonly { readonly id: unknown; readonly name?: unknown }[] | Promise<readonly { readonly id: unknown; readonly name?: unknown }[]>;
    listModels?(provider: string): Promise<readonly { readonly id: unknown; readonly name?: unknown }[]>;
    resolveModelInfo?(provider: string, model: string): Promise<{ readonly context?: { readonly contextWindow?: unknown } }>;
  } | null;
}

const DEFAULT_COMPACTION_BASIC = Object.freeze({
  thresholdRatio: 0.8,
  headroomTokens: 65536,
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validPair(raw: unknown): { provider: string; model: string } | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const provider = raw.provider;
  const model = raw.model;
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined;
  if (provider.trim().length === 0 || model.trim().length === 0) return undefined;
  return { provider: provider.trim(), model: model.trim() };
}

function selectionFromProjection(raw: unknown): { provider: string; model: string } | undefined {
  if (!isPlainRecord(raw)) return undefined;
  return validPair(raw.pending) ?? validPair(raw.lastUsed) ?? validPair(raw);
}

function selectionFromAgent(
  agent: unknown,
  sessionProjections: CompactionBasicTuningDeps['sessionProjections'],
): { provider: string; model: string } | undefined {
  if (!isPlainRecord(agent)) return undefined;
  if (isPlainRecord(agent.model)) {
    const modelObj = agent.model as { current?: unknown };
    if (typeof modelObj.current === 'function') {
      try {
        const fromCurrent = validPair((modelObj as { current(): unknown }).current());
        if (fromCurrent) return fromCurrent;
      } catch { /* fall through */ }
    }
    const fromModel = validPair(agent.model);
    if (fromModel) return fromModel;
  }
  const fromAgentProjection = selectionFromProjection(agent.modelSelection);
  if (fromAgentProjection) return fromAgentProjection;
  const session = isPlainRecord(agent.session) ? agent.session : undefined;
  if (session && typeof sessionProjections?.stateOf === 'function') {
    try {
      const projected = selectionFromProjection(sessionProjections.stateOf(session, 'modelSelection'));
      if (projected) return projected;
    } catch { /* fall through */ }
  }
  if (session && typeof (session as { requestHeader?: unknown }).requestHeader === 'function') {
    try {
      const header = (session as { requestHeader(): { config?: unknown } | undefined }).requestHeader();
      const fromHeader = validPair(header?.config);
      if (fromHeader) return fromHeader;
    } catch { /* fall through */ }
  }
  return validPair(agent.options);
}

function findCompactionBasicNode(plugins: unknown, includeDisabled = false): Record<string, unknown> | undefined {
  if (!Array.isArray(plugins)) return undefined;
  for (const item of plugins) {
    if (!isPlainRecord(item)) continue;
    if (!includeDisabled && item.disabled === true) continue;
    if (item.name === COMPACTION_BASIC_PACKAGE) return item;
    if (Array.isArray(item.config)) {
      const nested = findCompactionBasicNode(item.config, includeDisabled);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

function replaceCompactionBasicNode(
  plugins: readonly unknown[],
  overridePlugins: readonly unknown[] | undefined,
  preset: CompactionBasicEffectiveConfig,
): { readonly found: boolean; readonly plugins: unknown[] } {
  let found = false;
  const next = plugins.map((item, index) => {
    const cloned = structuredClone(item);
    if (!isPlainRecord(cloned)) return cloned;
    const overrideItem = Array.isArray(overridePlugins) && index < overridePlugins.length
      && isPlainRecord(overridePlugins[index]) ? overridePlugins[index] as Record<string, unknown> : undefined;

    if (cloned.name === COMPACTION_BASIC_PACKAGE && cloned.disabled !== true) {
      found = true;
      const existingOverrideConfig = isPlainRecord(overrideItem?.config)
        ? structuredClone(overrideItem.config)
        : isPlainRecord(cloned.config)
          ? structuredClone(cloned.config)
          : {};
      return {
        ...cloned,
        config: {
          ...existingOverrideConfig,
          thresholdRatio: preset.thresholdRatio,
          maxTokens: preset.maxTokens,
          headroomTokens: preset.headroomTokens,
        },
      };
    }
    if (Array.isArray(cloned.config)) {
      const nestedOverride = isPlainRecord(overrideItem) && Array.isArray(overrideItem.config)
        ? overrideItem.config
        : undefined;
      const nested = replaceCompactionBasicNode(cloned.config, nestedOverride, preset);
      if (nested.found) {
        found = true;
        return { ...cloned, config: nested.plugins };
      }
    }
    return cloned;
  });
  return { found, plugins: next };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readEffectiveFromConfig(
  inheritedConfig: Record<string, unknown> | undefined,
  overrideConfig: Record<string, unknown> | undefined,
): CompactionBasicEffectiveConfig {
  const merged = { ...inheritedConfig, ...overrideConfig };
  const thresholdRatio = finiteNumber(merged.thresholdRatio) ?? DEFAULT_COMPACTION_BASIC.thresholdRatio;
  const headroomTokens = finiteNumber(merged.headroomTokens) ?? DEFAULT_COMPACTION_BASIC.headroomTokens;
  const maxTokens = finiteNumber(merged.maxTokens) ?? headroomTokens;
  return Object.freeze({ thresholdRatio, maxTokens, headroomTokens });
}

interface LocatedTarget {
  readonly kind: 'preset' | 'direct';
  readonly layer: ConfigEditorLayerLike;
  readonly presetId: string;
  readonly effective: CompactionBasicEffectiveConfig;
}

function locateCompactionBasicTarget(
  layers: readonly ConfigEditorLayerLike[],
  preferredPresetId?: string,
): LocatedTarget | undefined {
  const presetCandidates: ConfigEditorLayerLike[] = [];
  for (const layer of layers) {
    const opts = layer.entry?.options;
    if (opts?.disabled === true) continue;
    if (opts?.name === AGENT_PRESET_PACKAGE) {
      const overridePlugins = isPlainRecord(layer.override) ? layer.override.plugins : undefined;
      const inheritedPlugins = isPlainRecord(layer.inherited) ? layer.inherited.plugins : undefined;
      const entryPlugins = isPlainRecord(opts.config) ? opts.config.plugins : undefined;
      if (findCompactionBasicNode(overridePlugins ?? inheritedPlugins ?? entryPlugins)) {
        presetCandidates.push(layer);
      }
    }
  }

  const pickByOrder = (): ConfigEditorLayerLike | undefined => {
    const ids = [preferredPresetId, 'standard', 'preset-standard'].filter((v): v is string => typeof v === 'string' && v.length > 0);
    for (const id of ids) {
      const matched = presetCandidates.find(layer => {
        const entryId = layer.entry.options?.id;
        const cfgId = isPlainRecord(layer.override) && typeof layer.override.id === 'string'
          ? layer.override.id
          : isPlainRecord(layer.inherited) && typeof layer.inherited.id === 'string'
            ? layer.inherited.id
            : undefined;
        return entryId === id || entryId === `preset-${id}` || cfgId === id;
      });
      if (matched) return matched;
    }
    return presetCandidates[0];
  };

  const presetLayer = pickByOrder();
  if (presetLayer) {
    const inheritedPlugins = isPlainRecord(presetLayer.inherited) ? presetLayer.inherited.plugins : undefined;
    const overridePlugins = isPlainRecord(presetLayer.override) ? presetLayer.override.plugins : undefined;
    const entryPlugins = isPlainRecord(presetLayer.entry.options?.config) ? presetLayer.entry.options.config.plugins : undefined;
    const inheritedNode = findCompactionBasicNode(inheritedPlugins);
    const overrideNode = findCompactionBasicNode(overridePlugins ?? entryPlugins);
    const effective = readEffectiveFromConfig(
      Array.isArray(overridePlugins)
        ? undefined
        : (isPlainRecord(inheritedNode?.config) ? inheritedNode.config : undefined),
      isPlainRecord(overrideNode?.config) ? overrideNode.config : undefined,
    );
    const cfgId = (isPlainRecord(presetLayer.override) && typeof presetLayer.override.id === 'string' ? presetLayer.override.id : undefined)
      ?? (isPlainRecord(presetLayer.inherited) && typeof presetLayer.inherited.id === 'string' ? presetLayer.inherited.id : undefined)
      ?? presetLayer.entry.options?.id
      ?? 'standard';
    return { kind: 'preset', layer: presetLayer, presetId: cfgId, effective };
  }

  const directLayer = layers.find(layer =>
    layer.entry?.options?.disabled !== true && layer.entry?.options?.name === COMPACTION_BASIC_PACKAGE);
  if (directLayer) {
    const effective = readEffectiveFromConfig(
      isPlainRecord(directLayer.inherited) ? directLayer.inherited : undefined,
      isPlainRecord(directLayer.override) ? directLayer.override : isPlainRecord(directLayer.entry.options?.config) ? directLayer.entry.options.config : undefined,
    );
    return {
      kind: 'direct',
      layer: directLayer,
      presetId: directLayer.entry.options?.id ?? 'compaction-basic',
      effective,
    };
  }

  return undefined;
}

function resolvePreferredPresetId(deps: CompactionBasicTuningDeps): string | undefined {
  if (deps.agents) {
    try {
      for (const agent of deps.agents.list()) {
        if (isPlainRecord(agent)) {
          if (typeof agent.presetId === 'string' && agent.presetId.length > 0) return agent.presetId;
          if (isPlainRecord(agent.options) && typeof agent.options.presetId === 'string' && agent.options.presetId.length > 0) {
            return agent.options.presetId;
          }
        }
      }
    } catch { /* fall through */ }
  }
  return typeof deps.agentPresets?.defaultId === 'string' && deps.agentPresets.defaultId.length > 0
    ? deps.agentPresets.defaultId : undefined;
}

type CatalogLlmService = NonNullable<CompactionBasicTuningDeps['llm']> & {
  listProviders(): readonly { readonly id: unknown; readonly name?: unknown }[] | Promise<readonly { readonly id: unknown; readonly name?: unknown }[]>;
  listModels(provider: string): Promise<readonly { readonly id: unknown; readonly name?: unknown }[]>;
};

function hasCatalogLlmMethods(candidate: unknown): candidate is CatalogLlmService {
  return isPlainRecord(candidate)
    && typeof candidate.listProviders === 'function'
    && typeof candidate.listModels === 'function';
}

function resolveLlmForCatalog(deps: CompactionBasicTuningDeps): CatalogLlmService | undefined {
  if (hasCatalogLlmMethods(deps.llm)) return deps.llm;
  if (deps.agents) {
    try {
      for (const agent of deps.agents.list()) {
        if (isPlainRecord(agent) && hasCatalogLlmMethods(agent.ctx && isPlainRecord(agent.ctx) ? agent.ctx.llm : undefined)) {
          return (agent.ctx as Record<string, unknown>).llm as CatalogLlmService;
        }
        if (typeof deps.agentPresets?.serviceFor === 'function') {
          const svc = deps.agentPresets.serviceFor(agent, 'compaction');
          if (isPlainRecord(svc) && isPlainRecord(svc.ctx) && hasCatalogLlmMethods(svc.ctx.llm)) {
            return svc.ctx.llm;
          }
        }
      }
    } catch { /* fall through */ }
  }
  return undefined;
}

/** ADR-134 D3: Read live registered LLM providers, their models, and context windows. */
export async function readCompactionModelCatalog(
  deps: CompactionBasicTuningDeps,
): Promise<CompactionModelCatalog> {
  const llm = resolveLlmForCatalog(deps);
  if (!llm) {
    return { available: false, code: 'LLM_CATALOG_UNAVAILABLE', providers: [] };
  }

  let rawProviders: readonly { readonly id: unknown; readonly name?: unknown }[];
  try {
    rawProviders = await Promise.resolve(llm.listProviders());
  } catch {
    return { available: false, code: 'LLM_CATALOG_READ_FAILED', providers: [] };
  }
  if (!Array.isArray(rawProviders)) {
    return { available: false, code: 'LLM_CATALOG_READ_FAILED', providers: [] };
  }

  const seenProviders = new Set<string>();
  const validProviders: { id: string; name: string }[] = [];
  for (const entry of rawProviders) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'string') continue;
    const id = entry.id.trim();
    if (!id || seenProviders.has(id)) continue;
    seenProviders.add(id);
    const name = typeof entry.name === 'string' && entry.name.trim().length > 0 ? entry.name.trim() : id;
    validProviders.push({ id, name });
  }
  if (validProviders.length === 0) {
    return { available: true, code: null, providers: [] };
  }

  let succeededProviders = 0;
  const failedProviders: string[] = [];
  const groups: CompactionModelProviderGroup[] = [];
  for (const provider of validProviders) {
    let rawModels: readonly { readonly id: unknown; readonly name?: unknown }[];
    try {
      rawModels = await Promise.resolve(llm.listModels(provider.id));
    } catch {
      failedProviders.push(provider.id);
      continue;
    }
    if (!Array.isArray(rawModels)) {
      failedProviders.push(provider.id);
      continue;
    }
    succeededProviders += 1;

    const seenModels = new Set<string>();
    const modelEntries: { id: string; name: string }[] = [];
    for (const model of rawModels) {
      if (!isPlainRecord(model) || typeof model.id !== 'string') continue;
      const modelId = model.id.trim();
      if (!modelId || seenModels.has(modelId)) continue;
      seenModels.add(modelId);
      const modelName = typeof model.name === 'string' && model.name.trim().length > 0 ? model.name.trim() : modelId;
      modelEntries.push({ id: modelId, name: modelName });
    }

    const options: CompactionModelOption[] = await Promise.all(
      modelEntries.map(async entry => {
        let contextWindow: number | null = null;
        if (typeof llm.resolveModelInfo === 'function') {
          try {
            const info = await llm.resolveModelInfo(provider.id, entry.id);
            const win = info?.context?.contextWindow;
            if (typeof win === 'number' && Number.isSafeInteger(win) && win > 0) {
              contextWindow = win;
            }
          } catch {
            contextWindow = null;
          }
        }
        return Object.freeze({ id: entry.id, name: entry.name, contextWindow });
      }),
    );

    if (options.length > 0) {
      groups.push(Object.freeze({
        id: provider.id,
        name: provider.name,
        models: Object.freeze(options),
      }));
    }
  }

  const failedField = failedProviders.length > 0 ? { failedProviders: Object.freeze(failedProviders) } : {};
  if (succeededProviders === 0) {
    return { available: false, code: 'LLM_CATALOG_READ_FAILED', providers: [], ...failedField };
  }
  return { available: true, code: null, providers: Object.freeze(groups), ...failedField };
}

async function resolveActiveContextWindow(
  deps: CompactionBasicTuningDeps,
): Promise<{
  readonly contextWindow: number | null;
  readonly model?: { readonly provider: string; readonly model: string };
  readonly reason?: string;
}> {
  let selection: { provider: string; model: string } | undefined;
  let llm = deps.llm ?? undefined;

  if (deps.agents) {
    try {
      for (const agent of deps.agents.list()) {
        const pair = selectionFromAgent(agent, deps.sessionProjections);
        if (pair && !selection) selection = pair;
        if (!llm && isPlainRecord(agent) && isPlainRecord(agent.ctx) && isPlainRecord(agent.ctx.llm)
          && typeof agent.ctx.llm.resolveModelInfo === 'function') {
          llm = agent.ctx.llm as NonNullable<CompactionBasicTuningDeps['llm']>;
        }
        if (!llm && typeof deps.agentPresets?.serviceFor === 'function') {
          const svc = deps.agentPresets.serviceFor(agent, 'compaction');
          if (isPlainRecord(svc) && isPlainRecord(svc.ctx) && isPlainRecord(svc.ctx.llm)
            && typeof svc.ctx.llm.resolveModelInfo === 'function') {
            llm = svc.ctx.llm as NonNullable<CompactionBasicTuningDeps['llm']>;
          }
        }
        if (selection && llm) break;
      }
    } catch { /* fall through */ }
  }

  if (!selection && deps.agentDefaultModel) {
    try {
      const fromCurrent = typeof deps.agentDefaultModel.currentSelection === 'function'
        ? deps.agentDefaultModel.currentSelection() : undefined;
      const fromFn = !fromCurrent && typeof deps.agentDefaultModel.defaultSelection === 'function'
        ? deps.agentDefaultModel.defaultSelection() : undefined;
      selection = validPair(fromCurrent ?? fromFn ?? deps.agentDefaultModel.selection);
    } catch { /* fall through */ }
  }

  if (!selection) return { contextWindow: null, reason: 'model-selection-unavailable' };
  if (!llm || typeof llm.resolveModelInfo !== 'function') {
    return { contextWindow: null, model: selection, reason: 'llm-unavailable' };
  }

  try {
    const info = await llm.resolveModelInfo(selection.provider, selection.model);
    const contextWindow = info?.context?.contextWindow;
    if (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) {
      return { contextWindow: null, model: selection, reason: 'window-unavailable' };
    }
    return { contextWindow, model: selection };
  } catch {
    return { contextWindow: null, model: selection, reason: 'window-resolution-failed' };
  }
}

export async function readCompactionBasicStatus(deps: CompactionBasicTuningDeps): Promise<CompactionBasicStatus> {
  const unavailable = (reason: string, partial?: Partial<CompactionBasicStatus>): CompactionBasicStatus => ({
    available: false,
    reason,
    contextWindow: null,
    isSmallWindow: false,
    needsSmallWindowTuning: false,
    current: null,
    recommendedPreset: SMALL_WINDOW_PRESET,
    ...partial,
  });

  if (!deps.configEditor || typeof deps.configEditor.configuration !== 'function') {
    return unavailable('config-editor-unavailable');
  }

  let layers: readonly ConfigEditorLayerLike[];
  try {
    layers = deps.configEditor.configuration();
  } catch {
    return unavailable('config-editor-read-failed');
  }

  const target = locateCompactionBasicTarget(layers, resolvePreferredPresetId(deps));
  if (!target) return unavailable('compaction-basic-entry-not-found');

  const modelWindow = await resolveActiveContextWindow(deps);
  if (modelWindow.contextWindow === null) {
    return unavailable(modelWindow.reason ?? 'window-unavailable', {
      current: target.effective,
      presetId: target.presetId,
      model: modelWindow.model,
    });
  }

  const isSmallWindow = modelWindow.contextWindow <= SMALL_WINDOW_THRESHOLD;
  const isLegacyPreset = target.effective.thresholdRatio === LEGACY_SMALL_WINDOW_PRESET.thresholdRatio
    && target.effective.maxTokens === LEGACY_SMALL_WINDOW_PRESET.maxTokens
    && target.effective.headroomTokens === LEGACY_SMALL_WINDOW_PRESET.headroomTokens;
  const needsSmallWindowTuning = isSmallWindow && (
    target.effective.thresholdRatio > SMALL_WINDOW_PRESET.thresholdRatio
    || target.effective.maxTokens > SMALL_WINDOW_PRESET.maxTokens
    || target.effective.headroomTokens > SMALL_WINDOW_PRESET.headroomTokens
    || isLegacyPreset
  );

  return {
    available: true,
    contextWindow: modelWindow.contextWindow,
    isSmallWindow,
    needsSmallWindowTuning,
    isLegacyPreset: isSmallWindow && isLegacyPreset,
    current: target.effective,
    recommendedPreset: SMALL_WINDOW_PRESET,
    presetId: target.presetId,
    ...(modelWindow.model ? { model: modelWindow.model } : {}),
  };
}

function presetConfirmed(effective: CompactionBasicEffectiveConfig): boolean {
  return effective.thresholdRatio === SMALL_WINDOW_PRESET.thresholdRatio
    && effective.maxTokens === SMALL_WINDOW_PRESET.maxTokens
    && effective.headroomTokens === SMALL_WINDOW_PRESET.headroomTokens;
}

function failTuning(code: string): never {
  throw Object.assign(new Error(code), { code });
}

export async function applyCompactionSmallWindowPreset(deps: CompactionBasicTuningDeps): Promise<CompactionBasicApplyResult> {
  const editor = deps.configEditor;
  if (!editor || typeof editor.configuration !== 'function' || typeof editor.edit !== 'function') {
    return failTuning('COMPACTION_BASIC_CONFIG_EDITOR_UNAVAILABLE');
  }

  const layers = editor.configuration();
  const preferredPresetId = resolvePreferredPresetId(deps);
  const target = locateCompactionBasicTarget(layers, preferredPresetId);
  if (!target) return failTuning('COMPACTION_BASIC_ENTRY_NOT_FOUND');

  await editor.edit(target.layer.entry, (current, inherited) => {
    const existingOverride = isPlainRecord(target.layer.override) ? target.layer.override : {};
    if (target.kind === 'direct') {
      const baseDirect = Object.keys(existingOverride).length > 0
        ? structuredClone(existingOverride)
        : (isPlainRecord(current) ? structuredClone(current) : {});
      return {
        ...baseDirect,
        thresholdRatio: SMALL_WINDOW_PRESET.thresholdRatio,
        maxTokens: SMALL_WINDOW_PRESET.maxTokens,
        headroomTokens: SMALL_WINDOW_PRESET.headroomTokens,
      };
    }

    const overridePlugins = Array.isArray(existingOverride.plugins) ? existingOverride.plugins : undefined;
    const basePlugins = overridePlugins
      ?? (Array.isArray(current.plugins) ? current.plugins : undefined)
      ?? (isPlainRecord(inherited) && Array.isArray(inherited.plugins) ? inherited.plugins : undefined);
    if (!Array.isArray(basePlugins)) return failTuning('COMPACTION_BASIC_ENTRY_NOT_FOUND');

    const replaced = replaceCompactionBasicNode(basePlugins, overridePlugins, SMALL_WINDOW_PRESET);
    if (!replaced.found) return failTuning('COMPACTION_BASIC_ENTRY_NOT_FOUND');

    const presetMeta: Record<string, unknown> = {};
    for (const key of ['id', 'name', 'description', 'order'] as const) {
      if (current[key] !== undefined) {
        presetMeta[key] = structuredClone(current[key]);
      } else if (isPlainRecord(inherited) && inherited[key] !== undefined) {
        presetMeta[key] = structuredClone(inherited[key]);
      }
    }
    if (presetMeta.id === undefined) {
      presetMeta.id = target.presetId;
    }

    // ConfigEditor passes our return value verbatim to fiber.resolveConfig(next) and replaces YAML
    // `config: next` without merging `inherited`. Keep AgentPreset schema fields (id/name/description/order)
    // and existing overrides alongside `plugins`, without copying unrelated inherited defaults.
    return {
      ...presetMeta,
      ...structuredClone(existingOverride),
      plugins: replaced.plugins,
    };
  });

  const refreshedTarget = locateCompactionBasicTarget(editor.configuration(), preferredPresetId);
  if (!refreshedTarget || !presetConfirmed(refreshedTarget.effective)) {
    return failTuning('COMPACTION_BASIC_TUNING_WRITE_UNCONFIRMED');
  }

  return {
    ok: true,
    presetId: refreshedTarget.presetId,
    ...(target.layer.entry.id !== undefined ? { entryId: target.layer.entry.id }
      : target.layer.entry.options?.id !== undefined ? { entryId: target.layer.entry.options.id } : {}),
    applied: SMALL_WINDOW_PRESET,
    current: refreshedTarget.effective,
  };
}
