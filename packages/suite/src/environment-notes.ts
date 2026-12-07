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
import { isIP } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import limits from './limits.json' with { type: 'json' };
import type {
  EnvironmentNoteDeleteResult,
  EnvironmentNoteDraft,
  EnvironmentNoteEntry,
  EnvironmentNoteKind,
  EnvironmentNoteMigrationAction,
  EnvironmentNoteMigrationDecision,
  EnvironmentNoteMigrationItem,
  EnvironmentNoteMigrationPreview,
  EnvironmentNoteMigrationReasonCode,
  EnvironmentNoteMigrationResult,
  EnvironmentNoteMigrationSshDraft,
  EnvironmentNotePreviewResult,
  EnvironmentNoteReadEntry,
  EnvironmentNoteReadFilter,
  EnvironmentNoteReadResult,
  EnvironmentNoteRememberResult,
  EnvironmentNotesDocument,
  EnvironmentNoteSshCandidate,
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
  sessionProjections?: unknown;
}

export interface EnvironmentNotesSectionOptions {
  activeProjectKey?: string | null;
  agent?: unknown;
  cwd?: string;
  workingDirectory?: unknown;
  sessionProjections?: unknown;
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
    return { preamble: '', entries: [], legacyCount: 0, retiredServerCount: 0, migrationNeededCount: 0 };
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
    return { preamble: normalized.replace(/\n+$/u, ''), entries: [], legacyCount: 0, retiredServerCount: 0, migrationNeededCount: 0 };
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
  const retiredServerCount = entries.filter((entry) => entry.kind === 'server').length;
  const migrationNeededCount = entries.filter((entry) => entry.format === 'legacy' || entry.kind === 'server').length;
  return { preamble, entries, legacyCount, retiredServerCount, migrationNeededCount };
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
    retiredServerCount: nextEntries.filter((item) => item.kind === 'server').length,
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
      retiredServerCount: 0,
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
      retiredServerCount: 0,
      migrationNeededCount: 0,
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
        retiredServerCount: 0,
        migrationNeededCount: 0,
        message: 'Environment notes file is unreadable.',
      };
    }
    const doc = parseEnvironmentNotes(current.text);
    const retiredBefore = doc.retiredServerCount ?? doc.entries.filter((entry) => entry.kind === 'server').length;
    const neededBefore = doc.migrationNeededCount ?? doc.entries.filter((entry) => entry.format === 'legacy' || entry.kind === 'server').length;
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
        retiredServerCount: retiredBefore,
        migrationNeededCount: neededBefore,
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
          retiredServerCount: retiredBefore,
          migrationNeededCount: neededBefore,
          message: `ENVIRONMENT_NOTE_CONFLICT: environment note "${targetId}" changed after approval preview; re-read before deleting.`,
        };
      }
    }
    const nextEntries = doc.entries.filter((_, i) => i !== index);
    const nextLegacyCount = nextEntries.filter((entry) => entry.format === 'legacy').length;
    const nextRetiredServerCount = nextEntries.filter((entry) => entry.kind === 'server').length;
    const nextMigrationNeededCount = nextEntries.filter((entry) => entry.format === 'legacy' || entry.kind === 'server').length;
    const nextText = serializeEnvironmentNotes({
      preamble: doc.preamble,
      entries: nextEntries,
      legacyCount: nextLegacyCount,
      retiredServerCount: nextRetiredServerCount,
      migrationNeededCount: nextMigrationNeededCount,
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
        retiredServerCount: retiredBefore,
        migrationNeededCount: neededBefore,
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
      retiredServerCount: nextRetiredServerCount,
      migrationNeededCount: nextMigrationNeededCount,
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

function resolveDirectoryFromAgent(
  agent: unknown,
  workingDirectory?: unknown,
  sessionProjections?: unknown,
): string | null {
  const agentRec = asRecord(agent);
  if (agentRec === null) return null;

  const session = agentRec.session;
  if (session !== undefined && session !== null) {
    const header = asRecord(asRecord(session)?.header);
    const headerCwd = typeof header?.cwd === 'string' && header.cwd.length > 0 ? header.cwd : null;

    const proj = asRecord(sessionProjections);
    if (typeof proj?.stateOf === 'function') {
      try {
        const dir = (proj.stateOf as (s: unknown, key: string) => unknown).call(sessionProjections, session, 'workingDirectory');
        if (dir === null) {
          return headerCwd;
        }
        if (typeof dir === 'string' && dir.length > 0) return dir;
      } catch {
        // Fall through to other public directory readers.
      }
    }
    const wd = asRecord(workingDirectory);
    if (typeof wd?.get === 'function') {
      try {
        const dir = (wd.get as (s: unknown) => unknown).call(workingDirectory, session);
        if (typeof dir === 'string' && dir.length > 0) {
          const defaultDir = typeof wd.defaultDirectory === 'string' ? wd.defaultDirectory : undefined;
          if (defaultDir !== undefined && sameDirectory(dir, defaultDir) && headerCwd === null) {
            return null;
          }
          return dir;
        }
      } catch {
        // Fall through to session header.
      }
    }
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
  sessionProjections?: unknown;
}): string | null {
  if (opts?.activeProjectKey !== undefined) {
    if (opts.activeProjectKey === null) return null;
    if (typeof opts.activeProjectKey !== 'string') return null;
    const raw = opts.activeProjectKey.trim();
    const stripped = raw.startsWith('project:') ? raw.slice('project:'.length) : raw;
    return PROJECT_KEY_RE.test(stripped) ? stripped : null;
  }
  if (opts?.agent !== undefined && opts.agent !== null) {
    const dir = resolveDirectoryFromAgent(opts.agent, opts.workingDirectory, opts.sessionProjections);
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

const ARCHIVE_HINT_RE = /\b(0\.\d+\.\d+|rc\.\d+|release|sha256|commit|verified|实测|验收|发布|安装过程|测试输出|一次性|历史)\b/iu;
const PROJECT_DOCS_HINT_RE = /\b(repo|project|worktree|branch|freeze|kb-system)\b|仓库|项目|分支|冻结/iu;

const MIGRATION_ACTIONS = new Set<EnvironmentNoteMigrationAction>([
  'keep',
  'move-to-project-docs',
  'archive',
  'convert-to-convention',
  'convert-to-path',
  'migrate-to-ssh',
  'delete',
]);

export interface EnvironmentNotesMigrationSshConnection {
  readonly id: string;
  readonly label?: string;
  readonly host: string;
  readonly port: number;
  readonly user: string;
}

export interface EnvironmentNotesMigrationSshBridge {
  listConnections(): Promise<readonly EnvironmentNotesMigrationSshConnection[]>;
  createConnection(draft: EnvironmentNoteMigrationSshDraft): Promise<{ readonly id?: string; readonly connection?: { readonly id: string } }>;
  deleteConnection?(id: string): Promise<unknown>;
}

const PRIVATE_KEY_OR_PASSWORD_RE = /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY|(?:password|passwd|pwd|passphrase)\s*[:=]\s*\S+/iu;
const USER_AT_HOST_RE = /(?:ssh\s+(?:[^\n@]*?\s)?)?([A-Za-z_][A-Za-z0-9._-]{0,63})@((?:\[[0-9a-fA-F:]+\])|(?:\d{1,3}(?:\.\d{1,3}){3})|(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+))(?::(\d{1,5}))?/gu;
const SSH_PORT_FLAG_RE = /(?:^|\s)(?:-p|--port|port)\s*[:=]?\s*(\d{1,5})\b/iu;
const SSH_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const SSH_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const SSH_HOSTNAME_RE =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?))*\.?$/;
const SSH_UNSAFE_HOST_CHARS_RE = /[\s\u0000-\u001f\u007f;|&$()`<>?*'"\\!~#%=/{}[\]]/;
const SSH_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SSH_PURPOSE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function validateSshId(value: unknown): string {
  if (typeof value !== 'string') throw Error('connection id must be a string');
  const trimmed = value.trim();
  if (!SSH_ID_RE.test(trimmed)) throw Error('connection id must match [a-z][a-z0-9-]{0,31}');
  return trimmed;
}

function validateSshLabel(value: unknown): string {
  if (typeof value !== 'string') throw Error('label must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || SSH_CONTROL_CHARS_RE.test(trimmed)) {
    throw Error('label must be 1..128 non-control characters');
  }
  return trimmed;
}

function validateSshPurpose(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw Error('purpose must be a string');
  const trimmed = value.trim();
  if (trimmed.length > 500 || SSH_PURPOSE_CONTROL_RE.test(trimmed)) {
    throw Error('purpose exceeds 500 characters or contains control characters');
  }
  return trimmed.replace(/[\r\n]+/g, ' ');
}

function validateSshPort(value: unknown): number {
  if (value === undefined || value === null) return 22;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw Error('port must be an integer between 1 and 65535');
  }
  return value;
}

function validateSshHost(value: unknown): string {
  if (typeof value !== 'string') throw Error('host must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 253 || trimmed.startsWith('-') || SSH_UNSAFE_HOST_CHARS_RE.test(trimmed)) {
    throw Error('host is empty, starts with "-", or contains unsafe characters');
  }
  if (isIP(trimmed) !== 0) return trimmed;
  if (trimmed.includes(':')) throw Error('host is neither a valid IP address nor hostname');
  const normalized = trimmed.endsWith('.') && trimmed.length > 1 ? trimmed.slice(0, -1) : trimmed;
  if (!SSH_HOSTNAME_RE.test(normalized) || /^\d+$/.test(normalized)) {
    throw Error('host must be a valid hostname or IP address');
  }
  return trimmed;
}

function validateSshUser(value: unknown): string {
  if (typeof value !== 'string') throw Error('user must be a string');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith('-') || trimmed === '.' || trimmed === '..' || !SSH_USER_RE.test(trimmed)) {
    throw Error('user contains invalid characters or starts with "-"');
  }
  return trimmed;
}

function deriveSshId(label: string, host: string, existingIds: ReadonlySet<string>): string {
  const slugify = (raw: string): string =>
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  let base = slugify(label) || slugify(host) || 'conn';
  if (!/^[a-z]/.test(base)) base = `s-${base}`;
  base = base.slice(0, 32).replace(/-+$/g, '');
  if (!SSH_ID_RE.test(base)) base = 'conn';
  if (!existingIds.has(base)) return base;
  for (let suffix = 2; suffix < 10000; suffix += 1) {
    const tag = `-${String(suffix)}`;
    const candidate = `${base.slice(0, Math.max(1, 32 - tag.length)).replace(/-+$/g, '')}${tag}`;
    if (SSH_ID_RE.test(candidate) && !existingIds.has(candidate)) return candidate;
  }
  return `conn-${randomUUID().slice(0, 8)}`;
}

function tryValidateSshHost(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unbracketed = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  try {
    return validateSshHost(unbracketed);
  } catch {
    return null;
  }
}

function tryValidateSshUser(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  try {
    return validateSshUser(raw);
  } catch {
    return null;
  }
}

function tryValidateSshPort(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 22;
  try {
    return validateSshPort(Number(raw));
  } catch {
    return 22;
  }
}

export function parseServerSshCandidate(
  entry: EnvironmentNoteEntry,
  existingConnections: readonly EnvironmentNotesMigrationSshConnection[] = [],
): EnvironmentNoteSshCandidate {
  const hints = extractMigrationHints(entry);
  const rawSources = [entry.name, entry.summary, entry.body, ...Object.values(entry.fields)];
  const hasInlineSecretHint = rawSources.some((val) => containsSecret(val) || PRIVATE_KEY_OR_PASSWORD_RE.test(val));
  const combinedText = [entry.summary, entry.body, ...Object.values(entry.fields)].filter(Boolean).join('\n');

  let parsedUser = tryValidateSshUser(hints.user);
  let parsedHost = tryValidateSshHost(hints.host);
  let parsedPort = hints.port !== undefined ? tryValidateSshPort(hints.port) : undefined;

  for (const match of combinedText.matchAll(USER_AT_HOST_RE)) {
    const candidateUser = tryValidateSshUser(match[1]);
    const candidateHost = tryValidateSshHost(match[2]);
    if (candidateUser !== null && candidateHost !== null) {
      parsedUser ??= candidateUser;
      parsedHost ??= candidateHost;
      if (parsedPort === undefined && match[3]) {
        parsedPort = tryValidateSshPort(match[3]);
      }
      break;
    }
  }

  if (parsedPort === undefined) {
    const portMatch = SSH_PORT_FLAG_RE.exec(combinedText);
    parsedPort = portMatch ? tryValidateSshPort(portMatch[1]) : 22;
  }

  if (parsedHost === null) {
    const ipOrDomain = /\b((?:\d{1,3}\.){3}\d{1,3})\b/u.exec(combinedText);
    if (ipOrDomain) parsedHost = tryValidateSshHost(ipOrDomain[1]);
  }

  const missingFields: string[] = [];
  if (parsedHost === null) missingFields.push('host');
  if (parsedUser === null) missingFields.push('user');

  const safeLabelRaw = sanitizeMigratedName(entry.name) || parsedHost || 'ssh-server';
  let label = 'ssh-server';
  try {
    label = validateSshLabel(safeLabelRaw.slice(0, 64));
  } catch {
    try {
      label = validateSshLabel((parsedHost ?? 'ssh-server').slice(0, 64));
    } catch {
      label = 'ssh-server';
    }
  }

  let rawPurpose = (hints.purpose || entry.summary || entry.name).replace(/\s+/gu, ' ').trim();
  if (!rawPurpose || containsSecret(rawPurpose) || PRIVATE_KEY_OR_PASSWORD_RE.test(rawPurpose)) {
    rawPurpose = label;
  }
  let purpose = label;
  try {
    purpose = validateSshPurpose(rawPurpose.slice(0, 200));
  } catch {
    purpose = label;
  }

  const existingIds = new Set(existingConnections.map((c) => c.id));
  const explicitId = (() => {
    if (!hints.connectionId) return null;
    try {
      return validateSshId(hints.connectionId);
    } catch {
      return null;
    }
  })();

  const matchedConn =
    parsedHost !== null && parsedUser !== null
      ? existingConnections.find((c) => c.host === parsedHost && c.port === (parsedPort ?? 22) && c.user === parsedUser)
      : undefined;

  if (parsedHost === null || parsedUser === null) {
    return {
      canCreate: false,
      matchedExisting: false,
      hasInlineSecretHint,
      missingFields,
    };
  }

  const derivedId =
    explicitId !== null && !existingIds.has(explicitId)
      ? explicitId
      : deriveSshId(label, parsedHost, existingIds);

  return {
    canCreate: true,
    matchedExisting: matchedConn !== undefined,
    ...(matchedConn ? { existingConnectionId: matchedConn.id } : {}),
    hasInlineSecretHint,
    suggestedDraft: {
      ...(matchedConn === undefined ? { id: derivedId } : {}),
      label,
      host: parsedHost,
      port: parsedPort ?? 22,
      user: parsedUser,
      purpose,
    },
    missingFields: [],
  };
}

function sshEndpointKey(host: string, port: number, user: string): string {
  return JSON.stringify([user, host, port]);
}

function recommendMigration(
  entry: EnvironmentNoteEntry,
  sshCandidate?: EnvironmentNoteSshCandidate,
): { action: EnvironmentNoteMigrationAction; reasonCode: EnvironmentNoteMigrationReasonCode; reason: string } {
  const combined = `${entry.name}\n${entry.summary}\n${entry.body}`;
  if (entry.kind === 'server') {
    if (sshCandidate?.canCreate) {
      if (sshCandidate.matchedExisting) {
        return {
          action: 'migrate-to-ssh',
          reasonCode: 'SERVER_RETIRED_SSH_MATCH',
          reason: 'Retired server note matches an existing SSH connection; confirm migration to remove duplicate server notes.',
        };
      }
      return {
        action: 'migrate-to-ssh',
        reasonCode: 'SERVER_RETIRED_SSH_CANDIDATE',
        reason: 'kind=server is retired in favor of SSH Connections; migrate host/port/user/purpose directly to SSH.',
      };
    }
    if (ARCHIVE_HINT_RE.test(combined)) {
      return {
        action: 'archive',
        reasonCode: 'SERVER_RETIRED_HISTORICAL',
        reason: 'Retired server note with historical release, verification, or one-time details; archive as historical convention.',
      };
    }
    return {
      action: 'convert-to-convention',
      reasonCode: 'SERVER_RETIRED_NO_SSH_FIELDS',
      reason: 'kind=server is retired in favor of SSH Connections; complete SSH fields to migrate or convert rules to convention.',
    };
  }
  if (ARCHIVE_HINT_RE.test(combined)) {
    return {
      action: 'archive',
      reasonCode: 'LEGACY_HISTORICAL',
      reason: 'Contains historical release, verification, or one-time record details.',
    };
  }
  if (
    entry.kind === 'project' ||
    PROJECT_DOCS_HINT_RE.test(combined) ||
    entry.body.length > ENVIRONMENT_NOTE_MAX_BODY_CHARS ||
    entry.body.split('\n').length > ENVIRONMENT_NOTE_MAX_BODY_LINES
  ) {
    return {
      action: 'move-to-project-docs',
      reasonCode: 'LEGACY_PROJECT_OR_LONG',
      reason: 'Project-specific or lengthy guidance belongs in project docs with a short pointer.',
    };
  }
  const keepProbe = buildMigratedEntry(entry, { id: entry.id, action: 'keep' }, 'preview');
  const keepBytes = Buffer.byteLength(serializeV2Entry(keepProbe), 'utf8');
  if (keepBytes > ENVIRONMENT_NOTE_MAX_BLOCK_BYTES) {
    return {
      action: 'move-to-project-docs',
      reasonCode: 'LEGACY_OVER_BLOCK_BYTES',
      reason: `Structured entry exceeds ${ENVIRONMENT_NOTE_MAX_BLOCK_BYTES} UTF-8 bytes (${keepBytes} B); move to project docs or archive.`,
    };
  }
  return {
    action: 'keep',
    reasonCode: 'LEGACY_REUSABLE_V2',
    reason: 'Reusable cross-project environment fact suitable for structured v2 note.',
  };
}

/** 审计当前环境笔记文本并生成 legacy 与退役 server 条目的迁移建议清单。 */
export function auditEnvironmentNotesMigration(
  text: string,
  existingConnections: readonly EnvironmentNotesMigrationSshConnection[] = [],
): EnvironmentNoteMigrationPreview {
  const doc = parseEnvironmentNotes(typeof text === 'string' ? text : '');
  const retiredServerCount = doc.retiredServerCount ?? doc.entries.filter((entry) => entry.kind === 'server').length;
  const migrationNeededCount = doc.migrationNeededCount ?? doc.entries.filter((entry) => entry.format === 'legacy' || entry.kind === 'server').length;
  const items: EnvironmentNoteMigrationItem[] = doc.entries
    .filter((entry) => entry.format === 'legacy' || entry.kind === 'server')
    .map((entry) => {
      const sshCandidate = entry.kind === 'server' ? parseServerSshCandidate(entry, existingConnections) : undefined;
      const rec = recommendMigration(entry, sshCandidate);
      const previewText = (entry.body || entry.summary || entry.name).replace(/\s+/gu, ' ').trim();
      const preview =
        previewText.length <= ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS
          ? previewText
          : previewText.slice(0, ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS - 3).trimEnd() + '...';
      return {
        id: entry.id,
        kind: entry.kind,
        name: entry.name,
        scope: entry.scope,
        format: entry.format,
        recommendedAction: rec.action,
        reasonCode: rec.reasonCode,
        reason: rec.reason,
        preview,
        ...(sshCandidate !== undefined ? { sshCandidate } : {}),
      };
    });
  return {
    available: true,
    code: null,
    totalLegacy: doc.legacyCount,
    retiredServerCount,
    migrationNeededCount,
    items,
  };
}

function clampSingleLineField(raw: string, fallback: string, maxChars = ENVIRONMENT_NOTE_MAX_FIELD_CHARS): string {
  const folded = raw.replace(/\s+/gu, ' ').trim() || fallback.replace(/\s+/gu, ' ').trim();
  if (folded.length <= maxChars) return folded;
  return folded.slice(0, maxChars - 3).trimEnd() + '...';
}

function extractMigrationHints(entry: EnvironmentNoteEntry): {
  connectionId?: string;
  host?: string;
  user?: string;
  port?: string;
  purpose?: string;
  path?: string;
  command?: string;
  use?: string;
  caveat?: string;
  rule?: string;
  extraLines: string[];
} {
  const hints: {
    connectionId?: string;
    host?: string;
    user?: string;
    port?: string;
    purpose?: string;
    path?: string;
    command?: string;
    use?: string;
    caveat?: string;
    rule?: string;
    extraLines: string[];
  } = { extraLines: [] };

  if (entry.fields.connectionId) hints.connectionId = entry.fields.connectionId;
  if (entry.fields.host) hints.host = entry.fields.host;
  if (entry.fields.user) hints.user = entry.fields.user;
  if (entry.fields.port) hints.port = entry.fields.port;
  if (entry.fields.purpose) hints.purpose = entry.fields.purpose;
  if (entry.fields.path) hints.path = entry.fields.path;
  if (entry.fields.command) hints.command = entry.fields.command;
  if (entry.fields.use) hints.use = entry.fields.use;
  if (entry.fields.caveat) hints.caveat = entry.fields.caveat;
  if (entry.fields.rule) hints.rule = entry.fields.rule;

  const lines = entry.body.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  for (const line of lines) {
    const connMatch = /^(?:-\s*)?(?:connectionId|connection):\s*([a-z][a-z0-9-]{0,31})$/iu.exec(line);
    if (connMatch) {
      hints.connectionId ??= connMatch[1]!.toLowerCase();
      continue;
    }
    const hostMatch = /^(?:-\s*)?(?:host|地址):\s*(.+)$/iu.exec(line);
    if (hostMatch) {
      hints.host ??= hostMatch[1]!.trim();
      continue;
    }
    const userMatch = /^(?:-\s*)?(?:user|用户):\s*(.+)$/iu.exec(line);
    if (userMatch) {
      hints.user ??= userMatch[1]!.trim();
      continue;
    }
    const portMatch = /^(?:-\s*)?(?:port|端口):\s*(\d+)$/iu.exec(line);
    if (portMatch) {
      hints.port ??= portMatch[1]!;
      continue;
    }
    const purposeMatch = /^(?:-\s*)?(?:purpose|用途):\s*(.+)$/iu.exec(line);
    if (purposeMatch) {
      hints.purpose ??= purposeMatch[1]!.trim();
      continue;
    }
    const pathMatch = /^(?:-\s*)?(?:path|dir|root|路径):\s*(.+)$/iu.exec(line);
    if (pathMatch) {
      hints.path ??= pathMatch[1]!.trim();
      continue;
    }
    const ruleMatch = /^(?:-\s*)?(?:rule|规则):\s*(.+)$/iu.exec(line);
    if (ruleMatch) {
      hints.rule ??= ruleMatch[1]!.trim();
      continue;
    }
    if (/^(?:-\s*)?(?:auth|verifiedAt):\s*/iu.test(line)) {
      continue;
    }
    hints.extraLines.push(line);
  }
  return hints;
}

function legacyToV2Fields(entry: EnvironmentNoteEntry): Record<string, string> {
  const fields: Record<string, string> = {};
  const lines = entry.body.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  const first = (lines[0] ?? entry.summary ?? entry.name).slice(0, ENVIRONMENT_NOTE_MAX_FIELD_CHARS);

  if (entry.kind === 'cli') {
    fields.command = clampSingleLineField(entry.name, 'cli');
    fields.use = clampSingleLineField(first, entry.name);
    return fields;
  }
  if (entry.kind === 'path') {
    fields.path = clampSingleLineField(first, entry.name);
    fields.purpose = clampSingleLineField(lines[1] ?? entry.summary ?? entry.name, entry.name);
    return fields;
  }
  if (entry.kind === 'project') {
    const projectKey = normalizeProjectKeyName(entry.name);
    fields.projectKey = projectKey;
    fields.pointer = clampSingleLineField(first, 'docs/README.md');
    return fields;
  }
  fields.rule = clampSingleLineField(first, entry.summary || entry.name);
  return fields;
}

function conciseSummary(raw: string, fallback: string): string {
  const folded = raw.replace(/\s+/gu, ' ').trim() || fallback.trim();
  if (folded.length <= ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS) return folded;
  return folded.slice(0, ENVIRONMENT_NOTE_MAX_SUMMARY_CHARS - 3).trimEnd() + '...';
}

function sanitizeMigratedName(rawName: string): string {
  return (rawName.replace(/[\r\n\[\]]+/gu, ' ').trim() || 'migrated-note').slice(0, ENVIRONMENT_NOTE_MAX_NAME_CHARS);
}

function distillConventionRule(entry: EnvironmentNoteEntry): string {
  const hints = extractMigrationHints(entry);
  if (hints.rule) return clampSingleLineField(hints.rule, entry.name);

  const parts: string[] = [];
  if (entry.kind === 'server') {
    const targetDesc = hints.connectionId
      ? `ssh:${hints.connectionId}`
      : hints.host
        ? `${hints.user ? `${hints.user}@` : ''}${hints.host}${hints.port ? `:${hints.port}` : ''}`
        : '';
    const detail = hints.purpose || (entry.format === 'v2' ? entry.summary : '') || hints.extraLines[0] || entry.name;
    if (targetDesc && !detail.includes(targetDesc)) {
      parts.push(`[${targetDesc}] ${detail}`);
    } else {
      parts.push(detail);
    }
    if (entry.format === 'v2' && entry.summary && entry.summary !== detail && !parts[0]!.includes(entry.summary)) {
      parts.push(entry.summary);
    }
  } else {
    const core =
      hints.purpose ||
      hints.use ||
      entry.fields.pointer ||
      hints.extraLines[0] ||
      entry.summary ||
      entry.name;
    const prefix = hints.command || hints.path || entry.fields.projectKey;
    parts.push(prefix && !core.includes(prefix) ? `${prefix}: ${core}` : core);
  }
  return clampSingleLineField(parts.join(' — '), entry.summary || entry.name);
}

function extractFilesystemPathCandidate(text: string): string | undefined {
  // Strip protocol URLs (http://..., https://...) first so their `//host` segment is never mistaken for `/host`.
  const withoutUrls = text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s,;，；（）)"'`]+/giu, ' ');
  return /(?:~\/|(?<![A-Za-z0-9._-])\/[A-Za-z0-9._-])[^\s,;，；（）)"'`]+|[A-Za-z]:\\[^\s,;，；（）)"'`]+/u.exec(
    withoutUrls,
  )?.[0];
}

