import * as React from 'react';

// Read only layout boxes. The host owns the other flex items, their identity and their actions.
const px = value => Number.parseFloat(value) || 0;
const rectWidth = node => node.getBoundingClientRect().width;
function layoutParent(node) {
  let parent = node?.parentElement;
  while (parent && window.getComputedStyle(parent).display === 'contents') parent = parent.parentElement;
  return parent;
}

function items(row) {
  return Array.from(row.children).flatMap(child => {
    const css = window.getComputedStyle(child);
    if (css.display === 'contents') return items(child);
    if (css.display === 'none' || css.position === 'absolute' || css.position === 'fixed') return [];
    return [{ child, css, width: rectWidth(child) + px(css.marginLeft) + px(css.marginRight) }];
  });
}

// Derive the spare width before our contribution. Including our current width or
// retaining its gap while hidden would make the control oscillate at a breakpoint.
export function headerBudget(row, rail, seat) {
  const css = window.getComputedStyle(row);
  const slot = window.getComputedStyle(rail);
  const width = row.clientWidth - px(css.paddingLeft) - px(css.paddingRight);
  if (!(width > 0)) return null;
  const neighbours = items(row).filter(item => item.child !== rail);
  const fixed = neighbours.reduce((sum, item) => sum + (px(item.css.flexGrow) ? 0 : item.width), 0);
  const gap = seat.hidden ? px(slot.columnGap) : 0;
  const others = rectWidth(rail) - rectWidth(seat) + gap + px(slot.marginLeft) + px(slot.marginRight);
  const room = width - fixed - px(css.columnGap) * neighbours.length - others;
  // Preserve readable title space even when the native title can shrink to zero.
  return Math.floor(room - 84);
}

const smallScreen = '(max-width: 520px), (pointer: coarse) and (max-width: 820px)';

export function useHeaderFit(sessionId, liveStore, active) {
  const seat = React.useRef(null);
  const [room, setRoom] = React.useState(null);
  React.useLayoutEffect(() => {
    const own = seat.current;
    const rail = layoutParent(own);
    const row = layoutParent(rail);
    if (!active || !row || typeof ResizeObserver === 'undefined') return;
    const media = window.matchMedia?.(smallScreen);
    const measure = () => {
      const available = headerBudget(row, rail, own);
      if (available === null) return;
      const next = media?.matches ? Math.min(available, 190) : available;
      setRoom(next);
      liveStore.setNarrowHeader(sessionId, next < 198);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(rail);
    for (const { child } of items(row)) if (child !== rail) observer.observe(child);
    media?.addEventListener('change', measure);
    measure();
    return () => {
      observer.disconnect();
      media?.removeEventListener('change', measure);
      liveStore.setNarrowHeader(sessionId, false);
    };
  }, [sessionId, liveStore, active]);
  return { seat, room, narrow: room !== null && room < 198 };
}

// The centered statistics strip may size itself to its contents. Keep observing
// its column and siblings when our entry is absent, including dynamically added plugins.
export function useComposerFit(sessionId, liveStore, title) {
  const anchor = React.useRef(null);
  const [width, setWidth] = React.useState(null);
  const [clipped, setClipped] = React.useState(null);
  const constrained = clipped?.width === width && clipped.title === title;
  const wide = (width === null || width >= 540) && !constrained;
  const hidden = (width !== null && width < 330) || (constrained && clipped.hide);
  React.useLayoutEffect(() => {
    const row = layoutParent(anchor.current);
    if (!row || typeof ResizeObserver === 'undefined') return;
    const parent = layoutParent(row);
    const layout = parent && window.getComputedStyle(parent);
    const space = layout?.flexDirection === 'column' && layout.alignItems === 'center' ? parent : row;
    let available = 0;
    const measure = entries => {
      const entry = entries.find(item => !item.target || item.target === space);
      const size = entry?.contentRect.width;
      if (size > 0) available = size;
      if (!available) return;
      const gap = px(window.getComputedStyle(row).columnGap);
      const peers = items(row).filter(item => item.child !== anchor.current);
      // Retain space for native statistics; above that reserve, charge the
      // additional intrinsic width of neighbouring controls against our budget.
      const occupied = peers.reduce((n, item) => n + Math.max(item.width, item.child.scrollWidth || 0) + gap, 0);
      setWidth(Math.floor(available - Math.max(0, occupied - 242)));
    };
    const observer = new ResizeObserver(measure);
    const observe = () => {
      observer.disconnect();
      observer.observe(space);
      if (space !== row) observer.observe(row);
      for (const { child } of items(row)) if (child !== anchor.current) observer.observe(child);
    };
    observe();
    const changes = new MutationObserver(records => {
      if (records.some(record => !anchor.current?.contains(record.target))) observe();
    });
    changes.observe(row, { childList:true, subtree:true });
    return () => {
      observer.disconnect();
      changes.disconnect();
    };
  }, [sessionId]);
  React.useLayoutEffect(() => {
    liveStore.setCompactQuota(sessionId, Boolean(hidden));
  }, [sessionId, liveStore, hidden]);
  React.useLayoutEffect(() => () => liveStore.setCompactQuota(sessionId, false), [sessionId, liveStore]);
  React.useLayoutEffect(() => {
    const pill = anchor.current?.firstElementChild;
    if (!pill || typeof ResizeObserver === 'undefined') return;
    const check = () => {
      if ([pill, ...pill.children].some(el => el.scrollWidth > el.clientWidth + 1)) {
        setClipped({ width, title, hide: !wide });
      }
    };
    const observer = new ResizeObserver(check);
    observer.observe(pill);
    check();
    return () => observer.disconnect();
  }, [hidden, wide, width, title]);
  return { anchor, wide, hidden };
}
