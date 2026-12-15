import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire as nodeCreateRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createCdpChromiumDriver,
  findChromiumExecutable,
  type PlaywrightBrowserLike,
  type PlaywrightChromiumLike,
  type PlaywrightFrameLike,
  type PlaywrightLocatorLike,
  type PlaywrightPageLike,
} from './cdp-driver.js';
import {
  OmniDesignValidationError,
  VALID_WIDTHS,
  type DesignSession,
  type ViewportWidthPreset,
} from './schema.js';

export const VERIFY_STRICT_CSP =
  "default-src 'none'; frame-src 'none'; child-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:";

export type VerifyTheme = 'light' | 'dark';

export interface VerifyIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  variantId?: string;
  width?: ViewportWidthPreset;
  theme?: VerifyTheme;
}

export interface VerifyVariantProbe {
  variantId: string;
  widthPx: number;
  heightPx: number;
  horizontalOverflowPx: number;
  interactiveButtonCount: number;
}

export interface VerifyMatrixEntry {
  width: ViewportWidthPreset;
  theme: VerifyTheme;
  viewportWidthPx: number;
  topbarHeightPx: number;
  topbarWrapped: boolean;
  stageHorizontalOverflowPx: number;
  dialogBgAlpha: number;
  variants: VerifyVariantProbe[];
}

export interface VerifySessionOptions {
  session: DesignSession;
  appHtml?: string;
  appHtmlPath?: string;
  widths?: ViewportWidthPreset[];
  themes?: VerifyTheme[];
  checkControls?: boolean;
  viewportHeight?: number;
}

export interface VerifySessionReport {
  ok: boolean;
  available: boolean;
  driver?: 'playwright' | 'cdp';
  unavailableCode?: 'PLAYWRIGHT_UNAVAILABLE' | 'STAGE_HTML_UNAVAILABLE';
  unavailableMessage?: string;
  sessionId: string;
  revision: number;
  consoleErrors: string[];
  pageErrors: string[];
  controlsTested: number;
  variantInteractionsTested: number;
  focusTabsVerified: boolean;
  matrix: VerifyMatrixEntry[];
  issues: VerifyIssue[];
  summary: string;
}

function escapeAttrSelector(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function parseColorAlpha(cssColor: string): number {
  const s = cssColor.trim().toLowerCase();
  if (!s || s === 'transparent') return 0;
  const rgbaMatch = /^rgba?\(([^)]+)\)$/.exec(s);
  if (!rgbaMatch) return 1;
  const parts = rgbaMatch[1]
    .replace(/\//g, ' ')
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 4) return 1;
  const rawAlpha = parts[3];
  if (rawAlpha.endsWith('%')) {
    const pct = Number.parseFloat(rawAlpha.slice(0, -1));
    return Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : 1;
  }
  const num = Number.parseFloat(rawAlpha);
  return Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 1;
}

function viewportWidthForPreset(preset: ViewportWidthPreset): number {
  switch (preset) {
    case '375':
      return 415;
    case '440':
      return 480;
    case '580':
      return 620;
    case '720':
      return 760;
    case 'fluid':
      return 520;
  }
}

async function loadPlaywrightChromium(): Promise<PlaywrightChromiumLike | null> {
  const tryImport = async (specifierOrUrl: string): Promise<PlaywrightChromiumLike | null> => {
    try {
      const mod = (await import(specifierOrUrl)) as { chromium?: PlaywrightChromiumLike; default?: { chromium?: PlaywrightChromiumLike } };
      const chromium = mod?.chromium ?? mod?.default?.chromium;
      if (chromium && typeof chromium.launch === 'function') {
        return chromium;
      }
    } catch {
      // Try next resolution strategy.
    }
    return null;
  };

  const envPath = process.env.OMNIDESIGN_PLAYWRIGHT_PATH?.trim();
  if (envPath) {
    const fromEnv = await tryImport(pathToFileURL(resolve(envPath)).href);
    if (fromEnv) return fromEnv;
  }

  const pkgName = 'playwright';
  const direct = await tryImport(pkgName);
  if (direct) return direct;

  const anchorCandidates = [join(process.cwd(), 'package.json'), import.meta.url];
  for (const anchor of anchorCandidates) {
    try {
      const req = nodeCreateRequire(anchor);
      const resolved = req.resolve('playwright');
      const loaded = await tryImport(pathToFileURL(resolved).href);
      if (loaded) return loaded;
    } catch {
      // Continue trying remaining anchors.
    }
  }

  return null;
}

