import type {Context} from '@deepseek-ai/cordis';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {resolveSessionApprovalGate} from './approval-policy.js';
import type {ComponentSetStatus,UpgradeResult,UpgradeStatus} from './types.js';
import type {OcrImageAttachment} from './ocr-types.js';
import type {
 EnvironmentNoteDeleteResult,
 EnvironmentNoteDraft,
 EnvironmentNoteEntry,
 EnvironmentNoteKind,
 EnvironmentNotePreviewResult,
 EnvironmentNoteReadFilter,
 EnvironmentNoteReadResult,
 EnvironmentNoteRememberResult,
 EnvironmentNoteStatus,
 EnvironmentNoteWritableKind,
} from './environment-notes-types.js';
import type {
 validateEnvironmentNoteDraft as ValidateEnvironmentNoteDraftFn,
 buildEnvironmentNoteId as BuildEnvironmentNoteIdFn,
} from './environment-notes.js';

/** The agent-facing adapter of the one canonical inventory. It holds no state and no mutation path: a
 * declared module ships inside the Suite package, so there is nothing to install, upgrade or deselect
 * per module, and the only row action left is the official plugin-page switch. */
export interface ComponentToolOwner {
 componentsStatus:()=>Promise<ComponentSetStatus>;
}
export interface UpgradeToolOwner {
 upgradeStatus:()=>Promise<UpgradeStatus>;
 upgradeSuite:(expectedVersion:string,signal?:AbortSignal)=>Promise<UpgradeResult>;
}

/** Agent-facing owner for ADR-119 / ADR-129 Environment Notes 2.0 (pre-approval gate + structured write + bounded read). */
export interface EnvironmentToolOwner {
 remember:(draft:EnvironmentNoteDraft)=>Promise<EnvironmentNoteRememberResult>;
 read:(filter:EnvironmentNoteReadFilter,agent?:unknown)=>Promise<EnvironmentNoteReadResult>;
 validateRemember?:(draft:EnvironmentNoteDraft)=>Promise<EnvironmentNotePreviewResult>;
 previewDelete?:(id:string)=>Promise<EnvironmentNotePreviewResult>;
 remove?:(id:string,expectedFingerprint?:string)=>Promise<EnvironmentNoteDeleteResult>;
}

const ENVIRONMENT_NOTE_POLICY_ERROR_NAME='EnvironmentNotePolicyError';
const DEFAULT_MAX_SESSION_NOTE_DELETES=20;

interface NoteLimits {
 maxSessionNoteApprovals:number;
 maxSessionNoteRejections:number;
 maxTurnNoteApprovals:number;
 maxSessionNoteDeletes?:number;
}

interface EnvNotesModule {
 validateEnvironmentNoteDraft:typeof ValidateEnvironmentNoteDraftFn;
 buildEnvironmentNoteId:typeof BuildEnvironmentNoteIdFn;
}

let cachedLimitsPromise:Promise<NoteLimits>|null=null;
function loadNoteLimits():Promise<NoteLimits>{
 if(!cachedLimitsPromise){
  cachedLimitsPromise=(import('./limits.json',{with:{type:'json'}}) as Promise<{default:NoteLimits}>).then(mod=>mod.default);
 }
 return cachedLimitsPromise;
}

let cachedNotesModulePromise:Promise<EnvNotesModule>|null=null;
function loadEnvNotesModule():Promise<EnvNotesModule>{
 if(!cachedNotesModulePromise){
  cachedNotesModulePromise=(async()=>{
   try{
    return await import('./environment-notes.js');
   }catch{
    const tsUrl=new URL(['.','environment-notes.ts'].join('/'),import.meta.url).href;
    return (await import(tsUrl)) as EnvNotesModule;
   }
  })();
 }
 return cachedNotesModulePromise;
}

const WRITABLE_KIND_SET=new Set<EnvironmentNoteWritableKind>(['cli','path','convention','project']);

const REMEMBER_ALLOWED_KEYS=new Set([
 'previousId',
 'kind',
 'name',
 'summary',
 'scope',
 'status',
 'pinned',
 'body',
 'purpose',
 'command',
 'use',
 'caveat',
 'path',
 'rule',
 'projectKey',
 'pointer',
]);

const REMEMBER_FIELD_KEYS=[
 'purpose',
 'command',
 'use',
 'caveat',
 'path',
 'rule',
 'projectKey',
 'pointer',
] as const;

const READ_ALLOWED_KEYS=new Set(['id','kind','scope','status','query','limit']);
const DELETE_ALLOWED_KEYS=new Set(['id','reason']);
const BIDI_AND_ZERO_WIDTH_RE=/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
const CONTROL_AND_BREAK_RE=/[\u0000-\u001f\u007f-\u009f]+/gu;
const HAS_CONTROL_RE=/[\u0000-\u001f\u007f-\u009f]/u;

interface SessionApprovalState {
 approvedCount:number;
 reservedApprovals:number;
 rejectedCount:number;
 rejectedTargets:Set<string>;
 approvedTurns:Map<number,number>;
 reservedTurns:Map<number,number>;
}

interface DeleteQuotaState {
 deleteCount:number;
 reservedDeletes:number;
 rejectedCount:number;
 rejectedTargets:Set<string>;
}

interface PendingApproval {
 state:SessionApprovalState;
 targetKey:string;
 turnKey:number|null;
 draft:EnvironmentNoteDraft;
 reserved:boolean;
 consumed:boolean;
}

interface PendingDeleteApproval {
 state:DeleteQuotaState;
 entryId:string;
 expectedFingerprint?:string;
 maxDeletes:number;
 reserved:boolean;
 consumed:boolean;
}

interface AgentsServiceLike {
 turnBoundaryOf?:(session:unknown)=>{lastTurn?:unknown}|undefined;
}

const KIND_LABELS_ZH:Record<EnvironmentNoteKind,string>={
 server:'服务器',
 cli:'CLI',
 path:'路径',
 convention:'约定',
 project:'项目指针',
};

const KIND_LABELS_EN:Record<EnvironmentNoteKind,string>={
 server:'server',
 cli:'CLI',
 path:'path',
 convention:'convention',
 project:'project pointer',
};

