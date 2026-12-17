/**
 * 环境笔记 2.0（ADR-061 / ADR-065 / ADR-119 / ADR-120）。
 *
 * 纪律：
 * - 单一 Markdown 文件 `<profileDir>/omnisurge/environment-notes.md` 仍是唯一权威事实源。
 * - `interpolate:false`：用户写的 `{{`/`}}` 原样保留，不插值。
 * - 写入先校验（字段白名单、简洁硬闸门、秘值拦截、pin 上限、文件总字节 32 KiB 上限），再经由
 *   `withNotesLock` 串行队列 + 同目录临时文件原子替换落盘；绝不静默截断或覆盖不可读文件。
 * - 提示段按当前会话 `activeProjectKey` 动态裁剪（`global` + 当前 `project:<key>`），
 *   `activeProjectKey === null` 时对所有 `project:*` 条目 fail-closed。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import limits from './limits.json' with { type: 'json' };
import type {
  EnvironmentNoteDeleteResult,
  EnvironmentNoteDraft,
  EnvironmentNoteEntry,
  EnvironmentNoteKind,
  EnvironmentNotePreviewResult,
  EnvironmentNoteReadEntry,
  EnvironmentNoteReadFilter,
  EnvironmentNoteReadResult,
  EnvironmentNoteRememberResult,
  EnvironmentNotesDocument,
  EnvironmentNoteSshLink,
  EnvironmentNoteSshOption,
  EnvironmentNoteStatus,
  EnvironmentNoteWritableKind,
} from './environment-notes-types.js';

export type * from './environment-notes-types.js';

export const ENVIRONMENT_NOTES_SECTION = 'omnisurge:environment-notes';
export const ENVIRONMENT_NOTES_ORDER = 57;
export const ENVIRONMENT_NOTES_MAX_BYTES = limits.maxNotesBytes;
export const ENVIRONMENT_NOTES_FILE = 'omnisurge/environment-notes.md';

export const ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS = limits.maxNoteSummaryChars;
export const ENVIRONMENT_NOTE_MAX_BODY_CHARS = limits.maxNoteBodyChars;
export const ENVIRONMENT_NOTE_MAX_FIELD_CHARS = limits.maxNoteFieldChars;
export const ENVIRONMENT_NOTE_MAX_BODY_LINES = 8;
export const ENVIRONMENT_NOTE_MAX_BLOCK_BYTES = 900;
export const ENVIRONMENT_NOTE_MAX_NAME_CHARS = 64;
export const ENVIRONMENT_NOTES_MAX_PINNED = limits.maxPinnedNotes;
export const ENVIRONMENT_NOTES_MAX_ACTIVE = limits.maxActiveNotes;
export const ENVIRONMENT_NOTES_MAX_PROMPT_INDEX_BYTES = limits.maxPromptIndexBytes;
export const ENVIRONMENT_NOTES_MAX_READ_RESULT_CHARS = limits.maxReadResultChars;

export interface EnvironmentNotes {
  available: boolean;
  code: string | null;
  text: string;
  bytes: number;
  path: string | null;
}

export interface SshConnectionResolveUnavailable {
  readonly unavailable: true;
}

export type SshConnectionResolver = (
  connectionId: string,
) =>
  | EnvironmentNoteSshOption
  | EnvironmentNoteSshLink
  | SshConnectionResolveUnavailable
  | null
  | undefined
  | Promise<EnvironmentNoteSshOption | EnvironmentNoteSshLink | SshConnectionResolveUnavailable | null | undefined>;

function isSshResolveUnavailable(value: unknown): value is SshConnectionResolveUnavailable {
  return value !== null && typeof value === 'object' && (value as { unavailable?: unknown }).unavailable === true;
}

export interface ValidateEnvironmentNoteOptions {
  resolveSshConnection?: SshConnectionResolver;
  existingEntries?: readonly EnvironmentNoteEntry[];
}

export interface UpsertEnvironmentNoteOptions {
  resolveSshConnection?: SshConnectionResolver;
}

export interface ReadEnvironmentNotesOptions {
  resolveSshConnection?: SshConnectionResolver;
  listSshConnections?: () => readonly EnvironmentNoteSshOption[] | Promise<readonly EnvironmentNoteSshOption[]>;
  activeProjectKey?: string | null;
  agent?: unknown;
  cwd?: string;
  workingDirectory?: unknown;
}

export interface EnvironmentNotesSectionOptions {
  activeProjectKey?: string | null;
  agent?: unknown;
  cwd?: string;
  workingDirectory?: unknown;
}

export type EnvironmentNoteValidationResult =
  | { ok: true; entry: EnvironmentNoteEntry; sshLink?: EnvironmentNoteSshLink }
  | { ok: false; code: string; message: string };

const KINDS: readonly EnvironmentNoteKind[] = ['server', 'cli', 'path', 'convention', 'project'];
const WRITABLE_KINDS: readonly EnvironmentNoteWritableKind[] = ['cli', 'path', 'convention', 'project'];
const KIND_SET = new Set<string>(KINDS);
const WRITABLE_KIND_SET = new Set<string>(WRITABLE_KINDS);
const PROJECT_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const PROJECT_SCOPE_RE = /^project:([a-z0-9][a-z0-9._-]{0,63})$/u;
const SSH_CONNECTION_ID_RE = /^[a-z][a-z0-9-]{0,31}$/u;
const HEADING_RE = /^### \[([^\[\]\r\n]+)\]\s+([^\r\n]+)$/u;
const META_LINE_RE = /^- ([a-zA-Z][a-zA-Z0-9_-]*):(.*)$/u;
const RESERVED_META_KEYS = new Set(['scope', 'status', 'pinned', 'summary', 'id']);

const KIND_FIELDS: Record<EnvironmentNoteKind, { required: readonly string[]; allowed: ReadonlySet<string> }> = {
  server: {
    required: ['purpose'],
    allowed: new Set(['purpose', 'connectionId', 'host', 'user', 'port', 'auth', 'verifiedAt']),
  },
  cli: {
    required: ['command', 'use'],
    allowed: new Set(['command', 'use', 'caveat']),
  },
  path: {
    required: ['path', 'purpose'],
    allowed: new Set(['path', 'purpose', 'connectionId']),
  },
  convention: {
    required: ['rule'],
    allowed: new Set(['rule', 'connectionId']),
  },
  project: {
    required: ['projectKey', 'pointer'],
    allowed: new Set(['projectKey', 'pointer', 'connectionId']),
  },
};

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/iu,
  /\bBearer\s+['"]?(?!\$\{?[A-Za-z_][A-Za-z0-9_]*\}?(?:['"\s]|$))[A-Za-z0-9._~+/=-]{4,}/iu,
  /\bsk-[A-Za-z0-9_-]{8,}/u,
  /\bghp_[A-Za-z0-9]{6,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{6,}/u,
  /\bglpat-[A-Za-z0-9_-]{8,}/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/u,
  /\bAKIA[0-9A-Z]{16}/u,
  /\bASIA[0-9A-Z]{16}/u,
  /\bAIza[0-9A-Za-z_-]{35}/u,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)?/u,
  /(?:^|[\s"'`(\[{,;_-])(?:password|passphrase|api[_-]?key|apikey|access[_-]?token|client[_-]?secret|secret|token)\s*[:=]\s*['"`]?(?!\$\{?[A-Za-z_][A-Za-z0-9_]*\}?(?:['"`\s,;.)\]]|$))[^\s'"]+/iu,
];

const ISO_TIMESTAMP_RE = /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/iu;
const GIT_SHA40_RE = /\b[0-9a-f]{40}\b/iu;
const COMMIT_SHORT_RE = /\bcommit\s+[0-9a-f]{7,40}\b/giu;
const TEST_STATS_RE = /\b(?:\d+\s*\/\s*\d+\s*pass(?:ed|ing)?|0\s+fail(?:ed|s|ures?)?|exit\s+(?:code\s+)?0)\b/iu;
const SHA256_ASSIGN_RE = /\bsha256\s*[:=]\s*[0-9a-f]{16,}\b/iu;
const CLI_VERSION_ONLY_RE = /^(?:(?:[a-z0-9._-]+\s+)?v?\d+\.\d+(?:\.\d+)?(?:-[0-9a-z.-]+)?|version\s+v?\d+(?:\.\d+)*)$/iu;
const CLI_BARE_PATH_RE = /^(?:(?:installed\s+at|path\s*[:=]?|which\s+[a-z0-9._-]+\s*(?:->|:)?)\s*)?(?:\/(?:usr|opt|bin|sbin|var|etc|System|Applications|Library|home|Users)\/\S+|~\/\S+|[A-Za-z]:\\\S+)$/iu;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function detectNoiseReason(
  kind: EnvironmentNoteWritableKind,
  name: string,
  summary: string,
  fields: Record<string, string>,
  body: string,
): string | null {
  const parts = [name, summary, body, ...Object.values(fields)];
  const combined = parts.join('\n');
  if (ISO_TIMESTAMP_RE.test(combined)) {
    return 'ENVIRONMENT_NOTE_NOISE_REJECTED: ISO timestamps belong in project docs or logs, not environment notes.';
  }
  if (GIT_SHA40_RE.test(combined) || (combined.match(COMMIT_SHORT_RE) ?? []).length >= 2) {
    return 'ENVIRONMENT_NOTE_NOISE_REJECTED: Git commit SHAs and commit timelines belong in project docs or evidence, not environment notes.';
  }
  if (TEST_STATS_RE.test(combined)) {
    return 'ENVIRONMENT_NOTE_NOISE_REJECTED: test run statistics and exit codes belong in evidence/logs, not environment notes.';
  }
  if (SHA256_ASSIGN_RE.test(combined)) {
    return 'ENVIRONMENT_NOTE_NOISE_REJECTED: checksum digests belong in release evidence, not environment notes.';
  }
  if (kind === 'cli' && (!fields.caveat || fields.caveat.trim().length === 0)) {
    const useVal = (fields.use ?? '').trim();
    const summaryVal = summary.trim();
    const trivialUse = CLI_VERSION_ONLY_RE.test(useVal) || CLI_BARE_PATH_RE.test(useVal);
    const trivialSummaryWithGenericUse =
      body.trim().length === 0 &&
      (CLI_VERSION_ONLY_RE.test(summaryVal) || CLI_BARE_PATH_RE.test(summaryVal)) &&
      (/^(?:installed|available|present|path|version)$/iu.test(useVal) || trivialUse);
    if (trivialUse || trivialSummaryWithGenericUse) {
      return 'ENVIRONMENT_NOTE_NOISE_REJECTED: discoverable bare CLI versions or system paths without a caveat belong to `which`/`--version`, not environment notes.';
    }
  }
  return null;
}

function isSingleLine(text: string): boolean {
  return !text.includes('\n') && !text.includes('\r');
}

function escapeBodyHeadings(body: string): string {
  if (body.length === 0) return '';
  return body
    .split('\n')
    .map((line) => line.replace(/^([ \t]*)(\\*)(###\s*\[.*)$/u, '$1\\$2$3'))
    .join('\n');
}

function unescapeBodyHeadings(body: string): string {
  if (body.length === 0) return '';
  return body
    .split('\n')
    .map((line) => line.replace(/^([ \t]*)\\(\\*###\s*\[.*)$/u, '$1$2'))
    .join('\n');
}

function normalizeScopeValue(scope: string | undefined): string | null {
  if (scope === undefined) return null;
  const trimmed = scope.trim();
  if (trimmed === 'global' || PROJECT_SCOPE_RE.test(trimmed)) return trimmed;
  return null;
}

export function slugifyEnvironmentNoteName(name: string): string {
  const normalized = name.trim();
  const base = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40);
  if (base.length > 0 && base === normalized && !/-[0-9a-f]{8}$/u.test(base)) {
    return base;
  }
  const hash = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 8);
  return base.length > 0 ? `${base}-${hash}` : `note-${hash}`;
}

export function buildEnvironmentNoteId(scope: string, kind: EnvironmentNoteKind, name: string): string {
  return `${scope}/${kind}/${slugifyEnvironmentNoteName(name)}`;
}

function deriveLegacySummary(name: string, lines: readonly string[]): string {
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const summaryMatch = /^(?:-\s*)?summary:\s*(.+)$/iu.exec(trimmed);
    const candidate = (summaryMatch ? summaryMatch[1] : trimmed).replace(/\s+/gu, ' ').trim();
    if (candidate.length === 0) continue;
    if (candidate.length <= ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS) return candidate;
    return candidate.slice(0, ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS - 3).trimEnd() + '...';
  }
  return name.slice(0, ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS);
}

function serializeV2Entry(entry: EnvironmentNoteEntry): string {
  const safeName = entry.name.replace(/[\r\n\[\]]+/gu, ' ').trim();
  const safeSummary = entry.summary.replace(/[\r\n]+/gu, ' ').trim();
  const lines: string[] = [
    `### [${entry.kind}] ${safeName}`,
    `- scope: ${entry.scope}`,
    `- status: ${entry.status}`,
  ];
  if (entry.pinned) {
    lines.push('- pinned: true');
  }
  lines.push(`- summary: ${safeSummary}`);
  for (const [key, value] of Object.entries(entry.fields)) {
    if (typeof value !== 'string') continue;
    const cleaned = value.replace(/[\r\n]+/gu, ' ').trim();
    if (cleaned.length === 0) continue;
    lines.push(`- ${key}: ${cleaned}`);
  }
  const normalizedBody = escapeBodyHeadings((entry.body ?? '').replace(/\r\n?/gu, '\n').trim());
  if (normalizedBody.length > 0) {
    lines.push('');
    lines.push(normalizedBody);
  }
  return lines.join('\n');
}

function allocateUniqueId(baseId: string, seenIds: Map<string, number>): string {
  const count = seenIds.get(baseId) ?? 0;
  seenIds.set(baseId, count + 1);
  return count === 0 ? baseId : `${baseId}~${count + 1}`;
}

function parseEntryBlock(
  rawKind: string,
  rawName: string,
  blockLines: readonly string[],
  rawBlock: string,
  seenIds: Map<string, number>,
): EnvironmentNoteEntry {
  const name = rawName.trim();
  const kindKnown = KIND_SET.has(rawKind);
  const kind: EnvironmentNoteKind = kindKnown ? (rawKind as EnvironmentNoteKind) : 'convention';

  const metaPairs: Array<[string, string]> = [];
  let bodyStartIndex = 0;
  for (let index = 0; index < blockLines.length; index += 1) {
    const line = blockLines[index]!;
    const match = META_LINE_RE.exec(line);
    if (!match) {
      bodyStartIndex = index;
      break;
    }
    metaPairs.push([match[1]!, match[2]!.trim()]);
    bodyStartIndex = index + 1;
  }

  const metaMap = new Map<string, string>();
  for (const [key, value] of metaPairs) {
    metaMap.set(key, value);
  }

  const rawScope = metaMap.get('scope');
  const rawStatus = metaMap.get('status');
  const rawSummary = metaMap.get('summary');
  const isV2 =
    kindKnown &&
    metaPairs.length >= 3 &&
    rawScope !== undefined &&
    normalizeScopeValue(rawScope) !== null &&
    (rawStatus === 'active' || rawStatus === 'historical') &&
    rawSummary !== undefined;

  if (isV2) {
    const scope = rawScope!;
    const status = rawStatus as EnvironmentNoteStatus;
    const pinned = metaMap.get('pinned') === 'true';
    const fields: Record<string, string> = {};
    for (const [key, value] of metaPairs) {
      if (RESERVED_META_KEYS.has(key)) continue;
      if (value.length > 0) fields[key] = value;
    }
    let sliceStart = bodyStartIndex;
    if (sliceStart < blockLines.length && blockLines[sliceStart] === '') {
      sliceStart += 1;
    }
    const rawBody = blockLines.slice(sliceStart).join('\n').replace(/\n+$/u, '');
    const body = unescapeBodyHeadings(rawBody);
    const id = allocateUniqueId(buildEnvironmentNoteId(scope, kind, name), seenIds);
    return {
      id,
      kind,
      name,
      scope,
      status,
      pinned,
      summary: rawSummary!,
      fields,
      body,
      format: 'v2',
    };
  }

  const body = blockLines.join('\n').replace(/^\n+|\n+$/gu, '');
  const scope = 'global';
  const id = allocateUniqueId(buildEnvironmentNoteId(scope, kind, name), seenIds);
  return {
    id,
    kind,
    name,
    scope,
    status: 'active',
    pinned: false,
    summary: deriveLegacySummary(name, blockLines),
    fields: {},
    body,
    format: 'legacy',
    rawBlock: rawBlock.replace(/\n+$/u, ''),
  };
}

/** 无损解析环境笔记 Markdown；保留 `### [` 之前自由文本 `preamble` 与旧格式块。 */
export function parseEnvironmentNotes(text: string): EnvironmentNotesDocument {
  if (typeof text !== 'string' || text.length === 0) {
    return { preamble: '', entries: [], legacyCount: 0 };
  }
  const normalized = text.replace(/\r\n?/gu, '\n');
  const lines = normalized.split('\n');
  const headingIndices: Array<{ index: number; kind: string; name: string }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const match = HEADING_RE.exec(lines[index]!);
    if (match) {
      headingIndices.push({ index, kind: match[1]!, name: match[2]! });
    }
  }

  if (headingIndices.length === 0) {
    return { preamble: normalized.replace(/\n+$/u, ''), entries: [], legacyCount: 0 };
  }

  const preamble = lines.slice(0, headingIndices[0]!.index).join('\n').replace(/\n+$/u, '');
  const entries: EnvironmentNoteEntry[] = [];
  const seenIds = new Map<string, number>();

  for (let i = 0; i < headingIndices.length; i += 1) {
    const current = headingIndices[i]!;
    const endIndex = i + 1 < headingIndices.length ? headingIndices[i + 1]!.index : lines.length;
    const blockLines = lines.slice(current.index + 1, endIndex);
    const rawBlock = lines.slice(current.index, endIndex).join('\n');
    entries.push(parseEntryBlock(current.kind, current.name, blockLines, rawBlock, seenIds));
  }

  const legacyCount = entries.filter((entry) => entry.format === 'legacy').length;
  return { preamble, entries, legacyCount };
}

