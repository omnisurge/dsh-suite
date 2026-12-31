/**
 * The "Capabilities & Connections" sidebar panel: one whole-page surface with management tabs.
 *
 * Entry and page are one contribution (ADR-023): the sidebar slot supplies the button and its own SVG
 * glyph, and the keyed main slot supplies the page under the same id. The official shell owns the button
 * and the panel switch; this page never calls selectPanel or rewrites panelInfo.
 *
 * Both tabs are independent management surfaces with their own read chain (ADR-025): each keeps its own
 * last-read receipt, busy state, failure fact and last good result, and the state object is created here at
 * registration time so switching tabs never loses or repeats a read. The Host sends machine facts only;
 * every sentence belongs to this Client's dictionaries (AGENTS section 5.10).
 *
 * The MCP tab lists SERVERS, not tools (ADR-025 D4): the 0.1.4/0.1.5 flat tool wall had no reading value at
 * hundreds of model-facing names. A row's identity for editing/removing is the Loader/patch rowId; a public
 * tool name is never parsed back into (serverName, rawName) (ADR-024 correction 2).
 *
 * remote.omnisurgeSkillsMcp (plus remote.omnisurgeSsh and remote.omnisurgeSuiteDev for Suite-level toggles)
 * are Cordis services, not fields: each is read only inside the inject scope that declares it. Registration
 * never waits for the handle, so a Host that is unreachable, still starting, or failed to mount its generated
 * Remote still leaves the user a page that names the reason (AGENTS 5.8).
 */
import * as React from 'react';
import {IconButton,PageHead,SectionTabs,injectStyles,showConfirm} from '@omnisurge/dsh-ui';
import {CLIENT_ACTION_TIMEOUT_MS,CLIENT_READ_TIMEOUT_MS,RemoteTimeoutError,boundedRemoteCall} from '../remote-timeout.js';
import {assertRemoteEnvelope} from '../shared/client-remote.js';
import {clock,codeOf,failure,reason,refusalKind} from './client-format.js';
import {MCP_OAUTH_REQUEST_TIMEOUT_MS,mcpOauthCall} from './oauth-control.js';
import {en,zh,skillsEn,skillsZh} from './locale.js';
import {SkillsTab} from './skills-tab.js';
import {ToolsTab} from './tools-tab.js';
import {SshTab} from './ssh-tab.js';
import {registerCapabilityOnContext} from '../suite/capability-overview.js';

export {MCP_OAUTH_REQUEST_TIMEOUT_MS,mcpOauthCall};

/** Sidebar id and main-panel key are the same value: the shell dispatches one by the other. */
export const TOOLS_PANEL_ID='omnisurge-skills-mcp';
export const TOOLS_LOCALE_NS='omnisurge.tools';
/** The 0.1.3 skills dictionary keeps its namespace and its exact 34 keys; the tab still reads from it. */
export const SKILLS_LOCALE_NS='omnisurge.skills';
/** Cordis service name provided by the Capabilities & Connections host for extensible tabs (ADR-151 D3). */
export const TOOLS_TAB_SERVICE='omnisurgeToolsTab';

/** ADR-162: the retired MCP tab id is a transparent alias for the tools tab, never a second page. */
const LEGACY_TAB_IDS=Object.freeze({mcp:'tools'});
export const canonicalToolsTabId=id=>typeof id==='string'&&LEGACY_TAB_IDS[id]!==undefined?LEGACY_TAB_IDS[id]:id;
/** One slot lookup for both the canonical id and the legacy alias a live window may still carry. */
const slotOfPanel=(panel,tab)=>panel[tab]??(tab==='tools'?panel.mcp:undefined);

const h=React.createElement;
const NAMESPACE_INJECT=['remote','remote.omnisurgeSkillsMcp'];
const SSH_NAMESPACE_INJECT=['remote','remote.omnisurgeSsh'];
const SUITE_NAMESPACE_INJECT=['remote','remote.omnisurgeSuiteDev'];
const SKILLS_METHOD='listSkills';
const MCP_METHOD='listMcpServers';
const MCP_PURPOSES_METHOD='readMcpPurposes';
const SSH_METHOD='listSshConnections';
const SSH_METHODS=new Set(['listSshConnections','saveSshConnection','testSshConnection','trustSshHostKey','setSshAgentAccess','deleteSshConnection']);
const SUITE_METHODS=new Set(['ptcSdkDedupStatus','setPtcSdkDedup','skillCacheBridgeStatus','setSkillCacheBridge']);
const SIDEBAR_SLOT='sidebar.panellist';
const MAIN_SLOT='main';