function injectInitSession(appHtml: string, session: DesignSession): string {
  const initTag = `<script id="od-verify-init">window.__OMNIDESIGN_HOST__="standalone";window.__OMNIDESIGN_INITIAL_SESSION__=${escapeInlineJson(session)};</script>`;
  const bundleNeedle = '<script id="od-stage-bundle">';
  const idx = appHtml.indexOf(bundleNeedle);
  if (idx >= 0) {
    return `${appHtml.slice(0, idx)}${initTag}\n${appHtml.slice(idx)}`;
  }
  const bodyClose = appHtml.lastIndexOf('</body>');
  if (bodyClose >= 0) {
    return `${appHtml.slice(0, bodyClose)}${initTag}\n${appHtml.slice(bodyClose)}`;
  }
  return `${appHtml}\n${initTag}`;
}

function normalizeVerifyWidths(widths?: ViewportWidthPreset[]): ViewportWidthPreset[] {
  if (widths === undefined) return ['440', '580'];
  if (!Array.isArray(widths) || widths.length === 0) {
    throw new OmniDesignValidationError('INVALID_INPUT', 'widths must be a non-empty array');
  }
  const out: ViewportWidthPreset[] = [];
  for (const w of widths) {
    if (!VALID_WIDTHS.includes(w)) {
      throw new OmniDesignValidationError('INVALID_INPUT', `widths entry must be one of: ${VALID_WIDTHS.join(', ')}`);
    }
    if (!out.includes(w)) out.push(w);
  }
  return out;
}

