/** ADR-100 / ADR-128: one owner of summary budget hook and L3 region prefix escape. */
import { createHash } from 'node:crypto';
import { coverageSnapshot } from './compaction-budget-status.js';
import type { TargetCoverage } from './compaction-budget-status.js';
import type { ComponentEffectSnapshot } from './types.js';

import type { Context } from '@deepseek-ai/cordis';
import { runBudgetSummary } from './compaction-budget-core.js';
import type { BudgetMessage, BudgetPhysicalOverflow, BudgetPolicy, BudgetTokenMeter, computeObservedCalibrationRatio } from './compaction-budget-core.js';
import { Config, parseBudgetPolicy, snapshotBudgetPolicy, registerBudgetSettingsTool, installBudgetSettingsGuard } from './compaction-budget-settings.js';
import type { BudgetSettingsLike } from './compaction-budget-settings.js';
import { verifySettingsSdkProof } from './compaction-budget-provenance.js';
import type { CompactionBudgetConfig } from './compaction-budget-settings.js';
export { Config, DEFAULT_POLICY, parseBudgetPolicy } from './compaction-budget-settings.js';
export type { CompactionBudgetConfig } from './compaction-budget-settings.js';
import { isVerifiedSdkProof, verifyInstalledSdkProof } from './compaction-budget-provenance.js';
import type { SdkEvidenceContext, SdkProof } from './compaction-budget-provenance.js';
export { verifyInstalledSdkProof } from './compaction-budget-provenance.js';

export const NAME = 'omnisurge-compaction-budget';
export const inject = ['agentPresets', 'agents', 'pluginPackages', 'profileContext', 'settings'] as const;
const MARKER = Symbol.for('omnisurge.compaction-budget.owner.v1');
export const METHOD_PINS = Object.freeze({
  summarize: '3554bfe576defb0522e5674602c5c8539c79e97f8ebe67c25b0fc3e84e7b8d96',
  compactIfNeeded: 'e636f930c50bcb06d280923ff970acde8645921826d6ea6ce07a8a8301736d4d',
  compactNow: '5c34231543f1d21c8e77404aae5f1b0bca4fbbce0514f8ae7fd6cb3bf7a4240a',
  compactRegion: 'a247e99c98e56c0236fae5eaa00a2de25f2bff26f8069fb8f637b759cf5a4efa',
});
interface MethodDescriptor extends PropertyDescriptor { value: (...args: unknown[]) => unknown }
export interface HookReceipt { status: string; dispose?: () => void }
interface HookRecord {
  readonly owner: object;
  readonly active: boolean;
  readonly installed: PropertyDescriptor;
  readonly installedRegion: PropertyDescriptor;
  dispose(): void;
}
/** This registry owns the actual hook resources, not an independently writable success projection. */
const ownerRecords = new WeakMap<object, Set<HookRecord>>();
function recordsFor(owner: object): Set<HookRecord> {
  let records = ownerRecords.get(owner);
  if (!records) { records = new Set(); ownerRecords.set(owner, records); }
  return records;
}
function ownMarker(service: object, method: string): { version?: number; owner?: object; record?: HookRecord } | undefined {
  const own = Object.getOwnPropertyDescriptor(service, method);
  return typeof own?.value === 'function'
    ? Object.getOwnPropertyDescriptor(own.value, MARKER)?.value as { version?: number; owner?: object; record?: HookRecord } | undefined
    : undefined;
}
function liveRecord(service: object, owner: object): HookRecord | undefined {
  const ownSummary = Object.getOwnPropertyDescriptor(service, 'summarize');
  const ownRegion = Object.getOwnPropertyDescriptor(service, 'compactRegion');
  const marker = typeof ownSummary?.value === 'function' ? Object.getOwnPropertyDescriptor(ownSummary.value, MARKER)?.value : undefined;
  const regionMarker = typeof ownRegion?.value === 'function' ? Object.getOwnPropertyDescriptor(ownRegion.value, MARKER)?.value : undefined;
  const record = marker?.record as HookRecord | undefined;
  return record && marker.version === 1 && marker.owner === owner && record.owner === owner
    && regionMarker?.version === 1 && regionMarker.owner === owner && regionMarker.record === record
    && ownerRecords.get(owner)?.has(record) && record.active
    && sameDescriptor(ownSummary, record.installed) && sameDescriptor(ownRegion, record.installedRegion)
    ? record : undefined;
}
function shapeRefusal(service: object): string | undefined {
  const ownSummary = Object.getOwnPropertyDescriptor(service, 'summarize');
  if (ownSummary !== undefined) return ownMarker(service, 'summarize') ? 'owned-elsewhere' : 'unsupported-own-summary';
  const ownRegion = Object.getOwnPropertyDescriptor(service, 'compactRegion');
  if (ownRegion !== undefined) return ownMarker(service, 'compactRegion') ? 'owned-elsewhere' : 'unsupported-own-compact-region';
  for (const wrapped of ['summarize', 'compactRegion'] as const) {
    const original = methodDescriptor(service, wrapped);
    if (original === undefined || original.configurable !== true || original.writable !== true) return 'unsupported-shape';
  }
  for (const [name, expected] of Object.entries(METHOD_PINS)) {
    const descriptor = methodDescriptor(service, name);
    const hash = descriptor && createHash('sha256').update(Function.prototype.toString.call(descriptor.value)).digest('hex');
    if (hash !== expected) return 'unsupported-method-pin';
  }
  return undefined;
}
function methodDescriptor(service: object, name: string): MethodDescriptor | undefined {
  let current: object | null = service;
  for (let depth = 0; current !== null && depth < 12; depth++, current = Object.getPrototypeOf(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor !== undefined) return typeof descriptor.value === 'function' ? descriptor as MethodDescriptor : undefined;
  }
  return undefined;
}
function sameDescriptor(a: PropertyDescriptor | undefined, b: PropertyDescriptor): boolean {
  return a?.value === b.value && a?.writable === b.writable
    && a?.configurable === b.configurable && a?.enumerable === b.enumerable;
}