function distillPathFields(entry: EnvironmentNoteEntry): { path: string; purpose: string } {
  const hints = extractMigrationHints(entry);
  const pathCandidateFromText = [hints.path, hints.command, ...hints.extraLines, entry.summary, entry.name]
    .filter((item): item is string => typeof item === 'string' && item.length > 0)
    .map(extractFilesystemPathCandidate)
    .find((match): match is string => typeof match === 'string' && match.length > 0);

  const pathValue = clampSingleLineField(
    hints.path ?? pathCandidateFromText ?? `/${slugifyEnvironmentNoteName(entry.name)}`,
    `/${slugifyEnvironmentNoteName(entry.name)}`,
  );
  const purposeSource =
    hints.purpose ||
    hints.rule ||
    hints.use ||
    (entry.format === 'v2' ? entry.summary : hints.extraLines[0]) ||
    entry.summary ||
    entry.name;
  const targetPrefix = hints.connectionId
    ? `[ssh:${hints.connectionId}] `
    : hints.host
      ? `[${hints.user ? `${hints.user}@` : ''}${hints.host}] `
      : '';
  const purposeRaw =
    targetPrefix && !purposeSource.includes(targetPrefix.trim())
      ? `${targetPrefix}${purposeSource}`
      : purposeSource;
  return {
    path: pathValue,
    purpose: clampSingleLineField(purposeRaw, entry.name),
  };
}

