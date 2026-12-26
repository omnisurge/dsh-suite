import type {Context} from '@deepseek-ai/cordis';
import {getDshRuntimeVersion} from '@deepseek-ai/dsh-app-boot';
import {installAcpPressure} from './acp-context-pressure.js';
import type {AccountRequest,AccountFrame} from './acp-types.js';
import {Remote,TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import {createAcpLeadService,type AcpLeadService} from './acp-lead-service.js';
import {createAcpService,type AcpCredentialProviderLike,type AcpService} from './acp-service.js';
import {withBridgeCatalog} from './acp-mcp-bridge.js';
import {registerAcpTools} from './acp-tools.js';
import {
 ACP_LEAD_PROVIDER,
 type AcpAgentDeleteRequest,
 type AcpAgentDeleteResult,
 type AcpAgentSaveRequest,
 type AcpAgentSaveResult,
 type AcpAgentsCatalog,
 type AcpCancelRunRequest,
 type AcpCancelRunResult,
 type AcpCheckCliUpdatesRequest,
 type AcpCheckCliUpdatesResult,
 type AcpDecidePermissionRequest,
 type AcpDecidePermissionResult,
 type AcpInspectCredentialRefRequest,
 type AcpInspectCredentialRefResult,
 type AcpLeadActivateRequest,
 type AcpLeadSwitchAccountRequest,
 type AcpLeadConfigUpdateRequest,
 type AcpLeadPermissionDecisionRequest,
 type AcpLeadPermissionDecisionResult,
 type AcpLeadRestoreRequest,
 type AcpLeadSessionView,
 type AcpLeadStreamFrame,
 type AcpProbeAgentRequest,
 type AcpProbeAgentResult,
 type AcpRunsStreamFrame,
 type AcpSettingsUpdateRequest,
 type AcpSettingsUpdateResult,
 type AcpUpgradeCliRequest,
 type AcpUpgradeCliResult,
} from './acp-types.js';
import {MANAGED_ROW_PREFIX,discoverManagedAuthority,managedCatalog} from './mcp-managed.js';
import {mcpRowsOf,type LoaderLike} from './mcp-servers.js';

export const name='omnisurge-acp';
export const inject=['tools'];
declare module '@deepseek-ai/cordis' {interface Context {omnisurgeAcp:AcpHost;}}
export function apply(ctx:Context, config:{contextPressure?:boolean} = {}){
 new AcpHost(ctx);
 if(config.contextPressure===false)return;
 if(!'__OMNISURGE_VERIFIED_RUNTIMES__'.split(',').includes(getDshRuntimeVersion())){
  ctx.logger.warn('ACP_CONTEXT_PRESSURE_UNAVAILABLE: 当前宿主版本尚未验证，保留原生统计。');
  return;
 }
 ctx.inject(['sessionData','sessionProjections','tokenMeter','sessionController','sessions'] as never[],async scope=>{
  const undo=await installAcpPressure(scope);
  scope.effect(()=>undo,'omnisurge acp: restore native context pressure');
 });
}

function combined(left?:AbortSignal,right?:AbortSignal):AbortSignal|undefined{
 if(!left)return right;
 if(!right)return left;
 return AbortSignal.any([left,right]);
}

export class AcpHost extends TypertRemoteService {
 readonly version:string='__OMNISURGE_PACKAGE_VERSION__';
 private readonly acpService:AcpService;
 private readonly acpLeadService:AcpLeadService;
 private readonly lifetimeAbort=new AbortController();

 constructor(ctx:Context){
  super(ctx,'omnisurgeAcp');
  const bridgeCtx=withBridgeCatalog(ctx);
  this.acpService=createAcpService({
   ctx:bridgeCtx,
   profileDir:()=>this.profileDir(),
   credentials:()=>ctx.get('credentials') as AcpCredentialProviderLike|undefined,
   knownMcpServers:()=>this.knownMcpServerNames(),
   onCliMutated:agentId=>this.acpLeadService.invalidateAgentConnections(agentId),
   liveLead:(agentId,fingerprint)=>this.acpLeadService.liveAccountConnection(agentId,fingerprint),
  });
  this.acpLeadService=createAcpLeadService({
   ctx:bridgeCtx,
   store:this.acpService.store,
   onCodexTurn:(slot,sessionId,active)=>this.acpService.quota.turn(slot,sessionId,active),
   onCodexQuota:slot=>this.acpService.quota.notify(slot),
   readCodexAccount:async()=>{
    for await(const frame of this.acpService.account({id:'codex',action:'read'},this.lifetimeAbort.signal)){
     if(frame.kind==='result')return frame.view;
    }
    return undefined;
   },
   credentials:()=>ctx.get('credentials') as AcpCredentialProviderLike|undefined,
   knownMcpServers:()=>this.knownMcpServerNames(),
   getCachedDiscoveredOptions:agentId=>this.acpService.getCachedDiscoveredOptions(agentId),
   recordDiscoveredOptions:(agent,resolvedPath,options,capabilities,protocolVersion)=>
    this.acpService.recordDiscoveredOptions(agent,resolvedPath,options,capabilities,protocolVersion),
  });
  this.acpService.quota.start();
  ctx.effect(()=>async()=>{
   this.lifetimeAbort.abort();
   await Promise.all([this.acpService.dispose(),this.acpLeadService.dispose()]);
  },'omnisurge acp: cancel streams and dispose pools');
  ctx.on('session/disposed' as never,(session:unknown)=>{
   const rec=session as {id?:unknown;header?:{id?:unknown}}|undefined;
   const sessionId=typeof rec?.header?.id==='string'&&rec.header.id.trim().length>0
    ?rec.header.id.trim()
    :(typeof rec?.id==='string'?rec.id.trim():'');
   if(sessionId){
    void this.acpService.clearSession(sessionId,session);
    void this.acpLeadService.clearSession(sessionId);
   }
  },{global:true});
  ctx.effect(()=>registerAcpTools(ctx,this.acpService),'omnisurge: acp delegation agent tools');
  ctx.inject(['llm' as never],scope=>{
   const llm=scope.get('llm' as never) as {registerAdapter?:(providers:string[],adapter:unknown)=>((()=>void)|void)}|undefined;
   return llm?.registerAdapter?.([ACP_LEAD_PROVIDER],this.acpLeadService.adapter);
  });
 }

 private lookup(serviceName:string):unknown{
  return (this.ctx as unknown as {get(name:string):unknown}).get(serviceName);
 }

 private profileDir():string|null{
  const profile=this.lookup('profileContext') as {dir?:unknown}|undefined;
  return typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
 }

 private knownMcpServerNames():string[]{
  try{
   const loader=this.lookup('loader') as (LoaderLike&{entries?:()=>Iterable<{options?:{id?:unknown;name?:unknown}}>})|undefined;
   const rows=mcpRowsOf(loader);
   if(typeof loader?.entries==='function'){
    const entries=[...loader.entries()].map(entry=>{
     const options=entry?.options??{};
     return {id:options.id,name:options.name};
    });
    const authority=discoverManagedAuthority(entries,serviceName=>this.lookup(serviceName));
    if(authority){
     for(const row of managedCatalog(authority)){
      rows.push({rowId:MANAGED_ROW_PREFIX+row.name,serverName:row.name,enabled:row.entry.enabled!==false});
     }
    }
   }
   const names=new Set<string>();
   for(const row of rows)if(typeof row.serverName==='string'&&row.serverName.length>0)names.add(row.serverName);
   return [...names];
  }catch{
   return [];
  }
 }

 @Remote
 async acpAgentsCatalog():Promise<AcpAgentsCatalog>{
  return this.acpService.catalog();
 }

 @Remote
 async saveAcpAgent(request:AcpAgentSaveRequest):Promise<AcpAgentSaveResult>{
  const result=await this.acpService.saveAgent(request.agent);
  if(result.ok){
   (this.ctx as unknown as {emit?:(event:string,...args:unknown[])=>void}).emit?.('llm/adapters-updated');
  }
  return result;
 }

 @Remote
 async deleteAcpAgent(request:AcpAgentDeleteRequest):Promise<AcpAgentDeleteResult>{
  const result=await this.acpService.deleteAgent(request.id);
  if(result.ok){
   (this.ctx as unknown as {emit?:(event:string,...args:unknown[])=>void}).emit?.('llm/adapters-updated');
  }
  return result;
 }

 @Remote
 async updateAcpSettings(request:AcpSettingsUpdateRequest):Promise<AcpSettingsUpdateResult>{
  return this.acpService.updateSettings(request);
 }

 @Remote
 async probeAcpAgent(request:AcpProbeAgentRequest):Promise<AcpProbeAgentResult>{
  return this.acpService.probeAgent(request.id,request.previewModel,(id,options,slot)=>{
   this.acpLeadService.syncDiscoveredOptions(id,options,slot);
   (this.ctx as unknown as {emit?:(event:string,...args:unknown[])=>void}).emit?.('llm/adapters-updated');
  });
 }

 @Remote
 async checkAcpCliUpdates(request?:AcpCheckCliUpdatesRequest):Promise<AcpCheckCliUpdatesResult>{
  return this.acpService.checkAcpCliUpdates(request);
 }

 @Remote
 async upgradeAcpCli(request:AcpUpgradeCliRequest):Promise<AcpUpgradeCliResult>{
  const result=await this.acpService.upgradeAcpCli(request);
  if(result.ok){
   (this.ctx as unknown as {emit?:(event:string,...args:unknown[])=>void}).emit?.('llm/adapters-updated');
  }
  return result;
 }

 @Remote
 async inspectAcpCredentialRef(request:AcpInspectCredentialRefRequest):Promise<AcpInspectCredentialRefResult>{
  return this.acpService.inspectCredentialRef(request.ref);
 }

 @Remote({mode:'stream'})
 followAcpQuota(signal?:AbortSignal):AsyncIterable<AccountFrame>{
  return this.acpService.quota.watch(combined(signal,this.lifetimeAbort.signal));
 }

 @Remote({mode:'stream'})
 acpAccount(request:AccountRequest,signal?:AbortSignal):AsyncIterable<AccountFrame>{
  return this.acpService.account(request,combined(signal,this.lifetimeAbort.signal));
 }

 @Remote({mode:'stream'})
 followAcpRuns(signal?:AbortSignal):AsyncIterable<AcpRunsStreamFrame>{
  return this.acpService.followRuns(combined(signal,this.lifetimeAbort.signal));
 }

 @Remote
 async decideAcpPermission(request:AcpDecidePermissionRequest):Promise<AcpDecidePermissionResult>{
  return this.acpService.decidePermission({
   runId:request.runId,
   requestId:request.requestId,
   allow:request.allow,
   ...(request.reason?{reason:request.reason}:{}),
   actor:'human',
  });
 }

 @Remote
 async cancelAcpRun(request:AcpCancelRunRequest):Promise<AcpCancelRunResult>{
  return this.acpService.cancelRun({runId:request.runId,enforceSession:false});
 }

 @Remote
 async activateAcpLead(request:AcpLeadActivateRequest):Promise<AcpLeadSessionView>{
  return this.acpLeadService.activateLead(request);
 }

 @Remote
 async switchAcpLeadAccount(request:AcpLeadSwitchAccountRequest):Promise<AcpLeadSessionView>{
  return this.acpLeadService.switchLeadAccount(request);
 }

 @Remote
 async restoreAcpLeadNative(request:AcpLeadRestoreRequest):Promise<AcpLeadSessionView>{
  return this.acpLeadService.restoreNative(request);
 }

 @Remote
 async updateAcpLeadConfig(request:AcpLeadConfigUpdateRequest):Promise<AcpLeadSessionView>{
  return this.acpLeadService.updateLeadConfig(request);
 }

 @Remote
 async decideAcpLeadPermission(request:AcpLeadPermissionDecisionRequest):Promise<AcpLeadPermissionDecisionResult>{
  return this.acpLeadService.decideLeadPermission(request);
 }

 @Remote
 async listAcpLeadStates():Promise<AcpLeadSessionView[]>{
  return this.acpLeadService.listLeadStates();
 }

 @Remote({mode:'stream'})
 followAcpLeadStates(signal?:AbortSignal):AsyncIterable<AcpLeadStreamFrame>{
  return this.acpLeadService.followLeadStates(combined(signal,this.lifetimeAbort.signal));
 }
}