/** 无损序列化环境笔记文档：legacy 条目保留 `rawBlock`，v2 条目输出规范元数据并转义正文中的伪标题。 */
export function serializeEnvironmentNotes(doc: EnvironmentNotesDocument): string {
  const parts: string[] = [];
  const preamble = (doc.preamble ?? '').replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
  if (preamble.length > 0) {
    parts.push(preamble);
  }
  for (const entry of doc.entries) {
    if (entry.format === 'legacy' && typeof entry.rawBlock === 'string') {
      const preserved = entry.rawBlock.replace(/\r\n?/gu, '\n').replace(/\n+$/u, '');
      if (preserved.length > 0) parts.push(preserved);
      continue;
    }
    parts.push(serializeV2Entry(entry));
  }
  if (parts.length === 0) return '';
  return parts.join('\n\n') + '\n';
}

export function notesPathOf(profileDir: string | null): string | null {
  return profileDir === null || profileDir.length === 0 ? null : join(profileDir, ENVIRONMENT_NOTES_FILE);
}

/** 读：文件不存在是"空笔记"（可用、无内容），读失败才是不可用——两种不能混。 */
export async function readNotes(path: string | null): Promise<EnvironmentNotes> {
  if (path === null) {
    return { available: false, code: 'ENVIRONMENT_NOTES_PROFILE_UNKNOWN', text: '', bytes: 0, path: null };
  }
  try {
    const text = await readFile(path, 'utf8');
    return { available: true, code: null, text, bytes: Buffer.byteLength(text, 'utf8'), path };
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      return { available: true, code: null, text: '', bytes: 0, path };
    }
    return { available: false, code: 'ENVIRONMENT_NOTES_UNREADABLE', text: '', bytes: 0, path };
  }
}

