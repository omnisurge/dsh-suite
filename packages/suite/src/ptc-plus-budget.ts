// One synchronous budget per host. No history reads or timed releases. The 32 MiB
// synthetic JSONL fixture sampled 66–67 MiB for one seed. These trial weights
// cannot bound giant single events, external buffers or other native allocations.

import {getHeapStatistics} from 'node:v8';

const MIB = 1024 * 1024;

export const FORK_BUDGET_REASONS = Object.freeze({
  CONCURRENCY: 'FORK_BUDGET_CONCURRENCY',
  HEAP_HEADROOM: 'FORK_BUDGET_HEAP_HEADROOM',
  UNAVAILABLE: 'FORK_BUDGET_UNAVAILABLE',
} as const);

export type ForkBudgetReason = (typeof FORK_BUDGET_REASONS)[keyof typeof FORK_BUDGET_REASONS];

export interface ForkHeapSample {
  usedBytes: number;
  limitBytes: number;
  availableBytes?: number;
}

export interface ForkBudgetOptions {
  maxConcurrent?: number;
  floorBytes?: number;
  estimateBytes?: (session: unknown) => number;
  readHeap?: () => ForkHeapSample;
}

export interface ForkBudgetStats {
  activeCount: number;
  reservedBytes: number;
  admitted: number;
  rejected: number;
}

export type ForkBudgetTicket =
  | {ok: true; release: () => void}
  | {ok: false; reason: ForkBudgetReason};

export interface ForkBudget {
  tryReserve(session: unknown): ForkBudgetTicket;
  stats(): ForkBudgetStats;
}

export function createForkBudget(options: ForkBudgetOptions = {}): ForkBudget {
  const maxConcurrent = options.maxConcurrent ?? 1;
  const floorBytes = options.floorBytes ?? 256 * MIB;
  const estimateBytes = options.estimateBytes;
  const readHeap = options.readHeap ?? (() => {
    const s = getHeapStatistics();
    return {usedBytes: s.used_heap_size, limitBytes: s.heap_size_limit, availableBytes: s.total_available_size};
  });
  const active = new Set<symbol>();
  let reservedBytes = 0, admitted = 0, rejected = 0;

  function stats(): ForkBudgetStats { return {activeCount: active.size, reservedBytes, admitted, rejected}; }

  function tryReserve(session: unknown): ForkBudgetTicket {
    const fail = (reason: ForkBudgetReason): ForkBudgetTicket => { rejected += 1; return {ok: false, reason}; };
    if (active.size >= maxConcurrent) return fail(FORK_BUDGET_REASONS.CONCURRENCY);
    let cost: number;
    try {
      const seq = (session as {seq?: unknown} | null | undefined)?.seq;
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return fail(FORK_BUDGET_REASONS.UNAVAILABLE);
      cost = estimateBytes ? estimateBytes(session) : 72 * MIB + 8 * 1024 * seq;
    } catch { return fail(FORK_BUDGET_REASONS.UNAVAILABLE); }
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) return fail(FORK_BUDGET_REASONS.UNAVAILABLE);
    cost = Math.ceil(cost);
    let available: number;
    try { const h = readHeap(); available = Math.min(h.limitBytes - h.usedBytes, h.availableBytes ?? Infinity); }
    catch { return fail(FORK_BUDGET_REASONS.UNAVAILABLE); }
    if (!Number.isFinite(available)) return fail(FORK_BUDGET_REASONS.UNAVAILABLE);
    if (available - reservedBytes - cost < floorBytes) return fail(FORK_BUDGET_REASONS.HEAP_HEADROOM);
    const record = Symbol();
    active.add(record); reservedBytes += cost; admitted += 1;
    const release = () => { if (active.delete(record)) reservedBytes -= cost; };
    return {ok: true, release};
  }

  return {tryReserve, stats};
}
