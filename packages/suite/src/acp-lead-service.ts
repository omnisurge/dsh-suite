import { createHash, randomUUID } from 'node:crypto';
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
  asObject,
  computeSecretsDigest,
  isAgentTeamEnabled,
  pushBoundedStep,
  redactPermissionEvaluation,
} from './acp-shared.js';
import {
  type AcpAgentStore,
  computeAcpAgentFingerprint,
  validateAcpConfigOptions,
} from './acp-store.js';
import {
  MCP_DISCLOSURE_FOOTER_LINE,
  MCP_DISCLOSURE_HEADER_LINE,
  MCP_DISCLOSURE_INTRO_LINE,
  MCP_DISCLOSURE_MAX_PROMPT_BYTES,
  isDisclosureOmittedLine,
  isDisclosureServerLine,
} from './mcp-disclosure.js';
import { normalizeDeclaredMediaType, resolveImageMediaType } from './mime-sniff.js';
import {
  ACP_FLUSH_INTERVAL_MS,
  ACP_LEAD_CHILD_IDLE_TTL_MS,
  ACP_LEAD_IDLE_TTL_MS,
  ACP_LEAD_MAX_LIVE_PROCESSES,
  ACP_LEAD_MAX_SESSIONS_PER_PROCESS,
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
  readonly idleConnectionTtlMs?: number;
  readonly childIdleConnectionTtlMs?: number;
  readonly maxLiveProcesses?: number;
  readonly maxSessionsPerProcess?: number;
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

  // Strip progressive disclosure L0 section (`# 按需加载的 MCP 服务器`) BEFORE PTC/CUA text
  // replacements so a server whose user-edited purpose matches PTC text still validates intact.
  let discSearch = 0;
  while (discSearch < text.length) {
    const headerIdx = text.indexOf(MCP_DISCLOSURE_HEADER_LINE, discSearch);
    if (headerIdx === -1) break;
    const afterHeader = headerIdx + MCP_DISCLOSURE_HEADER_LINE.length;
    if (
      !isLineBoundaryStart(text, headerIdx) ||
      afterHeader >= text.length ||
      text[afterHeader] !== '\n'
    ) {
      discSearch = afterHeader;
      continue;
    }
    const introStart = afterHeader + 1;
    const introNl = text.indexOf('\n', introStart);
    if (introNl === -1 || text.slice(introStart, introNl) !== MCP_DISCLOSURE_INTRO_LINE) {
      discSearch = afterHeader;
      continue;
    }
    let footerEnd = -1;
    let sawOmitted = false;
    let lineStart = introNl + 1;
    while (lineStart < text.length) {
      const nl = text.indexOf('\n', lineStart);
      const lineEnd = nl === -1 ? text.length : nl;
      const line = text.slice(lineStart, lineEnd);
      if (line === MCP_DISCLOSURE_FOOTER_LINE) {
        footerEnd = nl === -1 ? text.length : nl + 1;
        break;
      }
      if (!sawOmitted && isDisclosureServerLine(line)) {
        lineStart = nl === -1 ? text.length : nl + 1;
        continue;
      }
      if (!sawOmitted && isDisclosureOmittedLine(line)) {
        sawOmitted = true;
        lineStart = nl === -1 ? text.length : nl + 1;
        continue;
      }
      break;
    }
    if (footerEnd === -1) {
      discSearch = afterHeader;
      continue;
    }
    const blockBody = text.slice(headerIdx, footerEnd).replace(/\n$/u, '');
    if (Buffer.byteLength(blockBody, 'utf8') > MCP_DISCLOSURE_MAX_PROMPT_BYTES) {
      discSearch = afterHeader;
      continue;
    }
    const cut = cutSpan(text, headerIdx, footerEnd);
    text = cut.text;
    discSearch = cut.nextIndex;
  }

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

interface SharedProcessEntry {
  readonly poolKey: string;
  readonly agentId: string;
  readonly conn: AcpClientConnection;
  readonly resolvedPath: string;
  readonly activeSessions: Set<string>;
  lastUsedAt: number;
  closing: boolean;
  disposeCloseListener: (() => void) | null;
}

interface PendingProcessStart {
  readonly promise: Promise<SharedProcessEntry>;
  readonly controller: AbortController;
  waiters: number;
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
  processEntry: SharedProcessEntry | null;
  bridge: AcpMcpBridgeHandle | null;
  connAgentId: string | null;
  connResolvedPath: string | null;
  connFingerprint: string | null;
  connCwd: string | null;
  connAcpSessionId: string | null;
  appliedConfigSignature: string | null;
  historySynced: boolean;
  hasCommittedInitialSync: boolean;
  needsReconnectReminder: boolean;
  lastSyncedSystemState: SystemPromptSyncState | null;
  lastSyncedSystemHash: string | null;
  lastSyncedSystemComplete: boolean;
  lastSyncedTeamEnabled: boolean | null;
  lastSentMessageCount: number;
  lastSentMessageId: string | null;
  turnCount: number;
  turnEpoch: number;
  handoffEpoch: number;
  turnActive: boolean;
  configUpdateActive: number;
  isChildSession: boolean;
  pendingLatch: AcpPermissionLatch | null;
  permissionChain: Promise<unknown>;
  lastDurableFlushAt: number;
  durableTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  runId: string;
  outputTail: string;
  anchorSeq: number;
}

function isChildLeadSession(dshAgent: unknown, dshSession: unknown): boolean {
  const sessionObj = asObject(dshSession);
  const headerObj = asObject(sessionObj?.header);
  if (headerObj?.origin === 'subagent') return true;
  const agentObj = asObject(dshAgent);
  const candidate = headerObj?.parentSession
    ?? headerObj?.parentSessionId
    ?? sessionObj?.parentSession
    ?? sessionObj?.parentSessionId
    ?? agentObj?.parentSession
    ?? agentObj?.parentSessionId;
  return typeof candidate === 'string' && candidate.trim().length > 0;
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

const ACP_LEAD_MAX_TRANSCRIPT_REPLAY_CHARS = 48_000;
const ACP_LEAD_MAX_SYSTEM_DELTA_CHARS = 8_000;

function sliceCodePointSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

const PLAIN_SECTION_KEY = '\0plain';

function groupSystemSections(text: string): Map<string, string> {
  const normalized = text.replaceAll('\r\n', '\n');
  const groups = new Map<string, string[]>();
  if (!normalized.trim()) return new Map();

  let currentKey = PLAIN_SECTION_KEY;
  let currentLines: string[] = [];

  const flush = () => {
    const joined = currentLines.join('\n').trim();
    if (!joined) return;
    const list = groups.get(currentKey);
    if (list) {
      list.push(joined);
    } else {
      groups.set(currentKey, [joined]);
    }
  };

  for (const line of normalized.split('\n')) {
    if (/^#{1,3}\s+/.test(line)) {
      flush();
      currentKey = line.trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  flush();

  const merged = new Map<string, string>();
  const plain = groups.get(PLAIN_SECTION_KEY);
  if (plain && plain.length > 0) {
    merged.set(PLAIN_SECTION_KEY, plain.join('\n\n'));
  }
  for (const [key, list] of groups.entries()) {
    if (key === PLAIN_SECTION_KEY) continue;
    merged.set(key, list.join('\n\n'));
  }
  return merged;
}

function serializeSectionGroups(groups: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  const plain = groups.get(PLAIN_SECTION_KEY);
  if (plain) parts.push(plain);
  for (const [key, val] of groups.entries()) {
    if (key === PLAIN_SECTION_KEY || !val) continue;
    parts.push(val);
  }
  return parts.join('\n\n');
}

export interface SystemPromptPartialProgress {
  readonly key: string;
  readonly fullText?: string;
  readonly textHash?: string;
  readonly sentOffset: number;
}

export interface SystemPromptSyncState {
  readonly groups: ReadonlyMap<string, string>;
  readonly groupDigests?: ReadonlyMap<string, string>;
  readonly partial: SystemPromptPartialProgress | null;
  readonly dirtyKeys?: ReadonlySet<string>;
  readonly sectionOrder?: readonly string[];
}

interface PersistedSystemSyncBaseline {
  readonly hash: string | null;
  readonly complete: boolean;
  readonly groups: ReadonlyArray<readonly [string, string]>;
  readonly partial: { readonly key: string; readonly textHash: string; readonly sentOffset: number } | null;
  readonly dirtyKeys: readonly string[];
  readonly sectionOrder?: readonly string[];
}

function extractSectionOrderDigests(text: string): string[] {
  const normalized = text.replaceAll('\r\n', '\n');
  if (!normalized.trim()) return [];
  const order: string[] = [];
  let currentKey = PLAIN_SECTION_KEY;
  let currentLines: string[] = [];

  const flush = () => {
    const joined = currentLines.join('\n').trim();
    if (!joined) return;
    order.push(computeFullSha256(currentKey));
  };

  for (const line of normalized.split('\n')) {
    if (/^#{1,3}\s+/.test(line)) {
      flush();
      currentKey = line.trim();
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  flush();
  return order;
}

function hasSectionOrderChanged(
  prevOrder: readonly string[] | undefined,
  currOrder: readonly string[],
): boolean {
  if (!prevOrder) return false;
  const prevSet = new Set(prevOrder);
  const currSet = new Set(currOrder);
  const prevSurviving = prevOrder.filter((k) => currSet.has(k));
  if (currOrder.length < prevSurviving.length) return true;
  for (let i = 0; i < prevSurviving.length; i += 1) {
    if (currOrder[i] !== prevSurviving[i]) return true;
  }
  for (let i = prevSurviving.length; i < currOrder.length; i += 1) {
    if (prevSet.has(currOrder[i])) return true;
  }
  return false;
}

function requiresSourceOrderSnapshot(
  prevState: SystemPromptSyncState | null,
  currentText: string,
): boolean {
  if (!prevState) return false;
  const currOrder = extractSectionOrderDigests(currentText);
  if (hasSectionOrderChanged(prevState.sectionOrder, currOrder)) {
    return true;
  }
  const counts = new Map<string, number>();
  for (const digest of currOrder) {
    counts.set(digest, (counts.get(digest) ?? 0) + 1);
  }
  let hasDuplicate = false;
  for (const n of counts.values()) {
    if (n > 1) {
      hasDuplicate = true;
      break;
    }
  }
  if (!hasDuplicate) return false;

  const currGroups = groupSystemSections(currentText);
  for (const [key, currVal] of currGroups.entries()) {
    if ((counts.get(computeFullSha256(key)) ?? 0) <= 1) continue;
    const prevVal = prevState.groups.get(key);
    if (prevVal !== undefined) {
      if (prevVal !== currVal) return true;
      continue;
    }
    const prevDigest = prevState.groupDigests?.get(key);
    if (prevDigest === undefined || prevDigest !== computeFullSha256(currVal)) {
      return true;
    }
  }
  return false;
}

export function createSystemPromptSyncState(text: string): SystemPromptSyncState {
  return {
    groups: groupSystemSections(text),
    groupDigests: new Map<string, string>(),
    partial: null,
    dirtyKeys: new Set<string>(),
    sectionOrder: extractSectionOrderDigests(text),
  };
}

function computeFullSha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf16le')).digest('hex');
}

function serializeSystemSyncBaseline(
  state: SystemPromptSyncState | null,
  systemHash: string | null,
  complete: boolean,
): PersistedSystemSyncBaseline | undefined {
  if (!state) return undefined;
  const mergedDigests = new Map<string, string>(state.groupDigests ?? []);
  for (const [k, v] of state.groups.entries()) {
    mergedDigests.set(k, computeFullSha256(v));
  }
  const partial = state.partial
    ? {
        key: state.partial.key,
        textHash: state.partial.textHash ?? computeFullSha256(state.partial.fullText ?? ''),
        sentOffset: state.partial.sentOffset,
      }
    : null;
  return {
    hash: systemHash,
    complete,
    groups: [...mergedDigests.entries()],
    partial,
    dirtyKeys: [...(state.dirtyKeys ?? [])],
    ...(state.sectionOrder ? { sectionOrder: [...state.sectionOrder] } : {}),
  };
}

function deserializeSystemSyncBaseline(raw: unknown): {
  readonly state: SystemPromptSyncState;
  readonly hash: string | null;
  readonly complete: boolean;
} | null {
  const rec = asObject(raw);
  if (!rec || !Array.isArray(rec.groups)) return null;
  const groupDigests = new Map<string, string>();
  for (const entry of rec.groups) {
    if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string' && entry[1].length > 0) {
      groupDigests.set(entry[0], entry[1]);
    }
  }
  const partialRec = asObject(rec.partial);
  let partial: SystemPromptPartialProgress | null = null;
  if (
    partialRec &&
    typeof partialRec.key === 'string' &&
    typeof partialRec.textHash === 'string' &&
    partialRec.textHash.length > 0 &&
    typeof partialRec.sentOffset === 'number' &&
    Number.isInteger(partialRec.sentOffset) &&
    partialRec.sentOffset > 0
  ) {
    partial = {
      key: partialRec.key,
      textHash: partialRec.textHash,
      sentOffset: partialRec.sentOffset,
    };
  }
  const dirtyKeys = new Set<string>();
  if (Array.isArray(rec.dirtyKeys)) {
    for (const k of rec.dirtyKeys) {
      if (typeof k === 'string') dirtyKeys.add(k);
    }
  }
  const sectionOrder = Array.isArray(rec.sectionOrder)
    ? rec.sectionOrder.filter((k): k is string => typeof k === 'string' && k.length > 0)
    : undefined;
  const hash = typeof rec.hash === 'string' ? rec.hash : null;
  const complete = rec.complete === true && partial === null && dirtyKeys.size === 0;
  return {
    state: {
      groups: new Map<string, string>(),
      groupDigests,
      partial,
      dirtyKeys,
      ...(sectionOrder ? { sectionOrder } : {}),
    },
    hash,
    complete,
  };
}

interface SystemPromptDeltaResult {
  readonly deltaText: string;
  readonly appliedSystemText: string;
  readonly nextState: SystemPromptSyncState;
  readonly complete: boolean;
}

function firstCodePointLength(text: string): number {
  if (text.length === 0) return 0;
  const code = text.charCodeAt(0);
  if (code >= 0xd800 && code <= 0xdbff && text.length >= 2) {
    const next = text.charCodeAt(1);
    if (next >= 0xdc00 && next <= 0xdfff) return 2;
  }
  return 1;
}

function sliceCodePointSafeTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    const prev = text.charCodeAt(start - 1);
    if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
      start += 1;
    }
  }
  return text.slice(start);
}

function sliceCodePointSafeAt(text: string, rawStart: number, maxChars: number): string {
  if (maxChars <= 0 || rawStart >= text.length) return '';
  let start = Math.max(0, rawStart);
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    const prev = text.charCodeAt(start - 1);
    if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
      start += 1;
    }
  }
  return sliceCodePointSafe(text.slice(start), maxChars);
}