/** 同一路径的所有写入与读-改-写共用一条进程内队列。 */
const notesQueues = new Map<string, Promise<void>>();
export function withNotesLock<T>(path: string | null, task: () => Promise<T>): Promise<T> {
  if (path === null) return task();
  const prior = notesQueues.get(path) ?? Promise.resolve();
  const run = prior.then(task, task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  notesQueues.set(path, tail);
  void tail.then(() => {
    if (notesQueues.get(path) === tail) notesQueues.delete(path);
  });
  return run;
}

/** 落盘本身不再排队：调用方必须已持有 withNotesLock。临时名唯一；失败时清掉临时文件并保持原文件字节不变。 */
async function writeNotesFile(path: string, text: string): Promise<EnvironmentNotes> {
  if (typeof text !== 'string') {
    return { available: false, code: 'ENVIRONMENT_NOTES_INVALID', text: '', bytes: 0, path };
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > ENVIRONMENT_NOTES_MAX_BYTES) {
    return { available: false, code: 'ENVIRONMENT_NOTES_TOO_LARGE', text: '', bytes, path };
  }
  const temporary = path + '.tmp-' + randomUUID();
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temporary, text, 'utf8');
    await rename(temporary, path);
  } catch {
    await unlink(temporary).catch(() => undefined);
    return { available: false, code: 'ENVIRONMENT_NOTES_WRITE_FAILED', text: '', bytes, path };
  }
  return { available: true, code: null, text, bytes, path };
}

/** 写：先校验再落盘；原子替换（临时文件 + rename），失败保持原文件字节不变。 */
export async function writeNotes(path: string | null, text: string): Promise<EnvironmentNotes> {
  if (path === null) {
    return { available: false, code: 'ENVIRONMENT_NOTES_PROFILE_UNKNOWN', text: '', bytes: 0, path: null };
  }
  return withNotesLock(path, () => writeNotesFile(path, text));
}

function toSshLink(
  connectionId: string,
  resolved: EnvironmentNoteSshOption | EnvironmentNoteSshLink | null | undefined,
): EnvironmentNoteSshLink {
  if (resolved === null || resolved === undefined) {
    return {
      connectionId,
      known: false,
      label: null,
      host: null,
      port: null,
      user: null,
      agentAccess: null,
    };
  }
  if ('known' in resolved) {
    return {
      connectionId,
      known: resolved.known,
      label: resolved.label ?? null,
      host: resolved.host ?? null,
      port: typeof resolved.port === 'number' ? resolved.port : null,
      user: resolved.user ?? null,
      agentAccess: resolved.agentAccess ?? null,
    };
  }
  return {
    connectionId,
    known: true,
    label: resolved.label,
    host: resolved.host,
    port: resolved.port,
    user: resolved.user,
    agentAccess: resolved.agentAccess,
  };
}

/** Attach resolved non-secret SSH metadata (`sshLink`) to entries carrying `fields.connectionId` (ADR-135). */
export function attachEnvironmentNoteSshLinks(
  entries: readonly EnvironmentNoteEntry[],
  sshConnections: readonly EnvironmentNoteSshOption[],
): EnvironmentNoteReadEntry[] {
  const sshMap = new Map(sshConnections.map((conn) => [conn.id, conn]));
  return entries.map((entry) => {
    const connId = entry.fields.connectionId;
    if (typeof connId === 'string' && connId.length > 0) {
      return { ...entry, sshLink: toSshLink(connId, sshMap.get(connId)) };
    }
    return { ...entry };
  });
}

function resolveWriteTarget(
  existingEntries: readonly EnvironmentNoteEntry[],
  nextId: string,
  rawPreviousId?: string,
): { ok: true; existingEntry?: EnvironmentNoteEntry; isUpdate: boolean; replaceIdx: number; excludingId: string } | { ok: false; code: string; message: string } {
  const trimmedPrev = typeof rawPreviousId === 'string' ? rawPreviousId.trim() : '';
  const prevIdx = trimmedPrev.length > 0 ? existingEntries.findIndex((item) => item.id === trimmedPrev) : -1;
  const sameIdx = existingEntries.findIndex((item) => item.id === nextId);
  if (trimmedPrev.length > 0 && prevIdx < 0) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_CONFLICT',
      message: `ENVIRONMENT_NOTE_CONFLICT: previousId "${trimmedPrev}" no longer exists; refresh environment notes before editing or omit previousId to create a new entry.`,
    };
  }
  if (prevIdx >= 0 && sameIdx >= 0 && sameIdx !== prevIdx) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_CONFLICT',
      message: `ENVIRONMENT_NOTE_CONFLICT: an entry with id "${nextId}" already exists; edit or delete the existing entry first.`,
    };
  }
  const replaceIdx = prevIdx >= 0 ? prevIdx : sameIdx;
  const existingEntry = replaceIdx >= 0 ? existingEntries[replaceIdx] : undefined;
  return {
    ok: true,
    ...(existingEntry ? { existingEntry } : {}),
    isUpdate: replaceIdx >= 0,
    replaceIdx,
    excludingId: existingEntry?.id ?? nextId,
  };
}

