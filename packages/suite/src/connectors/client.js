/**
 * ADR-161: Unified Connectors Client integration for official `connectors.custom` (priority -10).
 *
 * Seat lifecycle contract:
 * - Dynamically injects `remote.connectors` (no `dsh.client.inject` manifest addition) so turning off
 *   official `@deepseek-ai/dsh-client-ui-connectors` or `@deepseek-ai/dsh-mcp-manager` never blocks Suite.
 * - Acquires `connectors.custom` at priority -10 ONLY while `watchServers` reports `available: true`.
 * - Immediately releases the seat when `available: false`, when `remote.connectors` disappears, or on dispose,
 *   restoring the official `CustomServersSection` without reload.
 * - rc.5 passes `view` + `setView`; 0.4.0-alpha.2 passes one server `view` + `clearSelection` (no `setView`),
 *   so the same section keeps its detail page and lets the official page own the list.
 * - 0.4.0-alpha.2 also exposes `pluginSections` + `plugins.section.detail`: while the official connectors are
 *   available the Suite registers one extra section (`omnisurge-connectors`, order 1) whose single `catalog`
 *   entry renders the templates and the services the official list does not show.
 */
import * as React from 'react';
import {ActionGroup,Badge,Banner,Button,Card,Checkbox,Dialog,EmptyState,ListRow,Skeleton,Switch,injectStyles,showToast} from '@omnisurge/dsh-ui';
import {CONNECTOR_TEMPLATES,findConnectorTemplate} from '../connector-templates.ts';
import {CLIENT_READ_TIMEOUT_MS,withTimeout} from '../remote-timeout.js';
import {fillTemplate as fill} from '../shared/client-copy.js';
import {unwrapRemoteResult} from '../shared/client-remote.js';
import {TEMPLATE_COPY,en,zh} from './locale.js';
import {reconcileConnectors,redactDiagnostic,summaryOfItem} from './model.js';
import {ConnectorDetailView} from './detail-view.js';
import {GithubDrawer, githubEntry} from './github.js';

export const CONNECTORS_LOCALE_NS='omnisurge.suite.connectors';
export const CONNECTORS_CUSTOM_SLOT='connectors.custom';
export const CONNECTORS_SLOT_PRIORITY=-10;
/** alpha.2's own Installed-plugins section: both the section id and the `plugins.section.detail` key. */
export const CONNECTORS_CATALOG_SECTION_ID='omnisurge-connectors';

const h=React.createElement;
const STREAM_BACKOFF_MS=[250,500,1000,2000];
const noopSubscribe=()=>()=>{};

const statusBadgeFor=(t,state)=>{
  if(state==='on')return {tone:'ok',label:t('statusOn')};
  if(state==='failed')return {tone:'err',label:t('statusFailed')};
  if(state==='needs-login'||state==='pending')return {tone:'warn',label:state==='needs-login'?t('statusNeedsLogin'):t('statusPending')};
  if(state==='not-connected')return {tone:'muted',label:t('statusNotConnected')};
  return {tone:'muted',label:t('statusOff')};
};

const sourceBadgeKeyFor=owner=>{
  if(owner==='suite-oauth')return 'sourceSuiteOauth';
  if(owner==='suite-patch')return 'sourceSuitePatch';
  if(owner==='suite-managed')return 'sourceSuiteManaged';
  if(owner==='bundle')return 'sourceBundle';
  if(owner==='readonly')return 'sourceReadonly';
  return null;
};

const templateLifecycleBadgeKey=classification=>{
  if(!classification||classification.kind!=='template')return null;
  if(classification.status==='retired')return 'templateRetiredBadge';
  if(classification.status==='unknown')return 'templateUnknownBadge';
  if(classification.status==='deprecated')return 'templateDeprecatedBadge';
  if(classification.outdated)return 'templateOutdatedBadge';
  return null;
};

const activeLocaleOf=ctx=>{
  try{return String(ctx.locale?.getLocale?.().active??'en');}
  catch{return 'en';}
};

const makeTranslator=(ctx,activeLang)=>{
  const bound=typeof ctx.locale?.bind==='function'?ctx.locale.bind(CONNECTORS_LOCALE_NS):null;
  const isZh=String(activeLang).toLowerCase().startsWith('zh');
  return (key,values)=>{
    let text=bound?bound(key):undefined;
    if(typeof text!=='string'||text===key){
      const dict=isZh?zh:en;
      text=typeof dict[key]==='string'?dict[key]:(typeof en[key]==='string'?en[key]:key);
    }
    return values?fill(text,values):text;
  };
};

/**
 * Mount the unified Connectors Client contribution onto the Suite root context.
 * Returns a disposer that tears down streams, timers, and the `connectors.custom` slot registration.
 */
