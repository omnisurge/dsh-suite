/**
 * Root-owned unified 2B message-flow approval composer for Suite approval-gated tools
 * (ADR-129 `remember_environment` + ADR-132 `ssh_save` / `ssh_trust_host_key` /
 * `ssh_set_agent_access` / `ssh_delete`).
 * Delegates rendering to official `conversation.approval.card` via `conversation.composer`
 * at priority 0 (strictly before official `ui-approval` at 1), with zero JSX, zero native
 * HTML tags, zero inline styles, and zero forwarding of execution call IDs.
 */

import * as React from 'react';

const h = React.createElement;

export const APPROVAL_LOCALE_NS = 'omnisurge.approval';
/** Cordis service name provided by the Suite approval composer for extensible 2B approvals (ADR-151 D3). */
export const APPROVAL_SERVICE = 'omnisurgeApproval';

export const DEFAULT_APPROVAL_TOOL_SPECS = Object.freeze([
  Object.freeze({
    toolName: 'remember_environment',
    fallbackKeys: Object.freeze(['approvalNotesFallbackTitle', 'notesApprovalFallbackTitle']),
    fallbackTitle: '确认保存环境笔记',
  }),
  Object.freeze({
    toolName: 'environment_note_delete',
    fallbackKeys: Object.freeze(['approvalNotesDeleteFallbackTitle']),
    fallbackTitle: '确认删除环境笔记',
  }),
  Object.freeze({
    toolName: 'ssh_save',
    fallbackKeys: Object.freeze(['approvalSshSaveFallbackTitle']),
    fallbackTitle: '确认保存 SSH 连接',
  }),
  Object.freeze({
    toolName: 'ssh_trust_host_key',
    fallbackKeys: Object.freeze(['approvalSshTrustFallbackTitle']),
    fallbackTitle: '确认信任 SSH 主机指纹',
  }),
  Object.freeze({
    toolName: 'ssh_set_agent_access',
    fallbackKeys: Object.freeze(['approvalSshAccessFallbackTitle']),
    fallbackTitle: '确认变更 SSH Agent 执行权限',
  }),
  Object.freeze({
    toolName: 'ssh_delete',
    fallbackKeys: Object.freeze(['approvalSshDeleteFallbackTitle']),
    fallbackTitle: '确认删除 SSH 连接',
  }),
]);

export const SUITE_APPROVAL_TOOLS = Object.freeze(DEFAULT_APPROVAL_TOOL_SPECS.map((spec) => spec.toolName));

const SUITE_APPROVAL_TOOL_SET = new Set(SUITE_APPROVAL_TOOLS);
const DEFAULT_ALLOW_LABEL = '同意';
const DEFAULT_FALLBACK_TITLE = '确认执行操作';

const TOOL_FALLBACK_KEYS = new Map(DEFAULT_APPROVAL_TOOL_SPECS.map((spec) => [spec.toolName, spec.fallbackKeys]));
const TOOL_DEFAULT_TITLES = new Map(DEFAULT_APPROVAL_TOOL_SPECS.map((spec) => [spec.toolName, spec.fallbackTitle]));

/**
 * Create a context-scoped `omnisurgeApproval` registry owned by one `registerSuiteApprovalComposer` instance.
 * Zero global state; sibling plugins register 2B approval tools via `ctx.inject(['omnisurgeApproval'], ...)`.
 */
export function createApprovalRegistry(initialSpecs = []) {
  let revision = 0;
  let disposed = false;
  const listeners = new Set();
  const tools = new Map();

  const notify = () => {
    revision += 1;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Isolate subscriber render errors.
      }
    }
  };

  const service = {
    registerApprovalTool(spec) {
      if (disposed || !spec || typeof spec.toolName !== 'string' || spec.toolName.length === 0) {
        return () => {};
      }
      const record = { spec };
      tools.set(spec.toolName, record);
      notify();
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        if (tools.get(spec.toolName) === record) {
          tools.delete(spec.toolName);
          notify();
        }
      };
    },
  };

  for (const spec of initialSpecs) {
    service.registerApprovalTool(spec);
  }

  return {
    service,
    has(toolName) {
      return !disposed && typeof toolName === 'string' && tools.has(toolName);
    },
    get(toolName) {
      return disposed || typeof toolName !== 'string' ? undefined : tools.get(toolName)?.spec;
    },
    list() {
      return disposed ? [] : [...tools.values()].map((record) => record.spec);
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getRevision() {
      return revision;
    },
    clear() {
      disposed = true;
      tools.clear();
      notify();
      listeners.clear();
    },
  };
}