function getOptionalService<T>(ctx:Context,name:string):T|undefined{
 const getter=(ctx as unknown as {get?:(serviceName:string)=>unknown}).get;
 return typeof getter==='function'?(getter.call(ctx,name) as T|undefined):undefined;
}

function isPlainRecord(value:unknown):value is Record<string,unknown>{
 return value!==null&&typeof value==='object'&&!Array.isArray(value);
}

type ParsedRememberArgs=
 | {ok:true;draft:EnvironmentNoteDraft}
 | {ok:false;code:string;reason:string};

function parseRememberArgs(args:unknown):ParsedRememberArgs{
 if(!isPlainRecord(args)){
  return {
   ok:false,
   code:'ENVIRONMENT_NOTE_INVALID',
   reason:'remember_environment arguments must be an object.',
  };
 }
 for(const key of Object.keys(args)){
  if(!REMEMBER_ALLOWED_KEYS.has(key)){
   return {
    ok:false,
    code:'ENVIRONMENT_NOTE_INVALID',
    reason:'remember_environment does not accept unexpected argument "'+key+'"',
   };
  }
 }
 if(args.kind==='server'){
  return {
   ok:false,
   code:'ENVIRONMENT_NOTE_SERVER_RETIRED',
   reason:'ENVIRONMENT_NOTE_SERVER_RETIRED: kind "server" is retired. Configure SSH servers in Capabilities & Connections -> SSH (能力与连接 → SSH), or use kind "path" or "convention" for machine-specific paths and rules.',
  };
 }
 if(typeof args.kind!=='string'||!WRITABLE_KIND_SET.has(args.kind as EnvironmentNoteWritableKind)){
  return {
   ok:false,
   code:'ENVIRONMENT_NOTE_INVALID',
   reason:'remember_environment kind must be one of cli, path, convention, project.',
  };
 }
 if(typeof args.name!=='string'||args.name.trim().length===0){
  return {
   ok:false,
   code:'ENVIRONMENT_NOTE_INVALID',
   reason:'remember_environment requires a non-empty name',
  };
 }
 if(typeof args.summary!=='string'||args.summary.trim().length===0){
  return {
   ok:false,
   code:'ENVIRONMENT_NOTE_INVALID',
   reason:'remember_environment requires a non-empty summary',
  };
 }

 const fields:Record<string,string>={};
 for(const key of REMEMBER_FIELD_KEYS){
  const value=args[key];
  if(value===undefined)continue;
  if(typeof value!=='string'){
   return {
    ok:false,
    code:'ENVIRONMENT_NOTE_INVALID_FIELDS',
    reason:'remember_environment field "'+key+'" must be a string.',
   };
  }
  fields[key]=value;
 }

 const kind=args.kind as EnvironmentNoteWritableKind;
 const name=args.name.trim();
 const summary=args.summary.trim();
 const projectKey=typeof fields.projectKey==='string'?fields.projectKey.trim():'';
 const scope=args.scope!==undefined
  ? (args.scope as string)
  : (kind==='project'&&projectKey.length>0?'project:'+projectKey:'global');

 const draft:EnvironmentNoteDraft={
  ...(args.previousId!==undefined?{previousId:args.previousId as string}:{}),
  kind,
  name,
  scope,
  ...(args.status!==undefined?{status:args.status as EnvironmentNoteStatus}:{}),
  ...(args.pinned!==undefined?{pinned:args.pinned as boolean}:{}),
  summary,
  fields,
  ...(args.body!==undefined?{body:args.body as string}:{}),
 };
 return {ok:true,draft};
}

function buildDisplayReason(entry:EnvironmentNoteEntry,isUpdate:boolean):{
 reason:string;
 displayReason:{en:string;zh:string};
}{
 const scopeZh=entry.scope==='global'?'全局':entry.scope.replace(/^project:/u,'项目:');
 const scopeEn=entry.scope;
 const actionZh=isUpdate?'更新':'新增';
 const actionEn=isUpdate?'update':'create';
 const zhLines=[
  `环境记录批准（${actionZh} · ${scopeZh} · ${KIND_LABELS_ZH[entry.kind]}）`,
  `名称: ${entry.name} (${entry.id})`,
  `摘要: ${entry.summary}`,
  `状态: ${entry.status==='active'?'活跃':'历史'}${entry.pinned?' · 置顶':''}`,
 ];
 const enLines=[
  `Environment note approval (${actionEn} · ${scopeEn} · ${KIND_LABELS_EN[entry.kind]})`,
  `Name: ${entry.name} (${entry.id})`,
  `Summary: ${entry.summary}`,
  `Status: ${entry.status}${entry.pinned?' · pinned':''}`,
 ];
 for(const [key,value] of Object.entries(entry.fields)){
  zhLines.push(`${key}: ${value}`);
  enLines.push(`${key}: ${value}`);
 }
 if(entry.body.length>0){
  zhLines.push(`正文: ${entry.body}`);
  enLines.push(`Body: ${entry.body}`);
 }
 return {
  reason:`Approve ${actionEn} of environment note ${entry.id}: ${entry.summary}`,
  displayReason:{
   en:enLines.join('\n'),
   zh:zhLines.join('\n'),
  },
 };
}

function sanitizeNotePromptText(raw:unknown):string{
 if(typeof raw!=='string'||raw.length===0)return '';
 return raw
  .replace(BIDI_AND_ZERO_WIDTH_RE,'')
  .replace(CONTROL_AND_BREAK_RE,' ')
  .replace(/ {2,}/gu,' ')
  .trim();
}

function nonEmptyNoteString(value:unknown):string|null{
 return typeof value==='string'&&value.trim().length>0?value.trim():null;
}

function readNoteParentSessionId(session:unknown):string|null{
 if(!session||typeof session!=='object')return null;
 const header=(session as {header?:unknown}).header;
 if(!header||typeof header!=='object')return null;
 return nonEmptyNoteString((header as Record<string,unknown>).parentSession);
}

type ParsedDeleteArgs=
 | {ok:true;id:string;reason?:string}
 | {ok:false;code:string;reason:string};

