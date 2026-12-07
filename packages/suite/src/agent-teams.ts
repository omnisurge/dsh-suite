import type {Context} from '@deepseek-ai/cordis';
import {Remote,TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import z from '@deepseek-ai/schemastery';
// 同一份 JSON 声明（与 limit-mode.ts 共用），不再有两处常量。
import limits from './limits.json' with {type:'json'};
import {agentTeamsRowOf} from './agent-teams-row.js';
import {ENVIRONMENT_NOTES_ORDER,ENVIRONMENT_NOTES_SECTION,applyEnvironmentNotesMigration,auditEnvironmentNotesMigration,attachEnvironmentNoteSshLinks,deleteEnvironmentNote,notesPathOf,notesSectionTextSync,parseEnvironmentNotes,previewEnvironmentNoteDelete,previewEnvironmentNoteWrite,readEnvironmentNotesEntries,readNotes,upsertEnvironmentNote,writeNotes} from './environment-notes.js';
import {LIMIT_MODE_ORDER,LIMIT_MODE_SECTION,firstReadableSelection,limitModeSectionText,matchesLimitModels,normalizeLimitMode,selectionOf} from './limit-mode.js';
import type {LimitModeConfig} from './limit-mode.js';
import type {SshService} from './ssh-service.js';
import {TEAM_MODE_ORDER,TEAM_MODE_SECTION,officialAgentTeamEntryOf,teamModeSectionText} from './team-mode.js';
import type {AgentTeamEntryLike} from './team-mode.js';
import {registerEnvironmentTool} from './tool.js';
import type {EnvironmentNoteDraft,EnvironmentNoteMigrationDecision,EnvironmentNoteMigrationPreview,EnvironmentNoteMigrationResult,EnvironmentNoteReadEntry,EnvironmentNoteReadFilter,EnvironmentNoteReadResult,EnvironmentNoteRememberResult,EnvironmentNoteSshOption,EnvironmentNotesStatePayload,LimitModeStatus,TeamModeStatus} from './types.js';

/** 卡片自己的行（ADR-060 D1 / ADR-062 / ADR-151）：这张设置卡编辑的事实（极限模式）就住在这行的配置里，
 * 并且极限模式、团队模式与环境笔记的运行时业务也归属这一个独立 Host 插件。 */
export const name='omnisurge-agent-teams';
export const inject=['tools'];
/** 默认值与运行期权威（limit-mode.ts 的 normalizeLimitMode）必须一致；两侧一致性由 test/agent-teams-row.test.mjs 断言，不靠注释。 */
export const LimitMode=z.object({
 enabled:z.boolean().default(false).description('Inject the user-authored prompt section when the current model matches.'),
 models:z.array(z.string()).default([...limits.defaultModels]).max(limits.maxModels).description('Model id patterns (case-insensitive substring); an empty list never matches.'),
 text:z.string().default(limits.extremePromptText).max(limits.maxText).description('Built-in prompt text for extreme mode (not user-editable in the card; shipped constant).'),
});
export const Config=z.object({
 // volatile() 不是装饰：官方 settings.describe() 对每个 entry 调 volatileForm(schema)，返回 undefined 的命名空间
 // 整条不进 describe 镜像——不标 volatile，这张卡的命名空间永远不会被服务，configForms.mutate 也会抛
 // "has no volatile fields"，卡在真机上根本不存在。它同时是「改完不用重启」的机制：loader 的 _commitVolatile
 // 只在 volatile 字段变化时把新值提交进运行中的引用（cordis-plugin-loader），普通字段变化才重启 fiber。
 limitMode:LimitMode.description('Extreme mode: one user-authored system-prompt section, only for matching models (off by default).').volatile(),
});
export type AgentTeamsConfig={limitMode?:unknown};

interface ConfigEditorEntryLike{options?:{id?:unknown;name?:unknown;config?:unknown;};}
interface ConfigEditorConfigurationLike{entry?:ConfigEditorEntryLike;inherited?:Record<string,unknown>;override?:Record<string,unknown>;}
interface ConfigEditorLike{
 entries?:()=>Iterable<ConfigEditorEntryLike>;
 configuration?:()=>Iterable<ConfigEditorConfigurationLike>;
 edit?:(entry:ConfigEditorEntryLike,change:(current:Record<string,unknown>,inherited:Record<string,unknown>)=>Record<string,unknown>)=>Promise<unknown>;
}

declare module '@deepseek-ai/cordis' {interface Context {omnisurgeAgentTeams:AgentTeamsHost;}}
export function apply(ctx:Context,config?:AgentTeamsConfig){new AgentTeamsHost(ctx,config);}

export class AgentTeamsHost extends TypertRemoteService {
 readonly version:string='__OMNISURGE_PACKAGE_VERSION__';
 /** ADR-058：极限模式的配置快照读取器。volatile 配置每一步重读，不在构造时冻结。 */
 private readonly limitModeConfig:()=>LimitModeConfig;
 /** ADR-151: optional SSH service provided by `@omnisurge/dsh-suite/ssh` for environment notes links & migration. */
 private sshServiceRef:SshService|null=null;

 constructor(ctx:Context,config?:AgentTeamsConfig){
  super(ctx,'omnisurgeAgentTeams');
  ctx.inject(['omnisurgeSsh' as never],scope=>{
   const host=scope.get('omnisurgeSsh' as never) as {sshService?:SshService}|undefined;
   const svc=host?.sshService??null;
   this.sshServiceRef=svc;
   return ()=>{if(this.sshServiceRef===svc)this.sshServiceRef=null;};
  });
  // ADR-062 / ADR-151：优先读本行接收到的 volatile config（_commitVolatile 原地更新无需重启），
  // 若测试直接 new AgentTeamsHost(ctx) 未传 config，则回退读取 loader 中的 agent-teams 行配置。
  this.limitModeConfig=()=>normalizeLimitMode(config?.limitMode!==undefined?config.limitMode:this.agentTeamsRow()?.config.limitMode);
  this.registerLimitModeSection(ctx);
  this.registerEnvironmentNotesSection(ctx);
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

 /** 环境笔记的读：文件是权威，读失败如实报不可用；附带解析后条目、legacy 与退役 server 计数。 */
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
  const retiredServerCount=res.retiredServerCount??res.entries.filter(item=>item.kind==='server').length;
  const migrationNeededCount=res.migrationNeededCount??res.entries.filter(item=>item.format==='legacy'||item.kind==='server').length;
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
    retiredServerCount,
    migrationNeededCount,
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
   retiredServerCount,
   migrationNeededCount,
   ...(sshConnections!==undefined?{sshConnections}:{}),
  };
 }

 /** ADR-119 / ADR-129 / ADR-131：只读扫描 legacy 与退役 server 环境笔记，产出建议迁移动作与 SSH 预览，不写磁盘。 */
 @Remote
 async previewEnvironmentNotesMigration():Promise<EnvironmentNoteMigrationPreview>{
  const notes=await readNotes(notesPathOf(this.profileDir()));
  if(!notes.available){
   return {available:false,code:notes.code,totalLegacy:0,retiredServerCount:0,migrationNeededCount:0,items:[]};
  }
  const sshService=this.sshServiceRef;
  const catalog=sshService?await sshService.listConnections().catch(()=>null):null;
  const existingSsh=catalog&&catalog.available?catalog.connections:[];
  const preview=auditEnvironmentNotesMigration(notes.text,existingSsh);
  if((!catalog||!catalog.available)&&(preview.retiredServerCount??0)>0){
   return {available:false,code:catalog?.code??'ENVIRONMENT_NOTE_SSH_SERVICE_UNAVAILABLE',totalLegacy:0,retiredServerCount:0,migrationNeededCount:0,items:[]};
  }
  return preview;
 }

 /** ADR-119 / ADR-129 / ADR-131：执行已选定的环境笔记迁移计划（落盘前必须生成同目录备份，支持原子迁移至 SSH）。 */
 @Remote
 async applyEnvironmentNotesMigration(decisions:EnvironmentNoteMigrationDecision[]):Promise<EnvironmentNoteMigrationResult>{
  const sshService=this.sshServiceRef;
  const result=await applyEnvironmentNotesMigration(notesPathOf(this.profileDir()),decisions,sshService?{
   listConnections:async()=>{
    const catalog=await sshService.listConnections();
    if(!catalog.available)throw new Error(catalog.code??'SSH_REGISTRY_UNAVAILABLE');
    return catalog.connections;
   },
   createConnection:(draft)=>sshService.saveConnection({
    id:draft.id,
    label:draft.label,
    host:draft.host,
    port:draft.port,
    user:draft.user,
    purpose:draft.purpose,
    agentAccess:'off',
    privateKeySource:'keep',
   },'create'),
   deleteConnection:(id)=>sshService.deleteConnection(id),
  }:undefined);
  const sshConnections=await this.readSshOptionsIfAvailable();
  const entries:EnvironmentNoteReadEntry[]=sshConnections!==undefined
   ?attachEnvironmentNoteSshLinks(result.entries,sshConnections)
   :result.entries;
  return {
   ...result,
   entries,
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

 @Remote
 async limitModeStatus():Promise<LimitModeStatus>{
  const config=this.limitModeConfig();
  const prompt=this.lookup('systemPrompt');
  const available=prompt!==undefined&&prompt!==null;
  const agents=this.lookup('agents') as {list?:()=>unknown[]}|undefined;
  // ADR-069 D2 (0.2.2-3): reading only list[0] printed "model unknown" on a real profile whose first
  // agent had no selection yet, and the page turned that into a false "current model does not match".
  // The traversal lives in limit-mode.ts so the rule is unit-tested, not restated here.
  const selection=firstReadableSelection({get:(name:string)=>this.lookup(name)},agents);
  return {available,code:available?null:'LIMIT_MODE_UNAVAILABLE',enabled:config.enabled,models:config.models,textLength:config.text.trim().length,text:config.text,selection,matched:matchesLimitModels(config.models,selection)};
 }

 private registerLimitModeSection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:(context?:unknown)=>string;interpolate:boolean}):()=>void;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     return promptCtx.systemPrompt.section({
      name:LIMIT_MODE_SECTION,
      order:LIMIT_MODE_ORDER,
      interpolate:false,
      // ADR-058 D2：按 agent 判定，每次组装重算；不命中返回空串，等价于没有这一段。
      text:(context?:unknown)=>limitModeSectionText(this.limitModeConfig(),selectionOf({get:name=>this.lookup(name)},(context as {agent?:unknown}|undefined)?.agent)).text,
     });
    }catch(error){
     ctx.logger?.warn?.('SUITE_LIMIT_MODE_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:limit-mode');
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
       sessionProjections:this.lookup('sessionProjections'),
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
    retiredServerCount:0,
    migrationNeededCount:0,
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
   retiredServerCount:doc.retiredServerCount??doc.entries.filter(item=>item.kind==='server').length,
   migrationNeededCount:doc.migrationNeededCount??doc.entries.filter(item=>item.format==='legacy'||item.kind==='server').length,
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
   sessionProjections:this.lookup('sessionProjections'),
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

 /** 极限模式配置的宿主行（ADR-062）：按模块名发现，找不到就是找不到。 */
 private agentTeamsRow(){
  const loader=this.lookup('loader') as {entries?:()=>Iterable<{options?:{id?:unknown;name?:unknown;config?:unknown}}>}|undefined;
  if(typeof loader?.entries!=='function')return null;
  const entries=[...loader.entries()].map(entry=>{const options=entry?.options??{};return {id:options.id,name:options.name,config:options.config};});
  return agentTeamsRowOf(entries as unknown as {id?:unknown;name?:unknown;config?:unknown}[]);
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
