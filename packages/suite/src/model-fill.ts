/** Local matching only. Public requests never include a route, model or credential. */
import type {PublicModelCatalog} from './model-public-catalog.js';
import {upstreamFields,type DirectoryRoute,type ListingResult} from './model-upstream.js';

type Fields=Record<string,unknown>;
const record=(v:unknown):v is Fields=>!!v&&typeof v==='object'&&!Array.isArray(v);
const routed=/^(auto|group|pool|route|fallback)\//i;

function exactRow(rows:unknown,id:string){
 if(!Array.isArray(rows))return null;
 const hits=rows.filter((row):row is Fields=>record(row)&&row.id===id);
 return hits.length===1?hits[0]:null;
}

// Prefer the saved provider, then an exact vendor-qualified identity. Never merge
// matches from different owners, expand router aliases or strip variant suffixes.
function devModel(data:unknown,provider:string,id:string,knownOwner:boolean){
 if(!record(data))return null;
 function lookup(owner:string,key:string){
  const entry=record(data)?data[owner]:undefined;
  if(!record(entry)||entry.id!==owner||!record(entry.models))return null;
  const row=entry.models[key];
  return record(row)&&row.id===key&&row.status!=='deprecated'?row:null;
 }
 const direct=lookup(provider,id);if(direct)return direct;
 const slash=id.indexOf('/');
 if(slash>0){
  const vendor=lookup(id.slice(0,slash),id.slice(slash+1));if(vendor)return vendor;
 }
 if(knownOwner&&slash<0)return null;
 const hits=Object.keys(data).map(owner=>lookup(owner,id)).filter(row=>row!==null);
 return hits.length===1?hits[0]:null;
}

type Request={route:DirectoryRoute;id:string;saved:Fields;empty:string[];upstream:ListingResult;signal:AbortSignal;
 installed:()=>Promise<unknown>;catalog:PublicModelCatalog};
export async function fillFields({route,id,saved,empty,upstream,signal,installed,catalog}:Request){
 const fields:Fields={};const sources:Record<string,string>={};
 const blocked=new Set(upstream.blocked);
 const missing=()=>empty.filter(k=>fields[k]===undefined&&!blocked.has(k));
 function add(source:string,entry:Fields){
  for(const key of missing()){
   const value=entry[key];if(value===undefined)continue;
   const context=saved.contextWindow??fields.contextWindow;const output=saved.maxTokens??fields.maxTokens;
   if(key==='maxTokens'&&typeof context==='number'&&Number(value)>context)continue;
   if(key==='contextWindow'&&typeof output==='number'&&Number(value)<output)continue;
   fields[key]=value;sources[key]=source;
  }
 }
 add('upstream',upstream.fields);
 if(routed.test(id)||signal.aborted||!missing().length)return {fields,sources};
 const row=exactRow(await installed(),id);
 if(row)add('dsh',upstreamFields(row,false));
 if(!signal.aborted&&missing().length){
  const model=devModel(await catalog.load('models.dev',signal),route.declared&&upstream.owner?upstream.owner:route.provider,id,route.declared===false||!!upstream.owner);
  if(model){
   const options=Array.isArray(model.reasoning_options)?model.reasoning_options.filter(x=>record(x)&&x.type==='effort'):[];
   const meta=upstreamFields(options.length===1?{...model,reasoning_levels:options[0].values}:model,false);
   // Catalog negatives and unrepresentable effort sets cannot change the gateway's reasoning mode.
   if(meta.reasoningEfforts===false||model.reasoning_options!==undefined&&!meta.reasoningEfforts)blocked.add('reasoningEfforts');
   add('models.dev',meta);
  }
 }
 if(!signal.aborted&&missing().length){
  const data=await catalog.load('openrouter',signal);
  const match=record(data)?exactRow(data.data,id):null;
  if(match){
   const meta=upstreamFields(match,false);
   if(meta.reasoningEfforts===false)delete meta.reasoningEfforts;
   add('openrouter',meta);
  }
 }
 return {fields,sources};
}
