import { useEffect, useId, useRef } from "react";
import {
  OVERLAY_DIALOG_EXIT_MS,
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

export interface DialogProps extends OverlayBaseProps {
  /** Use `"alertdialog"` for destructive or irreversible confirmations. Default `"dialog"`. */
  readonly role?: "dialog" | "alertdialog";
  /** Show top-right close button. Defaults to `false` for `alertdialog`, `true` for `dialog`. */
  readonly showClose?: boolean;
}

function hasTextOrNode(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false && value !== "";
}

/** Native `<dialog>` centered modal dialog (`dialog` | `alertdialog`). Zero react-dom. */
export function Dialog(props: DialogProps) {
  const {
    open,
    onClose,
    title,
    description,
    closeLabel,
    size = "sm",
    role = "dialog",
    showClose = role !== "alertdialog",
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
  const footerRef = useRef<HTMLElement>(null);
  const mouseDownOnBackdropRef = useRef<boolean | null>(null);
  const closeCancelRef = useRef<((finishNow?: boolean) => void) | null>(null);
  const latestRef = useRef({ onClose, dismissible, busy, open });
  latestRef.current = { onClose, dismissible, busy, open };

  const hasDesc = hasTextOrNode(description);
  const hasBody = loading || (children !== undefined && children !== null && children !== false);
  const hasFooterNotice = hasTextOrNode(footerNotice);
  const hasFooter = footer !== undefined && footer !== null && footer !== false;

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
      // focused caller-specified safe control
    } else if (role === "alertdialog") {
      const safeFooterTarget = getFocusableElements(footerRef.current)[0];
      const fallbackTarget = safeFooterTarget ?? getFocusableElements(dialog)[0];
      if (!focusElementSafe(fallbackTarget)) {
        focusElementSafe(dialog);
      }
    } else {
      const bodyTarget = getFocusableElements(bodyRef.current)[0];
      const fallbackTarget = bodyTarget ?? getFocusableElements(dialog)[0];
      if (!focusElementSafe(fallbackTarget)) {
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
      closeCancelRef.current = animateCloseNativeDialog(dialog, OVERLAY_DIALOG_EXIT_MS, {
        onClosed: () => {
          closeCancelRef.current = null;
        },
      });
    };
  }, [open, role]);

  // Placed after [open, role] effect so unmount teardown finishes any pending exit animation immediately.
  useEffect(() => () => {
    closeCancelRef.current?.(true);
    closeCancelRef.current = null;
  }, []);

  const classes = ["omni-ui-tokens", "omni-ui-dialog", `omni-ui-dialog--${size}`];
  if (className !== "") classes.push(className);

  return (
    <dialog
      ref={dialogRef}
      role={role}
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
      <div className="omni-ui-dialogSurface">
        <header className="omni-ui-dialogHeader">
          <h2 id={titleId} className="omni-ui-dialogTitle">{title}</h2>
          {showClose ? (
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
          ) : null}
        </header>
        {hasDesc ? <p id={descId} className="omni-ui-dialogDesc">{description}</p> : null}
        {hasBody ? (
          <div
            ref={bodyRef}
            className="omni-ui-dialogBody"
            aria-busy={loading ? "true" : undefined}
          >
            {loading ? <Skeleton lines={3} /> : children}
          </div>
        ) : null}
        {hasFooterNotice ? (
          <div className="omni-ui-dialogFooterNotice" data-testid="omni-dialog-footer-notice">
            {footerNotice}
          </div>
        ) : null}
        {hasFooter ? <footer ref={footerRef} className="omni-ui-dialogFooter">{footer}</footer> : null}
      </div>
    </dialog>
  );
}