function parseDeleteArgs(args:unknown):ParsedDeleteArgs{
 if(!isPlainRecord(args)){
  return {
   ok:false,
   code:'ENVIRONMENT_NOTE_INVALID',
   reason:'environment_note_delete arguments must be an object.',
  };
 }
 for(const key of Object.keys(args)){
  if(!DELETE_ALLOWED_KEYS.has(key)){
   return {
    ok:false,
    code:'ENVIRONMENT_NOTE_INVALID',
    reason:'environment_note_delete does not accept unexpected argument "'+key+'"',
   };
  }
 }
 if(typeof args.id!=='string'||args.id.trim().length===0||args.id.trim().length>160||HAS_CONTROL_RE.test(args.id)){
  return {
   ok:false,
   code:'ENVIRONMENT_NOTE_INVALID',
   reason:'environment_note_delete requires a valid non-empty id.',
  };
 }
 if(args.reason!==undefined&&(typeof args.reason!=='string'||args.reason.length>200)){
  return {
   ok:false,
   code:'ENVIRONMENT_NOTE_INVALID',
   reason:'environment_note_delete reason must be a string up to 200 characters.',
  };
 }
 const cleanReason=typeof args.reason==='string'?sanitizeNotePromptText(args.reason):'';
 return {
  ok:true,
  id:args.id.trim(),
  ...(cleanReason.length>0?{reason:cleanReason}:{}),
 };
}

function buildDeleteDisplayReason(
 entry:EnvironmentNoteEntry,
 usedDeletes:number,
 maxDeletes:number,
 callerReason?:string,
):{reason:string;displayReason:{en:string;zh:string}}{
 const cleanId=sanitizeNotePromptText(entry.id);
 const cleanName=sanitizeNotePromptText(entry.name);
 const cleanSummary=sanitizeNotePromptText(entry.summary);
 const cleanScope=sanitizeNotePromptText(entry.scope);
 const scopeZh=cleanScope==='global'?'全局':cleanScope.replace(/^project:/u,'项目:');
 const zhLines=[
  `环境记录删除批准（${scopeZh} · ${KIND_LABELS_ZH[entry.kind]} · ${cleanId}）`,
  '警告：同意后将永久删除该环境笔记条目（不可恢复）',
  `名称: ${cleanName}`,
  `摘要: ${cleanSummary}`,
 ];
 const enLines=[
  `Environment note deletion approval (${cleanScope} · ${KIND_LABELS_EN[entry.kind]} · ${cleanId})`,
  'Warning: approving permanently deletes this environment note entry (irreversible)',
  `Name: ${cleanName}`,
  `Summary: ${cleanSummary}`,
 ];
 if(callerReason){
  zhLines.push(`说明: ${callerReason}`);
  enLines.push(`Reason: ${callerReason}`);
 }
 zhLines.push(`本会话已删/上限: ${String(usedDeletes)}/${String(maxDeletes)}`);
 enLines.push(`Session deletions used/limit: ${String(usedDeletes)}/${String(maxDeletes)}`);
 return {
  reason:`Approve deleting environment note ${cleanId} (${cleanName})`,
  displayReason:{
   en:enLines.join('\n'),
   zh:zhLines.join('\n'),
  },
 };
}

function denyPolicy(code:string,reason:string){
 return {
  kind:'deny' as const,
  reason,
  info:{name:ENVIRONMENT_NOTE_POLICY_ERROR_NAME,code},
 };
}