const BUILTIN_TOOLS_TABS=Object.freeze([
  Object.freeze({
    id:'skills',
    order:10,
    label:t=>t('tabSkills'),
    unsavedText:t=>t('unsavedSkillsText'),
    render:({t,tSkills,panel,start,mutate,onDirtyChange})=>h(SkillsTab,{t,skillsT:tSkills,panel:panel.skills,start:()=>start('skills'),mutate,onDirtyChange}),
  }),
  Object.freeze({
    id:'tools',
    order:20,
    label:t=>t('tabTools'),
    render:({t,panel,start,mutate,navigation})=>h(ToolsTab,{t,panel:slotOfPanel(panel,'tools'),start:()=>start('tools'),mutate,navigation}),
  }),
  Object.freeze({
    id:'ssh',
    order:30,
    label:t=>t('tabSsh'),
    unsavedText:t=>t('sshUnsavedText'),
    render:({t,panel,start,mutate,onDirtyChange})=>h(SshTab,{t,panel:panel.ssh,start:()=>start('ssh'),mutate,onDirtyChange}),
  }),
]);

/**
 * Create a context-scoped `omnisurgeToolsTab` registry owned by one `applyToolsPanel(ctx)` instance.
 * Zero global state; sibling plugins register tabs via `ctx.inject(['omnisurgeToolsTab'], ...)`.
 */
export function createToolsTabRegistry(){
  let revision=0;
  let disposed=false;
  let nextSeq=0;
  const listeners=new Set();
  const tabs=new Map();

  const notify=()=>{
    revision+=1;
    for(const listener of [...listeners]){
      try{listener();}catch{/* Isolate subscriber render errors. */}
    }
  };

  const service={
    registerTab(tabSpec){
      if(disposed||!tabSpec||typeof tabSpec.id!=='string'||tabSpec.id.length===0||typeof tabSpec.render!=='function'){
        return ()=>{};
      }
      const record={tab:tabSpec,seq:nextSeq++};
      tabs.set(tabSpec.id,record);
      notify();
      let cleaned=false;
      return ()=>{
        if(cleaned)return;
        cleaned=true;
        if(tabs.get(tabSpec.id)===record){
          tabs.delete(tabSpec.id);
          notify();
        }
      };
    },
  };

  return {
    service,
    subscribe(listener){
      if(typeof listener!=='function')return ()=>{};
      listeners.add(listener);
      return ()=>{listeners.delete(listener);};
    },
    getRevision(){return revision;},
    list(){
      if(disposed||tabs.size===0)return [];
      return [...tabs.values()]
        .sort((a,b)=>(a.tab.order??1000)-(b.tab.order??1000)||a.seq-b.seq)
        .map(record=>record.tab);
    },
    clear(){
      disposed=true;
      tabs.clear();
      notify();
      listeners.clear();
    },
  };
}

/** Register a tab into the nearest Cordis `omnisurgeToolsTab` service with automatic disposal. */
export function registerToolsTabOnContext(ctx,tabSpec){
  if(typeof ctx?.inject!=='function')return ()=>{};
  const scope=ctx.inject([TOOLS_TAB_SERVICE],inner=>{
    const svc=typeof inner?.get==='function'?inner.get(TOOLS_TAB_SERVICE):inner?.[TOOLS_TAB_SERVICE];
    if(!svc||typeof svc.registerTab!=='function')return undefined;
    return svc.registerTab(tabSpec);
  });
  return ()=>{if(typeof scope?.dispose==='function')scope.dispose();};
}

export function ToolsPanelIcon({size=18,active=false}){
  return h('svg',{
    xmlns:'http://www.w3.org/2000/svg',
    viewBox:'0 0 24 24',
    width:size,
    height:size,
    fill:'none',
    stroke:'currentColor',
    strokeWidth:active?2.2:1.8,
    strokeLinecap:'round',
    strokeLinejoin:'round',
    'aria-hidden':'true',
    focusable:'false',
    'data-testid':'tools-icon',
    'data-active':active?'true':'false',
  },
  h('path',{key:'spark',d:'M9 3.2l1.1 2.9 2.9 1.1-2.9 1.1L9 11.2 7.9 8.3 5 7.2l2.9-1.1z'}),
  h('rect',{key:'socket',x:12.2,y:10.2,width:7.6,height:6.4,rx:1.6}),
  h('path',{key:'prongs',d:'M14.4 16.6v2.2M17.6 16.6v2.2'}),
  h('path',{key:'cable',d:'M20 13.4h1.6'}));
}

