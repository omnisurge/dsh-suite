/**
 * Visual values live here (ADR-028 / ADR-121). Defaults map to host --dsw-alias-*.
 * OEM swap = edit this file; controls keep using --omni-*.
 *
 * Spacing ladder (project-wide — suite plugins must not invent ad-hoc px):
 *   --omni-gap-xs       4px  minimal breathing (icon/text)
 *   --omni-gap-sm       6px  label to control, dot to label
 *   --omni-gap-tight    8px  within a control cluster (KV row, actions, toolbar)
 *   --omni-gap         12px  default stack / field groups / card chrome
 *   --omni-gap-section 16px  between cards and major blocks
 *   --omni-gap-lg      20px  dialog / drawer padding
 *   --omni-gap-xl      24px  modal viewport inset
 *
 * Note: `--omni-drawer-footer-height` is intentionally declared ONLY on
 * `dialog.omni-ui-drawer` in styles.ts (never here) so runtime footer measurements
 * on `<dialog>` are inherited by nested `.omni-ui-toastHost` without shadowing.
 */
export const THEME_OVERRIDE_STYLE_ID = 'omni-ui-theme-overrides';

export const TOKEN_HOST_SELECTOR = `.omni-ui,
.omni-ui-tokens,
.omni-ui-page,
.omni-ui-pageContent,
.omni-ui-pageHead,
.omni-ui-card,
.omni-ui-configPage,
.omni-ui-notesPad,
.omni-ui-lightbox,
.omni-ui-itemCard,
.omni-ui-listRow,
.omni-ui-listGroup,
.omni-ui-dial,
.omni-ui-select,
.omni-ui-toastHost,
.omni-ui-toastItem,
.omni-ui-confirmScrim,
.omni-ui-busyScrim,
.omni-ui-drawer,
.omni-ui-dialog,
.omni-ui-empty,
.omni-ui-actionGroup,
.omni-ui-iconBtn,
.omni-ui-railBtn,
.omni-ui-segments,
.omni-ui-chip,
.omni-ui-dock,
.omni-ui-attachRail,
.omni-ui-attachTile,
.omni-ui-gallery,
.omni-ui-galleryWrap,
.omni-ui-galleryThumb,
.omni-ui-galleryThumbSvg,
.omni-ui-statusLine,
.omni-ui-banner,
.omni-ui-secretPane,
.omni-ui-secretDock,
.omni-ui-chatTaskCard,
.omni-ui-sidebarUpdate,
.omni-ui-sidebarUpdateTooltip,
.omni-ui-updatePopover,
.omni-ui-updatePopoverBacking,
.omni-ui-acpLeadHeaderBadge,
.omni-ui-acpInfoButton,
.omni-ui-acpInfoSheet,
.omni-ui-acpLeadRowBadge,
.omni-ui-acpLeadLabel,
.omni-ui-acpLeadDock,
.omni-ui-acpLeadDivider,
.omni-ui-acpLeadDividerPill,
.omni-ui-acpLeadMenuOption,
.omni-ui-acpLeadMenuParamsWrap,
.omni-ui-acpLeadDrawerBody,
.omni-ui-quotaRings,
.omni-ui-acpQuotaDock,
.omni-ui-acpQuotaCardGrid,
.omni-ui-heroChip,
.omni-ui-floatingSurface,
[data-omni-surface]`;