export function registerEnvironmentTool(ctx:Context,owner:EnvironmentToolOwner):()=>void{
 const sessionStatesByLeadId=new Map<string,SessionApprovalState>();
 const sessionStates=new WeakMap<object,SessionApprovalState>();
 const pendingApprovals=new WeakMap<object,PendingApproval>();
 const parentSessionById=new Map<string,string>();
 const deleteStatesByLeadId=new Map<string,DeleteQuotaState>();
 const deleteStatesByAgent=new WeakMap<object,DeleteQuotaState>();
 const pendingDeleteApprovals=new WeakMap<object,PendingDeleteApproval>();

 const createSessionApprovalState=():SessionApprovalState=>({
  approvedCount:0,
  reservedApprovals:0,
  rejectedCount:0,
  rejectedTargets:new Set(),
  approvedTurns:new Map(),
  reservedTurns:new Map(),
 });

 const releaseApprovalReservation=(pending:PendingApproval|undefined):void=>{
  if(!pending||!pending.reserved)return;
  pending.reserved=false;
  pending.state.reservedApprovals=Math.max(0,pending.state.reservedApprovals-1);
  if(pending.turnKey!==null){
   const current=pending.state.reservedTurns.get(pending.turnKey)??0;
   if(current<=1)pending.state.reservedTurns.delete(pending.turnKey);
   else pending.state.reservedTurns.set(pending.turnKey,current-1);
  }
 };

 const lookupSessionById=(sessionId:string):unknown=>{
  const agents=getOptionalService<{get?:(id:string)=>{session?:unknown}|undefined}>(ctx,'agents');
  const fromAgent=typeof agents?.get==='function'?agents.get(sessionId)?.session:undefined;
  if(fromAgent&&typeof fromAgent==='object')return fromAgent;
  const sessions=getOptionalService<{get?:(id:string)=>unknown}>(ctx,'sessions');
  const fromSessions=typeof sessions?.get==='function'?sessions.get(sessionId):undefined;
  return fromSessions&&typeof fromSessions==='object'?fromSessions:undefined;
 };

 const resolveLeadSessionKey=(agent:unknown):string|null=>{
  if(!agent||typeof agent!=='object')return null;
  const session=(agent as {session?:unknown}).session;
  const sessionId=session&&typeof session==='object'?nonEmptyNoteString((session as Record<string,unknown>).id):null;
  if(sessionId===null)return null;
  const directParent=readNoteParentSessionId(session);
  if(directParent!==null&&directParent!==sessionId){
   parentSessionById.set(sessionId,directParent);
  }
  let current=sessionId;
  const visited=new Set<string>([current]);
  for(let depth=0;depth<64;depth+=1){
   let nextParent=parentSessionById.get(current)??null;
   if(nextParent===null){
    nextParent=readNoteParentSessionId(lookupSessionById(current));
    if(nextParent!==null&&nextParent!==current){
     parentSessionById.set(current,nextParent);
    }
   }
   if(nextParent===null||visited.has(nextParent))break;
   visited.add(nextParent);
   current=nextParent;
  }
  return current;
 };

 const getSessionState=(agent:object):SessionApprovalState=>{
  const leadKey=resolveLeadSessionKey(agent);
  if(leadKey!==null){
   let state=sessionStatesByLeadId.get(leadKey);
   if(!state){
    state=createSessionApprovalState();
    sessionStatesByLeadId.set(leadKey,state);
   }
   return state;
  }
  let state=sessionStates.get(agent);
  if(!state){
   state=createSessionApprovalState();
   sessionStates.set(agent,state);
  }
  return state;
 };

 const getDeleteQuotaState=(agent:object):DeleteQuotaState=>{
  const leadKey=resolveLeadSessionKey(agent);
  if(leadKey!==null){
   let state=deleteStatesByLeadId.get(leadKey);
   if(!state){
    state={deleteCount:0,reservedDeletes:0,rejectedCount:0,rejectedTargets:new Set()};
    deleteStatesByLeadId.set(leadKey,state);
   }
   return state;
  }
  let state=deleteStatesByAgent.get(agent);
  if(!state){
   state={deleteCount:0,reservedDeletes:0,rejectedCount:0,rejectedTargets:new Set()};
   deleteStatesByAgent.set(agent,state);
  }
  return state;
 };

 const releaseDeleteReservation=(pending:PendingDeleteApproval|undefined):void=>{
  if(!pending||!pending.reserved)return;
  pending.reserved=false;
  pending.state.reservedDeletes=Math.max(0,pending.state.reservedDeletes-1);
 };

 const stopPreExecute=ctx.on('tools/pre-execute',async(exec,next)=>{
  if(exec.name==='environment_note_delete'){
   const parsedDel=parseDeleteArgs(exec.arguments);
   if(!parsedDel.ok){
    return denyPolicy(parsedDel.code,parsedDel.reason);
   }
   if(typeof owner.remove!=='function'||typeof owner.previewDelete!=='function'){
    return denyPolicy(
     'ENVIRONMENT_NOTE_DELETE_UNAVAILABLE',
     'ENVIRONMENT_NOTE_DELETE_UNAVAILABLE: environment note deletion is not available in this context.',
    );
   }
   const preview=await owner.previewDelete(parsedDel.id);
   if(!preview.ok||!preview.entry){
    const code=preview.code??'ENVIRONMENT_NOTE_NOT_FOUND';
    return denyPolicy(code,preview.message??code);
   }
   const agent=exec.agent;
   if(!agent||typeof agent!=='object'){
    return denyPolicy(
     'ENVIRONMENT_NOTE_APPROVAL_UNAVAILABLE',
     'ENVIRONMENT_NOTE_APPROVAL_UNAVAILABLE: environment_note_delete requires an agent session for approval.',
    );
   }
   const noteLimits=await loadNoteLimits();
   const maxDeletes=noteLimits.maxSessionNoteDeletes??DEFAULT_MAX_SESSION_NOTE_DELETES;
   // Zero awaits from getDeleteQuotaState -> reservedDeletes += 1 so concurrent calls in a tree cannot overshoot maxDeletes.
   const deleteState=getDeleteQuotaState(agent);
   if(deleteState.deleteCount+deleteState.reservedDeletes>=maxDeletes){
    return denyPolicy(
     'ENVIRONMENT_NOTE_DELETE_QUOTA_EXCEEDED',
     `ENVIRONMENT_NOTE_DELETE_QUOTA_EXCEEDED: reached max ${maxDeletes} deleted environment notes in this session tree.`,
    );
   }
   if(deleteState.rejectedCount>=noteLimits.maxSessionNoteRejections){
    return denyPolicy(
     'ENVIRONMENT_NOTE_DELETE_REJECTED_LIMIT',
     `ENVIRONMENT_NOTE_DELETE_REJECTED_LIMIT: reached max ${noteLimits.maxSessionNoteRejections} user rejections for deleting environment notes in this session.`,
    );
   }
   if(deleteState.rejectedTargets.has(preview.entry.id)){
    return denyPolicy(
     'ENVIRONMENT_NOTE_DELETE_REJECTED_COOLDOWN',
     `ENVIRONMENT_NOTE_DELETE_REJECTED_COOLDOWN: user already rejected deleting "${preview.entry.id}" in this session.`,
    );
   }
   const session=(agent as {session?:unknown}).session;
   const approvalGate=resolveSessionApprovalGate(ctx,session);
   if(approvalGate.kind==='unavailable'){
    return denyPolicy(
     'ENVIRONMENT_NOTE_APPROVAL_UNAVAILABLE',
     'ENVIRONMENT_NOTE_APPROVAL_UNAVAILABLE: approval service or session is unavailable for environment_note_delete.',
    );
   }
   if(approvalGate.kind==='disabled'){
    return denyPolicy(
     'ENVIRONMENT_NOTE_APPROVAL_DISABLED',
     'ENVIRONMENT_NOTE_APPROVAL_DISABLED: session approval policy is "never", so environment_note_delete cannot prompt for confirmation.',
    );
   }
   deleteState.reservedDeletes+=1;
   pendingDeleteApprovals.set(exec,{
    state:deleteState,
    entryId:preview.entry.id,
    ...(typeof preview.fingerprint==='string'&&preview.fingerprint.length>0?{expectedFingerprint:preview.fingerprint}:{}),
    maxDeletes,
    reserved:true,
    consumed:false,
   });
   if(approvalGate.kind==='allow-full-access'){
    return {kind:'allow'};
   }
   const prompt=buildDeleteDisplayReason(preview.entry,deleteState.deleteCount,maxDeletes,parsedDel.reason);
   return {
    kind:'ask',
    reason:prompt.reason,
    displayReason:prompt.displayReason,
   };
  }
  if(exec.name!=='remember_environment'){
   return next();
  }

  // 1. 硬闸门优先：参数白名单 + validateRemember/draft 校验，任何错误直接 deny 且绝不弹窗。
  const parsed=parseRememberArgs(exec.arguments);
  if(!parsed.ok){
   return denyPolicy(parsed.code,parsed.reason);
  }
  const [noteLimits,notesMod]=await Promise.all([loadNoteLimits(),loadEnvNotesModule()]);
  const preview=owner.validateRemember
   ? await owner.validateRemember(parsed.draft)
   : await notesMod.validateEnvironmentNoteDraft(parsed.draft);
  if(!preview.ok){
   const code=preview.code??'ENVIRONMENT_NOTE_INVALID';
   return denyPolicy(code,preview.message??code);
  }

  const previewEntry:EnvironmentNoteEntry=preview.entry??{
   id:notesMod.buildEnvironmentNoteId(parsed.draft.scope??'global',parsed.draft.kind,parsed.draft.name),
   kind:parsed.draft.kind,
   name:parsed.draft.name,
   scope:parsed.draft.scope??'global',
   status:parsed.draft.status??'active',
   pinned:Boolean(parsed.draft.pinned),
   summary:parsed.draft.summary,
   fields:parsed.draft.fields,
   body:parsed.draft.body??'',
   format:'v2',
  };
  const targetKey=previewEntry.id;
  const isUpdate='isUpdate' in preview&&Boolean(preview.isUpdate);

  // 2. 检查审批上下文与会话/turn 配额、冷却（均零惩罚）。
  const agent=exec.agent;
  if(!agent||typeof agent!=='object'){
   return denyPolicy(
    'ENVIRONMENT_NOTE_APPROVAL_UNAVAILABLE',
    'ENVIRONMENT_NOTE_APPROVAL_UNAVAILABLE: remember_environment requires an agent session for approval.',
   );
  }

  const state=getSessionState(agent);
  const session=(agent as {session?:unknown}).session;
  const agentsService=getOptionalService<AgentsServiceLike>(ctx,'agents');
  const boundary=session!==undefined?agentsService?.turnBoundaryOf?.(session):undefined;
  const turnKey=typeof boundary?.lastTurn==='number'&&boundary.lastTurn>0?boundary.lastTurn:null;

  if(state.approvedCount+state.reservedApprovals>=noteLimits.maxSessionNoteApprovals){
   return denyPolicy(
    'ENVIRONMENT_NOTE_SESSION_APPROVAL_LIMIT',
    `ENVIRONMENT_NOTE_SESSION_APPROVAL_LIMIT: reached max ${noteLimits.maxSessionNoteApprovals} approved environment notes in this session.`,
   );
  }
  if(turnKey!==null&&(state.approvedTurns.get(turnKey)??0)+(state.reservedTurns.get(turnKey)??0)>=noteLimits.maxTurnNoteApprovals){
   return denyPolicy(
    'ENVIRONMENT_NOTE_TURN_LIMIT',
    `ENVIRONMENT_NOTE_TURN_LIMIT: at most ${noteLimits.maxTurnNoteApprovals} environment note may be saved per turn.`,
   );
  }
  if(state.rejectedCount>=noteLimits.maxSessionNoteRejections){
   return denyPolicy(
    'ENVIRONMENT_NOTE_SESSION_REJECTED_LIMIT',
    `ENVIRONMENT_NOTE_SESSION_REJECTED_LIMIT: reached max ${noteLimits.maxSessionNoteRejections} user rejections for environment notes in this session.`,
   );
  }
  if(state.rejectedTargets.has(targetKey)){
   return denyPolicy(
    'ENVIRONMENT_NOTE_REJECTED_COOLDOWN',
    `ENVIRONMENT_NOTE_REJECTED_COOLDOWN: user already rejected saving "${targetKey}" in this session.`,
   );
  }

  // 3. 审批服务与权限边界分界：仅已确认的非 auto 完全权限免弹窗放行；其余 policy='never' 零惩罚拒绝为 DISABLED。
  const approvalGate=resolveSessionApprovalGate(ctx,session);
  if(approvalGate.kind==='unavailable'){
   return denyPolicy(
    'ENVIRONMENT_NOTE_APPROVAL_UNAVAILABLE',
    'ENVIRONMENT_NOTE_APPROVAL_UNAVAILABLE: approval service or session is unavailable for remember_environment.',
   );
  }
  if(approvalGate.kind==='disabled'){
   return denyPolicy(
    'ENVIRONMENT_NOTE_APPROVAL_DISABLED',
    'ENVIRONMENT_NOTE_APPROVAL_DISABLED: session approval policy is "never", so environment notes cannot prompt for confirmation.',
   );
  }

  // 4. 记录本次挂起的 WeakMap 冻结快照与同步配额预占；完全权限直接 allow，交互模式构造双语审批浮窗。
  state.reservedApprovals+=1;
  if(turnKey!==null){
   state.reservedTurns.set(turnKey,(state.reservedTurns.get(turnKey)??0)+1);
  }
  pendingApprovals.set(exec,{
   state,
   targetKey,
   turnKey,
   draft:parsed.draft,
   reserved:true,
   consumed:false,
  });
  if(approvalGate.kind==='allow-full-access'){
   return {kind:'allow'};
  }
  const prompt=buildDisplayReason(previewEntry,isUpdate);
  return {
   kind:'ask',
   reason:prompt.reason,
   displayReason:prompt.displayReason,
  };
 },{prepend:true});

 const stopPostExecute=ctx.on('tools/post-execute',async(exec,result,next)=>{
  if(exec.name==='environment_note_delete'){
   const pending=pendingDeleteApprovals.get(exec);
   releaseDeleteReservation(pending);
   pendingDeleteApprovals.delete(exec);
   const code=result.isError?result.error?.info?.code:undefined;
   if(pending&&code==='APPROVAL_REJECTED'){
    pending.state.rejectedCount+=1;
    pending.state.rejectedTargets.add(pending.entryId);
   }
   return next();
  }
  if(exec.name!=='remember_environment'){
   return next();
  }
  const pending=pendingApprovals.get(exec);
  releaseApprovalReservation(pending);
  pendingApprovals.delete(exec);

  // 三路严格区分：仅用户在审批弹窗点击拒绝 (APPROVAL_REJECTED) 计入拒绝与冷却；CANCELLED/UNAVAILABLE 零惩罚。
  const code=result.isError?result.error?.info?.code:undefined;
  if(pending&&code==='APPROVAL_REJECTED'){
   pending.state.rejectedCount+=1;
   pending.state.rejectedTargets.add(pending.targetKey);
  }
  return next();
 },{prepend:true});

 const stopResult=ctx.on('tools/result',(exec)=>{
  if(exec.name==='environment_note_delete'){
   const pending=pendingDeleteApprovals.get(exec);
   releaseDeleteReservation(pending);
   pendingDeleteApprovals.delete(exec);
   return;
  }
  if(exec.name==='remember_environment'){
   const pending=pendingApprovals.get(exec);
   releaseApprovalReservation(pending);
   pendingApprovals.delete(exec);
  }
 });

 const stopRemember=ctx.tools.register(defineTool({
  name:'remember_environment',
  description:'Record one non-secret environment fact (cli, path, convention, project) into environment-notes; SSH servers belong in SSH settings. Secrets, logs, commit SHAs, test stats, timestamps rejected. User approval per note (max 3/session, 1/turn).',
  parameters:{
   previousId:{type:'string',description:'Existing note id to replace or rename.'},
   kind:{type:'string',enum:['cli','path','convention','project'],required:true,description:'Fact category (server retired; use SSH settings).'},
   name:{type:'string',required:true,description:'Single-line id (<=64 chars, no "[" or "]").'},
   summary:{type:'string',required:true,description:'Single-line index summary (<=120 chars) for system prompt.'},
   scope:{type:'string',description:"'global' (default for cli/path/convention) or 'project:<key>' (/^[a-z0-9][a-z0-9._-]{0,63}$/); 'project' defaults to 'project:<projectKey>'."},
   status:{type:'string',enum:['active','historical'],description:"Defaults to 'active'."},
   pinned:{type:'boolean',description:'Pin full note to system prompt (max 5 total) for always-needed facts.'},
   body:{type:'string',description:'Non-secret supplement (<=400 chars, <=8 lines). No logs, commits, or secrets.'},
   purpose:{type:'string',description:'[path] Purpose.'},
   command:{type:'string',description:'[cli] Command, alias, or wrapper.'},
   use:{type:'string',description:'[cli] Non-discoverable usage, env vars, or required cwd.'},
   caveat:{type:'string',description:'[cli] Caveat or incompatible version.'},
   path:{type:'string',description:'[path] Filesystem path.'},
   rule:{type:'string',description:'[convention] Working rule or constraint.'},
   projectKey:{type:'string',description:'[project] Normalized key (/^[a-z0-9][a-z0-9._-]{0,63}$/).'},
   pointer:{type:'string',description:'[project] Pointer to project docs.'},
  },
  output:{
   schema:{
    type:'object',
    additionalProperties:false,
    properties:{
     saved:{type:'boolean',required:true},
     code:{oneOf:[{type:'string'},{type:'null'}]},
     bytes:{type:'number',required:true},
     id:{type:'string'},
     message:{type:'string'},
    },
   },
   render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}],
  },
  timeoutMs:30000,
  isConcurrencySafe:()=>false,
  execute:async(_args,exec)=>{
   // 防绕过底线：必须经过 tools/pre-execute + 审批放行，禁止直接跳过审批写盘。
   const pending=exec&&typeof exec==='object'?pendingApprovals.get(exec):undefined;
   if(!pending||pending.consumed){
    return {
     saved:false,
     code:'ENVIRONMENT_NOTE_APPROVAL_REQUIRED',
     bytes:0,
     message:'ENVIRONMENT_NOTE_APPROVAL_REQUIRED: remember_environment requires pre-execute user approval before writing.',
    };
   }
   pending.consumed=true;

   try{
    const result=await owner.remember(pending.draft);
    if(result.saved){
     pending.state.approvedCount+=1;
     if(pending.turnKey!==null){
      pending.state.approvedTurns.set(pending.turnKey,(pending.state.approvedTurns.get(pending.turnKey)??0)+1);
     }
    }
    return {
     saved:result.saved,
     ...(result.code!==null?{code:result.code}:{}),
     bytes:result.bytes,
     ...(result.id!==undefined?{id:result.id}:{}),
     ...(result.message!==undefined?{message:result.message}:{}),
    };
   }finally{
    releaseApprovalReservation(pending);
   }
  },
 }));

 const stopRead=ctx.tools.register(defineTool({
  name:'environment_notes_read',
  description:'Read environment-notes entries filtered by id, kind, scope, status, query, and limit. Read-only, concurrency-safe.',
  parameters:{
   id:{type:'string',description:'Exact entry id (e.g. "global/convention/build-rule").'},
   kind:{type:'string',enum:['server','cli','path','convention','project'],description:'Category filter.'},
   scope:{type:'string',description:"'all', 'global', 'current' (global + active project), or 'project:<key>'."},
   status:{type:'string',enum:['active','historical','all'],description:"Defaults to 'active' unless id is set."},
   query:{type:'string',description:'Case-insensitive substring in summary, fields, and body.'},
   limit:{type:'integer',description:'Max entries (>=1).'},
  },
  output:{
   schema:{
    type:'object',
    additionalProperties:false,
    properties:{
     available:{type:'boolean',required:true},
     code:{oneOf:[{type:'string'},{type:'null'}],required:true},
     totalMatched:{type:'integer',required:true},
     truncated:{type:'boolean',required:true},
     entries:{
      type:'array',
      required:true,
      items:{
       type:'object',
       additionalProperties:false,
       properties:{
        id:{type:'string',required:true},
        kind:{type:'string',enum:['server','cli','path','convention','project'],required:true},
        name:{type:'string',required:true},
        scope:{type:'string',required:true},
        status:{type:'string',enum:['active','historical'],required:true},
        pinned:{type:'boolean',required:true},
        summary:{type:'string',required:true},
        fields:{type:'object',additionalProperties:true,required:true},
        body:{type:'string',required:true},
        format:{type:'string',enum:['v2','legacy'],required:true},
        rawBlock:{type:'string'},
        sshLink:{
         type:'object',
         additionalProperties:false,
         properties:{
          connectionId:{type:'string',required:true},
          known:{type:'boolean',required:true},
          label:{oneOf:[{type:'string'},{type:'null'}],required:true},
          host:{oneOf:[{type:'string'},{type:'null'}],required:true},
          port:{oneOf:[{type:'integer'},{type:'null'}],required:true},
          user:{oneOf:[{type:'string'},{type:'null'}],required:true},
          agentAccess:{oneOf:[{type:'string',enum:['on','off']},{type:'null'}],required:true},
         },
        },
       },
      },
     },
     sshConnections:{
      type:'array',
      items:{
       type:'object',
       additionalProperties:false,
       properties:{
        id:{type:'string',required:true},
        label:{type:'string',required:true},
        host:{type:'string',required:true},
        port:{type:'integer',required:true},
        user:{type:'string',required:true},
        agentAccess:{type:'string',enum:['on','off'],required:true},
       },
      },
     },
    },
   },
   render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}],
  },
  timeoutMs:10000,
  isConcurrencySafe:()=>true,
  execute:async(args,exec)=>{
   const raw=args as Record<string,unknown>;
   for(const key of Object.keys(raw)){
    if(!READ_ALLOWED_KEYS.has(key)){
     throw new Error('environment_notes_read does not accept unexpected argument "'+key+'"');
    }
   }
   if(raw.limit!==undefined&&(!Number.isInteger(raw.limit)||(raw.limit as number)<1)){
    throw new Error('environment_notes_read limit must be a positive integer');
   }
   const filter:EnvironmentNoteReadFilter={
    ...(typeof raw.id==='string'?{id:raw.id}:{}),
    ...(raw.kind!==undefined?{kind:raw.kind as EnvironmentNoteKind}:{}),
    ...(typeof raw.scope==='string'?{scope:raw.scope}:{}),
    ...(raw.status!==undefined?{status:raw.status as 'active'|'historical'|'all'}:{}),
    ...(typeof raw.query==='string'?{query:raw.query}:{}),
    ...(typeof raw.limit==='number'?{limit:raw.limit}:{}),
   };
   return JSON.parse(JSON.stringify(await owner.read(filter,exec.agent)));
  },
 }));

 const stopDelete=ctx.tools.register(defineTool({
  name:'environment_note_delete',
  description:'Delete one structured, legacy, or retired server entry from environment-notes by exact id (from environment_notes_read) with user approval.',
  parameters:{
   id:{type:'string',required:true,description:'Exact entry id (e.g. "global/server/ctyun-root").'},
   reason:{type:'string',description:'Brief reason for confirmation prompt.'},
  },
  output:{
   schema:{
    type:'object',
    additionalProperties:false,
    properties:{
     deleted:{type:'boolean',required:true},
     code:{oneOf:[{type:'string'},{type:'null'}]},
     bytes:{type:'number',required:true},
     id:{type:'string'},
     message:{type:'string'},
    },
   },
   render:(_a,v)=>[{type:'text',text:JSON.stringify(v)}],
  },
  timeoutMs:30000,
  isConcurrencySafe:()=>false,
  execute:async(_args,exec)=>{
   const pending=exec&&typeof exec==='object'?pendingDeleteApprovals.get(exec):undefined;
   if(!pending||pending.consumed){
    return {
     deleted:false,
     code:'ENVIRONMENT_NOTE_APPROVAL_REQUIRED',
     bytes:0,
     message:'ENVIRONMENT_NOTE_APPROVAL_REQUIRED: environment_note_delete requires pre-execute user approval before deleting.',
    };
   }
   pending.consumed=true;
   pendingDeleteApprovals.delete(exec);

   try{
    if(pending.state.deleteCount>=pending.maxDeletes){
     return {
      deleted:false,
      code:'ENVIRONMENT_NOTE_DELETE_QUOTA_EXCEEDED',
      bytes:0,
      id:pending.entryId,
      message:`ENVIRONMENT_NOTE_DELETE_QUOTA_EXCEEDED: reached max ${pending.maxDeletes} deleted environment notes in this session tree.`,
     };
    }
    if(typeof owner.remove!=='function'){
     return {
      deleted:false,
      code:'ENVIRONMENT_NOTE_DELETE_UNAVAILABLE',
      bytes:0,
      id:pending.entryId,
      message:'ENVIRONMENT_NOTE_DELETE_UNAVAILABLE: environment note deletion is not available.',
     };
    }
    const result=await owner.remove(pending.entryId,pending.expectedFingerprint);
    if(result.deleted){
     pending.state.deleteCount+=1;
    }
    return {
     deleted:result.deleted,
     ...(typeof result.code==='string'&&result.code.length>0?{code:result.code}:{}),
     bytes:result.bytes,
     id:pending.entryId,
     ...(result.message!==undefined?{message:result.message}:{}),
    };
   }finally{
    releaseDeleteReservation(pending);
   }
  },
 }));

 return ()=>{
  stopPreExecute();
  stopPostExecute();
  stopResult();
  stopRemember();
  stopRead();
  stopDelete();
 };
}