/** No reader face (a headless fixture mounted the page without its contribution): render and name it. */
const DETACHED_ISSUE={kind:'namespace',raw:'SUITE_NAMESPACE_MISSING tools panel (the page was mounted without its reader)'};
const DETACHED={tab:'skills',skills:{data:null,complete:null,lastRead:null,phase:'idle',started:true,issue:DETACHED_ISSUE},tools:{data:null,purposes:null,purposesIssue:DETACHED_ISSUE,lastRead:null,phase:'idle',started:true,issue:DETACHED_ISSUE},ssh:{data:null,lastRead:null,phase:'idle',started:true,issue:DETACHED_ISSUE}};
const noopSubscribe=()=>()=>{};
const zeroRevision=()=>0;

/** The whole page: one head, extensible registered tabs, and each tab's own read chain. */
export function ToolsPanel(props){
  const t=typeof props.t==='function'?props.t:key=>typeof en[key]==='string'?en[key]:key;
  const tSkills=typeof props.tSkills==='function'?props.tSkills:key=>typeof skillsEn[key]==='string'?skillsEn[key]:key;
  const panel=props.panel??DETACHED;
  const subscribe=typeof props.subscribe==='function'?props.subscribe:noopSubscribe;
  const getRevision=typeof props.getRevision==='function'?props.getRevision:zeroRevision;
  const start=typeof props.start==='function'?props.start:()=>undefined;
  const notify=typeof props.notify==='function'?props.notify:()=>undefined;
  const mutate=typeof props.mutate==='function'?props.mutate:async()=>{throw failure('namespace','SUITE_MUTATE_MISSING the page was mounted without its writer');};
  const tabRegistry=props.tabRegistry??null;
  const subscribeTabs=tabRegistry&&typeof tabRegistry.subscribe==='function'?tabRegistry.subscribe:noopSubscribe;
  const getTabsRevision=tabRegistry&&typeof tabRegistry.getRevision==='function'?tabRegistry.getRevision:zeroRevision;
  const navigationSource=props.navigation;
  const navigation=typeof navigationSource==='function'?(navigationSource()??null):(navigationSource??null);
  // The registration-time state object is the only store: switching tabs re-renders, it never re-reads.
  React.useSyncExternalStore(subscribe,getRevision,getRevision);
  React.useSyncExternalStore(subscribeTabs,getTabsRevision,getTabsRevision);
  const sshEnabled=props.sshEnabled!==false;
  const rawTabs=tabRegistry&&typeof tabRegistry.list==='function'?tabRegistry.list():BUILTIN_TOOLS_TABS;
  const tabs=sshEnabled?rawTabs:rawTabs.filter(item=>item.id!=='ssh');
  const requestedTab=canonicalToolsTabId(panel.tab);
  const activeTab=tabs.find(item=>item.id===requestedTab)??tabs[0]??null;
  const tab=activeTab?.id??'skills';
  const dirtyRef=React.useRef(false);
  const confirmRef=React.useRef(null);
  const handleDirtyChange=React.useCallback(dirty=>{dirtyRef.current=dirty===true;},[]);
  React.useEffect(()=>()=>{if(confirmRef.current!==null){confirmRef.current.close();confirmRef.current=null;}},[]);
  // "This tab already ran its first read" is this page's own fact, keyed by tab: it must not depend on the identity
  // of the slot object the Host/registration store owns, and it must survive switching tabs (this component stays
  // mounted while the tab content swaps). The slot keeps its own started flag for the store's readers.
  const firstReadRef=React.useRef({skills:false,tools:false,ssh:false});
  React.useEffect(()=>{
    // A window that still carries the retired id (or a pre-upgrade fixture) is adopted in place: the
    // canonical id is written back once and the legacy slot is read, so no state is lost and nothing blanks.
    if(requestedTab!==panel.tab){
      panel.tab=requestedTab;
      notify();
    }
    const slot=slotOfPanel(panel,tab);
    if(slot&&(firstReadRef.current[tab]!==true||slot.started===false)){
      firstReadRef.current[tab]=true;
      slot.started=true;
      start(tab);
    }else if(!slot&&activeTab&&typeof activeTab.onActivate==='function'&&firstReadRef.current[tab]!==true){
      firstReadRef.current[tab]=true;
      activeTab.onActivate();
    }
  },[tab,panel,start,activeTab,requestedTab,notify]);
  const leave=proceed=>{
    if(dirtyRef.current===true){
      if(confirmRef.current!==null)confirmRef.current.close();
      confirmRef.current=showConfirm({
        title:t('unsavedTitle'),
        text:typeof activeTab?.unsavedText==='function'?activeTab.unsavedText(t):t('unsavedSkillsText'),
        cancelLabel:t('keepEditing'),
        confirmLabel:t('discardChanges'),
        tone:'danger',
        onCancel:()=>{confirmRef.current=null;},
        onConfirm:()=>{
          confirmRef.current=null;
          dirtyRef.current=false;
          proceed();
        },
      });
      return;
    }
    proceed();
  };
  const select=nextId=>{
    const next=canonicalToolsTabId(nextId);
    if(panel.tab!==next)leave(()=>{panel.tab=next;notify();});
  };
  const page=React.useRef(null);
  const [dockMode,setMode]=React.useState(null);
  const dock=props.getDock?.();
  const requestLeave=React.useRef(leave);
  React.useLayoutEffect(()=>{requestLeave.current=leave;});
  React.useLayoutEffect(()=>dock?.attachPanel({
    id:TOOLS_PANEL_ID,element:page.current,setMode,
    requestLeave:proceed=>requestLeave.current(proceed),
  }),[dock]);
  const tabOptions=tabs.map(item=>({
    id:item.id,
    label:typeof item.label==='function'?item.label(t):String(item.label??item.id),
    ...(item.badge!==undefined?{badge:typeof item.badge==='function'?item.badge(t):item.badge}:{}),
  }));
  // A main-panel page root, not the settings column: .omni-ui-page fills the panel and carries the page
  // padding (.omni-ui is the 760px settings bar width — using it here is what shifted 0.1.4's content).
  return h('div',{ref:page,className:'omni-ui-tokens omni-ui-page','data-testid':'tools-panel','data-quick-dock':dockMode},
    h(PageHead,{title:t('title'),description:t('intro'),windowDrag:true,'data-testid':'skills-page-head'}),
    h('div',{className:'omni-ui-pageInner','data-testid':'tools-panel-inner'},
      h(SectionTabs,{value:tab,ariaLabel:t('tabsLabel'),panelIdPrefix:'tools',options:tabOptions,onChange:select}),
      h('div',{role:'tabpanel',id:'tools-panel-'+tab,'aria-labelledby':'tools-tab-'+tab,className:'omni-ui-stack'},
        activeTab?activeTab.render({t,tSkills,panel,start,mutate,onDirtyChange:handleDirtyChange,navigation}):null)));
}