export function applyConnectorsClient(rootCtx){
  let disposed=false;
  let state={
    officialStatus:'idle',
    revision:'',
    officialServers:[],
    officialError:null,
    suiteAvailable:false,
    suiteCatalog:null,
    templateBindings:{},
    templateRevision:0,
    templateStoreUnreadable:null,
    templateSnapshotReady:false,
    templateReadFailed:false,
    detachedRowIds:[],
    purposesSnapshot:null,
    pendingTemplateId:null,
  };
  const listeners=new Set();
  const subscribe=listener=>{
    listeners.add(listener);
    return ()=>listeners.delete(listener);
  };
  const getSnapshot=()=>state;
  const publish=patch=>{
    if(disposed)return;
    state={...state,...patch};
    for(const listener of listeners)listener();
  };
  const pruneDetached=(bindings,excludeId=null)=>state.detachedRowIds.filter(
    id=>id!==excludeId&&Boolean(bindings&&bindings[id]),
  );
  const markDetached=rowId=>{
    if(state.detachedRowIds.includes(rowId))return;
    publish({detachedRowIds:[...state.detachedRowIds,rowId]});
  };

  let connectorsRemote=null;
  let mcpManagerRemote=null;
  let suiteRemote=null;
  let seatDisposer=null;
  let streamCleanup=null;
  let retryTimer=null;
  let retryAttempt=0;
  let suiteRefreshSeq=0;
  let mountedCount=0;

  const acquireSeat=()=>{
    if(disposed||seatDisposer)return;
    if(!rootCtx.slots||typeof rootCtx.slots.register!=='function')return;
    const register=()=>rootCtx.slots.register(
      {name:CONNECTORS_CUSTOM_SLOT,priority:CONNECTORS_SLOT_PRIORITY},
      UnifiedConnectorsSection,
    );
    seatDisposer=typeof rootCtx.slots.inject==='function'
      ?rootCtx.slots.inject(CONNECTORS_CUSTOM_SLOT,register)
      :register();
  };

  const releaseSeat=()=>{
    officialAvailable=false;
    syncCatalogEntry();
    const current=seatDisposer;
    if(!current)return;
    seatDisposer=null;
    try{
      if(typeof current==='function')current();
      else current.dispose?.();
    }catch(error){
      console.error('[suite] connectors seat release failed: '+String(error?.message??error));
    }
  };

  const refreshSuiteState=async(force=false)=>{
    const remote=suiteRemote;
    // The alpha.2 catalog section mounts without the `connectors.custom` seat, so our own mounted UI is the
    // condition; nothing reads while no page is shown, so no read runs resident.
    if(disposed||!remote||(!force&&mountedCount===0))return;
    const seq=++suiteRefreshSeq;
    const settled=await Promise.allSettled([
      typeof remote.listMcpServers==='function'
        ?withTimeout(()=>remote.listMcpServers(),CLIENT_READ_TIMEOUT_MS,{code:'CONNECTORS_SUITE_READ_TIMEOUT',message:'listMcpServers timed out'})
        :Promise.resolve(null),
      typeof remote.readConnectorTemplates==='function'
        ?withTimeout(()=>remote.readConnectorTemplates(),CLIENT_READ_TIMEOUT_MS,{code:'CONNECTORS_TPL_READ_TIMEOUT',message:'readConnectorTemplates timed out'})
        :Promise.reject(new Error('readConnectorTemplates unavailable')),
      typeof remote.readMcpPurposes==='function'
        ?withTimeout(()=>remote.readMcpPurposes(),CLIENT_READ_TIMEOUT_MS,{code:'CONNECTORS_PURPOSE_READ_TIMEOUT',message:'readMcpPurposes timed out'})
        :Promise.resolve(null),
    ]);
    if(disposed||seq!==suiteRefreshSeq||suiteRemote!==remote)return;
    const patch={suiteAvailable:true};
    if(settled[0].status==='fulfilled'&&settled[0].value!=null){
      try{patch.suiteCatalog=unwrapRemoteResult(settled[0].value);}
      catch{/* Keep prior suite catalog when a single read refuses. */}
    }
    if(settled[1].status==='fulfilled'&&settled[1].value!=null){
      try{
        const snap=unwrapRemoteResult(settled[1].value);
        if(snap&&typeof snap==='object'){
          const nextBindings=snap.bindings&&typeof snap.bindings==='object'?snap.bindings:{};
          patch.templateBindings=nextBindings;
          patch.templateRevision=Number.isInteger(snap.revision)?snap.revision:0;
          patch.templateStoreUnreadable=snap.unreadable??null;
          patch.templateSnapshotReady=true;
          patch.templateReadFailed=false;
          patch.detachedRowIds=pruneDetached(nextBindings);
        }else{
          patch.templateSnapshotReady=false;
          patch.templateReadFailed=true;
        }
      }catch{
        patch.templateSnapshotReady=false;
        patch.templateReadFailed=true;
      }
    }else{
      patch.templateSnapshotReady=false;
      patch.templateReadFailed=true;
    }
    if(settled[2].status==='fulfilled'&&settled[2].value!=null){
      try{patch.purposesSnapshot=unwrapRemoteResult(settled[2].value);}
      catch{/* Keep prior purpose snapshot on transient refusal. */}
    }
    publish(patch);
  };

  const stopOfficialStream=()=>{
    if(retryTimer!==null){clearTimeout(retryTimer);retryTimer=null;}
    const stop=streamCleanup;
    streamCleanup=null;
    if(stop)stop();
  };

  const startOfficialStream=scope=>{
    stopOfficialStream();
    if(disposed||!scope||!connectorsRemote||typeof connectorsRemote.watchServers!=='function')return;
    let streamDisposed=false;
    const ctrl=new AbortController();
    let stream;
    try{
      if(typeof scope.remote?.$stream==='function'){
        stream=scope.remote.$stream({
          name:'OmniSurge unified connectors',
          open:signal=>connectorsRemote.watchServers(signal),
          ended:()=>new Error('Connectors stream ended'),
        });
      }else{
        stream=connectorsRemote.watchServers(ctrl.signal);
      }
    }catch(error){
      releaseSeat();
      publish({officialStatus:'error',officialError:redactDiagnostic(error?.message??error)});
      scheduleReconnect(scope);
      return;
    }

    streamCleanup=()=>{
      streamDisposed=true;
      ctrl.abort();
      try{void stream?.dispose?.();}catch{/* Ignore stream cleanup errors. */}
    };

    publish({officialStatus:'loading',officialError:null});
    void (async()=>{
      try{
        for await(const frame of stream){
          if(disposed||streamDisposed)break;
          const list=frame&&typeof frame==='object'&&'value' in frame?frame.value:frame;
          if(list&&list.available===true){
            retryAttempt=0;
            publish({
              officialStatus:'ready',
              revision:typeof list.revision==='string'?list.revision:'',
              officialServers:Array.isArray(list.servers)?list.servers:[],
              officialError:null,
            });
            officialAvailable=true;
            acquireSeat();
            syncCatalogEntry();
            void refreshSuiteState();
          }else{
            publish({
              officialStatus:'unavailable',
              revision:'',
              officialServers:[],
              officialError:null,
            });
            releaseSeat();
          }
          if(frame&&typeof frame.accept==='function')frame.accept();
        }
        if(!disposed&&!streamDisposed){
          releaseSeat();
          publish({officialStatus:'error',officialError:'Connectors stream ended'});
          scheduleReconnect(scope);
        }
      }catch(error){
        if(!disposed&&!streamDisposed){
          releaseSeat();
          publish({officialStatus:'error',officialError:redactDiagnostic(error?.message??error)});
          scheduleReconnect(scope);
        }
      }
    })();
  };

  const scheduleReconnect=scope=>{
    if(disposed||!connectorsRemote||retryTimer!==null)return;
    const delay=STREAM_BACKOFF_MS[Math.min(retryAttempt,STREAM_BACKOFF_MS.length-1)];
    retryAttempt+=1;
    retryTimer=setTimeout(()=>{
      retryTimer=null;
      if(!disposed&&connectorsRemote)startOfficialStream(scope);
    },delay);
  };

  let activeConnectorsScope=null;
  const reloadOfficialStream=()=>{
    if(activeConnectorsScope&&connectorsRemote){
      retryAttempt=0;
      startOfficialStream(activeConnectorsScope);
    }
    void refreshSuiteState();
  };

  const applyTemplateWriteResult=(result,excludeDetachedId=null)=>{
    if(!result||typeof result!=='object')return;
    const nextBindings=result.bindings&&typeof result.bindings==='object'?result.bindings:{};
    publish({
      templateBindings:nextBindings,
      templateRevision:Number.isInteger(result.revision)?result.revision:state.templateRevision,
      templateStoreUnreadable:null,
      templateSnapshotReady:true,
      templateReadFailed:false,
      detachedRowIds:pruneDetached(nextBindings,excludeDetachedId),
    });
  };

  const applyPurposeWriteResult=result=>{
    if(!result||typeof result!=='object')return;
    publish({
      purposesSnapshot:{
        ...(state.purposesSnapshot??{servers:[]}),
        revision:result.revision,
        routing:result.routing,
        purposes:result.purposes,
        unreadable:undefined,
      },
    });
  };

  const isTemplateConflict=err=>err?.code==='connector-templates/conflict'||/conflict/iu.test(String(err?.code??err?.message??''));

  const unbindTemplateWithRetry=async rowId=>{
    if(!suiteRemote||typeof suiteRemote.unbindConnectorTemplate!=='function')return false;
    try{
      const unbindRes=unwrapRemoteResult(await suiteRemote.unbindConnectorTemplate({
        rowId,
        expectedRevision:state.templateRevision,
      }));
      if(unbindRes)applyTemplateWriteResult(unbindRes);
      return true;
    }catch(err){
      if(!isTemplateConflict(err)||typeof suiteRemote.readConnectorTemplates!=='function')return false;
      try{
        const fresh=unwrapRemoteResult(await suiteRemote.readConnectorTemplates());
        if(!fresh||typeof fresh!=='object'||fresh.unreadable)return false;
        const freshBindings=fresh.bindings&&typeof fresh.bindings==='object'?fresh.bindings:{};
        const freshRev=Number.isInteger(fresh.revision)?fresh.revision:state.templateRevision;
        publish({
          templateBindings:freshBindings,
          templateRevision:freshRev,
          templateStoreUnreadable:null,
          templateSnapshotReady:true,
          templateReadFailed:false,
          detachedRowIds:pruneDetached(freshBindings),
        });
        if(!freshBindings[rowId])return true;
        const retryRes=unwrapRemoteResult(await suiteRemote.unbindConnectorTemplate({
          rowId,
          expectedRevision:freshRev,
        }));
        if(retryRes)applyTemplateWriteResult(retryRes);
        return true;
      }catch{
        return false;
      }
    }
  };

  const clearPurposeKey=async rowId=>{
    if(!suiteRemote||typeof suiteRemote.clearMcpPurpose!=='function')return false;
    const purposeRes=unwrapRemoteResult(await suiteRemote.clearMcpPurpose({
      rowId,
      expectedRevision:state.purposesSnapshot?.revision??0,
    }));
    if(purposeRes)applyPurposeWriteResult(purposeRes);
    return true;
  };

  // Long-lived store action: post-save template binding & stale record cleanup stay attached to
  // applyConnectorsClient rather than ConnectorDetailView mount lifetime (ADR-161).
  const commitOfficialSave=async({mode,payload,expectedRevision,rowId,templateId,t})=>{
    if(!connectorsRemote)return {ok:false,conflict:false,refused:false,message:t('saveFailed')};
    if(mode==='new'&&templateId&&(!suiteRemote||!state.templateSnapshotReady||state.templateStoreUnreadable)){
      return {ok:false,conflict:false,refused:false,message:t('templateCreateDisabledHint')};
    }
    const res=await connectorsRemote.saveServer(payload,expectedRevision,mode==='server'?rowId:undefined);
    if(!res||res.ok!==true){
      const code=res?.error?.code;
      return {
        ok:false,
        conflict:code==='connectors/conflict',
        refused:code==='connectors/refused',
        message:redactDiagnostic(res?.error?.message??''),
      };
    }
    const targetRowId=mode==='server'?rowId:'mcp-server-'+payload.name;
    let toastText=fill(t('savedToast'),{name:payload.name});
    let toastTone='ok';
    let toastDuration=3500;
    if(mode==='new'&&templateId){
      if(suiteRemote&&typeof suiteRemote.bindConnectorTemplate==='function'){
        try{
          const bindRes=unwrapRemoteResult(await suiteRemote.bindConnectorTemplate({
            rowId:targetRowId,
            templateId,
            expectedRevision:state.templateRevision,
          }));
          if(bindRes)applyTemplateWriteResult(bindRes,targetRowId);
        }catch{
          toastText=t('templateBindFailed');
          toastTone='warn';
          toastDuration=6000;
        }
      }else{
        toastText=t('templateBindFailed');
        toastTone='warn';
        toastDuration=6000;
      }
    }else if(mode==='new'&&!templateId&&suiteRemote){
      // Clear any stale binding left behind after an external delete + same-name manual recreate.
      if(!state.templateSnapshotReady&&typeof suiteRemote.readConnectorTemplates==='function'){
        try{
          const fresh=unwrapRemoteResult(await suiteRemote.readConnectorTemplates());
          if(fresh&&typeof fresh==='object'&&!fresh.unreadable){
            const nextBindings=fresh.bindings&&typeof fresh.bindings==='object'?fresh.bindings:{};
            publish({
              templateBindings:nextBindings,
              templateRevision:Number.isInteger(fresh.revision)?fresh.revision:state.templateRevision,
              templateStoreUnreadable:null,
              templateSnapshotReady:true,
              templateReadFailed:false,
              detachedRowIds:pruneDetached(nextBindings),
            });
          }
        }catch{/* Handled by stale-binding fallback below. */}
      }
      if(state.templateBindings[targetRowId]){
        const unbound=await unbindTemplateWithRetry(targetRowId);
        if(!unbound){
          markDetached(targetRowId);
          toastText=t('manualUnbindFailed');
          toastTone='warn';
          toastDuration=6000;
        }
      }
    }
    if(mode==='new'&&suiteRemote&&Boolean(state.purposesSnapshot?.purposes?.[targetRowId])){
      try{await clearPurposeKey(targetRowId);}
      catch{/* Best-effort stale purpose cleanup on recreate. */}
    }
    showToast({text:toastText,kind:'suite-connectors',tone:toastTone,durationMs:toastDuration,closeLabel:t('close')});
    await refreshSuiteState(true);
    return {ok:true};
  };

  // Long-lived store action: removes official server and cleans both template binding & usage note.
  const commitOfficialDelete=async({item,expectedRevision,t})=>{
    if(!connectorsRemote)return {ok:false,conflict:false,message:t('saveFailed')};
    const res=await connectorsRemote.removeServer(item.id,expectedRevision);
    if(!res||res.ok!==true){
      return {
        ok:false,
        conflict:res?.error?.code==='connectors/conflict',
        message:redactDiagnostic(res?.error?.message??''),
      };
    }
    let cleanupFailed=false;
    if(suiteRemote&&(item.binding||state.templateBindings[item.id])){
      const unbound=await unbindTemplateWithRetry(item.id);
      if(!unbound)cleanupFailed=true;
    }
    if(suiteRemote&&Boolean(state.purposesSnapshot?.purposes?.[item.id])){
      try{
        const cleared=await clearPurposeKey(item.id);
        if(!cleared)cleanupFailed=true;
      }catch{
        cleanupFailed=true;
      }
    }
    showToast({
      text:fill(t(cleanupFailed?'cleanupPartialToast':'deletedToast'),{name:item.name}),
      kind:'suite-connectors',
      tone:cleanupFailed?'warn':'ok',
      durationMs:cleanupFailed?6000:3500,
      closeLabel:t('close'),
    });
    await refreshSuiteState(true);
    return {ok:true};
  };

  const localeDisposer=typeof rootCtx.locale?.register==='function'
    ?rootCtx.locale.register(CONNECTORS_LOCALE_NS,{en,zh})
    :null;

  // alpha.2 splits Connectors into an official list plus a one-entry detail pane, and lets another plugin add
  // its own workspace section. Register exactly one Suite section ("Suite connectors" -> one "catalog" entry)
  // only when that API exists AND the official connectors are available; rc.5 has neither, so nothing changes
  // there. The source is locale-reactive and holds no remote read; the section itself is released on exit, on
  // availability loss, and on dispose.
  let officialAvailable=false;
  let catalogHostScope=null;
  let catalogSlotDeclared=false;
  let catalogDetailSeat=null;
  let catalogSectionDisposer=null;
  let catalogSnapshotLocale=null;
  let catalogSnapshot=null;
  const disposeHandle=handle=>{
    try{
      if(typeof handle==='function')handle();
      else handle?.dispose?.();
    }catch(error){
      console.error('[suite] connectors catalog dispose failed: '+String(error?.message??error));
    }
  };
  const catalogSectionSource={
    getSnapshot(){
      const lang=activeLocaleOf(rootCtx);
      if(catalogSnapshot===null||catalogSnapshotLocale!==lang){
        const t=makeTranslator(rootCtx,lang);
        catalogSnapshotLocale=lang;
        catalogSnapshot=Object.freeze({
          label:t('catalogSectionTitle'),
          entries:Object.freeze([Object.freeze({id:'catalog',label:t('catalogEntryTitle')})]),
        });
      }
      return catalogSnapshot;
    },
    subscribe(listener){
      const off=typeof rootCtx.locale?.subscribe==='function'?rootCtx.locale.subscribe(listener):null;
      return ()=>{if(typeof off==='function')off();};
    },
  };
  const syncCatalogEntry=()=>{
    const want=!disposed&&Boolean(catalogHostScope&&catalogSlotDeclared&&officialAvailable);
    if(want){
      if(catalogDetailSeat===null){
        try{
          catalogDetailSeat=rootCtx.slots.register({
            name:'plugins.section.detail',key:CONNECTORS_CATALOG_SECTION_ID,locale:CONNECTORS_LOCALE_NS,
          },CatalogSectionDetail);
        }catch(error){
          console.error('[suite] connectors catalog detail registration failed: '+String(error?.message??error));
          return;
        }
      }
      if(catalogSectionDisposer===null){
        try{
          catalogSectionDisposer=catalogHostScope.pluginSections.register({
            id:CONNECTORS_CATALOG_SECTION_ID,order:1,source:catalogSectionSource,
          });
        }catch(error){
          console.error('[suite] connectors catalog section registration failed: '+String(error?.message??error));
          disposeHandle(catalogDetailSeat);
          catalogDetailSeat=null;
        }
      }
      return;
    }
    if(catalogSectionDisposer!==null){
      disposeHandle(catalogSectionDisposer);
      catalogSectionDisposer=null;
    }
    if(catalogDetailSeat!==null){
      disposeHandle(catalogDetailSeat);
      catalogDetailSeat=null;
    }
  };
  function CatalogSectionDetail(props){
    const [view,setView]=React.useState({kind:'list'});
    return h(UnifiedConnectorsSection,{view,setView,catalog:true,renderFactorySlot:props?.renderFactorySlot});
  }
  const catalogSectionsInject=rootCtx.inject(['pluginSections'],scope=>{
    catalogHostScope=scope;
    const detailInject=rootCtx.slots.inject('plugins.section.detail',()=>{
      catalogSlotDeclared=true;
      syncCatalogEntry();
      return ()=>{catalogSlotDeclared=false;syncCatalogEntry();};
    });
    syncCatalogEntry();
    return ()=>{
      catalogHostScope=null;
      syncCatalogEntry();
      disposeHandle(detailInject);
    };
  });

  const connectorsInject=rootCtx.inject(['remote','remote.connectors'],scope=>{
    connectorsRemote=scope.remote.connectors??null;
    activeConnectorsScope=scope;
    retryAttempt=0;
    startOfficialStream(scope);
    const stopReset=typeof rootCtx.on==='function'
      ?rootCtx.on('connection/reset',()=>{if(!disposed&&connectorsRemote)reloadOfficialStream();})
      :undefined;
    return ()=>{
      stopReset?.();
      stopOfficialStream();
      connectorsRemote=null;
      activeConnectorsScope=null;
      releaseSeat();
      publish({officialStatus:'unavailable',revision:'',officialServers:[],officialError:null});
    };
  });

  const mcpManagerInject=rootCtx.inject(['remote','remote.mcpManager'],scope=>{
    mcpManagerRemote=scope.remote.mcpManager??null;
    return ()=>{mcpManagerRemote=null;};
  });

  const suiteInject=rootCtx.inject(['remote','remote.omnisurgeSkillsMcp'],scope=>{
    suiteRemote=scope.remote.omnisurgeSkillsMcp??null;
    const reset=scope.on('connection/reset',()=>publish({githubGeneration:(state.githubGeneration??0)+1}));
    publish({suiteAvailable:Boolean(suiteRemote),templateSnapshotReady:false,templateReadFailed:false});
    void refreshSuiteState();
    return ()=>{
      reset();
      suiteRemote=null;
      publish({
        suiteAvailable:false,
        suiteCatalog:null,
        templateBindings:{},
        templateRevision:0,
        templateStoreUnreadable:null,
        templateSnapshotReady:false,
        templateReadFailed:false,
        detachedRowIds:[],
        purposesSnapshot:null,
      });
    };
  });

  const subscribeLocale=typeof rootCtx.locale?.subscribe==='function'
    ?listener=>rootCtx.locale.subscribe(listener)
    :noopSubscribe;
  const getLocaleSnapshot=()=>activeLocaleOf(rootCtx);

  function UnifiedConnectorsSection(props){
    const snap=React.useSyncExternalStore(subscribe,getSnapshot,getSnapshot);
    const activeLang=React.useSyncExternalStore(subscribeLocale,getLocaleSnapshot,getLocaleSnapshot);
    const view=props?.view??{kind:'list'};
    const setView=typeof props?.setView==='function'?props.setView:()=>{};
    // alpha.2's `connectors.custom` is the section detail pane: one server view, and `clearSelection` replaces
    // the retired `setView`. Closing the detail must ask the official page to clear its selection.
    const clearSelection=typeof props?.clearSelection==='function'?props.clearSelection:null;
    const closeDetail=()=>{
      publish({pendingTemplateId:null});
      if(clearSelection){clearSelection();return;}
      setView({kind:'list'});
    };
    const renderFactorySlot=props?.renderFactorySlot;
    const catalog=props?.catalog===true;
    const t=React.useMemo(()=>makeTranslator(rootCtx,activeLang),[activeLang]);

    const [togglingId,setTogglingId]=React.useState(null);
    const [githubOpen,openGithub]=React.useState(false);
    const [listNotice,setListNotice]=React.useState(null);
    const [stdioPrompt,setStdioPrompt]=React.useState(null);
    const [stdioAck,setStdioAck]=React.useState(false);

    React.useEffect(()=>{
      injectStyles();
      mountedCount+=1;
      void refreshSuiteState();
      return ()=>{mountedCount=Math.max(0,mountedCount-1);};
    },[]);
    React.useEffect(()=>{
      if(view.kind==='list'&&state.pendingTemplateId!==null)publish({pendingTemplateId:null});
    },[view.kind]);

    // Invalidate an open stdio toggle confirmation immediately if the official server list changed underneath.
    React.useEffect(()=>{
      if(stdioPrompt===null)return;
      if(stdioPrompt.item.owner==='official'&&stdioPrompt.expectedRevision!==snap.revision){
        const pending=stdioPrompt;
        setStdioPrompt(null);
        setStdioAck(false);
        const conflictResult={ok:false,conflict:true,text:t('conflictNotice')};
        setListNotice({tone:'warn',conflict:true,text:t('conflictNotice')});
        pending.resolve?.(conflictResult);
      }
    },[stdioPrompt,snap.revision,t]);

    const reconciled=React.useMemo(()=>reconcileConnectors({
      officialServers:snap.officialServers,
      suiteCatalog:snap.suiteCatalog,
      templateBindings:snap.templateBindings,
      templateCatalog:CONNECTOR_TEMPLATES,
      detachedRowIds:snap.detachedRowIds,
    }),[snap.officialServers,snap.suiteCatalog,snap.templateBindings,snap.detachedRowIds]);

    const performToggle=React.useCallback(async(item,nextEnabled,expectedRevision)=>{
      if(!item||togglingId)return {ok:false,conflict:false,text:''};
      setTogglingId(item.id);
      setListNotice(null);
      try{
        if(item.owner==='official'&&connectorsRemote){
          const targetRevision=expectedRevision??snap.revision;
          const res=await connectorsRemote.setServerEnabled(item.id,nextEnabled,targetRevision);
          if(!res||res.ok!==true){
            if(res?.error?.code==='connectors/conflict'){
              const notice={tone:'warn',conflict:true,text:t('conflictNotice')};
              setListNotice(notice);
              return {ok:false,conflict:true,text:notice.text};
            }
            const detail=redactDiagnostic(res?.error?.message??'');
            const text=detail?fill(t('refusedNotice'),{message:detail}):t('loadFailed');
            setListNotice({tone:'err',conflict:false,text});
            return {ok:false,conflict:false,text};
          }
        }else if(item.owner==='bundle'&&item.suiteEntry?.clientSource==='suite'&&suiteRemote&&typeof suiteRemote.setMcpServerEnabled==='function'){
          unwrapRemoteResult(await suiteRemote.setMcpServerEnabled(item.id,nextEnabled));
        }else if((item.owner==='suite-managed'||item.owner==='suite-oauth'||item.owner==='suite-patch')&&suiteRemote&&typeof suiteRemote.updateMcpServer==='function'){
          unwrapRemoteResult(await suiteRemote.updateMcpServer(item.id,{
            name:item.name,
            transport:item.transport,
            enabled:nextEnabled,
          }));
        }else{
          const text=t('readonlyNotice');
          setListNotice({tone:'warn',conflict:false,text});
          return {ok:false,conflict:false,text};
        }
        await refreshSuiteState(true);
        return {ok:true,conflict:false,text:''};
      }catch(err){
        const text=redactDiagnostic(err?.message??err)||t('loadFailed');
        setListNotice({tone:'err',conflict:false,text});
        return {ok:false,conflict:false,text};
      }finally{
        setTogglingId(null);
      }
    },[togglingId,snap.revision,t]);

    const handleToggleItem=React.useCallback((item,nextEnabled)=>{
      if(!item)return Promise.resolve({ok:false,conflict:false,text:''});
      if(nextEnabled&&item.transport==='stdio'){
        return new Promise(resolve=>{
          setStdioAck(false);
          setStdioPrompt({
            item,
            nextEnabled,
            command:summaryOfItem(item)||item.name,
            expectedRevision:snap.revision,
            resolve,
          });
        });
      }
      return performToggle(item,nextEnabled,snap.revision);
    },[performToggle,snap.revision]);

    const cancelStdioPrompt=()=>{
      const pending=stdioPrompt;
      setStdioPrompt(null);
      setStdioAck(false);
      pending?.resolve?.({ok:false,cancelled:true,conflict:false,text:''});
    };

    const confirmStdioEnable=async()=>{
      const pending=stdioPrompt;
      if(!pending||!stdioAck)return;
      setStdioPrompt(null);
      setStdioAck(false);
      if(pending.item.owner==='official'&&pending.expectedRevision!==state.revision){
        const text=t('conflictNotice');
        setListNotice({tone:'warn',conflict:true,text});
        pending.resolve?.({ok:false,conflict:true,text});
        return;
      }
      const result=await performToggle(pending.item,pending.nextEnabled,pending.expectedRevision);
      pending.resolve?.(result);
    };

    const canCreateFromTemplate=snap.suiteAvailable&&snap.templateSnapshotReady&&!snap.templateStoreUnreadable;

    const openTemplateCreate=templateId=>{
      if(!canCreateFromTemplate)return;
      publish({pendingTemplateId:templateId});
      setView({kind:'new'});
    };

    const renderStdioDialog=()=>h(Dialog,{
      open:stdioPrompt!==null,
      onClose:cancelStdioPrompt,
      role:'alertdialog',
      title:t('stdioRiskTitle'),
      description:stdioPrompt?fill(t('stdioRiskBody'),{name:stdioPrompt.item.name,command:stdioPrompt.command}):'',
      closeLabel:t('close'),
      'data-testid':'connector-stdio-risk-dialog',
      footer:h(ActionGroup,{align:'end'},
        h(Button,{variant:'ghost',onClick:cancelStdioPrompt},t('cancel')),
        h(Button,{variant:'primary',disabled:!stdioAck,'data-testid':'connector-stdio-risk-confirm',onClick:()=>void confirmStdioEnable()},t('stdioRiskConfirm')),
      ),
    },
      h(Checkbox,{
        label:t('stdioRiskAck'),
        checked:stdioAck,
        'data-testid':'connector-stdio-risk-ack',
        onChange:event=>setStdioAck(event.target.checked),
      }),
    );

    if(view.kind==='new'||view.kind==='server'){
      const selectedItem=view.kind==='server'
        ?reconciled.allItems.find(entry=>entry.id===view.id)??null
        :null;
      const activeTemplate=view.kind==='new'&&snap.pendingTemplateId
        ?findConnectorTemplate(snap.pendingTemplateId)??null
        :selectedItem?.classification?.template??null;
      return h('div',{className:'omni-ui-tokens omni-ui-stack','data-testid':'suite-connectors-root'},
        h(ConnectorDetailView,{
          t,
          mode:view.kind,
          templateSpec:activeTemplate,
          canCreateFromTemplate,
          item:selectedItem,
          allNames:reconciled.allNames,
          connectorsRemote,
          mcpManagerRemote,
          suiteRemote,
          revision:snap.revision,
          templateRevision:snap.templateRevision,
          purposesSnapshot:snap.purposesSnapshot,
          renderFactorySlot,
          onBack:closeDetail,
          onReload:reloadOfficialStream,
          onRefreshSuite:()=>refreshSuiteState(true),
          onCommitOfficialSave:commitOfficialSave,
          onCommitOfficialDelete:commitOfficialDelete,
          onTemplateWriteResult:applyTemplateWriteResult,
          onPurposeWriteResult:applyPurposeWriteResult,
          onToggleItem:handleToggleItem,
        }),
        renderStdioDialog(),
      );
    }

    const builds=h(Button,{variant:'link',size:'sm','data-testid':'github-builds-open',
      onClick:()=>openGithub(true)},githubEntry(activeLang));
    const renderInstanceRow=(item,options={})=>{
      const badge=statusBadgeFor(t,item.state);
      const sourceKey=options.showSourceBadge?sourceBadgeKeyFor(item.owner):null;
      const tplBadgeKey=options.showTemplateLifecycle?templateLifecycleBadgeKey(item.classification):null;
      const summary=summaryOfItem(item);
      const metaParts=[];
      if(options.metaPrefix)metaParts.push(options.metaPrefix);
      if(typeof item.toolCount==='number'&&item.toolCount>0)metaParts.push(fill(t('toolsCount'),{count:item.toolCount}));
      const oauthAccount=item.owner==='official'&&item.state==='on'&&item.hasOfficialOauth&&typeof renderFactorySlot==='function'
        ?renderFactorySlot('connector.account',{account:'mcp:'+item.name,presentation:'status'})
        :null;
      return h(ListRow,{
        key:item.id,
        title:options.displayTitle??item.name,
        description:summary||options.fallbackDescription||undefined,
        badge:h('span',{className:'omni-ui-badgeRow'},
          h(Badge,{tone:badge.tone},badge.label),
          sourceKey?h(Badge,{tone:'muted'},t(sourceKey)):null,
          item.inherited?h(Badge,{tone:'muted'},t('inheritedBadge')):null,
          tplBadgeKey?h(Badge,{tone:'muted'},t(tplBadgeKey)):null,
        ),
        meta:metaParts.length>0||oauthAccount?h('span',{className:'omni-ui-badgeRow'},
          metaParts.length>0?h('span',null,metaParts.join(' · ')):null,
          oauthAccount,
        ):undefined,
        error:item.state==='failed',
        'data-testid':'connector-row-'+item.name,
        'data-connector-id':item.id,
        'data-connector-section':options.section,
        'data-connector-owner':item.owner,
        actions:h(ActionGroup,{align:'end'},
          options.githubBuilds?builds:null,
          item.toggleable?h(Switch,{
            label:'',
            'aria-label':fill(t('enabledLabel'),{name:item.name}),
            checked:item.state!=='off',
            busy:togglingId===item.id,
            'data-testid':'connector-toggle-'+item.name,
            onChange:event=>void handleToggleItem(item,event.target.checked),
          }):null,
          h(Button,{
            size:'sm',
            variant:'ghost',
            'data-testid':'connector-configure-'+item.name,
            onClick:()=>setView({kind:'server',id:item.id}),
          },t('configure')),
          options.showAddAnother?h(Button,{
            size:'sm',
            variant:'ghost',
            disabled:!canCreateFromTemplate,
            'data-testid':'connector-add-another-'+options.templateId,
            onClick:()=>openTemplateCreate(options.templateId),
          },t('addAnother')):null,
        ),
      });
    };

    const thirdPartyRows=[];
    for(const {spec,instances} of reconciled.templateDirectory){
      const copy=TEMPLATE_COPY[spec.id];
      const brand=copy?t(copy.titleKey):spec.id;
      const desc=copy?t(copy.descKey):spec.url;
      const hasInstances=instances.length>0;
      // In the split workspace each instance already has a row in its own list.
      if(catalog||!hasInstances){
        thirdPartyRows.push(h(ListRow,{
          key:'tpl:'+spec.id,
          title:brand,
          description:desc,
          badge:hasInstances?undefined:h(Badge,{tone:'muted'},t('statusNotConnected')),
          'data-testid':'connector-tpl-'+spec.id,
          'data-connector-section':'third-party',
          actions:h(ActionGroup,{align:'end'},
              spec.id==='github'?builds:null,
            h(Button,{
              size:'sm',
              variant:'primary',
              disabled:!canCreateFromTemplate,
              'data-testid':(hasInstances?'connector-add-another-':'connector-connect-')+spec.id,
              onClick:()=>openTemplateCreate(spec.id),
            },t(hasInstances?'addAnother':'connect')),
          ),
        }));
      }else{
        instances.forEach((item,idx)=>{
          const displayTitle=instances.length===1&&item.name===spec.defaultName
            ?brand
            :brand+' · '+item.name;
          thirdPartyRows.push(renderInstanceRow(item,{
            section:'third-party',
            githubBuilds:spec.id==='github'&&idx===0,
            displayTitle,
            metaPrefix:instances.length===1&&item.name===spec.defaultName?item.name:undefined,
            fallbackDescription:desc,
            showTemplateLifecycle:true,
            showAddAnother:idx===instances.length-1&&spec.status!=='retired',
            templateId:spec.id,
          }));
        });
      }
    }
    if(!catalog)for(const item of reconciled.retiredOrUnknownItems){
      thirdPartyRows.push(renderInstanceRow(item,{
        section:'third-party',
        showTemplateLifecycle:true,
      }));
    }
    // The catalog lists only services the official Connectors list does not show; official rows stay official.
    const otherItems=catalog?reconciled.allItems.filter(item=>item.owner!=='official'):[];

    return h('div',{className:'omni-ui-tokens omni-ui-cardList','data-testid':'suite-connectors-root'},
      snap.officialStatus==='error'?h(Banner,{tone:'err',role:'alert','data-testid':'connectors-load-error'},
        h('div',{className:'omni-ui-stack'},
          h('span',null,t('loadFailed')),
          h(ActionGroup,{align:'start'},
            h(Button,{size:'sm',onClick:reloadOfficialStream},t('retry')),
          ),
        ),
      ):null,
      snap.templateStoreUnreadable?h(Banner,{tone:'warn',role:'status','data-testid':'connectors-tpl-unreadable'},t('templateStoreUnreadable')):null,
      (!snap.suiteAvailable||snap.templateReadFailed)&&!snap.templateStoreUnreadable?h(Banner,{tone:'neutral',role:'status','data-testid':'connectors-tpl-paused'},t('templateCreateDisabledHint')):null,
      listNotice?h(Banner,{tone:listNotice.tone,role:'alert','data-testid':'connectors-list-notice'},
        h('div',{className:'omni-ui-stack'},
          h('span',null,listNotice.text),
          listNotice.conflict?h(ActionGroup,{align:'start'},
            h(Button,{size:'sm',onClick:()=>{setListNotice(null);reloadOfficialStream();}},t('reload')),
          ):null,
        ),
      ):null,
      h(Card,{
        title:t('thirdPartyTitle'),
        description:t('thirdPartyDesc'),
        'data-testid':'connectors-third-party-card',
      },
        !catalog&&snap.officialStatus==='loading'&&snap.officialServers.length===0
          ?h(Skeleton,{lines:3})
          :h('ul',{className:'omni-ui-list omni-ui-list--flush'},thirdPartyRows),
      ),
      catalog
        ?(otherItems.length>0
          ?h(Card,{
            title:t('otherConnectionsTitle'),
            description:t('otherConnectionsDesc'),
            'data-testid':'connectors-other-card',
          },
            h('ul',{className:'omni-ui-list omni-ui-list--flush'},
              otherItems.map(item=>renderInstanceRow(item,{
                section:'custom',
                showSourceBadge:true,
                showTemplateLifecycle:true,
              })),
            ),
          )
          :null)
        :h(Card,{
          title:t('customTitle'),
          description:t('customDesc'),
          'data-testid':'connectors-custom-card',
        },
          snap.officialStatus==='loading'&&snap.officialServers.length===0
            ?h(Skeleton,{lines:3})
            :reconciled.customItems.length===0
              ?h(EmptyState,{
                title:t('customEmptyTitle'),
                description:t('customEmptyDesc'),
                'data-testid':'connectors-custom-empty',
              })
              :h('ul',{className:'omni-ui-list omni-ui-list--flush'},
                reconciled.customItems.map(item=>renderInstanceRow(item,{
                  section:'custom',
                  showSourceBadge:true,
                })),
              ),
        ),
      githubOpen?h(GithubDrawer,{lang:activeLang,remote:suiteRemote,wire:snap.githubGeneration,onClose:()=>openGithub(false)}):null,
      renderStdioDialog(),
    );
  }

  return ()=>{
    disposed=true;
    stopOfficialStream();
    releaseSeat();
    if(typeof catalogSectionsInject==='function')catalogSectionsInject();
    else catalogSectionsInject?.dispose?.();
    if(typeof connectorsInject==='function')connectorsInject();
    else connectorsInject?.dispose?.();
    if(typeof mcpManagerInject==='function')mcpManagerInject();
    else mcpManagerInject?.dispose?.();
    if(typeof suiteInject==='function')suiteInject();
    else suiteInject?.dispose?.();
    if(typeof localeDisposer==='function')localeDisposer();
    else localeDisposer?.dispose?.();
  };
}