function normalizeInlineText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function isLineCoveredByText(
  rawLine: string,
  summary: string,
  fields: Readonly<Record<string, string>>,
): boolean {
  const cleanRaw = normalizeInlineText(rawLine);
  if (cleanRaw.length === 0) return true;
  const normalizedValues = [summary, ...Object.values(fields)]
    .filter((value) => typeof value === 'string' && value.trim().length > 0)
    .map(normalizeInlineText);
  if (normalizedValues.includes(cleanRaw)) {
    return true;
  }
  const kvMatch = /^(?:-\s*)?([a-zA-Z_]+):\s*(.+)$/u.exec(cleanRaw);
  if (kvMatch) {
    const fieldKey = kvMatch[1]!;
    const fieldValue = normalizeInlineText(kvMatch[2]!);
    if (Object.hasOwn(fields, fieldKey) && normalizeInlineText(fields[fieldKey] ?? '') === fieldValue) {
      return true;
    }
  }
  return false;
}

function isRedundantLegacyBody(
  body: string,
  summary: string,
  fields: Readonly<Record<string, string>>,
): boolean {
  const trimmed = body.trim();
  if (trimmed.length === 0) return true;
  const rawLines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (rawLines.length === 0) return true;
  return rawLines.every((line) => isLineCoveredByText(line, summary, fields));
}

