/** ADR-142: the same allowlist serves the Host, JSON archives, and Suite clients. */
export type ThemePresetId = 'native' | 'satin' | 'frosted' | 'crisp';
export type ThemeGlassIntensity = 'off' | 'soft' | 'frosted' | 'vivid';
export type ThemeRadiusScale = 'sharp' | 'balanced' | 'rounded';
export type ThemeAccentId = 'host' | 'cobalt' | 'indigo' | 'emerald' | 'amber' | 'rose';
export type ThemeMotionLevel = 'system' | 'standard' | 'minimal' | 'off';
export type ThemeAcpTaskCardSurface = 'inherit' | 'satin' | 'aurora';
export type ThemeEffortTrackSurface = 'inherit' | 'nebula' | 'satin' | 'accent' | 'minimal';

export type AppearanceThemeSurfaces = {
  readonly acpTaskCard: ThemeAcpTaskCardSurface;
  readonly effortSliderThumb: string;
  readonly effortSliderTrack: ThemeEffortTrackSurface;
};

export type AppearanceThemeConfig = {
  readonly schemaVersion: 1;
  readonly preset: ThemePresetId;
  readonly glassIntensity: ThemeGlassIntensity;
  readonly radiusScale: ThemeRadiusScale;
  readonly accent: ThemeAccentId;
  readonly motion: ThemeMotionLevel;
  readonly syncHostOverlays: boolean;
  readonly surfaces: AppearanceThemeSurfaces;
};

export type AppearanceThemePatch = {
  readonly preset?: ThemePresetId;
  readonly glassIntensity?: ThemeGlassIntensity;
  readonly radiusScale?: ThemeRadiusScale;
  readonly accent?: ThemeAccentId;
  readonly motion?: ThemeMotionLevel;
  readonly syncHostOverlays?: boolean;
  readonly surfaces?: {
    readonly acpTaskCard?: ThemeAcpTaskCardSurface;
    readonly effortSliderThumb?: string;
    readonly effortSliderTrack?: ThemeEffortTrackSurface;
  };
};

export type AppearanceThemeSnapshot = {
  readonly available: boolean;
  readonly code: string | null;
  readonly revision: number;
  readonly config: AppearanceThemeConfig;
};

export type AppearanceThemeUpdateResult = {
  readonly ok: boolean;
  readonly code: string | null;
  readonly message?: string;
  readonly revision: number;
  readonly config: AppearanceThemeConfig;
};

export type AppearanceThemeImportRequest = { readonly json: string };
export type AppearanceThemeStreamFrame = AppearanceThemeSnapshot;

export const THEME_PRESET_DEFAULTS = Object.freeze({
  native: Object.freeze({ glassIntensity: 'frosted', radiusScale: 'balanced', accent: 'host', motion: 'system', syncHostOverlays: false }),
  satin: Object.freeze({ glassIntensity: 'soft', radiusScale: 'balanced', accent: 'indigo', motion: 'standard', syncHostOverlays: true }),
  frosted: Object.freeze({ glassIntensity: 'vivid', radiusScale: 'rounded', accent: 'cobalt', motion: 'standard', syncHostOverlays: true }),
  crisp: Object.freeze({ glassIntensity: 'off', radiusScale: 'sharp', accent: 'host', motion: 'minimal', syncHostOverlays: true }),
} as const satisfies Record<ThemePresetId, Omit<AppearanceThemeConfig, 'schemaVersion' | 'preset' | 'surfaces'>>);

export const DEFAULT_APPEARANCE_THEME: AppearanceThemeConfig = Object.freeze({
  schemaVersion: 1,
  preset: 'native',
  ...THEME_PRESET_DEFAULTS.native,
  surfaces: Object.freeze({ acpTaskCard: 'inherit', effortSliderThumb: 'chibi', effortSliderTrack: 'inherit' }),
});

type ValidationFailure = { ok: false; code: string; message: string };
type Validation<T> = { ok: true; value: T } | ValidationFailure;
type Rule = (value: unknown) => boolean;
const fail = (code: string, message: string): ValidationFailure => ({ ok: false, code, message });
const oneOf = (...values: string[]): Rule => value => typeof value === 'string' && values.includes(value);
const knobs = {
  preset: oneOf(...Object.keys(THEME_PRESET_DEFAULTS)),
  glassIntensity: oneOf('off', 'soft', 'frosted', 'vivid'),
  radiusScale: oneOf('sharp', 'balanced', 'rounded'),
  accent: oneOf('host', 'cobalt', 'indigo', 'emerald', 'amber', 'rose'),
  motion: oneOf('system', 'standard', 'minimal', 'off'),
  syncHostOverlays: (value: unknown) => typeof value === 'boolean',
};
const surfaces = {
  acpTaskCard: oneOf('inherit', 'satin', 'aurora'),
  effortSliderThumb: (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value),
  effortSliderTrack: oneOf('inherit', 'nebula', 'satin', 'accent', 'minimal'),
};
const LEGACY_OPTIONAL_TOP_FIELDS: ReadonlySet<string> = new Set(['syncHostOverlays']);