export const TOKEN_SHEET = `
${TOKEN_HOST_SELECTOR}{
  --omni-label-primary: var(--dsw-alias-label-primary, #0f1115);
  --omni-label-secondary: var(--dsw-alias-label-secondary, #61666b);
  --omni-label-tertiary: var(--dsw-alias-label-tertiary, #81858c);
  --omni-label-dimmed: var(--dsw-alias-label-dimmed, #adb2b8);
  --omni-label-error: var(--dsw-alias-state-error-primary, #ec1313);
  --omni-label-on-primary: var(--dsw-alias-label-primary-foreground, var(--omni-bg));
  --omni-label-on-color: var(--dsw-alias-label-on-color, #ffffff);
  --omni-link: var(--dsw-alias-link, var(--dsw-alias-state-business-primary, #4176e6));
  --omni-bg: var(--dsw-alias-bg-layer-3, #ffffff);
  --omni-bg-base: var(--dsw-alias-bg-base, #ffffff);
  --omni-bg-surface: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #ffffff));
  --omni-bg-subtle: var(--dsw-alias-card-fill, #fafafa);
  --omni-bg-muted: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2, #f5f6f7));
  --omni-bg-elevated: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-3, #ffffff));
  --omni-bg-control: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-3, #ffffff));
  --omni-bg-skeleton: var(--dsw-alias-bg-skeleton, rgba(0, 0, 0, .04));
  --omni-toast-bg: var(--dsw-alias-toast-bg, #353638);
  --omni-toast-label: var(--dsw-alias-toast-label, #ffffff);
  --omni-toast-action: var(--dsw-alias-toast-action, #7aaaff);
  --omni-scrim: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, .24));
  --omni-host-brand: var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary, #0f1115));
  --omni-brand: var(--omni-host-brand);
  --omni-primary-fill: var(--dsw-alias-button-primary-fill, var(--omni-brand));
  --omni-primary-hover: var(--dsw-alias-button-primary-hover, color-mix(in srgb, var(--omni-primary-fill) 86%, var(--omni-bg-base)));
  --omni-fill: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, .06));
  --omni-fill-strong: var(--dsw-alias-interactive-bg-active, rgba(38, 49, 72, .10));
  --omni-fill-selected: var(--dsw-alias-button-ghost-active-fill, var(--omni-fill));
  --omni-border-subtle: var(--dsw-alias-border-l1, rgba(0, 0, 0, .04));
  --omni-border: var(--dsw-alias-border-l2, rgba(0, 0, 0, .10));
  --omni-stroke: var(--dsw-alias-border-l3, var(--omni-border));
  --omni-border-strong: var(--dsw-alias-border-l4, rgba(0, 0, 0, .16));
  --omni-border-selected: var(--dsw-alias-border-selected, var(--omni-border-strong));
  --omni-switch-track: var(--dsw-alias-border-l3, rgba(0, 0, 0, .12));
  --omni-switch-thumb: var(--dsw-alias-switch-thumb, #ffffff);
  --omni-ok: var(--dsw-alias-state-success-primary, #22c55e);
  --omni-ok-soft: color-mix(in srgb, var(--omni-ok) 10%, transparent);
  --omni-ok-border: color-mix(in srgb, var(--omni-ok) 28%, transparent);
  --omni-ok-label: color-mix(in srgb, var(--omni-ok) 56%, var(--omni-label-primary));
  --omni-warn: var(--dsw-alias-state-warn-primary, #f59e0b);
  --omni-warn-soft: color-mix(in srgb, var(--omni-warn) 12%, transparent);
  --omni-warn-border: color-mix(in srgb, var(--omni-warn) 32%, transparent);
  --omni-warn-label: color-mix(in srgb, var(--dsw-alias-state-warn-label, var(--omni-warn)) 62%, var(--omni-label-primary));
  --omni-danger: var(--dsw-alias-state-error-primary, #ec1313);
  --omni-danger-soft: var(--dsw-alias-interactive-bg-hover-danger, color-mix(in srgb, var(--omni-danger) 10%, transparent));
  --omni-danger-border: color-mix(in srgb, var(--omni-danger) 35%, transparent);
  --omni-danger-label: color-mix(in srgb, var(--omni-danger) 66%, var(--omni-label-primary));
  --omni-info: var(--dsw-alias-state-business-primary, #4176e6);
  --omni-info-soft: color-mix(in srgb, var(--omni-info) 10%, transparent);
  --omni-info-border: color-mix(in srgb, var(--omni-info) 28%, transparent);
  --omni-orbit-color: var(--dsw-alias-state-business-primary, #4176e6);
  --omni-orbit-glow: color-mix(in srgb, var(--omni-orbit-color) 42%, transparent);
  --omni-focus-ring-width: var(--dsw-focus-ring-width, 2px);
  --omni-focus-ring-color: var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6));
  --omni-focus-ring-offset: 2px;
  --omni-font-sans: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif);
  /* Aligned technical text (revisions, ids, paths). */
  --omni-font-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace);
  --omni-text-xs: 11px;
  --omni-leading-xs: 16px;
  --omni-text-sm: 12px;
  --omni-leading-sm: 18px;
  --omni-text-md: 13px;
  --omni-leading-md: 20px;
  --omni-text-base: 14px;
  --omni-leading-base: 22px;
  --omni-text-lg: 15px;
  --omni-leading-lg: 22px;
  --omni-text-xl: 18px;
  --omni-leading-xl: 24px;
  /* Follow the document root size, with a minimum for each reading role. */
  --omni-text-touch-title: max(18px, calc(1rem + 2px));
  --omni-leading-touch-title: 1.45;
  --omni-text-touch-body: max(16px, 1rem);
  --omni-leading-touch-body: 1.56;
  --omni-text-touch-note: max(14px, calc(1rem - 2px));
  --omni-leading-touch-note: 1.5;
  --omni-text-touch-control: max(15px, calc(1rem - 1px));
  --omni-leading-touch-control: 1.5;
  --omni-text-input-touch: var(--omni-text-touch-body);
  --omni-leading-input-touch: 1.5;
  --omni-weight-regular: 400;
  --omni-weight-medium: 500;
  --omni-weight-semibold: 600;
  --omni-gap-xs: 4px;
  --omni-gap-sm: 6px;
  --omni-gap-tight: 8px;
  --omni-gap: 12px;
  --omni-gap-section: 16px;
  --omni-gap-lg: 20px;
  --omni-gap-xl: 24px;
  /* Label column of a key/value row: narrow enough that the value sits beside its label. */
  --omni-kv-label: 9rem;
  --omni-control-height-sm: 28px;
  --omni-control-height: 34px;
  --omni-control-height-lg: 36px;
  --omni-touch-target: 44px;
  --omni-composer-size: 28px;
  --omni-rail-size: 36px;
  --omni-radius-xs: var(--dsw-radius-xs, 4px);
  --omni-radius-sm: var(--dsw-radius-sm, 8px);
  --omni-radius-control: var(--dsw-radius-sm, 8px);
  --omni-radius: var(--dsw-radius-md, 12px);
  --omni-radius-lg: var(--dsw-radius-lg, 16px);
  --omni-radius-panel: var(--dsw-radius-xl, 20px);
  --omni-radius-pill: 999px;
  --omni-shadow-sm: var(--dsw-shadow-lv1, 0 2px 4px 0 rgba(0, 0, 0, .05));
  --omni-shadow: var(--dsw-shadow-lv2, 0 4px 12px 0 rgba(0, 0, 0, .02), 0 2px 8px 0 rgba(0, 0, 0, .04));
  --omni-shadow-lg: var(--dsw-shadow-lv3, 0 0 1px 0 rgba(0, 0, 0, .2), 0 0 4px 0 rgba(0, 0, 0, .02), 0 12px 32px 0 rgba(0, 0, 0, .08));
  --omni-elevation-panel: var(--dsw-elevation-panel, var(--omni-shadow));
  --omni-elevation-prominent: var(--dsw-elevation-prominent, var(--omni-shadow-lg));
  --omni-duration-fast: var(--ds-transition-duration-fast, 100ms);
  --omni-duration-base: var(--ds-transition-duration, 200ms);
  --omni-duration-slow: var(--ds-transition-duration-slow, 300ms);
  --omni-duration-spin: 1000ms;
  --omni-ease-standard: var(--ds-ease-in-out, cubic-bezier(0.4, 0, 0.2, 1));
  --omni-ease-enter: cubic-bezier(0, 0, 0.2, 1);
  --omni-ease-exit: cubic-bezier(0.4, 0, 1, 1);
  --omni-capsule-spring: cubic-bezier(.32, 1.24, .62, 1);
  --omni-capsule-ease: cubic-bezier(.22, 1, .36, 1);
  --omni-update-popover-bg: var(--dsw-menu-surface-fill, color-mix(in srgb, var(--omni-bg) 88%, transparent));
  --omni-update-popover-filter: var(--dsw-menu-backdrop-filter, blur(22px) saturate(140%));
  --omni-z-drawer: 8800;
  --omni-z-busy: 8900;
  --omni-z-dialog: 9000;
  --omni-z-toast: 9010;
  --omni-toast-offset-bottom: 88px;
  --omni-frame-chrome-top: var(--dsh-frame-chrome-top, 0px);
  --omni-frame-overlay-top: var(--dsh-frame-overlay-top, 0px);
}

[data-ds-dark-theme] .omni-ui-btn{
  --omni-orbit-color: var(--dsw-alias-state-business-primary, #6d9bff);
  --omni-orbit-glow: color-mix(in srgb, var(--omni-orbit-color) 55%, transparent);
}

/* ADR-141 / ADR-152: blocking scrims use frosted blur while macOS vibrancy transparency is dynamically backed by the opaque body:has(...) rule in styles.ts only while blocking scrims are open. */
.omni-ui-drawer,.omni-ui-dialog,.omni-ui-themePreviewDrawerFrame{
  --omni-scrim-glass: radial-gradient(circle at 22% 18%, rgba(255,255,255,.46), rgba(235,239,246,.32));
  --omni-scrim-filter: blur(14px) saturate(165%) brightness(1.02);
  --omni-scrim-grain: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.82' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)' opacity='.04'/%3E%3C/svg%3E");
  --omni-scrim-sheen: linear-gradient(132deg, rgba(255,255,255,.32), rgba(255,255,255,.06) 36%, transparent 62%);
  --omni-drawer-glass-bg: linear-gradient(155deg, rgba(255,255,255,.84), rgba(247,249,253,.76));
  --omni-drawer-glass-filter: blur(28px) saturate(185%);
  --omni-drawer-glass-border: rgba(255,255,255,.68);
  --omni-drawer-glass-rim: inset 1px 1px 0 rgba(255,255,255,.92);
  --omni-drawer-glass-shadow: 0 24px 56px rgba(15,23,42,.16), 0 4px 16px rgba(15,23,42,.08);
  --omni-drawer-glass-sheen: linear-gradient(132deg, rgba(255,255,255,.22), transparent 38%);
  --omni-drawer-footer-glass: color-mix(in srgb, var(--omni-bg-elevated) 48%, transparent);
}
[data-ds-dark-theme] :is(.omni-ui-drawer,.omni-ui-dialog,.omni-ui-themePreviewDrawerFrame),[data-ds-dark-theme]:is(.omni-ui-drawer,.omni-ui-dialog,.omni-ui-themePreviewDrawerFrame){
  --omni-scrim-glass: radial-gradient(circle at 22% 18%, rgba(34,42,58,.46), rgba(10,12,17,.58));
  --omni-scrim-filter: blur(16px) saturate(175%) brightness(.96);
  --omni-scrim-sheen: linear-gradient(132deg, rgba(255,255,255,.07), rgba(160,185,235,.03) 34%, transparent 60%);
  --omni-drawer-glass-bg: linear-gradient(155deg, rgba(34,39,50,.80), rgba(23,27,35,.74));
  --omni-drawer-glass-filter: blur(30px) saturate(190%);
  --omni-drawer-glass-border: rgba(255,255,255,.15);
  --omni-drawer-glass-rim: inset 1px 1px 0 rgba(255,255,255,.18);
  --omni-drawer-glass-shadow: 0 28px 64px rgba(0,0,0,.58), 0 0 1px rgba(255,255,255,.22);
  --omni-drawer-glass-sheen: linear-gradient(132deg, rgba(255,255,255,.065), transparent 36%);
  --omni-drawer-footer-glass: rgba(18,22,29,.42);
}

/* ChatTaskCard — Appearance 1 (default): Satin Quiet Luxury */
.omni-ui-chatTaskCard{
  --omni-chatTask-radius: 16px;
  --omni-chatTask-padding: 11px 13px;
  --omni-chatTask-shadow: 0 4px 20px rgba(15, 23, 42, 0.06), 0 1px 2px rgba(15, 23, 42, 0.04);
  --omni-chatTask-shadow-hover: 0 6px 24px rgba(15, 23, 42, 0.09), 0 1px 3px rgba(15, 23, 42, 0.05);
  --omni-chatTask-rim: rgba(15, 23, 42, 0.08);
  --omni-chatTask-hero-ink: #141926;
  --omni-chatTask-hero-sub: #535c6e;
  --omni-chatTask-glass-bg: rgba(255, 255, 255, 0.78);
  --omni-chatTask-glass-bg-hover: rgba(255, 255, 255, 0.88);
  --omni-chatTask-glass-border: rgba(15, 23, 42, 0.07);
  --omni-chatTask-glass-inset: rgba(255, 255, 255, 0.85);
  --omni-chatTask-glass-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
  --omni-chatTask-glass-filter: blur(20px) saturate(112%);
  --omni-chatTask-glass-radius: 11px;
  --omni-chatTask-pill-bg: rgba(255, 255, 255, 0.86);
  --omni-chatTask-pill-border: rgba(15, 23, 42, 0.14);
  --omni-chatTask-pill-shadow: 0 1px 3px rgba(15, 23, 42, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.92);
  --omni-chatTask-pill-filter: blur(12px);
  --omni-chatTask-btn-filter: blur(10px);
  --omni-chatTask-seg-bg: rgba(15, 23, 42, 0.06);
  --omni-chatTask-seg-border: rgba(15, 23, 42, 0.07);
  --omni-chatTask-seg-active-bg: rgba(255, 255, 255, 0.94);
  --omni-chatTask-seg-active-ink: #141926;
  --omni-chatTask-seg-active-shadow: 0 1px 3px rgba(15, 23, 42, 0.10), inset 0 1px 0 rgba(255, 255, 255, 0.95);
  --omni-chatTask-divider: rgba(15, 23, 42, 0.06);
  --omni-chatTask-stop-bg: rgba(255, 255, 255, 0.6);
  --omni-chatTask-stop-border: var(--omni-chatTask-pill-border);
  --omni-chatTask-stop-ink: var(--omni-chatTask-hero-sub);
  --omni-chatTask-stop-hover-bg: rgba(220, 38, 38, 0.08);
  --omni-chatTask-stop-hover-border: rgba(220, 38, 38, 0.34);
  --omni-chatTask-stop-hover-ink: #b42318;
  --omni-chatTask-stop-confirm-bg: #b42318;
  --omni-chatTask-stop-confirm-ink: #ffffff;
  --omni-chatTask-error-bg: rgba(220, 38, 38, 0.08);
  --omni-chatTask-error-border: rgba(220, 38, 38, 0.26);
  --omni-chatTask-error-ink: #b42318;
  --omni-chatTask-emblem-bg: linear-gradient(145deg, #272e3f 0%, #141824 100%);
  --omni-chatTask-emblem-border: rgba(255, 255, 255, 0.22);
  --omni-chatTask-emblem-shadow: 0 2px 6px rgba(15, 23, 42, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.16);
  --omni-chatTask-emblem-ink: #f4f6fb;
  --omni-chatTask-backdrop: linear-gradient(125deg, #f4f5f8 0%, #dde3ee 32%, #e5e4ef 64%, #eef0f6 100%);
  --omni-chatTask-backdrop-size: 240% 240%;
  --omni-chatTask-flow-duration: 14s;
  --omni-chatTask-orb-filter: blur(48px);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(116, 138, 184, 0.34) 0%, rgba(116, 138, 184, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(156, 148, 182, 0.30) 0%, rgba(156, 148, 182, 0) 70%);
  --omni-chatTask-orb-3: none;
  --omni-chatTask-orb-4: none;
  --omni-chatTask-extra-orbs-display: none;
  --omni-chatTask-sheen-display: block;
  --omni-chatTask-sheen-bg: linear-gradient(112deg, rgba(255, 255, 255, 0) 24%, rgba(255, 255, 255, 0.44) 47%, rgba(232, 238, 250, 0.52) 52%, rgba(255, 255, 255, 0) 76%);
  --omni-chatTask-grain-display: block;
  --omni-chatTask-grain-opacity: 0.028;
  --omni-chatTask-grain-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140' viewBox='0 0 140 140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.82' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)' opacity='1'/%3E%3C/svg%3E");
}
.omni-ui-chatTaskCard[data-state="waiting"][data-waiting-kind="manual"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #f7f5f0 0%, #efe6d6 34%, #eae1d4 66%, #f6f3ec 100%);
  --omni-chatTask-flow-duration: 13s;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(196, 162, 110, 0.32) 0%, rgba(196, 162, 110, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(178, 132, 98, 0.26) 0%, rgba(178, 132, 98, 0) 70%);
}
.omni-ui-chatTaskCard[data-state="waiting"][data-waiting-kind="assistant"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #f2f5fa 0%, #dce4f0 34%, #e6e8f2 66%, #f0f3f8 100%);
  --omni-chatTask-flow-duration: 13s;
}
.omni-ui-chatTaskCard[data-state="waiting"][data-waiting-kind="hardguard"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #f8f3f3 0%, #eedddd 34%, #f1e3de 66%, #f7f2f2 100%);
  --omni-chatTask-flow-duration: 12s;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(186, 112, 118, 0.30) 0%, rgba(186, 112, 118, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(178, 128, 106, 0.25) 0%, rgba(178, 128, 106, 0) 70%);
}
.omni-ui-chatTaskCard[data-state="done"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #f5f8f7 0%, #e7efec 52%, #edf1f6 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(102, 152, 138, 0.16) 0%, rgba(102, 152, 138, 0) 72%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(118, 138, 174, 0.14) 0%, rgba(118, 138, 174, 0) 72%);
}
.omni-ui-chatTaskCard[data-state="error"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #f8f4f4 0%, #f1e4e4 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(182, 110, 114, 0.18) 0%, rgba(182, 110, 114, 0) 72%);
  --omni-chatTask-orb-2: none;
}
.omni-ui-chatTaskCard[data-state="stopped"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #f5f6f8 0%, #eceef2 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(136, 144, 158, 0.14) 0%, rgba(136, 144, 158, 0) 72%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(136, 144, 158, 0.14) 0%, rgba(136, 144, 158, 0) 72%);
}

[data-ds-dark-theme] .omni-ui-chatTaskCard{
  --omni-chatTask-shadow: 0 8px 26px rgba(0, 0, 0, 0.38), 0 1px 0 rgba(255, 255, 255, 0.05);
  --omni-chatTask-shadow-hover: 0 10px 30px rgba(0, 0, 0, 0.48);
  --omni-chatTask-rim: rgba(255, 255, 255, 0.10);
  --omni-chatTask-hero-ink: #edf0f7;
  --omni-chatTask-hero-sub: #a3abbd;
  --omni-chatTask-glass-bg: rgba(22, 25, 34, 0.72);
  --omni-chatTask-glass-bg-hover: rgba(28, 32, 44, 0.82);
  --omni-chatTask-glass-border: rgba(255, 255, 255, 0.09);
  --omni-chatTask-glass-inset: rgba(255, 255, 255, 0.07);
  --omni-chatTask-glass-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
  --omni-chatTask-glass-filter: blur(20px) saturate(110%);
  --omni-chatTask-pill-bg: rgba(255, 255, 255, 0.12);
  --omni-chatTask-pill-border: rgba(255, 255, 255, 0.20);
  --omni-chatTask-pill-shadow: 0 2px 6px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.12);
  --omni-chatTask-seg-bg: rgba(0, 0, 0, 0.28);
  --omni-chatTask-seg-border: rgba(255, 255, 255, 0.10);
  --omni-chatTask-seg-active-bg: rgba(255, 255, 255, 0.16);
  --omni-chatTask-seg-active-ink: #f4f6fb;
  --omni-chatTask-seg-active-shadow: 0 1px 4px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.16);
  --omni-chatTask-divider: rgba(255, 255, 255, 0.07);
  --omni-chatTask-stop-bg: rgba(255, 255, 255, 0.06);
  --omni-chatTask-stop-hover-bg: rgba(248, 113, 113, 0.16);
  --omni-chatTask-stop-hover-border: rgba(248, 113, 113, 0.42);
  --omni-chatTask-stop-hover-ink: #fca5a5;
  --omni-chatTask-stop-confirm-bg: #dc2626;
  --omni-chatTask-stop-confirm-ink: #ffffff;
  --omni-chatTask-error-bg: rgba(248, 113, 113, 0.14);
  --omni-chatTask-error-border: rgba(248, 113, 113, 0.36);
  --omni-chatTask-error-ink: #fca5a5;
  --omni-chatTask-emblem-bg: linear-gradient(145deg, #2b3242 0%, #1c202b 100%);
  --omni-chatTask-emblem-border: rgba(255, 255, 255, 0.16);
  --omni-chatTask-emblem-shadow: 0 2px 8px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.14);
  --omni-chatTask-emblem-ink: #eef1f8;
  --omni-chatTask-backdrop: linear-gradient(125deg, #12141a 0%, #1a2030 34%, #201e2e 68%, #161a24 100%);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(82, 108, 168, 0.28) 0%, rgba(82, 108, 168, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(122, 108, 162, 0.24) 0%, rgba(122, 108, 162, 0) 70%);
  --omni-chatTask-sheen-bg: linear-gradient(112deg, rgba(255, 255, 255, 0) 26%, rgba(216, 226, 255, 0.065) 48%, rgba(176, 198, 255, 0.095) 52%, rgba(255, 255, 255, 0) 74%);
  --omni-chatTask-grain-opacity: 0.04;
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-state="waiting"][data-waiting-kind="manual"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #1a1814 0%, #262018 34%, #231b16 66%, #1b1815 100%);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(196, 162, 110, 0.24) 0%, rgba(196, 162, 110, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(178, 132, 98, 0.20) 0%, rgba(178, 132, 98, 0) 70%);
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-state="waiting"][data-waiting-kind="assistant"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #141923 0%, #1b2436 34%, #1e2030 66%, #161b26 100%);
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-state="waiting"][data-waiting-kind="hardguard"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #1f1517 0%, #2b191c 34%, #271b18 66%, #1e1517 100%);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(186, 112, 118, 0.24) 0%, rgba(186, 112, 118, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(178, 128, 106, 0.20) 0%, rgba(178, 128, 106, 0) 70%);
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-state="done"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #141919 0%, #192222 52%, #171b22 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(102, 152, 138, 0.14) 0%, rgba(102, 152, 138, 0) 72%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(118, 138, 174, 0.12) 0%, rgba(118, 138, 174, 0) 72%);
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-state="error"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #1d1517 0%, #24181b 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(182, 110, 114, 0.16) 0%, rgba(182, 110, 114, 0) 72%);
  --omni-chatTask-orb-2: none;
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-state="stopped"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #16181d 0%, #1c1f26 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(136, 144, 158, 0.12) 0%, rgba(136, 144, 158, 0) 72%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(136, 144, 158, 0.12) 0%, rgba(136, 144, 158, 0) 72%);
}

/* ChatTaskCard — Appearance 2: Aurora Luminous Glass */
.omni-ui-chatTaskCard[data-appearance="aurora"]{
  --omni-chatTask-radius: 20px;
  --omni-chatTask-rim: rgba(120, 142, 232, 0.24);
  --omni-chatTask-hero-ink: #172044;
  --omni-chatTask-hero-sub: #475478;
  --omni-chatTask-glass-bg: rgba(255, 255, 255, 0.56);
  --omni-chatTask-glass-bg-hover: rgba(255, 255, 255, 0.72);
  --omni-chatTask-glass-border: rgba(255, 255, 255, 0.72);
  --omni-chatTask-glass-inset: rgba(255, 255, 255, 0.90);
  --omni-chatTask-glass-shadow: 0 6px 20px rgba(74, 96, 178, 0.08);
  --omni-chatTask-glass-filter: blur(24px) saturate(185%);
  --omni-chatTask-glass-radius: 14px;
  --omni-chatTask-pill-bg: rgba(255, 255, 255, 0.78);
  --omni-chatTask-pill-border: rgba(74, 96, 178, 0.18);
  --omni-chatTask-pill-shadow: 0 2px 8px rgba(74, 96, 178, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.92);
  --omni-chatTask-pill-filter: blur(14px);
  --omni-chatTask-btn-filter: blur(14px);
  --omni-chatTask-seg-bg: rgba(74, 96, 178, 0.10);
  --omni-chatTask-seg-border: rgba(255, 255, 255, 0.45);
  --omni-chatTask-seg-active-bg: rgba(255, 255, 255, 0.90);
  --omni-chatTask-seg-active-ink: #172044;
  --omni-chatTask-seg-active-shadow: 0 2px 8px rgba(74, 96, 178, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.96);
  --omni-chatTask-divider: rgba(65, 92, 165, 0.10);
  --omni-chatTask-stop-bg: rgba(255, 255, 255, 0.46);
  --omni-chatTask-stop-hover-bg: rgba(239, 68, 68, 0.10);
  --omni-chatTask-stop-hover-border: rgba(239, 68, 68, 0.38);
  --omni-chatTask-stop-hover-ink: #d92d20;
  --omni-chatTask-stop-confirm-bg: #e02d3c;
  --omni-chatTask-stop-confirm-ink: #ffffff;
  --omni-chatTask-error-bg: rgba(239, 68, 68, 0.10);
  --omni-chatTask-error-border: rgba(239, 68, 68, 0.30);
  --omni-chatTask-error-ink: #d92d20;
  --omni-chatTask-emblem-bg: linear-gradient(135deg, #4b6cf0 0%, #6d5ce8 100%);
  --omni-chatTask-emblem-border: rgba(255, 255, 255, 0.52);
  --omni-chatTask-emblem-shadow: 0 3px 10px rgba(75, 108, 240, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.36);
  --omni-chatTask-emblem-ink: #ffffff;
  --omni-chatTask-backdrop: linear-gradient(125deg, #eef2ff 0%, #cedbfd 30%, #dfd5fe 64%, #d3eeff 100%);
  --omni-chatTask-backdrop-size: 260% 260%;
  --omni-chatTask-flow-duration: 11s;
  --omni-chatTask-orb-filter: blur(40px);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(96, 146, 255, 0.52) 0%, rgba(96, 146, 255, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(164, 128, 255, 0.46) 0%, rgba(164, 128, 255, 0) 70%);
  --omni-chatTask-orb-3: radial-gradient(circle, rgba(86, 212, 236, 0.44) 0%, rgba(86, 212, 236, 0) 70%);
  --omni-chatTask-orb-4: radial-gradient(circle, rgba(130, 152, 255, 0.42) 0%, rgba(130, 152, 255, 0) 70%);
  --omni-chatTask-extra-orbs-display: block;
  --omni-chatTask-sheen-display: none;
  --omni-chatTask-grain-display: none;
}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"][data-waiting-kind="manual"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #fff6e9 0%, #fde5bf 35%, #fbd8ca 70%, #eef2ff 100%);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(245, 168, 60, 0.48) 0%, rgba(245, 168, 60, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(244, 126, 98, 0.36) 0%, rgba(244, 126, 98, 0) 70%);
  --omni-chatTask-orb-3: radial-gradient(circle, rgba(255, 206, 120, 0.40) 0%, rgba(255, 206, 120, 0) 70%);
  --omni-chatTask-orb-4: radial-gradient(circle, rgba(130, 156, 240, 0.28) 0%, rgba(130, 156, 240, 0) 70%);
}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"][data-waiting-kind="assistant"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #eef6ff 0%, #c8e1ff 35%, #d9d6ff 70%, #d4f1ff 100%);
}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"][data-waiting-kind="hardguard"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #fff1f2 0%, #fecdd3 35%, #fde2d8 70%, #eef2ff 100%);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(244, 88, 108, 0.46) 0%, rgba(244, 88, 108, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(245, 138, 86, 0.38) 0%, rgba(245, 138, 86, 0) 70%);
  --omni-chatTask-orb-3: radial-gradient(circle, rgba(251, 146, 172, 0.34) 0%, rgba(251, 146, 172, 0) 70%);
  --omni-chatTask-orb-4: radial-gradient(circle, rgba(164, 128, 255, 0.24) 0%, rgba(164, 128, 255, 0) 70%);
}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="done"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #edfbf4 0%, #d4f4e4 52%, #e0eeff 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(56, 198, 128, 0.26) 0%, rgba(56, 198, 128, 0) 72%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(96, 165, 250, 0.24) 0%, rgba(96, 165, 250, 0) 72%);
  --omni-chatTask-orb-3: none;
  --omni-chatTask-orb-4: none;
}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="error"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #fff2f2 0%, #ffe0e3 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(239, 98, 112, 0.24) 0%, rgba(239, 98, 112, 0) 72%);
  --omni-chatTask-orb-2: none;
  --omni-chatTask-orb-3: none;
  --omni-chatTask-orb-4: none;
}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="stopped"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #f3f5f8 0%, #e7ecf3 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(136, 148, 168, 0.20) 0%, rgba(136, 148, 168, 0) 72%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(136, 148, 168, 0.16) 0%, rgba(136, 148, 168, 0) 72%);
  --omni-chatTask-orb-3: none;
  --omni-chatTask-orb-4: none;
}

[data-ds-dark-theme] .omni-ui-chatTaskCard[data-appearance="aurora"]{
  --omni-chatTask-rim: rgba(140, 166, 255, 0.26);
  --omni-chatTask-hero-ink: #eef2ff;
  --omni-chatTask-hero-sub: #a8b7dc;
  --omni-chatTask-glass-bg: rgba(24, 27, 36, 0.50);
  --omni-chatTask-glass-bg-hover: rgba(30, 35, 48, 0.68);
  --omni-chatTask-glass-border: rgba(255, 255, 255, 0.14);
  --omni-chatTask-glass-inset: rgba(255, 255, 255, 0.10);
  --omni-chatTask-glass-shadow: 0 6px 22px rgba(0, 0, 0, 0.34);
  --omni-chatTask-glass-filter: blur(24px) saturate(160%);
  --omni-chatTask-pill-bg: rgba(255, 255, 255, 0.15);
  --omni-chatTask-pill-border: rgba(255, 255, 255, 0.24);
  --omni-chatTask-pill-shadow: 0 2px 8px rgba(0, 0, 0, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.16);
  --omni-chatTask-seg-bg: rgba(10, 14, 28, 0.38);
  --omni-chatTask-seg-border: rgba(255, 255, 255, 0.14);
  --omni-chatTask-seg-active-bg: rgba(255, 255, 255, 0.18);
  --omni-chatTask-seg-active-ink: #eef2ff;
  --omni-chatTask-seg-active-shadow: 0 2px 8px rgba(0, 0, 0, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.20);
  --omni-chatTask-divider: rgba(255, 255, 255, 0.09);
  --omni-chatTask-stop-bg: rgba(255, 255, 255, 0.10);
  --omni-chatTask-stop-hover-bg: rgba(248, 113, 113, 0.18);
  --omni-chatTask-stop-hover-border: rgba(248, 113, 113, 0.46);
  --omni-chatTask-stop-hover-ink: #fecaca;
  --omni-chatTask-stop-confirm-bg: #dc2626;
  --omni-chatTask-stop-confirm-ink: #ffffff;
  --omni-chatTask-error-bg: rgba(248, 113, 113, 0.16);
  --omni-chatTask-error-border: rgba(248, 113, 113, 0.40);
  --omni-chatTask-error-ink: #fecaca;
  --omni-chatTask-emblem-bg: linear-gradient(135deg, #4b6cf0 0%, #7c5ce8 100%);
  --omni-chatTask-emblem-border: rgba(255, 255, 255, 0.28);
  --omni-chatTask-emblem-shadow: 0 3px 12px rgba(75, 108, 240, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.22);
  --omni-chatTask-backdrop: linear-gradient(125deg, #161d34 0%, #22254c 34%, #2b1f44 68%, #152b3b 100%);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(66, 118, 248, 0.44) 0%, rgba(66, 118, 248, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(132, 92, 246, 0.38) 0%, rgba(132, 92, 246, 0) 70%);
  --omni-chatTask-orb-3: radial-gradient(circle, rgba(38, 178, 210, 0.34) 0%, rgba(38, 178, 210, 0) 70%);
  --omni-chatTask-orb-4: radial-gradient(circle, rgba(98, 130, 255, 0.36) 0%, rgba(98, 130, 255, 0) 70%);
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"][data-waiting-kind="manual"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #271e14 0%, #3a2914 35%, #341d19 70%, #1c2236 100%);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(245, 158, 11, 0.34) 0%, rgba(245, 158, 11, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(236, 114, 72, 0.28) 0%, rgba(236, 114, 72, 0) 70%);
  --omni-chatTask-orb-3: radial-gradient(circle, rgba(245, 180, 72, 0.28) 0%, rgba(245, 180, 72, 0) 70%);
  --omni-chatTask-orb-4: radial-gradient(circle, rgba(96, 146, 255, 0.20) 0%, rgba(96, 146, 255, 0) 70%);
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"][data-waiting-kind="assistant"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #162038 0%, #1f2e54 35%, #27224a 70%, #152b3b 100%);
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"][data-waiting-kind="hardguard"]{
  --omni-chatTask-backdrop: linear-gradient(125deg, #2b161b 0%, #3d1822 35%, #341d1b 70%, #1b2034 100%);
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(239, 68, 68, 0.34) 0%, rgba(239, 68, 68, 0) 70%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(245, 128, 72, 0.26) 0%, rgba(245, 128, 72, 0) 70%);
  --omni-chatTask-orb-3: radial-gradient(circle, rgba(244, 114, 146, 0.24) 0%, rgba(244, 114, 146, 0) 70%);
  --omni-chatTask-orb-4: radial-gradient(circle, rgba(132, 92, 246, 0.18) 0%, rgba(132, 92, 246, 0) 70%);
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-appearance="aurora"][data-state="done"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #142620 0%, #163029 52%, #192438 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(34, 197, 94, 0.22) 0%, rgba(34, 197, 94, 0) 72%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(96, 165, 250, 0.18) 0%, rgba(96, 165, 250, 0) 72%);
  --omni-chatTask-orb-3: none;
  --omni-chatTask-orb-4: none;
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-appearance="aurora"][data-state="error"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #291619 0%, #33191e 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(239, 68, 68, 0.22) 0%, rgba(239, 68, 68, 0) 72%);
  --omni-chatTask-orb-2: none;
  --omni-chatTask-orb-3: none;
  --omni-chatTask-orb-4: none;
}
[data-ds-dark-theme] .omni-ui-chatTaskCard[data-appearance="aurora"][data-state="stopped"]{
  --omni-chatTask-backdrop: linear-gradient(135deg, #181b24 0%, #1e222e 100%);
  --omni-chatTask-backdrop-size: 100% 100%;
  --omni-chatTask-orb-1: radial-gradient(circle, rgba(136, 148, 168, 0.16) 0%, rgba(136, 148, 168, 0) 72%);
  --omni-chatTask-orb-2: radial-gradient(circle, rgba(136, 148, 168, 0.12) 0%, rgba(136, 148, 168, 0) 72%);
  --omni-chatTask-orb-3: none;
  --omni-chatTask-orb-4: none;
}

/* ACP Agent Emblem semantic palettes (shared across ChatTaskCard, Settings ListRow, and Drawer preview) */
.omni-ui-agentEmblem{
  --omni-chatTask-emblem-bg: linear-gradient(145deg, #272e3f 0%, #141824 100%);
  --omni-chatTask-emblem-border: rgba(255, 255, 255, 0.22);
  --omni-chatTask-emblem-shadow: 0 2px 6px rgba(15, 23, 42, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.16);
  --omni-chatTask-emblem-ink: #f4f6fb;
}
[data-ds-dark-theme] .omni-ui-agentEmblem{
  --omni-chatTask-emblem-bg: linear-gradient(145deg, #2b3242 0%, #1c202b 100%);
  --omni-chatTask-emblem-border: rgba(255, 255, 255, 0.16);
  --omni-chatTask-emblem-shadow: 0 2px 8px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.14);
  --omni-chatTask-emblem-ink: #eef1f8;
}
.omni-ui-agentEmblem[data-emblem-tone="amber"]{
  --omni-chatTask-emblem-bg: linear-gradient(145deg, #d97706 0%, #9a3412 100%);
  --omni-chatTask-emblem-border: rgba(255, 237, 213, 0.36);
  --omni-chatTask-emblem-shadow: 0 2px 8px rgba(180, 83, 9, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.28);
  --omni-chatTask-emblem-ink: #fff7ed;
}
.omni-ui-agentEmblem[data-emblem-tone="emerald"]{
  --omni-chatTask-emblem-bg: linear-gradient(145deg, #059669 0%, #065f46 100%);
  --omni-chatTask-emblem-border: rgba(209, 250, 229, 0.34);
  --omni-chatTask-emblem-shadow: 0 2px 8px rgba(5, 150, 105, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.26);
  --omni-chatTask-emblem-ink: #ecfdf5;
}
.omni-ui-agentEmblem[data-emblem-tone="slate"]{
  --omni-chatTask-emblem-bg: linear-gradient(145deg, #334155 0%, #1e293b 100%);
  --omni-chatTask-emblem-border: rgba(226, 232, 240, 0.26);
  --omni-chatTask-emblem-shadow: 0 2px 8px rgba(15, 23, 42, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.20);
  --omni-chatTask-emblem-ink: #f8fafc;
}
.omni-ui-agentEmblem[data-emblem-tone="cobalt"]{
  --omni-chatTask-emblem-bg: linear-gradient(145deg, #2563eb 0%, #1d4ed8 100%);
  --omni-chatTask-emblem-border: rgba(219, 234, 254, 0.36);
  --omni-chatTask-emblem-shadow: 0 2px 8px rgba(37, 99, 235, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.28);
  --omni-chatTask-emblem-ink: #eff6ff;
}
.omni-ui-agentEmblem[data-emblem-tone="violet"]{
  --omni-chatTask-emblem-bg: linear-gradient(145deg, #7c3aed 0%, #5b21b6 100%);
  --omni-chatTask-emblem-border: rgba(237, 233, 254, 0.36);
  --omni-chatTask-emblem-shadow: 0 2px 8px rgba(124, 58, 237, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.28);
  --omni-chatTask-emblem-ink: #f5f3ff;
}
.omni-ui-agentEmblem[data-emblem-tone="aurora"]{
  --omni-chatTask-emblem-bg: linear-gradient(135deg, #0ea5e9 0%, #4f46e5 100%);
  --omni-chatTask-emblem-border: rgba(224, 242, 254, 0.38);
  --omni-chatTask-emblem-shadow: 0 2px 8px rgba(79, 70, 229, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.30);
  --omni-chatTask-emblem-ink: #f0f9ff;
}
.omni-ui-agentEmblem[data-emblem-tone="image"]{
  --omni-chatTask-emblem-bg: #ffffff;
  --omni-chatTask-emblem-border: rgba(15, 23, 42, 0.14);
  --omni-chatTask-emblem-shadow: 0 1px 4px rgba(15, 23, 42, 0.12);
  --omni-chatTask-emblem-ink: #141926;
}
[data-ds-dark-theme] .omni-ui-agentEmblem[data-emblem-tone="image"]{
  --omni-chatTask-emblem-bg: rgba(255, 255, 255, 0.94);
  --omni-chatTask-emblem-border: rgba(255, 255, 255, 0.28);
  --omni-chatTask-emblem-shadow: 0 2px 6px rgba(0, 0, 0, 0.36);
  --omni-chatTask-emblem-ink: #141926;
}
`;

