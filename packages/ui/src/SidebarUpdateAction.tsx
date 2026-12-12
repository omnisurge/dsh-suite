import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { topmostDialog } from "./overlay-stack.js";

export type SidebarUpdateTone = "warn" | "ok" | "err" | "busy" | "neutral";

export interface SidebarUpdateActionProps {
  readonly label: string;
  readonly title: ReactNode;
  readonly wide?: boolean;
  readonly tone?: SidebarUpdateTone;
  readonly badge?: ReactNode;
  readonly version?: ReactNode;
  readonly description?: ReactNode;
  /** Percentage (0–100) or an explicitly indeterminate operation. */
  readonly progress?: number | "indeterminate";
  readonly progressLabel?: string;
  readonly children?: ReactNode | ((close: () => void) => ReactNode);
  readonly testId?: string;
  readonly popoverTestId?: string;
}

/** Anchor against the viewport and keep a body-level darwin vibrancy backing synced to the floating box. */
function anchorSurface(trigger: HTMLButtonElement, surface: HTMLDivElement): () => void {
  const doc = trigger.ownerDocument;
  const view = doc.defaultView!;
  const tooltip = surface.getAttribute("role") === "tooltip";
  if (typeof surface.showPopover === "function") {
    surface.setAttribute("popover", "manual");
    surface.showPopover();
  }
  const backing = doc.createElement("div");
  backing.className = "omni-ui-updatePopoverBacking";
  backing.setAttribute("aria-hidden", "true");
  if (tooltip) backing.dataset.tooltip = "true";
  doc.body.appendChild(backing);
  const position = () => {
    const bounds = trigger.getBoundingClientRect();
    const wide = !tooltip && trigger.parentElement?.dataset.wide === "true";
    const edge = 8;
    const width = surface.offsetWidth;
    const height = surface.offsetHeight;
    const computed = view.getComputedStyle(surface);
    const chromeTop = parseFloat(computed.getPropertyValue("--omni-frame-chrome-top")) || 0;
    const overlayTop = parseFloat(computed.getPropertyValue("--omni-frame-overlay-top")) || 0;
    const topClearance = Math.max(edge, overlayTop, chromeTop + edge);
    const left = `${Math.max(edge, Math.min(wide ? bounds.left : bounds.right + 12, view.innerWidth - width - edge))}px`;
    const bottom = `${Math.max(edge, Math.min(view.innerHeight - (tooltip ? (bounds.top + bounds.bottom + height) / 2 : wide ? bounds.top - edge : bounds.bottom), view.innerHeight - topClearance - edge))}px`;
    surface.style.setProperty("--omni-update-left", left);
    surface.style.setProperty("--omni-update-bottom", bottom);
    const hidden = surface.closest("[hidden]") !== null || computed.display === "none";
    if (backing.hidden !== hidden) backing.hidden = hidden;
    backing.style.setProperty("--omni-update-left", left);
    backing.style.setProperty("--omni-update-bottom", bottom);
    backing.style.setProperty("--omni-update-width", `${width}px`);
    backing.style.setProperty("--omni-update-height", `${height}px`);
  };
  position();
  const observer = view.ResizeObserver ? new view.ResizeObserver(position) : undefined;
  observer?.observe(trigger);
  observer?.observe(surface);
  const mutations = view.MutationObserver
    ? new view.MutationObserver((records) => {
        if (records.some((record) => record.target !== backing)) position();
      })
    : undefined;
  mutations?.observe(doc.body, { attributes: true, subtree: true, attributeFilter: ["hidden"] });
  view.addEventListener("resize", position);
  view.addEventListener("scroll", position, true);
  return () => {
    view.removeEventListener("resize", position);
    view.removeEventListener("scroll", position, true);
    mutations?.disconnect();
    observer?.disconnect();
    backing.remove();
  };
}

/** Update entry for the wide footer row or collapsed sidebar rail. Business status stays with the consumer. */
export function SidebarUpdateAction({ label, title, wide = true, tone = "warn", badge, version, description,
  progress, progressLabel, children, testId, popoverTestId }: SidebarUpdateActionProps) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const showTooltip = !open && !wide && (hover || focused);
  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current!;
    const popover = popoverRef.current!;
    const doc = trigger.ownerDocument;
    const unanchor = anchorSurface(trigger, popover);
    popover.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent) => {
      if (!event.composedPath().includes(trigger) && !event.composedPath().includes(popover)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      const modal = topmostDialog();
      if (modal && !modal.contains(trigger)) return;
      event.preventDefault();
      close();
    };
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("keydown", onKeyDown);
    return () => {
      unanchor();
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  useLayoutEffect(() => {
    if (showTooltip) return anchorSurface(triggerRef.current!, tooltipRef.current!);
  }, [showTooltip]);

  const percentage = typeof progress === "number" && Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : undefined;
  return (
    <div className="omni-ui-sidebarUpdate" data-wide={wide}>
      <button
        type="button"
        ref={triggerRef}
        className="omni-ui-sidebarUpdateTrigger"
        data-testid={testId}
        data-tone={tone}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label}
        aria-describedby={showTooltip ? `${id}-tooltip` : undefined}
        onClick={() => { if (open) close(); else setOpen(true); }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onPointerEnter={(event) => { if (event.pointerType !== "touch") setHover(true); }}
        onPointerLeave={() => setHover(false)}
        onKeyDown={(event) => {
          if (showTooltip && event.key === "Escape") {
            event.preventDefault();
            setHover(false);
            setFocused(false);
          }
        }}
      >
        {!wide ? (
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 2v8m-3-3 3 3 3-3M3 11v2h10v-2" />
          </svg>
        ) : null}
        <span aria-hidden="true" className={tone === "busy" ? "omni-ui-badgeSpin" : "omni-ui-sidebarUpdateDot"} />
        {wide ? <><span className="omni-ui-sidebarUpdateLabel">{label}</span><span className="omni-ui-sidebarUpdateChevron" aria-hidden="true">›</span></> : null}
      </button>
      {showTooltip ? <div ref={tooltipRef} id={`${id}-tooltip`} className="omni-ui-sidebarUpdateTooltip" role="tooltip">{label}</div> : null}
      {open ? (
        <div ref={popoverRef} id={id} role="dialog" tabIndex={-1} className="omni-ui-updatePopover" data-testid={popoverTestId}
          aria-labelledby={`${id}-title`} aria-describedby={description != null ? `${id}-description` : undefined}>
          <div className="omni-ui-updatePopoverBody">
            <div className="omni-ui-updatePopoverHeader">
              <strong id={`${id}-title`}>{title}</strong>{badge}
            </div>
            {version != null ? <div className="omni-ui-updatePopoverVersion omni-ui-mono">{version}</div> : null}
            {progress !== undefined ? (
              <div role="progressbar" aria-label={progressLabel ?? label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percentage}
                className="omni-ui-updateProgress">
                <div className="omni-ui-updateProgressFill" data-indeterminate={percentage === undefined || undefined}
                  style={percentage === undefined ? undefined : { width: `${percentage}%` }} />
              </div>
            ) : null}
            {description != null ? <div id={`${id}-description`} className="omni-ui-hint">{description}</div> : null}
            {typeof children === "function" ? children(close) : children}
          </div>
        </div>
      ) : null}
    </div>
  );
}