const REMOVE_NOTICE_PREFIX = '[已移除段落] ';
const REMOVE_NOTICE_SUFFIX = '：该段落已从当前 DSH 系统上下文移除，请忽略其旧内容。';

function findMiddleDiffIndex(label: string, headLen: number, tailLen: number, siblingKeys: Iterable<string>): number {
  const elidedEnd = label.length - tailLen;
  if (elidedEnd <= headLen) return -1;
  const labelTail = sliceCodePointSafeTail(label, tailLen);
  let bestSameTailIdx = -1;
  let bestAnyIdx = -1;
  for (const sib of siblingKeys) {
    if (sib === label || sib === PLAIN_SECTION_KEY) continue;
    const minLen = Math.min(label.length, sib.length);
    let idx = 0;
    while (idx < minLen && label.charCodeAt(idx) === sib.charCodeAt(idx)) {
      idx += 1;
    }
    if (idx >= headLen && idx < elidedEnd) {
      const sameTail = sliceCodePointSafeTail(sib, tailLen) === labelTail;
      if (sameTail && idx > bestSameTailIdx) {
        bestSameTailIdx = idx;
      } else if (idx > bestAnyIdx) {
        bestAnyIdx = idx;
      }
    }
  }
  return bestSameTailIdx >= 0 ? bestSameTailIdx : bestAnyIdx;
}

function buildRemoveNotice(key: string, budget: number, siblingKeys: Iterable<string>): string | null {
  const label = key === PLAIN_SECTION_KEY ? '前置系统上下文' : key;
  const full = `${REMOVE_NOTICE_PREFIX}${label}${REMOVE_NOTICE_SUFFIX}`;
  if (full.length <= budget) return full;

  // Full 256-bit (64-hex) SHA-256 digest guarantees collision-free disambiguation for arbitrarily long headings.
  const idTag = `[sha256:${computeFullSha256(key)}]`;
  const minimal = `${REMOVE_NOTICE_PREFIX}${idTag}${REMOVE_NOTICE_SUFFIX}`;
  if (minimal.length > budget) return null;

  const labelBudget = budget - minimal.length - 1; // 1 space between label and idTag
  if (labelBudget < 5) return minimal;

  const headBudget = Math.floor((labelBudget - 1) / 2);
  const tailBudget = labelBudget - 1 - headBudget;
  const diffIdx = findMiddleDiffIndex(label, headBudget, tailBudget, siblingKeys);
  if (diffIdx >= 0 && labelBudget >= 40) {
    const marker = `…@${diffIdx}:`;
    const midWindow = Math.min(24, Math.max(8, Math.floor((labelBudget - marker.length - 1) / 3)));
    const midStart = Math.max(0, diffIdx - Math.floor(midWindow / 3));
    const mid = sliceCodePointSafeAt(label, midStart, midWindow);
    const midSegment = `${marker}${mid}…`;
    const outerBudget = labelBudget - midSegment.length;
    if (outerBudget >= 2) {
      const hLen = Math.floor(outerBudget / 2);
      const tLen = outerBudget - hLen;
      const head = sliceCodePointSafe(label, hLen);
      const tail = sliceCodePointSafeTail(label, tLen);
      const candidate = `${REMOVE_NOTICE_PREFIX}${head}${midSegment}${tail} ${idTag}${REMOVE_NOTICE_SUFFIX}`;
      if (candidate.length <= budget) return candidate;
    }
  }

  const head = sliceCodePointSafe(label, headBudget);
  const tail = sliceCodePointSafeTail(label, tailBudget);
  return `${REMOVE_NOTICE_PREFIX}${head}…${tail} ${idTag}${REMOVE_NOTICE_SUFFIX}`;
}

/**
 * Compute added, modified, continued, and removed section groups between two cleaned DSH system
 * prompts under a strict character budget. Oversized groups track the exact full key and UTF-16
 * sentOffset in `nextState.partial`, while un-acknowledged changed/removed partial keys remain in
 * `nextState.dirtyKeys` until replaced or revoked.
 */