/** Primary button fills keep white text at AA; light/dark inks serve text and focus rings. */
export const THEME_ACCENT_PALETTES = {
  cobalt: { fill: '#1d4ed8', hover: '#1e40af', light: '#1d4ed8', dark: '#93baff' },
  indigo: { fill: '#4338ca', hover: '#3730a3', light: '#4338ca', dark: '#b8b0ff' },
  emerald: { fill: '#047857', hover: '#065f46', light: '#047857', dark: '#6ee7b7' },
  amber: { fill: '#92400e', hover: '#78350f', light: '#92400e', dark: '#fcd34d' },
  rose: { fill: '#be123c', hover: '#9f1239', light: '#be123c', dark: '#fda4af' },
} as const;

export const HOST_TOKEN_NAMES = [
  "--dsw-alias-label-primary",
  "--dsw-alias-label-secondary",
  "--dsw-alias-label-tertiary",
  "--dsw-alias-label-dimmed",
  "--dsw-alias-label-primary-foreground",
  "--dsw-alias-label-on-color",
  "--dsw-alias-link",
  "--dsw-alias-bg-base",
  "--dsw-alias-settings-card-fill",
  "--dsw-alias-card-fill",
  "--dsw-alias-bg-module-platform",
  "--dsw-alias-bg-layer-1",
  "--dsw-alias-bg-layer-2",
  "--dsw-alias-bg-layer-3",
  "--dsw-alias-bg-skeleton",
  "--dsw-alias-toast-bg",
  "--dsw-alias-toast-label",
  "--dsw-alias-toast-action",
  "--dsw-alias-bg-mask-1",
  "--dsw-alias-brand-primary",
  "--dsw-alias-button-primary-fill",
  "--dsw-alias-button-primary-hover",
  "--dsw-alias-interactive-bg-hover",
  "--dsw-alias-interactive-bg-active",
  "--dsw-alias-interactive-bg-hover-danger",
  "--dsw-alias-button-ghost-active-fill",
  "--dsw-alias-border-l1",
  "--dsw-alias-border-l2",
  "--dsw-alias-border-l3",
  "--dsw-alias-border-l4",
  "--dsw-alias-border-selected",
  "--dsw-alias-switch-thumb",
  "--dsw-alias-state-success-primary",
  "--dsw-alias-state-warn-primary",
  "--dsw-alias-state-warn-label",
  "--dsw-alias-state-error-primary",
  "--dsw-alias-state-business-primary",
  "--dsw-focus-ring-width",
  "--dsw-focus-ring-color",
  "--dsw-font-family",
  "--ds-font-family-code",
  "--dsw-radius-xs",
  "--dsw-radius-sm",
  "--dsw-radius-md",
  "--dsw-radius-lg",
  "--dsw-radius-xl",
  "--dsw-shadow-lv1",
  "--dsw-shadow-lv2",
  "--dsw-shadow-lv3",
  "--dsw-elevation-panel",
  "--dsw-elevation-prominent",
  "--ds-transition-duration-fast",
  "--ds-transition-duration",
  "--ds-transition-duration-slow",
  "--ds-ease-in-out",
  "--dsw-menu-surface-fill",
  "--dsw-menu-backdrop-filter",
  "--dsh-frame-chrome-top",
  "--dsh-frame-overlay-top",
] as const;
