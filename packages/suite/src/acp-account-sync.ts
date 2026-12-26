import type { AccountDetails, AccountFrame, AccountView, CodexSlot } from './acp-types.js';

const IDLE_MS = 300_000;
const ACTIVE_MS = 120_000;
const COALESCE_MS = 30_000;
const SLOTS: CodexSlot[] = ['local', 'second'];

interface SlotState {
  details: AccountDetails;
  started: number;
  retry: boolean;
  due: number;
}

function reconcile(current: AccountDetails, prior?: AccountDetails): AccountDetails {
  if (current.state === 'unauthenticated' || current.quota === 'unsupported') return current;
  if (current.state === 'authenticated' && current.quota === 'ready') {
    return {...current, lastSuccessAt:current.checkedAt};
  }
  // Never send old balances as current meters, or revive the previous login's identity/actions.
  const failure: AccountDetails = {...current, meters:[], quota:current.state === 'unknown' ? 'failed' : current.quota};
  if (!prior?.lastSuccessAt || (current.state === 'authenticated' && current.email !== prior.email)) return failure;
  return {...failure, lastSuccessAt:prior.lastSuccessAt, staleMeters:prior.staleMeters ?? prior.meters};
}

/** One per profile. The clock owns reads, subscribers only keep the most recent snapshot. */
export function createAccountSync(read: (slots: Set<CodexSlot>, foreground: boolean) => Promise<AccountFrame>) {
  const states = new Map<CodexSlot, SlotState>();
  const turns = {local:new Set<string>(), second:new Set<string>()};
  const pendingHints = new Map<CodexSlot,number>();
  const lastHintCheck = new Map<CodexSlot,number>();
  const listeners = new Set<() => void>();
  let latest: AccountFrame | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false, disposed = false;
  let fallback = Infinity;
  let pausedUntil = 0;
  let generation = 0;
  let checking: Promise<void> | undefined;

  function emit(frame: AccountFrame) {
    latest = frame;
    for (const wake of listeners) wake();
    return frame;
  }

  function due(slot: CodexSlot, foreground = false) {
    const state = states.get(slot);
    if (!state) return fallback;
    const {details,started, due} = state;
    if (details.state === 'unauthenticated' || details.quota === 'unsupported') return Infinity;
    const period = turns[slot].size ? ACTIVE_MS : IDLE_MS;
    // Focus, reconnect and drawer-open share a catch-up budget. A server cooldown always wins.
    const catchUp = foreground && (details.quota === 'failed' || details.quota === 'unavailable')
      ? details.checkedAt + COALESCE_MS : Infinity;
    return Math.max(details.retryAt ?? 0, Math.min(due, started + period, catchUp, pendingHints.get(slot) ?? Infinity));
  }

  function schedule() {
    clearTimeout(timer);
    if (!started || disposed || checking) return;
    const next = Math.max(pausedUntil, Math.min(...SLOTS.map(slot => due(slot))));
    if (!Number.isFinite(next)) return;
    // Compare wall time after suspension even on platforms whose timer clock pauses in sleep.
    timer = setTimeout(() => void check(false), Math.min(15_000, Math.max(0, next - Date.now())));
    timer.unref?.();
  }

  async function check(foreground: boolean) {
    if (disposed || checking) return checking;
    const now = Date.now();
    const slots = new Set(SLOTS.filter(slot => now >= pausedUntil && (due(slot,foreground) <= now || (foreground && !latest))));
    if (!slots.size) { schedule(); return; }
    const epoch = generation;
    checking = read(slots, false).then(frame => {
      if (disposed || generation !== epoch) return;
      if (frame.kind === 'result' && !frame.view.codexSlot) {
        // A manual single-account read may have been in flight. Never retain or repeat it.
        states.clear();
        fallback = Infinity;
        emit({kind:'error',code:'unsupported'});
        return;
      }
      if (frame.kind !== 'error') return;
      if (frame.code === 'busy' || frame.code === 'cancelled') {
        // An exclusive operation owns the assistant. Preserve the snapshot and retry once it settles.
        pausedUntil = Date.now() + COALESCE_MS;
        if (!latest) emit(frame);
        return;
      }
      if (frame.code === 'unsupported' || frame.code === 'credentials') {
        fallback = Infinity;
        states.clear();
      } else if (latest?.kind === 'result' && latest.view.codexSlot) {
        const failed: AccountDetails = {state:'unknown',actions:['read'],quota:'failed',meters:[],checkedAt:Date.now()};
        publish({...failed,codexSlot:latest.view.codexSlot,alternate:latest.view.alternate ? failed : undefined},now,slots);
        return;
      } else {
        fallback = Date.now() + IDLE_MS;
      }
      emit(frame);
    }).finally(() => {
      checking = undefined;
      schedule();
    });
    await checking;
  }

  function publish(view: AccountView, time: number, slots: Set<CodexSlot>, changed?: CodexSlot) {
    const {codexSlot,alternate,revision,...primary} = view;
    if (!codexSlot || disposed) return {kind:'result' as const,view};
    fallback = Infinity;
    pausedUntil = 0;
    for (const slot of slots) {
      const raw = slot === codexSlot ? primary : alternate;
      if (!raw || raw.state === 'unauthenticated' || changed === slot) {
        pendingHints.delete(slot);
        lastHintCheck.delete(slot);
      } else if ((pendingHints.get(slot) ?? Infinity) <= time) {
        pendingHints.delete(slot);
        lastHintCheck.set(slot,time);
      }
      if (!raw) { states.delete(slot); continue; }
      const prev = changed === slot ? undefined : states.get(slot);
      const details = reconcile(raw,prev?.details);
      const retry = !prev?.retry && (details.quota === 'failed' || details.quota === 'unavailable');
      const reset = (details.staleMeters ?? details.meters).flatMap(m => m.resetsAt && m.resetsAt > time ? [m.resetsAt] : []);
      const due = Math.min(...reset, retry ? details.checkedAt + COALESCE_MS : Infinity);
      states.set(slot,{details,started:time,retry,due});
    }
    const other = states.get(codexSlot === 'local' ? 'second' : 'local')?.details;
    schedule();
    return emit({kind:'result',view:{
      ...(states.get(codexSlot)?.details ?? primary), codexSlot, revision, ...(other ? {alternate:other} : {}),
    }});
  }

  async function* watch(signal?: AbortSignal): AsyncGenerator<AccountFrame> {
    if (signal?.aborted || disposed) return;
    await check(true);
    let sent: AccountFrame | undefined;
    while (!disposed && !signal?.aborted) {
      if (latest && sent !== latest) {
        sent = latest;
        yield sent;
        if (sent.kind === 'error' && sent.code === 'unsupported') return;
      } else {
        await new Promise<void>(resolve => {
          const wake = () => {
            listeners.delete(wake);
            signal?.removeEventListener('abort',wake);
            resolve();
          };
          listeners.add(wake);
          signal?.addEventListener('abort',wake,{once:true});
        });
      }
    }
  }

  return {
    watch, publish,
    cached: (slot: CodexSlot) => states.get(slot)?.details,
    start() {
      if (started || disposed) return;
      started = true;
      fallback = Date.now();
      schedule();
    },
    notify(slot: CodexSlot) {
      const state = states.get(slot);
      if (disposed || !state || state.details.state === 'unauthenticated' || pendingHints.has(slot)) return;
      // Only a live conversation connection can signal this. Query connections never subscribe.
      const last = lastHintCheck.get(slot) ?? -Infinity;
      pendingHints.set(slot, Math.max(Date.now(),last + COALESCE_MS));
      schedule();
    },
    turn(slot: CodexSlot, sessionId: string, active: boolean) {
      if (disposed) return;
      if (active) turns[slot].add(sessionId);
      else if (turns[slot].delete(sessionId)) {
        const state = states.get(slot);
        if (state) state.due = Math.min(state.due,state.started + COALESCE_MS);
      }
      schedule();
    },
    invalidate(slot?: CodexSlot) {
      generation++;
      for (const side of slot ? [slot] : SLOTS) {
        states.delete(side);
        pendingHints.delete(side);
        lastHintCheck.delete(side);
      }
      emit({kind:'error',code:'stale'});
      fallback = Date.now();
      pausedUntil = 0;
      schedule();
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      states.clear();
      latest = undefined;
      for (const wake of listeners) wake();
      for (const slot of SLOTS) turns[slot].clear();
    },
  };
}
