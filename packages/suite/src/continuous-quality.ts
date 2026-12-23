/** 持续质量模式（ADR-169）：替代极限模式的 per-session 开关。
 *
 * 每个会话单独保存偏好，不修改全局默认值。
 * 开启后三件事：注入系统提示段（内置文本）、把本会话的推理强度提到该模型支持的最高档（记原档位）、
 * 打开原生 Agent Teams（记归属，关闭时还原）。不按模型名筛选：所有模型同权。
 */

export const CONTINUOUS_QUALITY_SECTION = 'omnisurge:continuous-quality';
/** 与旧极限模式同一个层位（56）：紧随 40 的 mcp-purpose 段之后。 */
export const CONTINUOUS_QUALITY_ORDER = 56;

export const CONTINUOUS_QUALITY_TEXT = [
  '## Continuous quality mode is ON for this session',
  '',
  'Keep the standard of your work high until the request is truly done:',
  '- Before substantive work in a direct human turn, call the native `create_goal` tool exactly once with an outcome-focused objective you author; if an active Goal already exists for this session, continue it instead of creating a second. Do not create a Goal for chat, clarification, or a light follow-up.',
  '- A completed Goal is only a checkpoint: a fresh, independent, read-only reviewer will inspect the real artifacts and decide acceptance. Do not treat your own completion report as acceptance, and never try to edit or pre-empt the reviewer verdict.',
  '- If the reviewer returns REVISE, a rework Goal will be created with the concrete issues; reproduce and fix them, then provide fresh evidence for the next independent review. A blocked or unavailable review ends this attempt without acceptance. Never retry it automatically. The session preference stays on until the user turns it off.',
  '- Write an explicit acceptance checklist for the request before you start, and check every item before you stop.',
  '- Work from evidence: read the actual files, run the code, and inspect the real output instead of assuming.',
  '- Trace root causes to the end; cover important edge cases and interactions; verify every change immediately.',
  '- Do not stop at the first attempt that "runs". When you believe the work is complete, take a fresh independent look at the actual artifacts, list any remaining defect or gap, then fix real gaps before reporting completion.',
  '- Keep the change scoped to what the user asked for.',
].join('\n');

export interface ContinuousQualityEffortRestore {
  provider: string;
  model: string;
  previousEffort: string | null;
  target: string;
}

export interface ContinuousQualityRecord {
  restored?: boolean;
  enabled: boolean;
  effortRestore?: ContinuousQualityEffortRestore;
  /** 团队是这个开关替用户打开的（原先是关）——关闭时把它关回去。 */
  teamOwned?: boolean;
  /** AI 自己写的原生 Goal；由 goal/changed 事件采纳，Host 不合成目标正文。 */
  goalId?: string;
  /** 已经送过审的 Goal，避免同一个完成事件重复起 reviewer。 */
  reviewedGoalId?: string;
  reviewing?: boolean;
  reviewAttempts?: number;
  /** 当前 reviewer 的释放器（仅内存）：关闭时立刻释放，不等待它自然结束。 */
  reviewAbort?: () => void;
}

/** 推理档位的强弱序（自定义档位不认识就不参与比较，不猜）。 */
const EFFORT_RANK = new Map<string, number>([
  ['minimal', 1], ['low', 2], ['medium', 3], ['high', 4], ['xhigh', 5], ['max', 6],
]);

export function effortRankOf(effort: unknown): number {
  if (typeof effort !== 'string') return -1;
  return EFFORT_RANK.get(effort.toLowerCase()) ?? -1;
}

/** 从 resolveModelInfo 的 reasoning.efforts 里取最高档（元素是 {id,name} 对象或字符串）。 */
export function highestEffortId(efforts: unknown): string | null {
  if (!Array.isArray(efforts)) return null;
  let best: string | null = null;
  for (const item of efforts) {
    const id = typeof item === 'string'
      ? item
      : (item !== null && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
        ? (item as { id: string }).id
        : null);
    if (id === null || id.length === 0) continue;
    if (best === null || effortRankOf(id) > effortRankOf(best)) best = id;
  }
  return best;
}

export function continuousQualitySectionText(enabled: boolean): string {
  return enabled === true ? CONTINUOUS_QUALITY_TEXT : '';
}
