import type {Context} from '@deepseek-ai/cordis';
import {DEFAULT_RELEASE_DIRECTORY,normalizePtcSdkDedup,normalizeSkillCacheRefreshBridge,normalizeUpdateSource} from './config.js';
import type {Config as SuiteConfig} from './config.js';
// ADR-068: type-only, so this manager module has no load-time dependency on the network capability. The
// package entry (the module that owns the dynamic import boundary) hands the factory in; a Host built
// without it has no external update source at all, which is exactly the pre-ADR-068 behaviour.
import type {ReleaseFetcherOptions,GitHubReleaseFetcher} from './github-release.js';
import type {} from '@deepseek-ai/dsh-api-gateway';
import type {} from '@deepseek-ai/dsh-app-boot';
import type {PluginInstallRequestId} from '@deepseek-ai/dsh-plugin-manager';
import type {PeerScope} from '@deepseek-ai/dsh-typert-protocol';
import {TypertRemoteService, Remote} from '@deepseek-ai/dsh-typert-protocol';
import {randomUUID} from 'node:crypto';
import {readFile,realpath,lstat,mkdir} from 'node:fs/promises';
import {dirname,resolve,join,sep,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runFixedBuildEntry,runCancellableExclusive} from './development.js';
// ADR-079: the install record shares the profile-state resolver and the atomic writer the boot guard and the
// healer already use — a second write path to profile state is exactly what that module exists to prevent.
import {profileStateDirectory,writeProfileState} from './recovery.js';
import type {UpgradeInstallRecord} from './types.js';
import {resolveDshHome} from './dsh-home.js';
import {SUITE_DEVELOPMENT_PROTOCOL,CAPABILITY_OWNERS,REQUIRED_CAPABILITIES} from './build-protocol.js';
import {ComponentInventory,readReleaseComponents,validateSourceComponentManifest,SUITE_PACKAGE} from './components.js';
import type {ComponentRuntimeProbe} from './components.js';
import {registerComponentTool,registerUpgradeTool} from './tool.js';
import {BootGuard} from './recovery.js';
import {StartupHealer} from './heal.js';
import {SuiteUpgrade} from './upgrade.js';
import {applyCompactionSmallWindowPreset,readCompactionBasicStatus,readCompactionModelCatalog,type CompactionBasicTuningDeps} from './compaction-basic-tuning.js';
import {attachPtcSdkDedup} from './ptc-sdk-dedup.js';
import type {PtcSdkDedupStats} from './ptc-sdk-dedup.js';
import {attachSkillCacheBridge,type SkillCacheBridgeHandle} from './skills-cache-bridge.js';
import {attachAttachmentMimeNormalizer} from './mime-sniff.js';
import type {CompactionBasicApplyResult,CompactionBasicStatus,CompactionModelCatalog,ComponentDefinition,ComponentSetStatus,DevelopmentOperation,DevelopmentStatus,HealRecord,HostRuntimeBuild,PtcSdkDedupStatus,SkillCacheRefreshBridgeStatus,UpgradeResult,UpgradeStatus} from './types.js';
export type {ComponentDefinition,ComponentStatus,ComponentSetStatus,RecoveryReceipt,UpgradeStatus,UpgradeResult,BuildCapabilities,BuildResult,ClientRuntimeBuild,DevelopmentOperation,DevelopmentStatus,HostRuntimeBuild} from './types.js';
/**
 * Everything that touches the plugin API lives here on purpose: this module is imported dynamically by the
 * package entry, so an official export rename or removal inside these imports fails *here*, where the entry
 * can name it, instead of failing the entry module itself (a load failure there leaves the plugin row with
 * an opaque error and no explanation of what to do next).
 */
/** The optional release-fetcher capability (ADR-068). Structural on purpose: this module knows the
 * "check and land a verified directory" contract, and the capability module owns how that is done. */
export type ReleaseFetcher=Pick<GitHubReleaseFetcher,'probe'|'download'>;
export type ReleaseFetcherFactory=(options:ReleaseFetcherOptions)=>ReleaseFetcher;
export function startHost(ctx:Context,config?:SuiteConfig,releaseFetcher?:ReleaseFetcherFactory):void{new SuiteDevelopment(ctx,config,releaseFetcher);}
/** The optional official config editor service; it is read with ctx.get, never declared as a required
 * inject, so a host without it still boots the Suite and settings toggles degrade honestly. */
