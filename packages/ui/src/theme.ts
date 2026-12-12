import { THEME_ACCENT_PALETTES, THEME_OVERRIDE_STYLE_ID, TOKEN_HOST_SELECTOR } from './tokens.js';

export { THEME_OVERRIDE_STYLE_ID };

const presets = {
  native: null,
  satin: {
    light: ['#fcfbfe', '#f3f0f8', '#eee9f5', '#231b32', '#504560', '#62556f', '#c5bbd1', '0 4px 14px #37264e12'],
    dark: ['#201c28', '#292332', '#17141d', '#f5f0fa', '#d1c6df', '#b9adc8', '#625570', '0 4px 18px #0e091955'],
  },
  frosted: {
    light: ['#f7fbff', '#eaf2fe', '#e2edfc', '#182841', '#3a5275', '#485f82', '#a8bdda', '0 5px 18px #284f9722'],
    dark: ['#181f31', '#222e45', '#111727', '#edf5ff', '#bbcee9', '#aebfd9', '#546b92', '0 6px 22px #08142b60'],
  },
  crisp: {
    light: ['#ffffff', '#ffffff', '#f0f0f1', '#121318', '#353940', '#484e59', '#757d8a', 'none'],
    dark: ['#14161a', '#14161a', '#1c2027', '#ffffff', '#e2e5eb', '#bdc6d4', '#8a95a6', 'none'],
  },
} as const;

type GlassMode = {
  readonly floatingTint: number;
  readonly floatingFilter: string;
  readonly floatingSheen: string;
  readonly floatingBorder: string;
  readonly floatingRim: string;
  readonly drawerBorder: string;
  readonly drawerRim: string;
  readonly scrimBg: string;
  readonly scrimGlass: string;
  readonly scrimFilter: string;
  readonly toastBg: string;
  readonly toastFilter: string;
  readonly toastBorder: string;
  readonly toastRim: string;
  readonly toastAction?: string;
  readonly tooltipBg: string;
  readonly tooltipFilter: string;
  readonly islandTint: number;
  readonly islandFilter: string;
  readonly islandBorder: string;
  readonly islandRim: string;
  readonly reloadVeilTint: number;
  readonly darwinMenuTint: number;
  readonly hostElevationStroke: string;
  readonly hostMenuShadow: string;
  readonly hostTooltipBorder: string;
  readonly hostTooltipRim: string;
};

type GlassTier = {
  readonly solid: boolean;
  readonly light: GlassMode;
  readonly dark: GlassMode;
};