interface SurfaceEventLike {
  readonly type?: string;
  readonly content?: readonly { readonly type?: string }[];
  readonly message?: { readonly content?: readonly { readonly type?: string }[] };
  readonly data?: { readonly message?: { readonly content?: readonly { readonly type?: string }[] } };
}
interface SurfaceSessionLike {
  readonly surface?: { readonly nodes?: readonly number[] };
  readEvents?(fromSeq: number, toSeqExclusive: number): Promise<readonly SurfaceEventLike[]>;
  deriveEventMessage?(event: SurfaceEventLike): BudgetMessage | null | undefined;
  requestHeader?(): { readonly tools?: readonly unknown[] } | undefined;
}
interface RegionAgentLike {
  readonly session?: SurfaceSessionLike;
}
interface PhysicalOverflowSignal {
  readonly physicalOverflow: BudgetPhysicalOverflow;
}
function isPhysicalOverflowSignal(error: unknown): error is Error & PhysicalOverflowSignal {
  if (!(error instanceof Error)) return false;
  if ((error as { code?: unknown }).code !== 'COMPACTION_BUDGET_INPUT_TOO_LARGE') return false;
  const overflow = (error as { physicalOverflow?: unknown }).physicalOverflow;
  if (overflow === null || typeof overflow !== 'object') return false;
  const { window, overheadTokens } = overflow as Record<string, unknown>;
  return typeof window === 'number' && Number.isSafeInteger(window) && window > 0
    && typeof overheadTokens === 'number' && Number.isSafeInteger(overheadTokens) && overheadTokens >= 0;
}
function toolBalanceDelta(event: SurfaceEventLike | undefined): number {
  if (!event) return 0;
  if (event.type === 'assistant/message') {
    const content = event.data?.message?.content ?? event.message?.content ?? event.content;
    if (!Array.isArray(content)) return 0;
    let calls = 0;
    for (const block of content) {
      if (block?.type === 'tool-call' || block?.type === 'tool_use') calls += 1;
    }
    return calls;
  }
  if (event.type === 'tool/result') return -1;
  return 0;
}
async function selectBalancedPrefixMid(
  service: unknown,
  agent: unknown,
  start: number,
  end: number,
  overflow: BudgetPhysicalOverflow,
): Promise<number | undefined> {
  const tokenMeter = (service as { ctx?: { tokenMeter?: BudgetTokenMeter } })?.ctx?.tokenMeter;
  const estimateMessage = tokenMeter?.estimateMessage;
  if (typeof estimateMessage !== 'function') return undefined;
  const session = (agent as RegionAgentLike | undefined)?.session;
  const nodes = session?.surface?.nodes;
  // The synchronous per-sequence read is deprecated; this selector already runs inside an awaited wrapper,
  // so it takes one range read instead of one synchronous read per node.
  const readEvents = session?.readEvents;
  const deriveEventMessage = session?.deriveEventMessage;
  if (!session || !Array.isArray(nodes) || typeof readEvents !== 'function' || typeof deriveEventMessage !== 'function') {
    return undefined;
  }
  const startIdx = nodes.indexOf(start);
  const endIdx = nodes.indexOf(end);
  if (startIdx < 0 || endIdx <= startIdx) return undefined;

  if (overflow.window - overflow.overheadTokens <= 0) return -1;

  // Surface nodes are in model-visible order, not sequence order: a replacement is appended at the log tail
  // but spliced into the position of the range it replaces, so the first node can carry the newest sequence.
  // Read the whole sequence span the prefix touches and index it back by sequence number, which keeps each
  // node lookup independent of that ordering.
  let minSeq = nodes[0]!;
  let maxSeq = nodes[0]!;
  for (let i = 1; i < endIdx; i += 1) {
    const seq = nodes[i]!;
    if (seq < minSeq) minSeq = seq;
    if (seq > maxSeq) maxSeq = seq;
  }
  let rangeEvents: readonly SurfaceEventLike[];
  try {
    rangeEvents = await readEvents.call(session, minSeq, maxSeq + 1);
  } catch {
    // Give up on the budget-aware split rather than splitting on a partial view.
    return undefined;
  }
  if (!Array.isArray(rangeEvents)) return undefined;
  const eventBySeq = new Map<number, SurfaceEventLike>();
  rangeEvents.forEach((event, offset) => eventBySeq.set(minSeq + offset, event));
  // A hole means the range read did not cover the nodes; splitting on that view would drop the L3 guards.
  if (eventBySeq.size !== maxSeq - minSeq + 1) return undefined;
  const readEvent = (seq: number): SurfaceEventLike | undefined => eventBySeq.get(seq);

  let headTokens = 0;
  if (startIdx > 0 && nodes.length > 0) {
    const headEvent = readEvent(nodes[0]!);
    if (headEvent?.type === 'system/message') {
      const headMessage = deriveEventMessage.call(session, headEvent);
      if (headMessage != null) {
        const estimated = estimateMessage.call(tokenMeter, headMessage);
        if (!Number.isSafeInteger(estimated) || estimated < 0) return undefined;
        headTokens = estimated;
      }
    }
  }

  const ratioHelper = (runBudgetSummary as {
    computeObservedCalibrationRatio?: typeof computeObservedCalibrationRatio;
  }).computeObservedCalibrationRatio;
  const fallbackRatio = ratioHelper?.(tokenMeter, session, session.requestHeader?.()) ?? 1.2;
  const rawRatio = typeof overflow.calibrationRatio === 'number'
    && Number.isFinite(overflow.calibrationRatio) && overflow.calibrationRatio >= 1.0
    ? overflow.calibrationRatio
    : fallbackRatio;
  const ratio = Math.max(1.0, rawRatio);

  const scanForBudget = (budgetLimit: number): number | undefined => {
    if (budgetLimit <= 0) return -1;
    let balance = 0;
    let prefixTokens = 0;
    let bestMidIdx = -1;
    for (let i = 0; i < endIdx; i++) {
      const seq = nodes[i]!;
      const event = readEvent(seq);
      balance += toolBalanceDelta(event);
      if (i < startIdx) continue;
      if (event !== undefined) {
        const msg = deriveEventMessage.call(session, event);
        if (msg != null) {
          const tokens = estimateMessage.call(tokenMeter, msg);
          if (!Number.isSafeInteger(tokens) || tokens < 0) return undefined;
          prefixTokens += tokens;
        }
      }
      if (prefixTokens > budgetLimit) break;
      if (balance === 0) bestMidIdx = i;
    }
    return bestMidIdx >= startIdx ? nodes[bestMidIdx]! : -1;
  };

  // Pass 1: keep post-compaction prefix within the 70% / headroom soft cap under the active ratio.
  const softLimit = Math.min(
    Math.floor(overflow.window * 0.70),
    overflow.window - overflow.overheadTokens - Math.max(4096, Math.floor(overflow.window * 0.06)),
  );
  const softBudget = Math.floor(softLimit / ratio) - headTokens;
  const softMid = scanForBudget(softBudget);
  if (softMid === undefined || softMid >= 0) return softMid;

  // Pass 2: relax only the 0.70 soft cap to physical capacity, retaining `ratio` (never 1.0).
  const physicalBudget = Math.floor((overflow.window - overflow.overheadTokens) / ratio) - headTokens;
  return scanForBudget(physicalBudget);
}