/** 硬校验闸门：去 server 化、字段白名单、秘值拦截、反噪声、简洁约束、活跃/pin 上限与冲突校验，绝不截断。 */
export async function validateEnvironmentNoteDraft(
  draft: EnvironmentNoteDraft,
  options?: ValidateEnvironmentNoteOptions,
): Promise<EnvironmentNoteValidationResult> {
  if (asRecord(draft) === null) {
    return { ok: false, code: 'ENVIRONMENT_NOTE_INVALID', message: 'Environment note draft must be an object.' };
  }
  if (draft.previousId !== undefined && (typeof draft.previousId !== 'string' || draft.previousId.trim().length === 0)) {
    return { ok: false, code: 'ENVIRONMENT_NOTE_INVALID', message: 'previousId must be a non-empty string when supplied.' };
  }
  if (typeof draft.kind !== 'string' || !KIND_SET.has(draft.kind)) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_INVALID',
      message: `kind must be one of ${WRITABLE_KINDS.join(', ')}.`,
    };
  }
  if (draft.kind === 'server') {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_SERVER_RETIRED',
      message:
        'ENVIRONMENT_NOTE_SERVER_RETIRED: kind "server" is retired. Configure SSH servers in Capabilities & Connections -> SSH (能力与连接 → SSH), or use kind "path" or "convention" for machine-specific paths and rules.',
    };
  }
  const kind = draft.kind as EnvironmentNoteWritableKind;

  if (typeof draft.name !== 'string') {
    return { ok: false, code: 'ENVIRONMENT_NOTE_INVALID', message: 'name must be a non-empty string.' };
  }
  const name = draft.name.trim();
  if (name.length === 0 || name.length > ENVIRONMENT_NOTE_MAX_NAME_CHARS || !isSingleLine(name) || /[\[\]]/u.test(name)) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_INVALID',
      message: `name must be a single line (1..${ENVIRONMENT_NOTE_MAX_NAME_CHARS} chars) without "[" or "]".`,
    };
  }

  const status: EnvironmentNoteStatus = draft.status === undefined ? 'active' : draft.status;
  if (status !== 'active' && status !== 'historical') {
    return { ok: false, code: 'ENVIRONMENT_NOTE_INVALID', message: 'status must be "active" or "historical".' };
  }

  const pinned = draft.pinned === undefined ? false : draft.pinned;
  if (typeof pinned !== 'boolean') {
    return { ok: false, code: 'ENVIRONMENT_NOTE_INVALID', message: 'pinned must be a boolean.' };
  }

  if (typeof draft.summary !== 'string') {
    return { ok: false, code: 'ENVIRONMENT_NOTE_INVALID', message: 'summary must be a non-empty string.' };
  }
  if (draft.body !== undefined && typeof draft.body !== 'string') {
    return { ok: false, code: 'ENVIRONMENT_NOTE_INVALID', message: 'body must be a string when supplied.' };
  }
  const rawFields = asRecord(draft.fields);
  if (rawFields === null) {
    return { ok: false, code: 'ENVIRONMENT_NOTE_INVALID_FIELDS', message: 'fields must be an object.' };
  }

  // Secret check runs before length/verbose/noise checks so pasted keys or tokens always fail as secret-rejected.
  const secretCandidates: string[] = [name, draft.summary, draft.body ?? ''];
  for (const [key, value] of Object.entries(rawFields)) {
    secretCandidates.push(key);
    if (typeof value === 'string') secretCandidates.push(value);
  }
  if (secretCandidates.some((candidate) => containsSecret(candidate))) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_SECRET_REJECTED',
      message:
        'Secrets (private keys, API keys, tokens, or inline passwords/passphrases) are forbidden in environment notes; store them in credentials and reference $ENV_VAR instead.',
    };
  }

  const rule = KIND_FIELDS[kind];
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawFields)) {
    if (!rule.allowed.has(key)) {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_INVALID_FIELDS',
        message: `Unknown field "${key}" for kind "${kind}". Allowed fields: ${[...rule.allowed].join(', ')}.`,
      };
    }
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_INVALID_FIELDS',
        message: `Field "${key}" must be a string.`,
      };
    }
    const trimmed = value.trim();
    if (!isSingleLine(trimmed)) {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_TOO_VERBOSE',
        message: `ENVIRONMENT_NOTE_TOO_VERBOSE: field "${key}" must be a single line <= ${ENVIRONMENT_NOTE_MAX_FIELD_CHARS} chars; shorten it or write long details into project docs/evidence.`,
      };
    }
    if (trimmed.length > ENVIRONMENT_NOTE_MAX_FIELD_CHARS) {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_TOO_VERBOSE',
        message: `ENVIRONMENT_NOTE_TOO_VERBOSE: field "${key}" exceeds ${ENVIRONMENT_NOTE_MAX_FIELD_CHARS} chars (${trimmed.length}); shorten it or write long details into project docs/evidence.`,
      };
    }
    if (trimmed.length > 0) {
      fields[key] = trimmed;
    }
  }

  for (const req of rule.required) {
    if (!fields[req]) {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_INVALID_FIELDS',
        message: `Missing required field "${req}" for kind "${kind}".`,
      };
    }
  }

  if (kind === 'project') {
    if (!PROJECT_KEY_RE.test(fields.projectKey!)) {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_INVALID_FIELDS',
        message: 'projectKey must match /^[a-z0-9][a-z0-9._-]{0,63}$/.',
      };
    }
  }

  if (typeof fields.connectionId === 'string' && fields.connectionId.length > 0) {
    if (!SSH_CONNECTION_ID_RE.test(fields.connectionId)) {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_INVALID_FIELDS',
        message: 'connectionId must match /^[a-z][a-z0-9-]{0,31}$/.',
      };
    }
  }

  let scope: string;
  if (draft.scope === undefined) {
    scope = kind === 'project' ? `project:${fields.projectKey!}` : 'global';
  } else if (typeof draft.scope !== 'string') {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_INVALID',
      message: 'scope must be "global" or "project:<key>".',
    };
  } else {
    const normalizedScope = normalizeScopeValue(draft.scope);
    if (normalizedScope === null) {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_INVALID',
        message: 'scope must be "global" or match /^project:[a-z0-9][a-z0-9._-]{0,63}$/.',
      };
    }
    scope = normalizedScope;
  }

  const summary = draft.summary.trim();
  if (summary.length === 0) {
    return { ok: false, code: 'ENVIRONMENT_NOTE_INVALID', message: 'summary must be a non-empty single line.' };
  }
  if (!isSingleLine(summary) || summary.length > ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_TOO_VERBOSE',
      message: `ENVIRONMENT_NOTE_TOO_VERBOSE: summary must be a single line <= ${ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS} chars; shorten it or write details into project docs/evidence.`,
    };
  }

  const body = (draft.body ?? '').replace(/\r\n?/gu, '\n').trim();
  if (body.length > ENVIRONMENT_NOTE_MAX_BODY_CHARS) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_TOO_VERBOSE',
      message: `ENVIRONMENT_NOTE_TOO_VERBOSE: body exceeds ${ENVIRONMENT_NOTE_MAX_BODY_CHARS} chars (${body.length}); shorten it or move detailed procedures/history into project docs/evidence.`,
    };
  }
  if (body.length > 0 && body.split('\n').length > ENVIRONMENT_NOTE_MAX_BODY_LINES) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_TOO_VERBOSE',
      message: `ENVIRONMENT_NOTE_TOO_VERBOSE: body exceeds ${ENVIRONMENT_NOTE_MAX_BODY_LINES} lines; shorten it or move details into project docs/evidence.`,
    };
  }

  const noiseReason = detectNoiseReason(kind, name, summary, fields, body);
  if (noiseReason !== null) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_NOISE_REJECTED',
      message: noiseReason,
    };
  }

  const id = buildEnvironmentNoteId(scope, kind, name);
  const entry: EnvironmentNoteEntry = {
    id,
    kind,
    name,
    scope,
    status,
    pinned,
    summary,
    fields,
    body,
    format: 'v2',
  };

  const blockBytes = Buffer.byteLength(serializeV2Entry(entry), 'utf8');
  if (blockBytes > ENVIRONMENT_NOTE_MAX_BLOCK_BYTES) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_TOO_VERBOSE',
      message: `ENVIRONMENT_NOTE_TOO_VERBOSE: formatted entry exceeds ${ENVIRONMENT_NOTE_MAX_BLOCK_BYTES} UTF-8 bytes (${blockBytes}); shorten it or move details into project docs/evidence.`,
    };
  }

  let existingEntry: EnvironmentNoteEntry | undefined;
  let excludingId: string | undefined;
  if (options?.existingEntries) {
    const target = resolveWriteTarget(options.existingEntries, id, draft.previousId);
    if (!target.ok) {
      return target;
    }
    existingEntry = target.existingEntry;
    excludingId = target.excludingId;
  }

  if (
    typeof fields.connectionId === 'string' &&
    fields.connectionId.length > 0 &&
    typeof options?.resolveSshConnection === 'function'
  ) {
    const resolved = await options.resolveSshConnection(fields.connectionId);
    if (isSshResolveUnavailable(resolved)) {
      if (existingEntry?.fields.connectionId !== fields.connectionId) {
        return {
          ok: false,
          code: 'ENVIRONMENT_NOTE_SSH_SERVICE_UNAVAILABLE',
          message: 'SSH connections registry is unavailable; cannot verify connectionId.',
        };
      }
    } else if (resolved === null || resolved === undefined) {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_SSH_CONNECTION_UNKNOWN',
        message: `SSH connection "${fields.connectionId}" does not exist.`,
      };
    }
  }

  if (options?.existingEntries && excludingId !== undefined) {
    if (status === 'active') {
      const otherActiveCount = options.existingEntries.filter(
        (item) => item.status === 'active' && item.id !== excludingId,
      ).length;
      if (otherActiveCount >= ENVIRONMENT_NOTES_MAX_ACTIVE) {
        return {
          ok: false,
          code: 'ENVIRONMENT_NOTE_ACTIVE_LIMIT',
          message: `ENVIRONMENT_NOTE_ACTIVE_LIMIT: at most ${ENVIRONMENT_NOTES_MAX_ACTIVE} active notes are allowed; archive, delete, or update an existing note first.`,
        };
      }
    }

    if (pinned) {
      const otherPinnedCount = options.existingEntries.filter(
        (item) => item.pinned && item.id !== excludingId,
      ).length;
      if (otherPinnedCount >= ENVIRONMENT_NOTES_MAX_PINNED) {
        return {
          ok: false,
          code: 'ENVIRONMENT_NOTE_PIN_LIMIT',
          message: `At most ${ENVIRONMENT_NOTES_MAX_PINNED} pinned notes are allowed; unpin an existing note first.`,
        };
      }
    }
  }

  return { ok: true, entry };
}

