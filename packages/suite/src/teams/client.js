import * as React from 'react';
import {
  ActionGroup, Badge, Banner, Button, Disclosure, KeyValueList, NotesPad,
  StatusLine, Switch, injectStyles, registerSettingsPluginCard, showConfirm, showToast,
} from '@omnisurge/dsh-ui';
// 卡片用的常量只有一处声明（limits.json）：Client 侧就地校验与 Host 侧 schema/写入闸门读同一份数据。
import limits from '../limits.json' with { type: 'json' };
import { DiagnosticDisclosure } from '../shared/DiagnosticDisclosure.js';
import { fillTemplate as fill } from '../shared/client-copy.js';
import { assertRemoteEnvelope, createRemoteCaller } from '../shared/client-remote.js';
import { registerCapabilityOnContext } from '../suite/capability-overview.js';
import { NotesEntryDrawer, NotesMigrationDrawer, NotesStructuredView } from './notes-editor.js';

/**
 * Agent Teams 设置：三张独立设置卡（ADR-093 退役成员上限卡后；ADR-097 增加团队模式卡；ADR-121 Batch B1 UI 2.0）。
 * - TeamModeCard 团队模式：新会话默认开启的官方 defaultEnabled 开关，走官方 configEditor。
 * - ExtremeCard  极限模式：只一个开关（规则 deepseek+flash 与提示词内置），configForms 即时生效。
 * - NotesCard    环境笔记：profile 级、所有会话添加的一段系统提示。
 *
 * 纪律（ADR-054/058/060/061/062/065/121 + AGENTS §5/§11）：
 * - 卡片注册不以 Remote 命名空间可达为前置：命名空间在 apply 内单独持句柄。
 * - 宿主 plugins.item 已提供外层卡框与标题，三卡在 view==='page' 下直接扁平渲染 .omni-ui-tokens.omni-ui-stack，不再内嵌 SettingsCard 或重复 h3。
 * - 每张卡只读自己需要的那一条链，失败只报自己这块，不影响别的卡；技术诊断码统一收进默认折叠的 DiagnosticDisclosure。
 * - 用户可见措辞只在本词典；机器码不作主文案。
 */
const NS = 'omnisurge-agent-teams';
export const inject = ['slots', 'locale', 'remote', 'configForms'];

const h = React.createElement;
const REASON = (issue) => (issue && issue.message ? issue.message : String(issue));
const ROOT = 'omni-ui-tokens omni-ui-stack';
const READ_TIMEOUT_MS = 15000;

const EXTREME_MODELS = [...limits.defaultModels];
const EXTREME_TEXT = limits.extremePromptText;
const NOTES_MAX_BYTES = limits.maxNotesBytes;

const utf8Bytes = (text) => {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(text).length;
  return decodeURIComponent(encodeURIComponent(text)).length;
};

const makeCall = (wire) => createRemoteCaller(wire, { timeoutMs: READ_TIMEOUT_MS });
// Reads are bounded; writes stay unbounded so a slow profile write is never misreported as a read timeout.
const makeWriteCall = (wire) => createRemoteCaller(wire, { timeoutMs: 0 });
const callStructuredNotes = async (wire, method, ...args) => {
  const namespace = wire && wire.namespace;
  if (!namespace || typeof namespace[method] !== 'function') {
    throw Object.assign(new Error('SUITE_NAMESPACE_MISSING ' + method), { code: 'SUITE_NAMESPACE_MISSING' });
  }
  let result;
  try {
    result = await namespace[method](...args);
  } catch (issue) {
    if (issue && typeof issue === 'object' && typeof issue.code === 'string' && issue.code.length > 0) {
      throw issue;
    }
    throw new Error('SUITE_CARRIER_FAILED ' + method + ' → ' + REASON(issue));
  }
  const value = assertRemoteEnvelope(result, method, {
    onInvalid: () => new Error('SUITE_RESULT_INVALID ' + method),
    onRefused: (remoteErr) => {
      const code = (remoteErr?.details && typeof remoteErr.details.code === 'string' && remoteErr.details.code)
        || (remoteErr && typeof remoteErr.code === 'string' && remoteErr.code)
        || 'SUITE_HOST_REFUSED';
      const detail = (remoteErr?.details && typeof remoteErr.details.detail === 'string' && remoteErr.details.detail)
        || (remoteErr && typeof remoteErr.message === 'string' && remoteErr.message)
        || code;
      const err = new Error(detail);
      err.code = code;
      err.detail = detail;
      err.details = remoteErr?.details;
      err.raw = code === detail ? code : `${code}\n${detail}`;
      return err;
    },
  });
  if (value && typeof value === 'object' && (value.available === false || value.saved === false || (typeof value.code === 'string' && value.code.length > 0))) {
    const code = typeof value.code === 'string' && value.code.length > 0 ? value.code : 'ENVIRONMENT_NOTES_WRITE_FAILED';
    const detail = typeof value.message === 'string' && value.message.length > 0 ? value.message : code;
    const failedEntryId = typeof value.failedEntryId === 'string' && value.failedEntryId.length > 0 ? value.failedEntryId : null;
    const failedEntryName = typeof value.failedEntryName === 'string' && value.failedEntryName.length > 0 ? value.failedEntryName : null;
    const err = new Error(detail);
    err.code = code;
    err.detail = detail;
    if (failedEntryId !== null) err.failedEntryId = failedEntryId;
    if (failedEntryName !== null) err.failedEntryName = failedEntryName;
    const entryTag = failedEntryId !== null ? ` [${failedEntryName ?? failedEntryId} (${failedEntryId})]` : '';
    err.raw = (code === detail ? code : `${code}\n${detail}`) + entryTag;
    throw err;
  }
  return value;
};