/** Copy only own data fields. Inherited fields and accessors are not JSON input. */
function validateFields(
  raw: unknown,
  fields: Record<string, Rule>,
  partial: boolean,
  optionalKeys: ReadonlySet<string> = new Set(),
): Validation<Record<string, unknown>> {
  const invalid = (message: string) => fail('APPEARANCE_THEME_INVALID', message);
  if (raw === null || typeof raw !== 'object') return invalid('Expected a theme object.');
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) return invalid('Expected a plain theme object.');
  const value: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(raw)) {
    // Own membership rejects __proto__, constructor, prototype, and every other undeclared key.
    if (typeof key !== 'string' || !Object.hasOwn(fields, key)) return invalid('Unknown theme field.');
    const field = Object.getOwnPropertyDescriptor(raw, key)!;
    if (!('value' in field) || !fields[key](field.value)) return invalid(`Invalid theme field: ${key}.`);
    value[key] = field.value;
  }
  if (!partial) {
    for (const key of Object.keys(fields)) {
      if (!Object.hasOwn(value, key) && !optionalKeys.has(key)) return invalid('Missing required theme field.');
    }
  }
  return { ok: true, value };
}

function validateTheme(raw: unknown, partial: boolean): Validation<AppearanceThemeConfig | AppearanceThemePatch> {
  // Defer surface validation so its own field errors remain precise.
  const top = validateFields(raw, {
    ...(!partial && { schemaVersion: value => value === 1 }),
    ...knobs,
    surfaces: () => true,
  }, partial, partial ? undefined : LEGACY_OPTIONAL_TOP_FIELDS);
  if (!top.ok) return top;
  if (!partial && !Object.hasOwn(top.value, 'syncHostOverlays')) {
    top.value.syncHostOverlays = top.value.preset !== 'native';
  }
  if (Object.hasOwn(top.value, 'surfaces')) {
    const nested = validateFields(top.value.surfaces, surfaces, partial);
    if (!nested.ok) return nested;
    top.value.surfaces = nested.value;
  }
  return { ok: true, value: top.value as AppearanceThemeConfig | AppearanceThemePatch };
}

export function validateAppearanceThemeConfig(raw: unknown): Validation<AppearanceThemeConfig> {
  return validateTheme(raw, false) as Validation<AppearanceThemeConfig>;
}

export function validateAppearanceThemePatch(raw: unknown): Validation<AppearanceThemePatch> {
  return validateTheme(raw, true) as Validation<AppearanceThemePatch>;
}

export function parseAppearanceThemeImportJson(jsonText: unknown): Validation<AppearanceThemeConfig> {
  if (typeof jsonText !== 'string') return fail('APPEARANCE_IMPORT_JSON_INVALID', 'Expected theme JSON text.');
  const maxLength = 16384;
  if (jsonText.length > maxLength || new TextEncoder().encode(jsonText).length > maxLength) {
    return fail('APPEARANCE_IMPORT_TOO_LARGE', 'Theme JSON exceeds 16384 bytes.');
  }
  if (hasCssInjection(jsonText)) return unsafeCss();
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return fail('APPEARANCE_IMPORT_JSON_INVALID', 'Invalid theme JSON.');
  }
  // Detect signatures even when import text used JSON Unicode escapes.
  if (hasDecodedCssInjection(raw)) return unsafeCss();
  return validateAppearanceThemeConfig(raw);
}

const hasCssInjection = (text: string) => /(?:url\s*\(|@import\b|expression\s*\(|<\/style\b|<script\b)/i.test(text);
const unsafeCss = () => fail('APPEARANCE_IMPORT_UNSAFE_CSS', 'Theme JSON must not contain raw CSS or markup.');

function hasDecodedCssInjection(raw: unknown): boolean {
  const pending = [raw];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string' && hasCssInjection(value)) return true;
    if (value && typeof value === 'object') {
      for (const [key, field] of Object.entries(value)) {
        if (hasCssInjection(key)) return true;
        pending.push(field);
      }
    }
  }
  return false;
}

export function serializeAppearanceThemeExport(config: AppearanceThemeConfig): string {
  const { preset, glassIntensity, radiusScale, accent, motion, syncHostOverlays, surfaces: { acpTaskCard, effortSliderThumb, effortSliderTrack } } = config;
  return JSON.stringify({ schemaVersion: 1, preset, glassIntensity, radiusScale, accent, motion, syncHostOverlays,
    surfaces: { acpTaskCard, effortSliderThumb, effortSliderTrack } }, null, 2);
}

export function resolveEffectiveAcpTaskCard(config: AppearanceThemeConfig, legacyCardAppearance?: unknown): Exclude<ThemeAcpTaskCardSurface, 'inherit'> {
  if (config.surfaces.acpTaskCard !== 'inherit') return config.surfaces.acpTaskCard;
  return config.preset === 'frosted' || (config.preset === 'native' && legacyCardAppearance === 'aurora') ? 'aurora' : 'satin';
}

const presetTrack = { native: 'nebula', satin: 'satin', frosted: 'accent', crisp: 'minimal' } as const;

export function resolveEffectiveEffortTrack(config: AppearanceThemeConfig): Exclude<ThemeEffortTrackSurface, 'inherit'> {
  return config.surfaces.effortSliderTrack === 'inherit' ? presetTrack[config.preset] : config.surfaces.effortSliderTrack;
}
