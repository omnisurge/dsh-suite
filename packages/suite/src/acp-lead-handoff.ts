import {
  computeFullSha256, formatTranscriptHistory, isUnavailablePtcReset, type AcpBridgeCatalogSnapshot,
} from './acp-lead-prompt.js';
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

/** Only the switched thread uses this path. Current inputs are sent separately. */
export function accountHistory(
  messages: readonly Message[], cursor?: HistoryCursor, usage?: AcpContextUsage, catalog?: AcpBridgeCatalogSnapshot,
): string {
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
  // Resolve the cursor on the original sequence, even if it points at a suppressed notice.
  const replay = prior.slice(start);
  return formatTranscriptHistory(catalog ? replay.filter(m => !isUnavailablePtcReset(m, catalog)) : replay, budget);
}

interface LeadInputState {
  readonly historySynced: boolean;
  readonly lastSentMessageId: string | null;
  readonly accountReplay?: boolean;
  readonly cursor?: HistoryCursor;
  readonly replayUsage?: AcpContextUsage;
}

// Stop can leave adjacent user inputs with no intervening assistant. Read only the open
// step, ending at the captured request boundary (before any live steering messages).
export async function stepInputId(session: unknown, lastSeq: number | undefined): Promise<string | undefined> {
  const read = asRecord(session)?.readEvents;
  if (typeof read !== 'function' || lastSeq === undefined) return;
  let first: string | undefined;
  for (let end = lastSeq + 1; end > 0;) {
    const start = Math.max(0, end - 32);
    const events: readonly Message[] = await read.call(session, start, end);
    for (let i = events.length - 1; i >= 0; --i) {
      const event = events[i];
      if (event.type === 'step/start') return first;
      if (event.type === 'step/end' || event.type === 'turn/start' || event.type === 'turn/end') return;
      if (event.type !== 'user/message' || event.surfaceOp !== 'append') continue;
      const id = asRecord(event.data)?.id;
      first = typeof id === 'string' ? id : undefined;
    }
    end = start;
  }
}

function liveInputStart(messages: readonly Message[], state: LeadInputState, firstId?: string): number {
  if (firstId) {
    const index = messages.findIndex(m => m.role === 'user' && m.id === firstId);
    if (index >= 0) return index;
  }
  // Direct adapter calls can lack step events. Compaction may also replace the
  // last committed ID and all replies with one user-role checkpoint.
  if (state.historySynced && !state.accountReplay && state.lastSentMessageId) {
    for (let i = messages.length - 1; i >= 0; --i) {
      if (messages[i].id === state.lastSentMessageId) return i + 1;
    }
  }
  let legacyStart: number | undefined;
  let hasUser = false;
  for (let i = messages.length - 1; i >= 0; --i) {
    const message = messages[i];
    if (message.role === 'assistant') return i + 1;
    if (message.role !== 'user') continue;
    const kind = asRecord(message.source)?.kind;
    if (kind === 'compact-checkpoint') return i + 1;
    if (kind === 'user') hasUser = true;
    if (!kind) legacyStart ??= i;
  }
  // Old clients can supply an untagged transcript without any reply separator.
  return hasUser ? 0 : legacyStart ?? 0;
}

export function leadTurnInput(
  messages: readonly Message[], state: LeadInputState, catalog: AcpBridgeCatalogSnapshot, firstId?: string,
) {
  const start = liveInputStart(messages, state, firstId);
  const forward = (m: Message) => m.role !== 'system' && !isUnavailablePtcReset(m, catalog);
  const current = messages.slice(start).filter(m =>
    (state.accountReplay ? m.role === 'user' : m.role !== 'assistant') && forward(m));
  let history = '';
  if (state.accountReplay) {
    history = accountHistory(messages.slice(0, start), state.cursor, state.replayUsage, catalog);
  } else if (!state.historySynced) {
    history = formatTranscriptHistory(messages.slice(0, start).filter(forward));
  }
  return {history, current};
}