export function registerComponentTool(ctx:Context,owner:ComponentToolOwner):void{
 ctx.tools.register(defineTool({
  name:'suite_component',
  description:'Read-only Suite module inventory: module ids, names, carried Suite version, running module version, row state, remaining user action, and boot-recovery receipt. Modules cannot be installed/upgraded separately; changes apply after app restart.',
  parameters:{
   action:{type:'string',enum:['status'],required:true,description:'Read-only inventory and module statuses.'},
  },
  output:{schema:{type:'object',additionalProperties:false,properties:{action:{type:'string',enum:['status'],required:true},result:{type:'json',required:true}}},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
  timeoutMs:180000,
  isConcurrencySafe:()=>true,
  execute:async(args,_exec)=>{
   if(Object.keys(args).some(key=>key!=='action'))throw new Error('suite_component accepts only the action argument');
   if(args.action!=='status')throw new Error('suite_component supports only status: a declared module is part of the Suite and is never installed separately');
   return {action:'status' as const,result:JSON.parse(JSON.stringify(await owner.componentsStatus()))};
  },
 }));
}

export function registerUpgradeTool(ctx:Context,owner:UpgradeToolOwner):void{
 ctx.tools.register(defineTool({
  name:'suite_upgrade',
  description:'Suite self-upgrade. status (offline): lists staged or metadata-only candidates and refusals; no download or install. upgrade: downloads an unstaged candidate only after exact expectedVersion consent, verifies its SHA256SUMS, manifest and peer pins, then replaces Suite (rejects downgrades, foreign/mismatched archives); reports SUITE_UPGRADE_RESTART_REQUIRED (loads on restart).',
  parameters:{
   action:{type:'string',enum:['status','upgrade'],required:true,description:'status inspects safely; upgrade installs the reported candidate.'},
   expectedVersion:{type:'string',description:'Required for upgrade: exact target version from status; mismatches refuse.'},
  },
  output:{schema:{type:'object',additionalProperties:false,properties:{action:{type:'string',enum:['status','upgrade'],required:true},result:{type:'json',required:true}}},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
  timeoutMs:300000,
  isConcurrencySafe:args=>args.action==='status',
  execute:async(args,exec)=>{
   if(Object.keys(args).some(key=>!['action','expectedVersion'].includes(key)))throw new Error('suite_upgrade accepts action and expectedVersion only; no path, URL, package spec or restart argument');
   if(args.action==='status'){
    if(args.expectedVersion!==undefined)throw new Error('suite_upgrade status accepts no expectedVersion argument');
    return {action:args.action,result:JSON.parse(JSON.stringify(await owner.upgradeStatus()))};
   }
   const consent=args.expectedVersion;
   if(typeof consent!=='string'||!consent)throw new Error('suite_upgrade upgrade requires expectedVersion consent; read the target version from status first');
   return {action:args.action,result:JSON.parse(JSON.stringify(await owner.upgradeSuite(consent,exec.signal)))};
  },
 }));
}
/** ADR-036 D1/D3: the agent sees the provider list and its usage, asks one provider to recognize, can ask
 * for a crop to look at itself. Nothing here rewrites a reading. */
export interface OcrToolOwner{
 capabilities:()=>Promise<unknown>;
 recognize:(input:{path?:string;attachment?:OcrImageAttachment;mode:'accurate'|'handwriting'|'both';provider?:string;page?:number;pages?:string;reconcile?:boolean},signal?:AbortSignal)=>Promise<unknown>;
 render:(input:{path:string;page:number;box?:{x0:number;y0:number;x1:number;y1:number};dpi?:number;polygon?:{x:number;y:number}[];sourceDpi?:number},signal?:AbortSignal)=>Promise<{path:string;width:number;height:number;dpi:number;box:{x0:number;y0:number;x1:number;y1:number}|null}>;
}
export function registerOcrTool(ctx:Context,owner:OcrToolOwner):void{
 ctx.tools.register(defineTool({
  name:'ocr_recognize',
  description:'Handwriting/document OCR. capabilities: supplier, configured flag, budget, local usage. recognize: ONE image or PDF pages; pass attachment if already in conversation; reconcile=true diffs channels (inspect image if readings disagree). render: saves page/crop PNG using PDF points box or recognize polygon+dpi.',
  parameters:{
   action:{type:'string',enum:['capabilities','recognize','render'],required:true,description:'capabilities read-only; recognize calls supplier per page/channel; render saves PNG.'},
   path:{type:'string',description:'Absolute PNG/JPEG/PDF path (required unless attachment is passed).'},
   attachment:{type:'object',additionalProperties:false,properties:{attachmentId:{type:'string',required:true},mediaType:{type:'string',required:true},bytes:{type:'number',required:true},width:{type:'number',required:true},height:{type:'number',required:true},name:{type:'string'}},description:'Durable conversation image reference (prefer over re-uploading).'},
   mode:{type:'string',enum:['accurate','handwriting','both'],description:'General high-precision (accurate, default), handwriting, or both in order.'},
   provider:{type:'string',description:'Supplier id from capabilities (defaults to settings).'},
   page:{type:'number',description:'1-based page (required for render).'},
   pages:{type:'string',description:'Page range (e.g. "1-10,12"); overrides page.'},
   reconcile:{type:'boolean',description:'Line-align both channels and report disagreements.'},
   box:{type:'string',description:'PDF points crop "x0,y0,x1,y1"; omit for full page.'},
   polygon:{type:'string',description:'Line corners "x,y;x,y;x,y;x,y" in sourceDpi (auto-converted to points).'},
   sourceDpi:{type:'number',description:'Polygon DPI from recognize (default 300).'},
   dpi:{type:'number',description:'Render DPI (default 300).'},
  },
  output:{schema:{type:'object',additionalProperties:false,properties:{action:{type:'string',enum:['capabilities','recognize','render'],required:true},result:{type:'json',required:true}}},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
  timeoutMs:300000,
  isConcurrencySafe:args=>args.action==='capabilities',
  execute:async(args,exec)=>{
   if(args.action==='capabilities')return {action:'capabilities' as const,result:JSON.parse(JSON.stringify(await owner.capabilities()))};
   if(args.action==='render'&&args.attachment!==undefined)throw new Error('ocr_recognize render works on files and PDF pages, not on conversation image attachments');
   if(args.attachment===undefined&&(typeof args.path!=='string'||args.path.length===0))throw new Error('ocr_recognize '+args.action+' requires path or attachment');
   if(args.action==='render'){
    if(typeof args.page!=='number')throw new Error('ocr_recognize render requires page');
    const box=typeof args.box==='string'?(()=>{const parts=args.box.split(',').map(value=>Number(value.trim()));if(parts.length!==4||parts.some(value=>!Number.isFinite(value)))throw new Error('ocr_recognize box must be "x0,y0,x1,y1"');return {x0:parts[0]!,y0:parts[1]!,x1:parts[2]!,y1:parts[3]!};})():undefined;
    const polygon=typeof args.polygon==='string'?(()=>{const points=args.polygon.split(';').map(pair=>{const parts=pair.split(',').map(value=>Number(value.trim()));if(parts.length!==2||parts.some(value=>!Number.isFinite(value)))throw new Error('ocr_recognize polygon must be "x,y;x,y;..."');return {x:parts[0]!,y:parts[1]!};});if(points.length<3)throw new Error('ocr_recognize polygon needs at least three corners');return points;})():undefined;
    return {action:'render' as const,result:await owner.render({path:args.path!,page:args.page,box,dpi:args.dpi,polygon,sourceDpi:args.sourceDpi},exec.signal)};
   }
   const mode=args.mode===undefined?'accurate':args.mode;
   const result=await owner.recognize({path:args.path,attachment:args.attachment as OcrImageAttachment|undefined,mode,provider:args.provider,page:args.page,pages:args.pages,reconcile:args.reconcile},exec.signal);
   return {action:'recognize' as const,result:JSON.parse(JSON.stringify(result))};
  },
 }));
}
