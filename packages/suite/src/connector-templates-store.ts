/**
 * ADR-161: Explicit per-row third-party connector template binding store.
 *
 * File: `<profileDir>/.omnisurge/connector-templates.json`
 * - Stores ONLY explicit `{ templateId, templateVersion, boundAt }` bindings keyed by `rowId`.
 * - Never stores secrets, credentials, URLs, or server configs (single-owner: official `connectors` owns those).
 * - Atomic tmp+rename with backup rollback and disk-rechecked CAS (`expectedRevision`).
 * - Fail-closed `unreadable` state when the file exists but cannot be parsed or validated.
 */
import {copyFile,mkdir,readFile,rename,unlink,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {RemoteError} from '@deepseek-ai/dsh-typert-protocol';
import type {} from '@deepseek-ai/dsh-typert-protocol/types';
import {CONNECTOR_TEMPLATES,findConnectorTemplate,isConnectorTemplateCreatable} from './connector-templates.js';
import {failureOf} from './mcp-purpose.js';
import type {
 ConnectorTemplateBinding,
 ConnectorTemplateSpec,
 ConnectorTemplateUnreadable,
 ConnectorTemplatesSnapshot,
 ConnectorTemplatesWriteFailureDetail,
 ConnectorTemplatesWriteResult,
} from './types.js';

declare module '@deepseek-ai/dsh-typert-protocol/types' {
 interface RemoteErrorDetailsMap {
  'connector-templates/conflict':{};
  'connector-templates/invalid':{};
  'connector-templates/unavailable':{};
  'connector-templates/write-failed':ConnectorTemplatesWriteFailureDetail;
 }
}

export const CONNECTOR_TEMPLATES_DIRECTORY='.omnisurge';
export const CONNECTOR_TEMPLATES_FILE_NAME='connector-templates.json';
export const CONNECTOR_TEMPLATES_VERSION=1;
const RAW_LIMIT=2000;
const ROW_ID_MAX_LEN=128;
const CONTROL_CHARS=/[\u0000-\u001f\u007f-\u009f]/u;

let uniqueCounter=0;
function uniqueName(path:string,kind:'tmp'|'backup'):string{
 return path+'.omnisurge-'+String(process.pid)+'-'+String(uniqueCounter++)+'-'+Math.random().toString(36).slice(2,8)+'.'+kind;
}

const codeOf=(error:unknown):string|undefined=>(error as NodeJS.ErrnoException|undefined)?.code;
const excerpt=(text:string):string=>text.length<=RAW_LIMIT?text:text.slice(0,RAW_LIMIT);

export interface ConnectorTemplatesState {
 revision:number;
 bindings:Record<string,ConnectorTemplateBinding>;
 unreadable?:ConnectorTemplateUnreadable;
}

export interface ConnectorTemplatesStore {
 load():Promise<void>;
 snapshot():ConnectorTemplatesSnapshot;
 bind(input:{rowId:string;templateId:string;expectedRevision:number}):Promise<ConnectorTemplatesWriteResult>;
 unbind(input:{rowId:string;expectedRevision:number}):Promise<ConnectorTemplatesWriteResult>;
 unbindIfPresent(rowId:string):Promise<boolean>;
}

export interface ConnectorTemplatesStoreDeps {
 profileDir:()=>string|null;
 catalog?:readonly ConnectorTemplateSpec[];
 now?:()=>string;
}

const conflict=()=>new RemoteError('connector-templates/conflict','CONNECTOR_TEMPLATES_CONFLICT: connector template bindings changed since they were read',{});
const invalid=(detail:string)=>new RemoteError('connector-templates/invalid','CONNECTOR_TEMPLATES_INVALID: '+detail,{});
export const connectorTemplatesUnavailable=()=>new RemoteError('connector-templates/unavailable','CONNECTOR_TEMPLATES_UNAVAILABLE: connector template bindings cannot be written in this state',{});
const failed=(step:ConnectorTemplatesWriteFailureDetail['step'],detail:string,error?:unknown):RemoteError=>{
 const cause=failureOf(error);
 return new RemoteError('connector-templates/write-failed','CONNECTOR_TEMPLATES_WRITE_FAILED: '+detail,{
  step,
  code:cause.code,
  message:error===undefined?detail:cause.message,
 });
};

export function connectorTemplatesFilePath(profileDir:string):string{
 return join(profileDir,CONNECTOR_TEMPLATES_DIRECTORY,CONNECTOR_TEMPLATES_FILE_NAME);
}

function isValidRowId(value:unknown):value is string{
 return typeof value==='string'&&value.trim().length>0&&value===value.trim()&&value.length<=ROW_ID_MAX_LEN&&!CONTROL_CHARS.test(value);
}

function isValidBinding(value:unknown):value is ConnectorTemplateBinding{
 if(value===null||typeof value!=='object'||Array.isArray(value))return false;
 const record=value as Record<string,unknown>;
 return typeof record.templateId==='string'
  &&record.templateId.trim().length>0
  &&record.templateId===record.templateId.trim()
  &&!CONTROL_CHARS.test(record.templateId)
  &&typeof record.templateVersion==='number'
  &&Number.isSafeInteger(record.templateVersion)
  &&record.templateVersion>=1
  &&typeof record.boundAt==='string'
  &&record.boundAt.length>0;
}

export function parseConnectorTemplatesFile(text:string):ConnectorTemplatesState|{unreadable:ConnectorTemplateUnreadable}{
 let parsed:unknown;
 try{parsed=JSON.parse(text);}catch{return {unreadable:{code:'bad-json',raw:excerpt(text)}};}
 if(parsed===null||typeof parsed!=='object'||Array.isArray(parsed))return {unreadable:{code:'bad-shape',raw:excerpt(text)}};
 const record=parsed as Record<string,unknown>;
 if(typeof record.version!=='number'||!Number.isSafeInteger(record.version))return {unreadable:{code:'bad-shape',raw:excerpt(text)}};
 if(record.version!==CONNECTOR_TEMPLATES_VERSION)return {unreadable:{code:'version-unknown',raw:excerpt(text)}};
 if(typeof record.revision!=='number'||!Number.isSafeInteger(record.revision)||record.revision<0)return {unreadable:{code:'bad-shape',raw:excerpt(text)}};
 const rawBindings=record.bindings;
 if(rawBindings===null||typeof rawBindings!=='object'||Array.isArray(rawBindings))return {unreadable:{code:'bad-shape',raw:excerpt(text)}};
 const bindings:Record<string,ConnectorTemplateBinding>={};
 for(const [key,value] of Object.entries(rawBindings as Record<string,unknown>)){
  if(!isValidRowId(key)||!isValidBinding(value))return {unreadable:{code:'bad-shape',raw:excerpt(text)}};
  bindings[key]={templateId:value.templateId,templateVersion:value.templateVersion,boundAt:value.boundAt};
 }
 return {revision:record.revision,bindings};
}

export function serializeConnectorTemplatesFile(state:ConnectorTemplatesState):string{
 return JSON.stringify({version:CONNECTOR_TEMPLATES_VERSION,revision:state.revision,bindings:state.bindings},null,2)+'\n';
}

export async function readConnectorTemplatesFile(path:string):Promise<ConnectorTemplatesState>{
 let text:string;
 try{text=await readFile(path,'utf8');}
 catch(error){
  if(codeOf(error)==='ENOENT')return {revision:0,bindings:{}};
  return {revision:0,bindings:{},unreadable:{code:'read-failed',raw:excerpt(String(codeOf(error)??'unreadable'))}};
 }
 const parsed=parseConnectorTemplatesFile(text);
 return 'unreadable' in parsed?{revision:0,bindings:{},unreadable:parsed.unreadable}:parsed;
}

async function restorePrevious(path:string,backup:string):Promise<boolean>{
 const previous=await readFile(backup,'utf8').catch(()=>null);
 const current=await readFile(path,'utf8').catch(()=>null);
 if(previous!==null&&current===previous){await unlink(backup).catch(()=>undefined);return true;}
 const restored=await copyFile(backup,path).then(()=>true,()=>false);
 if(restored)await unlink(backup).catch(()=>undefined);
 return restored;
}

async function writeAtomic(path:string,text:string):Promise<void>{
 await mkdir(dirname(path),{recursive:true});
 const backup=uniqueName(path,'backup');
 const temporary=uniqueName(path,'tmp');
 let had=false;
 try{await copyFile(path,backup);had=true;}
 catch(error){
  if(codeOf(error)!=='ENOENT'){
   await unlink(backup).catch(()=>undefined);
   throw failed('backup','the current connector template bindings could not be backed up',error);
  }
 }
 try{
  await writeFile(temporary,text,'utf8');
  await rename(temporary,path);
 }catch(error){
  await unlink(temporary).catch(()=>undefined);
  const kept=had&&!await restorePrevious(path,backup);
  if(error instanceof RemoteError)throw error;
  if(kept)throw failed('rename','the connector template bindings were not changed and the previous bytes could not be restored; kept at '+backup,error);
  throw failed('rename','the connector template bindings were not changed',error);
 }
 await unlink(backup).catch(()=>undefined);
}

function cloneBindings(bindings:Record<string,ConnectorTemplateBinding>):Record<string,ConnectorTemplateBinding>{
 const out:Record<string,ConnectorTemplateBinding>={};
 for(const [key,value] of Object.entries(bindings))out[key]={...value};
 return out;
}

export function createConnectorTemplatesStore(deps:ConnectorTemplatesStoreDeps):ConnectorTemplatesStore{
 const catalog=deps.catalog??CONNECTOR_TEMPLATES;
 const now=deps.now??(()=>new Date().toISOString());
 let state:ConnectorTemplatesState={revision:0,bindings:{}};
 let ready:Promise<void>|null=null;
 let settled=false;

 const notLoaded=():ConnectorTemplatesState=>({revision:0,bindings:{},unreadable:{code:'read-failed',raw:'not-loaded'}});
 const current=():ConnectorTemplatesState=>settled?state:notLoaded();
 const pathOf=():string|null=>{
  const dir=deps.profileDir();
  return typeof dir==='string'&&dir.length>0?connectorTemplatesFilePath(dir):null;
 };

 const load=async():Promise<void>=>{
  if(ready!==null)return ready;
  ready=(async()=>{
   try{
    const target=pathOf();
    if(target===null){state={revision:0,bindings:{},unreadable:{code:'read-failed',raw:'no-profile'}};return;}
    state=await readConnectorTemplatesFile(target);
   }catch(error){
    state={revision:0,bindings:{},unreadable:{code:'read-failed',raw:excerpt(String(codeOf(error)??'unreadable'))}};
   }finally{settled=true;}
  })();
  return ready;
 };

 let queue:Promise<unknown>=Promise.resolve();
 const serialized=<T>(work:()=>Promise<T>):Promise<T>=>{
  const run=queue.then(work,work);
  queue=run.then(()=>undefined,()=>undefined);
  return run;
 };

 const commitIfUnchanged=async(path:string,next:ConnectorTemplatesState,base:number):Promise<void>=>{
  const fresh=await readConnectorTemplatesFile(path);
  if(fresh.unreadable!==undefined){state=fresh;throw conflict();}
  if(fresh.revision!==base){state=fresh;throw conflict();}
  await writeAtomic(path,serializeConnectorTemplatesFile(next));
  state=next;
 };

 return {
  load,
  snapshot():ConnectorTemplatesSnapshot{
   const truth=current();
   const view:ConnectorTemplatesSnapshot={revision:truth.revision,bindings:cloneBindings(truth.bindings)};
   if(truth.unreadable!==undefined)return {...view,unreadable:truth.unreadable};
   return view;
  },
  async bind(input):Promise<ConnectorTemplatesWriteResult>{
   await load();
   return serialized(async()=>{
    const path=pathOf();
    if(path===null||state.unreadable!==undefined)throw connectorTemplatesUnavailable();
    if(!Number.isSafeInteger(input?.expectedRevision)||input.expectedRevision!==state.revision)throw conflict();
    if(!isValidRowId(input?.rowId))throw invalid('rowId must be a non-empty string without control characters');
    if(typeof input?.templateId!=='string'||input.templateId.trim().length===0)throw invalid('templateId must be a non-empty string');
    const spec=findConnectorTemplate(input.templateId,catalog);
    if(!isConnectorTemplateCreatable(spec)||spec===undefined){
     throw invalid(spec===undefined?'unknown templateId: '+input.templateId:'retired template cannot be bound: '+input.templateId);
    }
    const bindings=cloneBindings(state.bindings);
    bindings[input.rowId]={templateId:spec.id,templateVersion:spec.version,boundAt:now()};
    const next:ConnectorTemplatesState={revision:state.revision+1,bindings};
    await commitIfUnchanged(path,next,state.revision);
    return {revision:next.revision,bindings:cloneBindings(next.bindings)};
   });
  },
  async unbind(input):Promise<ConnectorTemplatesWriteResult>{
   await load();
   return serialized(async()=>{
    const path=pathOf();
    if(path===null||state.unreadable!==undefined)throw connectorTemplatesUnavailable();
    if(!Number.isSafeInteger(input?.expectedRevision)||input.expectedRevision!==state.revision)throw conflict();
    if(!isValidRowId(input?.rowId))throw invalid('rowId must be a non-empty string without control characters');
    const bindings=cloneBindings(state.bindings);
    const had=Object.prototype.hasOwnProperty.call(bindings,input.rowId);
    if(!had)return {revision:state.revision,bindings};
    delete bindings[input.rowId];
    const next:ConnectorTemplatesState={revision:state.revision+1,bindings};
    await commitIfUnchanged(path,next,state.revision);
    return {revision:next.revision,bindings:cloneBindings(next.bindings)};
   });
  },
  async unbindIfPresent(rowId):Promise<boolean>{
   await load();
   return serialized(async()=>{
    const path=pathOf();
    if(path===null||state.unreadable!==undefined||!isValidRowId(rowId))return false;
    const fresh=await readConnectorTemplatesFile(path);
    if(fresh.unreadable!==undefined)return false;
    state=fresh;
    if(!Object.prototype.hasOwnProperty.call(fresh.bindings,rowId))return false;
    const bindings=cloneBindings(fresh.bindings);
    delete bindings[rowId];
    const next:ConnectorTemplatesState={revision:fresh.revision+1,bindings};
    await commitIfUnchanged(path,next,fresh.revision);
    return true;
   });
  },
 };
}
