import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { resolveCodexAccount, supportsCodexAccounts } from './acp-codex-accounts.js';
import {
  accountHistory, historyCursor, isAccountTarget, readCursor, readParkedThread,
  type HistoryCursor, type ParkedThread,
} from './acp-lead-handoff.js';
import { createAcpMcpBridge, type AcpMcpBridgeHandle } from './acp-mcp-bridge.js';
import {
  AcpPermissionLatch,
  evaluateAcpPermissionRequest,
  resolveMainSessionPermissionMode,
  resolvePathRealSafe,
} from './acp-permission.js';
import { resolveAcpBinary } from './acp-presets.js';
import {
  ACP_DEFAULT_STEER_TIMEOUT_MS,
  type AcpClientConnection,
  AcpProtocolError,
  classifyAcpResumeFailure,
  acpConfigKind,
  type AcpLaunchEnvironment,
  type AcpMcpServerEntry,
  type AcpPromptBlock,
  type AcpPromptResult,
} from './acp-protocol.js';
import {
  createAppendPluginRecordLoader,
  extractSessionId,
  resolveAcpAgentSecrets,
  type AcpCredentialProviderLike,
} from './acp-runtime.js';
import {
  applyAcpToolCallUpdate,
  asObject,
  computeSecretsDigest,
  createAcpTurnOwner,
  isAgentTeamEnabled,
  pushBoundedStep,
  redactPermissionEvaluation,
  type AcpTurnCancelOutcome,
  type AcpTurnCancelReason,
  type AcpTurnPromptOutcome,
} from './acp-shared.js';
import {
  type AcpAgentStore,
  computeAcpLeadProcessFingerprint,
  validateAcpConfigOptions,
} from './acp-store.js';
import { normalizeDeclaredMediaType, resolveImageMediaType } from './mime-sniff.js';
import {
  ACP_FLUSH_INTERVAL_MS,
  ACP_LEAD_PROVIDER,
  ACP_LEAD_RECORD_HANDOFF,
  ACP_LEAD_RECORD_STATE,
  ACP_MAX_PLAN_CONTENT_CHARS,
  ACP_MAX_PLAN_ENTRIES,
  ACP_MAX_STEPS,
  ACP_PLUGIN_RECORD_END,
  ACP_PLUGIN_RECORD_START,
  ACP_PLUGIN_RECORD_UPDATE,
  flattenAcpOptionChoices,
  isAcpSelectionId,
  normalizeAcpContextUsage,
  resolveAcpReasoningControl,
  sanitizeAcpDisplayText,
  type AcpAgentCapabilitiesView,
  type AcpAgentConfig,
  type AcpConfigOptions,
  type AcpContextUsage,
  type AcpDiscoveredOption,
  type AcpLeadActivateRequest,
  type AcpLeadSwitchAccountRequest,
  type AccountView,
  type AcpLeadConfigUpdateRequest,
  type AcpLeadNativeModelRef,
  type AcpLeadPendingPermission,
  type AcpLeadPermissionDecisionRequest,
  type AcpLeadPermissionDecisionResult,
  type AcpLeadRestoreRequest,
  type AcpLeadSessionView,
  type AcpLeadStatus,
  type AcpLeadStreamFrame,
  type AcpOptionValue,
  type AcpPlanEntry,
  type AcpStepEntry,
  type AcpWaitingKind,
  type CodexSlot,
} from './acp-types.js';

import { createMarkdownFileLinkNormalizer } from './acp-lead-markdown.js';
import { changesWindow, leadConfigWrites, leadDesiredOptions, leadPreferences, reportedWindowChanged, type LeadPreferences } from './acp-lead-config.js';
import { AcpLeadError, createAcpLeadProcessPool, type SharedProcessEntry } from './acp-lead-pool.js';
import {
  buildAcpUsageChunk,
  buildAuthoritativeSnapshotText,
  buildInitialSystemPrompt,
  buildReconnectReminderText,
  bridgeToolGuidance,
  initialLeadTitle,
  isChildSessionScope,
  renderAcpBridgeCatalogSection,
  type AcpBridgeCatalogSnapshot,
  collectCleanedSystemText,
  computeFullSha256,
  deserializeSystemSyncBaseline,
  formatTranscriptHistory,
  serializeSystemSyncBaseline,
} from './acp-lead-prompt.js';

export {
  createMarkdownFileLinkNormalizer,
  normalizeMarkdownFileUrlTarget,
  type MarkdownFileLinkNormalizer,
} from './acp-lead-markdown.js';
export { AcpLeadError } from './acp-lead-pool.js';
export { buildAcpUsageChunk, formatTranscriptHistory, stripOfficialPtcAndDisclosureFromSystemPrompt } from './acp-lead-prompt.js';

export interface LeadLlmStreamChunk {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface LeadGenerateOptions {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly system?: string;
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  readonly purpose?: string;
  readonly [key: string]: unknown;
}

export interface AcpLeadServiceDeps {
  readonly onCodexTurn?: (slot: CodexSlot, sessionId: string, active: boolean) => void;
  readonly onCodexQuota?: (slot: CodexSlot) => void;
  readonly readCodexAccount?: () => Promise<AccountView | undefined>;
  readonly ctx: Context;
  readonly store: AcpAgentStore;
  readonly credentials: () => AcpCredentialProviderLike | undefined;
  readonly knownMcpServers?: () => readonly string[];
  readonly launchEnvironment?: AcpLaunchEnvironment;
  readonly appendRecord?: (session: unknown, type: string, data: unknown) => unknown;
  readonly flushIntervalMs?: number;
  readonly idleConnectionTtlMs?: number;
  readonly childIdleConnectionTtlMs?: number;
  readonly maxLiveProcesses?: number;
  readonly maxSessionsPerProcess?: number;
  readonly steerCancelSettleTimeoutMs?: number;
  /** Bounded grace window for Stop/consumer cancel before the prompt RPC is aborted. */
  readonly stopCancelGraceMs?: number;
  /** Native _session/steering RPC timeout (default 15s); exposed for focused tests. */
  readonly steerRequestTimeoutMs?: number;
  readonly resolveBinary?: typeof resolveAcpBinary;
  readonly getCachedDiscoveredOptions?: (agentId: string) => Promise<readonly AcpDiscoveredOption[]> | readonly AcpDiscoveredOption[];
  readonly recordDiscoveredOptions?: (
    agent: AcpAgentConfig,
    resolvedPath: string | null,
    options: readonly AcpDiscoveredOption[],
    capabilities?: AcpAgentCapabilitiesView | null,
    protocolVersion?: number | null,
  ) => Promise<void> | void;
}

export const ACP_DEFAULT_CONTEXT_WINDOW = 200_000;
export const ACP_MIN_ADAPTER_CONTEXT_WINDOW = 160_000;
export const ACP_STEER_CANCEL_SETTLE_TIMEOUT_MS = 10_000;
export const ACP_STOP_CANCEL_GRACE_MS = 2_000;
export const ACP_STEER_REQUEST_TIMEOUT_MS = ACP_DEFAULT_STEER_TIMEOUT_MS;

type AcpExternalSessionHealth = 'healthy' | 'suspect' | 'retired';

const ACP_TRANSPORT_ERROR_CODES = new Set<string>([
  'ACP_CLOSED',
  'ACP_NOT_CONNECTED',
  'ACP_PROCESS_EXITED',
  'ACP_WRITE_FAILED',
  'ACP_WRITE_BACKPRESSURE',
]);

function isAcpTransportProtocolError(err: unknown): boolean {
  return err instanceof AcpProtocolError && ACP_TRANSPORT_ERROR_CODES.has(err.code);
}

function normalizeAdapterContextWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= ACP_MIN_ADAPTER_CONTEXT_WINDOW
    ? value
    : undefined;
}

type LeadInboxMessage = Record<string, unknown> & { readonly id: string };

const MAX_INJECTED_STEER_IDS = 256;

interface InternalLeadSession {
  readonly sessionId: string;
  active: boolean;
  agentId: string | null;
  agentName: string | null;
  emblem: string | null;
  status: AcpLeadStatus;
  waitingKind?: AcpWaitingKind;
  summary: string;
  steps: AcpStepEntry[];
  seenStepIds: Set<string>;
  turnStartedAt: number;
  countedStepIds: Set<string>;
  plan: AcpPlanEntry[];
  configOptions: AcpConfigOptions;
  preferences: LeadPreferences;
  discoveredOptions: AcpDiscoveredOption[];
  nativeFallbackSelection: AcpLeadNativeModelRef | null;
  contextUsage: AcpContextUsage | null;
  errorCode?: string;
  errorMessage?: string;
  updatedAt: number;
  acpSessionId: string | null;
  acpSessionAgentId: string | null;
  acpSessionCwd: string | null;
  codexSlot: CodexSlot | null;
  codexDual?: boolean;
  cursor?: HistoryCursor;
  parked?: ParkedThread;
  accountReplay?: boolean;
  replayUsage?: AcpContextUsage;
  acpSessionGeneration: number;
  acpSessionHealth: AcpExternalSessionHealth;
  acpSessionRetiredReason: string | null;
  acpSessionRetiredAt: number | null;
  acpPromptPending: boolean;
  conn: AcpClientConnection | null;
  processEntry: SharedProcessEntry | null;
  bridge: AcpMcpBridgeHandle | null;
  connAgentId: string | null;
  connCodexSlot: CodexSlot | null;
  connLaunchAgent: AcpAgentConfig | null;
  connResolvedPath: string | null;
  connFingerprint: string | null;
  connCwd: string | null;
  connAcpSessionId: string | null;
  appliedConfigSignature: string | null;
  historySynced: boolean;
  hasCommittedInitialSync: boolean;
  needsReconnectReminder: boolean;
  lastSyncedSystemHash: string | null;
  lastSyncedTeamEnabled: boolean | null;
  lastSentMessageCount: number;
  lastSentMessageId: string | null;
  injectedSteerMessageIds: Set<string>;
  turnCount: number;
  turnEpoch: number;
  handoffEpoch: number;
  turnActive: boolean;
  configUpdateActive: number;
  staleAfterTurn: boolean;
  isChildSession: boolean;
  pendingLatch: AcpPermissionLatch | null;
  permissionChain: Promise<unknown>;
  pendingClose: Promise<void> | null;
  settling: Promise<void> | null;
  activeTurnCancel: ((reason: AcpTurnCancelReason) => void) | null;
  lastDurableFlushAt: number;
  durableTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  runId: string;
  outputTail: string;
  leadAfterSeq: number | undefined;
}

function normalizeNativeSelection(raw: unknown): AcpLeadNativeModelRef | null {
  const rec = asObject(raw);
  const provider = typeof rec?.provider === 'string' ? rec.provider.trim() : '';
  const model = typeof rec?.model === 'string' ? rec.model.trim() : '';
  if (!provider || !model || provider === ACP_LEAD_PROVIDER) return null;
  const reasoningEffort = typeof rec?.reasoningEffort === 'string' && rec.reasoningEffort.trim()
    ? rec.reasoningEffort.trim()
    : undefined;
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
}

function leadOptionCacheKey(agentId: string, codexSlot: CodexSlot | null | undefined): string {
  return agentId === 'codex' ? `${agentId}\0${codexSlot ?? 'local'}` : agentId;
}

async function resolveAgentPresetMetadata(
  ctx: Context,
  dshAgent: unknown,
  dshSession: unknown,
): Promise<{ readonly agentPresetId?: string; readonly agentPresetName?: string }> {
  const presets = typeof ctx?.get === 'function'
    ? (ctx.get('agentPresets' as never) as {
        composedPreset?: (agentCtx: unknown) => unknown;
        presetForSession?: (session: unknown) => unknown;
        list?: () => Promise<readonly unknown[]> | readonly unknown[];
      } | undefined)
    : undefined;
  if (!presets) return {};
  let presetId = '';
  try {
    const agentCtx = asObject(dshAgent)?.ctx;
    const fromAgent = agentCtx && typeof presets.composedPreset === 'function'
      ? presets.composedPreset(agentCtx)
      : undefined;
    if (typeof fromAgent === 'string' && fromAgent.trim()) {
      presetId = fromAgent.trim();
    }
  } catch {
    // Best-effort metadata lookup.
  }
  if (!presetId && dshSession) {
    try {
      const fromSession = typeof presets.presetForSession === 'function'
        ? presets.presetForSession(dshSession)
        : undefined;
      if (typeof fromSession === 'string' && fromSession.trim()) {
        presetId = fromSession.trim();
      }
    } catch {
      // Best-effort metadata lookup.
    }
  }
  if (!presetId) return {};
  let presetName: string | undefined;
  if (typeof presets.list === 'function') {
    try {
      const list = await presets.list();
      if (Array.isArray(list)) {
        for (const item of list) {
          const rec = asObject(item);
          if (rec?.id === presetId && typeof rec.name === 'string' && rec.name.trim()) {
            presetName = rec.name.trim();
            break;
          }
        }
      }
    } catch {
      // Fall back to presetId only.
    }
  }
  return {
    agentPresetId: presetId,
    ...(presetName ? { agentPresetName: presetName } : {}),
  };
}

function resolveSessionCwd(ctx: Context, agent: unknown): string {
  const rec = asObject(agent);
  const ws = asObject(rec?.workspace);
  const sess = asObject(rec?.session);
  const header = asObject(sess?.header);
  // The official working-directory service reads the committed projection through its own
  // registration handle; reading the projection registry here would be the deprecated path.
  const workingDir = typeof ctx?.get === 'function'
    ? (ctx.get('workingDirectory' as never) as { get?: (s: unknown) => unknown; defaultDirectory?: string } | undefined)
    : undefined;
  let dynamicDir = '';
  if (sess && typeof workingDir?.get === 'function') {
    try {
      const got = workingDir.get(sess);
      const gotObj = asObject(got);
      if (typeof got === 'string' && got) dynamicDir = got;
      else if (typeof gotObj?.directory === 'string' && gotObj.directory) dynamicDir = gotObj.directory;
    } catch {
      // Fall back safely.
    }
  }
  const rawCandidate =
    dynamicDir ||
    (typeof ws?.directory === 'string' && ws.directory) ||
    (typeof header?.cwd === 'string' && header.cwd) ||
    (typeof workingDir?.defaultDirectory === 'string' && workingDir.defaultDirectory) ||
    process.cwd();
  return resolvePathRealSafe(rawCandidate, process.cwd());
}

async function ensureDirOrThrow(cwd: string): Promise<void> {
  if (!isAbsolute(cwd)) {
    throw new AcpLeadError('ACP_CWD_INVALID', 'Session working directory must be an absolute path.');
  }
  const info = await stat(cwd).catch(() => null);
  if (!info?.isDirectory()) {
    throw new AcpLeadError('ACP_CWD_INVALID', `Working directory does not exist: ${cwd}`);
  }
}

function toPendingView(latch: AcpPermissionLatch | null): AcpLeadPendingPermission | null {
  if (!latch || latch.isSettled) return null;
  return {
    requestId: latch.view.requestId,
    title: latch.view.title,
    detail: latch.view.detail,
    kind: latch.view.kind,
    hardguard: latch.view.hardguard,
  };
}

function readSessionEvents(session: unknown): readonly Record<string, unknown>[] {
  const sessionObj = asObject(session);
  if (!sessionObj) return [];
  const rawEvents = typeof sessionObj.snapshotEvents === 'function'
    ? (sessionObj.snapshotEvents as () => unknown)()
    : sessionObj.events;
  if (!Array.isArray(rawEvents)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of rawEvents) {
    const rec = asObject(item);
    if (rec) out.push(rec);
  }
  return out;
}

function findInheritedCutIndex(events: readonly Record<string, unknown>[]): number {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type === 'session/end-seed' && asObject(events[i].data)?.inherited === true) {
      return i;
    }
  }
  return -1;
}

function isInheritedSessionRecord(
  session: unknown,
  sessionId: string,
  ev: Record<string, unknown>,
  index: number,
  inheritedCutIndex: number,
  data: Record<string, unknown> | null,
): boolean {
  if (typeof data?.sessionId === 'string' && data.sessionId.length > 0 && data.sessionId !== sessionId) {
    return true;
  }
  const sessionObj = asObject(session);
  if (
    typeof sessionObj?.isOwnSeq === 'function' &&
    typeof ev.seq === 'number' &&
    !(sessionObj.isOwnSeq as (seq: number) => boolean).call(sessionObj, ev.seq)
  ) {
    return true;
  }
  if (
    typeof sessionObj?.inheritedEventCount === 'number' &&
    Number.isFinite(sessionObj.inheritedEventCount) &&
    sessionObj.inheritedEventCount > 0 &&
    (typeof ev.seq === 'number' ? ev.seq < sessionObj.inheritedEventCount : index < sessionObj.inheritedEventCount)
  ) {
    return true;
  }
  return inheritedCutIndex >= 0 && index < inheritedCutIndex;
}

function sessionHasStarted(session: unknown): boolean {
  return readSessionEvents(session).some(
    (ev) => ev.type === 'turn/start' || ev.type === 'user/message' || ev.type === 'assistant/message',
  );
}

function findLastLeadHandoff(session: unknown): { readonly direction: 'enter' | 'exit'; readonly agentId: string } | null {
  const events = readSessionEvents(session);
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type !== ACP_LEAD_RECORD_HANDOFF) continue;
    const data = asObject(events[i].data);
    if (!data) continue;
    return {
      direction: data.direction === 'exit' ? 'exit' : 'enter',
      agentId: typeof data.agentId === 'string' ? data.agentId : '',
    };
  }
  return null;
}

