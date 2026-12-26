import type { Context } from '@deepseek-ai/cordis';
import { ACP_LEAD_PROVIDER, ACP_LEAD_RECORD_STATE, normalizeAcpContextUsage } from './acp-types.js';

// The adapter bills one whole external turn, while the native meter expects the last request.
// Keep the original usage buckets and take occupancy only from the owning ACP thread.
// Active without a window differs from native: a prompt's billing can span many requests.
type Sample = { agent: string; window?: {used: number; size: number} };
type State = { id: string; sample?: Sample };
type Event = { type: string; data: Record<string, unknown> };
const definition = {
  key: 'omnisurge.acp.pressure',
  init: (header: {id: string}): State => ({id: header.id}),
  apply(state: State, {type, data}: Event): State {
    if (type === 'model/selection' && state.sample &&
        (data.provider !== ACP_LEAD_PROVIDER || data.model !== state.sample.agent)) return {id: state.id};
    if (type !== ACP_LEAD_RECORD_STATE || data.sessionId !== state.id) return state;
    if (data.active !== true || typeof data.agentId !== 'string') return {id:state.id};
    if (!data.acpSessionId || data.contextUsage == null) return {id:state.id, sample:{agent:data.agentId}};
    const usage = normalizeAcpContextUsage(data.contextUsage);
    if (!usage ||
        !Number.isSafeInteger(usage.used) || !Number.isSafeInteger(usage.size)) return {id: state.id};
    return {id: state.id, sample: {agent: data.agentId, window:{used: usage.used, size: usage.size}}};
  },
};

interface StateService {
  register(unit: typeof definition): PromiseLike<{stateOf(session: object): State; dispose(): Promise<void>}>;
}
type Change = {key: string; val: unknown};
type Frame = {type: 'projection'; sessionId: string; changes: readonly Change[]} | {type: 'baseline'};
type Snapshot = {values: {contextPressure?: unknown; contextBreakdown?: {toolsTokens:number}}};
type Measurement = {baseline: {kind: string; tokens: number}; surfaceTokens: number; surfaceDeltaTokens: number; totalTokens: number};
type Header = {config?: {provider?: string; model?: string}};

// Preserve the original receiver (Cordis gives each caller its own service proxy).
function wrap<A extends unknown[], R>(service: object, key: string, decorate: (call: (...args: A) => R, ...args: A) => R) {
  const own = Object.getOwnPropertyDescriptor(service, key);
  const original = own?.value ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), key)?.value;
  if (typeof original !== 'function') throw new Error('Unsupported service method: ' + key);
  function wrapper(this: object, ...args: A) {
    return decorate(original.bind(this), ...args);
  }
  Object.defineProperty(service, key, {configurable: true, writable: true, value: wrapper});
  return () => {
    if (Object.getOwnPropertyDescriptor(service, key)?.value !== wrapper) return;
    if (own) Object.defineProperty(service, key, own);
    else Reflect.deleteProperty(service, key);
  };
}

export async function installAcpPressure(ctx: Context) {
  const store = ctx.get('sessionData' as never) as StateService | undefined;
  const projections = ctx.get('sessionProjections' as never) as {
    getProjections(session: object, keys?: readonly string[]): Snapshot;
  } | undefined;
  const meter = ctx.get('tokenMeter' as never) as object | undefined;
  const controller = ctx.get('sessionController' as never) as object | undefined;
  const sessions = ctx.get('sessions' as never) as {get(id: string): object | undefined} | undefined;
  const restore: (() => void)[] = [];
  let release: (() => Promise<void>) | undefined;
  let active = true;
  const disable = () => {
    active = false;
    for (const undo of restore.splice(0).reverse()) undo();
  };
  try {
    if (!store || !meter || !projections || !controller || !sessions) throw new Error('Services unavailable');
    const handle = await store.register(definition);
    release = () => handle.dispose();
    const read = (session: object) => active ? handle.stateOf(session).sample : undefined;
    const view = ({window}: Sample) => window
      ? {pressureTokens: window.used, projectedTokens: window.used, contextWindow: window.size}
      : {};
    restore.push(wrap<[object, unknown?], Snapshot>(projections, 'getProjections', (call, ...args) => {
      const snapshot = call(...args);
      const sample = snapshot.values.contextPressure !== undefined && read(args[0]);
      return sample ? {...snapshot, values: {...snapshot.values, contextPressure: view(sample)}} : snapshot;
    }));
    // The controller subscribed before plugin startup. Map its already access-filtered frames.
    restore.push(wrap<[AbortSignal], AsyncIterable<Frame>>(controller, 'control', async function* (call, signal) {
      for await (const frame of call(signal)) {
        if (!active || frame.type !== 'projection') { yield frame; continue; }
        const index = frame.changes.findIndex(item => item.key === 'contextPressure');
        const session = index >= 0 && sessions.get(frame.sessionId);
        const sample = session && read(session);
        if (!sample) { yield frame; continue; }
        const changes = frame.changes.slice();
        changes[index] = {...changes[index], val: view(sample)};
        yield {...frame, changes};
      }
    }));
    restore.push(wrap<[object], object>(meter, 'contextPressure', (call, session) => {
      const sample = read(session);
      if (!sample) return call(session);
      return sample.window ? {pressureTokens: sample.window.used, contextWindow: sample.window.size} : {};
    }));
    restore.push(wrap<[object, Header?], Measurement>(meter, 'measure', (call, ...args) => {
      const result = call(...args);
      if (result.baseline.kind !== 'usage') return result;
      const route = args[1]?.config;
      const sample = read(args[0]);
      if (!sample || (route && (route.provider !== ACP_LEAD_PROVIDER || route.model !== sample.agent))) return result;
      // Without a sample the current surface already includes all edits since the old anchor.
      const tokens = sample.window?.used ?? result.surfaceTokens +
        (projections.getProjections(args[0], ['contextBreakdown']).values.contextBreakdown?.toolsTokens ?? 0);
      const baseline = Object.freeze({kind: 'estimated', tokens});
      const surfaceDeltaTokens = sample.window ? result.surfaceDeltaTokens : 0;
      return Object.freeze({...result, baseline, surfaceDeltaTokens, totalTokens: Math.max(0, baseline.tokens + surfaceDeltaTokens)});
    }));
    return async () => { disable(); await handle.dispose(); };
  } catch {
    disable();
    await release?.();
    ctx.logger.warn('ACP_CONTEXT_PRESSURE_UNAVAILABLE: 当前运行环境不支持直连上下文校正，保留原生统计。');
    return disable;
  }
}
