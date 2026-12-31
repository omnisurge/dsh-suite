/**
 * Control sheet on top of tokens.ts. Components use --omni-* only.
 */
import { UI_SHEET_VERSION, uiSheetWins } from "./sheet-version.js";
import { THEME_ACCENT_PALETTES, THEME_OVERRIDE_STYLE_ID, TOKEN_SHEET } from "./tokens.js";

const CONTROLS = `
[hidden]{display:none!important}
/* Settings-page column: 760px bar width for pages that live inside the official settings surface. Do NOT use
 * it as a full main-panel page root — the sidebar pages fill the panel and carry their own padding (0.1.4
 * shipped that mistake: content was capped at 760px, left-aligned and flush with the sidebar edge). */
.omni-ui{color:var(--omni-label-primary);display:flex;flex-direction:column;gap:var(--omni-gap-section);max-width:760px}
/* Main-panel page root: fills the panel, owns the page padding, keeps the readable column centred on very
 * wide windows, and is the SCROLL CONTAINER for the page. The center column around the main slot is
 * display:flex / flex-direction:column / overflow:hidden, so a page that does not claim the leftover height is
 * clipped with no way to reach the rest (0.1.6: the skills tab with more than a screen of rows could not
 * scroll). flex:1 1 auto claims the height when the slot wrapper is a flex child, height:100% covers a
 * definite-height wrapper, and min-height:0 keeps the flex item shrinkable instead of growing the column. */
.omni-ui-page{box-sizing:border-box;color:var(--omni-label-primary);display:flex;flex-direction:column;gap:var(--omni-gap-section);width:100%;max-width:none;margin:0;padding:0;flex:1 1 auto;min-height:0;height:100%;overflow-y:auto;overscroll-behavior:contain}
.omni-ui-page:not(:has(>.omni-ui-pageHead--windowDrag)){max-width:1120px;margin:0 auto;padding:24px 32px 32px}
/* Embedded bundle-page content: fill and centre the readable column inside the official page, but do not own scrolling. The official page remains the scroll container; using .omni-ui-page here would create a nested scroll box and clip the bottom. */
.omni-ui-pageContent{box-sizing:border-box;color:var(--omni-label-primary);display:flex;flex-direction:column;gap:var(--omni-gap-section);width:100%;max-width:1120px;margin:0 auto;padding:24px 32px 32px}
.omni-ui-pageHead{display:flex;flex-direction:column;gap:4px}
.omni-ui-pageHead--windowDrag{width:100%;box-sizing:border-box;flex:none;padding:24px 0 0}
html[data-platform='darwin'] .omni-ui-pageHead--windowDrag{padding-top:calc(24px + var(--dsh-frame-top-clearance, 0px))}
.omni-ui-pageHeadInner{box-sizing:border-box;width:100%;max-width:1120px;margin:0 auto;padding:0 32px;display:flex;flex-direction:column;gap:4px}
.omni-ui-pageInner{box-sizing:border-box;width:100%;max-width:1120px;margin:0 auto;padding:0 32px 32px;display:flex;flex-direction:column;gap:var(--omni-gap-section);flex:1 1 auto}
.omni-ui-pageHeadRow{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap);min-width:0}
.omni-ui-pageHeadLead{display:flex;align-items:center;gap:var(--omni-gap-tight);min-width:0}
.omni-ui-pageMark{flex:none;display:inline-flex;align-items:center}
.omni-ui-pageTitle{margin:0;font-size:18px;font-weight:600;line-height:1.3;color:var(--omni-label-primary)}
.omni-ui-pageDesc{margin:0;font-size:13px;line-height:1.5;color:var(--omni-label-tertiary)}
.omni-ui-pageHeadActions{flex:none;display:flex;align-items:center;gap:var(--omni-gap-tight)}
.omni-ui-tabs{display:flex;align-items:flex-end;gap:22px;border-bottom:1px solid var(--omni-border);margin:0}
.omni-ui-tab{position:relative;appearance:none;border:0;padding:7px 1px 9px;background:transparent;color:var(--omni-label-tertiary);font:inherit;font-size:13px;line-height:20px;cursor:pointer}
.omni-ui-tab:hover,.omni-ui-tab[data-active="true"]{color:var(--omni-label-primary)}
.omni-ui-tab[data-active="true"]::after,.omni-ui-tab:focus-visible::after{position:absolute;right:0;bottom:-1px;left:0;height:2px;border-radius:2px 2px 0 0;background:var(--omni-label-primary);content:""}
.omni-ui-tab:focus-visible{outline:2px solid var(--omni-brand);outline-offset:2px;border-radius:2px}
.omni-ui-card{box-sizing:border-box;width:100%;min-width:0;list-style:none;border:1px solid var(--omni-border);border-radius:var(--omni-radius);background:var(--omni-card-bg, var(--omni-bg-surface, var(--omni-bg)));box-shadow:var(--omni-card-shadow, none);outline:var(--omni-card-rim, none);outline-offset:-1px;display:flex;flex-direction:column;transition:border-color var(--omni-duration-fast) var(--omni-ease-standard),background-color var(--omni-duration-fast) var(--omni-ease-standard),box-shadow var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-card--default,.omni-ui-card--subtle,.omni-ui-card--elevated,.omni-ui-card--interactive{padding:14px 16px;gap:var(--omni-gap-tight)}
.omni-ui-card--subtle{background:var(--omni-bg-subtle);border-color:var(--omni-border-subtle)}
.omni-ui-card--elevated{background:var(--omni-card-bg, var(--omni-bg-elevated));box-shadow:var(--omni-card-elevated-shadow, var(--omni-shadow-sm))}
.omni-ui-card--interactive{cursor:pointer}
.omni-ui-card--interactive:hover,.omni-ui-cardCollapsible:hover{border-color:var(--omni-border-strong)}
.omni-ui-card--interactive:hover{box-shadow:var(--omni-shadow-sm)}
.omni-ui-card--interactive:active{background:var(--omni-fill)}
.omni-ui-card--tone-ok{background:var(--omni-ok-soft);border-color:var(--omni-ok-border)}
.omni-ui-card--tone-warn{background:var(--omni-warn-soft);border-color:var(--omni-warn-border)}
.omni-ui-card--tone-err{background:var(--omni-danger-soft);border-color:var(--omni-danger-border)}
.omni-ui-card--tone-ok,.omni-ui-card--tone-warn,.omni-ui-card--tone-err,.omni-ui-card[data-selected="true"]{outline:none}
.omni-ui-card[data-selected="true"]{border-color:var(--omni-border-selected);box-shadow:inset 0 0 0 1px var(--omni-border-selected);background:var(--omni-fill-selected)}
.omni-ui-card[aria-disabled="true"]{opacity:.55;cursor:not-allowed}
.omni-ui-card[aria-disabled="true"] .omni-ui-cardHeader{cursor:not-allowed}
.omni-ui-cardOpen{border-color:var(--omni-border-strong)}
.omni-ui-cardTop{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:var(--omni-gap-tight);min-width:0}
.omni-ui-cardTop .omni-ui-cardTitleRow{justify-content:flex-start;gap:var(--omni-gap-tight);flex-wrap:wrap}
.omni-ui-cardHeadActions{display:flex;align-items:center;gap:var(--omni-gap-tight);flex:none}
/* Align title row, optional badge, receipt meta and headerActions on the same control-height centerline
   when headerActions are present, while keeping .omni-ui-cardTop flex-start so multi-line descriptions flow below. */
.omni-ui-cardTop--actions .omni-ui-cardTitleRow,.omni-ui-cardTop--actions>.omni-ui-cardMeta{min-height:var(--omni-control-height);align-items:center}
.omni-ui-cardTop--actions .omni-ui-cardTitleRow>.omni-ui-badge{align-self:center}
.omni-ui-cardTop--actions>.omni-ui-cardMeta{display:inline-flex}
.omni-ui-cardTop--actions>.omni-ui-cardHeadActions{min-height:var(--omni-control-height)}
.omni-ui-cardCollapsibleRow{display:flex;align-items:center;gap:var(--omni-gap-tight);padding-right:16px}
.omni-ui-cardCollapsibleRow>.omni-ui-cardHeader{flex:1;min-width:0}
.omni-ui-cardHeader{width:100%;appearance:none;border:0;background:none;font:inherit;color:inherit;text-align:left;cursor:pointer;display:flex;align-items:center;gap:var(--omni-gap);padding:14px 16px;border-radius:var(--omni-radius)}
.omni-ui-cardHeader:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:-2px}
.omni-ui-cardHeader:active:not(:disabled){background:var(--omni-fill)}
.omni-ui-cardHeadText{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px;min-height:calc(21px + 4px + 19.5px)}
.omni-ui-cardTop>.omni-ui-cardHeadText{min-height:0}
.omni-ui-cardHeader[data-compact="true"]{padding-block:12px;min-height:48px}
.omni-ui-cardHeader[data-compact="true"]>.omni-ui-cardHeadText{min-height:0}
.omni-ui-cardHeader[data-compact="true"]>.omni-ui-cardHeadText>.omni-ui-cardDesc{display:none}
.omni-ui-cardTitle{margin:0;font-size:var(--omni-text-lg);font-weight:var(--omni-weight-semibold);line-height:var(--omni-leading-lg);color:var(--omni-label-primary)}
.omni-ui-cardDesc{margin:0;font-size:13px;line-height:1.5;min-height:1.5em;color:var(--omni-label-tertiary);overflow-wrap:anywhere}
.omni-ui-chevron{flex:none;color:var(--omni-label-tertiary);transition:transform var(--omni-duration-base) var(--omni-ease-standard)}
.omni-ui-chevronOpen{transform:rotate(180deg)}
.omni-ui-cardBadge{flex:none}
.omni-ui-badge{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);border-radius:var(--omni-radius-pill);padding:2px 8px;font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);font-weight:var(--omni-weight-medium);white-space:nowrap;background:var(--omni-bg-muted);color:var(--omni-label-secondary);border:1px solid var(--omni-border-subtle);flex:none;align-self:flex-start;width:max-content;max-width:100%;box-sizing:border-box;transition:background-color var(--omni-duration-fast) var(--omni-ease-standard),color var(--omni-duration-fast) var(--omni-ease-standard),border-color var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-badgeLabel{min-width:0;overflow:hidden;text-overflow:ellipsis}
.omni-ui-badgeDot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.omni-ui-badgeSpin{box-sizing:border-box;width:8px;height:8px;border-radius:var(--omni-radius-pill);border:1.5px solid color-mix(in srgb,currentColor 28%,transparent);border-top-color:currentColor;flex:none;animation:omni-ui-busy-spin var(--omni-duration-spin) linear infinite}
.omni-ui-badgeOk{background:color-mix(in srgb,var(--omni-ok) 10%,var(--omni-bg-surface));border-color:var(--omni-ok-border);color:var(--omni-ok-label)}
.omni-ui-badgeOk .omni-ui-badgeDot{background:var(--omni-ok)}
.omni-ui-badgeWarn{background:color-mix(in srgb,var(--omni-warn) 12%,var(--omni-bg-surface));border-color:var(--omni-warn-border);color:var(--omni-warn-label)}
.omni-ui-badgeWarn .omni-ui-badgeDot{background:var(--omni-warn)}
.omni-ui-badgeErr{background:color-mix(in srgb,var(--omni-danger) 10%,var(--omni-bg-surface));border-color:var(--omni-danger-border);color:var(--omni-danger-label)}
.omni-ui-badgeErr .omni-ui-badgeDot{background:var(--omni-danger)}
.omni-ui-badgeMuted{background:var(--omni-bg-muted);border-color:var(--omni-border-subtle);color:var(--omni-label-secondary)}
.omni-ui-qrWrap{display:flex;flex-direction:column;gap:var(--omni-gap-tight);align-items:flex-start}
.omni-ui-qr{width:200px;height:200px;border:1px solid var(--omni-border);border-radius:var(--omni-radius-control);background:#fff;object-fit:contain;padding:8px;box-sizing:border-box}
.omni-ui-cardBody{display:flex;flex-direction:column;gap:var(--omni-gap);margin:0 16px;padding:var(--omni-gap-tight) 0 var(--omni-gap);border-top:1px solid var(--omni-border)}
/* Nested provider card body: same inset title/content rule as SettingsCard, but with a title-row action group. */
.omni-ui-cardBodyInset{display:flex;flex-direction:column;gap:var(--omni-gap);margin:0 16px;padding:var(--omni-gap-tight) 0 var(--omni-gap);border-top:1px solid var(--omni-border)}
.omni-ui-cardStatic{padding:14px 16px;gap:var(--omni-gap-tight)}
.omni-ui-cardStatic .omni-ui-cardBody{margin:0;padding:var(--omni-gap-tight) 0 0;border-top:1px solid var(--omni-border)}
.omni-ui-card--default .omni-ui-cardBody,.omni-ui-card--subtle .omni-ui-cardBody,.omni-ui-card--elevated .omni-ui-cardBody,.omni-ui-card--interactive .omni-ui-cardBody{margin:0;padding:var(--omni-gap-tight) 0 0;border-top:1px solid var(--omni-border-subtle)}
.omni-ui-card--noHeader .omni-ui-cardBody{border-top:0;padding-top:0}
.omni-ui-cardFooter{display:flex;flex-wrap:wrap;gap:var(--omni-gap-tight);align-items:center;justify-content:flex-end;margin:0 16px;padding:var(--omni-gap) 0 14px;border-top:1px solid var(--omni-border)}
.omni-ui-cardStatic .omni-ui-cardFooter{margin:0;padding:var(--omni-gap) 0 0}
.omni-ui-card--default .omni-ui-cardFooter,.omni-ui-card--subtle .omni-ui-cardFooter,.omni-ui-card--elevated .omni-ui-cardFooter,.omni-ui-card--interactive .omni-ui-cardFooter{margin:0;padding:var(--omni-gap) 0 0;border-top:1px solid var(--omni-border-subtle)}
.omni-ui-field{display:flex;flex-direction:column;gap:6px;min-width:0;width:100%}
.omni-ui-fieldHead{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.omni-ui-fieldHead>.omni-ui-label,.omni-ui-fieldHead>.omni-ui-labelRow{flex:1;min-width:0}
.omni-ui-labelOpt{margin-left:var(--omni-gap-xs);font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);font-weight:var(--omni-weight-regular);color:var(--omni-label-tertiary)}
.omni-ui-fieldFoot{display:flex;align-items:baseline;justify-content:space-between;gap:var(--omni-gap-tight);min-width:0}
.omni-ui-fieldFoot>.omni-ui-hint{flex:1;min-width:0;overflow-wrap:anywhere}
.omni-ui-fieldCounter{flex:none;margin-left:auto;font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);font-variant-numeric:tabular-nums;color:var(--omni-label-tertiary)}
.omni-ui-field--disabled .omni-ui-label{color:var(--omni-label-tertiary)}
.omni-ui-textAction{appearance:none;border:0;background:transparent;padding:0;font:inherit;font-size:12px;line-height:1.5;color:var(--omni-label-tertiary);cursor:pointer;white-space:nowrap}
.omni-ui-textAction:hover:not(:disabled){color:var(--omni-label-primary)}
.omni-ui-textAction:disabled{opacity:.4;cursor:default}
.omni-ui-textAction:focus-visible{outline:2px solid var(--omni-brand);outline-offset:2px;border-radius:2px}
.omni-ui-label{font-size:13px;font-weight:500;line-height:1.5;color:var(--omni-label-primary)}
.omni-ui-hint{margin:0;font-size:12px;line-height:1.5;color:var(--omni-label-tertiary)}
.omni-ui-hintError{color:var(--omni-label-error)}
.omni-ui-input,.omni-ui-textarea{appearance:none;border:1px solid var(--omni-border);background:var(--omni-bg);font:inherit;color:var(--omni-label-primary);border-radius:var(--omni-radius-control);font-size:13px;line-height:1.5;width:100%;box-sizing:border-box}
.omni-ui-input{height:var(--omni-control-height);padding:0 12px}
.omni-ui-textarea{min-height:72px;padding:8px 12px;resize:none;overflow:auto}
.omni-ui-notesPad{display:flex;flex-direction:column;gap:var(--omni-gap-tight);width:100%}
.omni-ui-notesMeta{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap);min-height:20px}
.omni-ui-notesStatus{display:flex;align-items:center;min-width:0}
.omni-ui-notesCount{flex:none;font-size:12px;line-height:1.4;font-variant-numeric:tabular-nums;color:var(--omni-label-tertiary)}
.omni-ui-notesCountWarn{color:var(--omni-warn)}
.omni-ui-notesCountOver{color:var(--omni-label-error)}
.omni-ui-textareaNotes{min-height:240px;padding:12px 14px;line-height:1.65;border-color:var(--omni-border)}
.omni-ui-input:focus-visible,.omni-ui-textarea:focus-visible{border-color:var(--omni-brand);outline:none}
.omni-ui-input[aria-invalid="true"],.omni-ui-textarea[aria-invalid="true"],.omni-ui-select[aria-invalid="true"]{border-color:var(--omni-danger)}
.omni-ui-input:disabled,.omni-ui-textarea:disabled{color:var(--omni-label-tertiary);cursor:default}
.omni-ui-input::placeholder,.omni-ui-textarea::placeholder{color:var(--omni-label-tertiary)}
.omni-ui-btn{position:relative;appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;min-height:var(--omni-control-height);border:1px solid var(--omni-border);border-radius:var(--omni-radius-control);padding:0 14px;font:inherit;font-size:13px;line-height:1.4;cursor:pointer;background:none;color:var(--omni-label-secondary)}
.omni-ui-btnSm:not(.omni-ui-btnLink){min-height:var(--omni-control-height-sm);padding:0 10px;font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm)}
.omni-ui-btn:hover:not(:disabled){color:var(--omni-label-primary);border-color:var(--omni-border-strong)}
.omni-ui-btn:disabled{opacity:.4;cursor:default}
.omni-ui-btn:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:1px}
.omni-ui-btnPrimary{background:var(--omni-primary-fill);color:var(--omni-label-on-primary);border-color:transparent}
.omni-ui-btnPrimary:hover:not(:disabled){background:var(--omni-primary-hover);color:var(--omni-label-on-primary);border-color:transparent}
.omni-ui-btnDanger{border-color:var(--omni-danger);color:var(--omni-danger)}
.omni-ui-btnDanger:hover:not(:disabled){border-color:var(--omni-danger);color:var(--omni-danger);background:var(--omni-danger-soft)}
.omni-ui-btnGhost{border-color:transparent;padding-inline:8px;color:var(--omni-label-secondary)}
.omni-ui-btnGhost:hover:not(:disabled){border-color:transparent;background:var(--omni-fill)}
.omni-ui-btnLink{background:transparent;border-color:transparent;min-height:20px;padding:0 2px;color:var(--omni-label-secondary);font-size:13px;line-height:20px}
.omni-ui-btnLink:hover:not(:disabled){background:transparent;border-color:transparent;color:var(--omni-label-primary);text-decoration:underline}
.omni-ui-btnDangerGhost:hover:not(:disabled),.omni-ui-btnDangerGhost:focus-visible{color:var(--omni-danger);background:var(--omni-danger-soft);border-color:transparent}
.omni-ui-btn[aria-busy=true]{cursor:progress;opacity:.72}
.omni-ui-btn[data-orbit="true"],.omni-ui-btn[data-orbit="true"]:disabled{opacity:1;cursor:progress;border-color:color-mix(in srgb,var(--omni-orbit-color) 42%,var(--omni-border));color:var(--omni-label-primary)}
.omni-ui-orbitRing{position:absolute;inset:-1px;pointer-events:none;border-radius:calc(var(--omni-radius-control) + 1px);overflow:visible}
.omni-ui-orbitDot{position:absolute;top:0;left:0;width:4px;height:4px;border-radius:50%;background:var(--omni-orbit-color);box-shadow:0 0 6px var(--omni-orbit-glow);offset-path:inset(0 round calc(var(--omni-radius-control) + 1px));offset-rotate:0deg;offset-distance:0%;opacity:0;will-change:offset-distance,opacity,transform;animation:omni-ui-orbit-chase 2.25s cubic-bezier(.58,.08,.24,.96) infinite}
.omni-ui-orbitDot:nth-child(1){animation-delay:0s}
.omni-ui-orbitDot:nth-child(2){animation-delay:-0.14s}
.omni-ui-orbitDot:nth-child(3){animation-delay:-0.28s}
.omni-ui-orbitDot:nth-child(4){animation-delay:-0.42s}
.omni-ui-orbitDot:nth-child(5){animation-delay:-0.56s}
@keyframes omni-ui-orbit-chase{0%{offset-distance:0%;opacity:0;transform:scale(.68)}7%{opacity:1;transform:scale(1)}92%{opacity:1;transform:scale(1)}100%{offset-distance:100%;opacity:0;transform:scale(.68)}}
.omni-ui-btnRestartRequired:disabled{opacity:.78;cursor:not-allowed;border-style:dashed;border-color:var(--omni-warn-border);background:var(--omni-warn-soft);color:var(--omni-warn-label)}
.omni-ui-actionGroup{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:var(--omni-gap-section);max-width:100%;min-width:0}
.omni-ui-actionGroup--align-start{justify-content:flex-start}
.omni-ui-actionGroup--align-between{justify-content:space-between;width:100%}
.omni-ui-actionCluster{display:flex;flex-wrap:wrap;align-items:center;gap:var(--omni-gap-tight);min-width:0;max-width:100%}
.omni-ui-actionGroup .omni-ui-btn{max-width:100%;overflow-wrap:anywhere;min-height:34px}
.omni-ui-actionGroup .omni-ui-btnSm:not(.omni-ui-btnLink){min-height:var(--omni-control-height-sm)}
.omni-ui-formGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:var(--omni-gap-section);min-width:0}
.omni-ui-formGrid--2{grid-template-columns:repeat(2,minmax(0,1fr))}
.omni-ui-formGrid>*{min-width:0}
.omni-ui-check{display:flex;align-items:center;gap:var(--omni-gap-tight);min-height:34px;font-size:13px;line-height:1.5;color:var(--omni-label-primary);cursor:pointer;overflow-wrap:anywhere}
.omni-ui-check input{flex:none;margin:0;width:16px;height:16px;accent-color:var(--omni-brand)}
.omni-ui-check:has(input:disabled){opacity:.5;cursor:default}
.omni-ui-check input:focus-visible,.omni-ui-slider input:focus-visible{outline:2px solid var(--omni-brand);outline-offset:3px}
.omni-ui-checkContent{display:flex;flex-direction:column;min-width:0}
.omni-ui-controlHint{display:block}
.omni-ui-switch{align-items:flex-start;box-sizing:border-box;padding-block:7px}
.omni-ui-switch--between{width:100%;justify-content:space-between;gap:var(--omni-gap)}
.omni-ui-switch--between .omni-ui-checkContent{flex:1;min-width:0}
.omni-ui-switch--busy{opacity:.72;cursor:progress}
.omni-ui-switch input{appearance:none;box-sizing:border-box;width:36px;height:20px;margin:0;padding:2px;border:0;border-radius:var(--omni-radius-pill);background:var(--omni-switch-track);position:relative;cursor:inherit;flex:none;transition:background-color var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-switch input::before{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--omni-switch-thumb);box-shadow:var(--omni-shadow-sm);transform:translateX(0);transition:transform var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-switch input:checked{background:var(--omni-primary-fill)}
.omni-ui-switch input:checked::before{transform:translateX(16px);background:var(--omni-label-on-primary)}
.omni-ui-switch input:hover:not(:disabled){background:color-mix(in srgb,var(--omni-label-primary) 20%,transparent)}
.omni-ui-switch input:checked:hover:not(:disabled){background:var(--omni-primary-hover)}
.omni-ui-switch input:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:var(--omni-focus-ring-offset)}
.omni-ui-radioGroup{margin:0;padding:0;border:0;display:flex;flex-direction:column;gap:4px;min-width:0}
.omni-ui-radioGroup legend{margin-bottom:4px;padding:0}
.omni-ui-slider{display:flex;flex-direction:column;gap:var(--omni-gap-tight);min-width:0}
.omni-ui-slider output{font-size:12px;font-variant-numeric:tabular-nums;color:var(--omni-label-secondary)}
.omni-ui-slider input{width:100%;margin:0;min-height:32px;accent-color:var(--omni-brand);cursor:pointer}
.omni-ui-slider input:disabled{opacity:.5;cursor:default}
.omni-ui-disclosure{min-width:0;border-top:1px solid var(--omni-border)}
.omni-ui-listRow .omni-ui-disclosure{border-top:0}
.omni-ui-cardBody>.omni-ui-disclosure:first-child{border-top:0}
.omni-ui-disclosure>summary{padding:12px 0;cursor:pointer;font-size:13px;font-weight:500;color:var(--omni-label-primary);overflow-wrap:anywhere}
.omni-ui-disclosure>summary:focus-visible{outline:2px solid var(--omni-brand);outline-offset:2px}
.omni-ui-disclosure[open]>.omni-ui-stack{padding-bottom:12px}
.omni-ui-progress{display:flex;flex-direction:column;gap:var(--omni-gap-tight)}
.omni-ui-progress progress{width:100%;height:8px;accent-color:var(--omni-brand)}
.omni-ui-quotaDisplay,.omni-ui-quotaDisplayItem{min-width:0}
.omni-ui-quotaDisplayItem[data-level=normal]{--omni-quota-meter:var(--omni-brand);--omni-quota-number:color-mix(in srgb,var(--omni-brand) 90%,var(--omni-label-primary))}
.omni-ui-quotaDisplayItem[data-level=warn]{--omni-quota-meter:var(--omni-warn);--omni-quota-number:color-mix(in srgb,var(--omni-warn) 51%,var(--omni-label-primary))}
.omni-ui-quotaDisplayItem[data-level=low]{--omni-quota-meter:var(--omni-danger);--omni-quota-number:color-mix(in srgb,var(--omni-danger) 68%,var(--omni-label-primary))}
body[data-ds-dark-theme] .omni-ui-quotaDisplayItem[data-level=low]{--omni-quota-meter:color-mix(in srgb,var(--omni-danger) 70%,var(--omni-label-primary));--omni-quota-number:color-mix(in srgb,var(--omni-danger) 47%,var(--omni-label-primary))}
.omni-ui-quotaDisplayLabel{display:block;min-width:0}
.omni-ui-quotaDisplayName,.omni-ui-quotaDisplayValue{min-width:0;overflow-wrap:anywhere}
.omni-ui-quotaDisplayItem[data-level=plain] .omni-ui-label{min-width:0;overflow-wrap:anywhere}
.omni-ui-quotaDisplayValue{margin-inline-start:auto;color:var(--omni-quota-number,var(--omni-label-primary));font-variant-numeric:tabular-nums;text-align:end}
.omni-ui-quotaDisplay .omni-ui-hint{min-width:0;overflow-wrap:anywhere}
.omni-ui-quotaDisplayItem[data-level=muted] :is(.omni-ui-label,.omni-ui-hint,.omni-ui-quotaDisplayValue){color:var(--omni-label-tertiary)}
.omni-ui-quotaDisplayItem[data-level] progress{accent-color:var(--omni-quota-meter)}
@media(forced-colors:none){.omni-ui-quotaDisplayItem[data-level] progress{appearance:none;border:none;border-radius:6px;height:5px;background:color-mix(in srgb,var(--omni-label-secondary) 17%,transparent);overflow:hidden}.omni-ui-quotaDisplayItem progress::-webkit-progress-bar{background:transparent}.omni-ui-quotaDisplayItem progress::-webkit-progress-value{background:var(--omni-quota-meter);border-radius:6px}.omni-ui-quotaDisplayItem progress::-moz-progress-bar{background:var(--omni-quota-meter);border-radius:6px}}
@media(forced-colors:active){.omni-ui-quotaDisplayItem[data-level] progress{accent-color:Highlight}.omni-ui-quotaDisplayItem[data-level=muted] :is(.omni-ui-label,.omni-ui-hint,.omni-ui-quotaDisplayValue){color:GrayText}}
.omni-ui-skeleton{display:flex;flex-direction:column;gap:var(--omni-gap-tight)}
.omni-ui-skeleton span{display:block;height:14px;border-radius:4px;background:var(--omni-bg-skeleton,var(--omni-fill));animation:omni-ui-skeleton-pulse 1.4s ease-in-out infinite alternate}
@keyframes omni-ui-skeleton-pulse{to{opacity:.45}}
@media(prefers-reduced-motion:reduce){.omni-ui-skeleton span,.omni-ui-badge,.omni-ui-badgeSpin,.omni-ui-statusArc,.omni-ui-switch input,.omni-ui-switch input::before,.omni-ui-orbitDot{animation:none;transition:none}.omni-ui-orbitDot{display:none}.omni-ui-btn[data-orbit="true"]{border-color:var(--omni-orbit-color);box-shadow:inset 0 0 0 1px var(--omni-orbit-color)}}
@media(forced-colors:active){.omni-ui-switch input{border:1px solid ButtonText}.omni-ui-switch input:checked{background:Highlight}.omni-ui-switch input::before{background:ButtonText}.omni-ui-switch input:checked::before{background:HighlightText}.omni-ui-skeleton span{background:GrayText}.omni-ui-card{border:1px solid CanvasText}.omni-ui-card[data-selected="true"]{border-color:Highlight;box-shadow:inset 0 0 0 1px Highlight}.omni-ui-badge{border:1px solid CanvasText}.omni-ui-badgeDot{background:CanvasText}.omni-ui-statusDot{background:currentColor}.omni-ui-empty--card{border:1px solid CanvasText}.omni-ui-orbitDot{background:Highlight;box-shadow:none}}
@media(max-width:768px){.omni-ui-page,.omni-ui-pageContent{padding:20px 20px 28px}}
@media(max-width:768px){.omni-ui-page:has(>.omni-ui-pageHead--windowDrag){padding:0}.omni-ui-pageHeadInner{padding:0 20px}.omni-ui-pageInner{padding:0 20px 28px}}
@media(max-width:520px){.omni-ui-page,.omni-ui-pageContent{padding:16px 16px 24px}.omni-ui-page:has(>.omni-ui-pageHead--windowDrag){padding:0}.omni-ui-pageHeadInner{padding:0 16px}.omni-ui-pageInner{padding:0 16px 24px}.omni-ui-actionGroup{justify-content:flex-start}.omni-ui-actionGroup--stackMobile,.omni-ui-actionGroup--stackMobile .omni-ui-actionCluster{width:100%;flex-direction:column;align-items:stretch}.omni-ui-actionGroup--stackMobile .omni-ui-btn{width:100%}.omni-ui-formGrid--2{grid-template-columns:1fr}.omni-ui-card--default,.omni-ui-card--subtle,.omni-ui-card--elevated,.omni-ui-card--interactive,.omni-ui-cardStatic{padding:12px 14px}.omni-ui-empty--card{padding:20px 14px}}
.omni-ui-actions{display:flex;flex-wrap:wrap;gap:var(--omni-gap-tight)}
.omni-ui-empty{box-sizing:border-box;width:100%;min-width:0;display:flex;flex-direction:column;gap:var(--omni-gap);padding:var(--omni-gap-tight) 0}
.omni-ui-empty--card{padding:28px 20px;border:1px solid var(--omni-border-subtle);border-radius:var(--omni-radius);background:var(--omni-bg-subtle)}
.omni-ui-empty--inline{padding:20px 8px;border:0;background:transparent}
.omni-ui-empty--align-center{align-items:center;text-align:center}
.omni-ui-empty--align-start{align-items:flex-start;text-align:left}
.omni-ui-empty--align-center .omni-ui-actions{justify-content:center}
.omni-ui-empty--tone-error.omni-ui-empty--card{border-color:var(--omni-danger-border);background:var(--omni-danger-soft)}
.omni-ui-empty--tone-error .omni-ui-emptyTitle{color:var(--omni-danger-label)}
.omni-ui-emptyTitle{margin:0;font-size:var(--omni-text-base);line-height:var(--omni-leading-base);font-weight:var(--omni-weight-semibold);color:var(--omni-label-primary);max-width:44ch;overflow-wrap:anywhere}
.omni-ui-empty--inline .omni-ui-emptyTitle{font-size:var(--omni-text-md);line-height:var(--omni-leading-md);font-weight:var(--omni-weight-medium)}
.omni-ui-emptyDesc{margin:0;font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-tertiary);max-width:44ch;overflow-wrap:anywhere}
.omni-ui-link{color:var(--omni-brand);text-decoration:underline;text-underline-offset:2px;font-size:13px;line-height:1.5}
.omni-ui-link:hover{opacity:.85}
.omni-ui-status{margin:0;font-size:13px;line-height:1.5;color:var(--omni-label-secondary)}
.omni-ui-capsuleBlock{display:flex;flex-direction:column;gap:var(--omni-gap)}
.omni-ui-capsule{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:0;padding:3px;border:1px solid var(--omni-border);border-radius:var(--omni-radius-pill);background:var(--omni-bg-muted);width:fit-content;max-width:100%;isolation:isolate}
.omni-ui-capsuleThumb{display:block;position:absolute;inset:auto auto auto 0;z-index:0;pointer-events:none;transition:transform 360ms var(--omni-capsule-spring),width 300ms var(--omni-capsule-ease),top 260ms var(--omni-capsule-ease),height 260ms var(--omni-capsule-ease)}
.omni-ui-capsuleThumbBody{display:block;width:100%;height:100%;border-radius:var(--omni-radius-pill);background:var(--omni-label-primary);box-shadow:var(--omni-shadow-sm)}
.omni-ui-capsuleThumb.is-hopping>.omni-ui-capsuleThumbBody{animation:omni-ui-capsule-hop 380ms var(--omni-capsule-ease)}
@keyframes omni-ui-capsule-hop{0%,100%{transform:scale(1)}34%{transform:scale(var(--omni-capsule-stretch-x),var(--omni-capsule-squash-y))}72%{transform:scale(.975,1.025)}}
.omni-ui-capsuleItem{position:relative;z-index:1;appearance:none;border:0;background:transparent;font:inherit;font-size:13px;line-height:1.4;font-weight:500;color:var(--omni-label-secondary);padding:6px 14px;border-radius:var(--omni-radius-pill);cursor:pointer;white-space:nowrap;transition:color 220ms ease}
.omni-ui-capsuleItem:hover:not(:disabled):not(.omni-ui-capsuleItemActive){color:var(--omni-label-primary)}
.omni-ui-capsuleItem:disabled{opacity:.4;cursor:default}
.omni-ui-capsuleItem:focus-visible{outline:2px solid var(--omni-focus-ring-color);outline-offset:-2px}
.omni-ui-capsuleItemActive{background:var(--omni-label-primary);color:var(--omni-bg)}
.omni-ui-capsule[data-measured="true"] .omni-ui-capsuleItemActive{background:transparent}
.omni-ui-capsule:has(.omni-ui-capsuleItemActive:disabled)>.omni-ui-capsuleThumb{opacity:.4}
/* Keep wing wrappers unpositioned: secondary buttons share the track offset parent. */
.omni-ui-capsule[data-secondary-expanded]{box-sizing:border-box;flex-wrap:nowrap;overflow:auto;scrollbar-width:none}
.omni-ui-capsule.omni-ui-capsule--full[data-secondary-expanded]>.omni-ui-capsuleItem{flex:none}
.omni-ui-capsuleWing{display:inline-grid;flex:none;grid-template-columns:0fr;overflow:hidden;opacity:0;pointer-events:none;transition:grid-template-columns 380ms var(--omni-capsule-ease),opacity 240ms ease}
.omni-ui-capsuleWingInner{display:inline-flex;align-items:center;min-width:0;white-space:nowrap}
.omni-ui-capsuleWingDivider{position:relative;z-index:1;width:1px;height:14px;margin-inline:3px 4px;background:var(--omni-border-strong);opacity:0;transform:scaleY(.4);transition:opacity 240ms ease 90ms,transform 300ms var(--omni-capsule-ease) 90ms;flex:none}
.omni-ui-capsuleWing .omni-ui-capsuleItem{opacity:0;transform:translateX(-10px) scale(.93);transition:color 220ms ease,opacity 240ms ease,transform 340ms var(--omni-capsule-ease)}
.omni-ui-capsule[data-secondary-expanded="true"] .omni-ui-capsuleWing{grid-template-columns:1fr;opacity:1;pointer-events:auto}
.omni-ui-capsule[data-secondary-expanded="true"] .omni-ui-capsuleWingDivider{opacity:.85;transform:scaleY(1)}
.omni-ui-capsule[data-secondary-expanded="true"] .omni-ui-capsuleWing .omni-ui-capsuleItem{opacity:1;transform:none;transition-delay:65ms}
.omni-ui-capsule[data-secondary-expanded="true"] .omni-ui-capsuleWing .omni-ui-capsuleItem:not(:first-of-type){transition-delay:115ms}
.omni-ui-capsule[data-secondary-expanded="true"] .omni-ui-capsuleWing .omni-ui-capsuleItem:disabled{opacity:.4}
/* The measured thumb carries the disabled fade; keep the separate selected label legible. */
.omni-ui-capsule[data-measured="true"] .omni-ui-capsuleItemActive:disabled,.omni-ui-capsule[data-measured="true"] .omni-ui-capsuleWing .omni-ui-capsuleItemActive:disabled{opacity:1}
@media (forced-colors:active){.omni-ui-capsuleThumb{visibility:hidden}.omni-ui-capsule .omni-ui-capsuleItemActive,.omni-ui-capsule[data-measured="true"] .omni-ui-capsuleItemActive{background:Highlight;color:HighlightText;forced-color-adjust:none}}

/* Update card feedback: paint-only settlement; an omitted sweep does not change the row size. */
.omni-ui-checkAnchor{position:relative}
.omni-ui-checkSweep{position:absolute;inset:auto auto -4px 0;width:min(240px,100%);height:2px;border-radius:var(--omni-radius-pill);background:var(--omni-border-subtle);overflow:hidden;pointer-events:none}
.omni-ui-checkSweep::after{position:absolute;inset:0 auto 0 0;content:"";width:46%;border-radius:inherit;background:linear-gradient(90deg,transparent,var(--omni-info),transparent);animation:omni-ui-check-sweep 900ms var(--omni-ease-standard) infinite}
.omni-ui-checkSettling{animation:omni-ui-check-settle 220ms var(--omni-capsule-ease)}
.omni-ui-checkTimeFlash{animation:omni-ui-check-time 650ms var(--omni-capsule-ease)}
.omni-ui-checkDotPulse{animation:omni-ui-check-dot 520ms var(--omni-capsule-ease)}
.omni-ui-checkCtaReveal{animation:omni-ui-check-cta 260ms var(--omni-capsule-ease)}
@keyframes omni-ui-check-sweep{from{transform:translateX(-110%)}to{transform:translateX(240%)}}
@keyframes omni-ui-check-settle{from{opacity:.42}to{opacity:1}}
@keyframes omni-ui-check-time{from{color:var(--omni-info)}}
@keyframes omni-ui-check-dot{0%,100%{box-shadow:0 0 0 0 var(--omni-ok-soft)}55%{box-shadow:0 0 0 5px transparent}}
@keyframes omni-ui-check-cta{from{opacity:0}to{opacity:1}}

.omni-ui-sidebarUpdate{display:flex;justify-content:center;width:100%;min-width:0}
.omni-ui-sidebarUpdateTrigger{position:relative;appearance:none;box-sizing:border-box;display:flex;align-items:center;gap:var(--omni-gap-tight);width:100%;min-height:38px;padding:0 10px;border:1px solid var(--omni-border);border-radius:var(--omni-radius-control);background:var(--omni-bg);color:var(--omni-label-primary);cursor:pointer;font:inherit;font-size:var(--omni-text-sm);font-weight:var(--omni-weight-medium);box-shadow:var(--omni-shadow-sm);transition:background-color var(--omni-duration-fast) ease,border-color var(--omni-duration-fast) ease,box-shadow var(--omni-duration-fast) ease;animation:omni-ui-sidebar-update-in 220ms var(--omni-capsule-ease)}
.omni-ui-sidebarUpdateTrigger[data-tone="warn"]{background:color-mix(in srgb,var(--omni-bg) 82%,var(--omni-warn-soft))}
.omni-ui-sidebarUpdateTrigger[data-tone="ok"]{background:color-mix(in srgb,var(--omni-bg) 84%,var(--omni-ok-soft));border-color:var(--omni-ok-border)}
.omni-ui-sidebarUpdateTrigger[data-tone="err"]{background:color-mix(in srgb,var(--omni-bg) 84%,var(--omni-danger-soft));border-color:var(--omni-danger-border)}
.omni-ui-sidebarUpdateTrigger:hover{border-color:var(--omni-border-strong);background:var(--omni-bg);box-shadow:var(--omni-shadow)}
.omni-ui-sidebarUpdateTrigger:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:-2px}
.omni-ui-sidebarUpdateLabel{flex:1;min-width:0;text-align:start;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.omni-ui-sidebarUpdateChevron{color:var(--omni-label-tertiary);flex:none}
.omni-ui-sidebarUpdateDot{box-sizing:border-box;width:7px;height:7px;border-radius:50%;flex:none;background:var(--omni-label-tertiary)}
.omni-ui-sidebarUpdateTrigger[data-tone="warn"] .omni-ui-sidebarUpdateDot{background:var(--omni-warn)}
.omni-ui-sidebarUpdateTrigger[data-tone="ok"] .omni-ui-sidebarUpdateDot{background:var(--omni-ok)}
.omni-ui-sidebarUpdateTrigger[data-tone="err"] .omni-ui-sidebarUpdateDot{background:var(--omni-danger)}
.omni-ui-sidebarUpdate[data-wide="false"] .omni-ui-sidebarUpdateTrigger{justify-content:center;width:var(--omni-rail-size);height:var(--omni-rail-size);min-height:0;padding:0;background:var(--omni-bg)}
.omni-ui-sidebarUpdate[data-wide="false"] .omni-ui-sidebarUpdateTrigger>:is(.omni-ui-sidebarUpdateDot,.omni-ui-badgeSpin){position:absolute;top:4px;right:4px}
.omni-ui-sidebarUpdate[data-wide="false"] .omni-ui-sidebarUpdateTrigger>.omni-ui-sidebarUpdateDot{border:1px solid var(--omni-bg)}
.omni-ui-updatePopover,.omni-ui-sidebarUpdateTooltip{position:fixed;inset:auto auto var(--omni-update-bottom) var(--omni-update-left);box-sizing:border-box;margin:0;z-index:calc(var(--omni-z-drawer) - 1)}
.omni-ui-sidebarUpdateTooltip{isolation:isolate;padding:var(--omni-gap-xs) var(--omni-gap-tight);border:1px solid var(--omni-toast-glass-border,transparent);border-radius:var(--omni-radius-sm);pointer-events:none;background:transparent;box-shadow:var(--omni-shadow),var(--omni-toast-glass-rim,inset 0 0 0 transparent);color:var(--omni-toast-label);font:inherit;font-size:var(--omni-text-sm);max-width:min(240px,calc(100vw - 16px));overflow-wrap:anywhere}
.omni-ui-sidebarUpdateTooltip::before{content:"";position:absolute;inset:0;z-index:-1;border-radius:inherit;background:var(--omni-tooltip-glass-bg,var(--omni-toast-glass-bg,var(--omni-toast-bg)));-webkit-backdrop-filter:var(--omni-tooltip-glass-filter,var(--omni-toast-glass-filter,none));backdrop-filter:var(--omni-tooltip-glass-filter,var(--omni-toast-glass-filter,none));pointer-events:none}
.omni-ui-updatePopover{isolation:isolate;display:flex;flex-direction:column;width:min(316px,calc(100vw - 16px));max-height:calc(100vh - var(--omni-update-bottom) - max(8px,var(--omni-frame-overlay-top)));overflow:hidden;padding:0;border:1px solid var(--omni-floating-border,var(--omni-border-strong));border-radius:var(--omni-radius);background:transparent;box-shadow:var(--omni-shadow-lg),var(--omni-floating-rim,inset 0 0 0 transparent);color:var(--omni-label-primary);font:inherit;transform-origin:bottom left;animation:var(--omni-theme-overlay-animation,omni-ui-update-popover-in) var(--omni-duration-base) var(--omni-capsule-ease)}
.omni-ui-updatePopover::before{content:"";position:absolute;inset:0;z-index:-1;border-radius:inherit;background:var(--omni-floating-sheen,none),var(--omni-floating-bg,var(--omni-update-popover-bg,color-mix(in srgb,var(--omni-bg) 88%,transparent)));-webkit-backdrop-filter:var(--omni-floating-filter,var(--omni-update-popover-filter));backdrop-filter:var(--omni-floating-filter,var(--omni-update-popover-filter));pointer-events:none}
.omni-ui-updatePopover::before,.omni-ui-updatePopover>*{animation:var(--omni-theme-overlay-animation,omni-ui-surface-fade-in) var(--omni-duration-base) var(--omni-capsule-ease)}
.omni-ui-updatePopoverBacking{display:none;animation:var(--omni-theme-overlay-animation,omni-ui-update-popover-backing-in) var(--omni-duration-base) var(--omni-capsule-ease)}
.omni-ui-updatePopoverBacking[data-tooltip="true"]{animation:none}
html[data-platform='darwin'] .omni-ui-updatePopoverBacking{display:block;position:fixed;inset:auto auto var(--omni-update-bottom) var(--omni-update-left);width:var(--omni-update-width,0px);height:var(--omni-update-height,0px);box-sizing:border-box;margin:0;z-index:-1;border-radius:var(--omni-radius);background:var(--omni-bg-base);pointer-events:none;transform-origin:bottom left}
html[data-platform='darwin'] .omni-ui-updatePopoverBacking[data-tooltip="true"]{border-radius:var(--omni-radius-sm)}
html[data-platform='darwin'] .omni-ui-updatePopoverBacking[hidden]{display:none}
.omni-ui-updatePopover[data-below],html[data-platform='darwin'] .omni-ui-updatePopoverBacking[data-below]{top:var(--omni-update-top);bottom:auto;max-height:calc(100% - var(--omni-update-top) - 8px);transform-origin:top right}
html[data-platform='darwin'] body:has(dialog.omni-ui-drawer[open],dialog.omni-ui-dialog[open],dialog.omni-ui-confirmScrim[open],.omni-ui-confirmScrim:not(dialog):not([hidden]),.omni-ui-busyScrim:not([hidden]),.omni-ui-lightbox:not([hidden])){background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base,Canvas))}
.omni-ui-updatePopoverBody{box-sizing:border-box;display:flex;flex-direction:column;gap:var(--omni-gap);flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:14px}
.omni-ui-updatePopoverHeader{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);font-size:var(--omni-text-base)}
.omni-ui-updatePopover:focus{outline:none}
.omni-ui-updatePopoverVersion{color:var(--omni-label-secondary)}
.omni-ui-updateProgress{box-sizing:border-box;height:5px;flex:none;border-radius:var(--omni-radius-pill);background:var(--omni-bg-muted);border:1px solid var(--omni-border-subtle);overflow:hidden}
.omni-ui-updateProgressFill{height:100%;border-radius:inherit;background:var(--omni-primary-fill);transition:width 350ms var(--omni-capsule-ease)}
.omni-ui-updateProgressFill[data-indeterminate="true"]{width:42%;animation:omni-ui-update-progress 1.2s ease-in-out infinite}
@keyframes omni-ui-update-popover-in{from{transform:translateY(6px) scale(.97);border-color:transparent;box-shadow:none}to{transform:none}}
@keyframes omni-ui-update-popover-backing-in{from{opacity:0;transform:translateY(6px) scale(.97)}to{opacity:1;transform:none}}
@keyframes omni-ui-surface-fade-in{from{opacity:0}to{opacity:1}}
@keyframes omni-ui-surface-fade-out{from{opacity:1}to{opacity:0}}
@keyframes omni-ui-sidebar-update-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}
@keyframes omni-ui-update-progress{from{transform:translateX(-110%)}to{transform:translateX(260%)}}
@media (prefers-reduced-motion:reduce){.omni-ui-capsuleThumb,.omni-ui-capsuleThumb.is-hopping>.omni-ui-capsuleThumbBody,.omni-ui-capsuleWing,.omni-ui-capsuleWingDivider,.omni-ui-capsule .omni-ui-capsuleWing .omni-ui-capsuleItem,.omni-ui-capsuleItem,.omni-ui-checkSweep::after,.omni-ui-checkSettling,.omni-ui-checkTimeFlash,.omni-ui-checkDotPulse,.omni-ui-checkCtaReveal,.omni-ui-sidebarUpdateTrigger,.omni-ui-updatePopover,.omni-ui-updatePopover::before,.omni-ui-updatePopover>*,.omni-ui-updatePopoverBacking,.omni-ui-updateProgressFill[data-indeterminate="true"],.omni-ui-updateProgressFill{animation:none;transition:none}}
.omni-ui-dial{position:relative;box-sizing:border-box;flex:none;width:100%;min-width:0;height:34px;max-width:100%;overflow:hidden;overscroll-behavior:contain;border:0;border-radius:0;background:transparent;cursor:ew-resize;touch-action:none;user-select:none;outline:none;--omni-dial-item:96px;color:var(--omni-label-primary)}
.omni-ui-dial:focus-visible{outline:2px solid var(--omni-brand);outline-offset:2px}
.omni-ui-dialDisabled{opacity:.45;cursor:default}
.omni-ui-dialMarker{position:absolute;left:50%;top:1px;transform:translateX(-50%);z-index:4;width:0;height:0;border-left:5px solid transparent;border-right:5px solid transparent;border-top:6px solid var(--omni-brand);pointer-events:none}
.omni-ui-dialRail{position:absolute;left:12px;right:12px;z-index:3;height:0;border-top:1px solid var(--omni-border-strong);pointer-events:none}
.omni-ui-dialRailTop{top:9px}
.omni-ui-dialRailBottom{bottom:5px}
.omni-ui-dialFade{position:absolute;top:0;bottom:0;width:12%;z-index:2;pointer-events:none}
.omni-ui-dialFadeStart{left:0;background:linear-gradient(to right,var(--omni-bg,var(--dsw-alias-bg-layer-3,#fff)) 45%,transparent)}
.omni-ui-dialFadeEnd{right:0;background:linear-gradient(to left,var(--omni-bg,var(--dsw-alias-bg-layer-3,#fff)) 45%,transparent)}
.omni-ui-dialTrack{position:absolute;left:50%;top:0;z-index:0;display:flex;flex-direction:row;align-items:stretch;height:100%;box-sizing:border-box;will-change:transform}
.omni-ui-dialItem{display:flex;align-items:center;justify-content:center;flex:none;height:100%;padding:8px 8px 4px;box-sizing:border-box;font-size:12px;line-height:1.2;font-weight:500;color:var(--omni-label-tertiary);text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:transparent}
.omni-ui-dialItemActive{color:var(--omni-label-primary);font-weight:600;background:transparent}
.omni-ui-dialSr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.omni-ui-select{appearance:none;border:1px solid var(--omni-border);background:var(--omni-bg);font:inherit;color:var(--omni-label-primary);border-radius:var(--omni-radius-control);font-size:13px;line-height:1.5;height:var(--omni-control-height);padding:0 32px 0 12px;width:100%;box-sizing:border-box;background-image:linear-gradient(45deg,transparent 50%,var(--omni-label-tertiary) 50%),linear-gradient(135deg,var(--omni-label-tertiary) 50%,transparent 50%);background-position:calc(100% - 16px) 50%,calc(100% - 11px) 50%;background-size:5px 5px,5px 5px;background-repeat:no-repeat}
.omni-ui-select:focus-visible{border-color:var(--omni-brand);outline:none}
.omni-ui-select:disabled{color:var(--omni-label-tertiary);cursor:default}
.omni-ui-selectInline{width:auto;max-width:11em;height:28px;flex:none;padding:0 20px 0 8px;border:none;background-color:transparent;color:var(--omni-label-secondary);font-weight:500;line-height:20px;white-space:nowrap;cursor:pointer}
.omni-ui-selectInline:hover:not(:disabled){background-color:color-mix(in srgb,var(--omni-border) 55%,transparent);color:var(--omni-label-primary)}
.omni-ui-selectInline:focus-visible{border-color:transparent;outline:2px solid var(--omni-brand);outline-offset:2px}
.omni-ui-selectRow{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.2fr);gap:var(--omni-gap-tight);width:100%}
.omni-ui-tierRow{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.25fr) minmax(0,.75fr) auto;gap:var(--omni-gap-tight);align-items:center;width:100%}
.omni-ui-tierRowGrip{grid-template-columns:28px minmax(0,1fr) minmax(0,1.25fr) minmax(0,.75fr) auto}
.omni-ui-tierGrip{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:var(--omni-control-height);padding:0;border:0;border-radius:var(--omni-radius-control);background:transparent;color:var(--omni-label-tertiary);font:inherit;font-size:18px;line-height:1;cursor:grab;touch-action:none;user-select:none}
.omni-ui-tierGrip:hover,.omni-ui-tierGripActive{color:var(--omni-label-primary);background:color-mix(in srgb,var(--omni-border) 55%,transparent)}
.omni-ui-tierGripActive{cursor:grabbing}
.omni-ui-tierRowGhost{position:fixed;z-index:20;margin:0;box-sizing:border-box;opacity:.55;box-shadow:var(--omni-shadow);pointer-events:none;cursor:grabbing}
.omni-ui-tierRowDrop{position:relative}
.omni-ui-tierRowDrop::before{content:"";position:absolute;left:0;right:0;top:-3px;height:2px;border-radius:1px;background:var(--omni-brand);opacity:.9;pointer-events:none;transition:opacity .12s ease}
@media (prefers-reduced-motion:reduce){.omni-ui-tierRowDrop::before{transition:none}}
.omni-ui-tierGrip:focus-visible{outline:2px solid var(--omni-brand);outline-offset:1px}
.omni-ui-tierActions{display:flex;gap:4px;flex:none;justify-content:flex-end;min-width:28px}
.omni-ui-btnIcon{height:var(--omni-control-height);width:28px;min-height:0;padding:0;font-size:12px;line-height:1}
.omni-ui-kvList{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:var(--omni-gap-tight);width:100%}
.omni-ui-kvRow{list-style:none;display:grid;grid-template-columns:minmax(0,var(--omni-kv-label)) minmax(0,1fr) auto;gap:var(--omni-gap-tight);align-items:center;width:100%}
.omni-ui-kvValue{display:flex;flex-direction:column;gap:2px;min-width:0;font-size:12px;line-height:1.5;color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-mono{font-family:var(--omni-font-mono);letter-spacing:.01em}
.omni-ui-kvHint{font-size:11px;line-height:1.4;color:var(--omni-label-tertiary)}
.omni-ui-kvAction{display:flex;align-items:center;justify-content:flex-end}
.omni-ui-kvAdd{align-self:flex-start}
.omni-ui-kvEditorRow{box-sizing:border-box;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;gap:var(--omni-gap-tight);align-items:center;width:100%;min-width:0}
.omni-ui-kvEditorRow>*{min-width:0}
.omni-ui-oauthUrl{display:block;box-sizing:border-box;width:100%;min-width:0;max-width:100%;margin:0;padding:8px 10px;border:1px solid var(--omni-border-subtle);border-radius:var(--omni-radius-control);background:var(--omni-bg-control);color:var(--omni-link);font-family:var(--omni-font-mono);font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);overflow-wrap:anywhere;text-decoration:none}
a.omni-ui-oauthUrl:hover{text-decoration:underline;border-color:var(--omni-border)}
a.omni-ui-oauthUrl:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:var(--omni-focus-ring-offset)}
.omni-ui-codeBlock{box-sizing:border-box;margin:0;width:100%;min-width:0;max-width:100%;max-height:280px;overflow:auto;padding:10px 12px;border:1px solid var(--omni-border-subtle);border-radius:var(--omni-radius-control);background:var(--omni-bg-control);color:var(--omni-label-secondary);font-family:var(--omni-font-mono);font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);white-space:pre;tab-size:2}
.omni-ui-badgeRow{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
/* ADR-052 / gaps §5.2 行头基线：右侧动作组是一列 34px 高的控件，左侧标题行只有约 20px 的行盒；两者盒顶对齐时
   文字基线相差约 7px，看起来就是「右边比左边低一截」。修法不是动按钮高度，而是让**带动作的行**把标题行撑到控件高度
   并在其中居中——于是标题文字的视觉中心与按钮的视觉中心重合。只作用于带动作的行：普通行不该凭空变高。 */
.omni-ui-listRow--actions .omni-ui-badgeRow{min-height:var(--omni-control-height);align-content:center}
.omni-ui-stack{display:flex;flex-direction:column;gap:var(--omni-gap);width:100%}
.omni-ui-configPage{display:flex;flex-direction:column;gap:var(--omni-gap);width:100%;max-width:760px}
.omni-ui-lightbox{position:fixed;inset:var(--omni-frame-chrome-top) 0 0;z-index:1000;display:grid;place-items:center;padding:40px;-webkit-app-region:no-drag}
.omni-ui-lightboxMask{position:absolute;inset:0;background:var(--omni-floating-scrim-bg,var(--omni-scrim));-webkit-backdrop-filter:var(--omni-floating-scrim-filter,none);backdrop-filter:var(--omni-floating-scrim-filter,none)}
.omni-ui-lightboxStage{position:relative;display:grid;place-items:center;width:100%;height:100%;cursor:grab;touch-action:none}
.omni-ui-lightboxStage[data-dragging]{cursor:grabbing}
.omni-ui-lightboxImage{position:relative;display:grid;place-items:center;overflow:hidden;border-radius:var(--omni-radius);background:var(--omni-bg-elevated);box-shadow:var(--omni-shadow)}
.omni-ui-lightboxImage svg{display:block;width:100%;height:100%}
.omni-ui-lightboxTools{position:absolute;left:50%;bottom:20px;transform:translateX(-50%);display:flex;align-items:center;gap:4px;padding:4px;border:1px solid var(--omni-island-glass-border,var(--omni-border));border-radius:999px;background:var(--omni-island-glass-bg,var(--omni-bg-elevated));-webkit-backdrop-filter:var(--omni-island-glass-filter,none);backdrop-filter:var(--omni-island-glass-filter,none);box-shadow:var(--omni-shadow),var(--omni-island-glass-rim,inset 0 0 0 transparent)}
.omni-ui-lightboxTool{appearance:none;min-width:30px;height:30px;padding:0 8px;border:0;border-radius:999px;background:transparent;color:var(--omni-label-primary);font:inherit;font-size:14px;line-height:1;cursor:pointer}
.omni-ui-lightboxTool:hover{background:var(--omni-fill)}
.omni-ui-lightboxTool:focus-visible{outline:2px solid var(--omni-brand);outline-offset:1px}
.omni-ui-lightboxToolWide{font-size:12px;padding:0 10px}
.omni-ui-lightboxScale{min-width:44px;text-align:center;color:var(--omni-label-secondary);font-size:12px;font-variant-numeric:tabular-nums}
.omni-ui-lightboxClose{position:absolute;top:20px;right:20px;width:36px;height:36px;padding:0;border:1px solid var(--omni-island-glass-border,var(--omni-border));border-radius:999px;background:var(--omni-island-glass-bg,var(--omni-bg-elevated));-webkit-backdrop-filter:var(--omni-island-glass-filter,none);backdrop-filter:var(--omni-island-glass-filter,none);color:var(--omni-label-primary);font-size:20px;line-height:1;cursor:pointer;box-shadow:var(--omni-shadow),var(--omni-island-glass-rim,inset 0 0 0 transparent)}
.omni-ui-lightboxClose:hover{background:var(--omni-fill)}
.omni-ui-lightboxClose:focus-visible{outline:2px solid var(--omni-brand);outline-offset:2px}
.omni-ui-roleEntry{display:flex;flex-direction:column;gap:var(--omni-gap);width:100%}
.omni-ui-roleForm{display:flex;flex-direction:column;gap:var(--omni-gap);box-sizing:border-box;width:100%;padding:var(--omni-gap);border:1px solid var(--omni-border);border-radius:var(--omni-radius);background:var(--omni-bg-muted)}
.omni-ui-roleForm .omni-ui-cardFooter{margin:0;padding:var(--omni-gap) 0 0}
.omni-ui-cardList{display:flex;flex-direction:column;gap:var(--omni-gap-section);width:100%}
.omni-ui-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:var(--omni-gap-tight);width:100%}
.omni-ui-listRow{display:flex;align-items:flex-start;gap:var(--omni-gap);box-sizing:border-box;min-height:52px;min-width:0;width:100%;padding:10px 12px;border:1px solid var(--omni-border);border-radius:var(--omni-radius);background:var(--omni-bg);font:inherit;color:inherit;text-align:left}
.omni-ui-listRow[data-selected="true"]{border-color:var(--omni-border-selected);background:var(--omni-fill-selected)}
.omni-ui-listRow[data-error="true"]{border-color:var(--omni-danger);background:var(--omni-danger-soft);box-shadow:inset 0 0 0 1px var(--omni-danger-border)}
.omni-ui-listRow[aria-disabled="true"] .omni-ui-listMain{opacity:.55}
button.omni-ui-listRow{appearance:none;cursor:pointer}
button.omni-ui-listRow:hover{border-color:var(--omni-border-strong)}
button.omni-ui-listRow:focus-visible{outline:2px solid var(--omni-brand);outline-offset:1px}
.omni-ui-listMain{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.omni-ui-metaLine{font-size:12px;line-height:1.5;color:var(--omni-label-tertiary);overflow-wrap:anywhere}
.omni-ui-listRow .omni-ui-hint{font-size:13px;color:var(--omni-label-secondary)}
.omni-ui-listFacts{display:flex;flex-direction:column;gap:2px;margin-top:5px}
.omni-ui-listTitle{font-size:13px;font-weight:500;color:var(--omni-label-primary);overflow-wrap:anywhere}
.omni-ui-listMeta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;flex:none}
.omni-ui-listActions{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:flex-end;gap:var(--omni-gap-tight);flex:none;align-self:flex-start;min-width:7.5rem;max-width:100%}
/* ADR-141: compact rows keep a title/status line and exactly one summary line. */
.omni-ui-list--compact .omni-ui-badgeRow{flex-wrap:nowrap}
.omni-ui-list--compact .omni-ui-badgeRow>.omni-ui-badge{align-self:center}
.omni-ui-list--compact .omni-ui-listTitle,.omni-ui-list--compact .omni-ui-metaLine{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.omni-ui-metaWarn{color:var(--omni-warn-label);font-weight:var(--omni-weight-medium)}
.omni-ui-metaErr{color:var(--omni-danger-label);font-weight:var(--omni-weight-medium)}
.omni-ui-itemCard{display:flex;flex-direction:column;box-sizing:border-box;min-height:112px;min-width:0;padding:12px 12px 10px;border:1px solid var(--omni-border);border-radius:var(--omni-radius);background:var(--omni-bg)}
.omni-ui-itemCardMain{min-width:0;flex:1;display:flex;flex-direction:column;gap:6px;padding-bottom:10px}
.omni-ui-itemCardHead{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
.omni-ui-itemCardTitle{font-size:13px;font-weight:600;color:var(--omni-label-primary);overflow-wrap:anywhere;text-decoration:none}
a.omni-ui-itemCardTitle:hover{text-decoration:underline}
.omni-ui-itemCardDesc{margin:0;min-height:2.8em;font-size:12px;line-height:1.4;color:var(--omni-label-tertiary);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.omni-ui-itemCardActions{position:relative;display:flex;gap:6px;flex:none;flex-wrap:wrap;justify-content:flex-end;min-width:10.5rem;min-height:32px;align-items:center;padding-top:10px}
.omni-ui-itemCardActions::before{content:"";position:absolute;top:0;left:8px;right:8px;border-top:1px solid var(--omni-border);pointer-events:none}
.omni-ui-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:var(--omni-gap-tight);width:100%;min-width:0}
.omni-ui-toolbar>.omni-ui-input{flex:1 1 180px;min-width:0;width:auto}
.omni-ui-toolbar>.omni-ui-hint{flex:1;min-width:0}
.omni-ui-toolbar>.omni-ui-btn{flex:none;max-width:100%}
.omni-ui-toolbar:has(>.omni-ui-input[type="search"])>.omni-ui-btn{height:var(--omni-control-height);min-height:var(--omni-control-height);white-space:nowrap}
.omni-ui-valueLine{display:flex;flex-direction:row;align-items:center;gap:8px;min-width:0}
.omni-ui-valueLine>.omni-ui-valueText{flex:0 1 auto;min-width:0;overflow-wrap:anywhere;text-align:left}
.omni-ui-valueLine>.omni-ui-inlineEdit{flex:none}
.omni-ui-pencilBtn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:6px;color:var(--omni-label-tertiary);background:transparent;cursor:pointer}
.omni-ui-pencilBtn:hover{background:var(--omni-fill);color:var(--omni-label-secondary)}
/* 设计稿（variant-a）里铅笔一浮现就带 22×22 灰底；只在指针压到铅笔时给底色会和设计稿不一致。 */
.omni-ui-listRow:hover .omni-ui-pencilBtn,.omni-ui-listRow:focus-within .omni-ui-pencilBtn{background:var(--omni-fill);color:var(--omni-label-secondary)}
/* 值级动作不常驻：静息只有文字，整行悬停或键盘聚焦才露出铅笔（ADR-046）。触屏/无 hover 设备始终显示，否则等于没有入口。 */
.omni-ui-valueText{color:var(--omni-label-tertiary);text-decoration:none}
.omni-ui-valueText:hover:not(:disabled){color:var(--omni-label-secondary);text-decoration:none;background:transparent}
.omni-ui-inlineEdit{display:inline-flex;align-items:center;opacity:0;transition:opacity .12s ease}
.omni-ui-listRow:hover .omni-ui-inlineEdit,.omni-ui-listRow:focus-within .omni-ui-inlineEdit{opacity:1}
/* task-73：触屏没有 hover，铅笔常显时必须同时有设计稿的灰底与标签色，不能只剩一个没底的 glyph。 */
@media (hover:none){.omni-ui-pencilBtn{background:var(--omni-fill);color:var(--omni-label-secondary)}.omni-ui-inlineEdit{opacity:1}}
.omni-ui-excerpt{margin:0;width:100%;box-sizing:border-box;padding:8px 10px;border-radius:var(--omni-radius-control);border:1px solid var(--omni-border);background:var(--omni-bg);font:inherit;font-size:12px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--omni-label-secondary)}
.omni-ui-cardFooter>.omni-ui-btnPrimary:only-child{width:100%}
.omni-ui-toastHost{position:fixed;inset:auto auto var(--omni-toast-offset-bottom) 50%;transform:translateX(-50%);margin:0;padding:0;border:0;background:transparent;height:auto;overflow:visible;z-index:var(--omni-z-toast);display:flex;flex-direction:column;align-items:center;gap:var(--omni-gap-tight);width:max-content;max-width:min(480px,calc(100vw - 32px));pointer-events:none}
dialog.omni-ui-drawer>.omni-ui-toastHost{--omni-toast-offset-bottom:calc(var(--omni-drawer-footer-height) + var(--omni-gap))}
.omni-ui-toastItem,.omni-ui-toast{pointer-events:auto;box-sizing:border-box;display:inline-flex;align-items:center;gap:10px;min-height:40px;max-width:100%;padding:10px 14px;border:1px solid var(--omni-toast-glass-border,var(--omni-border-subtle));border-radius:var(--omni-radius-lg);background:var(--omni-toast-glass-bg,var(--omni-toast-bg));-webkit-backdrop-filter:var(--omni-toast-glass-filter,none);backdrop-filter:var(--omni-toast-glass-filter,none);box-shadow:var(--omni-shadow-lg),var(--omni-toast-glass-rim,inset 0 0 0 transparent);font-family:var(--omni-font-sans);font-size:var(--omni-text-md);line-height:var(--omni-leading-md);color:var(--omni-toast-label)}
.omni-ui-toastHost .omni-ui-toast{animation:omni-ui-toast-in var(--omni-duration-base) var(--omni-ease-enter)}
.omni-ui-toast--warn,.omni-ui-toastWarn{border-color:var(--omni-warn-border)}
.omni-ui-toast--danger,.omni-ui-toastDanger{border-color:var(--omni-danger-border)}
.omni-ui-toastIcon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--omni-toast-label)}
.omni-ui-toastIcon--ok{color:var(--omni-ok)}
.omni-ui-toastIcon--warn{color:var(--omni-warn)}
.omni-ui-toastIcon--danger{color:var(--omni-danger)}
.omni-ui-toastSpinner{box-sizing:border-box;width:14px;height:14px;border-radius:var(--omni-radius-pill);border:1.5px solid color-mix(in srgb,var(--omni-toast-label) 28%,transparent);border-top-color:var(--omni-toast-label);animation:omni-ui-busy-spin var(--omni-duration-spin) linear infinite}
.omni-ui-toastText{flex:1;min-width:0;white-space:pre-line;overflow-wrap:anywhere}
.omni-ui-toastAction{flex:none;appearance:none;border:0;border-radius:var(--omni-radius-xs);padding:2px 4px;background:transparent;font:inherit;font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);font-weight:var(--omni-weight-medium);cursor:pointer;color:var(--omni-toast-action)}
.omni-ui-toastAction:hover{opacity:.85;text-decoration:underline;text-underline-offset:2px}
.omni-ui-toastClose{flex:none;appearance:none;border:0;width:var(--omni-control-height-sm);height:var(--omni-control-height-sm);display:inline-flex;align-items:center;justify-content:center;border-radius:var(--omni-radius-control);background:transparent;font:inherit;font-size:16px;line-height:1;cursor:pointer;color:color-mix(in srgb,var(--omni-toast-label) 72%,transparent);padding:0}
.omni-ui-toastClose:hover{background:color-mix(in srgb,var(--omni-toast-label) 12%,transparent);color:var(--omni-toast-label)}
.omni-ui-toastAction:focus-visible,.omni-ui-toastClose:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:var(--omni-focus-ring-offset)}
@keyframes omni-ui-toast-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.omni-ui-busyScrim{position:fixed;inset:var(--omni-frame-chrome-top) 0 0;z-index:8900;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;-webkit-app-region:no-drag}
.omni-ui-busyScrim::before{content:"";position:absolute;inset:0;background:var(--omni-floating-scrim-bg,var(--omni-scrim));-webkit-backdrop-filter:var(--omni-floating-scrim-filter,none);backdrop-filter:var(--omni-floating-scrim-filter,none);pointer-events:none}
.omni-ui-busy{position:relative;isolation:isolate;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;gap:var(--omni-gap);min-width:min(240px,100%);padding:20px 24px;border:1px solid var(--omni-floating-border,var(--omni-border));border-radius:var(--omni-radius);background:transparent;box-shadow:var(--omni-shadow),var(--omni-floating-rim,inset 0 0 0 transparent);color:var(--omni-label-primary)}
.omni-ui-busy::before{content:"";position:absolute;inset:0;z-index:-1;border-radius:inherit;background:var(--omni-floating-sheen,none),var(--omni-floating-bg,var(--omni-bg));-webkit-backdrop-filter:var(--omni-floating-filter,none);backdrop-filter:var(--omni-floating-filter,none);pointer-events:none}
.omni-ui-busySpin{width:22px;height:22px;border:2px solid var(--omni-border);border-top-color:var(--omni-brand);border-radius:50%;animation:omni-ui-busy-spin .7s linear infinite}
.omni-ui-busyText{margin:0;font-size:14px;line-height:1.45;text-align:center}
@keyframes omni-ui-busy-spin{to{transform:rotate(360deg)}}
.omni-ui-confirmScrim{position:fixed;inset:var(--omni-frame-chrome-top) 0 0;z-index:var(--omni-z-dialog);margin:0;max-width:none;max-height:none;width:100vw;height:calc(100dvh - var(--omni-frame-chrome-top));overflow:visible;border:0;background:transparent;padding:var(--omni-gap-xl);box-sizing:border-box;color:var(--omni-label-primary);font-family:var(--omni-font-sans);outline:none;-webkit-app-region:no-drag}
.omni-ui-confirmScrim[open],.omni-ui-confirmScrim:not(dialog){display:flex;align-items:center;justify-content:center}
.omni-ui-confirmScrim:not(dialog)::before,dialog.omni-ui-confirmScrim:not(:modal)::before{content:"";position:absolute;inset:0;background:var(--omni-floating-scrim-bg,var(--omni-scrim));-webkit-backdrop-filter:var(--omni-floating-scrim-filter,none);backdrop-filter:var(--omni-floating-scrim-filter,none);pointer-events:none}
dialog.omni-ui-confirmScrim::backdrop{background:var(--omni-floating-scrim-bg,var(--omni-scrim));-webkit-backdrop-filter:var(--omni-floating-scrim-filter,none);backdrop-filter:var(--omni-floating-scrim-filter,none);inset:var(--omni-frame-chrome-top) 0 0;animation:var(--omni-theme-overlay-animation,omni-ui-backdrop-in) var(--omni-duration-base) var(--omni-ease-standard)}
.omni-ui-confirm{position:relative;isolation:isolate;box-sizing:border-box;display:flex;flex-direction:column;width:min(440px,100%);max-height:min(75dvh,600px,calc(100dvh - 48px - var(--omni-frame-chrome-top)));overflow:hidden;padding:0;border:1px solid var(--omni-floating-border,var(--omni-border));border-radius:var(--omni-radius-panel);background:transparent;box-shadow:var(--omni-elevation-prominent),var(--omni-floating-rim,inset 0 0 0 transparent);color:var(--omni-label-primary);animation:var(--omni-theme-overlay-animation,omni-ui-confirm-in) var(--omni-duration-base) var(--omni-ease-enter)}
.omni-ui-confirm::before{content:"";position:absolute;inset:0;z-index:-1;border-radius:inherit;background:var(--omni-floating-sheen,none),var(--omni-floating-bg,var(--omni-bg-elevated));-webkit-backdrop-filter:var(--omni-floating-filter,none);backdrop-filter:var(--omni-floating-filter,none);pointer-events:none}
.omni-ui-confirm::before,.omni-ui-confirm>*{animation:var(--omni-theme-overlay-animation,omni-ui-surface-fade-in) var(--omni-duration-base) var(--omni-ease-enter)}
.omni-ui-confirmBody{box-sizing:border-box;display:flex;flex-direction:column;gap:var(--omni-gap);flex:1 1 auto;min-height:0;overflow:auto;overscroll-behavior:contain;padding:var(--omni-gap-lg)}
.omni-ui-confirmTitle{margin:0;font-size:15px;font-weight:600;line-height:1.4}
.omni-ui-sheetHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.omni-ui-sheetTitleRow{display:flex;flex-wrap:wrap;align-items:center;gap:var(--omni-gap-tight);flex:1;min-width:0}
.omni-ui-sheetHead>.omni-ui-confirmTitle{flex:1;min-width:0}
.omni-ui-sheetTitleRow .omni-ui-confirmTitle{flex:0 1 auto;min-width:0}
.omni-ui-dismiss{appearance:none;border:0;background:transparent;padding:0;margin:0;font:inherit;font-size:13px;line-height:1.4;color:var(--omni-label-tertiary);cursor:pointer;flex:none}
.omni-ui-dismiss:hover:not(:disabled){color:var(--omni-label-primary)}
.omni-ui-dismiss:disabled{opacity:.4;cursor:default}
.omni-ui-dismiss:focus-visible{outline:2px solid var(--omni-brand);outline-offset:2px;border-radius:2px}
.omni-ui-confirmText{margin:0;font-size:13px;line-height:1.5;color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-confirmList{margin:0;padding:0;list-style:none;display:flex;flex-direction:column}
.omni-ui-confirmItem{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;padding:6px 0;border-bottom:1px solid var(--omni-border);font-size:13px;line-height:1.5}
.omni-ui-confirmItem:last-child{border-bottom:0}
.omni-ui-confirmItemPrimary{font-variant-numeric:tabular-nums;color:var(--omni-label-primary)}
.omni-ui-confirmItemSecondary{min-width:0;flex:1;color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-confirmItemMeta{font-variant-numeric:tabular-nums;color:var(--omni-label-tertiary)}
.omni-ui-confirmActions{display:flex;justify-content:flex-end;gap:var(--omni-gap-tight);margin-top:4px}
@keyframes omni-ui-confirm-in{from{transform:translateY(6px) scale(.98);border-color:transparent;box-shadow:none}to{transform:none}}
dialog.omni-ui-drawer,dialog.omni-ui-dialog{box-sizing:border-box;overflow:visible;border:0;padding:0;background:transparent;color:var(--omni-label-primary);font-family:var(--omni-font-sans);outline:none;-webkit-app-region:no-drag}
/* A native ::backdrop cannot host its own pseudo-elements; layer sheen, grain and fog on it. */
dialog.omni-ui-drawer::backdrop,dialog.omni-ui-dialog::backdrop{
  inset:var(--omni-frame-chrome-top) 0 0;
  background:transparent;
  background-image:var(--omni-scrim-sheen),var(--omni-scrim-grain),var(--omni-scrim-glass);
  -webkit-backdrop-filter:var(--omni-scrim-filter);backdrop-filter:var(--omni-scrim-filter);
  animation:var(--omni-theme-overlay-animation,omni-ui-backdrop-in) var(--omni-duration-base) var(--omni-ease-standard)
}
@keyframes omni-ui-backdrop-in{from{opacity:0}to{opacity:1}}
dialog.omni-ui-drawer{--omni-drawer-footer-height:calc(76px + env(safe-area-inset-bottom, 0px));position:fixed;inset:var(--omni-frame-chrome-top) 0 0 auto;margin:0 0 0 auto;padding:10px 10px 10px 0;height:calc(100dvh - var(--omni-frame-chrome-top));max-height:calc(100dvh - var(--omni-frame-chrome-top));max-width:calc(100vw - 32px);z-index:var(--omni-z-drawer)}
dialog.omni-ui-drawer.omni-ui-drawer--left{left:0;right:auto;margin:0 auto 0 0;padding:10px 0 10px 10px}
dialog.omni-ui-drawer.omni-ui-drawer--sm{width:min(380px,calc(100vw - 32px))}
dialog.omni-ui-drawer.omni-ui-drawer--md{width:min(460px,calc(100vw - 32px))}
dialog.omni-ui-drawer.omni-ui-drawer--lg{width:min(560px,calc(100vw - 32px))}
dialog.omni-ui-drawer[open] .omni-ui-drawerSurface{animation:var(--omni-theme-overlay-animation,omni-ui-drawer-right-in) var(--omni-duration-slow) var(--omni-ease-enter)}
dialog.omni-ui-drawer.omni-ui-drawer--left[open] .omni-ui-drawerSurface{animation:var(--omni-theme-overlay-animation,omni-ui-drawer-left-in) var(--omni-duration-slow) var(--omni-ease-enter)}
@keyframes omni-ui-drawer-right-in{from{transform:translate3d(100%,0,0)}to{transform:translate3d(0,0,0)}}
@keyframes omni-ui-drawer-left-in{from{transform:translate3d(-100%,0,0)}to{transform:translate3d(0,0,0)}}
.omni-ui-drawerSurface{
  position:relative;isolation:isolate;box-sizing:border-box;display:flex;flex-direction:column;width:100%;height:100%;overflow:hidden;
  background:transparent;border:1px solid var(--omni-drawer-glass-border);border-radius:var(--omni-theme-drawer-radius,16px);
  box-shadow:var(--omni-drawer-glass-shadow),var(--omni-drawer-glass-rim)
}
.omni-ui-drawerSurface::before{content:"";position:absolute;inset:0;z-index:-1;border-radius:inherit;background:var(--omni-drawer-glass-sheen,none),var(--omni-drawer-glass-bg);-webkit-backdrop-filter:var(--omni-drawer-glass-filter);backdrop-filter:var(--omni-drawer-glass-filter);pointer-events:none}
.omni-ui-drawerHandle{display:none;flex:none;width:36px;height:4px;margin:8px auto 0;border-radius:var(--omni-radius-pill);background:var(--omni-border-strong)}
.omni-ui-drawerHeader{flex:none;display:flex;align-items:flex-start;gap:var(--omni-gap);padding:var(--omni-gap) var(--omni-gap-lg);border-bottom:1px solid var(--omni-border-subtle)}
.omni-ui-drawerHeadText{flex:1;min-width:0;display:flex;flex-direction:column;gap:var(--omni-gap-xs)}
.omni-ui-drawerEyebrow{font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-tertiary)}
.omni-ui-drawerTitleRow{display:flex;flex-wrap:wrap;align-items:center;gap:var(--omni-gap-tight)}
.omni-ui-drawerTitle{margin:0;font-size:var(--omni-text-lg);font-weight:var(--omni-weight-semibold);line-height:var(--omni-leading-lg);color:var(--omni-label-primary);overflow-wrap:anywhere}
.omni-ui-drawerDesc{margin:0;font-size:var(--omni-text-md);line-height:var(--omni-leading-md);color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-drawerBody{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:var(--omni-gap-section) var(--omni-gap-lg);display:flex;flex-direction:column;gap:var(--omni-gap-section)}
.omni-ui-drawerBottom{flex:none;display:flex;flex-direction:column;background:var(--omni-drawer-footer-glass)}
.omni-ui-drawerFooterNotice,.omni-ui-dialogFooterNotice{flex:none;box-sizing:border-box;max-height:min(35dvh,220px);overflow-y:auto;overscroll-behavior:contain;padding:var(--omni-gap) var(--omni-gap-lg);border-top:1px solid var(--omni-border-subtle)}
.omni-ui-dialogFooterNotice{background:var(--omni-floating-footer-bg,var(--omni-bg-elevated))}
.omni-ui-drawerFooterNotice>.omni-ui-banner,.omni-ui-dialogFooterNotice>.omni-ui-banner{margin-top:0}
.omni-ui-drawerFooter{flex:none;padding:var(--omni-gap) var(--omni-gap-lg) calc(var(--omni-gap) + env(safe-area-inset-bottom, 0px));border-top:1px solid var(--omni-border-subtle);display:flex;flex-wrap:wrap;justify-content:flex-end;gap:var(--omni-gap-tight)}
dialog.omni-ui-dialog{inset:var(--omni-frame-chrome-top) 0 0;margin:auto;max-width:calc(100vw - 32px);max-height:calc(100dvh - 48px - var(--omni-frame-chrome-top));z-index:var(--omni-z-dialog);overflow:visible}
dialog.omni-ui-dialog.omni-ui-dialog--sm{width:min(380px,calc(100vw - 32px));max-height:min(75dvh,600px,calc(100dvh - 48px - var(--omni-frame-chrome-top)))}
dialog.omni-ui-dialog.omni-ui-dialog--md{width:min(480px,calc(100vw - 32px));max-height:min(80dvh,680px,calc(100dvh - 48px - var(--omni-frame-chrome-top)))}
dialog.omni-ui-dialog.omni-ui-dialog--lg{width:min(600px,calc(100vw - 32px));max-height:min(84dvh,760px,calc(100dvh - 48px - var(--omni-frame-chrome-top)))}
dialog.omni-ui-dialog[open] .omni-ui-dialogSurface{animation:var(--omni-theme-overlay-animation,omni-ui-dialog-in) var(--omni-duration-base) var(--omni-ease-enter)}
dialog.omni-ui-dialog[open] .omni-ui-dialogSurface::before,dialog.omni-ui-dialog[open] .omni-ui-dialogSurface>*{animation:var(--omni-theme-overlay-animation,omni-ui-surface-fade-in) var(--omni-duration-base) var(--omni-ease-enter)}
@keyframes omni-ui-dialog-in{from{transform:translateY(6px) scale(.98);border-color:transparent;box-shadow:none}to{transform:none}}
.omni-ui-dialogSurface{position:relative;isolation:isolate;box-sizing:border-box;display:flex;flex-direction:column;width:100%;max-height:inherit;border:1px solid var(--omni-floating-border,var(--omni-border));border-radius:var(--omni-radius-panel);background:transparent;box-shadow:var(--omni-elevation-prominent),var(--omni-floating-rim,inset 0 0 0 transparent);overflow:hidden}
.omni-ui-dialogSurface::before{content:"";position:absolute;inset:0;z-index:-1;border-radius:inherit;background:var(--omni-floating-sheen,none),var(--omni-theme-dialog-bg,var(--omni-bg-elevated));-webkit-backdrop-filter:var(--omni-theme-dialog-filter,none);backdrop-filter:var(--omni-theme-dialog-filter,none);pointer-events:none}
.omni-ui-dialogHeader{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:var(--omni-gap);padding:var(--omni-gap-lg) var(--omni-gap-section) var(--omni-gap) var(--omni-gap-lg)}
.omni-ui-dialogTitle{flex:1;min-width:0;margin:0;font-size:var(--omni-text-lg);font-weight:var(--omni-weight-semibold);line-height:var(--omni-leading-lg);color:var(--omni-label-primary);overflow-wrap:anywhere}
.omni-ui-dialogDesc{flex:none;margin:0;padding:0 var(--omni-gap-lg) var(--omni-gap);font-size:var(--omni-text-md);line-height:var(--omni-leading-md);color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-dialogBody{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:0 var(--omni-gap-lg) var(--omni-gap);display:flex;flex-direction:column;gap:var(--omni-gap)}
.omni-ui-dialogFooter{flex:none;padding:var(--omni-gap-section) var(--omni-gap-lg) var(--omni-gap-lg);border-top:1px solid var(--omni-border-subtle);display:flex;flex-wrap:wrap;justify-content:flex-end;gap:var(--omni-gap-tight)}
.omni-ui-overlayClose{appearance:none;flex:none;display:inline-flex;align-items:center;justify-content:center;width:var(--omni-control-height-sm);height:var(--omni-control-height-sm);padding:0;border:0;border-radius:var(--omni-radius-control);background:transparent;color:var(--omni-label-tertiary);font:inherit;font-size:18px;line-height:1;cursor:pointer;transition:background-color var(--omni-duration-fast) var(--omni-ease-standard),color var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-overlayClose:hover:not(:disabled){background:var(--omni-fill);color:var(--omni-label-primary)}
.omni-ui-overlayClose:active:not(:disabled){background:var(--omni-fill-strong)}
.omni-ui-overlayClose:disabled{opacity:.4;cursor:default}
.omni-ui-overlayClose:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:var(--omni-focus-ring-offset)}
dialog.omni-ui-drawer[data-closing="true"],dialog.omni-ui-dialog[data-closing="true"],dialog.omni-ui-confirmScrim[data-closing="true"]{pointer-events:none}
dialog.omni-ui-drawer[data-closing="true"]::backdrop,dialog.omni-ui-dialog[data-closing="true"]::backdrop,dialog.omni-ui-confirmScrim[data-closing="true"]::backdrop{animation:var(--omni-theme-overlay-animation,omni-ui-backdrop-out) var(--omni-duration-fast) var(--omni-ease-exit) forwards}
@keyframes omni-ui-backdrop-out{from{opacity:1}to{opacity:0}}
dialog.omni-ui-drawer[data-closing="true"] .omni-ui-drawerSurface{animation:omni-ui-drawer-right-out 200ms var(--omni-ease-exit) forwards;animation-duration:var(--omni-theme-overlay-exit-duration,200ms)}
dialog.omni-ui-drawer.omni-ui-drawer--left[data-closing="true"] .omni-ui-drawerSurface{animation:omni-ui-drawer-left-out 200ms var(--omni-ease-exit) forwards;animation-duration:var(--omni-theme-overlay-exit-duration,200ms)}
@keyframes omni-ui-drawer-right-out{from{transform:translate3d(0,0,0)}to{transform:translate3d(100%,0,0)}}
@keyframes omni-ui-drawer-left-out{from{transform:translate3d(0,0,0)}to{transform:translate3d(-100%,0,0)}}
dialog.omni-ui-dialog[data-closing="true"] .omni-ui-dialogSurface,dialog.omni-ui-confirmScrim[data-closing="true"] .omni-ui-confirm{animation:omni-ui-dialog-out 160ms var(--omni-ease-exit) forwards;animation-duration:var(--omni-theme-overlay-exit-duration,160ms)}
dialog.omni-ui-dialog[data-closing="true"] .omni-ui-dialogSurface::before,dialog.omni-ui-dialog[data-closing="true"] .omni-ui-dialogSurface>*,dialog.omni-ui-confirmScrim[data-closing="true"] .omni-ui-confirm::before,dialog.omni-ui-confirmScrim[data-closing="true"] .omni-ui-confirm>*{animation:var(--omni-theme-overlay-animation,omni-ui-surface-fade-out) 160ms var(--omni-ease-exit) forwards;animation-duration:var(--omni-theme-overlay-exit-duration,160ms)}
@keyframes omni-ui-dialog-out{from{transform:none}to{transform:translateY(6px) scale(.97);border-color:transparent;box-shadow:none}}
@media (max-width:520px){
  dialog.omni-ui-drawer,dialog.omni-ui-drawer.omni-ui-drawer--sm,dialog.omni-ui-drawer.omni-ui-drawer--md,dialog.omni-ui-drawer.omni-ui-drawer--lg{top:auto;right:0;bottom:0;left:0;margin:auto 0 0;padding:0;width:100vw;max-width:100vw;height:auto;max-height:min(88dvh,calc(100dvh - var(--omni-frame-chrome-top)))}
  dialog.omni-ui-drawer[open] .omni-ui-drawerSurface,dialog.omni-ui-drawer.omni-ui-drawer--left[open] .omni-ui-drawerSurface{animation:var(--omni-theme-overlay-animation,omni-ui-drawer-sheet-in) var(--omni-duration-slow) var(--omni-ease-enter)}
  dialog.omni-ui-drawer[data-closing="true"] .omni-ui-drawerSurface,dialog.omni-ui-drawer.omni-ui-drawer--left[data-closing="true"] .omni-ui-drawerSurface{animation:omni-ui-drawer-sheet-out 200ms var(--omni-ease-exit) forwards;animation-duration:var(--omni-theme-overlay-exit-duration,200ms)}
  @keyframes omni-ui-drawer-sheet-in{from{transform:translate3d(0,100%,0)}to{transform:translate3d(0,0,0)}}
  @keyframes omni-ui-drawer-sheet-out{from{transform:translate3d(0,0,0)}to{transform:translate3d(0,100%,0)}}
  .omni-ui-drawerSurface{border-width:1px 0 0;border-radius:var(--omni-theme-drawer-radius,16px) var(--omni-theme-drawer-radius,16px) 0 0;max-height:min(88dvh,calc(100dvh - var(--omni-frame-chrome-top)))}
  .omni-ui-drawerHandle{display:block}
  dialog.omni-ui-dialog,dialog.omni-ui-dialog.omni-ui-dialog--sm,dialog.omni-ui-dialog.omni-ui-dialog--md,dialog.omni-ui-dialog.omni-ui-dialog--lg{width:calc(100vw - 24px);max-width:calc(100vw - 24px)}
  .omni-ui-confirmScrim{padding:var(--omni-gap)}
  .omni-ui-overlayClose{width:40px;height:40px}
  .omni-ui-btn:not(.omni-ui-btnLink,.omni-ui-btnSm){min-height:40px}
  dialog.omni-ui-drawer .omni-ui-drawerFooter .omni-ui-btn,dialog.omni-ui-dialog .omni-ui-dialogFooter .omni-ui-btn,.omni-ui-confirmActions .omni-ui-btn{min-height:44px;padding:0 16px}
  .omni-ui-toastHost{max-width:calc(100vw - 24px);--omni-toast-offset-bottom:max(20px,calc(env(safe-area-inset-bottom, 0px) + 16px))}
  dialog.omni-ui-drawer>.omni-ui-toastHost{--omni-toast-offset-bottom:calc(var(--omni-drawer-footer-height) + var(--omni-gap))}
}
@media (pointer:coarse){
  /* Keep the desktop scale in narrow mouse-driven columns. */
  .omni-ui-pageTitle,.omni-ui-cardTitle,.omni-ui-dialogTitle,.omni-ui-drawerTitle{font-size:var(--omni-text-touch-title);line-height:var(--omni-leading-touch-title);overflow-wrap:anywhere}
  .omni-ui-pageDesc,.omni-ui-cardDesc,.omni-ui-status,.omni-ui-itemCardTitle,.omni-ui-listTitle{font-size:var(--omni-text-touch-body);line-height:var(--omni-leading-touch-body)}
  .omni-ui-cardHeadText{gap:var(--omni-gap-sm)}
  .omni-ui-cardBody,.omni-ui-cardBodyInset{gap:var(--omni-gap-section)}
  .omni-ui-card:not(.omni-ui-card--noHeader)>.omni-ui-cardBody{padding-block-start:var(--omni-gap)}
  .omni-ui-field{gap:var(--omni-gap-tight)}
  .omni-ui-label,.omni-ui-check,.omni-ui-btn:not(.omni-ui-btnLink,.omni-ui-btnIcon,.omni-ui-acpLeadHeaderBadge){font-size:var(--omni-text-touch-control);line-height:var(--omni-leading-touch-control)}
  .omni-ui-hint,.omni-ui-labelOpt,.omni-ui-fieldCounter{font-size:var(--omni-text-touch-note);line-height:var(--omni-leading-touch-note)}
  .omni-ui-cardFooter .omni-ui-btn:not(.omni-ui-btnLink){min-height:max(var(--omni-touch-target),2.6em);padding-block:6px}
  .omni-ui-input,.omni-ui-textarea,.omni-ui-select{font-size:var(--omni-text-input-touch);line-height:var(--omni-leading-input-touch)}
  .omni-ui-input{height:max(var(--omni-touch-target),2.5em)}
  .omni-ui-input,.omni-ui-textarea,.omni-ui-select:not(.omni-ui-selectInline){min-height:var(--omni-touch-target)}
  .omni-ui-select:not(.omni-ui-selectInline){height:auto}
  .omni-ui-btn:not(.omni-ui-btnLink),.omni-ui-actionGroup .omni-ui-btn:not(.omni-ui-btnLink),.omni-ui-actionGroup .omni-ui-btnSm:not(.omni-ui-btnLink),.omni-ui-check,.omni-ui-switch,.omni-ui-tab{min-height:var(--omni-touch-target)}
  .omni-ui-overlayClose{width:44px;height:44px}
  .omni-ui-toastItem,.omni-ui-toast{padding:4px 6px 4px 14px;gap:var(--omni-gap-tight)}
  .omni-ui-toastAction{display:inline-flex;align-items:center;justify-content:center;min-width:44px;min-height:44px;padding:0 8px;border-radius:var(--omni-radius-control)}
  .omni-ui-toastClose{width:44px;height:44px;min-width:44px;min-height:44px}
  dialog.omni-ui-drawer .omni-ui-btn,dialog.omni-ui-dialog .omni-ui-btn,.omni-ui-confirm .omni-ui-btn{min-height:44px}
  dialog.omni-ui-drawer .omni-ui-input,dialog.omni-ui-drawer .omni-ui-select,dialog.omni-ui-drawer .omni-ui-textarea,dialog.omni-ui-dialog .omni-ui-input,dialog.omni-ui-dialog .omni-ui-select,dialog.omni-ui-dialog .omni-ui-textarea{font-size:var(--omni-text-input-touch);line-height:var(--omni-leading-input-touch);min-height:44px}
  .omni-ui-toolbar:has(>.omni-ui-input[type="search"])>:is(.omni-ui-input[type="search"],.omni-ui-btn){height:auto;min-height:max(var(--omni-control-height),2.1em)}
}
@media (prefers-reduced-motion:reduce){.omni-ui-toast,.omni-ui-toastItem,.omni-ui-toastHost .omni-ui-toast,.omni-ui-toastSpinner,.omni-ui-confirm,.omni-ui-confirm::before,.omni-ui-confirm>*,dialog.omni-ui-confirmScrim[open] .omni-ui-confirm,dialog.omni-ui-confirmScrim[data-closing="true"] .omni-ui-confirm,dialog.omni-ui-confirmScrim[data-closing="true"] .omni-ui-confirm::before,dialog.omni-ui-confirmScrim[data-closing="true"] .omni-ui-confirm>*,.omni-ui-busySpin,.omni-ui-chevron,.omni-ui-listGroupChevron,.omni-ui-disclosureTitle::before,.omni-ui-card,.omni-ui-badge,.omni-ui-badgeSpin,.omni-ui-statusArc,.omni-ui-switch input,.omni-ui-switch input::before,.omni-ui-inlineEdit,.omni-ui-overlayClose{animation:none;transition:none}dialog.omni-ui-drawer::backdrop,dialog.omni-ui-dialog::backdrop,dialog.omni-ui-confirmScrim::backdrop,dialog.omni-ui-drawer[open] .omni-ui-drawerSurface,dialog.omni-ui-drawer.omni-ui-drawer--left[open] .omni-ui-drawerSurface,dialog.omni-ui-dialog[open] .omni-ui-dialogSurface,dialog.omni-ui-dialog[open] .omni-ui-dialogSurface::before,dialog.omni-ui-dialog[open] .omni-ui-dialogSurface>*,dialog.omni-ui-drawer[data-closing="true"]::backdrop,dialog.omni-ui-dialog[data-closing="true"]::backdrop,dialog.omni-ui-confirmScrim[data-closing="true"]::backdrop,dialog.omni-ui-drawer[data-closing="true"] .omni-ui-drawerSurface,dialog.omni-ui-drawer.omni-ui-drawer--left[data-closing="true"] .omni-ui-drawerSurface,dialog.omni-ui-dialog[data-closing="true"] .omni-ui-dialogSurface,dialog.omni-ui-dialog[data-closing="true"] .omni-ui-dialogSurface::before,dialog.omni-ui-dialog[data-closing="true"] .omni-ui-dialogSurface>*{animation:none;transition:none}}
@media (prefers-reduced-transparency: reduce), (forced-colors: active){
  dialog.omni-ui-drawer::backdrop,dialog.omni-ui-dialog::backdrop{background:var(--omni-bg-muted);-webkit-backdrop-filter:none;backdrop-filter:none}
  .omni-ui-confirmScrim:not(dialog)::before,dialog.omni-ui-confirmScrim:not(:modal)::before,dialog.omni-ui-confirmScrim::backdrop,.omni-ui-busyScrim::before,.omni-ui-lightboxMask{background:var(--omni-scrim);-webkit-backdrop-filter:none;backdrop-filter:none}
  .omni-ui-drawerSurface{border-color:var(--omni-border);box-shadow:var(--omni-shadow-lg)}
  .omni-ui-drawerSurface::before{background:var(--omni-bg-elevated);-webkit-backdrop-filter:none;backdrop-filter:none}
  .omni-ui-drawerBottom,.omni-ui-dialogFooterNotice{background:var(--omni-bg-elevated)}
  .omni-ui-dialogSurface,.omni-ui-confirm,.omni-ui-updatePopover,.omni-ui-busy{border-color:var(--omni-border);--omni-floating-rim:inset 0 0 0 transparent;--omni-island-glass-rim:inset 0 0 0 transparent}
  .omni-ui-dialogSurface::before,.omni-ui-confirm::before,.omni-ui-updatePopover::before,.omni-ui-busy::before{background:var(--omni-bg-elevated);-webkit-backdrop-filter:none;backdrop-filter:none}
  .omni-ui-lightboxTools,.omni-ui-lightboxClose{background:var(--omni-bg-elevated);-webkit-backdrop-filter:none;backdrop-filter:none;border-color:var(--omni-border);--omni-island-glass-rim:inset 0 0 0 transparent}
  .omni-ui-toastItem,.omni-ui-toast{background:var(--omni-toast-bg);-webkit-backdrop-filter:none;backdrop-filter:none;--omni-toast-glass-border:var(--omni-border-subtle);box-shadow:var(--omni-shadow-lg)}
  .omni-ui-sidebarUpdateTooltip{--omni-toast-glass-border:var(--omni-border-subtle);--omni-toast-glass-rim:inset 0 0 0 transparent}
  .omni-ui-sidebarUpdateTooltip::before{background:var(--omni-toast-bg);-webkit-backdrop-filter:none;backdrop-filter:none}
  html[data-platform='darwin'] .omni-ui-updatePopoverBacking{display:none}
  html[data-platform='darwin'] body:has(dialog.omni-ui-drawer[open],dialog.omni-ui-dialog[open],dialog.omni-ui-confirmScrim[open],.omni-ui-confirmScrim:not(dialog):not([hidden]),.omni-ui-busyScrim:not([hidden]),.omni-ui-lightbox:not([hidden])){background:transparent}
}
@media (forced-colors:active){
  dialog.omni-ui-drawer::backdrop,dialog.omni-ui-dialog::backdrop,dialog.omni-ui-confirmScrim::backdrop,.omni-ui-confirmScrim:not(dialog)::before,dialog.omni-ui-confirmScrim:not(:modal)::before,.omni-ui-busyScrim::before,.omni-ui-lightboxMask,.omni-ui-drawerSurface::before,.omni-ui-drawerBottom,.omni-ui-dialogSurface::before,.omni-ui-dialogFooterNotice,.omni-ui-confirm::before,.omni-ui-updatePopover::before,.omni-ui-sidebarUpdateTooltip::before,.omni-ui-busy::before,.omni-ui-lightboxTools,.omni-ui-lightboxClose{background:Canvas}
  .omni-ui-drawerSurface,.omni-ui-dialogSurface,.omni-ui-toastItem,.omni-ui-toast,.omni-ui-confirm,.omni-ui-updatePopover,.omni-ui-sidebarUpdateTooltip,.omni-ui-busy,.omni-ui-lightboxTools,.omni-ui-lightboxClose{border:1px solid CanvasText}
  .omni-ui-overlayClose,.omni-ui-toastAction,.omni-ui-toastClose{border:1px solid ButtonText}
}
.omni-ui-iconBtn{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:var(--omni-composer-size);height:var(--omni-composer-size);padding:0;border:0;border-radius:var(--omni-radius-control);background:transparent;color:var(--omni-label-secondary);cursor:pointer}
.omni-ui-iconBtn:hover:not(:disabled){background:var(--omni-fill);color:var(--omni-label-primary)}
.omni-ui-iconBtn:disabled{opacity:.6;cursor:default}
.omni-ui-iconBtn:focus-visible{outline:2px solid var(--omni-brand);outline-offset:2px}
.omni-ui-railBtn{appearance:none;box-sizing:border-box;display:flex;align-items:center;justify-content:center;width:var(--omni-rail-size);height:var(--omni-rail-size);margin:0 auto 4px;padding:0;border:0;border-radius:var(--omni-radius-control);background:transparent;color:var(--omni-label-tertiary);cursor:pointer}
.omni-ui-railBtn:hover:not(:disabled){background:var(--omni-fill);color:var(--omni-label-primary)}
.omni-ui-railBtn:disabled{opacity:.6;cursor:default}
.omni-ui-railBtn:focus-visible{outline:2px solid var(--omni-brand);outline-offset:1px}
/* QuickDock is a sibling of the shell controls. Only painted controls take events. */
.omni-ui-quickDock.omni-ui-tokens{position:absolute;inset:0;pointer-events:none;container-type:size;--qd-glass:color-mix(in srgb,var(--omni-bg) 85%,transparent);--qd-gutter:10px}
.omni-ui-quickDockPivot{position:absolute;left:var(--qd-gutter);bottom:10px;width:0;height:0}
.omni-ui-quickDockBar,.omni-ui-quickDockExtra{position:absolute;display:flex;align-items:center;box-sizing:border-box;pointer-events:auto;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;background:var(--omni-island-glass-bg,var(--qd-glass));backdrop-filter:var(--omni-island-glass-filter,none);-webkit-backdrop-filter:var(--omni-island-glass-filter,none);border:1px solid var(--omni-island-glass-border,var(--omni-border));box-shadow:var(--omni-shadow-lg);border-radius:30px;padding:5px}
.omni-ui-quickDockBar{flex-direction:column;width:48px;bottom:0;left:0}
.omni-ui-quickDock .omni-ui-railBtn{width:36px;height:var(--qd-size);display:flex;justify-content:center;flex:none;margin:0;border-radius:20px;color:var(--omni-label-primary);-webkit-tap-highlight-color:transparent}
.omni-ui-quickDock .omni-ui-railBtn[data-action=settings]{color:var(--omni-label-secondary)}
.omni-ui-quickDock .omni-ui-railBtn[data-primary=true]{color:var(--omni-info);background:color-mix(in srgb,var(--omni-info) 12%,transparent)}
.omni-ui-quickDockExtra{left:calc(100% + 8px);bottom:0;max-width:min(360px,calc(100cqw - 88px));overflow-x:auto;overscroll-behavior:contain;gap:2px}
.omni-ui-quickDockExtra .omni-ui-railBtn{height:36px}
.omni-ui-quickDock[data-mobile=true]{--qd-gutter:11px}
.omni-ui-quickDock[data-mobile=true] .omni-ui-quickDockPivot{left:var(--qd-x,var(--qd-gutter));top:var(--qd-y);bottom:auto}
.omni-ui-quickDock[data-mobile=true][data-side=right] .omni-ui-quickDockPivot{left:var(--qd-x,calc(100% - var(--qd-gutter)))}
.omni-ui-quickDock[data-mobile=true] .omni-ui-quickDockPivot:has(.omni-ui-quickDockBar){--qd-gutter:38px}
.omni-ui-quickDock[data-mobile=true] .omni-ui-quickDockBar{width:56px;left:-28px;bottom:-74px;gap:2px;transform-origin:center calc(100% - 74px)}
.omni-ui-quickDock[data-mobile=true] .omni-ui-railBtn{width:44px;height:44px;touch-action:pan-y}
.omni-ui-quickDock[data-mobile=true] .omni-ui-quickDockExtra{bottom:calc(50% - 28px)}
.omni-ui-quickDock[data-mobile=true] .omni-ui-quickDockExtra .omni-ui-railBtn{touch-action:pan-x}
.omni-ui-quickDock[data-mobile=true][data-side=right] .omni-ui-quickDockExtra{left:auto;right:calc(100% + 8px);flex-direction:row-reverse}
.omni-ui-quickDock[data-mobile=true] .omni-ui-railBtn[data-action=open]{position:absolute;top:-28px;left:-11px;height:56px;padding:0;justify-content:flex-start;background:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;pointer-events:auto}
.omni-ui-quickDock[data-mobile=true][data-side=right] .omni-ui-railBtn[data-action=open]{left:-33px;transform:scaleX(-1)}
.omni-ui-quickDock [data-action=open] span{box-sizing:border-box;width:21px;height:56px;display:grid;place-items:center;border-radius:0 18px 18px 0;background:color-mix(in srgb,var(--omni-info) 7%,var(--omni-bg));border:1px solid color-mix(in srgb,var(--omni-info) 19%,var(--omni-bg));box-shadow:var(--omni-shadow)}
.omni-ui-quickDock [data-action=open] span:after{content:"";height:27px;width:4px;border-radius:5px;background:color-mix(in srgb,var(--omni-info) 82%,var(--omni-bg))}
.omni-ui-quickDock[data-dragging=true] :is(.omni-ui-quickDockBar,[data-action=open] span){box-shadow:var(--omni-shadow-lg);transform:scale(1.04);border-color:var(--omni-info)}
.omni-ui-quickDockTarget{position:absolute;top:calc(var(--qd-y) - 48px);height:96px;width:4px;background:var(--omni-info);border-radius:5px;left:2px}
.omni-ui-quickDock[data-side=right] .omni-ui-quickDockTarget{right:2px;left:auto}
.omni-ui-quickDockMarker{display:block;pointer-events:none;width:100%;height:1px;position:absolute;inset:0 0 auto}
.omni-ui-dockEdge{display:block;width:100%;min-width:1px;height:1px;margin-top:-1px;visibility:hidden;pointer-events:none}
.omni-ui-quickDock.omni-ui-tokens{left:var(--qd-inset,0)}
.omni-ui-quickDock[data-mini=true] .omni-ui-quickDockExtra{flex-direction:column;left:0;bottom:calc(100% + 8px);width:48px;max-height:max(48px,var(--qd-room));overflow-y:auto;scrollbar-width:none;overscroll-behavior:contain}
/* A main panel owns its scroll box. Leave its dock outside the reading column. */
/* With a 1120px reading column and two 50px margins the existing centring clears the dock. */
.omni-ui-page[data-quick-dock=desktop]{padding-left:clamp(0px,1220px - 100%,50px)}
.omni-ui-page[data-quick-dock=phone]{padding-inline:17px}
.omni-ui-page[data-quick-dock] .omni-ui-listGroupHeadLead{flex:none}
.omni-ui-page[data-quick-dock=phone] .omni-ui-cardTop:has(.omni-ui-cardMeta){column-gap:4px}
.omni-ui-quickDock[data-panel=true][data-mobile=false] .omni-ui-quickDockPivot{bottom:16px}
.omni-ui-quickDock[data-panel=true][data-mobile=false] [data-action=return]:is(:hover,:focus-visible)::after{content:attr(aria-label);pointer-events:none;position:absolute;bottom:calc(100% + 7px);left:50%;transform:translateX(-50%);white-space:nowrap;padding:4px 7px;border-radius:8px;font-size:12px;color:var(--omni-bg-base);background:var(--omni-label-primary)}
.omni-ui-quickDock[data-panel=true] :is(.omni-ui-quickDockBar,.omni-ui-railBtn,.omni-ui-dockMark>span){corner-shape:round}
.omni-ui-quickDock[data-panel=true] [data-action=more]:disabled{opacity:.46}
/* The 46px cap and 44px hit target share a centre. Only the fill is inset. */
.omni-ui-quickDock[data-panel=true][data-mobile=true] .omni-ui-quickDockPivot:has(.omni-ui-quickDockBar){--qd-gutter:23px}
.omni-ui-quickDock[data-panel=true][data-mobile=true] .omni-ui-quickDockBar{width:46px;padding:0;left:-23px;top:-23px;bottom:auto;transform-origin:center 23px}
.omni-ui-quickDock[data-panel=true][data-mobile=true] .omni-ui-quickDockBar>.omni-ui-railBtn{border-radius:50%;padding:5px;background-clip:content-box;outline-offset:-3px}
.omni-ui-quickDock[data-panel=true][data-mobile=true] [data-action=open]:focus-visible{outline-offset:-3px}
.omni-ui-dockMark{display:inline-grid;place-items:center;position:relative;color:var(--omni-info);flex:none}
.omni-ui-dockUpdate{display:flex;flex:none;width:var(--qd-size);height:var(--qd-size)}
.omni-ui-dockUpdate .omni-ui-sidebarUpdate[data-wide=false] .omni-ui-sidebarUpdateTrigger{width:100%;height:100%;background:transparent;border:0;box-shadow:none;border-radius:50%}
.omni-ui-dockUpdate .omni-ui-sidebarUpdate[data-wide=false] .omni-ui-sidebarUpdateTrigger:hover{background:var(--omni-bg-muted)}
.omni-ui-sidebarUpdateTrigger .omni-ui-dockMark{color:var(--omni-label-primary)}
.omni-ui-dockMark[data-update=available]>span,.omni-ui-quickDock [data-action=open][data-update=available]>span:before{background:var(--omni-warn)}
.omni-ui-dockMark>span,.omni-ui-quickDock [data-action=open][data-update]>span:before{position:absolute;display:grid;place-items:center;top:-5px;right:-5px;width:8px;height:8px;border-radius:50%;background:var(--omni-info);color:var(--omni-label-on-color);box-shadow:0 0 0 2px var(--omni-bg-base);font:700 11px/1 var(--omni-font-sans)}
.omni-ui-quickDock [data-action=open][data-update]>span:before{content:"";left:11px;top:0}
.omni-ui-dockMark:is([data-update=restart],[data-update=refresh],[data-update=failed],[data-update=pending])>span{width:14px;height:14px;right:-7px;top:-6px}
.omni-ui-dockMark:is([data-update=restart],[data-update=refresh])>span,.omni-ui-quickDock [data-action=open]:is([data-update=restart],[data-update=refresh])>span:before{background:var(--omni-warn)}
.omni-ui-dockMark[data-update=failed]>span,.omni-ui-quickDock [data-action=open][data-update=failed]>span:before{background:var(--omni-danger)}
.omni-ui-dockMark[data-update=pending]>span,.omni-ui-quickDock [data-action=open][data-update=pending]>span:before{background:var(--omni-label-secondary)}
.omni-ui-dockMark[data-update=busy]>span,.omni-ui-quickDock [data-action=open][data-update=busy]>span:before{box-sizing:border-box;background:none;box-shadow:none;border:2px solid var(--omni-info);border-left-color:transparent}
.omni-ui-dockMark[data-update=busy]>span{width:auto;height:auto;inset:-4px;border-bottom-color:var(--omni-info-border)}
@media(prefers-reduced-motion:no-preference){.omni-ui-dockMark[data-update=busy]>span,.omni-ui-quickDock [data-action=open][data-update=busy]>span:before{animation:omni-ui-dockSpin 1s linear infinite}}
@keyframes omni-ui-dockSpin{to{transform:rotate(360deg)}}
/* Suite management uses the same scroll surface, tabs and controls as Tools. */
.omni-ui-center{container:omni-center / inline-size;gap:18px}
.omni-ui-sidebarUpdate[data-summary=true] .omni-ui-sidebarUpdateTrigger{display:flex;gap:12px;padding:12px 14px;min-width:0;text-align:start;border-radius:var(--omni-radius);box-shadow:none;background:var(--omni-info-soft);border-color:var(--omni-info-border)}
.omni-ui-sidebarUpdate[data-summary=true] .omni-ui-sidebarUpdateTrigger[data-tone=err]{background:var(--omni-danger-soft);border-color:var(--omni-danger-border)}
.omni-ui-sidebarUpdate[data-summary=true] .omni-ui-sidebarUpdateTrigger[data-tone=ok]{background:var(--omni-warn-soft);border-color:var(--omni-warn-border)}
.omni-ui-centerUpdateText{display:grid;min-width:0;gap:2px;font-size:13px;color:var(--omni-label-secondary);overflow-wrap:anywhere;font-weight:400}
.omni-ui-centerUpdateText strong{font-size:14px;color:var(--omni-label-primary)}
.omni-ui-centerUpdateLink{display:flex;gap:6px;align-items:center;flex:none;margin-left:auto;color:var(--omni-label-secondary);font-size:13px}
.omni-ui-centerUpdateLink span{font-size:20px;line-height:1}
.omni-ui-sidebarUpdateTrigger:hover .omni-ui-centerUpdateLink{color:var(--omni-label-primary)}
@container omni-center (max-width:310px){.omni-ui-sidebarUpdate[data-summary=true] .omni-ui-sidebarUpdateTrigger{flex-wrap:wrap}.omni-ui-centerUpdateText{flex:1 1 120px}}
.omni-ui-center .omni-ui-pageHeadInner,.omni-ui-center .omni-ui-pageInner{max-width:950px}
.omni-ui-center .omni-ui-pageInner{gap:20px;flex:none}
.omni-ui-center .omni-ui-tabs{gap:clamp(12px,4.4cqw,28px)}
.omni-ui-center svg{flex:none}
.omni-ui-center .omni-ui-btn{gap:6px}
.omni-ui-centerMark{width:32px;height:32px;display:inline-grid;place-items:center;border-radius:10px;color:white;background:linear-gradient(145deg,#68adff,#365ed8);box-shadow:inset 0 1px 1px #ffffff42,0 2px 5px #396de820}
.omni-ui-center .omni-ui-centerHero{background:linear-gradient(112deg,color-mix(in srgb,var(--omni-info) 7%,var(--omni-bg)),color-mix(in srgb,var(--omni-info) 15%,var(--omni-bg)));border:1px solid color-mix(in srgb,var(--omni-info) 16%,transparent);padding:0;overflow:hidden;position:relative;box-shadow:none}
.omni-ui-centerStat{position:relative;display:flex;flex-direction:column;align-items:flex-start;gap:7px;padding:19px 24px}
.omni-ui-centerStat>span{display:inline-flex;align-items:center;gap:7px;color:var(--omni-label-secondary);font-size:13px}
.omni-ui-centerStat>span:before{content:"";background:var(--omni-ok);width:7px;height:7px;border-radius:50%;box-shadow:0 0 0 3px var(--omni-ok-soft)}
.omni-ui-centerStat>span[data-attention=true]:before{background:var(--omni-warn);box-shadow:0 0 0 3px var(--omni-warn-soft)}
.omni-ui-centerStat>b{font-size:23px;font-weight:620;letter-spacing:-.6px;line-height:1.5}
.omni-ui-centerArt{height:100%;max-width:43%;position:absolute;top:0;right:4%;pointer-events:none}
.omni-ui-centerSection header,.omni-ui-centerBar{display:flex;justify-content:space-between;gap:8px;align-items:center;min-width:0}
.omni-ui-centerSection header{min-height:38px;margin-bottom:4px}
.omni-ui-centerSection strong{font-size:15px;font-weight:600}
.omni-ui-center .omni-ui-centerLink{box-sizing:border-box;display:flex;align-items:center;justify-content:flex-start;width:100%;min-height:60px;height:auto;max-width:100%;padding:8px 4px;gap:12px;color:var(--omni-label-primary);text-align:left;white-space:normal;font-weight:500}
.omni-ui-centerLink+.omni-ui-centerLink,.omni-ui-centerList label+label{border-top:1px solid var(--omni-border);border-radius:0}
.omni-ui-centerLink>svg{color:var(--omni-label-secondary)}
.omni-ui-centerIcon{--center-ink:var(--omni-info);height:34px;width:34px;flex:none;display:inline-grid;place-items:center;border-radius:11px;background:color-mix(in srgb,var(--center-ink) 12%,transparent);color:color-mix(in srgb,var(--center-ink) 86%,var(--omni-label-primary))}
.omni-ui-centerIcon[data-glyph=terminal]{--center-ink:#8566ee}
.omni-ui-centerIcon[data-glyph=team]{--center-ink:var(--omni-ok)}
.omni-ui-centerIcon[data-glyph=file]{--center-ink:var(--omni-warn)}
.omni-ui-centerLabel{flex:0 0 auto;max-width:55%;font-size:14px;overflow-wrap:anywhere}
.omni-ui-centerValue{color:var(--omni-label-secondary);margin-left:auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:13px;font-weight:400}
.omni-ui-centerBar{font-size:12px;color:var(--omni-label-secondary)}
.omni-ui-centerBar>span{flex:none}
.omni-ui-centerBase{border-top:1px solid var(--omni-border);padding:14px 0 3px;flex-wrap:wrap}
.omni-ui-centerBar input{min-width:0;max-width:380px}
.omni-ui-centerList{display:flex;flex-direction:column}
.omni-ui-centerList .omni-ui-switch{box-sizing:border-box;display:flex;width:100%;min-height:50px;padding:12px 2px;gap:14px;margin:0}
@container omni-center (max-width:520px){
  .omni-ui-center .omni-ui-pageHeadInner{padding:0 14px}
  .omni-ui-center .omni-ui-pageHeadRow{gap:4px}
  .omni-ui-center .omni-ui-pageTitle{font-size:16px}
  .omni-ui-centerMark{width:28px;height:28px}
  .omni-ui-center .omni-ui-pageHeadActions .omni-ui-btn,.omni-ui-centerBase .omni-ui-btn{padding:0 4px}
  .omni-ui-centerStat{padding:16px}
  .omni-ui-centerStat>b{font-size:19px}
  .omni-ui-centerArt{right:0;max-width:36%}
  .omni-ui-center .omni-ui-centerLink{gap:8px;min-height:55px;padding:8px 1px}
  .omni-ui-centerValue{font-size:12px}
  .omni-ui-centerLabel,.omni-ui-center .omni-ui-tab{font-size:13px}
  .omni-ui-center .omni-ui-tabs{gap:16px;overflow-x:auto}
  .omni-ui-center .omni-ui-pageInner{gap:16px;padding:0 16px 24px}
  .omni-ui-centerBase{font-size:11px}
}
@container omni-center (max-width:355px){.omni-ui-centerArt{display:none}}

@media(prefers-reduced-motion:no-preference){
 .omni-ui-quickDock[data-mobile=true][data-dragging=false] .omni-ui-quickDockPivot{transition:left .21s cubic-bezier(.2,.85,.22,1),top .21s cubic-bezier(.2,.85,.22,1)}
 .omni-ui-quickDockExtra,.omni-ui-quickDock[data-mobile=true] .omni-ui-quickDockBar{animation:omni-ui-quickDock-in .15s ease-out}
}
@keyframes omni-ui-quickDock-in{from{opacity:0;transform:scale(.95)}to{opacity:1;transform:scale(1)}}
.omni-ui-req{margin-left:2px;color:var(--omni-danger)}
/* ADR-044 D2: chrome-level switch. Full width, 36px tall, pill track, and the SELECTED segment is the primary fill. */
.omni-ui-segments{display:flex;gap:2px;margin:0 var(--omni-gap-tight) 6px;padding:2px;border-radius:999px;background:var(--omni-bg-muted);box-sizing:border-box}
.omni-ui-segment{flex:1;min-height:32px;appearance:none;border:0;border-radius:999px;padding:6px 0;background:transparent;color:var(--omni-label-secondary);font:inherit;font-size:13px;line-height:20px;font-weight:500;cursor:pointer}
.omni-ui-segment:hover{color:var(--omni-label-primary)}
.omni-ui-segment[data-active="true"]{background:var(--omni-label-primary);color:var(--omni-bg);box-shadow:none}
.omni-ui-segment:focus-visible{outline:2px solid var(--omni-brand);outline-offset:1px}
.omni-ui-dock{display:flex;flex-wrap:wrap;gap:var(--omni-gap-tight);padding:0 var(--omni-gap) var(--omni-gap-tight)}
.omni-ui-chip{display:flex;align-items:center;gap:var(--omni-gap-tight);max-width:280px;padding:6px 8px;border:1px solid var(--omni-border);border-radius:10px;background:var(--omni-bg)}
.omni-ui-chipGroup{display:flex;flex-wrap:wrap;gap:var(--omni-gap-sm)}
/* Scope label chips so the existing attachment chip keeps its own geometry. */
.omni-ui-chipGroup>.omni-ui-chip{display:inline-flex;box-sizing:border-box;max-width:100%;padding:2px 8px;border-radius:var(--omni-radius-xs);font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-chipThumb{width:40px;height:40px;object-fit:cover;border-radius:6px;background:var(--omni-bg-muted);flex:none}
.omni-ui-chipBadge{width:40px;height:40px;border-radius:6px;background:var(--omni-bg-muted);color:var(--omni-label-secondary);display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:600;letter-spacing:.4px;flex:none}
.omni-ui-chipBadgeMark{font-size:18px;font-weight:400;letter-spacing:0;color:var(--omni-label-primary)}
.omni-ui-chipMeta{min-width:0;display:flex;flex-direction:column;gap:2px;flex:auto}
.omni-ui-chipName{font-size:12px;line-height:16px;color:var(--omni-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.omni-ui-chipStatus{font-size:11px;line-height:14px;color:var(--omni-label-tertiary)}
.omni-ui-chipRemove{width:22px;height:22px;border:none;border-radius:999px;background:transparent;color:var(--omni-label-tertiary);cursor:pointer;flex:none}
.omni-ui-chipRemove:hover{background:var(--omni-fill);color:var(--omni-label-primary)}
.omni-ui-attachRail{display:flex;flex-wrap:wrap;align-items:flex-end;gap:10px;min-width:0;padding:4px 12px 0}
.omni-ui-attachRail>div:not(.omni-ui-attachTile){flex:1 1 auto;min-width:0;padding:0}
.omni-ui-attachTile{position:relative;flex:none;width:64px;height:64px}
.omni-ui-attachTileFace{box-sizing:border-box;width:64px;height:64px;padding:4px;border:.5px solid var(--omni-border);border-radius:16px;background:var(--omni-fill);color:var(--omni-label-secondary);display:flex;align-items:center;justify-content:center;text-align:center;font-size:10px;font-weight:600;letter-spacing:.4px;line-height:1.2;overflow:hidden}
.omni-ui-attachTileFace:has(img){padding:0}
.omni-ui-attachTileFace img{width:100%;height:100%;object-fit:cover;display:block}
.omni-ui-attachTileFace[data-mark="true"]{font-size:18px;font-weight:400;letter-spacing:0;color:var(--omni-label-primary)}
.omni-ui-attachTileRemove{position:absolute;top:4px;right:4px;z-index:1;width:18px;height:18px;padding:0;border:none;border-radius:999px;background:var(--omni-label-primary);color:var(--omni-bg);cursor:pointer;opacity:0;font-size:12px;line-height:18px}
.omni-ui-attachTile:hover .omni-ui-attachTileRemove,.omni-ui-attachTileRemove:focus-visible{opacity:1}
@media (pointer:coarse){.omni-ui-attachTileRemove{opacity:1}}
@media (prefers-reduced-motion:reduce){.omni-ui-attachTileRemove{transition:none}}
.omni-ui-galleryWrap{display:flex;flex-direction:column;min-width:0}
.omni-ui-gallery{display:flex;flex-wrap:wrap;gap:var(--omni-gap-tight);justify-content:flex-end;margin:0 0 6px}
.omni-ui-galleryThumb{max-width:240px;max-height:240px;border-radius:var(--omni-radius);object-fit:cover;cursor:zoom-in;border:1px solid var(--omni-border);background:var(--omni-bg-muted)}
.omni-ui-galleryThumb[data-expanded="true"]{max-width:min(420px,100%);max-height:420px}
.omni-ui-galleryThumbSvg{box-sizing:border-box;display:block;overflow:hidden}
.omni-ui-galleryThumbSvg svg{display:block;width:100%;height:100%}
.omni-ui-galleryFallback{display:flex;justify-content:flex-end;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--omni-label-primary);font-size:13px;line-height:1.6}
.omni-ui-statusLine{display:flex;align-items:flex-start;gap:var(--omni-gap-sm);margin:0;width:100%;min-width:0;font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-statusLine--strong{font-size:var(--omni-text-md);line-height:var(--omni-leading-md);font-weight:var(--omni-weight-medium);color:var(--omni-label-primary)}
.omni-ui-statusDotWrap{flex:none;display:inline-flex;align-items:center;justify-content:center;width:10px;height:var(--omni-leading-sm)}
.omni-ui-statusLine--strong .omni-ui-statusDotWrap{height:var(--omni-leading-md)}
.omni-ui-statusText{flex:1;min-width:0;overflow-wrap:anywhere}
.omni-ui-statusDot{width:6px;height:6px;border-radius:var(--omni-radius-pill);flex:none;background:var(--omni-label-tertiary)}
.omni-ui-statusLine--ok .omni-ui-statusDot,.omni-ui-statusDotOk{background:var(--omni-ok)}
.omni-ui-statusLine--warn,.omni-ui-statusLineWarn{color:var(--omni-warn-label)}
.omni-ui-statusLine--warn .omni-ui-statusDot,.omni-ui-statusDotWarn{background:var(--omni-warn)}
.omni-ui-statusLine--err,.omni-ui-statusLineErr{color:var(--omni-danger-label)}
.omni-ui-statusLine--err .omni-ui-statusDot,.omni-ui-statusDotErr{background:var(--omni-danger)}
.omni-ui-statusLine--neutral .omni-ui-statusDot,.omni-ui-statusDotNeutral{background:var(--omni-label-tertiary)}
.omni-ui-statusArc{display:block;color:var(--omni-info);animation:omni-ui-busy-spin var(--omni-duration-spin) linear infinite}
.omni-ui-statusStack{display:flex;flex-direction:column;gap:4px;padding-top:4px}
.omni-ui-banner{box-sizing:border-box;width:100%;min-width:0;overflow-wrap:anywhere;margin:var(--omni-gap) 0 0;padding:10px 12px;border:1px solid var(--omni-danger-border);border-radius:10px;background:var(--omni-danger-soft);color:var(--omni-label-primary);font-size:var(--omni-text-sm);line-height:1.6}
.omni-ui-banner--warn{border-color:var(--omni-warn-border);background:var(--omni-warn-soft)}
.omni-ui-banner--ok{border-color:var(--omni-ok-border);background:var(--omni-ok-soft)}
.omni-ui-banner--neutral{border-color:var(--omni-border);background:var(--omni-bg-subtle)}
.omni-ui-banner>p{margin:0}
.omni-ui-banner>p+p{margin-top:var(--omni-gap-xs)}
.omni-ui-banner .omni-ui-disclosure{margin-top:var(--omni-gap-tight);border-top:1px solid var(--omni-border-subtle)}
.omni-ui-banner .omni-ui-disclosure>summary{padding:8px 0 4px}
.omni-ui-banner .omni-ui-disclosure[open]>.omni-ui-stack{padding-top:4px;padding-bottom:2px}
.omni-ui-banner>.omni-ui-actionGroup,.omni-ui-banner>.omni-ui-actions{margin-top:var(--omni-gap-tight)}
.omni-ui-heroChip{box-sizing:border-box;display:inline-flex;align-items:center;gap:4px;height:var(--omni-composer-size);padding:0 10px;border:1px solid var(--omni-island-glass-border,transparent);border-radius:999px;background:var(--omni-island-glass-bg,var(--omni-bg-muted));-webkit-backdrop-filter:var(--omni-island-glass-filter,none);backdrop-filter:var(--omni-island-glass-filter,none);box-shadow:var(--omni-island-glass-rim,inset 0 0 0 transparent);color:var(--omni-label-secondary);font-size:13px;line-height:20px}
.omni-ui-indexList{display:flex;flex-direction:column;gap:var(--omni-gap-tight);width:100%}
.omni-ui-indexList>.omni-ui-btn{align-self:flex-start}
.omni-ui-indexRow{display:flex;align-items:center;gap:var(--omni-gap-tight)}
.omni-ui-indexRow .omni-ui-select{flex:1;min-width:0;width:auto}
.omni-ui-indexMark{flex:none;width:18px;text-align:center;font-size:11px;color:var(--omni-label-tertiary)}
.omni-ui-fileInput{display:none}
.omni-ui-composerTool{display:inline-flex;align-items:center}
@media (max-width:520px){
  .omni-ui-selectRow{grid-template-columns:minmax(0,1fr)}
  .omni-ui-kvRow{grid-template-columns:1fr}
  .omni-ui-toolbar>.omni-ui-input[type="search"]{flex-basis:100%}
  .omni-ui-list--compact .omni-ui-listMain{flex-basis:100%}
  .omni-ui-kvRow .omni-ui-btn{width:100%}
  .omni-ui-kvEditorRow{grid-template-columns:minmax(0,1fr);gap:var(--omni-gap-sm);padding:10px 12px;border:1px solid var(--omni-border-subtle);border-radius:var(--omni-radius-control);background:var(--omni-bg-subtle);align-items:stretch}
  .omni-ui-kvEditorRow .omni-ui-btn{width:100%}
  .omni-ui-tierRow,.omni-ui-tierRowGrip{grid-template-columns:1fr}
  .omni-ui-tierGrip{justify-self:start}
  .omni-ui-tierActions{justify-content:flex-start;min-width:0}
  .omni-ui-listRow{flex-wrap:wrap}
  .omni-ui-listActions{width:100%;justify-content:flex-start;min-width:0}
}
.omni-ui-cardTitleRow{display:flex;align-items:baseline;justify-content:space-between;gap:12px}.omni-ui-cardMeta{font-size:12px;font-weight:400;color:var(--omni-label-tertiary)}.omni-ui-stateDot{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none;margin-right:8px;background:var(--omni-label-tertiary)}.omni-ui-stateDot[data-tone="ok"]{background:var(--omni-ok)}.omni-ui-stateDot[data-tone="warn"]{background:var(--omni-warn)}.omni-ui-stateDot[data-tone="error"]{background:var(--omni-label-error)}.omni-ui-stateVersion{margin-left:8px;font-weight:500}.omni-ui-list--flush{gap:0}.omni-ui-list--flush>.omni-ui-listRow{border:0;border-radius:0;background:transparent;padding:12px 0;min-height:0}.omni-ui-list--flush>.omni-ui-listRow+.omni-ui-listRow{border-top:1px solid var(--omni-border-subtle)}.omni-ui-list--flush>.omni-ui-listRow:first-child{padding-top:0}.omni-ui-list--flush>.omni-ui-listRow:last-child{padding-bottom:0}.omni-ui-list--flush>.omni-ui-listRow[data-selected="true"]{background:var(--omni-fill-selected);border-radius:var(--omni-radius-control);margin-inline:-8px;padding-inline:8px;width:calc(100% + 16px);border-top-color:transparent}.omni-ui-list--flush>.omni-ui-listRow:first-child[data-selected="true"]{margin-top:-4px;padding-top:4px}.omni-ui-list--flush>.omni-ui-listRow:last-child[data-selected="true"]{margin-bottom:-6px;padding-bottom:6px}.omni-ui-list--flush>.omni-ui-listRow[data-selected="true"]+.omni-ui-listRow,.omni-ui-list--flush>.omni-ui-listRow[data-error="true"]+.omni-ui-listRow{border-top-color:transparent}.omni-ui-list--flush>.omni-ui-listRow[data-error="true"]{background:var(--omni-danger-soft);border-radius:var(--omni-radius-control);margin-inline:-8px;padding-inline:8px;width:calc(100% + 16px);border-top-color:transparent;box-shadow:inset 0 0 0 1px var(--omni-danger-border)}.omni-ui-list--flush>.omni-ui-listRow:first-child[data-error="true"]{margin-top:-4px;padding-top:4px}.omni-ui-list--flush>.omni-ui-listRow:last-child[data-error="true"]{margin-bottom:-6px;padding-bottom:6px}
.omni-ui-disclosure>summary.omni-ui-disclosureSummary{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);list-style:none}
.omni-ui-disclosure>summary.omni-ui-disclosureSummary::-webkit-details-marker{display:none}
.omni-ui-disclosureTitle{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);min-width:0;overflow-wrap:anywhere}
.omni-ui-disclosureTitle::before{content:"";flex:none;width:0;height:0;border-top:4px solid transparent;border-bottom:4px solid transparent;border-left:5px solid var(--omni-label-tertiary);transition:transform var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-disclosure[open]>summary.omni-ui-disclosureSummary .omni-ui-disclosureTitle::before{transform:rotate(90deg)}
.omni-ui-disclosureMeta{flex:none;font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);font-weight:var(--omni-weight-regular);color:var(--omni-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.omni-ui-filterBar{display:flex;flex-direction:column;gap:var(--omni-gap-tight);width:100%;min-width:0}
.omni-ui-subtlePanel{display:flex;flex-direction:column;gap:var(--omni-gap);padding:10px 12px;border:1px solid var(--omni-border-subtle);border-radius:var(--omni-radius-control);background:var(--omni-bg-subtle);min-width:0}
.omni-ui-scopeSection{display:flex;flex-direction:column;gap:var(--omni-gap);width:100%;min-width:0}
.omni-ui-scopeSection+.omni-ui-scopeSection{margin-top:6px;padding-top:var(--omni-gap-section);border-top:1px dashed var(--omni-border)}
.omni-ui-scopeHeader{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);min-width:0}
.omni-ui-scopeTitle{display:inline-flex;align-items:center;gap:var(--omni-gap-tight);font-size:var(--omni-text-md);line-height:var(--omni-leading-md);font-weight:var(--omni-weight-semibold);color:var(--omni-label-primary)}
.omni-ui-countPill{display:inline-flex;align-items:center;justify-content:center;padding:1px 7px;border-radius:var(--omni-radius-pill);background:var(--omni-bg-muted);color:var(--omni-label-tertiary);font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);font-weight:var(--omni-weight-medium);font-variant-numeric:tabular-nums}
.omni-ui-listGroup{box-sizing:border-box;width:100%;min-width:0;border:1px solid var(--omni-border);border-radius:var(--omni-radius);background:var(--omni-bg);overflow:hidden}
.omni-ui-listGroupHead{appearance:none;box-sizing:border-box;width:100%;margin:0;border:0;border-bottom:1px solid var(--omni-border-subtle);background:var(--omni-bg-subtle);padding:8px 14px;display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);font:inherit;text-align:left;color:var(--omni-label-secondary)}
button.omni-ui-listGroupHead{cursor:pointer}
button.omni-ui-listGroupHead:hover{background:var(--omni-fill);color:var(--omni-label-primary)}
button.omni-ui-listGroupHead:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:-2px}
.omni-ui-listGroupHead[data-collapsed="true"]{border-bottom-color:transparent}
.omni-ui-listGroupHeadLead{display:inline-flex;align-items:center;gap:var(--omni-gap-tight);min-width:0}
.omni-ui-listGroupTitle{font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);font-weight:var(--omni-weight-semibold);color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-listGroupChevron{flex:none;font-size:11px;line-height:1;color:var(--omni-label-tertiary);display:inline-block;transition:transform var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-listGroupHead[data-collapsed="false"] .omni-ui-listGroupChevron{transform:rotate(90deg)}
.omni-ui-listGroupBody{padding:0 14px}
.omni-ui-listGroupBody>.omni-ui-list--flush>.omni-ui-listRow{padding:10px 0}
.omni-ui-monoTag{display:inline-block;padding:1px 6px;border-radius:var(--omni-radius-xs);background:var(--omni-bg-muted);border:1px solid var(--omni-border-subtle);font-family:var(--omni-font-mono);font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);color:var(--omni-label-secondary);max-width:100%;overflow-wrap:anywhere}
.omni-ui-filterRow{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);flex-wrap:wrap;width:100%;min-width:0}
.omni-ui-readinessSummary{font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-tertiary);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.omni-ui-monoTag--warn{color:var(--omni-warn-label);border-color:var(--omni-warn-border);background:var(--omni-warn-soft)}
.omni-ui-capsule--full{width:100%;flex-wrap:nowrap}
.omni-ui-capsule--full>.omni-ui-capsuleItem{flex:1;min-width:0;text-align:center}
.omni-ui-pwControl{box-sizing:border-box;display:flex;align-items:center;width:100%;height:var(--omni-control-height);border:1px solid var(--omni-border);border-radius:var(--omni-radius-control);background:var(--omni-bg);overflow:hidden}
.omni-ui-pwControl:focus-within{border-color:var(--omni-brand)}
.omni-ui-pwControl:has(.omni-ui-pwInput:disabled){color:var(--omni-label-tertiary);background:var(--omni-bg-muted);cursor:default}
.omni-ui-field--error .omni-ui-pwControl,.omni-ui-pwControl:has(.omni-ui-pwInput[aria-invalid="true"]){border-color:var(--omni-danger)}
.omni-ui-pwInput{appearance:none;border:0;background:transparent;font:inherit;color:var(--omni-label-primary);font-size:13px;line-height:1.5;flex:1;min-width:0;height:100%;padding:0 var(--omni-gap-tight) 0 var(--omni-gap);outline:none}
.omni-ui-pwInput:disabled{color:var(--omni-label-tertiary);cursor:default}
.omni-ui-pwInput::placeholder{color:var(--omni-label-tertiary)}
.omni-ui-pwToggle{appearance:none;border:0;background:transparent;color:var(--omni-label-tertiary);width:32px;height:32px;padding:0;margin-right:1px;border-radius:6px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex:none}
.omni-ui-pwToggle:hover:not(:disabled){background:var(--omni-fill);color:var(--omni-label-primary)}
.omni-ui-pwToggle:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:-2px}
.omni-ui-pwToggle:disabled{opacity:.4;cursor:default}
.omni-ui-secretPane{box-sizing:border-box;height:100%;min-height:0;width:100%;display:flex;flex-direction:column;background:var(--omni-bg);color:var(--omni-label-primary)}
.omni-ui-secretBody{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:var(--omni-gap-section);display:flex;flex-direction:column;gap:var(--omni-gap)}
.omni-ui-secretFooter{flex:none;padding:var(--omni-gap) var(--omni-gap-section);border-top:1px solid var(--omni-border-subtle);background:var(--omni-bg-surface);display:flex;flex-direction:column;gap:var(--omni-gap-tight)}
.omni-ui-secretFooterHint{margin:0;font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-tertiary);overflow-wrap:anywhere}
.omni-ui-secretOrigin{display:flex;flex-direction:column;gap:var(--omni-gap-sm)}
.omni-ui-secretEyebrow{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);width:fit-content;max-width:100%;padding:3px 9px;border-radius:var(--omni-radius-pill);background:var(--omni-info-soft);border:1px solid var(--omni-info-border);color:var(--omni-link);font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);font-weight:var(--omni-weight-medium)}
.omni-ui-secretTitle{margin:0;font-size:16px;font-weight:var(--omni-weight-semibold);line-height:1.35;color:var(--omni-label-primary);overflow-wrap:anywhere}
.omni-ui-secretPurpose{margin:0;font-size:var(--omni-text-sm);line-height:1.55;color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-secretDest{display:flex;align-items:baseline;gap:var(--omni-gap-sm);font-size:var(--omni-text-sm);line-height:1.5;color:var(--omni-label-tertiary);padding-top:var(--omni-gap-sm);border-top:1px dashed var(--omni-border-subtle);overflow-wrap:anywhere}
.omni-ui-secretDock{box-sizing:border-box;width:100%;min-width:0;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);padding:var(--omni-gap-tight) var(--omni-gap);border-radius:var(--omni-radius);border:1px solid var(--omni-warn-border);background:var(--omni-warn-soft);color:var(--omni-label-primary)}
.omni-ui-secretDockLead{display:flex;align-items:center;gap:var(--omni-gap-tight);flex:1;min-width:0}
.omni-ui-secretDockIcon{width:24px;height:24px;border-radius:6px;background:var(--omni-bg);border:1px solid var(--omni-warn-border);color:var(--omni-warn-label);display:inline-flex;align-items:center;justify-content:center;flex:none}
.omni-ui-secretDockText{font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-primary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.omni-ui-secretDockActions{display:flex;align-items:center;gap:var(--omni-gap-sm);flex:none}
.omni-ui-tabTitleChip{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);min-width:0}
.omni-ui-tabTitleDot{width:6px;height:6px;border-radius:50%;background:var(--omni-warn);flex:none}
.omni-ui-chatTaskCard{position:relative;box-sizing:border-box;width:100%;min-width:0;border-radius:var(--omni-chatTask-radius);overflow:hidden;isolation:isolate;padding:var(--omni-chatTask-padding);border:1px solid var(--omni-chatTask-rim);box-shadow:var(--omni-chatTask-shadow),inset 0 1px 0 var(--omni-chatTask-glass-inset);display:flex;flex-direction:column;gap:8px;color:var(--omni-label-primary);transition:box-shadow var(--omni-duration-base) var(--omni-ease-standard)}
.omni-ui-chatTaskCard:hover{box-shadow:var(--omni-chatTask-shadow-hover),inset 0 1px 0 var(--omni-chatTask-glass-inset)}
.omni-ui-chatTaskBackdrop{position:absolute;inset:0;z-index:0;pointer-events:none;overflow:hidden;background:var(--omni-chatTask-backdrop);background-size:var(--omni-chatTask-backdrop-size)}
.omni-ui-chatTaskCard[data-state="running"] .omni-ui-chatTaskBackdrop,.omni-ui-chatTaskCard[data-state="waiting"] .omni-ui-chatTaskBackdrop{animation:var(--omni-decoration-animation,omni-chatTask-flow) var(--omni-chatTask-flow-duration) ease-in-out infinite}
@keyframes omni-chatTask-flow{0%{background-position:0% 50%}50%{background-position:100% 50%}100%{background-position:0% 50%}}
.omni-ui-chatTaskOrb{position:absolute;border-radius:50%;filter:var(--omni-chatTask-orb-filter);pointer-events:none;will-change:transform}
.omni-ui-chatTaskOrb--1{width:66%;height:145%;top:-36%;left:-18%;background:var(--omni-chatTask-orb-1)}
.omni-ui-chatTaskOrb--2{width:64%;height:145%;bottom:-42%;right:-16%;background:var(--omni-chatTask-orb-2)}
.omni-ui-chatTaskOrb--3{display:var(--omni-chatTask-extra-orbs-display);width:54%;height:125%;top:10%;left:26%;background:var(--omni-chatTask-orb-3)}
.omni-ui-chatTaskOrb--4{display:var(--omni-chatTask-extra-orbs-display);width:48%;height:110%;top:-20%;right:14%;background:var(--omni-chatTask-orb-4)}
.omni-ui-chatTaskCard[data-state="running"] .omni-ui-chatTaskOrb--1,.omni-ui-chatTaskCard[data-state="waiting"] .omni-ui-chatTaskOrb--1{animation:var(--omni-decoration-animation,omni-chatTask-tide-1) 14s ease-in-out infinite}
.omni-ui-chatTaskCard[data-state="running"] .omni-ui-chatTaskOrb--2,.omni-ui-chatTaskCard[data-state="waiting"] .omni-ui-chatTaskOrb--2{animation:var(--omni-decoration-animation,omni-chatTask-tide-2) 18s ease-in-out infinite}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="running"] .omni-ui-chatTaskOrb--1,.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"] .omni-ui-chatTaskOrb--1{animation-duration:9s}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="running"] .omni-ui-chatTaskOrb--2,.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"] .omni-ui-chatTaskOrb--2{animation-duration:11s}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="running"] .omni-ui-chatTaskOrb--3,.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"] .omni-ui-chatTaskOrb--3{animation:var(--omni-decoration-animation,omni-chatTask-tide-3) 10s ease-in-out infinite}
.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="running"] .omni-ui-chatTaskOrb--4,.omni-ui-chatTaskCard[data-appearance="aurora"][data-state="waiting"] .omni-ui-chatTaskOrb--4{animation:var(--omni-decoration-animation,omni-chatTask-tide-4) 13s ease-in-out infinite}
@keyframes omni-chatTask-tide-1{0%{transform:translate3d(0%,0%,0) scale(1)}50%{transform:translate3d(58%,18%,0) scale(1.08)}100%{transform:translate3d(0%,0%,0) scale(1)}}
@keyframes omni-chatTask-tide-2{0%{transform:translate3d(0%,0%,0) scale(1.04)}50%{transform:translate3d(-52%,-18%,0) scale(.95)}100%{transform:translate3d(0%,0%,0) scale(1.04)}}
@keyframes omni-chatTask-tide-3{0%{transform:translate3d(-18%,10%,0) scale(1)}50%{transform:translate3d(26%,-24%,0) scale(1.12)}100%{transform:translate3d(-18%,10%,0) scale(1)}}
@keyframes omni-chatTask-tide-4{0%{transform:translate3d(0%,0%,0) scale(.96)}50%{transform:translate3d(-34%,22%,0) scale(1.1)}100%{transform:translate3d(0%,0%,0) scale(.96)}}
.omni-ui-chatTaskSheen{display:var(--omni-chatTask-sheen-display);position:absolute;top:-60%;left:-95%;width:145%;height:220%;pointer-events:none;opacity:0;background:var(--omni-chatTask-sheen-bg);will-change:transform}
.omni-ui-chatTaskCard[data-state="running"] .omni-ui-chatTaskSheen,.omni-ui-chatTaskCard[data-state="waiting"] .omni-ui-chatTaskSheen{opacity:1;animation:var(--omni-decoration-animation,omni-chatTask-sheen) 11s ease-in-out infinite}
@keyframes omni-chatTask-sheen{0%{transform:translate3d(-10%,0%,0)}50%{transform:translate3d(110%,0%,0)}100%{transform:translate3d(-10%,0%,0)}}
.omni-ui-chatTaskGrain{display:var(--omni-chatTask-grain-display);position:absolute;inset:0;pointer-events:none;opacity:var(--omni-chatTask-grain-opacity);background-image:var(--omni-chatTask-grain-image);background-repeat:repeat}
.omni-ui-chatTaskForeground{position:relative;z-index:2;display:flex;flex-direction:column;gap:8px;min-width:0}
.omni-ui-chatTaskHero{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:1px 0;min-width:0;flex-wrap:nowrap}
.omni-ui-chatTaskHeroLead{appearance:none;border:0;background:transparent;padding:0;margin:0;font:inherit;color:inherit;flex:1;min-width:0;overflow:hidden;display:flex;align-items:center;gap:8px;text-align:left;cursor:pointer}
.omni-ui-chatTaskHeroLead:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:3px;border-radius:var(--omni-radius-control)}
.omni-ui-chatTaskHeroLead--static{cursor:default}
.omni-ui-agentEmblem{width:28px;height:28px;border-radius:8px;flex:none;overflow:hidden;display:inline-flex;align-items:center;justify-content:center;background:var(--omni-chatTask-emblem-bg);border:1px solid var(--omni-chatTask-emblem-border);box-shadow:var(--omni-chatTask-emblem-shadow);color:var(--omni-chatTask-emblem-ink);font-size:var(--omni-text-xs);font-weight:var(--omni-weight-semibold);letter-spacing:.02em}
.omni-ui-agentEmblem--sm{width:22px;height:22px;border-radius:6px;font-size:var(--omni-text-xs)}
.omni-ui-agentEmblemSvg{width:16px;height:16px;display:block;flex:none}
.omni-ui-agentEmblem--sm .omni-ui-agentEmblemSvg{width:13px;height:13px}
.omni-ui-agentEmblemImg{width:100%;height:100%;object-fit:cover;display:block;border-radius:inherit}
.omni-ui-agentTitleRow{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);min-width:0;max-width:100%;vertical-align:middle}
.omni-ui-agentTitleText{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.omni-ui-emblemEditor{display:flex;align-items:center;gap:var(--omni-gap-tight);flex-wrap:wrap}
.omni-ui-emblemEditorInput{width:88px;flex:none}
.omni-ui-srOnly{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.omni-ui-chatTaskTitleBlock{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.omni-ui-chatTaskHeroTopLine{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;flex-wrap:nowrap}
.omni-ui-chatTaskAgent{font-size:var(--omni-text-base);font-weight:var(--omni-weight-semibold);color:var(--omni-chatTask-hero-ink);letter-spacing:-.01em;white-space:nowrap;flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.omni-ui-chatTaskBadges{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);flex-wrap:nowrap;flex:none;overflow:visible}
.omni-ui-frostedPill{display:inline-flex;align-items:center;gap:5px;max-width:140px;overflow:hidden;text-overflow:ellipsis;padding:2px 8px;border-radius:var(--omni-radius-pill);font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);font-weight:var(--omni-weight-medium);background:var(--omni-chatTask-pill-bg);backdrop-filter:var(--omni-chatTask-pill-filter);-webkit-backdrop-filter:var(--omni-chatTask-pill-filter);border:1px solid var(--omni-chatTask-pill-border);box-shadow:var(--omni-chatTask-pill-shadow);color:var(--omni-chatTask-hero-sub);white-space:nowrap}
.omni-ui-chatTaskInlineMeta{font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);color:var(--omni-chatTask-hero-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:0 1 auto;opacity:.88}
.omni-ui-chatTaskTitle{font-size:var(--omni-text-sm);line-height:1.4;color:var(--omni-chatTask-hero-sub);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.omni-ui-chatTaskHeroRight{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);flex:none;flex-wrap:nowrap;margin-left:auto}
.omni-ui-chatTaskHeadActions{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);flex:none}
.omni-ui-chatTaskStatusPill{box-sizing:border-box;display:inline-flex;align-items:center;gap:var(--omni-gap-sm);height:28px;padding:0 10px;border-radius:var(--omni-radius-pill);font-size:var(--omni-text-xs);font-weight:var(--omni-weight-semibold);font-variant-numeric:tabular-nums;background:var(--omni-chatTask-pill-bg);backdrop-filter:var(--omni-chatTask-pill-filter);-webkit-backdrop-filter:var(--omni-chatTask-pill-filter);border:1px solid var(--omni-chatTask-pill-border);box-shadow:var(--omni-chatTask-pill-shadow);color:var(--omni-chatTask-hero-ink);white-space:nowrap}
.omni-ui-chatTaskStatusPill--waiting{color:var(--omni-warn-label)}
.omni-ui-chatTaskStatusPill--error{color:var(--omni-danger-label)}
.omni-ui-chatTaskStatusPill--done{color:var(--omni-ok-label)}
.omni-ui-chatTaskStatusPill--stopped{color:var(--omni-label-secondary)}
.omni-ui-chatTaskDot{width:7px;height:7px;border-radius:var(--omni-radius-pill);flex:none;background:var(--omni-label-tertiary)}
.omni-ui-chatTaskDot--running{background:var(--omni-info);box-shadow:0 0 0 3px var(--omni-info-soft);animation:var(--omni-decoration-animation,omni-chatTask-pulse) 1.5s ease-in-out infinite}
.omni-ui-chatTaskDot--waiting{background:var(--omni-warn);box-shadow:0 0 0 3px var(--omni-warn-soft)}
.omni-ui-chatTaskDot--done{background:var(--omni-ok)}
.omni-ui-chatTaskDot--error{background:var(--omni-danger)}
.omni-ui-chatTaskDot--stopped{background:var(--omni-label-tertiary)}
@keyframes omni-chatTask-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.55;transform:scale(.88)}}
.omni-ui-chatTaskToggle{appearance:none;box-sizing:border-box;width:28px;height:28px;padding:0;border-radius:var(--omni-radius-pill);border:1px solid var(--omni-chatTask-pill-border);background:var(--omni-chatTask-pill-bg);backdrop-filter:var(--omni-chatTask-btn-filter);-webkit-backdrop-filter:var(--omni-chatTask-btn-filter);box-shadow:var(--omni-chatTask-pill-shadow);color:var(--omni-chatTask-hero-ink);display:inline-flex;align-items:center;justify-content:center;flex:none;cursor:pointer;transition:background-color var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-chatTaskToggle:hover:not(:disabled){background:var(--omni-chatTask-glass-bg-hover)}
.omni-ui-chatTaskToggle:disabled{opacity:.45;cursor:default}
.omni-ui-chatTaskToggle:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:2px}
.omni-ui-chatTaskDetails{display:flex;flex-direction:column;gap:8px;min-width:0}
.omni-ui-glassCard{background:var(--omni-chatTask-glass-bg);backdrop-filter:var(--omni-chatTask-glass-filter);-webkit-backdrop-filter:var(--omni-chatTask-glass-filter);border:1px solid var(--omni-chatTask-glass-border);border-radius:var(--omni-chatTask-glass-radius);box-shadow:var(--omni-chatTask-glass-shadow),inset 0 1px 0 var(--omni-chatTask-glass-inset);padding:8px 12px;display:flex;flex-direction:column;gap:6px;min-width:0}
.omni-ui-glassCard--manual,.omni-ui-glassCard--warn{border-color:var(--omni-warn-border)}
.omni-ui-glassCard--hardguard,.omni-ui-glassCard--err{border-color:var(--omni-danger-border)}
.omni-ui-glassCard--assistant{border-color:var(--omni-info-border)}
.omni-ui-glassSummaryRow{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}
.omni-ui-glassSummaryText{flex:1;min-width:0;font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.omni-ui-glassSummaryActions{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);flex:none}
.omni-ui-approvalTop{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}
.omni-ui-approvalCopy{flex:1;min-width:210px;display:flex;flex-direction:column;gap:var(--omni-gap-xs);font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-primary);overflow-wrap:anywhere}
.omni-ui-approvalTitle{font-weight:var(--omni-weight-semibold);color:var(--omni-label-primary)}
.omni-ui-approvalDetail{font-size:var(--omni-text-sm);color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-approvalActions{display:inline-flex;flex-wrap:wrap;align-items:center;gap:var(--omni-gap-tight);flex:none}
.omni-ui-glassSectionHead{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);font-size:var(--omni-text-xs);font-weight:var(--omni-weight-semibold);color:var(--omni-label-tertiary);letter-spacing:.02em}
.omni-ui-chatTaskTabsRow{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);padding-bottom:6px;border-bottom:1px solid var(--omni-chatTask-divider);min-width:0;flex-wrap:wrap}
.omni-ui-chatTaskTabs{display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:var(--omni-radius-pill);background:var(--omni-chatTask-seg-bg);border:1px solid var(--omni-chatTask-seg-border);min-width:0;max-width:100%}
.omni-ui-chatTaskTab{appearance:none;box-sizing:border-box;height:24px;padding:0 10px;border:0;border-radius:var(--omni-radius-pill);background:transparent;color:var(--omni-chatTask-hero-sub);font:inherit;font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);font-weight:var(--omni-weight-medium);display:inline-flex;align-items:center;gap:5px;white-space:nowrap;cursor:pointer;transition:background-color var(--omni-duration-fast) var(--omni-ease-standard),color var(--omni-duration-fast) var(--omni-ease-standard),box-shadow var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-chatTaskTab:hover:not([aria-selected="true"]){color:var(--omni-chatTask-hero-ink)}
.omni-ui-chatTaskTab[aria-selected="true"]{background:var(--omni-chatTask-seg-active-bg);color:var(--omni-chatTask-seg-active-ink);font-weight:var(--omni-weight-semibold);box-shadow:var(--omni-chatTask-seg-active-shadow)}
.omni-ui-chatTaskTab:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:1px}
.omni-ui-chatTaskTabCount{font-variant-numeric:tabular-nums;color:var(--omni-label-tertiary);font-weight:var(--omni-weight-medium)}
.omni-ui-chatTaskTabsMeta{display:inline-flex;align-items:center;gap:var(--omni-gap-sm);font-size:var(--omni-text-xs);color:var(--omni-label-tertiary);margin-left:auto;min-width:0}
.omni-ui-stepList{list-style:none;margin:0;padding:0;display:flex;flex-direction:column}
.omni-ui-stepItem{display:flex;align-items:baseline;gap:var(--omni-gap-tight);font-size:var(--omni-text-sm);line-height:1.55;padding:6px 0;min-width:0}
.omni-ui-stepItem+.omni-ui-stepItem{border-top:1px solid var(--omni-chatTask-divider)}
.omni-ui-stepIcon{width:14px;flex:none;text-align:center;font-size:var(--omni-text-xs);font-weight:var(--omni-weight-semibold)}
.omni-ui-stepIcon--ok{color:var(--omni-ok-label)}
.omni-ui-stepIcon--running{color:var(--omni-info)}
.omni-ui-stepIcon--warn{color:var(--omni-warn-label)}
.omni-ui-stepIcon--err{color:var(--omni-danger-label)}
.omni-ui-stepIcon--stopped{color:var(--omni-label-tertiary)}
.omni-ui-stepKind{flex:none;font-weight:var(--omni-weight-semibold);color:var(--omni-label-primary)}
.omni-ui-stepDetail{flex:1;min-width:0;color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-stepMeta{flex:none;font-size:var(--omni-text-xs);color:var(--omni-label-tertiary);font-variant-numeric:tabular-nums}
.omni-ui-outputText{font-size:var(--omni-text-sm);line-height:1.65;color:var(--omni-label-primary);white-space:pre-wrap;overflow-wrap:anywhere;max-height:260px;overflow-y:auto}
.omni-ui-chatTaskFoot{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);flex-wrap:wrap;padding:0 4px;font-size:var(--omni-text-xs);color:var(--omni-chatTask-hero-sub)}
.omni-ui-chatTaskFootMeta{display:inline-flex;align-items:center;gap:var(--omni-gap-tight);flex-wrap:wrap;min-width:0}
.omni-ui-chatTaskFootActions{display:inline-flex;align-items:center;gap:var(--omni-gap-tight);flex:none}
.omni-ui-chatTaskHeroSep{width:1px;height:16px;margin:0 1px;background:var(--omni-chatTask-divider);flex:none}
.omni-ui-chatTaskStop{appearance:none;box-sizing:border-box;height:28px;min-width:28px;padding:0 8px;border-radius:var(--omni-radius-pill);border:1px solid var(--omni-chatTask-stop-border);background:var(--omni-chatTask-stop-bg);backdrop-filter:var(--omni-chatTask-btn-filter);-webkit-backdrop-filter:var(--omni-chatTask-btn-filter);box-shadow:var(--omni-chatTask-pill-shadow);color:var(--omni-chatTask-stop-ink);font:inherit;font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);font-weight:var(--omni-weight-medium);display:inline-flex;align-items:center;justify-content:center;gap:5px;cursor:pointer;flex:none;white-space:nowrap;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease}
.omni-ui-chatTaskStopIcon{width:28px;padding:0}
.omni-ui-chatTaskStop:hover:not(:disabled):not([data-confirming="true"]){color:var(--omni-chatTask-stop-hover-ink);border-color:var(--omni-chatTask-stop-hover-border);background:var(--omni-chatTask-stop-hover-bg)}
.omni-ui-chatTaskStop[data-confirming="true"]{width:auto;padding:0 10px;background:var(--omni-chatTask-stop-confirm-bg);border-color:var(--omni-chatTask-stop-confirm-bg);box-shadow:none;color:var(--omni-chatTask-stop-confirm-ink);font-weight:var(--omni-weight-semibold)}
.omni-ui-chatTaskStop:disabled{opacity:.5;cursor:default}
.omni-ui-chatTaskStop:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:2px}
.omni-ui-chatTaskStopGlyph{width:8px;height:8px;border-radius:2px;background:currentColor;flex:none}
.omni-ui-chatTaskProgress{appearance:none;box-sizing:border-box;width:100%;min-width:0;flex-direction:row;align-items:center;justify-content:space-between;gap:10px;text-align:left;font:inherit;color:inherit;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease}
.omni-ui-chatTaskProgress:hover:not(.omni-ui-chatTaskProgress--static){background:var(--omni-chatTask-glass-bg-hover);border-color:var(--omni-border-strong)}
.omni-ui-chatTaskProgress--static{cursor:default}
.omni-ui-chatTaskProgress:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:2px}
.omni-ui-chatTaskProgressText{flex:1;min-width:0;font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.omni-ui-chatTaskProgressRow{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:var(--omni-gap-sm);min-width:0}
.omni-ui-chatTaskStepCount{flex:none;font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);font-variant-numeric:tabular-nums;color:var(--omni-label-tertiary);white-space:nowrap}
.omni-ui-chatTaskSummaryMuted{color:var(--omni-label-tertiary)}
.omni-ui-chatTaskError{display:block;min-width:0;padding:6px 10px;border:1px solid var(--omni-chatTask-error-border);border-radius:var(--omni-radius-sm);background:var(--omni-chatTask-error-bg);color:var(--omni-chatTask-error-ink);font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);overflow-wrap:anywhere}
.omni-ui-chatTaskDirectory{display:flex;align-items:center;gap:var(--omni-gap-tight);min-width:0;padding:0 2px;font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);color:var(--omni-chatTask-hero-sub)}
.omni-ui-chatTaskDirectoryLabel{flex:none;color:var(--omni-label-tertiary)}
.omni-ui-chatTaskDirectoryPath{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--omni-chatTask-hero-sub)}
.omni-ui-chatTaskCopyBtn{appearance:none;box-sizing:border-box;height:24px;padding:0 8px;border-radius:var(--omni-radius-pill);border:1px solid var(--omni-chatTask-pill-border);background:var(--omni-chatTask-pill-bg);color:var(--omni-chatTask-hero-sub);font:inherit;font-size:var(--omni-text-xs);line-height:1;display:inline-flex;align-items:center;justify-content:center;flex:none;white-space:nowrap;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease}
.omni-ui-chatTaskCopyBtn:hover{border-color:var(--omni-border-strong);color:var(--omni-chatTask-hero-ink);background:var(--omni-chatTask-glass-bg-hover)}
.omni-ui-chatTaskCopyBtn[data-copied="true"]{border-color:var(--omni-ok-border);color:var(--omni-ok-label)}
.omni-ui-chatTaskCopyBtn:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:2px}
.omni-ui-acpLeadHeaderBadge{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;height:28px;max-width:260px;padding:0 10px 0 4px;border-radius:var(--omni-radius-pill);border:1px solid var(--omni-info-border);background:color-mix(in srgb,var(--omni-info-soft) 70%,var(--omni-island-glass-bg,var(--omni-info-soft)));-webkit-backdrop-filter:var(--omni-island-glass-filter,none);backdrop-filter:var(--omni-island-glass-filter,none);box-shadow:var(--omni-island-glass-rim,inset 0 0 0 transparent);color:var(--omni-label-primary);font:inherit;font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);font-weight:var(--omni-weight-medium);cursor:pointer;white-space:nowrap;min-width:0;transition:background-color var(--omni-duration-fast) var(--omni-ease-standard),border-color var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-acpLeadHeaderBadge:hover{background:var(--omni-fill);border-color:var(--omni-border-strong)}
.omni-ui-acpLeadHeaderBadge:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:2px}
.omni-ui-acpLeadHeaderBadge[data-state="waiting_permission"]{border-color:var(--omni-warn-border);background:color-mix(in srgb,var(--omni-warn-soft) 70%,var(--omni-island-glass-bg,var(--omni-warn-soft)))}
.omni-ui-acpLeadHeaderBadge[data-state="error"],.omni-ui-acpLeadHeaderBadge[data-state="disconnected"]{border-color:var(--omni-danger-border);background:color-mix(in srgb,var(--omni-danger-soft) 70%,var(--omni-island-glass-bg,var(--omni-danger-soft)))}
.omni-ui-acpLeadHeaderName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.omni-ui-acpLeadHeaderContext{flex:none;font-size:var(--omni-text-xs);line-height:1;font-variant-numeric:tabular-nums;color:var(--omni-label-secondary)}
.omni-ui-acpLeadHeaderContext[data-tone="warn"]{color:var(--omni-warn-label)}
.omni-ui-acpLeadHeaderContext[data-tone="danger"]{color:var(--omni-danger-label)}
.omni-ui-acpLeadHeaderDot{width:6px;height:6px;border-radius:var(--omni-radius-pill);flex:none;background:var(--omni-ok)}
.omni-ui-acpLeadHeaderDot--running{background:var(--omni-info);box-shadow:0 0 0 2px var(--omni-info-soft);animation:var(--omni-decoration-animation,omni-chatTask-pulse) 1.5s ease-in-out infinite}
.omni-ui-acpLeadHeaderDot--waiting_permission{background:var(--omni-warn);box-shadow:0 0 0 2px var(--omni-warn-soft)}
.omni-ui-acpLeadHeaderDot--error,.omni-ui-acpLeadHeaderDot--disconnected{background:var(--omni-danger)}
.omni-ui-acpLeadRowBadge{width:16px;height:16px;display:inline-flex;align-items:center;justify-content:center;flex:none;overflow:hidden;border-radius:5px}
.omni-ui-acpLeadRowBadge .omni-ui-agentEmblem--sm{width:16px;height:16px;border-radius:5px;border:0;box-shadow:none}
.omni-ui-acpLeadRowBadge .omni-ui-agentEmblem--sm .omni-ui-agentEmblemSvg{width:12px;height:12px}
.omni-ui-acpLeadLabel{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;font-size:inherit;color:inherit}
.omni-ui-acpLeadLabel[data-placement="trigger"]{display:flex;height:20px;padding:0;border:0;border-radius:0;background:transparent;box-shadow:none}
.omni-ui-acpLeadLabel .omni-ui-agentEmblem--sm{width:18px;height:18px;border-radius:5px;box-shadow:none}
.omni-ui-acpLeadLabel .omni-ui-agentEmblem--sm .omni-ui-agentEmblemSvg{width:12px;height:12px}
.omni-ui-acpLeadLabelName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:var(--omni-weight-medium)}
.omni-ui-acpLeadLabelTag{flex:none;font-size:10px;line-height:1;padding:2px 5px;border-radius:var(--omni-radius-pill);background:var(--omni-bg);border:1px solid var(--omni-border);color:var(--omni-label-secondary);font-weight:var(--omni-weight-semibold);letter-spacing:.03em}
.omni-ui-acpLeadDock{box-sizing:border-box;width:100%;min-width:0;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);padding:var(--omni-gap-tight) var(--omni-gap);border-radius:var(--omni-radius);border:1px solid var(--omni-warn-border);background:color-mix(in srgb,var(--omni-warn-soft) 70%,var(--omni-island-glass-bg,var(--omni-warn-soft)));-webkit-backdrop-filter:var(--omni-island-glass-filter,none);backdrop-filter:var(--omni-island-glass-filter,none);box-shadow:var(--omni-island-glass-rim,inset 0 0 0 transparent);color:var(--omni-label-primary)}
.omni-ui-acpLeadDock[data-tone="err"]{border-color:var(--omni-danger-border);background:color-mix(in srgb,var(--omni-danger-soft) 70%,var(--omni-island-glass-bg,var(--omni-danger-soft)))}
.omni-ui-acpLeadDockLead{display:flex;align-items:center;gap:var(--omni-gap-tight);flex:1 1 200px;min-width:0}
.omni-ui-acpLeadDockCopy{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}
.omni-ui-acpLeadDockTitle{font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);font-weight:var(--omni-weight-semibold);color:var(--omni-label-primary);overflow-wrap:anywhere}
.omni-ui-acpLeadDockDetail{font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);color:var(--omni-label-secondary);overflow-wrap:anywhere}
.omni-ui-acpLeadDockActions{display:flex;align-items:center;gap:var(--omni-gap-sm);flex-wrap:wrap;flex:none}
.omni-ui-acpLeadDivider{display:flex;align-items:center;gap:var(--omni-gap);width:100%;min-width:0;margin:var(--omni-gap-tight) 0;color:var(--omni-label-tertiary)}
.omni-ui-acpLeadDividerLine{flex:1 1 auto;min-width:16px;height:1px;background:var(--omni-border)}
.omni-ui-acpLeadDividerPill{display:inline-flex;align-items:center;gap:8px;flex:0 1 auto;min-width:0;max-width:100%;padding:5px 12px 5px 7px;border-radius:14px;border:1px solid var(--omni-island-glass-border,var(--omni-border));background:var(--omni-island-glass-bg,var(--omni-bg-subtle));-webkit-backdrop-filter:var(--omni-island-glass-filter,none);backdrop-filter:var(--omni-island-glass-filter,none);box-shadow:var(--omni-island-glass-rim,inset 0 0 0 transparent);font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);color:var(--omni-label-secondary)}
.omni-ui-acpLeadDividerCopy{display:flex;flex-direction:column;gap:1px;min-width:0}
.omni-ui-acpLeadDividerTitle{color:var(--omni-label-secondary);font-weight:var(--omni-weight-medium);overflow-wrap:anywhere}
.omni-ui-acpLeadDividerSub{font-size:11px;line-height:1.35;color:var(--omni-label-tertiary);overflow-wrap:anywhere}
.omni-ui-acpLeadMenuOption{box-sizing:border-box;width:100%;display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);padding:4px 0;min-width:0}
.omni-ui-acpLeadMenuActions{display:inline-flex;align-items:center;gap:var(--omni-gap-xs);flex:none}
.omni-ui-acpLeadMenuParamsWrap{display:flex;flex-direction:column;width:100%;min-width:0;border-top:1px solid var(--omni-border-subtle);margin-top:4px;padding-top:4px}
.omni-ui-acpLeadMenuParams.omni-ui-btn{width:100%;min-width:0;justify-content:space-between;min-height:32px;padding:6px 10px;border:0;border-radius:var(--omni-radius-control);background:transparent;color:var(--omni-label-primary);font-size:13px;font-weight:400;line-height:1.4;gap:var(--omni-gap-tight);text-align:left}
.omni-ui-acpLeadMenuParams.omni-ui-btn:hover:not(:disabled){background:var(--omni-fill);border-color:transparent;color:var(--omni-label-primary)}
.omni-ui-acpLeadMenuParamsLabel{flex:none;white-space:nowrap}
.omni-ui-acpLeadMenuParamsVal{flex:1 1 auto;min-width:0;text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--omni-label-tertiary)}
.omni-ui-acpLeadMenuParamsChevron{flex:none;font-size:14px;line-height:1;color:var(--omni-label-tertiary)}
.omni-ui-acpLeadMenuFoot{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;padding:6px 10px 4px;margin-top:2px;border-top:1px solid var(--omni-border-subtle);font-size:11px;line-height:1.4;color:var(--omni-label-tertiary)}
.omni-ui-acpLeadMenuFootScope{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.omni-ui-acpLeadMenuFootLink.omni-ui-btnLink{flex:none;white-space:nowrap;font-size:11px;line-height:1.4;min-height:20px;color:var(--omni-label-secondary)}
.omni-ui-acpLeadDrawerBody{display:flex;flex-direction:column;gap:var(--omni-gap-section);min-width:0}
.omni-ui-acpLeadContextCard{gap:6px;padding:10px 12px}
.omni-ui-acpLeadContextCard.omni-ui-card--tone-warn .omni-ui-progress progress{accent-color:var(--omni-warn)}
.omni-ui-acpLeadContextCard.omni-ui-card--tone-err .omni-ui-progress progress{accent-color:var(--omni-danger)}
.omni-ui-acpLeadDrawerTitleRow{display:inline-flex;align-items:center;gap:var(--omni-gap-tight);min-width:0;max-width:100%}
.omni-ui-acpLeadDrawerRefreshRow{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);flex-wrap:wrap}
.omni-ui-acpLeadAgentList{display:flex;flex-direction:column;gap:var(--omni-gap-sm)}
.omni-ui-acpLeadAgentCard{border-radius:var(--omni-radius);border:1px solid var(--omni-border);background:var(--omni-bg-subtle);transition:border-color var(--omni-duration-fast) var(--omni-ease-standard),background-color var(--omni-duration-fast) var(--omni-ease-standard)}
.omni-ui-acpLeadAgentCard[data-selected="true"]{border-color:var(--omni-border-selected);background:var(--omni-fill)}
.omni-ui-acpLeadConfigGroup{display:flex;flex-direction:column;gap:var(--omni-gap)}
.omni-ui-acpLeadFooter{display:flex;flex-direction:column;gap:var(--omni-gap-tight);width:100%}
.omni-ui-acpLeadFooterActions{display:flex;align-items:center;justify-content:flex-end;gap:var(--omni-gap-tight);flex-wrap:wrap}
.omni-ui-acpLeadFooterHint{margin:0;font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);color:var(--omni-label-tertiary);overflow-wrap:anywhere}
.omni-ui-chatTaskCard--leadCompact[data-state="done"][data-expanded="false"]{padding:7px 11px;border-radius:12px}
.omni-ui-chatTaskCard--leadCompact[data-state="done"][data-expanded="false"] .omni-ui-chatTaskHero{gap:8px}
.omni-ui-chatTaskCard--leadCompact[data-state="done"][data-expanded="false"] .omni-ui-agentEmblem{width:22px;height:22px;border-radius:7px}
.omni-ui-chatTaskCard--leadCompact[data-state="done"][data-expanded="false"] .omni-ui-chatTaskHeroMeta{display:none}
.omni-ui-chatTaskCard--leadCompact[data-state="done"][data-expanded="false"] .omni-ui-chatTaskProgressRow{display:none}
.omni-ui-chatTaskCard--leadCompact[data-state="done"][data-expanded="false"] .omni-ui-chatTaskStatusPill{font-size:11px;height:22px;padding:0 7px}
:where([data-omni-surface]){position:relative}
[data-omni-surface]{isolation:isolate}
[data-omni-surface]::before{content:"";position:absolute;inset:0;z-index:-1;border-radius:inherit;pointer-events:none}
[data-omni-surface="floating"]{border:1px solid var(--omni-floating-border,var(--omni-border));background:transparent;box-shadow:var(--omni-elevation-prominent),var(--omni-floating-rim,inset 0 0 0 transparent)}
[data-omni-surface="floating"]::before{background:var(--omni-floating-sheen,none),var(--omni-floating-bg,var(--omni-bg-elevated));-webkit-backdrop-filter:var(--omni-floating-filter,none);backdrop-filter:var(--omni-floating-filter,none)}
[data-omni-surface="pill"]{border:1px solid var(--omni-island-glass-border,var(--omni-border));background:transparent;box-shadow:var(--omni-shadow),var(--omni-island-glass-rim,inset 0 0 0 transparent)}
[data-omni-surface="pill"]::before{background:var(--omni-island-glass-bg,var(--omni-bg-elevated));-webkit-backdrop-filter:var(--omni-island-glass-filter,none);backdrop-filter:var(--omni-island-glass-filter,none)}
[data-omni-surface="toast"]{border:1px solid var(--omni-toast-glass-border,var(--omni-border-subtle));background:transparent;box-shadow:var(--omni-shadow-lg),var(--omni-toast-glass-rim,inset 0 0 0 transparent);color:var(--omni-toast-label)}
[data-omni-surface="toast"]::before{background:var(--omni-toast-glass-bg,var(--omni-toast-bg));-webkit-backdrop-filter:var(--omni-toast-glass-filter,none);backdrop-filter:var(--omni-toast-glass-filter,none)}
@media(max-width:520px){.omni-ui-acpLeadHeaderBadge{min-height:40px;padding:0 12px 0 6px}.omni-ui-acpLeadMenuParams.omni-ui-btn{min-height:44px}.omni-ui-acpLeadFooterActions{flex-direction:column-reverse;align-items:stretch}.omni-ui-acpLeadFooterActions .omni-ui-btn{width:100%;min-height:44px}}
@media(prefers-reduced-motion:reduce){.omni-ui-pwControl,.omni-ui-pwToggle,.omni-ui-secretDock,.omni-ui-chatTaskCard,.omni-ui-chatTaskToggle,.omni-ui-chatTaskStop,.omni-ui-chatTaskProgress,.omni-ui-chatTaskCopyBtn,.omni-ui-chatTaskTab,.omni-ui-acpLeadHeaderBadge,.omni-ui-acpLeadAgentCard{transition:none}.omni-ui-chatTaskBackdrop,.omni-ui-chatTaskOrb,.omni-ui-chatTaskSheen,.omni-ui-chatTaskDot--running,.omni-ui-acpLeadHeaderDot--running{animation:none!important}}
@media(prefers-reduced-transparency:reduce),(forced-colors:active){[data-omni-surface="floating"],[data-omni-surface="pill"]{border-color:var(--omni-border);--omni-floating-rim:inset 0 0 0 transparent;--omni-island-glass-rim:inset 0 0 0 transparent}[data-omni-surface="floating"]::before,[data-omni-surface="pill"]::before{background:var(--omni-bg-elevated);-webkit-backdrop-filter:none;backdrop-filter:none}[data-omni-surface="toast"]{--omni-toast-glass-border:var(--omni-border-subtle);--omni-toast-glass-rim:inset 0 0 0 transparent}[data-omni-surface="toast"]::before{background:var(--omni-toast-bg);-webkit-backdrop-filter:none;backdrop-filter:none}.omni-ui-acpLeadDividerPill,.omni-ui-heroChip{background:var(--omni-bg-elevated);-webkit-backdrop-filter:none;backdrop-filter:none;border-color:var(--omni-border);--omni-island-glass-rim:inset 0 0 0 transparent}.omni-ui-acpLeadHeaderBadge,.omni-ui-acpLeadDock{-webkit-backdrop-filter:none;backdrop-filter:none;--omni-island-glass-bg:var(--omni-bg-elevated);--omni-island-glass-rim:inset 0 0 0 transparent}}
@media(forced-colors:active){.omni-ui-chatTaskCard,.omni-ui-glassCard,.omni-ui-frostedPill,.omni-ui-chatTaskStatusPill,.omni-ui-chatTaskToggle,.omni-ui-chatTaskStop,.omni-ui-chatTaskProgress,.omni-ui-chatTaskCopyBtn,.omni-ui-chatTaskError,.omni-ui-chatTaskTabs,.omni-ui-chatTaskTab[aria-selected="true"],[data-omni-surface],.omni-ui-acpLeadHeaderBadge,.omni-ui-acpLeadDock,.omni-ui-acpLeadDividerPill,.omni-ui-heroChip{border:1px solid CanvasText}[data-omni-surface]::before,[data-omni-surface="floating"]::before,[data-omni-surface="pill"]::before,[data-omni-surface="toast"]::before,.omni-ui-acpLeadHeaderBadge,.omni-ui-acpLeadDock,.omni-ui-acpLeadDividerPill,.omni-ui-heroChip{background:Canvas;color:CanvasText}.omni-ui-chatTaskStop[data-confirming="true"]{background:Highlight;border-color:Highlight;color:HighlightText}}
/* Compact remaining-quota rings and ACP composer-dock pill (P1, confirmed r32). */
.omni-ui-quotaRings{display:inline-flex;align-items:center;gap:3px;flex:none;width:max-content;line-height:0;vertical-align:middle}
.omni-ui-quotaRingsRing{display:block;width:14px;height:14px;flex:none}
.omni-ui-quotaRingsTrack{fill:none;stroke:color-mix(in srgb,var(--omni-label-secondary) 17%,transparent);stroke-width:2}
.omni-ui-quotaRingsRing[data-level=muted] .omni-ui-quotaRingsTrack{stroke:var(--omni-label-tertiary);stroke-dasharray:2.3 2}
.omni-ui-quotaRingsFill{fill:none;stroke:var(--omni-brand);stroke-width:2;stroke-linecap:round}
.omni-ui-quotaRingsRing[data-level=warn] .omni-ui-quotaRingsFill{stroke:var(--omni-warn)}
.omni-ui-quotaRingsRing[data-level=low] .omni-ui-quotaRingsFill{stroke:var(--omni-danger)}
.omni-ui-quotaRingsRing[data-level=muted] .omni-ui-quotaRingsFill{stroke:var(--omni-label-tertiary)}
.omni-ui-quotaRings[data-stale=true] .omni-ui-quotaRingsFill,.omni-ui-acpQuotaDock[data-stale=true] .omni-ui-quotaRingsFill{stroke:var(--omni-label-tertiary)}
.omni-ui-quotaRings[data-stale=true] .omni-ui-quotaRingsTrack{stroke:color-mix(in srgb,var(--omni-label-secondary) 12%,transparent)}
.omni-ui-quotaRingsStaleDot{width:6px;height:6px;border-radius:var(--omni-radius-pill);background:var(--omni-warn);flex:none;margin-inline-start:1px}
.omni-ui-acpQuotaDock{display:inline-flex;align-items:center;gap:2px;min-width:0;max-width:100%;height:22px;font-size:12px;line-height:20px;font-variant-numeric:tabular-nums;color:var(--omni-label-secondary);vertical-align:middle}
.omni-ui-acpQuotaPill.omni-ui-btn{height:22px;min-height:22px;padding:1px 8px;border:0;box-shadow:none;border-radius:var(--omni-radius-sm);background:transparent;color:var(--omni-label-secondary);font-size:12px;font-weight:400;line-height:20px;gap:8px;white-space:nowrap;min-width:0;max-width:100%;overflow:hidden;font-variant-numeric:tabular-nums}
.omni-ui-acpQuotaPill.omni-ui-btn:hover:not(:disabled),.omni-ui-acpQuotaPill.omni-ui-btn[aria-expanded=true]{background:var(--omni-fill);color:var(--omni-label-primary);border-color:transparent}
.omni-ui-acpQuotaPill.omni-ui-btn:disabled{opacity:.55}
.omni-ui-acpQuotaPill > span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.omni-ui-acpQuotaPill > span:first-child{flex:none;font-weight:500}
.omni-ui-acpQuotaPill > .omni-ui-quotaRings{overflow:visible;flex:none}
.omni-ui-acpQuotaPill > .omni-ui-badge{flex:none;align-self:center;height:20px;max-height:20px;padding:0 6px;font-size:11px;line-height:18px}
.omni-ui-acpQuotaPill > span:not(.omni-ui-badge):not(.omni-ui-quotaRings):not(:first-child):not(:has(strong)){flex:none}
.omni-ui-acpQuotaPill strong{font-weight:600}
.omni-ui-acpQuotaPill strong[data-level=normal]{color:var(--omni-label-primary)}
.omni-ui-acpQuotaPill strong[data-level=warn]{color:var(--omni-warn-label)}
.omni-ui-acpQuotaPill strong[data-level=low]{color:var(--omni-danger-label)}
.omni-ui-acpQuotaRefresh.omni-ui-btn{height:22px;min-height:22px;padding:1px 6px;border:0;box-shadow:none;background:transparent;color:var(--omni-label-tertiary);font-size:12px;font-weight:400;line-height:20px;border-radius:var(--omni-radius-sm);flex:none;white-space:nowrap}
.omni-ui-acpQuotaRefresh.omni-ui-btn:hover:not(:disabled){background:var(--omni-fill);color:var(--omni-label-primary);border-color:transparent}
.omni-ui-acpQuotaDock[data-stale=true] .omni-ui-acpQuotaPill{color:var(--omni-label-tertiary)}
.omni-ui-acpQuotaDock[data-stale=true] .omni-ui-acpQuotaPill > span:not(.omni-ui-quotaRings):not(.omni-ui-badge),.omni-ui-acpQuotaDock[data-stale=true] .omni-ui-acpQuotaPill > span:not(.omni-ui-quotaRings):not(.omni-ui-badge) strong{color:var(--omni-label-tertiary)}
@media(max-width:520px){.omni-ui-acpQuotaDock .omni-ui-acpQuotaPill.omni-ui-btn:not(.omni-ui-btnLink),.omni-ui-acpQuotaDock .omni-ui-acpQuotaRefresh.omni-ui-btn:not(.omni-ui-btnLink){height:22px;min-height:22px}}
@media(pointer:coarse){.omni-ui-acpQuotaDock .omni-ui-acpQuotaPill.omni-ui-btn:not(.omni-ui-btnLink),.omni-ui-acpQuotaDock .omni-ui-acpQuotaRefresh.omni-ui-btn:not(.omni-ui-btnLink){height:22px;min-height:22px}}
.omni-ui-acpLeadHeaderBadge[data-quota=compact]{height:28px;min-height:28px;padding:0 8px 0 4px;gap:5px;max-width:none}
.omni-ui-acpLeadHeaderBadge[data-quota=compact] .omni-ui-acpLeadHeaderName{display:none}
.omni-ui-acpLeadHeaderBadge[data-quota=compact] .omni-ui-acpLeadHeaderContext{display:inline-flex;flex:none;line-height:20px}
@media(max-width:520px){.omni-ui-acpLeadHeaderBadge[data-quota=compact]{height:28px;min-height:28px;padding:0 8px 0 4px}}
@media(pointer:coarse){.omni-ui-acpLeadHeaderBadge[data-quota=compact]{height:28px;min-height:28px}}
.omni-ui-acpHeaderSeat{display:inline-flex;align-items:center;flex:none;max-width:196px}
.omni-ui-acpHeaderSeat[hidden]{display:none}
.omni-ui-acpHeaderSeat .omni-ui-acpLeadHeaderBadge{max-width:100%}
.omni-ui-acpHeaderSeat .omni-ui-acpLeadHeaderBadge[data-fit]{justify-content:center;padding:0 4px;min-width:48px;height:32px;min-height:32px;border-color:transparent;background:transparent;box-shadow:none;font-size:13px}
.omni-ui-acpHeaderSeat .omni-ui-acpLeadHeaderBadge[data-fit]:hover{background:var(--omni-fill)}
.omni-ui-acpHeaderSeat .omni-ui-acpLeadHeaderBadge[data-fit=rings]{width:48px}
.omni-ui-acpHeaderSeat .omni-ui-acpLeadHeaderBadge[data-fit=text]{max-width:178px}
.omni-ui-iconBtn.omni-ui-acpInfoButton{position:relative;flex:none;width:48px;height:48px}
.omni-ui-acpInfoMark{position:absolute;inset-inline-end:5px;bottom:6px;display:grid;place-items:center;width:14px;height:14px;border-radius:50%;background:var(--omni-bg-elevated);color:var(--omni-label-primary);font-size:13px;font-weight:600;line-height:1;pointer-events:none}
.omni-ui-acpInfoSheet .omni-ui-drawerHeader{align-items:center;padding-block:4px}
.omni-ui-acpInfoSheet .omni-ui-drawerTitleRow{align-items:center;gap:10px}
.omni-ui-acpInfoSheet .omni-ui-drawerTitleRow .omni-ui-badge{align-self:center}
.omni-ui-acpInfoSheet .omni-ui-drawerBody{padding:0}
.omni-ui-acpInfoBody{display:flex;flex-direction:column;min-width:0;gap:14px;padding:14px var(--omni-gap-lg) calc(18px + env(safe-area-inset-bottom,0px));font-variant-numeric:tabular-nums}
.omni-ui-acpInfoBody .omni-ui-quotaDisplay{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;align-items:start}
.omni-ui-acpInfoBody .omni-ui-quotaDisplay .omni-ui-toolbar{display:flex;align-items:baseline;gap:4px}
.omni-ui-acpInfoBody .omni-ui-quotaDisplayItem[data-level=plain] .omni-ui-quotaDisplayValue{font-size:13px;line-height:1.5;font-weight:500;color:var(--omni-label-secondary)}
.omni-ui-acpInfoBody .omni-ui-fieldFoot .omni-ui-label{font-weight:600}
.omni-ui-acpInfoBody .omni-ui-progress,.omni-ui-acpInfoBody .omni-ui-quotaDisplay{flex:none}
.omni-ui-acpInfoBody .omni-ui-progress progress{height:6px}
.omni-ui-acpInfoStats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;padding-top:12px;border-top:1px solid var(--omni-border-subtle)}
.omni-ui-acpInfoStats>div{min-width:0;display:grid;gap:4px;justify-items:center;align-content:start;text-align:center;overflow-wrap:anywhere}
.omni-ui-acpInfoStats span{font-size:12px;line-height:18px;color:var(--omni-label-secondary)}
.omni-ui-acpInfoStats strong{font-size:13px;font-weight:600;line-height:20px;color:var(--omni-label-primary)}
.omni-ui-acpInfoBody[data-short=true]{padding-block:7px calc(10px + env(safe-area-inset-bottom,0px));gap:7px}
.omni-ui-acpInfoBody[data-short=true] .omni-ui-acpInfoStats{padding-top:7px}
.omni-ui-acpInfoBody[data-short=true] .omni-ui-acpInfoStats>div{gap:1px}
.omni-ui-acpInfoBody[data-short=true] .omni-ui-acpInfoStats[data-quick=true]{grid-template-columns:repeat(auto-fit,minmax(28%,1fr));padding:0;border:0}
@media(max-width:355px){.omni-ui-acpInfoStats strong{font-size:12px}.omni-ui-acpInfoBody{padding-inline:12px}}
@media(min-width:521px){
  dialog.omni-ui-drawer.omni-ui-acpInfoSheet{inset:auto 0 0;margin:auto auto 0;padding:0;width:min(100%,520px);height:auto;max-width:100%}
  .omni-ui-acpInfoSheet .omni-ui-drawerSurface{height:auto;max-height:inherit;border-end-start-radius:0;border-end-end-radius:0}
  .omni-ui-acpInfoSheet .omni-ui-drawerHandle{display:block}
}
@media(min-width:521px) and (prefers-reduced-motion:no-preference){
  @keyframes omni-ui-acp-info-in{from{transform:translateY(100%)}to{transform:none}}
  @keyframes omni-ui-acp-info-out{to{transform:translateY(100%)}}
  dialog.omni-ui-acpInfoSheet.omni-ui-drawer[open] .omni-ui-drawerSurface{animation-name:omni-ui-acp-info-in}
  dialog.omni-ui-acpInfoSheet.omni-ui-drawer[data-closing=true] .omni-ui-drawerSurface{animation-name:omni-ui-acp-info-out}
}
.omni-ui-acpQuotaCardGrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--omni-gap);align-items:stretch;min-width:0}
.omni-ui-acpQuotaCardWrap{display:flex;flex-direction:column;min-width:0;min-height:0}
.omni-ui-acpQuotaCardGrid > .omni-ui-acpQuotaCardWrap:only-child,.omni-ui-acpQuotaCardGrid > .omni-ui-acpQuotaCard:only-child{grid-column:1 / -1}
.omni-ui-acpQuotaCard{flex:1 1 auto;width:100%;min-width:0;display:flex;flex-direction:column;gap:var(--omni-gap-xs)}
.omni-ui-acpQuotaCard > .omni-ui-cardBody{flex:1 1 auto;min-height:0}
.omni-ui-acpQuotaCard .omni-ui-quotaDisplay{margin-top:auto}
.omni-ui-acpQuotaCard .omni-ui-statusLine{margin:0}
@media(max-width:430px){.omni-ui-acpQuotaCardGrid{grid-template-columns:minmax(0,1fr)}}
@media(forced-colors:active){.omni-ui-quotaRingsTrack{stroke:GrayText}.omni-ui-quotaRingsFill{stroke:Highlight}.omni-ui-quotaRingsStaleDot{background:Highlight}}
@media(pointer:coarse){
  .omni-ui-secretTitle{font-size:var(--omni-text-touch-title);line-height:var(--omni-leading-touch-title)}
  .omni-ui-secretPurpose,.omni-ui-readinessSummary,.omni-ui-acpInfoStats span{font-size:var(--omni-text-touch-note);line-height:var(--omni-leading-touch-note)}
  .omni-ui-acpInfoStats strong{font-size:var(--omni-text-touch-body);line-height:var(--omni-leading-touch-body)}
  .omni-ui-acpInfoStats span,.omni-ui-acpInfoStats strong{text-wrap:balance}
  .omni-ui-acpInfoBody{container-type:inline-size}
  /* Keep each of the four readings together when the sheet has less than four text units per column. */
  @container (width < 17rem){.omni-ui-acpInfoStats:not([data-quick]){grid-template-columns:repeat(2,minmax(0,1fr))}}
}`;

