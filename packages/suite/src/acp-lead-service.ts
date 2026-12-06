import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { createAcpMcpBridge, type AcpMcpBridgeHandle } from './acp-mcp-bridge.js';
import {
  AcpPermissionLatch,
  evaluateAcpPermissionRequest,
  resolveMainSessionPermissionMode,
  resolvePathRealSafe,
} from './acp-permission.js';
import { resolveAcpBinary } from './acp-presets.js';
import {
  AcpClientConnection,
  AcpProtocolError,
  acpConfigKind,
  type AcpLaunchEnvironment,
  type AcpMcpServerEntry,
  type AcpPromptBlock,
  type AcpPromptResult,
} from './acp-protocol.js';
import {
  apiKeyMethod,
  createAppendPluginRecordLoader,
  extractSessionId,
  resolveAcpAgentSecrets,
  type AcpCredentialProviderLike,
} from './acp-service.js';
import {
  type AcpAgentStore,
  computeAcpAgentFingerprint,
  validateAcpConfigOptions,
} from './acp-store.js';
import {
  ACP_FLUSH_INTERVAL_MS,
  ACP_LEAD_PROVIDER,
  ACP_LEAD_RECORD_HANDOFF,
  ACP_LEAD_RECORD_STATE,
  ACP_MAX_PLAN_CONTENT_CHARS,
  ACP_MAX_PLAN_ENTRIES,
  ACP_MAX_STEPS,
  ACP_PLUGIN_RECORD_END,
  ACP_PLUGIN_RECORD_START,
  ACP_PLUGIN_RECORD_UPDATE,
  flattenAcpOptionChoices,
  isAcpSelectionId,
  normalizeAcpContextUsage,
  resolveAcpReasoningControl,
  sanitizeAcpDisplayText,
  type AcpAgentCapabilitiesView,
  type AcpAgentConfig,
  type AcpConfigOptions,
  type AcpContextUsage,
  type AcpDiscoveredOption,
  type AcpLeadActivateRequest,
  type AcpLeadConfigUpdateRequest,
  type AcpLeadNativeModelRef,
  type AcpLeadPendingPermission,
  type AcpLeadPermissionDecisionRequest,
  type AcpLeadPermissionDecisionResult,
  type AcpLeadRestoreRequest,
  type AcpLeadSessionView,
  type AcpLeadStatus,
  type AcpLeadStreamFrame,
  type AcpOptionValue,
  type AcpPlanEntry,
  type AcpStepEntry,
  type AcpUsageInfo,
  type AcpWaitingKind,
} from './acp-types.js';

export interface LeadLlmStreamChunk {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface LeadGenerateOptions {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly system?: string;
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  readonly purpose?: string;
  readonly [key: string]: unknown;
}

export interface AcpLeadServiceDeps {
  readonly ctx: Context;
  readonly store: AcpAgentStore;
  readonly credentials: () => AcpCredentialProviderLike | undefined;
  readonly knownMcpServers?: () => readonly string[];
  readonly launchEnvironment?: AcpLaunchEnvironment;
  readonly appendRecord?: (session: unknown, type: string, data: unknown) => unknown;
  readonly flushIntervalMs?: number;
  readonly resolveBinary?: typeof resolveAcpBinary;
  readonly getCachedDiscoveredOptions?: (agentId: string) => Promise<readonly AcpDiscoveredOption[]> | readonly AcpDiscoveredOption[];
  readonly recordDiscoveredOptions?: (
    agent: AcpAgentConfig,
    resolvedPath: string | null,
    options: readonly AcpDiscoveredOption[],
    capabilities?: AcpAgentCapabilitiesView | null,
    protocolVersion?: number | null,
  ) => Promise<void> | void;
}

const PTC_ONLY_INSTRUCTION_TEXT =
  '`run_code` is the only tool you can call directly — a tool call naming any other tool fails. Reach every tool the SDK declares below from inside the program.';
const PTC_SDK_SECTION_HEADER = '## Writing code for run_code';
const PTC_SDK_SECTION_MARKER = '`run_code` takes two required arguments:';
const MCP_DISCLOSURE_HEADER = '# 按需加载的 MCP 服务器';
const MCP_DISCLOSURE_FOOTER = '将目标服务器或工具加载到当前会话。';
const CUA_PERSISTENT_PTC_GUIDANCE =
  'In persistent PTC, use the host-provided bridge initialization once and retain the returned objects; cua comes from that bridge and is not a preinstalled global. Use void await for observations that emit, and never stringify screenshot image bytes.';
const CUA_PERSISTENT_PTC_A11Y_TAIL =
  ' In persistent PTC, capture a large tree with const tree = await win.getAccessibilityTree({ emit: false }). Filter its lines in memory, or save it with await tools.write({ file_path: path, content: tree }) to a new workspace file. Search its contents with tools.grep({ path, pattern }) and use tools.read around a matching line. Print only the matches you need. Use element ids from the file only while that observation is current.';
const CUA_SEND_KEY_EVENT_PREFIX = "- sendKeyEvent(key: string, direction: 'down' | 'up')";
const CUA_PERSISTENT_PTC_INIT_HEADER = 'Persistent PTC initialization:';
const MARKDOWN_FILE_LINK_MAX_BUFFER = 2048;

export const ACP_DEFAULT_CONTEXT_WINDOW = 200_000;
export const ACP_MIN_ADAPTER_CONTEXT_WINDOW = 160_000;

function normalizeAdapterContextWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= ACP_MIN_ADAPTER_CONTEXT_WINDOW
    ? value
    : undefined;
}

function isLineBoundaryStart(text: string, idx: number): boolean {
  return idx === 0 || text[idx - 1] === '\n';
}