const en = {
  save: 'Save',
  saving: 'Saving…',
  cancel: 'Cancel',
  closeToast: 'Close',
  rawDetails: 'Raw technical diagnostics',
  unchanged: 'No change.',
  unsavedChanges: 'Unsaved changes',
  refused: 'Could not save changes. Please try again, or reopen plugin settings if it keeps failing.',
  extremeTitle: 'Extreme mode',
  extremeSummary: 'Extreme mode for DeepSeek Flash',
  extremeSummaryOn: 'Extreme mode for DeepSeek Flash (currently: on)',
  extremeSummaryOff: 'Extreme mode for DeepSeek Flash (currently: off)',
  extremeDesc: 'Applies only to models matching the built-in rule. When on, the model expands thinking and responses fully; takes effect from the next step after saving without restarting.',
  enableLabel: 'Enable extreme mode',
  teamTitle: 'Team mode',
  teamSummary: 'New sessions start with team mode',
  teamSummaryOn: 'New sessions start with team mode (currently: on)',
  teamSummaryOff: 'New sessions start with team mode (currently: off)',
  teamDesc: 'Default for new sessions only. Existing and resumed sessions keep their own choice and can turn team mode off per session.',
  teamEnableLabel: 'Start new sessions with team mode on',
  teamCurrentOn: 'Current default: on',
  teamCurrentOff: 'Current default: off',
  teamUnavailable: 'The official Agent Teams setting is unavailable; defaults cannot be changed.',
  teamSaveFailed: 'The default was not saved. Please try again.',
  teamSavedToast: 'Team mode default saved.',
  modelUnreadable: 'cannot read the current session',
  limitRuleLabel: 'Match rule',
  limitRuleBuiltin: 'Built-in rule (model name must contain {patterns})',
  limitRuleNone: 'none',
  sampleLabel: 'Current sample model',
  sampleModelHint: 'Sampled from the most recent active session; other sessions may use a different model.',
  matched: 'Current sample model matched; prompt is active.',
  notMatched: 'Current sample model does not match; prompt not added.',
  notDeterminable: 'Cannot tell yet; adding the prompt depends on each session’s model.',
  matchedButOff: 'Model matched, but the switch is off (or the prompt is empty); prompt not added.',
  limitUnavailable: 'System prompts are unavailable in this app; extreme mode cannot be used.',
  stale: 'These settings were updated elsewhere while you were editing. Nothing was saved to avoid overwriting; reload before saving again.',
  limitStaleFooter: 'Unsaved changes; reload before saving',
  limitCleanFooter: 'No unsaved changes',
  limitRefusedFooter: 'Changes were not saved',
  limitSavedToast: 'Extreme mode settings saved.',
  limitReloadedToast: 'Latest settings reloaded.',
  reloadLatest: 'Reload',
  notesTitle: 'Environment notes',
  notesSummary: 'Structured environment notes & project conventions',
  notesSummaryUsed: 'Environment notes ({bytes} / {max} bytes used)',
  notesDesc: 'Maintain structured environment facts and project conventions (secrets belong under Capabilities & Connections → SSH). Applies from the next step after saving without restarting.',
  notesBadge: 'Scoped by project',
  notesTooLarge: 'Content exceeds the {max} UTF-8 byte limit. Shorten it before saving.',
  notesUnavailable: 'Cannot read environment notes right now. Reload to try again.',
  notesSavedToast: 'Environment notes saved.',
  notesAddEntry: 'Add fact',
  notesEditEntry: 'Edit',
  notesEntryMigrateAction: 'Migrate',
  notesDeleteAction: 'Delete',
  notesStructuredCount: '{active} active · {historical} historical',
  notesEmptyTitle: 'No structured facts yet',
  notesEmptyDesc: 'Add reusable facts by scope and category, or edit the raw Markdown below.',
  notesActiveEmpty: 'No active facts right now; check historical entries below or add a new fact.',
  notesRawSectionTitle: 'View / edit Markdown source (advanced)',
  notesRawDisclosureMeta: '{bytes} / {max} bytes',
  notesRawSectionHint: 'Shares the same source file as the structured list above with no duplicate loading. Active entries load by current project; archived historical entries stay out of session context. Byte count covers the full file.',
  notesSearchPlaceholder: 'Search facts, summaries, commands, or paths...',
  notesFilterAll: 'All ({count})',
  notesKindFilterOption: '{label} ({count})',
  notesFilterEmptyTitle: 'No matching environment facts',
  notesFilterEmptyDesc: 'Try another keyword or category filter, or clear filters to show all active facts.',
  notesClearFilter: 'Clear filters',
  notesExpandAll: 'Expand all',
  notesCollapseAll: 'Collapse all',
  notesBadgeSshDangling: 'SSH link missing',
  notesSshMetaDangling: 'SSH: {id} (missing)',
  notesDanglingSshBanner: '{count} active notes link to a deleted or unavailable SSH connection (for example, {example}). Note contents were kept; click Edit to pick another connection or clear the link.',
  notesPreambleBanner: 'Freeform preamble text ({bytes} bytes) is attached verbatim at the top of sessions alongside structured entries. Consider moving key facts into structured entries and clearing the preamble in the raw Markdown editor below.',
  notesHistoricalNotLoaded: 'Not loaded into sessions',
  notesScopeGlobal: 'Global',
  notesScopeProject: 'Specific project',
  notesScopeProjectLabel: 'Project: {key}',
  notesKindServer: 'Server',
  notesKindCli: 'CLI',
  notesKindPath: 'Path',
  notesKindConvention: 'Convention',
  notesKindProject: 'Project',
  notesBadgeServerRetired: 'Moved to SSH',
  notesBadgePinned: 'Pinned',
  notesBadgeLegacy: 'Legacy',
  notesLegacyMeta: 'Legacy format',
  notesNoSummary: 'No summary yet',
  notesHistoricalTitle: 'Historical entries ({count})',
  notesMigrationBanner: '{count} legacy or retired server note(s) found. Migrate servers to SSH, convert, delete, or archive.',
  notesOpenMigration: 'Review legacy notes',
  notesDrawerAddTitle: 'Add environment fact',
  notesDrawerEditTitle: 'Edit {name}',
  notesDrawerDesc: 'Keep entries concise and secret-free; manage SSH connections under Capabilities & Connections → SSH.',
  notesCloseDrawer: 'Close',
  notesUnsavedBadge: 'Unsaved',
  notesUnsavedTitle: 'Discard unsaved changes?',
  notesUnsavedText: 'Your changes to this environment fact have not been saved.',
  notesKeepEditing: 'Keep editing',
  notesDiscardChanges: 'Discard',
  notesOptional: 'Optional',
  notesFieldKind: 'Category',
  notesFieldName: 'Name',
  notesFieldNamePlaceholder: 'prod-web',
  notesFieldScope: 'Scope',
  notesFieldProjectKey: 'Project key',
  notesFieldProjectKeyHint: 'Lowercase letters, digits, dots, underscores, or hyphens (e.g. my-app).',
  notesFieldConnectionId: 'Linked SSH connection',
  notesFieldConnectionIdHint: 'Optional: pick an existing SSH connection from Capabilities & Connections → SSH.',
  notesSshNoneOption: '(No linked SSH connection)',
  notesSshDanglingOption: '{id} (deleted or unavailable)',
  notesSshDanglingDrawerBanner: 'The previously linked SSH connection "{id}" was deleted or is unavailable. The link was kept rather than silently cleared — pick an available connection or choose "(No linked SSH connection)".',
  notesFieldStatus: 'Status',
  notesStatusActive: 'Active',
  notesStatusHistorical: 'Historical',
  notesPinnedLabel: 'Pin to always-included summary',
  notesPinnedDesc: 'Up to {max} pinned facts are included in full; other active facts appear as one-line summaries.',
  notesFieldSummary: 'One-line summary',
  notesFieldSummaryHint: 'At most {max} characters; shown in the index so assistants know when to read details.',
  notesSummaryOverLimit: 'Summary exceeds {max} characters; shorten it before saving.',
  notesFieldBody: 'Details',
  notesFieldBodyHint: 'Optional extra context (at most {max} characters, read on demand).',
  notesBodyOverLimit: 'Details exceed {max} characters; shorten or move long logs to project docs.',
  notesFieldTooLong: 'Field exceeds {max} characters; shorten it before saving.',
  notesFieldPurpose: 'Purpose',
  notesFieldCommand: 'Command',
  notesFieldUse: 'When to use',
  notesFieldCaveat: 'Caveat',
  notesFieldPath: 'Path',
  notesFieldRule: 'Convention rule',
  notesFieldPointer: 'Project doc pointer',
  notesDeleteConfirmTitle: 'Delete environment fact?',
  notesDeleteConfirmText: 'Remove "{name}" from environment notes? This updates the notes file immediately.',
  notesEntrySavedToast: 'Saved "{name}".',
  notesEntryDeletedToast: 'Deleted "{name}".',
  notesEntrySaveFailed: 'Could not save this entry. Check the fields and try again.',
  notesEntryDeleteFailed: 'Could not delete this entry. Please try again.',
  notesErrTooVerbose: 'The entry is too long. Shorten the summary, fields, or details, or move history to project docs.',
  notesErrSecretRejected: 'Secrets, private keys, or inline tokens cannot be saved in environment notes. Use an environment variable name instead, and manage SSH connections under Capabilities & Connections → SSH.',
  notesErrPinLimit: 'Pinned limit reached ({max}). Unpin another fact before pinning this one.',
  notesErrSshConnectionUnknown: 'The selected SSH connection ID does not exist. Choose a valid connection or clear it.',
  notesErrServerRetired: 'Server entries are retired in environment notes. Manage servers under Capabilities & Connections → SSH, or record rules as a convention or path.',
  notesErrNoiseRejected: 'Timestamps, commit hashes, test logs, or bare version/path noise cannot be saved. Keep only reusable environment facts.',
  notesErrActiveLimit: 'Active facts limit reached ({max}). Archive or delete older entries before adding a new one.',
  notesErrInvalidFields: 'Required fields are missing or formatted incorrectly for this category.',
  notesErrConflict: 'Another fact with this category, scope, and name already exists. Use a different name or edit the existing entry.',
  notesMigrationTitle: 'Organize legacy notes',
  notesMigrationDesc: 'Review each legacy entry and choose how to handle it before applying.',
  notesMigrationSafetyNotice: 'A backup of your original notes file is created automatically before applying, and nothing is removed silently.',
  notesMigrationEmptyTitle: 'No legacy notes to organize',
  notesMigrationEmptyDesc: 'All current entries already use the structured format.',
  notesMigrationActionLabel: 'Action',
  notesMigrationActionKeep: 'Keep as structured fact',
  notesMigrationActionConvertConvention: 'Convert to convention',
  notesMigrationActionConvertPath: 'Convert to path',
  notesMigrationActionMove: 'Move to project docs',
  notesMigrationActionArchive: 'Archive as historical',
  notesMigrationActionMigrateSsh: 'Migrate to SSH connection',
  notesMigrationActionDelete: 'Delete note',
  notesMigrationSshLabel: 'Display label',
  notesMigrationSshHost: 'Server host',
  notesMigrationSshPort: 'Port',
  notesMigrationSshUser: 'Username',
  notesMigrationSshPurpose: 'Purpose',
  notesMigrationSshExistingMatch: 'Matches existing SSH connection ({id}); confirm migration to remove duplicate server note or adjust fields.',
  notesMigrationSshSecretReminder: 'Only non-secret address fields are migrated here. Configure private keys or passphrases afterwards under Capabilities & Connections → SSH.',
  notesMigrationReasonSshCandidate: 'Server host and user details detected; recommended to migrate directly into SSH Connections.',
  notesMigrationReasonSshMatch: 'Matches existing SSH connection; confirm migration to remove the retired server note.',
  notesMigrationReasonServerHistorical: 'Historical retired server note without complete SSH address fields; archive or delete.',
  notesMigrationReasonServerNoSsh: 'Retired server category; complete host/port/user to migrate to SSH, or convert rules to convention.',
  notesMigrationReasonLegacyHistorical: 'Contains historical verification or one-time details; archive as historical convention.',
  notesMigrationReasonLegacyProject: 'Project-specific or lengthy text belongs in project docs with a short pointer.',
  notesMigrationReasonLegacyOverBytes: 'Formatted entry exceeds the 900-byte single-note limit; move to project docs or archive.',
  notesMigrationReasonLegacyKeep: 'Reusable cross-project fact suitable for keeping as structured format.',
  notesErrSshServiceUnavailable: 'SSH storage is unavailable; server notes could not be migrated.',
  notesErrSshInvalidDraft: 'Check the SSH label, host, port, username, and purpose fields and try again.',
  notesErrSshCreateFailed: 'Creating the SSH connection failed; changes were rolled back and your notes file was untouched.',
  notesMigrationFailedEntry: 'Failed entry: {name} ({id})',
  notesMigrationLocateFailed: 'Locate failed entry',
  notesMigrationFailedBadge: 'Needs adjustment',
  notesViewDetails: 'View details',
  notesMigrationApply: 'Apply migration',
  notesMigrationPreviewFailed: 'Could not inspect legacy notes right now. Please try again.',
  notesMigrationApplyFailed: 'Migration could not be applied. Your original notes file was not changed.',
  notesMigrationDone: 'Organized {count} note(s).',
  notesMigrationDoneWithBackup: 'Organized {count} note(s) (backup: {backup}).',
  notesApprovalAllow: 'Approve',
  notesApprovalFallbackTitle: 'Approve saving environment note',
  saved: 'Saved.',
  loadFailed: 'This section could not be read.',
  loadFailedNamespace: 'The page is not connected to the background. Reopen plugin settings and try again.',
  loadFailedCarrier: 'The background is unavailable; no settings were changed. Reopen plugin settings and try again.',
  loadFailedRefused: 'The background refused this read; no settings were changed. Reload and try again.',
  reload: 'Retry',
  loading: 'Loading…',
};

