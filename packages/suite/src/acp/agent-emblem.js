import * as React from 'react';
import { AgentEmblem } from '@omnisurge/dsh-ui';
import {
  ACP_BUILT_IN_PRESETS,
  ACP_ICON_DATA_URL_RE,
  ACP_MAX_ICON_DATA_URL_CHARS,
} from '../acp-types.js';

const h = React.createElement;

const ALLOWED_ICON_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_RAW_ICON_FILE_BYTES = 4 * 1024 * 1024;
const TARGET_ICON_SIZE = 64;

const PRESET_VISUALS = new Map([
  ['claude-code', {
    defaultEmblem: 'CC',
    tone: 'amber',
    svg: () =>
      h(
        'svg',
        {
          className: 'omni-ui-agentEmblemSvg',
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M12 3.5v17M4.6 7.8l14.8 8.4M19.4 7.8L4.6 16.2' }),
        h('circle', { cx: 12, cy: 12, r: 2.2, fill: 'currentColor', stroke: 'none' }),
      ),
  }],
  ['codex', {
    defaultEmblem: 'CX',
    tone: 'emerald',
    svg: () =>
      h(
        'svg',
        {
          className: 'omni-ui-agentEmblemSvg',
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('polygon', { points: '12 2.8 20 7.4 20 16.6 12 21.2 4 16.6 4 7.4' }),
        h('polyline', { points: '8.5 9.5 11.8 12 8.5 14.5' }),
        h('line', { x1: 12.8, y1: 14.8, x2: 15.8, y2: 14.8 }),
      ),
  }],
  ['opencode', {
    defaultEmblem: 'OC',
    tone: 'slate',
    svg: () =>
      h(
        'svg',
        {
          className: 'omni-ui-agentEmblemSvg',
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('polyline', { points: '8.5 7 3.8 12 8.5 17' }),
        h('polyline', { points: '15.5 7 20.2 12 15.5 17' }),
        h('circle', { cx: 12, cy: 12, r: 1.7, fill: 'currentColor', stroke: 'none' }),
      ),
  }],
  ['cursor-agent', {
    defaultEmblem: 'CR',
    tone: 'cobalt',
    svg: () =>
      h(
        'svg',
        {
          className: 'omni-ui-agentEmblemSvg',
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('polygon', { points: '5.5 4.2 19.2 10.6 12.8 12.8 10.6 19.2' }),
        h('line', { x1: 12.8, y1: 12.8, x2: 17.5, y2: 17.5 }),
      ),
  }],
  ['devin', {
    defaultEmblem: 'DV',
    tone: 'violet',
    svg: () =>
      h(
        'svg',
        {
          className: 'omni-ui-agentEmblemSvg',
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('circle', { cx: 8, cy: 8.2, r: 2.7 }),
        h('circle', { cx: 16, cy: 15.8, r: 2.7 }),
        h('path', { d: 'M10.4 9.5C13.8 10.2 14.8 11.4 15.2 13.2M8.8 10.8C9.2 12.6 10.2 13.8 13.6 14.5' }),
      ),
  }],
  ['antigravity', {
    defaultEmblem: 'AG',
    tone: 'aurora',
    svg: () =>
      h(
        'svg',
        {
          className: 'omni-ui-agentEmblemSvg',
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { d: 'M12 3.8l3.8 6.4L12 13.6 8.2 10.2z' }),
        h('path', { d: 'M5.2 15.8a8.8 8.8 0 0 0 13.6 0' }),
        h('path', { d: 'M7.8 19a5.6 5.6 0 0 0 8.4 0' }),
      ),
  }],
]);

const BUILT_IN_EMBLEMS = new Map(ACP_BUILT_IN_PRESETS.map((p) => [p.id, p.emblem]));

export function resolveAcpAgentEmblem({ agentId, emblem, iconDataUrl }) {
  const normalizedIcon = typeof iconDataUrl === 'string' ? iconDataUrl.trim() : '';
  if (normalizedIcon && normalizedIcon.length <= ACP_MAX_ICON_DATA_URL_CHARS && ACP_ICON_DATA_URL_RE.test(normalizedIcon)) {
    return {
      tone: 'image',
      content: h('img', {
        className: 'omni-ui-agentEmblemImg',
        src: normalizedIcon,
        alt: '',
        draggable: false,
      }),
    };
  }
  const preset = typeof agentId === 'string' ? PRESET_VISUALS.get(agentId) : undefined;
  const trimmedEmblem = typeof emblem === 'string' ? emblem.trim() : '';
  const defaultEmblem = BUILT_IN_EMBLEMS.get(agentId) ?? preset?.defaultEmblem;
  if (trimmedEmblem && (!preset || trimmedEmblem !== defaultEmblem)) {
    return {
      tone: preset?.tone ?? 'default',
      content: trimmedEmblem,
    };
  }
  if (preset) {
    return {
      tone: preset.tone,
      content: preset.svg(),
    };
  }
  return {
    tone: 'default',
    content: trimmedEmblem || 'AC',
  };
}

export function AcpAgentBadgeIcon({ agentId, emblem, iconDataUrl, size = 'md' }) {
  const resolved = resolveAcpAgentEmblem({ agentId, emblem, iconDataUrl });
  return h(
    AgentEmblem,
    {
      size,
      tone: resolved.tone,
    },
    resolved.content,
  );
}

function makeIconError(code, message) {
  return Object.assign(new Error(message), { code });
}

function readBlobAsDataUrl(blob) {
  const Reader =
    typeof FileReader === 'function'
      ? FileReader
      : typeof window !== 'undefined' && typeof window.FileReader === 'function'
        ? window.FileReader
        : null;
  if (!Reader) {
    return Promise.reject(makeIconError('ACP_ICON_INVALID', 'FileReader is unavailable in this environment.'));
  }
  return new Promise((resolve, reject) => {
    const reader = new Reader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(makeIconError('ACP_ICON_INVALID', 'Could not read image data URL.'));
    };
    reader.onerror = () => reject(makeIconError('ACP_ICON_INVALID', 'Could not read image file.'));
    reader.readAsDataURL(blob);
  });
}

function loadBrowserImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(makeIconError('ACP_ICON_INVALID', 'Selected file is not a valid image.'));
    img.src = url;
  });
}

export async function encodeAgentIconFile(file) {
  if (!file || typeof file !== 'object') {
    throw makeIconError('ACP_ICON_INVALID', 'No image file provided.');
  }
  if (!ALLOWED_ICON_MIME.has(file.type)) {
    throw makeIconError('ACP_ICON_INVALID', 'Only PNG, JPEG, or WebP images are supported.');
  }
  if (typeof file.size === 'number' && file.size > MAX_RAW_ICON_FILE_BYTES) {
    throw makeIconError('ACP_ICON_TOO_LARGE', 'Selected image exceeds 4 MB limit.');
  }

  if (
    typeof document !== 'undefined' &&
    typeof Image === 'function' &&
    typeof URL?.createObjectURL === 'function' &&
    typeof URL?.revokeObjectURL === 'function'
  ) {
    const canvas = document.createElement('canvas');
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    if (ctx) {
      const objectUrl = URL.createObjectURL(file);
      try {
        const img = await loadBrowserImage(objectUrl);
        const w = img.naturalWidth || img.width;
        const hPx = img.naturalHeight || img.height;
        if (!w || !hPx) {
          throw makeIconError('ACP_ICON_INVALID', 'Image has invalid dimensions.');
        }
        canvas.width = TARGET_ICON_SIZE;
        canvas.height = TARGET_ICON_SIZE;
        const side = Math.min(w, hPx);
        const sx = Math.max(0, (w - side) / 2);
        const sy = Math.max(0, (hPx - side) / 2);
        ctx.clearRect(0, 0, TARGET_ICON_SIZE, TARGET_ICON_SIZE);
        ctx.drawImage(img, sx, sy, side, side, 0, 0, TARGET_ICON_SIZE, TARGET_ICON_SIZE);
        for (const [mime, quality] of [['image/png', undefined], ['image/webp', 0.86], ['image/jpeg', 0.86]]) {
          const out = canvas.toDataURL(mime, quality);
          if (out.length <= ACP_MAX_ICON_DATA_URL_CHARS && ACP_ICON_DATA_URL_RE.test(out)) {
            return out;
          }
        }
        throw makeIconError('ACP_ICON_TOO_LARGE', 'Encoded image exceeds maximum icon size.');
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    }
  }

  const rawDataUrl = await readBlobAsDataUrl(file);
  if (rawDataUrl.length > ACP_MAX_ICON_DATA_URL_CHARS) {
    throw makeIconError('ACP_ICON_TOO_LARGE', 'Selected image exceeds maximum icon size.');
  }
  if (!ACP_ICON_DATA_URL_RE.test(rawDataUrl)) {
    throw makeIconError('ACP_ICON_INVALID', 'Only PNG, JPEG, or WebP images are supported.');
  }
  return rawDataUrl;
}
