import { createHash } from 'node:crypto';
import { additionBody, sdkSource } from './ptc-plus-sdk.js';
import type { Context } from '@deepseek-ai/cordis';
import { asObject } from './acp-shared.js';
import type { AcpUsageInfo } from './acp-types.js';
import {
  DISCLOSURE_SECTION_NAME,
  MCP_DISCLOSURE_FOOTER_LINE,
  MCP_DISCLOSURE_HEADER_LINE,
  MCP_DISCLOSURE_INTRO_LINE,
  MCP_DISCLOSURE_MAX_PROMPT_BYTES,
  isDisclosureOmittedLine,
  isDisclosureServerLine,
} from './mcp-disclosure.js';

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
const ACP_LEAD_MAX_TRANSCRIPT_REPLAY_CHARS = 48_000;

export interface AcpBridgeToolDigestItem {
  readonly name: string;
  readonly scope: 'ui' | 'host';
  readonly summary: string;
}

export interface AcpBridgeDownstreamDigestItem {
  readonly serverName: string;
  readonly toolCount: number;
  readonly purpose?: string;
}

export interface AcpBridgeCatalogSnapshot {
  readonly bridgeConnected: boolean;
  readonly isSubagent: boolean;
  readonly teamEnabled: boolean;
  readonly uiTools: readonly AcpBridgeToolDigestItem[];
  readonly hostTools: readonly AcpBridgeToolDigestItem[];
  readonly downstreamServers: readonly AcpBridgeDownstreamDigestItem[];
  readonly activeNames: ReadonlySet<string>;
}

// Titles are external metadata. Never infer one from a prompt, inherited title, or cwd.
export async function initialLeadTitle(ctx: Context, session: unknown, child: boolean): Promise<string | undefined> {
  const own = asObject(session);
  if (!own) return undefined;
  if (child) {
    // The establishing descriptor precedes the child's first turn. Read only the
    // creation events after the seed, even for very large forks and reopened sessions.
    const { inheritedEventCount: start, seq, readEvents } = own;
    if (typeof start !== 'number' || typeof seq !== 'number' || typeof readEvents !== 'function') return undefined;
    const events: readonly unknown[] = await readEvents.call(session, start, Math.min(seq, start + 16));
    const descriptor = events.find(event => asObject(event)?.type === 'subagent/descriptor');
    const label = asObject(asObject(descriptor)?.data)?.label;
    return typeof label === 'string' ? label : undefined;
  }

  const titles = ctx.get('sessionTitle' as never) as { get(session: unknown): {
    title: string; source: { kind: string }; eventSeq: number;
  } | undefined } | undefined;
  const snapshot = titles?.get(session);
  // A fallback title is just the leading words of the human's first prompt.
  if (!snapshot || !['user', 'provider'].includes(snapshot.source.kind)) return undefined;
  if (typeof own.isOwnSeq === 'function' && !own.isOwnSeq.call(session, snapshot.eventSeq)) return undefined;
  return snapshot.title;
}

/** The prompt assembler can supply an agent or its session as the scope. */
export function isChildSessionScope(scope: unknown): boolean {
  const owner = asObject(scope);
  return [owner, asObject(owner?.session)].some(session => {
    const header = asObject(session?.header);
    return header?.origin === 'subagent' ||
      [header?.parentSession, header?.parentSessionId, session?.parentSession, session?.parentSessionId]
        .some(parent => typeof parent === 'string' && parent.trim().length > 0);
  });
}

function secretInputInstructions(requestTool: string, runTool?: string): string {
  const request = `For passwords, API keys, tokens, private keys or a request for secret-input, call ${requestTool} to open the local secure form and never ask the user to paste a secret into chat.`;
  return runTool ? `${request} Bind the returned single-use sec_... handle with ${runTool}.` : request;
}

export const SECRET_INPUT_PROMPT = secretInputInstructions('request_secret', 'run_with_secret');

const NATIVE_ONLY_LINES = new Set([
  SECRET_INPUT_PROMPT,
  'Read an existing file before overwriting it with write.',
  'Read an existing file before overwriting it with write and prefer edit for targeted changes.',
  'Read a file before editing it unless you just created or edited it in this session.',
  'Use the glob tool — not shell find — to discover files by path pattern.',
  'Use the grep tool — not shell grep or rg — to search file contents.',
  'Use the grep tool — not shell grep or rg — to search file contents. Use read on a matched file when you need surrounding context.',
]);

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

