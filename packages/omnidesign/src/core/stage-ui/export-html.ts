import type { DesignSession } from '../schema.js';

function escapeInlineScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeInlineJs(text: string): string {
  return text.replace(/<\/script(?=[\s/>])/gi, '<\\/script');
}

function escapeInlineCss(text: string): string {
  return text.replace(/<\/style(?=[\s/>])/gi, '<\\/style');
}

export function buildSingleFileStageHtml(params: {
  css: string;
  appJs: string;
  runtimeJs: string;
  initialSession?: DesignSession | null;
  hostHint?: 'dsh' | 'antigravity' | 'standalone';
  title?: string;
}): string {
  const bootstrapParts: string[] = [];
  bootstrapParts.push(`window.__OMNIDESIGN_IFRAME_RUNTIME__ = ${escapeInlineScriptJson(params.runtimeJs)};`);
  if (params.hostHint) {
    bootstrapParts.push(`window.__OMNIDESIGN_HOST__ = ${escapeInlineScriptJson(params.hostHint)};`);
  }
  if (params.initialSession !== undefined) {
    bootstrapParts.push(`window.__OMNIDESIGN_INITIAL_SESSION__ = ${escapeInlineScriptJson(params.initialSession)};`);
  }

  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${escapeHtmlText(params.title || 'OmniDesign Stage')}</title>`,
    `<style id="od-stage-style">${escapeInlineCss(params.css)}</style>`,
    '</head>',
    '<body>',
    '<div id="od-app"></div>',
    `<script id="od-bootstrap">${bootstrapParts.join('\n')}</script>`,
    `<script id="od-stage-bundle">${escapeInlineJs(params.appJs)}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

export function buildStandaloneHtmlFromCurrentDocument(session: DesignSession): string {
  const styleEl = typeof document !== 'undefined' ? document.getElementById('od-stage-style') : null;
  const bundleEl = typeof document !== 'undefined' ? document.getElementById('od-stage-bundle') : null;
  const css = styleEl?.textContent ?? '';
  const appJs = bundleEl?.textContent ?? '';
  const runtimeJs =
    (typeof window !== 'undefined' &&
      (window as unknown as { __OMNIDESIGN_IFRAME_RUNTIME__?: string }).__OMNIDESIGN_IFRAME_RUNTIME__) ||
    '';
  return buildSingleFileStageHtml({
    css,
    appJs,
    runtimeJs,
    initialSession: session,
    hostHint: 'standalone',
    title: `OmniDesign — ${session.title}`,
  });
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