interface ConfigEditorEntryLike{options?:{id?:unknown;name?:unknown;config?:unknown;};}
interface ConfigEditorConfigurationLike{entry?:ConfigEditorEntryLike;inherited?:Record<string,unknown>;override?:Record<string,unknown>;}
interface ConfigEditorLike{
 entries?:()=>Iterable<ConfigEditorEntryLike>;
 configuration?:()=>Iterable<ConfigEditorConfigurationLike>;
 edit?:(entry:ConfigEditorEntryLike,change:(current:Record<string,unknown>,inherited:Record<string,unknown>)=>Record<string,unknown>)=>Promise<unknown>;
}
declare module '@deepseek-ai/cordis' {interface Context {omnisurgeSuiteDev:SuiteDevelopment;}}
/** Read what the loaded business Host advertises; a missing or legacy advertisement is never treated as ready. */
function runtimeBuild(provided:unknown):HostRuntimeBuild|null{
 if(!provided||typeof provided!=='object')return null;
 const value=provided as Partial<HostRuntimeBuild>,capabilities=value.capabilities;
 if(typeof value.revision!=='string'||typeof value.protocol!=='string'||!capabilities)return null;
 return {revision:value.revision,protocol:value.protocol,capabilities:{hostStamped:capabilities.hostStamped===true,hostRemote:capabilities.hostRemote===true}};
}
export class SuiteDevelopment extends TypertRemoteService {
 private operation:DevelopmentOperation={epoch:0,phase:'idle',error:null,target:null};
 private closing=false;
 private abort=new AbortController();
 private pending:Promise<void>|undefined;
 private componentAbort=new AbortController();
 private upgradeAbort=new AbortController();
 private upgradePending:Promise<UpgradeResult>|undefined;
 /** ADR-040: the running DSH release as the page last observed it in its boot manifest. The boot manifest is
  * the only public fact that names the running release (no Host service carries it), so the Host keeps the
  * value the page asserted and never re-derives a range of its own. Empty means "not observed yet". */
 private assertedRuntime='';
 private readonly inventory:ComponentInventory;
 private readonly probe:ComponentRuntimeProbe;
 private readonly guard:BootGuard;
 private readonly healer:StartupHealer;
 private boot:Promise<void>|null=null;
 /** The one containment pass of this generation; every status read settles it. */
 private heal:Promise<unknown>|null=null;
 private readonly upgrade:SuiteUpgrade;
 private readonly releaseDirectory:()=>string;
 /** ADR-130: volatile switch and latest assembly observation for PTC `tools:sdk` dedup. */
 private readonly ptcSdkDedupConfig:()=>boolean;
 private ptcSdkDedupLastRun:PtcSdkDedupStats|null=null;
 /** ADR-147: volatile switch and runtime handle for `skills/change` -> client cache-refresh bridge. */
 private readonly skillCacheBridgeConfig:()=>boolean;
 private skillCacheBridge:SkillCacheBridgeHandle|null=null;
 constructor(ctx:Context,config?:SuiteConfig,releaseFetcher?:ReleaseFetcherFactory){
  super(ctx,'omnisurgeSuiteDev');
  this.releaseDirectory=()=>readConfigured(config?.releaseDirectory);
  this.ptcSdkDedupConfig=()=>this.readPtcSdkDedupEnabled(config);
  this.skillCacheBridgeConfig=()=>this.readSkillCacheBridgeEnabled(config);
  this.probe={
   loadedVersion:definition=>{
    const runtime=definition.runtime;
    if(runtime===null)return null;
    const advertised=ctx.get(runtime.service) as Record<string,unknown>|undefined,value=advertised?.[runtime.versionField];
    return typeof value==='string'&&value.length>0&&!value.startsWith('__')?value:null;
   },
   effectSnapshot:async definition=>{
    const spec=definition.effect;
    if(!spec)return null;
    const reporter=ctx.get(spec.service) as {snapshot?:()=>unknown}|undefined;
    return typeof reporter?.snapshot==='function'?reporter.snapshot() as import('./types.js').ComponentEffectSnapshot:null;
   },
   dispatchConfirmed:async definition=>{
    const dispatch=definition.runtime?.dispatch;
    if(!dispatch)return true;
    const key=dispatch.namespace+'/'+dispatch.method;
    if(!ctx.get(dispatch.namespace)||!ctx.typert.local.get(key)||!ctx.typert.local.hasSeen(key))return false;
    // A gateway invocation must name the Peer it speaks for: the Gateway never supplies a default. An
    // in-process owner Peer is the official statement of what the old absent-Peer default meant, and the
    // Context that creates it disposes it with this plugin, so one Peer covers every probe of this load.
    const connection=ctx.get('connection') as {createPeer?:(options:{principal:{kind:'owner'}})=>PeerScope}|undefined;
    const peer=connection?.createPeer?.({principal:{kind:'owner'}});
    // Without a Connection a Host-only composition cannot carry this dispatch at all: the static wiring
    // checks above are then the whole verdict, which is what this probe claimed before a live call existed.
    if(!peer)return true;
    await ctx.typertGateway.invoke({namespace:dispatch.namespace,method:dispatch.method,args:{},peer});
    return true;
   },
  };
  this.inventory=new ComponentInventory(ctx.pluginManager,this.probe);
  const state=async():Promise<string>=>{
   const profile=await realpath(ctx.profileContext.dir),directory=join(profile,'.omnisurge-suite','state');
   await mkdir(directory,{recursive:true,mode:0o700});
   if(await realpath(directory)!==directory)throw Error('BOOT_STATE_DIRECTORY_ALIAS');
   return profile;
  };
  this.guard=new BootGuard(async()=>{const profile=await state();return profile;},async component=>{
   const plugins=await ctx.pluginManager.listPlugins();
   const row=plugins.find(item=>item.patchId===component.rowId&&item.moduleName===component.module);
   if(!row)return {application:'absent',code:'BOOT_ROW_ABSENT'};
   if(row.readOnlyReason)return {application:'refused',code:row.readOnlyReason};
   if(!row.enabled)return {application:'skipped',code:'BOOT_ROW_ALREADY_DISABLED'};
   const changed=await ctx.pluginManager.setPluginEnabled(row.entryId,false);
   return {application:changed.application,code:changed.error?.code??null};
  },(message,detail)=>{ctx.logger?.warn?.(message,detail);},30000);
  this.healer=new StartupHealer({
   stateDirectory:async()=>{const profile=await state();return profile;},
   inventory:async()=>ctx.pluginManager.listPlugins(),
   toggle:async(entry,enabled)=>{
    const row=(await ctx.pluginManager.listPlugins()).find(item=>item.entryId===entry.entryId&&item.moduleName===entry.moduleName);
    if(!row)return {application:'absent',code:'HEAL_ENTRY_ABSENT'};
    const changed=await ctx.pluginManager.setPluginEnabled(row.entryId,enabled);
    // The diagnostic is forwarded verbatim: the failure text exists nowhere else, and the page decides
    // how to say it (AGENTS §5.10). The healer trims it before it reaches the durable log.
    return {application:changed.application,code:changed.error?.code??null,diagnostic:changed.error?.diagnostic??null};
   },
   notify:(message,detail)=>{ctx.logger?.warn?.(message,detail);},
   ownModules:async()=>{
    try{return (await this.definitions()).map(definition=>definition.module);}
    catch{return [];}
   },
   suiteVersion:async()=>{
    try{return await this.carriedVersion();}
    catch{return null;}
   },
   upgradeInFlight:()=>this.isSameProcessUpgradeInFlight(),
  });
  // ADR-068: the update source is configuration, and the fetched root is derived from the official
  // DSH_HOME. Only an explicit check probes the source; status never invokes the fetcher.
  const fetchedDirectory=()=>this.fetchedDirectory();
  const source=()=>normalizeUpdateSource(config?.updateSource);
  const fetcher=releaseFetcher?.({
   source,
   fetchedDirectory,
   currentVersion:async()=>String(JSON.parse(await readFile(join(await this.packageRoot(),'package.json'),'utf8')).version),
   // The candidate check is the install path's own code (ADR-068 D2): the fetcher records what it says.
   inspect:directory=>this.upgrade.inspect(directory),
   resolveCredential:ref=>this.resolveReleaseCredential(ref),
   lifetime:this.upgradeAbort.signal,
   logger:(message,detail)=>{ctx.logger?.warn?.(message,detail);},
  });
  this.upgrade=new SuiteUpgrade({
   releaseDirectory:this.releaseDirectory,
   fetchedDirectory,
   source,
   devUpdateUnlocked:()=>process.env.OMNISURGE_DEV_UPDATE==='1',
   ...(fetcher&&{probeRelease:request=>fetcher.probe(request),downloadRelease:(candidate,signal)=>fetcher.download(candidate,signal)}),
   currentManifest:async()=>{
    const manifest=JSON.parse(await readFile(join(await this.packageRoot(),'package.json'),'utf8'));
    return {version:String(manifest.version),peers:{...(manifest.peerDependencies??{})}};
   },
   installSuite:(archivePath,signal)=>this.installSuiteArchive(archivePath,signal),
   // ADR-047 D3: what the profile holds after the transaction is the authority for "did the bytes
   // land"; the install call's own reply can be lost while the plugin tree reloads.
   installedVersion:async()=>{
    const profile=this.ctx.get('profileContext') as {dir?:string}|undefined;
    const dir=typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
    if(dir===null)return null;
    try{
     const manifest=JSON.parse(await readFile(join(dir,'node_modules',SUITE_PACKAGE,'package.json'),'utf8'));
     return typeof manifest.version==='string'?manifest.version:null;
    }catch{return null;}
   },
   scratch:state,
   runtimeVersion:()=>this.assertedRuntime,
   installRecord:this.installRecordStore(),
  },()=>this.upgradeMode(),(message,detail)=>{ctx.logger?.warn?.(message,detail);});
  ctx.effect(()=>async()=>{
   this.closing=true;this.abort.abort();this.componentAbort.abort();this.upgradeAbort.abort();
   // Package transactions belong to PluginManager and may await this fiber's disposal.
   // Signal cancellation, but never await that same reload transaction from its disposer.
   await this.pending;
  },'suite manager: cancel owned compiler/component/upgrade request; await compiler cleanup');
  // The boot sentinel is written once this Suite actually loads, and a previous generation that never
  // reached readiness turns into one row-level recovery. Nothing here writes outside the Suite's own
  // profile state directory, and the profile-wide official recovery stays Desktop-owned.
  ctx.effect(()=>{
   // Started here, never in a later tick: the sentinel write must be ordered before anything that
   // reads status, so `boot` is assigned synchronously and every reader joins it.
   this.boot=this.beginBootGuard().catch(error=>{ctx.logger?.warn?.('SUITE_BOOT_GUARD_FAILED',{message:String((error as Error)?.message??error)});});
   // Disposal joins the guard's own writes and refuses later ones; it is never a readiness
   // checkpoint, so an unload before the checkpoint still leaves the next boot its recovery.
   return ()=>this.guard.dispose();
  },'suite boot guard: readiness sentinel and row-level recovery of a boot that never became ready');
  // Start-up containment: the official inventory is the only authority on which entries failed, and this
  // pass contains them so the next reload is clean. It runs after the loader settles, never inside it.
  ctx.effect(()=>{
   this.heal=this.healer.begin().catch((error:unknown)=>{ctx.logger?.warn?.('SUITE_HEAL_FAILED',{message:String((error as Error)?.message??error)});});
   return ()=>this.healer.dispose();
  },'suite start-up healer: contain the entries the official inventory reports as failed');
  ctx.effect(()=>attachPtcSdkDedup(ctx,{
   isEnabled:()=>this.ptcSdkDedupConfig(),
   onObserved:(stats)=>{this.ptcSdkDedupLastRun=stats;},
   warn:(message,detail)=>{ctx.logger?.warn?.(message,detail);},
  }),'omnisurge:ptc-sdk-dedup: lossless tools:sdk declaration deduplication');
  ctx.effect(()=>{
   const handle=attachSkillCacheBridge(ctx,{
    isEnabled:()=>this.skillCacheBridgeConfig(),
    warn:(message,detail)=>{ctx.logger?.warn?.(message,detail);},
   });
   this.skillCacheBridge=handle;
   return ()=>{
    if(this.skillCacheBridge===handle)this.skillCacheBridge=null;
    handle.dispose();
   };
  },'omnisurge:skills-cache-bridge: forward skills/change invalidation to open sessions');
  ctx.effect(
   ()=>attachAttachmentMimeNormalizer(ctx),
   'omnisurge:attachment-mime-normalizer: normalize mislabeled allowlisted image MIME types from magic bytes',
  );
  registerComponentTool(ctx,{componentsStatus:()=>this.componentsStatusCore()});
  registerUpgradeTool(ctx,{
   upgradeStatus:()=>this.upgradeStatusCore(),
   upgradeSuite:(expectedVersion,signal)=>this.upgradeOperation(expectedVersion,signal),
  });
 }
 private async beginBootGuard():Promise<void>{
  const definitions=await this.definitions(),outcome=await this.guard.begin(definitions.map(definition=>({id:definition.id,rowId:definition.rowId,module:definition.module})));
  if(outcome.diagnostic)this.ctx.logger?.warn?.('SUITE_BOOT_GUARD_DEGRADED',{diagnostic:outcome.diagnostic});
 }
 private async packageRoot():Promise<string>{return realpath(resolve(dirname(fileURLToPath(import.meta.url)),'..'));}
 /** The declared component set: the shipped manifest in release mode, the same declaration file in
  * source mode. Adding a component is data, never a second code path. */
 private async definitions():Promise<ComponentDefinition[]>{
  const root=await this.sourceRoot();
  if(root===null)return readReleaseComponents(await this.packageRoot());
  // Source-linked development reads the repository's own declaration; both origins describe the same
  // module set, and a module that is not a Suite subpath is refused where it is read.
  const declared=JSON.parse(await readFile(join(root,'packages/suite/components.json'),'utf8'));
  return validateSourceComponentManifest(declared).map(({source,export:exportPath,...definition})=>definition);
 }
 private async carriedVersion():Promise<string>{
  const manifest=JSON.parse(await readFile(join(await this.packageRoot(),'package.json'),'utf8'));
  return String(manifest.version);
 }
 /** One canonical owner for the plugin page Remote and the agent tools; the decorators only transport. */
 private async componentsStatusCore():Promise<ComponentSetStatus>{
  const definitions=await this.definitions(),components=[];
  const carriedVersion=await this.carriedVersion();
  for(const definition of definitions)components.push(await this.inventory.inspect(definition,carriedVersion));
  // Serving a status request proves this generation booted: checkpoint readiness durably before
  // answering, so a later crash cannot be blamed on rows this process already proved it survived.
  await this.boot;
  await this.guard.markReady();
  // A status read also settles the containment pass: the page must not see a half-finished one.
  // While a same-process hot upgrade holds plugin-manager's package.json lock, avoid stalling the
  // page poll behind begin()'s upgrade wait or racing scan() into the lock; once the upgrade settles,
  // begin() and subsequent polls resume normal scanning.
  if(!(await this.isSameProcessUpgradeInFlight())){
   await this.heal?.catch(()=>undefined);
   await this.healer.scan();
  }
  return {components,recovery:await this.guard.latestReceipt(),heal:await this.healer.list()};
 }
 private async isSameProcessUpgradeInFlight():Promise<boolean>{
  if(this.upgradePending!==undefined)return true;
  const record=await this.installRecordStore().read();
  return record!==null&&record.phase==='installing'&&record.pid===process.pid;
 }
 @Remote
 async componentsStatus():Promise<ComponentSetStatus>{return this.componentsStatusCore();}
 @Remote
 async healAcknowledge(entryId:string):Promise<{acknowledged:boolean}>{return {acknowledged:await this.healer.acknowledge(entryId)};}
 @Remote
 async healScan():Promise<HealRecord[]>{return this.healer.scan({manual:true});}
 /** 读一次运行期服务；缺服务返回 undefined，由调用方决定怎么降级，不在这里抛。 */
 private lookup(name:string):unknown{return (this.ctx as unknown as {get(name:string):unknown}).get(name);}
 /** 官方 configEditor 是可选服务：不存在时卡片显示不可用，不让整行插件依赖它。 */
 private configEditorService():ConfigEditorLike|undefined{
  const service=this.lookup('configEditor') as ConfigEditorLike|undefined;
  return service!==undefined&&service!==null&&typeof service.entries==='function'&&typeof service.edit==='function'?service:undefined;
 }
 private configEditorLayer(editor:ConfigEditorLike,entry:ConfigEditorEntryLike):{found:boolean;inherited:Record<string,unknown>;override:Record<string,unknown>;effective:Record<string,unknown>;readError:boolean}{
  let inherited:Record<string,unknown>={};
  let override:Record<string,unknown>={};
  let found=false;
  let readError=false;
  const configuration=editor.configuration;
  if(typeof configuration==='function'){
   try{
    for(const row of configuration.call(editor)){
     const candidate=row?.entry;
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
 private suiteRootEntry(editor:ConfigEditorLike):ConfigEditorEntryLike|null{
  let fallback:ConfigEditorEntryLike|null=null;
  for(const entry of editor.entries?.()??[]){
   if(entry?.options?.name!==SUITE_PACKAGE)continue;
   if(entry?.options?.id==='omnisurge-suite-development')return entry;
   fallback??=entry;
  }
  return fallback;
 }
 private readVolatileBooleanSetting(key:'ptcSdkDedup'|'skillCacheRefreshBridge',normalizer:(value:unknown)=>boolean,staticConfig?:SuiteConfig):boolean{
  const editor=this.configEditorService();
  if(editor!==undefined){
   try{
    const entry=this.suiteRootEntry(editor);
    if(entry!==null){
     const layer=this.configEditorLayer(editor,entry);
     if(!layer.readError&&Object.prototype.hasOwnProperty.call(layer.effective,key)){
      return normalizer(layer.effective[key]);
     }
    }
   }catch{}
  }
  const loader=this.lookup('loader') as {entries?:()=>Iterable<{options?:{id?:unknown;name?:unknown;config?:unknown}}>}|undefined;
  if(typeof loader?.entries==='function'){
   let fallbackRaw:unknown;
   for(const entry of loader.entries()){
    if(entry?.options?.name!==SUITE_PACKAGE)continue;
    const raw=(entry.options.config as Record<string,unknown>|undefined)?.[key];
    if(entry.options.id==='omnisurge-suite-development'){
     if(raw!==undefined)return normalizer(raw);
    }else if(fallbackRaw===undefined&&raw!==undefined){
     fallbackRaw=raw;
    }
   }
   if(fallbackRaw!==undefined)return normalizer(fallbackRaw);
  }
  const selfConfig=(this as unknown as {config?:Record<string,unknown>}).config?.[key];
  const staticRecord=staticConfig as Record<string,unknown>|undefined;
  return normalizer(selfConfig!==undefined?selfConfig:staticRecord?.[key]);
 }
 private async writeVolatileBooleanSetting(key:'ptcSdkDedup'|'skillCacheRefreshBridge',want:boolean,readCurrent:()=>boolean,codePrefix:string,onBeforeConfirm?:()=>void):Promise<{available:boolean;enabled:boolean;code:string|null}>{
  const current=readCurrent();
  const editor=this.configEditorService();
  if(editor===undefined||typeof editor.edit!=='function'){
   return {available:false,enabled:current,code:codePrefix+'_UNAVAILABLE'};
  }
  let entry:ConfigEditorEntryLike|null;
  try{entry=this.suiteRootEntry(editor);}
  catch{return {available:false,enabled:current,code:codePrefix+'_UNREADABLE'};}
  if(entry===null)return {available:false,enabled:current,code:codePrefix+'_UNAVAILABLE'};
  try{
   const layer=this.configEditorLayer(editor,entry);
   if(layer.readError)return {available:false,enabled:current,code:codePrefix+'_UNREADABLE'};
   await editor.edit(entry,(value)=>({...(layer.found?layer.override:value),[key]:want}));
   onBeforeConfirm?.();
  }catch{
   return {available:true,enabled:current,code:codePrefix+'_WRITE_FAILED'};
  }
  let actual=readCurrent();
  for(let attempt=0;attempt<3&&actual!==want;attempt+=1){
   await new Promise(resolve=>setTimeout(resolve,50));
   actual=readCurrent();
  }
  if(actual!==want){
   const after=this.configEditorLayer(editor,entry);
   if(after.found&&after.override[key]===want){
    return {available:true,enabled:want,code:null};
   }
   return {available:true,enabled:actual,code:codePrefix+'_WRITE_UNCONFIRMED'};
  }
  return {available:true,enabled:want,code:null};
 }
 private readPtcSdkDedupEnabled(staticConfig?:SuiteConfig):boolean{
  return this.readVolatileBooleanSetting('ptcSdkDedup',normalizePtcSdkDedup,staticConfig);
 }
 private readSkillCacheBridgeEnabled(staticConfig?:SuiteConfig):boolean{
  return this.readVolatileBooleanSetting('skillCacheRefreshBridge',normalizeSkillCacheRefreshBridge,staticConfig);
 }
 /** ADR-130: read PTC tools:sdk dedup switch and latest observed prompt reduction stats. */
 @Remote
 async ptcSdkDedupStatus():Promise<PtcSdkDedupStatus>{
  return {
   available:true,
   enabled:this.ptcSdkDedupConfig(),
   code:null,
   lastRun:this.ptcSdkDedupLastRun,
  };
 }
 /** ADR-130: update volatile ptcSdkDedup setting on Suite row through official configEditor. */
 @Remote
 async setPtcSdkDedup(enabled:boolean):Promise<PtcSdkDedupStatus>{
  const res=await this.writeVolatileBooleanSetting('ptcSdkDedup',enabled===true,()=>this.ptcSdkDedupConfig(),'PTC_SDK_DEDUP');
  return {...res,lastRun:this.ptcSdkDedupLastRun};
 }
 private skillCacheBridgeSnapshot(base:{available:boolean;enabled:boolean;code:string|null}):SkillCacheRefreshBridgeStatus{
  const runtime=this.skillCacheBridge?.status()??{supported:false,reason:'BRIDGE_DETACHED',forwardedCount:0,lastForwardedAt:null};
  return {
   ...base,
   supported:runtime.supported,
   reason:runtime.reason,
   forwardedCount:runtime.forwardedCount,
   lastForwardedAt:runtime.lastForwardedAt,
  };
 }
 /** ADR-147: read live skills/change -> client cache-refresh bridge status and volatile switch state. */
 @Remote
 async skillCacheBridgeStatus():Promise<SkillCacheRefreshBridgeStatus>{
  return this.skillCacheBridgeSnapshot({available:true,enabled:this.skillCacheBridgeConfig(),code:null});
 }
 /** ADR-147: update volatile skillCacheRefreshBridge setting on Suite row through official configEditor. */
 @Remote
 async setSkillCacheBridge(enabled:boolean):Promise<SkillCacheRefreshBridgeStatus>{
  const want=enabled===true;
  const res=await this.writeVolatileBooleanSetting(
   'skillCacheRefreshBridge',
   want,
   ()=>this.skillCacheBridgeConfig(),
   'SKILL_CACHE_BRIDGE',
   ()=>{if(!want)this.skillCacheBridge?.cancelPending();},
  );
  return this.skillCacheBridgeSnapshot(res);
 }
 private compactionBasicTuningDeps():CompactionBasicTuningDeps{
  return {
   configEditor:this.configEditorService() as unknown as CompactionBasicTuningDeps['configEditor'],
   agents:this.lookup('agents') as CompactionBasicTuningDeps['agents'],
   agentPresets:this.lookup('agentPresets') as CompactionBasicTuningDeps['agentPresets'],
   agentDefaultModel:this.lookup('agentDefaultModel') as CompactionBasicTuningDeps['agentDefaultModel'],
   sessionProjections:this.lookup('sessionProjections') as CompactionBasicTuningDeps['sessionProjections'],
   llm:this.lookup('llm') as CompactionBasicTuningDeps['llm'],
  };
 }
 /** ADR-128: read active context window & @deepseek-ai/dsh-compaction-basic preset status. */
 @Remote
 async readCompactionBasicStatus():Promise<CompactionBasicStatus>{
  return readCompactionBasicStatus(this.compactionBasicTuningDeps());
 }
 /** ADR-134 D3: read registered LLM providers, models & context windows for fallback selection. */
 @Remote
 async readCompactionModelCatalog():Promise<CompactionModelCatalog>{
  return readCompactionModelCatalog(this.compactionBasicTuningDeps());
 }
 /** ADR-128: apply minimal small-window override preset to nested @deepseek-ai/dsh-compaction-basic. */
 @Remote
 async applyCompactionSmallWindowPreset():Promise<CompactionBasicApplyResult>{
  return applyCompactionSmallWindowPreset(this.compactionBasicTuningDeps());
 }
 /** ADR-079: where the durable install record lives. The reply of a self-replacing install can be lost with
  * the plugin tree, so the attempt itself is recorded in profile state before the official transaction runs
  * and settled at every exit; a reader that never received a reply reads this instead. */
 private installRecordStore(){
  return {
   read:async():Promise<UpgradeInstallRecord|null>=>{
    const directory=await this.profileStatePath();
    if(directory===null)return null;
    try{
     const parsed=JSON.parse(await readFile(join(directory,'upgrade.json'),'utf8'));
     // A record that does not match the shape is not a record: `schema` and the phase enum are the two
     // fields every reader branches on, so a hand-edited or half-written file must read as "no record".
     const ok=parsed!==null&&typeof parsed==='object'&&parsed.schema===1&&typeof parsed.target==='string'&&['installing','written','failed','interrupted'].includes(parsed.phase);
     return ok?parsed as UpgradeInstallRecord:null;
    }catch{return null;}
   },
   write:async(record:UpgradeInstallRecord):Promise<void>=>{
    const directory=await this.profileStatePath();
    if(directory===null)throw Error('UPGRADE_RECORD_NO_PROFILE');
    await writeProfileState(directory,'upgrade.json',record);
   },
  };
 }
 /** The profile's own state directory, or null when this Host has no profile (a fixture). */
 private async profileStatePath():Promise<string|null>{
  const profile=this.ctx.get('profileContext') as {dir?:string}|undefined;
  const dir=typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
  if(dir===null)return null;
  try{return await profileStateDirectory(dir);}catch{return null;}
 }
 private async upgradeStatusCore():Promise<UpgradeStatus>{return this.upgrade.status();}
 /** One place decides what the running release is: the page's own observation, kept for the rest of the
  * process so the agent tool asks the same question as the card. A shape check stops a broken or foreign
  * value from becoming a fact; an absent value stays absent and is refused, never guessed. */
 private noteRuntimeVersion(reported?:string):void{
  if(typeof reported!=='string')return;
  const value=reported.trim();
  if(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value))this.assertedRuntime=value;
 }
 @Remote
 async upgradeStatus(runtimeVersion?:string):Promise<UpgradeStatus>{this.noteRuntimeVersion(runtimeVersion);return this.upgradeStatusCore();}
 /** Phase one reads release metadata; only a version-bound upgrade can download an archive. */
 @Remote
 async checkRelease(runtimeVersion?:string):Promise<UpgradeStatus>{this.noteRuntimeVersion(runtimeVersion);return this.upgrade.check();}
 @Remote
 async upgradeSuite(expectedVersion:string,runtimeVersion?:string,signal?:AbortSignal):Promise<UpgradeResult>{this.noteRuntimeVersion(runtimeVersion);return this.upgradeOperation(expectedVersion,signal);}
 private upgradeOperation(expectedVersion:string,signal?:AbortSignal):Promise<UpgradeResult>{
  if(this.closing)throw Error('MANAGER_CLOSING: upgrade owner is stopping');
  if(this.operation.phase==='building')throw Error('UPGRADE_BUSY: the source target is building');
  if(this.upgradePending)throw Error('UPGRADE_BUSY: another upgrade batch is running');
  const work=this.upgrade.upgrade(expectedVersion,combined(signal,this.upgradeAbort.signal));
  this.upgradePending=work;
  return work.finally(()=>{if(this.upgradePending===work)this.upgradePending=undefined;});
 }
 /** The Suite is a profile dependency: only the official install transaction may replace it, and the
  * new bytes load in a new process. No profile manifest or patch file is ever written here. */
 private async installSuiteArchive(archivePath:string,signal:AbortSignal){
  const requestId=('omnisurge-suite-'+randomUUID()) as PluginInstallRequestId;
  let cancellation:Promise<unknown>|undefined,cancellationError:unknown;
  const cancel=()=>{cancellation=this.ctx.pluginManager.cancelInstall(requestId).catch(error=>{cancellationError=error;});};
  signal.addEventListener('abort',cancel,{once:true});
  try{
   const changed=await this.ctx.pluginManager.installBundle(archivePath,{requestId});
   return {application:changed.application,changed:changed.changed,code:changed.error?.code??null,diagnostic:changed.error?.diagnostic??null};
  }finally{
   signal.removeEventListener('abort',cancel);await cancellation;if(cancellationError)throw Error('UPGRADE_CANCEL_UNCONFIRMED: '+String(cancellationError));
  }
 }
 /** ADR-068 D1: the append-only fetched root, derived from the official DSH_HOME. Without that fact there
  * is no honest second root to read, so the fetcher stays off and the local channel behaves exactly as it
  * did before this batch. Nothing here ever names the release directory: the fetcher must not become a
  * second writer on the publish shelf (AGENTS 5.9). */
 private fetchedDirectory():string|null{
  // The shipped desktop Host runs with HOME only — no DSH_HOME — so reading the env var alone silently
  // turned the whole GitHub channel off while every gate stayed green (review 0.2.2-1 F1). The official
  // precedence (explicit path, non-blank DSH_HOME, then ~/.dsh) lives in dsh-home.ts and is shared with
  // the skills roots, so the two cannot drift.
  let root:string;
  try{root=resolveDshHome(undefined,process.env);}catch{return null;}
  if(!isAbsolute(root))return null;
  return join(root,'omnisurge','fetched');
 }
 /** ADR-068 D4: a repository token is resolved per operation through the official credential service, by
  * reference. The value never leaves this method — no log, no receipt, no page — and a Host without that
  * service degrades to "public repositories only": the reference is refused instead of being used as if it
  * were the secret. `ctx.get` (never a property access) keeps a fixture or embedder without the service
  * working; that is the degradation this capability promises. */
 private async resolveReleaseCredential(ref:string):Promise<string|undefined>{
  const credentials=this.ctx.get('credentials') as {resolve?:(reference:string)=>Promise<{value?:string}|undefined>|{value?:string}|undefined}|undefined;
  if(typeof credentials?.resolve!=='function')throw Error('CREDENTIAL_SERVICE_UNAVAILABLE');
  const resolved=await credentials.resolve(ref);
  return typeof resolved?.value==='string'?resolved.value:undefined;
 }
 /** The single derivation of the upgrade mode: `sourceRoot()` is asynchronous, so comparing its promise
  * to null would answer `source` for every install and silently close the release channel. */
 private async upgradeMode():Promise<'release'|'source'>{return (await this.sourceRoot())===null?'release':'source';}
 private async sourceRoot():Promise<string|null>{
  const packageRoot=await this.packageRoot(),root=resolve(packageRoot,'../..');
  try{const manifest=JSON.parse(await readFile(join(root,'package.json'),'utf8'));return manifest.name==='@omnisurge/dsh-suite-workspace'&&await realpath(join(root,'packages/suite'))===packageRoot?root:null;}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return null;}
 }
 @Remote
 async status():Promise<DevelopmentStatus>{
  const root=await this.sourceRoot(),hmr=this.ctx.get('hmr');
  // The Suite is the only target: HMR coverage is proved against the Suite's own generation.
  const output=root?join(root,'packages/suite/lib'):null;
  // Public baseDir owns relative root resolution. Coverage alone cannot prove ignored glob
  // semantics: without a public matcher, a nonempty ignored list is conservatively unconfirmed.
  let hostHmr=false;
  if(output&&typeof hmr?.baseDir==='string'&&isAbsolute(hmr.baseDir)&&Array.isArray(hmr.config?.root)&&Array.isArray(hmr.config?.ignored)&&hmr.config.ignored.length===0){
   try{const owner=await realpath(output);for(const path of hmr.config.root){if(typeof path!=='string')continue;try{const watched=await realpath(resolve(hmr.baseDir,path));if(owner===watched||owner.startsWith(watched+sep)){hostHmr=true;break;}}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}}
   catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  const host=runtimeBuild(this.ctx.get('omnisurgeSearxngHostBuild'));
  const capable=Boolean(host&&host.protocol===SUITE_DEVELOPMENT_PROTOCOL&&REQUIRED_CAPABILITIES.filter(name=>CAPABILITY_OWNERS[name]==='host').every(name=>host.capabilities[name as keyof HostRuntimeBuild['capabilities']]));
  return {linked:root!==null,sourceRoot:root,hostPid:process.pid,hostHmr,managerProtocol:SUITE_DEVELOPMENT_PROTOCOL,hostRevision:host?.revision??null,hostProtocol:host?.protocol??null,hostCapabilities:host?.capabilities??null,operation:{...this.operation,target:this.operation.target?{...this.operation.target}:null},// Facts cross the Remote boundary as codes; the Client owns every user-visible sentence and its
  // language. Prose written here would be rendered verbatim in a page whose locale is not English.
  notice:{code:root?(capable?(hostHmr?'HMR_ENABLED':'HMR_UNCONFIRMED'):'HOST_PROTOCOL_OLD'):'RELEASE_PACKAGE'}};
 }
 private claim(expectedEpoch:number):void {
  if(this.closing)throw Error('MANAGER_CLOSING: operation owner is stopping');
  if(this.upgradePending||this.operation.epoch!==expectedEpoch||this.operation.phase==='building')throw Error('BUILD_BUSY: another operation was claimed while validating source');
 }
 @Remote
 async build(expectedEpoch:number):Promise<DevelopmentStatus>{
  if(!Number.isSafeInteger(expectedEpoch)||expectedEpoch!==this.operation.epoch)throw Error('STALE_OPERATION: refresh status before retrying');
  if(this.closing)throw Error('MANAGER_CLOSING: operation owner is stopping');
  if(this.upgradePending||this.operation.phase==='building')throw Error('BUILD_BUSY: another window already owns a management operation');
  const root=await this.sourceRoot();if(!root)throw Error('RELEASE_PACKAGE: only the linked source target may be built');
  const scratch=join(root,'.scratch');try{if((await lstat(scratch)).isSymbolicLink())throw Error('STATE_ALIAS: scratch must not redirect outside the source');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  this.claim(expectedEpoch);
  this.operation={epoch:expectedEpoch+1,phase:'building',error:null,target:null};
  const controller=this.abort,signal=controller.signal;
  const timeout=setTimeout(()=>controller.abort(Error('BUILD_TIMEOUT: compiler exceeded 60 seconds')),60000);
  const run=async()=>{try{
   const compile=()=>runFixedBuildEntry(root,join(scratch,'suite-manager'),signal),hmr=this.ctx.get('hmr');
   const target=await runCancellableExclusive(hmr?work=>hmr.runExclusive(work):undefined,compile,signal);
   this.operation={...this.operation,phase:'published',target};
  }catch(error){this.operation={...this.operation,phase:'failed',error:String((error as Error).message)};}finally{clearTimeout(timeout);if(!this.closing)this.abort=new AbortController();}};
  this.pending=run();await this.pending;return this.status();
 }
}
/** Capture the configured release directory once per read; an explicitly blank value disables it. */
function readConfigured(value:unknown):string{
 if(typeof value==='string')return value.trim();
 const resolved=(value as {get?:()=>unknown}|undefined)?.get?.();
 return typeof resolved==='string'?resolved.trim():DEFAULT_RELEASE_DIRECTORY;
}
/** Combine an optional caller signal with the owner's lifetime signal without dropping either. */
function combined(signal:AbortSignal|undefined,lifetime:AbortSignal):AbortSignal{
 return signal?AbortSignal.any([signal,lifetime]):lifetime;
}