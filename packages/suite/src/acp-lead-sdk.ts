/**
 * Remove DSH native PTC SDK declarations and CUA persistent-PTC residuals from a
 * text that is forwarded to a Lead ACP assistant, which cannot run `run_code`
 * programs.
 *
 * The scanners recognize the declaration framing, not one full-version literal.
 * 0.3.0-rc.4/rc.5 render a single `declare const tools:` table; 0.4.0-alpha.2
 * renders one fixed preamble fence followed by one fenced declaration per tool.
 * Every cut is bounded by the section it starts in, so a later prompt section
 * that quotes the same declarations cannot widen it.
 */

import {
  perToolBlockName,
  PTC_SDK_ALPHA2_PRELUDE,
  PTC_SDK_PER_TOOL_HEADING,
  PTC_SDK_SECTION_HEADER,
} from './ptc-plus-sdk.js';

const PTC_SDK_SECTION_MARKER = '`run_code` takes two required arguments:';
const PTC_SDK_LEGACY_TS_TAIL = 'declare const tools:';
const PTC_SDK_LEGACY_PY_TAIL = 'tools: Tools';
// A declaration table interrupted by a code fence inside a doc comment is only
// recovered near its own header; a distant match belongs to another section.
const PTC_SDK_RECOVERY_LIMIT = 8 * 1024;

const CUA_PTC_BRIDGE_SENTENCE = 'In persistent PTC, use the host-provided bridge initialization once and retain the returned objects; cua comes from that bridge and is not a preinstalled global.';
const CUA_PTC_TREE_ADVICE_PREFIX = 'In persistent PTC, capture a large tree with const tree = await win.getAccessibilityTree';
const CUA_SEND_KEY_EVENT_PREFIX = "- sendKeyEvent(key: string, direction: 'down' | 'up')";
const CUA_CALL_BRIDGE_SENTENCE = 'If using per-call PTC, include the bridge initialization at the start of every program before using cua; variables and objects do not persist between calls.';

/** Whether `idx` starts a line, so a marker inside prose cannot be mistaken for a section. */
export function isLineBoundaryStart(text: string, idx: number): boolean {
  return idx === 0 || text[idx - 1] === '\n';
}

/** Remove one span and collapse the seam to a single blank line. */
export function cutSpan(text: string, start: number, end: number): { readonly text: string; readonly nextIndex: number } {
  let s = start;
  while (s > 0 && text[s - 1] === '\n') {
    if (s >= 2 && text[s - 2] === '\n') s -= 1;
    else break;
  }
  let e = end;
  while (e < text.length && text[e] === '\n') e += 1;
  const before = text.slice(0, s);
  const after = text.slice(e);
  if (!before) return { text: after, nextIndex: 0 };
  if (!after) return { text: before, nextIndex: before.length };
  const trimmedBefore = before.replace(/\n+$/u, '');
  return {
    text: `${trimmedBefore}\n\n${after.replace(/^\n+/u, '')}`,
    nextIndex: trimmedBefore.length + 2,
  };
}

/** Offset of the bare closing fence at or after `fromIdx`, or -1. */
export function findClosingCodeFence(text: string, fromIdx: number): number {
  let cursor = fromIdx;
  while (cursor < text.length) {
    const idx = text.indexOf('\n```', cursor);
    if (idx === -1) return -1;
    const after = idx + 4;
    if (after === text.length || text[after] === '\n') {
      return idx;
    }
    cursor = after;
  }
  return -1;
}

function afterFenceEnd(text: string, closeMarkerIdx: number): number {
  const after = closeMarkerIdx + 4;
  return after < text.length && text[after] === '\n' ? after + 1 : after;
}

// Descriptions in this format occupy exactly one line, or are omitted. Stop
// on the first unrelated line, even if a later example also mentions tools.
function alpha2ToolChainEnd(text: string, preambleClose: number): number {
  let end = preambleClose;
  while (text.startsWith('\n\n' + PTC_SDK_PER_TOOL_HEADING, end + 4)) {
    const start = end + 6;
    const headingEnd = text.indexOf('\n', start);
    if (headingEnd === -1) break;
    const descEnd = text[headingEnd + 1] === '\n' ? text.indexOf('\n', headingEnd + 2) : headingEnd;
    if (descEnd === -1 || !text.startsWith('\n```ts\n', descEnd)) break;
    const close = findClosingCodeFence(text, descEnd + '\n```ts\n'.length);
    if (close === -1 || !perToolBlockName(text.slice(start, close + 4))) break;
    end = close;
  }
  return end;
}

