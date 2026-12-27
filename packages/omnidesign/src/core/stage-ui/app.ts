import { MAX_FRAME_HEIGHT } from '../schema.js';
import type {
  DesignComment,
  DesignContextSnapshot,
  DesignEdit,
  DesignPatch,
  DesignSession,
  DesignSessionSummary,
  DesignStyleProp,
  DesignVariant,
  LayoutMode,
  ThemeMode,
  VariantMetrics,
  ViewportWidthPreset,
} from '../schema.js';
import { createHostBridge, type HostCapabilities } from './bridge.js';
import { buildStandaloneHtmlFromCurrentDocument } from './export-html.js';

declare const __OMNIDESIGN_VERSION__: string | undefined;

const STAGE_VERSION =
  typeof __OMNIDESIGN_VERSION__ === 'string' && __OMNIDESIGN_VERSION__.trim()
    ? __OMNIDESIGN_VERSION__.trim()
    : '0.2.1';

interface FrameHeightState {
  lastWidthPx: number;
  lastAppliedPx: number;
  clamped: 'limit' | 'feedback' | null;
  blockedHeight: number;
  grows: number;
  probe: { overflow: number; step: 'partial' | 'full' } | null;
}

interface VariantAlert {
  kind: 'error' | 'warn';
  message: string;
}

interface InspectorTarget {
  slot?: string;
  selector: string;
  tagName: string;
  computed: {
    padding: number;
    gap: number;
    borderRadius: number;
    fontSize: number;
  };
  hidden: boolean;
  siblingIndex: number;
  siblingCount: number;
  currentZone?: string;
  availableZones: Array<{ id: string; label: string }>;
  text?: string;
  editableText?: boolean;
}

interface PendingPinRequest {
  variantId: string;
  slot?: string;
  selector: string;
  x: number;
  y: number;
}

declare global {
  interface Window {
    __OMNIDESIGN_IFRAME_RUNTIME__?: string;
    __OMNIDESIGN_LAST_EXPORT__?: string;
  }
}

const DEMO_SESSION: DesignSession = {
  id: 'od-demo',
  title: '示例对比：紧凑卡片 vs 呼吸感卡片',
  description: '用于验证多方案对比、px 标尺与受控 DOM 精修标注闭环。',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  revision: 1,
  baselineVariantId: 'compact',
  defaultLayout: 'stream',
  defaultWidth: '580',
  defaultTheme: 'host',
  controls: [
    {
      id: 'density',
      label: '状态',
      type: 'segmented',
      options: [
        { value: 'normal', label: '常规' },
        { value: 'long', label: '超长文本' },
      ],
      defaultValue: 'normal',
    },
  ],
  variants: [
    {
      id: 'compact',
      label: '方案 A（紧凑基准）',
      badge: '基准',
      css: `
        body { margin: 0; font-family: system-ui, sans-serif; color: var(--fg, #171a1f); }
        :root[data-theme="dark"] { --fg: #eceff4; --card: #1f2430; --muted: #9aa3b2; --bd: rgba(255,255,255,0.14); }
        :root[data-theme="light"] { --fg: #171a1f; --card: #ffffff; --muted: #5b6472; --bd: rgba(15,23,42,0.12); }
        .card { background: var(--card, #fff); border: 1px solid var(--bd); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
        .row { display: flex; align-items: center; gap: 8px; justify-content: space-between; }
        .title { font-weight: 600; font-size: 13px; }
        .body-text { font-size: 12px; color: var(--muted); }
        .pill { padding: 2px 8px; border-radius: 999px; font-size: 11px; border: 1px solid var(--bd); }
      `,
      html: `
        <div class="card" data-slot="card-root">
          <div class="row" data-slot="header-row">
            <span class="title" data-slot="title" data-measure-width="1">ACP 子代理任务卡（紧凑态）</span>
            <span class="pill" data-slot="status-pill">运行中</span>
          </div>
          <div class="body-text" data-slot="summary">正在执行第 3 步检查，耗时 12s</div>
          <div class="row" data-zone="actions-primary" data-zone-label="主操作区">
            <button type="button" data-slot="btn-stop" data-anchor="1" id="demo-toggle-a">展开详情</button>
            <button type="button" data-slot="btn-copy">复制目录</button>
          </div>
          <div id="demo-extra-a" hidden style="padding-top:6px;font-size:12px;">已展开执行轨迹 1 / 2</div>
        </div>
      `,
      script: `
        const btn = document.getElementById('demo-toggle-a');
        const extra = document.getElementById('demo-extra-a');
        btn?.addEventListener('click', () => { if (extra) extra.hidden = !extra.hidden; });
        window.addEventListener('omnidesign:control', (e) => {
          const t = document.querySelector('[data-slot="title"]');
          if (!t) return;
          t.textContent = e.detail?.density === 'long'
            ? 'ACP 子代理任务卡（超长路径与多段英文标识符验证边界溢出行为）'
            : 'ACP 子代理任务卡（紧凑态）';
        });
      `,
    },
    {
      id: 'airy',
      label: '方案 B（舒展留白）',
      badge: '候选',
      css: `
        body { margin: 0; font-family: system-ui, sans-serif; color: var(--fg, #171a1f); }
        :root[data-theme="dark"] { --fg: #eceff4; --card: #1f2430; --muted: #9aa3b2; --bd: rgba(255,255,255,0.14); }
        :root[data-theme="light"] { --fg: #171a1f; --card: #ffffff; --muted: #5b6472; --bd: rgba(15,23,42,0.12); }
        .card { background: var(--card, #fff); border: 1px solid var(--bd); border-radius: 14px; padding: 18px; display: flex; flex-direction: column; gap: 12px; }
        .row { display: flex; align-items: center; gap: 10px; justify-content: space-between; }
        .title { font-weight: 600; font-size: 14px; }
        .body-text { font-size: 13px; color: var(--muted); }
        .pill { padding: 3px 10px; border-radius: 999px; font-size: 11px; border: 1px solid var(--bd); }
      `,
      html: `
        <div class="card" data-slot="card-root">
          <div class="row" data-slot="header-row">
            <span class="title" data-slot="title" data-measure-width="1">ACP 子代理任务卡（舒展态）</span>
            <span class="pill" data-slot="status-pill">运行中</span>
          </div>
          <div class="body-text" data-slot="summary">正在执行第 3 步检查 · 实时遥测正常</div>
          <div class="row" data-zone="actions-primary" data-zone-label="主操作区">
            <button type="button" data-slot="btn-stop" data-anchor="1" id="demo-toggle-b">展开详情</button>
            <button type="button" data-slot="btn-copy">复制目录</button>
          </div>
          <div id="demo-extra-b" hidden style="padding-top:8px;font-size:12px;">已展开执行轨迹 1 / 2</div>
        </div>
      `,
      script: `
        const btn = document.getElementById('demo-toggle-b');
        const extra = document.getElementById('demo-extra-b');
        btn?.addEventListener('click', () => { if (extra) extra.hidden = !extra.hidden; });
        window.addEventListener('omnidesign:control', (e) => {
          const t = document.querySelector('[data-slot="title"]');
          if (!t) return;
          t.textContent = e.detail?.density === 'long'
            ? 'ACP 子代理任务卡（超长路径与多段英文标识符验证边界溢出行为）'
            : 'ACP 子代理任务卡（舒展态）';
        });
      `,
    },
  ],
  patch: {
    sessionId: 'od-demo',
    revision: 1,
    updatedAt: new Date().toISOString(),
    selectedVariantId: null,
    activeWidth: '580',
    activeTheme: 'host',
    activeControls: { density: 'normal' },
    edits: [],
    comments: [],
    metrics: [],
  },
};

const SNAP_TOKENS = [0, 4, 6, 8, 10, 12, 16, 20, 24, 32];

function snapStyleValue(px: number): number {
  for (const tok of SNAP_TOKENS) {
    if (Math.abs(px - tok) <= 1) return tok;
  }
  return Math.max(0, Math.round(px / 2) * 2);
}

function clonePatch(patch: DesignPatch): DesignPatch {
  return JSON.parse(JSON.stringify(patch)) as DesignPatch;
}

