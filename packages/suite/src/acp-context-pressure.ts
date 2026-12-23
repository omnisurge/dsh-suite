import type { Context } from '@deepseek-ai/cordis';
import { ACP_LEAD_PROVIDER, ACP_LEAD_RECORD_STATE, normalizeAcpContextUsage } from './acp-types.js';

// The adapter bills one whole external turn, while the native meter expects the last request.
// Keep the original usage buckets and take occupancy only from the owning ACP thread.
type Sample = { agent: string; used: number; size: number };
type State = { id: string; sample?: Sample };
type Event = { type: string; data: Record<string, unknown> };
const definition = {
  key: 'omnisurge.acp.pressure',
  init: (header: {id: string}): State => ({id: header.id}),
  apply(state: State, {type, data}: Event): State {
    if (type === 'model/selection' && state.sample &&
        (data.provider !== ACP_LEAD_PROVIDER || data.model !== state.sample.agent)) return {id: state.id};
    if (type !== ACP_LEAD_RECORD_STATE || data.sessionId !== state.id) return state;
    const usage = normalizeAcpContextUsage(data.contextUsage);
    if (data.active !== true || typeof data.agentId !== 'string' || !data.acpSessionId || !usage ||
        !Number.isSafeInteger(usage.used) || !Number.isSafeInteger(usage.size)) return {id: state.id};
    return {id: state.id, sample: {agent: data.agentId, used: usage.used, size: usage.size}};
  },
};

interface StateService {
  register(unit: typeof definition): PromiseLike<{stateOf(session: object): State; dispose(): Promise<void>}>;
}
type Change = {key: string; val: unknown};
type Frame = {type: 'projection'; sessionId: string; changes: readonly Change[]} | {type: 'baseline'};
type Snapshot = {values: {contextPressure?: unknown}};
type Measurement = {baseline: {kind: string; tokens: number}; surfaceDeltaTokens: number; totalTokens: number};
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
  const projections = ctx.get('sessionProjections' as never) as object | undefined;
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
    const view = ({used, size}: Sample) => ({pressureTokens: used, projectedTokens: used, contextWindow: size});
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
      return sample ? {pressureTokens: sample.used, contextWindow: sample.size} : call(session);
    }));
    restore.push(wrap<[object, Header?], Measurement>(meter, 'measure', (call, ...args) => {
      const result = call(...args);
      if (result.baseline.kind !== 'usage') return result;
      const route = args[1]?.config;
      const sample = read(args[0]);
      if (!sample || (route && (route.provider !== ACP_LEAD_PROVIDER || route.model !== sample.agent))) return result;
      // Keep native pricing of subsequent surface changes, including actual compactions.
      const baseline = Object.freeze({kind: 'estimated', tokens: sample.used});
      return Object.freeze({...result, baseline, totalTokens: Math.max(0, baseline.tokens + result.surfaceDeltaTokens)});
    }));
    return async () => { disable(); await handle.dispose(); };
  } catch {
    disable();
    await release?.();
    ctx.logger.warn('ACP_CONTEXT_PRESSURE_UNAVAILABLE: 当前运行环境不支持直连上下文校正，保留原生统计。');
    return disable;
  }
}
