import type { ReactNode, RefObject } from "react";
import { trapNextIndex } from "./notify-core.js";
import { topmostDialog } from "./overlay-stack.js";

export type OverlayCloseReason = "escape" | "backdrop" | "close-button";
export type OverlaySize = "sm" | "md" | "lg";

export interface OverlayBaseProps {
  readonly open: boolean;
  /** Request-to-close callback (allows callers to intercept dirty forms). */
  readonly onClose: (reason: OverlayCloseReason) => void;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  /** Localized accessible label for the close button (e.g. "关闭"). */
  readonly closeLabel: string;
  readonly size?: OverlaySize;
  /** Optional non-scrolling alert/notice slot anchored directly above the footer. */
  readonly footerNotice?: ReactNode;
  readonly footer?: ReactNode;
  /** Whether Escape and backdrop click can close the overlay. Default true (locked while `busy`). */
  readonly dismissible?: boolean;
  /** Lock close controls during blocking async submission. */
  readonly busy?: boolean;
  readonly loading?: boolean;
  readonly children?: ReactNode;
  readonly className?: string;
  readonly "data-testid"?: string;
  /** Optional ref for the initial element focused when the overlay opens. */
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
}

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1']):not([disabled])",
].join(",");

/** Return enabled focusable elements inside a container in DOM order. */
export function getFocusableElements(root: HTMLElement | null): HTMLElement[] {
  if (root === null) return [];
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => !element.hasAttribute("disabled") && element.getAttribute("aria-disabled") !== "true",
  );
}

/** Open a `<dialog>` via native `showModal()` when available, falling back to `[open]` for jsdom/old runtimes. */
export function openNativeDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.showModal === "function") {
    if (!dialog.open) dialog.showModal();
    return;
  }
  dialog.setAttribute("open", "");
}

export const OVERLAY_DRAWER_EXIT_MS = 200;
export const OVERLAY_DIALOG_EXIT_MS = 160;

/** Return true when the user agent requests reduced motion. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** Close a `<dialog>` via native `close()` when available, falling back to removing `[open]`. */
export function closeNativeDialog(dialog: HTMLDialogElement): void {
  if (typeof dialog.close === "function") {
    if (dialog.open) dialog.close();
    return;
  }
  dialog.removeAttribute("open");
}

/**
 * Close a modal `<dialog>` with a symmetric CSS exit animation (`data-closing="true"`).
 * Falls back to immediate close in jsdom, disconnected nodes, or reduced-motion mode.
 * Returns an idempotent cancel function: `cancel(false)` aborts closing (on reopen);
 * `cancel(true)` finishes closing immediately (on teardown or replacement).
 */
export function animateCloseNativeDialog(
  dialog: HTMLDialogElement,
  durationMs: number,
  options: { readonly immediate?: boolean; readonly onClosed?: () => void } = {},
): (finishNow?: boolean) => void {
  const finish = (): void => {
    delete dialog.dataset.closing;
    closeNativeDialog(dialog);
    options.onClosed?.();
  };

  if (
    options.immediate === true ||
    !dialog.open ||
    !dialog.isConnected ||
    durationMs <= 0 ||
    typeof dialog.showModal !== "function" ||
    prefersReducedMotion()
  ) {
    finish();
    return () => undefined;
  }

  let settled = false;
  dialog.dataset.closing = "true";
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    finish();
  }, durationMs);

  return (finishNow = false): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (finishNow) {
      finish();
    } else {
      delete dialog.dataset.closing;
    }
  };
}

/** Safely focus an element if it is still connected and enabled. */
export function focusElementSafe(element: HTMLElement | null | undefined): boolean {
  if (element == null || !element.isConnected) return false;
  if (element.hasAttribute("disabled")) return false;
  try {
    element.focus({ preventScroll: true });
    return true;
  } catch {
    return false;
  }
}

/** Restore focus to the trigger element captured before opening an overlay. */
export function restoreFocusSafe(previous: HTMLElement | null, dialog?: HTMLElement | null): void {
  if (previous === null || !previous.isConnected) return;
  if (dialog != null && dialog.contains(previous)) return;
  focusElementSafe(previous);
}

export interface OverlayGuardOptions {
  readonly dialog: HTMLDialogElement;
  readonly focusContainer: HTMLElement;
  readonly isDismissible: () => boolean;
  readonly isBusy: () => boolean;
  readonly onEscape: () => void;
  readonly isClosingInternally: () => boolean;
  readonly isStillOpen: () => boolean;
  readonly reopenBeforeEscape?: boolean;
}

/** Attach document capture Escape/Tab guards and native dialog cancel/close synchronization. */
export function attachOverlayGuards(options: OverlayGuardOptions): () => void {
  const {
    dialog,
    focusContainer,
    isDismissible,
    isBusy,
    onEscape,
    isClosingInternally,
    isStillOpen,
    reopenBeforeEscape = false,
  } = options;

  const tryReopen = (): void => {
    if (dialog.isConnected && !dialog.open) {
      try {
        openNativeDialog(dialog);
      } catch {
        // Ignore reopen failures if the dialog is detached or mid-transition.
      }
    }
  };

  const handleCancel = (event: Event): void => {
    event.preventDefault();
    if (isDismissible() && !isBusy()) onEscape();
  };

  const handleClose = (): void => {
    if (isClosingInternally() || !isStillOpen()) return;
    if (!isDismissible() || isBusy()) {
      tryReopen();
      return;
    }
    if (reopenBeforeEscape) tryReopen();
    onEscape();
  };

  const handleKeydown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      if (topmostDialog() !== dialog) return;
      event.preventDefault();
      event.stopPropagation();
      if (isDismissible() && !isBusy()) onEscape();
      return;
    }
    if (
      event.key === "Tab" &&
      typeof dialog.showModal !== "function" &&
      topmostDialog() === dialog
    ) {
      const stops = getFocusableElements(focusContainer);
      const current = stops.findIndex((element) => element === document.activeElement);
      const next = trapNextIndex(stops.length, current, event.shiftKey);
      if (next < 0) return;
      event.preventDefault();
      stops[next]?.focus();
    }
  };

  dialog.addEventListener("cancel", handleCancel);
  dialog.addEventListener("close", handleClose);
  document.addEventListener("keydown", handleKeydown, true);

  return () => {
    dialog.removeEventListener("cancel", handleCancel);
    dialog.removeEventListener("close", handleClose);
    document.removeEventListener("keydown", handleKeydown, true);
  };
}
