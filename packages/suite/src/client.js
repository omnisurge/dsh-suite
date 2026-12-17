import * as React from 'react';
import {apply as applyOmniDesign} from '@omnisurge/omnidesign-client';
import {ActionGroup,Badge,Banner,Button,CapsuleSwitch,Checkbox,Disclosure,Field,FormGrid,KeyValueList,ListRow,PasswordInput,Select,SettingsCard,SidebarUpdateAction,Skeleton,StatusLine,TextInput,injectStyles,prefersReducedMotion,showConfirm,showToast} from '@omnisurge/dsh-ui';
import {TYPERT_REMOTE as REMOTE} from '../lib/typert.remote-client.js';
import {developmentReadiness} from './src/readiness.js';
import {apply as applySearchClient, inject as SEARCH_CLIENT_INJECT} from './src/search/client.js';
import {applyToolsPanel} from './src/tools/client.js';
import {applySecretInputClient, SECRET_INPUT_CAPABILITY} from './src/secret-input/client.js';
import {applyAcpClient} from './src/acp/client.js';
import {applyAppearanceClient} from './src/appearance/client.js';
import {applyConnectorsClient} from './src/connectors/client.js';
import {apply as applyTeamsCard, inject as TEAMS_CARD_INJECT} from './src/teams/client.js';
import {applyCompactionBudgetCard, BUDGET_CARD_INJECT} from './src/compaction-budget/client.js';
import {apply as applyOcrCard, inject as OCR_CARD_INJECT} from './src/ocr/client.js';
import {apply as applyEffortSlider, inject as EFFORT_SLIDER_INJECT} from './src/effort-slider/client/index.tsx';
import {EFFORT_SLIDER_CAPABILITY} from './src/effort-slider/shared.ts';
import {registerSuiteApprovalComposer} from './src/shared/approval-composer.js';
import * as SEARCH_FLOW from './src/search/client-flow.js';
import {fillTemplate} from './src/shared/client-copy.js';
import {unwrapRemoteResult} from './src/shared/client-remote.js';
import {DiagnosticDisclosure} from './src/shared/DiagnosticDisclosure.js';
import {CAPABILITY_REGISTRY_SERVICE, OMNIDESIGN_CAPABILITY, buildCapabilityOverview, createCapabilityRegistry, registerCapabilityOnContext} from './src/suite/capability-overview.js';
import {formatSuiteDiagnostics} from './src/suite/diagnostics-redact.js';
import {createSuiteTransport,isSuiteReloadDisconnect} from './src/suite/upgrade-flow.js';
import {UpgradeAnnouncer} from './src/ambient.ts';
import {PUBLIC_SUITE_REPOSITORY,SUITE_UPDATE_TOKEN_REF} from './src/types.ts';
import {boundedRemoteCall,CLIENT_CHECK_TIMEOUT_MS,CLIENT_READ_TIMEOUT_MS,CLIENT_UPGRADE_TIMEOUT_MS,withTimeout} from './src/remote-timeout.js';
import {en,zh} from './src/suite/locale.js';
import {convergeUpgradeReceipt} from './src/upgrade-receipt.mjs';
import {VERIFIED_RUNTIMES,bootReleaseVersion,runtimeNoticeKey,runtimeVerdict} from './src/runtime-guard.ts';
// A namespaced Remote service is read through `inject`: reading `remote.<namespace>` anywhere else throws
// `cannot get property "remote.<namespace>" without inject` (Cordis Context trap). The page surface stays
// registered without it, so an unreachable Host names the reason instead of deleting the surface.
const NAMESPACE_INJECT=['remote','remote.omnisurgeSuiteDev'];
/** ADR-040: the running release is a fact only the page can observe (the official boot manifest). Every
 * upgrade question carries it, so the Host can refuse a candidate that was verified on a different release
 * instead of installing it and finding out at the next boot. */
const observedRuntime=()=>bootReleaseVersion(globalThis.__DSH_BOOT__)??undefined;
// Ambient discovery is a bounded cadence, not a poll loop: a release directory changes at human speed.
// The first read retries on a short budget (the owned Remote may not be mounted yet at apply time), and
// returning to the application checks again -- that is when the user can act on an announcement.
const AMBIENT_INTERVAL_MS=600000;
// A local release shelf costs a directory scan; the public channel costs a network round trip. Only the cheap
// one is re-read often enough that a candidate published minutes ago is already on screen.
const AMBIENT_LOCAL_INTERVAL_MS=90000;
const AMBIENT_FIRST_DELAY_MS=5000;
const AMBIENT_FIRST_ATTEMPTS=12;
const RECONCILE_POLL_MS=2000;
const RECONCILE_MAX_POLLS=90;
const RELOAD_GRACE_MS=3000;
const MANUAL_LOCAL_CHECK_MS=360;
const MULTIMODAL_POLL_INTERVAL_MS=10000;
const h=React.createElement,NS='omnisurge.suite.development';
// ADR-068: the update source is the Host row's own configuration (Config.updateSource is .volatile()), so the
// official settings form is the one write path. A settings namespace is the profile entry id, which for this
// bundle is the row this repository inserts — never a second store and never a copy of the value.
const CONFIG_NS='omnisurge-suite-development';
const STORAGE_DEV_MODE='omnisurge.suite.devMode';
const STORAGE_UPGRADE_HANDOFF='omnisurge.suite.upgradeHandoff';
const UPGRADE_HANDOFF_TTL_MS=180000;
const STORAGE_RELOAD_VEIL='omnisurge.suite.reloadVeil';
const RELOAD_VEIL_TTL_MS=15000;
const RELOAD_VEIL_MAX_WAIT_MS=8000;
const RELOAD_VEIL_EXIT_MS=280;
const currentPageOrigin=()=>{
 const t=globalThis.window?.performance?.timeOrigin;
 return typeof t==='number'&&Number.isFinite(t)?t:null;
};
const readUpgradeHandoff=()=>{
 try{
  const raw=globalThis.window?.sessionStorage?.getItem(STORAGE_UPGRADE_HANDOFF);
  if(!raw)return null;
  const parsed=JSON.parse(raw);
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return null;
  const target=typeof parsed.target==='string'?parsed.target.trim():'';
  const startedAt=typeof parsed.startedAt==='number'&&Number.isFinite(parsed.startedAt)?parsed.startedAt:0;
  const age=Date.now()-startedAt;
  const pageOrigin=currentPageOrigin();
  const storedOrigin=typeof parsed.pageOrigin==='number'&&Number.isFinite(parsed.pageOrigin)?parsed.pageOrigin:null;
  if(!target||age<0||age>=UPGRADE_HANDOFF_TTL_MS||(pageOrigin!==null&&storedOrigin!==null&&storedOrigin!==pageOrigin)){
   globalThis.window?.sessionStorage?.removeItem(STORAGE_UPGRADE_HANDOFF);
   return null;
  }
  return {
   from:typeof parsed.from==='string'?parsed.from:'',
   target,
   channel:typeof parsed.channel==='string'&&parsed.channel?parsed.channel:'public-stable',
   staged:parsed.staged!==false,
   phase:typeof parsed.phase==='string'&&parsed.phase?parsed.phase:'installing',
   startedAt,
  };
 }catch{return null;}
};
const writeUpgradeHandoff=entry=>{
 try{globalThis.window?.sessionStorage?.setItem(STORAGE_UPGRADE_HANDOFF,JSON.stringify({...entry,pageOrigin:currentPageOrigin()}));}catch{/* Storage may be unavailable. */}
 return entry;
};
const clearUpgradeHandoff=()=>{
 try{globalThis.window?.sessionStorage?.removeItem(STORAGE_UPGRADE_HANDOFF);}catch{/* Storage may be unavailable. */}
};
const readReloadVeil=()=>{
 try{
  const raw=globalThis.window?.sessionStorage?.getItem(STORAGE_RELOAD_VEIL);
  if(!raw)return null;
  const parsed=JSON.parse(raw);
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return null;
  const startedAt=typeof parsed.startedAt==='number'&&Number.isFinite(parsed.startedAt)?parsed.startedAt:0;
  const age=Date.now()-startedAt;
  if(age<0||age>=RELOAD_VEIL_TTL_MS){
   globalThis.window?.sessionStorage?.removeItem(STORAGE_RELOAD_VEIL);
   return null;
  }
  return {target:typeof parsed.target==='string'?parsed.target.trim():'',startedAt};
 }catch{return null;}
};
const writeReloadVeil=target=>{
 const entry={target:typeof target==='string'?target.trim():'',startedAt:Date.now()};
 try{globalThis.window?.sessionStorage?.setItem(STORAGE_RELOAD_VEIL,JSON.stringify(entry));}catch{/* Storage may be unavailable. */}
 return entry;
};
const clearReloadVeil=()=>{
 try{globalThis.window?.sessionStorage?.removeItem(STORAGE_RELOAD_VEIL);}catch{/* Storage may be unavailable. */}
};
const ensureBodyReloadVeil=(title,desc)=>{
 const doc=globalThis.document;
 if(!doc?.body)return null;
 let root=doc.body.querySelector('[data-testid="suite-reload-veil"]');
 if(!root){
  root=doc.createElement('div');
  root.className='omni-ui-tokens omni-ui-reloadVeil';
  root.setAttribute('role','status');
  root.setAttribute('aria-live','polite');
  root.setAttribute('data-testid','suite-reload-veil');
  const card=doc.createElement('div');
  card.className='omni-ui-reloadVeilCard';
  const spinner=doc.createElement('span');
  spinner.className='omni-ui-reloadVeilSpinner';
  spinner.setAttribute('aria-hidden','true');
  const copy=doc.createElement('div');
  copy.className='omni-ui-reloadVeilCopy';
  const heading=doc.createElement('p');
  heading.className='omni-ui-reloadVeilTitle';
  const body=doc.createElement('p');
  body.className='omni-ui-reloadVeilDesc';
  copy.append(heading,body);
  card.append(spinner,copy);
  root.appendChild(card);
  doc.body.appendChild(root);
 }
 delete root.dataset.leaving;
 const titleEl=root.querySelector('.omni-ui-reloadVeilTitle');
 const descEl=root.querySelector('.omni-ui-reloadVeilDesc');
 if(titleEl)titleEl.textContent=title||'';
 if(descEl)descEl.textContent=desc||'';
 return root;
};
const removeBodyReloadVeil=()=>{
 const doc=globalThis.document;
 const root=doc?.body?.querySelector?.('[data-testid="suite-reload-veil"]');
 if(root)root.remove();
};
const activeReloadCopy=()=>{
 const dict=String(globalThis.document?.documentElement?.lang||'').toLowerCase().startsWith('zh')?zh:en;
 return {title:dict.reloadVeilTitle,desc:dict.reloadVeilDesc};
};
const reloadAppWindow=(target,copy)=>{
 writeReloadVeil(target);
 const fallbackCopy=copy??activeReloadCopy();
 ensureBodyReloadVeil(fallbackCopy.title,fallbackCopy.desc);
 clearUpgradeHandoff();
 let triggered=false;
 const run=()=>{
  if(triggered)return;
  triggered=true;
  try{(globalThis.location??globalThis.window?.location)?.reload?.();}catch{/* Reload may be unavailable. */}
 };
 const raf=globalThis.requestAnimationFrame??globalThis.window?.requestAnimationFrame;
 if(typeof raf==='function'){
  const fallbackTimer=setTimeout(run,80);
  fallbackTimer.unref?.();
  raf(()=>{clearTimeout(fallbackTimer);run();});
 }else{
  run();
 }
};
const PUBLIC_SOURCE={kind:'github',...PUBLIC_SUITE_REPOSITORY,channel:'stable',credentialRef:''};
const PRIVATE_SOURCE={...PUBLIC_SOURCE,repo:'dsh-suite-private',channel:'prerelease',credentialRef:SUITE_UPDATE_TOKEN_REF};
const sourceSegmentOf=source=>source.kind==='local'?'local':source.owner?.toLowerCase()===PUBLIC_SOURCE.owner&&source.repo?.toLowerCase()===PUBLIC_SOURCE.repo&&!source.credentialRef?(source.channel==='prerelease'?'public-beta':'public-stable'):'private-repo';
const CHANNEL_BADGES={'public-stable':'upgradeChannelBadgePublic','public-beta':'upgradeChannelBadgePublicBeta','private-repo':'upgradeChannelBadgeInternalBeta',local:'upgradeChannelBadgeInternalDev'};
const UPDATE_CHANNELS=['stable','prerelease'];
const receiptPhase=receipt=>{
 const receiptCode=receipt?.code;
 if(!receiptCode)return null;
 if(receiptCode==='SUITE_UPGRADE_RESTART_REQUIRED')return 'restart';
 if(receiptCode==='SUITE_UPGRADE_SUBMITTED')return 'submitted';
 if(receiptCode==='SUITE_UPGRADE_UNCONFIRMED')return 'unknown';
 return 'failed';
};
const refusalDetailKey=code=>code?.startsWith('UPGRADE_RUNTIME_')?'upgradeDetailRuntimeMismatch':code?.startsWith('UPGRADE_SUMS_')||code?.startsWith('UPGRADE_SUITE_')?'upgradeDetailChecksumInvalid':null;
/** Keep machine codes in the technical disclosure; each check refusal has a localized explanation. */
const FETCH_KEYS={FETCH_NETWORK_UNREACHABLE:'fetchNetworkUnreachable',FETCH_ASSET_MISSING:'fetchAssetMissing',FETCH_CHECKSUM_MISMATCH:'fetchChecksumMismatch',FETCH_COMPONENT_MANIFEST_MISMATCH:'fetchComponentManifestMismatch',FETCH_VERSION_STALE:'fetchVersionStale',FETCH_TOKEN_MISSING:'fetchTokenMissing',FETCH_RATE_LIMITED:'fetchRateLimited',FETCH_ABORTED:'fetchAborted',FETCH_REDIRECT_REFUSED:'fetchRedirectRefused'};
const isFetchCode=code=>typeof code==='string'&&Object.prototype.hasOwnProperty.call(FETCH_KEYS,code);
const maskDirName=dir=>{const text=String(dir??'').trim();if(!text)return '\u2014';const parts=text.split(/[\\/]+/).filter(Boolean);return parts.length>0?parts[parts.length-1]:text;};

