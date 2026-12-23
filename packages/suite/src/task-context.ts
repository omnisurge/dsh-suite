/** 宿主只持有当前不透明快照。业务授权、检索、裁剪与重新绑定均由调用方负责。 */
import {randomUUID} from 'node:crypto';
import {Service} from '@deepseek-ai/cordis';
import type {Context} from '@deepseek-ai/cordis';

export const name='omnisurge-task-context';
export const inject:string[]=[];

/** 独立消息来源：正文是不透明的任务资料，`instruction=false` / `grants=[]` 由协议层负责，宿主不据此扩权。 */
export const TASK_CONTEXT_SOURCE_KIND='supervision.task-context/v1';
export const TASK_CONTEXT_CONTEXT_NAME='omnisurge:task-context';
export const TASK_CONTEXT_ORDER=600;
export const TASK_CONTEXT_PLUGIN_ID='@omnisurge/dsh-suite';

/** 固定的不透明信封。宿主只校验形状与单调性，不解释 `text` 的业务含义。 */
export interface TaskContextPacket {
 readonly scope_id:string;
 readonly task_id:string;
 readonly packet_id:string;
 readonly revision:number;
 readonly text:string;
}

export type TaskContextOutcome='accepted'|'cleared'|'dropped'|'disposed';
export type TaskContextDropReason='invalid'|'scope'|'task'|'packet'|'revision'|'expired'|'cancelled'|'spawn'|'disposed';
export type TaskContextBoundary='root'|'spawn'|'fork';

export interface TaskContextPublishOptions {
 /** 召回请求被取消时，拒绝它迟到的发布。 */
 readonly signal?:AbortSignal;
 /** 显式任务/作用域切换或撤销后的重新启用。缺省时身份不匹配的包一律按迟到响应丢弃。 */
 readonly replace?:boolean;
 /** spawn 子会话默认不接收工程资料；显式最小投递必须置 true。 */
 readonly allowSpawn?:boolean;
 /** 有效期（毫秒），到期后快照不再参与装配或投递。 */
 readonly ttlMs?:number;
 /** 测试与嵌入方可注入的时钟，缺省 Date.now()。 */
 readonly now?:number;
}

export interface TaskContextClearControl {
 readonly scope_id?:string;
 readonly task_id?:string;
 readonly packet_id?:string;
 readonly revision?:number;
}

export interface TaskContextStatusOptions { readonly now?:number; }

export interface TaskContextResult {
 readonly status:'accepted'|'cleared'|'dropped';
 readonly reason:TaskContextDropReason|null;
 readonly revision:number|null;
}

export interface TaskContextStatus {
 readonly status:TaskContextOutcome;
 readonly reason:TaskContextDropReason|null;
 readonly scope_id:string|null;
 readonly task_id:string|null;
 readonly packet_id:string|null;
 readonly revision:number|null;
 readonly text:string|null;
 readonly accepted_at:number|null;
 readonly expires_at:number|null;
 /** 已提交到会话的独立消息；不代表模型已读取。 */
 readonly delivered_revision:number|null;
 readonly deliveries:number;
 readonly boundary:TaskContextBoundary;
}

declare module '@deepseek-ai/cordis' {
 interface Context { omnisurgeTaskContext:TaskContextHost; }
}

interface Session {
 readonly id:string;
 readonly header:{readonly origin?:unknown;readonly isSeeded:boolean};
 readonly surface?:{readonly nodes:readonly number[]};
}

function sessionOf(value:unknown):Session|null {
 const target=value as {session?:Session;id?:unknown}|undefined;
 const session=target?.session??value as Session;
 if(!session?.id||typeof session.id!=='string'||typeof session.header?.isSeeded!=='boolean')return null;
 if(target?.session&&target.id!==session.id)return null;
 return session;
}

function boundaryOf(session:Session|null):TaskContextBoundary {
 if(session?.header.isSeeded)return 'fork';
 return session?.header.origin==='subagent'?'spawn':'root';
}

function isNonEmptyText(value:unknown):value is string {
 return typeof value==='string'&&value.length>0;
}