/** Register a 2B approval tool into the nearest Cordis `omnisurgeApproval` service with automatic disposal. */
export function registerApprovalToolOnContext(ctx, spec) {
  if (typeof ctx?.inject !== 'function') return () => {};
  const scope = ctx.inject([APPROVAL_SERVICE], (inner) => {
    const svc = typeof inner?.get === 'function' ? inner.get(APPROVAL_SERVICE) : inner?.[APPROVAL_SERVICE];
    if (!svc || typeof svc.registerApprovalTool !== 'function') return undefined;
    return svc.registerApprovalTool(spec);
  });
  return () => {
    if (typeof scope?.dispose === 'function') scope.dispose();
  };
}

const en = {
  approvalAllow: 'Approve',
  approvalFallbackTitle: 'Confirm action',
  approvalNotesFallbackTitle: 'Approve saving environment note',
  approvalNotesDeleteFallbackTitle: 'Approve deleting environment note',
  approvalSshSaveFallbackTitle: 'Approve saving SSH connection',
  approvalSshTrustFallbackTitle: 'Approve trusting SSH host key',
  approvalSshAccessFallbackTitle: 'Approve changing SSH Agent access',
  approvalSshDeleteFallbackTitle: 'Approve deleting SSH connection',
};

const zh = {
  approvalAllow: '同意',
  approvalFallbackTitle: '确认执行操作',
  approvalNotesFallbackTitle: '确认保存环境笔记',
  approvalNotesDeleteFallbackTitle: '确认删除环境笔记',
  approvalSshSaveFallbackTitle: '确认保存 SSH 连接',
  approvalSshTrustFallbackTitle: '确认信任 SSH 主机指纹',
  approvalSshAccessFallbackTitle: '确认变更 SSH Agent 执行权限',
  approvalSshDeleteFallbackTitle: '确认删除 SSH 连接',
};