const zh = {
  save: '保存',
  saving: '保存中…',
  cancel: '取消',
  closeToast: '关闭',
  rawDetails: '原始技术诊断',
  unchanged: '没有变化。',
  unsavedChanges: '有未保存的更改',
  refused: '这次保存没有成功，请重试；如果仍然失败，请重新打开插件设置。',
  extremeTitle: '极限模式',
  extremeSummary: 'DeepSeek Flash 极限模式',
  extremeSummaryOn: 'DeepSeek Flash 极限模式（当前：开启）',
  extremeSummaryOff: 'DeepSeek Flash 极限模式（当前：关闭）',
  extremeDesc: '仅适用于匹配内置条件的模型。开启后允许模型充分展开思考与输出，保存后从下一步生效，无需重启。',
  enableLabel: '启用极限模式',
  teamTitle: '团队模式',
  teamSummary: '新会话默认开启团队模式',
  teamSummaryOn: '新会话默认开启团队模式（当前：开启）',
  teamSummaryOff: '新会话默认开启团队模式（当前：关闭）',
  teamDesc: '仅作为新建会话的默认选项；已有会话和恢复的会话保持原有选择，且可在单个会话中随时手动关闭。',
  teamEnableLabel: '新会话默认开启团队模式',
  teamCurrentOn: '当前默认：开启',
  teamCurrentOff: '当前默认：关闭',
  teamUnavailable: '官方团队功能暂不可用，当前无法修改默认值。',
  teamSaveFailed: '默认值未保存成功，请重试。',
  teamSavedToast: '团队模式默认设置已保存',
  modelUnreadable: '读不到当前会话',
  limitRuleLabel: '匹配条件',
  limitRuleBuiltin: '内置规则（模型名需含 {patterns}）',
  limitRuleNone: '无',
  sampleLabel: '当前取样模型',
  sampleModelHint: '取样来自最近活跃会话，不代表所有会话均使用同一模型。',
  matched: '当前取样模型已匹配，提示词生效中',
  notMatched: '当前取样模型不匹配，未添加提示',
  notDeterminable: '暂时无法判断；是否生效取决于各会话实际模型',
  matchedButOff: '模型已匹配，但开关已关闭（或提示为空），未添加提示',
  limitUnavailable: '当前应用不支持系统提示，极限模式暂不可用。',
  stale: '编辑期间该设置已在别处更新，本次未保存以避免覆盖；请先重新载入后再试。',
  limitStaleFooter: '有未保存的更改，请先重新载入',
  limitCleanFooter: '无未保存更改',
  limitRefusedFooter: '保存未生效',
  limitSavedToast: '极限模式设置已保存',
  limitReloadedToast: '已重新载入最新配置',
  reloadLatest: '重新载入',
  notesTitle: '环境笔记',
  notesSummary: '结构化环境笔记与项目约定',
  notesSummaryUsed: '环境笔记（已用 {bytes} / {max} 字节）',
  notesDesc: '管理结构化环境事实与项目约定（密钥与连接请在「能力与连接 → SSH」中配置）。保存后从下一步起生效，无需重启，按当前项目按需提供摘要并读取详情。',
  notesBadge: '按作用域加载',
  notesTooLarge: '内容超出 {max} 字节上限，请精简后再保存。',
  notesUnavailable: '暂时无法读取环境笔记，请重新载入重试。',
  notesSavedToast: '环境笔记已保存',
  notesAddEntry: '新增事实',
  notesEditEntry: '编辑',
  notesEntryMigrateAction: '迁移处理',
  notesDeleteAction: '删除',
  notesStructuredCount: '当前 {active} 条 · 历史 {historical} 条',
  notesEmptyTitle: '还没有结构化环境事实',
  notesEmptyDesc: '可按作用域与类别添加环境事实，或直接在下方编辑原始笔记。',
  notesActiveEmpty: '当前没有生效中的条目；可展开下方历史条目或新增事实。',
  notesRawSectionTitle: '查看 / 编辑 Markdown 源文件（高级）',
  notesRawDisclosureMeta: '{bytes} / {max} 字节',
  notesRawSectionHint: '此处与上方列表读写同一份源文件，不会重复加载；系统按当前项目加载有效条目索引，已归档历史条目不会进入会话上下文。字节统计覆盖源文件全部内容。',
  notesSearchPlaceholder: '搜索事实名称、摘要、命令或路径...',
  notesFilterAll: '全部（{count}）',
  notesKindFilterOption: '{label}（{count}）',
  notesFilterEmptyTitle: '没有匹配的环境事实',
  notesFilterEmptyDesc: '可尝试更换关键词或类别筛选，或清空条件查看全部生效条目。',
  notesClearFilter: '清空筛选',
  notesExpandAll: '全部展开',
  notesCollapseAll: '全部收起',
  notesBadgeSshDangling: '关联连接已删除',
  notesSshMetaDangling: 'SSH: {id}（已失效）',
  notesDanglingSshBanner: '有 {count} 条启用笔记关联的 SSH 连接已删除或不可用（例如 {example}），笔记内容已保留，可点右侧「编辑」改选可用连接或清除关联。',
  notesPreambleBanner: '检测到顶部保留了自由前言文本（{bytes} 字节），会与结构化条目一起原样附带进会话。建议将其整理为结构化条目后，在下方「原始 Markdown 编辑兜底」中清空前言。',
  notesHistoricalNotLoaded: '不进入会话上下文',
  notesScopeGlobal: '全局',
  notesScopeProject: '特定项目',
  notesScopeProjectLabel: '项目：{key}',
  notesKindServer: '服务器',
  notesKindCli: '命令行',
  notesKindPath: '路径',
  notesKindConvention: '约定',
  notesKindProject: '项目',
  notesBadgeServerRetired: '已迁移至 SSH',
  notesBadgePinned: '置顶',
  notesBadgeLegacy: '旧格式',
  notesLegacyMeta: '旧格式条目',
  notesNoSummary: '暂无摘要',
  notesHistoricalTitle: '历史条目（{count}）',
  notesMigrationBanner: '发现 {count} 条旧格式或已停用服务器笔记，可迁移至「能力与连接 → SSH」、转为约定/路径、删除或归档。',
  notesOpenMigration: '梳理旧笔记',
  notesDrawerAddTitle: '新增环境事实',
  notesDrawerEditTitle: '编辑 {name}',
  notesDrawerDesc: '保持条目简短且不含明文密钥；SSH 连接请在「能力与连接 → SSH」管理。',
  notesCloseDrawer: '关闭',
  notesUnsavedBadge: '未保存',
  notesUnsavedTitle: '放弃未保存的更改？',
  notesUnsavedText: '当前环境事实的修改尚未保存，确定放弃吗？',
  notesKeepEditing: '继续编辑',
  notesDiscardChanges: '放弃修改',
  notesOptional: '可选',
  notesFieldKind: '类别',
  notesFieldName: '名称',
  notesFieldNamePlaceholder: '例如：prod-web',
  notesFieldScope: '作用域',
  notesFieldProjectKey: '项目标识',
  notesFieldProjectKeyHint: '仅限小写字母、数字、点、下划线或连字符（如 my-app）。',
  notesFieldConnectionId: '关联 SSH 连接',
  notesFieldConnectionIdHint: '可选：从「能力与连接 → SSH」已配置连接中选择，避免手写出错。',
  notesSshNoneOption: '（无关联 SSH 连接）',
  notesSshDanglingOption: '{id}（已删除或不可用）',
  notesSshDanglingDrawerBanner: '原关联的 SSH 连接「{id}」已删除或不可用。系统已保留原有绑定关系且不会静默清空，请改选可用连接或改为「（无关联 SSH 连接）」。',
  notesFieldStatus: '状态',
  notesStatusActive: '生效中',
  notesStatusHistorical: '已归档',
  notesPinnedLabel: '置顶为常用事实',
  notesPinnedDesc: '最多可置顶 {max} 条常用事实全文携带；其余生效条目仅展示单行摘要。',
  notesFieldSummary: '单行摘要',
  notesFieldSummaryHint: '不超过 {max} 字，用于索引展示与按需检索判断。',
  notesSummaryOverLimit: '单行摘要超出 {max} 字上限，请精简后再保存。',
  notesFieldBody: '补充详情',
  notesFieldBodyHint: '可选补充说明（不超过 {max} 字，仅在需要时按需读取）。',
  notesBodyOverLimit: '补充详情超出 {max} 字上限，请精简或移至项目文档。',
  notesFieldTooLong: '字段内容超出 {max} 字上限，请精简后再保存。',
  notesFieldPurpose: '用途',
  notesFieldCommand: '命令',
  notesFieldUse: '用途说明',
  notesFieldCaveat: '注意事项',
  notesFieldPath: '路径',
  notesFieldRule: '约定规则',
  notesFieldPointer: '项目文档指引',
  notesDeleteConfirmTitle: '删除环境事实？',
  notesDeleteConfirmText: '确定从环境笔记中删除「{name}」吗？保存后会立即更新笔记文件。',
  notesEntrySavedToast: '已保存「{name}」。',
  notesEntryDeletedToast: '已删除「{name}」。',
  notesEntrySaveFailed: '这条环境事实未保存成功，请检查字段后重试。',
  notesEntryDeleteFailed: '未能删除该条目，请稍后重试。',
  notesErrTooVerbose: '内容过长未保存，请精简摘要、字段或详情，或将过程记录移至项目文档。',
  notesErrSecretRejected: '环境笔记禁止保存明文私钥、口令或令牌，请改填环境变量名；SSH 连接请到「能力与连接 → SSH」管理。',
  notesErrPinLimit: '置顶条目已达上限（{max} 条），请先取消一条置顶再试。',
  notesErrSshConnectionUnknown: '所选 SSH 连接标识不存在，请重新选择或清空连接标识。',
  notesErrServerRetired: '环境笔记不再新建或编辑服务器条目；请到「能力与连接 → SSH」管理服务器，或改用约定/路径记录规则。',
  notesErrNoiseRejected: '时间戳、提交哈希、测试日志或无说明的版本/路径流水账不能保存为环境事实，请提炼可复用结论。',
  notesErrActiveLimit: '生效中的环境事实已达上限（{max} 条），请先归档或删除旧条目后再新增。',
  notesErrInvalidFields: '当前类别的必填字段缺失或格式不正确，请核对后重试。',
  notesErrConflict: '同作用域与类别下已存在同名事实，请更换名称或直接编辑原有条目。',
  notesMigrationTitle: '旧版笔记迁移梳理',
  notesMigrationDesc: '逐项确认旧版笔记的处理方式，确认后再写入文件。',
  notesMigrationSafetyNotice: '执行迁移前会自动备份原笔记文件，不会静默删改您的内容。',
  notesMigrationEmptyTitle: '没有需要迁移的旧版条目',
  notesMigrationEmptyDesc: '当前条目均已为结构化格式。',
  notesMigrationActionLabel: '处理方式',
  notesMigrationActionKeep: '保留并转为结构化事实',
  notesMigrationActionConvertConvention: '转为约定',
  notesMigrationActionConvertPath: '转为路径',
  notesMigrationActionMove: '标记为移至项目文档',
  notesMigrationActionArchive: '归档为历史条目',
  notesMigrationActionMigrateSsh: '迁移至 SSH 连接',
  notesMigrationActionDelete: '删除此条目',
  notesMigrationSshLabel: '连接名称',
  notesMigrationSshHost: '主机地址',
  notesMigrationSshPort: '端口',
  notesMigrationSshUser: '用户名',
  notesMigrationSshPurpose: '用途说明',
  notesMigrationSshExistingMatch: '已匹配现有 SSH 连接（{id}）；确认迁移可移除重复的服务器笔记，或调整上方字段。',
  notesMigrationSshSecretReminder: '此处仅迁移非密地址字段，私钥与口令不会写入文本；请在迁移后前往「能力与连接 → SSH」补全凭据。',
  notesMigrationReasonSshCandidate: '已提取到主机与用户名，建议直接迁移为 SSH 连接。',
  notesMigrationReasonSshMatch: '检测到已有对应 SSH 连接，建议确认迁移并清理已停用的服务器笔记。',
  notesMigrationReasonServerHistorical: '属于历史记录的已停用服务器条目且缺少完整 SSH 地址字段，建议归档或删除。',
  notesMigrationReasonServerNoSsh: '已停用服务器类别；可补全主机与用户名迁移至 SSH，或将可复用规则转为约定。',
  notesMigrationReasonLegacyHistorical: '包含历史验证或一次性记录信息，建议归档为历史约定。',
  notesMigrationReasonLegacyProject: '包含项目专属或较长内容，建议标记为移至项目文档。',
  notesMigrationReasonLegacyOverBytes: '转换后超过单条 900 字节上限，建议移至项目文档或归档。',
  notesMigrationReasonLegacyKeep: '属于可跨项目复用的环境事实，可保留为结构化条目。',
  notesErrSshServiceUnavailable: 'SSH 存储当前暂不可用，无法执行向 SSH 的迁移。',
  notesErrSshInvalidDraft: 'SSH 迁移字段不合法，请检查名称、主机、端口、用户名与用途说明后重试。',
  notesErrSshCreateFailed: '创建 SSH 连接失败，已回滚本次已创建的连接且原笔记文件保持不变。',
  notesMigrationFailedEntry: '失败条目：{name}（{id}）',
  notesMigrationLocateFailed: '定位到失败条目',
  notesMigrationFailedBadge: '待调整',
  notesViewDetails: '查看详情',
  notesMigrationApply: '应用迁移',
  notesMigrationPreviewFailed: '暂时无法读取旧笔记迁移建议，请重试。',
  notesMigrationApplyFailed: '迁移未应用成功，原笔记文件保持不变。',
  notesMigrationDone: '已完成 {count} 条笔记迁移。',
  notesMigrationDoneWithBackup: '已完成 {count} 条笔记迁移（已备份为 {backup}）。',
  notesApprovalAllow: '同意',
  notesApprovalFallbackTitle: '确认保存环境笔记',
  saved: '已保存。',
  loadFailed: '此分区无法读取。',
  loadFailedNamespace: '页面没有连接到后台，未读取任何设置；请重新打开插件设置后再试。',
  loadFailedCarrier: '后台暂时不可用，未修改任何设置；请重新打开插件设置后再试。',
  loadFailedRefused: '后台拒绝了这次读取，未修改任何设置；请重新载入后再试。',
  reload: '重试',
  loading: '加载中…',
};