function distillMigratedBody(entry: EnvironmentNoteEntry): string {
  const rawBody =
    entry.kind === 'server'
      ? extractMigrationHints(entry).extraLines.join('\n')
      : entry.body;
  if (rawBody.length <= ENVIRONMENT_NOTE_MAX_BODY_CHARS && rawBody.split('\n').length <= ENVIRONMENT_NOTE_MAX_BODY_LINES) {
    return rawBody.trim();
  }
  return '';
}

function buildMigratedEntry(
  entry: EnvironmentNoteEntry,
  decision: EnvironmentNoteMigrationDecision,
  backupName: string,
): EnvironmentNoteEntry {
  const safeName = sanitizeMigratedName(entry.name);
  const requestedScope = decision.targetScope ? normalizeScopeValue(decision.targetScope) : null;
  if (decision.action === 'move-to-project-docs') {
    const scopeKey = requestedScope?.startsWith('project:')
      ? requestedScope.slice('project:'.length)
      : normalizeProjectKeyName(safeName);
    const scope = `project:${scopeKey}`;
    const summary = conciseSummary(entry.summary || safeName, safeName);
    const pointer = conciseSummary(`Moved to project docs; original backup: ${backupName}`, 'See project docs');
    return {
      id: buildEnvironmentNoteId(scope, 'project', safeName),
      kind: 'project',
      name: safeName,
      scope,
      status: 'active',
      pinned: false,
      summary,
      fields: { projectKey: scopeKey, pointer },
      body: '',
      format: 'v2',
    };
  }

  if (decision.action === 'convert-to-convention' || (decision.action === 'archive' && entry.kind === 'server')) {
    const nextStatus: EnvironmentNoteStatus =
      decision.action === 'archive' || entry.status === 'historical' ? 'historical' : 'active';
    const scope = requestedScope ?? (entry.kind === 'project' ? 'global' : entry.scope);
    const rule = distillConventionRule(entry);
    const summary = conciseSummary(entry.summary || rule || safeName, safeName);
    const distilledBody = distillMigratedBody(entry);
    const fields = { rule };
    return {
      id: buildEnvironmentNoteId(scope, 'convention', safeName),
      kind: 'convention',
      name: safeName,
      scope,
      status: nextStatus,
      pinned: nextStatus === 'historical' ? false : entry.pinned,
      summary,
      fields,
      body: entry.format === 'legacy' && isRedundantLegacyBody(distilledBody, summary, fields) ? '' : distilledBody,
      format: 'v2',
    };
  }

  if (decision.action === 'convert-to-path') {
    const nextStatus: EnvironmentNoteStatus = entry.status === 'historical' ? 'historical' : 'active';
    const scope = requestedScope ?? (entry.kind === 'project' ? 'global' : entry.scope);
    const pathFields = distillPathFields(entry);
    const summary = conciseSummary(entry.summary || pathFields.purpose || safeName, safeName);
    const distilledBody = distillMigratedBody(entry);
    return {
      id: buildEnvironmentNoteId(scope, 'path', safeName),
      kind: 'path',
      name: safeName,
      scope,
      status: nextStatus,
      pinned: nextStatus === 'historical' ? false : entry.pinned,
      summary,
      fields: pathFields,
      body: entry.format === 'legacy' && isRedundantLegacyBody(distilledBody, summary, pathFields) ? '' : distilledBody,
      format: 'v2',
    };
  }

  const nextStatus: EnvironmentNoteStatus = decision.action === 'archive' ? 'historical' : 'active';
  const scope = requestedScope ?? entry.scope;
  const fields = entry.format === 'v2' ? { ...entry.fields } : legacyToV2Fields(entry);
  const summary = conciseSummary(entry.summary || safeName, safeName);
  const rawKeepBody =
    entry.body.length <= ENVIRONMENT_NOTE_MAX_BODY_CHARS && entry.body.split('\n').length <= ENVIRONMENT_NOTE_MAX_BODY_LINES
      ? entry.body.trim()
      : '';
  const body = entry.format === 'legacy' && isRedundantLegacyBody(rawKeepBody, summary, fields) ? '' : rawKeepBody;
  return {
    id: buildEnvironmentNoteId(scope, entry.kind, safeName),
    kind: entry.kind,
    name: safeName,
    scope,
    status: nextStatus,
    pinned: nextStatus === 'historical' ? false : entry.pinned,
    summary,
    fields,
    body,
    format: 'v2',
  };
}

