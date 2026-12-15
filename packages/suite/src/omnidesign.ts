import type {Context} from '@deepseek-ai/cordis';
import {composeEntries,readProfilePatches} from '@deepseek-ai/dsh-app-boot';
import {fileURLToPath} from 'node:url';
import {apply as startDesign} from '@omnisurge/omnidesign-host';
import {LEGACY_DESIGN} from './components.js';

export const name='omnisurge-suite-omnidesign';
// The design provider must NOT depend on the management Host row's omnisurgeSuiteDev service: closing
// that row is an independent switch and must leave the OmniDesign tools and remote namespace running.
export const inject=['loader','tools','typert','profileContext'];

// A deselected standalone bundle has no Loader entry. Resolve retained overrides against
// its original empty row in memory, without re-enabling it or writing configuration.
function retainedDirectory(ctx:Context){
 const id='omnisurge-omnidesign';
 const patches=readProfilePatches('dsh',ctx.profileContext);
 const rows=composeEntries([[{insert:[{id,name:LEGACY_DESIGN,config:{}}]}],patches]);
 return rows.find(row=>row.id===id&&row.name===LEGACY_DESIGN)?.config?.dataDir;
}
export function apply(ctx:Context,config:{dataDir?:string}={}){
 let scope:ReturnType<Context['inject']>|undefined;
 const release=()=>{const current=scope;scope=undefined;return current?.dispose();};
 const reconcile=()=>{
  const rows=[...ctx.loader.entries()].filter(entry=>entry.options.name===LEGACY_DESIGN);
  if(rows.some(entry=>!entry.disabled))return release();
  if(scope)return;
  const previous=rows.length?rows[0].options.config?.dataDir:retainedDirectory(ctx);
  const dataDir=config.dataDir??(typeof previous==='string'?previous:undefined);
  scope=ctx.inject([],async inner=>{
   await startDesign(inner,{dataDir},{appHtmlPath:fileURLToPath(new URL('./omnidesign.html',import.meta.url))});
   inner.provide('omnisurgeDesignOwner',{version:'__OMNISURGE_PACKAGE_VERSION__'});
  });
 };
 // The loader calls this before applying an enabled row, including a newly installed standalone bundle.
 ctx.on('loader/patch-context',async(entry,next)=>{
  if(entry.options.name===LEGACY_DESIGN&&!entry.disabled)await release();
  await next();
 },{global:true});
 ctx.on('plugin-manager/changed',reconcile,{global:true});
 reconcile();
}