const glass: Record<'off' | 'soft' | 'frosted' | 'vivid', GlassTier> = {
  off: {
    solid: true,
    light: {
      floatingTint: 100, floatingFilter: 'none', floatingSheen: 'none',
      floatingBorder: 'var(--omni-border)', floatingRim: 'inset 0 0 0 transparent',
      drawerBorder: 'var(--omni-border)', drawerRim: 'inset 0 0 0 transparent',
      scrimBg: 'rgba(0, 0, 0, 0.24)', scrimGlass: 'linear-gradient(var(--omni-scrim), var(--omni-scrim))', scrimFilter: 'none',
      toastBg: '#262930', toastFilter: 'none', toastBorder: 'var(--omni-border-subtle)', toastRim: 'inset 0 0 0 transparent',
      tooltipBg: '#262930', tooltipFilter: 'none',
      islandTint: 100, islandFilter: 'none', islandBorder: 'var(--omni-border)', islandRim: 'inset 0 0 0 transparent',
      reloadVeilTint: 100, darwinMenuTint: 100,
      hostElevationStroke: 'rgba(0, 0, 0, 0.14)',
      hostMenuShadow: 'var(--dsw-elevation-prominent)',
      hostTooltipBorder: 'rgba(255, 255, 255, 0.10)', hostTooltipRim: 'none',
    },
    dark: {
      floatingTint: 100, floatingFilter: 'none', floatingSheen: 'none',
      floatingBorder: 'var(--omni-border)', floatingRim: 'inset 0 0 0 transparent',
      drawerBorder: 'var(--omni-border)', drawerRim: 'inset 0 0 0 transparent',
      scrimBg: 'rgba(0, 0, 0, 0.56)', scrimGlass: 'linear-gradient(var(--omni-scrim), var(--omni-scrim))', scrimFilter: 'none',
      toastBg: '#353842', toastFilter: 'none', toastBorder: 'var(--omni-border-subtle)', toastRim: 'inset 0 0 0 transparent',
      tooltipBg: '#353842', tooltipFilter: 'none',
      islandTint: 100, islandFilter: 'none', islandBorder: 'var(--omni-border)', islandRim: 'inset 0 0 0 transparent',
      reloadVeilTint: 100, darwinMenuTint: 100,
      hostElevationStroke: 'rgba(255, 255, 255, 0.16)',
      hostMenuShadow: 'var(--dsw-elevation-prominent)',
      hostTooltipBorder: 'rgba(255, 255, 255, 0.12)', hostTooltipRim: 'none',
    },
  },
  soft: {
    solid: false,
    light: {
      floatingTint: 58, floatingFilter: 'blur(11px) saturate(135%)', floatingSheen: 'none',
      floatingBorder: 'color-mix(in srgb, var(--omni-border-strong) 76%, rgba(255, 255, 255, 0.72))',
      floatingRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.78)',
      drawerBorder: 'color-mix(in srgb, var(--omni-border-strong) 76%, rgba(255, 255, 255, 0.72))',
      drawerRim: 'inset 1px 1px 0 rgba(255, 255, 255, 0.80)',
      scrimBg: 'rgba(26, 22, 38, 0.16)', scrimGlass: 'linear-gradient(rgba(26, 22, 38, 0.16), rgba(26, 22, 38, 0.16))', scrimFilter: 'blur(8px) saturate(125%)',
      toastBg: 'rgba(24, 28, 36, 0.84)', toastFilter: 'blur(10px) saturate(135%)',
      toastBorder: 'rgba(255, 255, 255, 0.14)', toastRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.12)', toastAction: '#a2c7ff',
      tooltipBg: 'rgba(24, 28, 36, 0.84)', tooltipFilter: 'blur(10px) saturate(135%)',
      islandTint: 64, islandFilter: 'blur(11px) saturate(135%)',
      islandBorder: 'color-mix(in srgb, var(--omni-border-strong) 74%, rgba(255, 255, 255, 0.72))',
      islandRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.76)',
      reloadVeilTint: 84, darwinMenuTint: 64,
      hostElevationStroke: 'rgba(15, 23, 42, 0.12)',
      hostMenuShadow: 'var(--dsw-elevation-prominent), inset 0 1px 0 rgba(255, 255, 255, 0.72)',
      hostTooltipBorder: 'rgba(255, 255, 255, 0.14)', hostTooltipRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.12)',
    },
    dark: {
      floatingTint: 66, floatingFilter: 'blur(12px) saturate(140%)', floatingSheen: 'none',
      floatingBorder: 'color-mix(in srgb, var(--omni-border-strong) 68%, rgba(255, 255, 255, 0.18))',
      floatingRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.14)',
      drawerBorder: 'color-mix(in srgb, var(--omni-border-strong) 68%, rgba(255, 255, 255, 0.18))',
      drawerRim: 'inset 1px 1px 0 rgba(255, 255, 255, 0.14)',
      scrimBg: 'rgba(12, 10, 20, 0.44)', scrimGlass: 'linear-gradient(rgba(12, 10, 20, 0.44), rgba(12, 10, 20, 0.44))', scrimFilter: 'blur(10px) saturate(130%)',
      toastBg: 'rgba(48, 52, 64, 0.91)', toastFilter: 'blur(10px) saturate(135%)',
      toastBorder: 'rgba(255, 255, 255, 0.16)', toastRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.12)', toastAction: '#a2c7ff',
      tooltipBg: 'rgba(46, 50, 62, 0.91)', tooltipFilter: 'blur(10px) saturate(135%)',
      islandTint: 70, islandFilter: 'blur(12px) saturate(140%)',
      islandBorder: 'rgba(255, 255, 255, 0.16)', islandRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.14)',
      reloadVeilTint: 84, darwinMenuTint: 70,
      hostElevationStroke: 'rgba(255, 255, 255, 0.14)',
      hostMenuShadow: 'var(--dsw-elevation-prominent), inset 0 1px 0 rgba(255, 255, 255, 0.12)',
      hostTooltipBorder: 'rgba(255, 255, 255, 0.16)', hostTooltipRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.12)',
    },
  },
  frosted: {
    solid: false,
    light: {
      floatingTint: 46, floatingFilter: 'blur(9px) saturate(165%)',
      floatingSheen: 'linear-gradient(134deg, rgba(255, 255, 255, 0.28), transparent 44%)',
      floatingBorder: 'rgba(255, 255, 255, 0.72)',
      floatingRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.90), 0 0 0 1px color-mix(in srgb, var(--omni-border-strong) 34%, transparent)',
      drawerBorder: 'rgba(255, 255, 255, 0.72)',
      drawerRim: 'inset 1px 1px 0 rgba(255, 255, 255, 0.90)',
      scrimBg: 'rgba(18, 28, 48, 0.14)', scrimGlass: 'radial-gradient(rgba(242, 247, 254, 0.28), rgba(18, 28, 48, 0.14))', scrimFilter: 'blur(14px) saturate(155%)',
      toastBg: 'rgba(20, 24, 33, 0.80)', toastFilter: 'blur(12px) saturate(160%)',
      toastBorder: 'rgba(255, 255, 255, 0.16)', toastRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.18)', toastAction: '#a2c7ff',
      tooltipBg: 'rgba(20, 24, 33, 0.80)', tooltipFilter: 'blur(12px) saturate(160%)',
      islandTint: 52, islandFilter: 'blur(9px) saturate(160%)',
      islandBorder: 'rgba(255, 255, 255, 0.72)', islandRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.88)',
      reloadVeilTint: 74, darwinMenuTint: 52,
      hostElevationStroke: 'rgba(15, 23, 42, 0.10)',
      hostMenuShadow: 'var(--dsw-elevation-prominent), inset 0 1px 0 rgba(255, 255, 255, 0.88)',
      hostTooltipBorder: 'rgba(255, 255, 255, 0.16)', hostTooltipRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.18)',
    },
    dark: {
      floatingTint: 56, floatingFilter: 'blur(10px) saturate(170%)',
      floatingSheen: 'linear-gradient(134deg, rgba(255, 255, 255, 0.10), transparent 44%)',
      floatingBorder: 'rgba(255, 255, 255, 0.18)',
      floatingRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.20)',
      drawerBorder: 'rgba(255, 255, 255, 0.18)',
      drawerRim: 'inset 1px 1px 0 rgba(255, 255, 255, 0.20)',
      scrimBg: 'rgba(10, 15, 28, 0.48)', scrimGlass: 'radial-gradient(rgba(36, 48, 72, 0.40), rgba(10, 15, 28, 0.56))', scrimFilter: 'blur(16px) saturate(160%)',
      toastBg: 'rgba(44, 50, 64, 0.90)', toastFilter: 'blur(12px) saturate(160%)',
      toastBorder: 'rgba(255, 255, 255, 0.18)', toastRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.18)', toastAction: '#a2c7ff',
      tooltipBg: 'rgba(42, 48, 62, 0.90)', tooltipFilter: 'blur(12px) saturate(160%)',
      islandTint: 60, islandFilter: 'blur(10px) saturate(165%)',
      islandBorder: 'rgba(255, 255, 255, 0.18)', islandRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.20)',
      reloadVeilTint: 76, darwinMenuTint: 60,
      hostElevationStroke: 'rgba(255, 255, 255, 0.18)',
      hostMenuShadow: 'var(--dsw-elevation-prominent), inset 0 1px 0 rgba(255, 255, 255, 0.18)',
      hostTooltipBorder: 'rgba(255, 255, 255, 0.18)', hostTooltipRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.18)',
    },
  },
  vivid: {
    solid: false,
    light: {
      floatingTint: 36, floatingFilter: 'blur(7px) saturate(185%)',
      floatingSheen: 'linear-gradient(134deg, rgba(255, 255, 255, 0.34), transparent 46%)',
      floatingBorder: 'rgba(255, 255, 255, 0.78)',
      floatingRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.96), inset 0 -1px 0 rgba(255, 255, 255, 0.35), 0 0 0 1px color-mix(in srgb, var(--omni-border-strong) 38%, transparent)',
      drawerBorder: 'rgba(255, 255, 255, 0.78)',
      drawerRim: 'inset 1px 1px 0 rgba(255, 255, 255, 0.96), inset 0 -1px 0 rgba(255, 255, 255, 0.35)',
      scrimBg: 'rgba(16, 26, 46, 0.12)', scrimGlass: 'radial-gradient(rgba(242, 247, 254, 0.24), rgba(16, 26, 46, 0.12))', scrimFilter: 'blur(18px) saturate(175%)',
      toastBg: 'rgba(18, 22, 31, 0.79)', toastFilter: 'blur(14px) saturate(180%)',
      toastBorder: 'rgba(255, 255, 255, 0.18)', toastRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.24)', toastAction: '#a2c7ff',
      tooltipBg: 'rgba(18, 22, 31, 0.79)', tooltipFilter: 'blur(14px) saturate(180%)',
      islandTint: 42, islandFilter: 'blur(8px) saturate(180%)',
      islandBorder: 'rgba(255, 255, 255, 0.76)', islandRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.94)',
      reloadVeilTint: 72, darwinMenuTint: 42,
      hostElevationStroke: 'rgba(15, 23, 42, 0.10)',
      hostMenuShadow: 'var(--dsw-elevation-prominent), inset 0 1px 0 rgba(255, 255, 255, 0.94), inset 0 -1px 0 rgba(255, 255, 255, 0.30)',
      hostTooltipBorder: 'rgba(255, 255, 255, 0.18)', hostTooltipRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.22)',
    },
    dark: {
      floatingTint: 46, floatingFilter: 'blur(9px) saturate(190%)',
      floatingSheen: 'linear-gradient(134deg, rgba(255, 255, 255, 0.14), transparent 46%)',
      floatingBorder: 'rgba(255, 255, 255, 0.22)',
      floatingRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.26), inset 0 -1px 0 rgba(255, 255, 255, 0.08)',
      drawerBorder: 'rgba(255, 255, 255, 0.22)',
      drawerRim: 'inset 1px 1px 0 rgba(255, 255, 255, 0.26), inset 0 -1px 0 rgba(255, 255, 255, 0.08)',
      scrimBg: 'rgba(8, 13, 26, 0.50)', scrimGlass: 'radial-gradient(rgba(32, 46, 74, 0.38), rgba(8, 13, 26, 0.58))', scrimFilter: 'blur(20px) saturate(180%)',
      toastBg: 'rgba(40, 47, 62, 0.89)', toastFilter: 'blur(14px) saturate(180%)',
      toastBorder: 'rgba(255, 255, 255, 0.22)', toastRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.24)', toastAction: '#a2c7ff',
      tooltipBg: 'rgba(38, 45, 60, 0.89)', tooltipFilter: 'blur(14px) saturate(180%)',
      islandTint: 50, islandFilter: 'blur(9px) saturate(185%)',
      islandBorder: 'rgba(255, 255, 255, 0.22)', islandRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.26)',
      reloadVeilTint: 74, darwinMenuTint: 50,
      hostElevationStroke: 'rgba(255, 255, 255, 0.22)',
      hostMenuShadow: 'var(--dsw-elevation-prominent), inset 0 1px 0 rgba(255, 255, 255, 0.24), inset 0 -1px 0 rgba(255, 255, 255, 0.08)',
      hostTooltipBorder: 'rgba(255, 255, 255, 0.20)', hostTooltipRim: 'inset 0 1px 0 rgba(255, 255, 255, 0.20)',
    },
  },
};