function loadState() {
  const [phase, setPhase] = React.useState('loading');
  const [issue, setIssue] = React.useState(null);
  const alive = React.useRef(true);
  React.useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  return { phase, setPhase, issue, setIssue, alive };
}

function Shell({ view, summary, children }) {
  if (view === 'summary') return h('p', { className: 'omni-ui-hint', 'data-testid': 'teams-summary' }, summary);
  return h('section', { className: ROOT, 'data-testid': 'teams-card' }, children);
}

function LoadFailed({ t, issue, onRetry }) {
  const sentence = typeof issue === 'string' && issue.startsWith('SUITE_NAMESPACE_MISSING') ? t('loadFailedNamespace')
    : typeof issue === 'string' && issue.startsWith('SUITE_CARRIER_FAILED') ? t('loadFailedCarrier')
    : typeof issue === 'string' && issue.startsWith('SUITE_HOST_REFUSED') ? t('loadFailedRefused')
    : t('loadFailed');
  return h(React.Fragment, null,
    h(Banner, { tone: 'err', role: 'alert', 'data-testid': 'teams-load-failed' },
      h('p', null, sentence),
      issue ? h(DiagnosticDisclosure, { testId: 'teams-load-failed-raw', title: t('rawDetails'), text: String(issue) }) : null),
    h(ActionGroup, { align: 'start' },
      h(Button, { variant: 'default', 'data-testid': 'teams-load-retry', onClick: onRetry }, t('reload'))));
}

