import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { resolveSessionApprovalGate } from './approval-policy.js';
import type {
  AcpPermissionPolicyMode,
  AcpPendingPermissionView,
  AcpWaitingKind,
} from './acp-types.js';
import { sanitizeAcpDisplayText } from './acp-types.js';

export type AcpNormalizedActionKind =
  | 'read'
  | 'search'
  | 'fetch'
  | 'think'
  | 'edit'
  | 'move'
  | 'delete'
  | 'execute'
  | 'other';

export interface AcpPermissionEvaluation {
  readonly decision: 'allow' | 'reject' | 'wait';
  readonly kind: AcpNormalizedActionKind;
  readonly title: string;
  readonly detail: string;
  readonly targetPath?: string;
  readonly commandLine?: string;
  readonly hardguard: boolean;
  readonly hardguardReason?: string;
  readonly leadAgentEligible: boolean;
  readonly waitingKind?: AcpWaitingKind;
  readonly auditText: string;
  readonly allowOptionId: string | null;
  readonly rejectOptionId: string | null;
}

const READ_KINDS = new Set<AcpNormalizedActionKind>(['read', 'search', 'fetch', 'think']);
const WORKSPACE_MUTATE_KINDS = new Set<AcpNormalizedActionKind>(['edit', 'move']);

const SENSITIVE_HOME_REL_DIRS = ['.ssh', '.gnupg', '.aws', '.kube', '.dsh'];
const SENSITIVE_EXACT_NAMES = new Set([
  '.env',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
]);

const SENSITIVE_PATH_PATTERN =
  /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube|\.dsh|keychains?)(?:$|[\\/])|(?:^|[\\/])(?:\.netrc|\.npmrc|\.pypirc|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa)|[^\\/]+\.(?:pem|key|p12|pfx)|\.env(?:\.(?!example$|sample$|template$)[A-Za-z0-9._-]+)?)$|^\/(?:private\/)?etc\/(?:shadow|sudoers|passwd)(?:$|[\\/])/i;