function buildVariantSrcdoc(
  variant: DesignVariant,
  runtimeJs: string,
  sharedCss?: string,
  sharedJs?: string,
  kitCss?: string,
  kitJs?: string,
): string {
  const safeId = JSON.stringify(variant.id);
  const safeKitCss = (kitCss ?? '').replace(/<\/style(?=[\s/>])/gi, '<\\/style');
  const safeSharedCss = (sharedCss ?? '').replace(/<\/style(?=[\s/>])/gi, '<\\/style');
  const safeCss = (variant.css ?? '').replace(/<\/style(?=[\s/>])/gi, '<\\/style');
  const safeKitJs = (kitJs ?? '').replace(/<\/script(?=[\s/>])/gi, '<\\/script');
  const safeSharedJs = (sharedJs ?? '').replace(/<\/script(?=[\s/>])/gi, '<\\/script');
  const safeScript = (variant.script ?? '').replace(/<\/script(?=[\s/>])/gi, '<\\/script');
  const safeRuntime = runtimeJs.replace(/<\/script(?=[\s/>])/gi, '<\\/script');
  const earlyBootScript = `(function(){var vid=${safeId};window.__OMNIDESIGN_VARIANT_ID__=vid;var sent=0;function rep(m){if(sent>=5)return;sent+=1;try{window.parent.postMessage({type:'od:runtime-error',variantId:vid,message:String(m||'Unknown runtime error').slice(0,400)},'*');}catch(_){}}window.addEventListener('error',function(ev){var m=(ev&&ev.error&&ev.error.message)||(ev&&ev.message)||'Uncaught error';rep(m);});window.addEventListener('unhandledrejection',function(ev){var r=ev&&ev.reason;var m=(r&&r.message)?r.message:String(r||'Unhandled promise rejection');rep(m);});})();`;
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8" />',
    safeKitCss ? `<style data-od-kit="1">${safeKitCss}</style>` : '',
    safeSharedCss ? `<style data-od-shared="1">${safeSharedCss}</style>` : '',
    `<style>${safeCss}</style>`,
    '</head>',
    '<body>',
    `<div id="__od-root">${variant.html}</div>`,
    `<script data-od-internal="1">${earlyBootScript}</script>`,
    safeKitJs ? `<script data-od-kit="1">${safeKitJs}</script>` : '',
    safeSharedJs ? `<script data-od-shared="1">${safeSharedJs}</script>` : '',
    safeScript ? `<script>${safeScript}</script>` : '',
    `<script data-od-internal="1">${safeRuntime}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

export function mountOmniDesignApp(rootEl: HTMLElement): void {
  const bridge = createHostBridge();
  const runtimeJs = window.__OMNIDESIGN_IFRAME_RUNTIME__ || '';

  let session: DesignSession | null = null;
  let sessions: DesignSessionSummary[] = [];
  let hostTheme: 'light' | 'dark' = 'light';
  let caps: HostCapabilities = bridge.getCapabilities();
  let mode: 'preview' | 'inspect' = 'preview';
  let pinMode = false;
  let layout: LayoutMode = 'stream';
  let focusedVariantId: string | null = null;
  let controlsOpen = false;
  let metricsOpen = false;
  let drawerOpen = false;
  let rawPatchOpen = false;
  let saveState: 'idle' | 'saving' | 'saved' | 'error' | 'demo' = 'idle';
  let saveTimer: number | null = null;
  let isLocalDemo = false;
  let sessionEpoch = 0;
  let persistChain: Promise<void> = Promise.resolve();
  let queuedCurrentEpochFlush: {
    targetId: string;
    patch: DesignPatch;
    epoch: number;
    conflictGen: number;
  } | null = null;
  const inFlightByEpoch = new Map<number, number>();
  const knownRevisionBySession = new Map<string, number>();
  const knownSessionRevisionBySession = new Map<string, number>();
  const conflictGenByEpoch = new Map<string, number>();
  const conflictFenceKey = (targetId: string, epoch: number): string => `${targetId}\0${epoch}`;
  let pendingRemoteRevision: number | null = null;
  let sessionSwitcherDirty = false;
  let switchRequestSeq = 0;
  let isRefreshing = false;
  let isCheckingRevision = false;
  let syncPollTimer: number | null = null;
  let toastText: string | null = null;
  let toastTimer: number | null = null;

  let selectedTarget: { variantId: string; target: InspectorTarget } | null = null;
  let pendingPin: PendingPinRequest | null = null;
  let renderedPinRef: PendingPinRequest | null = null;
  let waitingSessionIds: string[] = [];

  const undoStack: DesignPatch[] = [];
  const redoStack: DesignPatch[] = [];
  const variantFrames = new Map<string, HTMLIFrameElement>();
  const variantSrcdocs = new Map<string, string>();
  const liveMetrics = new Map<string, Omit<VariantMetrics, 'deltaPct' | 'measuredAt' | 'label'>>();
  const frameHeightStates = new Map<string, FrameHeightState>();
  const variantAlerts = new Map<string, VariantAlert>();

  const syncVariantCardAlert = (variantId: string) => {
    const card = rootEl.querySelector<HTMLElement>(`[data-od-variant-card="${cssEscape(variantId)}"]`);
    if (!card) return;
    const heightState = frameHeightStates.get(variantId);
    card.toggleAttribute('data-od-height-feedback', heightState?.clamped === 'feedback');
    if (heightState?.clamped) {
      card.setAttribute('data-od-height-clamped', '1');
    } else {
      card.removeAttribute('data-od-height-clamped');
    }
    const alert = variantAlerts.get(variantId);
    if (alert?.kind === 'error') {
      card.setAttribute('data-od-runtime-error', '1');
    } else {
      card.removeAttribute('data-od-runtime-error');
    }
    let banner = card.querySelector<HTMLElement>('[data-od-variant-alert]');
    if (!alert) {
      banner?.remove();
      return;
    }
    if (!banner) {
      banner = document.createElement('div');
      banner.setAttribute('data-od-variant-alert', '1');
      banner.setAttribute('role', 'alert');
      const head = card.querySelector('.od-variant-head');
      if (head) {
        head.insertAdjacentElement('afterend', banner);
      } else {
        card.prepend(banner);
      }
    }
    banner.className = alert.kind === 'warn' ? 'od-variant-alert is-warn' : 'od-variant-alert';
    banner.textContent = alert.message;
  };

  const showToast = (text: string) => {
    toastText = text;
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastText = null;
      renderToast();
    }, 2600);
    renderToast();
  };

  const resolvedTheme = (): 'light' | 'dark' => {
    const active = session?.patch.activeTheme ?? 'host';
    return active === 'host' ? hostTheme : active;
  };

  const captureContextSnapshot = (): DesignContextSnapshot => ({
    width: session!.patch.activeWidth,
    theme: session!.patch.activeTheme,
    controls: { ...session!.patch.activeControls },
  });

  const computeFullMetrics = (): VariantMetrics[] => {
    if (!session) return [];
    const baseId = session.baselineVariantId ?? session.variants[0]?.id ?? null;
    const baseMetric = baseId ? liveMetrics.get(baseId) : undefined;
    const baseHeight =
      baseMetric && baseMetric.widthPx > 0 && baseMetric.heightPx > 0 ? baseMetric.heightPx : null;
    const now = new Date().toISOString();
    return session.variants.map((v) => {
      const m = liveMetrics.get(v.id);
      const widthPx = m && m.widthPx > 0 ? m.widthPx : 0;
      const heightPx = widthPx > 0 && m ? m.heightPx : 0;
      const deltaPct =
        baseHeight && baseHeight > 0 && v.id !== baseId && heightPx > 0
          ? Math.round(((heightPx - baseHeight) / baseHeight) * 100)
          : null;
      return {
        variantId: v.id,
        label: v.label,
        widthPx,
        heightPx,
        deltaPct,
        textWidthPx: widthPx > 0 ? m?.textWidthPx ?? null : null,
        anchorDriftY: widthPx > 0 ? m?.anchorDriftY ?? null : null,
        horizontalOverflowPx: widthPx > 0 ? m?.horizontalOverflowPx ?? 0 : 0,
        measuredAt: now,
      };
    });
  };

  const postConfigToAllFrames = () => {
    if (!session) return;
    const theme = resolvedTheme();
    for (const v of session.variants) {
      const iframe = variantFrames.get(v.id);
      if (!iframe?.contentWindow) continue;
      iframe.contentWindow.postMessage(
        {
          type: 'od:config',
          variantId: v.id,
          theme,
          mode,
          pinMode,
          controls: session.patch.activeControls,
          edits: session.patch.edits.filter((e) => e.variantId === v.id),
          comments: session.patch.comments.filter((c) => c.variantId === v.id),
          selectedSelector: selectedTarget?.variantId === v.id ? selectedTarget.target.selector : null,
        },
        '*',
      );
    }
  };

  const enqueueSave = (
    targetSessionId: string,
    patchSnapshot: DesignPatch,
    epoch: number,
    conflictGen: number,
  ) => {
    inFlightByEpoch.set(epoch, (inFlightByEpoch.get(epoch) ?? 0) + 1);
    const fenceKey = conflictFenceKey(targetSessionId, epoch);
    persistChain = persistChain.then(async () => {
      const isCurrentSession = () => epoch === sessionEpoch && session?.id === targetSessionId;
      try {
        if (conflictGen !== (conflictGenByEpoch.get(fenceKey) ?? 0)) {
          if (isCurrentSession() && saveState === 'saving' && !queuedCurrentEpochFlush && saveTimer === null) {
            saveState = 'idle';
            updateSaveBadge();
          }
          return;
        }
        const expectedRevision = knownRevisionBySession.get(targetSessionId);
        if (isCurrentSession()) {
          saveState = 'saving';
          updateSaveBadge();
        }
        try {
          const saved = await bridge.savePatch(targetSessionId, {
            ...patchSnapshot,
            ...(typeof expectedRevision === 'number' ? { expectedRevision } : {}),
          });
          if (saved) {
            knownRevisionBySession.set(targetSessionId, saved.patch.revision);
            if (isCurrentSession() && session) {
              session.patch.revision = saved.patch.revision;
              session.patch.updatedAt = saved.patch.updatedAt;
              if (typeof saved.sessionRevision === 'number') {
                knownSessionRevisionBySession.set(
                  targetSessionId,
                  Math.max(saved.sessionRevision, knownSessionRevisionBySession.get(targetSessionId) ?? 0),
                );
                session.revision = Math.max(session.revision, saved.sessionRevision);
              }
            }
          }
          if (isCurrentSession()) {
            saveState = queuedCurrentEpochFlush?.epoch === sessionEpoch ? 'saving' : 'saved';
            updateSaveBadge();
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('PATCH_REVISION_CONFLICT')) {
            conflictGenByEpoch.set(fenceKey, (conflictGenByEpoch.get(fenceKey) ?? 0) + 1);
            if (isCurrentSession()) {
              queuedCurrentEpochFlush = null;
              if (saveTimer !== null) {
                window.clearTimeout(saveTimer);
                saveTimer = null;
              }
              saveState = 'idle';
              updateSaveBadge();
              try {
                const latest = await bridge.loadSession(targetSessionId);
                if (epoch === sessionEpoch && latest.session && latest.session.id === targetSessionId) {
                  applySession(latest.session, latest.sessions, { forcePatch: true });
                }
              } catch {
                // Reload fallback failed cleanly.
              }
              showToast('检测到外部更新，已刷新最新方案');
            }
          } else if (isCurrentSession()) {
            saveState = 'error';
            updateSaveBadge();
            showToast(`保存失败: ${msg}`);
          }
        }
      } finally {
        const rem = (inFlightByEpoch.get(epoch) ?? 1) - 1;
        if (rem <= 0) inFlightByEpoch.delete(epoch);
        else inFlightByEpoch.set(epoch, rem);
      }
    });
  };

  const flushCurrentQueuedSave = () => {
    if (!queuedCurrentEpochFlush) return;
    const job = queuedCurrentEpochFlush;
    queuedCurrentEpochFlush = null;
    enqueueSave(job.targetId, job.patch, job.epoch, job.conflictGen);
  };

  const schedulePersist = (immediate: boolean) => {
    if (!session) return;
    if (isLocalDemo || !caps.canPersist) {
      saveState = isLocalDemo ? 'demo' : 'idle';
      updateSaveBadge();
      return;
    }
    const snapshotPatch = clonePatch(session.patch);
    snapshotPatch.metrics = computeFullMetrics();
    queuedCurrentEpochFlush = {
      targetId: session.id,
      patch: snapshotPatch,
      epoch: sessionEpoch,
      conflictGen: conflictGenByEpoch.get(conflictFenceKey(session.id, sessionEpoch)) ?? 0,
    };
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (immediate) {
      flushCurrentQueuedSave();
      return;
    }
    saveState = 'saving';
    updateSaveBadge();
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      flushCurrentQueuedSave();
    }, 120);
  };

  const commitPatchMutation = (
    mutator: (patch: DesignPatch) => void,
    options: { recordHistory?: boolean; immediate?: boolean } = {},
  ) => {
    if (!session) return;
    const recordHistory = options.recordHistory !== false;
    if (recordHistory) {
      undoStack.push(clonePatch(session.patch));
      if (undoStack.length > 60) undoStack.shift();
      redoStack.length = 0;
    }
    mutator(session.patch);
    session.patch.revision += 1;
    session.patch.updatedAt = new Date().toISOString();
    render();
    postConfigToAllFrames();
    schedulePersist(options.immediate !== false);
  };

  const undo = () => {
    if (!session || undoStack.length === 0) return;
    const prev = undoStack.pop()!;
    redoStack.push(clonePatch(session.patch));
    session.patch = prev;
    render();
    postConfigToAllFrames();
    schedulePersist(true);
  };

  const redo = () => {
    if (!session || redoStack.length === 0) return;
    const next = redoStack.pop()!;
    undoStack.push(clonePatch(session.patch));
    session.patch = next;
    render();
    postConfigToAllFrames();
    schedulePersist(true);
  };

  const upsertStyleEdit = (variantId: string, target: InspectorTarget, prop: DesignStyleProp, nextPx: number) => {
    const snapped = snapStyleValue(nextPx);
    const nextVal = `${snapped}px`;
    const fromVal = `${target.computed[prop]}px`;
    const context = captureContextSnapshot();
    commitPatchMutation(
      (patch) => {
        const existingIdx = patch.edits.findIndex(
          (e) =>
            e.variantId === variantId &&
            e.selector === target.selector &&
            e.kind === 'style' &&
            e.prop === prop,
        );
        if (existingIdx >= 0) {
          patch.edits[existingIdx] = {
            ...patch.edits[existingIdx],
            to: nextVal,
            timestamp: new Date().toISOString(),
            context,
          };
        } else {
          patch.edits.push({
            id: `edit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            variantId,
            ...(target.slot ? { slot: target.slot } : {}),
            selector: target.selector,
            kind: 'style',
            prop,
            from: fromVal,
            to: nextVal,
            timestamp: new Date().toISOString(),
            context,
          });
        }
      },
      { immediate: false },
    );
  };

  const hasActiveLocalSave = (): boolean =>
    (inFlightByEpoch.get(sessionEpoch) ?? 0) > 0 ||
    queuedCurrentEpochFlush?.epoch === sessionEpoch ||
    saveTimer !== null;

  const isUserEditingInspector = (): boolean =>
    pendingPin !== null || (mode === 'inspect' && selectedTarget !== null);

  const sessionListsDiffer = (a: DesignSessionSummary[], b: DesignSessionSummary[]): boolean => {
    if (a.length !== b.length) return true;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i].id !== b[i].id || a[i].revision !== b[i].revision || a[i].title !== b[i].title) {
        return true;
      }
    }
    return false;
  };

  const refreshIconSvg = (): string =>
    `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.65"/><polyline points="13.5 2.5 13.5 5.5 10.5 5.5"/></svg>`;

  const buildSessionOptionsHtml = (): string => {
    if (!session) return '';
    const hasCurrent = sessions.some((s) => s.id === session!.id);
    const currentFallback = !hasCurrent
      ? `<option value="" selected disabled>${escapeHtml(session.title)} (${escapeHtml(session.id)})</option>`
      : '';
    return (
      currentFallback +
      sessions
        .map(
          (s) =>
            `<option value="${escapeAttr(s.id)}" ${s.id === session!.id ? 'selected' : ''}>${escapeHtml(s.title)} (${escapeHtml(s.id)})</option>`,
        )
        .join('')
    );
  };

  const syncSessionSwitcherDom = (): void => {
    if (!session) {
      sessionSwitcherDirty = false;
      return;
    }
    const selectEl = rootEl.querySelector<HTMLSelectElement>('[data-action="switch-session"]');
    if (selectEl && sessions.length > 0) {
      if (document.activeElement === selectEl) {
        sessionSwitcherDirty = true;
        return;
      }
      selectEl.innerHTML = buildSessionOptionsHtml();
      sessionSwitcherDirty = false;
      return;
    }
    if (document.activeElement?.tagName === 'SELECT') {
      sessionSwitcherDirty = true;
      return;
    }
    sessionSwitcherDirty = false;
    render();
  };

  const refreshSession = async (opts: { manual?: boolean; expectedSessionId?: string } = {}): Promise<void> => {
    if (!caps.canPersist || isRefreshing) return;
    isRefreshing = true;
    const startEpoch = sessionEpoch;
    render();
    const targetId = opts.expectedSessionId ?? (isLocalDemo ? undefined : session?.id);
    const prevRevision = session && !isLocalDemo ? session.revision : null;
    try {
      const loaded = await bridge.loadSession(targetId);
      if (sessionEpoch !== startEpoch) {
        return;
      }
      const sameSessionUpdate = Boolean(
        loaded.session &&
          session &&
          !isLocalDemo &&
          loaded.session.id === session.id &&
          loaded.session.revision > session.revision,
      );
      if (!opts.manual && sameSessionUpdate && isUserEditingInspector() && loaded.session) {
        pendingRemoteRevision = loaded.session.revision;
        sessions = loaded.sessions;
        render();
        return;
      }
      pendingRemoteRevision = null;
      applySession(loaded.session, loaded.sessions);
      if (loaded.session) {
        if (opts.manual) {
          showToast(
            prevRevision !== null && loaded.session.revision === prevRevision
              ? `已是最新 (rev ${loaded.session.revision})`
              : `已刷新至 rev ${loaded.session.revision}`,
          );
        } else if (prevRevision === null) {
          showToast(`已加载设计会话 ${loaded.session.title}`);
        } else if (loaded.session.revision > prevRevision) {
          showToast(`已自动同步至 rev ${loaded.session.revision}`);
        }
      } else if (opts.manual) {
        showToast('当前暂无保存的设计会话');
      }
    } catch (err) {
      if (sessionEpoch === startEpoch && opts.manual) {
        showToast(`刷新失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      isRefreshing = false;
      render();
    }
  };

  const checkForRemoteUpdates = async (): Promise<void> => {
    if (
      isCheckingRevision ||
      isRefreshing ||
      !caps.canPersist ||
      !bridge.checkRevision ||
      hasActiveLocalSave() ||
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    isCheckingRevision = true;
    const startEpoch = sessionEpoch;
    try {
      const check = await bridge.checkRevision(isLocalDemo ? undefined : session?.id);
      if (sessionEpoch !== startEpoch || hasActiveLocalSave()) return;
      if (sessionListsDiffer(sessions, check.sessions)) {
        sessions = check.sessions;
        if (!session) {
          render();
        } else {
          syncSessionSwitcherDom();
        }
      } else if (sessionSwitcherDirty && session) {
        syncSessionSwitcherDom();
      }
      if (!session && !isLocalDemo && check.sessionId) {
        await refreshSession({ manual: false, expectedSessionId: check.sessionId });
        return;
      }
      if (session && !isLocalDemo && check.sessionId === session.id && typeof check.revision === 'number') {
        const known = Math.max(session.revision, knownSessionRevisionBySession.get(session.id) ?? 0);
        if (check.revision > known) {
          if (isUserEditingInspector()) {
            if (pendingRemoteRevision !== check.revision) {
              pendingRemoteRevision = check.revision;
              render();
            }
          } else {
            await refreshSession({ manual: false, expectedSessionId: session.id });
          }
        } else if (pendingRemoteRevision !== null) {
          pendingRemoteRevision = null;
          render();
        }
      }
    } catch {
      // Ignore transient background revision poll errors cleanly.
    } finally {
      isCheckingRevision = false;
    }
  };

  const applySession = (
    next: DesignSession | null,
    nextSessions: DesignSessionSummary[],
    opts: { localDemo?: boolean; forcePatch?: boolean } = {},
  ) => {
    const isSameSession = Boolean(next && session && next.id === session.id);
    if (!isSameSession) {
      if (saveTimer !== null) {
        window.clearTimeout(saveTimer);
        saveTimer = null;
      }
      if (queuedCurrentEpochFlush && !isLocalDemo && caps.canPersist) {
        flushCurrentQueuedSave();
      } else {
        queuedCurrentEpochFlush = null;
      }
      sessionEpoch += 1;
      switchRequestSeq += 1;
      undoStack.length = 0;
      redoStack.length = 0;
      selectedTarget = null;
      pendingPin = null;
      pendingRemoteRevision = null;
      variantFrames.clear();
      variantSrcdocs.clear();
      liveMetrics.clear();
      frameHeightStates.clear();
      variantAlerts.clear();
      rootEl.innerHTML = '';
      layout = next?.defaultLayout ?? 'stream';
      focusedVariantId = next?.variants[0]?.id ?? null;
      isLocalDemo = Boolean(opts.localDemo);
      if (next && !isLocalDemo) {
        knownRevisionBySession.set(next.id, next.patch.revision);
        knownSessionRevisionBySession.set(next.id, next.revision);
      }
      saveState = isLocalDemo ? 'demo' : 'idle';
      session = next;
    } else if (next && session) {
      pendingRemoteRevision = null;
      knownSessionRevisionBySession.set(
        next.id,
        Math.max(next.revision, knownSessionRevisionBySession.get(next.id) ?? 0),
      );
      if (opts.forcePatch) {
        const curFence = conflictFenceKey(next.id, sessionEpoch);
        conflictGenByEpoch.set(curFence, (conflictGenByEpoch.get(curFence) ?? 0) + 1);
        queuedCurrentEpochFlush = null;
        if (saveTimer !== null) {
          window.clearTimeout(saveTimer);
          saveTimer = null;
        }
        undoStack.length = 0;
        redoStack.length = 0;
        knownRevisionBySession.set(next.id, next.patch.revision);
        session = next;
        saveState = 'idle';
      } else {
        const known = knownRevisionBySession.get(next.id) ?? 0;
        knownRevisionBySession.set(next.id, Math.max(known, next.patch.revision));
        const keepLocalPatch = Boolean(
          hasActiveLocalSave() || next.patch.revision < known,
        );
        session = keepLocalPatch ? { ...next, patch: session.patch } : next;
      }
    }
    sessions = nextSessions;
    render();
    postConfigToAllFrames();
  };

  function updateSaveBadge(): void {
    const el = rootEl.querySelector('[data-od-save-badge]');
    if (!el) return;
    el.textContent =
      saveState === 'saving'
        ? '保存中…'
        : saveState === 'saved'
          ? '已保存'
          : saveState === 'demo'
            ? '示例（未落盘）'
            : saveState === 'error'
              ? '保存失败'
              : '';
  }

  function renderMetricsSection(): void {
    const host = rootEl.querySelector('[data-od-metrics-host]');
    if (!host || !session) return;
    const baseId = session.baselineVariantId ?? session.variants[0]?.id ?? null;
    const rows = computeFullMetrics();
    const tbody = rows
      .map((m) => {
        const selected = session?.patch.selectedVariantId === m.variantId;
        const measured = m.widthPx > 0;
        const deltaText =
          m.variantId === baseId
            ? '基准'
            : m.deltaPct === null
              ? '—'
              : `${m.deltaPct > 0 ? '+' : ''}${m.deltaPct}%`;
        const overflowBadge = !measured
          ? '<span class="od-badge">待测量</span>'
          : m.horizontalOverflowPx > 0
            ? `<span class="od-badge is-warn">溢出 +${m.horizontalOverflowPx}px</span>`
            : '<span class="od-badge is-ok">0px 溢出</span>';
        return `
          <tr data-od-metric-variant="${escapeAttr(m.variantId)}" data-od-measured="${measured ? '1' : '0'}">
            <td>
              <label style="display:inline-flex;align-items:center;gap:5px;cursor:pointer;">
                <input type="radio" name="od-pick-variant" data-pick-variant="${escapeAttr(m.variantId)}" ${selected ? 'checked' : ''} />
                <span>${escapeHtml(m.label)}</span>
              </label>
            </td>
            <td class="od-num">${measured ? `${m.widthPx}×${m.heightPx}px` : '测量中…'}</td>
            <td class="od-num">${escapeHtml(deltaText)}</td>
            <td class="od-num">${m.textWidthPx !== null ? `${m.textWidthPx}px` : '—'}</td>
            <td class="od-num">${m.anchorDriftY !== null ? `${m.anchorDriftY}px` : '—'}</td>
            <td>${overflowBadge}</td>
          </tr>
        `;
      })
      .join('');

    host.innerHTML = `
      <table class="od-metrics-table">
        <thead>
          <tr>
            <th>方案 / 采纳</th>
            <th>实测尺寸</th>
            <th>高度差</th>
            <th>文本宽</th>
            <th>锚点 ΔY</th>
            <th>溢出检查</th>
          </tr>
        </thead>
        <tbody>${tbody}</tbody>
      </table>
    `;

    host.querySelectorAll<HTMLInputElement>('input[data-pick-variant]').forEach((input) => {
      input.addEventListener('change', () => {
        const vid = input.getAttribute('data-pick-variant');
        if (!vid) return;
        commitPatchMutation((p) => {
          p.selectedVariantId = vid;
        });
      });
    });

    const pill = rootEl.querySelector('[data-od-metrics-pill]');
    if (pill) {
      const measured = rows.filter((r) => r.widthPx > 0);
      const maxOverflow = measured.reduce((acc, r) => Math.max(acc, r.horizontalOverflowPx), 0);
      if (measured.length === 0) {
        pill.className = 'od-badge';
        pill.textContent = '测量中';
      } else if (maxOverflow > 0) {
        pill.className = 'od-badge is-warn';
        pill.textContent = `+${maxOverflow}px`;
      } else {
        pill.className = 'od-badge is-ok';
        pill.textContent = '0px 溢出';
      }
    }
  }

  function renderToast(): void {
    let el = document.getElementById('od-toast-node');
    if (!toastText) {
      el?.remove();
      return;
    }
    if (!el) {
      el = document.createElement('div');
      el.id = 'od-toast-node';
      el.className = 'od-toast';
      document.body.appendChild(el);
    }
    el.textContent = toastText;
  }

  function render(): void {
    const shellTheme = resolvedTheme();

    if (!session) {
      sessionSwitcherDirty = false;
      const optionsHtml = sessions
        .map(
          (s) =>
            `<button type="button" class="od-btn is-outline" data-load-session="${escapeAttr(s.id)}">${escapeHtml(s.title)} (${s.id})</button>`,
        )
        .join('');
      rootEl.innerHTML = `
        <div class="od-shell" data-theme="${shellTheme}">
          <div class="od-topbar">
            <div class="od-bar-row">
              <span class="od-brand">OmniDesign <span class="od-badge">v${escapeHtml(STAGE_VERSION)}</span></span>
              <span class="od-spacer"></span>
              ${
                caps.canPersist
                  ? `<button type="button" class="od-btn is-outline od-refresh-btn ${isRefreshing ? 'is-spinning' : ''}" data-action="refresh-session" aria-label="刷新设计会话" title="从工作区重新加载最新设计稿" ${isRefreshing ? 'disabled' : ''}>${refreshIconSvg()}</button>`
                  : ''
              }
              <button type="button" class="od-btn is-outline" data-action="toggle-theme">${shellTheme === 'dark' ? '浅色' : '暗色'}</button>
            </div>
          </div>
          <div class="od-empty">
            <div style="font-size:15px;font-weight:700;">OmniDesign 交互设计舞台</div>
            <div style="color:var(--od-muted);">
              等待 Agent 调用 <code>omnidesign_open</code> 传入多变体对比稿，或先加载内置示例体验 px 标尺与受控精修标注：
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              <button type="button" class="od-btn is-primary" data-action="load-demo">加载示例对比稿</button>
              ${optionsHtml}
            </div>
            <div style="font-size:11px;color:var(--od-muted);">
              可用工具：<code>omnidesign_open</code> · <code>omnidesign_update</code> · <code>omnidesign_verify</code> · <code>omnidesign_get_patch</code> · <code>omnidesign_list</code>
            </div>
          </div>
        </div>
      `;
      rootEl.querySelector('[data-action="load-demo"]')?.addEventListener('click', () => {
        applySession(JSON.parse(JSON.stringify(DEMO_SESSION)) as DesignSession, sessions, {
          localDemo: true,
        });
      });
      rootEl.querySelector('[data-action="toggle-theme"]')?.addEventListener('click', () => {
        hostTheme = hostTheme === 'dark' ? 'light' : 'dark';
        render();
      });
      rootEl.querySelector('[data-action="refresh-session"]')?.addEventListener('click', () => {
        void refreshSession({ manual: true });
      });
      rootEl.querySelectorAll<HTMLButtonElement>('[data-load-session]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const sid = btn.getAttribute('data-load-session') || undefined;
          const reqSeq = ++switchRequestSeq;
          const startEpoch = sessionEpoch;
          try {
            const loaded = await bridge.loadSession(sid);
            if (reqSeq !== switchRequestSeq || sessionEpoch !== startEpoch) return;
            applySession(loaded.session, loaded.sessions);
          } catch (err) {
            if (reqSeq === switchRequestSeq && sessionEpoch === startEpoch) {
              showToast(`加载会话失败: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        });
      });
      renderPinDialog();
      return;
    }

    sessionSwitcherDirty = false;

    if (!focusedVariantId || !session.variants.some((v) => v.id === focusedVariantId)) {
      focusedVariantId = session.variants[0]?.id ?? null;
    }

    const activeWidth = session.patch.activeWidth;
    const activeTheme = session.patch.activeTheme;
    const editCount = session.patch.edits.length;
    const commentCount = session.patch.comments.filter((c) => !c.resolved).length;
    const patchBadgeCount = editCount + commentCount;

    const sessionOptions = buildSessionOptionsHtml();

    const controlsHtml = session.controls
      .map((ctrl) => {
        const val = session!.patch.activeControls[ctrl.id];
        if (ctrl.type === 'toggle') {
          const on = val === true;
          return `
            <button type="button" class="od-btn is-outline ${on ? 'is-active' : ''}" data-ctrl-toggle="${escapeAttr(ctrl.id)}">
              ${escapeHtml(ctrl.label)}: ${on ? '开' : '关'}
            </button>
          `;
        }
        const btns = (ctrl.options ?? [])
          .map(
            (opt) =>
              `<button type="button" class="od-btn ${val === opt.value ? 'is-active' : ''}" data-ctrl-seg="${escapeAttr(ctrl.id)}" data-ctrl-val="${escapeAttr(opt.value)}">${escapeHtml(opt.label)}</button>`,
          )
          .join('');
        return `<span class="od-seg"><span class="od-seg-label">${escapeHtml(ctrl.label)}</span>${btns}</span>`;
      })
      .join('');

    // Preserve existing iframes so controls/edits apply cleanly without flashing reload!
    let shell = rootEl.querySelector('.od-shell') as HTMLElement | null;
    if (!shell) {
      rootEl.innerHTML = `<div class="od-shell" data-theme="${shellTheme}"></div>`;
      shell = rootEl.querySelector('.od-shell') as HTMLElement;
    }
    shell.setAttribute('data-theme', shellTheme);

    let topbar = shell.querySelector('.od-topbar') as HTMLElement | null;
    if (!topbar) {
      topbar = document.createElement('div');
      topbar.className = 'od-topbar';
      shell.appendChild(topbar);
    }

    const primaryHostActionHtml =
      caps.canSendMessage
        ? `<button type="button" class="od-btn is-primary" data-action="send-message">发给助手同步</button>`
        : bridge.hostKind === 'dsh' && waitingSessionIds.includes(session.id)
          ? `<button type="button" class="od-btn is-primary" data-action="submit-review">提交评审</button>`
          : bridge.hostKind === 'dsh'
            ? `<button type="button" class="od-btn is-primary" data-action="copy-prompt">复制口令</button>`
            : bridge.hostKind === 'standalone'
              ? `<button type="button" class="od-btn is-outline" data-action="copy-patch-json">复制 Patch</button>`
              : '';

    const controlsPanelHtml = controlsOpen
      ? `
      <div class="od-controls-panel" data-od-controls-panel="1">
        <div class="od-bar-row">
          ${
            mode === 'inspect'
              ? `<button type="button" class="od-btn is-outline ${pinMode ? 'is-active' : ''}" data-action="toggle-pin">钉批注</button>`
              : ''
          }
          <span class="od-seg" role="group" aria-label="布局">
            <button type="button" class="od-btn ${layout === 'stream' ? 'is-active' : ''}" data-layout="stream">纵向流</button>
            <button type="button" class="od-btn ${layout === 'focus' ? 'is-active' : ''}" data-layout="focus">单屏聚焦</button>
            <button type="button" class="od-btn ${layout === 'side-by-side' ? 'is-active' : ''}" data-layout="side-by-side">并排</button>
          </span>
          <span class="od-seg" role="group" aria-label="列宽压测">
            ${(['375', '440', '580', '720', 'fluid'] as ViewportWidthPreset[])
              .map(
                (w) =>
                  `<button type="button" class="od-btn ${activeWidth === w ? 'is-active' : ''}" data-width="${w}">${w === 'fluid' ? '自适应' : `${w}px`}</button>`,
              )
              .join('')}
          </span>
          <span class="od-seg" role="group" aria-label="主题">
            ${(['host', 'light', 'dark'] as ThemeMode[])
              .map(
                (t) =>
                  `<button type="button" class="od-btn ${activeTheme === t ? 'is-active' : ''}" data-theme-choice="${t}">${t === 'host' ? '跟随' : t === 'light' ? '浅色' : '暗色'}</button>`,
              )
              .join('')}
          </span>
          <button type="button" class="od-btn is-outline" data-action="undo" ${undoStack.length === 0 ? 'disabled' : ''}>撤销</button>
          <button type="button" class="od-btn is-outline" data-action="redo" ${redoStack.length === 0 ? 'disabled' : ''}>重做</button>
          <button type="button" class="od-btn is-outline ${drawerOpen ? 'is-active' : ''}" data-action="toggle-drawer">变更与批注 (${patchBadgeCount})</button>
          <button type="button" class="od-btn is-outline" data-action="export-html">导出 HTML</button>
          ${caps.canUpdateModelContext ? `<button type="button" class="od-btn is-outline" data-action="attach-context">附加到下条消息</button>` : ''}
        </div>
        ${controlsHtml ? `<div class="od-bar-row">${controlsHtml}</div>` : ''}
      </div>`
      : '';

    topbar.innerHTML = `
      <div class="od-bar-row od-bar-compact">
        <span class="od-brand">OmniDesign <span class="od-badge">v${escapeHtml(STAGE_VERSION)}</span></span>
        ${
          sessions.length > 0
            ? `<select class="od-select od-select-session" data-action="switch-session" aria-label="切换设计会话" title="${escapeAttr(session.title)}">${sessionOptions}</select>`
            : `<span class="od-badge" title="${escapeAttr(session.title)}">${escapeHtml(session.title)}</span>`
        }
        <span class="od-seg" role="group" aria-label="交互模式">
          <button type="button" class="od-btn ${mode === 'preview' ? 'is-active' : ''}" data-mode="preview">预览</button>
          <button type="button" class="od-btn ${mode === 'inspect' ? 'is-active' : ''}" data-mode="inspect">精修</button>
        </span>
        <button type="button" class="od-btn is-outline ${controlsOpen ? 'is-active' : ''}" data-action="toggle-controls" aria-expanded="${controlsOpen}">控制 ${controlsOpen ? '▴' : '▾'}</button>
        <button type="button" class="od-btn is-outline ${metricsOpen ? 'is-active' : ''}" data-action="toggle-metrics" aria-expanded="${metricsOpen}">px 标尺 <span class="od-badge" data-od-metrics-pill>测量中</span> ${metricsOpen ? '▴' : '▾'}</button>
        <span class="od-spacer"></span>
        <span class="od-save-status" data-od-save-badge></span>
        ${
          caps.canPersist
            ? `<button type="button" class="od-btn is-outline od-refresh-btn ${isRefreshing ? 'is-spinning' : ''}" data-action="refresh-session" aria-label="刷新设计稿" title="从工作区同步最新设计稿" ${isRefreshing ? 'disabled' : ''}>${refreshIconSvg()}</button>`
            : ''
        }
        ${primaryHostActionHtml}
      </div>
      ${controlsPanelHtml}
    `;
    updateSaveBadge();

    let updateBanner = shell.querySelector('[data-od-update-banner]') as HTMLElement | null;
    if (pendingRemoteRevision !== null && pendingRemoteRevision > session.revision) {
      if (!updateBanner) {
        updateBanner = document.createElement('div');
        updateBanner.className = 'od-update-banner';
        updateBanner.setAttribute('data-od-update-banner', '1');
        topbar.insertAdjacentElement('afterend', updateBanner);
      }
      updateBanner.innerHTML = `
        <span>检测到设计稿已更新至 <strong>rev ${pendingRemoteRevision}</strong>（当前精修中，未自动覆盖）</span>
        <button type="button" class="od-btn is-primary" data-action="apply-remote-update">立即同步刷新</button>
      `;
      updateBanner.querySelector('[data-action="apply-remote-update"]')?.addEventListener('click', () => {
        pendingPin = null;
        selectedTarget = null;
        void refreshSession({ manual: false, expectedSessionId: session?.id });
      });
    } else {
      updateBanner?.remove();
    }

    let inspectBanner = shell.querySelector('[data-od-inspect-banner]') as HTMLElement | null;
    if (mode === 'inspect') {
      if (!inspectBanner) {
        inspectBanner = document.createElement('div');
        inspectBanner.className = 'od-inspect-banner';
        inspectBanner.setAttribute('data-od-inspect-banner', '1');
        topbar.insertAdjacentElement('afterend', inspectBanner);
      }
      inspectBanner.innerHTML = `
        <span>精修标注模式已开启：画布内组件按钮交互已暂停，当前点击用于选中元素微调（双击文本可直改）</span>
        <button type="button" class="od-btn is-outline" data-action="exit-inspect">切回预览交互</button>
      `;
      inspectBanner.querySelector('[data-action="exit-inspect"]')?.addEventListener('click', () => {
        mode = 'preview';
        pinMode = false;
        selectedTarget = null;
        render();
        postConfigToAllFrames();
      });
    } else {
      inspectBanner?.remove();
    }

    let metricsHost = shell.querySelector('[data-od-metrics-host]') as HTMLElement | null;
    if (!metricsHost) {
      metricsHost = document.createElement('div');
      metricsHost.className = 'od-metrics-bar';
      metricsHost.setAttribute('data-od-metrics-host', '1');
      shell.appendChild(metricsHost);
    }
    metricsHost.hidden = !metricsOpen;
    renderMetricsSection();

    let stageHost = shell.querySelector('.od-stage') as HTMLElement | null;
    if (!stageHost) {
      stageHost = document.createElement('div');
      stageHost.className = 'od-stage';
      shell.appendChild(stageHost);
    }
    stageHost.className = `od-stage ${layout === 'side-by-side' ? 'is-side-by-side' : layout === 'focus' ? 'is-focus' : ''}`;

    let focusBar = shell.querySelector('[data-od-focus-bar]') as HTMLElement | null;
    if (layout === 'focus' && session.variants.length > 0) {
      if (!focusBar) {
        focusBar = document.createElement('div');
        focusBar.className = 'od-focus-bar';
        focusBar.setAttribute('data-od-focus-bar', '1');
        focusBar.setAttribute('role', 'tablist');
        focusBar.setAttribute('aria-label', '切换对比方案');
        stageHost.insertAdjacentElement('beforebegin', focusBar);
      }
      focusBar.innerHTML = session.variants
        .map((v) => {
          const isFocused = v.id === focusedVariantId;
          const isPicked = session!.patch.selectedVariantId === v.id;
          return `
            <button
              type="button"
              role="tab"
              aria-selected="${isFocused}"
              class="od-btn ${isFocused ? 'is-active' : 'is-outline'}"
              data-focus-variant="${escapeAttr(v.id)}"
            >
              ${isPicked ? '✓ ' : ''}${escapeHtml(v.label)}${v.badge ? ` <span class="od-badge">${escapeHtml(v.badge)}</span>` : ''}
            </button>
          `;
        })
        .join('');
      focusBar.querySelectorAll<HTMLButtonElement>('[data-focus-variant]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const vid = btn.getAttribute('data-focus-variant');
          if (!vid || vid === focusedVariantId) return;
          focusedVariantId = vid;
          render();
          postConfigToAllFrames();
        });
      });
    } else {
      focusBar?.remove();
    }

    const widthStyle = activeWidth === 'fluid' ? '100%' : `${activeWidth}px`;
    const wantedIds = new Set(session.variants.map((v) => v.id));
    for (const existingCard of Array.from(stageHost.querySelectorAll<HTMLElement>('[data-od-variant-card]'))) {
      const vid = existingCard.getAttribute('data-od-variant-card')!;
      if (!wantedIds.has(vid)) {
        existingCard.remove();
        variantFrames.delete(vid);
        variantSrcdocs.delete(vid);
        liveMetrics.delete(vid);
        frameHeightStates.delete(vid);
        variantAlerts.delete(vid);
      }
    }

    for (const v of session.variants) {
      let card = stageHost.querySelector<HTMLElement>(`[data-od-variant-card="${cssEscape(v.id)}"]`);
      const isSelected = session.patch.selectedVariantId === v.id;
      if (!card) {
        card = document.createElement('div');
        card.className = `od-variant-card ${isSelected ? 'is-selected' : ''}`;
        card.setAttribute('data-od-variant-card', v.id);

        const head = document.createElement('div');
        head.className = 'od-variant-head';
        head.innerHTML = `
          <span class="od-variant-title">
            <span>${escapeHtml(v.label)}</span>
            ${v.badge ? `<span class="od-badge">${escapeHtml(v.badge)}</span>` : ''}
          </span>
          <button type="button" class="od-btn is-outline" data-card-pick="${escapeAttr(v.id)}">${isSelected ? '已采纳' : '采纳此方案'}</button>
        `;

        const iframe = document.createElement('iframe');
        iframe.className = 'od-variant-frame';
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.setAttribute('scrolling', 'no');
        iframe.setAttribute('title', v.label);
        const initialSrcdoc = buildVariantSrcdoc(
          v,
          runtimeJs,
          session.sharedCss,
          session.sharedJs,
          session.kitCss,
          session.kitJs,
        );
        variantSrcdocs.set(v.id, initialSrcdoc);
        iframe.srcdoc = initialSrcdoc;

        card.append(head, iframe);
        stageHost.appendChild(card);
        variantFrames.set(v.id, iframe);
      } else {
        card.className = `od-variant-card ${isSelected ? 'is-selected' : ''}`;
        const titleEl = card.querySelector<HTMLElement>('.od-variant-title');
        if (titleEl) {
          titleEl.innerHTML = `
            <span>${escapeHtml(v.label)}</span>
            ${v.badge ? `<span class="od-badge">${escapeHtml(v.badge)}</span>` : ''}
          `;
        }
        const pickBtn = card.querySelector<HTMLButtonElement>('[data-card-pick]');
        if (pickBtn) pickBtn.textContent = isSelected ? '已采纳' : '采纳此方案';
        const nextSrcdoc = buildVariantSrcdoc(
          v,
          runtimeJs,
          session.sharedCss,
          session.sharedJs,
          session.kitCss,
          session.kitJs,
        );
        const existingIframe = variantFrames.get(v.id);
        if (existingIframe && variantSrcdocs.get(v.id) !== nextSrcdoc) {
          variantSrcdocs.set(v.id, nextSrcdoc);
          frameHeightStates.delete(v.id);
          variantAlerts.delete(v.id);
          existingIframe.style.height = '';
          existingIframe.srcdoc = nextSrcdoc;
        }
      }
      syncVariantCardAlert(v.id);
      card.style.width = activeWidth === 'fluid' && layout === 'side-by-side' ? '' : widthStyle;
      card.classList.toggle('is-fluid', activeWidth === 'fluid');
      card.classList.toggle('is-focus-hidden', layout === 'focus' && v.id !== focusedVariantId);
      const cardPickBtn = card.querySelector<HTMLButtonElement>('[data-card-pick]');
      if (cardPickBtn) {
        cardPickBtn.onclick = () => {
          commitPatchMutation((p) => {
            p.selectedVariantId = v.id;
          });
        };
      }
    }

    renderInspector(shell);
    renderDrawer(shell);
    renderPinDialog();
    bindTopbarEvents(topbar);
  }

  function renderInspector(shell: HTMLElement): void {
    let host = shell.querySelector('[data-od-inspector-host]') as HTMLElement | null;
    if (mode !== 'inspect' || !selectedTarget || !session) {
      host?.remove();
      return;
    }
    const { variantId, target } = selectedTarget;
    const styleProps: Array<{ prop: DesignStyleProp; label: string; max: number }> = [
      { prop: 'padding', label: '内边距', max: 48 },
      { prop: 'gap', label: '间距', max: 36 },
      { prop: 'borderRadius', label: '圆角', max: 32 },
      { prop: 'fontSize', label: '字号', max: 32 },
    ];
    const inspectorKey = `${variantId}\0${target.selector}\0${target.currentZone ?? ''}\0${target.siblingIndex}\0${target.siblingCount}`;

    if (host && host.getAttribute('data-inspector-key') === inspectorKey) {
      for (const { prop } of styleProps) {
        const activeEdit = [...session.patch.edits]
          .reverse()
          .find((e) => e.variantId === variantId && e.selector === target.selector && e.kind === 'style' && e.prop === prop);
        const valNum = activeEdit ? Number.parseInt(activeEdit.to, 10) : target.computed[prop];
        const slider = host.querySelector<HTMLInputElement>(`input[data-style-slider="${prop}"]`);
        if (slider && slider.value !== String(valNum)) {
          slider.value = String(valNum);
        }
        const labelEl = host.querySelector(`[data-slider-val="${prop}"]`);
        if (labelEl) {
          labelEl.textContent = `${valNum}px`;
        }
      }
      return;
    }

    if (!host) {
      host = document.createElement('div');
      host.className = 'od-inspector';
      host.setAttribute('data-od-inspector-host', '1');
      shell.appendChild(host);
    }
    host.setAttribute('data-inspector-key', inspectorKey);

    const slidersHtml = styleProps
      .map(({ prop, label, max }) => {
        const activeEdit = [...session!.patch.edits]
          .reverse()
          .find((e) => e.variantId === variantId && e.selector === target.selector && e.kind === 'style' && e.prop === prop);
        const valNum = activeEdit ? Number.parseInt(activeEdit.to, 10) : target.computed[prop];
        return `
          <label class="od-slider-field">
            <span class="od-slider-head">
              <span>${label}</span>
              <span class="od-num" data-slider-val="${prop}">${valNum}px</span>
            </span>
            <input type="range" min="0" max="${max}" step="2" value="${valNum}" data-style-slider="${prop}" />
          </label>
        `;
      })
      .join('');

    const zoneOptions = target.availableZones
      .map(
        (z) =>
          `<option value="${escapeAttr(z.id)}" ${z.id === target.currentZone ? 'selected' : ''}>移至: ${escapeHtml(z.label)}</option>`,
      )
      .join('');

    host.innerHTML = `
      <div class="od-bar-row">
        <strong>${target.slot ? `slot: ${escapeHtml(target.slot)}` : escapeHtml(target.selector)}</strong>
        <span class="od-badge">${escapeHtml(variantId)}</span>
        ${target.editableText ? `<span class="od-badge">双击文本可直改</span>` : ''}
        <span class="od-spacer"></span>
        <button type="button" class="od-btn is-outline" data-ins="hide">隐藏元素</button>
        <button type="button" class="od-btn is-outline" data-ins="move-prev" ${target.siblingIndex <= 0 ? 'disabled' : ''}>← 前移</button>
        <button type="button" class="od-btn is-outline" data-ins="move-next" ${target.siblingIndex >= target.siblingCount - 1 ? 'disabled' : ''}>→ 后移</button>
        ${
          target.availableZones.length > 0
            ? `<select class="od-select" data-ins="move-zone" aria-label="移动区块">${zoneOptions}</select>`
            : ''
        }
        <button type="button" class="od-btn is-outline" data-ins="pin-here">钉批注</button>
        <button type="button" class="od-btn" data-ins="close">关闭</button>
      </div>
      <div class="od-inspector-grid">${slidersHtml}</div>
    `;

    host.querySelectorAll<HTMLInputElement>('input[data-style-slider]').forEach((slider) => {
      slider.addEventListener('input', () => {
        const prop = slider.getAttribute('data-style-slider') as DesignStyleProp;
        const val = Number.parseInt(slider.value, 10) || 0;
        const labelEl = host!.querySelector(`[data-slider-val="${prop}"]`);
        if (labelEl) labelEl.textContent = `${val}px`;
        upsertStyleEdit(variantId, target, prop, val);
      });
    });

    host.querySelector('[data-ins="close"]')?.addEventListener('click', () => {
      selectedTarget = null;
      render();
      postConfigToAllFrames();
    });

    host.querySelector('[data-ins="hide"]')?.addEventListener('click', () => {
      selectedTarget = null;
      const context = captureContextSnapshot();
      commitPatchMutation((p) => {
        p.edits.push({
          id: `edit-${Date.now().toString(36)}`,
          variantId,
          ...(target.slot ? { slot: target.slot } : {}),
          selector: target.selector,
          kind: 'visibility',
          from: 'visible',
          to: 'hidden',
          timestamp: new Date().toISOString(),
          context,
        });
      });
    });

    const reorderBy = (delta: number) => {
      const nextIdx = Math.max(0, Math.min(target.siblingCount - 1, target.siblingIndex + delta));
      if (nextIdx === target.siblingIndex) return;
      const context = captureContextSnapshot();
      commitPatchMutation((p) => {
        p.edits.push({
          id: `edit-${Date.now().toString(36)}`,
          variantId,
          ...(target.slot ? { slot: target.slot } : {}),
          selector: target.selector,
          kind: 'reorder',
          from: String(target.siblingIndex),
          to: String(nextIdx),
          timestamp: new Date().toISOString(),
          context,
        });
      });
      selectedTarget = {
        variantId,
        target: { ...target, siblingIndex: nextIdx },
      };
      render();
    };

    host.querySelector('[data-ins="move-prev"]')?.addEventListener('click', () => reorderBy(-1));
    host.querySelector('[data-ins="move-next"]')?.addEventListener('click', () => reorderBy(1));

    host.querySelector<HTMLSelectElement>('[data-ins="move-zone"]')?.addEventListener('change', (ev) => {
      const nextZone = (ev.target as HTMLSelectElement).value;
      if (!nextZone || nextZone === target.currentZone) return;
      const context = captureContextSnapshot();
      commitPatchMutation((p) => {
        p.edits.push({
          id: `edit-${Date.now().toString(36)}`,
          variantId,
          ...(target.slot ? { slot: target.slot } : {}),
          selector: target.selector,
          kind: 'moveZone',
          from: target.currentZone ?? '',
          to: nextZone,
          timestamp: new Date().toISOString(),
          context,
        });
      });
      selectedTarget = {
        variantId,
        target: { ...target, currentZone: nextZone },
      };
      render();
    });

    host.querySelector('[data-ins="pin-here"]')?.addEventListener('click', () => {
      pendingPin = {
        variantId,
        slot: target.slot,
        selector: target.selector,
        x: 50,
        y: 25,
      };
      renderPinDialog();
    });
  }

  function renderDrawer(shell: HTMLElement): void {
    let host = shell.querySelector('[data-od-drawer-host]') as HTMLElement | null;
    if (!drawerOpen || !session) {
      host?.remove();
      return;
    }
    if (!host) {
      host = document.createElement('div');
      host.className = 'od-drawer';
      host.setAttribute('data-od-drawer-host', '1');
      shell.appendChild(host);
    }

    const editsHtml =
      session.patch.edits.length === 0
        ? '<div style="color:var(--od-muted);font-size:11px;">暂无微调记录。</div>'
        : session.patch.edits
            .map((e) => {
              const ctxTag = formatContextShort(e.context);
              return `
          <div class="od-drawer-item">
            <span>
              <strong>[${escapeHtml(e.variantId)}]</strong>
              <code>${escapeHtml(e.slot ? `[data-slot="${e.slot}"]` : e.selector)}</code>
              · ${escapeHtml(e.prop ? `${e.kind}.${e.prop}` : e.kind)}:
              ${escapeHtml(e.from)} → <strong>${escapeHtml(e.to)}</strong>
              ${ctxTag ? `<span class="od-badge">${escapeHtml(ctxTag)}</span>` : ''}
            </span>
            <button type="button" class="od-btn is-outline" data-remove-edit="${escapeAttr(e.id)}">
              ${e.kind === 'visibility' && e.to === 'hidden' ? '恢复显示' : '移除'}
            </button>
          </div>
        `;
            })
            .join('');

    const commentsHtml =
      session.patch.comments.length === 0
        ? '<div style="color:var(--od-muted);font-size:11px;">暂无批注针。</div>'
        : session.patch.comments
            .map((c, idx) => {
              const ctxTag = formatContextShort(c.context);
              return `
          <div class="od-drawer-item">
            <span>
              <strong>#${idx + 1} [${escapeHtml(c.variantId)}]</strong>
              ${c.slot ? `<code>[data-slot="${escapeHtml(c.slot)}"]</code> ` : ''}
              ${escapeHtml(c.text)}
              ${ctxTag ? `<span class="od-badge">${escapeHtml(ctxTag)}</span>` : ''}
              ${c.resolved ? '<span class="od-badge is-ok">已解决</span>' : '<span class="od-badge is-warn">待处理</span>'}
            </span>
            <span style="display:inline-flex;gap:4px;">
              <button type="button" class="od-btn is-outline" data-toggle-comment="${escapeAttr(c.id)}">${c.resolved ? '重新打开' : '标为已解决'}</button>
              <button type="button" class="od-btn is-danger" data-delete-comment="${escapeAttr(c.id)}">删除</button>
            </span>
          </div>
        `;
            })
            .join('');

    host.innerHTML = `
      <div class="od-bar-row">
        <strong>变更与批注 (${session.patch.edits.length} 条编辑 / ${session.patch.comments.length} 条批注)</strong>
        <span class="od-spacer"></span>
        <button type="button" class="od-btn is-outline" data-drawer="toggle-raw">${rawPatchOpen ? '收起 JSON' : '查看 Patch JSON'}</button>
        <button type="button" class="od-btn" data-drawer="close">关闭</button>
      </div>
      ${editsHtml}
      ${commentsHtml}
      ${rawPatchOpen ? `<pre class="od-pre">${escapeHtml(JSON.stringify(session.patch, null, 2))}</pre>` : ''}
    `;

    host.querySelector('[data-drawer="close"]')?.addEventListener('click', () => {
      drawerOpen = false;
      render();
    });
    host.querySelector('[data-drawer="toggle-raw"]')?.addEventListener('click', () => {
      rawPatchOpen = !rawPatchOpen;
      render();
    });
    host.querySelectorAll<HTMLButtonElement>('[data-remove-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const eid = btn.getAttribute('data-remove-edit');
        commitPatchMutation((p) => {
          p.edits = p.edits.filter((e) => e.id !== eid);
        });
      });
    });
    host.querySelectorAll<HTMLButtonElement>('[data-toggle-comment]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.getAttribute('data-toggle-comment');
        commitPatchMutation((p) => {
          p.comments = p.comments.map((c) =>
            c.id === cid ? { ...c, resolved: !c.resolved, updatedAt: new Date().toISOString() } : c,
          );
        });
      });
    });
    host.querySelectorAll<HTMLButtonElement>('[data-delete-comment]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.getAttribute('data-delete-comment');
        commitPatchMutation((p) => {
          p.comments = p.comments.filter((c) => c.id !== cid);
        });
      });
    });
  }

  function renderPinDialog(): void {
    let backdrop = document.getElementById('od-pin-dialog-backdrop');
    if (!pendingPin) {
      renderedPinRef = null;
      backdrop?.remove();
      return;
    }
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'od-pin-dialog-backdrop';
      backdrop.className = 'od-dialog-backdrop';
      document.body.appendChild(backdrop);
    }
    if (renderedPinRef === pendingPin && backdrop.querySelector('#od-pin-textarea')) {
      backdrop.querySelector('.od-dialog')?.setAttribute('data-theme', resolvedTheme());
      return;
    }
    renderedPinRef = pendingPin;
    backdrop.innerHTML = `
      <div class="od-dialog" data-theme="${resolvedTheme()}">
        <strong>添加批注 — [${escapeHtml(pendingPin.variantId)}]</strong>
        <div style="font-size:11px;color:var(--od-muted);">${escapeHtml(pendingPin.slot ? `[data-slot="${pendingPin.slot}"]` : pendingPin.selector)}</div>
        <textarea class="od-textarea" id="od-pin-textarea" placeholder="输入希望 Agent 修改的具体意见…"></textarea>
        <div style="display:flex;justify-content:flex-end;gap:6px;">
          <button type="button" class="od-btn is-outline" data-pin-dlg="cancel">取消</button>
          <button type="button" class="od-btn is-primary" data-pin-dlg="save">保存批注</button>
        </div>
      </div>
    `;
    const closeDialog = () => {
      pendingPin = null;
      renderPinDialog();
    };
    const textarea = backdrop.querySelector<HTMLTextAreaElement>('#od-pin-textarea');
    textarea?.focus();
    backdrop.onclick = (ev) => {
      if (ev.target === backdrop) closeDialog();
    };
    textarea?.addEventListener('keydown', (ke) => {
      if (ke.key === 'Escape') {
        ke.preventDefault();
        closeDialog();
      }
    });
    backdrop.querySelector('[data-pin-dlg="cancel"]')?.addEventListener('click', closeDialog);
    backdrop.querySelector('[data-pin-dlg="save"]')?.addEventListener('click', () => {
      const text = textarea?.value.trim() ?? '';
      if (!text || !pendingPin) return;
      const pin = pendingPin;
      pendingPin = null;
      pinMode = false;
      const now = new Date().toISOString();
      const context = captureContextSnapshot();
      commitPatchMutation((p) => {
        p.comments.push({
          id: `cmt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          variantId: pin.variantId,
          ...(pin.slot ? { slot: pin.slot } : {}),
          selector: pin.selector,
          x: pin.x,
          y: pin.y,
          text,
          resolved: false,
          createdAt: now,
          updatedAt: now,
          context,
        });
      });
      renderPinDialog();
    });
  }

  function bindTopbarEvents(topbar: HTMLElement): void {
    topbar.querySelector('[data-action="refresh-session"]')?.addEventListener('click', () => {
      void refreshSession({ manual: true });
    });

    const switchSelect = topbar.querySelector<HTMLSelectElement>('[data-action="switch-session"]');
    switchSelect?.addEventListener('change', async (ev) => {
      const nextId = (ev.target as HTMLSelectElement).value;
      if (!nextId) return;
      if (nextId === session?.id) {
        switchRequestSeq += 1;
        return;
      }
      const reqSeq = ++switchRequestSeq;
      const startEpoch = sessionEpoch;
      try {
        const loaded = await bridge.loadSession(nextId);
        if (reqSeq !== switchRequestSeq || sessionEpoch !== startEpoch) return;
        applySession(loaded.session, loaded.sessions);
      } catch (err) {
        if (reqSeq === switchRequestSeq && sessionEpoch === startEpoch) {
          showToast(`切换会话失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
    switchSelect?.addEventListener('blur', () => {
      if (sessionSwitcherDirty) {
        syncSessionSwitcherDom();
      }
    });

    topbar.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        mode = btn.getAttribute('data-mode') === 'inspect' ? 'inspect' : 'preview';
        if (mode === 'preview') {
          pinMode = false;
          selectedTarget = null;
        }
        render();
        postConfigToAllFrames();
      });
    });

    topbar.querySelector('[data-action="toggle-controls"]')?.addEventListener('click', () => {
      controlsOpen = !controlsOpen;
      render();
    });

    topbar.querySelector('[data-action="toggle-metrics"]')?.addEventListener('click', () => {
      metricsOpen = !metricsOpen;
      render();
    });

    topbar.querySelector('[data-action="toggle-pin"]')?.addEventListener('click', () => {
      pinMode = !pinMode;
      render();
      postConfigToAllFrames();
    });

    topbar.querySelectorAll<HTMLButtonElement>('[data-layout]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = btn.getAttribute('data-layout');
        layout = val === 'side-by-side' ? 'side-by-side' : val === 'focus' ? 'focus' : 'stream';
        render();
        postConfigToAllFrames();
      });
    });

    topbar.querySelectorAll<HTMLButtonElement>('[data-width]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const w = btn.getAttribute('data-width') as ViewportWidthPreset;
        commitPatchMutation((p) => {
          p.activeWidth = w;
        }, { recordHistory: false });
      });
    });

    topbar.querySelectorAll<HTMLButtonElement>('[data-theme-choice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = btn.getAttribute('data-theme-choice') as ThemeMode;
        commitPatchMutation((p) => {
          p.activeTheme = t;
        }, { recordHistory: false });
      });
    });

    topbar.querySelectorAll<HTMLButtonElement>('[data-ctrl-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.getAttribute('data-ctrl-toggle')!;
        commitPatchMutation((p) => {
          p.activeControls = { ...p.activeControls, [cid]: !(p.activeControls[cid] === true) };
        }, { recordHistory: false });
      });
    });

    topbar.querySelectorAll<HTMLButtonElement>('[data-ctrl-seg]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.getAttribute('data-ctrl-seg')!;
        const val = btn.getAttribute('data-ctrl-val')!;
        commitPatchMutation((p) => {
          p.activeControls = { ...p.activeControls, [cid]: val };
        }, { recordHistory: false });
      });
    });

    topbar.querySelector('[data-action="undo"]')?.addEventListener('click', undo);
    topbar.querySelector('[data-action="redo"]')?.addEventListener('click', redo);
    topbar.querySelector('[data-action="toggle-drawer"]')?.addEventListener('click', () => {
      drawerOpen = !drawerOpen;
      render();
    });

    topbar.querySelector('[data-action="export-html"]')?.addEventListener('click', () => {
      if (!session) return;
      session.patch.metrics = computeFullMetrics();
      const html = buildStandaloneHtmlFromCurrentDocument(session);
      window.__OMNIDESIGN_LAST_EXPORT__ = html;
      try {
        const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${session.id}.html`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } catch {
        // Blob download may be ignored in restricted iframes; window.__OMNIDESIGN_LAST_EXPORT__ remains set.
      }
      showToast(`已生成自包含静态 HTML (${session.id}.html)`);
    });

    topbar.querySelector('[data-action="attach-context"]')?.addEventListener('click', async () => {
      if (!session) return;
      session.patch.metrics = computeFullMetrics();
      try {
        await bridge.updateModelContext(session, session.patch);
        showToast('已附加变更摘要到下条消息');
      } catch (err) {
        showToast(`附加失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    topbar.querySelector('[data-action="send-message"]')?.addEventListener('click', async () => {
      if (!session) return;
      session.patch.metrics = computeFullMetrics();
      try {
        await bridge.sendMessage(session, session.patch);
        showToast('已发给助手同步');
      } catch (err) {
        showToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    topbar.querySelector('[data-action="copy-prompt"]')?.addEventListener('click', async () => {
      if (!session) return;
      const prompt = `请调用 omnidesign_get_patch 读取 ${session.id}`;
      const ok = await bridge.copyText(prompt);
      showToast(ok ? `已复制口令: ${prompt}` : `请手动复制口令: ${prompt}`);
    });

    topbar.querySelector('[data-action="submit-review"]')?.addEventListener('click', async () => {
      if (!session) return;
      const submittedId = session.id;
      session.patch.metrics = computeFullMetrics();
      try {
        await bridge.submitReview(submittedId, session.patch);
        waitingSessionIds = waitingSessionIds.filter((id) => id !== submittedId);
        render();
        showToast('已提交评审结果给当前会话');
      } catch (err) {
        showToast(`提交评审失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    topbar.querySelector('[data-action="copy-patch-json"]')?.addEventListener('click', async () => {
      if (!session) return;
      session.patch.metrics = computeFullMetrics();
      const ok = await bridge.copyText(JSON.stringify(session.patch, null, 2));
      showToast(ok ? '已复制 DesignPatch JSON' : '复制受阻，请在变更抽屉查看 JSON');
    });
  }

  // Receive iframe telemetry and inspector events.
  window.addEventListener('message', (ev) => {
    const msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.type !== 'string' || !msg.type.startsWith('od:')) return;

    if (typeof msg.variantId === 'string') {
      const expectedWin = variantFrames.get(msg.variantId)?.contentWindow;
      if (!expectedWin || ev.source !== expectedWin) return;
    } else {
      const knownSource = Array.from(variantFrames.values()).some((f) => f.contentWindow === ev.source);
      if (!knownSource) return;
    }

    if (msg.type === 'od:ready' && typeof msg.variantId === 'string') {
      postConfigToAllFrames();
      return;
    }

    if (msg.type === 'od:metrics' && typeof msg.variantId === 'string') {
      const m = msg.metrics as Omit<VariantMetrics, 'deltaPct' | 'measuredAt' | 'label'> | undefined;
      if (!m || m.widthPx <= 0) {
        return;
      }
      const vid = msg.variantId;
      const iframe = variantFrames.get(vid);
      const rawHeight =
        typeof msg.contentHeight === 'number' && Number.isFinite(msg.contentHeight)
          ? msg.contentHeight
          : 120;
      const targetPx = Math.max(80, Math.ceil(rawHeight));
      let st = frameHeightStates.get(vid);
      if (!st || Math.abs(st.lastWidthPx - m.widthPx) > 1) {
        st = {
          lastWidthPx: m.widthPx,
          lastAppliedPx: 0,
          clamped: null,
          blockedHeight: 0,
          grows: 0,
          probe: null,
        };
        frameHeightStates.set(vid, st);
        if (variantAlerts.get(vid)?.kind === 'warn') {
          variantAlerts.delete(vid);
        }
        syncVariantCardAlert(vid);
      }

      // A slowing animation can match the partial step by chance. A viewport
      // loop keeps the same overflow after both the partial and the full step.
      const overflow = targetPx - st.lastAppliedPx;
      const previous = st.clamped;
      const followsFrame = msg.frameHeight === st.lastAppliedPx && overflow > 0;
      const matched = followsFrame && st.probe?.overflow === overflow ? st.probe.step : null;
      st.probe = null;
      st.grows = followsFrame ? st.grows + 1 : 0;
      let next = targetPx;
      if (targetPx > MAX_FRAME_HEIGHT) {
        st.clamped = 'limit';
        next = MAX_FRAME_HEIGHT;
      } else if (matched === 'full' || (previous === 'feedback' && targetPx === st.blockedHeight)) {
        st.clamped = 'feedback';
        next = st.lastAppliedPx;
      } else {
        st.clamped = null;
        if (matched === 'partial') {
          st.probe = { overflow, step: 'full' };
        } else if (st.grows >= 5) {
          st.probe = { overflow, step: 'partial' };
          next = overflow === 1 ? Math.min(MAX_FRAME_HEIGHT, targetPx + 1) : st.lastAppliedPx + Math.floor(overflow / 2);
          st.grows = 0;
        }
      }
      st.blockedHeight = st.clamped ? targetPx : 0;
      if (iframe && next !== st.lastAppliedPx) {
        st.lastAppliedPx = next;
        iframe.style.height = `${next}px`;
      }
      if (previous !== st.clamped) {
        if (variantAlerts.get(vid)?.kind === 'warn') variantAlerts.delete(vid);
        if (st.clamped && !variantAlerts.has(vid)) {
          variantAlerts.set(vid, { kind: 'warn', message: st.clamped === 'limit'
            ? `内容高度超过 ${MAX_FRAME_HEIGHT}px 安全上限（已锁定在 ${next}px）。`
            : `检测到视口高度反馈循环（已锁定在 ${next}px）。请勿在设计稿根容器使用 vh / dvh / calc(100vh...) 高度。` });
        }
        syncVariantCardAlert(vid);
      }

      liveMetrics.set(vid, m);
      renderMetricsSection();
      return;
    }

    if (msg.type === 'od:wheel') {
      const rawDx = typeof msg.deltaX === 'number' && Number.isFinite(msg.deltaX) ? msg.deltaX : 0;
      const rawDy = typeof msg.deltaY === 'number' && Number.isFinite(msg.deltaY) ? msg.deltaY : 0;
      const deltaMode = typeof msg.deltaMode === 'number' ? msg.deltaMode : 0;
      const scale = deltaMode === 1 ? 32 : deltaMode === 2 ? Math.max(window.innerHeight, 300) : 1;
      const dx = rawDx * scale;
      const dy = rawDy * scale;
      const stageHost = rootEl.querySelector('.od-stage') as HTMLElement | null;
      let consumedX = false;
      if (dx !== 0 && stageHost && stageHost.scrollWidth > stageHost.clientWidth + 1) {
        stageHost.scrollLeft += dx;
        consumedX = true;
      }
      if (dy !== 0 || (dx !== 0 && !consumedX)) {
        window.scrollBy({ top: dy, left: consumedX ? 0 : dx, behavior: 'auto' });
      }
      return;
    }

    if (msg.type === 'od:runtime-error' && typeof msg.variantId === 'string') {
      const rawMessage = typeof msg.message === 'string' && msg.message.trim()
        ? msg.message.trim().slice(0, 300)
        : 'Unknown runtime error';
      variantAlerts.set(msg.variantId, {
        kind: 'error',
        message: `运行异常：${rawMessage}`,
      });
      syncVariantCardAlert(msg.variantId);
      return;
    }

    if (msg.type === 'od:select' && typeof msg.variantId === 'string' && msg.target) {
      selectedTarget = { variantId: msg.variantId, target: msg.target as InspectorTarget };
      render();
      postConfigToAllFrames();
      return;
    }

    if (msg.type === 'od:reselect' && typeof msg.variantId === 'string' && msg.target) {
      if (selectedTarget && selectedTarget.variantId === msg.variantId) {
        selectedTarget = { variantId: msg.variantId, target: msg.target as InspectorTarget };
        render();
      }
      return;
    }

    if (msg.type === 'od:inline-text' && typeof msg.variantId === 'string') {
      const context = captureContextSnapshot();
      commitPatchMutation((p) => {
        p.edits.push({
          id: `edit-${Date.now().toString(36)}`,
          variantId: msg.variantId as string,
          ...(typeof msg.slot === 'string' ? { slot: msg.slot } : {}),
          selector: String(msg.selector ?? ''),
          kind: 'text',
          from: String(msg.from ?? ''),
          to: String(msg.to ?? ''),
          timestamp: new Date().toISOString(),
          context,
        });
      });
      return;
    }

    if (msg.type === 'od:pin-request' && typeof msg.variantId === 'string') {
      pendingPin = {
        variantId: msg.variantId,
        slot: typeof msg.slot === 'string' ? msg.slot : undefined,
        selector: String(msg.selector ?? 'canvas'),
        x: Number(msg.x ?? 50),
        y: Number(msg.y ?? 50),
      };
      renderPinDialog();
      return;
    }

    if (msg.type === 'od:pin-click' && typeof msg.commentId === 'string') {
      drawerOpen = true;
      render();
      return;
    }

    if (msg.type === 'od:copy' && typeof msg.text === 'string') {
      void bridge.copyText(msg.text).then((ok) => {
        showToast(ok ? '已复制到剪贴板' : '已触发复制反馈（宿主沙箱限制直接写入剪贴板）');
      });
    }
  });

  window.addEventListener('keydown', (ev) => {
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLInputElement ||
      activeEl instanceof HTMLTextAreaElement ||
      activeEl instanceof HTMLSelectElement ||
      (activeEl instanceof HTMLElement && activeEl.isContentEditable)
    ) {
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'z') {
      ev.preventDefault();
      if (ev.shiftKey) redo();
      else undo();
      return;
    }
    if (
      layout === 'focus' &&
      !pendingPin &&
      !ev.metaKey &&
      !ev.ctrlKey &&
      !ev.altKey &&
      session &&
      session.variants.length > 1 &&
      (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')
    ) {
      const curIdx = session.variants.findIndex((v) => v.id === focusedVariantId);
      const baseIdx = curIdx >= 0 ? curIdx : 0;
      const delta = ev.key === 'ArrowLeft' ? -1 : 1;
      const nextIdx = (baseIdx + delta + session.variants.length) % session.variants.length;
      focusedVariantId = session.variants[nextIdx].id;
      ev.preventDefault();
      render();
      postConfigToAllFrames();
    }
  });

  render();

  const startSyncWatchers = () => {
    if (syncPollTimer !== null || typeof bridge.checkRevision !== 'function') return;
    const rawPoll = typeof window.__OMNIDESIGN_POLL_MS__ === 'number' && Number.isFinite(window.__OMNIDESIGN_POLL_MS__)
      ? Math.max(100, window.__OMNIDESIGN_POLL_MS__)
      : 2500;
    const triggerCheck = () => {
      void checkForRemoteUpdates();
    };
    window.addEventListener('focus', triggerCheck);
    const onVisChange = () => {
      if (document.visibilityState === 'visible') triggerCheck();
    };
    document.addEventListener('visibilitychange', onVisChange);
    syncPollTimer = window.setInterval(triggerCheck, rawPoll);
    const cleanup = () => {
      if (syncPollTimer !== null) {
        window.clearInterval(syncPollTimer);
        syncPollTimer = null;
      }
      window.removeEventListener('focus', triggerCheck);
      document.removeEventListener('visibilitychange', onVisChange);
    };
    window.addEventListener('pagehide', cleanup, { once: true });
    window.addEventListener('beforeunload', cleanup, { once: true });
  };

  void bridge
    .connect({
      onSession: (next, list) => applySession(next, list),
      onSessionList: (list) => {
        sessions = list;
        if (!session) render();
        else syncSessionSwitcherDom();
      },
      onTheme: (nextTheme) => {
        hostTheme = nextTheme;
        render();
        postConfigToAllFrames();
      },
      onReviewWaiting: (ids) => {
        waitingSessionIds = Array.isArray(ids) ? ids : [];
        render();
      },
      onCapabilities: (nextCaps) => {
        caps = nextCaps;
        render();
      },
    })
    .then(() => {
      startSyncWatchers();
    })
    .catch(() => {
      // Standalone or pre-host fallback already rendered cleanly.
    });
}

function formatContextShort(ctx?: DesignContextSnapshot): string {
  if (!ctx) return '';
  const w = ctx.width === 'fluid' ? '自适应' : `${ctx.width}px`;
  const t = ctx.theme === 'dark' ? '暗色' : ctx.theme === 'light' ? '浅色' : '跟随';
  return `${w} · ${t}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/([^\w-])/g, '\\$1');
}

if (typeof document !== 'undefined') {
  const mountNode = document.getElementById('od-app');
  if (mountNode) {
    mountOmniDesignApp(mountNode);
  }
}
