import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { topmostDialog } from "./overlay-stack.js";

export type SidebarUpdateTone = "warn" | "ok" | "err" | "busy" | "neutral";

export interface SidebarUpdateActionProps {
  readonly label: string;
  readonly title: ReactNode;
  readonly wide?: boolean;
  readonly dockKind?: "available" | "busy" | "restart" | "refresh" | "pending" | "failed";
  /** Use a full-width, two-line summary on the management overview. */
  readonly summary?: { mark: ReactNode; detail: ReactNode; action: string };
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
    // The overview is near the top of the page. Anchor to its action end and
    // give the content the larger space so the install controls remain visible.
    const summary = !tooltip && trigger.parentElement?.dataset.summary === "true";
    const dock = trigger.dataset.action === "update";
    const below = (summary || (dock && !tooltip)) && view.innerHeight - bounds.bottom > bounds.top - topClearance;
    const start = summary ? bounds.right - width : wide ? bounds.left :
      dock && bounds.left > view.innerWidth / 2 ? bounds.left - width - 12 : bounds.right + 12;
    const left = `${Math.max(edge, Math.min(start, view.innerWidth - width - edge))}px`;
    const bottom = `${Math.max(edge, Math.min(view.innerHeight - (tooltip ? (bounds.top + bounds.bottom + height) / 2 : wide ? bounds.top - edge : bounds.bottom), view.innerHeight - topClearance - edge))}px`;
    for (const element of [surface, backing]) {
      element.style.setProperty("--omni-update-left", left);
      element.style.setProperty("--omni-update-bottom", bottom);
      element.toggleAttribute("data-below", below);
      if (below) element.style.setProperty("--omni-update-top", `${Math.max(topClearance, bounds.bottom + edge)}px`);
    }
    const hidden = surface.closest("[hidden]") !== null || computed.display === "none";
    if (backing.hidden !== hidden) backing.hidden = hidden;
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

/** Update entry for an overview summary, footer row or rail. Business status stays with the consumer. */
export function SidebarUpdateAction({ label, title, dockKind, wide = !dockKind, summary, tone = "warn", badge, version, description,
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
    <div className="omni-ui-sidebarUpdate" data-wide={wide} data-summary={summary ? true : undefined}>
      <button
        type="button"
        ref={triggerRef}
        className="omni-ui-sidebarUpdateTrigger"
        data-action={dockKind ? "update" : undefined}
        data-testid={testId}
        data-tone={tone}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={summary ? label + " · " + summary.action : label}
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
        {dockKind ? (
          <span className="omni-ui-dockMark" data-update={dockKind} aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
              <path d="M19.5 8A8.5 8.5 0 1 0 20 15M12 17V7m-4 4 4-4 4 4"/>
            </svg>
            <span>{dockKind === "failed" ? "!" : dockKind === "pending" ? "…" :
              dockKind === "restart" || dockKind === "refresh" ? "↻" : null}</span>
          </span>
        ) : summary ? <>
          {summary.mark}
          <span className="omni-ui-centerUpdateText"><strong>{title}</strong><span>{summary.detail}</span></span>
          <span className="omni-ui-centerUpdateLink">{summary.action}<span aria-hidden="true">›</span></span>
        </> : <>
        {!wide ? (
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 2v8m-3-3 3 3 3-3M3 11v2h10v-2" />
          </svg>
        ) : null}
        <span aria-hidden="true" className={tone === "busy" ? "omni-ui-badgeSpin" : "omni-ui-sidebarUpdateDot"} />
        {wide ? <><span className="omni-ui-sidebarUpdateLabel">{label}</span><span className="omni-ui-sidebarUpdateChevron" aria-hidden="true">›</span></> : null}
        </>}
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