export default {
 inject:['slots','locale','remote'],
   apply(rootCtx){
    // Two independent contributions, each guarded: a failure in one surface must be reported, never
    // silently delete the other. That is exactly how the management switch used to disappear.
    const guard=(label,run)=>{try{return run();}catch(issue){console.error('[suite] '+label+' failed: '+String((issue&&issue.message)??issue));return undefined;}};
    // ADR-151 D2/D3: shared context-scoped capability registry provided before any feature contribution mounts.
    const capabilityRegistry=createCapabilityRegistry();
    const hasCapabilityProvider=typeof rootCtx.provide==='function';
    if(hasCapabilityProvider)rootCtx.provide(CAPABILITY_REGISTRY_SERVICE,capabilityRegistry.service);
    rootCtx.effect(()=>()=>capabilityRegistry.clear(),'omnisurge: capability registry');
    // Independent ownership: the carried module's settings card is registered by its own effect, at the
    // top level of apply. Nothing about the token sheet, the remote mount or the Suite page below can
    // suppress it, and removing this line removes exactly one contribution.
    guard('searxng client contribution',()=>rootCtx.effect(()=>{const contribution=rootCtx.inject(SEARCH_CLIENT_INJECT,inner=>{applySearchClient(inner,{remote:REMOTE,flow:SEARCH_FLOW});});return()=>contribution.dispose();},'omnisurge: searxng client contribution'));
    // The library owns the token sheet (ADR-028); it is registered on the plugin's own context so the
    // styles follow this plugin's lifetime, independent of the Remote mount and of the management page.
    // Agent Teams / 极限模式 / 环境笔记：同一套独立 owner 规则——卡片在自己的 effect 里注册，本行删掉
    // 就只少这一张卡，不影响 token sheet、Remote 挂载或套件管理页。
    guard('teams settings card',()=>rootCtx.effect(()=>{const contribution=rootCtx.inject(TEAMS_CARD_INJECT,inner=>{applyTeamsCard(inner);});return()=>contribution.dispose();},'omnisurge: teams card contribution'));
    // ADR-104: optional parameter editing is independent of the Suite management surface.
    guard('budget settings card',()=>rootCtx.effect(()=>{const contribution=rootCtx.inject(BUDGET_CARD_INJECT,inner=>{applyCompactionBudgetCard(inner);});return()=>contribution.dispose();},'omnisurge: budget card contribution'));
    guard('ocr settings card',()=>rootCtx.effect(()=>{const contribution=rootCtx.inject(OCR_CARD_INJECT,inner=>{applyOcrCard(inner);});return()=>contribution.dispose();},'omnisurge: ocr card contribution'));
    const remoteState={mountError:null};
    const refreshAppearance=guard('appearance client',()=>applyAppearanceClient(rootCtx,{mountError:()=>remoteState.mountError}));
    // ADR-161: shadow official `connectors.custom` at priority -10 only while `remote.connectors` reports available.
    guard('unified connectors client',()=>rootCtx.effect(()=>applyConnectorsClient(rootCtx),'omnisurge: unified connectors client'));
    // ADR-088 / ADR-151: shadow the official conversation.input.model seat at priority -100 only while
    // `omnisurge-effort-slider` Host stream is active. The official ui-model-selection plugin stays loaded:
    // it owns modelDirectories and /model; disposing the child scope tears down the seat & `omnisurgeEffortSeat`
    // immediately when the Host row is disabled under a persistent Client proxy, and remounts cleanly on re-enable.
    guard('effort slider seat',()=>rootCtx.effect(()=>{
     const EFFORT_SLIDER_BACKOFF_MS=[250,500,1000,2000];
     let disposed=false,remoteNamespace=null,streamAbort=null,activeStreamHandle=null,retryTimer=null,seatScope=null,retryAttempt=0;
     const disposeSeat=()=>{
      const scope=seatScope;
      if(!scope)return;
      seatScope=null;
      try{if(typeof scope==='function')scope();else scope.dispose?.();}catch(issue){console.error('[suite] effort slider seat dispose failed: '+String((issue&&issue.message)??issue));}
     };
     const mountSeat=()=>{
      if(disposed||seatScope)return;
      seatScope=guard('effort slider seat mount',()=>rootCtx.inject(EFFORT_SLIDER_INJECT,inner=>{applyEffortSlider(inner);}))??null;
     };
     const stopStream=()=>{
      if(retryTimer!==null){clearTimeout(retryTimer);retryTimer=null;}
      if(streamAbort){streamAbort.abort();streamAbort=null;}
      if(activeStreamHandle){
       try{activeStreamHandle.dispose?.();}catch{/* Ignore stream dispose failures */}
       activeStreamHandle=null;
      }
     };
     const scheduleReconnect=()=>{
      if(disposed||!remoteNamespace||typeof remoteNamespace.followEffortSliderState!=='function'||retryTimer!==null)return;
      const delay=EFFORT_SLIDER_BACKOFF_MS[Math.min(retryAttempt,EFFORT_SLIDER_BACKOFF_MS.length-1)];
      retryAttempt+=1;
      retryTimer=setTimeout(()=>{
       retryTimer=null;
       if(!disposed&&remoteNamespace)startStream();
      },delay);
     };
     const startStream=()=>{
      stopStream();
      if(disposed||!remoteNamespace||typeof remoteNamespace.followEffortSliderState!=='function')return;
      const ctrl=new AbortController();
      streamAbort=ctrl;
      let stream;
      try{
       stream=remoteNamespace.followEffortSliderState(ctrl.signal);
       activeStreamHandle=stream;
      }catch{
       disposeSeat();
       scheduleReconnect();
       return;
      }
      (async()=>{
       try{
        for await(const frame of stream){
         if(disposed||ctrl.signal.aborted||streamAbort!==ctrl)return;
         if(frame&&frame.active===true){retryAttempt=0;mountSeat();}
         else disposeSeat();
        }
       }catch{
        // Stream disconnected or Host row disabled; dispose seat and retry while mounted.
       }finally{
        if(activeStreamHandle===stream){
         try{stream.dispose?.();}catch{/* Ignore stream cleanup errors */}
         activeStreamHandle=null;
        }
        if(streamAbort===ctrl){
         disposeSeat();
         streamAbort=null;
         if(!disposed&&remoteNamespace)scheduleReconnect();
        }
       }
      })();
     };
     const innerDisposer=rootCtx.inject(['remote','remote.omnisurgeEffortSlider'],inner=>{
      remoteNamespace=inner.remote.omnisurgeEffortSlider??null;
      retryAttempt=0;
      startStream();
      const stopReset=typeof rootCtx.on==='function'?rootCtx.on('connection/reset',()=>{
       if(!disposed&&remoteNamespace){retryAttempt=0;startStream();}
      }):undefined;
      return ()=>{
       stopReset?.();
       remoteNamespace=null;
       stopStream();
       disposeSeat();
      };
     });
     return ()=>{
      disposed=true;
      stopStream();
      disposeSeat();
      if(typeof innerDisposer==='function')innerDisposer();
      else innerDisposer?.dispose?.();
     };
    },'omnisurge: effort slider remote stream'));
    guard('effort slider capability',()=>rootCtx.effect(()=>registerCapabilityOnContext(rootCtx,EFFORT_SLIDER_CAPABILITY),'omnisurge: effort slider capability'));
    // ADR-129 / ADR-132: root-owned unified 2B approval composer (`remember_environment` + SSH write tools).
    // Lives on root Suite apply so `remember_environment` keeps its card even when `omnisurge-agent-teams` is disabled.
    guard('suite approval composer',()=>rootCtx.effect(()=>registerSuiteApprovalComposer(rootCtx),'omnisurge: suite approval composer'));
    guard('suite ui token sheet',()=>rootCtx.effect(()=>{injectStyles();},'omnisurge: suite ui token sheet'));
    // The owned Remote is one shared capability, not part of one page: both the management surface and the
    // skills · MCP panel read remote.omnisurgeSuiteDev, so it is mounted once, here, at the top level of apply.
    // Mounting twice is refused by validation while the first mount stays in force; the outcome is evidence
    // (not a swallowed log line) that each surface quotes in its own failure sentence.
    guard('owned remote mount',()=>rootCtx.effect(async()=>{
     try{await rootCtx.remote.$mount(REMOTE);remoteState.mountError=null;}
     catch(issue){remoteState.mountError=String((issue&&issue.message)??issue);console.error('[suite] owned Remote mount failed: '+remoteState.mountError);}
     finally{refreshAppearance?.();}
    },'omnisurge: mount the owned Remote'));
    // The skills · MCP panel is its own contribution with its own owner: the sidebar entry, the main page,
    // both locale pairs, the token sheet and the namespace handle all follow this inject scope, so removing
    // it removes exactly one entry and one page. It never depends on the Remote being mounted: an unreachable
    // Host leaves the page explaining itself, and the page is registered before the read is attempted.
    guard('skills-mcp panel',()=>rootCtx.inject(['slots','locale','remote'],ctx=>applyToolsPanel(ctx,{mountError:()=>remoteState.mountError})));
    // ADR-136: isolated in-conversation secret input right-sidebar panel, dock recovery, and row indicator.
    guard('secret-input panel',()=>rootCtx.inject(['slots','locale','remote','sidebarRight','sidebarRightTabs'],ctx=>applySecretInputClient(ctx,{mountError:()=>remoteState.mountError})));
    guard('secret-input capability',()=>rootCtx.effect(()=>registerCapabilityOnContext(rootCtx,SECRET_INPUT_CAPABILITY),'omnisurge: secret-input capability'));
    // ADR-138: external ACP delegation settings card, live run stream, and inline conversation task cards.
    guard('acp delegation client',()=>rootCtx.inject(['slots','locale','remote'],ctx=>applyAcpClient(ctx)));
    guard('omnidesign capability',()=>rootCtx.effect(()=>registerCapabilityOnContext(rootCtx,OMNIDESIGN_CAPABILITY),'omnisurge: omnidesign capability'));
    guard('design provider',()=>rootCtx.inject(['remote','remote.pluginManager','sidebarRight'],ctx=>{
     let panel,revision=0;
     const bar=ctx.sidebarRight;
     const closeDesignTabs=()=>{
      for(const tab of bar.openTabs?.getSnapshot?.()??[])if(tab.kind==='omnisurge-omnidesign')bar.closeIn(tab.sessionId,tab.tabId);
     };
     // The Suite's browser Client is carried by its own always-on root row, so this code running already
     // proves the Client is loaded. The only provider the viewer yields to is the legacy independent plugin,
     // because two providers must never register the same pane. The management Host row and the OmniDesign
     // row are independent lifecycle switches and must not unmount the viewer.
     const mountViewer=()=>{panel??=ctx.inject(['slots','remote','sidebarRight','sidebarRightTabs'],inner=>{applyOmniDesign(inner);});};
     const unmountViewer=async()=>{const current=panel;panel=undefined;await current?.dispose();};
     // Close saved design tabs only when no provider remains. A transient Client reload (the official plugin
     // manager re-applies the whole bundle when any of its rows change) must not destroy the user's saved
     // layout, so the deferred read confirms the provider is genuinely gone before closing.
     const closeAllWhenGone=()=>{
      // A short delay lets the official row switch settle before the inventory is read: during the Client
      // teardown the carrier row may still read as enabled. The timer is a single bounded read with no listener.
      setTimeout(()=>{void(async()=>{
       // Keep the saved tabs only while a real viewer will exist: either the legacy standalone plugin, or the
       // Suite browser Client carrier (root row) together with the OmniDesign row. If the user switches the
       // carrier row itself off, the whole Suite browser UI is intentionally gone, so its tabs must be removed
       // instead of leaving the official sidebar with an orphan tab and the "Nothing here can view…" placeholder.
       let stillEnabled=true;
       try{
        const inventory=await ctx.remote.pluginManager.listPlugins();
        if(inventory.ok){
         const rows=inventory.value;
         const suiteClient=rows.some(row=>row.moduleName==='@omnisurge/dsh-suite'&&row.enabled);
         const omniRow=rows.some(row=>row.moduleName==='@omnisurge/dsh-suite/omnidesign'&&row.enabled);
         const legacy=rows.some(row=>row.moduleName==='@omnisurge/dsh-plugin-omnidesign'&&row.enabled);
         stillEnabled=legacy||(suiteClient&&omniRow);
        }
       }catch{stillEnabled=true;}
       if(!stillEnabled)closeDesignTabs();
      })();},400);
     };
     const refresh=async()=>{
      const request=++revision;
      try{
       const inventory=await ctx.remote.pluginManager.listPlugins();
       if(request!==revision||!inventory.ok)return;
       const rows=inventory.value;
       const legacy=rows.some(row=>row.moduleName==='@omnisurge/dsh-plugin-omnidesign'&&row.enabled);
       const omniRowEnabled=rows.some(row=>row.moduleName==='@omnisurge/dsh-suite/omnidesign'&&row.enabled);
       // Never hold two providers at once: yield to the legacy independent plugin without closing its tabs.
       if(legacy){await unmountViewer();return;}
       // Mount only while the OmniDesign row is enabled, so the adapter's remote namespace exists when it
       // attaches. Crucially this does not consult the management Host row or the Suite root row: those are
       // independent switches, and a transient Client reload must never leave the sidebar without a viewer.
       if(omniRowEnabled){mountViewer();return;}
       await unmountViewer();
       closeDesignTabs();
      }catch(error){
       if(request===revision)console.warn('[suite] design inventory unavailable',error);
      }
     };
     const changed=()=>{void refresh();};
     const off=ctx.remote.$on('plugin-manager/changed',changed);
     const reset=ctx.on('connection/reset',changed);
     const stop=bar.mounted?.subscribe?.(changed);
     changed();
     return ()=>{revision++;stop?.();off();reset();void unmountViewer();closeAllWhenGone();};
    }));
    // adds capability; gating this registration on it is what once made the developer switch disappear.
    guard('suite management contribution',()=>rootCtx.effect(()=>{
     const contribution=rootCtx.inject(['remote','slots','locale'],ctx=>{
      // `remote.omnisurgeSuiteDev` is a Cordis service, not a field: reading it from a context that does not
      // declare it in `inject` throws `cannot get property "remote.omnisurgeSuiteDev" without inject`. The
      // handle therefore lives in its own scoped inject, while the page itself stays registered whether or
      // not the Host side is reachable -- gating the whole surface on the namespace is what once removed
      // the developer switch, and reading it undeclared is what the page reported as a connection failure.
      const wire={namespace:null,multimodal:null,form:null,credentials:null};
      ctx.inject(NAMESPACE_INJECT,inner=>{
       wire.namespace=inner.remote.omnisurgeSuiteDev;
       return ()=>{wire.namespace=null;};
      });
      ctx.inject(['remote','remote.omnisurgeMultimodal'],inner=>{
       wire.multimodal=inner.remote.omnisurgeMultimodal??null;
       return ()=>{wire.multimodal=null;};
      });
      ctx.inject(['remote','remote.credentials'],inner=>{
       wire.credentials=inner.remote.credentials??null;
       return ()=>{wire.credentials=null;};
      });
      const {call,callRead,callWithRuntimeRead,callWithRuntimeCheck,upgradeOutcome,isStaleHost,markStaleHost}=createSuiteTransport({wire,remoteState,observedRuntime});
      // Ambient discovery: a new Suite version must not wait for the user to open this page. One
      // announcement per version per session -- the durable card above stays the record -- and nothing is
      // ever installed without an explicit confirmation, so this path can never mutate the profile by itself.
      const ambient=new UpgradeAnnouncer();
      const ambientLanguage=()=>{try{return String(ctx.locale?.getLocale?.().active??'en').toLowerCase().startsWith('zh')?'zh':'en';}catch{return 'en';}};
      const say=(key,values={})=>{
       const dict=ambientLanguage()==='zh'?zh:en;
       const text=typeof dict[key]==='string'?dict[key]:(typeof en[key]==='string'?en[key]:key);
       return fillTemplate(text,values);
      };
       // One snapshot per loaded Client contribution. A sidebar mount has no polling of its own; it
       // can surface an ambient result or a durable install verdict even before the settings page opens.
       const initialHandoff=readUpgradeHandoff();
       let update={upgrade:null,channel:initialHandoff?.channel||'public-stable',receipt:null,install:null,reconnecting:Boolean(initialHandoff),handoff:initialHandoff};
       const listeners=new Set();
       // A status RPC started before/during an install can finish after the receipt. It is not a
       // fresh disk observation and must not invalidate the newer receipt or re-offer the old target.
       let installEpoch=0;
       const subscribeUpdate=listener=>{listeners.add(listener);return()=>listeners.delete(listener);};
       const getUpdate=()=>update;
       const publishUpdate=patch=>{update={...update,...patch};for(const listener of listeners)listener();};
       const convergeReceipt=(receipt,status)=>{
        if(receipt?.code==='SUITE_UPGRADE_SUBMITTED'||receipt?.code==='SUITE_UPGRADE_UNCONFIRMED'){
         const onDisk=status.onDiskVersion;
         // A previously staged version can differ from the running one without superseding this attempt.
         if(onDisk!==receipt.target&&(!onDisk||onDisk===status.currentVersion||onDisk===receipt.diskBeforeInstall)&&convergeUpgradeReceipt(null,status)?.target!==receipt.target)return receipt;
        }
        return convergeUpgradeReceipt(receipt,status);
       };
       const acceptUpgradeStatus=(status,source,epoch,clearFailure=false)=>{
        if(epoch!==installEpoch||sourceChanged(source))return false;
        const channel=sourceSegmentOf(wire.form?.getSnapshot()?.value?.updateSource??PUBLIC_SOURCE);
        let handoff=update.handoff;
        if(handoff&&Date.now()-handoff.startedAt>=UPGRADE_HANDOFF_TTL_MS){clearUpgradeHandoff();handoff=null;}
        let seedReceipt=update.receipt;
        const canPromoteNeutral=Boolean(seedReceipt&&(receiptPhase(seedReceipt)==='submitted'||receiptPhase(seedReceipt)==='unknown')&&seedReceipt.target===handoff?.target);
        if(!update.install&&(!seedReceipt||canPromoteNeutral)&&handoff&&status?.currentVersion===handoff.target&&handoff.from!==handoff.target&&(status.onDiskVersion==null||status.onDiskVersion===handoff.target)){
         seedReceipt={code:'SUITE_UPGRADE_RESTART_REQUIRED',target:handoff.target,operations:seedReceipt?.operations??[],diagnostic:seedReceipt?.diagnostic??null,onDisk:status.onDiskVersion??handoff.target,activationUnconfirmed:false};
         handoff=writeUpgradeHandoff({...handoff,phase:'applied'});
        }
        const stillInstallingOnHost=Boolean(handoff&&status?.lastInstall?.phase==='installing'&&status?.lastInstall?.target===handoff.target);
        const receipt=update.install||(clearFailure&&receiptPhase(seedReceipt)==='failed')?null:convergeReceipt(seedReceipt,status);
        if(!update.install&&!stillInstallingOnHost&&handoff&&receipt===null){clearUpgradeHandoff();handoff=null;}
        if(!update.install)clearTimeout(reloadTimer);
        publishUpdate({upgrade:{...status,checkedSource:source},channel,receipt,handoff,reconnecting:update.install?update.reconnecting:stillInstallingOnHost});
        return true;
       };
      const liveSource=()=>{
       const snapshot=wire.form?.getSnapshot();if(snapshot?.status!=='ready')return null;
       const {updateSource:source=PUBLIC_SOURCE,releaseDirectory}=snapshot.value;
       return source.kind==='local'?JSON.stringify(['local',releaseDirectory]):JSON.stringify(['github',source.owner,source.repo,source.channel,source.credentialRef]);
      };
      const liveSourceKind=()=>{
       const snapshot=wire.form?.getSnapshot();
       if(snapshot?.status!=='ready')return null;
       return (snapshot.value?.updateSource??PUBLIC_SOURCE).kind==='local'?'local':'github';
      };
      const checkAgain=()=>showToast({text:say('upgradeInstallCheckAgain'),kind:'suite-source-action',tone:'warn',durationMs:5000,closeLabel:say('closeLabel')});
      const sourceChanged=captured=>{
       const live=liveSource();
       // A loading source form cannot bind an answer; no-form installations still work.
       return captured!==live||(wire.form!==null&&live===null);
      };
      // ADR-068: the settings form owns the selected source and its only write path.
      ctx.inject(['configForms'],inner=>{
       try{wire.form=inner.configForms.get(CONFIG_NS)??null;}catch{wire.form=null;}
       // ADR-140: the form stays `loading` until the shared settings mirror holds an answer, and nothing in
       // this contribution ever asked for one — so ambient discovery stayed refused and the sidebar card and
       // the one-time announcement only appeared after the user opened Suite Settings themselves.
       try{const mirror=typeof inner.configForms.describe==='function'?inner.configForms.describe():null;void mirror?.ensure?.();}catch{/* an older settings provider without the cross-namespace face: the form subscription still binds it when the page loads */}
       const unsubscribe=wire.form?.subscribe?.(()=>publishUpdate({}));
       publishUpdate({});
       return ()=>{unsubscribe?.();wire.form=null;publishUpdate({});};
      });
       let ambientNotice=null,upgradeDialog=null,progressToast=null,reloadTimer=initialHandoff?setTimeout(()=>publishUpdate({reconnecting:false}),RELOAD_GRACE_MS):null,disposed=false;
       const closeUpgradeDialog=()=>{upgradeDialog?.close();upgradeDialog=null;};
       const runUpgrade=async(candidate,source,announce)=>{
        if(update.install||disposed)return;
        if(sourceChanged(source)){checkAgain();return;}
        const {version,staged}=candidate;
         const diskBeforeInstall=update.upgrade?.onDiskVersion;
        const fromVersion=update.upgrade?.currentVersion??'';
        const handoff=writeUpgradeHandoff({from:fromVersion,target:version,channel:update.channel,staged:staged!==false,phase:'installing',startedAt:Date.now()});
        ambientNotice?.close();
        clearTimeout(reloadTimer);
        installEpoch+=1;
         publishUpdate({install:candidate,receipt:null,reconnecting:false,handoff});
        if(announce)progressToast=showToast({text:say(staged===false?'upgradeDownloading':'upgradeInstalling',{version}),kind:'suite-upgrade-progress',tone:'loading',durationMs:null,closeLabel:say('closeLabel')});
        const outcome=await upgradeOutcome(version);
        if(disposed)return;
        progressToast?.close();progressToast=null;
        const receipt={code:outcome.code,target:outcome.target,operations:outcome.operations,diagnostic:outcome.diagnostic,readback:outcome.readback,onDisk:outcome.onDisk,diskBeforeInstall,activationUnconfirmed:outcome.activationUnconfirmed};
        const reconnecting=outcome.state!=='failed';
        const nextHandoff=outcome.state==='failed'?(clearUpgradeHandoff(),null):writeUpgradeHandoff({...handoff,target:outcome.target??version,phase:outcome.state});
        installEpoch+=1;
        publishUpdate({install:null,receipt,reconnecting,handoff:nextHandoff});
        if(reconnecting)reloadTimer=setTimeout(()=>publishUpdate({reconnecting:false}),RELOAD_GRACE_MS);
        if(!announce)return;
        const word=outcome.state==='restart'?'upgradeInstalledRestart':outcome.state==='submitted'?'upgradeInstallSubmitted':outcome.state==='unknown'?'upgradeInstallUnconfirmed':outcome.code==='UPGRADE_PROFILE_STORE_MISMATCH'?'upgradeDetailStoreMismatch':'upgradeInstallFailed';
        showToast({text:say(word,{version}),kind:'suite-upgrade-progress',tone:outcome.state==='restart'?'ok':outcome.state==='failed'?'danger':'neutral',durationMs:outcome.state==='restart'?20000:30000,closeLabel:say('closeLabel')});
       };
       const confirmUpgrade=(candidate,current,channel,source,{returnFocusTo,announce=false,translate=say}={})=>{
        if(!candidate?.version||update.install)return;
        if(sourceChanged(source)){checkAgain();return;}
        const {version,staged}=candidate;
        closeUpgradeDialog();
        upgradeDialog=showConfirm({title:fillTemplate(translate('upgradeConfirmTitle'),{version}),text:fillTemplate(translate(staged===false?'upgradeConfirmBodyRemote':'upgradeConfirmBody'),{version,current,channel:translate(CHANNEL_BADGES[channel])}),cancelLabel:translate('upgradeCancel'),confirmLabel:translate('upgradeConfirmRun'),tone:'danger',returnFocusTo,
         onCancel:()=>{upgradeDialog=null;},
         onConfirm:()=>{upgradeDialog=null;void runUpgrade(candidate,source,announce);}});
        return upgradeDialog;
       };
      // Returns whether the Host answered at all; silence about a candidate is still a reached Host.
      // ADR-068 D5: a background check is still a check, so it asks the one Remote that is allowed to touch the
      // network. `upgradeStatus` only reads the directories that are already on disk -- asking it here would
      // mean the Suite never looks for a new release at all, which is a missing feature, not a cheap one.
      const isReconcilingHandoff=()=>{
       const {handoff,install,receipt,upgrade}=update;
       return Boolean(handoff&&!install&&!receiptPhase(receipt)&&(Date.now()-handoff.startedAt<UPGRADE_HANDOFF_TTL_MS)&&(!upgrade||(upgrade.lastInstall?.phase==='installing'&&upgrade.lastInstall?.target===handoff.target)));
      };
      const checkAmbient=async(reconcileOnly=false)=>{
       try{
        const source=liveSource(),epoch=installEpoch;
         const candidate=reconcileOnly?await callWithRuntimeRead('upgradeStatus'):await callWithRuntimeCheck('checkRelease');
         if(disposed||epoch!==installEpoch)return true;
         // A late-bound source invalidates this answer, not the existing bounded boot retry.
         if(!acceptUpgradeStatus(candidate,source,epoch))return false;
         if(!reconcileOnly){
          const {channel,receipt,install}=update;
          const latest=candidate.latest;
          // A toast lives twenty seconds and nobody reads a hidden window: announcing there would spend the
          // once-per-version budget on a sentence the user can never see. Wait for a visible tick instead.
          const visible=typeof document==='undefined'||document.visibilityState!=='hidden';
          const version=install||receipt?.code==='SUITE_UPGRADE_RESTART_REQUIRED'||!visible?null:ambient.decide(latest);
          if(version!==null)ambientNotice=showToast({text:say('upgradeAmbient',{version,current:String(candidate.currentVersion??'')}),kind:'suite-upgrade-available',tone:'warn',durationMs:20000,closeLabel:say('closeLabel'),
           action:{label:say('upgradeAmbientAction'),run:()=>confirmUpgrade(latest,candidate.currentVersion,channel,source,{announce:true})}});
         }
        return true;
       }catch{
        // Reachability and refusals are the page own topic; ambient discovery stays silent instead of
        // inventing a second, contradictory connection notice.
        return false;
       }
      };
      ctx.effect(()=>{
       let stopped=false,timer=null,attempts=0,reconcilePolls=0,inFlight=false;
       const tick=async(reconcileOnly=false)=>{
        if(stopped||inFlight)return;
        inFlight=true;
        let reached=false;
        try{reached=await checkAmbient(reconcileOnly);}finally{inFlight=false;}
        if(stopped)return;
        if(isReconcilingHandoff()&&reconcilePolls<RECONCILE_MAX_POLLS){
         reconcilePolls+=1;
         timer=setTimeout(()=>void tick(true),RECONCILE_POLL_MS);
         return;
        }
        reconcilePolls=0;
        // A boot-time miss retries on a fixed budget (the Remote mounts after apply); afterwards the
        // cadence is the long one, so an unreachable Host cannot turn this into a retry loop.
        if(!reached&&attempts<AMBIENT_FIRST_ATTEMPTS)attempts+=1;else attempts=0;
        const delay=reached===false&&attempts>0?AMBIENT_FIRST_DELAY_MS:(liveSourceKind()==='local'?AMBIENT_LOCAL_INTERVAL_MS:AMBIENT_INTERVAL_MS);
        timer=setTimeout(()=>void tick(false),delay);
       };
       const onReturn=()=>{if(document.visibilityState==='hidden')return;attempts=0;reconcilePolls=0;if(timer!==null)clearTimeout(timer);void tick(false);};
       document.addEventListener('visibilitychange',onReturn);
       window.addEventListener('focus',onReturn);
       void tick();
        return ()=>{stopped=true;disposed=true;ambientNotice?.close();closeUpgradeDialog();progressToast?.close();clearTimeout(reloadTimer);if(timer!==null)clearTimeout(timer);document.removeEventListener('visibilitychange',onReturn);window.removeEventListener('focus',onReturn);};
      },'suite ambient upgrade discovery');
      ctx.effect(()=>ctx.locale.register(NS,{en,zh}),'suite manager: locale');
      function Manager({t:translate}){
        const {upgrade:sharedUpgrade,receipt:upgradeReceipt,install,reconnecting,handoff}=React.useSyncExternalStore(subscribeUpdate,getUpdate,getUpdate);
        const upgradeBusy=install!==null;
        const [state,setState]=React.useState(null),[components,setComponents]=React.useState(null),[multimodal,setMultimodal]=React.useState(null),[readIssue,setReadIssue]=React.useState(null),[confirmed,setConfirmed]=React.useState(false);
        const reloadRead=Boolean(readIssue?.temporary&&(upgradeBusy||reconnecting));
        const error=reloadRead?null:readIssue?.text??null;
        // An ambient candidate does not complete this page's initial status read. Only ongoing,
        // completed, or HMR-handed-off install feedback can appear before the first full snapshot.
        const upgrade=state!==null||upgradeBusy||upgradeReceipt?sharedUpgrade:null;
        const upgradeCardActive=Boolean(upgrade||upgradeBusy||upgradeReceipt||handoff);
       // ADR-068 (2026-10-29 修订): 勾选框与人话确认一起删除——确认就是那次绑定版本的主按钮点击。卡片只保留
       // “你会付出什么”的告知（当前版本 · 装完退出并重开），不再要第二次点击。
       // 检查回执与安装回执是两条事实：检查回答里带着抓取器的码（FETCH_*），而之后的读盘回答没有它，所以它必须
       // 自己活下来，直到下一次检查覆盖它；这也是“用户点过检查”的唯一可见回执（AGENTS 5.9）。
       const [checkReceipt,setCheckReceipt]=React.useState(null),[checkFailure,setCheckFailure]=React.useState(null);
       // 更新来源是这一行自己的配置（Config.updateSource 已 volatile），页面只做草稿 + 官方设置表单写入。
       const [sourceDraft,setSourceDraft]=React.useState(null),[sourceNotice,setSourceNotice]=React.useState(null),[sourceError,setSourceError]=React.useState(null),[sourceBusy,setSourceBusy]=React.useState(false),[configTick,setConfigTick]=React.useState(0),[credentialState,setCredentialState]=React.useState(null);
       const [pat,setPat]=React.useState(''),[patBusy,setPatBusy]=React.useState(false);
        const sourceFormRef=React.useRef(null),sourceBaseRevRef=React.useRef(null),sourceDraftRef=React.useRef(null),sourceNoticeRef=React.useRef(null),sourceBusyRef=React.useRef(false);
       sourceDraftRef.current=sourceDraft;sourceNoticeRef.current=sourceNotice;sourceBusyRef.current=sourceBusy;
        const [checkBusy,setCheckBusy]=React.useState(false),[checkedAt,setCheckedAt]=React.useState(null),[retryBusy,setRetryBusy]=React.useState(false);
        const [checkMotion,setCheckMotion]=React.useState(null);
         const managerOwner=React.useRef(null);
         React.useEffect(()=>{
          const owner={finishCheckDelay:null,copySeq:0,copyToast:null};
          managerOwner.current=owner;
          return ()=>{managerOwner.current=null;owner.finishCheckDelay?.();owner.copyToast?.close();};
         },[]);
       const [healBusy,setHealBusy]=React.useState(null);
       const [op,setOp]=React.useState(null);
       // A release install is the normal case and is already stated once, in the developer panel; the other
       // three notices are developer facts. The Host sends codes; the wording above is this page's own.
       const noticeText=(()=>{const code=state?.notice?.code;
        if(code==='HMR_ENABLED')return translate('noticeHmrEnabled');
        if(code==='HMR_UNCONFIRMED')return translate('noticeHmrUnconfirmed');
        if(code==='HOST_PROTOCOL_OLD')return translate('noticeHostProtocolOld');
        return null;})();
       const [developer,setDeveloper]=React.useState(()=>{try{return window.localStorage.getItem('omnisurge.suite.developer')==='1';}catch{return false;}});
       const toggleDeveloper=value=>{setDeveloper(value);try{window.localStorage.setItem('omnisurge.suite.developer',value?'1':'0');}catch{}};
       const [devModeLocal,setDevModeLocal]=React.useState(()=>{try{return window.localStorage.getItem(STORAGE_DEV_MODE)==='1';}catch{return false;}});
        const taps=React.useRef([]);
        const toast=(text,tone='ok')=>showToast({text,kind:'suite-source-action',tone,durationMs:4000,closeLabel:translate('closeLabel')});
        const unlockDeveloper=()=>{
         if(devModeVisible){toggleDeveloper(true);return;}
         const now=Date.now();taps.current=taps.current.filter(time=>now-time<=1500);taps.current.push(now);
         if(taps.current.length===5){
          taps.current=[];try{window.localStorage.setItem(STORAGE_DEV_MODE,'1');}catch{/* Storage may be unavailable. */}
          setDevModeLocal(true);toggleDeveloper(true);toast(translate('devUnlockToast'));
         }else if(taps.current.length>=3)toast(fillTemplate(translate('devUnlockHintToast'),{count:5-taps.current.length}));
        };
        const setError=issue=>setReadIssue(issue===null?null:{text:String(issue?.message??issue),temporary:isSuiteReloadDisconnect(issue)});
       const readInFlightRef=React.useRef(null);
        const runReadOnce=async announce=>{
         const owner=managerOwner.current;
         if(!owner)return;
         if(announce)setCheckBusy(true);
         try{
          const next=await callRead('status'),set=await callRead('componentsStatus'),source=liveSource(),epoch=installEpoch,candidates=await callWithRuntimeRead('upgradeStatus');
          if(managerOwner.current!==owner)return;
          setState(next);setComponents(set);acceptUpgradeStatus(candidates,source,epoch);setError(null);
          if(announce)setCheckedAt(new Date().toLocaleTimeString());
         }catch(issue){if(managerOwner.current===owner)setError(issue);}
         finally{if(announce&&managerOwner.current===owner)setCheckBusy(false);}
        };
       // GAP-API-C-02: coalesce overlapping passive polls so 750ms ticks never fight manual retry or stack requests.
       const read=async(announce=false,{force=false}={})=>{
        if(readInFlightRef.current){
         if(!force)return readInFlightRef.current;
         await readInFlightRef.current;
        }
        const pending=runReadOnce(announce).finally(()=>{if(readInFlightRef.current===pending)readInFlightRef.current=null;});
        readInFlightRef.current=pending;
        return pending;
       };
       const retryRead=async()=>{
        if(retryBusy)return;
        setRetryBusy(true);
        try{await read(true,{force:true});}
        finally{setRetryBusy(false);}
       };
       const [copiedEntry,setCopiedEntry]=React.useState(null);
       const copyText=async(text,okText,entryId)=>{
        const owner=managerOwner.current;
        if(!owner)return;
        const seq=++owner.copySeq;
        const current=()=>managerOwner.current===owner&&seq===owner.copySeq;
        setCopiedEntry(null);
        try{
         if(!globalThis.navigator?.clipboard?.writeText)throw new Error('clipboard unavailable');
         await globalThis.navigator.clipboard.writeText(String(text??''));
        }catch{
         if(current())owner.copyToast=showToast({text:translate('copyFailed'),kind:'suite-copy',tone:'danger',durationMs:5000,closeLabel:translate('closeLabel')});
         return;
        }
        if(!current())return;
        if(entryId)setCopiedEntry({id:entryId,text});
        owner.copyToast=showToast({text:okText,kind:'suite-copy',tone:'ok',durationMs:3000,closeLabel:translate('closeLabel'),
         onClose:()=>{if(current())setCopiedEntry(null);}
        });
       };
       // ADR-068 D5: “检查更新” is the one user action that may touch the network, so it asks the one Remote that
       // is allowed to: checkRelease(). upgradeStatus reads the disk only, so using it here would mean the button
       // never checks anything. The disk read afterwards is what fills the identity/component/heal facts.
         const runCheck=async()=>{
          const owner=managerOwner.current;
          if(!owner||checkBusy)return;
          setCheckBusy(true);setCheckFailure(null);setCheckMotion('checking');
          const source=liveSource(),epoch=installEpoch;
          const minVisible=sourceSegmentOf(wire.form?.getSnapshot()?.value?.updateSource??PUBLIC_SOURCE)==='local'
           ?new Promise(resolve=>{
            const finish=()=>{clearTimeout(timer);owner.finishCheckDelay=null;resolve();};
            const timer=setTimeout(finish,MANUAL_LOCAL_CHECK_MS);
            owner.finishCheckDelay=finish;
           }):null;
          let answered=false;
          try{
           const answer=await callWithRuntimeCheck('checkRelease');
            if(managerOwner.current!==owner)return;
            const refusals=Array.isArray(answer?.refusals)?answer.refusals:[];
            const fetch=refusals.find(item=>isFetchCode(item?.code))??null;
            if(!acceptUpgradeStatus(answer,source,epoch,fetch===null))return;
            answered=true;setError(null);
           // The code is kept for the technical disclosure only; the row renders this page's own sentence.
           setCheckReceipt(fetch===null?null:{code:String(fetch.code),directory:typeof fetch.directory==='string'?fetch.directory:null,
            reasonKey:FETCH_KEYS[String(fetch.code)]});
          }catch(issue){
           if(managerOwner.current===owner){
            const raw=String(issue?.message??issue);
            // Older installations may not offer this action until restart; still preserve other read errors.
            if(/^SUITE_NAMESPACE_MISSING checkRelease/.test(raw)&&wire.namespace){markStaleHost();}
            else setCheckFailure({code:typeof issue?.code==='string'&&issue.code.length>0?issue.code:raw,at:new Date().toLocaleTimeString()});
           }
          }finally{
           if(managerOwner.current===owner)await read(false,{force:true});
           if(minVisible)await minVisible;
           if(managerOwner.current===owner){
            const settled=answered&&epoch===installEpoch&&!sourceChanged(source);
            if(settled)setCheckedAt(new Date().toLocaleTimeString());
            setCheckMotion(settled?'settled':null);
            setCheckBusy(false);
           }
          }
         };
       const dismissHeal=async entryId=>{
        setHealBusy(entryId);
        try{
         await call('healAcknowledge',entryId);
         await read(true,{force:true});
         showToast({text:translate('healDismissedToast'),kind:'suite-heal-action',tone:'ok',durationMs:4000,closeLabel:translate('closeLabel')});
         }catch(issue){setError(issue);}
        finally{setHealBusy(null);}
       };
       const rescanHeal=async()=>{
        setCheckBusy(true);
        try{
         await call('healScan');
         await read(true,{force:true});
         showToast({text:translate('healRescanDoneToast'),kind:'suite-heal-action',tone:'ok',durationMs:4000,closeLabel:translate('closeLabel')});
        }catch{
         showToast({text:translate('healScanFailed'),kind:'suite-heal-action',tone:'danger',durationMs:6000,closeLabel:translate('closeLabel')});
        }finally{setCheckBusy(false);}
       };
       React.useEffect(()=>{void read();const timer=setInterval(()=>{void read();},750);return ()=>clearInterval(timer);},[]);
       // Optional capability reads may time out independently of the Suite state and user actions.
       React.useEffect(()=>{
        let stopped=false,inFlight=false;
        const readOptional=async method=>{
         const ns=wire.multimodal;
         if(!ns||typeof ns[method]!=='function')return null;
         try{return unwrapRemoteResult(await withTimeout(()=>ns[method](),CLIENT_READ_TIMEOUT_MS,{code:'SUITE_REMOTE_TIMEOUT',message:'SUITE_REMOTE_TIMEOUT '+method}));}
         catch{return null;}
        };
        const readMultimodal=async()=>{
         if(stopped||inFlight)return;
         inFlight=true;
         try{
          const [ocr,docParse]=await Promise.all([readOptional('ocrCapabilities'),readOptional('documentParseCapabilities')]);
          if(!stopped)setMultimodal({ocr,docParse});
         }finally{inFlight=false;}
        };
        void readMultimodal();
        const timer=setInterval(()=>void readMultimodal(),MULTIMODAL_POLL_INTERVAL_MS);
        return ()=>{stopped=true;clearInterval(timer);};
       },[]);
       // One toast per new containment, once per page session: the durable line below is the record, the
       // toast is the interruption. A dismissed notice never interrupts again.
       const toasted=React.useRef(new Set());
       React.useEffect(()=>{
        for(const record of components?.heal??[]){
         if(record.acknowledged===true||toasted.current.has(record.entryId))continue;
         toasted.current.add(record.entryId);
         if(record.outcome==='disabled')showToast({text:translate('healToast').replace('{module}',String(record.moduleName??'')),kind:'suite-heal',tone:'warn',durationMs:12000,closeLabel:translate('closeLabel')});
        }
       },[components]);
       const busy=op?.phase==='building';
       const operationText=(()=>{const phase=op?.phase;
        if(phase==='building')return translate('buildingDetail');
        if(phase==='failed')return translate('failed');
        if(phase==='published')return translate(state?.hostHmr?'applied':'restart');
        return null;})();
       const build=async()=>{
        if(!state)return;
        setOp({phase:'building',error:null});
        try{
         const next=await call('build',state.operation.epoch);
         setState(next);
         const phase=next?.operation?.phase??'idle';
         setOp({phase,error:next?.operation?.error??null});
         if(phase==='published')showToast({text:translate(next?.hostHmr?'buildAppliedToast':'buildDoneToast'),kind:'suite-dev-build',tone:'ok',durationMs:5000,closeLabel:translate('closeLabel')});
        }catch(issue){setOp({phase:'failed',error:String((issue&&issue.message)||issue)});}
       };
        const cardDialog=React.useRef(null);
        React.useEffect(()=>()=>{if(cardDialog.current===upgradeDialog)closeUpgradeDialog();},[]);
        const confirmFromCard=event=>{
         cardDialog.current=confirmUpgrade(upgrade?.latest,upgrade?.currentVersion,activeSegment,upgrade?.checkedSource,{returnFocusTo:event.currentTarget,translate});
        };
       // Readiness is the loaded generation's own proof: stamped and remote dispatch at the protocol this
       // manager speaks. Anything else is a stale builder and is reported instead of assumed ready.
       const readiness=state?{ready:Boolean(state.hostCapabilities&&state.hostCapabilities.hostStamped&&state.hostCapabilities.hostRemote&&state.hostProtocol===state.managerProtocol)}:null;
       // The collapsed badge and notice share the same capability projection as the expanded list.
       React.useSyncExternalStore(capabilityRegistry.subscribe,capabilityRegistry.getRevision,capabilityRegistry.getRevision);
       const list=components?.components??[];
       const capabilityRows=buildCapabilityOverview(list,translate,multimodal,hasCapabilityProvider?capabilityRegistry.list():null);
       const attentionRows=capabilityRows.filter(row=>row.needsAction);
       const attention=attentionRows.length;
       const effectWords={covered:['stateCovered','effectCovered','ok'],waiting:['stateWaiting','effectWaiting','muted'],partial:['statePartial','effectPartial','warn'],rejected:['stateRejected','effectRejected','warn'],unconfirmed:['stateEffectUnknown','effectUnconfirmed','warn'],'policy-disabled':['statePolicyDisabled','effectPolicyDisabled','muted'],retired:['stateRetired','effectRetired','muted']};
       const effectWordsFor=component=>component.effect?effectWords[component.state]:undefined;
       const nextStepFor=component=>effectWordsFor(component)?.[1]??nextStepKey(component.nextAction);
       const recovery=components?.recovery;
       const nextStepKey=action=>action==='restart'?'next_restart':action==='enable-row'?'next_enable-row':action==='check-runtime'?'next_check-runtime':action==='check-owner'?'next_check-owner':'next_none';
       const stateBadge=component=>{
        const effect=effectWordsFor(component);
        if(effect)return {tone:effect[2],text:translate(effect[0])};
        return component.state==='ready'?{tone:'ok',text:translate('stateReady')}:component.state==='disabled'?{tone:'muted',text:translate('rowDisabledLabel')}:component.state==='config-only'?{tone:'muted',text:translate('stateConfigOnly')}:component.state==='retired'?{tone:'muted',text:translate('stateRetired')}:component.state==='restart-required'?{tone:'warn',text:translate('stateRestart')}:{tone:'warn',text:translate('stateUnconfirmed')};
       };
       // The developer view keeps the per-component carried/loaded pair inside a collapsed disclosure:
       // it is where a developer reads the one fact that explains a restart-required row without
       // crowding the run-information card. The daily collapsed view never renders it.
       const identity=list.length===0?null:h(Disclosure,{'data-testid':'suite-identity-disclosure',title:translate('devComponentDetails').replace('{count}',String(list.length))},
        h('ul',{'data-testid':'suite-identity','className':'omni-ui-list omni-ui-list--flush'},list.map(component=>h(ListRow,{key:component.id,'data-testid':'suite-identity-'+component.id,
         title:component.id,badge:h(Badge,{tone:stateBadge(component).tone},stateBadge(component).text),
         description:h('span',null,
          h('span',{'data-testid':'suite-component-version-'+component.id},translate('componentCarried')+' '+String(component.carriedVersion)),
          ' \u00b7 ',h('span',{'data-testid':'suite-component-loaded-'+component.id},translate('componentLoaded')+' '+(component.loadedVersion===null?translate('loadedUnknown'):String(component.loadedVersion))),
          ' \u00b7 ',h('span',{'data-testid':'suite-component-row-'+component.id},translate(component.rowEnabled?'rowEnabled':'rowDisabledLabel')+(effectWordsFor(component)?' \u00b7 '+translate(nextStepFor(component)):'')))}))));
       // The update card answers three different questions and used to answer all three with the same
       // string: what is installed, what is running, and what can be installed. Only a *differing* running
       // version earns a row -- it is the one fact that explains a restart.
       const modeWord=mode=>mode==='release'?translate('modeRelease'):mode==='source'?translate('modeSource'):null;
       const runningVersions=[...new Set(list.map(component=>component.loadedVersion).filter(version=>version!==null))];
       const runningDiffers=Boolean(upgrade)&&runningVersions.length>0&&runningVersions.some(version=>version!==upgrade.currentVersion);
       const upgradeDetails=upgrade?[
        {label:translate('upgradeDirectory'),value:upgrade.releaseDirectory??null,mono:true,copy:upgrade.releaseDirectory??undefined,copyLabel:translate('copyValue'),copiedLabel:translate('copiedValue'),'data-value-testid':'suite-upgrade-directory'},
        {label:translate('upgradeModeLabel'),value:modeWord(upgrade.mode),'data-value-testid':'suite-upgrade-mode'},
        {label:translate('upgradeInstalledLabel'),value:upgrade.currentVersion??null,'data-value-testid':'suite-upgrade-installed'},
        runningDiffers?{label:translate('upgradeRunning'),value:runningVersions.join(' / '),hint:translate('upgradeRunningHint'),'data-value-testid':'suite-upgrade-running'}:null,
        upgrade.latest?{label:translate('upgradeLatest'),value:String(upgrade.latest.version),hint:translate('upgradeComponents')+'\u00b7'+upgrade.latest.components.map(component=>component.module).join('\u3001'),'data-value-testid':'suite-upgrade-latest'}:null
       ].filter(Boolean):[];
       // ── 更新来源（ADR-068 / BLOCK-01 / GAP-API-C-01）─────────────────────────────────────────────
       const activeForm=wire.form;
       if(sourceFormRef.current!==activeForm){sourceFormRef.current=activeForm;sourceBaseRevRef.current=null;}
       const sourceSnapshot=(()=>{try{return activeForm?activeForm.getSnapshot():null;}catch{return null;}})();
       if(sourceBaseRevRef.current===null&&sourceSnapshot&&sourceSnapshot.status==='ready'&&typeof sourceSnapshot.revision==='number'){
        sourceBaseRevRef.current=sourceSnapshot.revision;
       }
       React.useEffect(()=>{
        if(!activeForm||typeof activeForm.subscribe!=='function')return undefined;
        return activeForm.subscribe(()=>{
         let nextSnap=null;
         try{nextSnap=activeForm.getSnapshot();}catch{nextSnap=null;}
         const clean=sourceDraftRef.current===null&&sourceNoticeRef.current!=='stale'&&!sourceBusyRef.current;
         if(clean){
          if(nextSnap&&nextSnap.status==='ready'&&typeof nextSnap.revision==='number')sourceBaseRevRef.current=nextSnap.revision;
          setConfigTick(tick=>tick+1);
         }else if(!nextSnap||nextSnap.status!=='ready'||nextSnap.writable!==true){
          setConfigTick(tick=>tick+1);
         }
        });
       },[activeForm]);
        const sourceStored=sourceSnapshot?.value?.updateSource??PUBLIC_SOURCE;
        const activeSegment=sourceSegmentOf(sourceStored),channelLabel=translate(CHANNEL_BADGES[activeSegment]);
        const internal=activeSegment==='private-repo'||activeSegment==='local';
        const forcedDeveloper=upgrade?.devUpdateUnlocked===true||state?.linked===true||upgrade?.mode==='source';
        const devModeVisible=devModeLocal||forcedDeveloper||internal;
        const closeDeveloper=()=>{
         if(internal){toast(translate('devCloseModeBlockedToast'),'warn');return;}
         try{window.localStorage.removeItem(STORAGE_DEV_MODE);}catch{/* Storage may be unavailable. */}
         setDevModeLocal(false);toggleDeveloper(false);
        };
        const sourceReady=sourceSnapshot?.status==='ready'&&sourceSnapshot.writable===true;
        const sourceDisabled=!sourceReady||sourceBusy||patBusy||checkBusy||upgradeBusy||sourceNotice==='stale';
        const sourceStoredText=[sourceStored.owner,sourceStored.repo].filter(Boolean).join('/');
        const sourceEdit=sourceDraft??{repo:sourceStoredText,channel:sourceStored.channel,directory:sourceSnapshot?.value?.releaseDirectory??upgrade?.releaseDirectory??''};
        React.useEffect(()=>{setCheckReceipt(null);setCheckFailure(null);setCheckedAt(null);setCheckMotion(null);},[activeSegment,sourceStoredText,sourceStored.channel,sourceStored.credentialRef,sourceSnapshot?.value?.releaseDirectory]);
        const sourceRef=sourceStored.credentialRef;
        React.useEffect(()=>{setPat('');},[activeSegment,sourceRef,developer]);
        React.useEffect(()=>{
         setCredentialState(null);
         if(activeSegment!=='private-repo'||!sourceRef)return;
         let active=true;
         boundedRemoteCall(wire.credentials,'describe',[[sourceRef]]).then(answer=>{
          const row=unwrapRemoteResult(answer)?.[sourceRef];
          if(active)setCredentialState(row??null);
         }).catch(()=>{if(active)setCredentialState(null);});
         return ()=>{active=false;};
        },[activeSegment,sourceRef,configTick,wire.credentials]);
       const sourceRepoParts=()=>{const raw=String(sourceEdit.repo??'').trim(),cut=raw.indexOf('/');
        return cut<0?{owner:raw,repo:''}:{owner:raw.slice(0,cut).trim(),repo:raw.slice(cut+1).trim()};};
        const writeSource=async(op)=>{
        if(sourceNoticeRef.current==='stale'||sourceBusyRef.current)return false;
        const form=wire.form;
        if(!form){sourceNoticeRef.current='unavailable';setSourceNotice('unavailable');setSourceError(null);return false;}
        let snapshot=null;
        try{snapshot=form.getSnapshot();}catch{snapshot=null;}
        if(!snapshot||snapshot.status!=='ready'||snapshot.writable!==true){sourceNoticeRef.current='unavailable';setSourceNotice('unavailable');setSourceError(null);return false;}
        const expectedRev=sourceBaseRevRef.current;
        if(typeof expectedRev!=='number'||snapshot.revision!==expectedRev){
         sourceNoticeRef.current='stale';
         setSourceNotice('stale');
         setSourceError('expectedRevision='+String(expectedRev)+', currentRevision='+String(snapshot.revision));
         setConfigTick(tick=>tick+1);
         return false;
        }

        sourceBusyRef.current=true;setSourceBusy(true);
        let accepted=false,writeError=null;
         try{accepted=await form.mutate([op],expectedRev);}
        catch(issue){accepted=false;writeError=String((issue&&issue.message)||issue);}
        finally{sourceBusyRef.current=false;setSourceBusy(false);}
        let latestSnapshot=null;
        try{latestSnapshot=form.getSnapshot();}catch{latestSnapshot=null;}
        if(accepted){
         if(latestSnapshot&&latestSnapshot.status==='ready'&&typeof latestSnapshot.revision==='number'){
          sourceBaseRevRef.current=latestSnapshot.revision;
         }
          sourceDraftRef.current=null;setSourceDraft(null);
         sourceNoticeRef.current='saved';setSourceNotice('saved');setSourceError(null);
           closeUpgradeDialog();ambientNotice?.close();
           toast(translate(op.path[0]==='releaseDirectory'?'devLocalDirSaved':'updateSourceSaved'));
           clearUpgradeHandoff();
           publishUpdate({
             upgrade:update.upgrade&&{...update.upgrade,latest:null,upToDate:false,refusals:[]},
             receipt:receiptPhase(update.receipt)==='failed'?null:update.receipt,
             handoff:null,
            });
           await read(false,{force:true});
        }else{
         const isStale=Boolean(latestSnapshot&&latestSnapshot.revision!==expectedRev);
         const nextNotice=isStale?'stale':'refused';
         sourceNoticeRef.current=nextNotice;
         setSourceNotice(nextNotice);
         setSourceError(writeError||(isStale?'expectedRevision='+String(expectedRev)+', currentRevision='+String(latestSnapshot.revision):null));
        }
        setConfigTick(tick=>tick+1);
        return accepted;
       };
        const chooseSource=segment=>{
         if(segment===activeSegment||sourceDisabled)return;
         const github={...sourceStored,kind:'github'};
         const next=segment==='local'?{...sourceStored,kind:'local'}:
          segment==='private-repo'?(github.owner&&github.repo&&sourceSegmentOf(github)==='private-repo'?github:PRIVATE_SOURCE):
          {...PUBLIC_SOURCE,channel:segment==='public-beta'?'prerelease':'stable'};
         void writeSource({op:'set',path:['updateSource'],value:next});
        };
        const saveSource=()=>{
         const {owner,repo}=sourceRepoParts();
         void writeSource({op:'set',path:['updateSource'],value:{kind:'github',owner,repo,channel:sourceEdit.channel,credentialRef:SUITE_UPDATE_TOKEN_REF}});
        };
        const writePat=async clear=>{
         setPatBusy(true);
         try{
          unwrapRemoteResult(await boundedRemoteCall(wire.credentials,clear?'unset':'set',clear?[SUITE_UPDATE_TOKEN_REF]:[SUITE_UPDATE_TOKEN_REF,pat]));
          toast(translate(clear?'devPatCleared':'devPatSaved'));
         }catch{toast(translate('devPatFailed'),'danger');}
         finally{setPat('');setPatBusy(false);setConfigTick(tick=>tick+1);}
        };
       const resetSourceDraft=reload=>{
        if(sourceBusyRef.current||(!reload&&sourceNoticeRef.current==='stale'))return;
        sourceBaseRevRef.current=wire.form?.getSnapshot()?.revision??null;
        sourceDraftRef.current=null;sourceNoticeRef.current=null;
        setSourceDraft(null);setSourceNotice(null);setSourceError(null);setConfigTick(tick=>tick+1);
        if(reload)toast(translate('updateSourceReloadedToast'));
       };
       const {owner:editOwner,repo:editRepo}=sourceRepoParts();
       const sourceRepoValid=editOwner!==''&&editRepo!=='';
        const sourceDirty=sourceEdit.repo!==sourceStoredText||sourceEdit.channel!==sourceStored.channel||sourceRef!==SUITE_UPDATE_TOKEN_REF;
        const sourceCanSave=!sourceDisabled&&sourceDirty&&sourceRepoValid;
        const patWritable=!sourceDisabled&&sourceRef===SUITE_UPDATE_TOKEN_REF&&credentialState?.writable===true;
        const directory=String(sourceEdit.directory??'').trim();
        const absoluteDirectory=directory.startsWith('/')||/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(directory);
       // ── Refusals, Runtime Guard, Notices (CARD-EMB-05) ─────────────────────────────────────────────
       const refusals=upgrade?.refusals??[];
       const modeMismatchVisible=Boolean(state&&!state.linked&&upgrade&&upgrade.mode!=='release');
       const channelReason=!upgrade||upgrade.latest?null:refusals.some(item=>item.code==='UPGRADE_DIRECTORY_INVALID')?translate('upgradeDisabled'):refusals.some(item=>item.code==='UPGRADE_DIRECTORY_UNREADABLE')?translate('channelUnreadable'):state?.linked!==true&&upgrade.mode!=='release'?translate('upgradeSourceMode'):null;
       const runtime=runtimeVerdict(bootReleaseVersion(globalThis.__DSH_BOOT__),VERIFIED_RUNTIMES);
       const runtimeKey=runtimeNoticeKey(runtime.state);
       const refusalWords=code=>translate(({UPGRADE_SUMS_MISSING:'refusalSumsMissing',UPGRADE_RUNTIME_UNVERIFIED:'refusalRuntimeUnverified',UPGRADE_RUNTIME_UNDECLARED:'refusalRuntimeUndeclared',UPGRADE_RUNTIME_UNKNOWN:'refusalRuntimeUnknown',UPGRADE_CURRENT_UNREADABLE:'refusalCurrentUnreadable',UPGRADE_DIRECTORY_UNREADABLE:'channelUnreadable',UPGRADE_DIRECTORY_INVALID:'upgradeDisabled'})[code]??refusalDetailKey(code)??'refusalInvalid');
       const refusalGroups=(()=>{const groups=new Map();for(const item of upgrade?.refusals??[]){const code=String(item.code??'UPGRADE_CANDIDATE_INVALID');const group=groups.get(code)??{code,items:[]};group.items.push(item);groups.set(code,group);}return [...groups.values()];})();
       const expectedRefusal=code=>code==='UPGRADE_NOT_NEWER'||code==='UPGRADE_NOT_A_CANDIDATE'||code==='UPGRADE_SOURCE_MODE';
       const actionableRefusals=refusalGroups.filter(group=>!expectedRefusal(group.code)&&!isFetchCode(group.code));
       const actionableCount=actionableRefusals.reduce((total,group)=>total+group.items.length,0);
       const healRecords=Array.isArray(components?.heal)?components.heal.filter(record=>record.acknowledged!==true&&record.outcome!=='recovered'):[];
       const healSentence=record=>{
        const module=String(record.moduleName??'');
        if(record.outcome==='disabled')return translate('healDisabled').replace('{module}',module);
        if(record.outcome==='protected')return translate('healProtected').replace('{module}',module);
        if(record.outcome==='refused-readonly')return translate('healRefused').replace('{module}',module);
        return translate('healPending').replace('{module}',module);
       };
        const phase=receiptPhase(upgradeReceipt);
        const restartSuppressed=phase==='restart';
        const upgradeError=phase==='failed'?upgradeReceipt.code+(upgradeReceipt.diagnostic?' · '+upgradeReceipt.diagnostic:''):null;
       const channelSuppressed=Boolean(checkFailure)||modeMismatchVisible;
       const p1Rows=[];
       for(const record of healRecords){
        const isContained=record.outcome==='disabled';
        p1Rows.push(h(ListRow,{
         key:'heal-'+record.entryId,
         'data-testid':'suite-heal-'+record.outcome,
         'data-priority':'p1',
         title:translate(isContained?'healContainedTitle':'healUnconfirmedTitle').replace('{module}',String(record.moduleName??'')),
         badge:h(Badge,{tone:isContained?'warn':'err'},translate(isContained?'noticeBadgeContained':'noticeBadgeImmediate')),
         description:healSentence(record),
         actions:h(ActionGroup,null,
          h(Button,{'data-testid':'suite-heal-dismiss','data-entry':record.entryId,variant:'default',size:'sm',busy:healBusy===record.entryId,onClick:()=>void dismissHeal(record.entryId)},translate('healDismiss')),
          h(Button,{'data-testid':'suite-heal-rescan',variant:'ghost',size:'sm',busy:checkBusy,onClick:()=>void rescanHeal()},translate('healRescan')))
        }));
       }
       if(runtimeKey!==null){
        p1Rows.push(h(ListRow,{
         key:'runtime',
         'data-testid':'suite-runtime-unverified',
         'data-priority':'p1',
         title:translate('noticeCompatTitle'),
         badge:h(Badge,{tone:'warn'},translate('noticeBadgeCompat')),
         description:say(runtimeKey,{version:runtime.version??''})
        }));
       }
       if(isStaleHost()&&!restartSuppressed){
        p1Rows.push(h(ListRow,{
         key:'needs-restart',
         'data-testid':'suite-needs-restart',
         'data-priority':'p1',
         title:translate('noticeRestartTitle'),
         badge:h(Badge,{tone:'warn'},translate('noticeBadgeRestart')),
         description:translate('needsRestartAfterUpdate')
        }));
       }
       const p2Rows=[];
       if(recovery){
        p2Rows.push(h(ListRow,{
         key:'recovery',
         'data-testid':'suite-recovery-notice',
         'data-priority':'p2',
         title:translate('recoveryTitle'),
         badge:h(Badge,{tone:'warn'},translate('noticeBadgeRecovery')),
         description:h('span',{'data-testid':'suite-recovery-line'},recovery.action==='rows-disabled'?recovery.rows.map(row=>row.rowId).join(', '):translate('recoveryNone'))
        }));
       }
       if(channelReason!==null&&!channelSuppressed){
        p2Rows.push(h(ListRow,{
         key:'channel',
         'data-testid':'suite-upgrade-channel',
         'data-priority':'p2',
         title:translate('noticeChannelTitle'),
         badge:h(Badge,{tone:'warn'},translate('noticeBadgeChannel')),
         description:channelReason
        }));
       }
       if(attention>0){
        p2Rows.push(h(ListRow,{
         key:'attention',
         'data-testid':'suite-attention-next-step',
         'data-priority':'p2',
         title:translate('noticeAttentionTitle').replace('{count}',String(attention)),
         badge:h(Badge,{tone:'warn'},translate('noticeBadgeAttention')),
         description:translate('attentionNextStep').replace('{count}',String(attention)).replace('{steps}',[...new Set(attentionRows.map(row=>row.component?translate(nextStepFor(row.component)):row.entry))].join(' '))
        }));
       }
       const p3Rows=[];
       if(op?.phase==='building'||op?.phase==='published'||op?.phase==='failed'){
        const suppressOpRestart=op.phase==='published'&&!state?.hostHmr&&(isStaleHost()||restartSuppressed);
        if(!suppressOpRestart){
         p3Rows.push(h(ListRow,{
          key:'operation',
          'data-testid':'suite-notice-operation',
          'data-priority':'p3',
          title:translate('noticeOpTitle'),
          badge:h(Badge,{tone:op.phase==='failed'?'err':op.phase==='published'?'ok':'muted'},
           translate(op.phase==='building'?'noticeBadgeOpRunning':op.phase==='published'?'noticeBadgeOpDone':'noticeBadgeOpFailed')),
          description:translate(op.phase==='building'?'noticeOpBuilding':op.phase==='failed'?'noticeOpFailed':state?.hostHmr?'noticeOpApplied':'noticeOpRestart')
         }));
        }
       }
       const noticeRows=[...p1Rows,...p2Rows,...p3Rows];
       // ── CARD-EMB-03 ────────────────────────────────────────────────────────────────────────────────
       const hostHotSwitched=phase==='restart'&&Boolean(upgradeReceipt?.target)&&Boolean(upgrade?.currentVersion)&&upgrade.currentVersion===upgradeReceipt.target;
       const reconcilingHandoff=Boolean(handoff)&&(!upgrade||(upgrade.lastInstall?.phase==='installing'&&upgrade.lastInstall?.target===handoff.target));
       const upgradeRow=(()=>{
        if(upgradeBusy)return {tone:'idle',title:fillTemplate(translate('upgradeRowInstalling'),{version:install.version}),version:null,detail:install.staged===false?fillTemplate(translate('upgradeDownloading'),{version:install.version}):translate('upgradeDetailInstalling')};
        if(reconcilingHandoff&&!upgradeReceipt)return {tone:'idle',title:fillTemplate(translate('upgradeReconcilingTitle'),{version:handoff.target}),version:null,detail:translate('upgradeReconcilingDetail')};
        if(!upgrade)return {tone:'idle',title:translate('upgradeRowTitle'),version:null,detail:translate('upgradeCheckedNever')};
        const latest=upgrade.latest?String(upgrade.latest.version):null;
        const installed=typeof upgrade.currentVersion==='string'?upgrade.currentVersion:null;
        if(checkBusy)return {tone:'idle',title:translate('upgradeChecking'),version:null,detail:translate('upgradeDetailChecking')};
        if(upgradeReceipt){
         const receiptCode=String(upgradeReceipt.code??'');
         if(phase==='restart')return {tone:'ok',title:translate('upgradeRowInstalled').replace('{version}',String(upgradeReceipt.target??installed??'')),version:null,detail:hostHotSwitched?fillTemplate(translate('upgradeDetailHotSwitched'),{version:String(upgradeReceipt.target??installed??'')}):translate('upgradeDetailInstalled')};
         if(phase==='submitted')return {tone:'idle',title:translate('upgradeRowSubmitted'),version:upgradeReceipt.target?String(upgradeReceipt.target):null,retry:false,detail:translate('upgradeDetailSubmitted')};
         if(phase==='unknown')return {tone:'idle',title:translate('upgradeRowUnconfirmed'),version:upgradeReceipt.target?String(upgradeReceipt.target):null,retry:true,detail:translate('upgradeDetailUnconfirmed')};
         if(isFetchCode(receiptCode)||refusalDetailKey(receiptCode))return {tone:'error',title:translate('upgradeRowFailed'),version:upgradeReceipt.target,retry:true,detail:translate(FETCH_KEYS[receiptCode]??refusalDetailKey(receiptCode))};
         if(receiptCode==='UPGRADE_PROFILE_STORE_MISMATCH')return {tone:'error',title:translate('upgradeRowFailed'),version:upgradeReceipt.target?String(upgradeReceipt.target):null,retry:Boolean(upgrade?.latest),
          detail:translate('upgradeDetailStoreMismatch')+(upgrade?.latest?'':' \u00b7 '+translate('upgradeDetailFailedGone'))};
         const written=(upgradeReceipt.operations??[]).some(step=>step.changed===true);
         return {tone:'error',title:translate('upgradeRowFailed'),version:upgradeReceipt.target?String(upgradeReceipt.target):null,retry:true,
          detail:upgrade?.latest?translate(written?'upgradeDetailFailedWritten':'upgradeDetailFailed'):translate('upgradeDetailFailedGone')};
        }
        if(latest!==null)return {tone:'warn',title:fillTemplate(translate('upgradeAvailableTitle'),{version:latest}),version:null,detail:fillTemplate(translate(upgrade.latest.staged===false?'upgradeAvailableDetailRemote':'upgradeAvailableDetailLocal'),{channel:channelLabel,current:installed})};
        if(checkReceipt)return {tone:'warn',title:translate('upgradeRowNoInstallable'),version:null,detail:translate(checkReceipt.reasonKey)};
        if(upgrade.mode!=='release')return {tone:'idle',title:translate('upgradeRowSource'),version:null,detail:translate('upgradeDetailSource')};
        const fetchReason=refusals.find(item=>isFetchCode(item.code));
        if(fetchReason)return {tone:'warn',title:translate('upgradeRowNoInstallable'),version:null,detail:translate(FETCH_KEYS[fetchReason.code])};
        if(actionableCount>0){
         const {code}=actionableRefusals[0];
         return {tone:'warn',title:translate('upgradeRowNoInstallable'),version:null,detail:refusalDetailKey(code)?translate(refusalDetailKey(code)):refusalWords(code)};
        }
        if(!upgrade.upToDate&&!refusals.some(item=>item.code==='UPGRADE_NOT_NEWER'))return {tone:'idle',title:translate('upgradeRowNoInstallable'),version:null,detail:translate('upgradeDetailEmptyChannel')};
        return {tone:'ok',title:translate('upgradeUpToDate'),version:installed,detail:checkedAt?translate('upgradeDetailRelease'):translate('upgradeDetailUnchecked')};
       })();
       const settledCheck=checkMotion==='settled';
       const showRunButton=Boolean(upgrade?.latest)&&!(phase==='restart'&&(!upgradeReceipt?.target||upgrade.latest.version===upgradeReceipt.target));
       const upgradeStatusRowEl=()=>h(ListRow,{'data-testid':'suite-upgrade-status-row',className:'omni-ui-checkAnchor'+(settledCheck?' omni-ui-checkSettling':''),'aria-busy':checkMotion==='checking'||upgradeBusy||undefined,
        title:h('span',{'data-testid':'suite-upgrade-status-title'},
         h('span',{'className':'omni-ui-stateDot'+(settledCheck&&upgradeRow.tone==='ok'&&!upgradeReceipt?' omni-ui-checkDotPulse':''),'data-tone':upgradeRow.tone,'aria-hidden':'true'}),
         h('span',null,upgradeRow.title),
         upgradeRow.version?h('span',{'data-testid':'suite-upgrade-status-version','className':'omni-ui-stateVersion'},upgradeRow.version):null),
        description:h('span',{'data-testid':'suite-upgrade-status-detail'},upgradeRow.detail),
        actions:h(ActionGroup,null,
         h(Button,{'data-testid':'suite-upgrade-check',busy:checkBusy,disabled:upgradeBusy||sourceBusy||reconcilingHandoff,onClick:()=>void runCheck()},checkBusy?translate('upgradeChecking'):translate('upgradeCheck')),
         phase==='restart'&&hostHotSwitched&&h(Button,{'data-testid':'suite-upgrade-refresh',variant:'primary',onClick:()=>reloadAppWindow(upgradeReceipt?.target??upgrade?.currentVersion,{title:translate('reloadVeilTitle'),desc:translate('reloadVeilDesc')})},translate('upgradeRefreshUi')),
         phase==='restart'&&!hostHotSwitched&&h(Button,{'data-testid':'suite-upgrade-restart-required',className:'omni-ui-btnRestartRequired',disabled:true},translate('upgradeRestartRequiredBtn')),
         showRunButton&&h(Button,{'data-testid':'suite-upgrade-run',className:settledCheck&&!upgradeReceipt?'omni-ui-checkCtaReveal':undefined,variant:'primary',busy:upgradeBusy,disabled:upgradeBusy||checkBusy||sourceBusy,onClick:confirmFromCard},
          upgradeBusy?translate('upgradeWorking'):((upgradeRow.retry?translate('upgradeRunRetryWithVersion'):translate('upgradeRunWithVersion')).replace('{version}',String(upgrade.latest.version)))))},
        checkMotion==='checking'&&h('div',{className:'omni-ui-checkSweep','data-testid':'suite-upgrade-check-sweep','aria-hidden':'true'}));
       const sourceFeedback=()=>h(React.Fragment,null,
         sourceNotice==='stale'&&h(Banner,{tone:'warn',role:'status','data-testid':'suite-upgrade-source-stale'},
          h('div',{'className':'omni-ui-stack'},
           h('span',null,translate('updateSourceStale')),
           h(ActionGroup,{align:'start'},
            h(Button,{'data-testid':'suite-upgrade-source-reload',variant:'default',size:'sm',onClick:()=>resetSourceDraft(true)},translate('updateSourceReload'))),
           sourceError&&h(DiagnosticDisclosure,{title:translate('technicalDetails'),text:sourceError,testId:'suite-upgrade-source-stale-details'}))),
         sourceNotice==='refused'&&h(Banner,{tone:'err',role:'alert','data-testid':'suite-upgrade-source-result'},
          h('div',{'className':'omni-ui-stack'},
           h('span',null,translate('updateSourceRefused')),
           sourceError&&h(DiagnosticDisclosure,{title:translate('technicalDetails'),text:sourceError,testId:'suite-upgrade-source-error-details'}))),
         sourceNotice==='unavailable'&&h(StatusLine,{tone:'warn','data-testid':'suite-upgrade-source-result'},translate('updateSourceUnavailable')));
       const displayVersion=upgrade?.currentVersion||handoff?.from||'';
       const displayChannelKey=wire.form?activeSegment:(handoff?.channel||activeSegment);
       const displayChannelLabel=translate(CHANNEL_BADGES[displayChannelKey]??CHANNEL_BADGES[activeSegment]);
       const inlineReconnecting=(reloadRead||(reconcilingHandoff&&!upgradeReceipt))&&!error;
       const upgradeCard=!upgradeCardActive?null:(
        h(SettingsCard,{'data-testid':'suite-upgrade-card',title:h('span',{className:'omni-ui-cardTitleRow'},
         h('span',null,translate('upgradeRowTitle')),
         displayVersion&&h(Button,{type:'button',variant:'link','data-testid':'suite-upgrade-current-version',title:fillTemplate(translate('upgradeCurrentVersionTitle'),{version:displayVersion}),onClick:unlockDeveloper},'v'+displayVersion),
         h(Badge,{tone:displayChannelKey==='public-stable'?'muted':'warn','data-testid':'suite-upgrade-channel-badge'},displayChannelLabel),
         checkedAt?h('span',{'data-testid':'suite-upgrade-checked',className:'omni-ui-cardMeta'+(settledCheck?' omni-ui-checkTimeFlash':'')},fillTemplate(translate('upgradeCheckedAt'),{time:checkedAt})):h('span',{className:'omni-ui-cardMeta'},translate('upgradeCheckedNever')))},
         h('ul',{'data-testid':'suite-upgrade-status','className':'omni-ui-list omni-ui-list--flush'},upgradeStatusRowEl()),
         inlineReconnecting&&h(StatusLine,{tone:'loading',role:'status','data-testid':'suite-read-reconnecting'},translate(upgradeBusy?'statusUpgradingHint':'statusRecheckingHint')),
         checkFailure&&h('div',{'data-testid':'suite-upgrade-check-failure'},h(StatusLine,{tone:'warn',role:'alert'},translate('checkFailed'))),
         modeMismatchVisible&&h('div',{'data-testid':'suite-upgrade-mode-mismatch'},h(StatusLine,{tone:'warn'},translate('upgradeModeMismatch').replace('{mode}',String(modeWord(upgrade.mode)??upgrade.mode)))),
         actionableCount>0&&h('div',{'data-testid':'suite-upgrade-refusal-actionable','className':'omni-ui-stack'},
          h(StatusLine,{tone:'warn'},translate('refusalActionable').replace('{count}',(actionableCount===1?translate('upgradeCountDirectoryOne'):translate('upgradeCountDirectoryMany')).replace('{count}',String(actionableCount))).replace('{reasons}',actionableRefusals.map(group=>refusalWords(group.code)).join(' \u00b7 '))),
          h(Disclosure,{'data-testid':'suite-upgrade-refusals',title:translate('upgradeRefusals')+' ('+actionableCount+')'},
           h('div',null,actionableRefusals.map(group=>h('div',{key:group.code,'data-testid':'suite-upgrade-refusal-'+group.code},
            h('p',null,refusalWords(group.code)+' \u00d7 '+group.items.length),
            h('ul',null,group.items.map(item=>h('li',{key:item.directory},fillTemplate(translate('upgradeRowCandidateInvalid'),{version:maskDirName(item.directory),reason:refusalWords(group.code)}))))))))),
         h('div',{'data-testid':'suite-upgrade-public-channel',className:'omni-ui-stack'},
          h('span',{className:'omni-ui-label'},translate('upgradePublicChannelLabel')),
          h(CapsuleSwitch,{'aria-label':translate('upgradePublicChannelLabel'),disabled:sourceDisabled,value:activeSegment,onChange:chooseSource,
           options:[{id:'public-stable',label:translate('upgradeChannelPublicStable')},{id:'public-beta',label:translate('upgradeChannelPublicBeta')}],
           secondaryOptions:[{id:'private-repo',label:translate('devSourceInternalBeta')},{id:'local',label:translate('devSourceInternalDev')}],
           secondaryExpanded:devModeVisible,secondaryTestId:'suite-upgrade-source'}),
          h('p',{className:'omni-ui-hint'},translate(({local:'upgradeInternalLocalHint','private-repo':'upgradeInternalBetaHint','public-beta':'upgradePublicBetaHint'})[activeSegment]??'upgradePublicStableHint')),
          !sourceReady&&h(StatusLine,{tone:'warn'},translate('updateSourceUnavailable')),
          (!internal||!developer)&&sourceFeedback())));
       // ── PAGE-04 Status Card (loading / read error) ─────────────────────────────────────────────────
       const statusCard=reloadRead&&!upgradeCardActive
        ?h(SettingsCard,{'data-testid':'suite-status-card',title:translate('statusCardTitle'),badge:h(Badge,{tone:'muted'},translate('statusCardReconnecting'))},
          h(StatusLine,{tone:'loading',role:'status','data-testid':'suite-read-reconnecting'},translate(upgradeBusy?'statusUpgradingHint':'statusRecheckingHint')))
        :error
        ?h(SettingsCard,{'data-testid':'suite-status-card',title:translate('statusCardTitle'),badge:h(Badge,{tone:'err'},translate('statusCardErrorBadge'))},
          h('div',{'data-testid':'suite-read-failure','className':'omni-ui-stack'},
           h(Banner,{tone:'err',role:'alert'},translate('readFailed')),
           h(ActionGroup,{align:'start'},
            h(Button,{'data-testid':'suite-read-retry',variant:'default',size:'sm',busy:retryBusy,onClick:()=>void retryRead()},retryBusy?translate('retryingRead'):translate('retryRead'))),
           h(DiagnosticDisclosure,{title:translate('technicalDetails'),text:String(error),testId:'suite-read-error-details',preTestId:'suite-read-error-raw'})))
        :(!state&&!components&&!upgradeCardActive
         ?h(SettingsCard,{'data-testid':'suite-status-card',title:translate('statusCardTitle'),badge:h(Badge,{tone:'muted'},translate('statusCardReadingBadge'))},
           h('div',{'data-testid':'suite-read-pending','className':'omni-ui-stack'},
            h(StatusLine,{tone:'loading'},translate('waitingHost')),
            h(Skeleton,{lines:2})))
         :null);
       // ── CARD-EMB-05 Notices Card ───────────────────────────────────────────────────────────────────
       const noticesCard=noticeRows.length===0?null:h(SettingsCard,{
        'data-testid':'suite-notices-card',
        title:translate('noticesCardTitle'),
        badge:p1Rows.length>0
         ?h(Badge,{tone:'err','data-testid':'suite-notices-badge'},translate('noticesPriorityBadge').replace('{count}',String(p1Rows.length)))
         :h(Badge,{tone:'warn','data-testid':'suite-notices-badge'},translate('noticesCountBadge').replace('{count}',String(noticeRows.length)))
       },
        h('ul',{'data-testid':'suite-notices-list','className':'omni-ui-list omni-ui-list--flush'},noticeRows));
       // ── CARD-EMB-04 Capability Overview Card ───────────────────────────────────────────────────────
       const overviewMedia=React.useMemo(()=>globalThis.window?.matchMedia?.('(max-width:520px)'),[]);
       const subscribeOverview=React.useCallback(notify=>{
        overviewMedia?.addEventListener('change',notify);
        return ()=>overviewMedia?.removeEventListener('change',notify);
       },[overviewMedia]);
       const narrow=React.useSyncExternalStore(subscribeOverview,()=>overviewMedia?.matches??false,()=>false);
       const componentsCard=list.length===0?null:h(SettingsCard,{
        collapsible:true,
        defaultOpen:false,
        compactHeader:narrow,
        'data-testid':'suite-components-card',
        title:h('span',{'data-testid':'suite-components-summary'},
         translate('componentsCardTitle')+' \u00b7 '+translate(narrow?'componentsSummaryShort':'componentsSummary').replace('{total}',String(capabilityRows.length))),
        description:translate(narrow?'componentsWhereShort':'componentsWhere'),
        badge:attention===0
         ?h(Badge,{tone:'ok','data-testid':'suite-components-summary-state'},translate('componentsRunning'))
         :h(Badge,{tone:'warn','data-testid':'suite-components-summary-state'},translate('componentsAttention').replace('{count}',String(attention)))
       },
        capabilityRows.length>0&&h('ul',{'data-testid':'suite-capability-overview','className':'omni-ui-list omni-ui-list--flush'},
         capabilityRows.map(item=>{
          const copied=copiedEntry?.id===item.id&&copiedEntry.text===item.entry;
          const copy=h(Button,{
           variant:narrow?'link':'ghost',size:'sm','data-testid':'suite-copy-entry-'+item.id,
           'aria-label':fillTemplate(translate('copyEntryLabel'),{title:item.title}),
           onClick:()=>void copyText(item.entry,translate('copiedEntry'),item.id)
          },translate(copied?(narrow?'copiedValue':'copiedEntry'):'copyEntry'));
          const badge=h(Badge,{tone:item.tone},item.badge);
          return h(ListRow,{
           key:item.id,'data-capability':item.id,title:item.title,description:item.description,meta:item.entry,
           badge:narrow?h(React.Fragment,null,badge,copy):badge,
           actions:narrow?null:copy
          });
         })));
       // ── PANEL-03 Block ①: BLOCK-01 Update Source Card ─────────────────────────────────────────────
       const updateSourceBlock=()=>h(SettingsCard,{'data-testid':'suite-update-source-card',title:translate('devInternalSourceTitle')},
        h('div',{className:'omni-ui-stack'},
         !internal&&h('p',{className:'omni-ui-hint'},fillTemplate(translate('devInternalInactiveHint'),{channel:channelLabel})),
         internal&&sourceFeedback(),
         activeSegment==='private-repo'&&h('div',{'data-testid':'suite-upgrade-source-github',className:'omni-ui-stack'},
          h(FormGrid,{columns:'2'},
           h(Field,{label:translate('devRepoLabel'),required:true,error:!sourceRepoValid?translate('devRepoInvalid'):undefined},
            h(TextInput,{'data-testid':'suite-upgrade-source-repo',value:sourceEdit.repo,disabled:sourceDisabled,autoComplete:'off',spellCheck:false,placeholder:'owner/repo',onChange:event=>setSourceDraft({...sourceEdit,repo:event.target.value})})),
           h(Field,{label:translate('devChannelLabel')},h(Select,{'data-testid':'suite-upgrade-source-channel',value:sourceEdit.channel,disabled:sourceDisabled,onChange:event=>setSourceDraft({...sourceEdit,channel:event.target.value})},
            UPDATE_CHANNELS.map(channel=>h('option',{key:channel,value:channel},translate(channel==='prerelease'?'devChannelPrerelease':'devChannelStable')))))),
          sourceRef!==SUITE_UPDATE_TOKEN_REF&&h(Banner,{tone:'warn'},translate('devPatBindHint')),
          h(ActionGroup,{align:'end'},
           h(Button,{variant:'ghost','data-testid':'suite-upgrade-source-cancel',disabled:sourceDisabled||!sourceDraft,onClick:()=>resetSourceDraft(false)},translate('updateSourceCancel')),
           h(Button,{variant:'primary',busy:sourceBusy,'data-testid':'suite-upgrade-source-save',disabled:!sourceCanSave,onClick:saveSource},translate('updateSourceSave'))),
          h(Field,{label:translate('devPatLabel'),hint:translate('devPatHint')},
           h(PasswordInput,{'data-testid':'suite-upgrade-source-credential',value:pat,disabled:!patWritable,showLabel:translate('devPatShow'),hideLabel:translate('devPatHide'),onChange:event=>setPat(event.target.value)})),
          h(Badge,{'data-testid':'suite-upgrade-source-credential-state',tone:credentialState?.configured===true?'ok':'muted'},translate(!credentialState?'devPatUnknownBadge':credentialState.configured?'devPatSavedBadge':'devPatEmptyBadge')),
          h(ActionGroup,{align:'end'},
           credentialState?.configured===true&&credentialState.source==='file'&&h(Button,{variant:'danger-ghost','data-testid':'suite-upgrade-source-pat-clear',disabled:!patWritable,onClick:()=>void writePat(true)},translate('devPatClearBtn')),
           h(Button,{variant:'primary','data-testid':'suite-upgrade-source-pat-save',disabled:!patWritable||!pat.trim(),busy:patBusy,onClick:()=>void writePat(false)},translate('devPatSaveBtn')))),
         activeSegment==='local'&&h('div',{className:'omni-ui-stack'},
          h(Field,{label:translate('devLocalDirLabel'),hint:translate('devLocalDirHint'),error:sourceDraft&&!absoluteDirectory?translate('devLocalDirInvalid'):undefined},
           h(TextInput,{'data-testid':'suite-upgrade-local-directory',value:sourceEdit.directory,disabled:sourceDisabled,spellCheck:false,onChange:event=>setSourceDraft({...sourceEdit,directory:event.target.value})})),
          h(ActionGroup,{align:'end'},
           h(Button,{variant:'ghost','data-testid':'suite-upgrade-local-reset',disabled:sourceDisabled,onClick:()=>void writeSource({op:'unset',path:['releaseDirectory']})},translate('devLocalDirReset')),
           h(Button,{variant:'primary','data-testid':'suite-upgrade-local-apply',disabled:sourceDisabled||!sourceDraft||!absoluteDirectory,onClick:()=>void writeSource({op:'set',path:['releaseDirectory'],value:directory})},translate('devLocalDirApply'))))));
       // ── PANEL-03 Block ②: CARD-EMB-06 Build Identity Card ─────────────────────────────────────────
       const unreadLabel=translate('devIdentityUnread'),naLabel=translate('devIdentityNa');
       const identityItems=[
        {label:translate('upgradeModeLabel'),value:state?(state.linked?translate('modeSource'):translate('modeRelease')):unreadLabel,hint:state?(state.linked?translate('modeSourceHint'):translate('modeReleaseHint')):undefined,'data-value-testid':'suite-identity-mode'},
        state?.linked?{label:translate('source'),value:state.sourceRoot??unreadLabel,mono:true,copy:state.sourceRoot??undefined,copyLabel:translate('copyValue'),copiedLabel:translate('copiedValue'),'data-value-testid':'suite-identity-source'}:null,
        {label:translate('host'),value:state?(state.hostRevision??unreadLabel):unreadLabel,mono:true,shorten:Boolean(state?.hostRevision),copy:state?.hostRevision??undefined,copyLabel:translate('copyValue'),copiedLabel:translate('copiedValue'),'data-value-testid':'suite-identity-host'},
        {label:translate('client'),value:state?(state.operation?.target?.clientRevision??unreadLabel):unreadLabel,mono:true,shorten:Boolean(state?.operation?.target?.clientRevision),copy:state?.operation?.target?.clientRevision??undefined,copyLabel:translate('copyValue'),copiedLabel:translate('copiedValue'),'data-value-testid':'suite-identity-client'},
        {label:translate('target'),value:state?(state.operation?.target?.hostRevision??(state.linked?unreadLabel:naLabel)):unreadLabel,mono:true,shorten:Boolean(state?.operation?.target?.hostRevision),copy:state?.operation?.target?.hostRevision??undefined,copyLabel:translate('copyValue'),copiedLabel:translate('copiedValue'),'data-value-testid':'suite-identity-target'},
        {label:translate('entry'),value:state?(state.operation?.target?.entryFingerprint??(state.linked?unreadLabel:naLabel)):unreadLabel,mono:true,shorten:Boolean(state?.operation?.target?.entryFingerprint),copy:state?.operation?.target?.entryFingerprint??undefined,copyLabel:translate('copyValue'),copiedLabel:translate('copiedValue'),'data-value-testid':'suite-entry-fingerprint'},
        {label:translate('protocol'),value:state?(state.managerProtocol??unreadLabel):unreadLabel,mono:true}
       ].filter(Boolean);
       const identityCard=h(SettingsCard,{
        'data-testid':'suite-identity-card',
        title:translate('devIdentity'),
        description:translate('devIdentityDesc')
       },
        h(KeyValueList,{'data-testid':'suite-identity-kv',items:identityItems}),
        identity,
        state&&state.linked&&readiness&&!readiness.ready&&h(StatusLine,{tone:'warn','data-testid':'suite-readiness'},translate('builderStale')),
        state&&state.linked&&!state.hostHmr&&h(StatusLine,{tone:'warn'},translate('noHmr')),
        noticeText&&h(StatusLine,{tone:'ok','data-testid':'suite-host-notice'},noticeText));
       // ── PANEL-03 Block ③: CARD-EMB-07 Dev Actions (Linked Source Only) ─────────────────────────────
       const devActionsCard=!state?.linked?null:h(SettingsCard,{
        'data-testid':'suite-dev-actions',
        title:translate('devActions'),
        description:translate('devActionsDesc')
       },
        h('div',{'className':'omni-ui-stack'},
         h(Checkbox,{'data-testid':'suite-build-confirm',checked:confirmed,label:translate('confirm'),description:translate('confirmDesc'),onChange:event=>setConfirmed(event.target.checked)}),
         h(ActionGroup,{align:'start'},
          h(Button,{variant:'primary','data-testid':'suite-dev-build',busy:busy||op?.phase==='building',disabled:!confirmed||Boolean(busy)||upgradeBusy||op?.phase==='building'||Boolean(error),onClick:()=>void build()},translate(busy||op?.phase==='building'?'building':state?.hostHmr?'build':'restartBuild'))),
         op?.phase==='building'&&h('div',{'data-testid':'suite-operation-status'},h(StatusLine,{tone:'loading'},operationText)),
         op?.phase==='published'&&h('div',{'data-testid':'suite-operation-status'},h(StatusLine,{tone:'ok'},operationText)),
         op?.phase==='failed'&&h('div',{'data-testid':'suite-operation-status','className':'omni-ui-stack'},
          h(Banner,{tone:'err',role:'alert'},
           h('div',{'className':'omni-ui-stack'},
            h('span',null,operationText),
            op.error&&h(DiagnosticDisclosure,{title:translate('technicalDetails'),text:String(op.error),testId:'suite-build-error-details',preTestId:'suite-build-error-raw'}))))));
       // ── PANEL-03 Block ④: DISCLOSURE-01 Card-internal Section ──────────────────────────────────────
       const redactedDiagnostics=formatSuiteDiagnostics({state,components,upgrade,recovery,multimodal,check:{receipt:checkReceipt,failure:checkFailure},op,error});
       const endpoint=activeSegment==='local'?upgrade?.releaseDirectory:sourceRef?
        'https://api.github.com/repos/'+sourceStoredText+'/releases':'https://github.com/'+sourceStoredText+'/releases'+(sourceStored.channel==='prerelease'?'.atom':'/latest');
       const technicalDetailsSection=h('section',{
        'data-testid':'suite-technical-details-section',
        'aria-labelledby':'suite-technical-details-title',
        className:'omni-ui-stack'
       },
        h('h4',{id:'suite-technical-details-title',className:'omni-ui-subhead'},translate('devTechDetailsTitle')),
        h('p',{className:'omni-ui-hint'},translate('technicalSectionDesc')),
        h(Disclosure,{
         'data-testid':'suite-technical-details',
         title:translate('technicalDetailsToggle'),
         defaultOpen:phase==='failed'
        },
         upgradeDetails.length>0&&h(KeyValueList,{'data-testid':'suite-upgrade-kv',items:[...upgradeDetails,
          {label:translate('devTechActive'),value:channelLabel+' ('+activeSegment+')'},
          {label:translate('devTechEndpoint'),value:endpoint,mono:true},
          {label:translate('devTechIsolation'),value:translate('devTechIsolationHint')},
          {label:translate('devTechTimeout'),value:fillTemplate(translate('devTechTimeoutHint'),{check:CLIENT_CHECK_TIMEOUT_MS/1000,install:CLIENT_UPGRADE_TIMEOUT_MS/1000})}]}),
         upgradeReceipt&&(()=>{
          const receiptCode=String(upgradeReceipt.code??'');
          return h('div',{'data-testid':'suite-upgrade-receipt','className':'omni-ui-stack'},
           h('p',null,upgradeReceipt.code+' \u2192 '+String(upgradeReceipt.target??'\u2014')),
           h('p',null,translate('upgradeDiagnosticCode').replace('{code}',receiptCode)),
           h('p',null,translate('technicalOnDisk').replace('{version}',String(upgradeReceipt.onDisk??'\u2014'))),
           upgradeReceipt.operations.length>0&&h('ul',null,upgradeReceipt.operations.map((step,position)=>h('li',{key:position},step.stage+': '+step.target+' \u2192 '+step.application+(step.code?' ('+step.code+')':'')))),
           upgradeReceipt.diagnostic&&h('p',null,upgradeReceipt.diagnostic));
         })(),
         actionableCount>0&&h('div',{'data-testid':'suite-upgrade-refusal-paths','className':'omni-ui-stack'},
          actionableRefusals.map(group=>h('div',{key:group.code},
           h('p',null,group.code),
           h('ul',null,group.items.map(item=>h('li',{key:item.directory},item.directory)))))),
         checkReceipt&&h('p',{'data-testid':'suite-upgrade-fetch'},checkReceipt.code+(checkReceipt.directory?' \u2192 '+checkReceipt.directory:'')),
         checkFailure&&h('p',{'data-testid':'suite-upgrade-check-code'},'SUITE_CHECK_REFUSED \u2192 '+String(checkFailure.code)),
         upgradeError&&h('div',{'data-testid':'suite-upgrade-error'},h(StatusLine,{tone:'error'},upgradeError)),
         h('p',{className:'omni-ui-label'},translate('technicalRawLabel')),
         h('pre',{'data-testid':'suite-raw-state',className:'omni-ui-codeBlock'},redactedDiagnostics),
         h(ActionGroup,{align:'start'},
          h(Button,{'data-testid':'suite-copy-diagnostics',variant:'default',size:'sm',onClick:()=>void copyText(redactedDiagnostics,translate('copiedDiagnostics'))},translate('copyDiagnostics')))));
       // ── PANEL-03 Developer Card ────────────────────────────────────────────────────────────────────
       const developerPanel=!developer?null:h('div',{'data-testid':'suite-developer-options',className:'omni-ui-stack'},
        h(ActionGroup,{align:'end'},
         internal&&h(Button,{variant:'ghost','data-testid':'suite-upgrade-back-public',disabled:sourceDisabled,onClick:()=>chooseSource('public-stable')},translate('devSwitchBackPublicBtn')),
         devModeLocal&&!forcedDeveloper&&h(Button,{variant:'ghost','data-testid':'suite-developer-close',onClick:closeDeveloper},translate('devCloseModeBtn'))),
        error&&!state&&h(Banner,{tone:'err',role:'alert','data-testid':'suite-developer-read-error'},
         h('div',{'className':'omni-ui-stack'},
          h('span',null,translate('devReadError')),
          h(ActionGroup,{align:'start'},
           h(Button,{'data-testid':'suite-developer-retry',variant:'default',size:'sm',busy:retryBusy,onClick:()=>void retryRead()},retryBusy?translate('retryingRead'):translate('retryRead'))),
          h(DiagnosticDisclosure,{title:translate('technicalDetails'),text:String(error),testId:'suite-developer-error-details',preTestId:'suite-developer-error-raw'}))),
        updateSourceBlock(),
        identityCard,
        devActionsCard,
        technicalDetailsSection);
       const developerCard=!devModeVisible?null:h(SettingsCard,{
        title:translate('developerOptions'),
        badge:h(Badge,{tone:'warn'},translate('devModeBadge')),
        collapsible:true,
        open:developer,
        defaultOpen:developer,
        onToggle:toggleDeveloper,
        'data-testid':'suite-developer-card',
        toggleTestId:'suite-developer-toggle',
        description:translate('developerHint')
       },developerPanel);
       return h('div',{'data-testid':'suite-development-manager','className':'omni-ui-tokens omni-ui-pageContent'},
        statusCard,upgradeCard,noticesCard,componentsCard,developerCard);
      }
      function SidebarUpdate({wide,t}){
       const {upgrade,channel,receipt,install,navigation,handoff}=React.useSyncExternalStore(subscribeUpdate,getUpdate,getUpdate);
       const reconcilingHandoff=!install&&!receiptPhase(receipt)&&Boolean(handoff)&&(!upgrade||(upgrade.lastInstall?.phase==='installing'&&upgrade.lastInstall?.target===handoff.target));
       const phase=install?'busy':receiptPhase(receipt)??(reconcilingHandoff?'reconciling':'available');
       const latest=upgrade?.latest;
       if(phase==='available'&&(!latest?.version||sourceChanged(upgrade.checkedSource)))return null;
       const hostHotSwitched=phase==='restart'&&Boolean(receipt?.target)&&Boolean(upgrade?.currentVersion)&&upgrade.currentVersion===receipt.target;
       const values={version:install?.version??receipt?.target??handoff?.target??latest?.version??'',current:upgrade?.currentVersion??handoff?.from??''};
       const words={
        available:['warn','sidebarUpdateAvailable','sidebarUpdateTitle','sidebarUpdateDetail'],
        busy:['busy','sidebarUpdateBusy','sidebarUpdateBusy',install?.staged===false?'upgradeDownloading':'sidebarUpdateProgress'],
        reconciling:['busy','upgradeReconcilingTitle','upgradeReconcilingTitle','upgradeReconcilingDetail'],
        restart:hostHotSwitched
         ?['ok','sidebarUpdateHotSwitched','sidebarUpdateHotSwitchedTitle','sidebarUpdateHotSwitchedDetail']
         :['ok','sidebarUpdateReady','sidebarUpdateRestart','upgradeDetailInstalled'],
        submitted:['neutral','upgradeRowSubmitted','upgradeRowSubmitted','upgradeDetailSubmitted'],
        unknown:['neutral','upgradeRowUnconfirmed','upgradeRowUnconfirmed','upgradeDetailUnconfirmed'],
        failed:['err','sidebarUpdateFailed','sidebarUpdateFailed',receipt?.code==='UPGRADE_PROFILE_STORE_MISMATCH'?'upgradeDetailStoreMismatch':'sidebarUpdateFailedDetail'],
       };
       const [tone,label,title,description]=words[phase];
       const word=key=>fillTemplate(t(key),values);
       return h(SidebarUpdateAction,{wide,tone,label:word(label),title:word(title),description:word(description),
        version:phase==='available'?(values.current?values.current+' → '+values.version:values.version):values.version,
        badge:h(Badge,{tone:channel==='public-stable'?'muted':'warn'},t(CHANNEL_BADGES[channel])),
        progress:phase==='busy'||phase==='reconciling'?'indeterminate':undefined,progressLabel:word(label),
        testId:'suite-sidebar-update',popoverTestId:'suite-sidebar-update-dialog'},close=>h(ActionGroup,null,
         phase==='available'&&h(Button,{variant:'primary',size:'sm','data-testid':'suite-sidebar-update-install',onClick:()=>{
          close();confirmUpgrade(latest,values.current,channel,upgrade.checkedSource,{translate:t});
         }},t('sidebarUpdateInstall')),
         phase==='restart'&&hostHotSwitched&&h(Button,{variant:'primary',size:'sm','data-testid':'suite-sidebar-update-refresh',onClick:()=>{
          close();reloadAppWindow(values.version,{title:t('reloadVeilTitle'),desc:t('reloadVeilDesc')});
         }},t('upgradeRefreshUi')),
         phase==='restart'&&!hostHotSwitched&&h(Button,{size:'sm',className:'omni-ui-btnRestartRequired',disabled:true,'data-testid':'suite-sidebar-update-restart'},t('upgradeRestartRequiredBtn')),
         navigation&&h(Button,{size:'sm','data-testid':'suite-sidebar-update-settings',onClick:()=>{
          close();navigation.openBundle('@omnisurge/dsh-suite');
         }},t('sidebarUpdateSettings')),
         h(Button,{variant:'ghost',size:'sm','data-testid':'suite-sidebar-update-close',onClick:close},t(phase==='restart'?'sidebarUpdateAcknowledge':'upgradeCancel'))));
      }
      // Public optional Client service; it changes the active bundle without changing the ongoing session.
      const reloadVeilCtrl=(()=>{
       let active=Boolean(readReloadVeil());
       let hostReady=false;
       let overlayMounted=false;
       let settled=false;
       let checkTimer=null;
       let maxTimer=null;
       let exitTimer=null;
       let observer=null;
       let copy={title:say('reloadVeilTitle'),desc:say('reloadVeilDesc')};
       const rootIsReady=()=>{
        const rootEl=globalThis.document?.getElementById?.('root');
        if(!rootEl)return true;
        if(rootEl.style?.opacity==='0'||rootEl.hasAttribute('inert'))return false;
        if(rootEl.querySelector?.('[data-dsh-boot]'))return false;
        return true;
       };
       const stopWatchers=()=>{
        if(checkTimer){clearInterval(checkTimer);checkTimer=null;}
        if(maxTimer){clearTimeout(maxTimer);maxTimer=null;}
        observer?.disconnect();observer=null;
       };
       const dismiss=()=>{
        if(!active)return;
        active=false;
        stopWatchers();
        clearReloadVeil();
        const el=globalThis.document?.body?.querySelector?.('[data-testid="suite-reload-veil"]');
        if(!el)return;
        if(prefersReducedMotion()){el.remove();return;}
        el.dataset.leaving='true';
        if(exitTimer)clearTimeout(exitTimer);
        exitTimer=setTimeout(()=>{exitTimer=null;el.remove();},RELOAD_VEIL_EXIT_MS);
        exitTimer.unref?.();
       };
       const trySettle=()=>{
        if(!active||settled)return;
        if(hostReady&&overlayMounted&&rootIsReady()){settled=true;dismiss();}
       };
       const sync=(nextTitle,nextDesc)=>{
        if(nextTitle)copy={title:nextTitle,desc:nextDesc??copy.desc};
        if(active)ensureBodyReloadVeil(copy.title,copy.desc);
       };
       if(active){
        sync(copy.title,copy.desc);
        maxTimer=setTimeout(()=>{settled=true;dismiss();},RELOAD_VEIL_MAX_WAIT_MS);
        maxTimer.unref?.();
        checkTimer=setInterval(trySettle,80);
        checkTimer.unref?.();
        const rootEl=globalThis.document?.getElementById?.('root');
        if(rootEl&&typeof globalThis.MutationObserver==='function'){
         observer=new globalThis.MutationObserver(trySettle);
         observer.observe(rootEl,{attributes:true,attributeFilter:['style','inert'],childList:true});
        }
       }
       return {
        isActive:()=>active,
        sync,
        markHostReady:()=>{hostReady=true;trySettle();},
        markOverlayMounted:()=>{overlayMounted=true;trySettle();},
        dispose:()=>{
         active=false;
         stopWatchers();
         if(exitTimer){clearTimeout(exitTimer);exitTimer=null;}
         removeBodyReloadVeil();
        },
       };
      })();
      function SuiteReloadVeil({t,veil}){
       const tr=typeof t==='function'?t:say;
       React.useEffect(()=>{
        veil?.sync?.(tr('reloadVeilTitle'),tr('reloadVeilDesc'));
        veil?.markOverlayMounted?.();
       },[veil,tr]);
       return null;
      }
      ctx.effect(()=>{
       if(!reloadVeilCtrl.isActive())return undefined;
       if(wire.namespace!==null){reloadVeilCtrl.markHostReady();return undefined;}
       const sub=ctx.inject(NAMESPACE_INJECT,inner=>{
        void Promise.resolve(inner.remote?.omnisurgeSuiteDev?.status?.()).catch(()=>undefined).finally(()=>{
         if(!disposed)reloadVeilCtrl.markHostReady();
        });
        return undefined;
       });
       return ()=>void sub?.dispose?.();
      },'omnisurge: reload veil settle');
      ctx.effect(()=>()=>reloadVeilCtrl.dispose(),'omnisurge: reload veil cleanup');
      ctx.inject(['pluginNavigation'],inner=>{publishUpdate({navigation:inner.pluginNavigation});return()=>publishUpdate({navigation:null});});
      ctx.slots.inject('shell.overlay',()=>ctx.slots.register({name:'shell.overlay',id:'omnisurge-suite-reload-veil',order:950,locale:NS,inject:()=>({veil:reloadVeilCtrl})},SuiteReloadVeil));
      ctx.slots.inject('sidebar.footer.action',()=>ctx.slots.register({name:'sidebar.footer.action',id:'omnisurge-suite-update',locale:NS,label:'sidebarUpdateSettings'},SidebarUpdate));
      ctx.slots.inject('plugins.bundle.config',()=>ctx.slots.register({name:'plugins.bundle.config',key:'@omnisurge/dsh-suite',locale:NS},Manager));
     });
     return ()=>contribution?.dispose?.();
    },'omnisurge: suite management contribution'));
   }};
