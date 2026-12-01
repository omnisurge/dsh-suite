/**
 * Backward-compatible `remember_environment` approval composer adapter (ADR-129 2B).
 * Reuses `shared/approval-composer.js` (`splitApprovalReason`, `SuiteApprovalErrorBoundary`,
 * `SuiteApprovalCardDelegate`, `createReasonResolver`) while keeping `selectEnvironmentNoteApproval`
 * and `NotesApprovalPanel` strictly scoped to `remember_environment` for existing consumers/tests.
 */

import * as React from 'react';
import {
  SuiteApprovalCardDelegate,
  SuiteApprovalErrorBoundary,
  createReasonResolver,
  resolveApprovalReasonText,
  splitApprovalReason,
} from '../shared/approval-composer.js';

const h = React.createElement;
const DEFAULT_LOCALE_NS = 'omnisurge-agent-teams';
const DEFAULT_ALLOW_LABEL = '同意';
const DEFAULT_FALLBACK_TITLE = '确认保存环境笔记';

export { splitApprovalReason, SuiteApprovalErrorBoundary as NotesApprovalErrorBoundary };

/**
 * Select only pending tool approvals for `remember_environment`.
 * Returns `null` for all other interactions or tool names so official renderers handle them.
 */
export function selectEnvironmentNoteApproval(pending) {
  if (pending && pending.kind === 'approval' && pending.toolName === 'remember_environment') {
    return pending;
  }
  return null;
}

/**
 * Chain slot component for `remember_environment` approval requests.
 * Delegates to official `conversation.approval.card` without forwarding execution call IDs.
 */
export function NotesApprovalPanel(props) {
  const pending = props?.matched;
  if (!pending || pending.kind !== 'approval' || pending.toolName !== 'remember_environment') {
    return null;
  }
  const translate = typeof props?.t === 'function' ? props.t : null;
  const rawAllow = translate ? translate('notesApprovalAllow') : '';
  const allowLabel = typeof rawAllow === 'string' && rawAllow.length > 0 && rawAllow !== 'notesApprovalAllow'
    ? rawAllow
    : DEFAULT_ALLOW_LABEL;
  const rawFallback = translate ? translate('notesApprovalFallbackTitle') : '';
  const fallbackTitle = typeof rawFallback === 'string' && rawFallback.length > 0 && rawFallback !== 'notesApprovalFallbackTitle'
    ? rawFallback
    : DEFAULT_FALLBACK_TITLE;

  const resolvedReason = resolveApprovalReasonText(pending, props?.resolveReason);
  const { title, description } = splitApprovalReason(resolvedReason, fallbackTitle);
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
    { key: pending.key ?? 'notes-approval', scopeLabel: 'notes approval' },
    h(SuiteApprovalCardDelegate, {
      renderFactorySlot: props?.renderFactorySlot,
      cardProps,
    }),
  );
}

/**
 * Register the `remember_environment` approval composer into `conversation.composer` at priority 0.
 * Official `SlotCore` orders chain entries ascending (`ui-subagent` -10, `cua` -1, `ui-user-questions` 0,
 * `ui-approval` 1), so priority 0 runs strictly before `ui-approval`. Returns a no-op disposer when slots are absent.
 */
export function registerNotesApprovalComposer(ctx, localeNs = DEFAULT_LOCALE_NS) {
  if (typeof ctx?.slots?.inject !== 'function' || typeof ctx?.slots?.register !== 'function') {
    return () => {};
  }
  const resolveReason = createReasonResolver(ctx.locale);
  const dispose = ctx.slots.inject('conversation.composer', () => ctx.slots.register(
    {
      name: 'conversation.composer',
      priority: 0,
      locale: localeNs,
      select: (owner) => selectEnvironmentNoteApproval(owner?.pendingInteraction ?? null),
      inject: () => ({ resolveReason }),
    },
    NotesApprovalPanel,
  ));
  return typeof dispose === 'function' ? dispose : () => {};
}
