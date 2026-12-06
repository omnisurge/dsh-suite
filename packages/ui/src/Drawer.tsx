import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import {
  OVERLAY_DRAWER_EXIT_MS,
  animateCloseNativeDialog,
  attachOverlayGuards,
  closeNativeDialog,
  focusElementSafe,
  getFocusableElements,
  openNativeDialog,
  restoreFocusSafe,
  type OverlayBaseProps,
} from "./overlay-shared.js";
import { registerOverlayDialog, unregisterOverlayDialog } from "./overlay-stack.js";
import { Skeleton } from "./Progress.js";
import { injectStyles } from "./styles.js";

export interface DrawerProps extends OverlayBaseProps {
  /** Optional subtle eyebrow label above the title (e.g. "连接"). */
  readonly eyebrow?: string;
  /** Optional status/dirty badge rendered beside the title outside `<h2 id={titleId}>`. */
  readonly badge?: ReactNode;
  /** Desktop slide-in side. Default "right". */
  readonly placement?: "right" | "left";
}

function hasTextOrNode(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false && value !== "";
}

/** Native `<dialog>` drawer (desktop side slide-in; 390px bottom sheet). Zero react-dom. */
export function Drawer(props: DrawerProps) {
  const {
    open,
    onClose,
    title,
    description,
    eyebrow,
    closeLabel,
    size = "md",
    placement = "right",
    footerNotice,
    footer,
    dismissible = true,
    busy = false,
    loading = false,
    children,
    className = "",
    initialFocusRef,
  } = props;

  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const mouseDownOnBackdropRef = useRef<boolean | null>(null);
  const closeCancelRef = useRef<((finishNow?: boolean) => void) | null>(null);
  const latestRef = useRef({ onClose, dismissible, busy, open });
  latestRef.current = { onClose, dismissible, busy, open };

  const hasEyebrow = hasTextOrNode(eyebrow);
  const hasDesc = hasTextOrNode(description);
  const hasFooterNotice = hasTextOrNode(footerNotice);
  const hasFooter = hasTextOrNode(footer);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (dialog === null) return;

    injectStyles();
    closeCancelRef.current?.(false);
    closeCancelRef.current = null;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    openNativeDialog(dialog);
    registerOverlayDialog(dialog);

    let closingInternally = false;
    const stopGuards = attachOverlayGuards({
      dialog,
      focusContainer: dialog,
      isDismissible: () => latestRef.current.dismissible,
      isBusy: () => latestRef.current.busy,
      onEscape: () => latestRef.current.onClose("escape"),
      isClosingInternally: () => closingInternally,
      isStillOpen: () => latestRef.current.open && !closingInternally,
      reopenBeforeEscape: true,
    });

    const preferred = initialFocusRef?.current;
    if (
      preferred != null &&
      dialog.contains(preferred) &&
      focusElementSafe(preferred)
    ) {
      // focused caller-specified element
    } else {
      const bodyFocusable = getFocusableElements(bodyRef.current)[0];
      const anyFocusable = bodyFocusable ?? getFocusableElements(dialog)[0];
      if (!focusElementSafe(anyFocusable)) {
        focusElementSafe(dialog);
      }
    }

    return () => {
      closingInternally = true;
      stopGuards();
      unregisterOverlayDialog(dialog);
      restoreFocusSafe(previousFocus, dialog);
      if (!dialog.isConnected) {
        closeNativeDialog(dialog);
        return;
      }
      closeCancelRef.current = animateCloseNativeDialog(dialog, OVERLAY_DRAWER_EXIT_MS, {
        onClosed: () => {
          closeCancelRef.current = null;
        },
      });
    };
  }, [open]);

  // Placed after [open] effect so unmount teardown forces any pending exit timer to finish synchronously.
  useEffect(() => () => {
    closeCancelRef.current?.(true);
    closeCancelRef.current = null;
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (dialog === null) return;

    const syncFooterHeight = () => {
      const bottomEl = bottomRef.current;
      if (bottomEl === null) {
        dialog.style.setProperty("--omni-drawer-footer-height", "0px");
        return;
      }
      const rectHeight = bottomEl.getBoundingClientRect().height;
      const measured = rectHeight > 0 ? rectHeight : bottomEl.offsetHeight;
      if (measured > 0) {
        dialog.style.setProperty("--omni-drawer-footer-height", `${Math.ceil(measured)}px`);
      } else {
        dialog.style.removeProperty("--omni-drawer-footer-height");
      }
    };

    syncFooterHeight();
    if (typeof ResizeObserver !== "function" || bottomRef.current === null) return;
    const observer = new ResizeObserver(syncFooterHeight);
    observer.observe(bottomRef.current);
    return () => observer.disconnect();
  }, [open, footer, footerNotice]);

  const classes = [
    "omni-ui-tokens",
    "omni-ui-drawer",
    `omni-ui-drawer--${size}`,
    `omni-ui-drawer--${placement}`,
  ];
  if (className !== "") classes.push(className);

  return (
    <dialog
      ref={dialogRef}
      className={classes.join(" ")}
      aria-labelledby={titleId}
      aria-describedby={hasDesc ? descId : undefined}
      data-testid={props["data-testid"]}
      data-busy={busy ? "true" : undefined}
      data-loading={loading ? "true" : undefined}
      data-window-drag-exclude=""
      tabIndex={-1}
      onMouseDown={(event) => {
        mouseDownOnBackdropRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const startedOnBackdrop = mouseDownOnBackdropRef.current;
        mouseDownOnBackdropRef.current = null;
        if (event.target !== event.currentTarget) return;
        if (startedOnBackdrop === false) return;
        if (dismissible && !busy) onClose("backdrop");
      }}
    >
      <div className="omni-ui-drawerSurface">
        <div className="omni-ui-drawerHandle" aria-hidden="true" />
        <header className="omni-ui-drawerHeader">
          <div className="omni-ui-drawerHeadText">
            {hasEyebrow ? <span className="omni-ui-drawerEyebrow">{eyebrow}</span> : null}
            {props.badge !== undefined && props.badge !== null && props.badge !== false ? (
              <div className="omni-ui-drawerTitleRow">
                <h2 id={titleId} className="omni-ui-drawerTitle">{title}</h2>
                {props.badge}
              </div>
            ) : (
              <h2 id={titleId} className="omni-ui-drawerTitle">{title}</h2>
            )}
            {hasDesc ? <p id={descId} className="omni-ui-drawerDesc">{description}</p> : null}
          </div>
          <button
            type="button"
            className="omni-ui-overlayClose"
            aria-label={closeLabel}
            disabled={busy}
            onClick={() => {
              if (!busy) onClose("close-button");
            }}
          >
            ×
          </button>
        </header>
        <div
          ref={bodyRef}
          className="omni-ui-drawerBody"
          aria-busy={loading ? "true" : undefined}
        >
          {loading ? <Skeleton lines={4} /> : children}
        </div>
        {hasFooterNotice || hasFooter ? (
          <div ref={bottomRef} className="omni-ui-drawerBottom">
            {hasFooterNotice ? (
              <div className="omni-ui-drawerFooterNotice" data-testid="omni-drawer-footer-notice">
                {footerNotice}
              </div>
            ) : null}
            {hasFooter ? <footer className="omni-ui-drawerFooter">{footer}</footer> : null}
          </div>
        ) : null}
      </div>
    </dialog>
  );
}