const THEME_PREVIEW = `
.omni-ui-themePresetGrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--omni-gap-tight)}
@media (max-width:420px){.omni-ui-themePresetGrid{grid-template-columns:minmax(0,1fr)}}
.omni-ui-themePresetCard{display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:var(--omni-gap-tight);min-width:0;padding:10px 12px 11px;border:1px solid var(--omni-border);border-radius:var(--omni-radius);background:var(--omni-bg-surface);color:var(--omni-label-primary);font:inherit;text-align:start;overflow-wrap:anywhere;cursor:pointer;transition:border-color var(--omni-duration-fast) ease,background-color var(--omni-duration-fast) ease,box-shadow var(--omni-duration-fast) ease}
.omni-ui-btn.omni-ui-themePresetCard{height:auto;padding:10px 12px 11px;white-space:normal;align-items:stretch;justify-content:flex-start}
.omni-ui-themePresetCard:hover:not(:disabled):not([data-selected="true"]){border-color:var(--omni-border-strong);background:var(--omni-fill)}
.omni-ui-themePresetCard[data-selected="true"],.omni-ui-themePresetCard[data-selected="true"]:hover:not(:disabled){border-color:var(--omni-label-primary);box-shadow:inset 0 0 0 .5px var(--omni-label-primary);background-color:var(--omni-fill-selected)}
.omni-ui-themePresetCard:focus-visible,.omni-ui-themeThumbCard:focus-visible,.omni-ui-themeAccentDot:focus-visible,.omni-ui-themeJsonArea:focus-visible{outline:var(--omni-focus-ring-width) solid var(--omni-focus-ring-color);outline-offset:var(--omni-focus-ring-offset)}
.omni-ui-themePresetCard:disabled,.omni-ui-themeThumbCard:disabled,.omni-ui-themeAccentDot:disabled{cursor:default;opacity:.55}
.omni-ui-themePresetHead{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.omni-ui-themePresetTitle{font-size:var(--omni-text-md);line-height:var(--omni-leading-md);font-weight:var(--omni-weight-semibold);color:var(--omni-label-primary)}
.omni-ui-themePresetHint{font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-tertiary)}
.omni-ui-themeCheckMark{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:var(--omni-radius-pill);background:var(--omni-label-primary);color:var(--omni-bg);flex:none}
.omni-ui-themeSwatchBar{position:relative;display:flex;align-items:center;align-self:stretch;height:30px;padding:0 8px;border:1px solid var(--omni-border);border-radius:var(--omni-radius-sm);overflow:hidden}
.omni-ui-themeSwatchBar::after{content:"";width:28px;height:10px;border-radius:var(--omni-radius-pill);background:rgba(255,255,255,.72);border:1px solid rgba(0,0,0,.08)}
[data-ds-dark-theme] .omni-ui-themeSwatchBar::after{background:rgba(255,255,255,.22);border-color:rgba(255,255,255,.16)}
.omni-ui-themeSwatchBar[data-preset="native"],.omni-ui-themePresetCard[data-preset="native"] .omni-ui-themeSwatchBar{background:linear-gradient(115deg,#f3f5f8,#e1e6ef 55%,#cfd7e6)}
.omni-ui-themeSwatchBar[data-preset="satin"],.omni-ui-themePresetCard[data-preset="satin"] .omni-ui-themeSwatchBar{background:linear-gradient(115deg,#f8f5fc,#e4ddef 55%,#cfc5e3)}
.omni-ui-themeSwatchBar[data-preset="frosted"],.omni-ui-themePresetCard[data-preset="frosted"] .omni-ui-themeSwatchBar{background:linear-gradient(115deg,#e7f5ff,#badbff 52%,#7f97e8)}
.omni-ui-themeSwatchBar[data-preset="crisp"],.omni-ui-themePresetCard[data-preset="crisp"] .omni-ui-themeSwatchBar{background:linear-gradient(90deg,#fff 0 38%,#d6dbe4 38% 70%,#1c2230 70% 100%)}
[data-ds-dark-theme] .omni-ui-themeSwatchBar[data-preset="native"],[data-ds-dark-theme] .omni-ui-themePresetCard[data-preset="native"] .omni-ui-themeSwatchBar{background:linear-gradient(115deg,#2b2e35,#3a404c 55%,#555f73)}
[data-ds-dark-theme] .omni-ui-themeSwatchBar[data-preset="satin"],[data-ds-dark-theme] .omni-ui-themePresetCard[data-preset="satin"] .omni-ui-themeSwatchBar{background:linear-gradient(115deg,#272132,#3e3354 55%,#65558a)}
[data-ds-dark-theme] .omni-ui-themeSwatchBar[data-preset="frosted"],[data-ds-dark-theme] .omni-ui-themePresetCard[data-preset="frosted"] .omni-ui-themeSwatchBar{background:linear-gradient(115deg,#1b2740,#2d4b7d 52%,#5972cc)}
[data-ds-dark-theme] .omni-ui-themeSwatchBar[data-preset="crisp"],[data-ds-dark-theme] .omni-ui-themePresetCard[data-preset="crisp"] .omni-ui-themeSwatchBar{background:linear-gradient(90deg,#14161a 0 38%,#343b47 38% 70%,#eef1f6 70% 100%)}
.omni-ui-themeSettingRows{display:flex;flex-direction:column}
.omni-ui-themeSettingRow{display:flex;flex-direction:column;gap:var(--omni-gap-tight);padding:11px 0;border-top:1px solid var(--omni-border-subtle);min-width:0}
.omni-ui-themeSettingRow:first-child{border-top:0;padding-top:2px}
.omni-ui-themeSettingRow:last-child{padding-bottom:0}
.omni-ui-themeSettingMeta{display:flex;flex-direction:column;gap:2px;min-width:0}
.omni-ui-themeSettingLabel{font-size:var(--omni-text-md);line-height:var(--omni-leading-md);font-weight:var(--omni-weight-medium);color:var(--omni-label-primary)}
.omni-ui-themeSettingHint{font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);color:var(--omni-label-tertiary)}
.omni-ui-themeSettingControl{display:flex;flex-direction:column;align-items:flex-start;gap:var(--omni-gap-sm);min-width:0}
@media (min-width:500px){.omni-ui-themeSettingRow{flex-direction:row;align-items:center;justify-content:space-between;gap:14px}.omni-ui-themeSettingRow--top{align-items:flex-start}.omni-ui-themeSettingMeta{flex:1 1 130px}.omni-ui-themeSettingControl{flex:0 1 auto;align-items:flex-end}}
.omni-ui-themeAccentRow,.omni-ui-themeThumbGrid{display:flex;flex-wrap:wrap;gap:var(--omni-gap-sm);min-width:0}
@media (min-width:500px){.omni-ui-themeSettingControl>.omni-ui-themeAccentRow,.omni-ui-themeSettingControl>.omni-ui-themeThumbGrid{justify-content:flex-end}}
.omni-ui-btn.omni-ui-themeAccentDot,.omni-ui-btn.omni-ui-themeThumbCard{box-sizing:border-box;appearance:none;display:inline-flex;flex-direction:row;align-items:center;justify-content:center;gap:var(--omni-gap-sm);height:auto;min-height:30px;padding:4px 11px;border:1px solid var(--omni-border);border-radius:var(--omni-radius-pill);background:var(--omni-bg-muted);color:var(--omni-label-secondary);font-size:var(--omni-text-sm);line-height:1.25;font-weight:var(--omni-weight-medium);white-space:nowrap;cursor:pointer;transition:background-color var(--omni-duration-fast) ease,color var(--omni-duration-fast) ease,border-color var(--omni-duration-fast) ease}
.omni-ui-btn.omni-ui-themeAccentDot:hover:not(:disabled):not([data-selected="true"]),.omni-ui-btn.omni-ui-themeThumbCard:hover:not(:disabled):not([data-selected="true"]){background:var(--omni-fill);color:var(--omni-label-primary);border-color:var(--omni-border-strong)}
.omni-ui-btn.omni-ui-themeAccentDot[data-selected="true"],.omni-ui-btn.omni-ui-themeAccentDot[data-selected="true"]:hover:not(:disabled),.omni-ui-btn.omni-ui-themeThumbCard[data-selected="true"],.omni-ui-btn.omni-ui-themeThumbCard[data-selected="true"]:hover:not(:disabled){background:var(--omni-label-primary);color:var(--omni-bg);border-color:transparent;box-shadow:none}
.omni-ui-themeAccentDot::before{content:"";width:10px;height:10px;border-radius:var(--omni-radius-pill);flex:none;background:var(--omni-theme-swatch,var(--omni-brand));box-shadow:inset 0 0 0 1px rgba(0,0,0,.14)}
.omni-ui-themeAccentDot[data-selected="true"]::before{box-shadow:0 0 0 1.5px color-mix(in srgb,var(--omni-bg) 55%,transparent)}
.omni-ui-themeAccentDot[data-accent="host"]{--omni-theme-swatch:linear-gradient(135deg,#20242c 0 50%,#e7ebf2 50% 100%)}
${Object.entries(THEME_ACCENT_PALETTES).map(([accent, palette]) => `.omni-ui-themeAccentDot[data-accent="${accent}"]{--omni-theme-swatch:${palette.fill}}`).join("\n")}
.omni-ui-themeHeaderActions{display:inline-flex;flex-wrap:wrap;align-items:center;gap:var(--omni-gap-sm)}
.omni-ui-themePreviewStage{min-width:0;display:flex;flex-direction:column;gap:var(--omni-gap);color:var(--omni-label-primary)}
.omni-ui-themePreviewTop{display:flex;flex-wrap:wrap;align-items:center;gap:var(--omni-gap-tight);min-width:0}
.omni-ui-themePreviewInput{flex:1 1 180px;min-width:0}
.omni-ui-themePreviewActions{display:inline-flex;flex-wrap:wrap;align-items:center;gap:var(--omni-gap-tight);flex:none}
.omni-ui-themePreviewGrid{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,.85fr);gap:10px;align-items:stretch}
@media (max-width:500px){.omni-ui-themePreviewGrid{grid-template-columns:minmax(0,1fr)}}
.omni-ui-themePreviewCanvas{position:relative;display:flex;flex-direction:column;justify-content:center;min-width:0;gap:var(--omni-gap-tight);padding:10px 12px;border:1px solid var(--omni-border);border-radius:var(--omni-radius);overflow:hidden;background:radial-gradient(circle at 18% 22%,color-mix(in srgb,var(--omni-brand) 28%,transparent) 0,transparent 54%),radial-gradient(circle at 84% 78%,color-mix(in srgb,var(--omni-ok) 22%,transparent) 0,transparent 52%),var(--omni-bg-muted)}
.omni-ui-themePreviewDrawerFrame{position:relative;isolation:isolate;overflow:hidden;display:flex;flex-direction:column;gap:4px;min-width:0;padding:10px 12px;border:1px solid var(--omni-drawer-glass-border,var(--omni-border));border-radius:var(--omni-radius-control);background:var(--omni-drawer-glass-bg,var(--omni-bg-elevated));box-shadow:var(--omni-drawer-glass-rim,none);backdrop-filter:var(--omni-drawer-glass-filter,none);-webkit-backdrop-filter:var(--omni-drawer-glass-filter,none)}
.omni-ui-themePreviewDrawerFrame::before{content:"";position:absolute;inset:0;z-index:-1;border-radius:inherit;background:var(--omni-drawer-glass-sheen,none);pointer-events:none}
.omni-ui-themePreviewGlassTitle{font-size:var(--omni-text-sm);line-height:var(--omni-leading-sm);font-weight:var(--omni-weight-semibold);color:var(--omni-label-primary)}
.omni-ui-themePreviewGlassMeta{font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);color:var(--omni-label-secondary)}
.omni-ui-themeSliderPreview{display:flex;flex-direction:column;gap:var(--omni-gap-sm);padding:10px 12px;border:1px solid var(--omni-border-subtle);border-radius:var(--omni-radius);background:var(--omni-bg-muted)}
.omni-ui-themeSliderHead{display:flex;align-items:center;justify-content:space-between;gap:var(--omni-gap-tight);font-size:var(--omni-text-xs);line-height:var(--omni-leading-xs);color:var(--omni-label-tertiary)}
.omni-ui-themeSliderRail{position:relative;height:24px;display:flex;align-items:center}
.omni-ui-themeSliderTrack{width:100%;height:6px;border-radius:var(--omni-radius-pill);background:var(--omni-border);overflow:hidden}
.omni-ui-themeSliderPreview[data-track="minimal"] .omni-ui-themeSliderTrack{height:2px}
.omni-ui-themeSliderFill{width:68%;height:100%;border-radius:inherit;background:var(--omni-theme-track,var(--omni-border-strong))}
.omni-ui-themeSliderPreview[data-track="nebula"]{--omni-theme-track:linear-gradient(90deg,#4964cd,#785bba,#bc70b6)}
.omni-ui-themeSliderPreview[data-track="satin"]{--omni-theme-track:linear-gradient(90deg,var(--omni-border-strong),var(--omni-label-secondary))}
.omni-ui-themeSliderPreview[data-track="accent"]{--omni-theme-track:var(--omni-primary-fill)}
.omni-ui-themeSliderPreview[data-track="minimal"]{--omni-theme-track:var(--omni-label-primary)}
.omni-ui-themeSliderThumb{position:absolute;left:68%;top:50%;transform:translate(-50%,-50%);display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:var(--omni-radius-pill);background:var(--omni-bg-elevated);border:1.5px solid var(--omni-border-strong);color:var(--omni-label-primary);box-shadow:var(--omni-shadow-sm)}
.omni-ui-themeSliderThumb[data-thumb="classic"]::after{content:"";width:8px;height:8px;border-radius:var(--omni-radius-pill);background:var(--omni-primary-fill)}
.omni-ui-themeJsonArea{box-sizing:border-box;width:100%;min-height:10em;padding:var(--omni-gap-tight);resize:vertical;border:1px solid var(--omni-border);border-radius:var(--omni-radius-control);background:var(--omni-bg);color:var(--omni-label-primary);font:var(--omni-text-sm)/var(--omni-leading-sm) var(--omni-font-mono)}
@media (prefers-reduced-transparency:reduce),(forced-colors:active){.omni-ui-themePreviewDrawerFrame{background:var(--omni-bg-elevated);border-color:var(--omni-border);box-shadow:none;-webkit-backdrop-filter:none;backdrop-filter:none}.omni-ui-themePreviewDrawerFrame::before{background:none}}
@media (forced-colors:active){.omni-ui-themeAccentDot::before,.omni-ui-themeSwatchBar,.omni-ui-themeSliderTrack,.omni-ui-themePreviewDrawerFrame{border:1px solid CanvasText}.omni-ui-themePresetCard[data-selected="true"]{border-color:Highlight;outline:1px solid Highlight}.omni-ui-themeCheckMark,.omni-ui-btn.omni-ui-themeAccentDot[data-selected="true"],.omni-ui-btn.omni-ui-themeThumbCard[data-selected="true"]{background:Highlight;color:HighlightText;forced-color-adjust:none}}
`;

const TAG_ID = "@omnisurge/dsh-ui/controls.css";

/** Inject token + control sheets once per document; refresh only if this bundle is not older. */
export function injectStyles(): void {
  if (typeof document === "undefined") return;
  const css = TOKEN_SHEET + CONTROLS + THEME_PREVIEW;
  const existing = document.querySelector<HTMLStyleElement>(`style[data-plugin-css=${JSON.stringify(TAG_ID)}]`);
  if (existing) {
    if (!uiSheetWins(existing.dataset.omniUiVersion, UI_SHEET_VERSION)) return;
    if (existing.textContent !== css || existing.dataset.omniUiVersion !== UI_SHEET_VERSION) {
      existing.textContent = css;
      existing.dataset.omniUiVersion = UI_SHEET_VERSION;
    }
    return;
  }
  const tag = document.createElement("style");
  tag.dataset.plugin = "@omnisurge/dsh-ui";
  tag.dataset.pluginCss = TAG_ID;
  tag.dataset.omniUiVersion = UI_SHEET_VERSION;
  tag.textContent = css;
  document.head.insertBefore(tag, document.head.querySelector(`style#${THEME_OVERRIDE_STYLE_ID}`));
}

export const TOKEN_SHEET_ID = TAG_ID;