const SENSITIVE_COMMAND_RE =
  /(?:~[\\/]|\/)(?:\.ssh|\.gnupg|\.aws|\.kube|\.dsh)(?:$|[\\/]|[\s"'=;/<>|&(){},])|(?:^|[\s"'=;/<>|&(){},])(?:security\s+find-(?:generic|internet)-password|\/(?:private\/)?etc\/(?:shadow|sudoers|passwd)|id_(?:rsa|ed25519|ecdsa|dsa)|\.git-credentials|\.netrc|\.npmrc|\.pypirc)(?:$|[\s"'/<>|&(){},])|(?:^|[\s"'=;/<>|&(){},])\.env(?:\.(?!example\b|sample\b|template\b)[A-Za-z0-9._-]+)?(?:$|[\s"'/<>|&(){},])/i;

const DYNAMIC_SHELL_PATH_RE = /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$\(|`|\$'/;

function asObject(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

/**
 * Walk path segments sequentially, tracking missing directory depth across `..` and
 * following symlink targets even when trailing targets are dangling (`ENOENT`), so
 * `symlink/../sibling`, `missing/../symlink`, and `dangling-link -> /outside/new` never fold lexically.
 */
function resolvePathRealSafeState(
  rawTarget: string,
  baseDir: string,
  depth = 0,
): { readonly path: string; readonly missingDepth: number } {
  const expanded = rawTarget.startsWith('~/') || rawTarget.startsWith('~\\')
    ? join(homedir(), rawTarget.slice(2))
    : rawTarget === '~'
      ? homedir()
      : rawTarget;
  let current: string;
  let remainder: string;
  let missingDepth = 0;

  if (isAbsolute(expanded)) {
    const parsed = parse(expanded);
    current = parsed.root;
    remainder = expanded.slice(parsed.root.length);
    try {
      current = realpathSync(current);
    } catch {
      current = resolve(current);
    }
  } else {
    if (depth === 0 && baseDir) {
      const baseState = resolvePathRealSafeState(resolve(baseDir), '/', depth + 1);
      current = baseState.path;
      missingDepth = baseState.missingDepth;
    } else {
      current = baseDir;
      try {
        current = realpathSync(current);
      } catch {
        current = resolve(current);
        missingDepth = 1;
      }
    }
    remainder = expanded;
  }

  const segments = remainder.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === '.') continue;
    if (seg === '..') {
      current = dirname(current);
      if (missingDepth > 0) {
        missingDepth -= 1;
      }
      if (missingDepth === 0) {
        try {
          current = realpathSync(current);
        } catch {
          missingDepth = 1;
        }
      }
      continue;
    }

    current = join(current, seg);
    if (missingDepth > 0) {
      missingDepth += 1;
      continue;
    }

    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        try {
          current = realpathSync(current);
        } catch {
          if (depth >= 24) {
            missingDepth += 1;
          } else {
            try {
              const linkTarget = readlinkSync(current);
              const nextState = resolvePathRealSafeState(linkTarget, dirname(current), depth + 1);
              current = nextState.path;
              missingDepth = nextState.missingDepth;
            } catch {
              missingDepth += 1;
            }
          }
        }
      } else {
        try {
          current = realpathSync(current);
        } catch {
          missingDepth += 1;
        }
      }
    } catch {
      missingDepth += 1;
    }
  }
  return { path: current, missingDepth };
}

export function resolvePathRealSafe(rawTarget: string, baseDir: string): string {
  return resolvePathRealSafeState(rawTarget, baseDir, 0).path;
}

export function isPathWithinWorkspace(targetRaw: string, cwd: string): boolean {
  const realCwd = resolvePathRealSafe(cwd, cwd);
  const realTarget = resolvePathRealSafe(targetRaw, cwd);
  const rel = relative(realCwd, realTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function detectSensitiveTarget(rawPath: string, baseDir: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (SENSITIVE_PATH_PATTERN.test(trimmed)) {
    return `Sensitive path detected: ${sanitizeAcpDisplayText(trimmed, 80)}`;
  }
  const resolved = resolvePathRealSafe(trimmed, baseDir);
  if (SENSITIVE_PATH_PATTERN.test(resolved)) {
    return `Sensitive resolved path detected: ${sanitizeAcpDisplayText(basename(resolved), 80)}`;
  }
  const home = resolvePathRealSafe(homedir(), baseDir);
  for (const dirName of SENSITIVE_HOME_REL_DIRS) {
    const sensRoot = resolve(home, dirName);
    const rel = relative(sensRoot, resolved);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      return `Sensitive home directory (~/${dirName}) protected by hard guardrail`;
    }
  }
  const base = basename(resolved).toLowerCase();
  if (SENSITIVE_EXACT_NAMES.has(base)) {
    return `Sensitive credential file (${base}) protected by hard guardrail`;
  }
  if (base.startsWith('.env.') && !/\.(example|sample|template)$/i.test(base)) {
    return `Environment secret file (${base}) protected by hard guardrail`;
  }
  return null;
}

export function extractTargetPaths(
  toolCall: Record<string, unknown> | null,
  rawInput: Record<string, unknown> | null,
): string[] {
  const out: string[] = [];
  const locations = Array.isArray(toolCall?.locations) ? toolCall.locations : [];
  for (const item of locations) {
    const rec = asObject(item);
    if (typeof rec?.path === 'string' && rec.path.trim()) {
      out.push(rec.path.trim());
    }
  }
  if (rawInput) {
    for (const key of ['path', 'file_path', 'filePath', 'target_path', 'targetPath', 'source', 'destination', 'dest', 'cwd', 'directory']) {
      const val = rawInput[key];
      if (typeof val === 'string' && val.trim()) {
        out.push(val.trim());
      }
    }
    if (Array.isArray(rawInput.paths)) {
      for (const p of rawInput.paths) {
        if (typeof p === 'string' && p.trim()) out.push(p.trim());
      }
    }
  }
  return [...new Set(out)];
}

function findFirstCommaBraceGroup(
  text: string,
): { readonly start: number; readonly end: number; readonly alts: string[] } | null {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;
    let depth = 1;
    let hasTopComma = false;
    let partStart = i + 1;
    const alts: string[] = [];
    for (let j = i + 1; j < text.length; j += 1) {
      const ch = text[j];
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          if (hasTopComma) {
            alts.push(text.slice(partStart, j));
            return { start: i, end: j, alts };
          }
          break;
        }
      } else if (ch === ',' && depth === 1) {
        hasTopComma = true;
        alts.push(text.slice(partStart, j));
        partStart = j + 1;
      }
    }
  }
  return null;
}

function expandBraceTokens(token: string): { readonly tokens: string[]; readonly truncated: boolean } {
  const results = new Set<string>();
  const queue: string[] = [token];
  let truncated = false;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const group = findFirstCommaBraceGroup(cur);
    if (!group) {
      if (cur !== token && cur) results.add(cur);
      continue;
    }
    const prefix = cur.slice(0, group.start);
    const suffix = cur.slice(group.end + 1);
    for (const alt of group.alts) {
      const expanded = `${prefix}${alt}${suffix}`;
      if (!findFirstCommaBraceGroup(expanded)) {
        if (expanded) {
          results.add(expanded);
          if (results.size >= 256) {
            truncated = true;
            return { tokens: [...results], truncated };
          }
        }
        continue;
      }
      if (results.size + queue.length < 64) {
        queue.push(expanded);
      } else {
        truncated = true;
        return { tokens: [...results], truncated };
      }
    }
  }
  return { tokens: [...results], truncated };
}

function extractCommandTokens(commandLine: string): { readonly tokens: string[]; readonly braceTruncated: boolean } {
  const outer = commandLine.match(/(?:[^\s<>|&;()]+)+/g) ?? [];
  const out: string[] = [];
  let braceTruncated = false;
  for (const rawTok of outer) {
    const unquoted = rawTok.replace(/['"]/g, '');
    if (!unquoted) continue;
    for (const part of unquoted.split(/[\s<>|&;()]+/)) {
      if (!part) continue;
      const variants = [part];
      if (part.includes('\\')) {
        const unescaped = part.replace(/\\(.)/g, '$1');
        if (unescaped && unescaped !== part) {
          variants.push(unescaped);
        }
      }
      for (const variant of variants) {
        out.push(variant);
        if (variant.includes('{') && variant.includes('}') && variant.includes(',')) {
          const { tokens, truncated } = expandBraceTokens(variant);
          if (truncated) braceTruncated = true;
          for (const expanded of tokens) {
            out.push(expanded);
          }
        }
      }
    }
  }
  return { tokens: out, braceTruncated };
}

function commandMayEscapeWorkspace(commandLine: string, cwd: string): { escaped: boolean; sensitiveReason: string | null } {
  if (SENSITIVE_COMMAND_RE.test(commandLine)) {
    return { escaped: true, sensitiveReason: 'Command references protected credential store or sensitive directory' };
  }
  if (DYNAMIC_SHELL_PATH_RE.test(commandLine)) {
    return { escaped: true, sensitiveReason: 'Dynamic shell variable or subshell path expansion requires manual confirmation' };
  }
  const { tokens, braceTruncated } = extractCommandTokens(commandLine);
  if (braceTruncated) {
    return { escaped: true, sensitiveReason: 'Complex shell brace expansion requires manual confirmation' };
  }
  for (const token of tokens) {
    const candidates: string[] = [];
    const pushWithFileScheme = (val: string) => {
      if (!val) return;
      candidates.push(val);
      if (/^file:\/\//i.test(val)) {
        const localPath = val.replace(/^file:\/\/(?:localhost)?/i, '');
        if (localPath) {
          candidates.push(localPath);
          try {
            const decoded = decodeURIComponent(localPath);
            if (decoded && decoded !== localPath) candidates.push(decoded);
          } catch {
            // Preserve literal localPath if percent-encoding is malformed.
          }
        }
      }
    };
    pushWithFileScheme(token);
    if (token.includes('=')) {
      pushWithFileScheme(token.slice(token.indexOf('=') + 1));
    }
    if (/^-[A-Za-z]/.test(token)) {
      const maxPrefix = Math.min(token.length - 1, 8);
      for (let i = 2; i <= maxPrefix; i += 1) {
        pushWithFileScheme(token.slice(i));
      }
      const clusteredTail = /^-[A-Za-z]+((?:\/|~|\.\.|\.).*)$/.exec(token);
      if (clusteredTail?.[1]) {
        pushWithFileScheme(clusteredTail[1]);
      }
    }
    for (const rhs of candidates) {
      if (!rhs) continue;
      const isUrl = /^(?!file:\/\/)[A-Za-z][A-Za-z0-9+.-]*:\/\//i.test(rhs);
      const base = basename(rhs).toLowerCase();
      if (
        SENSITIVE_PATH_PATTERN.test(rhs) ||
        SENSITIVE_EXACT_NAMES.has(base) ||
        /^\.env(?:\.|$)/i.test(base)
      ) {
        const sens = detectSensitiveTarget(rhs, cwd);
        if (sens) return { escaped: true, sensitiveReason: sens };
      }
      const looksLikePath =
        !isUrl &&
        (rhs.startsWith('/') ||
          rhs.startsWith('~/') ||
          rhs.startsWith('~\\') ||
          rhs === '~' ||
          rhs.startsWith('./') ||
          rhs.startsWith('.\\') ||
          rhs.startsWith('../') ||
          rhs.startsWith('..\\') ||
          rhs.includes('/../') ||
          rhs.includes('\\..\\') ||
          rhs.endsWith('/..') ||
          rhs.endsWith('\\..') ||
          rhs === '..' ||
          rhs.includes('/') ||
          rhs.includes('\\') ||
          !rhs.startsWith('-'));
      if (looksLikePath) {
        const sens = detectSensitiveTarget(rhs, cwd);
        if (sens) return { escaped: true, sensitiveReason: sens };
        if (!isPathWithinWorkspace(rhs, cwd)) {
          return { escaped: true, sensitiveReason: null };
        }
      }
    }
  }
  return { escaped: false, sensitiveReason: null };
}

export function normalizeAcpActionKind(
  toolCall: Record<string, unknown> | null,
  rawInput: Record<string, unknown> | null,
  commandLine: string,
): AcpNormalizedActionKind {
  if (commandLine) return 'execute';
  const rawKind = typeof toolCall?.kind === 'string' ? toolCall.kind.toLowerCase().trim() : '';
  switch (rawKind) {
    case 'read':
    case 'search':
    case 'fetch':
    case 'think':
    case 'edit':
    case 'move':
    case 'delete':
    case 'execute':
      return rawKind;
    default:
      break;
  }
  const title = typeof toolCall?.title === 'string' ? toolCall.title.toLowerCase() : '';
  if (/\b(run|exec|shell|bash|zsh|command|terminal)\b/.test(title) || rawInput?.command !== undefined) {
    return 'execute';
  }
  if (/\b(delete|remove|rm|unlink)\b/.test(title)) return 'delete';
  if (/\b(write|edit|patch|create|modify)\b/.test(title)) return 'edit';
  if (/\b(move|rename|mv)\b/.test(title)) return 'move';
  return 'other';
}

function selectOptionIds(rawOptions: unknown): { allowOptionId: string | null; rejectOptionId: string | null } {
  const options = Array.isArray(rawOptions) ? rawOptions.map(asObject).filter((o): o is Record<string, unknown> => o !== null) : [];
  let allowOnce: string | null = null;
  let allowAlways: string | null = null;
  let rejectOnce: string | null = null;
  let rejectAlways: string | null = null;

  for (const opt of options) {
    const id = typeof opt.optionId === 'string' ? opt.optionId : (typeof opt.id === 'string' ? opt.id : '');
    const kind = typeof opt.kind === 'string' ? opt.kind : '';
    if (!id) continue;
    if (kind === 'allow_once' && !allowOnce) allowOnce = id;
    else if (kind === 'allow_always' && !allowAlways) allowAlways = id;
    else if (kind === 'reject_once' && !rejectOnce) rejectOnce = id;
    else if (kind === 'reject_always' && !rejectAlways) rejectAlways = id;
  }
  return {
    allowOptionId: allowOnce ?? allowAlways,
    rejectOptionId: rejectOnce ?? rejectAlways,
  };
}

/**
 * Resolve main session effective policy mode using the official approval gate and sandbox policy.
 * Always fails closed to `'read-only'` when services or session metadata are unavailable.
 */
export function resolveMainSessionPermissionMode(
  ctx: Context,
  session: unknown,
): AcpPermissionPolicyMode {
  const gate = resolveSessionApprovalGate(ctx, session);
  if (gate.kind === 'allow-full-access') {
    return 'full-access';
  }
  if (gate.kind !== 'ask') {
    return 'read-only';
  }
  const sandboxPolicy = ctx.get('sandboxPolicy' as never) as
    | { resolve?: (input: { session: unknown }) => { mode?: string } | undefined }
    | undefined;
  if (!sandboxPolicy || typeof sandboxPolicy.resolve !== 'function') {
    return 'read-only';
  }
  try {
    const resolved = sandboxPolicy.resolve({ session });
    const mode = resolved?.mode;
    if (mode === 'read-only' || !mode) return 'read-only';
    return 'workspace-write';
  } catch {
    return 'read-only';
  }
}

export function evaluateAcpPermissionRequest(input: {
  readonly policyMode: AcpPermissionPolicyMode;
  readonly cwd: string;
  readonly leadAgentAutoApproveWorkspace: boolean;
  readonly params: Record<string, unknown>;
}): AcpPermissionEvaluation {
  const toolCall = asObject(input.params.toolCall);
  const rawInput = asObject(toolCall?.rawInput);
  const rawCommand = (
    typeof rawInput?.command === 'string'
      ? rawInput.command
      : typeof rawInput?.cmd === 'string'
        ? rawInput.cmd
        : typeof rawInput?.script === 'string'
          ? rawInput.script
          : ''
  ).replace(/[\r\n\u0000]/g, ' ').trim();
  const commandLine = sanitizeAcpDisplayText(rawCommand, 220);
  const kind = normalizeAcpActionKind(toolCall, rawInput, rawCommand);
  const paths = extractTargetPaths(toolCall, rawInput);
  const primaryPath = paths[0];
  const { allowOptionId, rejectOptionId } = selectOptionIds(input.params.options);

  const rawTitle = sanitizeAcpDisplayText(toolCall?.title, 96) || (commandLine ? commandLine : kind);
  const title = rawTitle || 'External ACP action';
  const detail = primaryPath
    ? sanitizeAcpDisplayText(primaryPath, 140)
    : commandLine
      ? commandLine
      : sanitizeAcpDisplayText(JSON.stringify(rawInput ?? {}), 140) || kind;

  let sensitiveReason: string | null = null;
  let outsideWorkspace = false;
  for (const p of paths) {
    const sens = detectSensitiveTarget(p, input.cwd);
    if (sens) {
      sensitiveReason = sens;
      break;
    }
    if (!isPathWithinWorkspace(p, input.cwd)) {
      outsideWorkspace = true;
    }
  }

  if (!sensitiveReason && rawCommand) {
    const cmdCheck = commandMayEscapeWorkspace(rawCommand, input.cwd);
    if (cmdCheck.sensitiveReason) sensitiveReason = cmdCheck.sensitiveReason;
    if (cmdCheck.escaped) outsideWorkspace = true;
  }

  // 1. Main session allows full access -> auto-allow + audit entry
  if (input.policyMode === 'full-access') {
    return {
      decision: 'allow',
      kind,
      title,
      detail,
      ...(primaryPath ? { targetPath: primaryPath } : {}),
      ...(commandLine ? { commandLine } : {}),
      hardguard: false,
      leadAgentEligible: false,
      auditText: `自动放行（主会话完整权限）: ${title}`,
      allowOptionId,
      rejectOptionId,
    };
  }

  // 2. Main session is read-only / unavailable -> read-only within non-sensitive bounds
  if (input.policyMode === 'read-only') {
    const readSafe =
      READ_KINDS.has(kind) &&
      !sensitiveReason &&
      (kind === 'fetch' || kind === 'think' || !outsideWorkspace);
    if (readSafe) {
      return {
        decision: 'allow',
        kind,
        title,
        detail,
        ...(primaryPath ? { targetPath: primaryPath } : {}),
        hardguard: false,
        leadAgentEligible: false,
        auditText: `只读放行: ${title}`,
        allowOptionId,
        rejectOptionId,
      };
    }
    return {
      decision: 'reject',
      kind,
      title,
      detail,
      ...(primaryPath ? { targetPath: primaryPath } : {}),
      ...(commandLine ? { commandLine } : {}),
      hardguard: Boolean(sensitiveReason || outsideWorkspace),
      ...(sensitiveReason ? { hardguardReason: sensitiveReason } : {}),
      leadAgentEligible: false,
      auditText: `已拒绝（只读模式）: ${title}`,
      allowOptionId,
      rejectOptionId,
    };
  }

  // 3. Workspace-write mode:
  // Hardguard check first: ANY sensitive target OR non-read action outside workspace must require human click only.
  const outsideNonRead = outsideWorkspace && !READ_KINDS.has(kind);
  const hardguard = Boolean(sensitiveReason || outsideNonRead);
  const hardguardReason = sensitiveReason
    ?? (outsideNonRead ? '目标路径位于工作区外，需人工点击确认后方可放行' : undefined);

  if (hardguard) {
    return {
      decision: 'wait',
      kind,
      title,
      detail,
      ...(primaryPath ? { targetPath: primaryPath } : {}),
      ...(commandLine ? { commandLine } : {}),
      hardguard: true,
      hardguardReason,
      leadAgentEligible: false,
      waitingKind: 'hardguard',
      auditText: `触发硬护栏等待人工确认: ${title}`,
      allowOptionId,
      rejectOptionId,
    };
  }

  // In-workspace non-sensitive reads, edits, and moves auto-allow cleanly.
  if (!outsideWorkspace && (READ_KINDS.has(kind) || WORKSPACE_MUTATE_KINDS.has(kind))) {
    return {
      decision: 'allow',
      kind,
      title,
      detail,
      ...(primaryPath ? { targetPath: primaryPath } : {}),
      hardguard: false,
      leadAgentEligible: false,
      auditText: `工作区自动放行 (${kind}): ${title}`,
      allowOptionId,
      rejectOptionId,
    };
  }

  // Shell execution, delete, unknown actions, or non-sensitive outside-workspace reads enter waiting.
  const assistantEligible = input.leadAgentAutoApproveWorkspace && !outsideWorkspace;
  const waitingKind: AcpWaitingKind = assistantEligible ? 'assistant' : 'manual';
  return {
    decision: 'wait',
    kind,
    title,
    detail,
    ...(primaryPath ? { targetPath: primaryPath } : {}),
    ...(commandLine ? { commandLine } : {}),
    hardguard: false,
    leadAgentEligible: assistantEligible,
    waitingKind,
    auditText: assistantEligible
      ? `等待审批（允许主助手代审或人工点击）: ${title}`
      : `等待人工审批: ${title}`,
    allowOptionId,
    rejectOptionId,
  };
}

/**
 * Single-resolution latch for pending ACP permission requests.
 * Checks settlement synchronously before any async boundary so concurrent human/assistant calls cannot double-resolve.
 */
export class AcpPermissionLatch {
  private settled = false;
  settledBy: 'human' | 'assistant' | 'cancel' | null = null;
  readonly view: AcpPendingPermissionView;

  constructor(
    readonly requestId: string,
    private readonly evaluation: AcpPermissionEvaluation,
    private readonly resolver: (outcome: {
      readonly allow: boolean;
      readonly optionId: string | null;
      readonly actor: 'human' | 'assistant' | 'cancel';
      readonly reason?: string;
    }) => void,
    createdAt: number,
  ) {
    this.view = {
      requestId,
      kind: evaluation.kind,
      title: evaluation.title,
      detail: evaluation.detail,
      ...(evaluation.targetPath ? { targetPath: evaluation.targetPath } : {}),
      ...(evaluation.commandLine ? { commandLine: evaluation.commandLine } : {}),
      hardguard: evaluation.hardguard,
      ...(evaluation.hardguardReason ? { hardguardReason: evaluation.hardguardReason } : {}),
      leadAgentEligible: evaluation.leadAgentEligible,
      waitingKind: evaluation.waitingKind ?? 'manual',
      createdAt,
    };
  }

  get isSettled(): boolean {
    return this.settled;
  }

  decide(
    actor: 'human' | 'assistant',
    allow: boolean,
    reason?: string,
  ): { readonly ok: true; readonly actor: 'human' | 'assistant' } | { readonly ok: false; readonly code: string; readonly message: string } {
    if (this.settled) {
      return {
        ok: false,
        code: 'ACP_PERMISSION_ALREADY_RESOLVED',
        message: 'Permission request has already been resolved.',
      };
    }
    if (actor === 'assistant' && (this.evaluation.hardguard || !this.evaluation.leadAgentEligible)) {
      return {
        ok: false,
        code: 'ACP_PERMISSION_HUMAN_ONLY',
        message: this.evaluation.hardguardReason
          ?? 'This ACP permission request requires explicit human confirmation on the card.',
      };
    }
    this.settled = true;
    this.settledBy = actor;
    const optionId = allow ? this.evaluation.allowOptionId : this.evaluation.rejectOptionId;
    this.resolver({ allow, optionId, actor, ...(reason ? { reason } : {}) });
    return { ok: true, actor };
  }

  cancel(reason?: string): boolean {
    if (this.settled) return false;
    this.settled = true;
    this.settledBy = 'cancel';
    this.resolver({
      allow: false,
      // ACP cancellation is not a selection: a cancelled permission must answer
      // { outcome: 'cancelled' }, never { outcome: 'selected', optionId }.
      optionId: null,
      actor: 'cancel',
      ...(reason ? { reason } : {}),
    });
    return true;
  }
}