/** Offset after the whole declaration region that follows one SDK header marker. */
function ptcSdkSpanEnd(text: string, markerIdx: number): number {
  // A new section also ends an incomplete frame. A single scan avoids
  // rescanning the entire prompt for a missing Python or TypeScript fence.
  const opening = /\n(?:```(ts|python)\n|## )/gu;
  opening.lastIndex = markerIdx;
  const match = opening.exec(text);
  if (!match?.[1]) return -1;
  const kind = match[1];
  const bodyStart = opening.lastIndex;
  const close = findClosingCodeFence(text, bodyStart);
  if (close === -1) return -1;
  const body = text.slice(bodyStart, close);
  if (kind === 'ts' ? body.includes(PTC_SDK_LEGACY_TS_TAIL) : body.split('\n').includes(PTC_SDK_LEGACY_PY_TAIL)) {
    return afterFenceEnd(text, close);
  }
  if (kind === 'ts' && body === PTC_SDK_ALPHA2_PRELUDE) {
    return afterFenceEnd(text, alpha2ToolChainEnd(text, close));
  }
  // Hardening only: a legacy declaration table interrupted by a code fence inside
  // a doc comment. Recover its real closer from the declaration marker in this
  // bounded region; fail closed instead of cutting across the next section.
  if (!body.includes('\n```')) return -1;
  const rest = text.slice(close + 4, close + 4 + PTC_SDK_RECOVERY_LIMIT);
  const tailIdx = rest.indexOf(kind === 'ts' ? PTC_SDK_LEGACY_TS_TAIL : PTC_SDK_LEGACY_PY_TAIL);
  if (tailIdx === -1) return -1;
  const recoveredClose = findClosingCodeFence(rest, tailIdx);
  if (recoveredClose === -1 || rest.slice(0, recoveredClose).includes('\n## ')) return -1;
  return afterFenceEnd(text, close + 4 + recoveredClose);
}

/**
 * Remove every `tools:sdk` declaration region: the rc.4/rc.5 aggregate table, the
 * alpha.2 per-tool fences, and the Python projection used by 0.2.x runtimes.
 * @param text - normalized (`\n`) system prompt or section text.
 * @returns the text without SDK declarations; headers without a declaration fence
 *   are left untouched.
 */
export function stripOfficialPtcSdkSections(text: string): string {
  let search = 0;
  while (search < text.length) {
    const headerIdx = text.indexOf(PTC_SDK_SECTION_HEADER, search);
    if (headerIdx === -1) break;
    if (!isLineBoundaryStart(text, headerIdx)) {
      search = headerIdx + PTC_SDK_SECTION_HEADER.length;
      continue;
    }
    const headerNl = text.indexOf('\n', headerIdx);
    if (headerNl === -1) break;
    const offset = text.slice(headerNl, headerNl + 16 + PTC_SDK_SECTION_MARKER.length).indexOf(PTC_SDK_SECTION_MARKER);
    if (offset === -1) {
      search = headerNl + 1;
      continue;
    }
    const markerIdx = headerNl + offset;
    const end = ptcSdkSpanEnd(text, markerIdx);
    if (end === -1) {
      search = markerIdx + PTC_SDK_SECTION_MARKER.length;
      continue;
    }
    const cut = cutSpan(text, headerIdx, end);
    text = cut.text;
    search = cut.nextIndex;
  }
  return text;
}

/** Only remove initialization for the native PTC bridge. Keep ordinary
 * operation, consent and permission guidance for the external assistant. */
export function stripCuaPtcResiduals(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith(CUA_PTC_BRIDGE_SENTENCE) || line === CUA_CALL_BRIDGE_SENTENCE) continue;
    if (line.startsWith(CUA_SEND_KEY_EVENT_PREFIX) && line.includes('run_code')) continue;
    if (line === 'Persistent PTC initialization:' || line === 'Per-call PTC initialization:') {
      const open = lines[i + 1] === '' ? i + 2 : i + 1;
      if (lines[open] === '```ts') {
        const close = lines.indexOf('```', open + 1);
        if (close !== -1 && lines.slice(open + 1, close).some(s => s.includes('connectCua('))) {
          i = close;
          continue;
        }
      }
    }
    const advice = line.indexOf(CUA_PTC_TREE_ADVICE_PREFIX);
    if (advice === -1) kept.push(line);
    else if (advice > 0) kept.push(line.slice(0, advice).trimEnd());
  }
  return kept.join('\n');
}
