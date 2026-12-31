import type {Context} from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import {Remote,TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import {ENVIRONMENT_NOTES_ORDER,ENVIRONMENT_NOTES_SECTION,attachEnvironmentNoteSshLinks,deleteEnvironmentNote,notesPathOf,notesSectionTextSync,parseEnvironmentNotes,previewEnvironmentNoteDelete,previewEnvironmentNoteWrite,readEnvironmentNotesEntries,readNotes,upsertEnvironmentNote,writeNotes} from './environment-notes.js';
import {CONTINUOUS_QUALITY_ORDER,CONTINUOUS_QUALITY_SECTION,continuousQualitySectionText,effortRankOf,highestEffortId} from './continuous-quality.js';
import {ContinuousQualityGate} from './continuous-quality-gate.js';
import {qualityKey,readQuality,writeQuality} from './continuous-quality-store.js';
import type {ContinuousQualityRecord} from './continuous-quality.js';
import type {SshService} from './ssh-service.js';
import {TEAM_MODE_ORDER,TEAM_MODE_SECTION,officialAgentTeamEntryOf,teamModeSectionText} from './team-mode.js';
import type {AgentTeamEntryLike} from './team-mode.js';
import {registerSubagentFailureNotice} from './subagent-failure-notice.js';
import {registerEnvironmentTool} from './tool.js';
import type {ContinuousQualityStatus,EnvironmentNoteDraft,EnvironmentNoteReadEntry,EnvironmentNoteReadFilter,EnvironmentNoteReadResult,EnvironmentNoteRememberResult,EnvironmentNoteSshOption,EnvironmentNotesStatePayload,TeamModeStatus} from './types.js';

/** 卡片自己的行（ADR-060 D1 / ADR-062 / ADR-151）：团队模式与环境笔记的运行时业务归属这一个独立 Host 插件。
 * ADR-169：极限模式已退役，本行不再带 limitMode 配置字段。 */
export const name='omnisurge-agent-teams';
export const inject=['tools'];

/** ADR-169：volatile 标记仅让设置卡跟随 Host 行。补偿开关由插件配置单独控制。 */
export const Config=z.object({
 rowLifecycle:z.boolean().default(false).description('Internal row lifecycle marker; never a user preference (ADR-169).').volatile(),
 subagentFailureNotice:z.boolean().default(true).description('Notify the parent when a failed team subagent still has pending input.'),
});

interface ConfigEditorEntryLike{options?:{id?:unknown;name?:unknown;config?:unknown;};}
interface ConfigEditorConfigurationLike{entry?:ConfigEditorEntryLike;inherited?:Record<string,unknown>;override?:Record<string,unknown>;}
interface ConfigEditorLike{
 entries?:()=>Iterable<ConfigEditorEntryLike>;
 configuration?:()=>Iterable<ConfigEditorConfigurationLike>;
 edit?:(entry:ConfigEditorEntryLike,change:(current:Record<string,unknown>,inherited:Record<string,unknown>)=>Record<string,unknown>)=>Promise<unknown>;
}

type MemoryScope={workspaceId:string;projectId:string;sessionId:string;sourceGeneration?:string;grantRevision?:number};
type MemoryRequest=MemoryScope & {consumer:'environment'};
interface CandidateSource{
 readonly version:number;
 readonly enabled:boolean;
 capabilities?():{versions:number[]};
 readSnapshot?(request:MemoryRequest):{schema:string;scope:MemoryRequest;snapshot:{changeCursor:string};
  candidates:Array<{id:string;quote:string;kindHint:string;origin:string;review:string;contextIds:string[]}>};
 read(request:MemoryRequest):{schema:string;workspaceId:string;projectId:string;candidates:Array<{id:string;source:{sessionId:string;quote:string}}>};
 decisions(request:MemoryRequest):Array<{id:string}>;
}

function memoryDrafts(memory:CandidateSource,request:MemoryRequest){
 const {workspaceId,sessionId,projectId,sourceGeneration,grantRevision}=request;
 if(sourceGeneration!==undefined||grantRevision!==undefined){
  if(!sourceGeneration||!Number.isSafeInteger(grantRevision)||!memory.capabilities?.().versions.includes(2)||!memory.readSnapshot)throw Error('MEMORY_VERSION_UNSUPPORTED');
  const packet=memory.readSnapshot(request),scope=packet.scope;
  if(packet.schema!=='omnisurge.memory-candidates/v2'||scope.consumer!=='environment'||scope.workspaceId!==workspaceId||
     scope.projectId!==projectId||scope.sessionId!==sessionId||scope.sourceGeneration!==sourceGeneration||
     scope.grantRevision!==grantRevision)throw Error('MEMORY_SCOPE_MISMATCH');
  const rows=packet.candidates.map(({id,quote,kindHint,origin,review,contextIds})=>{
   if(kindHint!=='convention'||origin!=='self'||review!=='needed'||contextIds.length)throw Error('MEMORY_SCOPE_MISMATCH');
   return {id,quote};
  });
  return {cursor:packet.snapshot.changeCursor,rows};
 }
 const packet=memory.read(request);
 if(packet.schema!=='omnisurge.memory-candidates/v1'||packet.projectId!==projectId||packet.workspaceId!==workspaceId)throw Error('MEMORY_SCOPE_MISMATCH');
 const rows=packet.candidates.map(({id,source})=>{
  if(source.sessionId!==sessionId)throw Error('MEMORY_SCOPE_MISMATCH');
  return {id,quote:source.quote};
 });
 return {cursor:null,rows};
}

/** Trusted in-process preview only. Nothing is appended to a prompt or saved to the notebook. */
function registerMemoryPreview(ctx:Context,profile:()=>string|null):void{
 ctx.inject(['omnisurgeMemoryCandidates' as never],scope=>{
  const memory=scope.get('omnisurgeMemoryCandidates' as never) as CandidateSource|undefined;
  if(!memory?.enabled||memory.version!==1)return;
  scope.provide('omnisurgeEnvironmentCandidates' as never,{
   async list({workspaceId,sessionId,projectId,sourceGeneration,grantRevision}:MemoryScope){
    if(!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(projectId))throw Error('ENVIRONMENT_PROJECT_REQUIRED');
    const request:MemoryRequest={workspaceId,sessionId,projectId,sourceGeneration,grantRevision,consumer:'environment'};
    const {cursor,rows}=memoryDrafts(memory,request);
    const ignored=new Set(memory.decisions(request).map(item=>item.id));
    const result=[];
    for(const {id,quote} of rows){
     if(ignored.has(id))continue;
     const draft:EnvironmentNoteDraft={scope:'project:'+projectId,kind:'convention',name:'memory-'+id.slice(0,16),
      summary:quote,fields:{rule:quote}};
     const check=await previewEnvironmentNoteWrite(notesPathOf(profile()),draft);
     result.push({id,draft,check});
    }
    // A workspace change or a revoked grant during asynchronous validation invalidates the result.
    if(memoryDrafts(memory,request).cursor!==cursor)throw Error('MEMORY_SNAPSHOT_STALE');
    const reviewed=new Set(memory.decisions(request).map(item=>item.id));
    return result.filter(item=>!reviewed.has(item.id));
   },
  } as never);
 });
}

declare module '@deepseek-ai/cordis' {interface Context {omnisurgeAgentTeams:AgentTeamsHost;}}
export function apply(ctx:Context,config:{subagentFailureNotice?:boolean}={}){
 new AgentTeamsHost(ctx);
 if(config.subagentFailureNotice!==false){
  ctx.inject(['agents' as never,'subagents' as never,'agentTeams' as never],registerSubagentFailureNotice);
 }
}

export class AgentTeamsHost extends TypertRemoteService {
 readonly version:string='__OMNISURGE_PACKAGE_VERSION__';
 /** ADR-169：持续质量模式的 per-session 记录（sessionId → record）。 */
 private readonly continuousQuality=new Map<string,ContinuousQualityRecord>();
  /** 同一会话的开关串行执行：两次点击不会交错写 effort/team，也不会用旧快照覆盖新选择。 */
  private readonly continuousQualityQueue=new Map<string,Promise<unknown>>();
  /** ADR-169 第二批：Goal 完成后的独立只读盲审门。 */
  private readonly continuousQualityGate:ContinuousQualityGate;
  private readonly qualityListeners=new Set<(id:string)=>void>();
  private readonly qualityLifetime=new AbortController();
 /** ADR-151: optional SSH service provided by `@omnisurge/dsh-suite/ssh` for environment note links. */
 private sshServiceRef:SshService|null=null;

 constructor(ctx:Context){
  super(ctx,'omnisurgeAgentTeams');
  ctx.effect(()=>()=>{
   this.qualityLifetime.abort();
   for(const id of this.continuousQuality.keys())this.releaseQuality(id);
  },'omnisurge: close continuous quality streams');
  ctx.on('session/disposed' as never,(session:unknown)=>{
   const id=(session as {id?:unknown})?.id;
   if(typeof id==='string')this.releaseQuality(id);
  });
  this.continuousQualityGate=new ContinuousQualityGate({
   lookup:name=>this.lookup(name),
   continuousQuality:this.continuousQuality,
   setContinuousQuality:(sessionId,enabled)=>this.setContinuousQuality(sessionId,enabled),
   persist:(id:string)=>this.saveQuality(id),
  });
  ctx.effect(()=>{
   const on=(ctx as unknown as {on:(event:string,handler:(payload:unknown)=>void)=>() => void}).on;
   const off=on.call(ctx,'goal/changed',payload=>{
    const agent=(payload as {agent?:{id?:string}})?.agent;
    if(typeof agent?.id==='string')this.loadQuality(agent.id,agent);
    void this.continuousQualityGate.goalChanged(payload);
   });
   return ()=>{if(typeof off==='function')off();else if(off&&typeof (off as {dispose?:()=>void}).dispose==='function')(off as {dispose:()=>void}).dispose();};
  },'omnisurge:continuous-quality-gate');
  ctx.inject(['omnisurgeSsh' as never],scope=>{
   const host=scope.get('omnisurgeSsh' as never) as {sshService?:SshService}|undefined;
   const svc=host?.sshService??null;
   this.sshServiceRef=svc;
   return ()=>{if(this.sshServiceRef===svc)this.sshServiceRef=null;};
  });
  this.registerContinuousQualitySection(ctx);
  this.registerEnvironmentNotesSection(ctx);
  registerMemoryPreview(ctx,()=>this.profileDir());
  this.registerTeamModeSection(ctx);
  // ADR-065 / ADR-119 / ADR-129：让 lead 把任务中学到的环境/基础设施事实记进环境笔记（结构化、非秘；秘值只写引用），并支持按需读取与写前预检。
  ctx.effect(()=>registerEnvironmentTool(ctx,{
   remember:draft=>this.rememberEnvironment(draft),
   read:(filter,agent)=>this.readEnvironmentNotes(filter,agent),
   validateRemember:draft=>previewEnvironmentNoteWrite(notesPathOf(this.profileDir()),draft),
   previewDelete:id=>previewEnvironmentNoteDelete(notesPathOf(this.profileDir()),id),
   remove:(id,expectedFingerprint)=>deleteEnvironmentNote(notesPathOf(this.profileDir()),id,expectedFingerprint),
  }),'omnisurge: environment notes agent tools');
 }

 /** 环境笔记的读：文件是权威，读失败如实报不可用；附带解析后条目与 legacy 计数。 */
 @Remote
 async environmentNotes():Promise<EnvironmentNotesStatePayload>{
  return this.buildEnvironmentNotesPayload();
 }

 /** 环境笔记的写：超限/非法拒绝，原子替换；写成功后下一步提示词就带上新内容（无需重启）。 */
 @Remote
 async saveEnvironmentNotes(text:string):Promise<EnvironmentNotesStatePayload>{
  const written=await writeNotes(notesPathOf(this.profileDir()),text);
  if(!written.available){
   const current=await this.buildEnvironmentNotesPayload();
   return {
    ...current,
    available:false,
    code:written.code,
    bytes:written.bytes>0?written.bytes:current.bytes,
   };
  }
  return this.buildEnvironmentNotesPayload();
 }

 /** ADR-119 / ADR-129 / ADR-135：结构化新建或更新一条环境笔记，经硬校验、去 server 与秘值拦截后原子落盘。 */
 @Remote
 async upsertEnvironmentNoteEntry(draft:EnvironmentNoteDraft):Promise<EnvironmentNotesStatePayload>{
  const sshConnections=await this.readSshOptionsIfAvailable();
  const res=await upsertEnvironmentNote(notesPathOf(this.profileDir()),draft,{
   resolveSshConnection:id=>(sshConnections===undefined?{unavailable:true}:(sshConnections.find(conn=>conn.id===id)??null)),
  });
  if(!res.saved){
   const current=await this.buildEnvironmentNotesPayload();
   return {
    ...current,
    available:false,
    code:res.code??'ENVIRONMENT_NOTES_WRITE_FAILED',
    bytes:res.bytes>0?res.bytes:current.bytes,
    ...(res.message!==undefined?{message:res.message}:{}),
   };
  }
  return this.buildEnvironmentNotesPayload(res.id!==undefined?{id:res.id}:undefined);
 }

 /** ADR-119 / ADR-135：按 id 删除一条结构化或 legacy 环境笔记。 */
 @Remote
 async deleteEnvironmentNoteEntry(id:string):Promise<EnvironmentNotesStatePayload>{
  const res=await deleteEnvironmentNote(notesPathOf(this.profileDir()),id);
  const sshConnections=await this.readSshOptionsIfAvailable();
  const entries:EnvironmentNoteReadEntry[]=sshConnections!==undefined
   ?attachEnvironmentNoteSshLinks(res.entries,sshConnections)
   :res.entries;
  if(!res.deleted){
   return {
    available:false,
    code:res.code??'ENVIRONMENT_NOTES_WRITE_FAILED',
    text:res.text,
    bytes:res.bytes,
    entries,
    preamble:res.preamble,
    legacyCount:res.legacyCount,
    ...(sshConnections!==undefined?{sshConnections}:{}),
    ...(res.message!==undefined?{message:res.message}:{}),
   };
  }
  return {
   available:true,
   code:null,
   text:res.text,
   bytes:res.bytes,
   entries,
   preamble:res.preamble,
   legacyCount:res.legacyCount,
   ...(sshConnections!==undefined?{sshConnections}:{}),
  };
 }

 /** ADR-097：读官方 agent-team 的 defaultEnabled；这是新会话默认值的唯一权威。 */
 @Remote
 async teamModeStatus():Promise<TeamModeStatus>{return this.teamModeStatusCore();}

 /** ADR-097：只通过官方 configEditor 编辑 active 官方行；失败返回可读机器码，不手改 profile。 */
 @Remote
 async saveTeamModeDefault(enabled:boolean):Promise<TeamModeStatus>{
  const editor=this.configEditorService();
  const current=this.teamModeStatusCore(editor);
  if(!current.available)return current;
  let entry:AgentTeamEntryLike|null;
  try{entry=this.officialAgentTeamEntry(editor as ConfigEditorLike);}
  catch{return {available:false,code:'TEAM_MODE_AGENT_TEAM_UNREADABLE',defaultEnabled:false};}
  if(entry===null)return {available:false,code:'TEAM_MODE_AGENT_TEAM_UNAVAILABLE',defaultEnabled:false};
  try{
   const edit=editor?.edit;
   if(typeof edit!=='function')return {available:false,code:'TEAM_MODE_CONFIG_UNAVAILABLE',defaultEnabled:false};
   const layer=this.officialAgentTeamLayer(editor as ConfigEditorLike,entry as ConfigEditorEntryLike);
   // When configuration() exposed the row, write only its explicit override plus defaultEnabled. If it did
   // not (older or minimal host), fall back to the loader's current value instead of freezing a guessed layer.
   await edit.call(editor,entry,(value)=>({...(layer.found?layer.override:value),defaultEnabled:enabled===true}));
  }catch{
   return {available:true,code:'TEAM_MODE_WRITE_FAILED',defaultEnabled:current.defaultEnabled};
  }
  let next=this.teamModeStatusCore();
  if(!next.available)return next;
  // Some loaders reconcile the patch asynchronously; the write can be durable while entry.options.config
  // still carries the previous value for a turn. Re-read a few times and accept a matching explicit override
  // from configuration(); otherwise report unconfirmed rather than claiming a save.
  for(let attempt=0;attempt<3&&next.defaultEnabled!==(enabled===true);attempt+=1){
   await new Promise(resolve=>setTimeout(resolve,50));
   next=this.teamModeStatusCore();
  }
  if(next.defaultEnabled!==(enabled===true)){
   const after=this.officialAgentTeamLayer(editor as ConfigEditorLike,entry as ConfigEditorEntryLike);
   if(after.found&&after.override.defaultEnabled===enabled)return {available:true,code:null,defaultEnabled:enabled===true};
   return {available:true,code:'TEAM_MODE_WRITE_UNCONFIRMED',defaultEnabled:next.defaultEnabled};
  }
  return next;
 }

 private readonly qualityLoaded=new Map<string,{dir:string;key:string}>();
 private readonly qualityStorageErrors=new Set<string>();

 private releaseQuality(id:string):void{
  const record=this.continuousQuality.get(id);
  this.continuousQuality.delete(id);
  this.qualityLoaded.delete(id);
  this.qualityStorageErrors.delete(id);
  this.continuousQualityGate?.release(id);
  record?.reviewAbort?.();
 }

 private loadQuality(id:string,agent:unknown):void{
  if(!this.qualityLoaded||this.qualityLifetime.signal.aborted)return;
  const dir=this.profileDir();
  const key=qualityKey(id,agent);
  const previous=this.qualityLoaded.get(id);
  if(previous && previous.dir===dir && previous.key===key)return;
  if(previous)this.releaseQuality(id);
  if(!dir||!key)return;
  this.qualityLoaded.set(id,{dir,key});
  try{
   const saved=readQuality(dir,key);
   if(saved){
    this.continuousQuality.set(id,saved);
    if(saved.enabled)this.continuousQualityGate.prepare(agent,saved);
   }
  }catch{
   this.qualityStorageErrors.add(id);
   this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_READ_FAILED');
  }
 }

 private saveQuality(id:string):void{
  const target=this.qualityLoaded?.get(id);
  if(this.qualityLifetime.signal.aborted)return;
  if(!target){if(this.continuousQuality.has(id))this.qualityStorageErrors?.add(id);return;}
  try{
   writeQuality(target.dir,target.key,this.continuousQuality.get(id));
   this.qualityStorageErrors.delete(id);
  }catch{
   this.qualityStorageErrors.add(id);
   this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_WRITE_FAILED');
  }
 }

 /** ADR-169：持续质量模式（替代极限模式）的 Remote 状态与开关。 */
 @Remote
 async continuousQualityStatus(sessionId:string):Promise<ContinuousQualityStatus>{
  const agent=this.continuousQualityAgent(sessionId);
  if(agent===undefined)return {available:false,code:'CONTINUOUS_QUALITY_NO_SESSION',enabled:false};
  this.loadQuality(sessionId,agent);
  const record=this.continuousQuality.get(sessionId);
  const enabled=record?.enabled===true;
  if(this.qualityStorageErrors?.has(sessionId))return {available:true,enabled,code:'CONTINUOUS_QUALITY_STORAGE_FAILED'};
  // 关闭时 Team flush 未确认的 record 要一直带着提示码，菜单重读不能丢。
  const code=!enabled&&record?.teamOwned===true?'CONTINUOUS_QUALITY_TEAM_RESTORE_UNCONFIRMED':null;
  return {available:true,code,enabled};
 }

 @Remote({mode:'stream'})
 async *followContinuousQuality(sessionId:string,signal?:AbortSignal):AsyncIterable<ContinuousQualityStatus>{
  const lifetime=this.qualityLifetime.signal;
  const stop=signal?AbortSignal.any([signal,lifetime]):lifetime;
  if(stop.aborted)return;
  let dirty=true;
  let wake:(()=>void)|undefined;
  const changed=(id:string)=>{if(id===sessionId){dirty=true;wake?.();}};
  const release=()=>{this.qualityListeners.delete(changed);wake?.();};
  this.qualityListeners.add(changed);
  stop.addEventListener('abort',release,{once:true});
  try{
   while(!stop.aborted){
    if(!dirty)await new Promise<void>(resolve=>{wake=resolve;});
    if(stop.aborted)return;
    wake=undefined;
    dirty=false;
    const status=await this.continuousQualityStatus(sessionId);
    if(!stop.aborted)yield status;
   }
  }finally{release();stop.removeEventListener('abort',release);}
 }

 @Remote
 async setContinuousQuality(sessionId:string,enabled:boolean):Promise<ContinuousQualityStatus>{
  const previous=this.continuousQualityQueue.get(sessionId)??Promise.resolve();
  const run=previous.then(()=>this.applyContinuousQuality(sessionId,enabled),()=>this.applyContinuousQuality(sessionId,enabled)).then(status=>{
   if(status.available){
    this.saveQuality(sessionId);
    if(this.qualityStorageErrors?.has(sessionId))status={...status,code:'CONTINUOUS_QUALITY_STORAGE_FAILED'};
   }
   for(const notify of this.qualityListeners)notify(sessionId);
   return status;
  });
  const tracked:Promise<unknown>=run.finally(()=>{if(this.continuousQualityQueue.get(sessionId)===tracked)this.continuousQualityQueue.delete(sessionId);});
  this.continuousQualityQueue.set(sessionId,tracked);
  return tracked as Promise<ContinuousQualityStatus>;
 }

 private async applyContinuousQuality(sessionId:string,enabled:boolean):Promise<ContinuousQualityStatus>{
  const agent=this.continuousQualityAgent(sessionId);
  if(agent===undefined)return {available:false,code:'CONTINUOUS_QUALITY_NO_SESSION',enabled:false};
  this.loadQuality(sessionId,agent);
  if(enabled===true){
    const previous=this.continuousQuality.get(sessionId);
    // 上一次关闭若 Team flush 未确认，旧 record 只是待恢复标记；重开必须换新 record，
    // 否则旧 reviewer 回包仍能通过 record 身份校验。
    const record:ContinuousQualityRecord=previous?.enabled===true?previous:{enabled:true,...(previous?.teamOwned===true?{teamOwned:true}:{})};
    record.enabled=true;
    this.continuousQuality.set(sessionId,record);
    this.continuousQualityGate?.prepare(agent,record);
    await this.raiseContinuousQualityEffort(agent,record);
    if(this.continuousQuality.get(sessionId)!==record||this.qualityLifetime.signal.aborted)return {available:false,enabled:false,code:'CONTINUOUS_QUALITY_NO_SESSION'};
    await this.enableContinuousQualityTeam(agent,record);
   return {available:true,code:null,enabled:true};
  }
  const record=this.continuousQuality.get(sessionId);
  if(record===undefined)return {available:true,code:null,enabled:false};
  record.enabled=false;
  this.continuousQualityGate?.release(sessionId);
  record.reviewing=false;
  try{record.reviewAbort?.();}catch{}
  delete record.reviewAbort;
  this.saveQuality(sessionId);
  await this.restoreContinuousQualityEffort(agent,record);
  if(this.continuousQuality.get(sessionId)!==record)return {available:false,code:'CONTINUOUS_QUALITY_NO_SESSION',enabled:false};
  if(!await this.restoreContinuousQualityTeam(agent,record)){
   return {available:true,code:'CONTINUOUS_QUALITY_TEAM_RESTORE_UNCONFIRMED',enabled:false};
  }
  if(this.continuousQuality.get(sessionId)===record)this.continuousQuality.delete(sessionId);
  return {available:true,code:null,enabled:false};
 }

 private continuousQualityAgent(sessionId:string):unknown{
  const agents=this.lookup('agents') as {get?:(id:string)=>unknown}|undefined;
  if(typeof agents?.get!=='function')return undefined;
  try{return agents.get(sessionId);}catch{return undefined;}
 }

 /** ADR-169 D4.2：把本会话的 reasoning effort 抬到该模型支持的最高档，原档位记在 record 里以便关闭还原。 */
 private async raiseContinuousQualityEffort(agent:unknown,record:ContinuousQualityRecord):Promise<void>{
  if(record.effortRestore!==undefined)return;
  try{
    const model=(agent as {model?:{current?:()=>unknown;select?:(selection:unknown)=>void}}).model;
   if(typeof model?.current!=='function'||typeof model?.select!=='function'){
    this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_EFFORT_UNAVAILABLE',{message:'agent.model.current/select is not available'});
    return;
   }
   const current=model.current() as {provider?:unknown;model?:unknown;reasoningEffort?:unknown}|undefined;
   if(current===undefined||typeof current.provider!=='string'||typeof current.model!=='string')return;
    const llm=this.lookup('llm') as {resolveModelInfo?:(provider:string,model:string)=>Promise<unknown>}|undefined;
   if(typeof llm?.resolveModelInfo!=='function'){
    this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_EFFORT_UNAVAILABLE',{message:'llm.resolveModelInfo is not available'});
    return;
   }
   const info=await llm.resolveModelInfo(current.provider,current.model) as {reasoning?:{efforts?:unknown}}|undefined;
   // await 期间用户可能换了模型或档位：只有仍是发起时那一次选择才写回，否则闭嘴让位。
   const after=model.current() as {provider?:unknown;model?:unknown;reasoningEffort?:unknown}|undefined;
   if(after===undefined||after.provider!==current.provider||after.model!==current.model)return;
   if((typeof after.reasoningEffort==='string'?after.reasoningEffort:null)!==(typeof current.reasoningEffort==='string'?current.reasoningEffort:null))return;
   const target=highestEffortId(info?.reasoning?.efforts);
   if(target===null)return;
   const currentEffort=typeof current.reasoningEffort==='string'?current.reasoningEffort:null;
   if(effortRankOf(target)<=effortRankOf(currentEffort))return;
   await model.select({provider:current.provider,model:current.model,reasoningEffort:target});
   record.effortRestore={provider:current.provider,model:current.model,previousEffort:currentEffort,target};
  }catch(error){
   this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_EFFORT_SKIPPED',{message:String((error as Error)?.message??error)});
  }
 }

 private async restoreContinuousQualityEffort(agent:unknown,record:ContinuousQualityRecord):Promise<void>{
   const saved=record.effortRestore;
   if(saved===undefined)return;
   record.effortRestore=undefined;
  try{
    const model=(agent as {model?:{current?:()=>unknown;select?:(selection:unknown)=>void}}).model;
   if(typeof model?.current!=='function'||typeof model?.select!=='function'){
    this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_EFFORT_RESTORE_UNAVAILABLE',{message:'agent.model.current/select is not available'});
    return;
   }
   const current=model.current() as {provider?:unknown;model?:unknown;reasoningEffort?:unknown}|undefined;
   // 用户期间动过模型或档位：不覆盖用户的新选择。
   if(current===undefined||current.provider!==saved.provider||current.model!==saved.model||current.reasoningEffort!==saved.target)return;
    const next:Record<string,unknown>={provider:saved.provider,model:saved.model};
    if(saved.previousEffort!==null)next.reasoningEffort=saved.previousEffort;
    await model.select(next);
  }catch(error){
   this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_EFFORT_RESTORE_SKIPPED',{message:String((error as Error)?.message??error)});
  }
 }

 /** ADR-169 D4.3：本会话开 Agent Teams；只在原先是关的时候记 teamOwned，关闭时只关自己开的。 */
 private async enableContinuousQualityTeam(agent:unknown,record:ContinuousQualityRecord):Promise<void>{
  const service=this.lookup('agentTeams') as {isEnabled?:(caller:unknown)=>boolean;setEnabled?:(agent:unknown,enabled:boolean,signal?:unknown)=>Promise<void>}|undefined;
  if(typeof service?.isEnabled!=='function'||typeof service?.setEnabled!=='function'){
    this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_TEAM_UNAVAILABLE',{message:'agentTeams service is not available'});
    return;
  }
  try{
    if(service.isEnabled(agent)===true)return;
    // 官方 setEnabled 先变更运行态再 flush：flush 失败时运行态可能已经是开，
    // 所以 ownership 必须在 await 之前记下，否则关闭时会漏关。
    record.teamOwned=true;
    await service.setEnabled(agent,true);
  }catch(error){
   this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_TEAM_SKIPPED',{message:String((error as Error)?.message??error)});
  }
 }

 private async restoreContinuousQualityTeam(agent:unknown,record:ContinuousQualityRecord):Promise<boolean>{
  if(record.teamOwned!==true)return true;
  const service=this.lookup('agentTeams') as {isEnabled?:(caller:unknown)=>boolean;setEnabled?:(agent:unknown,enabled:boolean,signal?:unknown)=>Promise<void>}|undefined;
  if(typeof service?.isEnabled!=='function'||typeof service?.setEnabled!=='function'){
    this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_TEAM_RESTORE_UNAVAILABLE',{message:'agentTeams service is not available'});
    return false;
  }
  try{
    // 官方 setEnabled 幂等：只有再次调用才会重试上一次失败的 flush。不能因为 isEnabled=false 就跳过。
    await service.setEnabled(agent,false);
    record.teamOwned=false;
    return true;
  }catch(error){
    this.ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_TEAM_RESTORE_SKIPPED',{message:String((error as Error)?.message??error)});
    return false;
  }
 }

 /** ADR-169：持续质量模式的系统提示段。只在 record.enabled 的会话里给出文本；其余为空串。 */
 private registerContinuousQualitySection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:(context?:unknown)=>string;interpolate:boolean}):()=>void;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     return promptCtx.systemPrompt.section({
      name:CONTINUOUS_QUALITY_SECTION,
      order:CONTINUOUS_QUALITY_ORDER,
      interpolate:false,
      text:(context?:unknown)=>{
       const agent=(context as {agent?:unknown}|undefined)?.agent;
       const id=(agent as {id?:unknown}|undefined)?.id;
       if(typeof id==='string')this.loadQuality(id,agent);
       return continuousQualitySectionText(typeof id==='string'&&this.continuousQuality.get(id)?.enabled===true);
      },
     });
    }catch(error){
     ctx.logger?.warn?.('SUITE_CONTINUOUS_QUALITY_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:continuous-quality');
  });
 }

 /** ADR-097：团队模式的 Lead 决策提示。只在团队模式开启且当前 agent 是根会话时注入；
  * 官方 TEAM_POLICY 已负责机制说明，这里只补“何时主动组队”的产品偏好。 */
 private registerTeamModeSection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:(context?:unknown)=>string;interpolate:boolean}):()=>void;getSectionOrder?:(name:string)=>number;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     let order=TEAM_MODE_ORDER;
     try{const official=promptCtx.systemPrompt.getSectionOrder?.('TEAM_POLICY');if(typeof official==='number'&&Number.isFinite(official))order=official+1;}catch{/* keep the documented fallback */}
     return promptCtx.systemPrompt.section({
      name:TEAM_MODE_SECTION,
      order,
      interpolate:false,
      text:(context?:unknown)=>{
       const agent=(context as {agent?:unknown}|undefined)?.agent;
       return teamModeSectionText(this.agentTeamsEnabled(agent),this.isRootAgent(agent));
      },
     });
    }catch(error){
     ctx.logger?.warn?.('SUITE_TEAM_MODE_SECTION_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:team-mode-guidance');
  });
 }

 /** ADR-061 / ADR-119：环境笔记段的注册。与 mcp-purpose 同一纪律：注册失败只记 warn，绝不因为一段笔记让会话起不来。 */
 private registerEnvironmentNotesSection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:(context?:unknown)=>string;interpolate:boolean}):()=>void;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     return promptCtx.systemPrompt.section({
      name:ENVIRONMENT_NOTES_SECTION,
      order:ENVIRONMENT_NOTES_ORDER,
      interpolate:false,
      text:(context?:unknown)=>notesSectionTextSync(notesPathOf(this.profileDir()),{
       agent:(context as {agent?:unknown}|undefined)?.agent,
       workingDirectory:this.lookup('workingDirectory'),
      }),
     });
    }catch(error){
     ctx.logger?.warn?.('SUITE_ENVIRONMENT_NOTES_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:environment-notes');
  });
 }

 private async readSshOptionsIfAvailable():Promise<EnvironmentNoteSshOption[]|undefined>{
  const sshService=this.sshServiceRef;
  if(!sshService)return undefined;
  try{
   const catalog=await sshService.listConnections();
   if(!catalog||catalog.available!==true)return undefined;
   return catalog.connections.map(c=>({id:c.id,label:c.label,host:c.host,port:c.port,user:c.user,agentAccess:c.agentAccess}));
  }catch{
   return undefined;
  }
 }

 private async buildEnvironmentNotesPayload(extra?:{id?:string;message?:string}):Promise<EnvironmentNotesStatePayload>{
  const notes=await readNotes(notesPathOf(this.profileDir()));
  if(!notes.available){
   return {
    available:false,
    code:notes.code,
    text:notes.text,
    bytes:notes.bytes,
    entries:[],
    preamble:'',
    legacyCount:0,
    ...(extra?.id!==undefined?{id:extra.id}:{}),
    ...(extra?.message!==undefined?{message:extra.message}:{}),
   };
  }
  const doc=parseEnvironmentNotes(notes.text);
  const sshConnections=await this.readSshOptionsIfAvailable();
  const entries:EnvironmentNoteReadEntry[]=sshConnections!==undefined
   ?attachEnvironmentNoteSshLinks(doc.entries,sshConnections)
   :doc.entries;
  return {
   available:true,
   code:null,
   text:notes.text,
   bytes:notes.bytes,
   entries,
   preamble:doc.preamble,
   legacyCount:doc.legacyCount,
   ...(sshConnections!==undefined?{sshConnections}:{}),
   ...(extra?.id!==undefined?{id:extra.id}:{}),
   ...(extra?.message!==undefined?{message:extra.message}:{}),
  };
 }

 /** 记一条环境事实（ADR-119 / ADR-129）：结构化校验并 upsert 到环境笔记文件。 */
 private rememberEnvironment(draft:EnvironmentNoteDraft):Promise<EnvironmentNoteRememberResult>{
  return upsertEnvironmentNote(notesPathOf(this.profileDir()),draft);
 }

 /** 按需读取环境笔记条目（ADR-119）：仅按当前会话 `.git` 项目隔离 `project:*`（未知则 fail-closed）。 */
 private async readEnvironmentNotes(filter:EnvironmentNoteReadFilter,agent?:unknown):Promise<EnvironmentNoteReadResult>{
  const sshConnections=await this.readSshOptionsIfAvailable();
  const sshMap=sshConnections!==undefined?new Map(sshConnections.map(conn=>[conn.id,conn])):undefined;
  return readEnvironmentNotesEntries(notesPathOf(this.profileDir()),filter,{
   agent,
   workingDirectory:this.lookup('workingDirectory'),
   ...(sshMap!==undefined?{resolveSshConnection:id=>sshMap.get(id)??null}:{}),
  });
 }

 /** 读一次运行期服务；缺服务返回 undefined，由调用方决定怎么降级，不在这里抛。 */
 private lookup(serviceName:string):unknown{
  return (this.ctx as unknown as {get(name:string):unknown}).get(serviceName);
 }

 /** 运行进程的 profile 目录；没有就是没有，不猜固定路径。 */
 private profileDir():string|null{
  const profile=this.lookup('profileContext') as {dir?:unknown}|undefined;
  return typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
 }


 /** ADR-097：官方团队服务是唯一状态源；读不到就返回 false（不注入提示），不猜。 */
 private agentTeamsEnabled(agent:unknown):boolean{
  const service=this.lookup('agentTeams') as {isEnabled?:(caller:unknown)=>boolean}|undefined;
  if(typeof service?.isEnabled!=='function')return false;
  try{return service.isEnabled(agent)===true;}catch{return false;}
 }

 /** ADR-097：只给根会话（Team Lead）注入额外提示，避免 teammate 继续拉团队。 */
 private isRootAgent(agent:unknown):boolean{
  const service=this.lookup('subagents') as {rootOf?:(caller:unknown)=>unknown}|undefined;
  if(typeof service?.rootOf!=='function')return false;
  try{return service.rootOf(agent)===agent;}catch{return false;}
 }

 /** 官方 configEditor 是可选服务：不存在时卡片显示不可用，不让整行插件依赖它。 */
 private configEditorService():ConfigEditorLike|undefined{
  const service=this.lookup('configEditor') as ConfigEditorLike|undefined;
  return service!==undefined&&service!==null&&typeof service.entries==='function'&&typeof service.edit==='function'?service:undefined;
 }

 private officialAgentTeamEntry(editor:ConfigEditorLike):AgentTeamEntryLike|null{
  return officialAgentTeamEntryOf(editor.entries?.());
 }

 /** 只把用户显式覆盖项写回 profile patch；官方 bundle 的默认值不能复制成用户覆盖，
  *  否则未来官方默认值变化会被旧的显式值盖住。 */
 private officialAgentTeamLayer(editor:ConfigEditorLike,entry:ConfigEditorEntryLike):{found:boolean;inherited:Record<string,unknown>;override:Record<string,unknown>;effective:Record<string,unknown>;readError:boolean}{
  let inherited:Record<string,unknown>={};
  let override:Record<string,unknown>={};
  let found=false;
  let readError=false;
  const configuration=editor.configuration;
  if(typeof configuration==='function'){
   try{
    for(const row of configuration.call(editor)){
     const candidate=row?.entry;
     // Match both id and package name. A legacy @deepseek-ai/dsh-experimental-agent-team row may share the
     // same id but has an incompatible schema (maxMembers etc.); its override must never be copied into the
     // official @deepseek-ai/dsh-agent-team row.
     if(candidate?.options?.id!==entry.options?.id||candidate?.options?.name!==entry.options?.name)continue;
     found=true;
     if(row.inherited&&typeof row.inherited==='object')inherited={...row.inherited};
     if(row.override&&typeof row.override==='object')override={...row.override};
     break;
    }
   }catch{ readError=true; }
  }
  const raw=entry.options?.config&&typeof entry.options.config==='object'&&!Array.isArray(entry.options.config)?{...entry.options.config as Record<string,unknown>}:{};
  return {found,inherited,override,effective:{...inherited,...raw,...override},readError};
 }

 private teamModeStatusCore(editor:ConfigEditorLike|undefined=this.configEditorService()):TeamModeStatus{
  if(editor===undefined)return {available:false,code:'TEAM_MODE_CONFIG_UNAVAILABLE',defaultEnabled:false};
  let entry:AgentTeamEntryLike|null;
  try{entry=this.officialAgentTeamEntry(editor);}
  catch{return {available:false,code:'TEAM_MODE_AGENT_TEAM_UNREADABLE',defaultEnabled:false};}
  if(entry===null)return {available:false,code:'TEAM_MODE_AGENT_TEAM_UNAVAILABLE',defaultEnabled:false};
  const layer=this.officialAgentTeamLayer(editor,entry as ConfigEditorEntryLike);
  if(layer.readError)return {available:false,code:'TEAM_MODE_AGENT_TEAM_UNREADABLE',defaultEnabled:false};
  return {available:true,code:null,defaultEnabled:layer.effective.defaultEnabled===true};
 }
}