const radii = { sharp: [2, 3, 5, 7, 9], balanced: null, rounded: [6, 12, 16, 20, 24] } as const;
const motion = { system: null, standard: [110, 190, 280], minimal: [60, 100, 140], off: [0, 0, 0] } as const;

/** Structural projection: the UI kit does not depend on the Suite's persistence or wire schema. */
export type ThemeOverrideOptions = {
  readonly preset: keyof typeof presets;
  readonly glassIntensity: keyof typeof glass;
  readonly radiusScale: keyof typeof radii;
  readonly accent: 'host' | keyof typeof THEME_ACCENT_PALETTES;
  readonly motion: keyof typeof motion;
  readonly syncHostOverlays?: boolean;
};

type Declarations = Record<string, string>;
const overlay = [
  '.omni-ui-drawer',
  '.omni-ui-dialog',
  '.omni-ui-confirmScrim',
  '.omni-ui-busyScrim',
  '.omni-ui-lightbox',
  '.omni-ui-updatePopover',
  '.omni-ui-sidebarUpdateTooltip',
  '.omni-ui-toastHost',
  '.omni-ui-toastItem',
  '.omni-ui-floatingSurface',
  '.omni-ui-reloadVeil',
  '.omni-ui-reloadVeilCard',
  '.omni-ui-acpLeadHeaderBadge',
  '.omni-ui-acpLeadDock',
  '.omni-ui-acpLeadDividerPill',
  '.omni-ui-heroChip',
  '.omni-ui-themePreviewDrawerFrame',
  '[data-omni-surface]',
].join(',');
const task = '.omni-ui-chatTaskCard';
const dark = (scope: string) => '[data-ds-dark-theme] :is(' + scope + '), [data-ds-dark-theme]:is(' + scope + ')';
const css = (scope: string, tokens: Declarations) => scope + ' {\n' + Object.entries(tokens).map(([name, value]) => '  --omni-' + name + ': ' + value + ';').join('\n') + '\n}\n';
const rawRule = (scope: string, declarations: Declarations) => scope + ' {\n' + Object.entries(declarations).map(([prop, value]) => '  ' + prop + ': ' + value + ';').join('\n') + '\n}\n';
const includes = <T extends object>(table: T, key: unknown): key is keyof T => typeof key === 'string' && Object.hasOwn(table, key);