/** 只接受固定形状；多余键忽略，缺键/错类型返回 null（丢弃，不抛给调用方）。 */
function normalizePacket(value:unknown):TaskContextPacket|null {
 if(!value||typeof value!=='object')return null;
 const packet=value as Record<string,unknown>;
 if(!isNonEmptyText(packet.scope_id)||!isNonEmptyText(packet.task_id)||!isNonEmptyText(packet.packet_id))return null;
 if(typeof packet.revision!=='number'||!Number.isSafeInteger(packet.revision)||packet.revision<0)return null;
 if(typeof packet.text!=='string')return null;
 return {scope_id:packet.scope_id,task_id:packet.task_id,packet_id:packet.packet_id,revision:packet.revision,text:packet.text};
}

interface Proposal {
 readonly message:ReturnType<typeof snapshotMessage>;
 signal?:AbortSignal;
 seq?:number;
}

interface Entry {
 scope_id:string|null;task_id:string|null;packet_id:string|null;revision:number|null;
 text:string|null;acceptedAt:number|null;expiresAt:number|null;
 reason:'cancelled'|'expired'|null;
 // undefined：还未提案；null：本版只走官方提示，不再追加独立消息。
 proposal?:Proposal|null;
 deliveries:number;
 // 只留身份水位，切回曾用任务也不接受旧包；不保存历史正文。
 readonly revisions:Map<string,number>;
 readonly packets:Set<string>;
}

function emptyEntry():Entry {
 return {scope_id:null,task_id:null,packet_id:null,revision:null,text:null,acceptedAt:null,expiresAt:null,
  reason:null,deliveries:0,revisions:new Map(),packets:new Set()};
}

function retire(entry:Entry,reason:Entry['reason']):void {
 entry.packet_id=null;
 entry.text=null;entry.expiresAt=null;entry.acceptedAt=null;entry.proposal=undefined;entry.reason=reason;
}

function expire(entry:Entry,now:number):void {
 if(entry.expiresAt!==null&&now>=entry.expiresAt)retire(entry,'expired');
 if(entry.proposal?.signal?.aborted)entry.proposal=undefined;
}

function snapshotMessage(text:string){
 const sections=Object.freeze([Object.freeze({name:TASK_CONTEXT_CONTEXT_NAME,text})]);
 const source=Object.freeze({kind:TASK_CONTEXT_SOURCE_KIND,form:'snapshot',plugin:TASK_CONTEXT_PLUGIN_ID,sections});
 const content=Object.freeze([Object.freeze({type:'text',text})]);
 return Object.freeze({id:randomUUID(),role:'user',source,content});
}

interface HookCall {agent?:unknown;parent?:unknown;signal?:AbortSignal;}
interface Incoming {id?:string;source?:{kind?:string};}
interface Decision {kind:string;messages?:Incoming[];additionalContexts?:Incoming[];}
interface PromptAssembly {scope?:unknown;session?:unknown;signal?:AbortSignal;}
interface HookContext {
 on(event:string,listener:(...args:any[])=>unknown):unknown;
 effect(callback:()=>unknown,label:string):unknown;
 inject(deps:string[],callback:(scope:HookContext)=>unknown):unknown;
 get(key:string):unknown;
}

export class TaskContextHost extends Service {
 private entries=new WeakMap<Session,Entry>();
 private readonly closed=new WeakSet<Session>();
 private disposed=false;