function cutSpan(text: string, start: number, end: number): { readonly text: string; readonly nextIndex: number } {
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

function findClosingCodeFence(text: string, fromIdx: number): number {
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

/**
 * Remove DSH native `tools:ptc-only`, `tools:sdk` (TypeScript and Python), CUA persistent-PTC
 * `run_code` residuals, and progressive `# 按需加载的 MCP 服务器` prompt blocks before
 * forwarding system context to Lead ACP assistants.
 * Uses linear index scanning (zero backtracking regexes) so user instructions remain intact.
 */
export function stripOfficialPtcAndDisclosureFromSystemPrompt(rawSystem: string): string {
  if (typeof rawSystem !== 'string' || !rawSystem) return '';
  let text = rawSystem.replaceAll('\r\n', '\n');

  if (text.includes(PTC_ONLY_INSTRUCTION_TEXT)) {
    text = text.replaceAll(PTC_ONLY_INSTRUCTION_TEXT, '');
  }
  if (text.includes(CUA_PERSISTENT_PTC_GUIDANCE)) {
    text = text.replaceAll(CUA_PERSISTENT_PTC_GUIDANCE, '');
  }
  if (text.includes(CUA_PERSISTENT_PTC_A11Y_TAIL)) {
    text = text.replaceAll(CUA_PERSISTENT_PTC_A11Y_TAIL, '');
  }

  // Strip `## Writing code for run_code` + `run_code` TS or Python SDK block.
  let sdkSearch = 0;
  while (sdkSearch < text.length) {
    const headerIdx = text.indexOf(PTC_SDK_SECTION_HEADER, sdkSearch);
    if (headerIdx === -1) break;
    if (!isLineBoundaryStart(text, headerIdx)) {
      sdkSearch = headerIdx + PTC_SDK_SECTION_HEADER.length;
      continue;
    }
    const headerNl = text.indexOf('\n', headerIdx);
    if (headerNl === -1) break;
    const markerIdx = text.indexOf(PTC_SDK_SECTION_MARKER, headerNl);
    if (markerIdx === -1 || markerIdx - headerNl > 16) {
      sdkSearch = headerNl + 1;
      continue;
    }
    const tsIdx = text.indexOf('\n```ts\n', markerIdx);
    const pyIdx = text.indexOf('\n```python\n', markerIdx);
    let fenceOpenIdx = -1;
    let fenceKind: 'ts' | 'python' | null = null;
    if (tsIdx !== -1 && (pyIdx === -1 || tsIdx < pyIdx)) {
      fenceOpenIdx = tsIdx + 1;
      fenceKind = 'ts';
    } else if (pyIdx !== -1) {
      fenceOpenIdx = pyIdx + 1;
      fenceKind = 'python';
    }
    if (fenceOpenIdx === -1 || !fenceKind) {
      sdkSearch = markerIdx + PTC_SDK_SECTION_MARKER.length;
      continue;
    }
    const fenceBodyStart = text.indexOf('\n', fenceOpenIdx) + 1;
    const sdkTailMarker = fenceKind === 'ts' ? 'declare const tools:' : 'tools: Tools';
    const sdkTailIdx = text.indexOf(sdkTailMarker, fenceBodyStart);
    if (sdkTailIdx === -1) {
      const nextFence = findClosingCodeFence(text, fenceBodyStart);
      sdkSearch = nextFence === -1 ? fenceBodyStart : nextFence + 4;
      continue;
    }
    const closeMarkerIdx = findClosingCodeFence(text, sdkTailIdx);
    if (closeMarkerIdx === -1) {
      sdkSearch = sdkTailIdx + sdkTailMarker.length;
      continue;
    }
    const afterFence = closeMarkerIdx + 4;
    const cutEnd = afterFence < text.length && text[afterFence] === '\n' ? afterFence + 1 : afterFence;
    const cut = cutSpan(text, headerIdx, cutEnd);
    text = cut.text;
    sdkSearch = cut.nextIndex;
  }

  // Strip CUA `Persistent PTC initialization:` + fenced `connectCua(...)` block.
  let cuaInitSearch = 0;
  while (cuaInitSearch < text.length) {
    const headerIdx = text.indexOf(CUA_PERSISTENT_PTC_INIT_HEADER, cuaInitSearch);
    if (headerIdx === -1) break;
    if (!isLineBoundaryStart(text, headerIdx)) {
      cuaInitSearch = headerIdx + CUA_PERSISTENT_PTC_INIT_HEADER.length;
      continue;
    }
    const headerNl = text.indexOf('\n', headerIdx);
    if (headerNl === -1) break;
    const tsIdx = text.indexOf('\n```ts\n', headerIdx);
    if (tsIdx === -1 || tsIdx - headerNl > 16) {
      cuaInitSearch = headerNl + 1;
      continue;
    }
    const fenceBodyStart = tsIdx + '\n```ts\n'.length;
    const closeMarkerIdx = findClosingCodeFence(text, fenceBodyStart);
    if (closeMarkerIdx === -1) {
      cuaInitSearch = fenceBodyStart;
      continue;
    }
    const fenceBody = text.slice(fenceBodyStart, closeMarkerIdx);
    if (!fenceBody.includes('connectCua(')) {
      cuaInitSearch = closeMarkerIdx + 4;
      continue;
    }
    const afterFence = closeMarkerIdx + 4;
    const cutEnd = afterFence < text.length && text[afterFence] === '\n' ? afterFence + 1 : afterFence;
    const cut = cutSpan(text, headerIdx, cutEnd);
    text = cut.text;
    cuaInitSearch = cut.nextIndex;
  }

  // Strip macOS CUA `sendKeyEvent` bullet line that requires an active `run_code` execution.
  let sendKeySearch = 0;
  while (sendKeySearch < text.length) {
    const lineIdx = text.indexOf(CUA_SEND_KEY_EVENT_PREFIX, sendKeySearch);
    if (lineIdx === -1) break;
    if (!isLineBoundaryStart(text, lineIdx)) {
      sendKeySearch = lineIdx + CUA_SEND_KEY_EVENT_PREFIX.length;
      continue;
    }
    const lineNl = text.indexOf('\n', lineIdx);
    const lineEnd = lineNl === -1 ? text.length : lineNl;
    const lineText = text.slice(lineIdx, lineEnd);
    if (!lineText.includes('run_code')) {
      sendKeySearch = lineEnd + 1;
      continue;
    }
    const removeEnd = lineNl === -1 ? text.length : lineNl + 1;
    const removeStart = lineNl === -1 && lineIdx > 0 && text[lineIdx - 1] === '\n' ? lineIdx - 1 : lineIdx;
    text = text.slice(0, removeStart) + text.slice(removeEnd);
    sendKeySearch = removeStart;
  }

  // Strip progressive disclosure L0 section (`# 按需加载的 MCP 服务器`).
  let discSearch = 0;
  while (discSearch < text.length) {
    const headerIdx = text.indexOf(MCP_DISCLOSURE_HEADER, discSearch);
    if (headerIdx === -1) break;
    if (!isLineBoundaryStart(text, headerIdx)) {
      discSearch = headerIdx + MCP_DISCLOSURE_HEADER.length;
      continue;
    }
    const footerIdx = text.indexOf(MCP_DISCLOSURE_FOOTER, headerIdx);
    if (footerIdx === -1) {
      discSearch = headerIdx + MCP_DISCLOSURE_HEADER.length;
      continue;
    }
    const lineEnd = text.indexOf('\n', footerIdx);
    const cutEnd = lineEnd === -1 ? text.length : lineEnd + 1;
    const cut = cutSpan(text, headerIdx, cutEnd);
    text = cut.text;
    discSearch = cut.nextIndex;
  }

  return text.replace(/\n{3,}/gu, '\n\n').trim();
}

/**
 * Convert a local `file://` URL target into a bare filesystem path that DSH Web GUI's
 * local-file Markdown parser recognizes as clickable, while preserving percent-encoding
 * and `#L10-L20` fragments and rejecting remote/UNC hosts or query strings.
 */
export function normalizeMarkdownFileUrlTarget(rawTarget: string): string | null {
  if (typeof rawTarget !== 'string' || rawTarget.length < 8) return null;
  if (rawTarget.slice(0, 7).toLowerCase() !== 'file://') return null;
  if (/&(?:#\d+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]+);/u.test(rawTarget)) return null;

  const hashIdx = rawTarget.indexOf('#');
  const base = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
  const fragment = hashIdx >= 0 ? rawTarget.slice(hashIdx) : '';
  if (base.includes('?')) return null;

  const rest = base.slice(7);
  let pathname = '';
  if (rest.startsWith('/')) {
    pathname = rest;
  } else if (rest.length > 9 && rest.slice(0, 9).toLowerCase() === 'localhost' && rest[9] === '/') {
    pathname = rest.slice(9);
  } else {
    return null;
  }

  if (pathname.startsWith('//') || pathname.startsWith('/\\')) return null;

  for (let i = 0; i < pathname.length; i += 1) {
    const code = pathname.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  for (let i = 0; i < fragment.length; i += 1) {
    const code = fragment.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return null;
  }

  let decodedPathname = '';
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decodedPathname.startsWith('//') || decodedPathname.startsWith('/\\')) return null;

  if (/^\/[A-Za-z](?:%3[Aa]|:)$/u.test(pathname)) return null;
  const winDrive = /^\/([A-Za-z])(?:%3[Aa]|:)\//u.exec(pathname);
  if (winDrive) {
    pathname = `${winDrive[1]}:/${pathname.slice(winDrive[0].length)}`;
  } else if (pathname === '/') {
    return null;
  }

  return `${pathname}${fragment}`;
}

export interface MarkdownFileLinkNormalizer {
  push(chunk: string): string;
  flush(): string;
}

/**
 * Streaming Markdown normalizer that rewrites local `](file://...)` and `](<file://...>)`
 * link/image destinations (including across arbitrary token chunk boundaries) into bare local
 * paths so DSH Web GUI renders them as clickable local file/image links instead of inert globe icons.
 * Preserves fenced code blocks and inline code spans verbatim.
 */
export function createMarkdownFileLinkNormalizer(): MarkdownFileLinkNormalizer {
  let inFence = false;
  let fenceChar: '' | '`' | '~' = '';
  let fenceLen = 0;

  let lineStage: 'indent' | 'fence' | 'body' = 'indent';
  let lineIndent = 0;
  let lineFenceChar: '' | '`' | '~' = '';
  let lineFenceLen = 0;
  let lineHasNonWs = false;
  let lineFenceHasBacktickInInfo = false;
  let lineFenceClosingValid = true;
  let inlineCodeTicksAtLineStart = 0;

  let inlineCodeTicks = 0;
  let tickRun = 0;
  let escaped = false;

  let linkState: 'none' | 'prefix' | 'angle_target' | 'bare_target' | 'after_target' = 'none';
  let linkBuf = '';
  let linkAngle = false;
  let linkTargetStart = 0;
  let linkTargetEnd = 0;
  let linkParenDepth = 0;
  let linkTitleQuote: '' | '"' | "'" | ')' = '';
  let linkTitleEscaped = false;
  let linkSawSpaceAfterAngle = false;

  const resetLink = () => {
    linkState = 'none';
    linkBuf = '';
    linkAngle = false;
    linkTargetStart = 0;
    linkTargetEnd = 0;
    linkParenDepth = 0;
    linkTitleQuote = '';
    linkTitleEscaped = false;
    linkSawSpaceAfterAngle = false;
  };

  const advanceLineState = (ch: string) => {
    if (ch === '\r') return;
    if (ch === '\n') {
      if (!inFence) {
        if (
          inlineCodeTicksAtLineStart === 0 &&
          lineFenceLen >= 3 &&
          (lineFenceChar === '~' || !lineFenceHasBacktickInInfo)
        ) {
          inFence = true;
          fenceChar = lineFenceChar;
          fenceLen = lineFenceLen;
          inlineCodeTicks = 0;
          tickRun = 0;
        } else if (!lineHasNonWs && inlineCodeTicks > 0) {
          inlineCodeTicks = 0;
          tickRun = 0;
        }
      } else if (
        lineFenceChar === fenceChar &&
        lineFenceLen >= fenceLen &&
        lineFenceClosingValid
      ) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      lineStage = 'indent';
      lineIndent = 0;
      lineFenceChar = '';
      lineFenceLen = 0;
      lineHasNonWs = false;
      lineFenceHasBacktickInInfo = false;
      lineFenceClosingValid = true;
      inlineCodeTicksAtLineStart = inlineCodeTicks;
      escaped = false;
      return;
    }

    if (ch !== ' ' && ch !== '\t') {
      lineHasNonWs = true;
    }

    if (lineStage === 'indent') {
      if (ch === ' ' && lineIndent < 3) {
        lineIndent += 1;
        return;
      }
      if (ch === '`' || ch === '~') {
        lineStage = 'fence';
        lineFenceChar = ch;
        lineFenceLen = 1;
        return;
      }
      lineStage = 'body';
      lineFenceClosingValid = false;
      return;
    }

    if (lineStage === 'fence') {
      if (ch === lineFenceChar) {
        lineFenceLen += 1;
        return;
      }
      lineStage = 'body';
      if (ch !== ' ' && ch !== '\t') {
        lineFenceClosingValid = false;
        if (ch === '`') lineFenceHasBacktickInInfo = true;
      }
      return;
    }

    if (ch !== ' ' && ch !== '\t') {
      lineFenceClosingValid = false;
    }
    if (ch === '`') {
      lineFenceHasBacktickInInfo = true;
    }
  };

  const processNormalChar = (ch: string, out: string[]) => {
    if (inFence) {
      out.push(ch);
      advanceLineState(ch);
      return;
    }

    if (ch === '`') {
      if (inlineCodeTicks === 0 && escaped) {
        escaped = false;
        out.push(ch);
        advanceLineState(ch);
        return;
      }
      escaped = false;
      tickRun += 1;
      out.push(ch);
      advanceLineState(ch);
      return;
    }

    if (tickRun > 0) {
      if (inlineCodeTicks === 0) {
        inlineCodeTicks = tickRun;
      } else if (inlineCodeTicks === tickRun) {
        inlineCodeTicks = 0;
      }
      tickRun = 0;
    }

    if (inlineCodeTicks > 0) {
      out.push(ch);
      advanceLineState(ch);
      return;
    }

    if (ch === ']' && !escaped) {
      advanceLineState(ch);
      linkState = 'prefix';
      linkBuf = ']';
      return;
    }

    if (ch === '\\') {
      escaped = !escaped;
    } else {
      escaped = false;
    }
    out.push(ch);
    advanceLineState(ch);
  };

  const abortLink = (ch: string, out: string[]): string => {
    // linkBuf[0] is ']' which already updated line state on entry; emit it and replay the rest + ch.
    out.push(linkBuf[0]);
    const replay = `${linkBuf.slice(1)}${ch}`;
    resetLink();
    return replay;
  };

  const processLinkChar = (ch: string, out: string[]): string | null => {
    if (linkBuf.length >= MARKDOWN_FILE_LINK_MAX_BUFFER) {
      return abortLink(ch, out);
    }

    if (linkState === 'prefix') {
      const idx = linkBuf.length;
      if (idx === 1) {
        if (ch === '(') {
          linkBuf += ch;
          return null;
        }
        return abortLink(ch, out);
      }
      if (idx === 2) {
        if (ch === '<') {
          linkAngle = true;
          linkBuf += ch;
          return null;
        }
        if (ch === 'f' || ch === 'F') {
          linkAngle = false;
          linkBuf += ch;
          return null;
        }
        return abortLink(ch, out);
      }
      const expected = linkAngle ? '](<file://' : '](file://';
      if (ch.toLowerCase() === expected[idx]) {
        linkBuf += ch;
        if (linkBuf.length === expected.length) {
          linkTargetStart = linkAngle ? 3 : 2;
          linkState = linkAngle ? 'angle_target' : 'bare_target';
          linkParenDepth = 0;
        }
        return null;
      }
      return abortLink(ch, out);
    }

    if (ch === '\n' || ch === '\r') {
      return abortLink(ch, out);
    }

    if (linkState === 'angle_target') {
      if (ch === '<') {
        return abortLink(ch, out);
      }
      if (ch === '>') {
        linkTargetEnd = linkBuf.length;
        linkBuf += '>';
        linkState = 'after_target';
        linkSawSpaceAfterAngle = false;
        return null;
      }
      linkBuf += ch;
      return null;
    }

    if (linkState === 'bare_target') {
      if (ch === '(') {
        linkParenDepth += 1;
        linkBuf += ch;
        return null;
      }
      if (ch === ')') {
        if (linkParenDepth > 0) {
          linkParenDepth -= 1;
          linkBuf += ch;
          return null;
        }
        const rawTarget = linkBuf.slice(linkTargetStart);
        const normalized = normalizeMarkdownFileUrlTarget(rawTarget);
        if (linkBuf.includes('`')) lineFenceHasBacktickInInfo = true;
        if (normalized !== null) {
          out.push(`${linkBuf.slice(0, linkTargetStart)}${normalized})`);
        } else {
          out.push(`${linkBuf})`);
        }
        resetLink();
        return null;
      }
      if (ch === ' ' || ch === '\t') {
        linkTargetEnd = linkBuf.length;
        linkBuf += ch;
        linkState = 'after_target';
        linkSawSpaceAfterAngle = true;
        return null;
      }
      linkBuf += ch;
      return null;
    }

    // linkState === 'after_target'
    if (linkTitleQuote) {
      linkBuf += ch;
      if (linkTitleEscaped) {
        linkTitleEscaped = false;
      } else if (ch === '\\') {
        linkTitleEscaped = true;
      } else if (ch === linkTitleQuote) {
        linkTitleQuote = '';
      }
      return null;
    }

    if (ch === ')') {
      const rawTarget = linkBuf.slice(linkTargetStart, linkTargetEnd);
      const normalized = normalizeMarkdownFileUrlTarget(rawTarget);
      if (linkBuf.includes('`')) lineFenceHasBacktickInInfo = true;
      if (normalized !== null) {
        out.push(`${linkBuf.slice(0, linkTargetStart)}${normalized}${linkBuf.slice(linkTargetEnd)})`);
      } else {
        out.push(`${linkBuf})`);
      }
      resetLink();
      return null;
    }
    if (ch === ' ' || ch === '\t') {
      linkSawSpaceAfterAngle = true;
      linkBuf += ch;
      return null;
    }
    if (linkSawSpaceAfterAngle && (ch === '"' || ch === "'" || ch === '(')) {
      linkTitleQuote = ch === '(' ? ')' : ch;
      linkBuf += ch;
      return null;
    }
    return abortLink(ch, out);
  };

  const runChunk = (initial: string, out: string[]) => {
    const stack: Array<{ text: string; pos: number }> = [{ text: initial, pos: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.pos >= top.text.length) {
        stack.pop();
        continue;
      }
      const ch = top.text[top.pos];
      top.pos += 1;
      if (linkState !== 'none') {
        const replay = processLinkChar(ch, out);
        if (replay !== null && replay.length > 0) {
          if (top.pos >= top.text.length) {
            stack[stack.length - 1] = { text: replay, pos: 0 };
          } else {
            stack.push({ text: replay, pos: 0 });
          }
        }
      } else {
        processNormalChar(ch, out);
      }
    }
  };

  return {
    push(chunk: string): string {
      if (typeof chunk !== 'string' || !chunk) return '';
      const out: string[] = [];
      runChunk(chunk, out);
      return out.join('');
    },
    flush(): string {
      const out: string[] = [];
      while (linkState !== 'none' && linkBuf) {
        out.push(linkBuf[0]);
        const replay = linkBuf.slice(1);
        resetLink();
        if (replay) {
          runChunk(replay, out);
        }
      }
      return out.join('');
    },
  };
}

export class AcpLeadError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message.startsWith(code) ? message : `${code}: ${message}`);
    this.name = 'AcpLeadError';
    this.code = code;
  }
}

interface InternalLeadSession {
  readonly sessionId: string;
  active: boolean;
  agentId: string | null;
  agentName: string | null;
  emblem: string | null;
  status: AcpLeadStatus;
  waitingKind?: AcpWaitingKind;
  summary: string;
  steps: AcpStepEntry[];
  plan: AcpPlanEntry[];
  configOptions: AcpConfigOptions;
  discoveredOptions: AcpDiscoveredOption[];
  nativeFallbackSelection: AcpLeadNativeModelRef | null;
  contextUsage: AcpContextUsage | null;
  errorCode?: string;
  errorMessage?: string;
  updatedAt: number;
  acpSessionId: string | null;
  acpSessionAgentId: string | null;
  acpSessionCwd: string | null;
  conn: AcpClientConnection | null;
  bridge: AcpMcpBridgeHandle | null;
  connAgentId: string | null;
  connResolvedPath: string | null;
  connFingerprint: string | null;
  connCwd: string | null;
  appliedConfigSignature: string | null;
  historySynced: boolean;
  lastSentMessageCount: number;
  lastSentMessageId: string | null;
  turnCount: number;
  turnEpoch: number;
  turnActive: boolean;
  pendingLatch: AcpPermissionLatch | null;
  permissionChain: Promise<unknown>;
  lastDurableFlushAt: number;
  durableTimer: ReturnType<typeof setTimeout> | null;
  runId: string;
  outputTail: string;
  anchorSeq: number;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizeNativeSelection(raw: unknown): AcpLeadNativeModelRef | null {
  const rec = asObject(raw);
  const provider = typeof rec?.provider === 'string' ? rec.provider.trim() : '';
  const model = typeof rec?.model === 'string' ? rec.model.trim() : '';
  if (!provider || !model || provider === ACP_LEAD_PROVIDER) return null;
  const reasoningEffort = typeof rec?.reasoningEffort === 'string' && rec.reasoningEffort.trim()
    ? rec.reasoningEffort.trim()
    : undefined;
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

function mapStepStatus(raw: unknown): AcpStepEntry['status'] {
  const s = typeof raw === 'string' ? raw.toLowerCase() : '';
  if (s === 'completed' || s === 'done' || s === 'ok') return 'ok';
  if (s === 'failed' || s === 'error') return 'err';
  if (s === 'cancelled' || s === 'canceled') return 'warn';
  return 'running';
}

function isAgentTeamEnabled(ctx: Context, agent: unknown): boolean {
  const teams = typeof ctx?.get === 'function'
    ? (ctx.get('agentTeams' as never) as { isEnabled?: (caller: unknown) => boolean } | undefined)
    : undefined;
  if (!teams || typeof teams.isEnabled !== 'function' || !agent) return false;
  try {
    return teams.isEnabled(agent) === true;
  } catch {
    return false;
  }
}

async function resolveAgentPresetMetadata(
  ctx: Context,
  dshAgent: unknown,
  dshSession: unknown,
): Promise<{ readonly agentPresetId?: string; readonly agentPresetName?: string }> {
  const presets = typeof ctx?.get === 'function'
    ? (ctx.get('agentPresets' as never) as {
        composedPreset?: (agentCtx: unknown) => unknown;
        presetForSession?: (session: unknown) => unknown;
        list?: () => Promise<readonly unknown[]> | readonly unknown[];
      } | undefined)
    : undefined;
  if (!presets) return {};
  let presetId = '';
  try {
    const agentCtx = asObject(dshAgent)?.ctx;
    const fromAgent = agentCtx && typeof presets.composedPreset === 'function'
      ? presets.composedPreset(agentCtx)
      : undefined;
    if (typeof fromAgent === 'string' && fromAgent.trim()) {
      presetId = fromAgent.trim();
    }
  } catch {
    // Best-effort metadata lookup.
  }
  if (!presetId && dshSession) {
    try {
      const fromSession = typeof presets.presetForSession === 'function'
        ? presets.presetForSession(dshSession)
        : undefined;
      if (typeof fromSession === 'string' && fromSession.trim()) {
        presetId = fromSession.trim();
      }
    } catch {
      // Best-effort metadata lookup.
    }
  }
  if (!presetId) return {};
  let presetName: string | undefined;
  if (typeof presets.list === 'function') {
    try {
      const list = await presets.list();
      if (Array.isArray(list)) {
        for (const item of list) {
          const rec = asObject(item);
          if (rec?.id === presetId && typeof rec.name === 'string' && rec.name.trim()) {
            presetName = rec.name.trim();
            break;
          }
        }
      }
    } catch {
      // Fall back to presetId only.
    }
  }
  return {
    agentPresetId: presetId,
    ...(presetName ? { agentPresetName: presetName } : {}),
  };
}

function resolveSessionCwd(ctx: Context, agent: unknown): string {
  const rec = asObject(agent);
  const ws = asObject(rec?.workspace);
  const sess = asObject(rec?.session);
  const header = asObject(sess?.header);
  const projections = typeof ctx?.get === 'function'
    ? (ctx.get('sessionProjections' as never) as { stateOf?: (s: unknown, key: string) => unknown } | undefined)
    : undefined;
  let projDir = '';
  if (sess && typeof projections?.stateOf === 'function') {
    try {
      const wdState = projections.stateOf(sess, 'workingDirectory');
      const wdObj = asObject(wdState);
      if (typeof wdState === 'string' && wdState) projDir = wdState;
      else if (typeof wdObj?.directory === 'string' && wdObj.directory) projDir = wdObj.directory;
    } catch {
      // Fall back to direct service lookup below.
    }
  }
  const workingDir = typeof ctx?.get === 'function'
    ? (ctx.get('workingDirectory' as never) as { get?: (s: unknown) => unknown; defaultDirectory?: string } | undefined)
    : undefined;
  let dynamicDir = '';
  if (sess && typeof workingDir?.get === 'function') {
    try {
      const got = workingDir.get(sess);
      const gotObj = asObject(got);
      if (typeof got === 'string' && got) dynamicDir = got;
      else if (typeof gotObj?.directory === 'string' && gotObj.directory) dynamicDir = gotObj.directory;
    } catch {
      // Fall back safely.
    }
  }
  const rawCandidate =
    projDir ||
    dynamicDir ||
    (typeof ws?.directory === 'string' && ws.directory) ||
    (typeof header?.cwd === 'string' && header.cwd) ||
    (typeof workingDir?.defaultDirectory === 'string' && workingDir.defaultDirectory) ||
    process.cwd();
  return resolvePathRealSafe(rawCandidate, process.cwd());
}

async function ensureDirOrThrow(cwd: string): Promise<void> {
  if (!isAbsolute(cwd)) {
    throw new AcpLeadError('ACP_CWD_INVALID', 'Session working directory must be an absolute path.');
  }
  const info = await stat(cwd).catch(() => null);
  if (!info?.isDirectory()) {
    throw new AcpLeadError('ACP_CWD_INVALID', `Working directory does not exist: ${cwd}`);
  }
}

function extractTextFromParts(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const chunks: string[] = [];
  for (const part of content) {
    const rec = asObject(part);
    if (!rec) continue;
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
      chunks.push(rec.text);
    } else if (rec.type === 'file') {
      const ref = asObject(rec.attachment) ?? rec;
      const name = typeof ref.name === 'string' && ref.name ? ref.name : 'file';
      chunks.push(`[附件文件：${name}]`);
    } else if (rec.type === 'image') {
      const ref = asObject(rec.attachment) ?? rec;
      const label = typeof ref.name === 'string' && ref.name ? ref.name : 'image';
      chunks.push(`[附件图片：${label}]`);
    }
  }
  return chunks.join('\n');
}

function formatTranscriptHistory(messages: readonly Record<string, unknown>[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    const role = typeof msg.role === 'string' ? msg.role : '';
    if (role === 'system') continue;
    const text = extractTextFromParts(msg.content);
    if (!text.trim()) continue;
    const tag = role === 'assistant' ? 'Assistant' : role === 'tool' ? 'ToolResult' : 'User';
    lines.push(`[${tag}]\n${text}`);
  }
  return lines.join('\n\n');
}

function toPendingView(latch: AcpPermissionLatch | null): AcpLeadPendingPermission | null {
  if (!latch || latch.isSettled) return null;
  return {
    requestId: latch.view.requestId,
    title: latch.view.title,
    detail: latch.view.detail,
    kind: latch.view.kind,
    hardguard: latch.view.hardguard,
  };
}

function normalizeTokenInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

export function buildAcpUsageChunk(usage: AcpUsageInfo): Record<string, unknown> | null {
  const inputTokens = normalizeTokenInt(usage.inputTokens) ?? 0;
  const outputTokens = normalizeTokenInt(usage.outputTokens) ?? 0;
  const totalTokens = normalizeTokenInt(usage.totalTokens);
  const cacheReadTokens = normalizeTokenInt(usage.cachedReadTokens);
  const cacheWriteTokens = normalizeTokenInt(usage.cachedWriteTokens);
  const reasoningTokens = normalizeTokenInt(usage.thoughtTokens);
  const hasNonZero =
    inputTokens > 0 ||
    outputTokens > 0 ||
    (totalTokens !== undefined && totalTokens > 0) ||
    (cacheReadTokens !== undefined && cacheReadTokens > 0) ||
    (cacheWriteTokens !== undefined && cacheWriteTokens > 0) ||
    (reasoningTokens !== undefined && reasoningTokens > 0);
  if (!hasNonZero) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function readSessionEvents(session: unknown): readonly Record<string, unknown>[] {
  const sessionObj = asObject(session);
  if (!sessionObj) return [];
  const rawEvents = typeof sessionObj.snapshotEvents === 'function'
    ? (sessionObj.snapshotEvents as () => unknown)()
    : sessionObj.events;
  if (!Array.isArray(rawEvents)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of rawEvents) {
    const rec = asObject(item);
    if (rec) out.push(rec);
  }
  return out;
}

function sessionHasStarted(session: unknown): boolean {
  return readSessionEvents(session).some(
    (ev) => ev.type === 'turn/start' || ev.type === 'user/message' || ev.type === 'assistant/message',
  );
}

function findLastLeadHandoff(session: unknown): { readonly direction: 'enter' | 'exit'; readonly agentId: string } | null {
  const events = readSessionEvents(session);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type !== ACP_LEAD_RECORD_HANDOFF) continue;
    const data = asObject(events[i].data);
    if (!data) continue;
    return {
      direction: data.direction === 'exit' ? 'exit' : 'enter',
      agentId: typeof data.agentId === 'string' ? data.agentId : '',
    };
  }
  return null;
}

export function createAcpLeadService(deps: AcpLeadServiceDeps) {
  const { ctx, store } = deps;
  const flushIntervalMs = deps.flushIntervalMs ?? ACP_FLUSH_INTERVAL_MS;
  let resolvedAppendRecord: ((session: unknown, type: string, data: unknown) => unknown) | null = deps.appendRecord ?? null;
  const loadAppendRecord = createAppendPluginRecordLoader(ctx, deps.appendRecord as never);

  async function ensureAppendRecord() {
    if (!resolvedAppendRecord) {
      resolvedAppendRecord = (await loadAppendRecord()) as ((session: unknown, type: string, data: unknown) => unknown) | null;
    }
    return resolvedAppendRecord;
  }

  const sessions = new Map<string, InternalLeadSession>();
  const cachedOptionsByAgent = new Map<string, AcpDiscoveredOption[]>();
  const cachedContextWindowByAgent = new Map<string, { readonly contextWindow: number; readonly updatedAt: number }>();
  const sessionOpChains = new Map<string, Promise<unknown>>();
  const activeBridges = new Set<AcpMcpBridgeHandle>();
  const streamSubscribers = new Set<() => void>();
  let globalRevision = 0;
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const eventHost = ctx as unknown as {
    on?: (
      name: string,
      listener: (payload: unknown, next?: () => Promise<unknown>) => Promise<unknown>,
    ) => () => void;
  };
  const disposePreStep = typeof eventHost?.on === 'function'
    ? eventHost.on('agent/pre-step', async (payload: unknown, next?: () => Promise<unknown>) => {
        const decision = typeof next === 'function' ? await next() : undefined;
        if (disposed) return decision;
        const decisionObj = asObject(decision);
        if (!decisionObj || decisionObj.kind === 'reject') return decision;
        const payloadObj = asObject(payload);
        const signal = payloadObj?.signal as { aborted?: boolean } | undefined;
        if (signal?.aborted) return decision;
        const step = typeof payloadObj?.step === 'number' ? payloadObj.step : undefined;
        const claimedMessages = Array.isArray(payloadObj?.messages) ? payloadObj.messages : [];
        const decisionMessages = Array.isArray(decisionObj.messages) ? decisionObj.messages : null;
        if (decisionMessages && decisionMessages.length === 0 && (step === 1 || claimedMessages.length > 0)) {
          return decision;
        }
        const selection = asObject(payloadObj?.modelSelection);
        const provider = typeof selection?.provider === 'string' ? selection.provider : '';
        const modelId = typeof selection?.model === 'string' ? selection.model.trim() : '';
        if (provider !== ACP_LEAD_PROVIDER || !modelId) return decision;

        const dshAgent = payloadObj?.agent;
        const dshSession = asObject(dshAgent)?.session;
        if (!dshSession) return decision;
        const sessionId = extractSessionId(dshSession);

        await ensureAppendRecord();
        if (disposed || signal?.aborted) return decision;
        const existingHandoff = findLastLeadHandoff(dshSession);
        if (existingHandoff?.direction === 'enter' && existingHandoff.agentId === modelId) {
          return decision;
        }

        const state = hydrateFromAgent(dshAgent);
        let agentName = state.agentId === modelId ? state.agentName : null;
        let emblem = state.agentId === modelId ? state.emblem : null;
        if (!agentName || !emblem) {
          const loaded = await store.load().catch(() => null);
          if (disposed || signal?.aborted) return decision;
          const cfg = loaded?.ok ? loaded.state.agents.find((item) => item.id === modelId) : undefined;
          if (cfg) {
            agentName = agentName || cfg.displayName;
            emblem = emblem || cfg.emblem;
          }
          const latestHandoff = findLastLeadHandoff(dshSession);
          if (latestHandoff?.direction === 'enter' && latestHandoff.agentId === modelId) {
            return decision;
          }
        }

        const presetMeta = await resolveAgentPresetMetadata(ctx, dshAgent, dshSession);
        if (disposed || signal?.aborted) return decision;
        await appendHandoffRecordIfNeeded(
          dshSession,
          {
            sessionId,
            direction: 'enter',
            agentId: modelId,
            agentName: agentName || modelId,
            emblem: emblem || 'AC',
            ...presetMeta,
            at: Date.now(),
          },
          (last) => Boolean(signal?.aborted) || (last?.direction === 'enter' && last.agentId === modelId),
        );
        return decision;
      })
    : undefined;

  function toView(s: InternalLeadSession): AcpLeadSessionView {
    const discovered = s.discoveredOptions.length > 0
      ? s.discoveredOptions
      : (s.agentId ? cachedOptionsByAgent.get(s.agentId) : undefined);
    return {
      sessionId: s.sessionId,
      active: s.active,
      agentId: s.agentId,
      agentName: s.agentName,
      emblem: s.emblem,
      status: s.status,
      ...(s.waitingKind ? { waitingKind: s.waitingKind } : {}),
      pendingPermission: toPendingView(s.pendingLatch),
      summary: s.summary,
      steps: s.steps.map((step) => ({ ...step })),
      plan: s.plan.map((entry) => ({ ...entry })),
      configOptions: { ...s.configOptions },
      ...(discovered && discovered.length > 0 ? { discoveredOptions: discovered.map((o) => ({ ...o })) } : {}),
      nativeFallbackSelection: s.nativeFallbackSelection ? { ...s.nativeFallbackSelection } : null,
      ...(s.contextUsage ? { contextUsage: { ...s.contextUsage } } : {}),
      ...(s.runId ? { currentRunId: s.runId } : {}),
      ...(s.errorCode ? { errorCode: s.errorCode } : {}),
      ...(s.errorMessage ? { errorMessage: s.errorMessage } : {}),
      updatedAt: s.updatedAt,
    };
  }

  function buildFrame(): AcpLeadStreamFrame {
    const ordered = [...sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((item) => toView(item));
    return { revision: globalRevision, sessions: ordered };
  }

  function notifyNow(): void {
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    for (const wake of streamSubscribers) {
      try {
        wake();
      } catch {
        // Ignore subscriber wake failures cleanly.
      }
    }
  }

  function scheduleNotify(immediate: boolean): void {
    globalRevision += 1;
    if (immediate) {
      notifyNow();
      return;
    }
    if (!broadcastTimer) {
      broadcastTimer = setTimeout(() => {
        broadcastTimer = null;
        notifyNow();
      }, 60);
    }
  }

  function createEmptyState(sessionId: string): InternalLeadSession {
    return {
      sessionId,
      active: false,
      agentId: null,
      agentName: null,
      emblem: null,
      status: 'idle',
      summary: '',
      steps: [],
      plan: [],
      configOptions: {},
      discoveredOptions: [],
      nativeFallbackSelection: null,
      contextUsage: null,
      updatedAt: Date.now(),
      acpSessionId: null,
      acpSessionAgentId: null,
      acpSessionCwd: null,
      conn: null,
      bridge: null,
      connAgentId: null,
      connResolvedPath: null,
      connFingerprint: null,
      connCwd: null,
      appliedConfigSignature: null,
      historySynced: false,
      lastSentMessageCount: 0,
      lastSentMessageId: null,
      turnCount: 0,
      turnEpoch: 0,
      turnActive: false,
      pendingLatch: null,
      permissionChain: Promise.resolve(),
      lastDurableFlushAt: 0,
      durableTimer: null,
      runId: `acp-lead-${randomUUID().slice(0, 8)}`,
      outputTail: '',
      anchorSeq: 0,
    };
  }

  function resetAgentScopedSessionState(state: InternalLeadSession, clearConfigAndMeta = true): void {
    if (clearConfigAndMeta) {
      state.agentName = null;
      state.emblem = null;
      state.discoveredOptions = [];
      state.appliedConfigSignature = null;
      state.configOptions = {};
    }
    state.acpSessionId = null;
    state.acpSessionAgentId = null;
    state.acpSessionCwd = null;
    state.contextUsage = null;
    state.historySynced = false;
    state.lastSentMessageCount = 0;
    state.lastSentMessageId = null;
  }

  function hydrateFromAgent(agent: unknown): InternalLeadSession {
    const rec = asObject(agent);
    const session = rec?.session;
    const sessionId = extractSessionId(session);
    const existing = sessions.get(sessionId);
    const state = existing ?? createEmptyState(sessionId);

    if (!existing) {
      const events = readSessionEvents(session);
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (ev.type !== ACP_LEAD_RECORD_STATE) continue;
        const data = asObject(ev.data);
        if (!data) continue;
        state.active = data.active === true;
        state.agentId = typeof data.agentId === 'string' ? data.agentId : null;
        state.agentName = typeof data.agentName === 'string' ? data.agentName : null;
        state.emblem = typeof data.emblem === 'string' ? data.emblem : null;
        state.acpSessionId = typeof data.acpSessionId === 'string' ? data.acpSessionId : null;
        state.acpSessionAgentId = state.agentId;
        state.acpSessionCwd = typeof data.acpSessionCwd === 'string' ? data.acpSessionCwd : null;
        state.configOptions = asObject(data.configOptions)
          ? { ...(data.configOptions as AcpConfigOptions) }
          : {};
        state.nativeFallbackSelection = normalizeNativeSelection(data.nativeFallbackSelection);
        state.contextUsage = normalizeAcpContextUsage(data.contextUsage) ?? null;
        const hydratedUpdatedAt = typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) && data.updatedAt > 0
          ? data.updatedAt
          : 0;
        if (hydratedUpdatedAt > 0) {
          state.updatedAt = hydratedUpdatedAt;
        }
        if (state.agentId && state.contextUsage) {
          const hydratedWindow = normalizeAdapterContextWindow(state.contextUsage.size);
          if (hydratedWindow !== undefined) {
            const prev = cachedContextWindowByAgent.get(state.agentId);
            if (
              !prev
              || hydratedUpdatedAt > prev.updatedAt
              || (hydratedUpdatedAt === prev.updatedAt && hydratedWindow > prev.contextWindow)
            ) {
              cachedContextWindowByAgent.set(state.agentId, {
                contextWindow: hydratedWindow,
                updatedAt: hydratedUpdatedAt,
              });
            }
          }
        }
        if (state.active) {
          state.summary = state.agentName ? `由 ${state.agentName} 接管` : '外部编程助手已接管';
        }
        break;
      }
      sessions.set(sessionId, state);
    }

    const modelObj = asObject(rec?.model);
    if (typeof modelObj?.current === 'function') {
      const current = (modelObj.current as () => unknown)();
      const curRec = asObject(current);
      if (curRec?.provider === ACP_LEAD_PROVIDER && typeof curRec.model === 'string') {
        if (state.agentId && state.agentId !== curRec.model) {
          resetAgentScopedSessionState(state, true);
        } else if (state.acpSessionAgentId && state.acpSessionAgentId !== curRec.model) {
          resetAgentScopedSessionState(state, false);
        }
        state.active = true;
        state.agentId = curRec.model;
      } else {
        const nativeCur = normalizeNativeSelection(current);
        if (nativeCur) {
          state.nativeFallbackSelection = nativeCur;
          if (state.active && !state.turnActive) {
            state.active = false;
            state.discoveredOptions = [];
            state.appliedConfigSignature = null;
            resetAgentScopedSessionState(state, false);
            void closeSessionConnection(state);
          }
        }
      }
    }

    return state;
  }

  async function appendRecordSafe(session: unknown, type: string, data: unknown): Promise<number | null> {
    if (!session) return null;
    const fn = await ensureAppendRecord();
    if (!fn) return null;
    try {
      const seq = fn(session, type, data);
      return typeof seq === 'number' && Number.isFinite(seq) ? seq : null;
    } catch {
      return null;
    }
  }

  async function appendHandoffRecordIfNeeded(
    session: unknown,
    data: Record<string, unknown>,
    shouldSkip: (last: ReturnType<typeof findLastLeadHandoff>) => boolean,
  ): Promise<number | null> {
    if (!session) return null;
    const fn = resolvedAppendRecord ?? await ensureAppendRecord();
    if (!fn || disposed) return null;
    if (shouldSkip(findLastLeadHandoff(session))) return null;
    try {
      const seq = fn(session, ACP_LEAD_RECORD_HANDOFF, data);
      return typeof seq === 'number' && Number.isFinite(seq) ? seq : null;
    } catch {
      return null;
    }
  }

  function appendStateRecord(session: unknown, state: InternalLeadSession): Promise<number | null> {
    return appendRecordSafe(session, ACP_LEAD_RECORD_STATE, {
      sessionId: state.sessionId,
      active: state.active,
      agentId: state.agentId,
      agentName: state.agentName,
      emblem: state.emblem,
      acpSessionId: state.acpSessionId,
      acpSessionCwd: state.acpSessionCwd,
      configOptions: state.configOptions,
      nativeFallbackSelection: state.nativeFallbackSelection,
      ...(state.contextUsage ? { contextUsage: { ...state.contextUsage } } : {}),
      updatedAt: Date.now(),
    });
  }

  function flushDurableProgress(
    session: unknown,
    state: InternalLeadSession,
    type: typeof ACP_PLUGIN_RECORD_START | typeof ACP_PLUGIN_RECORD_UPDATE | typeof ACP_PLUGIN_RECORD_END,
    immediate: boolean,
    statusOverride?: 'done' | 'stopped' | 'error' | 'running' | 'waiting',
  ): void {
    if (!session || !resolvedAppendRecord) return;
    if (state.durableTimer && immediate) {
      clearTimeout(state.durableTimer);
      state.durableTimer = null;
    }
    const writeNow = () => {
      try {
        const seq = resolvedAppendRecord?.(session, type, {
          runId: state.runId,
          acpSessionId: state.acpSessionId,
          childSessionId: null,
          parentSessionId: state.sessionId,
          agentId: state.agentId ?? 'unknown',
          agentName: state.agentName ?? state.agentId ?? 'ACP',
          emblem: state.emblem ?? 'AC',
          title: state.agentName ? `${state.agentName} 主会话直连` : '主会话直连',
          cwd: state.connCwd ?? '',
          status: statusOverride
            ?? (state.status === 'waiting_permission' ? 'waiting' : state.status === 'running' ? 'running' : state.status === 'error' ? 'error' : 'done'),
          ...(state.waitingKind ? { waitingKind: state.waitingKind } : {}),
          ...(state.errorCode ? { errorCode: state.errorCode } : {}),
          ...(state.errorMessage ? { errorMessage: state.errorMessage } : {}),
          activityPhase: state.pendingLatch ? 'waiting_approval' : state.turnActive ? 'tool' : 'idle',
          summary: state.summary,
          steps: state.steps.slice(-ACP_MAX_STEPS).map((s) => ({ ...s })),
          outputTail: '',
          startedAt: state.updatedAt,
          updatedAt: Date.now(),
          lastEventAt: Date.now(),
          eventCount: state.steps.length,
          turnCount: Math.max(1, state.turnCount),
        });
        if (type === ACP_PLUGIN_RECORD_START && typeof seq === 'number' && Number.isFinite(seq)) {
          state.anchorSeq = seq;
        }
        state.lastDurableFlushAt = Date.now();
      } catch {
        // Durable progress failure must never abort the active turn stream.
      }
    };
    if (immediate) {
      writeNow();
      return;
    }
    const elapsed = Date.now() - state.lastDurableFlushAt;
    if (elapsed >= flushIntervalMs) {
      writeNow();
      return;
    }
    if (!state.durableTimer) {
      const delay = Math.max(50, flushIntervalMs - elapsed);
      state.durableTimer = setTimeout(() => {
        state.durableTimer = null;
        writeNow();
      }, delay);
    }
  }

  async function closeSessionConnection(state: InternalLeadSession): Promise<void> {
    if (state.durableTimer) {
      clearTimeout(state.durableTimer);
      state.durableTimer = null;
    }
    if (state.pendingLatch && !state.pendingLatch.isSettled) {
      state.pendingLatch.cancel('Connection closed');
      state.pendingLatch = null;
    }
    const bridge = state.bridge;
    const conn = state.conn;
    state.bridge = null;
    state.conn = null;
    state.connAgentId = null;
    state.connResolvedPath = null;
    state.connFingerprint = null;
    state.connCwd = null;
    state.appliedConfigSignature = null;
    state.historySynced = false;
    state.lastSentMessageCount = 0;
    state.lastSentMessageId = null;
    const ops: Promise<unknown>[] = [];
    if (bridge) {
      activeBridges.delete(bridge);
      ops.push(bridge.close().catch(() => undefined));
    }
    if (conn) {
      ops.push(conn.close().catch(() => undefined));
    }
    await Promise.allSettled(ops);
  }

  function resolveGlobalDefaultNative(): AcpLeadNativeModelRef | null {
    const defSvc = typeof ctx?.get === 'function'
      ? asObject(ctx.get('agentDefaultModel' as never))
      : null;
    for (const methodName of ['currentSelection', 'current', 'getSelection', 'readSelection']) {
      if (typeof defSvc?.[methodName] === 'function') {
        try {
          const picked = normalizeNativeSelection((defSvc[methodName] as () => unknown)());
          if (picked) return picked;
        } catch {
          // Try next accessor cleanly.
        }
      }
    }
    return null;
  }

  function resolveFallbackModelForState(state: InternalLeadSession | undefined): AcpLeadNativeModelRef | null {
    return state?.nativeFallbackSelection ?? resolveGlobalDefaultNative();
  }

  function pushStep(state: InternalLeadSession, step: AcpStepEntry): void {
    const idx = state.steps.findIndex((s) => s.id === step.id);
    if (idx >= 0) state.steps[idx] = step;
    else {
      state.steps.push(step);
      if (state.steps.length > ACP_MAX_STEPS) {
        state.steps.splice(0, state.steps.length - ACP_MAX_STEPS);
      }
    }
  }

  function extractReasoningSpec(
    options: readonly AcpDiscoveredOption[],
    activeConfigOptions?: Readonly<AcpConfigOptions> | null,
  ): {
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[];
    readonly defaultEffort?: string;
  } | undefined {
    const control = resolveAcpReasoningControl(options, activeConfigOptions);
    if (!control || control.efforts.length === 0) return undefined;
    const efforts = control.efforts.map((tier) => ({
      id: tier.id,
      name: tier.name,
      ...(tier.description ? { description: tier.description } : {}),
    }));
    const defaultEffort = control.defaultEffort && efforts.some((e) => e.id === control.defaultEffort)
      ? control.defaultEffort
      : undefined;
    return {
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  function recomputeCachedContextWindow(agentId: string): void {
    let bestWindow: number | undefined;
    let newestUpdatedAt = 0;
    for (const s of sessions.values()) {
      if (!s.active || s.agentId !== agentId) continue;
      const w = normalizeAdapterContextWindow(s.contextUsage?.size);
      if (w !== undefined) {
        bestWindow = bestWindow === undefined ? w : Math.max(bestWindow, w);
        if (s.updatedAt > newestUpdatedAt) newestUpdatedAt = s.updatedAt;
      }
    }
    if (bestWindow !== undefined) {
      cachedContextWindowByAgent.set(agentId, {
        contextWindow: bestWindow,
        updatedAt: newestUpdatedAt || Date.now(),
      });
    } else {
      cachedContextWindowByAgent.delete(agentId);
    }
  }

  function resolveAgentContextWindow(agentId: string): number {
    let activeMax: number | undefined;
    for (const s of sessions.values()) {
      if (!s.active || s.agentId !== agentId) continue;
      const w = normalizeAdapterContextWindow(s.contextUsage?.size);
      if (w !== undefined) {
        activeMax = activeMax === undefined ? w : Math.max(activeMax, w);
      }
    }
    return (
      activeMax
      ?? normalizeAdapterContextWindow(cachedContextWindowByAgent.get(agentId)?.contextWindow)
      ?? ACP_DEFAULT_CONTEXT_WINDOW
    );
  }

  async function resolveReasoningSpecForModel(
    agentId: string,
    defaultConfigOptions?: Readonly<AcpConfigOptions> | null,
  ): Promise<{
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[];
    readonly defaultEffort?: string;
  } | undefined> {
    const activeSessions = [...sessions.values()]
      .filter((s) => s.active && s.agentId === agentId)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const specs: Array<ReturnType<typeof extractReasoningSpec>> = [];
    if (activeSessions.length > 0) {
      for (const s of activeSessions) {
        const opts = s.discoveredOptions.length > 0
          ? s.discoveredOptions
          : await resolveDiscoveredOptionsForAgent(agentId, s);
        specs.push(extractReasoningSpec(opts, s.configOptions ?? defaultConfigOptions));
      }
    } else {
      const opts = await resolveDiscoveredOptionsForAgent(agentId);
      specs.push(extractReasoningSpec(opts, defaultConfigOptions));
    }

    const effortMap = new Map<string, { readonly id: string; readonly name: string; readonly description?: string }>();
    for (const spec of specs) {
      if (!spec) continue;
      for (const tier of spec.efforts) {
        if (!effortMap.has(tier.id)) {
          effortMap.set(tier.id, tier);
        }
      }
    }

    const agentsSvc = typeof ctx?.get === 'function'
      ? (ctx.get('agents' as never) as { list?: () => readonly unknown[] } | undefined)
      : undefined;
    if (typeof agentsSvc?.list === 'function') {
      for (const ag of agentsSvc.list()) {
        const cur = asObject((asObject(ag)?.model as { current?: () => unknown } | undefined)?.current?.());
        if (
          cur?.provider === ACP_LEAD_PROVIDER
          && cur.model === agentId
          && typeof cur.reasoningEffort === 'string'
          && cur.reasoningEffort.trim().length > 0
        ) {
          const effortId = cur.reasoningEffort;
          if (!effortMap.has(effortId)) {
            effortMap.set(effortId, { id: effortId, name: effortId });
          }
        }
      }
    }

    if (effortMap.size === 0) return undefined;
    const defaultEffort = specs[0]?.defaultEffort && effortMap.has(specs[0].defaultEffort)
      ? specs[0].defaultEffort
      : undefined;
    return {
      efforts: [...effortMap.values()],
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  function emitAdaptersUpdated(): void {
    (ctx as unknown as { emit?: (event: string, ...args: unknown[]) => void })?.emit?.('llm/adapters-updated');
  }

  async function resolveDiscoveredOptionsForAgent(
    agentId: string,
    preferredState?: InternalLeadSession,
  ): Promise<readonly AcpDiscoveredOption[]> {
    if (preferredState?.agentId === agentId && preferredState.discoveredOptions.length > 0) {
      return preferredState.discoveredOptions;
    }
    for (const s of sessions.values()) {
      if (s.active && s.agentId === agentId && s.discoveredOptions.length > 0) {
        return s.discoveredOptions;
      }
    }
    if (deps.getCachedDiscoveredOptions) {
      try {
        const loaded = await deps.getCachedDiscoveredOptions(agentId);
        if (Array.isArray(loaded) && loaded.length > 0) {
          const cloned = loaded.map((o) => ({ ...o }));
          cachedOptionsByAgent.set(agentId, cloned);
          return cloned;
        }
      } catch {
        // Ignore probe-cache read failures cleanly.
      }
    }
    const memCached = cachedOptionsByAgent.get(agentId);
    if (memCached && memCached.length > 0) return memCached;
    return [];
  }

  function syncDiscoveredOptions(agentId: string, options: readonly AcpDiscoveredOption[]): void {
    if (!agentId || !Array.isArray(options) || options.length === 0) return;
    const cloned = options.map((o) => ({ ...o }));
    cachedOptionsByAgent.set(agentId, cloned);
    let updatedAny = false;
    for (const s of sessions.values()) {
      if (s.agentId === agentId) {
        s.discoveredOptions = cloned.map((o) => ({ ...o }));
        s.updatedAt = Date.now();
        updatedAny = true;
      }
    }
    if (updatedAny) scheduleNotify(true);
  }

  function syncSingleSessionSelection(
    state: InternalLeadSession,
    dshAgent: unknown,
    reasoningEffort?: string,
  ): void {
    const modelCtrl = asObject(dshAgent)?.model as { current?: () => unknown; select?: (sel: unknown) => void } | undefined;
    if (!state.active || !state.agentId || typeof modelCtrl?.select !== 'function') return;
    const cur = typeof modelCtrl.current === 'function' ? asObject(modelCtrl.current()) : null;
    if (cur?.provider === ACP_LEAD_PROVIDER && cur.model === state.agentId && cur.reasoningEffort === reasoningEffort) {
      return;
    }
    // Strictly per-session selection; NEVER write ctx.agentDefaultModel.saveSelection.
    modelCtrl.select({
      provider: ACP_LEAD_PROVIDER,
      model: state.agentId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
  }

  function captureDiscoveredOptions(
    state: InternalLeadSession,
    agent: AcpAgentConfig,
    resolvedPath: string | null,
    options: readonly AcpDiscoveredOption[],
    capabilities?: AcpAgentCapabilitiesView | null,
    protocolVersion?: number | null,
    syncMode: 'initial' | 'overwrite' = 'overwrite',
    dshAgent?: unknown,
  ): void {
    if (!Array.isArray(options) || options.length === 0) return;
    const cloned = options.map((o) => ({ ...o }));
    const prevCached = cachedOptionsByAgent.get(agent.id);
    const catalogChanged = JSON.stringify(prevCached ?? null) !== JSON.stringify(cloned);
    state.discoveredOptions = cloned;
    cachedOptionsByAgent.set(agent.id, cloned);
    if (deps.recordDiscoveredOptions && resolvedPath) {
      void Promise.resolve(
        deps.recordDiscoveredOptions(agent, resolvedPath, cloned, capabilities ?? null, protocolVersion ?? null),
      ).catch(() => undefined);
    }
    for (const opt of cloned) {
      if (opt.currentValue === undefined) continue;
      if (syncMode === 'overwrite' || !Object.hasOwn(state.configOptions, opt.id)) {
        state.configOptions[opt.id] = opt.currentValue;
      }
    }
    const control = resolveAcpReasoningControl(cloned, state.configOptions);
    const nextEffort = control?.currentEffort ?? control?.defaultEffort;
    if (dshAgent) {
      syncSingleSessionSelection(state, dshAgent, nextEffort);
    }
    if (catalogChanged) {
      emitAdaptersUpdated();
    }
    scheduleNotify(true);
  }

  async function applySessionConfigOptions(
    conn: AcpClientConnection,
    acpSessionId: string,
    state: InternalLeadSession,
    desired: AcpConfigOptions,
    agentConfig?: AcpAgentConfig,
    dshAgent?: unknown,
    strict = false,
    implicitKeys?: ReadonlySet<string>,
    rejectedImplicitIds?: Set<string>,
    mutatedRef?: { applied: boolean },
    signal?: AbortSignal,
  ): Promise<void> {
    const entries = Object.entries(desired);
    if (entries.length === 0) return;
    const sig = JSON.stringify([...entries].sort(([a], [b]) => a.localeCompare(b)));
    if (state.appliedConfigSignature === sig) return;
    const KIND_PRIORITY: Record<string, number> = {
      model: 0,
      thought_level: 1,
      model_config: 2,
      mode: 3,
    };
    const orderedEntries = [...entries].sort(([idA], [idB]) => {
      const optA = conn.discoveredOptions.find((candidate) => candidate.id === idA);
      const optB = conn.discoveredOptions.find((candidate) => candidate.id === idB);
      const kindA = acpConfigKind(optA ?? { id: idA });
      const kindB = acpConfigKind(optB ?? { id: idB });
      const rankA = kindA ? (KIND_PRIORITY[kindA] ?? 4) : 4;
      const rankB = kindB ? (KIND_PRIORITY[kindB] ?? 4) : 4;
      return rankA - rankB || idA.localeCompare(idB);
    });
    const reconcileSkippedImplicit = (skippedId: string, rejectedValue?: AcpOptionValue) => {
      const liveOpt = conn.discoveredOptions.find((candidate) => candidate.id === skippedId);
      if (!liveOpt) {
        delete state.configOptions[skippedId];
        rejectedImplicitIds?.add(skippedId);
        return;
      }
      if (liveOpt.type === 'boolean') {
        if (typeof liveOpt.currentValue === 'boolean' && liveOpt.currentValue !== rejectedValue) {
          state.configOptions[skippedId] = liveOpt.currentValue;
        } else {
          delete state.configOptions[skippedId];
          rejectedImplicitIds?.add(skippedId);
        }
        return;
      }
      const liveChoices = flattenAcpOptionChoices(liveOpt);
      if (
        typeof liveOpt.currentValue === 'string' &&
        liveOpt.currentValue !== rejectedValue &&
        (liveChoices.length === 0 || liveChoices.some((c) => c.value === liveOpt.currentValue))
      ) {
        state.configOptions[skippedId] = liveOpt.currentValue;
      } else {
        delete state.configOptions[skippedId];
        rejectedImplicitIds?.add(skippedId);
      }
    };
    for (const [id, value] of orderedEntries) {
      if (signal?.aborted) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead config sync aborted.');
      }
      const opt = conn.discoveredOptions.find((candidate) => candidate.id === id);
      const isImplicit = implicitKeys?.has(id) === true;
      if (isImplicit && conn.hasConfigCatalogue) {
        if (!opt) {
          reconcileSkippedImplicit(id);
          continue;
        }
        if (opt.type === 'boolean') {
          if (typeof value !== 'boolean') {
            reconcileSkippedImplicit(id, value);
            continue;
          }
        } else {
          const choices = flattenAcpOptionChoices(opt);
          if (typeof value !== 'string' || (choices.length > 0 && !choices.some((c) => c.value === value))) {
            reconcileSkippedImplicit(id, value);
            continue;
          }
        }
      }
      const kind = acpConfigKind(opt ?? { id });
      const fallback = (kind === 'mode' || kind === 'model') && typeof value === 'string' ? kind : undefined;
      try {
        const updated = await conn.setConfigOption(acpSessionId, id, value, undefined, opt?.fallbackKind ?? fallback, signal);
        if (mutatedRef) mutatedRef.applied = true;
        if (agentConfig && updated.length > 0) {
          captureDiscoveredOptions(state, agentConfig, state.connResolvedPath, updated, conn.capabilities, conn.protocolVersion, 'initial', dshAgent);
        }
      } catch (err) {
        if ((!strict || isImplicit) && err instanceof AcpProtocolError && (err.code === 'ACP_METHOD_NOT_FOUND' || err.code === 'ACP_RPC_-32602')) {
          if (isImplicit) {
            reconcileSkippedImplicit(id, value);
          }
          continue;
        }
        throw err;
      }
    }
    const effectiveEntries = Object.entries(state.configOptions).sort(([a], [b]) => a.localeCompare(b));
    state.appliedConfigSignature = effectiveEntries.length > 0 ? JSON.stringify(effectiveEntries) : null;
  }

  async function convertMessagePartsToBlocks(
    parts: unknown,
    conn: AcpClientConnection,
    agentDisplayName: string,
    state: InternalLeadSession,
    signal?: AbortSignal,
  ): Promise<AcpPromptBlock[]> {
    const blocks: AcpPromptBlock[] = [];
    if (!Array.isArray(parts)) return blocks;
    const attachments = typeof ctx?.get === 'function'
      ? (ctx.get('attachments' as never) as {
          readImage?: (ref: unknown, signal?: AbortSignal) => Promise<{ data: Uint8Array; ref?: { mediaType?: string } }>;
          fileHostPath?: (ref: unknown) => string | undefined;
          imageHostPath?: (ref: unknown) => string | undefined;
        } | undefined)
      : undefined;

    for (const rawPart of parts) {
      const part = asObject(rawPart);
      if (!part) continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
        blocks.push({ type: 'text', text: part.text });
        continue;
      }
      if (part.type === 'file') {
        const ref = asObject(part.attachment) ?? part;
        const name = typeof ref.name === 'string' && ref.name ? ref.name : 'file';
        const bytes = typeof ref.bytes === 'number' ? ref.bytes : 0;
        const id = typeof ref.attachmentId === 'string' ? ref.attachmentId : '';
        let hostPath = '';
        if (typeof attachments?.fileHostPath === 'function') {
          try {
            hostPath = attachments.fileHostPath(ref) ?? '';
          } catch {
            hostPath = '';
          }
        }
        blocks.push({
          type: 'text',
          text: `[附件文件：${name}（${bytes} 字节${id ? `，id=${id}` : ''}${hostPath ? `，path=${hostPath}` : ''}）]`,
        });
        continue;
      }
      if (part.type === 'image') {
        const ref = asObject(part.attachment) ?? part;
        const name = typeof ref.name === 'string' && ref.name
          ? ref.name
          : typeof ref.attachmentId === 'string' && ref.attachmentId
            ? ref.attachmentId
            : 'image';
        if (part.offloaded === true) {
          let hostPath = '';
          if (typeof attachments?.imageHostPath === 'function') {
            try {
              hostPath = attachments.imageHostPath(ref) ?? '';
            } catch {
              hostPath = '';
            }
          } else if (typeof attachments?.fileHostPath === 'function') {
            try {
              hostPath = attachments.fileHostPath(ref) ?? '';
            } catch {
              hostPath = '';
            }
          }
          blocks.push({
            type: 'text',
            text: `[附件图片已卸载占位：文件名=${name}${hostPath ? `，path=${hostPath}` : ''}]`,
          });
          continue;
        }
        if (conn.capabilities.promptImage && typeof attachments?.readImage === 'function') {
          try {
            const stored = await attachments.readImage(ref, signal);
            const mimeType = stored.ref?.mediaType
              ?? (typeof ref.mediaType === 'string' && ref.mediaType ? ref.mediaType : 'image/png');
            const data = Buffer.from(stored.data).toString('base64');
            blocks.push({ type: 'image', mimeType, data });
            continue;
          } catch (err) {
            const msg = sanitizeAcpDisplayText(err instanceof Error ? err.message : String(err), 120);
            blocks.push({
              type: 'text',
              text: `[附件图片读取失败，已降级为文本提示：文件名=${name}，原因=${msg}]`,
            });
            pushStep(state, {
              id: `img-warn-${Date.now()}-${state.steps.length}`,
              status: 'warn',
              kind: '附件降级',
              detail: `图片 ${name} 读取失败：${msg}`,
            });
            continue;
          }
        }
        blocks.push({
          type: 'text',
          text: `[附件图片未发送：当前外部助手 (${agentDisplayName}) 不支持图片输入，文件名=${name}]`,
        });
        pushStep(state, {
          id: `img-unsupported-${Date.now()}-${state.steps.length}`,
          status: 'warn',
          kind: '附件降级',
          detail: `${agentDisplayName} 不支持图片输入，已附加文本提示 (${name})`,
        });
      }
    }
    return blocks;
  }

  async function buildPromptBlocksForTurn(
    options: LeadGenerateOptions,
    state: InternalLeadSession,
    conn: AcpClientConnection,
    agentConfig: AcpAgentConfig,
    dshAgent: unknown,
    cwd: string,
  ): Promise<AcpPromptBlock[]> {
    const blocks: AcpPromptBlock[] = [];
    const messages = Array.isArray(options.messages) ? options.messages : [];
    const teamEnabled = isAgentTeamEnabled(ctx, dshAgent);

    if (!state.historySynced) {
      const sysTexts = messages
        .filter((m) => m.role === 'system')
        .map((m) => stripOfficialPtcAndDisclosureFromSystemPrompt(extractTextFromParts(m.content)))
        .filter((t) => t.trim().length > 0);
      if (typeof options.system === 'string' && options.system.trim()) {
        const cleanedSystem = stripOfficialPtcAndDisclosureFromSystemPrompt(options.system);
        if (cleanedSystem) sysTexts.unshift(cleanedSystem);
      }
      sysTexts.push(
        [
          '# 外部编程助手主会话运行约定',
          `- 工作目录权威路径：当前会话唯一权威工作目录为 DSH 提供的 \`cwd\`（${cwd}）；若启动包装层自动附加了 \`antigravity-cli/skills\` 或其他次级默认目录，一律忽略，不得将其当作项目根目录。`,
          '- 技能读取沙箱回退：读取 `~/.dsh/skills/**` 等 DSH 技能文件或沙箱路径外文件时若被你的原生只读沙箱拦截，请直接调用 `omnisurge-dsh-bridge` 暴露的 `read` 工具。',
          `- 工具路由分工：\`${cwd}\` 内的常规本地文件读写、代码搜索与本地终端命令优先使用你自身的原生工具；DSH 专属能力（团队协作/子代理 \`subagent\`/\`team_task_*\`、环境笔记、受沙箱拦截的技能读取、联网搜索、文档/OCR 解析，以及全部已挂载下游 \`mcp__*\` 工具）通过 \`omnisurge-dsh-bridge\` 调用。`,
          '- 下游 MCP 工具已全量直挂：所有可用下游 `mcp__*` 工具已直接挂载于 `omnisurge-dsh-bridge`，可直接按工具名调用，无需也不会存在 `mcp_search_tools` 或 `mcp_load_tools`。',
          '- 本地文件链接格式：回复中引用本地文件或图片时，请直接写工作区相对路径或本地绝对路径（如 `[file](/abs/path.ts#L10-L20)` 或 `![图](/abs/img.png)`），不要使用 `file://` 协议前缀，否则前端无法直接打开。',
        ].join('\n'),
      );
      if (teamEnabled) {
        sysTexts.push(
          '团队模式已启用：请优先通过桥接的 `subagent` / `subagent_fork` / `list_agents` / `send_message` / `wait_agent` 与 `team_task_*` 工具协同 DSH 子代理并同步共享任务板，不要私下创建脱离任务板的孤立后台代理。',
        );
      }
      if (sysTexts.length > 0) {
        blocks.push({ type: 'text', text: `[DSH 会话上下文与指令]\n${sysTexts.join('\n\n')}` });
      }
      const nonSystem = messages.filter((m) => m.role !== 'system');
      if (nonSystem.length > 1) {
        const priorText = formatTranscriptHistory(nonSystem.slice(0, -1));
        if (priorText.trim()) {
          blocks.push({ type: 'text', text: `[先前对话历史]\n${priorText}` });
        }
      }
      const latest = nonSystem[nonSystem.length - 1];
      if (latest) {
        blocks.push(...await convertMessagePartsToBlocks(latest.content, conn, agentConfig.displayName, state, options.signal));
      }
    } else {
      const trailingUnsentMessages = (list: readonly Record<string, unknown>[]): Record<string, unknown>[] => {
        const nonSystemList = list.filter((m) => m.role !== 'system');
        let lastAssistantIdx = -1;
        for (let i = nonSystemList.length - 1; i >= 0; i -= 1) {
          if (nonSystemList[i].role === 'assistant') {
            lastAssistantIdx = i;
            break;
          }
        }
        if (lastAssistantIdx >= 0 && lastAssistantIdx < nonSystemList.length - 1) {
          return nonSystemList.slice(lastAssistantIdx + 1);
        }
        return nonSystemList.length > 0 ? [nonSystemList[nonSystemList.length - 1]] : [];
      };
      let deltaMessages: readonly Record<string, unknown>[] = [];
      if (state.lastSentMessageId) {
        let lastIdx = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.id === state.lastSentMessageId) {
            lastIdx = i;
            break;
          }
        }
        deltaMessages = lastIdx >= 0
          ? messages.slice(lastIdx + 1).filter((m) => m.role !== 'system' && m.role !== 'assistant')
          : trailingUnsentMessages(messages);
      } else if (state.lastSentMessageCount > 0 && state.lastSentMessageCount < messages.length) {
        deltaMessages = messages.slice(state.lastSentMessageCount).filter((m) => m.role !== 'system' && m.role !== 'assistant');
      } else {
        deltaMessages = trailingUnsentMessages(messages);
      }
      for (const msg of deltaMessages) {
        blocks.push(...await convertMessagePartsToBlocks(msg.content, conn, agentConfig.displayName, state, options.signal));
      }
    }

    if (blocks.length === 0) {
      blocks.push({ type: 'text', text: '(继续)' });
    }
    return blocks;
  }

  async function ensureLiveConnection(
    state: InternalLeadSession,
    agentConfig: AcpAgentConfig,
    dshAgent: unknown,
    dshSession: unknown,
    cwd: string,
    expectedEpoch: number,
    signal?: AbortSignal,
  ): Promise<{ readonly conn: AcpClientConnection; readonly acpSessionId: string; readonly reconnected: boolean }> {
    const isStale = () => disposed || state.turnEpoch !== expectedEpoch || Boolean(signal?.aborted);
    const resolveBinary = deps.resolveBinary ?? resolveAcpBinary;
    const detected = await resolveBinary(agentConfig.command, { agentId: agentConfig.id });
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }
    if (!detected.found || !detected.resolvedPath) {
      throw new AcpLeadError('ACP_BINARY_NOT_FOUND', `External ACP command "${agentConfig.command}" was not found.`);
    }
    const secrets = await resolveAcpAgentSecrets(deps.credentials(), agentConfig);
    const loaded = await store.load();
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }
    const fingerprint = computeAcpAgentFingerprint(agentConfig, detected.resolvedPath, []);
    const bridgeFingerprint = JSON.stringify({
      lead: true,
      enabled: true,
    });
    const expectedConnKey = `${fingerprint}:${bridgeFingerprint}`;

    if (
      state.conn?.isAlive &&
      state.connAgentId === agentConfig.id &&
      state.connFingerprint === expectedConnKey &&
      state.connCwd === cwd &&
      state.acpSessionId
    ) {
      state.bridge?.setTurnActive(true);
      return { conn: state.conn, acpSessionId: state.acpSessionId, reconnected: false };
    }

    await closeSessionConnection(state);
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }

    const launchEnv = deps.launchEnvironment
      ?? (typeof ctx?.get === 'function'
        ? (ctx.get('launchEnvironment' as never) as AcpLaunchEnvironment | undefined)
        : undefined);
    const conn = new AcpClientConnection({
      command: detected.resolvedPath,
      configuredCommand: agentConfig.command,
      agentId: agentConfig.id,
      profileDir: store.getProfileDir(),
      args: agentConfig.args,
      cwd,
      env: agentConfig.env,
      secrets,
      ...(launchEnv ? { launchEnvironment: launchEnv } : {}),
    });

    await conn.start();
    let bridge: AcpMcpBridgeHandle | null = null;
    try {
      if (isStale()) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }
      const init = await conn.initialize({ signal });
      if (isStale()) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }
      const methodId = apiKeyMethod(init, secrets);
      if (methodId) {
        await conn.authenticate(methodId, undefined, signal);
        if (isStale()) {
          throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
        }
      }

      let mcpServers: AcpMcpServerEntry[] = [];
      if (conn.capabilities.mcpHttp === true) {
        bridge = await createAcpMcpBridge({
          ctx,
          mode: 'lead',
          agent: dshAgent,
          policy: loaded.state.settings.mcpBridge,
          ...(deps.knownMcpServers ? { knownMcpServers: deps.knownMcpServers } : {}),
          isTeamModeEnabled: () => isAgentTeamEnabled(ctx, dshAgent),
          redact: (text) => conn.redact(text),
          isTurnActive: () => !disposed && state.turnActive,
        });
        conn.addRedactedSecrets([bridge.token]);
        activeBridges.add(bridge);
        mcpServers = [bridge.mcpServerEntry];
        if (isStale()) {
          throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
        }
      }

      let acpSessionId: string;
      const canTryResume = Boolean(
        state.acpSessionId &&
        state.acpSessionAgentId === agentConfig.id &&
        state.acpSessionCwd === cwd,
      );
      let resumed = false;
      if (canTryResume && state.acpSessionId) {
        try {
          await conn.resumeOrLoadSession(state.acpSessionId, cwd, undefined, mcpServers, signal);
          acpSessionId = state.acpSessionId;
          resumed = true;
        } catch {
          if (isStale()) {
            throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
          }
          const created = await conn.newSession(cwd, undefined, mcpServers, signal);
          acpSessionId = created.sessionId;
        }
      } else {
        const created = await conn.newSession(cwd, undefined, mcpServers, signal);
        acpSessionId = created.sessionId;
      }

      if (isStale()) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }

      state.conn = conn;
      state.bridge = bridge;
      state.connAgentId = agentConfig.id;
      state.connResolvedPath = detected.resolvedPath;
      state.connFingerprint = expectedConnKey;
      state.connCwd = cwd;
      state.acpSessionId = acpSessionId;
      state.acpSessionAgentId = agentConfig.id;
      state.acpSessionCwd = cwd;
      state.appliedConfigSignature = null;
      state.historySynced = resumed;
      if (conn.discoveredOptions.length > 0) {
        captureDiscoveredOptions(
          state,
          agentConfig,
          detected.resolvedPath,
          conn.discoveredOptions,
          conn.capabilities,
          conn.protocolVersion,
          'initial',
          dshAgent,
        );
      } else if (dshAgent) {
        const modelObj = asObject(dshAgent)?.model as { current?: () => unknown } | undefined;
        const curRec = typeof modelObj?.current === 'function' ? asObject(modelObj.current()) : null;
        if (curRec?.provider !== ACP_LEAD_PROVIDER || curRec.model !== agentConfig.id) {
          syncSingleSessionSelection(state, dshAgent);
        }
      }
      void appendStateRecord(dshSession, state);
      return { conn, acpSessionId, reconnected: true };
    } catch (err) {
      if (bridge) {
        activeBridges.delete(bridge);
        await bridge.close().catch(() => undefined);
      }
      await conn.close().catch(() => undefined);
      throw err;
    }
  }

  async function* streamTurn(options: LeadGenerateOptions): AsyncIterable<LeadLlmStreamChunk> {
    if (disposed) {
      throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');
    }
    const agentsSvc = typeof ctx?.get === 'function'
      ? (ctx.get('agents' as never) as { get?: (id: string) => unknown } | undefined)
      : undefined;
    const dshAgent = options.sessionId ? agentsSvc?.get?.(options.sessionId) : undefined;
    const state = dshAgent ? hydrateFromAgent(dshAgent) : (options.sessionId ? sessions.get(options.sessionId) : undefined);

    // Non-conversation purposes (title generation, compaction, etc.) must NEVER hijack ACP.
    if (typeof options.purpose === 'string' && options.purpose.trim().length > 0) {
      const fallback = resolveFallbackModelForState(state);
      const llm = typeof ctx?.get === 'function'
        ? (ctx.get('llm' as never) as { stream?: (opts: Record<string, unknown>) => AsyncIterable<LeadLlmStreamChunk> } | undefined)
        : undefined;
      if (!fallback || typeof llm?.stream !== 'function') {
        throw new AcpLeadError(
          'ACP_LEAD_AUXILIARY_UNSUPPORTED',
          `Auxiliary purpose "${options.purpose}" cannot run on external ACP adapter without a native fallback model.`,
        );
      }
      const { reasoningEffort: _dropAcpReasoningEffort, ...forwardOptions } = options;
      yield* llm.stream({
        ...forwardOptions,
        provider: fallback.provider,
        model: fallback.model,
        ...(fallback.reasoningEffort ? { reasoningEffort: fallback.reasoningEffort } : {}),
      });
      return;
    }

    if (!options.sessionId || !dshAgent || !state) {
      throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', 'Active DSH session is required for ACP Lead Direct Mode.');
    }

    const dshSession = asObject(dshAgent)?.session;
    const loaded = await store.load();
    if (!loaded.ok) {
      throw new AcpLeadError(loaded.code ?? 'ACP_STORE_CORRUPT', loaded.message ?? 'ACP store unavailable.');
    }
    const targetAgentId = options.model || state.agentId;
    const agentConfig = loaded.state.agents.find((item) => item.id === targetAgentId);
    if (!agentConfig) {
      throw new AcpLeadError('ACP_AGENT_NOT_FOUND', `ACP agent "${targetAgentId ?? ''}" was not found.`);
    }
    if (agentConfig.enabled === false) {
      throw new AcpLeadError('ACP_AGENT_DISABLED', `ACP agent "${agentConfig.id}" is disabled in settings.`);
    }

    const cwd = resolveSessionCwd(ctx, dshAgent);
    await ensureDirOrThrow(cwd);
    await ensureAppendRecord();

    const switchedStreamAgent = Boolean(
      (state.agentId && state.agentId !== agentConfig.id) ||
      (state.acpSessionAgentId && state.acpSessionAgentId !== agentConfig.id),
    );
    if (switchedStreamAgent) {
      resetAgentScopedSessionState(state, Boolean(state.agentId && state.agentId !== agentConfig.id));
    }
    state.active = true;
    state.agentId = agentConfig.id;
    state.agentName = agentConfig.displayName;
    state.emblem = agentConfig.emblem;
    if (dshAgent) {
      const modelObj = asObject(dshAgent)?.model as { current?: () => unknown } | undefined;
      const curRec = typeof modelObj?.current === 'function' ? asObject(modelObj.current()) : null;
      const preControl = resolveAcpReasoningControl(state.discoveredOptions, state.configOptions);
      const preEffort = preControl?.currentEffort
        ?? preControl?.defaultEffort
        ?? (typeof state.configOptions.thought_level === 'string' && state.configOptions.thought_level ? state.configOptions.thought_level : undefined);
      if (preEffort !== undefined || curRec?.provider !== ACP_LEAD_PROVIDER || curRec.model !== agentConfig.id) {
        syncSingleSessionSelection(state, dshAgent, preEffort);
      }
    }
    state.status = 'running';
    state.waitingKind = undefined;
    state.errorCode = undefined;
    state.errorMessage = undefined;
    state.turnEpoch += 1;
    const myEpoch = state.turnEpoch;
    state.turnCount += 1;
    state.runId = `acp-lead-${randomUUID().slice(0, 8)}`;
    state.turnActive = true;
    state.updatedAt = Date.now();
    state.steps = [];
    state.plan = [];
    state.outputTail = '';
    scheduleNotify(true);

    const chunkQueue: LeadLlmStreamChunk[] = [];
    let wakeReader = null as (() => void) | null;
    let streamDone = false;
    let consumerClosed = false;
    let streamFailure: unknown = null;
    let nextBlockIndex = 0;
    let openBlock: { readonly index: number; readonly type: 'reasoning' | 'text'; text: string } | null = null;
    let connRef: AcpClientConnection | null = null;
    let acpSessionIdRef: string | null = null;
    let abortListener: (() => void) | null = null;
    let durableStarted = false;
    let durableEnded = false;
    let turnCancelled = false;
    let turnContextUsageUpdated = false;

    const isTurnDead = () => disposed || consumerClosed || state.turnEpoch !== myEpoch || Boolean(options.signal?.aborted);

    const notifyReader = () => {
      const wake = wakeReader;
      wakeReader = null;
      wake?.();
    };

    const pushChunk = (chunk: LeadLlmStreamChunk) => {
      chunkQueue.push(chunk);
      notifyReader();
    };

    const textLinkNormalizer = createMarkdownFileLinkNormalizer();

    const closeOpenBlock = () => {
      if (!openBlock) return;
      pushChunk({
        type: 'block-end',
        index: openBlock.index,
        block: { type: openBlock.type, text: openBlock.text },
      });
      openBlock = null;
    };

    const appendDelta = (kind: 'reasoning' | 'text', text: string) => {
      if (!text) return;
      if (openBlock && openBlock.type !== kind) {
        closeOpenBlock();
      }
      if (!openBlock) {
        openBlock = { index: nextBlockIndex++, type: kind, text: '' };
        pushChunk({ type: 'block-start', index: openBlock.index, blockType: kind });
      }
      openBlock.text += text;
      pushChunk({
        type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
        index: openBlock.index,
        text,
      });
    };

    const flushPendingText = () => {
      const tail = textLinkNormalizer.flush();
      if (tail) appendDelta('text', tail);
    };

    try {
      const connRes = await ensureLiveConnection(
        state,
        agentConfig,
        dshAgent,
        dshSession,
        cwd,
        myEpoch,
        options.signal,
      );
      connRef = connRes.conn;
      acpSessionIdRef = connRes.acpSessionId;
      const conn = connRes.conn;
      const acpSessionId = connRes.acpSessionId;
      if (isTurnDead()) {
        throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
      }

      await applySessionConfigOptions(
        conn,
        acpSessionId,
        state,
        state.configOptions,
        agentConfig,
        dshAgent,
        false,
        undefined,
        undefined,
        undefined,
        options.signal,
      );
      if (isTurnDead()) {
        throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
      }

      const promptBlocks = await buildPromptBlocksForTurn(options, state, conn, agentConfig, dshAgent, cwd);
      if (isTurnDead()) {
        throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
      }

      const redact = (text: string) => conn.redact(text);
      const ensureRecordStarted = () => {
        if (durableStarted || !dshSession) return;
        durableStarted = true;
        flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_START, true);
      };

      conn.setHandlers({
      onSessionUpdate: (params) => {
        if (isTurnDead()) return;
        const rawUpdate = asObject(params.update) ?? params;
        const kind = typeof rawUpdate.sessionUpdate === 'string' ? rawUpdate.sessionUpdate : '';
        state.updatedAt = Date.now();
        let meaningful = false;
        if (kind === 'config_option_update') {
          if (conn.discoveredOptions.length > 0) {
            captureDiscoveredOptions(
              state,
              agentConfig,
              state.connResolvedPath,
              conn.discoveredOptions,
              conn.capabilities,
              conn.protocolVersion,
              'overwrite',
              dshAgent,
            );
          }
          return;
        }
        if (kind === 'usage_update') {
          const parsedUsage = normalizeAcpContextUsage(rawUpdate);
          if (parsedUsage) {
            state.contextUsage = { ...parsedUsage, updatedAt: Date.now() };
            recomputeCachedContextWindow(agentConfig.id);
            turnContextUsageUpdated = true;
            scheduleNotify(false);
          }
          return;
        }
        if (kind === 'agent_thought_chunk') {
          const content = asObject(rawUpdate.content);
          const rawThought = typeof content?.text === 'string' ? content.text : String(rawUpdate.text ?? '');
          flushPendingText();
          appendDelta('reasoning', redact(rawThought));
          scheduleNotify(false);
          return;
        } else if (kind === 'agent_message_chunk') {
          const content = asObject(rawUpdate.content);
          const rawText = typeof content?.text === 'string'
            ? content.text
            : typeof rawUpdate.text === 'string'
              ? rawUpdate.text
              : '';
          const cleaned = redact(rawText);
          const normalized = textLinkNormalizer.push(cleaned);
          if (normalized) appendDelta('text', normalized);
          return;
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          meaningful = true;
          ensureRecordStarted();
          const callId = typeof rawUpdate.toolCallId === 'string'
            ? redact(rawUpdate.toolCallId)
            : `step-${state.steps.length + 1}`;
          const existing = state.steps.find((s) => s.id === callId);
          const detail = sanitizeAcpDisplayText(
            typeof rawUpdate.title === 'string' ? redact(rawUpdate.title) : '',
            120,
          ) || existing?.detail || '执行动作';
          const stepKind = sanitizeAcpDisplayText(
            typeof rawUpdate.kind === 'string' ? redact(rawUpdate.kind) : '',
            24,
          ) || existing?.kind || '步骤';
          const status = typeof rawUpdate.status === 'string' && rawUpdate.status.trim()
            ? mapStepStatus(rawUpdate.status)
            : (existing?.status ?? 'running');
          const startedAt = existing?.startedAt ?? Date.now();
          const elapsedMs = existing?.elapsedMs ?? (status === 'running' ? undefined : Math.max(0, Date.now() - startedAt));
          pushStep(state, {
            id: callId,
            status,
            kind: stepKind,
            detail,
            startedAt,
            ...(elapsedMs !== undefined ? { elapsedMs } : {}),
          });
          state.summary = detail;
        } else if (kind === 'plan' && Array.isArray(rawUpdate.entries)) {
          meaningful = true;
          ensureRecordStarted();
          const entries: AcpPlanEntry[] = [];
          for (const item of rawUpdate.entries) {
            const entry = asObject(item);
            if (!entry) continue;
            const content = sanitizeAcpDisplayText(
              redact(typeof entry.content === 'string' ? entry.content : ''),
              ACP_MAX_PLAN_CONTENT_CHARS,
            );
            if (!content) continue;
            const status = sanitizeAcpDisplayText(redact(typeof entry.status === 'string' ? entry.status : ''), 32) || 'pending';
            const priority = sanitizeAcpDisplayText(redact(typeof entry.priority === 'string' ? entry.priority : ''), 32);
            entries.push({ content, status, ...(priority ? { priority } : {}) });
            if (entries.length >= ACP_MAX_PLAN_ENTRIES) break;
          }
          state.plan = entries;
          if (entries[0]?.content) {
            state.summary = entries[0].content;
          }
        }
        if (durableStarted) {
          scheduleNotify(meaningful);
          flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, meaningful);
        }
      },
      onPermissionRequest: (params) => {
        const queued = state.permissionChain.then(async () => {
          if (isTurnDead()) return { outcome: { outcome: 'cancelled' as const } };
          ensureRecordStarted();
          const policyMode = resolveMainSessionPermissionMode(ctx, dshSession);
          // Lead Direct Mode follows main session permissions directly without a separate Lead-agent auto-approve override.
          const evalRes = evaluateAcpPermissionRequest({
            policyMode,
            cwd,
            leadAgentAutoApproveWorkspace: false,
            params,
          });
          const stepId = `perm-${Date.now()}-${state.steps.length}`;
          if (evalRes.decision === 'allow') {
            pushStep(state, { id: stepId, status: 'ok', kind: '权限放行', detail: redact(evalRes.auditText), startedAt: Date.now() });
            state.summary = sanitizeAcpDisplayText(redact(evalRes.title), 100);
            scheduleNotify(true);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
            if (evalRes.allowOptionId) return { outcome: { outcome: 'selected' as const, optionId: evalRes.allowOptionId } };
            return { outcome: { outcome: 'cancelled' as const } };
          }
          if (evalRes.decision === 'reject') {
            pushStep(state, { id: stepId, status: 'err', kind: '权限拒绝', detail: redact(evalRes.auditText), startedAt: Date.now() });
            state.summary = sanitizeAcpDisplayText(redact(evalRes.title), 100);
            scheduleNotify(true);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
            if (evalRes.rejectOptionId) return { outcome: { outcome: 'selected' as const, optionId: evalRes.rejectOptionId } };
            return { outcome: { outcome: 'cancelled' as const } };
          }
          const requestId = `lead-perm-${randomUUID().slice(0, 8)}`;
          return await new Promise<{ readonly outcome: { readonly outcome: 'selected'; readonly optionId: string } | { readonly outcome: 'cancelled' } }>((resolve) => {
            const latch = new AcpPermissionLatch(
              requestId,
              {
                ...evalRes,
                title: redact(evalRes.title),
                detail: redact(evalRes.detail),
                auditText: redact(evalRes.auditText),
              },
              (outcome) => {
                if (state.pendingLatch === latch) state.pendingLatch = null;
                if (state.turnEpoch === myEpoch && !isTurnDead()) {
                  state.status = 'running';
                  state.waitingKind = undefined;
                  pushStep(state, {
                    id: stepId,
                    status: outcome.allow ? 'ok' : outcome.actor === 'cancel' ? 'warn' : 'err',
                    kind: '人工审批',
                    detail: outcome.allow ? `已允许：${redact(evalRes.title)}` : `已拒绝：${redact(evalRes.title)}`,
                    startedAt: Date.now(),
                  });
                  state.summary = outcome.allow ? `已允许：${sanitizeAcpDisplayText(redact(evalRes.title), 80)}` : `已拒绝：${sanitizeAcpDisplayText(redact(evalRes.title), 80)}`;
                  scheduleNotify(true);
                  flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
                }
                if (outcome.optionId) {
                  resolve({ outcome: { outcome: 'selected', optionId: outcome.optionId } });
                } else {
                  resolve({ outcome: { outcome: 'cancelled' } });
                }
              },
              Date.now(),
            );
            if (isTurnDead()) {
              latch.cancel('Turn stopped');
              return;
            }
            state.pendingLatch = latch;
            state.status = 'waiting_permission';
            state.waitingKind = evalRes.waitingKind ?? 'manual';
            state.summary = `等待审批：${sanitizeAcpDisplayText(redact(evalRes.title), 80)}`;
            pushStep(state, { id: stepId, status: 'running', kind: '等待确认', detail: redact(evalRes.auditText), startedAt: Date.now() });
            scheduleNotify(true);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
          });
        });
        state.permissionChain = queued.catch(() => undefined);
        return queued;
      },
      onUnexpectedClose: () => {
        if (state.turnEpoch !== myEpoch) return;
        if (state.pendingLatch && !state.pendingLatch.isSettled) {
          state.pendingLatch.cancel('Process exited');
        }
        state.status = 'disconnected';
        state.turnActive = false;
        scheduleNotify(true);
      },
    });

      if (state.steps.length > 0) {
        ensureRecordStarted();
      }

      abortListener = () => {
        turnCancelled = true;
        if (state.turnEpoch === myEpoch) {
          if (state.pendingLatch && !state.pendingLatch.isSettled) {
            state.pendingLatch.cancel('Turn aborted');
          }
          conn.cancel(acpSessionId);
        }
        notifyReader();
      };
      options.signal?.addEventListener('abort', abortListener, { once: true });

      void (async () => {
        let promptRes: AcpPromptResult | null = null;
        try {
          promptRes = await conn.promptBlocks(acpSessionId, promptBlocks, options.signal);
          if (promptRes.stopReason === 'cancelled') {
            turnCancelled = true;
          }
          if (!isTurnDead()) {
            state.historySynced = true;
            state.lastSentMessageCount = Array.isArray(options.messages) ? options.messages.length : 0;
            const lastMsg = Array.isArray(options.messages) ? options.messages[options.messages.length - 1] : undefined;
            state.lastSentMessageId = typeof lastMsg?.id === 'string' && lastMsg.id ? lastMsg.id : null;
            flushPendingText();
            if (nextBlockIndex === 0) {
              appendDelta('text', state.summary || `${agentConfig.displayName} 已完成本轮操作。`);
            }
            closeOpenBlock();
            if (promptRes.usage) {
              const usageChunk = buildAcpUsageChunk(promptRes.usage);
              if (usageChunk) {
                pushChunk({ type: 'usage', usage: usageChunk });
              }
            }
            const stopReason = promptRes.stopReason === 'max_tokens' ? 'max-tokens' : 'stop';
            pushChunk({ type: 'finish', reason: { kind: stopReason } });
            state.status = 'idle';
            state.waitingKind = undefined;
            state.steps = state.steps.map((s) => (
              s.status === 'running'
                ? { ...s, status: turnCancelled ? 'warn' : 'ok' }
                : s
            ));
            state.summary = durableStarted
              ? (turnCancelled
                  ? (state.summary || '已停止')
                  : (state.steps.length > 0 ? `共执行 ${state.steps.length} 步` : (state.summary || '已完成执行步骤')))
              : '';
          }
        } catch (err) {
          if (!isTurnDead()) {
            streamFailure = err;
            if (state.turnEpoch === myEpoch) {
              state.status = 'error';
              state.errorCode = err instanceof AcpProtocolError || err instanceof AcpLeadError ? err.code : 'ACP_LEAD_TURN_FAILED';
              state.errorMessage = redact(err instanceof Error ? err.message : String(err));
              state.summary = state.errorMessage || '执行出错';
              ensureRecordStarted();
            }
          } else {
            turnCancelled = true;
            flushPendingText();
            closeOpenBlock();
            if (state.turnEpoch === myEpoch) {
              state.status = 'idle';
            }
          }
        } finally {
          if (abortListener) {
            options.signal?.removeEventListener('abort', abortListener);
          }
          if (state.turnEpoch === myEpoch) {
            state.turnActive = false;
            state.bridge?.setTurnActive(false);
            state.updatedAt = Date.now();
            if (durableStarted && !durableEnded) {
              durableEnded = true;
              const stopped = state.status !== 'error' && (turnCancelled || isTurnDead());
              if (stopped || state.status === 'error') {
                const settledStatus = state.status === 'error' ? 'err' : 'warn';
                state.steps = state.steps.map((s) => (s.status === 'running' ? { ...s, status: settledStatus } : s));
              }
              flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_END, true, stopped ? 'stopped' : undefined);
            }
            if (turnContextUsageUpdated && state.contextUsage && dshSession && !disposed) {
              await appendStateRecord(dshSession, state);
            }
          }
          streamDone = true;
          scheduleNotify(true);
          notifyReader();
        }
      })();

      while (!streamDone || chunkQueue.length > 0) {
        if (chunkQueue.length > 0) {
          yield chunkQueue.shift()!;
          continue;
        }
        if (streamFailure) {
          throw streamFailure;
        }
        await new Promise<void>((resolve) => {
          wakeReader = resolve;
        });
      }
      if (streamFailure) {
        throw streamFailure;
      }
    } catch (err) {
      if (!isTurnDead()) {
        if (state.turnEpoch === myEpoch) {
          state.status = 'error';
          state.errorCode = err instanceof AcpProtocolError || err instanceof AcpLeadError ? err.code : 'ACP_LEAD_TURN_FAILED';
          const rawMsg = err instanceof Error ? err.message : String(err);
          state.errorMessage = connRef ? connRef.redact(rawMsg) : sanitizeAcpDisplayText(rawMsg, 240);
          state.summary = state.errorMessage || '执行出错';
          if (dshSession && !durableStarted) {
            durableStarted = true;
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_START, true);
          }
        }
      } else if (state.turnEpoch === myEpoch) {
        turnCancelled = true;
        state.status = 'idle';
        state.waitingKind = undefined;
      }
      throw err;
    } finally {
      if (abortListener) {
        options.signal?.removeEventListener('abort', abortListener);
      }
      if (!streamDone) {
        consumerClosed = true;
        if (state.status !== 'error') {
          turnCancelled = true;
        }
        if (state.turnEpoch === myEpoch) {
          if (state.pendingLatch && !state.pendingLatch.isSettled) {
            state.pendingLatch.cancel('Consumer stopped reading');
          }
          if (connRef && acpSessionIdRef) {
            connRef.cancel(acpSessionIdRef);
          }
        }
      }
      if (state.turnEpoch === myEpoch) {
        state.turnActive = false;
        state.bridge?.setTurnActive(false);
        const curStatus = state.status as AcpLeadStatus;
        if (curStatus === 'running' || curStatus === 'waiting_permission') {
          state.status = 'idle';
          state.waitingKind = undefined;
        }
        state.updatedAt = Date.now();
        if (durableStarted && !durableEnded) {
          durableEnded = true;
          const stopped = state.status !== 'error' && (turnCancelled || isTurnDead());
          if (stopped || state.status === 'error') {
            const settledStatus = state.status === 'error' ? 'err' : 'warn';
            state.steps = state.steps.map((s) => (s.status === 'running' ? { ...s, status: settledStatus } : s));
          }
          flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_END, true, stopped ? 'stopped' : undefined);
        }
      }
      scheduleNotify(true);
    }
  }

  const adapter = {
    providerInfo(provider: string) {
      return { id: provider, name: '外部编程助手（已安装）' };
    },
    providerRetryPolicy(_provider: string) {
      return undefined;
    },
    imageRequestPricing(_provider: string, _model: string) {
      return undefined;
    },
    imageRequestTarget(_provider: string, _model: string, image: { readonly width: number; readonly height: number; readonly bytes: number }) {
      return { width: image.width, height: image.height, maxBytes: image.bytes };
    },
    async listModels(provider: string) {
      const loaded = await store.load();
      if (!loaded.ok) return [];
      const activeAgentIds = new Set<string>();
      for (const s of sessions.values()) {
        if (s.active && s.agentId) activeAgentIds.add(s.agentId);
      }
      const agentsSvc = typeof ctx?.get === 'function'
        ? (ctx.get('agents' as never) as { list?: () => readonly unknown[] } | undefined)
        : undefined;
      if (typeof agentsSvc?.list === 'function') {
        for (const ag of agentsSvc.list()) {
          const cur = asObject((asObject(ag)?.model as { current?: () => unknown } | undefined)?.current?.());
          if (cur?.provider === ACP_LEAD_PROVIDER && typeof cur.model === 'string' && cur.model) {
            activeAgentIds.add(cur.model);
          }
        }
      }
      const resolveBinary = deps.resolveBinary ?? resolveAcpBinary;
      const results = await Promise.all(
        loaded.state.agents.map(async (agent) => {
          const isSelected = activeAgentIds.has(agent.id);
          const binary = await resolveBinary(agent.command, { agentId: agent.id });
          const installed = agent.enabled !== false && binary.found === true;
          if (!installed && !isSelected) return null;
          const activeSessionForAgent = [...sessions.values()]
            .filter((s) => s.active && s.agentId === agent.id)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
          const opts = await resolveDiscoveredOptionsForAgent(agent.id, activeSessionForAgent);
          const reasoning = extractReasoningSpec(opts, activeSessionForAgent?.configOptions ?? agent.defaultConfigOptions);
          return {
            provider,
            id: agent.id,
            name: installed ? agent.displayName : `${agent.displayName}（当前不可用）`,
            inputModalities: ['text', 'image'] as const,
            ...(reasoning ? { reasoning } : {}),
          };
        }),
      );
      return results.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    },
    async resolveModel(provider: string, model: string) {
      const loaded = await store.load();
      const agent = loaded.ok ? loaded.state.agents.find((item) => item.id === model) : undefined;
      const reasoning = await resolveReasoningSpecForModel(model, agent?.defaultConfigOptions);
      const contextWindow = resolveAgentContextWindow(model);
      return {
        provider,
        id: model,
        name: agent?.displayName ?? model,
        inputModalities: ['text', 'image'] as const,
        context: { contextWindow },
        ...(reasoning ? { reasoning } : {}),
      };
    },
    async prepareCall(provider: string, model: string, _signal?: AbortSignal) {
      const resolved = await this.resolveModel(provider, model);
      return {
        model: resolved,
        stream: (opts: LeadGenerateOptions) => streamTurn(opts),
      };
    },
    stream(opts: LeadGenerateOptions) {
      return streamTurn(opts);
    },
  };

  async function resolveLiveOrResumedAgent(sessionId: string): Promise<unknown> {
    if (!sessionId) return undefined;
    const agentsSvc = typeof ctx?.get === 'function'
      ? (ctx.get('agents' as never) as { get?: (id: string) => unknown } | undefined)
      : undefined;
    const existing = agentsSvc?.get?.(sessionId);
    if (existing) return existing;
    const sessionController = typeof ctx?.get === 'function'
      ? (ctx.get('sessionController' as never) as {
          resolveAgent?: (id: string) => Promise<{ readonly agent?: unknown; readonly error?: unknown }>;
        } | undefined)
      : undefined;
    if (typeof sessionController?.resolveAgent === 'function') {
      try {
        const res = await sessionController.resolveAgent(sessionId);
        if (res?.agent) return res.agent;
      } catch {
        // Fall through to re-check agentsSvc below.
      }
    }
    return agentsSvc?.get?.(sessionId);
  }

  function enqueueSessionOp<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    if (!sessionId) return fn();
    const prev = sessionOpChains.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    let settled = false;
    const tail = next.then(
      () => {
        settled = true;
        if (sessionOpChains.get(sessionId) === tail) sessionOpChains.delete(sessionId);
      },
      () => {
        settled = true;
        if (sessionOpChains.get(sessionId) === tail) sessionOpChains.delete(sessionId);
      },
    );
    if (!settled) sessionOpChains.set(sessionId, tail);
    return next;
  }

  async function activateLead(input: AcpLeadActivateRequest): Promise<AcpLeadSessionView> {
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : '';
    if (!sessionId) throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', 'Session id is required.');

    return enqueueSessionOp(sessionId, () => activateLeadUnlocked(sessionId, agentId, input));
  }

  async function activateLeadUnlocked(sessionId: string, agentId: string, input: AcpLeadActivateRequest): Promise<AcpLeadSessionView> {
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');

    const dshAgent = await resolveLiveOrResumedAgent(sessionId);
    if (!dshAgent) {
      throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', `Session "${sessionId}" is not live.`);
    }

    const loaded = await store.load();
    if (!loaded.ok) throw new AcpLeadError(loaded.code ?? 'ACP_STORE_CORRUPT', loaded.message ?? 'ACP store unavailable.');
    const agentConfig = loaded.state.agents.find((a) => a.id === agentId);
    if (!agentConfig) throw new AcpLeadError('ACP_AGENT_NOT_FOUND', `ACP agent "${agentId}" was not found.`);
    if (agentConfig.enabled === false) throw new AcpLeadError('ACP_AGENT_DISABLED', `ACP agent "${agentId}" is disabled.`);

    const validatedConfig = {
      ...((input.configOptions
        ? validateAcpConfigOptions(input.configOptions)
        : validateAcpConfigOptions(agentConfig.defaultConfigOptions)) ?? {}),
    };
    const knownOpts = await resolveDiscoveredOptionsForAgent(agentConfig.id);
    const control = resolveAcpReasoningControl(knownOpts, validatedConfig);
    if (typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()) {
      const trimmedEffort = input.reasoningEffort.trim();
      if (!isAcpSelectionId(trimmedEffort)) {
        throw new AcpLeadError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid reasoningEffort selection.');
      }
      if (control) {
        const tier = control.efforts.find((e) => e.id === trimmedEffort);
        if (tier) {
          validatedConfig[control.optionId] = tier.targetValue;
        } else if (control.source === 'native_select') {
          validatedConfig[control.optionId] = trimmedEffort;
        } else {
          throw new AcpLeadError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid reasoningEffort selection.');
        }
      } else {
        validatedConfig.thought_level = trimmedEffort;
      }
    }
    const resolvedControl = resolveAcpReasoningControl(knownOpts, validatedConfig);
    const reasoningEffort = resolvedControl?.currentEffort
      ?? resolvedControl?.defaultEffort
      ?? (typeof validatedConfig.thought_level === 'string' && validatedConfig.thought_level ? validatedConfig.thought_level : undefined);

    const state = hydrateFromAgent(dshAgent);
    const switchingAgent = Boolean(
      (state.agentId && state.agentId !== agentConfig.id) ||
      (state.connAgentId && state.connAgentId !== agentConfig.id) ||
      (state.acpSessionAgentId && state.acpSessionAgentId !== agentConfig.id),
    );
    if (switchingAgent || state.conn) {
      if (switchingAgent) {
        state.turnEpoch += 1;
        state.turnActive = false;
        await closeSessionConnection(state);
        resetAgentScopedSessionState(state, false);
      } else if (state.conn && state.connAgentId !== agentConfig.id) {
        state.turnEpoch += 1;
        state.turnActive = false;
        await closeSessionConnection(state);
      }
    }

    const modelCtrl = asObject(dshAgent)?.model as { current?: () => unknown; select?: (sel: unknown) => void } | undefined;
    if (typeof modelCtrl?.current === 'function') {
      const nativeCur = normalizeNativeSelection(modelCtrl.current());
      if (nativeCur) {
        state.nativeFallbackSelection = nativeCur;
      }
    }
    if (typeof modelCtrl?.select === 'function') {
      // Strictly per-session selection; NEVER write ctx.agentDefaultModel.saveSelection.
      modelCtrl.select({
        provider: ACP_LEAD_PROVIDER,
        model: agentConfig.id,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    }

    state.active = true;
    state.agentId = agentConfig.id;
    state.agentName = agentConfig.displayName;
    state.emblem = agentConfig.emblem;
    state.runId = '';
    state.steps = [];
    state.plan = [];
    state.configOptions = validatedConfig;
    if (switchingAgent) {
      state.discoveredOptions = knownOpts.map((o) => ({ ...o }));
    } else if (knownOpts.length > 0 && state.discoveredOptions.length === 0) {
      state.discoveredOptions = knownOpts.map((o) => ({ ...o }));
    }
    state.appliedConfigSignature = null;
    state.status = 'idle';
    state.errorCode = undefined;
    state.errorMessage = undefined;
    state.summary = `已由 ${agentConfig.displayName} 接管`;
    state.updatedAt = Date.now();

    const dshSession = asObject(dshAgent)?.session;
    await appendStateRecord(dshSession, state);
    if (sessionHasStarted(dshSession)) {
      const lastHandoff = findLastLeadHandoff(dshSession);
      if (!(lastHandoff?.direction === 'enter' && lastHandoff.agentId === agentConfig.id)) {
        const presetMeta = await resolveAgentPresetMetadata(ctx, dshAgent, dshSession);
        if (disposed) return toView(state);
        await appendHandoffRecordIfNeeded(
          dshSession,
          {
            sessionId,
            direction: 'enter',
            agentId: agentConfig.id,
            agentName: agentConfig.displayName,
            emblem: agentConfig.emblem,
            ...presetMeta,
            at: Date.now(),
          },
          (latest) => latest?.direction === 'enter' && latest.agentId === agentConfig.id,
        );
      }
    }
    if (disposed) return toView(state);
    scheduleNotify(true);
    return toView(state);
  }

  async function restoreNative(input: AcpLeadRestoreRequest): Promise<AcpLeadSessionView> {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    if (!sessionId) throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', 'Session id is required.');

    return enqueueSessionOp(sessionId, () => restoreNativeUnlocked(sessionId, input));
  }

  async function restoreNativeUnlocked(sessionId: string, input: AcpLeadRestoreRequest): Promise<AcpLeadSessionView> {

    const dshAgent = await resolveLiveOrResumedAgent(sessionId);
    const state = dshAgent ? hydrateFromAgent(dshAgent) : (sessions.get(sessionId) ?? createEmptyState(sessionId));
    sessions.set(sessionId, state);

    const modelCtrl = asObject(dshAgent)?.model as { current?: () => unknown; select?: (sel: unknown) => void } | undefined;
    const target = normalizeNativeSelection(input.targetModel)
      ?? state.nativeFallbackSelection
      ?? resolveGlobalDefaultNative();

    const curRec = typeof modelCtrl?.current === 'function' ? asObject(modelCtrl.current()) : null;
    if (!target && dshAgent && curRec?.provider === ACP_LEAD_PROVIDER) {
      throw new AcpLeadError(
        'ACP_LEAD_NO_NATIVE_MODEL',
        'No native fallback model is available; choose a native model explicitly.',
      );
    }

    const wasActive = state.active || curRec?.provider === ACP_LEAD_PROVIDER;
    const prevAgentName = state.agentName;
    const prevAgentId = state.agentId;
    const prevEmblem = state.emblem;
    state.turnEpoch += 1;
    state.turnActive = false;
    await closeSessionConnection(state);

    if (target && typeof modelCtrl?.select === 'function') {
      // Restore only this session's selection without overwriting global agentDefaultModel.
      modelCtrl.select({
        provider: target.provider,
        model: target.model,
        ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      });
    }

    state.active = false;
    resetAgentScopedSessionState(state, false);
    state.appliedConfigSignature = null;
    state.runId = '';
    state.steps = [];
    state.plan = [];
    state.discoveredOptions = [];
    state.status = 'idle';
    state.waitingKind = undefined;
    state.errorCode = undefined;
    state.errorMessage = undefined;
    state.summary = prevAgentName ? `已从 ${prevAgentName} 切回原生模型` : '已切回原生模型';
    state.updatedAt = Date.now();

    const dshSession = asObject(dshAgent)?.session;
    await appendStateRecord(dshSession, state);
    if (sessionHasStarted(dshSession)) {
      const lastHandoff = findLastLeadHandoff(dshSession);
      const shouldEmitExit = (wasActive && Boolean(prevAgentId)) || lastHandoff?.direction === 'enter';
      if (shouldEmitExit && lastHandoff?.direction !== 'exit') {
        const presetMeta = await resolveAgentPresetMetadata(ctx, dshAgent, dshSession);
        if (disposed) return toView(state);
        await appendHandoffRecordIfNeeded(
          dshSession,
          {
            sessionId,
            direction: 'exit',
            agentId: prevAgentId || lastHandoff?.agentId || '',
            agentName: prevAgentName,
            emblem: prevEmblem,
            targetModel: target,
            ...presetMeta,
            at: Date.now(),
          },
          (latest) => latest?.direction === 'exit',
        );
      }
    }
    if (disposed) return toView(state);
    scheduleNotify(true);
    return toView(state);
  }

  async function updateLeadConfig(input: AcpLeadConfigUpdateRequest): Promise<AcpLeadSessionView> {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    return enqueueSessionOp(sessionId, () => updateLeadConfigUnlocked(sessionId, input));
  }

  async function updateLeadConfigUnlocked(sessionId: string, input: AcpLeadConfigUpdateRequest): Promise<AcpLeadSessionView> {
    const dshAgent = await resolveLiveOrResumedAgent(sessionId);
    const state = dshAgent ? hydrateFromAgent(dshAgent) : (sessionId ? sessions.get(sessionId) : undefined);
    if (!state || !state.active || !state.agentId) {
      throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', `Session "${sessionId}" is not active.`);
    }
    const loaded = await store.load();
    const agentConfig = loaded.ok ? loaded.state.agents.find((item) => item.id === state.agentId) : undefined;
    if (agentConfig) {
      if (!state.agentName) state.agentName = agentConfig.displayName;
      if (!state.emblem) state.emblem = agentConfig.emblem;
    }
    const opts = await resolveDiscoveredOptionsForAgent(state.agentId, state);
    const prevControl = resolveAcpReasoningControl(opts, state.configOptions);
    const modelOpt = opts.find((opt) => acpConfigKind(opt) === 'model' && opt.type === 'select');
    const prevModelVal = modelOpt ? state.configOptions[modelOpt.id] : undefined;

    let changedEffortOptionId: string | null = null;
    let nextConfig: AcpConfigOptions;
    const preservedKeys = new Set<string>();
    if (input.configOptions !== undefined) {
      const validated = validateAcpConfigOptions(input.configOptions) ?? {};
      nextConfig = { ...validated };
      if (prevControl && (prevControl.source === 'native_select' || prevControl.source === 'native_boolean')) {
        if (!Object.hasOwn(nextConfig, prevControl.optionId) && Object.hasOwn(state.configOptions, prevControl.optionId)) {
          nextConfig[prevControl.optionId] = state.configOptions[prevControl.optionId];
          preservedKeys.add(prevControl.optionId);
        }
      } else if (!prevControl && !Object.hasOwn(nextConfig, 'thought_level') && typeof state.configOptions.thought_level === 'string' && state.configOptions.thought_level) {
        nextConfig.thought_level = state.configOptions.thought_level;
        preservedKeys.add('thought_level');
      }
    } else {
      const hasLiveSession = Boolean(state.conn?.isAlive && state.acpSessionId);
      nextConfig = Object.keys(state.configOptions).length > 0 || hasLiveSession
        ? { ...state.configOptions }
        : { ...(validateAcpConfigOptions(agentConfig?.defaultConfigOptions) ?? {}) };
      for (const key of Object.keys(nextConfig)) {
        preservedKeys.add(key);
      }
    }
    if (typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()) {
      const trimmedEffort = input.reasoningEffort.trim();
      if (!isAcpSelectionId(trimmedEffort)) {
        throw new AcpLeadError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid reasoningEffort selection.');
      }
      const targetControl = resolveAcpReasoningControl(opts, nextConfig);
      if (targetControl) {
        const tier = targetControl.efforts.find((e) => e.id === trimmedEffort);
        if (tier) {
          nextConfig[targetControl.optionId] = tier.targetValue;
          changedEffortOptionId = targetControl.optionId;
          preservedKeys.delete(targetControl.optionId);
        } else if (targetControl.source === 'native_select') {
          nextConfig[targetControl.optionId] = trimmedEffort;
          changedEffortOptionId = targetControl.optionId;
          preservedKeys.delete(targetControl.optionId);
        } else {
          throw new AcpLeadError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid reasoningEffort selection.');
        }
      } else {
        nextConfig.thought_level = trimmedEffort;
        changedEffortOptionId = 'thought_level';
        preservedKeys.delete('thought_level');
      }
    }

    const prevStateConfig = { ...state.configOptions };
    const prevAppliedSig = state.appliedConfigSignature;
    const prevDiscovered = state.discoveredOptions.map((o) => ({ ...o }));
    const prevCachedOpts = agentConfig ? cachedOptionsByAgent.get(agentConfig.id)?.map((o) => ({ ...o })) : undefined;
    const prevUpdatedAt = state.updatedAt;
    const rejectedImplicitIds = new Set<string>();
    const remoteMutated = { applied: false };
    state.configOptions = nextConfig;
    state.appliedConfigSignature = null;
    state.updatedAt = Date.now();
    if (state.conn?.isAlive && state.acpSessionId) {
      const liveSynced = prevAppliedSig !== null || Object.keys(prevStateConfig).length === 0;
      const liveDesired: AcpConfigOptions =
        input.configOptions === undefined && changedEffortOptionId && liveSynced
          ? { [changedEffortOptionId]: nextConfig[changedEffortOptionId] }
          : nextConfig;
      try {
        await applySessionConfigOptions(
          state.conn,
          state.acpSessionId,
          state,
          liveDesired,
          agentConfig,
          dshAgent,
          true,
          preservedKeys,
          rejectedImplicitIds,
          remoteMutated,
        );
      } catch (err) {
        state.configOptions = prevStateConfig;
        // If any earlier set_config_option in this batch mutated the live subprocess before the error,
        // invalidate appliedConfigSignature so the next turn re-syncs prevStateConfig back onto conn.
        state.appliedConfigSignature = remoteMutated.applied ? null : prevAppliedSig;
        state.discoveredOptions = prevDiscovered;
        if (agentConfig) {
          if (prevCachedOpts) cachedOptionsByAgent.set(agentConfig.id, prevCachedOpts);
          else cachedOptionsByAgent.delete(agentConfig.id);
        }
        state.updatedAt = prevUpdatedAt;
        const rollbackControl = resolveAcpReasoningControl(
          prevDiscovered.length > 0 ? prevDiscovered : opts,
          prevStateConfig,
        );
        const rollbackEffort = rollbackControl?.currentEffort
          ?? rollbackControl?.defaultEffort
          ?? (typeof prevStateConfig.thought_level === 'string' && prevStateConfig.thought_level ? prevStateConfig.thought_level : undefined);
        if (dshAgent) {
          syncSingleSessionSelection(state, dshAgent, rollbackEffort);
        }
        scheduleNotify(true);
        throw err;
      }
    }
    if (state.discoveredOptions.length === 0 && opts.length > 0) {
      state.discoveredOptions = opts.map((o) => ({ ...o }));
    }
    const modelChanged = Boolean(modelOpt && state.configOptions[modelOpt.id] !== prevModelVal);
    if (
      modelChanged &&
      prevControl &&
      (prevControl.source === 'native_select' || prevControl.source === 'native_boolean') &&
      state.discoveredOptions.length > 0
    ) {
      const refreshedThought = state.discoveredOptions.find((o) => o.id === prevControl.optionId);
      if (!refreshedThought) {
        delete state.configOptions[prevControl.optionId];
      } else if (refreshedThought.type === 'select') {
        const validChoices = new Set(flattenAcpOptionChoices(refreshedThought).map((c) => c.value));
        const curVal = state.configOptions[prevControl.optionId];
        if (typeof curVal !== 'string' || !validChoices.has(curVal)) {
          if (
            typeof refreshedThought.currentValue === 'string' &&
            validChoices.has(refreshedThought.currentValue) &&
            !rejectedImplicitIds.has(prevControl.optionId)
          ) {
            state.configOptions[prevControl.optionId] = refreshedThought.currentValue;
          } else {
            delete state.configOptions[prevControl.optionId];
          }
        }
      } else if (refreshedThought.type === 'boolean') {
        if (typeof state.configOptions[prevControl.optionId] !== 'boolean') {
          if (typeof refreshedThought.currentValue === 'boolean' && !rejectedImplicitIds.has(prevControl.optionId)) {
            state.configOptions[prevControl.optionId] = refreshedThought.currentValue;
          } else {
            delete state.configOptions[prevControl.optionId];
          }
        }
      }
      if (state.conn?.isAlive && state.acpSessionId) {
        const reconciledEntries = Object.entries(state.configOptions).sort(([a], [b]) => a.localeCompare(b));
        state.appliedConfigSignature = reconciledEntries.length > 0 ? JSON.stringify(reconciledEntries) : null;
      }
    }
    const finalOpts = state.discoveredOptions.length > 0 ? state.discoveredOptions : opts;
    const finalControl = resolveAcpReasoningControl(finalOpts, state.configOptions);
    const controlRejectedWithoutReplacement = Boolean(
      finalControl &&
      rejectedImplicitIds.has(finalControl.optionId) &&
      !Object.hasOwn(state.configOptions, finalControl.optionId),
    );
    const nextEffort = controlRejectedWithoutReplacement
      ? undefined
      : (
          finalControl?.currentEffort
          ?? finalControl?.defaultEffort
          ?? (typeof state.configOptions.thought_level === 'string' && state.configOptions.thought_level ? state.configOptions.thought_level : undefined)
        );
    syncSingleSessionSelection(state, dshAgent, nextEffort);
    if (modelChanged) {
      emitAdaptersUpdated();
    }
    await appendStateRecord(asObject(dshAgent)?.session, state);
    scheduleNotify(true);
    return toView(state);
  }

  function decideLeadPermission(input: AcpLeadPermissionDecisionRequest): AcpLeadPermissionDecisionResult {
    const state = sessions.get(input.sessionId);
    if (!state?.pendingLatch) {
      return { ok: false, code: 'ACP_PERMISSION_NOT_FOUND', message: 'No pending permission request for this session.' };
    }
    if (state.pendingLatch.requestId !== input.requestId) {
      return { ok: false, code: 'ACP_PERMISSION_ALREADY_RESOLVED', message: 'Permission request id does not match.' };
    }
    const res = state.pendingLatch.decide('human', input.allow, input.reason);
    return res.ok ? { ok: true } : res;
  }

  function listLeadStates(): AcpLeadSessionView[] {
    const agentsSvc = typeof ctx?.get === 'function'
      ? (ctx.get('agents' as never) as { list?: () => readonly unknown[] } | undefined)
      : undefined;
    if (typeof agentsSvc?.list === 'function') {
      for (const ag of agentsSvc.list()) {
        hydrateFromAgent(ag);
      }
    }
    return [...sessions.values()].map((s) => toView(s));
  }

  async function* followLeadStates(signal?: AbortSignal): AsyncIterable<AcpLeadStreamFrame> {
    if (signal?.aborted || disposed) return;
    listLeadStates();
    let lastRev = globalRevision;
    yield buildFrame();
    while (!signal?.aborted && !disposed) {
      if (globalRevision === lastRev) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const wake = () => {
            if (settled) return;
            settled = true;
            streamSubscribers.delete(wake);
            signal?.removeEventListener('abort', wake);
            resolve();
          };
          streamSubscribers.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
      }
      if (signal?.aborted || disposed) break;
      lastRev = globalRevision;
      yield buildFrame();
    }
  }

  async function clearSession(sessionId: string): Promise<void> {
    const state = sessions.get(sessionId);
    if (!state) return;
    state.turnEpoch += 1;
    state.turnActive = false;
    sessions.delete(sessionId);
    await closeSessionConnection(state);
    scheduleNotify(true);
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    disposePreStep?.();
    const ops: Promise<unknown>[] = [];
    for (const state of sessions.values()) {
      state.turnEpoch += 1;
      state.turnActive = false;
      ops.push(closeSessionConnection(state));
    }
    for (const bridge of [...activeBridges]) {
      activeBridges.delete(bridge);
      ops.push(bridge.close().catch(() => undefined));
    }
    await Promise.allSettled(ops);
    notifyNow();
    streamSubscribers.clear();
    cachedContextWindowByAgent.clear();
  }

  return {
    adapter,
    activateLead,
    restoreNative,
    updateLeadConfig,
    decideLeadPermission,
    syncDiscoveredOptions,
    listLeadStates,
    followLeadStates,
    clearSession,
    dispose,
  };
}

export type AcpLeadService = ReturnType<typeof createAcpLeadService>;