function trimUtf8WithEllipsis(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return '';
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const suffix = maxBytes >= 6 ? '...' : '';
  const targetBytes = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let acc = '';
  let usedBytes = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (usedBytes + chBytes > targetBytes) break;
    acc += ch;
    usedBytes += chBytes;
  }
  const trimmed = acc.trimEnd();
  return suffix && trimmed.length > 0 ? `${trimmed}${suffix}` : trimmed;
}

function fitMigratedEntryToBlockBytes(
  entry: EnvironmentNoteEntry,
): { ok: true; entry: EnvironmentNoteEntry } | { ok: false; code: 'ENVIRONMENT_NOTE_SECRET_REJECTED' | 'ENVIRONMENT_NOTE_TOO_VERBOSE' } {
  const preTexts = [entry.name, entry.summary, entry.body, ...Object.values(entry.fields)];
  if (preTexts.some((value) => containsSecret(value))) {
    return { ok: false, code: 'ENVIRONMENT_NOTE_SECRET_REJECTED' };
  }

  let cur: EnvironmentNoteEntry = {
    ...entry,
    fields: { ...entry.fields },
  };
  if (Buffer.byteLength(serializeV2Entry(cur), 'utf8') <= ENVIRONMENT_NOTE_MAX_BLOCK_BYTES) {
    return { ok: true, entry: cur };
  }

  if (cur.body.length > 0) {
    const withoutBodyBytes = Buffer.byteLength(serializeV2Entry({ ...cur, body: '' }), 'utf8');
    const bodyBudget = ENVIRONMENT_NOTE_MAX_BLOCK_BYTES - withoutBodyBytes - 4;
    if (bodyBudget <= 8) {
      cur = { ...cur, body: '' };
    } else {
      const keptLines: string[] = [];
      for (const rawLine of cur.body.split('\n').slice(0, ENVIRONMENT_NOTE_MAX_BODY_LINES)) {
        const nextLines = [...keptLines, rawLine].join('\n');
        if (Buffer.byteLength(serializeV2Entry({ ...cur, body: nextLines }), 'utf8') <= ENVIRONMENT_NOTE_MAX_BLOCK_BYTES) {
          keptLines.push(rawLine);
          continue;
        }
        if (keptLines.length === 0) {
          const fitted = trimUtf8WithEllipsis(rawLine, bodyBudget);
          if (fitted.length > 0) keptLines.push(fitted);
        }
        break;
      }
      cur = { ...cur, body: keptLines.join('\n') };
    }
  }

  while (Buffer.byteLength(serializeV2Entry(cur), 'utf8') > ENVIRONMENT_NOTE_MAX_BLOCK_BYTES) {
    const excess = Buffer.byteLength(serializeV2Entry(cur), 'utf8') - ENVIRONMENT_NOTE_MAX_BLOCK_BYTES;
    const shrinkTargets: Array<{ kind: 'summary' } | { kind: 'field'; key: string }> = [];
    for (const key of Object.keys(cur.fields)) {
      if (key === 'projectKey' || key === 'command') continue;
      if ((cur.fields[key] ?? '').length > 16) shrinkTargets.push({ kind: 'field', key });
    }
    if (cur.summary.length > 16) shrinkTargets.push({ kind: 'summary' });
    if (shrinkTargets.length === 0) {
      for (const key of Object.keys(cur.fields)) {
        if ((cur.fields[key] ?? '').length > 8) shrinkTargets.push({ kind: 'field', key });
      }
      if (cur.summary.length > 8) shrinkTargets.push({ kind: 'summary' });
    }
    if (shrinkTargets.length === 0) break;
    // Shrink the largest text slot proportionally while keeping Unicode/UTF-8 boundaries valid.
    shrinkTargets.sort((a, b) => {
      const aLen = a.kind === 'summary' ? Buffer.byteLength(cur.summary, 'utf8') : Buffer.byteLength(cur.fields[a.key] ?? '', 'utf8');
      const bLen = b.kind === 'summary' ? Buffer.byteLength(cur.summary, 'utf8') : Buffer.byteLength(cur.fields[b.key] ?? '', 'utf8');
      return bLen - aLen;
    });
    const pick = shrinkTargets[0]!;
    if (pick.kind === 'summary') {
      const curBytes = Buffer.byteLength(cur.summary, 'utf8');
      const nextBytes = Math.max(8, curBytes - Math.max(excess, Math.ceil(curBytes / 4)));
      cur = { ...cur, summary: trimUtf8WithEllipsis(cur.summary, nextBytes) || cur.name.slice(0, 8) };
    } else {
      const val = cur.fields[pick.key] ?? '';
      const curBytes = Buffer.byteLength(val, 'utf8');
      const nextBytes = Math.max(8, curBytes - Math.max(excess, Math.ceil(curBytes / 4)));
      const nextVal = trimUtf8WithEllipsis(val, nextBytes);
      cur = { ...cur, fields: { ...cur.fields, [pick.key]: nextVal || val.slice(0, 8) } };
    }
  }

  const postTexts = [cur.name, cur.summary, cur.body, ...Object.values(cur.fields)];
  if (postTexts.some((value) => containsSecret(value))) {
    return { ok: false, code: 'ENVIRONMENT_NOTE_SECRET_REJECTED' };
  }
  if (Buffer.byteLength(serializeV2Entry(cur), 'utf8') > ENVIRONMENT_NOTE_MAX_BLOCK_BYTES) {
    return { ok: false, code: 'ENVIRONMENT_NOTE_TOO_VERBOSE' };
  }
  return { ok: true, entry: cur };
}