function surfaceTokens(colors: Exclude<(typeof presets)[keyof typeof presets], null>['light' | 'dark'], flat: boolean): Declarations {
  const [base, elevated, muted, ink, secondary, tertiary, border, shadow] = colors;
  return {
    // T0: actual opaque colors for inputs and text surfaces; no filter on controls.
    'bg': base, 'bg-base': base, 'bg-control': base, 'bg-elevated': elevated,
    'bg-surface': elevated, 'bg-subtle': elevated, 'bg-muted': muted,
    'label-primary': ink, 'label-secondary': secondary, 'label-tertiary': tertiary,
    'border': border, 'border-strong': border, 'stroke': border,
    // T1: a near-solid tint and inset rim, never backdrop filtering or geometry overrides.
    'card-bg': flat ? elevated : 'linear-gradient(145deg,' + base + ',' + elevated + ')',
    'card-shadow': shadow, 'card-rim': flat ? 'none' : '1px solid color-mix(in srgb,' + border + ' 35%,transparent)',
    // CSS cannot mix the keyword none into a comma-separated shadow list.
    'card-elevated-shadow': flat ? 'var(--omni-shadow-sm)' : 'var(--omni-card-shadow), var(--omni-shadow-sm)',
  };
}

function glassTokens(level: keyof typeof glass, isDark: boolean): Declarations {
  const tier = glass[level];
  const mode = isDark ? tier.dark : tier.light;
  const solid = tier.solid;
  const floatingBg = solid ? 'var(--omni-bg-elevated)' : 'color-mix(in srgb, var(--omni-bg-elevated) ' + mode.floatingTint + '%, transparent)';
  const islandBg = solid ? 'var(--omni-bg-elevated)' : 'color-mix(in srgb, var(--omni-bg-elevated) ' + mode.islandTint + '%, transparent)';
  const tokens: Declarations = {
    'drawer-glass-bg': floatingBg,
    'drawer-glass-filter': mode.floatingFilter,
    'drawer-glass-border': mode.drawerBorder,
    'drawer-glass-rim': mode.drawerRim,
    'drawer-glass-sheen': mode.floatingSheen,
    'drawer-footer-glass': solid ? 'var(--omni-bg-elevated)' : 'color-mix(in srgb, var(--omni-bg-elevated) 88%, transparent)',
    'floating-bg': floatingBg,
    'floating-sheen': mode.floatingSheen,
    'floating-filter': mode.floatingFilter,
    'floating-border': mode.floatingBorder,
    'floating-rim': mode.floatingRim,
    'floating-footer-bg': solid ? 'var(--omni-bg-elevated)' : 'color-mix(in srgb, var(--omni-bg-elevated) 84%, transparent)',
    'floating-scrim-bg': solid ? 'var(--omni-scrim)' : mode.scrimBg,
    'floating-scrim-filter': mode.scrimFilter,
    'toast-glass-bg': solid ? 'var(--omni-toast-bg)' : mode.toastBg,
    'toast-glass-filter': mode.toastFilter,
    'toast-glass-border': mode.toastBorder,
    'toast-glass-rim': mode.toastRim,
    'tooltip-glass-bg': solid ? 'var(--omni-toast-bg)' : mode.tooltipBg,
    'tooltip-glass-filter': mode.tooltipFilter,
    'island-glass-bg': islandBg,
    'island-glass-filter': mode.islandFilter,
    'island-glass-border': mode.islandBorder,
    'island-glass-rim': mode.islandRim,
    'reload-veil-filter': mode.floatingFilter,
    'reload-veil-bg': solid ? 'var(--omni-bg-base)' : 'color-mix(in srgb, var(--omni-bg-base) ' + mode.reloadVeilTint + '%, transparent)',
    'reload-veil-card-bg': solid ? 'var(--omni-bg-elevated)' : 'var(--omni-floating-bg)',
    'theme-dialog-bg': 'var(--omni-floating-bg)',
    'theme-dialog-filter': mode.floatingFilter,
    'scrim-filter': mode.scrimFilter,
    'scrim-glass': mode.scrimGlass,
    'scrim-grain': 'none',
    'scrim-sheen': 'none',
  };
  if (mode.toastAction) tokens['toast-action'] = mode.toastAction;
  return tokens;
}