 constructor(ctx:Context){
  super(ctx,'omnisurgeTaskContext');
  const hooks=ctx as unknown as HookContext;
  hooks.effect(()=>()=>{this.disposed=true;this.entries=new WeakMap();},'omnisurge task-context: release snapshots');
  hooks.on('session/disposed',(session:Session)=>{
   this.entries.delete(session);this.closed.add(session);
  });
  hooks.on('session/event',(session:Session,event:{type:string;seq:number;data?:Incoming})=>{
   const entry=this.entries.get(session);
   const proposal=entry?.proposal;
   if(!entry||!proposal||proposal.seq!==undefined)return;
   if(event.type==='user/message'&&event.data?.id===proposal.message.id){
    proposal.seq=event.seq;proposal.signal=undefined;entry.deliveries++;
   }else if(event.type==='turn/end')entry.proposal=undefined;
  });
  hooks.on('agent/pre-step',async (call:HookCall,next:()=>Promise<Decision>)=>{
   const decision=await next();
   if(decision.kind!=='enter')return decision;
   const entry=this.active(call);
   const incoming=decision.messages??[];
   // 工具队列可能跨过撤权、换包、甚至插件重载。只用当前提案重建，绝不信任队列正文。
   const messages=incoming.filter(m=>m.source?.kind!==TASK_CONTEXT_SOURCE_KIND);
   const pending=entry?.proposal;
   if(entry&&pending===undefined)messages.push(this.propose(entry,call.signal));
   else if(entry&&pending&&pending.seq===undefined){
    if(incoming.some(m=>m.source?.kind===TASK_CONTEXT_SOURCE_KIND&&m.id===pending.message.id)){
     pending.signal=call.signal;messages.push(pending.message);
    }else entry.proposal=null;
   }
   if(messages.length===incoming.length&&messages.every((m,i)=>m===incoming[i]))return decision;
   return {...decision,messages};
  });
  hooks.on('tools/post-execute',async (call:HookCall,_result:unknown,next:()=>Promise<Decision>)=>{
   const decision=await next();
   if(call.parent)return decision;
   const entry=this.active(call);
   if(!entry||entry.proposal!==undefined)return decision;
   return {...decision,additionalContexts:[...(decision.additionalContexts??[]),this.propose(entry,call.signal)]};
  });
  hooks.inject(['systemPrompt'],scope=>{
   const prompt=scope.get('systemPrompt') as {context?:(registration:unknown)=>unknown}|undefined;
   return prompt?.context?.({name:TASK_CONTEXT_CONTEXT_NAME,order:TASK_CONTEXT_ORDER,
    required:true,interpolate:false,text:(assembly:PromptAssembly)=>this.snapshotText(assembly)});
  });
 }

 publish(agent:unknown,packet:unknown,options:TaskContextPublishOptions={}):TaskContextResult {
  const session=sessionOf(agent);
  const next=normalizePacket(packet);
  if(this.disposed||session&&this.closed.has(session))return dropped('disposed');
  if(!session||!next)return dropped('invalid');
  if(options.signal?.aborted)return dropped('cancelled');
  if(boundaryOf(session)==='spawn'&&options.allowSpawn!==true)return dropped('spawn');
  const {now=Date.now(),ttlMs}=options;
  if(!Number.isFinite(now)||ttlMs!==undefined&&(!Number.isFinite(ttlMs)||ttlMs<=0||!Number.isFinite(now+ttlMs)))return dropped('invalid');
  const entry=this.entries.get(session)??emptyEntry();
  expire(entry,now);
  if(options.replace!==true){
   if(entry.reason)return dropped(entry.reason,entry.revision);
   if(entry.scope_id!==null&&entry.scope_id!==next.scope_id)return dropped('scope',entry.revision);
   if(entry.task_id!==null&&entry.task_id!==next.task_id)return dropped('task',entry.revision);
  }
  const key=JSON.stringify([next.scope_id,next.task_id]);
  const watermark=entry.revisions.get(key);
  if(entry.packets.has(next.packet_id)){
   if(entry.packet_id===next.packet_id&&entry.scope_id===next.scope_id&&entry.task_id===next.task_id&&
      entry.revision===next.revision&&entry.text===next.text){
    return {status:'accepted',reason:null,revision:entry.revision};
   }
   return dropped('packet',entry.revision);
  }
  if(watermark!==undefined&&next.revision<=watermark)return dropped('revision',watermark);
  entry.packets.add(next.packet_id);entry.revisions.set(key,next.revision);
  Object.assign(entry,next,{acceptedAt:now,expiresAt:ttlMs===undefined?null:now+ttlMs,proposal:undefined,reason:null});
  if(!next.text)retire(entry,null);
  this.entries.set(session,entry);
  return {status:next.text?'accepted':'cleared',reason:null,revision:entry.revision};
 }

