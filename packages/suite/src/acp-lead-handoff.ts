import {computeFullSha256, formatTranscriptHistory} from './acp-lead-prompt.js';
import type {AccountView, AcpConfigOptions, AcpContextUsage, AcpLeadSwitchAccountRequest, CodexSlot} from './acp-types.js';

type Message = Record<string, unknown>;

// A DSH conversation has one active thread and at most one parked Codex thread.
// Store a checkpoint, never a second transcript or an account identifier.
export interface HistoryCursor {
  count: number;
  digest: string;
}

export interface ParkedThread {
  slot: CodexSlot;
  thread: string;
  cwd: string;
  cursor: HistoryCursor;
  restore: AcpConfigOptions;
  usage?: AcpContextUsage;
}

export function isAccountTarget(view: AccountView | undefined, request: AcpLeadSwitchAccountRequest): boolean {
  if ((view?.codexSlot !== 'local' && view?.codexSlot !== 'second') ||
      !view.revision || view.revision !== request.revision ||
      request.carryContext !== true || request.slot === request.fromSlot ||
      (request.slot !== 'local' && request.slot !== 'second')) return false;
  const target = view.codexSlot === request.slot ? view : view.alternate;
  return target?.state === 'authenticated';
}

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

export function readCursor(raw: unknown): HistoryCursor | undefined {
  const value = asRecord(raw);
  if (typeof value?.count !== 'number' || !Number.isSafeInteger(value.count) || value.count < 1 ||
      typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest)) return;
  return {count:value.count, digest:value.digest};
}

export function readParkedThread(raw: unknown, active: CodexSlot): ParkedThread | undefined {
  const value = asRecord(raw);
  const cursor = readCursor(value?.cursor);
  if (!value || !cursor || (value.slot !== 'local' && value.slot !== 'second') || value.slot === active ||
      typeof value.thread !== 'string' || !value.thread || typeof value.cwd !== 'string' || !value.cwd) return;
  const restore = Object.fromEntries(Object.entries(asRecord(value.restore) ?? {})
    .filter(([, v]) => typeof v === 'string' || typeof v === 'boolean')) as AcpConfigOptions;
  const usage = asRecord(value.usage);
  return {
    slot:value.slot, thread:value.thread, cwd:value.cwd, cursor, restore,
    ...(typeof usage?.size === 'number' && usage.size > 0 && typeof usage.used === 'number' && usage.used >= 0
      ? {usage:{size:usage.size,used:usage.used,updatedAt:0}} : {}),
  };
}

function visible(message: Message): boolean {
  return message.role === 'user' || message.role === 'assistant';
}

function digest(message: Message): string {
  return computeFullSha256(typeof message.id === 'string' && message.id
    ? 'id:' + message.id : 'text:' + formatTranscriptHistory([message]));
}

/** Capture the last committed input. Its response is already in the source thread. */
export function historyCursor(messages: readonly Message[], steerId?: string): HistoryCursor | undefined {
  const prior = messages.filter(visible);
  const last = prior.at(-1);
  if (steerId) return {count:prior.length + 1, digest:digest({id:steerId})};
  if (last) return {count:prior.length, digest:digest(last)};
}

/** Only the switched thread uses this path. The live user message is sent separately. */
export function accountHistory(messages: readonly Message[], cursor?: HistoryCursor, usage?: AcpContextUsage): string {
  const prior = messages.filter(visible);
  let start = 0;
  if (cursor) {
    let at = cursor.count - 1;
    if (!prior[at] || digest(prior[at]) !== cursor.digest) {
      // Compaction can move an anchor. Only a unique surviving message ID is unambiguous.
      const matches = prior.flatMap((m, i) => m.id && digest(m) === cursor.digest ? [i] : []);
      at = matches.length === 1 ? matches[0] : -1;
    }
    if (at >= 0) {
      start = at + 1;
      while (prior[start]?.role === 'assistant') start++;
    }
  }
  // A character budget is an estimate. Reserve room for the current input, tools and response.
  // A fresh adapter has not reported its window yet: use the established replay bound.
  const budget = usage ? Math.max(0, Math.min(192_000, Math.floor((usage.size - usage.used) / 2))) : undefined;
  return formatTranscriptHistory(prior.slice(start), budget);
}