const HOST_MENU_LIGHT_SELECTOR = 'body [data-menu-material="translucent"]';
const HOST_MENU_DARK_SELECTOR = 'body[data-ds-dark-theme] [data-menu-material="translucent"]';
const HOST_TOOLTIP_SELECTOR = '[role="tooltip"]:not(.omni-ui-sidebarUpdateTooltip):not([data-omni-surface])';
const HOST_TOAST_SUFFIX = ' > [role="alert"]:not(.omni-ui-toastItem):not(.omni-ui-toastHost):not([data-omni-surface])';
const HOST_TOAST_SELECTOR = 'body' + HOST_TOAST_SUFFIX;
const HOST_TOAST_DARK_SELECTOR = 'body[data-ds-dark-theme]' + HOST_TOAST_SUFFIX;
const HOST_MODAL_BACKING_SELECTOR = "html[data-platform='darwin'] body:has([role=\"dialog\"][aria-modal=\"true\"])";

/** Opt-in host material sync, never radii or brand tokens. Embedded cards get tint and stroke only. */
function hostOverlaySync(level: keyof typeof glass, preset: keyof typeof presets): string {
  const tier = glass[level];
  const palette = presets[preset];
  const menuFill = (base: string, tint: number) => tier.solid ? base : 'color-mix(in srgb, ' + base + ' ' + tint + '%, transparent)';
  const hostBody = (mode: GlassMode, colors: NonNullable<typeof palette>['light' | 'dark'] | undefined, base: string): Declarations => {
    const surfaceFill = menuFill(base, mode.floatingTint);
    const declarations: Declarations = {
      '--dsw-menu-surface-fill': surfaceFill,
      '--dsw-specific-menu': surfaceFill,
      '--dsw-menu-backdrop-filter': mode.floatingFilter,
      '--dsw-mask-blur': mode.scrimFilter,
      '--dsw-alias-bg-mask-1': mode.scrimBg,
      '--dsw-alias-toast-bg': mode.toastBg,
      '--dsw-alias-tooltip-bg': mode.tooltipBg,
    };
    if (colors) {
      const [, elevated, , , , , border] = colors;
      declarations['--dsw-alias-settings-card-fill'] = elevated;
      declarations['--dsw-alias-settings-card-stroke'] = preset === 'crisp' ? border : 'color-mix(in srgb, ' + border + ' 60%, transparent)';
    }
    if (mode.toastAction) declarations['--dsw-alias-toast-action'] = mode.toastAction;
    return declarations;
  };
  const menuStyle = (mode: GlassMode): Declarations => ({
    '--dsw-elevation-stroke-color': mode.hostElevationStroke,
    'box-shadow': mode.hostMenuShadow,
  });
  const tooltipStyle = (mode: GlassMode): Declarations => ({
    '-webkit-backdrop-filter': mode.tooltipFilter,
    'backdrop-filter': mode.tooltipFilter,
    'border': '1px solid ' + mode.hostTooltipBorder,
    'box-shadow': mode.hostTooltipRim,
  });
  const toastStyle = (mode: GlassMode): Declarations => ({
    '-webkit-backdrop-filter': mode.toastFilter,
    'backdrop-filter': mode.toastFilter,
    'border': tier.solid ? 'none' : '1px solid ' + mode.toastBorder,
    'box-shadow': 'var(--dsw-shadow-lv3)' + (tier.solid ? '' : ', ' + mode.toastRim),
  });
  const lightBase = palette?.light[1] ?? 'var(--dsw-alias-bg-layer-2)';
  const darkBase = palette?.dark[1] ?? 'var(--dsw-alias-bg-layer-2)';
  return rawRule('body', hostBody(tier.light, palette?.light, lightBase)) +
    rawRule('body[data-ds-dark-theme]', hostBody(tier.dark, palette?.dark, darkBase)) +
    rawRule("html[data-platform='darwin'] body", { '--dsw-specific-menu': menuFill(lightBase, tier.light.darwinMenuTint) }) +
    rawRule("html[data-platform='darwin'] body[data-ds-dark-theme]", { '--dsw-specific-menu': menuFill(darkBase, tier.dark.darwinMenuTint) }) +
    rawRule(HOST_MENU_LIGHT_SELECTOR, menuStyle(tier.light)) +
    rawRule(HOST_MENU_DARK_SELECTOR, menuStyle(tier.dark)) +
    rawRule(HOST_TOOLTIP_SELECTOR, tooltipStyle(tier.light)) +
    rawRule('body[data-ds-dark-theme] ' + HOST_TOOLTIP_SELECTOR, tooltipStyle(tier.dark)) +
    rawRule(HOST_TOAST_SELECTOR, toastStyle(tier.light)) +
    rawRule(HOST_TOAST_DARK_SELECTOR, toastStyle(tier.dark)) +
    (tier.solid ? '' : rawRule(HOST_MODAL_BACKING_SELECTOR, { background: 'var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-base, Canvas))' }));
}