function stripDisclosureBlocks(rawSystem: string, purposes?: Map<string, string>): string {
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
    if (purposes) {
      for (const line of blockBody.split('\n')) {
        if (!line.startsWith('- ')) continue;
        const separator = line.indexOf('）：');
        if (separator !== -1) purposes.set(line.slice(2, line.indexOf('（')), line.slice(separator + 2));
      }
    }
    const cut = cutSpan(text, headerIdx, footerEnd);
    text = cut.text;
    discSearch = cut.nextIndex;
  }

  return text;
}

export function extractDisclosedMcpPurposes(rawSystem: string): Map<string, string> {
  const purposes = new Map<string, string>();
  stripDisclosureBlocks(rawSystem, purposes);
  return purposes;
}

/**
 * Remove DSH native `tools:ptc-only`, `tools:sdk` (TypeScript and Python), CUA persistent-PTC
 * `run_code` residuals, and progressive `# 按需加载的 MCP 服务器` prompt blocks before
 * forwarding system context to Lead ACP assistants.
 * Uses linear index scanning (zero backtracking regexes) so user instructions remain intact.
 */
export function stripOfficialPtcAndDisclosureFromSystemPrompt(rawSystem: string, purposes?: Map<string, string>): string {
  if (typeof rawSystem !== 'string' || !rawSystem) return '';
  let text = stripDisclosureBlocks(rawSystem, purposes);
  text = text.split('\n').filter((line) => !NATIVE_ONLY_LINES.has(line) &&
    !line.startsWith('Prefer apply_patch over separate edit calls for changes across files or separated regions.')).join('\n');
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

// A PTC Plus addition has one content-addressed block. Never infer ownership from the
// surrounding prose, a prefix alone, or a block also attributed to another contributor.
function plusSdkBlocks(sections: readonly unknown[], content: readonly unknown[]): Set<number> {
  const omit = new Set<number>();
  const owners = new Map<number, number>();
  const candidates: number[] = [];
  for (const raw of sections) {
    const section = asObject(raw);
    if (!section) continue;
    const {name, state, contentIndex, noticeIndex} = section;
    const notices = Array.isArray(noticeIndex) ? noticeIndex : [];
    for (const index of [contentIndex, ...notices]) {
      if (typeof index === 'number') owners.set(index, (owners.get(index) ?? 0) + 1);
    }
    if (typeof name !== 'string' || !sdkSource(name)) continue;
    const index = state === 'retired' ? notices[0] : contentIndex;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) continue;
    const block = asObject(content[index]);
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    if (state === 'retired' && notices.length === 1 && contentIndex === undefined &&
        block.text === `The earlier instructions from ${name} no longer apply.`) candidates.push(index);
    if (state !== 'active' || !additionBody(name,block.text)) continue;
    if (noticeIndex === undefined) candidates.push(index);
    else if (notices.length === 1 && notices[0] === index - 1 && index > 0) {
      const notice = asObject(content[index-1]);
      if (notice?.type === 'text' && notice.text === `The following replaces the earlier instructions from ${name}.` &&
          !/^omnisurge:ptc-plus:sdk:[0-9a-f]{64}$/.test(name)) candidates.push(index-1,index);
    }
  }
  for (const index of candidates) if (owners.get(index) === 1) omit.add(index);
  return omit;
}

// A native section and its default replacement notice are one contribution. Leaving the
// notice behind changes the ACP baseline even though the replacement itself was stripped.
function systemMessageText(message: Record<string, unknown>): string {
  const { content } = message;
  if (typeof content === 'string') return content;
  const source = asObject(message.source);
  if (source?.kind !== 'system-prompt' || source.complete || !Array.isArray(source.sections) || !Array.isArray(content)) {
    return extractTextFromParts(content);
  }
  const omit = plusSdkBlocks(source.sections, content);
  for (const item of source.sections) {
    if (source.reset) break;
    const section = asObject(item);
    if (section?.state !== 'active' || !Array.isArray(section.noticeIndex) || section.noticeIndex.length !== 1) continue;
    const { name, contentIndex } = section;
    if (name !== 'tools:sdk' && name !== DISCLOSURE_SECTION_NAME) continue;
    const [index] = section.noticeIndex;
    if (!Number.isInteger(index) || index < 0 || typeof contentIndex !== 'number' || contentIndex !== index + 1) continue;
    const notice = asObject(content[index]);
    const body = asObject(content[contentIndex]);
    if (notice?.type !== 'text' || notice.text !== `The following replaces the earlier instructions from ${name}.`) continue;
    const header = name === 'tools:sdk' ? PTC_SDK_SECTION_HEADER : MCP_DISCLOSURE_HEADER_LINE;
    if (body?.type !== 'text' || typeof body.text !== 'string' || !body.text.startsWith(header + '\n')) continue;
    if (stripOfficialPtcAndDisclosureFromSystemPrompt(body.text)) continue;
    omit.add(index);
    // Keep L0 in place for purpose extraction in message order.
    if (name === 'tools:sdk') omit.add(contentIndex);
  }
  return extractTextFromParts(omit.size ? content.filter((_, i) => !omit.has(i)) : content);
}

