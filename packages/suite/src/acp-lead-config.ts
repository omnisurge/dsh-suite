import { acpConfigKind } from './acp-protocol.js';
import type { AcpAgentConfig, AcpConfigOptions, AcpDiscoveredOption } from './acp-types.js';

/** A selection invalidates the previous measurement, but never predicts the new capacity. */
export function changesWindow(options: readonly AcpDiscoveredOption[], before: AcpConfigOptions, after: AcpConfigOptions) {
  const model = options.find(opt => acpConfigKind(opt) === 'model')?.id ?? 'model';
  return before[model] !== after[model] || before.context_size !== after.context_size;
}

export function reportedWindowChanged(before: readonly AcpDiscoveredOption[], after: readonly AcpDiscoveredOption[]) {
  return after.some(opt => {
    if (opt.id !== 'context_size' && acpConfigKind(opt) !== 'model') return false;
    const prior = before.find(item => item.id === opt.id);
    return prior && prior.currentValue !== opt.currentValue;
  });
}

// The catalogue reports observations, not user choices. Never spread it into a request.
export interface LeadPreferences {
  overrides: AcpConfigOptions;
  inherit: boolean;
  // Original values of options changed by Suite, scoped to one external session.
  restore: AcpConfigOptions;
}

export function leadPreferences(): LeadPreferences {
  return { overrides: {}, inherit: true, restore: {} };
}

export function leadDesiredOptions(
  agent: AcpAgentConfig | undefined,
  options: readonly AcpDiscoveredOption[],
  preferences: Pick<LeadPreferences, 'overrides' | 'inherit'>,
): AcpConfigOptions {
  if (!agent || !preferences.inherit) return { ...preferences.overrides };
  const defaults = { ...agent.defaultConfigOptions };
  for (const kind of ['model', 'mode'] as const) {
    const legacy = kind === 'model' ? agent.defaultModel : agent.defaultMode;
    if (!legacy) continue;
    const id = options.find(opt => acpConfigKind(opt) === kind)?.id ?? kind;
    if (!Object.hasOwn(defaults, id)) defaults[id] = legacy;
  }
  return { ...defaults, ...preferences.overrides };
}

export function leadConfigWrites(
  preferences: LeadPreferences,
  desired: AcpConfigOptions,
  writes: AcpConfigOptions,
): AcpConfigOptions {
  // ACP has no generic unset. Restore a value only if this session actually changed it.
  const result = { ...writes };
  for (const [id, value] of Object.entries(preferences.restore)) {
    if (!Object.hasOwn(desired, id)) result[id] = value;
  }
  return result;
}
