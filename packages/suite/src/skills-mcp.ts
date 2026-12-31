import type {Context, Volatile} from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import {createConnectorTasks} from './connector-tasks.js';
import {attachGithubActions, githubBindingSchema, type GithubBinding} from './github-actions.js';
import {GithubConnection} from './github-connection.js';
import type {GithubConnectionInput, GithubConnectionReply} from './types.js';
import {Remote,TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import {isAbsolute} from 'node:path';
import {resolveDshHome} from './dsh-home.js';
import {readSkillsCatalog} from './skills-catalog.js';
import {CLIENT_ADAPTERS,SUITE_V2_CLIENT,SUITE_OAUTH_CLIENT,addMcpServer,loopbackOrigin,mcpToolRows,probeMcpServer,readMcpServers,removeMcpServer,setMcpServerEnabled,updateMcpServer,withProfileLock} from './mcp-servers.js';
import type {LoaderLike,ToolsLike} from './mcp-servers.js';
import {createToolCatalog,type ToolCatalog} from './tool-catalog.js';
import {createPurposeStore,PURPOSE_SECTION_NAME,PURPOSE_SECTION_ORDER,purposeUnavailable} from './mcp-purpose.js';
import type {McpPurposeRow,PurposeStore} from './mcp-purpose.js';
import {createConnectorTemplatesStore,connectorTemplatesUnavailable,type ConnectorTemplatesStore} from './connector-templates-store.js';
import {createDisclosureStore,type DisclosureStore} from './mcp-disclosure-store.js';
import {DISCLOSURE_SECTION_NAME,DISCLOSURE_SECTION_ORDER,createMcpDisclosureController,type DisclosureAgentLike,type McpDisclosureController} from './mcp-disclosure.js';
import {registerMcpDisclosureTools} from './mcp-disclosure-tool.js';
import {discoverManagedAuthority} from './mcp-managed.js';
import {createSkill,readSkill,removeSkill,updateSkill} from './skills-manage.js';
import type {SkillContext,SkillRegistryLike} from './skills-manage.js';
import type {ConnectorTemplatesSnapshot,ConnectorTemplatesWriteResult,HostLivenessFrame,McpDisclosureConfigInput,McpDisclosureSnapshot,McpDisclosureWriteResult,McpProbeResult,McpPurposeServer,McpPurposeSnapshot,McpPurposeWriteResult,McpServerCatalog,McpServerDisclosurePolicy,McpServerDraft,McpServerMutation,SkillDocument,SkillDraft,SkillMutation,SkillScope,SkillsCatalog} from './types.js';

export const name='omnisurge-skills-mcp';
declare module '@deepseek-ai/cordis' {
 interface Events {
  'omnisurge/mcp-runtime'(prefix:string,name:string,action:'status'|'probe'):unknown;
 }
}
export const inject=['tools'];
declare module '@deepseek-ai/cordis' {interface Context {omnisurgeSkillsMcp:SkillsMcpHost;}}
export const Config=z.object({githubActions:githubBindingSchema});
export function apply(ctx:Context,config?:{githubActions:Volatile<GithubBinding>}){
 new SkillsMcpHost(ctx,config?.githubActions);
 const tasks=createConnectorTasks(ctx);
 ctx.provide('omnisurgeConnectors',tasks);
 if(config?.githubActions)attachGithubActions(ctx,tasks,config.githubActions);
}

export class SkillsMcpHost extends TypertRemoteService {
 readonly version:string='__OMNISURGE_PACKAGE_VERSION__';
 private readonly skillsAbort=new AbortController();
 private readonly catalog:ToolCatalog|undefined;
 /** ADR-032: the bypass-file store. The file is the write authority; this snapshot is the only read path. */
 private readonly purposes:PurposeStore;
 /** ADR-161: explicit per-row third-party connector template bindings. */
 private readonly connectorTemplates:ConnectorTemplatesStore;
 /** ADR-127: progressive MCP tool disclosure configuration store and per-agent restrict controller. */
 private readonly mcpDisclosureStore:DisclosureStore;
 private readonly mcpDisclosure:McpDisclosureController;

 private readonly github?:GithubConnection;

 constructor(ctx:Context,githubActions?:Volatile<GithubBinding>){
  super(ctx,'omnisurgeSkillsMcp');
  if(githubActions)this.github=new GithubConnection(ctx,ctx.fiber.entry?.options.id??'',githubActions);
  this.catalog=createToolCatalog(ctx);
  ctx.effect(()=>()=>{
   this.skillsAbort.abort();
  },'omnisurge skills-mcp: abort in-flight requests on dispose');
  // ADR-032 D2: apply reads the bypass file exactly once; the section then only ever reads this snapshot.
  // ctx.get, never a property access: a caller that builds this class on a context which never injected
  // profileContext (the lifecycle fixture, any future embedder) must not be answered with
  // 'cannot get property "profileContext" without inject' — the store degrades to its fail-closed state.
  this.purposes=createPurposeStore({
   profileDir:()=>this.profileDir(),
   loader:()=>ctx.get('loader'),
   // One row-identification rule for the whole plugin: the catalog's own, never a second table (D3).
   rowsOf:loader=>mcpToolRows(ctx,loader as LoaderLike|undefined),
  });
  // The read belongs to the plugin's effect scope, not to the constructor body: no IO at construction, and a
  // construction torn down before the read resolves disposes with the plugin. Still exactly one read.
  ctx.effect(()=>{
   void this.purposes.load();
   return ()=>{};
  },'omnisurge:mcp-purpose: the bypass file is read once, at apply time');
  this.connectorTemplates=createConnectorTemplatesStore({
   profileDir:()=>this.profileDir(),
  });
  ctx.effect(()=>{
   void this.connectorTemplates.load();
   return ()=>{};
  },'omnisurge:connector-templates: binding file is read once, at apply time');
  // ADR-127: MCP progressive tool disclosure store, per-agent restrict controller, L0 section, and permanent tools.
  this.mcpDisclosureStore=createDisclosureStore({
   profileDir:()=>this.profileDir(),
  });
  this.mcpDisclosure=createMcpDisclosureController({
   store:this.mcpDisclosureStore,
   tools:this.catalog??ctx.tools,
   serverRows:()=>mcpToolRows(ctx,ctx.get('loader') as LoaderLike|undefined),
   purposesByServer:rows=>this.purposesByServerName(rows),
   warn:(message,detail)=>{ctx.logger?.warn?.(message,detail);},
  });
  ctx.effect(()=>this.mcpDisclosure.attach(ctx),'omnisurge:mcp-disclosure: lifecycle sync and per-agent restrict');
  this.registerPurposeSection(ctx);
  this.registerMcpDisclosureSection(ctx);
  ctx.effect(()=>registerMcpDisclosureTools(ctx,{
   searchTools:(input,agent)=>this.mcpDisclosure.searchTools(input,agent as DisclosureAgentLike|undefined),
   loadTools:(agent,input)=>this.mcpDisclosure.loadTools(agent as DisclosureAgentLike|undefined,input),
  }),'omnisurge: mcp disclosure agent tools');
 }

 @Remote
 async githubConnection(input:GithubConnectionInput,signal?:AbortSignal):Promise<GithubConnectionReply>{
  if(!this.github)return {code:'SETTINGS_UNAVAILABLE'};
  return this.github.request(this.ctx,input,signal);
 }

 @Remote({mode:'stream'})
 async *followSkillsMcpState(signal?:AbortSignal):AsyncIterable<HostLivenessFrame>{
  if(this.skillsAbort.signal.aborted||signal?.aborted)return;
  const combinedSignal=signal?AbortSignal.any([signal,this.skillsAbort.signal]):this.skillsAbort.signal;
  yield {active:true};
  if(combinedSignal.aborted)return;
  await new Promise<void>(resolve=>{
   combinedSignal.addEventListener('abort',()=>resolve(),{once:true});
  });
 }

 @Remote
 async listSkills(options:{cwd?:string}):Promise<SkillsCatalog>{
  // ADR-027: the catalog merges the registry's global layer with a local-root scan; both need the same
  // workspace selector, and the scan needs the harness config root the writes use.
  return readSkillsCatalog(this.ctx.get('skills'),{
   cwd:typeof options?.cwd==='string'&&options.cwd.length>0?options.cwd:this.workspaceDirectory(),
   dshHome:resolveDshHome(undefined,process.env),
   signal:this.skillsAbort.signal,
  });
 }

 /** The server rows the page shows: live Loader facts plus the profile patch that owns them. */
 @Remote
 async listMcpServers():Promise<McpServerCatalog>{
  return readMcpServers(this.mcpContext());
 }

 /** Add one server row: static goes to official config.servers, OAuth to the Suite profile patch. */
 @Remote
 async addMcpServer(draft:McpServerDraft):Promise<McpServerMutation>{
  return addMcpServer(this.mcpContext(),draft);
 }

 /** Replace the fields the page owns on one editable row (official entry or Suite patch row). */
 @Remote
 async updateMcpServer(rowId:string,draft:McpServerDraft):Promise<McpServerMutation>{
  return updateMcpServer(this.mcpContext(),rowId,draft);
 }

 /** Remove one editable row; bundle-provided and non-Suite patch rows use the separate bundle toggle. */
 @Remote
 async removeMcpServer(rowId:string):Promise<McpServerMutation>{
  const result=await removeMcpServer(this.mcpContext(),rowId);
  try{await this.connectorTemplates.unbindIfPresent(rowId);}
  catch(error){this.ctx.logger?.warn?.('SUITE_CONNECTOR_TEMPLATE_UNBIND_FAILED',{rowId,message:String((error as Error)?.message??error)});}
  return result;
 }

 /** ADR-122: disable/enable one bundle-provided row through its profile-patch disabled override. */
 @Remote
 async setMcpServerEnabled(rowId:string,enabled:boolean):Promise<McpServerMutation>{
  return setMcpServerEnabled(this.mcpContext(),rowId,enabled);
 }

 /** ADR-161: read explicit per-row third-party connector template bindings. */
 @Remote
 async readConnectorTemplates():Promise<ConnectorTemplatesSnapshot>{
  await this.connectorTemplates.load();
  return this.connectorTemplates.snapshot();
 }

 /** ADR-161: bind an explicit rowId to a curated third-party connector template with CAS revision fence. */
 @Remote
 async bindConnectorTemplate(input:{rowId:string;templateId:string;expectedRevision:number}):Promise<ConnectorTemplatesWriteResult>{
  return this.withTemplateLock(()=>this.connectorTemplates.bind(input));
 }

 /** ADR-161: remove a template binding (convert instance to Custom without touching server config). */
 @Remote
 async unbindConnectorTemplate(input:{rowId:string;expectedRevision:number}):Promise<ConnectorTemplatesWriteResult>{
  return this.withTemplateLock(()=>this.connectorTemplates.unbind(input));
 }

 /** ADR-032 D5: the purpose snapshot (memory, never a re-read of the bypass file) plus the current rows,
  * disabled ones included so the page can edit them. */
 @Remote
 async readMcpPurposes():Promise<McpPurposeSnapshot>{
  // F1: the page's read waits for the one apply-time read instead of answering with a fail-closed placeholder;
  // load() is idempotent, so this is still exactly one disk read per process.
  await this.purposes.load();
  return this.purposes.view(await this.purposeServers());
 }

 /** ADR-032 D5: per-key CAS write. An empty or whitespace-only purpose clears the key through the same CAS. */
 @Remote
 async writeMcpPurpose(input:{rowId:string;purpose:string;expectedRevision:number}):Promise<McpPurposeWriteResult>{
  return this.withPurposeLock(async()=>this.purposes.writePurpose(input,await this.purposeServers()));
 }

 /** ADR-161: deletion-only CAS cleanup for a row that may already be removed from the live catalog. */
 @Remote
 async clearMcpPurpose(input:{rowId:string;expectedRevision:number}):Promise<McpPurposeWriteResult>{
  return this.withPurposeLock(()=>this.purposes.clearPurpose(input));
 }

 /** ADR-032 D5/D7: the explicit "I filled something in, do not inject it yet" switch. */
 @Remote
 async setMcpRouting(input:{routing:boolean;expectedRevision:number}):Promise<McpPurposeWriteResult>{
  return this.withPurposeLock(()=>this.purposes.setRouting(input));
 }

 /** ADR-127: read MCP progressive disclosure configuration and live tool summary. */
 @Remote
 async readMcpDisclosure():Promise<McpDisclosureSnapshot>{
  await this.purposes.load();
  return this.mcpDisclosure.readSnapshot();
 }

 /** ADR-127: update global MCP disclosure mode / threshold with disk-checked CAS. */
 @Remote
 async setMcpDisclosureConfig(input:McpDisclosureConfigInput):Promise<McpDisclosureWriteResult>{
  return this.mcpDisclosureStore.setConfig(input);
 }

 /** ADR-127: update per-server MCP disclosure override ('default' removes override). */
 @Remote
 async setMcpServerDisclosure(serverName:string,policy:McpServerDisclosurePolicy,revision:number):Promise<McpDisclosureWriteResult>{
  return this.mcpDisclosureStore.setServerPolicy(serverName,policy,revision);
 }

 /** User-triggered live probe of one row's client report (ADR-030 D3): a real round trip, shown with a receipt. */
 @Remote
 async probeMcpServer(rowId:string):Promise<McpProbeResult>{
  return probeMcpServer(this.mcpContext(),rowId);
 }

 /** The body behind one editable skill row; the page calls this only after the user asks to edit. */
 @Remote
 async readSkill(name:string,scope?:SkillScope):Promise<SkillDocument>{
  return readSkill(this.skillContext(),name,scope);
 }

 @Remote
 async createSkill(draft:SkillDraft):Promise<SkillMutation>{
  return createSkill(this.skillContext(),draft);
 }

 @Remote
 async updateSkill(name:string,draft:SkillDraft):Promise<SkillMutation>{
  return updateSkill(this.skillContext(),name,draft);
 }

 @Remote
 async removeSkill(name:string,scope?:SkillScope):Promise<SkillMutation>{
  return removeSkill(this.skillContext(),name,scope);
 }

 private lookup(serviceName:string):unknown{
  return (this.ctx as unknown as {get(name:string):unknown}).get(serviceName);
 }

 private profileDir():string|null{
  const profile=this.lookup('profileContext') as {dir?:unknown}|undefined;
  return typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
 }

 /** The page has no Session binding, so the only workspace fact it can honestly share is the deployment
  * directory the public `workingDirectory` service was configured with: that is what makes project-root
  * discovery and project writes reachable at all (ADR-026 D1, ADR-027). */
 private workspaceDirectory():string|undefined{
  const service=this.lookup('workingDirectory') as {defaultDirectory?:unknown}|undefined;
  const declared=service?service.defaultDirectory:undefined;
  return typeof declared==='string'&&isAbsolute(declared)?declared:undefined;
 }

 /** Writes need the same workspace selector the catalog read uses (ADR-026). */
 private skillContext():SkillContext{
  return {
   cwd:this.workspaceDirectory(),
   dshHome:resolveDshHome(undefined,process.env),
   skills:this.lookup('skills') as SkillRegistryLike|undefined,
   signal:this.skillsAbort.signal,
  };
 }

 /** ADR-032 D3: register the named section on the plugin's own ctx — global, disposed with the plugin, and
  * evaluated on every assemble. A host whose runtime has no `systemPrompt` simply never runs the callback. */
 private registerPurposeSection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:()=>string;interpolate:boolean}):()=>void;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     return promptCtx.systemPrompt.section({
      name:PURPOSE_SECTION_NAME,
      order:PURPOSE_SECTION_ORDER,
      // ADR-032 D4: no interpolation — `{{`/`}}` stay exactly as the user typed them.
      interpolate:false,
      text:()=>this.purposes.sectionText(),
     });
    }catch(error){
     // A section that cannot register degrades to "no section": the session must never fail because of it.
     ctx.logger?.warn?.('SUITE_MCP_SECTION_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:mcp-purpose');
  });
 }

 /** ADR-127 D5: register the L0 progressive disclosure section (`order: 3120`, `interpolate: false`). */
 private registerMcpDisclosureSection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:()=>string;interpolate:boolean}):()=>void;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     return promptCtx.systemPrompt.section({
      name:DISCLOSURE_SECTION_NAME,
      order:DISCLOSURE_SECTION_ORDER,
      interpolate:false,
      text:()=>this.mcpDisclosure.sectionText(),
     });
    }catch(error){
     ctx.logger?.warn?.('SUITE_MCP_DISCLOSURE_SECTION_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:mcp-disclosure');
  });
 }

 private purposesByServerName(rows:readonly McpPurposeRow[]):Record<string,string>{
  try{
   const truth=this.purposes.snapshot();
   if(truth.unreadable!==undefined||truth.routing===false)return {};
   const mapped:Record<string,string>={};
   for(const row of rows){
    if(!row.enabled)continue;
    const purpose=truth.purposes[row.rowId];
    if(typeof purpose==='string'&&purpose.length>0)mapped[row.serverName]=purpose;
   }
   return mapped;
  }catch{return {};}
 }

 /** ADR-032 D5: the page's row list for key validation — the catalog's rows, disabled included. */
 private async purposeServers():Promise<McpPurposeServer[]>{
  const catalog=await readMcpServers(this.mcpContext());
  return catalog.servers.map(server=>({rowId:server.rowId,serverName:server.name,enabled:server.state!=='disabled'}));
 }

 /** ADR-032 D5: no profile means no lock and no bypass file; the write is refused with the code the page knows. */
 private async withPurposeLock<T>(work:()=>Promise<T>):Promise<T>{
  const profile=this.lookup('profileContext') as {patchPath?:string}|undefined;
  const patchPath=typeof profile?.patchPath==='string'?profile.patchPath:null;
  if(patchPath===null)throw purposeUnavailable();
  return withProfileLock(patchPath,work);
 }

 /** ADR-161: serialize connector-templates.json writes under the profile lock when available. */
 private async withTemplateLock<T>(work:()=>Promise<T>):Promise<T>{
  const profile=this.lookup('profileContext') as {patchPath?:string;dir?:string}|undefined;
  const dir=typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
  if(dir===null)throw connectorTemplatesUnavailable();
  const patchPath=typeof profile?.patchPath==='string'&&profile.patchPath.length>0?profile.patchPath:null;
  if(patchPath===null)return work();
  return withProfileLock(patchPath,work);
 }

 private mcpContext(){
  const profile=this.lookup('profileContext') as {patchPath?:string;dir?:string}|undefined;
  return {
   loader:this.lookup('loader') as LoaderLike|undefined,
   tools:this.catalog??this.lookup('tools') as ToolsLike|undefined,
   patchPath:typeof profile?.patchPath==='string'?profile.patchPath:null,
   profileDir:typeof profile?.dir==='string'?profile.dir:null,
   purposes:this.purposes,
   signal:this.skillsAbort.signal,
   // With no loopback origin there is nothing to ask, so the reader is absent: the page must not offer a probe
   // that can only come back empty (ADR-030 D3).
   runtime:loopbackOrigin(this.webServerOrigin())===null?undefined:(clientPackage:string,serverName:string,action:'status'|'probe')=>this.readMcpRuntime(clientPackage,serverName,action),
   // ADR-094 D5：按服务存在性判定，同一运行时只允许一条写路径（有官方 manager 时旧 patch 路径不再接管通用服务器）。
   managed:this.managedAuthority()??undefined,
  };
 }

 /** 官方 MCP manager 的权威句柄：行按模块名发现（entry id 由 profile 决定），服务缺一即视为不可用。 */
 private managedAuthority(){
  const loader=this.lookup('loader') as {entries?:()=>Iterable<{options?:{id?:unknown;name?:unknown}}>}|undefined;
  if(typeof loader?.entries!=='function')return null;
  const entries=[...loader.entries()].map(entry=>{const options=entry?.options??{};return {id:options.id,name:options.name};});
  return discoverManagedAuthority(entries,name=>this.lookup(name));
 }

 /** The official web server's own origin (bound listener). Reading it keeps the loopback status query off any
  * guessed port: no web server, or one that has not bound yet, simply means "no status to read". */
 private webServerOrigin():string|null{
  const service=this.lookup('webServer') as {getOrigin?:()=>string}|undefined;
  try{
   const origin=service?.getOrigin?.();
   return typeof origin==='string'&&origin.length>0?origin:null;
  }catch{
   return null;
  }
 }

 /** One client plugin's connection report through its own loopback control plane (ADR-030 D2). Bounded, and
  * any failure is reported as "no status" — a broken client must never break the server list. */
 private async readMcpRuntime(clientPackage:string,serverName:string,action:'status'|'probe'):Promise<unknown|null>{
  const adapter=CLIENT_ADAPTERS[clientPackage];
  if(!adapter)return null;
  const origin=loopbackOrigin(this.webServerOrigin());
  if(origin===null)return null;
  // Embedded clients share the Host. Their HTTP routes stay authenticated on registry-era hosts.
  if(clientPackage===SUITE_V2_CLIENT||clientPackage===SUITE_OAUTH_CLIENT){
   return this.ctx.bail('omnisurge/mcp-runtime',adapter.prefix,serverName,action)??null;
  }
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),1200);
  try{
   const response=await fetch(origin+adapter.prefix+'/'+encodeURIComponent(serverName)+'/'+action,{signal:controller.signal,headers:{accept:'application/json'}});
   if(!response.ok)return null;
   // The raw body crosses back; `mcp-servers` is the single place it becomes the public type (ADR-030 D2).
   return (await response.json()) as unknown;
  }catch{
   return null;
  }finally{
   clearTimeout(timer);
  }
 }
}