const noDecoration = { 'decoration-animation': 'none' };
const noMotion = { 'duration-fast': '0ms', 'duration-base': '0ms', 'duration-slow': '0ms', 'theme-overlay-exit-duration': '0ms', 'theme-overlay-animation': 'none', ...noDecoration };
const accessibilityGlass = {
  'drawer-glass-bg': 'var(--omni-bg-elevated) !important', 'drawer-glass-filter': 'none !important',
  'drawer-glass-sheen': 'none !important',
  'drawer-footer-glass': 'var(--omni-bg-elevated) !important', 'theme-dialog-bg': 'var(--omni-bg-elevated) !important',
  'theme-dialog-filter': 'none !important',
  'floating-bg': 'var(--omni-bg-elevated) !important', 'floating-sheen': 'none !important', 'floating-filter': 'none !important',
  'floating-border': 'var(--omni-border) !important', 'floating-rim': 'inset 0 0 0 transparent !important',
  'floating-footer-bg': 'var(--omni-bg-elevated) !important',
  'floating-scrim-bg': 'var(--omni-scrim) !important', 'floating-scrim-filter': 'none !important',
  'scrim-filter': 'none !important',
  'toast-glass-bg': 'var(--omni-toast-bg) !important', 'toast-glass-filter': 'none !important',
  'toast-glass-border': 'var(--omni-border-subtle) !important', 'toast-glass-rim': 'inset 0 0 0 transparent !important',
  'tooltip-glass-bg': 'var(--omni-toast-bg) !important', 'tooltip-glass-filter': 'none !important',
  'island-glass-bg': 'var(--omni-bg-elevated) !important', 'island-glass-filter': 'none !important',
  'island-glass-border': 'var(--omni-border) !important', 'island-glass-rim': 'inset 0 0 0 transparent !important',
  'reload-veil-filter': 'none !important', 'reload-veil-bg': 'var(--omni-bg-base) !important',
  'reload-veil-card-bg': 'var(--omni-bg-elevated) !important',
};
const accessibilityTask = {
  'chatTask-backdrop': 'var(--omni-bg-elevated) !important', 'chatTask-glass-bg': 'var(--omni-bg) !important',
  'chatTask-glass-bg-hover': 'var(--omni-bg) !important', 'chatTask-pill-bg': 'var(--omni-bg) !important',
  'chatTask-stop-bg': 'var(--omni-bg) !important', 'chatTask-orb-filter': 'none !important',
  'chatTask-glass-filter': 'none !important', 'chatTask-pill-filter': 'none !important', 'chatTask-btn-filter': 'none !important',
  'chatTask-orb-1': 'none !important', 'chatTask-orb-2': 'none !important', 'chatTask-orb-3': 'none !important', 'chatTask-orb-4': 'none !important',
  'chatTask-sheen-display': 'none !important', 'chatTask-grain-display': 'none !important',
  'chatTask-hero-ink': 'var(--omni-label-primary) !important', 'chatTask-hero-sub': 'var(--omni-label-secondary) !important',
};
function accessibilityHost(preset: keyof typeof presets, forcedColors: boolean): string {
  return rawRule(
    "body, body[data-ds-dark-theme], html[data-platform='darwin'] body, html[data-platform='darwin'] body[data-ds-dark-theme]",
    {
      '--dsw-menu-surface-fill': 'var(--dsw-alias-bg-layer-2) !important',
      '--dsw-specific-menu': 'var(--dsw-alias-bg-layer-2) !important',
      '--dsw-menu-backdrop-filter': 'none !important',
      '--dsw-mask-blur': 'none !important',
    },
  ) +
  rawRule('body', {
    '--dsw-alias-bg-mask-1': glass.off.light.scrimBg + ' !important',
    '--dsw-alias-toast-bg': glass.off.light.toastBg + ' !important',
    '--dsw-alias-tooltip-bg': glass.off.light.tooltipBg + ' !important',
  }) +
  rawRule('body[data-ds-dark-theme]', {
    '--dsw-alias-bg-mask-1': glass.off.dark.scrimBg + ' !important',
    '--dsw-alias-toast-bg': glass.off.dark.toastBg + ' !important',
    '--dsw-alias-tooltip-bg': glass.off.dark.tooltipBg + ' !important',
  }) +
  rawRule(HOST_MENU_LIGHT_SELECTOR + ', ' + HOST_MENU_DARK_SELECTOR, {
    'box-shadow': 'var(--dsw-elevation-prominent) !important',
  }) +
  rawRule(HOST_TOOLTIP_SELECTOR + ', body[data-ds-dark-theme] ' + HOST_TOOLTIP_SELECTOR, {
    '-webkit-backdrop-filter': 'none !important',
    'backdrop-filter': 'none !important',
    'box-shadow': 'none !important',
  }) +
  rawRule(HOST_TOAST_SELECTOR + ', ' + HOST_TOAST_DARK_SELECTOR, {
    '-webkit-backdrop-filter': 'none !important',
    'backdrop-filter': 'none !important',
    'border': 'none !important',
    'box-shadow': 'none !important',
  }) +
  rawRule(HOST_MODAL_BACKING_SELECTOR, {
    background: 'transparent !important',
  }) + (presets[preset] ? rawRule('body, body[data-ds-dark-theme]', {
    '--dsw-alias-settings-card-fill': forcedColors ? 'Canvas !important' : 'var(--dsw-alias-bg-layer-2) !important',
    '--dsw-alias-settings-card-stroke': forcedColors ? 'CanvasText !important' : 'var(--dsw-alias-border-l4) !important',
  }) : '');
}