const BIDI_AND_ZERO_WIDTH_RE = /[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
const UNSAFE_CONTROL_RE = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

/**
 * Strip Unicode BiDi controls, zero-width characters, and unsafe C0/C1 controls
 * from approval preview strings while normalizing CRLF/CR to LF.
 */
export function sanitizeApprovalDisplayText(rawText) {
  if (typeof rawText !== 'string') return '';
  return rawText
    .replace(/\r\n?/gu, '\n')
    .replace(BIDI_AND_ZERO_WIDTH_RE, '')
    .replace(UNSAFE_CONTROL_RE, ' ');
}

/**
 * Select pending tool approvals registered in the Suite 2B allowlist/registry.
 * Returns `null` for all other interactions or tools so official renderers handle them.
 */
export function selectSuiteApproval(pending, registry = null) {
  const allowlist = registry ?? SUITE_APPROVAL_TOOL_SET;
  return pending && pending.kind === 'approval' && typeof pending.toolName === 'string' && allowlist.has(pending.toolName)
    ? pending
    : null;
}

/**
 * Sanitize and split multi-line approval reason on the first newline into `{ title, description }`.
 * Line 1 feeds `ApprovalCard` headline; lines 2+ feed structured preview description.
 */
export function splitApprovalReason(rawText, fallbackTitle = DEFAULT_FALLBACK_TITLE) {
  const cleanFallback = sanitizeApprovalDisplayText(fallbackTitle).trim();
  const fallback = cleanFallback.length > 0 ? cleanFallback : DEFAULT_FALLBACK_TITLE;
  if (typeof rawText !== 'string') {
    return { title: fallback, description: undefined };
  }
  const normalized = sanitizeApprovalDisplayText(rawText);
  const newlineAt = normalized.indexOf('\n');
  if (newlineAt < 0) {
    const single = normalized.trim();
    return { title: single.length > 0 ? single : fallback, description: undefined };
  }
  const firstLine = normalized.slice(0, newlineAt).trim();
  const rest = normalized.slice(newlineAt + 1).trim();
  return {
    title: firstLine.length > 0 ? firstLine : fallback,
    description: rest.length > 0 ? rest : undefined,
  };
}

function secretFreeErrorSummary(error) {
  if (!(error instanceof Error)) return 'delegation error';
  const name = error.name || 'Error';
  const firstLine = String(error.message || '').split('\n')[0].trim().slice(0, 120);
  return firstLine.length > 0 ? `${name}: ${firstLine}` : name;
}

/**
 * Error boundary isolating `conversation.approval.card` factory delegation failures.
 * Degrades silently (`null`) without crashing the conversation composer.
 * Falls back to a lightweight base class when a non-rendering probe stubs `react` without `Component`.
 */
const ReactBaseComponent = typeof React.Component === 'function'
  ? React.Component
  : class {
      constructor(props) {
        this.props = props;
      }
    };

export class SuiteApprovalErrorBoundary extends ReactBaseComponent {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error) {
    const scope = typeof this.props?.scopeLabel === 'string' && this.props.scopeLabel.trim().length > 0
      ? this.props.scopeLabel.trim()
      : 'suite approval';
    console.warn(`[omnisurge:approval] ${scope} delegation failed; degraded cleanly (${secretFreeErrorSummary(error)})`);
  }

  render() {
    if (this.state.hasError) {
      return null;
    }
    return this.props.children ?? null;
  }
}

export function SuiteApprovalCardDelegate({ renderFactorySlot, cardProps }) {
  if (typeof renderFactorySlot !== 'function') {
    throw new TypeError('conversation.approval.card renderer unavailable');
  }
  return renderFactorySlot('conversation.approval.card', cardProps);
}

export function createReasonResolver(locale) {
  return (reason) => {
    if (typeof reason === 'string') return reason;
    if (!reason || typeof reason !== 'object') return undefined;
    if (typeof locale?.resolveText === 'function') {
      return locale.resolveText(reason);
    }
    const snapshot = typeof locale?.getSnapshot === 'function'
      ? locale.getSnapshot()
      : (typeof locale?.getLocale === 'function' ? locale.getLocale() : null);
    const active = typeof snapshot?.active === 'string' ? snapshot.active.toLowerCase() : '';
    if (active.startsWith('zh') && typeof reason.zh === 'string') return reason.zh;
    if (active.startsWith('en') && typeof reason.en === 'string') return reason.en;
    return reason.zh ?? reason.en;
  };
}

function translateFirst(translate, keys, defaultValue) {
  if (typeof translate === 'function') {
    for (const key of keys) {
      const value = translate(key);
      if (typeof value === 'string' && value.trim().length > 0 && value !== key) {
        return value;
      }
    }
  }
  return defaultValue;
}

export function resolveApprovalReasonText(pending, resolveReason) {
  let resolvedReason;
  if (pending.displayReason !== undefined && pending.displayReason !== null) {
    if (typeof pending.displayReason === 'string') {
      resolvedReason = pending.displayReason;
    } else if (typeof resolveReason === 'function') {
      resolvedReason = resolveReason(pending.displayReason);
    } else if (typeof pending.displayReason === 'object') {
      resolvedReason = pending.displayReason.zh ?? pending.displayReason.en;
    }
  }
  if (typeof resolvedReason !== 'string' || resolvedReason.trim().length === 0) {
    resolvedReason = typeof pending.reason === 'string' ? pending.reason : undefined;
  }
  return resolvedReason;
}

/**
 * Chain slot component for Suite 2B approval requests (`remember_environment`, SSH write tools,
 * and any sibling tool registered via `omnisurgeApproval`).
 * Delegates to official `conversation.approval.card` without forwarding execution call IDs.
 */