function Loading({ t }) {
  return h('p', { className: 'omni-ui-hint', 'data-testid': 'teams-loading' }, t('loading'));
}

function ExtremeCard({ t, wire, limitForm, view }) {
  const call = React.useMemo(() => makeCall(wire), [wire]);
  const st = loadState();
  const [status, setStatus] = React.useState(null);
  const [persistedEnabled, setPersistedEnabled] = React.useState(false);
  const [enabled, setEnabled] = React.useState(false);
  const [baseRev, setBaseRev] = React.useState(null);
  const [save, setSave] = React.useState(null);
  const [reloading, setReloading] = React.useState(false);
  const snapshot = React.useCallback(() => (limitForm && typeof limitForm.getSnapshot === 'function' ? limitForm.getSnapshot() : null), [limitForm]);

  const applyLoaded = React.useCallback((value, s) => {
    setStatus(value);
    setBaseRev(s && typeof s.revision === 'number' ? s.revision : null);
    const stored = s && s.value && s.value.limitMode ? s.value.limitMode : null;
    const persisted = stored ? stored.enabled === true : !!(value && value.enabled === true);
    setPersistedEnabled(persisted);
    setEnabled(persisted);
    setSave(null);
  }, []);

  const load = React.useCallback(async () => {
    st.setPhase('loading');
    st.setIssue(null);
    try {
      const value = await call('limitModeStatus');
      if (!st.alive.current) return;
      applyLoaded(value, snapshot());
      st.setPhase('ready');
    } catch (failure) {
      if (!st.alive.current) return;
      st.setIssue(REASON(failure));
      st.setPhase('failed');
    }
  }, [applyLoaded, call, snapshot]);

  React.useEffect(() => { void load(); }, [load]);

  const reloadLatest = async () => {
    if (reloading) return;
    setReloading(true);
    try {
      const value = await call('limitModeStatus');
      if (!st.alive.current) return;
      applyLoaded(value, snapshot());
      showToast({ kind: NS + '-limit', text: t('limitReloadedToast'), tone: 'ok', closeLabel: t('closeToast') });
    } catch (failure) {
      if (st.alive.current) setSave({ state: 'refused', code: REASON(failure) });
    } finally {
      if (st.alive.current) setReloading(false);
    }
  };

  const saveToggle = async () => {
    if (!limitForm || typeof limitForm.getSnapshot !== 'function') {
      setSave({ state: 'refused', code: 'LIMIT_MODE_CONFIG_UNAVAILABLE' });
      return;
    }
    const s = limitForm.getSnapshot();
    if (!s || s.status !== 'ready' || s.writable !== true) {
      setSave({ state: 'refused', code: 'LIMIT_MODE_CONFIG_UNAVAILABLE' });
      return;
    }
    if (typeof baseRev !== 'number' || baseRev !== s.revision) {
      setSave({
        state: 'stale',
        code: 'LIMIT_MODE_REVISION_CONFLICT',
        detail: `expectedRevision=${String(baseRev)}, currentRevision=${String(s.revision)}`,
      });
      return;
    }
    const stored = s.value && s.value.limitMode ? s.value.limitMode : {};
    const next = { enabled, models: [...EXTREME_MODELS], text: EXTREME_TEXT };
    const unchanged = (stored.enabled === true) === next.enabled
      && JSON.stringify(Array.isArray(stored.models) ? stored.models : []) === JSON.stringify(next.models)
      && (typeof stored.text === 'string' ? stored.text : '') === next.text;
    if (unchanged) {
      setSave({ state: 'unchanged' });
      return;
    }
    setSave({ state: 'saving' });
    try {
      const accepted = await limitForm.mutate([{ op: 'set', path: ['limitMode'], value: next }], baseRev);
      if (!st.alive.current) return;
      const s2 = snapshot();
      if (!accepted) {
        if (s2 !== null && s2 !== undefined && s2.revision !== undefined && s2.revision !== baseRev) {
          setSave({
            state: 'stale',
            code: 'LIMIT_MODE_REVISION_CONFLICT',
            detail: `expectedRevision=${String(baseRev)}, currentRevision=${String(s2.revision)}`,
          });
        } else {
          setSave({ state: 'refused', code: 'SETTINGS_NOT_CONFIRMED' });
        }
        return;
      }
      setBaseRev(s2 && typeof s2.revision === 'number' ? s2.revision : baseRev);
      setPersistedEnabled(next.enabled);
      setStatus((current) => (current ? { ...current, enabled: next.enabled, models: next.models, textLength: next.text.trim().length } : current));
      setSave({ state: 'saved' });
      showToast({ kind: NS + '-limit', text: t('limitSavedToast'), tone: 'ok', closeLabel: t('closeToast') });
    } catch (failure) {
      if (st.alive.current) setSave({ state: 'refused', code: REASON(failure) });
    }
  };

  const available = st.phase === 'ready' && status && status.available === true;
  const summaryText = available
    ? (persistedEnabled ? t('extremeSummaryOn') : t('extremeSummaryOff'))
    : t('extremeSummary');

  if (st.phase === 'loading') return h(Shell, { view, summary: summaryText }, h(Loading, { t }));
  if (st.phase === 'failed') return h(Shell, { view, summary: summaryText }, h(LoadFailed, { t, issue: st.issue, onRetry: () => void load() }));

  const sel = status && status.selection;
  // "unreadable" is not "does not match": when no agent can answer, the page says it cannot tell.
  const modelText = sel ? sel.provider + '/' + sel.model : t('modelUnreadable');
  const rulePatterns = status && Array.isArray(status.models) ? status.models : [];
  const ruleText = rulePatterns.length > 0 ? fill(t('limitRuleBuiltin'), { patterns: rulePatterns.join(' + ') }) : t('limitRuleNone');
  const hasPromptText = typeof status?.textLength === 'number'
    ? status.textLength > 0
    : (typeof status?.text === 'string' ? status.text.trim().length > 0 : EXTREME_TEXT.trim().length > 0);
  const injectActive = persistedEnabled && !!(status && status.matched) && hasPromptText;
  const statusTone = injectActive ? 'ok' : (!sel ? 'warn' : 'neutral');
  const statusText = injectActive
    ? t('matched')
    : (!sel ? t('notDeterminable') : (status && status.matched ? t('matchedButOff') : t('notMatched')));

  const saving = save !== null && save.state === 'saving';
  const isStale = save !== null && save.state === 'stale';
  const dirty = enabled !== persistedEnabled;

  const conflictOrErrorBanner = isStale
    ? h(Banner, { tone: 'warn', role: 'alert', 'data-testid': 'limit-mode-stale' },
        h('p', null, t('stale')),
        h(ActionGroup, { align: 'start' },
          h(Button, {
            variant: 'default',
            size: 'sm',
            busy: reloading,
            'data-testid': 'limit-mode-reload',
            onClick: () => void reloadLatest(),
          }, t('reloadLatest'))),
        h(DiagnosticDisclosure, {
          testId: 'limit-mode-stale-raw',
          title: t('rawDetails'),
          text: save.detail || save.code || 'LIMIT_MODE_REVISION_CONFLICT',
        }))
    : save !== null && save.state === 'refused'
      ? h(Banner, { tone: 'err', role: 'alert', 'data-testid': 'limit-mode-save-failed' },
          h('p', null, t('refused')),
          save.code ? h(DiagnosticDisclosure, {
            testId: 'limit-mode-save-raw',
            title: t('rawDetails'),
            text: String(save.code),
          }) : null)
      : null;

  const footerStatusNode = h('div', { className: 'omni-ui-hint', 'data-testid': 'limit-mode-footer-status' },
    isStale
      ? t('limitStaleFooter')
      : save !== null && save.state === 'saved'
        ? h(StatusLine, { tone: 'ok', 'data-testid': 'limit-mode-receipt' }, t('saved'))
        : save !== null && save.state === 'unchanged'
          ? t('unchanged')
          : saving
            ? t('saving')
            : save !== null && save.state === 'refused'
              ? t('limitRefusedFooter')
              : dirty
                ? t('unsavedChanges')
                : t('limitCleanFooter'));

  return h(Shell, { view, summary: summaryText },
    available
      ? h(React.Fragment, null,
          h(Switch, {
            align: 'between',
            label: t('enableLabel'),
            description: t('extremeDesc'),
            'data-testid': 'limit-mode-switch',
            checked: enabled,
            disabled: saving || reloading,
            onChange: (event) => {
              setEnabled(event.target.checked);
              setSave((current) => (current && current.state === 'stale' ? current : null));
            },
          }),
          h(StatusLine, { tone: statusTone, 'data-testid': 'limit-mode-status' }, statusText),
          h(KeyValueList, {
            'data-testid': 'limit-mode-kv',
            items: [
              { label: t('limitRuleLabel'), value: ruleText, 'data-value-testid': 'limit-mode-rule-value' },
              {
                label: t('sampleLabel'),
                value: modelText,
                mono: Boolean(sel),
                hint: t('sampleModelHint'),
                'data-value-testid': 'limit-mode-sample-value',
              },
            ],
          }),
          conflictOrErrorBanner,
          h('div', { className: 'omni-ui-actionGroup omni-ui-actionGroup--align-between' },
            footerStatusNode,
            h(ActionGroup, { align: 'end' },
              h(Button, {
                variant: 'ghost',
                'data-testid': 'limit-mode-cancel',
                disabled: !dirty || saving || reloading,
                onClick: () => {
                  setEnabled(persistedEnabled);
                  setSave((current) => (current && current.state === 'stale' ? current : null));
                },
              }, t('cancel')),
              h(Button, {
                variant: 'primary',
                'data-testid': 'limit-mode-save',
                busy: saving,
                disabled: !dirty || isStale || reloading,
                onClick: () => void saveToggle(),
              }, t('save')))))
      : h(StatusLine, { tone: 'warn', 'data-testid': 'limit-mode-unavailable' }, t('limitUnavailable')));
}