function accessibilityCss(syncHost: boolean, preset: keyof typeof presets): string {
  return '@media (prefers-reduced-transparency: reduce) {\n' +
    css(overlay, accessibilityGlass) + css(task, accessibilityTask) +
    css('.omni-ui-card', { 'card-bg': 'var(--omni-bg-surface) !important' }) + (syncHost ? accessibilityHost(preset, false) : '') + '}\n' +
    '@media (prefers-reduced-motion: reduce) {\n' + css(TOKEN_HOST_SELECTOR, noMotion) + '}\n' +
    '@media (forced-colors: active) {\n' + css(TOKEN_HOST_SELECTOR, {
      ...noMotion, 'bg': 'Canvas !important', 'bg-surface': 'Canvas !important', 'bg-elevated': 'Canvas !important',
      'label-primary': 'CanvasText !important', 'label-secondary': 'CanvasText !important',
      'label-on-primary': 'HighlightText !important', 'primary-fill': 'Highlight !important', 'primary-hover': 'Highlight !important',
      'brand': 'Highlight !important', 'link': 'LinkText !important', 'focus-ring-color': 'Highlight !important',
      'card-bg': 'Canvas !important', 'card-rim': 'none !important', 'card-shadow': 'none !important', 'card-elevated-shadow': 'none !important',
    }) + css(overlay, accessibilityGlass) + css(task, accessibilityTask) + (syncHost ? accessibilityHost(preset, true) : '') + '}\n';
}