/**
 * 执行旧条目与退役 `server` 条目迁移：在 `withNotesLock` 内先写同目录 `environment-notes.md.bak-<timestamp>` 备份，
 * 备份失败 fail-closed，不静默删用户内容，并清理所有 `.tmp-*` 临时文件。
 */
export async function applyEnvironmentNotesMigration(
  path: string | null,
  decisions: readonly EnvironmentNoteMigrationDecision[],
  sshBridge?: EnvironmentNotesMigrationSshBridge,
): Promise<EnvironmentNoteMigrationResult> {
  if (path === null) {
    return {
      available: false,
      code: 'ENVIRONMENT_NOTES_PROFILE_UNKNOWN',
      backupName: null,
      applied: 0,
      text: '',
      bytes: 0,
      entries: [],
      preamble: '',
      legacyCount: 0,
      retiredServerCount: 0,
      migrationNeededCount: 0,
    };
  }

  return withNotesLock(path, async () => {
    const current = await readNotes(path);
    if (!current.available) {
      return {
        available: false,
        code: current.code,
        backupName: null,
        applied: 0,
        text: '',
        bytes: 0,
        entries: [],
        preamble: '',
        legacyCount: 0,
        retiredServerCount: 0,
        migrationNeededCount: 0,
      };
    }

    const doc = parseEnvironmentNotes(current.text);
    const retiredBefore = doc.retiredServerCount ?? doc.entries.filter((entry) => entry.kind === 'server').length;
    const neededBefore = doc.migrationNeededCount ?? doc.entries.filter((entry) => entry.format === 'legacy' || entry.kind === 'server').length;
    const decisionMap = new Map<string, EnvironmentNoteMigrationDecision>();
    for (const item of decisions) {
      if (item && typeof item.id === 'string') {
        decisionMap.set(item.id, item);
      }
    }

    const hasTargets = doc.entries.some((entry) => decisionMap.has(entry.id));
    if (!hasTargets || current.text.length === 0) {
      return {
        available: true,
        code: null,
        backupName: null,
        applied: 0,
        text: current.text,
        bytes: current.bytes,
        entries: doc.entries,
        preamble: doc.preamble,
        legacyCount: doc.legacyCount,
        retiredServerCount: retiredBefore,
        migrationNeededCount: neededBefore,
      };
    }

    const baseName = basename(path);
    const dir = dirname(path);
    let backupName = `${baseName}.bak-${Date.now()}`;
    let backupPath = join(dir, backupName);
    if (existsSync(backupPath)) {
      backupName = `${baseName}.bak-${Date.now()}-${randomUUID().slice(0, 6)}`;
      backupPath = join(dir, backupName);
    }

    const failMigration = (code: string, failedEntry?: EnvironmentNoteEntry, detailMessage?: string): EnvironmentNoteMigrationResult => ({
      available: false,
      code,
      backupName: null,
      applied: 0,
      text: current.text,
      bytes: current.bytes,
      entries: doc.entries,
      preamble: doc.preamble,
      legacyCount: doc.legacyCount,
      retiredServerCount: retiredBefore,
      migrationNeededCount: neededBefore,
      ...(failedEntry ? { failedEntryId: failedEntry.id, failedEntryName: failedEntry.name } : {}),
      ...(detailMessage ? { message: detailMessage } : failedEntry ? { message: `${code}: entry "${failedEntry.name}" (${failedEntry.id})` } : {}),
    });

    let existingConnections: readonly EnvironmentNotesMigrationSshConnection[] = [];
    const needsSsh = doc.entries.some((entry) => decisionMap.get(entry.id)?.action === 'migrate-to-ssh');
    if (needsSsh) {
      if (!sshBridge) {
        const firstSshEntry = doc.entries.find((entry) => decisionMap.get(entry.id)?.action === 'migrate-to-ssh');
        return failMigration('ENVIRONMENT_NOTE_SSH_SERVICE_UNAVAILABLE', firstSshEntry);
      }
      try {
        existingConnections = await sshBridge.listConnections();
      } catch {
        const firstSshEntry = doc.entries.find((entry) => decisionMap.get(entry.id)?.action === 'migrate-to-ssh');
        return failMigration('ENVIRONMENT_NOTE_SSH_SERVICE_UNAVAILABLE', firstSshEntry);
      }
    }
    const plannedSshIds = new Set(existingConnections.map((c) => c.id));
    const existingEndpointIds = new Map<string, string>();
    for (const c of existingConnections) {
      const k = sshEndpointKey(c.host, c.port, c.user);
      if (!existingEndpointIds.has(k)) existingEndpointIds.set(k, c.id);
    }
    const plannedEndpointIds = new Map<string, string>();
    const sshPlans: Array<{ entry: EnvironmentNoteEntry; draft: EnvironmentNoteMigrationSshDraft }> = [];
    const reusedSshIds: string[] = [];

    // Pre-validate migration decisions and byte limits before touching disk or SSH so invalid inputs leave zero side effects.
    type PlannedMigrationEntry = {
      entry: EnvironmentNoteEntry;
      sourceEntry: EnvironmentNoteEntry;
      hasDecision: boolean;
    };
    let applied = 0;
    let deletedCount = 0;
    const plannedEntries: PlannedMigrationEntry[] = [];
    for (const entry of doc.entries) {
      const decision = decisionMap.get(entry.id);
      if (!decision) {
        plannedEntries.push({ entry, sourceEntry: entry, hasDecision: false });
        continue;
      }
      if (!MIGRATION_ACTIONS.has(decision.action)) {
        return failMigration('ENVIRONMENT_NOTE_INVALID', entry);
      }
      if (decision.action === 'keep' && entry.kind === 'server') {
        return failMigration('ENVIRONMENT_NOTE_SERVER_RETIRED', entry);
      }
      if (decision.action === 'delete') {
        applied += 1;
        deletedCount += 1;
        continue;
      }
      if (decision.action === 'migrate-to-ssh') {
        if (entry.kind !== 'server') {
          return failMigration('ENVIRONMENT_NOTE_INVALID', entry, 'migrate-to-ssh is only supported for retired server entries.');
        }
        const rawDraft = decision.sshDraft ?? parseServerSshCandidate(entry, existingConnections).suggestedDraft;
        if (!rawDraft || typeof rawDraft !== 'object') {
          return failMigration('ENVIRONMENT_NOTE_SSH_INVALID_DRAFT', entry);
        }
        // Reject inline secret keys on migration draft explicitly; credentials belong exclusively in SSH Connections.
        const rawDraftRecord = rawDraft as unknown as Record<string, unknown>;
        if ('privateKey' in rawDraftRecord || 'passphrase' in rawDraftRecord || 'keyFilePath' in rawDraftRecord) {
          return failMigration('ENVIRONMENT_NOTE_SECRET_REJECTED', entry);
        }
        let validLabel: string;
        let validHost: string;
        let validPort: number;
        let validUser: string;
        let validPurpose: string;
        let explicitId: string | undefined;
        try {
          validLabel = validateSshLabel(rawDraft.label);
          validHost = validateSshHost(rawDraft.host);
          validPort = validateSshPort(Number(rawDraft.port ?? 22));
          validUser = validateSshUser(rawDraft.user);
          validPurpose = validateSshPurpose(rawDraft.purpose ?? validLabel);
          if (typeof rawDraft.id === 'string' && rawDraft.id.trim().length > 0) {
            explicitId = validateSshId(rawDraft.id);
          }
        } catch (err) {
          return failMigration('ENVIRONMENT_NOTE_SSH_INVALID_DRAFT', entry, err instanceof Error ? err.message : undefined);
        }
        if ([validLabel, validHost, validUser, validPurpose].some((val) => containsSecret(val) || PRIVATE_KEY_OR_PASSWORD_RE.test(val))) {
          return failMigration('ENVIRONMENT_NOTE_SECRET_REJECTED', entry);
        }
        const endpointKey = sshEndpointKey(validHost, validPort, validUser);
        const matchedEndpointId = existingEndpointIds.get(endpointKey) ?? plannedEndpointIds.get(endpointKey);
        if (matchedEndpointId !== undefined) {
          reusedSshIds.push(matchedEndpointId);
        } else {
          let resolvedId: string;
          if (explicitId !== undefined) {
            if (plannedSshIds.has(explicitId)) {
              return failMigration('ENVIRONMENT_NOTE_CONFLICT', entry, `SSH connection id "${explicitId}" already exists or repeats in batch.`);
            }
            resolvedId = explicitId;
          } else {
            resolvedId = deriveSshId(validLabel, validHost, plannedSshIds);
          }
          plannedSshIds.add(resolvedId);
          plannedEndpointIds.set(endpointKey, resolvedId);
          sshPlans.push({
            entry,
            draft: { id: resolvedId, label: validLabel, host: validHost, port: validPort, user: validUser, purpose: validPurpose },
          });
        }
        applied += 1;
        continue;
      }
      if (
        decision.action === 'keep' &&
        entry.format === 'legacy' &&
        (entry.body.length > ENVIRONMENT_NOTE_MAX_BODY_CHARS ||
          entry.body.split('\n').length > ENVIRONMENT_NOTE_MAX_BODY_LINES)
      ) {
        return failMigration('ENVIRONMENT_NOTE_TOO_VERBOSE', entry);
      }
      // Security gate (pre-trim): reject any secret in the raw original entry BEFORE distill/clamp/trim can drop tail tokens.
      const preEntryTexts = [entry.name, entry.summary, entry.body, ...Object.values(entry.fields)];
      if (preEntryTexts.some((value) => containsSecret(value))) {
        return failMigration('ENVIRONMENT_NOTE_SECRET_REJECTED', entry);
      }
      const candidate = buildMigratedEntry(entry, decision, backupName);
      let migrated = candidate;
      if (decision.action === 'keep') {
        const secretTexts = [migrated.name, migrated.summary, migrated.body, ...Object.values(migrated.fields)];
        if (secretTexts.some((value) => containsSecret(value))) {
          return failMigration('ENVIRONMENT_NOTE_SECRET_REJECTED', entry);
        }
      } else {
        const fitted = fitMigratedEntryToBlockBytes(candidate);
        if (!fitted.ok) {
          return failMigration(fitted.code, entry);
        }
        migrated = fitted.entry;
      }
      const keepBytes = Buffer.byteLength(serializeV2Entry(migrated), 'utf8');
      if (keepBytes > ENVIRONMENT_NOTE_MAX_BLOCK_BYTES) {
        return failMigration(
          'ENVIRONMENT_NOTE_TOO_VERBOSE',
          entry,
          `ENVIRONMENT_NOTE_TOO_VERBOSE: formatted entry exceeds ${ENVIRONMENT_NOTE_MAX_BLOCK_BYTES} UTF-8 bytes (${keepBytes}) for "${entry.name}" (${entry.id}).`,
        );
      }
      plannedEntries.push({ entry: migrated, sourceEntry: entry, hasDecision: true });
      applied += 1;
    }

    const seenNextIds = new Map<string, PlannedMigrationEntry>();
    for (const planned of plannedEntries) {
      const existing = seenNextIds.get(planned.entry.id);
      if (existing) {
        const blamed = planned.hasDecision
          ? planned.sourceEntry
          : existing.hasDecision
            ? existing.sourceEntry
            : planned.sourceEntry;
        return failMigration(
          'ENVIRONMENT_NOTE_CONFLICT',
          blamed,
          `ENVIRONMENT_NOTE_CONFLICT: entry "${blamed.name}" (${blamed.id}) collides with target id "${planned.entry.id}".`,
        );
      }
      seenNextIds.set(planned.entry.id, planned);
    }
    const nextEntries = plannedEntries.map((item) => item.entry);

    const prevActiveCount = doc.entries.filter((entry) => entry.status === 'active').length;
    const nextActiveCount = nextEntries.filter((entry) => entry.status === 'active').length;
    if (nextActiveCount > ENVIRONMENT_NOTES_MAX_ACTIVE && nextActiveCount > prevActiveCount) {
      return failMigration('ENVIRONMENT_NOTE_ACTIVE_LIMIT');
    }

    const nextLegacyCount = nextEntries.filter((entry) => entry.format === 'legacy').length;
    const nextRetiredServerCount = nextEntries.filter((entry) => entry.kind === 'server').length;
    const nextMigrationNeededCount = nextEntries.filter((entry) => entry.format === 'legacy' || entry.kind === 'server').length;
    const nextText = serializeEnvironmentNotes({
      preamble: doc.preamble,
      entries: nextEntries,
      legacyCount: nextLegacyCount,
      retiredServerCount: nextRetiredServerCount,
      migrationNeededCount: nextMigrationNeededCount,
    });
    if (Buffer.byteLength(nextText, 'utf8') > ENVIRONMENT_NOTES_MAX_BYTES) {
      return failMigration('ENVIRONMENT_NOTES_TOO_LARGE');
    }

    // Fail-closed backup before mutating the authoritative notes file.
    const backupTemp = `${backupPath}.tmp-${randomUUID()}`;
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(backupTemp, current.text, 'utf8');
      await rename(backupTemp, backupPath);
    } catch {
      await unlink(backupTemp).catch(() => undefined);
      await unlink(backupPath).catch(() => undefined);
      return failMigration('ENVIRONMENT_NOTES_BACKUP_FAILED');
    }

    const createdSshIds: string[] = [];
    const rollbackSsh = async (): Promise<string[]> => {
      const rollbackErrors: string[] = [];
      for (let idx = createdSshIds.length - 1; idx >= 0; idx -= 1) {
        const sshId = createdSshIds[idx]!;
        try {
          await sshBridge?.deleteConnection?.(sshId);
        } catch (rollbackErr) {
          rollbackErrors.push(`${sshId}: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`);
        }
      }
      return rollbackErrors;
    };

    for (const plan of sshPlans) {
      try {
        const saved = await sshBridge!.createConnection(plan.draft);
        const savedId =
          typeof saved?.connection?.id === 'string' && saved.connection.id.length > 0
            ? saved.connection.id
            : (typeof saved?.id === 'string' && saved.id.length > 0 ? saved.id : plan.draft.id!);
        createdSshIds.push(savedId);
      } catch (err) {
        const rollbackErrors = await rollbackSsh();
        await unlink(backupPath).catch(() => undefined);
        const baseMsg = err instanceof Error ? err.message : undefined;
        const msg = rollbackErrors.length > 0
          ? `${baseMsg ?? 'SSH create failed'} (rollback failures: ${rollbackErrors.join('; ')})`
          : baseMsg;
        return failMigration('ENVIRONMENT_NOTE_SSH_CREATE_FAILED', plan.entry, msg);
      }
    }

    const written = await writeNotesFile(path, nextText);
    if (!written.available) {
      const rollbackErrors = await rollbackSsh();
      return {
        available: false,
        code: written.code,
        backupName,
        applied: 0,
        text: current.text,
        bytes: current.bytes,
        entries: doc.entries,
        preamble: doc.preamble,
        legacyCount: doc.legacyCount,
        retiredServerCount: retiredBefore,
        migrationNeededCount: neededBefore,
        ...(rollbackErrors.length > 0 ? { message: `Write failed (${written.code}); SSH rollback errors: ${rollbackErrors.join('; ')}` } : {}),
      };
    }

    const migratedSshIds = Array.from(new Set([...reusedSshIds, ...createdSshIds]));
    return {
      available: true,
      code: null,
      backupName,
      applied,
      text: written.text,
      bytes: written.bytes,
      entries: nextEntries,
      preamble: doc.preamble,
      legacyCount: nextLegacyCount,
      retiredServerCount: nextRetiredServerCount,
      migrationNeededCount: nextMigrationNeededCount,
      ...(migratedSshIds.length > 0 ? { migratedSshIds } : {}),
      ...(deletedCount > 0 ? { deletedCount } : {}),
    };
  });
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