export function computeSystemPromptDelta(
  previous: string | SystemPromptSyncState,
  current: string,
  maxChars = ACP_LEAD_MAX_SYSTEM_DELTA_CHARS,
): SystemPromptDeltaResult {
  const prevState: SystemPromptSyncState =
    typeof previous === 'string' ? createSystemPromptSyncState(previous) : previous;
  const prevGroups = prevState.groups;
  const prevGroupDigests = prevState.groupDigests ?? new Map<string, string>();
  const prevPartial = prevState.partial;
  const currGroups = groupSystemSections(current);

  const hasPrevGroup = (key: string): boolean => prevGroups.has(key) || prevGroupDigests.has(key);
  const matchesPrevGroup = (key: string, currVal: string): boolean => {
    if (prevGroups.has(key)) return prevGroups.get(key) === currVal;
    const digest = prevGroupDigests.get(key);
    return digest !== undefined && digest === computeFullSha256(currVal);
  };

  let activePartialKey: string | null = null;
  if (prevPartial) {
    const currVal = currGroups.get(prevPartial.key);
    if (currVal !== undefined && prevPartial.sentOffset < currVal.length) {
      const sameTarget =
        prevPartial.fullText !== undefined
          ? currVal === prevPartial.fullText
          : prevPartial.textHash !== undefined && computeFullSha256(currVal) === prevPartial.textHash;
      if (sameTarget) {
        activePartialKey = prevPartial.key;
      }
    }
  }

  const effectiveDirtyKeys = new Set<string>(prevState.dirtyKeys ?? []);
  if (prevPartial && activePartialKey === null) {
    effectiveDirtyKeys.add(prevPartial.key);
  }

  type DeltaOp =
    | {
        readonly kind: 'upsert';
        readonly key: string;
        readonly hadPriorOutput: boolean;
        readonly currVal: string;
        readonly continueOffset: number | null;
      }
    | { readonly kind: 'remove'; readonly key: string };

  const ops: DeltaOp[] = [];
  const seenRemoved = new Set<string>();
  const allKnownKeys = new Set<string>([
    ...prevGroups.keys(),
    ...prevGroupDigests.keys(),
    ...currGroups.keys(),
    ...effectiveDirtyKeys,
  ]);

  // 1) Schedule removals first so revoked sections (including abandoned partials) are never starved
  // behind a new oversized section.
  for (const key of prevGroups.keys()) {
    if (!currGroups.has(key)) {
      seenRemoved.add(key);
      ops.push({ kind: 'remove', key });
    }
  }
  for (const key of prevGroupDigests.keys()) {
    if (!currGroups.has(key) && !seenRemoved.has(key)) {
      seenRemoved.add(key);
      ops.push({ kind: 'remove', key });
    }
  }
  for (const key of effectiveDirtyKeys) {
    if (!currGroups.has(key) && !seenRemoved.has(key)) {
      seenRemoved.add(key);
      ops.push({ kind: 'remove', key });
    }
  }

  // 2) Continue an unchanged in-flight partial section before starting new upserts.
  if (activePartialKey !== null && prevPartial) {
    const currVal = currGroups.get(activePartialKey)!;
    ops.push({
      kind: 'upsert',
      key: activePartialKey,
      hadPriorOutput: true,
      currVal,
      continueOffset: prevPartial.sentOffset,
    });
  }

  // 3) Upsert added, changed, or previously dirty sections.
  for (const [key, currVal] of currGroups.entries()) {
    if (key === activePartialKey) continue;
    const isDirty = effectiveDirtyKeys.has(key);
    if (!matchesPrevGroup(key, currVal) || isDirty) {
      ops.push({
        kind: 'upsert',
        key,
        hadPriorOutput: hasPrevGroup(key) || isDirty,
        currVal,
        continueOffset: null,
      });
    }
  }

  if (ops.length === 0) {
    const nextState: SystemPromptSyncState = {
      groups: new Map(currGroups),
      groupDigests: new Map<string, string>(),
      partial: null,
      dirtyKeys: new Set<string>(),
      sectionOrder: extractSectionOrderDigests(current),
    };
    return { deltaText: '', appliedSystemText: current, nextState, complete: true };
  }

  const budget = Math.max(0, maxChars);
  if (budget === 0) {
    return {
      deltaText: '',
      appliedSystemText: serializeSectionGroups(prevGroups),
      nextState: prevState,
      complete: false,
    };
  }

  const contSuffix = '\n... (待续)';
  const replacePrefix = '[已更新段落，请以以下完整内容为准]\n';
  const contHeaderPrefix = '[续传段落] ';
  const bareContHeader = '[续传段落]\n';
  const nextGroups = new Map(prevGroups);
  const nextGroupDigests = new Map(prevGroupDigests);
  const nextDirtyKeys = new Set(effectiveDirtyKeys);
  const nextOrder = prevState.sectionOrder ? [...prevState.sectionOrder] : undefined;
  const recordOrderRemove = (key: string) => {
    if (!nextOrder) return;
    const digest = computeFullSha256(key);
    for (let idx = nextOrder.length - 1; idx >= 0; idx -= 1) {
      if (nextOrder[idx] === digest) nextOrder.splice(idx, 1);
    }
  };
  const recordOrderEmit = (key: string) => {
    if (!nextOrder) return;
    const digest = computeFullSha256(key);
    if (!nextOrder.includes(digest)) {
      nextOrder.push(digest);
    }
  };
  let nextPartial: SystemPromptPartialProgress | null =
    activePartialKey !== null && prevPartial ? prevPartial : null;
  const deltaParts: string[] = [];
  let deltaLen = 0;
  let allOpsComplete = true;

  for (const op of ops) {
    const sep = deltaParts.length > 0 ? 2 : 0;

    if (op.kind === 'remove') {
      const piece = buildRemoveNotice(op.key, budget, allKnownKeys);
      if (piece === null) {
        allOpsComplete = false;
        break;
      }
      if (deltaParts.length > 0 && deltaLen + sep + piece.length > budget) {
        allOpsComplete = false;
        break;
      }
      deltaParts.push(piece);
      deltaLen += sep + piece.length;
      nextGroups.delete(op.key);
      nextGroupDigests.delete(op.key);
      nextDirtyKeys.delete(op.key);
      recordOrderRemove(op.key);
      if (nextPartial?.key === op.key) nextPartial = null;
      continue;
    }

    const { key, hadPriorOutput, currVal, continueOffset } = op;

    if (continueOffset !== null) {
      const rawLabel = key === PLAIN_SECTION_KEY ? '前置系统上下文' : key;
      const remaining = currVal.slice(continueOffset);
      const preferredLabel = sliceCodePointSafe(rawLabel, 80);
      let contHeader = preferredLabel.length > 0 ? `${contHeaderPrefix}${preferredLabel}\n` : bareContHeader;
      let fullPiece = contHeader + remaining;

      if (fullPiece.length > budget) {
        const maxLabelForFull = budget - contHeaderPrefix.length - 1 - remaining.length;
        if (maxLabelForFull >= 1) {
          const shrunk = sliceCodePointSafe(rawLabel, Math.min(80, maxLabelForFull));
          contHeader = shrunk.length > 0 ? `${contHeaderPrefix}${shrunk}\n` : bareContHeader;
          fullPiece = contHeader + remaining;
        } else if (bareContHeader.length + remaining.length <= budget) {
          contHeader = bareContHeader;
          fullPiece = contHeader + remaining;
        }
      }

      if (fullPiece.length <= budget) {
        if (deltaParts.length > 0 && deltaLen + sep + fullPiece.length > budget) {
          allOpsComplete = false;
          break;
        }
        deltaParts.push(fullPiece);
        deltaLen += sep + fullPiece.length;
        nextGroups.set(key, currVal);
        nextGroupDigests.delete(key);
        nextDirtyKeys.delete(key);
        recordOrderEmit(key);
        nextPartial = null;
        continue;
      }

      if (deltaParts.length > 0) {
        allOpsComplete = false;
        break;
      }

      // Reserve at least the exact UTF-16 code-unit length of the next code point (e.g. 2 for emoji)
      // so tight budgets never waste room on a header label and stall before a surrogate pair.
      const minBodyUnits = firstCodePointLength(remaining);
      const maxLabelWithPrefix = budget - contHeaderPrefix.length - 1 - contSuffix.length - minBodyUnits;
      if (maxLabelWithPrefix >= 1) {
        const balancedLabel = Math.min(80, Math.max(1, Math.floor((maxLabelWithPrefix + minBodyUnits) / 2)));
        const shrunkLabel = sliceCodePointSafe(rawLabel, Math.min(balancedLabel, maxLabelWithPrefix));
        contHeader = shrunkLabel.length > 0 ? `${contHeaderPrefix}${shrunkLabel}\n` : bareContHeader;
      } else {
        contHeader = bareContHeader;
      }

      const avail = budget - contHeader.length - contSuffix.length;
      const chunk = avail > 0 ? sliceCodePointSafe(remaining, avail) : '';
      if (chunk.length === 0) {
        allOpsComplete = false;
        break;
      }

      const nextOffset = continueOffset + chunk.length;
      deltaParts.push(contHeader + chunk + contSuffix);
      deltaLen = deltaParts[0].length;
      nextPartial = { key, fullText: currVal, sentOffset: nextOffset };
      nextDirtyKeys.delete(key);
      recordOrderEmit(key);
      allOpsComplete = false;
      break;
    }

    const headerPrefix = hadPriorOutput ? replacePrefix : '';
    const fullPiece = headerPrefix + currVal;
    if (fullPiece.length <= budget) {
      if (deltaParts.length > 0 && deltaLen + sep + fullPiece.length > budget) {
        allOpsComplete = false;
        break;
      }
      deltaParts.push(fullPiece);
      deltaLen += sep + fullPiece.length;
      nextGroups.set(key, currVal);
      nextGroupDigests.delete(key);
      nextDirtyKeys.delete(key);
      recordOrderEmit(key);
      if (nextPartial?.key === key) nextPartial = null;
      continue;
    }

    if (deltaParts.length > 0) {
      allOpsComplete = false;
      break;
    }

    const avail = budget - headerPrefix.length - contSuffix.length;
    const chunk = avail > 0 ? sliceCodePointSafe(currVal, avail) : '';
    if (chunk.length === 0) {
      allOpsComplete = false;
      break;
    }

    deltaParts.push(headerPrefix + chunk + contSuffix);
    deltaLen = deltaParts[0].length;
    nextPartial = { key, fullText: currVal, sentOffset: chunk.length };
    nextDirtyKeys.delete(key);
    recordOrderEmit(key);
    allOpsComplete = false;
    break;
  }

  if (deltaParts.length === 0) {
    return {
      deltaText: '',
      appliedSystemText: serializeSectionGroups(prevGroups),
      nextState: prevState,
      complete: false,
    };
  }

  const nextState: SystemPromptSyncState = allOpsComplete
    ? {
        groups: new Map(currGroups),
        groupDigests: new Map<string, string>(),
        partial: null,
        dirtyKeys: new Set<string>(),
        sectionOrder: extractSectionOrderDigests(current),
      }
    : {
        groups: nextGroups,
        groupDigests: nextGroupDigests,
        partial: nextPartial,
        dirtyKeys: nextDirtyKeys,
        ...(nextOrder ? { sectionOrder: nextOrder } : {}),
      };

  return {
    deltaText: deltaParts.join('\n\n'),
    appliedSystemText: allOpsComplete ? current : serializeSectionGroups(nextGroups),
    nextState,
    complete: allOpsComplete,
  };
}