/** Compile only known palette entries; no raw profile value is interpolated into CSS. */
export function compileThemeOverrideSheet(config: ThemeOverrideOptions): string {
  const preset = includes(presets, config?.preset) ? config.preset : 'native';
  const glassLevel = includes(glass, config?.glassIntensity) ? config.glassIntensity : 'frosted';
  const radius = includes(radii, config?.radiusScale) ? radii[config.radiusScale] : null;
  const motionLevel = includes(motion, config?.motion) ? config.motion : 'system';
  const durations = motion[motionLevel];
  const accent = includes(THEME_ACCENT_PALETTES, config?.accent) ? THEME_ACCENT_PALETTES[config.accent] : null;
  const syncHost = typeof config?.syncHostOverlays === 'boolean' ? config.syncHostOverlays : preset !== 'native';
  const palette = presets[preset];
  const light: Declarations = {};
  const night: Declarations = {};
  if (palette) {
    Object.assign(light, surfaceTokens(palette.light, preset === 'crisp'));
    Object.assign(night, surfaceTokens(palette.dark, preset === 'crisp'));
  }
  if (radius) {
    const [xs, sm, md, lg, panel] = radius;
    Object.assign(light, { 'radius-xs': xs + 'px', 'radius-sm': sm + 'px', 'radius-control': sm + 'px',
      'radius': md + 'px', 'radius-lg': lg + 'px', 'radius-panel': panel + 'px', 'theme-drawer-radius': lg + 'px' });
  }
  if (accent) {
    Object.assign(light, { 'primary-fill': accent.fill, 'primary-hover': accent.hover, 'label-on-primary': '#ffffff',
      'brand': accent.light, 'link': accent.light, 'focus-ring-color': accent.light, 'orbit-color': accent.light });
    Object.assign(night, { 'brand': accent.dark, 'link': accent.dark, 'focus-ring-color': accent.dark, 'orbit-color': accent.dark });
  }
  if (durations) {
    Object.assign(light, { 'duration-fast': durations[0] + 'ms', 'duration-base': durations[1] + 'ms', 'duration-slow': durations[2] + 'ms' });
    if (motionLevel === 'minimal') Object.assign(light, noDecoration, { 'theme-overlay-exit-duration': '80ms' });
    if (motionLevel === 'off') Object.assign(light, noMotion);
  }
  let output = Object.keys(light).length ? css(TOKEN_HOST_SELECTOR, light) : '';
  if (Object.keys(night).length) output += css(dark(TOKEN_HOST_SELECTOR), night);
  if (accent) output += css(dark('.omni-ui-btn'), { 'orbit-color': accent.dark });
  // Keep default native glass (including the pre-existing solid Dialog) byte-for-byte in the base styles unless syncHost is opted in.
  if (preset !== 'native' || glassLevel !== 'frosted' || syncHost) {
    output += css(overlay, glassTokens(glassLevel, false)) + css(dark(overlay), glassTokens(glassLevel, true));
  }
  if (syncHost) output += hostOverlaySync(glassLevel, preset);
  const taskMaterial = task + '[data-appearance],' + task;
  if (glassLevel === 'off') {
    // Strip glass without replacing Satin/Aurora's own backdrop or status material.
    const solidTask = {
      'chatTask-glass-bg': 'var(--omni-bg)', 'chatTask-glass-bg-hover': 'var(--omni-bg)',
      'chatTask-pill-bg': 'var(--omni-bg)', 'chatTask-stop-bg': 'var(--omni-bg)',
      'chatTask-glass-filter': 'none', 'chatTask-pill-filter': 'none', 'chatTask-btn-filter': 'none',
      'chatTask-orb-filter': 'none', 'chatTask-orb-1': 'none', 'chatTask-orb-2': 'none',
      'chatTask-orb-3': 'none', 'chatTask-orb-4': 'none',
    };
    output += css(taskMaterial, solidTask) + css(dark(taskMaterial), solidTask);
  } else if (preset === 'satin') {
    output += css(taskMaterial, { 'chatTask-grain-opacity': '.018', 'chatTask-glass-filter': 'blur(12px) saturate(105%)' });
    output += css(dark(taskMaterial), { 'chatTask-grain-opacity': '.025', 'chatTask-glass-filter': 'blur(12px) saturate(110%)' });
  } else if (preset === 'frosted') {
    output += css(taskMaterial, { 'chatTask-grain-opacity': '.034', 'chatTask-glass-filter': 'blur(26px) saturate(155%)' });
    output += css(dark(taskMaterial), { 'chatTask-grain-opacity': '.045', 'chatTask-glass-filter': 'blur(28px) saturate(165%)' });
  }
  return output + accessibilityCss(syncHost, preset);
}

function documentOrDefault(doc?: Document): Document | undefined {
  return doc ?? (typeof document === 'undefined' ? undefined : document);
}

const headOrderObservers = new WeakMap<Document, MutationObserver>();

/** Keep one override after both Suite and host styles, including late theme mounts. */
export function applyThemeOverrideSheet(config: ThemeOverrideOptions, doc?: Document): void {
  const target = documentOrDefault(doc);
  if (!target) return;
  const current = target.getElementById(THEME_OVERRIDE_STYLE_ID);
  if (current && current.localName !== 'style') return;
  const style = current ?? target.createElement('style');
  style.id = THEME_OVERRIDE_STYLE_ID;
  const content = compileThemeOverrideSheet(config);
  if (style.textContent !== content) style.textContent = content;
  const head = target.head;
  if (style.parentNode !== head || style.nextSibling !== null) head.append(style);
  const Observer = target.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (typeof Observer !== 'undefined' && !headOrderObservers.has(target)) {
    const observer = new Observer(records => {
      const live = target.getElementById(THEME_OVERRIDE_STYLE_ID);
      if (live && live.localName === 'style' && live.parentNode === head && live.nextSibling !== null && records.some(record =>
        [...record.addedNodes].some(node => node.nodeName === 'STYLE' || node.nodeName === 'LINK'))) {
        head.append(live);
      }
    });
    observer.observe(head, { childList: true });
    headOrderObservers.set(target, observer);
  }
}

export function removeThemeOverrideSheet(doc?: Document): void {
  const target = documentOrDefault(doc);
  if (!target) return;
  headOrderObservers.get(target)?.disconnect();
  headOrderObservers.delete(target);
  const node = target.getElementById(THEME_OVERRIDE_STYLE_ID);
  if (node?.localName === 'style') node.remove();
}
