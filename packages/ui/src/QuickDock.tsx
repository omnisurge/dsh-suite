import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent, ReactNode } from "react";
import { IconButton } from "./IconButton.js";

type Side = "left" | "right";
type Position = { side: Side; heightRatio?: number };
type Point = Position & { x: number; y: number };
type Drag = {
  id: number; x: number; y: number; originX: number; originY: number; frame: DOMRect;
  timer: number; held: boolean; point?: Point;
};

export interface QuickDockProps {
  /** Distance from the top edge of the window to the top of the composer. */
  composerTop: number;
  /** Visible sidebar width excluded from placement and drag coordinates. */
  inset?: number;
  mobile: boolean;
  /** Expose the primary action's status even when only the handle is visible. */
  mark?: "available" | "busy" | "restart" | "refresh" | "pending" | "failed";
  /** Independent trigger, immediately before the Suite action. */
  update?: ReactNode;
  actions: readonly {
    id: string; icon: ReactNode; label: string; run: () => void; primary?: boolean;
  }[];
  labels: {
    group: string; open: string; move: string; more: string; empty: string;
    left: string; right: string;
  };
  /** Only mount extension contributions while the drawer is open. */
  extensions?: (dismiss: () => void) => ReactNode;
  storageKey?: string;
}

/** Panel placement comes from the page, never the conversation composer. */
type PanelDockProps = Omit<QuickDockProps, "composerTop" | "inset"> & {
  panelBounds: Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">;
  composerTop?: never;
  inset?: never;
};
type DockProps = (QuickDockProps & { panelBounds?: never }) | PanelDockProps;

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const home: Position = { side: "left" };

function savedPosition(key?: string): Position {
  if (!key) return home;
  try {
    const p = JSON.parse(localStorage.getItem(key) ?? "null");
    if ((p?.side === "left" || p?.side === "right") &&
        (p.heightRatio === undefined || (Number.isFinite(p.heightRatio) && p.heightRatio >= 0 && p.heightRatio <= 1))) {
      return { side: p.side, heightRatio: p.heightRatio };
    }
  } catch { /* Corrupt or unavailable browser storage leaves the device at its default. */ }
  return home;
}

