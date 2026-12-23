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

// Fingerprint of the ordered plugin tree parsed by app-boot, including unevaluated expressions.
// Both target generations are compared against the reviewed preset in the development gate.
const treeSha = 'c1561ccb0a80f85a8c6b300dfacd01a7585d04529071ec1feb3378ac9323a519';
class PresetUnavailable extends Error {}

function tree(rows:readonly Row[]) {
  const matches = rows.filter(row => row.id === 'preset-ptc');
  const row = matches[0];
  const config = row?.config as {id?:string; plugins?:unknown[]} | undefined;
  if (matches.length !== 1 || row.disabled || row.name !== '@deepseek-ai/dsh-agent-preset' ||
      config?.id !== 'ptc' || !Array.isArray(config.plugins)) throw new PresetUnavailable('PTC_PLUS_BASELINE_UNAVAILABLE');
  return config.plugins;
}

export function plusDefinition(bundled:readonly Row[], live:readonly Row[]) {
  const plugins = tree(bundled);
  if (createHash('sha256').update(JSON.stringify(plugins)).digest('hex') !== treeSha ||
      !isDeepStrictEqual(plugins,tree(live))) throw new PresetUnavailable('PTC_PLUS_BASELINE_CHANGED');
  if (live.some(row => row.name==='@deepseek-ai/dsh-agent-preset' && (row.config as {id?:string} | undefined)?.id==='ptc-plus')) {
    throw new PresetUnavailable('PTC_PLUS_ID_IN_USE');
  }
  return {id:'ptc-plus',name:'PTC Plus',order:30,plugins};
}

export async function apply(ctx:Context, config:Settings = {}) {
  const version = getDshRuntimeVersion();
  if (!'__OMNISURGE_VERIFIED_RUNTIMES__'.split(',').includes(version)) {
    ctx.logger?.warn?.('PTC_PLUS_RUNTIME_UNVERIFIED');
    return;
  }
  // Use only the detached, verified bundle declaration. Never copy user overrides into Plus.
  const bundled = composeEntries([readBundlePatches('dsh',ctx.profileContext)]);
  await mountPlus(ctx,config,bundled);
}

export async function mountPlus(ctx:Context,config:Settings,bundled:readonly Row[]) {
  // An incompatible optional preset must not fail activation of the entire bundle.
  let definition;
  try {
    definition = plusDefinition(bundled,[...ctx.loader.entries()].map(entry => entry.options));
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