type PreparedNoteWrite =
  | {
      ok: true;
      entry: EnvironmentNoteEntry;
      existingEntry?: EnvironmentNoteEntry;
      isUpdate: boolean;
      nextText: string;
      bytes: number;
    }
  | {
      ok: false;
      code: string;
      message: string;
      bytes: number;
    };

async function prepareEnvironmentNoteWrite(
  currentText: string,
  currentBytes: number,
  draft: EnvironmentNoteDraft,
  options?: ValidateEnvironmentNoteOptions,
): Promise<PreparedNoteWrite> {
  const doc = parseEnvironmentNotes(currentText);
  const validation = await validateEnvironmentNoteDraft(draft, {
    ...options,
    existingEntries: doc.entries,
  });
  if (!validation.ok) {
    return {
      ok: false,
      code: validation.code,
      message: validation.message,
      bytes: currentBytes,
    };
  }

  const nextEntry = validation.entry;
  const target = resolveWriteTarget(doc.entries, nextEntry.id, draft.previousId);
  if (!target.ok) {
    return {
      ok: false,
      code: target.code,
      message: target.message,
      bytes: currentBytes,
    };
  }

  const nextEntries = [...doc.entries];
  if (target.replaceIdx >= 0) {
    nextEntries[target.replaceIdx] = nextEntry;
  } else {
    nextEntries.push(nextEntry);
  }

  const nextText = serializeEnvironmentNotes({
    preamble: doc.preamble,
    entries: nextEntries,
    legacyCount: nextEntries.filter((item) => item.format === 'legacy').length,
  });
  const nextBytes = Buffer.byteLength(nextText, 'utf8');
  if (nextBytes > ENVIRONMENT_NOTES_MAX_BYTES) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTES_TOO_LARGE',
      message: `Environment notes file exceeds ${ENVIRONMENT_NOTES_MAX_BYTES} bytes.`,
      bytes: nextBytes,
    };
  }

  return {
    ok: true,
    entry: nextEntry,
    ...(target.existingEntry ? { existingEntry: target.existingEntry } : {}),
    isUpdate: target.isUpdate,
    nextText,
    bytes: nextBytes,
  };
}

/** 纯预检：在 `withNotesLock` 下执行全量硬校验、活跃/pin 上限、previousId 冲突与 32KiB 预算检查，不写盘，供 `tools/pre-execute` 在弹审批前拦截。 */
export async function previewEnvironmentNoteWrite(
  path: string | null,
  draft: EnvironmentNoteDraft,
  options?: ValidateEnvironmentNoteOptions,
): Promise<EnvironmentNotePreviewResult> {
  if (path === null) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTES_PROFILE_UNKNOWN',
      message: 'Profile directory is unknown.',
    };
  }
  return withNotesLock(path, async () => {
    const current = await readNotes(path);
    if (!current.available) {
      return {
        ok: false,
        code: current.code ?? 'ENVIRONMENT_NOTES_UNREADABLE',
        message: 'Environment notes file is unreadable.',
      };
    }
    const prepared = await prepareEnvironmentNoteWrite(current.text, current.bytes, draft, options);
    if (!prepared.ok) {
      return {
        ok: false,
        code: prepared.code,
        message: prepared.message,
      };
    }
    return {
      ok: true,
      code: null,
      entry: prepared.entry,
      ...(prepared.existingEntry ? { existingEntry: prepared.existingEntry } : {}),
      isUpdate: prepared.isUpdate,
    };
  });
}

/** 结构化写入/更新一条环境笔记：在 `withNotesLock` 下读-改-写并支持 `previousId` 原位更新或重命名。 */
export async function upsertEnvironmentNote(
  path: string | null,
  draft: EnvironmentNoteDraft,
  options?: UpsertEnvironmentNoteOptions,
): Promise<EnvironmentNoteRememberResult> {
  if (path === null) {
    return { saved: false, code: 'ENVIRONMENT_NOTES_PROFILE_UNKNOWN', bytes: 0, message: 'Profile directory is unknown.' };
  }
  return withNotesLock(path, async () => {
    const current = await readNotes(path);
    if (!current.available) {
      return {
        saved: false,
        code: current.code,
        bytes: current.bytes,
        message: 'Environment notes file is unreadable.',
      };
    }
    const prepared = await prepareEnvironmentNoteWrite(current.text, current.bytes, draft, {
      resolveSshConnection: options?.resolveSshConnection,
    });
    if (!prepared.ok) {
      return {
        saved: false,
        code: prepared.code,
        bytes: prepared.bytes,
        message: prepared.message,
      };
    }

    const written = await writeNotesFile(path, prepared.nextText);
    if (!written.available) {
      return {
        saved: false,
        code: written.code,
        bytes: written.bytes,
        message:
          written.code === 'ENVIRONMENT_NOTES_TOO_LARGE'
            ? `Environment notes file exceeds ${ENVIRONMENT_NOTES_MAX_BYTES} bytes.`
            : 'Failed to write environment notes file.',
      };
    }
    return {
      saved: true,
      code: null,
      bytes: written.bytes,
      id: prepared.entry.id,
    };
  });
}

