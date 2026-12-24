import { acpConfigKind } from './acp-protocol.js';
import type { AcpAgentConfig, AcpConfigOptions, AcpDiscoveredOption } from './acp-types.js';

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