function normalizeVerifyThemes(themes?: VerifyTheme[]): VerifyTheme[] {
  if (themes === undefined) return ['light', 'dark'];
  if (!Array.isArray(themes) || themes.length === 0) {
    throw new OmniDesignValidationError('INVALID_INPUT', 'themes must be a non-empty array');
  }
  const out: VerifyTheme[] = [];
  for (const t of themes) {
    if (t !== 'light' && t !== 'dark') {
      throw new OmniDesignValidationError('INVALID_INPUT', 'themes entry must be "light" or "dark"');
    }
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

function buildVerifySummary(report: Omit<VerifySessionReport, 'summary'>): string {
  if (!report.available) {
    return `## OmniDesign 视觉冒烟检查 — ${report.sessionId} (未执行)\n- 状态: 不可用 (${report.unavailableCode}): ${report.unavailableMessage ?? '缺少运行环境'}`;
  }
  const lines: string[] = [];
  const errCount = report.issues.filter((i) => i.severity === 'error').length;
  lines.push(
    `## OmniDesign 视觉冒烟检查 — ${report.sessionId} (r${report.revision}): ${report.ok ? 'PASS' : `FAIL (${errCount} 项错误)`}`,
  );
  lines.push(
    `- 矩阵组合: ${report.matrix.length} 组 | 驱动: ${report.driver ?? 'unknown'} | 控制台错误: ${report.consoleErrors.length} | 页面异常: ${report.pageErrors.length} | 控件巡检: ${report.controlsTested} 次 | 变体交互冒烟: ${report.variantInteractionsTested} 次${report.focusTabsVerified ? ' | 聚焦切屏: 已验证' : ''}`,
  );
  for (const entry of report.matrix) {
    const vDesc = entry.variants
      .map(
        (v) =>
          `${v.variantId}:${v.widthPx}×${v.heightPx}px${v.horizontalOverflowPx > 0 ? `(溢出+${v.horizontalOverflowPx}px)` : ''}`,
      )
      .join(', ');
    lines.push(
      `- [${entry.width === 'fluid' ? '自适应' : `${entry.width}px`} / ${entry.theme}] topbar=${entry.topbarHeightPx}px${entry.topbarWrapped ? '(换行!)' : ''}, 舞台溢出=${entry.stageHorizontalOverflowPx}px, 对话框不透明度=${entry.dialogBgAlpha.toFixed(2)} | ${vDesc}`,
    );
  }
  if (report.issues.length > 0) {
    lines.push('');
    lines.push('### 发现的问题');
    for (const issue of report.issues) {
      lines.push(`- [${issue.severity.toUpperCase()} ${issue.code}] ${issue.message}`);
    }
  }
  return lines.join('\n');
}

export async function verifySessionStage(options: VerifySessionOptions): Promise<VerifySessionReport> {
  const { session } = options;
  const widths = normalizeVerifyWidths(options.widths);
  const themes = normalizeVerifyThemes(options.themes);
  const viewportHeight =
    typeof options.viewportHeight === 'number' && Number.isFinite(options.viewportHeight)
      ? Math.max(400, Math.round(options.viewportHeight))
      : 900;

  let appHtml = typeof options.appHtml === 'string' ? options.appHtml : '';
  if (!appHtml && options.appHtmlPath) {
    try {
      appHtml = await readFile(options.appHtmlPath, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const base: Omit<VerifySessionReport, 'summary'> = {
        ok: false,
        available: false,
        unavailableCode: 'STAGE_HTML_UNAVAILABLE',
        unavailableMessage: `Cannot read stage UI HTML at ${options.appHtmlPath}: ${msg}`,
        sessionId: session.id,
        revision: session.revision,
        consoleErrors: [],
        pageErrors: [],
        controlsTested: 0,
        variantInteractionsTested: 0,
        focusTabsVerified: false,
        matrix: [],
        issues: [],
      };
      return { ...base, summary: buildVerifySummary(base) };
    }
  }
  if (!appHtml.trim()) {
    const base: Omit<VerifySessionReport, 'summary'> = {
      ok: false,
      available: false,
      unavailableCode: 'STAGE_HTML_UNAVAILABLE',
      unavailableMessage: 'OmniDesign stage UI HTML is missing or empty',
      sessionId: session.id,
      revision: session.revision,
      consoleErrors: [],
      pageErrors: [],
      controlsTested: 0,
      variantInteractionsTested: 0,
      focusTabsVerified: false,
      matrix: [],
      issues: [],
    };
    return { ...base, summary: buildVerifySummary(base) };
  }

  const forceDriver = process.env.OMNIDESIGN_VERIFY_DRIVER?.trim().toLowerCase();
  const pwChromium = forceDriver === 'cdp' ? null : await loadPlaywrightChromium();
  const cdpExecutable = pwChromium ? null : await findChromiumExecutable();

  if (!pwChromium && !cdpExecutable) {
    const base: Omit<VerifySessionReport, 'summary'> = {
      ok: false,
      available: false,
      unavailableCode: 'PLAYWRIGHT_UNAVAILABLE',
      unavailableMessage:
        'Neither Playwright nor a local Chromium/Chrome/Edge executable could be resolved. Set OMNIDESIGN_CHROME_PATH or OMNIDESIGN_PLAYWRIGHT_PATH.',
      sessionId: session.id,
      revision: session.revision,
      consoleErrors: [],
      pageErrors: [],
      controlsTested: 0,
      variantInteractionsTested: 0,
      focusTabsVerified: false,
      matrix: [],
      issues: [],
    };
    return { ...base, summary: buildVerifySummary(base) };
  }

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const matrix: VerifyMatrixEntry[] = [];
  const issues: VerifyIssue[] = [];
  let controlsTested = 0;
  let variantInteractionsTested = 0;
  let focusTabsVerified = false;
  let activeDriver: 'playwright' | 'cdp' = 'playwright';

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const reqWidth = (url.searchParams.get('w') || widths[0]) as ViewportWidthPreset;
    const reqTheme = (url.searchParams.get('t') || themes[0]) as VerifyTheme;
    const reqLayout = url.searchParams.get('layout') === 'focus' ? 'focus' : 'stream';
    const cloned = JSON.parse(JSON.stringify(session)) as DesignSession;
    cloned.defaultLayout = reqLayout;
    cloned.patch.activeWidth = VALID_WIDTHS.includes(reqWidth) ? reqWidth : widths[0];
    cloned.patch.activeTheme = reqTheme === 'dark' ? 'dark' : 'light';
    const pageHtml = injectInitSession(appHtml, cloned);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': VERIFY_STRICT_CSP,
    });
    res.end(pageHtml);
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  let browser: PlaywrightBrowserLike | null = null;

  try {
    let launchErrorMsg = '';
    if (pwChromium) {
      try {
        browser = await pwChromium.launch({ headless: true });
        activeDriver = 'playwright';
      } catch (err) {
        launchErrorMsg = err instanceof Error ? err.message : String(err);
      }
    }
    if (!browser) {
      const exe = cdpExecutable ?? (await findChromiumExecutable());
      if (exe) {
        try {
          browser = await createCdpChromiumDriver(exe).launch({ headless: true });
          activeDriver = 'cdp';
        } catch (err) {
          const cdpMsg = err instanceof Error ? err.message : String(err);
          launchErrorMsg = launchErrorMsg ? `${launchErrorMsg}; CDP: ${cdpMsg}` : `CDP: ${cdpMsg}`;
        }
      }
    }
    if (!browser) {
      const base: Omit<VerifySessionReport, 'summary'> = {
        ok: false,
        available: false,
        unavailableCode: 'PLAYWRIGHT_UNAVAILABLE',
        unavailableMessage: `Headless Chromium launch failed (${launchErrorMsg || 'no executable found'}). Set OMNIDESIGN_CHROME_PATH or OMNIDESIGN_PLAYWRIGHT_PATH.`,
        sessionId: session.id,
        revision: session.revision,
        consoleErrors: [],
        pageErrors: [],
        controlsTested: 0,
        variantInteractionsTested: 0,
        focusTabsVerified: false,
        matrix: [],
        issues: [],
      };
      return { ...base, summary: buildVerifySummary(base) };
    }
    const page = await browser.newPage({
      viewport: { width: viewportWidthForPreset(widths[0]), height: viewportHeight },
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err?.message || String(err));
    });

    const expectedVariantIds = session.variants.map((v) => v.id);
    let didControlSweep = false;
    let didInteractionSweep = false;

    for (const width of widths) {
      const vpWidth = viewportWidthForPreset(width);
      for (const theme of themes) {
        const consoleBefore = consoleErrors.length;
        const pageErrBefore = pageErrors.length;

        await page.setViewportSize({ width: vpWidth, height: viewportHeight });
        await page.goto(`http://127.0.0.1:${port}/?w=${encodeURIComponent(width)}&t=${encodeURIComponent(theme)}&layout=stream`, {
          waitUntil: 'domcontentloaded',
        });

        await page.waitForFunction(
          (idsArg: unknown) => {
            const ids = Array.isArray(idsArg) ? (idsArg as string[]) : [];
            if (ids.length === 0) return true;
            return ids.every((id) => {
              const hasFrame = Boolean(document.querySelector(`[data-od-variant-card="${CSS.escape(id)}"] iframe`));
              const row = document.querySelector(`tr[data-od-metric-variant="${CSS.escape(id)}"]`);
              return hasFrame && row?.getAttribute('data-od-measured') === '1';
            });
          },
          expectedVariantIds,
          { timeout: 5000 },
        );

        const stageMetrics = await page.evaluate((probeTheme: string) => {
          const topbar = document.querySelector('.od-topbar') as HTMLElement | null;
          const brand = document.querySelector('.od-brand') as HTMLElement | null;
          const saveStatus = document.querySelector('[data-od-save-badge]') as HTMLElement | null;
          const topbarHeightPx = topbar ? Math.round(topbar.getBoundingClientRect().height) : 0;
          const brandHeight = brand ? brand.getBoundingClientRect().height : 0;
          const saveText = saveStatus?.textContent?.trim() ?? '';
          const saveHeight = saveStatus ? saveStatus.getBoundingClientRect().height : 0;
          const topbarWrapped =
            topbarHeightPx > 64 ||
            brandHeight > 32 ||
            (saveText.length > 0 && saveHeight > 32);

          const stageHorizontalOverflowPx = Math.max(
            0,
            Math.ceil(document.documentElement.scrollWidth - document.documentElement.clientWidth),
          );

          const probe = document.createElement('div');
          probe.className = 'od-dialog';
          probe.setAttribute('data-theme', probeTheme);
          probe.style.position = 'fixed';
          probe.style.left = '-9999px';
          probe.style.top = '0';
          document.body.appendChild(probe);
          const dialogBgColor = getComputedStyle(probe).backgroundColor;
          probe.remove();

          return { topbarHeightPx, topbarWrapped, stageHorizontalOverflowPx, dialogBgColor };
        }, theme);

        const dialogBgAlpha = parseColorAlpha(stageMetrics.dialogBgColor);
        if (stageMetrics.topbarWrapped) {
          issues.push({
            severity: 'error',
            code: 'TOPBAR_WRAP',
            message: `Topbar wrapped at ${width}/${theme} (height=${stageMetrics.topbarHeightPx}px)`,
            width,
            theme,
          });
        }
        if (stageMetrics.stageHorizontalOverflowPx > 0) {
          issues.push({
            severity: 'error',
            code: 'STAGE_OVERFLOW',
            message: `Stage horizontal overflow +${stageMetrics.stageHorizontalOverflowPx}px at ${width}/${theme}`,
            width,
            theme,
          });
        }
        if (dialogBgAlpha < 0.85) {
          issues.push({
            severity: 'error',
            code: 'DIALOG_TRANSPARENT',
            message: `Pin dialog background alpha ${dialogBgAlpha.toFixed(2)} < 0.85 at ${width}/${theme}`,
            width,
            theme,
          });
        }

        const readVariantFrames = async (): Promise<Map<string, VerifyVariantProbe>> => {
          const map = new Map<string, VerifyVariantProbe>();
          for (const frame of page.frames()) {
            try {
              const probed = await frame.evaluate(() => {
                const vid = (window as unknown as { __OMNIDESIGN_VARIANT_ID__?: unknown }).__OMNIDESIGN_VARIANT_ID__;
                if (typeof vid !== 'string') return null;
                const root = (document.getElementById('__od-root') as HTMLElement | null) || document.body;
                if (!root) return null;
                const widthPx = Math.round(window.innerWidth);
                const rectH = Math.ceil(root.getBoundingClientRect().height);
                const heightPx = Math.max(rectH, root.scrollHeight);
                const rootOv = Math.ceil(root.scrollWidth - root.clientWidth);
                const bodyOv = Math.ceil(document.body.scrollWidth - document.body.clientWidth);
                const horizontalOverflowPx = Math.max(0, rootOv, bodyOv);
                const interactiveButtonCount = root.querySelectorAll('button:not(:disabled), [role="tab"], summary').length;
                return { variantId: vid, widthPx, heightPx, horizontalOverflowPx, interactiveButtonCount };
              });
              if (probed && expectedVariantIds.includes(probed.variantId)) {
                map.set(probed.variantId, probed);
              }
            } catch {
              // Skip detached or inaccessible intermediate frame.
            }
          }
          return map;
        };

        const readCardFlags = async (): Promise<
          Map<string, { clamped: boolean; runtimeError: boolean; alertText: string }>
        > => {
          const rows = await page.evaluate((idsArg: unknown) => {
            const ids = Array.isArray(idsArg) ? (idsArg as string[]) : [];
            const out: Array<{ id: string; clamped: boolean; runtimeError: boolean; alertText: string }> = [];
            for (const id of ids) {
              const card = document.querySelector(`[data-od-variant-card="${CSS.escape(id)}"]`);
              if (!card) continue;
              const clamped = card.getAttribute('data-od-height-clamped') === '1';
              const runtimeError = card.getAttribute('data-od-runtime-error') === '1';
              const alertText = card.querySelector('[data-od-variant-alert]')?.textContent?.trim() ?? '';
              out.push({ id, clamped, runtimeError, alertText });
            }
            return out;
          }, expectedVariantIds);
          const map = new Map<string, { clamped: boolean; runtimeError: boolean; alertText: string }>();
          for (const row of rows) {
            map.set(row.id, { clamped: row.clamped, runtimeError: row.runtimeError, alertText: row.alertText });
          }
          return map;
        };

        const frameProbes = await readVariantFrames();
        await page.waitForTimeout(220);
        let prevProbes = frameProbes;
        let frameProbesRecheck = await readVariantFrames();
        let cardFlags = await readCardFlags();
        const stillGrowing = new Set<string>();
        const hasGrowingUnclamped = (
          prev: Map<string, VerifyVariantProbe>,
          curr: Map<string, VerifyVariantProbe>,
          flags: Map<string, { clamped: boolean; runtimeError: boolean; alertText: string }>,
        ): boolean => {
          stillGrowing.clear();
          for (const vid of expectedVariantIds) {
            if (flags.get(vid)?.clamped) continue;
            const a = prev.get(vid);
            const b = curr.get(vid);
            if (a && b && b.heightPx - a.heightPx > 2) {
              stillGrowing.add(vid);
            }
          }
          return stillGrowing.size > 0;
        };
        for (let step = 0; step < 6 && hasGrowingUnclamped(prevProbes, frameProbesRecheck, cardFlags); step += 1) {
          await page.waitForTimeout(130);
          prevProbes = frameProbesRecheck;
          frameProbesRecheck = await readVariantFrames();
          cardFlags = await readCardFlags();
        }
        hasGrowingUnclamped(prevProbes, frameProbesRecheck, cardFlags);

        const variants: VerifyVariantProbe[] = [];
        for (const vid of expectedVariantIds) {
          const probe = frameProbes.get(vid);
          const recheck = frameProbesRecheck.get(vid);
          const flag = cardFlags.get(vid);
          if (!probe || probe.heightPx <= 0) {
            issues.push({
              severity: 'error',
              code: 'VARIANT_ZERO_HEIGHT',
              message: `Variant "${vid}" rendered with height=${probe?.heightPx ?? 0}px at ${width}/${theme}`,
              variantId: vid,
              width,
              theme,
            });
            variants.push(
              probe ?? { variantId: vid, widthPx: 0, heightPx: 0, horizontalOverflowPx: 0, interactiveButtonCount: 0 },
            );
            continue;
          }
          const latestHeight = recheck?.heightPx ?? probe.heightPx;
          if (flag?.clamped || probe.heightPx > 12000 || latestHeight > 12000 || stillGrowing.has(vid)) {
            issues.push({
              severity: 'error',
              code: 'VARIANT_HEIGHT_RUNAWAY',
              message: flag?.clamped
                ? `Variant "${vid}" tripped height runaway circuit breaker (${probe.heightPx}px -> ${latestHeight}px) at ${width}/${theme} — avoid vh/dvh heights inside variant iframes`
                : `Variant "${vid}" height grew continuously without settling (${probe.heightPx}px -> ${latestHeight}px) at ${width}/${theme} — avoid vh/dvh heights inside variant iframes`,
              variantId: vid,
              width,
              theme,
            });
          }
          if (flag?.runtimeError) {
            issues.push({
              severity: 'error',
              code: 'VARIANT_RUNTIME_ERROR',
              message: `Variant "${vid}" reported runtime error at ${width}/${theme}: ${flag.alertText || 'uncaught exception'}`,
              variantId: vid,
              width,
              theme,
            });
          }
          const overflowPx = Math.max(probe.horizontalOverflowPx, recheck?.horizontalOverflowPx ?? 0);
          if (overflowPx > 0) {
            issues.push({
              severity: 'error',
              code: 'VARIANT_OVERFLOW',
              message: `Variant "${vid}" overflowed horizontally by +${overflowPx}px at ${width}/${theme}`,
              variantId: vid,
              width,
              theme,
            });
          }
          variants.push(recheck ?? probe);
        }

        if (consoleErrors.length > consoleBefore) {
          issues.push({
            severity: 'error',
            code: 'CONSOLE_ERROR',
            message: `Console error(s) at ${width}/${theme}: ${consoleErrors.slice(consoleBefore).join(' | ')}`,
            width,
            theme,
          });
        }
        if (pageErrors.length > pageErrBefore) {
          issues.push({
            severity: 'error',
            code: 'PAGE_ERROR',
            message: `Uncaught page error(s) at ${width}/${theme}: ${pageErrors.slice(pageErrBefore).join(' | ')}`,
            width,
            theme,
          });
        }

        matrix.push({
          width,
          theme,
          viewportWidthPx: vpWidth,
          topbarHeightPx: stageMetrics.topbarHeightPx,
          topbarWrapped: stageMetrics.topbarWrapped,
          stageHorizontalOverflowPx: stageMetrics.stageHorizontalOverflowPx,
          dialogBgAlpha,
          variants,
        });

        // Control sweep on the first (width, theme) pass if controls exist.
        if (!didControlSweep && options.checkControls !== false && session.controls.length > 0) {
          didControlSweep = true;
          const controlsPanelCount = await page.locator('[data-od-controls-panel]').count();
          if (controlsPanelCount === 0) {
            await page.locator('[data-action="toggle-controls"]').click();
            await page.locator('[data-od-controls-panel]').waitFor({ state: 'visible', timeout: 2000 });
          }

          for (const ctrl of session.controls) {
            if (ctrl.type === 'toggle') {
              const errStart = consoleErrors.length + pageErrors.length;
              await page.locator(`[data-ctrl-toggle="${escapeAttrSelector(ctrl.id)}"]`).first().click();
              await page.waitForTimeout(80);
              controlsTested += 1;
              if (consoleErrors.length + pageErrors.length > errStart) {
                issues.push({
                  severity: 'error',
                  code: 'CONTROL_ERROR',
                  message: `Toggle control "${ctrl.id}" triggered runtime error(s)`,
                  width,
                  theme,
                });
              }
            } else if (Array.isArray(ctrl.options)) {
              for (const opt of ctrl.options) {
                const errStart = consoleErrors.length + pageErrors.length;
                await page
                  .locator(
                    `[data-ctrl-seg="${escapeAttrSelector(ctrl.id)}"][data-ctrl-val="${escapeAttrSelector(opt.value)}"]`,
                  )
                  .first()
                  .click();
                await page.waitForTimeout(80);
                controlsTested += 1;
                if (consoleErrors.length + pageErrors.length > errStart) {
                  issues.push({
                    severity: 'error',
                    code: 'CONTROL_ERROR',
                    message: `Control "${ctrl.id}=${opt.value}" triggered runtime error(s)`,
                    width,
                    theme,
                  });
                }
              }
            }
          }
        }

        // Bounded interactive control smoke per variant on the first (width, theme) pass.
        if (!didInteractionSweep && options.checkControls !== false) {
          didInteractionSweep = true;
          const flagsBefore = await readCardFlags();
          for (const frame of page.frames()) {
            const errStart = consoleErrors.length + pageErrors.length;
            let smokeRes: { variantId: string; clicked: number } | null = null;
            try {
              smokeRes = await frame.evaluate(async () => {
                const vid = (window as unknown as { __OMNIDESIGN_VARIANT_ID__?: unknown }).__OMNIDESIGN_VARIANT_ID__;
                if (typeof vid !== 'string') return null;
                const root = (document.getElementById('__od-root') as HTMLElement | null) || document.body;
                if (!root) return { variantId: vid, clicked: 0 };
                const candidates = Array.from(
                  root.querySelectorAll<HTMLElement>(
                    'button, [role="tab"], input[type="checkbox"], input[type="radio"], summary',
                  ),
                );
                let clicked = 0;
                for (const el of candidates) {
                  if (clicked >= 6) break;
                  if (!el.isConnected) continue;
                  if (el.closest('[data-od-internal="1"], [data-od-skip-smoke]')) continue;
                  if (el.closest('a[href]')) continue;
                  if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') continue;
                  if (el.tagName === 'BUTTON' && el.closest('form')) {
                    const btnType = (el.getAttribute('type') || '').toLowerCase();
                    if (btnType !== 'button') continue;
                  }
                  const style = window.getComputedStyle(el);
                  if (style.display === 'none' || style.visibility === 'hidden' || style.pointerEvents === 'none') {
                    continue;
                  }
                  const rect = el.getBoundingClientRect();
                  if (rect.width <= 0 || rect.height <= 0) continue;
                  el.click();
                  clicked += 1;
                  await new Promise((r) => setTimeout(r, 24));
                }
                return { variantId: vid, clicked };
              });
            } catch {
              // Skip detached or inaccessible intermediate frame.
            }
            if (!smokeRes || !expectedVariantIds.includes(smokeRes.variantId) || smokeRes.clicked === 0) {
              continue;
            }
            variantInteractionsTested += smokeRes.clicked;
            const vid = smokeRes.variantId;
            await page.waitForTimeout(100);
            let hPrev = (await readVariantFrames()).get(vid)?.heightPx ?? 0;
            await page.waitForTimeout(120);
            let hCurr = (await readVariantFrames()).get(vid)?.heightPx ?? 0;
            let flagsAfter = await readCardFlags();
            for (let step = 0; step < 6 && !flagsAfter.get(vid)?.clamped && hCurr - hPrev > 2; step += 1) {
              await page.waitForTimeout(130);
              hPrev = hCurr;
              hCurr = (await readVariantFrames()).get(vid)?.heightPx ?? 0;
              flagsAfter = await readCardFlags();
            }
            const prevFlag = flagsBefore.get(vid);
            const nextFlag = flagsAfter.get(vid);
            const newErrs = consoleErrors.length + pageErrors.length > errStart;
            const newRuntimeFlag = Boolean(nextFlag?.runtimeError && !prevFlag?.runtimeError);
            const newClampedFlag = Boolean(nextFlag?.clamped && !prevFlag?.clamped);
            const postClickRunaway =
              newClampedFlag || hCurr > 12000 || (!prevFlag?.clamped && hCurr - hPrev > 2);
            if (newErrs || newRuntimeFlag) {
              issues.push({
                severity: 'error',
                code: 'VARIANT_INTERACTION_ERROR',
                message: `Clicking interactive controls in variant "${vid}" triggered runtime error(s)${nextFlag?.alertText ? `: ${nextFlag.alertText}` : ''}`,
                variantId: vid,
                width,
                theme,
              });
            }
            if (postClickRunaway) {
              issues.push({
                severity: 'error',
                code: 'VARIANT_HEIGHT_RUNAWAY',
                message: `Clicking interactive controls in variant "${vid}" triggered height runaway (${hPrev}px -> ${hCurr}px)`,
                variantId: vid,
                width,
                theme,
              });
            }
          }
        }
      }
    }

    // Optional focus Tab pass if session prefers focus layout and has >= 2 variants.
    if (session.defaultLayout === 'focus' && session.variants.length > 1) {
      await page.setViewportSize({ width: viewportWidthForPreset(widths[0]), height: viewportHeight });
      await page.goto(
        `http://127.0.0.1:${port}/?w=${encodeURIComponent(widths[0])}&t=${encodeURIComponent(themes[0])}&layout=focus`,
        { waitUntil: 'domcontentloaded' },
      );
      await page.locator('[data-od-focus-bar]').waitFor({ state: 'visible', timeout: 3000 });
      const secondId = session.variants[1].id;
      await page.locator(`[data-focus-variant="${escapeAttrSelector(secondId)}"]`).first().click();
      await page.waitForFunction(
        (pairArg: unknown) => {
          const [firstId, nextId] = pairArg as [string, string];
          const firstCard = document.querySelector(`[data-od-variant-card="${CSS.escape(firstId)}"]`);
          const secondCard = document.querySelector(`[data-od-variant-card="${CSS.escape(nextId)}"]`);
          return Boolean(
            firstCard?.classList.contains('is-focus-hidden') &&
              secondCard &&
              !secondCard.classList.contains('is-focus-hidden'),
          );
        },
        [session.variants[0].id, secondId],
        { timeout: 2000 },
      );
      focusTabsVerified = true;
    }

    await page.close();
  } finally {
    if (browser) {
      await browser.close();
    }
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }

  const ok =
    issues.filter((i) => i.severity === 'error').length === 0 &&
    consoleErrors.length === 0 &&
    pageErrors.length === 0;

  const base: Omit<VerifySessionReport, 'summary'> = {
    ok,
    available: true,
    driver: activeDriver,
    sessionId: session.id,
    revision: session.revision,
    consoleErrors,
    pageErrors,
    controlsTested,
    variantInteractionsTested,
    focusTabsVerified,
    matrix,
    issues,
  };
  return { ...base, summary: buildVerifySummary(base) };
}