function computeEnvironmentNoteFingerprint(
  entry: EnvironmentNoteEntry,
  allEntries: readonly EnvironmentNoteEntry[],
): string {
  const baseId = entry.id.replace(/~\d+$/u, '');
  const sameBaseCount = allEntries.filter(
    (item) => item.id === baseId || item.id.startsWith(`${baseId}~`),
  ).length;
  const sortedFields = Object.keys(entry.fields)
    .sort()
    .map((key) => [key, entry.fields[key] ?? '']);
  const canonical = JSON.stringify({
    format: entry.format,
    kind: entry.kind,
    scope: entry.scope,
    status: entry.status,
    pinned: entry.pinned,
    name: entry.name,
    summary: entry.summary,
    fields: sortedFields,
    body: entry.body,
    rawBlock: entry.rawBlock ?? null,
    sameBaseCount,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** 仅读预检删除目标是否存在（加锁读盘，不修改），供 Agent 删除工具审批前拒绝不存在的 ID 并冻结内容指纹。 */
export async function previewEnvironmentNoteDelete(
  path: string | null,
  id: string,
): Promise<EnvironmentNotePreviewResult> {
  if (path === null) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTES_PROFILE_UNKNOWN',
      message: 'Profile directory is unknown.',
    };
  }
  const targetId = typeof id === 'string' ? id.trim() : '';
  if (targetId.length === 0) {
    return {
      ok: false,
      code: 'ENVIRONMENT_NOTE_INVALID',
      message: 'id must be a non-empty string.',
    };
  }
  return withNotesLock(path, async () => {
    const current = await readNotes(path);
    if (!current.available) {
      return {
        ok: false,
        code: current.code ?? 'ENVIRONMENT_NOTES_UNREADABLE',
        message: 'Environment notes file is unreadable.',
      };
    }
    const doc = parseEnvironmentNotes(current.text);
    const entry = doc.entries.find((item) => item.id === targetId);
    if (!entry) {
      return {
        ok: false,
        code: 'ENVIRONMENT_NOTE_NOT_FOUND',
        message: `Environment note "${targetId}" was not found.`,
      };
    }
    return {
      ok: true,
      code: null,
      entry,
      fingerprint: computeEnvironmentNoteFingerprint(entry, doc.entries),
    };
  });
}

/** 按 id 删除一条结构化或 legacy 环境笔记（同一 `withNotesLock` 队列；可选校验审批前内容指纹防 TOCTOU）。 */
export async function deleteEnvironmentNote(
  path: string | null,
  id: string,
  expectedFingerprint?: string,
): Promise<EnvironmentNoteDeleteResult> {
  if (path === null) {
    return {
      deleted: false,
      code: 'ENVIRONMENT_NOTES_PROFILE_UNKNOWN',
      bytes: 0,
      text: '',
      entries: [],
      preamble: '',
      legacyCount: 0,
      message: 'Profile directory is unknown.',
    };
  }
  const targetId = typeof id === 'string' ? id.trim() : '';
  if (targetId.length === 0) {
    return {
      deleted: false,
      code: 'ENVIRONMENT_NOTE_INVALID',
      bytes: 0,
      text: '',
      entries: [],
      preamble: '',
      legacyCount: 0,
      message: 'id must be a non-empty string.',
    };
  }
  return withNotesLock(path, async () => {
    const current = await readNotes(path);
    if (!current.available) {
      return {
        deleted: false,
        code: current.code,
        bytes: current.bytes,
        text: '',
        entries: [],
        preamble: '',
        legacyCount: 0,
        message: 'Environment notes file is unreadable.',
      };
    }
    const doc = parseEnvironmentNotes(current.text);
    const index = doc.entries.findIndex((entry) => entry.id === targetId);
    if (index === -1) {
      return {
        deleted: false,
        code: 'ENVIRONMENT_NOTE_NOT_FOUND',
        bytes: current.bytes,
        text: current.text,
        entries: doc.entries,
        preamble: doc.preamble,
        legacyCount: doc.legacyCount,
        message: `Environment note "${targetId}" was not found.`,
      };
    }
    if (typeof expectedFingerprint === 'string' && expectedFingerprint.length > 0) {
      const liveFingerprint = computeEnvironmentNoteFingerprint(doc.entries[index]!, doc.entries);
      if (liveFingerprint !== expectedFingerprint) {
        return {
          deleted: false,
          code: 'ENVIRONMENT_NOTE_CONFLICT',
          bytes: current.bytes,
          text: current.text,
          entries: doc.entries,
          preamble: doc.preamble,
          legacyCount: doc.legacyCount,
          message: `ENVIRONMENT_NOTE_CONFLICT: environment note "${targetId}" changed after approval preview; re-read before deleting.`,
        };
      }
    }
    const nextEntries = doc.entries.filter((_, i) => i !== index);
    const nextLegacyCount = nextEntries.filter((entry) => entry.format === 'legacy').length;
    const nextText = serializeEnvironmentNotes({
      preamble: doc.preamble,
      entries: nextEntries,
      legacyCount: nextLegacyCount,
    });
    const written = await writeNotesFile(path, nextText);
    if (!written.available) {
      return {
        deleted: false,
        code: written.code,
        bytes: current.bytes,
        text: current.text,
        entries: doc.entries,
        preamble: doc.preamble,
        legacyCount: doc.legacyCount,
        message: 'Failed to write environment notes file.',
      };
    }
    return {
      deleted: true,
      code: null,
      bytes: written.bytes,
      text: written.text,
      entries: nextEntries,
      preamble: doc.preamble,
      legacyCount: nextLegacyCount,
    };
  });
}

function normalizeProjectKeyName(rawDirName: string): string {
  const cleaned = rawDirName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+|-+$/gu, '')
    .slice(0, 64);
  if (cleaned.length > 0 && PROJECT_KEY_RE.test(cleaned)) {
    return cleaned;
  }
  const hash = createHash('sha256').update(rawDirName, 'utf8').digest('hex').slice(0, 8);
  return `proj-${hash}`;
}

function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true;
  if (process.platform === 'win32') return a.toLowerCase() === b.toLowerCase();
  return false;
}

function canonicalDir(dirPath: string): string {
  try {
    return realpathSync(dirPath);
  } catch {
    return dirPath;
  }
}

/**
 * 从工作目录向上最多探测 16 层查找 `.git`（含 worktree `.git` 文件），
 * 在到达 `homedir()`、`tmpdir()` 或文件系统根前停止并归一化仓库目录名；不可靠时返回 `null`。
 */
export function resolveProjectKeyFromDirectory(dir: string): string | null {
  if (typeof dir !== 'string') return null;
  const trimmed = dir.trim();
  if (trimmed.length === 0 || !isAbsolute(trimmed)) return null;

  const resolved = resolve(trimmed);
  const canonical = canonicalDir(resolved);
  const home = resolve(homedir());
  const tmp = resolve(tmpdir());
  const realHome = canonicalDir(home);
  const realTmp = canonicalDir(tmp);
  const fsRoot = parse(canonical).root;

  const isBoundary = (candidate: string): boolean => {
    if (sameDirectory(candidate, fsRoot) || sameDirectory(candidate, home) || sameDirectory(candidate, tmp)) {
      return true;
    }
    const realCandidate = canonicalDir(candidate);
    return sameDirectory(realCandidate, fsRoot) || sameDirectory(realCandidate, realHome) || sameDirectory(realCandidate, realTmp);
  };

  if (isBoundary(canonical)) {
    return null;
  }

  let current = canonical;
  for (let depth = 0; depth < 16; depth += 1) {
    if (isBoundary(current)) {
      return null;
    }
    if (existsSync(join(current, '.git'))) {
      return normalizeProjectKeyName(basename(current));
    }
    const parent = dirname(current);
    if (sameDirectory(parent, current)) {
      return null;
    }
    current = parent;
  }
  return null;
}

/** Read a session's committed working directory from its data state cell, without the projection registry.
 *  `known: false` means the cell is unavailable (older runtime, unregistered unit, or a foreign session
 *  shape), not that the directory is empty. */
function readCommittedDirectory(session: unknown): { known: boolean; value?: unknown } {
  const rec = asRecord(session);
  const view = typeof rec?.readonlyView === 'function' ? (rec.readonlyView as () => unknown).call(session) : undefined;
  const viewRec = asRecord(view);
  const getState = viewRec?.getState;
  if (typeof getState !== 'function') return { known: false };
  try {
    const entry = (getState as (key: string) => unknown).call(view, 'workingDirectory');
    if (entry === undefined) return { known: false };
    const entryRec = asRecord(entry);
    if (entryRec === null) return { known: false };
    return { known: true, value: entryRec.value };
  } catch {
    return { known: false };
  }
}
function resolveDirectoryFromAgent(
  agent: unknown,
  workingDirectory?: unknown,
): string | null {
  const agentRec = asRecord(agent);
  if (agentRec === null) return null;

  const session = agentRec.session;
  if (session !== undefined && session !== null) {
    const header = asRecord(asRecord(session)?.header);
    const headerCwd = typeof header?.cwd === 'string' && header.cwd.length > 0 ? header.cwd : null;

    // The committed directory is the session data state cell (the official definition is a `string | null`
    // initialised from the header). Reading it through the view is the documented public read and yields the
    // same value the projection registry returns on a successful read; the service getter is only a fallback
    // because it substitutes the deployment default for an uncommitted move, which would let that default
    // masquerade as a session fact.
    const committed = readCommittedDirectory(session);
    if (committed.known) {
      if (committed.value === null) return headerCwd;
      if (typeof committed.value === 'string' && committed.value.length > 0) return committed.value;
    }
    const wd = asRecord(workingDirectory);
    let onlyDefault = false;
    if (typeof wd?.get === 'function') {
      try {
        const dir = (wd.get as (s: unknown) => unknown).call(workingDirectory, session);
        if (typeof dir === 'string' && dir.length > 0) {
          const defaultDir = typeof wd.defaultDirectory === 'string' ? wd.defaultDirectory : undefined;
          if (defaultDir !== undefined && sameDirectory(dir, defaultDir)) onlyDefault = true;
          else return dir;
        }
      } catch {
        // Fall through to session header.
      }
    }
    if (onlyDefault && headerCwd === null) return null;
    if (headerCwd !== null) return headerCwd;
  }

  if (typeof agentRec.cwd === 'string' && agentRec.cwd.length > 0) return agentRec.cwd;
  if (typeof agentRec.workingDirectory === 'string' && agentRec.workingDirectory.length > 0) {
    return agentRec.workingDirectory;
  }
  return null;
}

