import type { DesignComment, DesignEdit } from '../schema.js';

interface OriginalElementSnapshot {
  hadParent: HTMLElement | null;
  origIndex: number;
  styleCaptured: Record<string, string>;
  displayCaptured?: string;
  textCaptured?: string;
}

interface ConfigMessage {
  type: 'od:config';
  variantId?: string;
  theme?: string;
  mode?: 'preview' | 'inspect';
  pinMode?: boolean;
  controls?: Record<string, string | boolean>;
  edits?: DesignEdit[];
  comments?: DesignComment[];
  selectedSelector?: string | null;
}

(() => {
  const variantId: string = String((window as unknown as { __OMNIDESIGN_VARIANT_ID__?: string }).__OMNIDESIGN_VARIANT_ID__ || 'default');
  let currentMode: 'preview' | 'inspect' = 'preview';
  let currentPinMode = false;
  let currentSelectedSelector: string | null = null;
  let currentTheme = 'light';
  let currentControls: Record<string, string | boolean> = {};
  let lastEditsJson = '';
  let latestAnchorDriftY: number | null = null;
  let pendingAnchorBeforeY: number | null = null;
  let editingTarget: HTMLElement | null = null;
  let rafMetricsPending = false;

  const snapshots = new WeakMap<HTMLElement, OriginalElementSnapshot>();
  const parentOrigOrders = new WeakMap<HTMLElement, HTMLElement[]>();
  const touchedElements = new Set<HTMLElement>();

  const rootEl = (): HTMLElement =>
    (document.getElementById('__od-root') as HTMLElement | null) || document.body;

  (window as unknown as { __omnidesignCopy?: (text: string) => void }).__omnidesignCopy = (text: string) => {
    window.parent.postMessage({ type: 'od:copy', variantId, text: String(text ?? '') }, '*');
  };

  // Build non-selectable overlay UI inside the iframe.
  const overlayStyle = document.createElement('style');
  overlayStyle.setAttribute('data-od-internal', '1');
  overlayStyle.textContent = `
    html, body { overflow: hidden !important; }
    #__od-overlay-root { position: fixed; inset: 0; pointer-events: none; z-index: 2147483640; }
    #__od-hover-box, #__od-select-box {
      position: fixed; pointer-events: none; box-sizing: border-box; display: none;
    }
    #__od-hover-box { border: 1.5px dashed #3b82f6; background: rgba(59,130,246,0.06); border-radius: 4px; }
    #__od-select-box { border: 2px solid #2563eb; background: rgba(37,99,235,0.08); border-radius: 4px; }
    #__od-hover-pill {
      position: fixed; pointer-events: none; display: none;
      background: #1e293b; color: #f8fafc; font: 600 11px/1.2 ui-monospace, monospace;
      padding: 3px 6px; border-radius: 4px; box-shadow: 0 2px 6px rgba(0,0,0,0.22);
      white-space: nowrap; max-width: 260px; overflow: hidden; text-overflow: ellipsis;
    }
    #__od-pins-layer {
      position: absolute; inset: 0; pointer-events: none; overflow: hidden; z-index: 2147483641;
    }
    :root[data-od-mode="inspect"] #__od-root,
    :root[data-od-mode="inspect"] #__od-root * {
      cursor: crosshair !important;
    }
    .od-pin-badge {
      position: absolute; transform: translate(-50%, -50%);
      width: 22px; height: 22px; border-radius: 999px;
      background: #ef4444; color: #fff; border: 2px solid #fff;
      font: 700 11px/1 system-ui, sans-serif;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 2px 8px rgba(0,0,0,0.28); cursor: pointer; pointer-events: auto;
    }
    .od-pin-badge[data-resolved="true"] {
      background: #10b981; opacity: 0.72;
    }
    [data-od-editing="true"] {
      outline: 2px solid #2563eb !important;
      background: rgba(37,99,235,0.06) !important;
      min-width: 12px;
    }
  `;
  (document.head || document.documentElement).appendChild(overlayStyle);

  const overlayRoot = document.createElement('div');
  overlayRoot.id = '__od-overlay-root';
  overlayRoot.setAttribute('data-od-internal', '1');

  const hoverBox = document.createElement('div');
  hoverBox.id = '__od-hover-box';
  hoverBox.setAttribute('data-od-internal', '1');

  const hoverPill = document.createElement('div');
  hoverPill.id = '__od-hover-pill';
  hoverPill.setAttribute('data-od-internal', '1');

  const selectBox = document.createElement('div');
  selectBox.id = '__od-select-box';
  selectBox.setAttribute('data-od-internal', '1');

  const pinsLayer = document.createElement('div');
  pinsLayer.id = '__od-pins-layer';
  pinsLayer.setAttribute('data-od-internal', '1');

  overlayRoot.append(hoverBox, selectBox, hoverPill);

  const ensureOverlayMounted = () => {
    if (!document.body) return;
    if (!overlayRoot.parentNode) document.body.appendChild(overlayRoot);
    if (!pinsLayer.parentNode) document.body.appendChild(pinsLayer);
  };

  function isInternalNode(node: EventTarget | null): boolean {
    if (!(node instanceof Element)) return true;
    return Boolean(node.closest('[data-od-internal="1"]'));
  }

  function cssEscape(value: string): string {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(value);
    }
    return value.replace(/([^\w-])/g, '\\$1');
  }

  let nextUidSeq = 0;

  function assignDeterministicUids(): void {
    const scope = rootEl();
    const walk = (parent: Element) => {
      for (const child of Array.from(parent.children)) {
        if (!(child instanceof HTMLElement) || child.hasAttribute('data-od-internal')) continue;
        if (!child.hasAttribute('data-od-uid')) {
          child.setAttribute('data-od-uid', `od-${++nextUidSeq}`);
        }
        walk(child);
      }
    };
    walk(scope);
  }

  function canonicalSelector(el: HTMLElement): string {
    const slot = el.getAttribute('data-slot');
    if (slot) return `[data-slot="${cssEscape(slot)}"]`;
    if (el.id) return `#${cssEscape(el.id)}`;
    const uid = el.getAttribute('data-od-uid');
    if (uid) return `[data-od-uid="${cssEscape(uid)}"]`;

    const parts: string[] = [];
    let cur: HTMLElement | null = el;
    const stopAt = rootEl();
    while (cur && cur !== stopAt && cur !== document.body && cur !== document.documentElement) {
      const curSlot = cur.getAttribute('data-slot');
      if (curSlot) {
        parts.unshift(`[data-slot="${cssEscape(curSlot)}"]`);
        break;
      }
      if (cur.id) {
        parts.unshift(`#${cssEscape(cur.id)}`);
        break;
      }
      const tag = cur.tagName.toLowerCase();
      const parent: HTMLElement | null = cur.parentElement;
      if (!parent) {
        parts.unshift(tag);
        break;
      }
      const sameTagSiblings = Array.from(parent.children).filter(
        (c) => !c.hasAttribute('data-od-internal') && c.tagName.toLowerCase() === tag,
      );
      const index = sameTagSiblings.indexOf(cur) + 1;
      parts.unshift(sameTagSiblings.length > 1 ? `${tag}:nth-of-type(${index})` : tag);
      cur = parent;
    }
    return parts.join(' > ') || el.tagName.toLowerCase();
  }

  function ensureSnapshot(el: HTMLElement): OriginalElementSnapshot {
    let snap = snapshots.get(el);
    if (!snap) {
      const parent = el.parentElement;
      if (parent && !parentOrigOrders.has(parent)) {
        parentOrigOrders.set(
          parent,
          Array.from(parent.children).filter(
            (child): child is HTMLElement =>
              child instanceof HTMLElement && !child.hasAttribute('data-od-internal'),
          ),
        );
      }
      const origChildren = parent ? parentOrigOrders.get(parent) ?? [] : [];
      snap = {
        hadParent: parent,
        origIndex: origChildren.indexOf(el),
        styleCaptured: {},
      };
      snapshots.set(el, snap);
    }
    touchedElements.add(el);
    return snap;
  }

  function resetAllToSnapshot(): void {
    // Restore original styles, visibility, and original inline text.
    for (const el of touchedElements) {
      const snap = snapshots.get(el);
      if (!snap) continue;
      if (snap.textCaptured !== undefined && el.isConnected) {
        el.textContent = snap.textCaptured;
      }
      for (const [prop, origVal] of Object.entries(snap.styleCaptured)) {
        (el.style as unknown as Record<string, string>)[prop] = origVal;
      }
      if (snap.displayCaptured !== undefined) {
        el.style.display = snap.displayCaptured;
      }
    }

    // Restore structural parent & sibling ordering.
    const touchedParents = new Set<HTMLElement>();
    for (const el of touchedElements) {
      const snap = snapshots.get(el);
      if (snap?.hadParent) touchedParents.add(snap.hadParent);
      if (el.parentElement) touchedParents.add(el.parentElement);
    }
    for (const parent of touchedParents) {
      const origOrder = parentOrigOrders.get(parent);
      if (!origOrder) continue;
      for (const child of origOrder) {
        parent.appendChild(child);
      }
    }
  }

  function queryTarget(edit: DesignEdit): HTMLElement | null {
    const scope = rootEl();
    if (edit.slot) {
      const bySlot = scope.querySelector(`[data-slot="${cssEscape(edit.slot)}"]`);
      if (bySlot instanceof HTMLElement && !bySlot.hasAttribute('data-od-internal')) return bySlot;
    }
    try {
      const bySel = scope.querySelector(edit.selector);
      if (bySel instanceof HTMLElement && !bySel.hasAttribute('data-od-internal')) return bySel;
    } catch {
      return null;
    }
    return null;
  }

  function applyEdits(edits: DesignEdit[]): void {
    const serialized = JSON.stringify(edits);
    if (serialized === lastEditsJson) return;
    lastEditsJson = serialized;

    resetAllToSnapshot();

    for (const edit of edits) {
      const el = queryTarget(edit);
      if (!el) continue;
      const snap = ensureSnapshot(el);

      if (edit.kind === 'style' && edit.prop) {
        if (!Object.hasOwn(snap.styleCaptured, edit.prop)) {
          snap.styleCaptured[edit.prop] = (el.style as unknown as Record<string, string>)[edit.prop] ?? '';
        }
        (el.style as unknown as Record<string, string>)[edit.prop] = edit.to;
      } else if (edit.kind === 'visibility') {
        if (snap.displayCaptured === undefined) {
          snap.displayCaptured = el.style.display ?? '';
        }
        el.style.display = edit.to === 'hidden' ? 'none' : snap.displayCaptured;
      } else if (edit.kind === 'moveZone') {
        const zoneEl = rootEl().querySelector(`[data-zone="${cssEscape(edit.to)}"]`);
        if (zoneEl instanceof HTMLElement) {
          if (!parentOrigOrders.has(zoneEl)) {
            parentOrigOrders.set(
              zoneEl,
              Array.from(zoneEl.children).filter(
                (c): c is HTMLElement => c instanceof HTMLElement && !c.hasAttribute('data-od-internal'),
              ),
            );
          }
          zoneEl.appendChild(el);
        }
      } else if (edit.kind === 'reorder') {
        const parent = el.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter(
            (c): c is HTMLElement => c instanceof HTMLElement && !c.hasAttribute('data-od-internal') && c !== el,
          );
          const idx = Math.max(0, Math.min(siblings.length, Number.parseInt(edit.to, 10) || 0));
          const refNode = siblings[idx] ?? null;
          parent.insertBefore(el, refNode);
        }
      } else if (edit.kind === 'text') {
        if (snap.textCaptured === undefined) {
          snap.textCaptured = edit.from;
        }
        el.textContent = edit.to;
      }
    }

    if (currentMode === 'inspect' && currentSelectedSelector) {
      try {
        const selectedEl = rootEl().querySelector(currentSelectedSelector);
        if (selectedEl instanceof HTMLElement && !selectedEl.hasAttribute('data-od-internal') && window.getComputedStyle(selectedEl).display !== 'none') {
          window.parent.postMessage(
            { type: 'od:reselect', variantId, target: describeTarget(selectedEl) },
            '*',
          );
        }
      } catch {
        // Ignore invalid selector.
      }
    }

    updateSelectBox();
    scheduleMetrics();
  }

  function collectZones(): Array<{ id: string; label: string }> {
    const out: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    rootEl()
      .querySelectorAll('[data-zone]')
      .forEach((node) => {
        const id = node.getAttribute('data-zone');
        if (!id || seen.has(id)) return;
        seen.add(id);
        const label = node.getAttribute('data-zone-label') || id;
        out.push({ id, label });
      });
    return out;
  }

  function parsePxValue(raw: string): number {
    const n = Number.parseFloat(raw);
    return Number.isFinite(n) ? Math.round(n) : 0;
  }

  function describeTarget(el: HTMLElement) {
    const style = window.getComputedStyle(el);
    const parent = el.parentElement;
    const siblings = parent
      ? Array.from(parent.children).filter(
          (c): c is HTMLElement => c instanceof HTMLElement && !c.hasAttribute('data-od-internal'),
        )
      : [el];
    const siblingIndex = siblings.indexOf(el);
    const zoneAncestor = el.closest('[data-zone]');
    return {
      slot: el.getAttribute('data-slot') || undefined,
      selector: canonicalSelector(el),
      tagName: el.tagName.toLowerCase(),
      computed: {
        padding: parsePxValue(style.paddingTop),
        gap: parsePxValue(style.gap === 'normal' ? '0' : style.gap),
        borderRadius: parsePxValue(style.borderRadius),
        fontSize: parsePxValue(style.fontSize),
      },
      hidden: style.display === 'none',
      siblingIndex,
      siblingCount: siblings.length,
      currentZone: zoneAncestor?.getAttribute('data-zone') || undefined,
      availableZones: collectZones(),
      text: el.children.length === 0 ? (el.textContent ?? '') : undefined,
      editableText: el.children.length === 0,
    };
  }

  function updateSelectBox(): void {
    if (currentMode !== 'inspect' || !currentSelectedSelector) {
      selectBox.style.display = 'none';
      return;
    }
    let el: Element | null = null;
    try {
      el = rootEl().querySelector(currentSelectedSelector);
    } catch {
      el = null;
    }
    if (!(el instanceof HTMLElement) || el.style.display === 'none') {
      selectBox.style.display = 'none';
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) {
      selectBox.style.display = 'none';
      return;
    }
    selectBox.style.display = 'block';
    selectBox.style.left = `${r.left}px`;
    selectBox.style.top = `${r.top}px`;
    selectBox.style.width = `${r.width}px`;
    selectBox.style.height = `${r.height}px`;
  }

  function renderPins(comments: DesignComment[]): void {
    ensureOverlayMounted();
    pinsLayer.innerHTML = '';

    comments.forEach((c, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'od-pin-badge';
      btn.setAttribute('data-od-internal', '1');
      btn.setAttribute('data-resolved', String(Boolean(c.resolved)));
      btn.style.left = `${c.x}%`;
      btn.style.top = `${c.y}%`;
      btn.textContent = c.resolved ? '✓' : String(idx + 1);
      btn.title = c.text;
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        window.parent.postMessage({ type: 'od:pin-click', variantId, commentId: c.id }, '*');
      });
      pinsLayer.appendChild(btn);
    });
  }

  function postMetrics(): void {
    rafMetricsPending = false;
    ensureOverlayMounted();
    const widthPx = Math.round(window.innerWidth);
    if (widthPx <= 0) {
      return;
    }
    const root = rootEl();
    const rect = root.getBoundingClientRect();
    const contentHeight = Math.max(Math.ceil(rect.top + Math.max(rect.height, root.scrollHeight)), 48);

    let textWidthPx: number | null = null;
    for (const node of Array.from(root.querySelectorAll<HTMLElement>('[data-measure-width], [data-cmd-box]'))) {
      const w = Math.round(node.getBoundingClientRect().width);
      if (w > 0) {
        textWidthPx = w;
        break;
      }
    }

    const rootOverflow = Math.ceil(root.scrollWidth - root.clientWidth);
    const bodyOverflow = Math.ceil(document.body.scrollWidth - document.body.clientWidth);
    const horizontalOverflowPx = Math.max(0, rootOverflow, bodyOverflow);

    updateSelectBox();

    window.parent.postMessage(
      {
        type: 'od:metrics',
        variantId,
        contentHeight,
        frameHeight: window.innerHeight,
        metrics: {
          variantId,
          widthPx,
          heightPx: contentHeight,
          textWidthPx,
          anchorDriftY: latestAnchorDriftY,
          horizontalOverflowPx,
        },
      },
      '*',
    );
  }

  function scheduleMetrics(): void {
    if (rafMetricsPending) return;
    rafMetricsPending = true;
    requestAnimationFrame(postMetrics);
  }

  // Track anchor Y drift across interactive clicks inside variants.
  document.addEventListener(
    'pointerdown',
    () => {
      const anchor = rootEl().querySelector('[data-anchor]') as HTMLElement | null;
      pendingAnchorBeforeY = anchor ? anchor.getBoundingClientRect().top : null;
    },
    true,
  );

  document.addEventListener(
    'click',
    (ev) => {
      if (currentMode === 'preview') {
        const beforeY = pendingAnchorBeforeY;
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (beforeY !== null) {
              const anchor = rootEl().querySelector('[data-anchor]') as HTMLElement | null;
              if (anchor) {
                latestAnchorDriftY = Math.round(anchor.getBoundingClientRect().top - beforeY);
              }
            }
            scheduleMetrics();
          });
        });
        return;
      }

      if (editingTarget) return;
      if (isInternalNode(ev.target)) return;
      const target = ev.target as HTMLElement;
      if (target === document.body || target === document.documentElement) return;

      ev.preventDefault();
      ev.stopPropagation();

      if (currentPinMode || ev.altKey) {
        const root = rootEl();
        const docW = Math.max(root.scrollWidth, document.body.scrollWidth, window.innerWidth, 1);
        const docH = Math.max(root.scrollHeight, document.body.scrollHeight, 1);
        const x = Math.max(0, Math.min(100, (ev.pageX / docW) * 100));
        const y = Math.max(0, Math.min(100, (ev.pageY / docH) * 100));
        window.parent.postMessage(
          {
            type: 'od:pin-request',
            variantId,
            slot: target.getAttribute('data-slot') || undefined,
            selector: canonicalSelector(target),
            x: Number(x.toFixed(2)),
            y: Number(y.toFixed(2)),
          },
          '*',
        );
        return;
      }

      const info = describeTarget(target);
      currentSelectedSelector = info.selector;
      updateSelectBox();
      window.parent.postMessage({ type: 'od:select', variantId, target: info }, '*');
    },
    true,
  );

  document.addEventListener(
    'mousemove',
    (ev) => {
      if (currentMode !== 'inspect' || editingTarget) {
        hoverBox.style.display = 'none';
        hoverPill.style.display = 'none';
        return;
      }
      if (isInternalNode(ev.target)) {
        hoverBox.style.display = 'none';
        hoverPill.style.display = 'none';
        return;
      }
      const target = ev.target as HTMLElement;
      if (target === document.body || target === document.documentElement || target === rootEl()) {
        hoverBox.style.display = 'none';
        hoverPill.style.display = 'none';
        return;
      }
      const r = target.getBoundingClientRect();
      hoverBox.style.display = 'block';
      hoverBox.style.left = `${r.left}px`;
      hoverBox.style.top = `${r.top}px`;
      hoverBox.style.width = `${r.width}px`;
      hoverBox.style.height = `${r.height}px`;

      const slot = target.getAttribute('data-slot');
      hoverPill.textContent = slot ? `slot: ${slot}` : canonicalSelector(target);
      hoverPill.style.display = 'block';
      const pillTop = Math.max(4, r.top - 22);
      const pillLeft = Math.max(4, Math.min(window.innerWidth - 180, r.left));
      hoverPill.style.top = `${pillTop}px`;
      hoverPill.style.left = `${pillLeft}px`;
    },
    true,
  );

  document.addEventListener('mouseleave', () => {
    hoverBox.style.display = 'none';
    hoverPill.style.display = 'none';
  });

  function canScrollElement(el: Element, deltaX: number, deltaY: number): boolean {
    if (!(el instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(el);
    if (Math.abs(deltaY) >= Math.abs(deltaX) && Math.abs(deltaY) > 0) {
      const ovY = style.overflowY;
      if ((ovY === 'auto' || ovY === 'scroll' || ovY === 'overlay') && el.scrollHeight > el.clientHeight + 1) {
        if (deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
        if (deltaY < 0 && el.scrollTop > 0) return true;
      }
    }
    if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > 0) {
      const ovX = style.overflowX;
      if ((ovX === 'auto' || ovX === 'scroll' || ovX === 'overlay') && el.scrollWidth > el.clientWidth + 1) {
        if (deltaX > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
        if (deltaX < 0 && el.scrollLeft > 0) return true;
      }
    }
    return false;
  }

  window.addEventListener(
    'wheel',
    (ev) => {
      if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey) return;
      if (ev.deltaX === 0 && ev.deltaY === 0) return;
      const stopAt = rootEl();
      let cur: Element | null =
        ev.target instanceof Element
          ? ev.target
          : ev.target instanceof Node
            ? ev.target.parentElement
            : null;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (canScrollElement(cur, ev.deltaX, ev.deltaY)) return;
        if (cur === stopAt) break;
        cur = cur.parentElement;
      }
      ev.preventDefault();
      window.parent.postMessage(
        {
          type: 'od:wheel',
          variantId,
          deltaX: ev.deltaX,
          deltaY: ev.deltaY,
          deltaMode: ev.deltaMode,
        },
        '*',
      );
    },
    { passive: false },
  );

  document.addEventListener(
    'dblclick',
    (ev) => {
      if (currentMode !== 'inspect' || currentPinMode) return;
      if (isInternalNode(ev.target)) return;
      const target = ev.target as HTMLElement;
      if (target === document.body || target === document.documentElement || target.children.length > 0) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();

      const beforeText = target.textContent ?? '';
      const selector = canonicalSelector(target);
      const slot = target.getAttribute('data-slot') || undefined;
      editingTarget = target;
      target.setAttribute('data-od-editing', 'true');
      target.contentEditable = 'true';
      target.focus();

      const finish = (commit: boolean) => {
        if (!editingTarget) return;
        const el = editingTarget;
        editingTarget = null;
        el.removeAttribute('data-od-editing');
        el.contentEditable = 'false';
        el.removeEventListener('blur', onBlur);
        el.removeEventListener('keydown', onKeyDown);

        const afterText = el.textContent ?? '';
        if (commit && afterText !== beforeText) {
          const snap = ensureSnapshot(el);
          if (snap.textCaptured === undefined) {
            snap.textCaptured = beforeText;
          }
          window.parent.postMessage(
            {
              type: 'od:inline-text',
              variantId,
              slot,
              selector,
              from: beforeText,
              to: afterText,
            },
            '*',
          );
        } else if (!commit) {
          el.textContent = beforeText;
        }
      };

      const onBlur = () => finish(true);
      const onKeyDown = (ke: KeyboardEvent) => {
        if (ke.key === 'Enter' && !ke.shiftKey) {
          ke.preventDefault();
          finish(true);
        } else if (ke.key === 'Escape') {
          ke.preventDefault();
          finish(false);
        }
      };
      target.addEventListener('blur', onBlur);
      target.addEventListener('keydown', onKeyDown);
    },
    true,
  );

  const syncStateSnapshot = () => {
    (window as unknown as { __OMNIDESIGN_STATE__?: unknown }).__OMNIDESIGN_STATE__ = {
      variantId,
      theme: currentTheme,
      controls: { ...currentControls },
    };
  };

  const applyThemeAttributes = (theme: string) => {
    currentTheme = theme;
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme === 'dark' ? 'dark' : 'light';
    if (theme === 'dark') {
      document.documentElement.setAttribute('data-ds-dark-theme', '');
      document.body?.setAttribute('data-ds-dark-theme', '');
    } else {
      document.documentElement.removeAttribute('data-ds-dark-theme');
      document.body?.removeAttribute('data-ds-dark-theme');
    }
    syncStateSnapshot();
  };

  syncStateSnapshot();

  window.addEventListener('message', (ev) => {
    const data = ev.data as ConfigMessage | null;
    if (!data || typeof data !== 'object' || data.type !== 'od:config') return;

    if (typeof data.theme === 'string') {
      applyThemeAttributes(data.theme);
      window.dispatchEvent(new CustomEvent('omnidesign:theme', { detail: { theme: data.theme } }));
    }
    if (data.mode === 'preview' || data.mode === 'inspect') {
      currentMode = data.mode;
      document.documentElement.dataset.odMode = currentMode;
      if (currentMode === 'preview') {
        hoverBox.style.display = 'none';
        hoverPill.style.display = 'none';
      }
    }
    currentPinMode = data.pinMode === true;
    if (Object.hasOwn(data, 'selectedSelector')) {
      currentSelectedSelector = data.selectedSelector ?? null;
    }

    if (data.controls && typeof data.controls === 'object') {
      currentControls = { ...data.controls };
      for (const [key, val] of Object.entries(data.controls)) {
        document.documentElement.setAttribute(`data-od-${key}`, String(val));
      }
      syncStateSnapshot();
      window.dispatchEvent(new CustomEvent('omnidesign:control', { detail: data.controls }));
    }

    if (Array.isArray(data.edits)) {
      applyEdits(data.edits);
    }
    if (Array.isArray(data.comments)) {
      renderPins(data.comments);
    }
    updateSelectBox();
    scheduleMetrics();
  });

  const boot = () => {
    assignDeterministicUids();
    ensureOverlayMounted();
    if (currentTheme) {
      applyThemeAttributes(currentTheme);
    }
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => scheduleMetrics());
      ro.observe(rootEl());
    }
    if (typeof MutationObserver === 'function') {
      const mo = new MutationObserver((records) => {
        let addedNodes = false;
        let meaningful = false;
        for (const r of records) {
          if (r.target instanceof Element && r.target.closest('[data-od-internal="1"]')) continue;
          meaningful = true;
          if (r.type === 'childList' && r.addedNodes.length > 0) addedNodes = true;
        }
        if (addedNodes) assignDeterministicUids();
        if (meaningful) scheduleMetrics();
      });
      mo.observe(rootEl(), { childList: true, subtree: true, attributes: true });
    }
    window.addEventListener('resize', scheduleMetrics);
    // Off-screen sandbox frames may not receive an animation frame until scrolled into view.
    postMetrics();
    window.parent.postMessage({ type: 'od:ready', variantId }, '*');
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
