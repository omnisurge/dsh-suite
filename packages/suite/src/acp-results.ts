import type { Context } from '@deepseek-ai/cordis';
import { asObject } from './acp-shared.js';

interface Identity {
  readonly parentSessionId: string;
  readonly agentId: string;
  readonly runId: string;
  readonly turn: number;
}
interface Sink {
  open(meta: Identity): {
    active(): boolean;
    finish(result: { text: string; truncated: boolean }): void;
  } | undefined;
}

// No transcript is retained by default. Admission occurs at the start of the turn,
// before loading a worker. Only chunks delivered during the prompt RPC are eligible.
export function connectAcpResults(ctx: Context) {
  let sink: Sink | undefined;
  const attachment = ctx.inject?.(['omnisurgeMemoryDelegations' as never], scope => {
    const current = scope.get('omnisurgeMemoryDelegations' as never) as Sink | undefined;
    sink = current;
    scope.effect(() => () => { if (sink === current) sink = undefined; }, 'omnisurge: detach result consumer');
  });
  function open(meta: Identity) {
    const current = sink;
    if (!current) return;
    const warn = () => ctx.logger?.warn?.('ACP_RESULT_UNAVAILABLE');
    try {
      const receipt = current.open(Object.freeze(meta));
      if (!receipt) return;
      let text = '';
      let truncated = false;
      let closed = false;
      const active = () => !closed && current === sink && receipt.active() === true;
      return {
        push(params: Record<string, unknown>, sessionId: string) {
          if (closed || truncated || params.sessionId !== sessionId) return;
          const update = asObject(params.update);
          if (update?.sessionUpdate !== 'agent_message_chunk') return;
          try {
            if (!active()) { closed = true; text = ''; return; }
            const content = asObject(update.content);
            const chunk = content?.text ?? update.text;
            if (typeof chunk !== 'string' || (content?.type !== undefined && content.type !== 'text') ||
                text.length + chunk.length > 65536) {
              truncated = true; text = ''; return;
            }
            text += chunk;
          } catch { closed = true; text = ''; warn(); }
        },
        finish(redact: (value: string) => string, stop: string) {
          try {
            if (!active()) return;
            const incomplete = truncated || stop !== 'end_turn';
            // Redact after joining so a credential split across updates is still matched.
            receipt.finish({ text: incomplete ? '' : redact(text), truncated: incomplete });
          } catch { warn(); }
          finally { closed = true; text = ''; }
        },
      };
    } catch { warn(); return; }
  }
  return { open, async dispose() { sink = undefined; await attachment?.dispose(); } };
}