 clear(agent:unknown,control?:TaskContextClearControl):TaskContextResult {
  const session=sessionOf(agent);
  if(this.disposed||session&&this.closed.has(session))return dropped('disposed');
  if(!session)return dropped('invalid');
  const entry=this.entries.get(session);
  if(!entry)return {status:'cleared',reason:null,revision:null};
  expire(entry,Date.now());
  if(entry.reason==='cancelled')return dropped('cancelled',entry.revision);
  if(control){
   if(control.scope_id!==undefined&&control.scope_id!==entry.scope_id)return dropped('scope',entry.revision);
   if(control.task_id!==undefined&&control.task_id!==entry.task_id)return dropped('task',entry.revision);
   if(control.packet_id!==undefined&&control.packet_id!==entry.packet_id)return dropped('packet',entry.revision);
   if(control.revision!==undefined&&control.revision!==entry.revision)return dropped('revision',entry.revision);
  }
  if(!entry.reason)retire(entry,null);
  return {status:'cleared',reason:null,revision:entry.revision};
 }

 cancel(agent:unknown):TaskContextResult {
  const session=sessionOf(agent);
  if(this.disposed||session&&this.closed.has(session))return dropped('disposed');
  if(!session)return dropped('invalid');
  const entry=this.entries.get(session)??emptyEntry();
  retire(entry,'cancelled');this.entries.set(session,entry);
  return {status:'cleared',reason:null,revision:entry.revision};
 }

 status(agent:unknown,{now=Date.now()}:TaskContextStatusOptions={}):TaskContextStatus {
  const session=sessionOf(agent);
  const boundary=boundaryOf(session);
  if(this.disposed||session&&this.closed.has(session))return statusOf('disposed','disposed',null,boundary);
  if(!session||!Number.isFinite(now))return statusOf('dropped','invalid',null,boundary);
  const entry=this.entries.get(session);
  if(!entry)return statusOf('cleared',null,null,boundary);
  expire(entry,now);
  return statusOf(entry.reason?'dropped':entry.text?'accepted':'cleared',entry.reason,entry,boundary);
 }

 private active(call:HookCall):Entry|undefined {
  const session=sessionOf(call.agent);
  if(!session||call.signal?.aborted)return;
  const entry=this.entries.get(session);
  if(entry)expire(entry,Date.now());
  return entry?.text?entry:undefined;
 }

 private propose(entry:Entry,signal?:AbortSignal){
  const message=snapshotMessage(entry.text!);
  entry.proposal={message,signal};
  return message;
 }

 private snapshotText(assembly:PromptAssembly):string {
  const session=sessionOf(assembly.session??assembly.scope);
  if(!session||assembly.signal?.aborted)return '';
  const entry=this.entries.get(session);
  if(!entry)return '';
  expire(entry,Date.now());
  if(!entry.text)return entry.deliveries?'先前任务资料已失效。':'';
  const proposal=entry.proposal;
  // 正常准入只给有效性标识；压缩移走已提交消息后，交给官方上下文恢复全文。
  if(!proposal||proposal.seq!==undefined&&!session.surface?.nodes.includes(proposal.seq))return entry.text;
  return `仅最新一份任务资料有效（${proposal.message.id}），此前快照已失效。`;
 }
}


function dropped(reason:TaskContextDropReason,revision:number|null=null):TaskContextResult {
 return {status:'dropped',reason,revision};
}

function statusOf(status:TaskContextOutcome,reason:TaskContextDropReason|null,entry:Entry|null,boundary:TaskContextBoundary):TaskContextStatus {
 return {
  status,
  reason,
  scope_id:entry?.scope_id??null,
  task_id:entry?.task_id??null,
  packet_id:entry?.packet_id??null,
  revision:entry?.revision??null,
  text:entry?.text??null,
  accepted_at:entry?.acceptedAt??null,
  expires_at:entry?.expiresAt??null,
  delivered_revision:entry?.proposal?.seq===undefined?null:entry.revision,
  deliveries:entry?.deliveries??0,
  boundary,
 };
}

export function apply(ctx:Context){new TaskContextHost(ctx);}