/** A collapsed phone handle and the desktop toolbar share the same ordered actions. */
export function QuickDock({ composerTop, panelBounds, mobile, inset=0, mark, update, actions, labels, extensions, storageKey }: DockProps) {
  const layer = useRef<HTMLDivElement>(null);
  const pivot = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const moreId = useId();
  const [position, setPosition] = useState(() => savedPosition(storageKey));
  const [moving, setMoving] = useState<Point | null>(null);
  const [opened, setOpened] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const timeout = useRef<number>();
  const visible = !mobile || opened;
  const extra = Boolean(extensions && expanded && visible && !moving);
  const point = moving ?? position;
  // The conversation keeps the jump-to-end clearance. On a panel the grip
  // lines up with the first action, with room below for Suite and More.
  const count = actions.length + 1 + (update ? 1 : 0);
  const minY = panelBounds ? 58 + 23 : 58 + 28 + (count - 2) * 46;
  const maxY = panelBounds ? panelBounds.height - 220 : composerTop - 144;
  const limitY = (y: number) => clamp(y, minY, maxY);
  const commit = (next: Position) => {
    setPosition(next);
    if (storageKey) {
      try { localStorage.setItem(storageKey, JSON.stringify(next)); }
      catch { /* Private browsing may permit changes only for this mount. */ }
    }
  };

  const fold = useCallback(() => {
    if (menu.current?.contains(document.activeElement)) {
      layer.current?.querySelector<HTMLButtonElement>('[data-action="more"]')?.focus({ preventScroll: true });
    }
    setExpanded(false);
  }, []);
  const dismiss = useCallback(() => { setExpanded(false); setOpened(false); }, []);
  const resetIdle = useCallback(() => {
    window.clearTimeout(timeout.current);
    timeout.current = window.setTimeout(fold, 5000);
  }, [fold]);
  useEffect(() => {
    if (extra) resetIdle();
    else setExpanded(false);
    return () => window.clearTimeout(timeout.current);
  }, [extra, resetIdle]);

  const finish = (save: boolean) => {
    const g = drag.current;
    if (!g) return;
    drag.current = null;
    window.clearTimeout(g.timer);
    if (save && g.point) commit({ side: g.point.side, heightRatio: g.point.y / g.frame.height });
    setMoving(null);
  };
  const start = (e: PointerEvent) => {
    if (!mobile || !e.isPrimary || e.button !== 0 || drag.current || menu.current?.contains(e.target as Node) ||
        (e.target as Element).closest('[role="dialog"]')) return;
    const frame = layer.current!.getBoundingClientRect(), a = pivot.current!.getBoundingClientRect();
    const g: Drag = {
      id: e.pointerId, x: e.clientX, y: e.clientY, originX: a.left - frame.left, originY: a.top - frame.top,
      frame, held: false, timer: 0,
    };
    suppressClick.current = false;
    drag.current = g;
    (e.target as Element).setPointerCapture(e.pointerId);
    g.timer = window.setTimeout(() => {
      g.held = suppressClick.current = true;
      fold();
      setMoving({ x: g.originX, y: g.originY, side: position.side });
    }, 350);
  };
  const move = (e: PointerEvent) => {
    const g = drag.current;
    if (!g || g.id !== e.pointerId) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y, distance = Math.hypot(dx, dy);
    if (!g.held) {
      if (e.pointerType === "touch") {
        if (distance > 8) { suppressClick.current = true; finish(false); }
        return;
      }
      if (distance < 4) return;
      window.clearTimeout(g.timer);
      g.held = suppressClick.current = true;
      fold();
    }
    if (!g.point && distance < 3) return;
    const half = g.frame.left + g.frame.width / 2;
    const inset = visible ? (panelBounds ? 23 : 38) : 11;
    g.point = {
      x: clamp(g.originX + dx, inset, g.frame.width - inset), y: limitY(g.originY + dy),
      side: e.clientX === half ? position.side : e.clientX < half ? "left" : "right",
    };
    setMoving(g.point);
  };

  useLayoutEffect(() => {
    const node = layer.current!;
    const cancel = () => finish(false);
    const outside = (event: Event) => {
      if (!(event.target instanceof Node && node.contains(event.target)) && !drag.current) dismiss();
    };
    const down = (e: globalThis.PointerEvent) => {
      if (drag.current && drag.current.id !== e.pointerId) { suppressClick.current = true; cancel(); }
      else outside(e);
    };
    const hold = (e: TouchEvent) => { if (drag.current?.held && e.cancelable) e.preventDefault(); };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || node.querySelector('[role="dialog"]')) return;
      if (drag.current) cancel();
      else if (menu.current) fold();
      else if (mobile && node.querySelector('[data-action="more"]')) {
        dismiss();
        requestAnimationFrame(() => node.querySelector<HTMLButtonElement>('[data-action="open"]')?.focus({ preventScroll: true }));
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    node.addEventListener("touchmove", hold, { passive: false });
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("focusin", outside, true);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("wheel", outside, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      cancel();
      node.removeEventListener("touchmove", hold);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("focusin", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("wheel", outside, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, [mobile, dismiss, fold]);

  const mini = !panelBounds && !mobile && actions.length === 1;
  const dimensions = {
    "--qd-inset": (panelBounds?.left ?? inset) + "px",
    top: panelBounds?.top, width: panelBounds?.width, height: panelBounds?.height,
    "--qd-room": panelBounds ? undefined : `calc(100cqh - ${composerTop + 18}px - var(--qd-size) * ${count} - 12px)`,
    "--qd-x": moving ? moving.x + "px" : undefined,
    "--qd-y": moving ? moving.y + "px" : `clamp(${minY}px, ${(position.heightRatio ?? 1) * 100}%, ${maxY}px)`,
    "--qd-size": mobile ? "44px" : panelBounds ? "36px" : `clamp(24px, (100cqh - ${composerTop + 22}px) / ${count}, 36px)`,
  } as CSSProperties;
  const more = <IconButton key="more" size="rail" data-action="more"
    aria-label={extensions ? labels.more : labels.empty} title={extensions ? labels.more : labels.empty}
    aria-expanded={extra} aria-controls={extra ? moreId : undefined} disabled={!extensions}
    onClick={() => setExpanded(!extra)}>
    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden>
      <circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/>
    </svg>
  </IconButton>;
  const buttons: ReactNode[] = actions.map(a => <IconButton key={a.id} size="rail" data-action={a.id} title={a.label}
    aria-label={a.label} data-primary={a.primary} onClick={() => { dismiss(); a.run(); }}>{a.icon}</IconButton>);
  buttons.splice(panelBounds ? buttons.length : Math.max(0, buttons.length - 2), 0, more);
  if (update) {
    const index = panelBounds ? 1 : Math.max(1, actions.length - 1);
    buttons.splice(index, 0, <div key="update" className="omni-ui-dockUpdate" onClick={fold}>{update}</div>);
  }
  return <div ref={layer} className="omni-ui-tokens omni-ui-quickDock" data-mobile={mobile}
    data-side={point.side} data-panel={!!panelBounds} data-mini={mini} data-dragging={!!moving} data-testid="suite-quick-dock" style={dimensions}
    onPointerDownCapture={() => { suppressClick.current = false; if (extra) resetIdle(); }}
    onPointerDown={start} onPointerMove={move}
    onPointerUp={e => { if (drag.current?.id === e.pointerId) { move(e); finish(true); } }}
    onPointerCancel={() => finish(false)}
    onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) finish(false); }}
    onContextMenu={e => { if (mobile) e.preventDefault(); }} onDragStart={e => e.preventDefault()}
    onClickCapture={e => { if (suppressClick.current && e.detail !== 0) { e.preventDefault(); e.stopPropagation(); } }}
    onKeyDown={e => {
      if (extra) resetIdle();
      if (!mobile || extra || (e.target as Element).closest('[role="dialog"]') || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
      e.preventDefault();
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") commit({ ...position, side: e.key === "ArrowLeft" ? "left" : "right" });
      else {
        const frame = layer.current!.getBoundingClientRect();
        const y = pivot.current!.getBoundingClientRect().top - frame.top + (e.key === "ArrowUp" ? -22 : 22);
        commit({ side: position.side, heightRatio: limitY(y) / frame.height });
      }
    }}>
    {moving && <span className="omni-ui-quickDockTarget" role="status" aria-label={point.side === "left" ? labels.left : labels.right}/>}
    <div ref={pivot} className="omni-ui-quickDockPivot">
      {visible ? <div role="group" aria-label={labels.group} className="omni-ui-quickDockBar">
        {buttons}
        {extra && <div id={moreId} ref={menu} className="omni-ui-quickDockExtra" role="group" aria-label={labels.more}
          onFocus={resetIdle} onPointerMove={resetIdle} onScroll={resetIdle}
          onClick={e => { if ((e.target as Element).closest("button,a")) dismiss(); }}>
          {extensions!(dismiss)}
        </div>}
      </div> : <IconButton size="rail" data-action="open" aria-label={labels.open} aria-description={labels.move}
          title={mark ? labels.open : labels.move} data-update={mark} aria-expanded={false} onClick={e => {
            setOpened(true);
            if (!e.detail) requestAnimationFrame(() => layer.current?.querySelector<HTMLButtonElement>("[data-primary]")?.focus({ preventScroll: true }));
          }}><span /></IconButton>}
    </div>
  </div>;
}
