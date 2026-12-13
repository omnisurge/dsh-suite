import type { Context } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import * as pipeline from '@deepseek-ai/dsh-tools/pipeline';

interface ToolEntry { readonly name: string; readonly description?: string }
export interface ToolCatalog {
  get(name: string, scope?: unknown): ToolEntry | undefined;
  getAll(scope?: unknown): readonly ToolEntry[];
}

/** The model-facing root can expose only run_code (for example under PTC). A private scope receives
 * the same live registrations via setRoot, without changing the agent's root, and its child fiber
 * is owned by this plugin. Returns undefined for minimal mock tool services without setRoot. */
export function createToolCatalog(ctx: Context): ToolCatalog | undefined {
  if (!('setRoot' in ctx.tools)) return undefined;
  const { ToolEntries } = pipeline as unknown as {
    ToolEntries: new (label: string) => ToolCatalog & { resolveAll(scope?: unknown): readonly ToolEntry[] };
  };
  const entries = new ToolEntries('Suite tool catalog');
  const scope = createScope(ctx, {});
  (scope.ctx.tools as unknown as { setRoot(registry: typeof entries): void }).setRoot(entries);
  return {
    get: (name, viewer) => entries.get(name, viewer),
    getAll: viewer => entries.resolveAll(viewer),
  };
}