/** Public inspection seam used as a version-pinned injection seam, not a preset replacement API. */
export function installBudgetHook(service: object, owner: object, policy: BudgetPolicy | (() => BudgetPolicy), proof?: SdkProof): HookReceipt {
  let abortInstallation: (() => void) | undefined;
  try {
    const priorSummary = ownMarker(service, 'summarize');
    const priorRegion = ownMarker(service, 'compactRegion');
    if (priorSummary !== undefined || priorRegion !== undefined) {
      return { status: liveRecord(service, owner) ? 'already-owned' : 'owned-elsewhere' };
    }
    // Installation and status share the same no-side-effect admission oracle.
    const refusal = shapeRefusal(service);
    if (refusal !== undefined) return { status: refusal };
    const original = methodDescriptor(service, 'summarize')!;
    const originalRegion = methodDescriptor(service, 'compactRegion')!;
    if (!isVerifiedSdkProof(proof)) return { status: 'sdk-proof-required' };
    // Compatibility values and live getters feed the same canonical parser, not parallel algorithms.
    const readPolicy = typeof policy === 'function' ? policy : () => policy;
    const snapshot = () => parseBudgetPolicy(readPolicy());
    snapshot(); // Admit only valid initial policy; do not install a latent invalid delegate.
    const lifecycle = new AbortController();
    let active = true;
    let record: HookRecord;
    const wrapper = function(this: unknown, ...args: unknown[]): unknown {
      if (!active) return Reflect.apply(original.value, this, args);
      // Capture once, synchronously; changing volatile references cannot alter this in-flight call.
      const policy = typeof snapshot === 'function' ? snapshot() : snapshot;
      const [input, agent, signal] = args;
      const combined = signal === undefined ? lifecycle.signal : AbortSignal.any([signal as AbortSignal, lifecycle.signal]);
      return (async () => {
        combined.throwIfAborted();
        const result = await runBudgetSummary(
          // The discovery proxy owns installation only; preserve the calling Cordis scope (ADR-101).
          this as Parameters<typeof runBudgetSummary>[0],
          original.value as Parameters<typeof runBudgetSummary>[1],
          input as Parameters<typeof runBudgetSummary>[2],
          agent as Parameters<typeof runBudgetSummary>[3], policy, combined,
        );
        combined.throwIfAborted();
        return result;
      })();
    };
    Object.defineProperty(wrapper, MARKER, { value: Object.freeze({ version: 1, owner, get record() { return record; } }) });
    const regionWrapper = function(this: unknown, ...args: unknown[]): unknown {
      if (!active) return Reflect.apply(originalRegion.value, this, args);
      const [start, end, agent, signal] = args;
      const combined = signal === undefined ? lifecycle.signal : AbortSignal.any([signal as AbortSignal, lifecycle.signal]);
      return (async () => {
        combined.throwIfAborted();
        try {
          return await Reflect.apply(originalRegion.value, this, [start, end, agent, combined]);
        } catch (error) {
          combined.throwIfAborted();
          if (!isPhysicalOverflowSignal(error) || typeof start !== 'number' || typeof end !== 'number') {
            throw error;
          }
          const mid = await selectBalancedPrefixMid(this, agent, start, end, error.physicalOverflow);
          if (mid === undefined) throw error;
          if (mid < 0) {
            throw Object.assign(new Error('COMPACTION_BUDGET_INPUT_TOO_LARGE'), {
              code: 'COMPACTION_BUDGET_INPUT_TOO_LARGE',
              physicalOverflow: error.physicalOverflow,
              reason: 'L3_ATOMIC_UNIT_OVERFLOW',
            });
          }
          return await Reflect.apply(originalRegion.value, this, [start, mid, agent, combined]);
        }
      })();
    };
    Object.defineProperty(regionWrapper, MARKER, { value: Object.freeze({ version: 1, owner, get record() { return record; } }) });

    const installed: PropertyDescriptor = { value: wrapper, writable: true, configurable: true, enumerable: false };
    const installedRegion: PropertyDescriptor = { value: regionWrapper, writable: true, configurable: true, enumerable: false };
    const restoreDescriptors = () => {
      if (sameDescriptor(Object.getOwnPropertyDescriptor(service, 'summarize'), installed)) {
        Reflect.deleteProperty(service, 'summarize');
      }
      if (sameDescriptor(Object.getOwnPropertyDescriptor(service, 'compactRegion'), installedRegion)) {
        Reflect.deleteProperty(service, 'compactRegion');
      }
    };
    abortInstallation = () => {
      active = false;
      lifecycle.abort(new Error('COMPACTION_BUDGET_INSTALL_FAILED'));
      restoreDescriptors();
    };
    record = {
      owner,
      installed,
      installedRegion,
      get active() { return active && !lifecycle.signal.aborted; },
      dispose() {
        if (!active) return;
        active = false;
        lifecycle.abort(new Error('COMPACTION_BUDGET_DISABLED'));
        restoreDescriptors();
      },
    };
    Object.defineProperty(service, 'summarize', installed);
    Object.defineProperty(service, 'compactRegion', installedRegion);
    if (!sameDescriptor(Object.getOwnPropertyDescriptor(service, 'summarize'), installed)
      || !sameDescriptor(Object.getOwnPropertyDescriptor(service, 'compactRegion'), installedRegion)) {
      abortInstallation();
      return { status: 'install-failed' };
    }
    Object.freeze(installed); Object.freeze(installedRegion); Object.freeze(record);
    recordsFor(owner).add(record);
    return { status: 'installed', dispose: () => record.dispose() };
  } catch {
    // Even a failed post-write descriptor read first makes our delegate inactive.
    try { abortInstallation?.(); } catch { /* A foreign proxy can refuse restoration, not deactivation. */ }
    return { status: 'install-failed' };
  }
}