export function collectCleanedSystemText(system: string | undefined, messages: readonly Record<string, unknown>[], purposes: Map<string, string>): string {
  const texts = messages.filter((message) => message.role === 'system').map(systemMessageText);
  if (system) texts.unshift(system);
  return texts.map((text) => stripOfficialPtcAndDisclosureFromSystemPrompt(text, purposes)).filter(Boolean).join('\n\n');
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

export function computeFullSha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf16le')).digest('hex');
}

export function serializeSystemSyncBaseline(hash: string | null): { version: 2; hash: string } | undefined {
  return hash === null ? undefined : { version: 2, hash };
}

export function deserializeSystemSyncBaseline(raw: unknown): string | null {
  const rec = asObject(raw);
  if (!rec || rec.complete === false || rec.partial !== undefined) return null;
  const hash = rec.hash;
  return typeof hash === 'string' && hash.length > 0 ? hash : null;
}

export function renderAcpBridgeCatalogSection(catalog: AcpBridgeCatalogSnapshot): string {
  if (!catalog.bridgeConnected) return '';
  const groups: string[] = [];
  for (const [scope, tools] of [['ui', catalog.uiTools], ['host', catalog.hostTools]] as const) {
    if (tools.length) groups.push([`omnisurge-dsh-${scope}`, ...tools.map(({ name, summary }) => `- ${name}: ${summary}`)].join('\n'));
  }
  if (catalog.downstreamServers.length) {
    groups.push(['omnisurge-dsh-downstream', ...catalog.downstreamServers.map(({ serverName, toolCount, purpose }) =>
      `- ${serverName} (mcp__${serverName}__*, ${toolCount} 个工具)${purpose ? `: ${purpose}` : ''}`)].join('\n'));
  }
  return groups.length ? ['# DSH 桥接工具目录', ...groups].join('\n\n') : '';
}

function bridgeToolGuidanceRules(scope: 'all' | 'ui' | 'host', teamEnabled: boolean, isSubagent: boolean, catalog?: AcpBridgeCatalogSnapshot): string[] {
  const active = (name: string) => !catalog || (catalog.bridgeConnected && catalog.activeNames.has(name));
  const rules: string[] = [];
  if (scope !== 'host') {
    if (active('omnidesign_open')) rules.push('视觉原型、动效或 HTML 预览直调 omnisurge-dsh-ui 的 omnidesign_open。');
    if (active('omnidesign_update')) rules.push('迭代已有画布时使用 omnidesign_update。');
    if (active('present')) rules.push('交付文件或图片时使用 present。');
    if (active('ask_user_question')) rules.push('结构化选择使用 ask_user_question。');
    if (active('todo_write')) rules.push('用 todo_write 管理待办。');
  }
  if (scope !== 'ui') {
    const reads = ['read', 'read_image'].filter(active);
    if (reads.length) rules.push(`读取 ~/.dsh/skills/** 等工作区外文件直调 omnisurge-dsh-host 的 ${reads.join(' / ')}。`);
    // Only a live catalog can advertise an alternate execution surface.
    if (catalog && active('bash')) {
      rules.push('诊断宿主依赖时，助手原生命令和 DSH 宿主（omnisurge-dsh-host 的 bash）分别报告发现、校验和实际操作结果，单端失败不能推断整机不可用。仅在已授权且必要时用等价的只读检查对照，不重放写操作、不跳过签名校验、不绕过权限拒绝。');
    }
    if (catalog && active('cua_run_code')) {
      rules.push('DSH 桌面用 omnisurge-dsh-host 的 cua_run_code 查询 cua.getCapabilities()，原生工具按各自接口查询。按入口分别报告桌面能力、浏览器连接、具体应用授权，未测标未知，未申请标未请求。浏览器断开不代表桌面不可用，系统权限不等于应用授权。仅诊断时不申请应用授权、不截图、不发送输入。遵循现有审批，拒绝后不换入口绕过。');
    }
  }
  if (teamEnabled) {
    const agents = scope === 'ui' ? [] : ['subagent', 'subagent_fork', 'list_agents', 'send_message', 'wait_agent'].filter(active);
    const tasks = scope === 'host' ? [] : catalog
      ? catalog.uiTools.filter((tool) => tool.name.startsWith('team_task_') && active(tool.name)).map((tool) => tool.name)
      : ['team_task_*'];
    const scoped: string[] = [];
    if (agents.length) scoped.push(`omnisurge-dsh-host 的 ${agents.join(' / ')}`);
    if (tasks.length) scoped.push(`omnisurge-dsh-ui 的 ${tasks.join(' / ')}`);
    if (scoped.length) rules.push(`团队模式已启用：通过 ${scoped.join(' 与 ')} 协同 DSH 子代理与共享任务板，避免创建脱离任务板的后台代理。`);
    if (agents.includes('wait_agent')) rules.push('wait_agent 返回 timedOut: false 时，请结束当前回复，让 DSH 在下一步投递待处理消息，不要重复等待，也不要使用自身原生定时/后台轮询工具（如 schedule）挂起等待。');
  }
  if (!isSubagent && active('request_secret')) {
    rules.push(secretInputInstructions(
      'omnisurge-dsh-ui request_secret',
      active('run_with_secret') ? 'omnisurge-dsh-host run_with_secret' : undefined,
    ));
  }
  return rules;
}