/**
 * Compute only the added/changed/removed sections between two cleaned DSH system prompts so warm
 * turns propagate dynamic environment-notes / SSH / MCP-purpose / OAuth updates without
 * re-sending the unchanged base system prompt.
 */
export function diffSystemPromptSections(previous: string, current: string): string {
  return computeSystemPromptDelta(previous, current).deltaText;
}

export function formatTranscriptHistory(
  messages: readonly Record<string, unknown>[],
  maxChars = ACP_LEAD_MAX_TRANSCRIPT_REPLAY_CHARS,
): string {
  const budget = Math.max(0, maxChars);
  if (budget === 0) return '';
  const entries: string[] = [];
  for (const msg of messages) {
    const role = typeof msg.role === 'string' ? msg.role : '';
    if (role === 'system') continue;
    const text = extractTextFromParts(msg.content);
    if (!text.trim()) continue;
    const tag = role === 'assistant' ? 'Assistant' : role === 'tool' ? 'ToolResult' : 'User';
    entries.push(`[${tag}]\n${text}`);
  }
  if (entries.length === 0) return '';
  const full = entries.join('\n\n');
  if (full.length <= budget) return full;

  const omissionNotice = (omitted: number) => `[已省略较早的 ${omitted} 条历史消息以控制上下文开销]`;
  const truncSuffix = '\n... (已截断)';
  let total = 0;
  const kept: string[] = [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    const sep = kept.length > 0 ? 2 : 0;
    const notice = i > 0 ? omissionNotice(i) : '';
    const noticeBudget = i > 0 ? notice.length + 2 : 0;
    if (total + sep + entry.length + noticeBudget <= budget) {
      kept.push(entry);
      total += sep + entry.length;
      continue;
    }
    if (kept.length === 0) {
      if (i > 0) {
        if (budget < notice.length) {
          return sliceCodePointSafe(notice, budget);
        }
        if (budget <= noticeBudget) {
          return notice;
        }
      }
      const bodyBudget = budget - noticeBudget;
      const truncated =
        bodyBudget > truncSuffix.length
          ? sliceCodePointSafe(entry, bodyBudget - truncSuffix.length).trimEnd() + truncSuffix
          : sliceCodePointSafe(entry, bodyBudget);
      kept.push(truncated);
      if (i > 0) kept.push(notice);
    } else {
      const nextNotice = omissionNotice(i + 1);
      if (total + 2 + nextNotice.length <= budget) {
        kept.push(nextNotice);
      }
    }
    break;
  }
  return kept.reverse().join('\n\n');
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
  const idleConnectionTtlMs = deps.idleConnectionTtlMs ?? ACP_LEAD_IDLE_TTL_MS;
  const childIdleConnectionTtlMs = deps.childIdleConnectionTtlMs ?? ACP_LEAD_CHILD_IDLE_TTL_MS;
  const maxLiveProcesses = Math.max(1, deps.maxLiveProcesses ?? ACP_LEAD_MAX_LIVE_PROCESSES);
  const maxSessionsPerProcess = Math.max(1, deps.maxSessionsPerProcess ?? ACP_LEAD_MAX_SESSIONS_PER_PROCESS);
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
  const processPool = new Set<SharedProcessEntry>();
  const startingProcesses = new Map<string, PendingProcessStart>();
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
        const startHandoffEpoch = state.handoffEpoch;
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
          (last) => {
            if (signal?.aborted || state.handoffEpoch !== startHandoffEpoch) return true;
            const liveModel = asObject(dshAgent)?.model as { current?: () => unknown } | undefined;
            if (typeof liveModel?.current === 'function') {
              const liveCur = asObject(liveModel.current());
              if (liveCur?.provider !== ACP_LEAD_PROVIDER || liveCur?.model !== modelId) return true;
            }
            return last?.direction === 'enter' && last.agentId === modelId;
          },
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
      processEntry: null,
      bridge: null,
      connAgentId: null,
      connResolvedPath: null,
      connFingerprint: null,
      connCwd: null,
      connAcpSessionId: null,
      appliedConfigSignature: null,
      historySynced: false,
      hasCommittedInitialSync: false,
      needsReconnectReminder: false,
      lastSyncedSystemState: null,
      lastSyncedSystemHash: null,
      lastSyncedSystemComplete: false,
      lastSyncedTeamEnabled: null,
      lastSentMessageCount: 0,
      lastSentMessageId: null,
      turnCount: 0,
      turnEpoch: 0,
      handoffEpoch: 0,
      turnActive: false,
      configUpdateActive: 0,
      isChildSession: false,
      pendingLatch: null,
      permissionChain: Promise.resolve(),
      lastDurableFlushAt: 0,
      durableTimer: null,
      idleTimer: null,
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
    state.hasCommittedInitialSync = false;
    state.needsReconnectReminder = false;
    state.lastSyncedSystemState = null;
    state.lastSyncedSystemHash = null;
    state.lastSyncedSystemComplete = false;
    state.lastSyncedTeamEnabled = null;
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
        if (typeof data.hasCommittedInitialSync === 'boolean') {
          state.hasCommittedInitialSync = data.hasCommittedInitialSync;
        } else if (state.acpSessionId) {
          // Legacy records (0.5.3 / 0.5.4-3) lacked hasCommittedInitialSync, and legacy text-only
          // cancelled vs completed turns produce indistinguishable session events. Require an
          // explicit matching ACP_PLUGIN_RECORD_END with status === 'done' to distinguish a
          // committed turn; otherwise fail closed to a one-time initial resync.
          state.hasCommittedInitialSync = events.some((candidate) => {
            if (candidate.type !== ACP_PLUGIN_RECORD_END) return false;
            const endData = asObject(candidate.data);
            return endData?.acpSessionId === state.acpSessionId && endData?.status === 'done';
          });
        } else {
          state.hasCommittedInitialSync = false;
        }
        const hydratedBaseline = deserializeSystemSyncBaseline(data.systemSyncBaseline);
        if (hydratedBaseline) {
          state.lastSyncedSystemState = hydratedBaseline.state;
          state.lastSyncedSystemHash = hydratedBaseline.hash;
          state.lastSyncedSystemComplete = hydratedBaseline.complete;
        }
        if (typeof data.lastSyncedTeamEnabled === 'boolean') {
          state.lastSyncedTeamEnabled = data.lastSyncedTeamEnabled;
        }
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
          state.handoffEpoch += 1;
        } else if (state.acpSessionAgentId && state.acpSessionAgentId !== curRec.model) {
          resetAgentScopedSessionState(state, false);
        }
        if (!state.active) {
          state.handoffEpoch += 1;
        }
        state.active = true;
        state.agentId = curRec.model;
      } else {
        const nativeCur = normalizeNativeSelection(current);
        if (nativeCur) {
          state.nativeFallbackSelection = nativeCur;
          if (state.active && !state.turnActive) {
            state.active = false;
            state.handoffEpoch += 1;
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

  function appendRecordWithFn(
    fn: ((session: unknown, type: string, data: unknown) => unknown) | null,
    session: unknown,
    type: string,
    data: unknown,
  ): number | null {
    if (!session || !fn) return null;
    try {
      const seq = fn(session, type, data);
      return typeof seq === 'number' && Number.isFinite(seq) ? seq : null;
    } catch {
      return null;
    }
  }

  async function appendRecordSafe(session: unknown, type: string, data: unknown): Promise<number | null> {
    if (!session || disposed) return null;
    const fn = await ensureAppendRecord();
    if (!fn || disposed) return null;
    return appendRecordWithFn(fn, session, type, data);
  }

  function appendHandoffRecordSync(
    fn: ((session: unknown, type: string, data: unknown) => unknown) | null,
    session: unknown,
    data: Record<string, unknown>,
    shouldSkip: (last: ReturnType<typeof findLastLeadHandoff>) => boolean,
  ): number | null {
    if (!session || !fn) return null;
    if (shouldSkip(findLastLeadHandoff(session))) return null;
    return appendRecordWithFn(fn, session, ACP_LEAD_RECORD_HANDOFF, data);
  }

  async function appendHandoffRecordIfNeeded(
    session: unknown,
    data: Record<string, unknown>,
    shouldSkip: (last: ReturnType<typeof findLastLeadHandoff>) => boolean,
  ): Promise<number | null> {
    if (!session || disposed) return null;
    const fn = resolvedAppendRecord ?? await ensureAppendRecord();
    if (!fn || disposed) return null;
    return appendHandoffRecordSync(fn, session, data, shouldSkip);
  }

  function buildStateRecordPayload(state: InternalLeadSession): Record<string, unknown> {
    const systemSyncBaseline = serializeSystemSyncBaseline(
      state.lastSyncedSystemState,
      state.lastSyncedSystemHash,
      state.lastSyncedSystemComplete,
    );
    return {
      sessionId: state.sessionId,
      active: state.active,
      agentId: state.agentId,
      agentName: state.agentName,
      emblem: state.emblem,
      acpSessionId: state.acpSessionId,
      acpSessionCwd: state.acpSessionCwd,
      hasCommittedInitialSync: state.hasCommittedInitialSync,
      ...(systemSyncBaseline ? { systemSyncBaseline } : {}),
      ...(state.lastSyncedTeamEnabled !== null ? { lastSyncedTeamEnabled: state.lastSyncedTeamEnabled } : {}),
      configOptions: state.configOptions,
      nativeFallbackSelection: state.nativeFallbackSelection,
      ...(state.contextUsage ? { contextUsage: { ...state.contextUsage } } : {}),
      updatedAt: Date.now(),
    };
  }

  function appendStateRecordSync(
    fn: ((session: unknown, type: string, data: unknown) => unknown) | null,
    session: unknown,
    state: InternalLeadSession,
  ): number | null {
    return appendRecordWithFn(fn, session, ACP_LEAD_RECORD_STATE, buildStateRecordPayload(state));
  }

  function appendStateRecord(session: unknown, state: InternalLeadSession): Promise<number | null> {
    if (disposed) return Promise.resolve(null);
    return appendRecordSafe(session, ACP_LEAD_RECORD_STATE, buildStateRecordPayload(state));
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

  function clearIdleTimer(state: InternalLeadSession): void {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  function armIdleTimer(state: InternalLeadSession): void {
    clearIdleTimer(state);
    if (disposed || state.turnActive || state.configUpdateActive > 0 || !state.conn) return;
    const ttlMs = state.isChildSession ? childIdleConnectionTtlMs : idleConnectionTtlMs;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (disposed || state.turnActive || state.configUpdateActive > 0 || !state.conn) return;
      void closeSessionConnection(state);
    }, ttlMs);
    state.idleTimer.unref?.();
  }

  function closeSharedProcessEntry(entry: SharedProcessEntry): Promise<void> {
    if (entry.closing) {
      return entry.conn.close().catch(() => undefined);
    }
    entry.closing = true;
    processPool.delete(entry);
    entry.disposeCloseListener?.();
    entry.disposeCloseListener = null;
    entry.activeSessions.clear();
    return entry.conn.close().catch(() => undefined);
  }

  async function closeSessionConnection(state: InternalLeadSession): Promise<void> {
    clearIdleTimer(state);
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
    const entry = state.processEntry;
    const acpSessionId = state.connAcpSessionId ?? state.acpSessionId;
    state.bridge = null;
    state.conn = null;
    state.processEntry = null;
    state.connAgentId = null;
    state.connResolvedPath = null;
    state.connFingerprint = null;
    state.connCwd = null;
    state.connAcpSessionId = null;
    state.appliedConfigSignature = null;
    state.historySynced = false;
    state.needsReconnectReminder = Boolean(state.acpSessionId);
    state.lastSentMessageCount = 0;
    state.lastSentMessageId = null;
    const ops: Promise<unknown>[] = [];
    if (bridge) {
      activeBridges.delete(bridge);
      ops.push(bridge.close().catch(() => undefined));
    }
    if (entry) {
      entry.activeSessions.delete(state.sessionId);
      entry.lastUsedAt = Date.now();
      if (entry.activeSessions.size === 0) {
        ops.push(closeSharedProcessEntry(entry));
      } else if (conn?.isAlive && conn.capabilities.closeSession && acpSessionId) {
        ops.push(conn.closeSession(acpSessionId).catch(() => undefined));
      }
    } else if (conn) {
      ops.push(conn.close().catch(() => undefined));
    }
    await Promise.allSettled(ops);
  }

  function isProcessEntryIdle(entry: SharedProcessEntry): boolean {
    for (const sid of entry.activeSessions) {
      const s = sessions.get(sid);
      if (s?.turnActive || (s?.configUpdateActive ?? 0) > 0) return false;
    }
    return true;
  }

  let evictionChain: Promise<void> = Promise.resolve();

  function evictIdleProcessesIfNeeded(extraSlots = 0): Promise<void> {
    const run = evictionChain.then(async () => {
      while (true) {
        const liveEntries = [...processPool].filter((entry) => !entry.closing && entry.conn.isAlive);
        const pendingSlots = Math.max(1, startingProcesses.size + extraSlots);
        if (liveEntries.length + pendingSlots <= maxLiveProcesses) return;
        const idleCandidates = liveEntries
          .filter((entry) => isProcessEntryIdle(entry))
          .sort((a, b) => {
            const aEmpty = a.activeSessions.size === 0 ? 0 : 1;
            const bEmpty = b.activeSessions.size === 0 ? 0 : 1;
            if (aEmpty !== bEmpty) return aEmpty - bEmpty;
            return a.lastUsedAt - b.lastUsedAt;
          });
        const victim = idleCandidates[0];
        if (!victim) return;
        const attachedIds = [...victim.activeSessions];
        if (attachedIds.length === 0) {
          await closeSharedProcessEntry(victim);
        } else {
          await Promise.allSettled(
            attachedIds.map((sid) => {
              const attached = sessions.get(sid);
              if (!attached || attached.processEntry !== victim) {
                victim.activeSessions.delete(sid);
                return Promise.resolve();
              }
              return closeSessionConnection(attached);
            }),
          );
          if (!victim.closing && victim.activeSessions.size === 0) {
            await closeSharedProcessEntry(victim);
          }
        }
      }
    });
    evictionChain = run.catch(() => undefined);
    return run;
  }

  function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  function findReusableProcessEntry(poolKey: string): SharedProcessEntry | null {
    let best: SharedProcessEntry | null = null;
    for (const entry of processPool) {
      if (entry.closing || !entry.conn.isAlive) continue;
      if (entry.poolKey !== poolKey) continue;
      if (entry.activeSessions.size >= maxSessionsPerProcess) continue;
      if (!best || entry.activeSessions.size < best.activeSessions.size) {
        best = entry;
      }
    }
    return best;
  }

  async function acquireSharedProcess(
    sessionId: string,
    poolKey: string,
    agentConfig: AcpAgentConfig,
    resolvedPath: string,
    cwd: string,
    secrets: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<SharedProcessEntry> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reusable = findReusableProcessEntry(poolKey);
      if (reusable) {
        reusable.activeSessions.add(sessionId);
        reusable.lastUsedAt = Date.now();
        return reusable;
      }

      const pending = startingProcesses.get(poolKey);
      if (pending) {
        pending.waiters += 1;
        let settled = false;
        try {
          const entry = await raceWithAbort(pending.promise, signal);
          settled = true;
          if (!entry.closing && entry.conn.isAlive && entry.activeSessions.size < maxSessionsPerProcess) {
            entry.activeSessions.add(sessionId);
            entry.lastUsedAt = Date.now();
            return entry;
          }
          continue;
        } finally {
          pending.waiters -= 1;
          if (!settled && pending.waiters <= 0) {
            pending.controller.abort();
          }
        }
      }

      if (disposed || signal?.aborted) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }

      const startController = new AbortController();
      const startPromise = (async (): Promise<SharedProcessEntry> => {
        // Yield a microtask so pendingRecord is visible in startingProcesses before eviction counts capacity.
        await Promise.resolve();
        await evictIdleProcessesIfNeeded();
        if (disposed || startController.signal.aborted) {
          throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
        }
        const launchEnv = deps.launchEnvironment
          ?? (typeof ctx?.get === 'function'
            ? (ctx.get('launchEnvironment' as never) as AcpLaunchEnvironment | undefined)
            : undefined);
        const conn = new AcpClientConnection({
          command: resolvedPath,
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
        try {
          if (disposed || startController.signal.aborted) {
            throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
          }
          const init = await conn.initialize({ signal: startController.signal });
          if (disposed || startController.signal.aborted) {
            throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
          }
          const methodId = apiKeyMethod(init, secrets);
          if (methodId) {
            await conn.authenticate(methodId, undefined, startController.signal);
            if (disposed || startController.signal.aborted) {
              throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
            }
          }
          const entry: SharedProcessEntry = {
            poolKey,
            agentId: agentConfig.id,
            conn,
            resolvedPath,
            activeSessions: new Set<string>(),
            lastUsedAt: Date.now(),
            closing: false,
            disposeCloseListener: null,
          };
          entry.disposeCloseListener = conn.addUnexpectedCloseListener(() => {
            entry.closing = true;
            processPool.delete(entry);
            const attached = [...entry.activeSessions];
            entry.activeSessions.clear();
            for (const sid of attached) {
              const s = sessions.get(sid);
              if (!s || s.processEntry !== entry) continue;
              if (!s.turnActive) {
                s.status = 'disconnected';
                void closeSessionConnection(s);
                scheduleNotify(true);
              }
            }
          });
          processPool.add(entry);
          return entry;
        } catch (err) {
          await conn.close().catch(() => undefined);
          throw err;
        }
      })();

      const pendingRecord: PendingProcessStart = {
        promise: startPromise,
        controller: startController,
        waiters: 1,
      };
      startingProcesses.set(poolKey, pendingRecord);
      startPromise.finally(() => {
        if (startingProcesses.get(poolKey) === pendingRecord) {
          startingProcesses.delete(poolKey);
        }
      }).catch(() => undefined);

      let settled = false;
      try {
        const entry = await raceWithAbort(startPromise, signal);
        settled = true;
        if (!entry.closing && entry.conn.isAlive && entry.activeSessions.size < maxSessionsPerProcess) {
          entry.activeSessions.add(sessionId);
          entry.lastUsedAt = Date.now();
          return entry;
        }
      } finally {
        pendingRecord.waiters -= 1;
        if (!settled && pendingRecord.waiters <= 0) {
          pendingRecord.controller.abort();
        }
      }
    }

    throw new AcpLeadError('ACP_POOL_UNAVAILABLE', 'Unable to acquire an ACP process from the pool.');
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
    pushBoundedStep(state.steps, step, ACP_MAX_STEPS);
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
    if (disposed) return;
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
      const sessionOpts = conn.getSessionDiscoveredOptions(acpSessionId);
      const optA = sessionOpts.find((candidate) => candidate.id === idA);
      const optB = sessionOpts.find((candidate) => candidate.id === idB);
      const kindA = acpConfigKind(optA ?? { id: idA });
      const kindB = acpConfigKind(optB ?? { id: idB });
      const rankA = kindA ? (KIND_PRIORITY[kindA] ?? 4) : 4;
      const rankB = kindB ? (KIND_PRIORITY[kindB] ?? 4) : 4;
      return rankA - rankB || idA.localeCompare(idB);
    });
    const reconcileSkippedImplicit = (skippedId: string, rejectedValue?: AcpOptionValue) => {
      const liveOpt = conn.getSessionDiscoveredOptions(acpSessionId).find((candidate) => candidate.id === skippedId);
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
      const opt = conn.getSessionDiscoveredOptions(acpSessionId).find((candidate) => candidate.id === id);
      const isImplicit = implicitKeys?.has(id) === true;
      if (isImplicit && conn.hasSessionConfigCatalogue(acpSessionId)) {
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
      if (!strict && opt && opt.currentValue !== undefined && opt.currentValue === value) {
        continue;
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

    const resolveHostPath = (kind: 'image' | 'file', ref: Record<string, unknown>): string => {
      if (kind === 'image' && typeof attachments?.imageHostPath === 'function') {
        try {
          const path = attachments.imageHostPath(ref);
          if (path) return path;
        } catch {
          // Fall back to fileHostPath below.
        }
      }
      if (typeof attachments?.fileHostPath === 'function') {
        try {
          return attachments.fileHostPath(ref) ?? '';
        } catch {
          return '';
        }
      }
      return '';
    };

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
        const mediaType = normalizeDeclaredMediaType(
          typeof ref.mediaType === 'string' ? ref.mediaType : (typeof ref.mimeType === 'string' ? ref.mimeType : undefined),
        );
        const hostPath = resolveHostPath('file', ref);
        blocks.push({
          type: 'text',
          text: `[附件文件：${name}（${bytes} 字节${mediaType ? `，type=${mediaType}` : ''}${id ? `，id=${id}` : ''}${hostPath ? `，path=${hostPath}` : ''}）]`,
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
          const hostPath = resolveHostPath('image', ref);
          blocks.push({
            type: 'text',
            text: `[附件图片已卸载占位：文件名=${name}${hostPath ? `，path=${hostPath}` : ''}]`,
          });
          continue;
        }
        if (conn.capabilities.promptImage && typeof attachments?.readImage === 'function') {
          try {
            const stored = await attachments.readImage(ref, signal);
            const declaredMediaType = stored.ref?.mediaType
              ?? (typeof ref.mediaType === 'string' ? ref.mediaType : undefined);
            const mimeType = resolveImageMediaType(stored.data, declaredMediaType);
            const data = Buffer.from(stored.data).toString('base64');
            blocks.push({ type: 'image', mimeType, data });
            continue;
          } catch (err) {
            const msg = sanitizeAcpDisplayText(err instanceof Error ? err.message : String(err), 120);
            const hostPath = resolveHostPath('image', ref);
            blocks.push({
              type: 'text',
              text: `[附件图片读取失败，已降级为文本提示：文件名=${name}${hostPath ? `，path=${hostPath}` : ''}，原因=${msg}]`,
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
        const hostPath = resolveHostPath('image', ref);
        blocks.push({
          type: 'text',
          text: `[附件图片未发送：当前外部助手 (${agentDisplayName}) 不支持图片输入，文件名=${name}${hostPath ? `，path=${hostPath}` : ''}]`,
        });
        pushStep(state, {
          id: `img-unsupported-${Date.now()}-${state.steps.length}`,
          status: 'warn',
          kind: '附件降级',
          detail: `${agentDisplayName} 不支持图片输入，已附加文本提示 (${name})`,
        });
        continue;
      }
      const partType = typeof part.type === 'string' && part.type.trim() ? part.type.trim() : '';
      const otherRef = asObject(part.attachment) ?? (partType && (typeof part.attachmentId === 'string' || typeof part.name === 'string' || typeof part.mediaType === 'string' || typeof part.mimeType === 'string') ? part : null);
      if (partType && otherRef) {
        const name = typeof otherRef.name === 'string' && otherRef.name
          ? otherRef.name
          : typeof otherRef.attachmentId === 'string' && otherRef.attachmentId
            ? otherRef.attachmentId
            : partType;
        const bytes = typeof otherRef.bytes === 'number' && otherRef.bytes > 0 ? otherRef.bytes : 0;
        const id = typeof otherRef.attachmentId === 'string' ? otherRef.attachmentId : '';
        const mediaType = normalizeDeclaredMediaType(
          typeof otherRef.mediaType === 'string'
            ? otherRef.mediaType
            : (typeof otherRef.mimeType === 'string' ? otherRef.mimeType : undefined),
        );
        const hostPath = resolveHostPath('file', otherRef);
        blocks.push({
          type: 'text',
          text: `[附件(${partType})：${name}（${bytes > 0 ? `${bytes} 字节` : '未知大小'}${mediaType ? `，type=${mediaType}` : ''}${id ? `，id=${id}` : ''}${hostPath ? `，path=${hostPath}` : ''}）]`,
        });
      }
    }
    return blocks;
  }

  interface PromptSyncSnapshot {
    readonly systemState: SystemPromptSyncState;
    readonly systemHash: string;
    readonly systemComplete: boolean;
    readonly teamEnabled: boolean;
  }

  function collectCleanedSystemText(options: LeadGenerateOptions, messages: readonly Record<string, unknown>[]): string {
    const sysTexts = messages
      .filter((m) => m.role === 'system')
      .map((m) => stripOfficialPtcAndDisclosureFromSystemPrompt(extractTextFromParts(m.content)))
      .filter((t) => t.trim().length > 0);
    if (typeof options.system === 'string' && options.system.trim()) {
      const cleanedSystem = stripOfficialPtcAndDisclosureFromSystemPrompt(options.system);
      if (cleanedSystem) sysTexts.unshift(cleanedSystem);
    }
    return sysTexts.join('\n\n').trim();
  }

  async function buildPromptBlocksForTurn(
    options: LeadGenerateOptions,
    state: InternalLeadSession,
    conn: AcpClientConnection,
    agentConfig: AcpAgentConfig,
    dshAgent: unknown,
    cwd: string,
  ): Promise<{ readonly blocks: AcpPromptBlock[]; readonly syncSnapshot: PromptSyncSnapshot }> {
    const blocks: AcpPromptBlock[] = [];
    const messages = Array.isArray(options.messages) ? options.messages : [];
    const teamEnabled = isAgentTeamEnabled(ctx, dshAgent);
    const cleanedSystemText = collectCleanedSystemText(options, messages);
    const currentSystemHash = computeFullSha256(cleanedSystemText);
    let nextSystemState: SystemPromptSyncState = createSystemPromptSyncState(cleanedSystemText);
    let systemComplete = true;

    if (!state.historySynced) {
      const sysTexts: string[] = [];
      if (cleanedSystemText) sysTexts.push(cleanedSystemText);
      sysTexts.push(
        [
          '# 外部编程助手主会话运行约定',
          `- 权威工作目录：唯一工作目录为 DSH 提供的 \`cwd\`（${cwd}）；忽略启动包装层自动附加的其他默认目录（如 \`antigravity-cli/skills\`）。`,
          '- 工具分工与视觉交付：常规本地代码读写与命令优先用你自身原生工具；DSH 能力按三组桥接 MCP 提供（`omnisurge-dsh-ui` / `omnisurge-dsh-host` / `omnisurge-dsh-downstream`，详见各服务 instructions）。展示 UI 原型、动效/精灵图或 HTML 预览时直接调 `omnidesign_open`（迭代用 `omnidesign_update`）；读取 `~/.dsh/skills/**` 等沙箱外文件被拦截时改调 `omnisurge-dsh-host` 的 `read`。',
          '- 本地文件链接格式：回复中引用本地文件或图片时直接写相对或绝对路径（如 `[file](/abs/path.ts#L10-L20)`），不要使用 `file://` 协议前缀。',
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
      // Warm turn or post-reconnect resumed turn: propagate reconnect reminder and dynamic DSH context changes.
      if (state.needsReconnectReminder) {
        blocks.push({
          type: 'text',
          text: `[DSH 会话重连运行约定] 权威 cwd=${cwd}；视觉/HTML 预览直调 omnisurge-dsh-ui 的 omnidesign_open / omnidesign_update；本地链接勿用 file:// 前缀；团队模式=${teamEnabled ? '已启用' : '已关闭'}。`,
        });
      }

      const buildAuthoritativeSnapshotText = (promptText: string): string =>
        promptText
          ? `[DSH 会话上下文全量快照]\n以下为当前最新的完整 DSH 系统上下文，请完全以此为准并忽略先前已同步但未出现在本快照中的旧系统上下文与环境笔记：\n${promptText}`
          : '[DSH 会话上下文全量快照]\n当前已清空所有 DSH 系统上下文与环境笔记，请忽略先前已同步的 DSH 系统上下文与环境笔记。';

      if (state.lastSyncedSystemHash === null) {
        if (state.lastSyncedSystemState === null) {
          // Legacy session resumed without a persisted systemSyncBaseline (e.g. upgraded from
          // 0.5.3 / 0.5.4-3): emit the full cleaned system prompt verbatim in source order so
          // repeated headings keep their exact precedence and removed pre-upgrade sections are
          // explicitly superseded, then seed the section baseline for subsequent delta turns.
          blocks.push({ type: 'text', text: buildAuthoritativeSnapshotText(cleanedSystemText) });
          nextSystemState = createSystemPromptSyncState(cleanedSystemText);
          systemComplete = true;
        } else {
          if (requiresSourceOrderSnapshot(state.lastSyncedSystemState, cleanedSystemText)) {
            blocks.push({ type: 'text', text: buildAuthoritativeSnapshotText(cleanedSystemText) });
            nextSystemState = createSystemPromptSyncState(cleanedSystemText);
            systemComplete = true;
          } else {
            const delta = computeSystemPromptDelta(state.lastSyncedSystemState, cleanedSystemText);
            nextSystemState = delta.nextState;
            systemComplete = delta.complete;
            if (delta.deltaText) {
              blocks.push({ type: 'text', text: `[DSH 会话上下文更新]\n${delta.deltaText}` });
            }
          }
        }
      } else if (
        currentSystemHash !== state.lastSyncedSystemHash ||
        !state.lastSyncedSystemComplete ||
        teamEnabled !== state.lastSyncedTeamEnabled
      ) {
        const deltaParts: string[] = [];
        if (currentSystemHash !== state.lastSyncedSystemHash || !state.lastSyncedSystemComplete) {
          if (requiresSourceOrderSnapshot(state.lastSyncedSystemState, cleanedSystemText)) {
            blocks.push({ type: 'text', text: buildAuthoritativeSnapshotText(cleanedSystemText) });
            nextSystemState = createSystemPromptSyncState(cleanedSystemText);
            systemComplete = true;
          } else {
            const delta = computeSystemPromptDelta(state.lastSyncedSystemState ?? '', cleanedSystemText);
            nextSystemState = delta.nextState;
            systemComplete = delta.complete;
            if (delta.deltaText) deltaParts.push(delta.deltaText);
          }
        } else {
          nextSystemState = state.lastSyncedSystemState ?? createSystemPromptSyncState(cleanedSystemText);
          systemComplete = state.lastSyncedSystemComplete;
        }
        if (teamEnabled !== state.lastSyncedTeamEnabled) {
          deltaParts.push(
            teamEnabled
              ? '团队模式已启用：请通过桥接的 `subagent` 与 `team_task_*` 协同共享任务板。'
              : '团队模式已关闭：当前会话不再使用 `team_task_*` 共享任务板。',
          );
        }
        if (deltaParts.length > 0) {
          blocks.push({ type: 'text', text: `[DSH 会话上下文更新]\n${deltaParts.join('\n\n')}` });
        }
      } else {
        nextSystemState = state.lastSyncedSystemState ?? createSystemPromptSyncState(cleanedSystemText);
        systemComplete = state.lastSyncedSystemComplete;
      }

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
    const syncSnapshot: PromptSyncSnapshot = {
      systemState: nextSystemState,
      systemHash: currentSystemHash,
      systemComplete,
      teamEnabled,
    };
    return { blocks, syncSnapshot };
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
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }
    const fingerprint = computeAcpAgentFingerprint(agentConfig, detected.resolvedPath, []);
    const secretsDigest = computeSecretsDigest(secrets);
    const bridgeFingerprint = JSON.stringify({
      lead: true,
      enabled: true,
    });
    const expectedConnKey = `${fingerprint}:${secretsDigest}:${bridgeFingerprint}`;
    const poolKey = `${agentConfig.id}\0${expectedConnKey}\0${cwd}`;

    if (
      state.conn?.isAlive &&
      state.connAgentId === agentConfig.id &&
      state.connFingerprint === expectedConnKey &&
      state.connCwd === cwd &&
      state.acpSessionId
    ) {
      clearIdleTimer(state);
      if (state.processEntry) {
        state.processEntry.lastUsedAt = Date.now();
      }
      state.bridge?.setTurnActive(true);
      return { conn: state.conn, acpSessionId: state.acpSessionId, reconnected: false };
    }

    await closeSessionConnection(state);
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }
    const loaded = await store.load();
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }

    const entry = await acquireSharedProcess(
      state.sessionId,
      poolKey,
      agentConfig,
      detected.resolvedPath,
      cwd,
      secrets,
      signal,
    );
    const conn = entry.conn;
    let bridge: AcpMcpBridgeHandle | null = null;
    let createdAcpSessionId: string | null = null;
    try {
      if (isStale()) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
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
        mcpServers = [...bridge.mcpServerEntries];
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
          createdAcpSessionId = acpSessionId;
        }
      } else {
        const created = await conn.newSession(cwd, undefined, mcpServers, signal);
        acpSessionId = created.sessionId;
        createdAcpSessionId = acpSessionId;
      }

      if (isStale()) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }

      state.conn = conn;
      state.processEntry = entry;
      state.bridge = bridge;
      state.connAgentId = agentConfig.id;
      state.connResolvedPath = detected.resolvedPath;
      state.connFingerprint = expectedConnKey;
      state.connCwd = cwd;
      state.connAcpSessionId = acpSessionId;
      state.acpSessionId = acpSessionId;
      state.acpSessionAgentId = agentConfig.id;
      state.acpSessionCwd = cwd;
      state.appliedConfigSignature = null;
      const resumedCommitted = resumed && state.hasCommittedInitialSync;
      state.historySynced = resumedCommitted;
      if (resumedCommitted) {
        state.needsReconnectReminder = true;
      } else {
        state.needsReconnectReminder = false;
        if (!resumed) {
          state.hasCommittedInitialSync = false;
        }
        state.lastSyncedSystemState = null;
        state.lastSyncedSystemHash = null;
        state.lastSyncedSystemComplete = false;
        state.lastSyncedTeamEnabled = null;
      }
      entry.lastUsedAt = Date.now();
      const sessionDiscovered = conn.getSessionDiscoveredOptions(acpSessionId);
      if (sessionDiscovered.length > 0) {
        captureDiscoveredOptions(
          state,
          agentConfig,
          detected.resolvedPath,
          sessionDiscovered,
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
      entry.activeSessions.delete(state.sessionId);
      entry.lastUsedAt = Date.now();
      if (entry.activeSessions.size === 0) {
        await closeSharedProcessEntry(entry);
      } else if (createdAcpSessionId && conn.isAlive && conn.capabilities.closeSession) {
        await conn.closeSession(createdAcpSessionId).catch(() => undefined);
      }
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
    state.isChildSession = isChildLeadSession(dshAgent, dshSession);
    clearIdleTimer(state);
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
    let disposeTurnHandlers: (() => void) | null = null;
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

      const { blocks: promptBlocks, syncSnapshot } = await buildPromptBlocksForTurn(
        options,
        state,
        conn,
        agentConfig,
        dshAgent,
        cwd,
      );
      if (isTurnDead()) {
        throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
      }

      const redact = (text: string) => conn.redact(text);
      const ensureRecordStarted = () => {
        if (durableStarted || !dshSession) return;
        durableStarted = true;
        flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_START, true);
      };

      disposeTurnHandlers = conn.registerSessionHandlers(acpSessionId, {
      onSessionUpdate: (params) => {
        if (isTurnDead()) return;
        const rawUpdate = asObject(params.update) ?? params;
        const kind = typeof rawUpdate.sessionUpdate === 'string' ? rawUpdate.sessionUpdate : '';
        state.updatedAt = Date.now();
        let meaningful = false;
        if (kind === 'config_option_update') {
          const updatedOpts = conn.getSessionDiscoveredOptions(acpSessionId);
          if (updatedOpts.length > 0) {
            captureDiscoveredOptions(
              state,
              agentConfig,
              state.connResolvedPath,
              updatedOpts,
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
          const evalRes = redactPermissionEvaluation(
            evaluateAcpPermissionRequest({
              policyMode,
              cwd,
              leadAgentAutoApproveWorkspace: false,
              params,
            }),
            redact,
          );
          const stepId = `perm-${Date.now()}-${state.steps.length}`;
          if (evalRes.decision === 'allow') {
            pushStep(state, { id: stepId, status: 'ok', kind: '权限放行', detail: evalRes.auditText, startedAt: Date.now() });
            state.summary = sanitizeAcpDisplayText(evalRes.title, 100);
            scheduleNotify(true);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
            if (evalRes.allowOptionId) return { outcome: { outcome: 'selected' as const, optionId: evalRes.allowOptionId } };
            return { outcome: { outcome: 'cancelled' as const } };
          }
          if (evalRes.decision === 'reject') {
            pushStep(state, { id: stepId, status: 'err', kind: '权限拒绝', detail: evalRes.auditText, startedAt: Date.now() });
            state.summary = sanitizeAcpDisplayText(evalRes.title, 100);
            scheduleNotify(true);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
            if (evalRes.rejectOptionId) return { outcome: { outcome: 'selected' as const, optionId: evalRes.rejectOptionId } };
            return { outcome: { outcome: 'cancelled' as const } };
          }
          const requestId = `lead-perm-${randomUUID().slice(0, 8)}`;
          return await new Promise<{ readonly outcome: { readonly outcome: 'selected'; readonly optionId: string } | { readonly outcome: 'cancelled' } }>((resolve) => {
            const latch = new AcpPermissionLatch(
              requestId,
              evalRes,
              (outcome) => {
                if (state.pendingLatch === latch) state.pendingLatch = null;
                if (state.turnEpoch === myEpoch && !isTurnDead()) {
                  state.status = 'running';
                  state.waitingKind = undefined;
                  pushStep(state, {
                    id: stepId,
                    status: outcome.allow ? 'ok' : outcome.actor === 'cancel' ? 'warn' : 'err',
                    kind: '人工审批',
                    detail: outcome.allow ? `已允许：${evalRes.title}` : `已拒绝：${evalRes.title}`,
                    startedAt: Date.now(),
                  });
                  state.summary = outcome.allow ? `已允许：${sanitizeAcpDisplayText(evalRes.title, 80)}` : `已拒绝：${sanitizeAcpDisplayText(evalRes.title, 80)}`;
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
            state.summary = `等待审批：${sanitizeAcpDisplayText(evalRes.title, 80)}`;
            pushStep(state, { id: stepId, status: 'running', kind: '等待确认', detail: evalRes.auditText, startedAt: Date.now() });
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
            if (!turnCancelled) {
              const firstCommit = !state.hasCommittedInitialSync;
              const systemSyncChanged =
                firstCommit ||
                state.lastSyncedSystemState !== syncSnapshot.systemState ||
                state.lastSyncedSystemHash !== syncSnapshot.systemHash ||
                state.lastSyncedSystemComplete !== syncSnapshot.systemComplete ||
                state.lastSyncedTeamEnabled !== syncSnapshot.teamEnabled;
              state.historySynced = true;
              state.hasCommittedInitialSync = true;
              state.needsReconnectReminder = false;
              state.lastSyncedSystemState = syncSnapshot.systemState;
              state.lastSyncedSystemHash = syncSnapshot.systemHash;
              state.lastSyncedSystemComplete = syncSnapshot.systemComplete;
              state.lastSyncedTeamEnabled = syncSnapshot.teamEnabled;
              state.lastSentMessageCount = Array.isArray(options.messages) ? options.messages.length : 0;
              const lastMsg = Array.isArray(options.messages) ? options.messages[options.messages.length - 1] : undefined;
              state.lastSentMessageId = typeof lastMsg?.id === 'string' && lastMsg.id ? lastMsg.id : null;
              if (systemSyncChanged) {
                await appendStateRecord(dshSession, state);
              }
            }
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
          disposeTurnHandlers?.();
          disposeTurnHandlers = null;
          if (state.turnEpoch === myEpoch) {
            state.turnActive = false;
            state.bridge?.setTurnActive(false);
            state.updatedAt = Date.now();
            if (state.processEntry) {
              state.processEntry.lastUsedAt = state.updatedAt;
            }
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
            if (state.conn && !state.conn.isAlive) {
              void closeSessionConnection(state);
            } else {
              armIdleTimer(state);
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
      disposeTurnHandlers?.();
      disposeTurnHandlers = null;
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
        if (state.processEntry) {
          state.processEntry.lastUsedAt = state.updatedAt;
        }
        if (durableStarted && !durableEnded) {
          durableEnded = true;
          const stopped = state.status !== 'error' && (turnCancelled || isTurnDead());
          if (stopped || state.status === 'error') {
            const settledStatus = state.status === 'error' ? 'err' : 'warn';
            state.steps = state.steps.map((s) => (s.status === 'running' ? { ...s, status: settledStatus } : s));
          }
          flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_END, true, stopped ? 'stopped' : undefined);
        }
        if (state.conn && !state.conn.isAlive) {
          void closeSessionConnection(state);
        } else {
          armIdleTimer(state);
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

    const dshSession = asObject(dshAgent)?.session;
    const appendFn = dshSession ? await ensureAppendRecord() : null;
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');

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
    state.handoffEpoch += 1;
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

    appendStateRecordSync(appendFn, dshSession, state);
    if (sessionHasStarted(dshSession)) {
      const lastHandoff = findLastLeadHandoff(dshSession);
      if (!(lastHandoff?.direction === 'enter' && lastHandoff.agentId === agentConfig.id)) {
        const presetMeta = await resolveAgentPresetMetadata(ctx, dshAgent, dshSession);
        if (disposed) return toView(state);
        appendHandoffRecordSync(
          appendFn,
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
    if (!disposed) scheduleNotify(true);
    return toView(state);
  }

  async function restoreNative(input: AcpLeadRestoreRequest): Promise<AcpLeadSessionView> {
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    if (!sessionId) throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', 'Session id is required.');

    return enqueueSessionOp(sessionId, () => restoreNativeUnlocked(sessionId, input));
  }

  async function restoreNativeUnlocked(sessionId: string, input: AcpLeadRestoreRequest): Promise<AcpLeadSessionView> {
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');

    const dshAgent = await resolveLiveOrResumedAgent(sessionId);
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');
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
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');

    const dshSession = asObject(dshAgent)?.session;
    const appendFn = dshSession ? await ensureAppendRecord() : null;
    const lastExitHandoff = dshSession && sessionHasStarted(dshSession) ? findLastLeadHandoff(dshSession) : null;
    const shouldEmitExit = Boolean(
      dshSession
      && sessionHasStarted(dshSession)
      && ((wasActive && Boolean(prevAgentId)) || lastExitHandoff?.direction === 'enter')
      && lastExitHandoff?.direction !== 'exit',
    );
    const exitPresetMeta = shouldEmitExit ? await resolveAgentPresetMetadata(ctx, dshAgent, dshSession) : null;
    if (disposed) return toView(state);

    if (target && typeof modelCtrl?.select === 'function') {
      // Restore only this session's selection without overwriting global agentDefaultModel.
      modelCtrl.select({
        provider: target.provider,
        model: target.model,
        ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      });
    }

    state.active = false;
    state.handoffEpoch += 1;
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

    appendStateRecordSync(appendFn, dshSession, state);
    if (shouldEmitExit) {
      appendHandoffRecordSync(
        appendFn,
        dshSession,
        {
          sessionId,
          direction: 'exit',
          agentId: prevAgentId || lastExitHandoff?.agentId || '',
          agentName: prevAgentName,
          emblem: prevEmblem,
          targetModel: target,
          ...(exitPresetMeta ?? {}),
          at: Date.now(),
        },
        (latest) => latest?.direction === 'exit',
      );
    }
    if (!disposed) scheduleNotify(true);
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
      state.configUpdateActive += 1;
      clearIdleTimer(state);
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
      } finally {
        state.configUpdateActive = Math.max(0, state.configUpdateActive - 1);
        if (state.processEntry) {
          state.processEntry.lastUsedAt = Date.now();
        }
        armIdleTimer(state);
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
    const dshSession = asObject(dshAgent)?.session;
    const appendFn = dshSession ? await ensureAppendRecord() : null;
    if (disposed) {
      throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service is disposed.');
    }
    syncSingleSessionSelection(state, dshAgent, nextEffort);
    if (modelChanged) {
      emitAdaptersUpdated();
    }
    appendStateRecordSync(appendFn, dshSession, state);
    if (!disposed) scheduleNotify(true);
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
    for (const pending of startingProcesses.values()) {
      pending.controller.abort();
    }
    startingProcesses.clear();
    const ops: Promise<unknown>[] = [];
    for (const state of sessions.values()) {
      state.turnEpoch += 1;
      state.turnActive = false;
      ops.push(closeSessionConnection(state));
    }
    for (const entry of [...processPool]) {
      ops.push(closeSharedProcessEntry(entry));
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