export function createAcpLeadService(deps: AcpLeadServiceDeps) {
  const { ctx, store } = deps;
  const flushIntervalMs = deps.flushIntervalMs ?? ACP_FLUSH_INTERVAL_MS;
  const steerCancelSettleTimeoutMs = deps.steerCancelSettleTimeoutMs ?? ACP_STEER_CANCEL_SETTLE_TIMEOUT_MS;
  let resolvedAppendRecord: ((session: unknown, type: string, data: unknown) => unknown) | null = deps.appendRecord ?? null;
  const loadAppendRecord = createAppendPluginRecordLoader(ctx, deps.appendRecord as never);

  async function ensureAppendRecord() {
    if (!resolvedAppendRecord) {
      resolvedAppendRecord = (await loadAppendRecord()) as ((session: unknown, type: string, data: unknown) => unknown) | null;
    }
    return resolvedAppendRecord;
  }

  const sessions = new Map<string, InternalLeadSession>();
  const cachedOptionsByAgent = new Map<string, AcpDiscoveredOption[]>();
  const cachedContextWindowByAgent = new Map<string, { readonly contextWindow: number; readonly updatedAt: number }>();
  const sessionOpChains = new Map<string, Promise<unknown>>();
  const activeBridges = new Set<AcpMcpBridgeHandle>();
  const streamSubscribers = new Set<() => void>();
  let globalRevision = 0;
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const {
    acquireSharedProcess,
    retireSharedProcessEntry,
    closeSharedProcessEntry,
    raceWithAbort,
    clearIdleTimer,
    armIdleTimer,
    invalidateAgent: invalidatePoolAgent,
    dispose: disposeProcessPool,
  } = createAcpLeadProcessPool({
    idleConnectionTtlMs: deps.idleConnectionTtlMs,
    childIdleConnectionTtlMs: deps.childIdleConnectionTtlMs,
    maxLiveProcesses: deps.maxLiveProcesses,
    maxSessionsPerProcess: deps.maxSessionsPerProcess,
    getProfileDir: () => store.getProfileDir(),
    getLaunchEnvironment: () => deps.launchEnvironment
      ?? (typeof ctx?.get === 'function'
        ? (ctx.get('launchEnvironment' as never) as AcpLaunchEnvironment | undefined)
        : undefined),
    getSession: (sessionId) => sessions.get(sessionId),
    closeSessionConnection,
    onUnexpectedClose(state) {
      state.status = 'disconnected';
      void closeSessionConnection(state);
      scheduleNotify(true);
    },
  });

  const eventHost = ctx as unknown as {
    on?: {
      (name: 'agent/pre-step', listener: (payload: unknown, next?: () => Promise<unknown>) => Promise<unknown>): () => void;
      (name: 'session/event', listener: (session: unknown, event: unknown) => void): () => void;
    };
  };
  const disposePreStep = typeof eventHost?.on === 'function'
    ? eventHost.on('agent/pre-step', async (payload: unknown, next?: () => Promise<unknown>) => {
        let decision = typeof next === 'function' ? await next() : undefined;
        if (disposed) return decision;
        const decisionObj = asObject(decision);
        if (!decisionObj || decisionObj.kind === 'reject') return decision;
        const payloadObj = asObject(payload);
        const signal = payloadObj?.signal as { aborted?: boolean } | undefined;
        if (signal?.aborted) return decision;
        const step = typeof payloadObj?.step === 'number' ? payloadObj.step : undefined;
        const claimedMessages = Array.isArray(payloadObj?.messages) ? payloadObj.messages : [];
        let decisionMessages: unknown[] | null = Array.isArray(decisionObj.messages) ? decisionObj.messages : null;
        const dshAgent = payloadObj?.agent;
        const dshSession = asObject(dshAgent)?.session;
        if (!dshSession) return decision;
        const sessionId = extractSessionId(dshSession);
        const injected = sessions.get(sessionId)?.injectedSteerMessageIds;
        if (decisionMessages && injected?.size) {
          const isInjected = (message: unknown) => {
            const id = asObject(message)?.id;
            return typeof id === 'string' && injected.has(id);
          };
          const allClaimedInjected = claimedMessages.length > 0 && claimedMessages.every(isInjected);
          const remaining = allClaimedInjected ? [] : decisionMessages.filter((message) => !isInjected(message));
          for (const message of [...claimedMessages, ...decisionMessages]) {
            const id = asObject(message)?.id;
            if (typeof id === 'string') injected.delete(id);
          }
          if (remaining.length !== decisionMessages.length) {
            decisionMessages = remaining;
            decision = { ...decisionObj, messages: remaining };
          }
        }
        if (decisionMessages && decisionMessages.length === 0 && (step === 1 || claimedMessages.length > 0)) {
          return decision;
        }
        const selection = asObject(payloadObj?.modelSelection);
        const provider = typeof selection?.provider === 'string' ? selection.provider : '';
        const modelId = typeof selection?.model === 'string' ? selection.model.trim() : '';
        if (provider !== ACP_LEAD_PROVIDER || !modelId) return decision;

        await ensureAppendRecord();
        if (disposed || signal?.aborted) return decision;
        const existingHandoff = findLastLeadHandoff(dshSession);
        if (existingHandoff?.direction === 'enter' && existingHandoff.agentId === modelId) {
          return decision;
        }

        const state = hydrateFromAgent(dshAgent);
        const startHandoffEpoch = state.handoffEpoch;
        let agentName = state.agentId === modelId ? state.agentName : null;
        let emblem = state.agentId === modelId ? state.emblem : null;
        if (!agentName || !emblem) {
          const loaded = await store.load().catch(() => null);
          if (disposed || signal?.aborted) return decision;
          const cfg = loaded?.ok ? loaded.state.agents.find((item) => item.id === modelId) : undefined;
          if (cfg) {
            agentName = agentName || cfg.displayName;
            emblem = emblem || cfg.emblem;
          }
          const latestHandoff = findLastLeadHandoff(dshSession);
          if (latestHandoff?.direction === 'enter' && latestHandoff.agentId === modelId) {
            return decision;
          }
        }

        const presetMeta = await resolveAgentPresetMetadata(ctx, dshAgent, dshSession);
        if (disposed || signal?.aborted) return decision;
        await appendHandoffRecordIfNeeded(
          dshSession,
          {
            sessionId,
            direction: 'enter',
            agentId: modelId,
            agentName: agentName || modelId,
            emblem: emblem || 'AC',
            ...presetMeta,
            at: Date.now(),
          },
          (last) => {
            if (signal?.aborted || state.handoffEpoch !== startHandoffEpoch) return true;
            const liveModel = asObject(dshAgent)?.model as { current?: () => unknown } | undefined;
            if (typeof liveModel?.current === 'function') {
              const liveCur = asObject(liveModel.current());
              if (liveCur?.provider !== ACP_LEAD_PROVIDER || liveCur?.model !== modelId) return true;
            }
            return last?.direction === 'enter' && last.agentId === modelId;
          },
        );
        return decision;
      })
    : undefined;

  function toView(s: InternalLeadSession): AcpLeadSessionView {
    const discovered = s.discoveredOptions.length > 0
      ? s.discoveredOptions
      : (s.agentId ? cachedOptionsByAgent.get(leadOptionCacheKey(s.agentId, s.codexSlot)) : undefined);
    return {
      sessionId: s.sessionId,
      ...(s.active && s.agentId === 'codex' && s.codexDual && s.codexSlot ? {codexSlot:s.codexSlot} : {}),
      active: s.active,
      agentId: s.agentId,
      agentName: s.agentName,
      emblem: s.emblem,
      status: s.status,
      ...(s.waitingKind ? { waitingKind: s.waitingKind } : {}),
      pendingPermission: toPendingView(s.pendingLatch),
      summary: s.summary,
      steps: s.steps.map((step) => ({ ...step })),
      stepCount: s.countedStepIds.size,
      plan: s.plan.map((entry) => ({ ...entry })),
      configOptions: {
        ...Object.fromEntries(s.discoveredOptions
          .filter(opt => opt.currentValue !== undefined)
          .map(opt => [opt.id, opt.currentValue!])),
        ...s.configOptions,
      },
      configOverrides: { ...s.preferences.overrides },
      ...(discovered && discovered.length > 0 ? { discoveredOptions: discovered.map((o) => ({ ...o })) } : {}),
      nativeFallbackSelection: s.nativeFallbackSelection ? { ...s.nativeFallbackSelection } : null,
      ...(s.contextUsage ? { contextUsage: { ...s.contextUsage } } : {}),
      ...(s.runId ? { currentRunId: s.runId } : {}),
      ...(s.errorCode ? { errorCode: s.errorCode } : {}),
      ...(s.errorMessage ? { errorMessage: s.errorMessage } : {}),
      updatedAt: s.updatedAt,
    };
  }

  function buildFrame(): AcpLeadStreamFrame {
    const ordered = [...sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((item) => toView(item));
    return { revision: globalRevision, sessions: ordered };
  }

  function notifyNow(): void {
    if (broadcastTimer) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    for (const wake of streamSubscribers) {
      try {
        wake();
      } catch {
        // Ignore subscriber wake failures cleanly.
      }
    }
  }

  function scheduleNotify(immediate: boolean): void {
    globalRevision += 1;
    if (immediate) {
      notifyNow();
      return;
    }
    if (!broadcastTimer) {
      broadcastTimer = setTimeout(() => {
        broadcastTimer = null;
        notifyNow();
      }, 60);
    }
  }

  function createEmptyState(sessionId: string): InternalLeadSession {
    return {
      sessionId,
      active: false,
      agentId: null,
      agentName: null,
      emblem: null,
      status: 'idle',
      summary: '',
      steps: [],
      seenStepIds: new Set<string>(),
      turnStartedAt: 0,
      countedStepIds: new Set<string>(),
      plan: [],
      configOptions: {},
      preferences: leadPreferences(),
      discoveredOptions: [],
      nativeFallbackSelection: null,
      contextUsage: null,
      updatedAt: Date.now(),
      acpSessionId: null,
      acpSessionAgentId: null,
      acpSessionCwd: null,
      codexSlot: null,
      acpSessionGeneration: 0,
      acpSessionHealth: 'healthy',
      acpSessionRetiredReason: null,
      acpSessionRetiredAt: null,
      acpPromptPending: false,
      conn: null,
      processEntry: null,
      bridge: null,
      connAgentId: null,
      connCodexSlot: null,
      connLaunchAgent: null,
      connResolvedPath: null,
      connFingerprint: null,
      connCwd: null,
      connAcpSessionId: null,
      appliedConfigSignature: null,
      historySynced: false,
      hasCommittedInitialSync: false,
      needsReconnectReminder: false,
      lastSyncedSystemHash: null,
      lastSyncedTeamEnabled: null,
      lastSentMessageCount: 0,
      lastSentMessageId: null,
      injectedSteerMessageIds: new Set(),
      turnCount: 0,
      turnEpoch: 0,
      handoffEpoch: 0,
      turnActive: false,
      configUpdateActive: 0,
      staleAfterTurn: false,
      isChildSession: false,
      pendingLatch: null,
      pendingClose: null,
      settling: null,
      activeTurnCancel: null,
      permissionChain: Promise.resolve(),
      lastDurableFlushAt: 0,
      durableTimer: null,
      idleTimer: null,
      runId: `acp-lead-${randomUUID().slice(0, 8)}`,
      outputTail: '',
      leadAfterSeq: undefined,
    };
  }

  async function resolveSessionLeadAccount(
    state: InternalLeadSession,
    agentConfig: AcpAgentConfig,
  ): Promise<{ readonly agent: AcpAgentConfig; readonly codexSlot: CodexSlot | null }> {
    if (agentConfig.id !== 'codex') {
      state.codexSlot = null;
      return { agent: agentConfig, codexSlot: null };
    }
    const slotArg = state.codexSlot ?? (state.acpSessionId ? 'local' : undefined);
    const resolved = await resolveCodexAccount(agentConfig, store.getProfileDir(), slotArg);
    state.codexDual = supportsCodexAccounts(agentConfig) && Boolean(store.getProfileDir());
    state.codexSlot = resolved.slot;
    return { agent: resolved.agent, codexSlot: resolved.slot };
  }

  function resetAgentScopedSessionState(state: InternalLeadSession, clearConfigAndMeta = true): void {
    state.codexDual = false;
    state.parked = undefined;
    state.accountReplay = false;
    if (clearConfigAndMeta) {
      state.agentName = null;
      state.emblem = null;
      state.discoveredOptions = [];
      state.appliedConfigSignature = null;
      state.configOptions = {};
      state.preferences = leadPreferences();
    }
    resetActiveThread(state);
  }

  // An interrupted turn invalidates only this thread, not the other account or pending handoff.
  function resetActiveThread(state: InternalLeadSession): void {
    state.cursor = undefined;
    state.replayUsage = undefined;
    state.preferences.restore = {};
    state.acpSessionId = null;
    state.acpPromptPending = false;
    state.acpSessionAgentId = null;
    state.acpSessionCwd = null;
    state.acpSessionHealth = 'healthy';
    state.acpSessionRetiredReason = null;
    state.acpSessionRetiredAt = null;
    state.seenStepIds.clear();
    state.contextUsage = null;
    state.historySynced = false;
    state.hasCommittedInitialSync = false;
    state.needsReconnectReminder = false;
    state.lastSyncedSystemHash = null;
    state.lastSyncedTeamEnabled = null;
    state.lastSentMessageCount = 0;
    state.lastSentMessageId = null;
    state.injectedSteerMessageIds.clear();
  }

  function hydrateFromAgent(agent: unknown): InternalLeadSession {
    const rec = asObject(agent);
    const session = rec?.session;
    const sessionId = extractSessionId(session);
    const existing = sessions.get(sessionId);
    const state = existing ?? createEmptyState(sessionId);

    if (!existing) {
      const events = readSessionEvents(session);
      const inheritedCutIndex = findInheritedCutIndex(events);
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i];
        if (ev.type !== ACP_LEAD_RECORD_STATE) continue;
        const data = asObject(ev.data);
        if (!data) continue;
        const inherited = isInheritedSessionRecord(session, sessionId, ev, i, inheritedCutIndex, data);
        state.active = data.active === true;
        state.agentId = typeof data.agentId === 'string' ? data.agentId : null;
        state.agentName = typeof data.agentName === 'string' ? data.agentName : null;
        state.emblem = typeof data.emblem === 'string' ? data.emblem : null;
        state.configOptions = asObject(data.configOptions)
          ? { ...(data.configOptions as AcpConfigOptions) }
          : {};
        // Older records have no provenance. Preserve their selections until the user clears them.
        state.preferences = {
          overrides: { ...state.configOptions },
          inherit: data.inheritDefaults !== false,
          restore: !inherited && asObject(data.configRestore) ? { ...(data.configRestore as AcpConfigOptions) } : {},
        };
        state.nativeFallbackSelection = normalizeNativeSelection(data.nativeFallbackSelection);
        if (!inherited) {
          state.acpSessionId = typeof data.acpSessionId === 'string' ? data.acpSessionId : null;
          state.acpSessionAgentId = state.agentId;
          state.acpSessionCwd = typeof data.acpSessionCwd === 'string' ? data.acpSessionCwd : null;
          state.codexSlot = state.agentId === 'codex' && (state.active || state.acpSessionId !== null)
            ? (data.codexSlot === 'second' ? 'second' : 'local')
            : null;
          if (state.codexSlot && state.active) {
            state.cursor = readCursor(data.codexCursor);
            state.parked = readParkedThread(data.codexParked, state.codexSlot);
            state.accountReplay = data.codexReplay === true;
            state.replayUsage = normalizeAcpContextUsage(data.codexReplayUsage) ?? undefined;
          }
          state.acpSessionGeneration = typeof data.acpSessionGeneration === 'number' && Number.isFinite(data.acpSessionGeneration)
            ? Math.max(0, Math.floor(data.acpSessionGeneration))
            : 0;
          state.acpSessionRetiredReason = typeof data.acpSessionRetiredReason === 'string' ? data.acpSessionRetiredReason : null;
          state.acpSessionRetiredAt = typeof data.acpSessionRetiredAt === 'number' && Number.isFinite(data.acpSessionRetiredAt)
            ? data.acpSessionRetiredAt
            : null;
          // A tombstone record (acpSessionId null) may carry health/retirement metadata; a live id
          // may be suspect after a transport failure, but never retired.
          state.acpSessionHealth = state.acpSessionId === null
            ? (data.acpSessionHealth === 'retired' ? 'retired' : 'healthy')
            : (data.acpSessionHealth === 'suspect' ? 'suspect' : 'healthy');
          if (typeof data.hasCommittedInitialSync === 'boolean') {
            state.hasCommittedInitialSync = data.hasCommittedInitialSync;
          } else if (state.acpSessionId) {
            // Legacy records (0.5.3 / 0.5.4-3) lacked hasCommittedInitialSync, and legacy text-only
            // cancelled vs completed turns produce indistinguishable session events. Require an
            // explicit matching ACP_PLUGIN_RECORD_END with status === 'done' to distinguish a
            // committed turn; otherwise fail closed to a one-time initial resync.
            state.hasCommittedInitialSync = events.some((candidate, idx) => {
              if (candidate.type !== ACP_PLUGIN_RECORD_END) return false;
              const endData = asObject(candidate.data);
              if (!endData || isInheritedSessionRecord(session, sessionId, candidate, idx, inheritedCutIndex, endData)) {
                return false;
              }
              return endData.acpSessionId === state.acpSessionId && endData.status === 'done';
            });
          } else {
            state.hasCommittedInitialSync = false;
          }
          state.lastSyncedSystemHash = deserializeSystemSyncBaseline(data.systemSyncBaseline);
          if (typeof data.lastSyncedTeamEnabled === 'boolean') {
            state.lastSyncedTeamEnabled = data.lastSyncedTeamEnabled;
          }
          state.contextUsage = normalizeAcpContextUsage(data.contextUsage) ?? null;
          const hydratedUpdatedAt = typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) && data.updatedAt > 0
            ? data.updatedAt
            : 0;
          if (hydratedUpdatedAt > 0) {
            state.updatedAt = hydratedUpdatedAt;
          }
          // The process may have stopped before either retirement write succeeded.
          // Keep the selection and generation, but never resume an unconfirmed turn.
          if (data.acpPromptPending === true) {
            resetActiveThread(state);
            logAcpEvent('ACP_SESSION_RECOVERY_UNSETTLED', { sessionId, generation: state.acpSessionGeneration });
          }
          if (state.agentId && state.contextUsage) {
            const hydratedWindow = normalizeAdapterContextWindow(state.contextUsage.size);
            if (hydratedWindow !== undefined) {
              const prev = cachedContextWindowByAgent.get(state.agentId);
              if (
                !prev
                || hydratedUpdatedAt > prev.updatedAt
                || (hydratedUpdatedAt === prev.updatedAt && hydratedWindow > prev.contextWindow)
              ) {
                cachedContextWindowByAgent.set(state.agentId, {
                  contextWindow: hydratedWindow,
                  updatedAt: hydratedUpdatedAt,
                });
              }
            }
          }
        } else {
          // Forks replay parent history into a fresh external thread: keep the parent's account
          // slot (legacy records default to local) instead of the later default account.
          state.codexSlot = data.agentId === 'codex' ? (data.codexSlot === 'second' ? 'second' : 'local') : null;
        }
        if (state.active) {
          state.summary = state.agentName ? `由 ${state.agentName} 接管` : '外部编程助手已接管';
        }
        break;
      }
      sessions.set(sessionId, state);
    }

    const modelObj = asObject(rec?.model);
    if (typeof modelObj?.current === 'function') {
      const current = (modelObj.current as () => unknown)();
      const curRec = asObject(current);
      if (curRec?.provider === ACP_LEAD_PROVIDER && typeof curRec.model === 'string') {
        if (state.agentId && state.agentId !== curRec.model) {
          resetAgentScopedSessionState(state, true);
          state.codexSlot = null;
          state.handoffEpoch += 1;
        } else if (state.acpSessionAgentId && state.acpSessionAgentId !== curRec.model) {
          resetAgentScopedSessionState(state, false);
        }
        if (!state.active) {
          state.handoffEpoch += 1;
        }
        state.active = true;
        state.agentId = curRec.model;
      } else {
        const nativeCur = normalizeNativeSelection(current);
        if (nativeCur) {
          state.nativeFallbackSelection = nativeCur;
          if (state.active && !state.turnActive) {
            state.active = false;
            state.handoffEpoch += 1;
            state.discoveredOptions = [];
            state.appliedConfigSignature = null;
            resetAgentScopedSessionState(state, false);
            state.codexSlot = null;
            void closeSessionConnection(state);
          }
        }
      }
    }

    return state;
  }

  function appendRecordWithFn(
    fn: ((session: unknown, type: string, data: unknown) => unknown) | null,
    session: unknown,
    type: string,
    data: unknown,
  ): number | null {
    if (!session || !fn) return null;
    try {
      const seq = fn(session, type, data);
      return typeof seq === 'number' && Number.isFinite(seq) ? seq : null;
    } catch {
      return null;
    }
  }

  async function appendRecordSafe(session: unknown, type: string, data: unknown, canAppend?: () => boolean): Promise<number | null> {
    if (!session || disposed) return null;
    const fn = await ensureAppendRecord();
    if (!fn || disposed || canAppend?.() === false) return null;
    return appendRecordWithFn(fn, session, type, data);
  }

  function appendHandoffRecordSync(
    fn: ((session: unknown, type: string, data: unknown) => unknown) | null,
    session: unknown,
    data: Record<string, unknown>,
    shouldSkip: (last: ReturnType<typeof findLastLeadHandoff>) => boolean,
  ): number | null {
    if (!session || !fn) return null;
    if (shouldSkip(findLastLeadHandoff(session))) return null;
    return appendRecordWithFn(fn, session, ACP_LEAD_RECORD_HANDOFF, data);
  }

  async function appendHandoffRecordIfNeeded(
    session: unknown,
    data: Record<string, unknown>,
    shouldSkip: (last: ReturnType<typeof findLastLeadHandoff>) => boolean,
  ): Promise<number | null> {
    if (!session || disposed) return null;
    const fn = resolvedAppendRecord ?? await ensureAppendRecord();
    if (!fn || disposed) return null;
    return appendHandoffRecordSync(fn, session, data, shouldSkip);
  }

  function buildStateRecordPayload(state: InternalLeadSession): Record<string, unknown> {
    const systemSyncBaseline = serializeSystemSyncBaseline(state.lastSyncedSystemHash);
    return {
      sessionId: state.sessionId,
      active: state.active,
      agentId: state.agentId,
      agentName: state.agentName,
      emblem: state.emblem,
      acpSessionId: state.acpSessionId,
      acpSessionCwd: state.acpSessionCwd,
      ...(state.agentId === 'codex' && state.codexSlot ? { codexSlot: state.codexSlot } : {}),
      ...(state.cursor ? {codexCursor:state.cursor} : {}),
      ...(state.parked ? {codexParked:state.parked} : {}),
      ...(state.accountReplay ? {codexReplay:true} : {}),
      ...(state.accountReplay && state.replayUsage ? {codexReplayUsage:state.replayUsage} : {}),
      acpSessionGeneration: state.acpSessionGeneration,
      ...(state.acpPromptPending ? { acpPromptPending: true } : {}),
      acpSessionHealth: state.acpSessionHealth,
      ...(state.acpSessionRetiredReason ? { acpSessionRetiredReason: state.acpSessionRetiredReason } : {}),
      ...(state.acpSessionRetiredAt ? { acpSessionRetiredAt: state.acpSessionRetiredAt } : {}),
      hasCommittedInitialSync: state.hasCommittedInitialSync,
      ...(systemSyncBaseline ? { systemSyncBaseline } : {}),
      ...(state.lastSyncedTeamEnabled !== null ? { lastSyncedTeamEnabled: state.lastSyncedTeamEnabled } : {}),
      configOptions: { ...state.preferences.overrides },
      inheritDefaults: state.preferences.inherit,
      configRestore: { ...state.preferences.restore },
      nativeFallbackSelection: state.nativeFallbackSelection,
      ...(state.contextUsage ? { contextUsage: { ...state.contextUsage } } : {}),
      updatedAt: Date.now(),
    };
  }

  function appendStateRecordSync(
    fn: ((session: unknown, type: string, data: unknown) => unknown) | null,
    session: unknown,
    state: InternalLeadSession,
  ): number | null {
    return appendRecordWithFn(fn, session, ACP_LEAD_RECORD_STATE, buildStateRecordPayload(state));
  }

  function appendStateRecord(session: unknown, state: InternalLeadSession, canAppend?: () => boolean): Promise<number | null> {
    if (disposed) return Promise.resolve(null);
    return appendRecordSafe(session, ACP_LEAD_RECORD_STATE, buildStateRecordPayload(state), canAppend);
  }

  const logger = (ctx as {
    logger?: { warn?: (message: string, detail?: Record<string, unknown>) => void };
  }).logger;

  /** Structured observability only: codes, reasons, counts and timing; never conversation text or credentials. */
  function logAcpEvent(code: string, detail: Record<string, unknown>): void {
    try {
      logger?.warn?.(code, detail);
    } catch {
      // Observability must never break a turn.
    }
  }

  /** Retry once. If the store stays unavailable, the pre-dispatch record still blocks resume. */
  async function persistRetirement(
    session: unknown,
    state: InternalLeadSession,
    canAppend: () => boolean,
    reason: string,
  ): Promise<void> {
    const seq = await appendStateRecord(session, state, canAppend);
    if (seq !== null || !canAppend()) return;
    logAcpEvent('ACP_STATE_TOMBSTONE_WRITE_FAILED', {
      sessionId: state.sessionId,
      generation: state.acpSessionGeneration,
      reason,
    });
    const retry = await appendStateRecord(session, state, canAppend);
    if (retry === null && canAppend()) {
      logAcpEvent('ACP_STATE_TOMBSTONE_RETRY_FAILED', { sessionId: state.sessionId, generation: state.acpSessionGeneration });
    }
  }

  /** Retire the external acpSessionId while keeping the PID-pool entry to finish draining. */
  function retireAcpSessionState(state: InternalLeadSession, reason: string): void {
    resetActiveThread(state);
    state.acpSessionHealth = 'retired';
    state.acpSessionRetiredReason = reason;
    state.acpSessionRetiredAt = Date.now();
    state.staleAfterTurn = true;
  }

  function flushDurableProgress(
    session: unknown,
    state: InternalLeadSession,
    type: typeof ACP_PLUGIN_RECORD_START | typeof ACP_PLUGIN_RECORD_UPDATE | typeof ACP_PLUGIN_RECORD_END,
    immediate: boolean,
    statusOverride?: 'done' | 'stopped' | 'error' | 'running' | 'waiting',
  ): void {
    if (!session || !resolvedAppendRecord) return;
    if (state.durableTimer && immediate) {
      clearTimeout(state.durableTimer);
      state.durableTimer = null;
    }
    const writeNow = () => {
      try {
        resolvedAppendRecord?.(session, type, {
          runId: state.runId,
          ...(type === ACP_PLUGIN_RECORD_START && state.leadAfterSeq !== undefined
            ? { leadAfterSeq: state.leadAfterSeq } : {}),
          acpSessionId: state.acpSessionId,
          childSessionId: null,
          parentSessionId: state.sessionId,
          agentId: state.agentId ?? 'unknown',
          agentName: state.agentName ?? state.agentId ?? 'ACP',
          emblem: state.emblem ?? 'AC',
          title: state.agentName ? `${state.agentName} 主会话直连` : '主会话直连',
          cwd: state.connCwd ?? '',
          status: statusOverride
            ?? (state.status === 'waiting_permission' ? 'waiting' : state.status === 'running' ? 'running' : state.status === 'error' ? 'error' : 'done'),
          ...(state.waitingKind ? { waitingKind: state.waitingKind } : {}),
          ...(state.errorCode ? { errorCode: state.errorCode } : {}),
          ...(state.errorMessage ? { errorMessage: state.errorMessage } : {}),
          activityPhase: state.pendingLatch ? 'waiting_approval' : state.turnActive ? 'tool' : 'idle',
          summary: state.summary,
          steps: state.steps.slice(-ACP_MAX_STEPS).map((s) => ({ ...s })),
          stepCount: state.countedStepIds.size,
          outputTail: '',
          startedAt: state.turnStartedAt,
          updatedAt: Date.now(),
          lastEventAt: Date.now(),
          eventCount: state.steps.length,
          turnCount: Math.max(1, state.turnCount),
        });
        state.lastDurableFlushAt = Date.now();
      } catch {
        // Durable progress failure must never abort the active turn stream.
      }
    };
    if (immediate) {
      writeNow();
      return;
    }
    const elapsed = Date.now() - state.lastDurableFlushAt;
    if (elapsed >= flushIntervalMs) {
      if (state.durableTimer) clearTimeout(state.durableTimer);
      state.durableTimer = null;
      writeNow();
      return;
    }
    if (!state.durableTimer) {
      const delay = Math.max(50, flushIntervalMs - elapsed);
      state.durableTimer = setTimeout(() => {
        state.durableTimer = null;
        writeNow();
      }, delay);
    }
  }

  async function closeSessionConnection(
    state: InternalLeadSession,
    retireSharedEntry = false,
    cancelReason: AcpTurnCancelReason = 'switch',
  ): Promise<void> {
    // Switching agents, restoring native mode, clearing a session or disposing the service
    // all share the same idempotent cancel once a turn owns the connection.
    const activeCancel = state.activeTurnCancel;
    if (activeCancel) {
      state.activeTurnCancel = null;
      try {
        activeCancel(cancelReason);
      } catch {
        // Forced cancellation is best-effort before teardown.
      }
    }
    clearIdleTimer(state);
    if (state.durableTimer) {
      clearTimeout(state.durableTimer);
      state.durableTimer = null;
    }
    if (state.pendingLatch && !state.pendingLatch.isSettled) {
      state.pendingLatch.cancel('Connection closed');
      state.pendingLatch = null;
    }
    const bridge = state.bridge;
    const conn = state.conn;
    const entry = state.processEntry;
    const acpSessionId = state.connAcpSessionId ?? state.acpSessionId;
    state.bridge = null;
    state.conn = null;
    state.processEntry = null;
    state.connAgentId = null;
    state.connCodexSlot = null;
    state.connLaunchAgent = null;
    state.connResolvedPath = null;
    state.connFingerprint = null;
    state.connCwd = null;
    state.connAcpSessionId = null;
    state.appliedConfigSignature = null;
    state.staleAfterTurn = false;
    state.historySynced = false;
    state.needsReconnectReminder = Boolean(state.acpSessionId);
    state.lastSentMessageCount = 0;
    state.lastSentMessageId = null;
    if (!bridge && !entry && !conn) {
      return state.pendingClose ?? Promise.resolve();
    }
    const ops: Promise<unknown>[] = [];
    if (bridge) {
      activeBridges.delete(bridge);
      ops.push(bridge.close().catch(() => undefined));
    }
    if (entry) {
      entry.activeSessions.delete(state.sessionId);
      entry.lastUsedAt = Date.now();
      if (retireSharedEntry) {
        retireSharedProcessEntry(entry);
      }
      if (entry.activeSessions.size === 0) {
        ops.push(closeSharedProcessEntry(entry));
      } else if (conn?.isAlive && conn.capabilities.closeSession && acpSessionId) {
        const stillReferenced = [...sessions.values()].some(
          (other) =>
            other.sessionId !== state.sessionId && other.processEntry === entry &&
            (other.acpSessionId === acpSessionId || other.connAcpSessionId === acpSessionId),
        );
        if (!stillReferenced) {
          ops.push(conn.closeSession(acpSessionId).catch(() => undefined));
        }
      }
    } else if (conn) {
      ops.push(conn.close().catch(() => undefined));
    }
    const prev = state.pendingClose;
    let closePromise!: Promise<void>;
    closePromise = Promise.allSettled([prev, ...ops]).then(() => {
      if (state.pendingClose === closePromise) {
        state.pendingClose = null;
      }
    });
    state.pendingClose = closePromise;
    return closePromise;
  }

  function resolveGlobalDefaultNative(): AcpLeadNativeModelRef | null {
    const defSvc = typeof ctx?.get === 'function'
      ? asObject(ctx.get('agentDefaultModel' as never))
      : null;
    for (const methodName of ['currentSelection', 'current', 'getSelection', 'readSelection']) {
      if (typeof defSvc?.[methodName] === 'function') {
        try {
          const picked = normalizeNativeSelection((defSvc[methodName] as () => unknown)());
          if (picked) return picked;
        } catch {
          // Try next accessor cleanly.
        }
      }
    }
    return null;
  }

  function resolveFallbackModelForState(state: InternalLeadSession | undefined): AcpLeadNativeModelRef | null {
    return state?.nativeFallbackSelection ?? resolveGlobalDefaultNative();
  }

  function pushStep(state: InternalLeadSession, step: AcpStepEntry): void {
    state.countedStepIds.add(step.id);
    pushBoundedStep(state.steps, step, ACP_MAX_STEPS, state.seenStepIds);
  }

  function resetSteps(state: InternalLeadSession, clearSeen = false): void {
    state.steps = [];
    state.countedStepIds.clear();
    if (clearSeen) {
      state.seenStepIds.clear();
    }
  }

  function extractReasoningSpec(
    options: readonly AcpDiscoveredOption[],
    activeConfigOptions?: Readonly<AcpConfigOptions> | null,
  ): {
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[];
    readonly defaultEffort?: string;
  } | undefined {
    const control = resolveAcpReasoningControl(options, activeConfigOptions);
    if (!control || control.efforts.length === 0) return undefined;
    const efforts = control.efforts.map((tier) => ({
      id: tier.id,
      name: tier.name,
      ...(tier.description ? { description: tier.description } : {}),
    }));
    const defaultEffort = control.defaultEffort && efforts.some((e) => e.id === control.defaultEffort)
      ? control.defaultEffort
      : undefined;
    return {
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  function invalidateWindow(state: InternalLeadSession): void {
    state.contextUsage = null;
    state.replayUsage = undefined;
    if (state.agentId) recomputeCachedContextWindow(state.agentId);
  }

  function recomputeCachedContextWindow(agentId: string): void {
    let bestWindow: number | undefined;
    let newestUpdatedAt = 0;
    for (const s of sessions.values()) {
      if (!s.active || s.agentId !== agentId) continue;
      const w = normalizeAdapterContextWindow(s.contextUsage?.size);
      if (w !== undefined) {
        bestWindow = bestWindow === undefined ? w : Math.max(bestWindow, w);
        if (s.updatedAt > newestUpdatedAt) newestUpdatedAt = s.updatedAt;
      }
    }
    if (bestWindow !== undefined) {
      cachedContextWindowByAgent.set(agentId, {
        contextWindow: bestWindow,
        updatedAt: newestUpdatedAt || Date.now(),
      });
    } else {
      cachedContextWindowByAgent.delete(agentId);
    }
  }

  function resolveAgentContextWindow(agentId: string): number {
    // The driver runs inside an initiator scope. Only unscoped catalog lookups
    // describe the assistant as a whole and may use its aggregate capacity.
    const agents = ctx?.get('agents' as never) as {currentInitiator?(): {session: unknown} | undefined} | undefined;
    const caller = agents?.currentInitiator?.();
    if (caller) {
      const owner = sessions.get(extractSessionId(caller.session));
      const size = owner?.active && owner.agentId === agentId ? owner.contextUsage?.size : undefined;
      return normalizeAdapterContextWindow(size) ?? ACP_DEFAULT_CONTEXT_WINDOW;
    }
    let activeMax: number | undefined;
    for (const s of sessions.values()) {
      if (!s.active || s.agentId !== agentId) continue;
      const w = normalizeAdapterContextWindow(s.contextUsage?.size);
      if (w !== undefined) {
        activeMax = activeMax === undefined ? w : Math.max(activeMax, w);
      }
    }
    return (
      activeMax
      ?? normalizeAdapterContextWindow(cachedContextWindowByAgent.get(agentId)?.contextWindow)
      ?? ACP_DEFAULT_CONTEXT_WINDOW
    );
  }

  async function resolveReasoningSpecForModel(
    agentId: string,
    defaultConfigOptions?: Readonly<AcpConfigOptions> | null,
  ): Promise<{
    readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[];
    readonly defaultEffort?: string;
  } | undefined> {
    const activeSessions = [...sessions.values()]
      .filter((s) => s.active && s.agentId === agentId)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const specs: Array<ReturnType<typeof extractReasoningSpec>> = [];
    if (activeSessions.length > 0) {
      for (const s of activeSessions) {
        const opts = s.discoveredOptions.length > 0
          ? s.discoveredOptions
          : await resolveDiscoveredOptionsForAgent(agentId, s);
        specs.push(extractReasoningSpec(opts, s.configOptions ?? defaultConfigOptions));
      }
    } else {
      const opts = await resolveDiscoveredOptionsForAgent(agentId);
      specs.push(extractReasoningSpec(opts, defaultConfigOptions));
    }

    const effortMap = new Map<string, { readonly id: string; readonly name: string; readonly description?: string }>();
    for (const spec of specs) {
      if (!spec) continue;
      for (const tier of spec.efforts) {
        if (!effortMap.has(tier.id)) {
          effortMap.set(tier.id, tier);
        }
      }
    }

    const agentsSvc = typeof ctx?.get === 'function'
      ? (ctx.get('agents' as never) as { list?: () => readonly unknown[] } | undefined)
      : undefined;
    if (typeof agentsSvc?.list === 'function') {
      for (const ag of agentsSvc.list()) {
        const cur = asObject((asObject(ag)?.model as { current?: () => unknown } | undefined)?.current?.());
        if (
          cur?.provider === ACP_LEAD_PROVIDER
          && cur.model === agentId
          && typeof cur.reasoningEffort === 'string'
          && cur.reasoningEffort.trim().length > 0
        ) {
          const effortId = cur.reasoningEffort;
          if (!effortMap.has(effortId)) {
            effortMap.set(effortId, { id: effortId, name: effortId });
          }
        }
      }
    }

    if (effortMap.size === 0) return undefined;
    const defaultEffort = specs[0]?.defaultEffort && effortMap.has(specs[0].defaultEffort)
      ? specs[0].defaultEffort
      : undefined;
    return {
      efforts: [...effortMap.values()],
      ...(defaultEffort ? { defaultEffort } : {}),
    };
  }

  function emitAdaptersUpdated(): void {
    (ctx as unknown as { emit?: (event: string, ...args: unknown[]) => void })?.emit?.('llm/adapters-updated');
  }

  async function resolveDefaultCodexSlot(): Promise<CodexSlot | null> {
    try {
      const loaded = await store.load();
      const agent = loaded.ok ? loaded.state.agents.find((item) => item.id === 'codex') : undefined;
      if (!agent) return null;
      const resolved = await resolveCodexAccount(agent, store.getProfileDir(), undefined);
      return resolved.slot;
    } catch {
      // Default account unreadable: omit default capability hints rather than guessing local.
      return null;
    }
  }

  async function resolveDiscoveredOptionsForAgent(
    agentId: string,
    preferredState?: InternalLeadSession,
  ): Promise<readonly AcpDiscoveredOption[]> {
    if (preferredState?.agentId === agentId && preferredState.discoveredOptions.length > 0) {
      return preferredState.discoveredOptions;
    }
    const isCodex = agentId === 'codex';
    const defaultSlot = isCodex ? await resolveDefaultCodexSlot() : null;
    const boundToAgent = Boolean(preferredState && preferredState.agentId === agentId);
    if (isCodex && defaultSlot === null && !boundToAgent) return [];
    const targetSlot = isCodex
      ? (boundToAgent && preferredState ? (preferredState.codexSlot ?? 'local') : defaultSlot)
      : null;
    const cacheKey = leadOptionCacheKey(agentId, targetSlot);
    for (const s of sessions.values()) {
      if (
        s.active &&
        s.agentId === agentId &&
        s.discoveredOptions.length > 0 &&
        (!isCodex || (s.codexSlot ?? 'local') === targetSlot)
      ) {
        return s.discoveredOptions;
      }
    }
    if (deps.getCachedDiscoveredOptions && (!isCodex || (defaultSlot !== null && targetSlot === defaultSlot))) {
      try {
        const loaded = await deps.getCachedDiscoveredOptions(agentId);
        if (Array.isArray(loaded) && loaded.length > 0) {
          const cloned = loaded.map((o) => ({ ...o }));
          cachedOptionsByAgent.set(cacheKey, cloned);
          return cloned;
        }
      } catch {
        // Ignore probe-cache read failures cleanly.
      }
    }
    const memCached = cachedOptionsByAgent.get(cacheKey);
    if (memCached && memCached.length > 0) return memCached;
    return [];
  }

  function syncDiscoveredOptions(agentId: string, options: readonly AcpDiscoveredOption[], probeSlot: CodexSlot): void {
    if (!agentId || !Array.isArray(options) || options.length === 0) return;
    const cloned = options.map((o) => ({ ...o }));
    cachedOptionsByAgent.set(leadOptionCacheKey(agentId, probeSlot), cloned);
    let updatedAny = false;
    for (const s of sessions.values()) {
      if (s.agentId === agentId && (agentId !== 'codex' || (s.codexSlot ?? 'local') === probeSlot)) {
        s.discoveredOptions = cloned.map((o) => ({ ...o }));
        s.updatedAt = Date.now();
        updatedAny = true;
      }
    }
    if (updatedAny) scheduleNotify(true);
  }

  function syncSingleSessionSelection(
    state: InternalLeadSession,
    dshAgent: unknown,
    reasoningEffort?: string,
  ): void {
    if (disposed) return;
    const modelCtrl = asObject(dshAgent)?.model as { current?: () => unknown; select?: (sel: unknown) => void } | undefined;
    if (!state.active || !state.agentId || typeof modelCtrl?.select !== 'function') return;
    const cur = typeof modelCtrl.current === 'function' ? asObject(modelCtrl.current()) : null;
    if (cur?.provider === ACP_LEAD_PROVIDER && cur.model === state.agentId && cur.reasoningEffort === reasoningEffort) {
      return;
    }
    // Strictly per-session selection; NEVER write ctx.agentDefaultModel.saveSelection.
    modelCtrl.select({
      provider: ACP_LEAD_PROVIDER,
      model: state.agentId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    });
  }

  function captureDiscoveredOptions(
    state: InternalLeadSession,
    agent: AcpAgentConfig,
    resolvedPath: string | null,
    options: readonly AcpDiscoveredOption[],
    capabilities?: AcpAgentCapabilitiesView | null,
    protocolVersion?: number | null,
    dshAgent?: unknown,
  ): void {
    if (!Array.isArray(options) || options.length === 0) return;
    const cloned = options.map((o) => ({ ...o }));
    const optionKey = leadOptionCacheKey(agent.id, state.codexSlot);
    const prevCached = cachedOptionsByAgent.get(optionKey);
    const catalogChanged = JSON.stringify(prevCached ?? null) !== JSON.stringify(cloned);
    state.discoveredOptions = cloned;
    cachedOptionsByAgent.set(optionKey, cloned);
    if (deps.recordDiscoveredOptions && resolvedPath) {
      const launchAgent = state.connLaunchAgent ?? agent;
      void Promise.resolve(
        deps.recordDiscoveredOptions(launchAgent, resolvedPath, cloned, capabilities ?? null, protocolVersion ?? null),
      ).catch(() => undefined);
    }
    const control = resolveAcpReasoningControl(cloned, state.configOptions);
    const nextEffort = control?.currentEffort ?? control?.defaultEffort;
    if (dshAgent) {
      syncSingleSessionSelection(state, dshAgent, nextEffort);
    }
    if (catalogChanged) {
      emitAdaptersUpdated();
    }
    scheduleNotify(true);
  }

  async function applySessionConfigOptions(
    conn: AcpClientConnection,
    acpSessionId: string,
    state: InternalLeadSession,
    desired: AcpConfigOptions,
    agentConfig?: AcpAgentConfig,
    dshAgent?: unknown,
    strict = false,
    implicitKeys?: ReadonlySet<string>,
    rejectedImplicitIds?: Set<string>,
    mutatedRef?: { applied: boolean },
    signal?: AbortSignal,
    isTurnDead?: () => boolean,
  ): Promise<void> {
    const assertCurrent = () => {
      if (disposed || signal?.aborted || isTurnDead?.()) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead config sync aborted.');
      }
    };
    const { restore } = state.preferences;
    const entries = Object.entries(leadConfigWrites(state.preferences, state.configOptions, desired));
    if (entries.length === 0) return;
    const sig = JSON.stringify([...entries].sort(([a], [b]) => a.localeCompare(b)));
    // An assistant can report changed values after the last successful write.
    const reported = conn.getSessionDiscoveredOptions(acpSessionId);
    if (state.appliedConfigSignature === sig && !reported.some(opt => opt.currentValue !== undefined &&
      Object.hasOwn(desired, opt.id) && desired[opt.id] !== opt.currentValue)) return;
    const KIND_PRIORITY: Record<string, number> = {
      model: 0,
      thought_level: 1,
      model_config: 2,
      mode: 3,
    };
    const orderedEntries = [...entries].sort(([idA], [idB]) => {
      const sessionOpts = conn.getSessionDiscoveredOptions(acpSessionId);
      const optA = sessionOpts.find((candidate) => candidate.id === idA);
      const optB = sessionOpts.find((candidate) => candidate.id === idB);
      const kindA = acpConfigKind(optA ?? { id: idA });
      const kindB = acpConfigKind(optB ?? { id: idB });
      const rankA = kindA ? (KIND_PRIORITY[kindA] ?? 4) : 4;
      const rankB = kindB ? (KIND_PRIORITY[kindB] ?? 4) : 4;
      return rankA - rankB || idA.localeCompare(idB);
    });
    const reconcileSkippedImplicit = (skippedId: string, rejectedValue?: AcpOptionValue) => {
      const liveOpt = conn.getSessionDiscoveredOptions(acpSessionId).find((candidate) => candidate.id === skippedId);
      if (!liveOpt) {
        delete state.configOptions[skippedId];
        rejectedImplicitIds?.add(skippedId);
        return;
      }
      if (liveOpt.type === 'boolean') {
        if (typeof liveOpt.currentValue === 'boolean' && liveOpt.currentValue !== rejectedValue) {
          state.configOptions[skippedId] = liveOpt.currentValue;
        } else {
          delete state.configOptions[skippedId];
          rejectedImplicitIds?.add(skippedId);
        }
        return;
      }
      const liveChoices = flattenAcpOptionChoices(liveOpt);
      if (
        typeof liveOpt.currentValue === 'string' &&
        liveOpt.currentValue !== rejectedValue &&
        (liveChoices.length === 0 || liveChoices.some((c) => c.value === liveOpt.currentValue))
      ) {
        state.configOptions[skippedId] = liveOpt.currentValue;
      } else {
        delete state.configOptions[skippedId];
        rejectedImplicitIds?.add(skippedId);
      }
    };
    for (const [id, value] of orderedEntries) {
      assertCurrent();
      const opt = conn.getSessionDiscoveredOptions(acpSessionId).find((candidate) => candidate.id === id);
      const isImplicit = implicitKeys?.has(id) === true;
      if (isImplicit && conn.hasSessionConfigCatalogue(acpSessionId)) {
        if (!opt) {
          reconcileSkippedImplicit(id);
          continue;
        }
        if (opt.type === 'boolean') {
          if (typeof value !== 'boolean') {
            reconcileSkippedImplicit(id, value);
            continue;
          }
        } else {
          const choices = flattenAcpOptionChoices(opt);
          if (typeof value !== 'string' || (choices.length > 0 && !choices.some((c) => c.value === value))) {
            reconcileSkippedImplicit(id, value);
            continue;
          }
        }
      }
      const restoring = !Object.hasOwn(state.configOptions, id);
      // Saving a single field must not resend inherited settings (especially approval mode).
      // A preserved effort still needs validation after a model change.
      const inherited = !isImplicit && !Object.hasOwn(state.preferences.overrides, id);
      if ((!strict || inherited) && opt?.currentValue === value) {
        if (restoring) delete restore[id];
        continue;
      }
      const kind = acpConfigKind(opt ?? { id });
      const fallback = (kind === 'mode' || kind === 'model') && typeof value === 'string' ? kind : undefined;
      try {
        const updated = await conn.setConfigOption(acpSessionId, id, value, undefined, opt?.fallbackKind ?? fallback, signal);
        if (restoring) delete restore[id];
        else if (!Object.hasOwn(restore, id) && opt?.currentValue !== undefined && opt.currentValue !== value) {
          restore[id] = opt.currentValue;
        }
        if (mutatedRef) mutatedRef.applied = true;
        assertCurrent();
        if (agentConfig && updated.length > 0) {
          captureDiscoveredOptions(state, agentConfig, state.connResolvedPath, updated, conn.capabilities, conn.protocolVersion, dshAgent);
        }
      } catch (err) {
        assertCurrent();
        if ((!strict || isImplicit) && err instanceof AcpProtocolError && (err.code === 'ACP_METHOD_NOT_FOUND' || err.code === 'ACP_RPC_-32602')) {
          if (isImplicit) {
            reconcileSkippedImplicit(id, value);
          }
          continue;
        }
        throw err;
      }
    }
    const effectiveEntries = Object.entries(state.configOptions).sort(([a], [b]) => a.localeCompare(b));
    state.appliedConfigSignature = effectiveEntries.length > 0 ? JSON.stringify(effectiveEntries) : null;
  }

  async function convertMessagePartsToBlocks(
    parts: unknown,
    conn: AcpClientConnection,
    agentDisplayName: string,
    state: InternalLeadSession,
    signal: AbortSignal | undefined,
    isTurnDead: () => boolean,
  ): Promise<AcpPromptBlock[]> {
    const blocks: AcpPromptBlock[] = [];
    if (!Array.isArray(parts)) return blocks;
    const attachments = typeof ctx?.get === 'function'
      ? (ctx.get('attachments' as never) as {
          readImage?: (ref: unknown, signal?: AbortSignal) => Promise<{ data: Uint8Array; ref?: { mediaType?: string } }>;
          fileHostPath?: (ref: unknown) => string | undefined;
          imageHostPath?: (ref: unknown) => string | undefined;
        } | undefined)
      : undefined;

    const resolveHostPath = (kind: 'image' | 'file', ref: Record<string, unknown>): string => {
      if (kind === 'image' && typeof attachments?.imageHostPath === 'function') {
        try {
          const path = attachments.imageHostPath(ref);
          if (path) return path;
        } catch {
          // Fall back to fileHostPath below.
        }
      }
      if (typeof attachments?.fileHostPath === 'function') {
        try {
          return attachments.fileHostPath(ref) ?? '';
        } catch {
          return '';
        }
      }
      return '';
    };

    for (const rawPart of parts) {
      const part = asObject(rawPart);
      if (!part) continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
        blocks.push({ type: 'text', text: part.text });
        continue;
      }
      if (part.type === 'file') {
        const ref = asObject(part.attachment) ?? part;
        const name = typeof ref.name === 'string' && ref.name ? ref.name : 'file';
        const bytes = typeof ref.bytes === 'number' ? ref.bytes : 0;
        const id = typeof ref.attachmentId === 'string' ? ref.attachmentId : '';
        const mediaType = normalizeDeclaredMediaType(
          typeof ref.mediaType === 'string' ? ref.mediaType : (typeof ref.mimeType === 'string' ? ref.mimeType : undefined),
        );
        const hostPath = resolveHostPath('file', ref);
        blocks.push({
          type: 'text',
          text: `[附件文件：${name}（${bytes} 字节${mediaType ? `，type=${mediaType}` : ''}${id ? `，id=${id}` : ''}${hostPath ? `，path=${hostPath}` : ''}）]`,
        });
        continue;
      }
      if (part.type === 'image') {
        const ref = asObject(part.attachment) ?? part;
        const name = typeof ref.name === 'string' && ref.name
          ? ref.name
          : typeof ref.attachmentId === 'string' && ref.attachmentId
            ? ref.attachmentId
            : 'image';
        if (part.offloaded === true) {
          const hostPath = resolveHostPath('image', ref);
          blocks.push({
            type: 'text',
            text: `[附件图片已卸载占位：文件名=${name}${hostPath ? `，path=${hostPath}` : ''}]`,
          });
          continue;
        }
        if (conn.capabilities.promptImage && typeof attachments?.readImage === 'function') {
          try {
            const stored = await attachments.readImage(ref, signal);
            if (isTurnDead()) return blocks;
            const declaredMediaType = stored.ref?.mediaType
              ?? (typeof ref.mediaType === 'string' ? ref.mediaType : undefined);
            const mimeType = resolveImageMediaType(stored.data, declaredMediaType);
            const data = Buffer.from(stored.data).toString('base64');
            blocks.push({ type: 'image', mimeType, data });
            continue;
          } catch (err) {
            if (isTurnDead()) return blocks;
            const msg = sanitizeAcpDisplayText(err instanceof Error ? err.message : String(err), 120);
            const hostPath = resolveHostPath('image', ref);
            blocks.push({
              type: 'text',
              text: `[附件图片读取失败，已降级为文本提示：文件名=${name}${hostPath ? `，path=${hostPath}` : ''}，原因=${msg}]`,
            });
            pushStep(state, {
              id: `img-warn-${Date.now()}-${state.steps.length}`,
              status: 'warn',
              kind: '附件降级',
              detail: `图片 ${name} 读取失败：${msg}`,
            });
            continue;
          }
        }
        const hostPath = resolveHostPath('image', ref);
        blocks.push({
          type: 'text',
          text: `[附件图片未发送：当前外部助手 (${agentDisplayName}) 不支持图片输入，文件名=${name}${hostPath ? `，path=${hostPath}` : ''}]`,
        });
        pushStep(state, {
          id: `img-unsupported-${Date.now()}-${state.steps.length}`,
          status: 'warn',
          kind: '附件降级',
          detail: `${agentDisplayName} 不支持图片输入，已附加文本提示 (${name})`,
        });
        continue;
      }
      const partType = typeof part.type === 'string' && part.type.trim() ? part.type.trim() : '';
      const otherRef = asObject(part.attachment) ?? (partType && (typeof part.attachmentId === 'string' || typeof part.name === 'string' || typeof part.mediaType === 'string' || typeof part.mimeType === 'string') ? part : null);
      if (partType && otherRef) {
        const name = typeof otherRef.name === 'string' && otherRef.name
          ? otherRef.name
          : typeof otherRef.attachmentId === 'string' && otherRef.attachmentId
            ? otherRef.attachmentId
            : partType;
        const bytes = typeof otherRef.bytes === 'number' && otherRef.bytes > 0 ? otherRef.bytes : 0;
        const id = typeof otherRef.attachmentId === 'string' ? otherRef.attachmentId : '';
        const mediaType = normalizeDeclaredMediaType(
          typeof otherRef.mediaType === 'string'
            ? otherRef.mediaType
            : (typeof otherRef.mimeType === 'string' ? otherRef.mimeType : undefined),
        );
        const hostPath = resolveHostPath('file', otherRef);
        blocks.push({
          type: 'text',
          text: `[附件(${partType})：${name}（${bytes > 0 ? `${bytes} 字节` : '未知大小'}${mediaType ? `，type=${mediaType}` : ''}${id ? `，id=${id}` : ''}${hostPath ? `，path=${hostPath}` : ''}）]`,
        });
      }
    }
    return blocks;
  }

  interface PromptSyncSnapshot {
    readonly systemHash: string;
    readonly teamEnabled: boolean;
  }

  async function buildPromptBlocksForTurn(
    options: LeadGenerateOptions,
    state: InternalLeadSession,
    conn: AcpClientConnection,
    agentConfig: AcpAgentConfig,
    dshAgent: unknown,
    cwd: string,
    isTurnDead: () => boolean,
  ): Promise<{ readonly blocks: AcpPromptBlock[]; readonly syncSnapshot: PromptSyncSnapshot }> {
    const blocks: AcpPromptBlock[] = [];
    const messages = options.messages;
    const assertCurrent = () => {
      if (isTurnDead()) throw new AcpLeadError('ACP_ABORTED', 'Lead context assembly superseded or aborted.');
    };
    const teamEnabled = isAgentTeamEnabled(ctx, dshAgent);
    const purposes = new Map<string, string>();
    const cleaned = collectCleanedSystemText(options.system, messages, purposes);
    const catalog: AcpBridgeCatalogSnapshot = state.bridge
      ? await state.bridge.getCatalogSnapshot(options.signal ?? new AbortController().signal, purposes)
      : { bridgeConnected: false, isSubagent: state.isChildSession, teamEnabled, uiTools: [], hostTools: [], downstreamServers: [], activeNames: new Set() };
    assertCurrent();
    const section = renderAcpBridgeCatalogSection(catalog);
    const systemContext = [cleaned, section].filter(Boolean).join('\n\n');
    const currentSystemHash = computeFullSha256(systemContext);

    if (!state.historySynced) {
      blocks.push({ type: 'text', text: buildInitialSystemPrompt(systemContext, cwd, teamEnabled, catalog) });
      const nonSystem = messages.filter((m) => m.role !== 'system');
      if (nonSystem.length > 1) {
        const priorText = state.accountReplay
          ? accountHistory(nonSystem.slice(0, -1))
          : formatTranscriptHistory(nonSystem.slice(0, -1));
        if (priorText.trim()) {
          blocks.push({ type: 'text', text: `[先前对话历史]\n${priorText}` });
        }
      }
      const latest = nonSystem[nonSystem.length - 1];
      if (latest) {
        const converted = await convertMessagePartsToBlocks(latest.content, conn, agentConfig.displayName, state, options.signal, isTurnDead);
        assertCurrent();
        blocks.push(...converted);
      }
    } else {
      // Warm turn or post-reconnect resumed turn: propagate reconnect reminder and dynamic DSH context changes.
      if (state.needsReconnectReminder) {
        blocks.push({
          type: 'text',
          text: buildReconnectReminderText(cwd, teamEnabled, catalog),
        });
      }

      if (currentSystemHash !== state.lastSyncedSystemHash) {
        const guidance = state.needsReconnectReminder
          ? ''
          : bridgeToolGuidance('all', teamEnabled, state.isChildSession, catalog);
        blocks.push({ type: 'text', text: buildAuthoritativeSnapshotText([systemContext, guidance].filter(Boolean).join('\n\n')) });
      }
      if (teamEnabled !== state.lastSyncedTeamEnabled) {
        const notice = teamEnabled ? '团队模式已启用。' : '团队模式已关闭。';
        blocks.push({ type: 'text', text: `[DSH 会话上下文更新]\n${notice}` });
      }

      const trailingUnsentMessages = (list: readonly Record<string, unknown>[]): Record<string, unknown>[] => {
        const nonSystemList = list.filter((m) => m.role !== 'system');
        let lastAssistantIdx = -1;
        for (let i = nonSystemList.length - 1; i >= 0; i -= 1) {
          if (nonSystemList[i].role === 'assistant') {
            lastAssistantIdx = i;
            break;
          }
        }
        if (lastAssistantIdx >= 0 && lastAssistantIdx < nonSystemList.length - 1) {
          return nonSystemList.slice(lastAssistantIdx + 1);
        }
        return nonSystemList.length > 0 ? [nonSystemList[nonSystemList.length - 1]] : [];
      };
      let deltaMessages: readonly Record<string, unknown>[] = [];
      if (state.accountReplay) {
        const nonSystem = messages.filter(m => m.role !== 'system');
        const priorText = accountHistory(nonSystem.slice(0, -1), state.cursor, state.replayUsage);
        if (priorText) blocks.push({type:'text', text:'[先前对话历史]\n' + priorText});
        deltaMessages = nonSystem.slice(-1);
      } else if (state.lastSentMessageId) {
        let lastIdx = -1;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.id === state.lastSentMessageId) {
            lastIdx = i;
            break;
          }
        }
        deltaMessages = lastIdx >= 0
          ? messages.slice(lastIdx + 1).filter((m) => m.role !== 'system' && m.role !== 'assistant')
          : trailingUnsentMessages(messages);
      } else if (state.lastSentMessageCount > 0 && state.lastSentMessageCount < messages.length) {
        deltaMessages = messages.slice(state.lastSentMessageCount).filter((m) => m.role !== 'system' && m.role !== 'assistant');
      } else {
        deltaMessages = trailingUnsentMessages(messages);
      }
      for (const msg of deltaMessages) {
        const converted = await convertMessagePartsToBlocks(msg.content, conn, agentConfig.displayName, state, options.signal, isTurnDead);
        assertCurrent();
        blocks.push(...converted);
      }
    }

    if (blocks.length === 0) {
      blocks.push({ type: 'text', text: '(继续)' });
    }
    const syncSnapshot: PromptSyncSnapshot = {
      systemHash: currentSystemHash,
      teamEnabled,
    };
    return { blocks, syncSnapshot };
  }

  async function ensureLiveConnection(
    state: InternalLeadSession,
    agentConfig: AcpAgentConfig,
    dshAgent: unknown,
    dshSession: unknown,
    cwd: string,
    isStale: () => boolean,
    signal?: AbortSignal,
    staging = false,
  ): Promise<{ readonly conn: AcpClientConnection; readonly acpSessionId: string; readonly reconnected: boolean }> {
    const resolveBinary = deps.resolveBinary ?? resolveAcpBinary;
    const detected = await resolveBinary(agentConfig.command, { agentId: agentConfig.id });
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }
    if (!detected.found || !detected.resolvedPath) {
      throw new AcpLeadError('ACP_BINARY_NOT_FOUND', `External ACP command "${agentConfig.command}" was not found.`);
    }
    const secrets = await resolveAcpAgentSecrets(deps.credentials(), agentConfig);
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }
    const account = await resolveSessionLeadAccount(state, agentConfig);
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }
    const launchAgent = account.agent;
    const codexSlot = account.codexSlot;
    const fingerprint = computeAcpLeadProcessFingerprint(launchAgent, detected.resolvedPath);
    const secretsDigest = computeSecretsDigest(secrets);
    const bridgeFingerprint = JSON.stringify({
      lead: true,
      enabled: true,
    });
    const expectedConnKey = `${fingerprint}:${secretsDigest}:${bridgeFingerprint}`;
    const poolKey = `${agentConfig.id}\0${expectedConnKey}\0${codexSlot ?? ''}\0${cwd}`;

    if (
      !state.staleAfterTurn &&
      state.conn?.isUsable &&
      state.connAgentId === agentConfig.id &&
      state.connCodexSlot === codexSlot &&
      state.connFingerprint === expectedConnKey &&
      state.connCwd === cwd &&
      state.acpSessionId &&
      state.acpSessionHealth === 'healthy' &&
      state.processEntry !== null &&
      state.processEntry.state === 'ready'
    ) {
      clearIdleTimer(state);
      if (state.processEntry) {
        state.processEntry.lastUsedAt = Date.now();
      }
      state.bridge?.setTurnActive(true);
      return { conn: state.conn, acpSessionId: state.acpSessionId, reconnected: false };
    }

    await raceWithAbort(closeSessionConnection(state, state.staleAfterTurn), signal);
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }
    const loaded = await store.load();
    if (isStale()) {
      throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
    }

    const entry = await acquireSharedProcess(
      state.sessionId,
      poolKey,
      launchAgent,
      detected.resolvedPath,
      cwd,
      secrets,
      signal,
      state.codexDual && codexSlot ? () => deps.onCodexQuota?.(codexSlot) : undefined,
    );
    const conn = entry.conn;
    let bridge: AcpMcpBridgeHandle | null = null;
    let createdAcpSessionId: string | null = null;
    try {
      if (isStale()) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }

      let mcpServers: AcpMcpServerEntry[] = [];
      if (conn.capabilities.mcpHttp === true) {
        bridge = await createAcpMcpBridge({
          ctx,
          mode: 'lead',
          isSubagent: state.isChildSession,
          agent: dshAgent,
          policy: loaded.state.settings.mcpBridge,
          ...(deps.knownMcpServers ? { knownMcpServers: deps.knownMcpServers } : {}),
          isTeamModeEnabled: () => isAgentTeamEnabled(ctx, dshAgent),
          redact: (text) => conn.redact(text),
          isTurnActive: () => !disposed && state.turnActive,
        });
        conn.addRedactedSecrets([bridge.token]);
        activeBridges.add(bridge);
        mcpServers = [...bridge.mcpServerEntries];
        if (isStale()) {
          throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
        }
      }

      let acpSessionId: string;
      const canTryResume = Boolean(
        state.acpSessionId &&
        state.acpSessionAgentId === agentConfig.id &&
        state.acpSessionCwd === cwd,
      );
      let resumed = false;
      if (canTryResume && state.acpSessionId) {
        const previousAcpSessionId = state.acpSessionId;
        const previousGeneration = state.acpSessionGeneration;
        try {
          await conn.resumeOrLoadSession(previousAcpSessionId, cwd, undefined, mcpServers, signal);
          acpSessionId = previousAcpSessionId;
          resumed = true;
          logAcpEvent('ACP_SESSION_RECOVERY_RESUMED', {
            sessionId: state.sessionId,
            agentId: agentConfig.id,
            generation: previousGeneration,
          });
        } catch (err) {
          if (isStale()) {
            throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
          }
          const kind = classifyAcpResumeFailure(err);
          if (kind !== 'unsupported' && kind !== 'session-missing') {
            // Auth, transient and unverified failures do not prove the external session is gone.
            state.acpSessionHealth = 'suspect';
            if (!staging) await appendStateRecord(dshSession, state, () => !isStale());
            logAcpEvent('ACP_SESSION_RECOVERY_FAILED', {
              sessionId: state.sessionId,
              agentId: agentConfig.id,
              generation: previousGeneration,
              kind,
              code: err instanceof AcpProtocolError ? err.code : null,
            });
            if (kind === 'busy') {
              throw new AcpLeadError('ACP_RECOVERY_UNVERIFIED',
                'The other client is using this ACP session. Close the session there and retry to resume the same thread.');
            }
            if (kind === 'invalid-params') {
              throw new AcpLeadError('ACP_RECOVERY_UNVERIFIED',
                'The ACP adapter rejected the resume parameters. Check its configuration and retry. The previous session was preserved.');
            }
            throw new AcpLeadError(
              kind === 'auth'
                ? 'ACP_RECOVERY_AUTH_REQUIRED'
                : kind === 'transient'
                  ? 'ACP_RECOVERY_TRANSIENT'
                  : 'ACP_RECOVERY_UNVERIFIED',
              kind === 'auth'
                ? 'The external ACP session could not be resumed because authentication is required. The previous acpSessionId was preserved; re-authenticate and retry instead of starting a new session.'
                : kind === 'transient'
                  ? 'The external ACP session could not be resumed because of a transient transport or timeout failure. The previous acpSessionId was preserved; retry instead of starting a new session.'
                  : 'The external ACP session could not be resumed and the failure does not prove it is gone. The previous acpSessionId was preserved; retry or inspect the adapter before starting a new session.',
            );
          }
          logAcpEvent('ACP_SESSION_RECOVERY_REBUILD', {
            sessionId: state.sessionId,
            agentId: agentConfig.id,
            generation: previousGeneration,
            kind,
          });
          const created = await conn.newSession(cwd, undefined, mcpServers, signal);
          acpSessionId = created.sessionId;
          createdAcpSessionId = acpSessionId;
          state.acpSessionGeneration = previousGeneration + 1;
        }
      } else {
        const created = await conn.newSession(cwd, undefined, mcpServers, signal);
        acpSessionId = created.sessionId;
        createdAcpSessionId = acpSessionId;
        state.acpSessionGeneration += 1;
      }

      if (!staging && createdAcpSessionId && conn.capabilities.setTitle && !isStale()) {
        const title = await initialLeadTitle(ctx, dshSession, state.isChildSession).catch(() => {
          logAcpEvent('ACP_TITLE_SOURCE_UNAVAILABLE', { sessionId: state.sessionId });
          return undefined;
        });
        if (!isStale()) await conn.trySetInitialTitle(createdAcpSessionId, title, signal);
      }
      if (isStale()) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }

      state.conn = conn;
      state.processEntry = entry;
      state.bridge = bridge;
      state.connAgentId = agentConfig.id;
      state.connCodexSlot = codexSlot;
      state.connLaunchAgent = launchAgent;
      state.connResolvedPath = detected.resolvedPath;
      state.connFingerprint = expectedConnKey;
      state.connCwd = cwd;
      state.connAcpSessionId = acpSessionId;
      if (!resumed) {
        state.contextUsage = null;
        state.cursor = undefined;
        state.replayUsage = undefined;
        state.preferences.restore = {};
      }
      state.acpSessionId = acpSessionId;
      state.acpSessionAgentId = agentConfig.id;
      state.acpSessionCwd = cwd;
      state.acpSessionHealth = 'healthy';
      state.acpSessionRetiredReason = null;
      state.acpSessionRetiredAt = null;
      state.appliedConfigSignature = null;
      const resumedCommitted = resumed && state.hasCommittedInitialSync;
      state.historySynced = resumedCommitted;
      if (resumedCommitted) {
        state.needsReconnectReminder = true;
      } else {
        state.needsReconnectReminder = false;
        if (!resumed) {
          state.hasCommittedInitialSync = false;
          state.seenStepIds.clear();
        }
        state.lastSyncedSystemHash = null;
        state.lastSyncedTeamEnabled = null;
      }
      entry.lastUsedAt = Date.now();
      const sessionDiscovered = conn.getSessionDiscoveredOptions(acpSessionId);
      // A candidate must not change the DSH selection, caches or durable state before commit.
      if (staging) {
        state.discoveredOptions = sessionDiscovered.map(o => ({...o}));
        return {conn, acpSessionId, reconnected:true};
      }
      if (sessionDiscovered.length > 0) {
        captureDiscoveredOptions(
          state,
          agentConfig,
          detected.resolvedPath,
          sessionDiscovered,
          conn.capabilities,
          conn.protocolVersion,
          dshAgent,
        );
      } else if (dshAgent) {
        const modelObj = asObject(dshAgent)?.model as { current?: () => unknown } | undefined;
        const curRec = typeof modelObj?.current === 'function' ? asObject(modelObj.current()) : null;
        if (curRec?.provider !== ACP_LEAD_PROVIDER || curRec.model !== agentConfig.id) {
          syncSingleSessionSelection(state, dshAgent);
        }
      }
      // State records must land in order: a fire-and-forget connect write could otherwise
      // overwrite a later tombstone/recovery record and resurrect a stale acpSessionId.
      const stateSeq = await appendStateRecord(dshSession, state, () => !isStale());
      if (stateSeq === null && !isStale()) {
        logAcpEvent('ACP_STATE_RECORD_WRITE_FAILED', { sessionId: state.sessionId, phase: 'connect' });
      }
      if (isStale()) {
        throw new AcpLeadError('ACP_ABORTED', 'Lead connection superseded or aborted.');
      }
      return { conn, acpSessionId, reconnected: true };
    } catch (err) {
      if (bridge) {
        activeBridges.delete(bridge);
        await bridge.close().catch(() => undefined);
      }
      entry.activeSessions.delete(state.sessionId);
      entry.lastUsedAt = Date.now();
      if (entry.activeSessions.size === 0) {
        await closeSharedProcessEntry(entry);
      } else if (createdAcpSessionId && conn.isAlive && conn.capabilities.closeSession) {
        await conn.closeSession(createdAcpSessionId).catch(() => undefined);
      }
      throw err;
    }
  }

  async function* streamTurn(options: LeadGenerateOptions): AsyncIterable<LeadLlmStreamChunk> {
    if (disposed) {
      throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');
    }
    const agentsSvc = typeof ctx?.get === 'function'
      ? (ctx.get('agents' as never) as { get?: (id: string) => unknown } | undefined)
      : undefined;
    const dshAgent = options.sessionId ? agentsSvc?.get?.(options.sessionId) : undefined;
    const state = dshAgent ? hydrateFromAgent(dshAgent) : (options.sessionId ? sessions.get(options.sessionId) : undefined);
    const stopCancelGraceMs = deps.stopCancelGraceMs ?? ACP_STOP_CANCEL_GRACE_MS;
    const steerRequestTimeoutMs = deps.steerRequestTimeoutMs ?? ACP_STEER_REQUEST_TIMEOUT_MS;

    // Non-conversation purposes (title generation, compaction, etc.) must NEVER hijack ACP.
    if (typeof options.purpose === 'string' && options.purpose.trim().length > 0) {
      const fallback = resolveFallbackModelForState(state);
      const llm = typeof ctx?.get === 'function'
        ? (ctx.get('llm' as never) as { stream?: (opts: Record<string, unknown>) => AsyncIterable<LeadLlmStreamChunk> } | undefined)
        : undefined;
      if (!fallback || typeof llm?.stream !== 'function') {
        throw new AcpLeadError(
          'ACP_LEAD_AUXILIARY_UNSUPPORTED',
          `Auxiliary purpose "${options.purpose}" cannot run on external ACP adapter without a native fallback model.`,
        );
      }
      const { reasoningEffort: _dropAcpReasoningEffort, ...forwardOptions } = options;
      yield* llm.stream({
        ...forwardOptions,
        provider: fallback.provider,
        model: fallback.model,
        ...(fallback.reasoningEffort ? { reasoningEffort: fallback.reasoningEffort } : {}),
      });
      return;
    }

    if (!options.sessionId || !dshAgent || !state) {
      throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', 'Active DSH session is required for ACP Lead Direct Mode.');
    }

    // Same-session settling barrier: never dispatch the next prompt while a previous turn is
    // still retaining its session/prompt pending entry inside the cancel grace window.
    if (state.settling) {
      await state.settling;
    }

    const dshSession = asObject(dshAgent)?.session;
    const preparingEpoch = state.turnEpoch;
    const assertPreparing = () => {
      if (disposed || state.turnEpoch !== preparingEpoch || options.signal?.aborted) {
        throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
      }
    };
    assertPreparing();
    const loaded = await store.load();
    assertPreparing();
    if (!loaded.ok) {
      throw new AcpLeadError(loaded.code ?? 'ACP_STORE_CORRUPT', loaded.message ?? 'ACP store unavailable.');
    }
    const targetAgentId = options.model || state.agentId;
    const agentConfig = loaded.state.agents.find((item) => item.id === targetAgentId);
    if (!agentConfig) {
      throw new AcpLeadError('ACP_AGENT_NOT_FOUND', `ACP agent "${targetAgentId ?? ''}" was not found.`);
    }
    if (agentConfig.enabled === false) {
      throw new AcpLeadError('ACP_AGENT_DISABLED', `ACP agent "${agentConfig.id}" is disabled in settings.`);
    }

    const cwd = resolveSessionCwd(ctx, dshAgent);
    await ensureDirOrThrow(cwd);
    assertPreparing();
    await ensureAppendRecord();
    assertPreparing();

    const switchedStreamAgent = Boolean(
      (state.agentId && state.agentId !== agentConfig.id) ||
      (state.acpSessionAgentId && state.acpSessionAgentId !== agentConfig.id),
    );
    if (switchedStreamAgent) {
      resetAgentScopedSessionState(state, Boolean(state.agentId && state.agentId !== agentConfig.id));
      state.codexSlot = null;
    }
    state.active = true;
    state.agentId = agentConfig.id;
    state.agentName = agentConfig.displayName;
    state.emblem = agentConfig.emblem;
    const desired = leadDesiredOptions(agentConfig, state.discoveredOptions, state.preferences);
    if (changesWindow(state.discoveredOptions, state.configOptions, desired)) invalidateWindow(state);
    state.configOptions = desired;
    if (dshAgent) {
      const modelObj = asObject(dshAgent)?.model as { current?: () => unknown } | undefined;
      const curRec = typeof modelObj?.current === 'function' ? asObject(modelObj.current()) : null;
      const preControl = resolveAcpReasoningControl(state.discoveredOptions, state.configOptions);
      const preEffort = preControl?.currentEffort
        ?? preControl?.defaultEffort
        ?? (typeof state.configOptions.thought_level === 'string' && state.configOptions.thought_level ? state.configOptions.thought_level : undefined);
      if (preEffort !== undefined || curRec?.provider !== ACP_LEAD_PROVIDER || curRec.model !== agentConfig.id) {
        syncSingleSessionSelection(state, dshAgent, preEffort);
      }
    }
    state.status = 'running';
    state.waitingKind = undefined;
    state.errorCode = undefined;
    state.errorMessage = undefined;
    state.turnEpoch += 1;
    const myEpoch = state.turnEpoch;
    state.turnCount += 1;
    state.runId = `acp-lead-${randomUUID().slice(0, 8)}`;
    // Session.seq is the next durable event. Remember the input boundary before any live output,
    // without creating a process card for text-only replies.
    const nextSeq = asObject(dshSession)?.seq;
    state.leadAfterSeq = typeof nextSeq === 'number' && nextSeq > 0 ? nextSeq - 1 : undefined;
    state.turnActive = true;
    state.isChildSession = isChildSessionScope(dshAgent);
    clearIdleTimer(state);
    state.updatedAt = Date.now();
    state.turnStartedAt = state.updatedAt;
    resetSteps(state);
    state.plan = [];
    state.outputTail = '';
    scheduleNotify(true);

    const chunkQueue: LeadLlmStreamChunk[] = [];
    let wakeReader = null as (() => void) | null;
    let streamDone = false;
    let consumerClosed = false;
    let streamFailure: unknown = null;
    let nextBlockIndex = 0;
    let openBlock: { readonly index: number; readonly type: 'reasoning' | 'text'; text: string } | null = null;
    let connRef: AcpClientConnection | null = null;
    let acpSessionIdRef: string | null = null;
    let abortListener: (() => void) | null = null;
    let disposeTurnHandlers: (() => void) | null = null;
    let durableStarted = false;
    let durableEnded = false;
    let pendingStarts = 0;
    let turnCancelled = false;
    let promptPending = false;
    let turnSlot: CodexSlot | null = null;
    let promptSettled = false;
    let steerSoftCancelled = false;
    let cancelSent = false;
    let outputStopped = false;
    let cancelCompletion: Promise<AcpTurnCancelOutcome | null> | null = null;
    let finalizePromise: Promise<void> | null = null;
    const promptAbortController = new AbortController();
    let lastTextNotifyAt = 0;
    let disposeInboxListener: (() => void) | undefined;

    const ownsTurn = () => !disposed && !consumerClosed && state.turnEpoch === myEpoch;
    const isTurnDead = () => !ownsTurn() || Boolean(options.signal?.aborted);
    const stopObservingInbox = () => {
      disposeInboxListener?.();
      disposeInboxListener = undefined;
    };

    const notifyReader = () => {
      const wake = wakeReader;
      wakeReader = null;
      wake?.();
    };

    const pushChunk = (chunk: LeadLlmStreamChunk) => {
      chunkQueue.push(chunk);
      notifyReader();
    };

    const textLinkNormalizer = createMarkdownFileLinkNormalizer();

    const closeOpenBlock = () => {
      if (!openBlock) return;
      pushChunk({
        type: 'block-end',
        index: openBlock.index,
        block: { type: openBlock.type, text: openBlock.text },
      });
      openBlock = null;
    };

    const appendDelta = (kind: 'reasoning' | 'text', text: string) => {
      if (!text || outputStopped) return;
      if (openBlock && openBlock.type !== kind) {
        closeOpenBlock();
      }
      if (!openBlock) {
        openBlock = { index: nextBlockIndex++, type: kind, text: '' };
        pushChunk({ type: 'block-start', index: openBlock.index, blockType: kind });
      }
      openBlock.text += text;
      pushChunk({
        type: kind === 'reasoning' ? 'reasoning-delta' : 'text-delta',
        index: openBlock.index,
        text,
      });
    };

    // Antigravity may split its cancel acknowledgement across message chunks.
    // Hold only a possible receipt after our own cancel, never an ordinary answer.
    const cancelReceipt = 'The request was cancelled by the client.';
    let receiptPrefix = '';
    let lastMessageId: string | undefined;
    let stepSinceText = false;
    const emitText = (text: string, messageId?: unknown) => {
      if (outputStopped || !text) return;
      const id = typeof messageId === 'string' && messageId ? messageId : undefined;
      // An explicit message spans arbitrary chunks, even across tool updates. Older agents
      // may omit IDs, so only a newly observed step can separate their adjacent replies.
      const startsParagraph = lastMessageId && id ? lastMessageId !== id : stepSinceText;
      if (id) lastMessageId = id;
      stepSinceText = false;
      const normalized = textLinkNormalizer.push(text, startsParagraph);
      if (normalized) appendDelta('text', normalized);
    };
    const flushPendingText = (reason: 'end' | 'thought' | 'cancelled' = 'end') => {
      if (outputStopped) {
        receiptPrefix = '';
        textLinkNormalizer.flush();
        return;
      }
      if (receiptPrefix && !(reason === 'cancelled' && receiptPrefix.trim() === cancelReceipt)) emitText(receiptPrefix);
      receiptPrefix = '';
      const tail = textLinkNormalizer.flush(reason !== 'thought');
      if (tail) appendDelta('text', tail);
    };

    const turnOwner = createAcpTurnOwner({
      onCancel: (reason) => {
        if (reason !== 'steer' && reason !== 'steer-failure') {
          outputStopped = true;
          chunkQueue.length = 0;
          openBlock = null;
          receiptPrefix = '';
        }
        if (state.turnEpoch === myEpoch) {
          state.bridge?.setTurnActive(false);
          if (state.pendingLatch && !state.pendingLatch.isSettled) {
            state.pendingLatch.cancel('Turn ' + reason);
          }
        }
        if (!cancelSent && promptPending && connRef && acpSessionIdRef && connRef.isAlive) {
          cancelSent = true;
          connRef.cancel(acpSessionIdRef);
        }
      },
      onGraceTimeout: () => {
        try {
          promptAbortController.abort();
        } catch {
          // The prompt RPC may already have settled.
        }
      },
      onPhaseChange: (phase) => {
        if (phase === 'cancelling') {
          logAcpEvent('ACP_TURN_CANCEL_REQUESTED', {
            sessionId: state.sessionId,
            inFlightTools: state.bridge?.getInFlightCallCount() ?? 0,
          });
        }
      },
    });

    const finalizeTurn = (): Promise<void> => {
      if (finalizePromise) return finalizePromise;
      finalizePromise = (async () => {
        try {
        // The finalizer is the single teardown path for producer completion, early consumer
        // exit, Stop, Fallback A and switch/dispose. It never fabricates a cancelled ACK.
        if (!turnOwner.cancelled && !turnOwner.terminal) turnOwner.settle();
        const outcome = await turnOwner.completion;
        if (abortListener) {
          options.signal?.removeEventListener('abort', abortListener);
          abortListener = null;
        }
        disposeTurnHandlers?.();
        disposeTurnHandlers = null;
        stopObservingInbox();
        const canPersist = () => !disposed && state.turnEpoch === myEpoch;
        const timedOut = outcome?.kind === 'timeout' || outcome?.kind === 'forced';
        const transportFailure = outcome?.kind === 'transport'
          || (streamFailure instanceof AcpProtocolError && isAcpTransportProtocolError(streamFailure));
        const cancelledAck = outcome?.kind === 'ack-cancelled';
        const inFlightTools = state.bridge?.getInFlightCallCount() ?? 0;
        if (state.turnEpoch === myEpoch) {
          // Only clear the hook that belongs to this turn: a switch/dispose may already have
          // started a newer turn whose activeTurnCancel must survive this stale finalizer.
          state.activeTurnCancel = null;
          state.turnActive = false;
          state.bridge?.setTurnActive(false);
          state.updatedAt = Date.now();
          if (state.processEntry) state.processEntry.lastUsedAt = state.updatedAt;
          if (state.status === 'running' || state.status === 'waiting_permission') {
            state.status = 'idle';
            state.waitingKind = undefined;
          }
          const stoppedForRecord = state.status !== 'error' && (turnCancelled || isTurnDead() || timedOut);
          if (durableStarted && !durableEnded) {
            durableEnded = true;
            state.steps = state.steps.map((step) => (
              step.status === 'running'
                ? { ...step, status: stoppedForRecord ? 'warn' : state.status === 'error' ? 'err' : 'ok' }
                : step
            ));
            if (stoppedForRecord && !state.summary) state.summary = '已停止';
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_END, true, stoppedForRecord ? 'stopped' : undefined);
          }
          if (timedOut) {
            const retireReason = 'cancel-timeout:' + (outcome?.reason ?? 'stop');
            retireAcpSessionState(state, retireReason);
            // The external session is retired: never send a blocking session/close to a
            // possibly wedged adapter during teardown.
            state.connAcpSessionId = null;
            logAcpEvent('ACP_SESSION_RETIRED', {
              sessionId: state.sessionId,
              agentId: state.agentId,
              generation: state.acpSessionGeneration,
              reason: retireReason,
              cancelReason: outcome?.reason ?? null,
              ackLatencyMs: outcome?.ackLatencyMs ?? null,
              graceMs: outcome?.graceMs ?? null,
              forced: outcome?.forced ?? false,
              inFlightTools,
            });
            await closeSessionConnection(state, true, outcome?.reason ?? 'stop');
            if (dshSession && canPersist()) {
              await persistRetirement(dshSession, state, canPersist, retireReason);
            }
          } else if (transportFailure) {
            state.acpPromptPending = false;
            state.acpSessionHealth = 'suspect';
            state.staleAfterTurn = true;
            logAcpEvent('ACP_SESSION_SUSPECT', {
              sessionId: state.sessionId,
              generation: state.acpSessionGeneration,
              code: streamFailure instanceof AcpProtocolError ? streamFailure.code : null,
              inFlightTools,
            });
            await closeSessionConnection(state, false, outcome?.reason ?? 'consumer');
            if (dshSession && canPersist()) {
              const seq = await appendStateRecord(dshSession, state, canPersist);
              if (seq === null) {
                logAcpEvent('ACP_STATE_RECORD_WRITE_FAILED', { sessionId: state.sessionId, phase: 'suspect' });
              }
            }
          } else if (cancelledAck || outcome?.kind === 'normal-terminal') {
            state.acpSessionHealth = 'healthy';
            if (state.staleAfterTurn && state.configUpdateActive === 0) {
              await closeSessionConnection(state, true, outcome?.reason ?? 'stop');
            } else {
              armIdleTimer(state);
            }
          } else if (state.status === 'error') {
            if (!state.conn?.isAlive || state.staleAfterTurn) {
              await closeSessionConnection(state, state.staleAfterTurn, outcome?.reason ?? 'consumer');
            } else {
              armIdleTimer(state);
            }
          } else if (state.staleAfterTurn || (state.conn !== null && !state.conn.isAlive)) {
            await closeSessionConnection(state, state.staleAfterTurn, outcome?.reason ?? 'consumer');
          } else {
            armIdleTimer(state);
          }
          if (canPersist() && state.acpPromptPending && promptSettled && !timedOut) {
            // Commit the usage and sync baseline together, including a real cancel ACK.
            state.acpPromptPending = false;
            if (appendStateRecordSync(resolvedAppendRecord, dshSession, state) === null) {
              logAcpEvent('ACP_STATE_RECORD_WRITE_FAILED', { sessionId: state.sessionId, phase: 'settled' });
            }
          }
          if (outcome) {
            logAcpEvent('ACP_TURN_CANCEL_SETTLED', {
              sessionId: state.sessionId,
              reason: outcome.reason,
              outcome: outcome.kind,
              ackLatencyMs: outcome.ackLatencyMs,
              graceMs: outcome.graceMs,
              forced: outcome.forced,
              inFlightTools,
              retired: timedOut,
            });
          }
          scheduleNotify(true);
        }
        } catch (err) {
          logAcpEvent('ACP_TURN_FINALIZE_FAILED', {
            sessionId: state.sessionId,
            code: err instanceof AcpProtocolError || err instanceof AcpLeadError ? err.code : null,
          });
        } finally {
          turnOwner.release();
          if (turnSlot) deps.onCodexTurn?.(turnSlot, state.sessionId, false);
          streamDone = true;
          notifyReader();
        }
      })();
      return finalizePromise;
    };

    const requestCancel = (
      reason: AcpTurnCancelReason,
      graceMs: number,
      force = false,
    ): Promise<AcpTurnCancelOutcome | null> => {
      if (reason === 'steer' || reason === 'steer-failure') {
        // Fallback A is a handoff, not a user stop: keep emitting the adapter stream and let the
        // producer settle before the next DSH step. A steer timeout still aborts the RPC.
        if (reason === 'steer') steerSoftCancelled = true;
        const completion = turnOwner.cancelOnce(reason, { graceMs, force });
        if (!cancelCompletion) cancelCompletion = completion;
        return completion;
      }
      turnCancelled = true;
      outputStopped = true;
      chunkQueue.length = 0;
      openBlock = null;
      receiptPrefix = '';
      if (state.turnEpoch === myEpoch) {
        state.turnActive = false;
        if (state.status === 'running' || state.status === 'waiting_permission') {
          state.status = 'idle';
          state.waitingKind = undefined;
        }
      }
      streamDone = true;
      notifyReader();
      const completion = turnOwner.cancelOnce(reason, { graceMs, force });
      if (!cancelCompletion) cancelCompletion = completion;
      if (!finalizePromise) {
        const final = finalizeTurn();
        state.settling = final;
        void final.finally(() => {
          if (state.settling === final) state.settling = null;
        });
      }
      return completion;
    };

    try {
      const connRes = await ensureLiveConnection(
        state,
        agentConfig,
        dshAgent,
        dshSession,
        cwd,
        isTurnDead,
        options.signal,
      );
      connRef = connRes.conn;
      acpSessionIdRef = connRes.acpSessionId;
      const conn = connRes.conn;
      const acpSessionId = connRes.acpSessionId;
      if (isTurnDead()) {
        throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
      }

      state.configOptions = leadDesiredOptions(agentConfig, conn.getSessionDiscoveredOptions(acpSessionId), state.preferences);
      await applySessionConfigOptions(
        conn,
        acpSessionId,
        state,
        state.configOptions,
        agentConfig,
        dshAgent,
        false,
        undefined,
        undefined,
        undefined,
        options.signal,
        isTurnDead,
      );
      if (isTurnDead()) {
        throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
      }

      const { blocks: promptBlocks, syncSnapshot } = await buildPromptBlocksForTurn(
        options,
        state,
        conn,
        agentConfig,
        dshAgent,
        cwd,
        isTurnDead,
      );
      if (isTurnDead()) {
        throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
      }

      const redact = (text: string) => conn.redact(text);
      const ensureRecordStarted = () => {
        if (durableStarted || !dshSession) return;
        durableStarted = true;
        flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_START, true);
      };

      const inbox = asObject(dshAgent)?.inbox as {
        readonly nextStep?: readonly LeadInboxMessage[];
        claim?: (target: 'next-step', turn: number) => LeadInboxMessage[];
        prepend?: (target: 'next-step', message: LeadInboxMessage) => void;
      } | undefined;
      const session = dshSession as {
        append?: (type: 'user/message', message: LeadInboxMessage, intent: { surfaceOp: 'append' }) => void;
      } | undefined;
      const steeredMessageIds = new Set<string>();
      let lastNativeSteerId: string | undefined;
      let dshTurn: number | undefined;
      let steerRequested = false;
      let steerTask: Promise<void> | null = null;
      let awaitingNativeSteer = false;
      let steerStopped = false;
      let steerFailure: unknown;
      let steerAbortFailure: unknown;
      const approvalPending = () => state.status === 'waiting_permission' && !!state.pendingLatch && !state.pendingLatch.isSettled;
      const canSteer = () => promptPending && !isTurnDead() && conn.isAlive && !steerSoftCancelled && !steerStopped;

      const drainSteers = async () => {
        while (steerRequested && canSteer() && !approvalPending()) {
          steerRequested = false;
          const pending = inbox?.nextStep?.filter((message) => !steeredMessageIds.has(message.id) && !state.injectedSteerMessageIds.has(message.id));
          if (!pending?.length) return;
          if (conn.capabilities.steering !== true) {
            // Background notifications wake the host inbox and are claimed on the next step.
            // Recheck the live queue here, including after approval or a failed native steer.
            if (!pending.some(message => asObject(message.source)?.kind === 'user')) return;
            steerSoftCancelled = true;
            void requestCancel('steer', steerCancelSettleTimeoutMs);
            return;
          }
          const blocks: AcpPromptBlock[] = [];
          for (const message of pending) {
            const converted = await convertMessagePartsToBlocks(message.content, conn, agentConfig.displayName, state, options.signal, () => !canSteer());
            if (!canSteer()) return;
            if (approvalPending()) {
              steerRequested = true;
              return;
            }
            blocks.push(...converted);
          }
          if (blocks.length === 0) return;
          let outcome: Awaited<ReturnType<AcpClientConnection['steerSession']>>['outcome'];
          awaitingNativeSteer = true;
          try {
            ({ outcome } = await conn.steerSession(acpSessionId, blocks, {
              idleBehavior: 'promptRequired',
              signal: options.signal,
              timeoutMs: steerRequestTimeoutMs,
            }));
          } catch (err) {
            if (isTurnDead()) return;
            if (!(err instanceof AcpProtocolError) || err.code !== 'ACP_METHOD_NOT_FOUND') {
              if (err instanceof AcpProtocolError && err.code === 'ACP_RPC_TIMEOUT') {
                // The native steering request timed out. Independently start the bounded
                // cancel/abort controller instead of parking behind the prompt response.
                steerAbortFailure = err;
                steerStopped = true;
                void requestCancel('steer-failure', steerCancelSettleTimeoutMs);
              }
              throw err;
            }
            outcome = 'failed';
          } finally {
            awaitingNativeSteer = false;
          }
          // The prompt response may race the acknowledgement. Finish waits for this commit, not new sends.
          if (isTurnDead() || !conn.isAlive) return;
          if (outcome === 'promptRequired') {
            steerStopped = true;
            return;
          }
          if (outcome === 'failed') {
            conn.capabilities = { ...conn.capabilities, steering: false };
            steerRequested = true;
            continue;
          }

          for (const message of pending) {
            if (typeof session?.append === 'function') session.append('user/message', message, { surfaceOp: 'append' });
            if (isTurnDead()) return;
            steeredMessageIds.add(message.id);
            const injected = state.injectedSteerMessageIds;
            injected.add(message.id);
            if (injected.size > MAX_INJECTED_STEER_IDS) injected.delete(injected.values().next().value!);
          }
          lastNativeSteerId = pending.at(-1)!.id;
          state.lastSentMessageId = lastNativeSteerId;
          if (typeof inbox?.claim === 'function' && typeof inbox.prepend === 'function') {
            if (dshTurn === undefined) {
              const events = readSessionEvents(dshSession);
              for (let index = events.length - 1; index >= 0; index -= 1) {
                if (events[index].type !== 'turn/start') continue;
                const turn = asObject(events[index].data)?.turn;
                if (typeof turn === 'number') dshTurn = turn;
                break;
              }
            }
            if (dshTurn !== undefined) {
              const claimed = inbox.claim('next-step', dshTurn);
              for (const extra of claimed.reverse()) {
                if (!steeredMessageIds.has(extra.id) && !state.injectedSteerMessageIds.has(extra.id)) inbox.prepend('next-step', extra);
              }
            }
          }
          if (durableStarted) {
            pushStep(state, { id: `steer-${lastNativeSteerId}`, kind: '插话注入', status: 'ok', detail: '', startedAt: Date.now() });
            scheduleNotify(true);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
          }
          steerRequested = true;
        }
      };

      const requestSteer = () => {
        if (!canSteer()) return;
        steerRequested = true;
        if (steerTask || approvalPending()) return;
        // Read the inbox projection after the session/event dispatch unwinds.
        steerTask = Promise.resolve().then(drainSteers).catch((err) => {
          if (!isTurnDead()) {
            steerFailure = err;
            steerStopped = true;
          }
        }).finally(() => {
          steerTask = null;
          if (steerRequested) requestSteer();
        });
      };

      disposeTurnHandlers = conn.registerSessionHandlers(acpSessionId, {
      onSessionUpdate: (params) => {
        if (isTurnDead()) return;
        const rawUpdate = asObject(params.update) ?? params;
        const kind = typeof rawUpdate.sessionUpdate === 'string' ? rawUpdate.sessionUpdate : '';
        let meaningful = false;
        if (kind === 'tool_call' || kind === 'tool_call_update') {
          // Flush a pending batch of parallel starts before its first status update.
          if (kind === 'tool_call_update') {
            if (pendingStarts > 1 && state.durableTimer) {
              flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
            }
            pendingStarts = 0;
          }
          const projected = applyAcpToolCallUpdate({
            eventKind: kind,
            rawUpdate,
            steps: state.steps,
            seenStepIds: state.seenStepIds,
            redact,
            sanitizeDisplayText: sanitizeAcpDisplayText,
          });
          if (!projected.applied) return;
          const summaryChanged = projected.summary !== undefined && projected.summary !== state.summary;
          if (projected.changed !== true && !summaryChanged) return;
          if (projected.newStep && projected.stepId) {
            stepSinceText = true;
            state.countedStepIds.add(projected.stepId);
            if (kind === 'tool_call' && projected.status === 'running') pendingStarts++;
          }
          state.updatedAt = Date.now();
          // Keep at least one snapshot per window, even if a batch arrives in one event-loop turn.
          const count = state.countedStepIds.size;
          meaningful = projected.status === 'err' || projected.status === 'warn'
            || (projected.newStep === true && (count === 1 || count % ACP_MAX_STEPS === 0));
          ensureRecordStarted();
          if (projected.summary !== undefined) {
            state.summary = projected.summary;
          }
          if (durableStarted) {
            scheduleNotify(meaningful);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, meaningful);
          }
          return;
        }
        state.updatedAt = Date.now();
        if (kind === 'config_option_update') {
          const updatedOpts = conn.getSessionDiscoveredOptions(acpSessionId);
          if (updatedOpts.length > 0) {
            if (reportedWindowChanged(state.discoveredOptions, updatedOpts)) invalidateWindow(state);
            captureDiscoveredOptions(
              state,
              agentConfig,
              state.connResolvedPath,
              updatedOpts,
              conn.capabilities,
              conn.protocolVersion,
              dshAgent,
            );
          }
          return;
        }
        if (kind === 'usage_update') {
          const parsedUsage = normalizeAcpContextUsage(rawUpdate);
          if (parsedUsage) {
            state.contextUsage = { ...parsedUsage, updatedAt: Date.now() };
            recomputeCachedContextWindow(agentConfig.id);
            scheduleNotify(false);
          }
          return;
        }
        if (kind === 'agent_thought_chunk') {
          const content = asObject(rawUpdate.content);
          const rawThought = typeof content?.text === 'string' ? content.text : String(rawUpdate.text ?? '');
          flushPendingText('thought');
          appendDelta('reasoning', redact(rawThought));
          scheduleNotify(false);
          return;
        } else if (kind === 'agent_message_chunk') {
          const content = asObject(rawUpdate.content);
          const rawText = typeof content?.text === 'string'
            ? content.text
            : typeof rawUpdate.text === 'string'
              ? rawUpdate.text
              : '';
          const cleaned = redact(rawText);
          if (steerSoftCancelled) {
            // A final answer chunk may itself be a prefix (e.g. " The"). If the
            // combined text no longer matches, reconsider this chunk on its own.
            const possibleReceipt = (text: string) => text.length <= cancelReceipt.length + 8 && cancelReceipt.startsWith(text.trim());
            if (receiptPrefix && !possibleReceipt(receiptPrefix + cleaned)) {
              emitText(receiptPrefix);
              receiptPrefix = '';
            }
            if (possibleReceipt(receiptPrefix + cleaned)) {
              receiptPrefix += cleaned;
              return;
            }
          }
          emitText(cleaned, rawUpdate.messageId);
          const now = Date.now();
          if (now - lastTextNotifyAt >= 5_000) {
            lastTextNotifyAt = now;
            scheduleNotify(false);
          }
          return;
        } else if (kind === 'plan' && Array.isArray(rawUpdate.entries)) {
          meaningful = true;
          ensureRecordStarted();
          const entries: AcpPlanEntry[] = [];
          for (const item of rawUpdate.entries) {
            const entry = asObject(item);
            if (!entry) continue;
            const content = sanitizeAcpDisplayText(
              redact(typeof entry.content === 'string' ? entry.content : ''),
              ACP_MAX_PLAN_CONTENT_CHARS,
            );
            if (!content) continue;
            const status = sanitizeAcpDisplayText(redact(typeof entry.status === 'string' ? entry.status : ''), 32) || 'pending';
            const priority = sanitizeAcpDisplayText(redact(typeof entry.priority === 'string' ? entry.priority : ''), 32);
            entries.push({ content, status, ...(priority ? { priority } : {}) });
            if (entries.length >= ACP_MAX_PLAN_ENTRIES) break;
          }
          state.plan = entries;
          if (entries[0]?.content) {
            state.summary = entries[0].content;
          }
        }
        if (durableStarted) {
          scheduleNotify(meaningful);
          flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, meaningful);
        }
      },
      onPermissionRequest: (params) => {
        const queued = state.permissionChain.then(async () => {
          if (isTurnDead()) return { outcome: { outcome: 'cancelled' as const } };
          ensureRecordStarted();
          const policyMode = resolveMainSessionPermissionMode(ctx, dshSession);
          // Lead Direct Mode follows main session permissions directly without a separate Lead-agent auto-approve override.
          const evalRes = redactPermissionEvaluation(
            evaluateAcpPermissionRequest({
              policyMode,
              cwd,
              leadAgentAutoApproveWorkspace: false,
              params,
            }),
            redact,
          );
          const stepId = `perm-${Date.now()}-${state.countedStepIds.size}`;
          if (evalRes.decision === 'allow') {
            state.updatedAt = Date.now();
            pushStep(state, { id: stepId, status: 'ok', kind: '权限放行', detail: evalRes.auditText, startedAt: Date.now() });
            state.summary = sanitizeAcpDisplayText(evalRes.title, 100);
            scheduleNotify(true);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
            if (evalRes.allowOptionId) return { outcome: { outcome: 'selected' as const, optionId: evalRes.allowOptionId } };
            return { outcome: { outcome: 'cancelled' as const } };
          }
          if (evalRes.decision === 'reject') {
            state.updatedAt = Date.now();
            pushStep(state, { id: stepId, status: 'err', kind: '权限拒绝', detail: evalRes.auditText, startedAt: Date.now() });
            state.summary = sanitizeAcpDisplayText(evalRes.title, 100);
            scheduleNotify(true);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
            if (evalRes.rejectOptionId) return { outcome: { outcome: 'selected' as const, optionId: evalRes.rejectOptionId } };
            return { outcome: { outcome: 'cancelled' as const } };
          }
          const requestId = `lead-perm-${randomUUID().slice(0, 8)}`;
          return await new Promise<{ readonly outcome: { readonly outcome: 'selected'; readonly optionId: string } | { readonly outcome: 'cancelled' } }>((resolve) => {
            const latch = new AcpPermissionLatch(
              requestId,
              evalRes,
              (outcome) => {
                if (state.pendingLatch === latch) state.pendingLatch = null;
                if (state.turnEpoch === myEpoch && !isTurnDead()) {
                  state.updatedAt = Date.now();
                  state.status = 'running';
                  state.waitingKind = undefined;
                  pushStep(state, {
                    id: stepId,
                    status: outcome.allow ? 'ok' : outcome.actor === 'cancel' ? 'warn' : 'err',
                    kind: '人工审批',
                    detail: outcome.allow ? `已允许：${evalRes.title}` : `已拒绝：${evalRes.title}`,
                    startedAt: Date.now(),
                  });
                  state.summary = outcome.allow ? `已允许：${sanitizeAcpDisplayText(evalRes.title, 80)}` : `已拒绝：${sanitizeAcpDisplayText(evalRes.title, 80)}`;
                  scheduleNotify(true);
                  flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
                }
                // ACP cancellation is not a selection. Even when the evaluation carries a
                // reject option id, a cancelled latch must answer { outcome: 'cancelled' }.
                if (outcome.actor === 'cancel') {
                  resolve({ outcome: { outcome: 'cancelled' } });
                } else if (outcome.optionId) {
                  resolve({ outcome: { outcome: 'selected', optionId: outcome.optionId } });
                } else {
                  resolve({ outcome: { outcome: 'cancelled' } });
                }
              },
              Date.now(),
            );
            if (isTurnDead()) {
              latch.cancel('Turn stopped');
              return;
            }
            state.updatedAt = Date.now();
            state.pendingLatch = latch;
            state.status = 'waiting_permission';
            state.waitingKind = evalRes.waitingKind ?? 'manual';
            state.summary = `等待审批：${sanitizeAcpDisplayText(evalRes.title, 80)}`;
            pushStep(state, { id: stepId, status: 'running', kind: '等待确认', detail: evalRes.auditText, startedAt: Date.now() });
            scheduleNotify(true);
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_UPDATE, true);
          });
        });
        state.permissionChain = queued.then(() => {
          // Let the protocol write the permission response before considering a soft cancel.
          if (steerRequested) queueMicrotask(requestSteer);
        }, () => undefined);
        return queued;
      },
      onUnexpectedClose: () => {
        if (state.turnEpoch !== myEpoch) return;
        if (state.pendingLatch && !state.pendingLatch.isSettled) {
          state.pendingLatch.cancel('Process exited');
        }
        state.status = 'disconnected';
        state.turnActive = false;
        scheduleNotify(true);
      },
    });

      if (state.steps.length > 0) {
        ensureRecordStarted();
      }

      // Switch, restore-native, clear-session and dispose share the same forced cancel path.
      state.activeTurnCancel = (reason) => {
        void requestCancel(reason, 0, true);
      };

      abortListener = () => {
        // Do not abort the prompt RPC in the same stack as session/cancel: retain the pending
        // entry so a healthy adapter can still answer with stopReason cancelled inside grace.
        void requestCancel('stop', stopCancelGraceMs);
      };
      options.signal?.addEventListener('abort', abortListener, { once: true });

      void (async () => {
        let promptRes: AcpPromptResult | null = null;
        try {
          if (isTurnDead()) {
            throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
          }
          // All state writes (including concurrent config updates) carry this marker
          // until settlement. A failed write must prevent dispatch, even on a warm connection.
          state.acpPromptPending = true;
          if (appendStateRecordSync(resolvedAppendRecord, dshSession, state) === null) {
            state.acpPromptPending = false;
            throw new AcpLeadError('ACP_STATE_RECORD_WRITE_FAILED', 'Cannot save ACP session state. Check storage and retry.');
          }
          if (isTurnDead()) throw new AcpLeadError('ACP_ABORTED', 'Turn aborted before prompt dispatch.');
          turnOwner.markRunning();
          turnSlot = state.codexDual ? state.codexSlot : null;
          if (turnSlot) deps.onCodexTurn?.(turnSlot, state.sessionId, true);
          const response = conn.promptBlocks(acpSessionId, promptBlocks, promptAbortController.signal);
          promptPending = true;
          try {
            if (inbox && typeof eventHost?.on === 'function') {
              disposeInboxListener = eventHost.on('session/event', (source, event) => {
                if (source !== dshSession) return;
                const rec = asObject(event);
                const splice = asObject(rec?.data);
                if (rec?.type === 'agent/inbox/spliced' && splice?.target === 'next-step'
                  && Array.isArray(splice.inserted) && splice.inserted.length > 0) requestSteer();
              });
              if (inbox.nextStep?.length) requestSteer();
            }
            promptRes = await response;
            promptSettled = true;
            turnOwner.markPromptSettled(promptRes.stopReason === 'cancelled' ? 'cancelled' : 'normal');
          } catch (err) {
            promptSettled = true;
            turnOwner.markPromptSettled(isAcpTransportProtocolError(err) ? 'transport' : 'rejected');
            if (turnOwner.cancelReason === 'steer-failure') {
              // A native steering timeout wakes the turn independently: surface the adapter
              // error (the finalizer retires the poisoned session on the grace timeout).
              const failure = steerAbortFailure ?? steerFailure;
              if (!isTurnDead() && failure !== undefined) {
                flushPendingText();
                closeOpenBlock();
                streamFailure = failure;
                state.status = 'error';
                state.errorCode = failure instanceof AcpProtocolError || failure instanceof AcpLeadError
                  ? failure.code
                  : 'ACP_LEAD_STEER_FAILED';
                state.errorMessage = connRef ? connRef.redact(failure instanceof Error ? failure.message : String(failure)) : 'Steering failed.';
                state.summary = state.errorMessage || '纠偏失败';
                ensureRecordStarted();
              }
              return;
            }
            if (turnOwner.cancelReason === 'steer') {
              // The handoff grace expired and the RPC was aborted. Never fabricate a cancelled
              // ACK: close the visible step and let the finalizer retire the poisoned session.
              if (!isTurnDead()) {
                flushPendingText();
                closeOpenBlock();
                pushChunk({ type: 'finish', reason: { kind: 'stop' } });
                state.status = 'idle';
                state.waitingKind = undefined;
                state.steps = state.steps.map((s) => (s.status === 'running' ? { ...s, status: 'warn' } : s));
                state.summary = state.steps.length > 0
                  ? '共执行 ' + state.countedStepIds.size + ' 步'
                  : (state.summary || '已结束');
              }
              return;
            }
            if (isTurnDead() || turnCancelled || turnOwner.cancelled) return;
            throw err;
          } finally {
            promptPending = false;
            stopObservingInbox();
          }

          if (!promptRes) return;
          const cancelledAck = promptRes.stopReason === 'cancelled';
          turnCancelled ||= cancelledAck && !steerSoftCancelled;
          if (!ownsTurn() || (options.signal?.aborted && !cancelledAck)) return;
          if (!isTurnDead() && awaitingNativeSteer && steerTask) await steerTask;
          if (!ownsTurn() || (options.signal?.aborted && !cancelledAck)) return;
          if (steerFailure !== undefined && !isTurnDead()) throw steerFailure;

          // Only a dispatched and settled prompt on the same live session may advance the cache baseline.
          const canCommitSync = () => promptSettled && ownsTurn() && conn.isAlive && state.conn === conn && state.connAcpSessionId === acpSessionId
            && (!options.signal?.aborted || cancelledAck);
          if (canCommitSync() && (!turnCancelled || (cancelledAck && (steerSoftCancelled || options.signal?.aborted)))) {
            state.historySynced = true;
            state.hasCommittedInitialSync = true;
            state.needsReconnectReminder = false;
            state.lastSyncedSystemHash = syncSnapshot.systemHash;
            state.lastSyncedTeamEnabled = syncSnapshot.teamEnabled;
            state.lastSentMessageCount = options.messages.length + steeredMessageIds.size;
            const lastMsg = options.messages.at(-1);
            state.lastSentMessageId = lastNativeSteerId ?? (typeof lastMsg?.id === 'string' && lastMsg.id ? lastMsg.id : null);
            if (state.codexSlot) {
              state.cursor = historyCursor(options.messages, lastNativeSteerId);
              state.accountReplay = false;
              state.replayUsage = undefined;
            }
          }

          if (!isTurnDead()) {
            flushPendingText(cancelledAck && steerSoftCancelled ? 'cancelled' : 'end');
            if (nextBlockIndex === 0 && !steerSoftCancelled) {
              appendDelta('text', state.summary || `${agentConfig.displayName} 已完成本轮操作。`);
            }
            closeOpenBlock();
            if (promptRes.usage) {
              const usageChunk = buildAcpUsageChunk(promptRes.usage);
              if (usageChunk) {
                pushChunk({ type: 'usage', usage: usageChunk });
              }
            }
            const stopReason = promptRes.stopReason === 'max_tokens' ? 'max-tokens' : 'stop';
            pushChunk({ type: 'finish', reason: { kind: stopReason } });
            state.status = 'idle';
            state.waitingKind = undefined;
            state.steps = state.steps.map((s) => (
              s.status === 'running'
                ? { ...s, status: cancelledAck || turnCancelled ? 'warn' : 'ok' }
                : s
            ));
            state.summary = durableStarted
              ? (turnCancelled
                  ? (state.summary || '已停止')
                  : (state.steps.length > 0 ? `共执行 ${state.countedStepIds.size} 步` : (state.summary || '已完成执行步骤')))
              : '';
          }
        } catch (err) {
          if (!isTurnDead()) {
            streamFailure = err;
            if (state.turnEpoch === myEpoch) {
              state.status = 'error';
              state.errorCode = err instanceof AcpProtocolError || err instanceof AcpLeadError ? err.code : 'ACP_LEAD_TURN_FAILED';
              state.errorMessage = redact(err instanceof Error ? err.message : String(err));
              state.summary = state.errorMessage || '执行出错';
              ensureRecordStarted();
            }
          } else if (ownsTurn()) {
            turnCancelled = true;
            flushPendingText();
            closeOpenBlock();
            state.status = 'idle';
          }
        } finally {
          await finalizeTurn();
        }
      })();

      while (!streamDone || chunkQueue.length > 0) {
        if (chunkQueue.length > 0) {
          yield chunkQueue.shift()!;
          continue;
        }
        if (streamFailure) {
          throw streamFailure;
        }
        await new Promise<void>((resolve) => {
          wakeReader = resolve;
        });
        if (!ownsTurn()) return;
      }
      if (streamFailure) {
        throw streamFailure;
      }
    } catch (err) {
      if (state.turnEpoch === myEpoch) {
        if (!isTurnDead()) {
          state.status = 'error';
          state.errorCode = err instanceof AcpProtocolError || err instanceof AcpLeadError ? err.code : 'ACP_LEAD_TURN_FAILED';
          const rawMsg = err instanceof Error ? err.message : String(err);
          state.errorMessage = connRef ? connRef.redact(rawMsg) : sanitizeAcpDisplayText(rawMsg, 240);
          state.summary = state.errorMessage || '执行出错';
          if (dshSession && !durableStarted) {
            durableStarted = true;
            flushDurableProgress(dshSession, state, ACP_PLUGIN_RECORD_START, true);
          }
        } else {
          turnCancelled = true;
          state.status = 'idle';
          state.waitingKind = undefined;
        }
      }
      throw err;
    } finally {
      if (!streamDone) {
        consumerClosed = true;
        if (state.status !== 'error') turnCancelled = true;
        void requestCancel('consumer', stopCancelGraceMs);
        notifyReader();
      }
      await finalizeTurn();
      scheduleNotify(true);
    }
  }

  const adapter = {
    providerInfo(provider: string) {
      return { id: provider, name: '外部编程助手（已安装）' };
    },
    providerRetryPolicy(_provider: string) {
      return undefined;
    },
    imageRequestPricing(_provider: string, _model: string) {
      return undefined;
    },
    imageRequestTarget(_provider: string, _model: string, image: { readonly width: number; readonly height: number; readonly bytes: number }) {
      return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes };
    },
    async listModels(provider: string) {
      const loaded = await store.load();
      if (!loaded.ok) return [];
      const activeAgentIds = new Set<string>();
      for (const s of sessions.values()) {
        if (s.active && s.agentId) activeAgentIds.add(s.agentId);
      }
      const agentsSvc = typeof ctx?.get === 'function'
        ? (ctx.get('agents' as never) as { list?: () => readonly unknown[] } | undefined)
        : undefined;
      if (typeof agentsSvc?.list === 'function') {
        for (const ag of agentsSvc.list()) {
          const cur = asObject((asObject(ag)?.model as { current?: () => unknown } | undefined)?.current?.());
          if (cur?.provider === ACP_LEAD_PROVIDER && typeof cur.model === 'string' && cur.model) {
            activeAgentIds.add(cur.model);
          }
        }
      }
      const resolveBinary = deps.resolveBinary ?? resolveAcpBinary;
      const results = await Promise.all(
        loaded.state.agents.map(async (agent) => {
          const isSelected = activeAgentIds.has(agent.id);
          const binary = await resolveBinary(agent.command, { agentId: agent.id });
          const installed = agent.enabled !== false && binary.found === true;
          if (!installed && !isSelected) return null;
          const activeSessionForAgent = [...sessions.values()]
            .filter((s) => s.active && s.agentId === agent.id)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];
          const opts = await resolveDiscoveredOptionsForAgent(agent.id, activeSessionForAgent);
          const reasoning = extractReasoningSpec(opts, activeSessionForAgent?.configOptions ?? agent.defaultConfigOptions);
          return {
            provider,
            id: agent.id,
            name: installed ? agent.displayName : `${agent.displayName}（当前不可用）`,
            inputModalities: ['text', 'image'] as const,
            ...(reasoning ? { reasoning } : {}),
          };
        }),
      );
      return results.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    },
    async resolveModel(provider: string, model: string) {
      const loaded = await store.load();
      const agent = loaded.ok ? loaded.state.agents.find((item) => item.id === model) : undefined;
      const reasoning = await resolveReasoningSpecForModel(model, agent?.defaultConfigOptions);
      const contextWindow = resolveAgentContextWindow(model);
      return {
        provider,
        id: model,
        name: agent?.displayName ?? model,
        inputModalities: ['text', 'image'] as const,
        context: { contextWindow },
        ...(reasoning ? { reasoning } : {}),
      };
    },
    async prepareCall(provider: string, model: string, _signal?: AbortSignal) {
      const resolved = await this.resolveModel(provider, model);
      return {
        model: resolved,
        stream: (opts: LeadGenerateOptions) => streamTurn(opts),
      };
    },
    stream(opts: LeadGenerateOptions) {
      return streamTurn(opts);
    },
  };

  async function resolveLiveOrResumedAgent(sessionId: string): Promise<unknown> {
    if (!sessionId) return undefined;
    const agentsSvc = typeof ctx?.get === 'function'
      ? (ctx.get('agents' as never) as { get?: (id: string) => unknown } | undefined)
      : undefined;
    const existing = agentsSvc?.get?.(sessionId);
    if (existing) return existing;
    const sessionController = typeof ctx?.get === 'function'
      ? (ctx.get('sessionController' as never) as {
          resolveAgent?: (id: string) => Promise<{ readonly agent?: unknown; readonly error?: unknown }>;
        } | undefined)
      : undefined;
    if (typeof sessionController?.resolveAgent === 'function') {
      try {
        const res = await sessionController.resolveAgent(sessionId);
        if (res?.agent) return res.agent;
      } catch {
        // Fall through to re-check agentsSvc below.
      }
    }
    return agentsSvc?.get?.(sessionId);
  }

  function enqueueSessionOp<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    if (!sessionId) return fn();
    const prev = sessionOpChains.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    let settled = false;
    const tail = next.then(
      () => {
        settled = true;
        if (sessionOpChains.get(sessionId) === tail) sessionOpChains.delete(sessionId);
      },
      () => {
        settled = true;
        if (sessionOpChains.get(sessionId) === tail) sessionOpChains.delete(sessionId);
      },
    );
    if (!settled) sessionOpChains.set(sessionId, tail);
    return next;
  }

  async function activateLead(input: AcpLeadActivateRequest): Promise<AcpLeadSessionView> {
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : '';
    if (!sessionId) throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', 'Session id is required.');

    return enqueueSessionOp(sessionId, () => activateLeadUnlocked(sessionId, agentId, input));
  }

  async function activateLeadUnlocked(sessionId: string, agentId: string, input: AcpLeadActivateRequest): Promise<AcpLeadSessionView> {
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');

    const dshAgent = await resolveLiveOrResumedAgent(sessionId);
    if (!dshAgent) {
      throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', `Session "${sessionId}" is not live.`);
    }

    const loaded = await store.load();
    if (!loaded.ok) throw new AcpLeadError(loaded.code ?? 'ACP_STORE_CORRUPT', loaded.message ?? 'ACP store unavailable.');
    const agentConfig = loaded.state.agents.find((a) => a.id === agentId);
    if (!agentConfig) throw new AcpLeadError('ACP_AGENT_NOT_FOUND', `ACP agent "${agentId}" was not found.`);
    if (agentConfig.enabled === false) throw new AcpLeadError('ACP_AGENT_DISABLED', `ACP agent "${agentId}" is disabled.`);

    const state = hydrateFromAgent(dshAgent);
    const knownOpts = await resolveDiscoveredOptionsForAgent(agentConfig.id, state);
    // activateLead historically accepts an explicit complete map, including {}.
    const inherit = input.configOptions === undefined;
    const overrides = { ...validateAcpConfigOptions(input.configOptions) };
    const validatedConfig = leadDesiredOptions(agentConfig, knownOpts, { inherit, overrides });
    const control = resolveAcpReasoningControl(knownOpts, validatedConfig);
    if (typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()) {
      const trimmedEffort = input.reasoningEffort.trim();
      if (!isAcpSelectionId(trimmedEffort)) {
        throw new AcpLeadError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid reasoningEffort selection.');
      }
      if (control) {
        const tier = control.efforts.find((e) => e.id === trimmedEffort);
        if (tier) {
          validatedConfig[control.optionId] = tier.targetValue;
        } else if (control.source === 'native_select') {
          validatedConfig[control.optionId] = trimmedEffort;
        } else {
          throw new AcpLeadError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid reasoningEffort selection.');
        }
      } else {
        validatedConfig.thought_level = trimmedEffort;
      }
      const id = control?.optionId ?? 'thought_level';
      overrides[id] = validatedConfig[id];
    }
    const resolvedControl = resolveAcpReasoningControl(knownOpts, validatedConfig);
    const reasoningEffort = resolvedControl?.currentEffort
      ?? resolvedControl?.defaultEffort
      ?? (typeof validatedConfig.thought_level === 'string' && validatedConfig.thought_level ? validatedConfig.thought_level : undefined);

    const switchingAgent = Boolean(
      (state.agentId && state.agentId !== agentConfig.id) ||
      (state.connAgentId && state.connAgentId !== agentConfig.id) ||
      (state.acpSessionAgentId && state.acpSessionAgentId !== agentConfig.id),
    );
    if (switchingAgent || state.conn) {
      if (switchingAgent) {
        state.turnEpoch += 1;
        state.turnActive = false;
        await closeSessionConnection(state);
        resetAgentScopedSessionState(state, false);
        state.codexSlot = null;
      } else if (state.conn && state.connAgentId !== agentConfig.id) {
        state.turnEpoch += 1;
        state.turnActive = false;
        await closeSessionConnection(state);
      }
    }
    await resolveSessionLeadAccount(state, agentConfig);

    const dshSession = asObject(dshAgent)?.session;
    const appendFn = dshSession ? await ensureAppendRecord() : null;
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');

    const modelCtrl = asObject(dshAgent)?.model as { current?: () => unknown; select?: (sel: unknown) => void } | undefined;
    if (typeof modelCtrl?.current === 'function') {
      const nativeCur = normalizeNativeSelection(modelCtrl.current());
      if (nativeCur) {
        state.nativeFallbackSelection = nativeCur;
      }
    }
    if (typeof modelCtrl?.select === 'function') {
      // Strictly per-session selection; NEVER write ctx.agentDefaultModel.saveSelection.
      modelCtrl.select({
        provider: ACP_LEAD_PROVIDER,
        model: agentConfig.id,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    }

    state.active = true;
    state.handoffEpoch += 1;
    state.agentId = agentConfig.id;
    state.agentName = agentConfig.displayName;
    state.emblem = agentConfig.emblem;
    state.runId = '';
    resetSteps(state, switchingAgent || !state.acpSessionId);
    state.plan = [];
    if (changesWindow(knownOpts, state.configOptions, validatedConfig)) invalidateWindow(state);
    state.configOptions = validatedConfig;
    state.preferences = { inherit, overrides, restore: state.preferences.restore };
    if (switchingAgent) {
      state.discoveredOptions = knownOpts.map((o) => ({ ...o }));
    } else if (knownOpts.length > 0 && state.discoveredOptions.length === 0) {
      state.discoveredOptions = knownOpts.map((o) => ({ ...o }));
    }
    state.appliedConfigSignature = null;
    state.status = 'idle';
    state.errorCode = undefined;
    state.errorMessage = undefined;
    state.summary = `已由 ${agentConfig.displayName} 接管`;
    state.updatedAt = Date.now();

    appendStateRecordSync(appendFn, dshSession, state);
    if (sessionHasStarted(dshSession)) {
      const lastHandoff = findLastLeadHandoff(dshSession);
      if (!(lastHandoff?.direction === 'enter' && lastHandoff.agentId === agentConfig.id)) {
        const presetMeta = await resolveAgentPresetMetadata(ctx, dshAgent, dshSession);
        if (disposed) return toView(state);
        appendHandoffRecordSync(
          appendFn,
          dshSession,
          {
            sessionId,
            direction: 'enter',
            agentId: agentConfig.id,
            agentName: agentConfig.displayName,
            emblem: agentConfig.emblem,
            ...presetMeta,
            at: Date.now(),
          },
          (latest) => latest?.direction === 'enter' && latest.agentId === agentConfig.id,
        );
      }
    }
    if (!disposed) scheduleNotify(true);
    return toView(state);
  }

  function switchLeadAccount(input: AcpLeadSwitchAccountRequest): Promise<AcpLeadSessionView> {
    const sessionId = input.sessionId?.trim();
    return enqueueSessionOp(sessionId, async () => {
      const agent = sessionId && await resolveLiveOrResumedAgent(sessionId);
      if (!agent || disposed) throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', 'Session unavailable.');
      const state = hydrateFromAgent(agent);
      const epoch = state.turnEpoch;
      const stale = () => disposed || sessions.get(sessionId) !== state || state.turnEpoch !== epoch ||
        !state.active || state.agentId !== 'codex' || state.codexSlot !== input.fromSlot ||
        state.turnActive || !!state.settling || !!state.pendingLatch || !!state.configUpdateActive;
      if (stale() || input.carryContext !== true || input.fromSlot === input.slot) {
        throw new AcpLeadError('ACP_ACCOUNT_STALE', 'Session busy or changed.');
      }
      const loaded = await store.load();
      const config = loaded.ok && loaded.state.agents.find(a => a.id === 'codex');
      if (!config || !config.enabled || !supportsCodexAccounts(config) || !store.getProfileDir() ||
          !isAccountTarget(await deps.readCodexAccount?.(), input) || stale()) {
        throw new AcpLeadError('ACP_ACCOUNT_UNAVAILABLE', 'Refresh the Codex account selection.');
      }
      const session = asObject(agent)?.session;
      const append = await ensureAppendRecord();
      const cwd = resolveSessionCwd(ctx, agent);
      await ensureDirOrThrow(cwd);
      const target = state.parked?.slot === input.slot && state.parked.cwd === cwd ? state.parked : undefined;
      const next: InternalLeadSession = {
        ...createEmptyState(sessionId), active:true, agentId:'codex', agentName:state.agentName, emblem:state.emblem,
        nativeFallbackSelection:state.nativeFallbackSelection, isChildSession:isChildSessionScope(agent),
        handoffEpoch:state.handoffEpoch + 1, turnEpoch:epoch + 1, runId:'',
        preferences:{...state.preferences, restore:{...target?.restore}},
        configOptions:{...state.preferences.overrides},
        codexSlot:input.slot, acpSessionId:target?.thread ?? null, acpSessionCwd:target?.cwd ?? null,
        acpSessionAgentId:target ? 'codex' : null, acpSessionGeneration:state.acpSessionGeneration,
        hasCommittedInitialSync:!!target, cursor:target?.cursor, replayUsage:target?.usage, accountReplay:true,
      };
      if (state.acpSessionId && state.acpSessionCwd && state.cursor && state.hasCommittedInitialSync &&
          !state.acpPromptPending && state.acpSessionHealth === 'healthy') {
        const usage = state.contextUsage ?? state.replayUsage;
        next.parked = {
          slot:input.fromSlot, thread:state.acpSessionId, cwd:state.acpSessionCwd, cursor:state.cursor,
          restore:state.preferences.restore, ...(usage ? {usage} : {}),
        };
      }
      // Open without dispatching a prompt. Until the synchronous commit, the source owns the session.
      await ensureLiveConnection(next, config, agent, session, cwd, stale, undefined, true);
      try {
        next.bridge?.setTurnActive(false);
        next.configOptions = leadDesiredOptions(config, next.discoveredOptions, next.preferences);
        // A native model selection can change outside the session queue during the handshake.
        if (!stale()) hydrateFromAgent(agent);
        if (stale() || !next.conn?.isUsable ||
            appendStateRecordSync(append, session, next) === null) {
          throw new AcpLeadError('ACP_ACCOUNT_STALE', 'Cannot commit account selection.');
        }
      } catch (error) {
        await closeSessionConnection(next);
        throw error;
      }
      state.turnEpoch++;
      state.handoffEpoch++;
      sessions.set(sessionId, next);
      recomputeCachedContextWindow('codex');
      armIdleTimer(next);
      scheduleNotify(true);
      await closeSessionConnection(state);
      return toView(next);
    });
  }

  async function restoreNative(input: AcpLeadRestoreRequest): Promise<AcpLeadSessionView> {
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    if (!sessionId) throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', 'Session id is required.');

    return enqueueSessionOp(sessionId, () => restoreNativeUnlocked(sessionId, input));
  }

  async function restoreNativeUnlocked(sessionId: string, input: AcpLeadRestoreRequest): Promise<AcpLeadSessionView> {
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');

    const dshAgent = await resolveLiveOrResumedAgent(sessionId);
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');
    const state = dshAgent ? hydrateFromAgent(dshAgent) : (sessions.get(sessionId) ?? createEmptyState(sessionId));
    sessions.set(sessionId, state);

    const modelCtrl = asObject(dshAgent)?.model as { current?: () => unknown; select?: (sel: unknown) => void } | undefined;
    const target = normalizeNativeSelection(input.targetModel)
      ?? state.nativeFallbackSelection
      ?? resolveGlobalDefaultNative();

    const curRec = typeof modelCtrl?.current === 'function' ? asObject(modelCtrl.current()) : null;
    if (!target && dshAgent && curRec?.provider === ACP_LEAD_PROVIDER) {
      throw new AcpLeadError(
        'ACP_LEAD_NO_NATIVE_MODEL',
        'No native fallback model is available; choose a native model explicitly.',
      );
    }

    const wasActive = state.active || curRec?.provider === ACP_LEAD_PROVIDER;
    const prevAgentName = state.agentName;
    const prevAgentId = state.agentId;
    const prevEmblem = state.emblem;
    state.turnEpoch += 1;
    state.turnActive = false;
    await closeSessionConnection(state);
    if (disposed) throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service has been disposed.');

    const dshSession = asObject(dshAgent)?.session;
    const appendFn = dshSession ? await ensureAppendRecord() : null;
    const lastExitHandoff = dshSession && sessionHasStarted(dshSession) ? findLastLeadHandoff(dshSession) : null;
    const shouldEmitExit = Boolean(
      dshSession
      && sessionHasStarted(dshSession)
      && ((wasActive && Boolean(prevAgentId)) || lastExitHandoff?.direction === 'enter')
      && lastExitHandoff?.direction !== 'exit',
    );
    const exitPresetMeta = shouldEmitExit ? await resolveAgentPresetMetadata(ctx, dshAgent, dshSession) : null;
    if (disposed) return toView(state);

    if (target && typeof modelCtrl?.select === 'function') {
      // Restore only this session's selection without overwriting global agentDefaultModel.
      modelCtrl.select({
        provider: target.provider,
        model: target.model,
        ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      });
    }

    state.active = false;
    state.handoffEpoch += 1;
    resetAgentScopedSessionState(state, false);
    state.codexSlot = null;
    state.appliedConfigSignature = null;
    state.runId = '';
    resetSteps(state, true);
    state.plan = [];
    state.discoveredOptions = [];
    state.status = 'idle';
    state.waitingKind = undefined;
    state.errorCode = undefined;
    state.errorMessage = undefined;
    state.summary = prevAgentName ? `已从 ${prevAgentName} 切回原生模型` : '已切回原生模型';
    state.updatedAt = Date.now();

    appendStateRecordSync(appendFn, dshSession, state);
    if (shouldEmitExit) {
      appendHandoffRecordSync(
        appendFn,
        dshSession,
        {
          sessionId,
          direction: 'exit',
          agentId: prevAgentId || lastExitHandoff?.agentId || '',
          agentName: prevAgentName,
          emblem: prevEmblem,
          targetModel: target,
          ...(exitPresetMeta ?? {}),
          at: Date.now(),
        },
        (latest) => latest?.direction === 'exit',
      );
    }
    if (!disposed) scheduleNotify(true);
    return toView(state);
  }

  async function updateLeadConfig(input: AcpLeadConfigUpdateRequest): Promise<AcpLeadSessionView> {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    return enqueueSessionOp(sessionId, () => updateLeadConfigUnlocked(sessionId, input));
  }

  async function updateLeadConfigUnlocked(sessionId: string, input: AcpLeadConfigUpdateRequest): Promise<AcpLeadSessionView> {
    const dshAgent = await resolveLiveOrResumedAgent(sessionId);
    const state = dshAgent ? hydrateFromAgent(dshAgent) : (sessionId ? sessions.get(sessionId) : undefined);
    if (!state || !state.active || !state.agentId) {
      throw new AcpLeadError('ACP_LEAD_SESSION_UNAVAILABLE', `Session "${sessionId}" is not active.`);
    }
    const loaded = await store.load();
    const agentConfig = loaded.ok ? loaded.state.agents.find((item) => item.id === state.agentId) : undefined;
    if (agentConfig) {
      if (!state.agentName) state.agentName = agentConfig.displayName;
      if (!state.emblem) state.emblem = agentConfig.emblem;
    }
    const opts = await resolveDiscoveredOptionsForAgent(state.agentId, state);
    const previousPreferences = state.preferences;
    const overrides = input.configOptions === undefined
      ? { ...previousPreferences.overrides }
      : { ...validateAcpConfigOptions(input.configOptions) };
    const inherit = input.configOptions !== undefined || previousPreferences.inherit;
    const prevControl = resolveAcpReasoningControl(opts, state.configOptions);
    const modelOpt = opts.find((opt) => acpConfigKind(opt) === 'model' && opt.type === 'select');
    const prevModelVal = modelOpt ? state.configOptions[modelOpt.id] : undefined;

    let changedEffortOptionId: string | null = null;
    const preservedKeys = new Set<string>();
    if (input.configOptions !== undefined) {
      const hidden = !prevControl ? 'thought_level'
        : prevControl.source === 'native_select' || prevControl.source === 'native_boolean' ? prevControl.optionId : null;
      if (hidden && !Object.hasOwn(overrides, hidden) && Object.hasOwn(previousPreferences.overrides, hidden)) {
        overrides[hidden] = previousPreferences.overrides[hidden];
        preservedKeys.add(hidden);
      }
    }
    const nextConfig = leadDesiredOptions(agentConfig, opts, { inherit, overrides });
    if (input.configOptions === undefined) {
      for (const key of Object.keys(nextConfig)) preservedKeys.add(key);
    } else if (modelOpt && nextConfig[modelOpt.id] !== prevModelVal && prevControl?.source.startsWith('native_')) {
      // Reconcile the current effort across a model change without saving it as user intent.
      const id = prevControl.optionId;
      const current = opts.find(opt => opt.id === id)?.currentValue;
      if (current !== undefined && !Object.hasOwn(nextConfig, id)) {
        nextConfig[id] = current;
        preservedKeys.add(id);
      }
    }
    if (typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()) {
      const trimmedEffort = input.reasoningEffort.trim();
      if (!isAcpSelectionId(trimmedEffort)) {
        throw new AcpLeadError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid reasoningEffort selection.');
      }
      const targetControl = resolveAcpReasoningControl(opts, nextConfig);
      if (targetControl) {
        const tier = targetControl.efforts.find((e) => e.id === trimmedEffort);
        if (tier) {
          nextConfig[targetControl.optionId] = tier.targetValue;
          changedEffortOptionId = targetControl.optionId;
          preservedKeys.delete(targetControl.optionId);
        } else if (targetControl.source === 'native_select') {
          nextConfig[targetControl.optionId] = trimmedEffort;
          changedEffortOptionId = targetControl.optionId;
          preservedKeys.delete(targetControl.optionId);
        } else {
          throw new AcpLeadError('ACP_CONFIG_OPTIONS_INVALID', 'Invalid reasoningEffort selection.');
        }
      } else {
        nextConfig.thought_level = trimmedEffort;
        changedEffortOptionId = 'thought_level';
        preservedKeys.delete('thought_level');
      }
      overrides[changedEffortOptionId] = nextConfig[changedEffortOptionId];
    }

    const prevStateConfig = { ...state.configOptions };
    const prevAppliedSig = state.appliedConfigSignature;
    const prevDiscovered = state.discoveredOptions.map((o) => ({ ...o }));
    const optionKey = agentConfig ? leadOptionCacheKey(agentConfig.id, state.codexSlot) : null;
    const prevCachedOpts = optionKey ? cachedOptionsByAgent.get(optionKey)?.map((o) => ({ ...o })) : undefined;
    const prevUpdatedAt = state.updatedAt;
    const rejectedImplicitIds = new Set<string>();
    const remoteMutated = { applied: false };
    state.configOptions = nextConfig;
    state.preferences = { inherit, overrides, restore: { ...previousPreferences.restore } };
    state.appliedConfigSignature = null;
    state.updatedAt = Date.now();
    if (state.conn?.isAlive && state.acpSessionId) {
      const liveSynced = (prevAppliedSig !== null || Object.keys(prevStateConfig).length === 0) &&
        Object.keys(nextConfig).every(id => id === changedEffortOptionId || nextConfig[id] === prevStateConfig[id]);
      const liveDesired: AcpConfigOptions =
        input.configOptions === undefined && changedEffortOptionId && liveSynced
          ? { [changedEffortOptionId]: nextConfig[changedEffortOptionId] }
          : nextConfig;
      state.configUpdateActive += 1;
      clearIdleTimer(state);
      try {
        await applySessionConfigOptions(
          state.conn,
          state.acpSessionId,
          state,
          liveDesired,
          agentConfig,
          dshAgent,
          true,
          preservedKeys,
          rejectedImplicitIds,
          remoteMutated,
        );
      } catch (err) {
        state.configOptions = prevStateConfig;
        // A failed batch can leave a previously inherited field changed on the wire.
        if (remoteMutated.applied) {
          previousPreferences.restore = { ...state.preferences.restore, ...previousPreferences.restore };
        }
        state.preferences = previousPreferences;
        // If any earlier set_config_option in this batch mutated the live subprocess before the error,
        // invalidate appliedConfigSignature so the next turn re-syncs prevStateConfig back onto conn.
        state.appliedConfigSignature = remoteMutated.applied ? null : prevAppliedSig;
        state.discoveredOptions = prevDiscovered;
        if (agentConfig) {
          if (optionKey) {
            if (prevCachedOpts) cachedOptionsByAgent.set(optionKey, prevCachedOpts);
            else cachedOptionsByAgent.delete(optionKey);
          }
        }
        state.updatedAt = prevUpdatedAt;
        const rollbackControl = resolveAcpReasoningControl(
          prevDiscovered.length > 0 ? prevDiscovered : opts,
          prevStateConfig,
        );
        const rollbackEffort = rollbackControl?.currentEffort
          ?? rollbackControl?.defaultEffort
          ?? (typeof prevStateConfig.thought_level === 'string' && prevStateConfig.thought_level ? prevStateConfig.thought_level : undefined);
        if (dshAgent) {
          syncSingleSessionSelection(state, dshAgent, rollbackEffort);
        }
        scheduleNotify(true);
        throw err;
      } finally {
        state.configUpdateActive = Math.max(0, state.configUpdateActive - 1);
        if (state.processEntry) {
          state.processEntry.lastUsedAt = Date.now();
        }
        if (state.staleAfterTurn && !state.turnActive && state.configUpdateActive === 0) {
          void closeSessionConnection(state);
        } else {
          armIdleTimer(state);
        }
      }
    }
    if (state.discoveredOptions.length === 0 && opts.length > 0) {
      state.discoveredOptions = opts.map((o) => ({ ...o }));
    }
    const modelChanged = Boolean(modelOpt && state.configOptions[modelOpt.id] !== prevModelVal);
    if (
      modelChanged &&
      prevControl &&
      (prevControl.source === 'native_select' || prevControl.source === 'native_boolean') &&
      state.discoveredOptions.length > 0
    ) {
      const refreshedThought = state.discoveredOptions.find((o) => o.id === prevControl.optionId);
      if (!refreshedThought) {
        delete state.configOptions[prevControl.optionId];
      } else if (refreshedThought.type === 'select') {
        const validChoices = new Set(flattenAcpOptionChoices(refreshedThought).map((c) => c.value));
        const curVal = state.configOptions[prevControl.optionId];
        if (typeof curVal !== 'string' || !validChoices.has(curVal)) {
          if (
            typeof refreshedThought.currentValue === 'string' &&
            validChoices.has(refreshedThought.currentValue) &&
            !rejectedImplicitIds.has(prevControl.optionId)
          ) {
            state.configOptions[prevControl.optionId] = refreshedThought.currentValue;
          } else {
            delete state.configOptions[prevControl.optionId];
          }
        }
      } else if (refreshedThought.type === 'boolean') {
        if (typeof state.configOptions[prevControl.optionId] !== 'boolean') {
          if (typeof refreshedThought.currentValue === 'boolean' && !rejectedImplicitIds.has(prevControl.optionId)) {
            state.configOptions[prevControl.optionId] = refreshedThought.currentValue;
          } else {
            delete state.configOptions[prevControl.optionId];
          }
        }
      }
      if (state.conn?.isAlive && state.acpSessionId) {
        const reconciledEntries = Object.entries(state.configOptions).sort(([a], [b]) => a.localeCompare(b));
        state.appliedConfigSignature = reconciledEntries.length > 0 ? JSON.stringify(reconciledEntries) : null;
      }
    }
    for (const id of preservedKeys) {
      if (overrides[id] !== state.configOptions[id]) delete overrides[id];
    }
    if (rejectedImplicitIds.size) {
      // The preceding model response can still advertise the rejected effort.
      state.discoveredOptions = state.discoveredOptions.map(opt =>
        rejectedImplicitIds.has(opt.id) ? { ...opt, currentValue: undefined } : opt);
    }
    const finalOpts = state.discoveredOptions.length > 0 ? state.discoveredOptions : opts;
    const finalControl = resolveAcpReasoningControl(finalOpts, state.configOptions);
    const controlRejectedWithoutReplacement = Boolean(
      finalControl &&
      rejectedImplicitIds.has(finalControl.optionId) &&
      !Object.hasOwn(state.configOptions, finalControl.optionId),
    );
    const nextEffort = controlRejectedWithoutReplacement
      ? undefined
      : (
          finalControl?.currentEffort
          ?? finalControl?.defaultEffort
          ?? (typeof state.configOptions.thought_level === 'string' && state.configOptions.thought_level ? state.configOptions.thought_level : undefined)
        );
    const dshSession = asObject(dshAgent)?.session;
    const appendFn = dshSession ? await ensureAppendRecord() : null;
    if (disposed) {
      throw new AcpLeadError('ACP_DISPOSED', 'ACP lead service is disposed.');
    }
    syncSingleSessionSelection(state, dshAgent, nextEffort);
    if (changesWindow(opts, prevStateConfig, state.configOptions)) {
      invalidateWindow(state);
      emitAdaptersUpdated();
    }
    appendStateRecordSync(appendFn, dshSession, state);
    if (!disposed) scheduleNotify(true);
    return toView(state);
  }

  function decideLeadPermission(input: AcpLeadPermissionDecisionRequest): AcpLeadPermissionDecisionResult {
    const state = sessions.get(input.sessionId);
    if (!state?.pendingLatch) {
      return { ok: false, code: 'ACP_PERMISSION_NOT_FOUND', message: 'No pending permission request for this session.' };
    }
    if (state.pendingLatch.requestId !== input.requestId) {
      return { ok: false, code: 'ACP_PERMISSION_ALREADY_RESOLVED', message: 'Permission request id does not match.' };
    }
    const res = state.pendingLatch.decide('human', input.allow, input.reason);
    return res.ok ? { ok: true } : res;
  }

  function listLeadStates(): AcpLeadSessionView[] {
    const agentsSvc = typeof ctx?.get === 'function'
      ? (ctx.get('agents' as never) as { list?: () => readonly unknown[] } | undefined)
      : undefined;
    if (typeof agentsSvc?.list === 'function') {
      for (const ag of agentsSvc.list()) {
        hydrateFromAgent(ag);
      }
    }
    return [...sessions.values()].map((s) => toView(s));
  }

  async function* followLeadStates(signal?: AbortSignal): AsyncIterable<AcpLeadStreamFrame> {
    if (signal?.aborted || disposed) return;
    listLeadStates();
    // Eligibility belongs to the current agent config, even for sessions saved before the drawer.
    const restored = [...sessions.values()].filter(s => s.active && s.agentId === 'codex' && s.codexSlot && s.codexDual === undefined);
    if (restored.length && store.getProfileDir()) {
      const loaded = await store.load();
      if (signal?.aborted || disposed) return;
      const config = loaded.ok && loaded.state.agents.find(a => a.id === 'codex');
      for (const state of restored) {
        state.codexDual ??= Boolean(config && config.enabled && supportsCodexAccounts(config));
      }
    }
    let lastRev = globalRevision;
    yield buildFrame();
    while (!signal?.aborted && !disposed) {
      if (globalRevision === lastRev) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const wake = () => {
            if (settled) return;
            settled = true;
            streamSubscribers.delete(wake);
            signal?.removeEventListener('abort', wake);
            resolve();
          };
          streamSubscribers.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
      }
      if (signal?.aborted || disposed) break;
      lastRev = globalRevision;
      yield buildFrame();
    }
  }

  async function invalidateAgentConnections(agentId: string): Promise<void> {
    const id = typeof agentId === 'string' ? agentId.trim() : '';
    if (!id) return;
    const ops: Promise<unknown>[] = [invalidatePoolAgent(id)];
    for (const state of sessions.values()) {
      const matches = state.connAgentId === id || (state.agentId === id && (state.conn !== null || state.processEntry !== null));
      if (!matches) continue;
      if (state.turnActive || state.configUpdateActive > 0) {
        state.staleAfterTurn = true;
      } else {
        ops.push(closeSessionConnection(state));
      }
    }
    await Promise.allSettled(ops);
  }

  async function clearSession(sessionId: string): Promise<void> {
    const state = sessions.get(sessionId);
    if (!state) return;
    state.turnEpoch += 1;
    state.turnActive = false;
    state.injectedSteerMessageIds.clear();
    sessions.delete(sessionId);
    await closeSessionConnection(state);
    scheduleNotify(true);
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    disposePreStep?.();
    const ops: Promise<unknown>[] = [];
    for (const state of sessions.values()) {
      state.turnEpoch += 1;
      state.turnActive = false;
      ops.push(closeSessionConnection(state, false, 'dispose'));
    }
    ops.push(disposeProcessPool());
    for (const bridge of [...activeBridges]) {
      activeBridges.delete(bridge);
      ops.push(bridge.close().catch(() => undefined));
    }
    await Promise.allSettled(ops);
    notifyNow();
    streamSubscribers.clear();
    cachedContextWindowByAgent.clear();
  }

  return {
    adapter,
    activateLead,
    switchLeadAccount,
    restoreNative,
    updateLeadConfig,
    decideLeadPermission,
    syncDiscoveredOptions,
    invalidateAgentConnections,
    liveAccountConnection(agentId: string, fingerprint: string): AcpClientConnection | undefined {
      for (const state of sessions.values()) {
        if (!state.staleAfterTurn && state.connAgentId === agentId && state.conn?.isUsable
          && state.processEntry?.state === 'ready' && state.connFingerprint?.startsWith(`${fingerprint}:none:`)) return state.conn;
      }
      return undefined;
    },
    listLeadStates,
    followLeadStates,
    clearSession,
    dispose,
  };
}

export type AcpLeadService = ReturnType<typeof createAcpLeadService>;