/**
 * Owns the two dictionaries, the token sheet, the Remote handle, one state object with both read chains,
 * and the sidebar + main registrations.
 *
 * Expected call (the Suite Client entry owns the mounting decision):
 *   applyToolsPanel(ctx,{mountError:()=>mountFailureOrNull})
 * with a context that declares slots and locale.
 */
export function applyToolsPanel(ctx,options={}){
  const mountError=typeof options.mountError==='function'?options.mountError:()=>null;
  const mountFact=()=>{
    try{
      const value=mountError();
      if(typeof value!=='string'||value.length===0)return null;
      return value;
    }catch(issue){return String(issue&&issue.message?issue.message:issue);}
  };

  ctx.effect(()=>ctx.locale.register(TOOLS_LOCALE_NS,{en,zh}),'omnisurge: tools locale dictionaries');
  ctx.effect(()=>ctx.locale.register(SKILLS_LOCALE_NS,{en:skillsEn,zh:skillsZh}),'omnisurge: skills locale dictionaries');
  ctx.effect(()=>{injectStyles();},'omnisurge: skills-mcp ui token sheet');

  const LIVENESS_BACKOFF_MS=[250,500,1000,2000];
  const disposeHandle=handle=>{
    if(typeof handle==='function')handle();
    else if(handle&&typeof handle.dispose==='function')handle.dispose();
  };
  const watchHostLiveness=(readStream,onActiveChange)=>{
    let stopped=false,streamAbort=null,activeStream=null,retryTimer=null,retryAttempt=0;
    const stopStream=()=>{
      if(retryTimer!==null){clearTimeout(retryTimer);retryTimer=null;}
      if(streamAbort){streamAbort.abort();streamAbort=null;}
      if(activeStream){
        try{activeStream.dispose?.();}catch{/* Ignore stream cleanup errors */}
        activeStream=null;
      }
    };
    const scheduleReconnect=()=>{
      if(stopped||retryTimer!==null)return;
      const delay=LIVENESS_BACKOFF_MS[Math.min(retryAttempt,LIVENESS_BACKOFF_MS.length-1)];
      retryAttempt+=1;
      retryTimer=setTimeout(()=>{retryTimer=null;if(!stopped)start();},delay);
      retryTimer?.unref?.();
    };
    const start=()=>{
      stopStream();
      if(stopped)return;
      const ctrl=new AbortController();
      streamAbort=ctrl;
      let stream;
      try{stream=readStream(ctrl.signal);activeStream=stream;}
      catch{onActiveChange(false);scheduleReconnect();return;}
      (async()=>{
        try{
          for await(const frame of stream){
            if(stopped||ctrl.signal.aborted||streamAbort!==ctrl)return;
            if(frame&&frame.active===true){retryAttempt=0;onActiveChange(true);}
            else onActiveChange(false);
          }
        }catch{
          // Stream ended or Host row disabled; withdraw surface and retry while mounted.
        }finally{
          if(activeStream===stream){
            try{stream.dispose?.();}catch{/* Ignore stream cleanup errors */}
            activeStream=null;
          }
          if(streamAbort===ctrl){
            onActiveChange(false);
            streamAbort=null;
            if(!stopped)scheduleReconnect();
          }
        }
      })();
    };
    const stopReset=typeof ctx.on==='function'?ctx.on('connection/reset',()=>{
      if(!stopped){retryAttempt=0;start();}
    }):undefined;
    start();
    return ()=>{
      stopped=true;
      stopReset?.();
      stopStream();
    };
  };

  // One state object created at registration, handed to the page through inject: the tab, each tab's last
  // good result, receipt, busy phase and failure fact. Switching tabs reads nothing; returning to a tab
  // reuses what this object already holds, and disabling its owning Host row resets that tab's cache.
  let disposed=false,revision=0;
  const listeners=new Set();
  const tabControllers=new Map([['skills',new Set()],['tools',new Set()],['ssh',new Set()]]);
  const queuedReads=new Set();
  const freshSkillsSlot=()=>({data:null,complete:null,lastRead:null,phase:'idle',started:false,issue:null});
  const freshToolsSlot=()=>({data:null,purposes:null,purposesIssue:null,lastRead:null,phase:'idle',started:false,issue:null});
  const freshSshSlot=()=>({data:null,lastRead:null,phase:'idle',started:false,issue:null});
  const panel={
    tab:'skills',
    skills:{data:null,complete:null,lastRead:null,phase:'idle',started:false,issue:null},
    tools:{data:null,purposes:null,purposesIssue:null,lastRead:null,phase:'idle',started:false,issue:null},
    ssh:{data:null,lastRead:null,phase:'idle',started:false,issue:null},
  };
  const subscribe=listener=>{listeners.add(listener);return()=>{listeners.delete(listener);};};
  const getRevision=()=>revision;
  const notify=()=>{revision+=1;for(const listener of [...listeners])listener();};
  const abortTabReads=tab=>{
    tab=canonicalToolsTabId(tab);
    queuedReads.delete(tab);
    const set=tabControllers.get(tab);
    if(!set)return;
    for(const controller of set)controller.abort();
    set.clear();
  };
  const resetTabState=tab=>{
    tab=canonicalToolsTabId(tab);
    abortTabReads(tab);
    if(tab==='skills')Object.assign(panel.skills,freshSkillsSlot());
    else if(tab==='tools'){
      const slot=slotOfPanel(panel,'tools');
      if(slot)Object.assign(slot,freshToolsSlot());
    }
    else if(tab==='ssh')Object.assign(panel.ssh,freshSshSlot());
  };

  // The namespaced Remote is a service, not a field: it may be read only from a context that declares it.
  const wire={namespace:null};
  const sshWire={namespace:null};
  const suiteWire={namespace:null};
  let toolsLivenessTracked=false,toolsActive=true;
  let sshLivenessTracked=false,sshActive=true;
  let toolsUiHandles=null;
  let sshUiHandles=null;

  const tabRegistry=createToolsTabRegistry();
  ctx.provide?.(TOOLS_TAB_SERVICE,tabRegistry.service);
  const t=ctx.locale.bind(TOOLS_LOCALE_NS);
  const tSkills=ctx.locale.bind(SKILLS_LOCALE_NS);

  // One unary call: the documented RemoteResult envelope is the only answer shape. The three transport
  // facts stay distinct -- not mounted, carrier/owned-Remote failure, unreadable answer -- and a Host
  // refusal keeps its machine code for the raw disclosure instead of becoming prose.
  const callInternal=async(method,args,signal,timeoutMs=CLIENT_ACTION_TIMEOUT_MS)=>{
    const isSsh=SSH_METHODS.has(method);
    const isSuite=SUITE_METHODS.has(method);
    if(isSsh&&sshLivenessTracked&&!sshActive){
      throw failure('namespace','SUITE_NAMESPACE_MISSING '+method+' (omnisurge-ssh Host row is disabled)');
    }
    if(!isSsh&&!isSuite&&toolsLivenessTracked&&!toolsActive){
      throw failure('namespace','SUITE_NAMESPACE_MISSING '+method+' (omnisurge-skills-mcp Host row is disabled)');
    }
    const namespace=isSsh?sshWire.namespace:isSuite?suiteWire.namespace:wire.namespace;
    if(!namespace||typeof namespace[method]!=='function'){
      const mount=mountFact();
      const message='SUITE_NAMESPACE_MISSING '+method+(mount!==null?' (owned Remote mount failed: '+mount+')':' (the Host namespace is not mounted in this window)');
      throw failure(mount===null?'namespace':'mount',message);
    }
    let result;
    try{result=await boundedRemoteCall(namespace,method,args,{timeoutMs,code:'SUITE_REMOTE_TIMEOUT',message:'SUITE_REMOTE_TIMEOUT '+method,signal});}
    catch(issue){
      if(issue instanceof RemoteTimeoutError)throw failure('timeout','SUITE_REMOTE_TIMEOUT '+method+' '+issue.code,'SUITE_REMOTE_TIMEOUT');
      throw failure('refused','SUITE_CARRIER_FAILED '+method+' \u2192 '+reason(issue));
    }
    return assertRemoteEnvelope(result,method,{
      onInvalid:()=>failure('answer','SUITE_RESULT_INVALID '+method+' did not answer a RemoteResult envelope'),
      onRefused:error=>{
        const code=codeOf(error);
        const refused=failure(code===null?'refused':refusalKind(code),'SUITE_HOST_REFUSED '+method+' \u2192 '+reason(error),code===null?undefined:code);
        // Machine-readable refusal details (RemoteError.details) stay structured for the sentence layer; the raw
        // disclosure keeps the Host's own diagnostic string.
        if(error&&error.details!==undefined&&error.details!==null)refused.details=error.details;
        return refused;
      },
    });
  };
  // Writes keep their natural duration: a restart or a profile mutation may legitimately outlive the read
  // budget. Only the page's reads (and the OAuth control plane) are bounded (P2-17).
  const call=(method,...args)=>callInternal(method,args,undefined,0);
  const readSkills=async signal=>{
    const value=await callInternal(SKILLS_METHOD,[{}],signal,CLIENT_READ_TIMEOUT_MS);
    if(!value||typeof value!=='object'||!Array.isArray(value.skills))throw failure('answer','SUITE_RESULT_INVALID '+SKILLS_METHOD+' answered without a skills array');
    const roots=value.roots!==null&&typeof value.roots==='object'?value.roots:{};
    return {skills:value.skills,complete:value.complete===true,roots:{
      ...(typeof roots.user==='string'&&roots.user.length>0?{user:roots.user}:{}),
      ...(typeof roots.project==='string'&&roots.project.length>0?{project:roots.project}:{}),
    }};
  };
  const readMcpServers=async signal=>{
    const value=await callInternal(MCP_METHOD,[],signal,CLIENT_READ_TIMEOUT_MS);
    if(!value||typeof value!=='object'||!Array.isArray(value.servers))throw failure('answer','SUITE_RESULT_INVALID '+MCP_METHOD+' answered without a servers array');
    const issue=value.issue&&typeof value.issue==='object'&&typeof value.issue.code==='string'
      ?{code:value.issue.code,raw:typeof value.issue.raw==='string'?value.issue.raw:''}
      :null;
    return {servers:value.servers,reload:value.reload==='live'?'live':'manual',authority:value.authority==='official'?'official':'unsupported',issue};
  };
  const readMcpPurposes=async signal=>{
    const value=await callInternal(MCP_PURPOSES_METHOD,[],signal,CLIENT_READ_TIMEOUT_MS);
    if(!value||typeof value!=='object'||typeof value.routing!=='boolean'||!Number.isFinite(value.revision)||!value.purposes||typeof value.purposes!=='object')throw failure('answer','SUITE_RESULT_INVALID '+MCP_PURPOSES_METHOD+' answered without a purpose snapshot');
    return {
      routing:value.routing,
      revision:value.revision,
      purposes:value.purposes,
      servers:Array.isArray(value.servers)?value.servers:[],
      unreadable:value.unreadable&&typeof value.unreadable==='object'?value.unreadable:null,
    };
  };
  /** One user-triggered MCP read: the server list and the purpose snapshot are independent facts, so a purpose
   * read that is refused keeps the list (and vice versa) instead of blanking the whole tab. */
  const readToolsTab=async signal=>{
    const servers=await readMcpServers(signal);
    try{return {servers,purposes:await readMcpPurposes(signal),purposesIssue:null};}
    catch(failed){return {servers,purposes:null,purposesIssue:failed&&failed.failure?failed.failure:{kind:'refused',raw:String(failed&&failed.message?failed.message:failed)}};}
  };
  const readSshConnections=async signal=>{
    const value=await callInternal(SSH_METHOD,[],signal,CLIENT_READ_TIMEOUT_MS);
    if(!value||typeof value!=='object'||!Array.isArray(value.connections))throw failure('answer','SUITE_RESULT_INVALID '+SSH_METHOD+' answered without a connections array');
    return {
      available:value.available!==false,
      code:typeof value.code==='string'?value.code:null,
      connections:value.connections,
    };
  };

  /** One user-visible read chain per tab: in place, coalescing concurrent invalidations cleanly. */
  const read=tab=>{
    tab=canonicalToolsTabId(tab);
    const slot=slotOfPanel(panel,tab);
    if(disposed||slot===undefined)return;
    if(tab==='ssh'&&sshLivenessTracked&&!sshActive)return;
    if((tab==='skills'||tab==='tools')&&toolsLivenessTracked&&!toolsActive)return;
    if(slot.phase==='loading'){queuedReads.add(tab);return;}
    queuedReads.delete(tab);
    slot.started=true;
    slot.phase='loading';
    notify();
    const controller=new AbortController();
    const bucket=tabControllers.get(tab);
    bucket?.add(controller);
    const settle=()=>{bucket?.delete(controller);};
    const pending=tab==='skills'?readSkills(controller.signal):tab==='tools'?readToolsTab(controller.signal):readSshConnections(controller.signal);
    pending.then(value=>{
      settle();
      if(disposed||controller.signal.aborted)return;
      if(tab==='skills'){slot.data={skills:value.skills,roots:value.roots};slot.complete=value.complete;}
      else if(tab==='tools'){
        slot.data={servers:value.servers.servers,reload:value.servers.reload,authority:value.servers.authority,issue:value.servers.issue};
        slot.purposes=value.purposes;
        slot.purposesIssue=value.purposesIssue;
      }else{
        slot.data=value;
      }
      slot.issue=null;
      slot.lastRead=clock();
      slot.phase='idle';
      notify();
      if(!disposed&&queuedReads.delete(tab))read(tab);
    },failed=>{
      settle();
      if(disposed||controller.signal.aborted)return;
      slot.issue=failed&&failed.failure?failed.failure:{kind:'refused',raw:String(failed&&failed.message?failed.message:failed)};
      slot.phase='idle';
      notify();
      if(!disposed&&queuedReads.delete(tab))read(tab);
    });
  };

  // The official plugin navigation is optional: a fixture or a window that did not mount it must still get a
  // page, and the tools tab then explains where Connectors live instead of offering a dead button.
  let pluginNavigation=null;
  let dock=null;
  ctx.inject(['omnisurgeQuickDock'],inner=>{
    dock=inner.omnisurgeQuickDock;
    notify();
    return()=>{dock=null;notify();};
  });
  const face={panel,subscribe,getRevision,start:read,notify,tSkills,mutate:call,tabRegistry,navigation:()=>pluginNavigation,getDock:()=>dock};
  const TOOLS_TABS=BUILTIN_TOOLS_TABS.filter(item=>item.id!=='ssh');
  const SSH_TAB=BUILTIN_TOOLS_TABS.find(item=>item.id==='ssh');

  const disposeToolsUi=()=>{
    if(!toolsUiHandles)return;
    const handles=toolsUiHandles;
    toolsUiHandles=null;
    for(const handle of handles)disposeHandle(handle);
  };
  const mountToolsUi=()=>{
    if(disposed||toolsUiHandles)return;
    // One page entry and one sidebar cell under the same id; the shell owns the switch between them.
    toolsUiHandles=[
      ...TOOLS_TABS.map(tabSpec=>tabRegistry.service.registerTab(tabSpec)),
      registerCapabilityOnContext(ctx,{id:'skills-mcp',order:20,titleKey:'capToolsTitle',entryKey:'capToolsEntry',badgeKey:'capBadgeReady',tone:'ok'}),
      ctx.slots.inject(MAIN_SLOT,()=>ctx.slots.register({
        name:MAIN_SLOT,
        key:TOOLS_PANEL_ID,
        locale:TOOLS_LOCALE_NS,
        inject:()=>face,
      },ToolsPanel)),
      ctx.slots.inject(SIDEBAR_SLOT,()=>ctx.slots.register({
        name:SIDEBAR_SLOT,
        id:TOOLS_PANEL_ID,
        order:5,
        label:()=>t('nav'),
        locale:TOOLS_LOCALE_NS,
      },ToolsPanelIcon)),
      ctx.slots.inject('omnisurge.dock.panels',()=>ctx.slots.register({
        name:'omnisurge.dock.panels',id:TOOLS_PANEL_ID,order:5,label:()=>t('nav'),locale:TOOLS_LOCALE_NS,
      },({openPanel})=>h(IconButton,{size:'rail',title:t('nav'),'aria-label':t('nav'),
        'data-testid':'suite-dock-tools',onClick:()=>openPanel(TOOLS_PANEL_ID)},h(ToolsPanelIcon)))),
    ];
  };
  const setToolsActive=next=>{
    const wasActive=toolsActive;
    toolsActive=next===true;
    if(toolsActive){
      mountToolsUi();
    }else{
      disposeToolsUi();
      resetTabState('skills');
      resetTabState('tools');
      if(wasActive)notify();
    }
  };

  const disposeSshUi=()=>{
    if(!sshUiHandles)return;
    const handles=sshUiHandles;
    sshUiHandles=null;
    for(const handle of handles)disposeHandle(handle);
  };
  const mountSshUi=()=>{
    if(disposed||sshUiHandles)return;
    sshUiHandles=[
      ...(SSH_TAB?[tabRegistry.service.registerTab(SSH_TAB)]:[]),
      registerCapabilityOnContext(ctx,{id:'ssh',order:40,titleKey:'capSshTitle',entryKey:'capSshEntry',badgeKey:'capBadgeReady',tone:'ok'}),
    ];
  };
  const setSshActive=next=>{
    const wasActive=sshActive;
    sshActive=next===true;
    if(sshActive){
      mountSshUi();
    }else{
      disposeSshUi();
      resetTabState('ssh');
      if(panel.tab==='ssh')panel.tab='skills';
      if(wasActive)notify();
    }
  };

  // Mount by default when running without a live Host stream (headless/stub fixtures); once a namespace
  // exposing followSkillsMcpState / followSshState attaches, that stream becomes authoritative.
  mountToolsUi();
  mountSshUi();

  ctx.effect(()=>{
    let stopWatch=null;
    const scoped=ctx.inject(NAMESPACE_INJECT,inner=>{
      const ns=inner.remote.omnisurgeSkillsMcp??null;
      wire.namespace=ns;
      if(ns&&typeof ns.followSkillsMcpState==='function'){
        toolsLivenessTracked=true;
        setToolsActive(false);
        stopWatch=watchHostLiveness(signal=>ns.followSkillsMcpState(signal),setToolsActive);
      }
      return()=>{
        if(stopWatch){stopWatch();stopWatch=null;}
        wire.namespace=null;
        if(toolsLivenessTracked)setToolsActive(false);
      };
    });
    return()=>{
      if(stopWatch){stopWatch();stopWatch=null;}
      wire.namespace=null;
      void scoped.dispose();
    };
  },'omnisurge: hold the tools Remote namespace while the Host serves it');
  ctx.effect(()=>{
    let stopWatch=null;
    const scoped=ctx.inject(SSH_NAMESPACE_INJECT,inner=>{
      const ns=inner.remote.omnisurgeSsh??null;
      sshWire.namespace=ns;
      if(ns&&typeof ns.followSshState==='function'){
        sshLivenessTracked=true;
        setSshActive(false);
        stopWatch=watchHostLiveness(signal=>ns.followSshState(signal),setSshActive);
      }
      return()=>{
        if(stopWatch){stopWatch();stopWatch=null;}
        sshWire.namespace=null;
        if(sshLivenessTracked)setSshActive(false);
      };
    });
    return()=>{
      if(stopWatch){stopWatch();stopWatch=null;}
      sshWire.namespace=null;
      void scoped.dispose();
    };
  },'omnisurge: hold the ssh Remote namespace while the Host serves it');
  ctx.effect(()=>{
    const scoped=ctx.inject(SUITE_NAMESPACE_INJECT,inner=>{
      suiteWire.namespace=inner.remote.omnisurgeSuiteDev;
      return()=>{suiteWire.namespace=null;};
    });
    return()=>{suiteWire.namespace=null;void scoped.dispose();};
  },'omnisurge: hold the suite Remote namespace for Suite-level toggles while the Host serves it');
  // The official plugin page is the Connectors entry point. It is an optional seam: when this window does
  // not mount it, the tools tab names the path instead of inventing a second server management surface.
  ctx.effect(()=>{
    if(typeof ctx.inject!=='function')return undefined;
    const scoped=ctx.inject(['pluginNavigation'],inner=>{
      pluginNavigation=inner?.pluginNavigation??null;
      return()=>{pluginNavigation=null;};
    });
    return()=>{
      pluginNavigation=null;
      if(typeof scoped==='function')scoped();
      else void scoped?.dispose?.();
    };
  },'omnisurge: hold the official plugin navigation while the Host serves it');
  // Owner-level cancellation: a disabled or unloaded component stops its in-flight reads and keeps no timer.
  ctx.effect(()=>()=>{
    disposed=true;
    disposeToolsUi();
    disposeSshUi();
    tabRegistry.clear();
    for(const tab of tabControllers.keys())abortTabReads(tab);
    queuedReads.clear();
    listeners.clear();
  },'omnisurge: release the skills-mcp panel state');
}
