/** 模型 Plus 宿主（ADR-163 D 批）：复用官方 settings 的已保存配置，按请求重建补齐差异。
 *
 * 只读 llm-pi-ai 用户层里已保存的 models 清单，四个字段以外（地址、凭据引用、请求头等）
 * 从不进入 PlusCatalog，也不进入请求。宿主不信请求带来的任何值：它从当前的 settings 描述重算
 * 来源值、目标空缺与差异，用官方 settings.mutate 的修订 CAS 写入，再用 describe 回读确认。
 * 一次 Apply 只发一个只可用一次的撤回 token；撤回也要求修订仍等于首次确认时的修订。
 */
import {randomUUID} from 'node:crypto';
import {upstreamModel,type DirectoryRoute} from './model-upstream.js';
import {PublicModelCatalog} from './model-public-catalog.js';
import {fillFields} from './model-fill.js';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {createToolCatalog} from './tool-catalog.js';
import {credentialRef} from '@deepseek-ai/dsh-credentials';
import {modelDiscoveryReport,modelSourceProviders,type ModelDiscoveryReport,type ModelSourceProvider} from './model-discovery.js';
import {GatewayQuotas,type QuotaView} from './model-reference.js';
import {allowedModels,rankModels,validAdvice,type AllowedRoute,type Selection,type AdviceCandidate,type AdviceReport,type AdviceRequest} from './model-advice.js';
import {isDeepStrictEqual} from 'node:util';
import type {Context} from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-settings/types';
import {Remote,TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import {ClassificationStore,type ClassificationSnapshot} from './model-classification-store.js';
export type {Route,Tags,Classified} from './model-classification.js';
import {classifyModelDecision,modelKey,type Route,type Tags,type Classified,type Hint} from './model-classification.js';

export type {ModelSourceProvider,ModelDiscoveryReport,ModelDiscoveryRow,ModelDiscoveryField,ModelDiscoveryBasis,ModelDiscoverySource,ModelDiscoveryFieldKey,ModelDiscoveryFieldState} from './model-discovery.js';
export type {QuotaView} from './model-reference.js';
export type {ModelQuotaCard,ModelQuotaWindow,ModelQuotaShareGroup,ModelQuotaWindowStatus,ModelQuotaKind,ModelQuotaShareKind} from './model-quota.js';
export type {AdviceRequest,AdviceReport,AdviceRow,AdviceWindow} from './model-advice.js';

export const name='omnisurge-model-plus';
export const inject:string[]=['settings'];

export type PlusFieldKey='contextWindow'|'maxTokens'|'input'|'reasoningEfforts';
export interface PlusField {key:PlusFieldKey;value:string;copyable:boolean;source?:string;}
export interface PlusModel {id:string;name:string;fields:PlusField[];specialty?:string;}
export interface PlusProvider {id:string;name:string;api:string;models:PlusModel[];inherited?:boolean;}
export interface PlusCatalog {revision:number;providers:PlusProvider[];code:string|null;}
export interface PlusRequest {revision:number;sourceProvider:string;sourceModel:string;targetProvider:string;targets:string[];fields:string[];}
export interface PlusReceipt {code:string|null;token:string|null;changed:number;}
export interface FillResult extends PlusReceipt {fields:PlusField[];}

declare module '@deepseek-ai/cordis' {interface Context {omnisurgeModelPlus:ModelPlusHost;}}

export function apply(ctx:Context){new ModelPlusHost(ctx);}

type JsonRecord=Record<string,unknown>;
const SETTINGS_NAMESPACE='llm-pi-ai';
const FIELD_KEYS:readonly PlusFieldKey[]=['contextWindow','maxTokens','input','reasoningEfforts'];
const REQUEST_KEYS:readonly string[]=['revision','sourceProvider','sourceModel','targetProvider','targets','fields'];
const SETTINGS_CONFLICT='SETTINGS_CONFLICT';
const INVALID_SELECTION='INVALID_SELECTION';
const UNAVAILABLE='UNAVAILABLE';
const NOT_CONFIRMED='NOT_CONFIRMED';
const MAX_UNDO_TOKENS=8;

type SettingsPathOp={op:'set';path:string[];value:unknown}|{op:'unset';path:string[]};
interface SettingsDescriptorLike {ns:string;revision:number;value?:unknown;base?:unknown;user?:unknown;}
interface SavedSettings extends SettingsDescriptorLike {declared:Set<string>;routes:Map<string,DirectoryRoute>}
interface ModelPlusSettings {
 describe(options?:{redactSecrets?:boolean}):readonly SettingsDescriptorLike[];
 mutate(ns:string,ops:readonly SettingsPathOp[],expectedRevision:number):Promise<void>;
}
interface UndoRecord {revision:number;before:unknown;after:unknown;paths:string[][];count:number;}
interface PlusModelEntry {id:string;name:string;index:number;effective:JsonRecord;installed?:JsonRecord;}
interface PlusProviderEntry {id:string;name:string;api:string;models:PlusModelEntry[];}
interface ApplyPlan {ops:SettingsPathOp[];count:number;}

const isRecord=(value:unknown):value is JsonRecord=>typeof value==='object'&&value!==null&&!Array.isArray(value);
const receiptOf=(code:string|null):PlusReceipt=>({code,token:null,changed:0});

function settingsOf(ctx:Context):ModelPlusSettings|null{
 try{
  const candidate=(ctx as unknown as {get?:(key:string)=>unknown}).get?.('settings');
  if(!isRecord(candidate))return null;
  if(typeof candidate.describe!=='function'||typeof candidate.mutate!=='function')return null;
  return candidate as unknown as ModelPlusSettings;
 }catch{return null;}
}

/** Official describe, always redacted: the Host never moves secret-bearing sections anywhere. */
function readDescriptor(settings:ModelPlusSettings,ctx:Context):SavedSettings|null{
 try{
  const rows=settings.describe({redactSecrets:true});
  if(!Array.isArray(rows))return null;
  const hits=rows.filter(row=>isRecord(row)&&row.ns===SETTINGS_NAMESPACE);
  if(hits.length!==1)return null;
  const descriptor=hits[0] as SettingsDescriptorLike;
  if(!Number.isSafeInteger(descriptor.revision)||descriptor.revision<0)return null;
  if(!isRecord(descriptor.value))return null;
  const llm=ctx.get('llm' as never) as {listConfigurableProviders():DirectoryRoute[]}|undefined;
  if(!llm)return null;
  const routes=new Map<string,DirectoryRoute>();
  for(const row of llm.listConfigurableProviders()){
   if(typeof row.declared!=='boolean'||row.error||row.settingsNs!==SETTINGS_NAMESPACE||row.settingsPath.length!==2||row.settingsPath[0]!=='providers'||row.settingsPath[1]!==row.provider)continue;
   routes.set(row.provider,row);
  }
  const declared=new Set([...routes.values()].filter(row=>row.declared).map(row=>row.provider));
  return {...descriptor,declared,routes};
 }catch{return null;}
}

function providersOf(layer:unknown):JsonRecord{
 const root=isRecord(layer)?layer:null;
 return root!==null&&isRecord(root.providers)?root.providers:{};
}

/** A field is occupied when it has a real effective value: absent array/dict materialisation is not one. */
function fieldOccupied(key:PlusFieldKey,raw:unknown):boolean{
 if(raw===undefined||raw===null)return false;
 if(key==='input')return !(Array.isArray(raw)&&raw.length===0);
 if(key==='reasoningEfforts')return raw===false||!isRecord(raw)||Object.keys(raw).length>0;
 return true;
}

/** The one wire text for a field: raw digits, JSON array text, mapping JSON text, or 'false'. */
function fieldText(key:PlusFieldKey,raw:unknown):string|undefined{
 if(key==='contextWindow'||key==='maxTokens'){
  return typeof raw==='number'&&Number.isFinite(raw)&&Number.isInteger(raw)&&raw>0?String(raw):undefined;
 }
 if(key==='input')return Array.isArray(raw)&&raw.length>0&&raw.every(item=>typeof item==='string')?JSON.stringify(raw):undefined;
 if(key==='reasoningEfforts'){
  if(raw===false)return 'false';
  return isRecord(raw)&&Object.keys(raw).length>0?JSON.stringify(raw):undefined;
 }
 return undefined;
}

function parseFieldText(key:PlusFieldKey,text:string):unknown{
 return key==='contextWindow'||key==='maxTokens'?Number(text):JSON.parse(text);
}

/** The saved custom list is the user layer's providers entry with a models array. Nothing else. */
function indexSavedProviders(descriptor:SavedSettings):PlusProviderEntry[]{
 const userProviders=providersOf(descriptor.user);
 const valueProviders=providersOf(descriptor.value);
 const out:PlusProviderEntry[]=[];
 for(const [id,userProvider] of Object.entries(userProviders)){
  if(!descriptor.declared.has(id)||!isRecord(userProvider)||!Array.isArray(userProvider.models))continue;
  const valueProvider=isRecord(valueProviders[id])?valueProviders[id]:{};
  const effectiveModels=Array.isArray(valueProvider.models)?valueProvider.models:[];
  const models:PlusModelEntry[]=[];
  for(let index=0;index<userProvider.models.length;index++){
   const userModel=userProvider.models[index];
   if(!isRecord(userModel)||typeof userModel.id!=='string'||userModel.id.length===0)continue;
   const stored=effectiveModels[index];
   if(!isRecord(stored)||stored.id!==userModel.id)throw Error('Model list mismatch');
   const effective={...stored};
   // Ignore empty defaults synthesized by the schema, but retain explicitly saved empty fields.
   for(const key of FIELD_KEYS){
    if(Object.hasOwn(userModel,key))effective[key]=userModel[key];
    else if(!fieldOccupied(key,stored[key]))delete effective[key];
   }
   const name=typeof effective.name==='string'&&effective.name.length>0?effective.name
    :typeof userModel.name==='string'&&userModel.name.length>0?userModel.name:userModel.id;
   models.push({id:userModel.id,name,index,effective});
  }
  const api=typeof valueProvider.api==='string'?valueProvider.api:typeof userProvider.api==='string'?userProvider.api:'';
  const name=typeof valueProvider.displayName==='string'&&valueProvider.displayName.length>0?valueProvider.displayName
   :typeof userProvider.displayName==='string'&&userProvider.displayName.length>0?userProvider.displayName:id;
  out.push({id,name,api,models});
 }
 return out;
}

function modelPlusFields(model:JsonRecord):PlusField[]{
 const fields:PlusField[]=[];
 for(const key of FIELD_KEYS){
  const raw=model[key];
  if(raw===undefined)continue;
  const text=fieldText(key,raw);
  if(text!==undefined)fields.push({key,value:text,copyable:true});
  else fields.push({key,value:JSON.stringify(raw),copyable:false});
 }
 return fields;
}

function buildCatalog(descriptor:SavedSettings,entries=indexSavedProviders(descriptor)):PlusCatalog{
 const providers:PlusProvider[]=entries.map(provider=>({
  id:provider.id,name:provider.name,api:provider.api,
  ...(provider.models[0]?.index===-1?{inherited:true}:{}),
  models:provider.models.map(model=>({id:model.id,name:model.name,fields:modelPlusFields(model.effective)})),
 }));
 return {revision:descriptor.revision,providers,code:null};
}

function normalizeRequest(value:unknown):PlusRequest|null{
 if(!isRecord(value))return null;
 if(Object.keys(value).some(key=>!REQUEST_KEYS.includes(key)))return null;
 const {revision,sourceProvider,sourceModel,targetProvider,targets,fields}=value;
 if(!Number.isSafeInteger(revision)||(revision as number)<0)return null;
 for(const selected of [sourceProvider,sourceModel,targetProvider])if(typeof selected!=='string'||selected.length===0)return null;
 if(!Array.isArray(targets)||targets.length===0||!targets.every(item=>typeof item==='string'&&item.length>0))return null;
 if(!Array.isArray(fields)||fields.length===0||!fields.every(item=>typeof item==='string'&&(FIELD_KEYS as readonly string[]).includes(item)))return null;
 return {revision:revision as number,sourceProvider:sourceProvider as string,sourceModel:sourceModel as string,
  targetProvider:targetProvider as string,targets:[...new Set(targets as string[])],fields:[...new Set(fields as string[])]};
}

/** Rebuild the whole difference from the current descriptor: request carries only the selection. */
function planApply(descriptor:SavedSettings,request:PlusRequest):ApplyPlan|null{
 const providers=indexSavedProviders(descriptor);
 const source=providers.find(provider=>provider.id===request.sourceProvider);
 const target=providers.find(provider=>provider.id===request.targetProvider);
 if(source===undefined||target===undefined)return null;
 if(source.api.length===0||source.api!==target.api)return null;
 const sourceModel=source.models.find(model=>model.id===request.sourceModel);
 if(sourceModel===undefined)return null;
 const sourceValues=new Map<PlusFieldKey,unknown>();
 for(const key of request.fields as PlusFieldKey[]){
  const raw=sourceModel.effective[key];
  if(!fieldOccupied(key,raw))return null;
  const text=fieldText(key,raw);
  if(text===undefined)return null;
  sourceValues.set(key,parseFieldText(key,text));
 }
 const ops:SettingsPathOp[]=[];
 for(const targetId of request.targets){
  if(target.id===source.id&&targetId===sourceModel.id)return null;
  const model=target.models.find(candidate=>candidate.id===targetId);
  if(model===undefined)return null;
  for(const key of request.fields as PlusFieldKey[]){
   if(model.effective[key]!==undefined)continue;
   ops.push({op:'set',path:['providers',target.id,'models',String(model.index),key],value:sourceValues.get(key)});
  }
 }
 return {ops,count:ops.length};
}

function setAtPath(root:unknown,path:string[],value:unknown):void{
 let current=root as JsonRecord|unknown[];
 for(let index=0;index<path.length-1;index++){
  const key=path[index]!;
  current=(Array.isArray(current)?current[Number(key)]:current[key]) as JsonRecord|unknown[];
 }
 const last=path[path.length-1]!;
 if(Array.isArray(current))current[Number(last)]=value;
 else current[last]=value;
}

function withOps(baseValue:unknown,ops:readonly SettingsPathOp[]):unknown{
 const expected=structuredClone(baseValue);
 for(const op of ops)if(op.op==='set')setAtPath(expected,op.path,op.value);
 return expected;
}

/** A fresh override acquires schema defaults on read. Check the full stored document and every requested effective value. */
function matchesWrite(before:SavedSettings,after:SavedSettings,ops:SettingsPathOp[]):boolean{
 const expected=withOps(before.value,ops);
 if(isDeepStrictEqual(after.value,expected))return true;
 const op=ops[0];
 if(ops.length!==1||!op||op.op!=='set'||op.path[2]!=='modelOverrides'||op.path.length>4||!isRecord(op.value))return false;
 if(!isDeepStrictEqual(after.user,withOps(before.user,ops)))return false;
 const provider=op.path[1]!;const id=op.path[3]??Object.keys(op.value)[0];
 const newProfile=providersOf(after.value)[provider];const target=providersOf(expected)[provider];
 if(!id||!isRecord(newProfile)||!isRecord(newProfile.modelOverrides)||!isRecord(target)||!isRecord(target.modelOverrides))return false;
 const actual=newProfile.modelOverrides[id];const saved=target.modelOverrides[id];
 if(!isRecord(actual)||!isRecord(saved)||!Object.entries(saved).every(([key,value])=>isDeepStrictEqual(actual[key],value)))return false;
 // Materialized defaults are local to this one row. All siblings must remain unchanged.
 target.modelOverrides[id]=actual;return isDeepStrictEqual(after.value,expected);
}

export interface ClassSnapshot {revision:number;enabled:boolean;updatedAt:number;rows:Classified[];code:string|null;}
export interface ClassEdit {provider:string;id:string;tags:Tags|null;revision:number;}
export interface ClassResult {code:string|null;}
export interface ClassSignal {generation:number;}
const routeId=(route:{provider:string;id:string})=>JSON.stringify([route.provider,route.id]);

function classifier({overrides,hints,enabled}:ClassificationSnapshot){
 const manual=new Map(overrides.map(item=>[routeId(item),item.tags]));
 const byId=new Map<string,Hint[]>();
 for(const hint of hints){
  const key=modelKey(hint.id);const matches=byId.get(key);
  if(matches)matches.push(hint);else byId.set(key,[hint]);
 }
 return (route:Route)=>classifyModelDecision(route,byId.get(modelKey(route.id))??[],manual.get(routeId(route))??null,enabled);
}

// Do not call adapter.listModels: it may resolve credentials or contact a provider.
// The selector already has its advertised routes. Include locally saved models before a session is opened.
function classRoutes(ctx:Context,observed:Route[]){
 const routes=new Map<string,{route:Route;local?:JsonRecord}>();
 for(const {provider,id,name,providerName} of observed){
  if(!provider||!id)continue;
  routes.set(routeId({provider,id}),{route:{provider,id,name,providerName}});
 }
 const settings=settingsOf(ctx);
 const doc=settings?.describe({redactSecrets:true}).find(row=>row.ns===SETTINGS_NAMESPACE);
 for(const [provider,profile] of Object.entries(providersOf(doc?.value))){
  if(!isRecord(profile))continue;
  const providerName=typeof profile.displayName==='string'?profile.displayName:provider;
  const configured=Array.isArray(profile.models)?profile.models:[];
  const models=configured.length?configured:Object.entries(isRecord(profile.modelOverrides)?profile.modelOverrides:{}).flatMap(([id,fields])=>isRecord(fields)?[{...fields,id}]:[]);
  for(const model of models){
   if(!isRecord(model)||typeof model.id!=='string'||!model.id)continue;
   const id=model.id;const name=typeof model.name==='string'&&model.name?model.name:id;
   routes.set(routeId({provider,id}),{route:{provider,id,name,providerName},local:model});
  }
 }
 return [...routes.values()];
}

export class ModelPlusHost extends TypertRemoteService {
 readonly version:string='__OMNISURGE_PACKAGE_VERSION__';
 private readonly undoTokens=new Map<string,UndoRecord>();
 private readonly undoOrder:string[]=[];

 private readonly classes:ClassificationStore;
 private readonly publicCatalog=new PublicModelCatalog({fetch:(...args)=>globalThis.fetch(...args)});
 private readonly quotas:GatewayQuotas;
 private readonly listeners=new Set<()=>void>();
 private readonly lifetime=new AbortController();
 private generation=0;
 constructor(ctx:Context){
  super(ctx,'omnisurgeModelPlus');
  this.classes=new ClassificationStore(()=>{
   const profile=(ctx as unknown as {get(name:string):unknown}).get('profileContext') as {dir?:string}|undefined;
   return profile?.dir||null;
  });
  this.quotas=new GatewayQuotas({
   dir:()=>(ctx.get('profileContext' as never) as {dir?:string}|undefined)?.dir??null,
   config:provider=>{
    const settings=settingsOf(ctx);const doc=settings&&readDescriptor(settings,ctx);
    if(!doc?.declared.has(provider))return null;
    const item=providersOf(doc.value)[provider];
    return isRecord(item)?item:null;
   },
   credential:async ref=>(await ctx.get('credentials')?.resolve(credentialRef(ref)))?.value,
  });
  ctx.on('settings/document-updated',ns=>{if(ns===SETTINGS_NAMESPACE){this.quotas.clear();this.changed();}});
  ctx.effect(()=>()=>this.quotas.close(),'omnisurge: stop gateway quota reads');
  ctx.inject(['tools'],scope=>{
   const catalog=createToolCatalog(scope)??scope.tools;
   scope.inject(['systemPrompt'],prompt=>{
    prompt.effect(()=>prompt.systemPrompt.section({
     name:'omnisurge:subagent-model-advice',order:3051,interpolate:false,
     text:input=>{
      const header=(input?.agent as {session?:{header?:{parentSession?:string;origin?:string}}}|undefined)?.session?.header;
      if(header?.parentSession||header?.origin==='subagent'||typeof catalog.get!=='function')return '';
      if(!catalog.get('subagent',input?.scope)||!catalog.get('subagent_model_advice',input?.scope))return '';
      return 'Before choosing a subagent model, use subagent_model_advice for allowed routes and remaining quota. Respect explicit choices and budget. Never assume unknown or stale quota is available.';
     },
    }));
   });
   scope.tools.register(defineTool({
    name:'subagent_model_advice',
    description:'Before choosing a subagent route, read remaining quota by window and reset times for allowed models. Uses only confirmed Magpie caches. Advisory only. Never overrides explicit choices or authorizes spending. Do not assume unknown, ambiguous or stale balances are available. Times are epoch milliseconds.',
    parameters:{
     task:{type:'string',enum:['chat','code','vision','reasoning']},provider:{type:'string'},model:{type:'string',description:'Exact id; supply provider too.'},
     minContext:{type:'integer',description:'Minimum context in tokens.'},requireTools:{type:'boolean'},
     preferredPool:{type:'string',description:'User preferred gateway/provider for this call only.'},
     allowPaid:{type:'boolean',description:'Show metered candidates only when the user allows them. This does not authorize spending.'},
    },
    output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    isConcurrencySafe:()=>true,
    execute:async(args,exec)=>{
     if(!exec.agent||exec.signal?.aborted||this.lifetime.signal.aborted)return {code:'UNAVAILABLE',rows:[]};
     const request={task:args.task??'chat',minContext:args.minContext??0,allowPaid:args.allowPaid===true,preferredPool:args.preferredPool??'',
      provider:args.provider,model:args.model,requireTools:args.requireTools===true};
     const visible=()=>allowedModels(scope.get('subagentModelSelection' as never) as Selection|undefined,exec.agent as never);
     try{
      const routes=visible();
      const result=await this.advise(request,routes,exec.signal);
      if(exec.signal?.aborted||!isDeepStrictEqual(visible(),routes))return {code:'ROUTES_CHANGED',rows:[]};
      return JSON.parse(JSON.stringify(result));
     }catch{return {code:'INVALID_POLICY',rows:[]};}
    },
   }));
  });
  ctx.effect(()=>()=>{this.lifetime.abort();this.classes.close();this.publicCatalog.close();},'omnisurge model plus: stop classification updates');
 }
 private changed(){this.generation++;for(const wake of this.listeners)wake();}

 @Remote({mode:'stream'})
 async *followModelClasses(signal?:AbortSignal):AsyncIterable<ClassSignal>{
  const stop=signal?AbortSignal.any([signal,this.lifetime.signal]):this.lifetime.signal;
  let seen=-1;
  while(!stop.aborted){
   if(seen!==this.generation){seen=this.generation;yield {generation:seen};continue;}
   await new Promise<void>(resolve=>{
    const wake=()=>{this.listeners.delete(wake);stop.removeEventListener('abort',wake);resolve();};
    this.listeners.add(wake);stop.addEventListener('abort',wake,{once:true});
   });
  }
 }

 @Remote
 async modelClasses(observed:Route[]):Promise<ClassSnapshot>{
  try{
   const snapshot=await this.classes.read();
   const {revision,enabled,updatedAt}=snapshot;
   const classify=classifier(snapshot);
   const rows=classRoutes(this.ctx,observed).map(({route,local})=>{
    const row=classify(route).row;
    // DSH only describes chat inputs. Never infer output or chat from those settings.
    if(local&&row.source!=='manual'){
     const input=Array.isArray(local.input)?local.input.filter(item=>item==='text'||item==='image'):[];
     if(input.length)row.inputs=input;
     if(local.reasoningEfforts===false)row.tasks=row.tasks.filter(task=>task!=='reasoning');
     else if(isRecord(local.reasoningEfforts)&&Object.keys(local.reasoningEfforts).length&&!row.tasks.includes('reasoning'))row.tasks.push('reasoning');
     if(row.source==='unknown'&&(row.inputs.length||row.tasks.length))row.source='provider';
    }
    return row;
   });
   return {revision,enabled,updatedAt,rows,code:null};
  }catch{return {revision:0,enabled:false,updatedAt:0,rows:[],code:UNAVAILABLE};}
 }
 private async changeClasses(change:()=>Promise<void>):Promise<ClassResult>{
  try{await change();this.changed();return {code:null};}
  catch(error){
   const code=error instanceof Error?error.message:UNAVAILABLE;
   return {code:['CONFLICT','INVALID','FETCH_FAILED'].includes(code)?code:UNAVAILABLE};
  }
 }
 @Remote
 async saveModelClass(edit:ClassEdit):Promise<ClassResult>{
  return this.changeClasses(()=>this.classes.save(edit.provider,edit.id,edit.tags,edit.revision));
 }
 @Remote
 async toggleModelFilter(enabled:boolean,revision:number):Promise<ClassResult>{
  return this.changeClasses(()=>this.classes.toggle(enabled,revision));
 }
 @Remote
 async refreshModelClasses():Promise<ClassResult>{
  return this.changeClasses(()=>this.classes.refresh());
 }

 // A missing profile cannot supply overrides or catalog hints. Keep exact built-in rules;
 // never infer eligibility from picker visibility, display names or missing chat fields.
 private async specialtyLookup(){
  const classify=await this.classes.read().then(classifier,()=> (route:Route)=>classifyModelDecision(route,[],null,false));
  return (provider:string,id:string)=>classify({provider,id,name:id,providerName:provider}).specialty;
 }

 @Remote
 async modelSourceProviders():Promise<ModelSourceProvider[]>{return modelSourceProviders(this.ctx);}
 @Remote
 async modelSources(provider:string):Promise<ModelDiscoveryReport>{
  const report=await modelDiscoveryReport(this.ctx,{provider},AbortSignal.any([this.lifetime.signal,AbortSignal.timeout(15000)]));
  if(report.rows.length){
   const specialty=await this.specialtyLookup();
   for(const row of report.rows){
    const task=specialty(provider,row.id);if(task)row.specialty=task;
   }
  }
  return report;
 }
 @Remote
 async modelQuota(provider:string,action:string):Promise<QuotaView>{return this.quotas.access(provider,action);}
 @Remote
 async modelAdvice(request:AdviceRequest):Promise<AdviceReport>{return this.advise(request);}

 private async advise(request:AdviceRequest,allowed?:AllowedRoute[],signal?:AbortSignal):Promise<AdviceReport>{
  if(!validAdvice(request))return {code:'INVALID_REQUEST',rows:[]};
  const llm=this.ctx.get('llm' as never) as {listProviders():{id:string}[];listModels(p:string):Promise<{id:string}[]>;resolveModelInfo(p:string,m:string,s?:AbortSignal):Promise<{context?:{contextWindow?:number};inputModalities?:string[];reasoning?:{efforts?:unknown[]}}> }|undefined;
  if(!llm)return {code:UNAVAILABLE,rows:[]};
  const gen=this.generation;
  const classes=await this.modelClasses([]);
  const tags=new Map(classes.rows.map(r=>[routeId(r),r]));
  const local=classRoutes(this.ctx,[]);
  const candidates:AdviceCandidate[]=[];
  const snapshots=new Map<string,QuotaView>();
  const registered=allowed?new Set(llm.listProviders().map(p=>p.id)):null;
  const routes=allowed??local.map(({route})=>({provider:route.provider,model:route.id}));
  const pools=new Set<string>();
  for(const {provider,model:id} of routes){
   if((request.provider&&provider!==request.provider)||(request.model&&id!==request.model)||registered&&!registered.has(provider))continue;
   if(signal?.aborted||this.lifetime.signal.aborted)return {code:UNAVAILABLE,rows:[]};
   const key=routeId({provider,id});const tag=tags.get(key);const saved=local.find(x=>routeId(x.route)===key)?.local;
   let context=typeof saved?.contextWindow==='number'?saved.contextWindow:null;
   const tasks=[...tag?.tasks??[]];let inputs=[...tag?.inputs??[]];
   if(allowed){
    try{
     const info=await llm.resolveModelInfo(provider,id,signal);
     if(!info)continue;
     context=info.context?.contextWindow??context;
     if(tag?.source!=='manual'&&Array.isArray(info.inputModalities))inputs=info.inputModalities;
     if(tag?.source!=='manual'&&info.reasoning?.efforts?.length&&!tasks.includes('reasoning'))tasks.push('reasoning');
    }catch{continue;}
   }
   candidates.push({provider,id,context,tasks,inputs,chat:tag?.chat??'unknown',tools:null});
   pools.add(provider);
  }
  for(const provider of pools){
   if(signal?.aborted||this.lifetime.signal.aborted||gen!==this.generation)return {code:'ROUTES_CHANGED',rows:[]};
   const snapshot=await this.quotas.access(provider,allowed?'read':'snapshot');
   if(snapshot.connected)snapshots.set(provider,snapshot);
  }
  if(gen!==this.generation||this.lifetime.signal.aborted)return {code:'ROUTES_CHANGED',rows:[]};
  const rows=rankModels(candidates,snapshots,request);
  return {rows:rows.slice(0,allowed?12:100),code:rows.length?null:'NO_MATCH'};
 }

 @Remote
 async modelPlusCatalog():Promise<PlusCatalog>{
  const settings=settingsOf(this.ctx);
  if(settings===null)return {revision:0,providers:[],code:UNAVAILABLE};
  const descriptor=readDescriptor(settings,this.ctx);
  if(descriptor===null)return {revision:0,providers:[],code:UNAVAILABLE};
  try{return buildCatalog(descriptor);}
  catch{return {revision:descriptor.revision,providers:[],code:UNAVAILABLE};}
 }

 private async installedModels(provider:string,signal:AbortSignal):Promise<unknown[]>{
  const service=this.ctx.get('llm' as never) as {discoverModels?:(ns:string,request:{provider:string},signal:AbortSignal)=>Promise<unknown[]>}|undefined;
  if(!service?.discoverModels)return [];
  try{const rows=await service.discoverModels(SETTINGS_NAMESPACE,{provider},signal);return Array.isArray(rows)?rows:[];}
  catch{return []; /* No installed catalog. Continue only with exact public matches. */}
 }

 // Only an installed provider without a saved model list inherits the full official catalog.
 private async fillEntries(doc:SavedSettings,only?:string):Promise<PlusProviderEntry[]>{
  const ids=new Set([...doc.routes.keys()].filter(id=>!only||id===only));
  const entries=indexSavedProviders({...doc,declared:ids});
  for(const id of ids){
   const route=doc.routes.get(id)!;const saved=providersOf(doc.user)[id];const value=providersOf(doc.value)[id];
   if(route.declared!==false||!isRecord(saved)||!isRecord(value))continue;
   if(Array.isArray(value.models)&&value.models.length)continue;
   const overrides=isRecord(value.modelOverrides)?value.modelOverrides:{};
   const catalog=await this.installedModels(id,this.lifetime.signal);
   const models:PlusModelEntry[]=[];
   for(const item of catalog){
    if(!isRecord(item)||typeof item.id!=='string'||!item.id||Object.hasOwn(Object.prototype,item.id))continue;
    const fields=overrides[item.id];const effective=isRecord(fields)?{...fields}:{};
    const local=isRecord(saved.modelOverrides)?saved.modelOverrides[item.id]:undefined;
    for(const key of FIELD_KEYS)if(!(isRecord(local)&&Object.hasOwn(local,key))&&!fieldOccupied(key,effective[key]))delete effective[key];
    models.push({id:item.id,name:typeof item.name==='string'?item.name:item.id,index:-1,effective,installed:item});
   }
   const explicit=entries.find(p=>p.id===id);
   if(explicit)explicit.models=models;else entries.push({id,name:id,api:'',models});
  }
  return entries;
 }

 @Remote
 async modelFillCatalog():Promise<PlusCatalog>{
  const settings=settingsOf(this.ctx);const doc=settings&&readDescriptor(settings,this.ctx);
  if(doc)try{
   const catalog=buildCatalog(doc,await this.fillEntries(doc));
   const specialty=await this.specialtyLookup();
   for(const provider of catalog.providers)for(const model of provider.models){
    const task=specialty(provider.id,model.id);if(task)model.specialty=task;
   }
   return catalog;
  }catch{/* A mismatched profile cannot be edited safely. */}
  return {revision:0,providers:[],code:UNAVAILABLE};
 }

 @Remote
 async modelFill(provider:string,id:string,revision:number):Promise<FillResult>{
  const fail=(code:string):FillResult=>({...receiptOf(code),fields:[]});
  if(!provider||!id||!Number.isSafeInteger(revision))return fail(INVALID_SELECTION);
  const settings=settingsOf(this.ctx);if(!settings)return fail(UNAVAILABLE);
  const doc=readDescriptor(settings,this.ctx);if(!doc)return fail(UNAVAILABLE);
  if(doc.revision!==revision)return fail(SETTINGS_CONFLICT);
  const route=doc.routes.get(provider);const profile=providersOf(doc.value)[provider];
  if(!route||!isRecord(profile))return fail(INVALID_SELECTION);
  let matches:PlusModelEntry[];
  try{matches=(await this.fillEntries(doc,provider)).flatMap(p=>p.models).filter(m=>m.id===id);}catch{return fail(UNAVAILABLE);}
  if(matches.length!==1)return fail(INVALID_SELECTION);
  const generation=this.generation;
  if((await this.specialtyLookup())(provider,id))return fail('NOT_APPLICABLE');
  const model=matches[0]!;const empty=FIELD_KEYS.filter(k=>model.effective[k]===undefined);
  if(!empty.length)return fail('NO_FIELDS');
  const signal=AbortSignal.any([this.lifetime.signal,AbortSignal.timeout(25000)]);
  const response=await upstreamModel(route,profile,id,async ref=>(await this.ctx.get('credentials')?.resolve(credentialRef(ref)))?.value,AbortSignal.any([signal,AbortSignal.timeout(15000)]));
  if(response.code)return fail(response.code);
  const resolved=await fillFields({route,id,saved:model.effective,empty,upstream:response,signal,catalog:this.publicCatalog,
   installed:async()=>{
    if(model.installed)return [model.installed];
    const owner=route.declared?response.owner:provider;
    return owner&&doc.routes.get(owner)?.declared===false?this.installedModels(owner,signal):[];
   },
  });
  if(generation!==this.generation&&(await this.specialtyLookup())(provider,id))return fail('NOT_APPLICABLE');
  const current=readDescriptor(settings,this.ctx);
  if(signal.aborted)return fail('ABORTED');
  if(!current||current.revision!==revision||!isDeepStrictEqual(current.value,doc.value))return fail(SETTINGS_CONFLICT);
  const keys=empty.filter(k=>resolved.fields[k]!==undefined);if(!keys.length)return fail('NO_FIELDS');
  const patch=Object.fromEntries(keys.map(k=>[k,resolved.fields[k]]));
  const path=['providers',provider];
  let ops:SettingsPathOp[];
  if(model.index>=0){
   ops=keys.map(key=>({op:'set',path:[...path,'models',String(model.index),key],value:patch[key]}));
  }else{
   const overrides=isRecord(profile.modelOverrides)?profile.modelOverrides:{};
   const own=providersOf(doc.user)[provider];const local=isRecord(own)&&isRecord(own.modelOverrides)?own.modelOverrides:null;
   if(Object.hasOwn(overrides,id)&&(!local||!Object.hasOwn(local,id)))return fail('INHERITED');
   if(local&&Object.hasOwn(local,id))ops=keys.map(key=>({op:'set',path:[...path,'modelOverrides',id,key],value:patch[key]}));
   else if(local)ops=[{op:'set',path:[...path,'modelOverrides',id],value:patch}];
   else if(!Object.keys(overrides).length)ops=[{op:'set',path:[...path,'modelOverrides'],value:{[id]:patch}}];
   else return fail('INHERITED');
  }
  const receipt=await this.commit(settings,doc,ops,keys.length);
  return {...receipt,fields:receipt.code?[]:modelPlusFields(patch).map(field=>({...field,source:resolved.sources[field.key]!}))};
 }

 @Remote
 async modelPlusApply(request:PlusRequest):Promise<PlusReceipt>{
  const normalized=normalizeRequest(request);
  if(normalized===null)return receiptOf(INVALID_SELECTION);
  const settings=settingsOf(this.ctx);
  if(settings===null)return receiptOf(UNAVAILABLE);
  const descriptor=readDescriptor(settings,this.ctx);
  if(descriptor===null)return receiptOf(UNAVAILABLE);
  if(descriptor.revision!==normalized.revision)return receiptOf(SETTINGS_CONFLICT);
  let plan:ApplyPlan|null;
  try{plan=planApply(descriptor,normalized);}catch{plan=null;}
  if(plan===null)return receiptOf(INVALID_SELECTION);
  if(plan.ops.length===0)return {code:null,token:null,changed:0};
  return this.commit(settings,descriptor,plan.ops,plan.ops.length);
 }

 private async commit(settings:ModelPlusSettings,descriptor:SavedSettings,ops:SettingsPathOp[],count:number):Promise<PlusReceipt>{
  const before=structuredClone(descriptor.value);
  try{await settings.mutate(SETTINGS_NAMESPACE,ops,descriptor.revision);}
  catch(error){
   if((error as {code?:unknown})?.code===SETTINGS_CONFLICT)return receiptOf(SETTINGS_CONFLICT);
   return receiptOf(NOT_CONFIRMED);
  }
  const after=readDescriptor(settings,this.ctx);
  if(after===null||after.revision===descriptor.revision)return receiptOf(NOT_CONFIRMED);
  let confirmed=false;
  try{confirmed=matchesWrite(descriptor,after,ops);}catch{confirmed=false;}
  if(!confirmed)return receiptOf(NOT_CONFIRMED);
  const token=randomUUID();
  this.rememberUndo(token,{revision:after.revision,before,after:structuredClone(after.value),paths:ops.map(op=>op.path),count});
  return {code:null,token,changed:count};
 }

 @Remote
 async modelPlusUndo(token:string):Promise<PlusReceipt>{
  if(typeof token!=='string'||token.length===0)return receiptOf(INVALID_SELECTION);
  const record=this.undoTokens.get(token);
  if(record===undefined)return receiptOf(INVALID_SELECTION);
  const settings=settingsOf(this.ctx);
  if(settings===null)return receiptOf(UNAVAILABLE);
  const descriptor=readDescriptor(settings,this.ctx);
  if(descriptor===null)return receiptOf(UNAVAILABLE);
  if(descriptor.revision!==record.revision)return receiptOf(SETTINGS_CONFLICT);
  if(!isDeepStrictEqual(descriptor.value,record.after))return receiptOf(SETTINGS_CONFLICT);
  const ops:SettingsPathOp[]=record.paths.map(path=>({op:'unset',path}));
  try{await settings.mutate(SETTINGS_NAMESPACE,ops,record.revision);}
  catch(error){
   if((error as {code?:unknown})?.code===SETTINGS_CONFLICT)return receiptOf(SETTINGS_CONFLICT);
   return receiptOf(NOT_CONFIRMED);
  }
  const after=readDescriptor(settings,this.ctx);
  if(after===null||!isDeepStrictEqual(after.value,record.before))return receiptOf(NOT_CONFIRMED);
  this.undoTokens.delete(token);
  const at=this.undoOrder.indexOf(token);
  if(at>=0)this.undoOrder.splice(at,1);
  return {code:null,token:null,changed:record.count};
 }

 private rememberUndo(token:string,record:UndoRecord):void{
  this.undoTokens.set(token,record);
  this.undoOrder.push(token);
  while(this.undoOrder.length>MAX_UNDO_TOKENS){
   const oldest=this.undoOrder.shift();
   if(oldest!==undefined)this.undoTokens.delete(oldest);
  }
 }
}