function resolveActiveProjectKey(opts?: {
  activeProjectKey?: string | null;
  agent?: unknown;
  cwd?: string;
  workingDirectory?: unknown;
}): string | null {
  if (opts?.activeProjectKey !== undefined) {
    if (opts.activeProjectKey === null) return null;
    if (typeof opts.activeProjectKey !== 'string') return null;
    const raw = opts.activeProjectKey.trim();
    const stripped = raw.startsWith('project:') ? raw.slice('project:'.length) : raw;
    return PROJECT_KEY_RE.test(stripped) ? stripped : null;
  }
  if (opts?.agent !== undefined && opts.agent !== null) {
    const dir = resolveDirectoryFromAgent(opts.agent, opts.workingDirectory);
    return dir === null ? null : resolveProjectKeyFromDirectory(dir);
  }
  if (typeof opts?.cwd === 'string' && opts.cwd.length > 0) {
    return resolveProjectKeyFromDirectory(opts.cwd);
  }
  return null;
}

function shrinkValueToBudget(
  source: string,
  suffix: string,
  apply: (candidate: string) => void,
  fits: () => boolean,
): void {
  if (fits() || source.length === 0) return;
  let len = Math.min(source.length, ENVIRONMENT_NOTES_MAX_READ_RESULT_CHARS);
  while (len > 0) {
    apply(source.slice(0, len) + suffix);
    if (fits()) return;
    len = Math.floor(len * 0.75);
  }
  apply('');
}

/** 本地文本检索与按需读取：过滤、填充非密 SSH 关联，并严格截断至 `maxReadResultChars`。 */
export async function readEnvironmentNotesEntries(
  path: string | null,
  filter: EnvironmentNoteReadFilter = {},
  options?: ReadEnvironmentNotesOptions,
): Promise<EnvironmentNoteReadResult> {
  if (path === null) {
    return {
      available: false,
      code: 'ENVIRONMENT_NOTES_PROFILE_UNKNOWN',
      totalMatched: 0,
      truncated: false,
      entries: [],
    };
  }
  const notes = await readNotes(path);
  if (!notes.available) {
    return {
      available: false,
      code: notes.code,
      totalMatched: 0,
      truncated: false,
      entries: [],
    };
  }

  const doc = parseEnvironmentNotes(notes.text);
  const activeProjectKey = resolveActiveProjectKey(options);
  const query = typeof filter.query === 'string' ? filter.query.trim().toLowerCase() : '';
  const targetId = typeof filter.id === 'string' ? filter.id.trim() : '';
  const statusFilter =
    filter.status ?? (targetId.length > 0 ? 'all' : 'active');
  const scopeFilter = filter.scope;

  const matched = doc.entries.filter((entry) => {
    if (targetId.length > 0 && entry.id !== targetId) return false;
    if (filter.kind !== undefined && entry.kind !== filter.kind) return false;
    if (statusFilter !== 'all' && entry.status !== statusFilter) return false;

    if (scopeFilter !== undefined && scopeFilter !== 'all') {
      if (scopeFilter === 'global') {
        if (entry.scope !== 'global') return false;
      } else if (scopeFilter === 'current') {
        const isActiveProject = activeProjectKey !== null && entry.scope === `project:${activeProjectKey}`;
        if (entry.scope !== 'global' && !isActiveProject) return false;
      } else if (entry.scope !== scopeFilter) {
        return false;
      }
    }

    if (query.length > 0) {
      const haystack = [
        entry.id,
        entry.kind,
        entry.name,
        entry.scope,
        entry.summary,
        entry.body,
        ...Object.entries(entry.fields).flat(),
      ]
        .join('\n')
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });

  const totalMatched = matched.length;
  const limit =
    typeof filter.limit === 'number' && Number.isFinite(filter.limit)
      ? Math.max(1, Math.floor(filter.limit))
      : matched.length;
  const limited = matched.slice(0, limit);
  let truncated = matched.length > limited.length;

  const sshConnections = options?.listSshConnections ? [...(await options.listSshConnections())] : undefined;
  let enriched: EnvironmentNoteReadEntry[];
  if (options?.resolveSshConnection) {
    const sshMap = sshConnections ? new Map(sshConnections.map((conn) => [conn.id, conn])) : undefined;
    enriched = [];
    for (const entry of limited) {
      const connId = entry.fields.connectionId;
      if (typeof connId === 'string' && connId.length > 0) {
        const resolved = (await options.resolveSshConnection(connId)) ?? sshMap?.get(connId);
        if (isSshResolveUnavailable(resolved)) {
          enriched.push({ ...entry });
        } else {
          enriched.push({ ...entry, sshLink: toSshLink(connId, resolved) });
        }
      } else {
        enriched.push({ ...entry });
      }
    }
  } else if (sshConnections !== undefined) {
    enriched = attachEnvironmentNoteSshLinks(limited, sshConnections);
  } else {
    enriched = limited.map((entry) => ({ ...entry }));
  }

  const outEntries: EnvironmentNoteReadEntry[] = [];
  let omitSshConnections = false;
  const buildResult = (entriesList: EnvironmentNoteReadEntry[], isTruncated: boolean): EnvironmentNoteReadResult => ({
    available: true,
    code: null,
    totalMatched,
    truncated: isTruncated,
    entries: entriesList,
    ...(!omitSshConnections && sshConnections !== undefined ? { sshConnections } : {}),
  });
  const withinBudget = (entriesList: EnvironmentNoteReadEntry[], isTruncated: boolean): boolean =>
    JSON.stringify(buildResult(entriesList, isTruncated)).length <= ENVIRONMENT_NOTES_MAX_READ_RESULT_CHARS;

  if (sshConnections !== undefined && !withinBudget([], truncated)) {
    omitSshConnections = true;
    truncated = true;
  }

  for (const item of enriched) {
    const candidateList = [...outEntries, item];
    if (withinBudget(candidateList, truncated)) {
      outEntries.push(item);
      continue;
    }
    truncated = true;
    if (outEntries.length === 0) {
      // Single huge entry: drop rawBlock and optional sshConnections first, then shrink body/fields/summary/name so JSON <= maxReadResultChars.
      const compact: EnvironmentNoteReadEntry = {
        ...item,
        fields: { ...item.fields },
      };
      delete compact.rawBlock;
      if (!withinBudget([compact], true) && !omitSshConnections && sshConnections !== undefined) {
        omitSshConnections = true;
      }
      const fits = (): boolean => withinBudget([compact], true);
      if (item.body.length > 0 && !fits()) {
        shrinkValueToBudget(item.body, '... [truncated]', (v) => { compact.body = v; }, fits);
      }
      if (!fits()) {
        for (const [key, val] of Object.entries(compact.fields).sort((a, b) => b[1].length - a[1].length)) {
          shrinkValueToBudget(val, '...', (v) => {
            if (v.length === 0) delete compact.fields[key];
            else compact.fields[key] = v;
          }, fits);
          if (fits()) break;
        }
      }
      if (!fits()) {
        shrinkValueToBudget(compact.summary, '...', (v) => { compact.summary = v; }, fits);
      }
      if (!fits()) {
        shrinkValueToBudget(compact.name, '...', (v) => { compact.name = v; }, fits);
      }
      if (!fits()) {
        delete compact.sshLink;
      }
      if (fits()) {
        outEntries.push(compact);
      }
    }
    break;
  }

  return buildResult(outEntries, truncated);
}

const READ_HINT_LINE = 'Details omitted from index; call `environment_notes_read` for full fields, body, historical notes, or other project scopes.';

function formatPinnedBlock(entry: EnvironmentNoteEntry): string {
  const lines = [`### [pinned] [${entry.kind}] ${entry.name} (${entry.scope})`, `- id: ${entry.id}`, `- summary: ${entry.summary}`];
  for (const [key, value] of Object.entries(entry.fields)) {
    lines.push(`- ${key}: ${value}`);
  }
  if (entry.body.length > 0) {
    lines.push('', entry.body);
  }
  return lines.join('\n');
}

function formatIndexLine(entry: EnvironmentNoteEntry): string {
  const ssh = typeof entry.fields.connectionId === 'string' && entry.fields.connectionId.length > 0
    ? ` (ssh:${entry.fields.connectionId})`
    : '';
  return `- [${entry.id}] ${entry.summary}${ssh}`;
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes <= 0) return '';
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end = Math.floor(end * 0.85);
  }
  while (end < text.length && Buffer.byteLength(text.slice(0, end + 1), 'utf8') <= maxBytes) {
    end += 1;
  }
  if (end > 0 && end < text.length) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