export function apply(ctx: Context, config: CompactionBudgetConfig = {}): void {
  const context = ctx as unknown as BudgetStatusContext;
  // One reporter and hook owner per public service realm; a duplicate row is inert, never a second owner.
  if (context.get?.('omnisurgeCompactionBudgetStatus') !== undefined) {
    throw Object.assign(new Error('COMPACTION_BUDGET_INACTIVE'), { code: 'COMPACTION_BUDGET_INACTIVE', reason: 'owner-service-conflict' });
  }
  // ADR-105: admission is synchronous in the parent fiber, before any published status, tool or hook.
  const settings = (ctx as unknown as { settings: BudgetSettingsLike }).settings;
  const evidence = verifySettingsSdkProof(ctx as unknown as SdkEvidenceContext, settings);
  if (!evidence.proof) throw Object.assign(new Error('COMPACTION_BUDGET_SETTINGS_SDK_UNVERIFIED'), { code: 'COMPACTION_BUDGET_SETTINGS_SDK_UNVERIFIED', reason: evidence.reason });
  const guard = installBudgetSettingsGuard(settings, evidence.proof);
  if (!guard.dispose) throw Object.assign(new Error(guard.status), { code: guard.status });
  try { ctx.effect(() => guard.dispose!); } catch (error) { guard.dispose(); throw error; }
  const readPolicy = () => snapshotBudgetPolicy(config);
  try { readPolicy(); } catch { context.logger.warn('COMPACTION_BUDGET_CONFIG'); }
  registerBudgetSettingsTool(ctx, settings, () => config.enabled !== false);
  const owner = {};
  const enabled = config.enabled !== false;
  let active = true;
  const report = (reason: string) => context.logger.warn('COMPACTION_BUDGET_INACTIVE', { reason });
  const scan = () => {
    if (!active || !enabled) return;
    try { readPolicy(); } catch { report('config-invalid'); return; }
    let agents: unknown[];
    try { agents = Array.from(context.agents.list()); } catch { report('discovery-failed'); return; }
    for (const agent of agents) {
      try {
        const service = context.agentPresets.serviceFor(agent, 'compaction');
        if (service === undefined) continue;
        let receipt = installBudgetHook(service, owner, readPolicy);
        if (receipt.status === 'sdk-proof-required') {
          const evidence = verifyInstalledSdkProof(context as unknown as SdkEvidenceContext, agent as { ctx?: unknown });
          receipt = evidence.proof ? installBudgetHook(service, owner, readPolicy, evidence.proof) : { status: evidence.reason ?? 'sdk-evidence-unavailable' };
        }
        if (!['installed', 'already-owned'].includes(receipt.status)) report(receipt.status);
      } catch { report('discovery-failed'); }
    }
  };
  const snapshot = (): ComponentEffectSnapshot => {
    if (!active) return { ...coverageSnapshot(null, []), reasons: ['owner-inactive'], policy: null };
    let policy: Readonly<BudgetPolicy>;
    try { policy = readPolicy(); } catch { return { ...coverageSnapshot(null, []), state: 'rejected', reasons: ['config-invalid'], policy: null }; }
    if (!enabled) return { ...coverageSnapshot(null, []), state: 'policy-disabled', reasons: ['policy-disabled'], policy: { ...policy } };
    const result = readBudgetCoverage(context, owner, agent => {
      const evidence = verifyInstalledSdkProof(context as unknown as SdkEvidenceContext, agent as { ctx?: unknown });
      return evidence.proof ? undefined : evidence.reason ?? 'sdk-evidence-unavailable';
    });
    return { ...result, policy: { ...policy } };
  };
  context.provide('omnisurgeCompactionBudgetStatus', { version: '__OMNISURGE_PACKAGE_VERSION__', snapshot });
  context.effect(() => {
    const stopCreated = context.on('agent/created', scan), stopChanged = context.on('tools/change', scan);
    scan();
    return () => {
      active = false;
      stopCreated(); stopChanged();
      for (const record of [...recordsFor(owner)].reverse()) {
        try { record.dispose(); } catch { report('restore-failed'); }
      }
      // Disposed records cannot authenticate a marker left behind by a refusing foreign proxy.
      ownerRecords.delete(owner);
    };
  });
}
export interface BudgetStatusContext {
  agentPresets: { serviceFor(agent: unknown, name: string): object | undefined };
  agents: { list(): Iterable<unknown> };
  logger: { warn(code: string, facts?: Record<string, unknown>): void };
  get?(name: string): unknown;
  provide(name: string, value: unknown): unknown;
  effect(callback: () => () => void): unknown;
  on(event: string, callback: () => void): () => void;
}
/** Read-only oracle: live binding + actual descriptor + this owner's live installation record. */
export function readBudgetCoverage(context: Pick<BudgetStatusContext, 'agents' | 'agentPresets'>, owner: object, proofRefusal?: (agent: unknown) => string | undefined): ComponentEffectSnapshot {
  let agents: unknown[];
  try { agents = Array.from(context.agents.list()); } catch { return { ...coverageSnapshot(null, []), reasons: ['discovery-failed'] }; }
  const targets: TargetCoverage[] = [];
  for (const agent of agents) {
    try {
      const service = context.agentPresets.serviceFor(agent, 'compaction');
      if (service === undefined) { targets.push({ state: 'waiting', reason: 'service-unavailable' }); continue; }
      if (liveRecord(service, owner)) { targets.push({ state: 'covered', reason: 'owner-live' }); continue; }
      const reason = shapeRefusal(service) ?? proofRefusal?.(agent);
      targets.push(reason ? { state: 'rejected', reason } : { state: 'waiting', reason: 'hook-not-installed' });
    } catch { targets.push({ state: 'unconfirmed', reason: 'discovery-failed' }); }
  }
  return coverageSnapshot(agents.length, targets);
}
export default { name: NAME, inject, Config, apply };