export function SuiteApprovalPanel(props) {
  const registry = props?.approvalRegistry ?? null;
  const pending = selectSuiteApproval(props?.matched, registry);
  if (!pending) {
    return null;
  }
  const spec = registry?.get?.(pending.toolName);
  const translate = typeof props?.t === 'function' ? props.t : null;
  const allowLabel = translateFirst(translate, ['approvalAllow', 'notesApprovalAllow'], DEFAULT_ALLOW_LABEL);
  const fallbackKeys = [
    ...(Array.isArray(spec?.fallbackKeys) ? spec.fallbackKeys : (TOOL_FALLBACK_KEYS.get(pending.toolName) ?? [])),
    'approvalFallbackTitle',
  ];
  const fallbackDefault = typeof spec?.fallbackTitle === 'string' && spec.fallbackTitle.length > 0
    ? spec.fallbackTitle
    : (TOOL_DEFAULT_TITLES.get(pending.toolName) ?? DEFAULT_FALLBACK_TITLE);
  const fallbackTitle = translateFirst(translate, fallbackKeys, fallbackDefault);

  const resolvedReason = resolveApprovalReasonText(pending, props?.resolveReason);
  const split = splitApprovalReason(resolvedReason, fallbackTitle);
  const preview = typeof spec?.renderPreview === 'function'
    ? (spec.renderPreview(pending, split) ?? split)
    : split;
  const title = typeof preview.title === 'string' && preview.title.length > 0
    ? sanitizeApprovalDisplayText(preview.title).trim() || split.title
    : split.title;
  const description = typeof preview.description === 'string' && preview.description.length > 0
    ? sanitizeApprovalDisplayText(preview.description).trim() || undefined
    : undefined;
  const cardProps = {
    requestKey: pending.key,
    title,
    ...(description !== undefined ? { description } : {}),
    allowLabel,
    canAnswer: () => Boolean(pending.answerable),
    onAllow: () => pending.answer('allowed-once'),
    onReject: () => pending.answer('rejected'),
  };

  return h(
    SuiteApprovalErrorBoundary,
    { key: pending.key ?? 'suite-approval', scopeLabel: 'suite approval' },
    h(SuiteApprovalCardDelegate, {
      renderFactorySlot: props?.renderFactorySlot,
      cardProps,
    }),
  );
}

/**
 * Register the unified Suite approval composer into `conversation.composer` at priority 0,
 * and provide `omnisurgeApproval` on `ctx` for dynamic sibling tool registration.
 * Registers the `omnisurge.approval` locale dictionary and returns a single unified disposer.
 */
export function registerSuiteApprovalComposer(ctx, localeNs = APPROVAL_LOCALE_NS) {
  if (typeof ctx?.slots?.inject !== 'function' || typeof ctx?.slots?.register !== 'function') {
    return () => {};
  }
  const registry = createApprovalRegistry(DEFAULT_APPROVAL_TOOL_SPECS);
  ctx.provide?.(APPROVAL_SERVICE, registry.service);
  const disposeLocale = typeof ctx?.locale?.register === 'function'
    ? ctx.locale.register(localeNs, { en, zh })
    : undefined;
  const resolveReason = createReasonResolver(ctx.locale);
  let disposeSlot;
  try {
    disposeSlot = ctx.slots.inject('conversation.composer', () => ctx.slots.register(
      {
        name: 'conversation.composer',
        priority: 0,
        locale: localeNs,
        select: (owner) => selectSuiteApproval(owner?.pendingInteraction ?? null, registry),
        inject: () => ({ resolveReason, approvalRegistry: registry }),
      },
      SuiteApprovalPanel,
    ));
  } catch (error) {
    registry.clear();
    if (typeof disposeLocale === 'function') {
      try { disposeLocale(); } catch {}
    }
    throw error;
  }
  return () => {
    try {
      if (typeof disposeSlot === 'function') disposeSlot();
    } finally {
      registry.clear();
      if (typeof disposeLocale === 'function') disposeLocale();
    }
  };
}