function TeamModeCard({ t, wire, view }) {
  const call = React.useMemo(() => makeCall(wire), [wire]);
  const writeCall = React.useMemo(() => makeWriteCall(wire), [wire]);
  const st = loadState();
  const [status, setStatus] = React.useState(null);
  const [enabled, setEnabled] = React.useState(false);
  const [save, setSave] = React.useState(null);

  const load = React.useCallback(async () => {
    st.setPhase('loading');
    st.setIssue(null);
    try {
      const value = await call('teamModeStatus');
      if (!st.alive.current) return;
      setStatus(value);
      setEnabled(!!(value && value.defaultEnabled === true));
      setSave(null);
      st.setPhase('ready');
    } catch (failure) {
      if (!st.alive.current) return;
      st.setIssue(REASON(failure));
      st.setPhase('failed');
    }
  }, [call]);

  React.useEffect(() => { void load(); }, [load]);

  const saveDefault = async () => {
    if (!status || status.available !== true) {
      setSave({ state: 'refused', code: 'TEAM_MODE_UNAVAILABLE' });
      return;
    }
    if (enabled === (status.defaultEnabled === true)) {
      setSave({ state: 'unchanged' });
      return;
    }
    setSave({ state: 'saving' });
    try {
      const written = await writeCall('saveTeamModeDefault', enabled);
      if (!st.alive.current) return;
      if (!written || written.available !== true) {
        setSave({ state: 'refused', code: written && written.code ? written.code : 'TEAM_MODE_WRITE_FAILED' });
        return;
      }
      setStatus(written);
      setEnabled(!!(written.defaultEnabled === true));
      if (written.code) {
        setSave({ state: 'refused', code: written.code });
        return;
      }
      setSave({ state: 'saved' });
      showToast({ kind: NS + '-team', text: t('teamSavedToast'), tone: 'ok', closeLabel: t('closeToast') });
    } catch (failure) {
      if (st.alive.current) setSave({ state: 'refused', code: REASON(failure) });
    }
  };

  const available = st.phase === 'ready' && status && status.available === true;
  const persisted = !!(status && status.defaultEnabled === true);
  const summaryText = available
    ? (persisted ? t('teamSummaryOn') : t('teamSummaryOff'))
    : t('teamSummary');

  if (st.phase === 'loading') return h(Shell, { view, summary: summaryText }, h(Loading, { t }));
  if (st.phase === 'failed') return h(Shell, { view, summary: summaryText }, h(LoadFailed, { t, issue: st.issue, onRetry: () => void load() }));

  const saving = save !== null && save.state === 'saving';
  const dirty = enabled !== persisted;
  const feedback = save === null ? null
    : save.state === 'saved' ? h(StatusLine, { tone: 'ok', 'data-testid': 'team-default-receipt' }, t('saved'))
    : save.state === 'unchanged' ? h('p', { className: 'omni-ui-hint' }, t('unchanged'))
    : save.state === 'refused' ? h(Banner, { tone: 'err', role: 'alert', 'data-testid': 'team-default-save-failed' },
        h('p', null, t('teamSaveFailed')),
        save.code ? h(DiagnosticDisclosure, { testId: 'team-default-save-raw', title: t('rawDetails'), text: String(save.code) }) : null)
    : null;

  return h(Shell, { view, summary: summaryText },
    available
      ? h(React.Fragment, null,
          h(Switch, {
            align: 'between',
            label: t('teamEnableLabel'),
            description: t('teamDesc'),
            'data-testid': 'team-default-switch',
            checked: enabled,
            disabled: saving,
            onChange: (event) => { setEnabled(event.target.checked); setSave(null); },
          }),
          h(StatusLine, { tone: persisted ? 'ok' : 'neutral', 'data-testid': 'team-default-status' }, persisted ? t('teamCurrentOn') : t('teamCurrentOff')),
          feedback,
          h(ActionGroup, { align: 'end' },
            h(Button, {
              variant: 'ghost',
              'data-testid': 'team-default-cancel',
              disabled: !dirty || saving,
              onClick: () => { setEnabled(persisted); setSave(null); },
            }, t('cancel')),
            h(Button, {
              variant: 'primary',
              'data-testid': 'team-default-save',
              busy: saving,
              disabled: !dirty,
              onClick: () => void saveDefault(),
            }, t('save'))))
      : h(StatusLine, { tone: 'warn', 'data-testid': 'team-default-unavailable' }, t('teamUnavailable')));
}