export function bridgeToolGuidance(scope: 'all' | 'ui' | 'host', teamEnabled: boolean, isSubagent: boolean, catalog?: AcpBridgeCatalogSnapshot): string {
  return bridgeToolGuidanceRules(scope, teamEnabled, isSubagent, catalog).join(' ');
}

function leadRuntimeInstructions(cwd: string, teamEnabled: boolean, catalog?: AcpBridgeCatalogSnapshot): string {
  const guidanceLines = bridgeToolGuidanceRules('all', teamEnabled, catalog?.isSubagent ?? false, catalog);
  return [
    `- 权威工作目录：唯一工作目录为 DSH 提供的 cwd（${cwd}）；忽略启动包装层自动附加的其他默认目录（如 antigravity-cli/skills）。`,
    '- 常规本地代码读写与命令优先用你自身原生工具。诊断时注明执行端，只报告已测范围。',
    '- 不要使用自身原生定时/后台挂起工具（如 schedule）跨轮等待，以免外部会话未结案而阻塞中断与续轮。',
    catalog ? '' : '- DSH 工具按 omnisurge-dsh-ui、omnisurge-dsh-host 和 omnisurge-dsh-downstream 三组桥接。',
    ...guidanceLines.map((rule) => `- ${rule}`),
    '- 本地文件链接格式：回复中引用本地文件或图片时直接写相对或绝对路径（如 `[file](/abs/path.ts#L10-L20)`），不要使用 `file://` 协议前缀。',
  ].filter(Boolean).join('\n');
}

export function buildInitialSystemPrompt(cleanedSystemText: string, cwd: string, teamEnabled: boolean, catalog?: AcpBridgeCatalogSnapshot): string {
  return '[DSH 会话上下文与指令]\n' + [cleanedSystemText,
    '# 外部编程助手主会话运行约定\n' + leadRuntimeInstructions(cwd, teamEnabled, catalog)].filter(Boolean).join('\n\n');
}

export function buildReconnectReminderText(cwd: string, teamEnabled: boolean, catalog?: AcpBridgeCatalogSnapshot): string {
  return '[DSH 会话重连运行约定]\n' + leadRuntimeInstructions(cwd, teamEnabled, catalog) + '\n[/DSH 会话重连运行约定]\n';
}

export function buildAuthoritativeSnapshotText(promptText: string): string {
  return promptText
    ? `[DSH 会话上下文全量快照]\n以下为当前最新的完整 DSH 系统上下文，请完全以此为准并忽略先前已同步但未出现在本快照中的旧系统上下文与环境笔记：\n${promptText}`
    : '[DSH 会话上下文全量快照]\n当前已清空所有 DSH 系统上下文与环境笔记，请忽略先前已同步的 DSH 系统上下文与环境笔记。';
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