const PREAMBLE_TRUNCATION_SUFFIX =
  '\n... (legacy unstructured preamble truncated to prompt budget; inspect environment-notes.md or migrate to structured entries)';

function capPreambleToPromptBudget(preamble: string): string {
  if (Buffer.byteLength(preamble, 'utf8') <= ENVIRONMENT_NOTES_MAX_PROMPT_INDEX_BYTES) {
    return preamble;
  }
  const room = Math.max(
    0,
    ENVIRONMENT_NOTES_MAX_PROMPT_INDEX_BYTES - Buffer.byteLength(PREAMBLE_TRUNCATION_SUFFIX, 'utf8'),
  );
  return (truncateUtf8ToBytes(preamble, room).trimEnd() + PREAMBLE_TRUNCATION_SUFFIX).trim();
}

function formatSectionFromDocument(doc: EnvironmentNotesDocument, activeProjectKey: string | null): string {
  // Zero-entry compatibility (ADR-061 & native GUI tests): return trimmed preamble verbatim when within prompt budget.
  if (doc.entries.length === 0) {
    return capPreambleToPromptBudget(doc.preamble.trim());
  }

  const preamble = doc.preamble.trim();
  const visible = doc.entries.filter((entry) => {
    if (entry.status !== 'active') return false;
    if (entry.scope === 'global') return true;
    return activeProjectKey !== null && entry.scope === `project:${activeProjectKey}`;
  });

  if (visible.length === 0) {
    return capPreambleToPromptBudget(preamble);
  }

  const pinnedEntries = visible.filter((entry) => entry.pinned);
  const indexEntries = visible;

  const scopes = [...new Set(indexEntries.map((entry) => entry.scope))].sort((a, b) => {
    if (a === 'global') return -1;
    if (b === 'global') return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const indexBlocks: string[] = [];
  for (const scope of scopes) {
    const scopeLines: string[] = [`[scope: ${scope}]`];
    for (const kind of KINDS) {
      const matching = indexEntries.filter((entry) => entry.scope === scope && entry.kind === kind);
      if (matching.length === 0) continue;
      scopeLines.push(`${kind}:`);
      for (const entry of matching) {
        scopeLines.push(formatIndexLine(entry));
      }
    }
    indexBlocks.push(scopeLines.join('\n'));
  }

  const assemble = (
    preambleText: string,
    pinnedList: readonly string[],
    indexLineList: readonly string[],
    omittedCount: number,
  ): string => {
    const sections: string[] = [];
    if (preambleText.length > 0) sections.push(preambleText);
    if (pinnedList.length > 0) sections.push(pinnedList.join('\n\n'));
    if (indexLineList.length > 0) {
      const idxText =
        omittedCount > 0
          ? [...indexLineList, `... (${omittedCount} more entries omitted)`].join('\n')
          : indexLineList.join('\n');
      sections.push(idxText);
    }
    sections.push(READ_HINT_LINE);
    return sections.join('\n\n');
  };

  const pinnedTexts = pinnedEntries.map(formatPinnedBlock);
  const indexTextLines = indexBlocks.join('\n\n').split('\n');

  const full = assemble(preamble, pinnedTexts, indexTextLines, 0);
  if (Buffer.byteLength(full, 'utf8') <= ENVIRONMENT_NOTES_MAX_PROMPT_INDEX_BYTES) {
    return full;
  }

  // Trim trailing index lines first, keeping pinned entries & hint within maxPromptIndexBytes.
  for (let keep = indexTextLines.length - 1; keep >= 0; keep -= 1) {
    const candidate = assemble(preamble, pinnedTexts, indexTextLines.slice(0, keep), indexTextLines.length - keep);
    if (Buffer.byteLength(candidate, 'utf8') <= ENVIRONMENT_NOTES_MAX_PROMPT_INDEX_BYTES) {
      return candidate;
    }
  }

  // If pinned blocks + preamble still exceed budget, trim pinned list then preamble.
  for (let keepPinned = pinnedTexts.length - 1; keepPinned >= 0; keepPinned -= 1) {
    const candidate = assemble(preamble, pinnedTexts.slice(0, keepPinned), [], indexTextLines.length);
    if (Buffer.byteLength(candidate, 'utf8') <= ENVIRONMENT_NOTES_MAX_PROMPT_INDEX_BYTES) {
      return candidate;
    }
  }

  const suffix = `\n\n${READ_HINT_LINE}`;
  const room = Math.max(0, ENVIRONMENT_NOTES_MAX_PROMPT_INDEX_BYTES - Buffer.byteLength(suffix, 'utf8'));
  return (truncateUtf8ToBytes(preamble, room).trimEnd() + suffix).trim();
}

export function notesSectionText(notes: EnvironmentNotes, opts?: EnvironmentNotesSectionOptions): string {
  if (!notes.available) return '';
  const doc = parseEnvironmentNotes(notes.text);
  const activeProjectKey = resolveActiveProjectKey(opts);
  return formatSectionFromDocument(doc, activeProjectKey);
}

/** 同步求值缓存只存 `(path, mtimeMs, size, ino) -> parsedDoc`，绝不跨不同 `activeProjectKey` 复用格式化文本。 */
const parsedDocCache = new Map<string, { mtimeMs: number; size: number; ino: number; doc: EnvironmentNotesDocument }>();

export function notesSectionTextSync(path: string | null, opts?: EnvironmentNotesSectionOptions): string {
  if (path === null) return '';
  try {
    const info = statSync(path);
    const cached = parsedDocCache.get(path);
    let doc: EnvironmentNotesDocument;
    if (
      cached !== undefined &&
      cached.mtimeMs === info.mtimeMs &&
      cached.size === info.size &&
      cached.ino === info.ino
    ) {
      doc = cached.doc;
    } else {
      const text = readFileSync(path, 'utf8');
      doc = parseEnvironmentNotes(text);
      parsedDocCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, ino: info.ino, doc });
    }
    const activeProjectKey = resolveActiveProjectKey(opts);
    return formatSectionFromDocument(doc, activeProjectKey);
  } catch {
    // 文件被删/权限变化：立刻清空缓存并退回"没有这一段"，不留上一版旧笔记继续注入。
    parsedDocCache.delete(path);
    return '';
  }
}

/** 结构化追加一条环境事实（ADR-065）：块以 `### [kind] name` 起头；同名同类替换旧块，避免重复累积。 */
export function appendEnvironmentEntry(current: string, kind: string, name: string, detail: string): string {
  const heading = '### [' + kind + '] ' + name;
  const block = [heading, detail.trim()].join('\n');
  const lines = current.split('\n');
  const out: string[] = [];
  let i = 0;
  let replaced = false;
  while (i < lines.length) {
    if (lines[i] === heading) {
      replaced = true;
      out.push(heading, detail.trim());
      i += 1;
      while (i < lines.length && !lines[i]!.startsWith('### [')) i += 1;
      continue;
    }
    out.push(lines[i]!);
    i += 1;
  }
  if (replaced) return out.join('\n');
  const base = current.replace(/\s*$/u, '');
  return (base.length > 0 ? base + '\n\n' : '') + block + '\n';
}

/** 旧格式追加入口（ADR-065）；新写入推荐使用 `upsertEnvironmentNote`。 */
export async function appendEnvironmentNote(
  path: string | null,
  kind: string,
  name: string,
  detail: string,
): Promise<EnvironmentNotes> {
  if (path === null) {
    return { available: false, code: 'ENVIRONMENT_NOTES_PROFILE_UNKNOWN', text: '', bytes: 0, path: null };
  }
  return withNotesLock(path, async () => {
    const current = await readNotes(path);
    if (!current.available) return current;
    return writeNotesFile(path, appendEnvironmentEntry(current.text ?? '', kind, name, detail));
  });
}