function NotesCard({ t, wire, view }) {
  const call = React.useMemo(() => makeCall(wire), [wire]);
  const writeCall = React.useMemo(() => makeWriteCall(wire), [wire]);
  const st = loadState();
  const [notes, setNotes] = React.useState(null);
  const [text, setText] = React.useState('');
  const [save, setSave] = React.useState(null);
  const [entryDrawer, setEntryDrawer] = React.useState({ open: false, entry: null, opener: null });
  const [migrationDrawer, setMigrationDrawer] = React.useState({ open: false, opener: null });
  const [structuredBusy, setStructuredBusy] = React.useState(false);
  const [structuredIssue, setStructuredIssue] = React.useState(null);
  const confirmRef = React.useRef(null);
  const structuredErrorRef = React.useRef(null);

  React.useEffect(() => () => {
    if (confirmRef.current !== null) {
      confirmRef.current.close();
      confirmRef.current = null;
    }
  }, []);

  const load = React.useCallback(async () => {
    st.setPhase('loading');
    st.setIssue(null);
    setStructuredIssue(null);
    try {
      const value = await call('environmentNotes');
      if (!st.alive.current) return;
      const initial = value && typeof value.text === 'string' ? value.text : '';
      setNotes(value);
      setText(initial);
      setSave(null);
      st.setPhase('ready');
    } catch (failure) {
      if (!st.alive.current) return;
      st.setIssue(REASON(failure));
      st.setPhase('failed');
    }
  }, [call]);

  React.useEffect(() => { void load(); }, [load]);

  const applyNotesSnapshot = React.useCallback((payload, fallbackText) => {
    const nextText = payload && typeof payload.text === 'string' ? payload.text : (fallbackText ?? '');
    const nextBytes = payload && typeof payload.bytes === 'number' ? payload.bytes : utf8Bytes(nextText);
    const hasStructuredEntries = Array.isArray(payload?.entries);
    setNotes((current) => {
      const next = {
        ...(current || {}),
        available: true,
        code: null,
        text: nextText,
        bytes: nextBytes,
        ...(hasStructuredEntries ? { entries: payload.entries } : {}),
        ...(typeof payload?.preamble === 'string' ? { preamble: payload.preamble } : {}),
        ...(typeof payload?.legacyCount === 'number' ? { legacyCount: payload.legacyCount } : {}),
        ...(typeof payload?.retiredServerCount === 'number' ? { retiredServerCount: payload.retiredServerCount } : {}),
        ...(typeof payload?.migrationNeededCount === 'number' ? { migrationNeededCount: payload.migrationNeededCount } : {}),
      };
      if (Array.isArray(payload?.sshConnections)) {
        next.sshConnections = payload.sshConnections;
      } else if (hasStructuredEntries) {
        delete next.sshConnections;
      }
      return next;
    });
    return { nextText, nextBytes };
  }, []);

  const syncStructuredAfterMutation = React.useCallback(async (payload) => {
    const needsSshRefresh =
      Array.isArray(payload?.migratedSshIds)
      && payload.migratedSshIds.length > 0
      && !Array.isArray(payload?.sshConnections);
    if (payload && (Array.isArray(payload.entries) || typeof payload.text === 'string')) {
      const { nextText } = applyNotesSnapshot(payload, notes?.text ?? '');
      if (typeof payload.text === 'string') setText(nextText);
      setSave(null);
      setStructuredIssue(null);
      if (!needsSshRefresh) return;
    }
    try {
      const fresh = await call('environmentNotes');
      if (!st.alive.current) return;
      if (fresh && fresh.available !== false) {
        const { nextText } = applyNotesSnapshot(fresh, fresh.text ?? '');
        setText(nextText);
        setSave(null);
      }
    } catch {
      // Keep the latest known snapshot when background reload fails after a confirmed mutation.
    }
  }, [applyNotesSnapshot, call, notes?.text]);

  const bytes = utf8Bytes(text);
  const overLimit = bytes > NOTES_MAX_BYTES;

  const saveNotes = async () => {
    if (overLimit || structuredBusy) return;
    setSave({ state: 'saving' });
    setStructuredIssue(null);
    try {
      const written = await writeCall('saveEnvironmentNotes', text);
      if (!st.alive.current) return;
      if (written && (written.code || written.available === false)) {
        setSave({ state: 'refused', code: written.code || 'ENVIRONMENT_NOTES_WRITE_FAILED' });
        return;
      }
      const { nextText } = applyNotesSnapshot(written, text);
      setText(nextText);
      setSave({ state: 'saved' });
      showToast({ kind: NS + '-notes', text: t('notesSavedToast'), tone: 'ok', closeLabel: t('closeToast') });
      if (written?.entries === undefined && Array.isArray(notes?.entries)) {
        try {
          const fresh = await call('environmentNotes');
          if (st.alive.current && fresh && fresh.available !== false && fresh.text === nextText) {
            applyNotesSnapshot(fresh, nextText);
          }
        } catch {
          // Ignore optional metadata refresh error when raw save already succeeded.
        }
      }
    } catch (failure) {
      if (st.alive.current) setSave({ state: 'refused', code: REASON(failure) });
    }
  };

  const handleInlineDelete = (entry, triggerEl) => {
    if (!entry || structuredBusy) return;
    const targetName = entry.name || entry.id;
    if (confirmRef.current !== null) confirmRef.current.close();
    confirmRef.current = showConfirm({
      title: t('notesDeleteConfirmTitle'),
      text: fill(t('notesDeleteConfirmText'), { name: targetName }),
      cancelLabel: t('cancel'),
      confirmLabel: t('notesDeleteAction'),
      tone: 'danger',
      returnFocusTo: triggerEl,
      onCancel: () => { confirmRef.current = null; },
      onConfirm: async () => {
        confirmRef.current = null;
        setStructuredBusy(true);
        setStructuredIssue(null);
        try {
          const res = await callStructuredNotes(wire, 'deleteEnvironmentNoteEntry', entry.id);
          if (!st.alive.current) return;
          await syncStructuredAfterMutation(res);
          if (!st.alive.current) return;
          showToast({ kind: NS + '-notes', text: fill(t('notesEntryDeletedToast'), { name: targetName }), tone: 'neutral', closeLabel: t('closeToast') });
        } catch (failure) {
          if (st.alive.current) {
            const sentence = t('notesEntryDeleteFailed');
            setStructuredIssue({
              sentence,
              raw: failure && typeof failure.raw === 'string' ? failure.raw : REASON(failure),
            });
            showToast({
              kind: NS + '-notes-error',
              text: sentence,
              tone: 'danger',
              closeLabel: t('closeToast'),
              action: {
                label: t('notesViewDetails'),
                run: () => {
                  const reduced =
                    typeof window !== 'undefined' &&
                    typeof window.matchMedia === 'function' &&
                    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                  structuredErrorRef.current?.scrollIntoView?.({
                    behavior: reduced ? 'auto' : 'smooth',
                    block: 'center',
                  });
                },
              },
            });
          }
        } finally {
          if (st.alive.current) setStructuredBusy(false);
        }
      },
    });
  };

  const available = st.phase === 'ready' && notes !== null && notes.available !== false;
  const summaryBytes = typeof notes?.text === 'string'
    ? utf8Bytes(notes.text)
    : (typeof notes?.bytes === 'number' ? notes.bytes : 0);
  const summaryText = available
    ? fill(t('notesSummaryUsed'), { bytes: summaryBytes, max: NOTES_MAX_BYTES })
    : t('notesSummary');

  if (st.phase === 'loading') return h(Shell, { view, summary: summaryText }, h(Loading, { t }));
  if (st.phase === 'failed') return h(Shell, { view, summary: summaryText }, h(LoadFailed, { t, issue: st.issue, onRetry: () => void load() }));

  const persistedText = notes && typeof notes.text === 'string' ? notes.text : '';
  const dirty = text !== persistedText;
  const saving = save !== null && save.state === 'saving';
  const entries = Array.isArray(notes?.entries) ? notes.entries : [];
  const legacyCount = typeof notes?.legacyCount === 'number'
    ? notes.legacyCount
    : entries.filter((item) => item && item.format === 'legacy').length;
  const retiredServerCount = typeof notes?.retiredServerCount === 'number'
    ? notes.retiredServerCount
    : entries.filter((item) => item && item.kind === 'server').length;
  const migrationNeededCount = typeof notes?.migrationNeededCount === 'number'
    ? notes.migrationNeededCount
    : undefined;

  const feedback = save === null ? null
    : save.state === 'saved' ? h(StatusLine, { tone: 'ok', 'data-testid': 'notes-receipt' }, t('saved'))
    : save.state === 'refused' ? h(Banner, { tone: 'err', role: 'alert', 'data-testid': 'notes-save-failed' },
        h('p', null, save.code === 'ENVIRONMENT_NOTES_TOO_LARGE' ? fill(t('notesTooLarge'), { max: NOTES_MAX_BYTES }) : t('refused')),
        save.code ? h(DiagnosticDisclosure, { testId: 'notes-save-raw', title: t('rawDetails'), text: String(save.code) }) : null)
    : null;

  return h(Shell, { view, summary: summaryText },
    available
      ? h(React.Fragment, null,
          h('p', { className: 'omni-ui-hint' }, t('notesDesc')),
          structuredIssue !== null
            ? h('div', { ref: structuredErrorRef, className: 'omni-ui-stack' },
                h(Banner, { tone: 'err', role: 'alert', 'data-testid': 'notes-structured-action-error' },
                  h('p', null, structuredIssue.sentence),
                  structuredIssue.raw ? h(DiagnosticDisclosure, { testId: 'notes-structured-action-raw', title: t('rawDetails'), text: String(structuredIssue.raw) }) : null))
            : null,
          h(NotesStructuredView, {
            t,
            entries,
            preamble: typeof notes?.preamble === 'string' ? notes.preamble : '',
            legacyCount,
            retiredServerCount,
            migrationNeededCount,
            editingEntryId: entryDrawer.open && entryDrawer.entry ? entryDrawer.entry.id : null,
            busy: saving || structuredBusy,
            onAdd: (opener) => setEntryDrawer({ open: true, entry: null, opener: opener ?? null }),
            onEdit: (entry, opener) => {
              if (entry?.kind === 'server') {
                setMigrationDrawer({ open: true, opener: opener ?? null });
                return;
              }
              setEntryDrawer({ open: true, entry, opener: opener ?? null });
            },
            onDelete: handleInlineDelete,
            onOpenMigration: (opener) => setMigrationDrawer({ open: true, opener: opener ?? null }),
          }),
          h(Disclosure, {
            'data-testid': 'notes-raw-disclosure',
            defaultOpen: false,
            title: t('notesRawSectionTitle'),
            meta: fill(t('notesRawDisclosureMeta'), { bytes: String(bytes), max: String(NOTES_MAX_BYTES) }),
          },
          h('section', { className: 'omni-ui-stack', 'data-testid': 'notes-raw-section' },
            h('p', { className: 'omni-ui-hint' }, t('notesRawSectionHint')),
            h(NotesPad, {
              value: text,
              rows: 7,
              'aria-label': t('notesTitle'),
              'aria-invalid': overLimit ? 'true' : undefined,
              maxChars: NOTES_MAX_BYTES,
              usedChars: bytes,
              disabled: saving || structuredBusy,
              status: h(Badge, { tone: 'muted' }, t('notesBadge')),
              'data-testid': 'environment-notes-pad',
              onChange: (event) => { setText(event.target.value); setSave(null); },
            }),
            overLimit ? h(StatusLine, { tone: 'err', role: 'alert', 'data-testid': 'environment-notes-overlimit' }, fill(t('notesTooLarge'), { max: NOTES_MAX_BYTES })) : null,
            feedback,
            h(ActionGroup, { align: 'end' },
              h(Button, {
                variant: 'ghost',
                'data-testid': 'environment-notes-cancel',
                disabled: !dirty || saving || structuredBusy,
                onClick: () => { setText(persistedText); setSave(null); },
              }, t('cancel')),
              h(Button, {
                variant: 'primary',
                'data-testid': 'environment-notes-save',
                busy: saving,
                disabled: !dirty || overLimit || structuredBusy,
                onClick: () => void saveNotes(),
              }, t('save'))))),
          h(NotesEntryDrawer, {
            open: entryDrawer.open,
            t,
            entry: entryDrawer.entry,
            sshConnections: Array.isArray(notes?.sshConnections) ? notes.sshConnections : undefined,
            returnFocusTo: entryDrawer.opener,
            onClose: () => setEntryDrawer((current) => ({ ...current, open: false })),
            onSaved: (res) => syncStructuredAfterMutation(res),
            onDeleted: (res) => syncStructuredAfterMutation(res),
            saveEntry: (draft) => callStructuredNotes(wire, 'upsertEnvironmentNoteEntry', draft),
            deleteEntry: (id) => callStructuredNotes(wire, 'deleteEnvironmentNoteEntry', id),
          }),
          h(NotesMigrationDrawer, {
            open: migrationDrawer.open,
            t,
            returnFocusTo: migrationDrawer.opener,
            onClose: () => setMigrationDrawer((current) => ({ ...current, open: false })),
            onApplied: (res) => syncStructuredAfterMutation(res),
            previewMigration: () => callStructuredNotes(wire, 'previewEnvironmentNotesMigration'),
            applyMigration: (decisions) => callStructuredNotes(wire, 'applyEnvironmentNotesMigration', decisions),
          }))
      : h(React.Fragment, null,
          h(Banner, { tone: 'err', role: 'alert', 'data-testid': 'notes-unavailable' },
            h('p', null, t('notesUnavailable')),
            notes && notes.code ? h(DiagnosticDisclosure, { testId: 'notes-unavailable-raw', title: t('rawDetails'), text: String(notes.code) }) : null),
          h(ActionGroup, { align: 'start' },
            h(Button, { variant: 'default', 'data-testid': 'notes-retry', onClick: () => void load() }, t('reload')))));
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'omnisurge: teams cards locale');
  ctx.effect(() => registerCapabilityOnContext(ctx, { id: 'agent-teams', order: 70, titleKey: 'capTeamsTitle', entryKey: 'capTeamsEntry' }), 'omnisurge: teams capability');
  ctx.effect(() => { injectStyles(); }, 'omnisurge: teams cards token sheet');
  const wire = { namespace: null };
  ctx.effect(() => {
    const scoped = ctx.inject(['remote', 'remote.omnisurgeAgentTeams'], (inner) => {
      wire.namespace = inner.remote.omnisurgeAgentTeams;
      return () => { wire.namespace = null; };
    });
    return () => { wire.namespace = null; void scoped.dispose(); };
  }, 'omnisurge: hold the teams Remote namespace while the Host serves it');
  ctx.effect(() => ctx.inject(['configForms'], (inner) => {
    const t = inner.locale.bind(NS);
    const limitForm = inner.configForms.get(NS);
    return inner.configForms.whileServed([NS], () => {
      const a = registerSettingsPluginCard(inner, { id: NS + '-team', order: 30, label: () => t('teamTitle'), locale: NS, inject: () => ({ t, wire }) }, TeamModeCard);
      const b = registerSettingsPluginCard(inner, { id: NS + '-limit', order: 31, label: () => t('extremeTitle'), locale: NS, inject: () => ({ t, wire, limitForm }) }, ExtremeCard);
      const c = registerSettingsPluginCard(inner, { id: NS + '-notes', order: 32, label: () => t('notesTitle'), locale: NS, inject: () => ({ t, wire }) }, NotesCard);
      return () => { a(); b(); c(); };
    });
  }), 'omnisurge: three settings cards for team mode / extreme mode / notes (ADR-097, ADR-093 retired the members card)');
}
