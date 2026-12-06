import type {Context} from '@deepseek-ai/cordis';
import {DEFAULT_RELEASE_DIRECTORY,normalizeOcrConfig,normalizePtcSdkDedup,normalizeSkillCacheRefreshBridge,normalizeUpdateSource} from './config.js';
import type {Config as SuiteConfig} from './config.js';
// ADR-068: type-only, so this manager module has no load-time dependency on the network capability. The
// package entry (the module that owns the dynamic import boundary) hands the factory in; a Host built
// without it has no external update source at all, which is exactly the pre-ADR-068 behaviour.
import type {ReleaseFetcherOptions,GitHubReleaseFetcher} from './github-release.js';
import type {} from '@deepseek-ai/dsh-api-gateway';
import type {} from '@deepseek-ai/dsh-app-boot';
import type {PluginInstallRequestId} from '@deepseek-ai/dsh-plugin-manager';
import type {PeerScope} from '@deepseek-ai/dsh-typert-protocol';
import {TypertRemoteService, Remote, RemoteError} from '@deepseek-ai/dsh-typert-protocol';
import z from '@deepseek-ai/schemastery';
import {randomUUID} from 'node:crypto';
import {readFile,realpath,lstat,mkdir} from 'node:fs/promises';
import {homedir} from 'node:os';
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
import {createOcrService,type OcrService} from './ocr-service.js';
import {OcrRefusal} from './ocr-contract.js';
import {createDocumentParseService,documentParseRemoteError,sanitizeDiagnostic} from './document-parse-service.js';
import type {DocumentParseCapabilities,DocumentParseRequest,DocumentParseResult,DocumentParseService,DocumentParseState} from './document-parse-types.js';
import {registerComponentTool,registerEnvironmentTool,registerOcrTool,registerUpgradeTool} from './tool.js';
import {registerDocumentParseTool} from './document-parse-tool.js';
import {createSshService,type SshService} from './ssh-service.js';
import type {CredentialProviderLike} from './ssh-store.js';
import {registerSshTools} from './ssh-tool.js';
import type {SshConnectionDraft,SshConnectionsCatalog,SshDeleteResult,SshNoteReference,SshSaveMode,SshSaveResult,SshTestInput,SshTestResult,SshTrustHostKeyInput} from './ssh-types.js';
import {createSecretInputService,type CredentialsServiceLike as SecretCredentialsServiceLike,type SecretInputService} from './secret-input-service.js';
import {registerSecretInputTools} from './secret-input-tool.js';
import {createAcpService,type AcpCredentialProviderLike,type AcpService} from './acp-service.js';
import {createAcpLeadService,type AcpLeadService} from './acp-lead-service.js';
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
 type AcpDecidePermissionRequest,
 type AcpDecidePermissionResult,
 type AcpInspectCredentialRefRequest,
 type AcpInspectCredentialRefResult,
 type AcpLeadActivateRequest,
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
} from './acp-types.js';
import {SECRET_POSIX_REF_RE} from './secret-input-types.js';
import type {SecretInspectRefResponse,SecretManagedPreset,SecretRejectRequest,SecretRejectResponse,SecretRequestsStreamFrame,SecretSubmitRequest,SecretSubmitResponse} from './types.js';
import {SSH_PROMPT_ORDER,SSH_PROMPT_SECTION,sshSectionTextSync} from './ssh-prompt.js';
import {DOCUMENT_PARSE_PRESENCE_TEXT,DOCUMENT_PARSE_SECTION,DOCUMENT_PARSE_SECTION_ORDER} from './document-parse-presence.js';
import {BootGuard} from './recovery.js';
import {StartupHealer} from './heal.js';
import {SuiteUpgrade} from './upgrade.js';
import {readSkillsCatalog} from './skills-catalog.js';
import {CLIENT_ADAPTERS,addMcpServer,loopbackOrigin,mcpRowsOf,probeMcpServer,readMcpServers,removeMcpServer,setMcpServerEnabled,updateMcpServer,withProfileLock} from './mcp-servers.js';
import {PURPOSE_SECTION_NAME,PURPOSE_SECTION_ORDER,createPurposeStore,purposeUnavailable} from './mcp-purpose.js';
import {createDisclosureStore,type DisclosureStore} from './mcp-disclosure-store.js';
import {DISCLOSURE_SECTION_NAME,DISCLOSURE_SECTION_ORDER,createMcpDisclosureController,type DisclosureAgentLike,type McpDisclosureController} from './mcp-disclosure.js';
import {registerMcpDisclosureTools} from './mcp-disclosure-tool.js';
import {applyCompactionSmallWindowPreset,readCompactionBasicStatus,readCompactionModelCatalog,type CompactionBasicTuningDeps} from './compaction-basic-tuning.js';
import {LIMIT_MODE_ORDER,LIMIT_MODE_SECTION,firstReadableSelection,limitModeSectionText,matchesLimitModels,normalizeLimitMode,selectionOf} from './limit-mode.js';
import type {LimitModeConfig} from './limit-mode.js';
import {TEAM_MODE_ORDER,TEAM_MODE_SECTION,officialAgentTeamEntryOf,teamModeDefaultOf,teamModeSectionText} from './team-mode.js';
import type {AgentTeamEntryLike} from './team-mode.js';
import {ENVIRONMENT_NOTES_ORDER,ENVIRONMENT_NOTES_SECTION,applyEnvironmentNotesMigration,auditEnvironmentNotesMigration,attachEnvironmentNoteSshLinks,deleteEnvironmentNote,notesPathOf,notesSectionTextSync,parseEnvironmentNotes,previewEnvironmentNoteDelete,previewEnvironmentNoteWrite,readEnvironmentNotesEntries,readNotes,upsertEnvironmentNote,writeNotes} from './environment-notes.js';
import {attachPtcSdkDedup} from './ptc-sdk-dedup.js';
import type {PtcSdkDedupStats} from './ptc-sdk-dedup.js';
import {attachSkillCacheBridge,type SkillCacheBridgeHandle} from './skills-cache-bridge.js';
import {agentTeamsRowOf} from './agent-teams-row.js';
import {MANAGED_ROW_PREFIX,discoverManagedAuthority,managedCatalog} from './mcp-managed.js';
import type {PurposeStore} from './mcp-purpose.js';
import type {LoaderLike,ToolsLike} from './mcp-servers.js';
import {createSkill,readSkill,removeSkill,updateSkill} from './skills-manage.js';
import type {SkillContext,SkillRegistryLike} from './skills-manage.js';
import type {SkillsCatalog,McpDisclosureConfigInput,McpDisclosureSnapshot,McpDisclosureWriteResult,McpProbeResult,McpPurposeServer,McpPurposeSnapshot,McpPurposeWriteResult,McpServerCatalog,McpServerDisclosurePolicy,McpServerDraft,McpServerMutation,SkillDocument,SkillDraft,SkillMutation,SkillScope} from './types.js';
import type {OcrCapabilities,OcrImageAttachment,OcrRecognizeResult,OcrRenderResult} from './ocr-types.js';
import type {CompactionBasicApplyResult,CompactionBasicStatus,CompactionModelCatalog,ComponentDefinition,ComponentSetStatus,DevelopmentOperation,DevelopmentStatus,EnvironmentNoteDraft,EnvironmentNoteMigrationDecision,EnvironmentNoteMigrationPreview,EnvironmentNoteMigrationResult,EnvironmentNoteReadEntry,EnvironmentNoteReadFilter,EnvironmentNoteReadResult,EnvironmentNoteRememberResult,EnvironmentNoteSshOption,EnvironmentNotesState,EnvironmentNotesStatePayload,HealRecord,HostRuntimeBuild,LimitModeStatus,PtcSdkDedupStatus,SkillCacheRefreshBridgeStatus,TeamModeStatus,UpgradeResult,UpgradeStatus} from './types.js';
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
 * inject, so a host without it still boots the Suite and the new card degrades honestly. */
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
 private readonly skillsAbort=new AbortController();
 private upgradePending:Promise<UpgradeResult>|undefined;
 /** ADR-040: the running DSH release as the page last observed it in its boot manifest. The boot manifest is
  * the only public fact that names the running release (no Host service carries it), so the Host keeps the
  * value the page asserted and never re-derives a range of its own. Empty means "not observed yet". */
 private assertedRuntime='';
 /** ADR-032: the bypass-file store. The file is the write authority; this snapshot is the only read path. */
 private readonly purposes:PurposeStore;
 /** ADR-127: progressive MCP tool disclosure configuration store and per-agent restrict controller. */
 private readonly mcpDisclosureStore:DisclosureStore;
 private readonly mcpDisclosure:McpDisclosureController;
 /** ADR-058：极限模式的配置快照读取器。volatile 配置每一步重读，不在构造时冻结。 */
 private readonly limitModeConfig:()=>LimitModeConfig;
 private readonly inventory:ComponentInventory;
 private readonly probe:ComponentRuntimeProbe;
 private readonly guard:BootGuard;
 private readonly healer:StartupHealer;
 private boot:Promise<void>|null=null;
 /** The one containment pass of this generation; every status read settles it. */
 private heal:Promise<unknown>|null=null;
 private readonly upgrade:SuiteUpgrade;
 private readonly releaseDirectory:()=>string;
 /** ADR-036: which OCR supplier, its two credential references, and the per-call page budget. */
 private readonly ocrConfig:()=>ReturnType<typeof normalizeOcrConfig>;
 /** One service feeds both the tool and the card, so they read the same ledger and budget. */
 private readonly ocr:OcrService;
 /** ADR-086: document parsing is a separate service and tool; it only shares the Host credential store. */
 private readonly documentParseService:DocumentParseService;
 /** ADR-120: SSH connections registry, credential records, and Agent tool owner. */
 private readonly sshService:SshService;
 /** ADR-136: Host-owned pending secret prompts and session-scoped ephemeral secret store. */
 private readonly secretInputService:SecretInputService;
 /** ADR-138: Host-owned ACP external coding assistant process pool, permission guardrails, and session durability. */
 private readonly acpService:AcpService;
 /** ADR-148: Host-owned ACP Lead Direct Mode adapter and session takeover state. */
 private readonly acpLeadService:AcpLeadService;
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
   this.ocrConfig=()=>normalizeOcrConfig(config?.multimodal);
   this.ocr=createOcrService({
    config:()=>{const current=this.ocrConfig();return {provider:current.provider,secretIdRef:current.secretIdRef,secretKeyRef:current.secretKeyRef,baiduApiKeyRef:current.baiduApiKeyRef,baiduSecretKeyRef:current.baiduSecretKeyRef,maxPages:current.maxPages};},
    profileDirectory:async()=>{const profile=this.ctx.get('profileContext') as {dir?:string}|undefined;return typeof profile?.dir==='string'?profile.dir:null;},
    resolveCredential:ref=>this.resolveOcrCredential(ref),
    describeCredential:ref=>this.describeOcrCredential(ref),
    readState:()=>this.readOcrState(),
    writeState:next=>this.writeOcrState(next),
    readAttachment:async(attachment,signal)=>{
     const attachments=this.ctx.get('attachments') as {readImage?:(ref:OcrImageAttachment,signal?:AbortSignal)=>Promise<{data:Uint8Array;ref:{mediaType:string;width:number;height:number}}>}|undefined;
     if(typeof attachments?.readImage!=='function')throw new OcrRefusal('OCR_IMAGE_UNSUPPORTED','this Host has no durable attachment service');
     const stored=await attachments.readImage(attachment,signal);
     const mediaType=stored.ref.mediaType==='image/jpeg'?'image/jpeg':'image/png';
     if(stored.ref.mediaType!=='image/png'&&stored.ref.mediaType!=='image/jpeg')throw new OcrRefusal('OCR_IMAGE_UNSUPPORTED','conversation attachment media type '+stored.ref.mediaType+' is not PNG/JPEG');
     return {bytes:stored.data,mediaType,page:1,width:stored.ref.width,height:stored.ref.height};
    },
   });
   this.documentParseService=createDocumentParseService({
    config:()=>{const current=this.ocrConfig();return {mineruApiKeyRef:current.mineruApiKeyRef,paddleOcrTokenRef:current.paddleOcrTokenRef};},
    profileDirectory:async()=>{const profile=this.ctx.get('profileContext') as {dir?:string}|undefined;return typeof profile?.dir==='string'?profile.dir:null;},
    resolveCredential:ref=>this.resolveOcrCredential(ref),
    describeCredential:ref=>this.describeOcrCredential(ref),
    readState:()=>this.readDocumentParseState(),
    writeState:next=>this.writeDocumentParseState(next),
   });
   this.sshService=createSshService({
    profileDir:()=>this.profileDir(),
    credentials:()=>this.ctx.get('credentials') as CredentialProviderLike|undefined,
   });
   this.secretInputService=createSecretInputService({
    credentials:()=>this.ctx.get('credentials') as SecretCredentialsServiceLike|undefined,
    managedPresets:()=>this.secretManagedPresets(config),
   });
   this.acpService=createAcpService({
    ctx:this.ctx,
    profileDir:()=>this.profileDir(),
    credentials:()=>this.ctx.get('credentials') as AcpCredentialProviderLike|undefined,
    knownMcpServers:()=>this.knownMcpServerNames(),
   });
   this.acpLeadService=createAcpLeadService({
    ctx:this.ctx,
    store:this.acpService.store,
    credentials:()=>this.ctx.get('credentials') as AcpCredentialProviderLike|undefined,
    knownMcpServers:()=>this.knownMcpServerNames(),
    getCachedDiscoveredOptions:agentId=>this.acpService.getCachedDiscoveredOptions(agentId),
    recordDiscoveredOptions:(agent,resolvedPath,options,capabilities,protocolVersion)=>
     this.acpService.recordDiscoveredOptions(agent,resolvedPath,options,capabilities,protocolVersion),
   });
   this.ocrConfig=()=>normalizeOcrConfig(config?.multimodal);
  // ADR-062：极限模式的权威事实搬到 agent-teams 行（卡片自己拥有它编辑的配置），套件行不再持有它。
  this.limitModeConfig=()=>normalizeLimitMode(this.agentTeamsRow()?.config.limitMode);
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
   this.closing=true;this.abort.abort();this.componentAbort.abort();this.upgradeAbort.abort();this.skillsAbort.abort();
   this.secretInputService.dispose();
   const acpDispose=this.acpService.dispose();
   const acpLeadDispose=this.acpLeadService.dispose();
   // Package transactions belong to PluginManager and may await this fiber's disposal.
   // Signal cancellation, but never await that same reload transaction from its disposer.
   await Promise.all([this.pending,acpDispose,acpLeadDispose]);
  },'suite manager: cancel owned compiler/component/upgrade request; await compiler cleanup');
  ctx.on('session/disposed' as never,(session:unknown)=>{
   const rec=session as {id?:unknown;header?:{id?:unknown}}|undefined;
   const sessionId=typeof rec?.header?.id==='string'&&rec.header.id.trim().length>0?rec.header.id.trim():(typeof rec?.id==='string'?rec.id.trim():'');
   if(sessionId){
    this.secretInputService.clearSession(sessionId);
    void this.acpService.clearSession(sessionId);
    void this.acpLeadService.clearSession(sessionId);
   }
  },{global:true});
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
  // ADR-032 D2: apply reads the bypass file exactly once; the section then only ever reads this snapshot.
  // ctx.get, never a property access: a caller that builds this class on a context which never injected
  // profileContext (the lifecycle fixture, any future embedder) must not be answered with
  // 'cannot get property "profileContext" without inject' — the store degrades to its fail-closed state.
  this.purposes=createPurposeStore({
   profileDir:()=>{
    const profile=ctx.get('profileContext') as {dir?:string}|undefined;
    return typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
   },
   loader:()=>ctx.get('loader'),
   // One row-identification rule for the whole plugin: the catalog's own, never a second table (D3).
   rowsOf:loader=>{
    const rows=mcpRowsOf(loader as LoaderLike|undefined);
    const authority=this.managedAuthority();
    if(authority)for(const row of managedCatalog(authority))rows.push({rowId:MANAGED_ROW_PREFIX+row.name,serverName:row.name,enabled:row.entry.enabled!==false});
    return rows;
   },
  });
  // The read belongs to the plugin's effect scope, not to the constructor body: no IO at construction, and a
  // construction torn down before the read resolves disposes with the plugin. Still exactly one read.
  ctx.effect(()=>{
   void this.purposes.load();
   return ()=>{};
  },'omnisurge:mcp-purpose: the bypass file is read once, at apply time');
  // ADR-127: MCP progressive tool disclosure store, per-agent restrict controller, L0 section, and permanent tools.
  this.mcpDisclosureStore=createDisclosureStore({
   profileDir:()=>this.profileDir(),
  });
  this.mcpDisclosure=createMcpDisclosureController({
   store:this.mcpDisclosureStore,
   globalTools:()=>this.globalDisclosureTools(),
   knownServers:()=>this.knownMcpServerNames(),
   purposesByServer:()=>this.purposesByServerName(),
   warn:(message,detail)=>{ctx.logger?.warn?.(message,detail);},
  });
  ctx.effect(()=>this.mcpDisclosure.attach(ctx),'omnisurge:mcp-disclosure: lifecycle sync and per-agent restrict');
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
  this.registerPurposeSection(ctx);
  this.registerMcpDisclosureSection(ctx);
  this.registerLimitModeSection(ctx);
  this.registerEnvironmentNotesSection(ctx);
  this.registerSshPromptSection(ctx);
  this.registerTeamModeSection(ctx);
  this.registerDocumentParseSection(ctx);
  registerComponentTool(ctx,{componentsStatus:()=>this.componentsStatusCore()});
  registerUpgradeTool(ctx,{
   upgradeStatus:()=>this.upgradeStatusCore(),
   upgradeSuite:(expectedVersion,signal)=>this.upgradeOperation(expectedVersion,signal),
  });
  // ADR-065 / ADR-119 / ADR-129：让 lead 把任务中学到的环境/基础设施事实记进环境笔记（结构化、非秘；秘值只写引用），并支持按需读取与写前预检。
  ctx.effect(()=>registerEnvironmentTool(ctx,{
   remember:draft=>this.rememberEnvironment(draft),
   read:(filter,agent)=>this.readEnvironmentNotes(filter,agent),
   validateRemember:draft=>previewEnvironmentNoteWrite(notesPathOf(this.profileDir()),draft),
   previewDelete:id=>previewEnvironmentNoteDelete(notesPathOf(this.profileDir()),id),
   remove:(id,expectedFingerprint)=>deleteEnvironmentNote(notesPathOf(this.profileDir()),id,expectedFingerprint),
  }),'omnisurge: environment notes agent tools');
   registerOcrTool(ctx,{
    capabilities:()=>this.ocr.capabilities(),
    recognize:(input,signal)=>this.ocr.recognize(input,combined(signal,this.skillsAbort.signal)),
    render:(input,signal)=>this.ocr.render(input,combined(signal,this.skillsAbort.signal)),
   });
   registerDocumentParseTool(ctx,{
    capabilities:()=>this.documentParseService.capabilities(),
    parse:(input,signal)=>this.documentParseService.parse(input,combined(signal,this.skillsAbort.signal)),
   });
   ctx.effect(()=>registerSshTools(ctx,this.sshService),'omnisurge: ssh agent tools');
   ctx.effect(()=>registerSecretInputTools(ctx,this.secretInputService),'omnisurge: secret input agent tools');
   ctx.effect(()=>registerAcpTools(ctx,this.acpService),'omnisurge: acp delegation agent tools');
   ctx.inject(['llm' as never],(scope)=>{
    const llm=scope.get('llm' as never) as {registerAdapter?:(providers:string[],adapter:unknown)=>((()=>void)|void)}|undefined;
    return llm?.registerAdapter?.([ACP_LEAD_PROVIDER],this.acpLeadService.adapter);
   });
   ctx.effect(()=>registerMcpDisclosureTools(ctx,{
    searchTools:(input,agent)=>this.mcpDisclosure.searchTools(input,agent as DisclosureAgentLike|undefined),
    loadTools:(agent,input)=>this.mcpDisclosure.loadTools(agent as DisclosureAgentLike|undefined,input),
   }),'omnisurge: mcp disclosure agent tools');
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
  return validateSourceComponentManifest(declared).map(item=>({id:item.id,module:item.module,rowId:item.rowId,display:item.display,runtime:item.runtime,...(item.effect?{effect:item.effect}:{})}));
 }
 private async carriedVersion():Promise<string>{
  const manifest=JSON.parse(await readFile(join(await this.packageRoot(),'package.json'),'utf8'));
  return String(manifest.version);
 }
 private definitionById(definitions:ComponentDefinition[],id:string):ComponentDefinition{
  const definition=definitions.find(item=>item.id===id);
  if(!definition)throw Error('COMPONENT_UNKNOWN: '+id);
  return definition;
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
  await this.heal?.catch(()=>undefined);
  await this.healer.scan();
  return {components,recovery:await this.guard.latestReceipt(),heal:await this.healer.list()};
 }
 @Remote
 async componentsStatus():Promise<ComponentSetStatus>{return this.componentsStatusCore();}
 @Remote
 async ocrCapabilities():Promise<OcrCapabilities>{return this.ocr.capabilities();}
 @Remote
 async ocrSetEnabled(enabled:boolean):Promise<OcrCapabilities>{
  await this.writeOcrState({enabled:enabled===true});
  return this.ocr.capabilities();
 }
 @Remote
 async ocrSetProvider(provider:string):Promise<OcrCapabilities>{
  if(provider!=='tencent'&&provider!=='baidu')throw new Error('OCR_PROVIDER_UNKNOWN: '+provider);
  await this.writeOcrState({provider});
  return this.ocr.capabilities();
 }
 @Remote
 async ocrRecentImages():Promise<{attachment:OcrImageAttachment;label:string}[]>{return this.recentOcrImages();}
 @Remote
 async ocrRecognize(input:{path?:string;attachment?:OcrImageAttachment;mode:'accurate'|'handwriting'|'both';provider?:string;page?:number;pages?:string;reconcile?:boolean},signal?:AbortSignal):Promise<OcrRecognizeResult>{
  try{return await this.ocr.recognize(input,combined(signal,this.skillsAbort.signal));}
  catch(error){throw ocrRemoteError(error);}
 }
 @Remote
 async ocrRender(input:{path:string;page:number;box?:{x0:number;y0:number;x1:number;y1:number};dpi?:number;polygon?:{x:number;y:number}[];sourceDpi?:number;outputDirectory?:string},signal?:AbortSignal):Promise<OcrRenderResult>{
  try{return await this.ocr.render(input,combined(signal,this.skillsAbort.signal));}
  catch(error){throw ocrRemoteError(error);}
 }
 @Remote
 async documentParseCapabilities():Promise<DocumentParseCapabilities>{return this.documentParseService.capabilities();}
 @Remote
 async documentParse(input:DocumentParseRequest,signal?:AbortSignal):Promise<DocumentParseResult>{
  try{return await this.documentParseService.parse(input,combined(signal,this.skillsAbort.signal));}
  catch(error){throw documentParseRemoteError(error);}
 }
 @Remote
 async documentParseSetEnabled(enabled:boolean):Promise<DocumentParseCapabilities>{const current=await this.readDocumentParseState();await this.writeDocumentParseState({...current,enabled:enabled===true});return this.documentParseService.capabilities();}
 @Remote
 async listSshConnections():Promise<SshConnectionsCatalog>{
  const catalog=await this.sshService.listConnections();
  if(!catalog.available||catalog.connections.length===0)return catalog;
  try{
   const notes=await readNotes(notesPathOf(this.profileDir()));
   if(!notes.available||!notes.text)return catalog;
   const doc=parseEnvironmentNotes(notes.text);
   const refsByConn=new Map<string,SshNoteReference[]>();
   for(const entry of doc.entries){
    if(entry.status==='historical')continue;
    const connId=entry.fields?.connectionId;
    if(typeof connId!=='string'||connId.length===0)continue;
    const list=refsByConn.get(connId)??[];
    list.push({id:entry.id,name:entry.name,kind:entry.kind,scope:entry.scope,summary:entry.summary});
    refsByConn.set(connId,list);
   }
   if(refsByConn.size===0)return catalog;
   return {
    ...catalog,
    connections:catalog.connections.map(conn=>{
     const refs=refsByConn.get(conn.id);
     return refs&&refs.length>0?{...conn,referencedByNotes:refs}:conn;
    }),
   };
  }catch{
   return catalog;
  }
 }
 @Remote
 async saveSshConnection(draft:SshConnectionDraft,mode?:SshSaveMode):Promise<SshSaveResult>{return this.sshService.saveConnection(draft,mode);}
 @Remote
 async testSshConnection(input:SshTestInput,signal?:AbortSignal):Promise<SshTestResult>{return this.sshService.testConnection(input,signal);}
 @Remote
 async trustSshHostKey(input:SshTrustHostKeyInput):Promise<SshSaveResult>{return this.sshService.trustHostKey(input);}
 @Remote
 async setSshAgentAccess(connectionId:string,enabled:boolean):Promise<SshSaveResult>{return this.sshService.setAgentAccess(connectionId,enabled);}
 @Remote
 async deleteSshConnection(connectionId:string):Promise<SshDeleteResult>{return this.sshService.deleteConnection(connectionId);}
 @Remote
 async healAcknowledge(entryId:string):Promise<{acknowledged:boolean}>{return {acknowledged:await this.healer.acknowledge(entryId)};}
 @Remote
 async healScan():Promise<HealRecord[]>{return this.healer.scan();}
 @Remote
 async listSkills(options:{cwd?:string}):Promise<SkillsCatalog>{
  // ADR-027: the catalog merges the registry's global layer with a local-root scan; both need the same
  // workspace selector, and the scan needs the harness config root the writes use.
  return readSkillsCatalog(this.ctx.get('skills'),{
   cwd:typeof options?.cwd==='string'&&options.cwd.length>0?options.cwd:this.workspaceDirectory(),
   dshHome:resolveDshHome(undefined,process.env),

   signal:this.skillsAbort.signal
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
  return removeMcpServer(this.mcpContext(),rowId);
 }
 /** ADR-122: disable/enable one bundle-provided row through its profile-patch disabled override. */
 @Remote
 async setMcpServerEnabled(rowId:string,enabled:boolean):Promise<McpServerMutation>{
  return setMcpServerEnabled(this.mcpContext(),rowId,enabled);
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
 /** The page has no Session binding, so the only workspace fact it can honestly share is the deployment
  * directory the public `workingDirectory` service was configured with: that is what makes project-root
  * discovery and project writes reachable at all (ADR-026 D1, ADR-027). */
 private workspaceDirectory():string|undefined{
  const service=this.ctx.get('workingDirectory') as {defaultDirectory?:unknown}|undefined;
  const declared=service?service.defaultDirectory:undefined;
  return typeof declared==='string'&&isAbsolute(declared)?declared:undefined;
 }
 /** Writes need the same workspace selector the catalog read uses (ADR-026). */
 private skillContext():SkillContext{
  return {
   cwd:this.workspaceDirectory(),
   dshHome:resolveDshHome(undefined,process.env),

   skills:this.ctx.get('skills') as SkillRegistryLike|undefined,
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
 private knownMcpRows():{rowId:string;serverName:string;enabled:boolean}[]{
  try{
   const rows=mcpRowsOf(this.lookup('loader') as LoaderLike|undefined);
   const authority=this.managedAuthority();
   if(authority)for(const row of managedCatalog(authority))rows.push({rowId:MANAGED_ROW_PREFIX+row.name,serverName:row.name,enabled:row.entry.enabled!==false});
   return rows;
  }catch{return [];}
 }
 private knownMcpServerNames():string[]{
  const names=new Set<string>();
  for(const row of this.knownMcpRows())if(typeof row.serverName==='string'&&row.serverName.length>0)names.add(row.serverName);
  return [...names];
 }
 private purposesByServerName():Record<string,string>{
  try{
   const truth=this.purposes.snapshot();
   if(truth.unreadable!==undefined||truth.routing===false)return {};
   const mapped:Record<string,string>={};
   for(const row of this.knownMcpRows()){
    if(!row.enabled)continue;
    const purpose=truth.purposes[row.rowId];
    if(typeof purpose==='string'&&purpose.length>0)mapped[row.serverName]=purpose;
   }
   return mapped;
  }catch{return {};}
 }
 private globalDisclosureTools():readonly {name:string;description?:string}[]{
  try{
   const service=this.lookup('tools') as {definitions?:()=>readonly {name:string;description?:string}[];schemas?:()=>readonly {name:string;description?:string}[]}|undefined;
   if(typeof service?.definitions==='function')return service.definitions();
   if(typeof service?.schemas==='function')return service.schemas();
   return [];
  }catch{return [];}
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
 /** ADR-091: the document-parsing presence line. Same discipline as ADR-032/058/061: a section that cannot
  * register degrades to "no section" and the session still starts. The text is product-owned, so unlike the
  * MCP purpose section it reads no file and has no switch of its own. */
 private registerDocumentParseSection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:()=>string;interpolate:boolean}):()=>void;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     return promptCtx.systemPrompt.section({
      name:DOCUMENT_PARSE_SECTION,
      order:DOCUMENT_PARSE_SECTION_ORDER,
      interpolate:false,
      text:()=>DOCUMENT_PARSE_PRESENCE_TEXT,
     });
    }catch(error){
     ctx.logger?.warn?.('SUITE_DOCUMENT_PARSE_SECTION_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:document-parse');
  });
 }
 /** ADR-129 D1：SSH 非密 L0 索引提示段（唯一服务器索引源，无登记连接或异常时 fail-closed 返回空串）。 */
 private registerSshPromptSection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:()=>string;interpolate:boolean}):()=>void;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     return promptCtx.systemPrompt.section({
      name:SSH_PROMPT_SECTION,
      order:SSH_PROMPT_ORDER,
      interpolate:false,
      text:()=>sshSectionTextSync(this.profileDir()),
     });
    }catch(error){
     ctx.logger?.warn?.('SUITE_SSH_PROMPT_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:ssh');
  });
 }
 private async readSshOptionsIfAvailable():Promise<EnvironmentNoteSshOption[]|undefined>{
  try{
   const catalog=await this.sshService.listConnections();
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
  const catalog=await this.sshService.listConnections().catch(()=>null);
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
  const result=await applyEnvironmentNotesMigration(notesPathOf(this.profileDir()),decisions,{
   listConnections:async()=>{
    const catalog=await this.sshService.listConnections();
    if(!catalog.available)throw new Error(catalog.code??'SSH_REGISTRY_UNAVAILABLE');
    return catalog.connections;
   },
   createConnection:(draft)=>this.sshService.saveConnection({
    id:draft.id,
    label:draft.label,
    host:draft.host,
    port:draft.port,
    user:draft.user,
    purpose:draft.purpose,
    agentAccess:'off',
    privateKeySource:'keep',
   },'create'),
   deleteConnection:(id)=>this.sshService.deleteConnection(id),
  });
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
 private lookup(name:string):unknown{return (this.ctx as unknown as {get(name:string):unknown}).get(name);}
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
     const layer=this.officialAgentTeamLayer(editor,entry);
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
   const layer=this.officialAgentTeamLayer(editor,entry);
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
   const after=this.officialAgentTeamLayer(editor,entry);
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
 /** 极限模式配置的宿主行（ADR-062）：按模块名发现，找不到就是找不到。团队成员卡退役后（ADR-093），
  *  这条行只剩极限模式配置与两张设置卡（极限模式 / 环境笔记）。 */
 private agentTeamsRow(){
  const loader=this.lookup('loader') as {entries?:()=>Iterable<{options?:{id?:unknown;name?:unknown;config?:unknown}}>}|undefined;
  if(typeof loader?.entries!=='function')return null;
  const entries=[...loader.entries()].map(entry=>{const options=entry?.options??{};return {id:options.id,name:options.name,config:options.config};});
  return agentTeamsRowOf(entries as unknown as {id?:unknown;name?:unknown;config?:unknown}[]);
 }
 /** 运行进程的 profile 目录；没有就是没有，不猜固定路径。 */
 /** The one owner of the user switch. It is read on every operation, so flipping it needs no restart. */
 private async readOcrState():Promise<{enabled:boolean;provider?:string}>{
  const directory=this.profileDir();
  if(directory===null)return {enabled:false};
  try{
   const parsed=JSON.parse(await readFile(join(await profileStateDirectory(directory),'ocr.json'),'utf8')) as {enabled?:unknown;provider?:unknown};
   const provider=typeof parsed?.provider==='string'&&(parsed.provider==='tencent'||parsed.provider==='baidu')?parsed.provider:undefined;
   return {enabled:parsed!==null&&typeof parsed==='object'&&parsed.enabled===true,...(provider===undefined?{}:{provider})};
  }catch{return {enabled:false};}
 }
 private async writeOcrState(next:{enabled?:boolean;provider?:string}):Promise<void>{
  const directory=this.profileDir();
  if(directory===null)throw new Error('OCR_STATE_UNWRITABLE: this Host has no profile directory to store the switch in');
  const current=await this.readOcrState();
  const provider=next.provider==='tencent'||next.provider==='baidu'?next.provider:current.provider;
  await writeProfileState(await profileStateDirectory(directory),'ocr.json',{enabled:next.enabled??current.enabled,...(provider===undefined?{}:{provider})});
 }
 /** ADR-086: document parsing has its own switch and last-error witness; never shares OCR state. */
 private async readDocumentParseState():Promise<DocumentParseState>{
  const directory=this.profileDir();
  if(directory===null)return {enabled:false};
  try{
   const parsed=JSON.parse(await readFile(join(await profileStateDirectory(directory),'document-parse.json'),'utf8')) as {enabled?:unknown;lastErrors?:unknown};
   const lastErrors=parsed!==null&&typeof parsed==='object'&&parsed.lastErrors!==null&&typeof parsed.lastErrors==='object'?parsed.lastErrors as DocumentParseState['lastErrors']:undefined;
   return {enabled:parsed!==null&&typeof parsed==='object'&&parsed.enabled===true,...(lastErrors===undefined?{}:{lastErrors})};
  }catch{return {enabled:false};}
 }
 private async writeDocumentParseState(next:DocumentParseState):Promise<void>{
  const directory=this.profileDir();
  if(directory===null)throw new Error('DOCUMENT_PARSE_STATE_UNWRITABLE: this Host has no profile directory to store the switch in');
  const payload:DocumentParseState={
   enabled:next.enabled===true,
   ...(next.lastErrors!==undefined&&Object.keys(next.lastErrors).length>0?{lastErrors:next.lastErrors}:{}),
  };
  await writeProfileState(await profileStateDirectory(directory),'document-parse.json',payload);
 }
 /** Latest durable conversation images, newest first. The card uses these as the sample for its one "try it";
  * no image bytes are copied or uploaded. Missing session service is a readable empty list, not an error. */
 private async recentOcrImages():Promise<{attachment:OcrImageAttachment;label:string}[]>{
  const sessions=this.ctx.get('sessions') as {list?:()=>Array<{id:string;snapshotEvents?:()=>readonly {type?:string;data?:unknown}[]}>}|undefined;
  if(typeof sessions?.list!=='function')return [];
  const found:{attachment:OcrImageAttachment;label:string}[]=[];
  const seen=new Set<string>();
  for(const session of [...sessions.list()].reverse()){
   const events=typeof session.snapshotEvents==='function'?session.snapshotEvents():[];
   for(const event of [...events].reverse()){
    const payload=event.type==='user/message'?event.data:(event.data as {message?:unknown}|undefined)?.message;
    const content=(payload as {content?:unknown}|undefined)?.content;
    if(!Array.isArray(content))continue;
    for(const block of content as {type?:unknown;attachment?:OcrImageAttachment}[]){
     if(block?.type!=='image'||block.attachment===undefined)continue;
     const attachment=block.attachment;
     if(typeof attachment.attachmentId!=='string'||seen.has(attachment.attachmentId))continue;
     if(attachment.mediaType!=='image/png'&&attachment.mediaType!=='image/jpeg')continue;
     seen.add(attachment.attachmentId);
     found.push({attachment,label:attachment.name??attachment.attachmentId.slice(0,24)});
     if(found.length>=5)return found;
    }
   }
  }
  return found;
 }
 private profileDir():string|null{
  const profile=this.lookup('profileContext') as {dir?:unknown}|undefined;
  return typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
 }
 /** ADR-032 D5: the page's row list for key validation — the catalog's rows, disabled included. */
 private async purposeServers():Promise<McpPurposeServer[]>{
  const catalog=await readMcpServers(this.mcpContext());
  return catalog.servers.map(server=>({rowId:server.rowId,serverName:server.name,enabled:server.state!=='disabled'}));
 }
 /** ADR-032 D5: no profile means no lock and no bypass file; the write is refused with the code the page knows. */
 private async withPurposeLock<T>(work:()=>Promise<T>):Promise<T>{
  const profile=this.ctx.get('profileContext') as {patchPath?:string}|undefined;
  const patchPath=typeof profile?.patchPath==='string'?profile.patchPath:null;
  if(patchPath===null)throw purposeUnavailable();
  return withProfileLock(patchPath,work);
 }
 private mcpContext(){
  const profile=this.ctx.get('profileContext') as {patchPath?:string;dir?:string}|undefined;
  return {
   loader:this.ctx.get('loader') as LoaderLike|undefined,
   tools:this.ctx.get('tools') as ToolsLike|undefined,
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
  const loader=this.ctx.get('loader') as {entries?:()=>Iterable<{options?:{id?:unknown;name?:unknown}}>}|undefined;
  if(typeof loader?.entries!=='function')return null;
  const entries=[...loader.entries()].map(entry=>{const options=entry?.options??{};return {id:options.id,name:options.name};});
  return discoverManagedAuthority(entries,name=>this.lookup(name));
 }
 /** The official web server's own origin (bound listener). Reading it keeps the loopback status query off any
  * guessed port: no web server, or one that has not bound yet, simply means "no status to read". */
 private webServerOrigin():string|null{
  const service=this.ctx.get('webServer') as {getOrigin?:()=>string}|undefined;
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
 /** The presence half of the same service: configured/writable facts, never the value. */
 private async describeOcrCredential(ref:string):Promise<{configured:boolean;writable:boolean}|undefined>{
  const credentials=this.ctx.get('credentials') as {describe?:(reference:string)=>Promise<{configured?:boolean;writable?:boolean}>}|undefined;
  if(typeof credentials?.describe!=='function')return undefined;
  const info=await credentials.describe(ref);
  return {configured:info?.configured===true,writable:info?.writable===true};
 }
 /** ADR-036 D4: the OCR supplier's two references resolve through the same official service. A Host without
  * it answers "not configured" instead of inventing a value, so the tool refuses readably. */
 private async resolveOcrCredential(ref:string):Promise<string|undefined>{
  const credentials=this.ctx.get('credentials') as {resolve?:(reference:string)=>Promise<{value?:string}|undefined>|{value?:string}|undefined}|undefined;
  if(typeof credentials?.resolve!=='function')return undefined;
  const resolved=await credentials.resolve(ref);
  return typeof resolved?.value==='string'?resolved.value:undefined;
 }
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
 private readSearxngBasicAuthRef():string{
  const loader=this.lookup('loader') as {entries?:()=>Iterable<{options?:{id?:unknown;name?:unknown;config?:Record<string,unknown>}}>}|undefined;
  if(typeof loader?.entries!=='function')return '';
  for(const entry of loader.entries()){
   const opts=entry?.options;
   if(!opts)continue;
   if(opts.name!=='@omnisurge/dsh-suite/searxng'&&opts.id!=='omnisurge-web-search-searxng')continue;
   const raw=opts.config?.basicAuthEnv;
   const candidate=typeof raw==='string'
    ?raw
    :(raw!==null&&typeof raw==='object'&&typeof (raw as {get?:unknown}).get==='function'?(raw as {get:()=>unknown}).get():'');
   const ref=typeof candidate==='string'?candidate.trim():'';
   if(SECRET_POSIX_REF_RE.test(ref))return ref;
  }
  return '';
 }
 private secretManagedPresets(config?:SuiteConfig):SecretManagedPreset[]{
  const presets:SecretManagedPreset[]=[];
  const ocr=normalizeOcrConfig(config?.multimodal);
  if(SECRET_POSIX_REF_RE.test(ocr.secretIdRef)&&SECRET_POSIX_REF_RE.test(ocr.secretKeyRef)){
   presets.push({id:'tencent-ocr',label:'tencent-ocr',category:'ocr',refs:[ocr.secretIdRef,ocr.secretKeyRef]});
  }
  if(SECRET_POSIX_REF_RE.test(ocr.baiduApiKeyRef)&&SECRET_POSIX_REF_RE.test(ocr.baiduSecretKeyRef)){
   presets.push({id:'baidu-ocr',label:'baidu-ocr',category:'ocr',refs:[ocr.baiduApiKeyRef,ocr.baiduSecretKeyRef]});
  }
  if(SECRET_POSIX_REF_RE.test(ocr.mineruApiKeyRef)){
   presets.push({id:'mineru-doc',label:'mineru-doc',category:'document',refs:[ocr.mineruApiKeyRef]});
  }
  if(SECRET_POSIX_REF_RE.test(ocr.paddleOcrTokenRef)){
   presets.push({id:'paddle-doc',label:'paddle-doc',category:'document',refs:[ocr.paddleOcrTokenRef]});
  }
  const update=normalizeUpdateSource(config?.updateSource);
  if(SECRET_POSIX_REF_RE.test(update.credentialRef)){
   presets.push({id:'suite-update',label:'suite-update',category:'suite',refs:[update.credentialRef]});
  }
  const searxngRef=this.readSearxngBasicAuthRef();
  if(searxngRef){
   presets.push({id:'searxng-basic-auth',label:'searxng-basic-auth',category:'search',refs:[searxngRef]});
  }
  return presets;
 }
 @Remote({mode:'stream'})
 followSecretRequests(signal?:AbortSignal):AsyncIterable<SecretRequestsStreamFrame>{
  return this.secretInputService.followRequests(combined(signal,this.skillsAbort.signal));
 }
 @Remote
 async submitSecretRequest(request:SecretSubmitRequest):Promise<SecretSubmitResponse>{
  return this.secretInputService.submitRequest(request);
 }
 @Remote
 async rejectSecretRequest(request:SecretRejectRequest):Promise<SecretRejectResponse>{
  return this.secretInputService.rejectRequest(request);
 }
 @Remote
 async inspectSecretCredentialRef(ref:string):Promise<SecretInspectRefResponse>{
  return this.secretInputService.inspectCredentialRef(ref);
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
  const res=await this.acpService.probeAgent(request.id,request.previewModel);
  if(!request.previewModel&&Array.isArray(res.discoveredOptions)&&res.discoveredOptions.length>0){
   this.acpLeadService.syncDiscoveredOptions(request.id,res.discoveredOptions);
   (this.ctx as unknown as {emit?:(event:string,...args:unknown[])=>void}).emit?.('llm/adapters-updated');
  }
  return res;
 }
 @Remote
 async inspectAcpCredentialRef(request:AcpInspectCredentialRefRequest):Promise<AcpInspectCredentialRefResult>{
  return this.acpService.inspectCredentialRef(request.ref);
 }
 @Remote({mode:'stream'})
 followAcpRuns(signal?:AbortSignal):AsyncIterable<AcpRunsStreamFrame>{
  return this.acpService.followRuns(combined(signal,this.skillsAbort.signal));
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
  return this.acpLeadService.followLeadStates(combined(signal,this.skillsAbort.signal));
 }
}
/** Capture the configured release directory once per read; an explicitly blank value disables it. */
function readConfigured(value:unknown):string{
 if(typeof value==='string')return value.trim();
 const resolved=(value as {get?:()=>unknown}|undefined)?.get?.();
 return typeof resolved==='string'?resolved.trim():DEFAULT_RELEASE_DIRECTORY;
}
/** Combine an optional caller signal with the owner's lifetime signal without dropping either. */
function ocrRemoteError(error:unknown):unknown{
 if(error instanceof OcrRefusal){
  const detail=sanitizeDiagnostic(error.message);
  return new RemoteError('ocr/refused',detail||error.code,{code:error.code,detail});
 }
 return error;
}

function combined(signal:AbortSignal|undefined,lifetime:AbortSignal):AbortSignal{
 return signal?AbortSignal.any([signal,lifetime]):lifetime;
}