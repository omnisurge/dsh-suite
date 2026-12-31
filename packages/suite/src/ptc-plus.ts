import type {Context} from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import {composeEntries, getDshRuntimeVersion, readBundlePatches} from '@deepseek-ai/dsh-app-boot';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {forkGuard} from './ptc-plus-guard.js';
import {createForkBudget} from './ptc-plus-budget.js';

export const name = 'omnisurge-ptc-plus';
export const inject = ['profileContext','loader','agentPresets','tools'];
interface Settings {forkProtection?:boolean; incrementalSdk?:boolean}
// Historical compatibility profiles specify only forkProtection:false. Absence must
// survive configuration decoding so those profiles continue to use the full SDK.
export const Config = z.object({forkProtection:z.boolean().default(true), incrementalSdk:z.boolean()});

type Row = {id?:string; name?:string; disabled?:unknown; config?:unknown};
interface Registry {
  composedPreset(ctx:unknown):unknown;
  register(definition:ReturnType<typeof plusDefinition>):Promise<() => Promise<void>>;
}
declare module '@deepseek-ai/cordis' {
  interface Context {omnisurgePtcPlus: {
    readonly version:string; readonly forkProtection:boolean; readonly incrementalSdk:boolean;
    appliesTo(ctx:unknown):boolean;
  }}
}

// Reviewed fingerprint of the ordered plugin tree each reviewed PTC runtime ships, parsed by
// app-boot with unevaluated expressions. The fingerprint is bound to the running version:
// the bundled and live trees must both equal that version's fingerprint, so a tree from
// another verified release (mixed install) and any user override stay refused.
export const PTC_PLUS_TREE_SHA256: Readonly<Record<string,string>> = Object.freeze({
  '0.3.0-rc.4': 'c1561ccb0a80f85a8c6b300dfacd01a7585d04529071ec1feb3378ac9323a519',
  '0.3.0-rc.5': 'c1561ccb0a80f85a8c6b300dfacd01a7585d04529071ec1feb3378ac9323a519',
  '0.4.0-rc.1': '8453e0c930270bee6b48aad5f2930b5b8bd407d28bb3e2cfbf9b52082082553d',
  '0.4.1-alpha.1': '86dfaaaa6fffe17105aec59b05cc1aba889f05597fa35acb5d612c8281742b71',
  '0.4.0-alpha.2': '8453e0c930270bee6b48aad5f2930b5b8bd407d28bb3e2cfbf9b52082082553d',
});
const reviewedTrees = new Set(Object.values(PTC_PLUS_TREE_SHA256));
const fingerprint = (plugins: readonly unknown[]) => createHash('sha256').update(JSON.stringify(plugins)).digest('hex');
class PresetUnavailable extends Error {}

function tree(rows:readonly Row[]) {
  const matches = rows.filter(row => row.id === 'preset-ptc');
  const row = matches[0];
  const config = row?.config as {id?:string; plugins?:unknown[]} | undefined;
  if (matches.length !== 1 || row.disabled || row.name !== '@deepseek-ai/dsh-agent-preset' ||
      config?.id !== 'ptc' || !Array.isArray(config.plugins)) throw new PresetUnavailable('PTC_PLUS_BASELINE_UNAVAILABLE');
  return config.plugins;
}

export function plusDefinition(bundled:readonly Row[], live:readonly Row[], runtime = getDshRuntimeVersion()) {
  const plugins = tree(bundled);
  const expected = PTC_PLUS_TREE_SHA256[runtime];
  if (expected === undefined) throw new PresetUnavailable('PTC_PLUS_RUNTIME_UNREVIEWED');
  const actual = fingerprint(plugins);
  // Another verified release's tree is a mixed install, not ordinary drift.
  if (actual !== expected) throw new PresetUnavailable(reviewedTrees.has(actual)
    ? 'PTC_PLUS_VERSION_TREE_MISMATCH' : 'PTC_PLUS_BASELINE_CHANGED');
  const livePlugins = tree(live);
  if (!isDeepStrictEqual(plugins,livePlugins)) throw new PresetUnavailable(reviewedTrees.has(fingerprint(livePlugins))
    ? 'PTC_PLUS_VERSION_TREE_MISMATCH' : 'PTC_PLUS_BASELINE_CHANGED');
  if (live.some(row => row.name==='@deepseek-ai/dsh-agent-preset' && (row.config as {id?:string} | undefined)?.id==='ptc-plus')) {
    throw new PresetUnavailable('PTC_PLUS_ID_IN_USE');
  }
  return {id:'ptc-plus',name:'PTC Plus',order:30,plugins};
}

export async function apply(ctx:Context, config:Settings = {}) {
  const version = getDshRuntimeVersion();
  if (!Object.hasOwn(PTC_PLUS_TREE_SHA256,version)) {
    ctx.logger?.warn?.('PTC_PLUS_RUNTIME_UNVERIFIED');
    return;
  }
  // Use only the detached, verified bundle declaration. Never copy user overrides into Plus.
  const bundled = composeEntries([readBundlePatches('dsh',ctx.profileContext)]);
  await mountPlus(ctx,config,bundled,version);
}

export async function mountPlus(ctx:Context,config:Settings,bundled:readonly Row[],runtime = getDshRuntimeVersion()) {
  // An incompatible optional preset must not fail activation of the entire bundle.
  let definition;
  try {
    definition = plusDefinition(bundled,[...ctx.loader.entries()].map(entry => entry.options),runtime);
  } catch (error) {
    if (!(error instanceof PresetUnavailable)) throw error;
    ctx.logger?.warn?.(error.message);
    return;
  }
  const presets = ctx.get('agentPresets' as never) as Registry | undefined;
  if (!presets) throw Error('PTC_PLUS_REGISTRY_UNAVAILABLE');
  const protection = config.forkProtection !== false;
  if (protection) await ctx.plugin(forkGuard(createForkBudget())).await();
  // Registry diagnostics can wait on the Loader itself. Audit after boot, never during apply.
  await ctx.effect(() => presets.register(definition), 'ptc-plus.register');
  ctx.provide('omnisurgePtcPlus', {version:'__OMNISURGE_PACKAGE_VERSION__',forkProtection:protection,
    incrementalSdk:config.incrementalSdk ?? protection,
    appliesTo:(agentCtx:unknown)=>presets.composedPreset(agentCtx)==='ptc-plus',
  });
}
