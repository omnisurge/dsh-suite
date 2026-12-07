import * as React from 'react';
import {Badge,Button,showToast} from '@omnisurge/dsh-ui';
import {SECRET_TAB_ID,SECRET_TAB_KIND,sanitizeSecretDisplayText} from '../secret-input-types.js';
import {fillTemplate} from '../shared/client-copy.js';
import {createRemoteCaller} from '../shared/client-remote.js';
import {en,SECRET_LOCALE_NS,zh} from './locale.js';
import {SecretInputPanel} from './panel.js';

export const SECRET_INPUT_CAPABILITY=Object.freeze({
 id:'secret-input',
 order:50,
 titleKey:'capSecretInputTitle',
 entryKey:'capSecretInputEntry',
 badgeKey:'capBadgeReady',
 tone:'ok',
});

const h=React.createElement;
const STREAM_RETRY_MS=500;
const OPEN_RETRY_DELAYS_MS=[0,16,48,120,250];
const TOAST_KIND='omnisurge-secret-pending';
const ACTION_TOAST_DURATION_MS=8000;
const STATUS_TOAST_DURATION_MS=3500;

function createObservableState(initial){
 let current=initial;
 const listeners=new Set();
 return {
  getSnapshot:()=>current,
  subscribe(listener){
   listeners.add(listener);
   return ()=>{listeners.delete(listener);};
  },
  set(next){
   current=next;
   for(const listener of [...listeners]){
    try{listener();}catch{/* Ignore isolated subscriber errors */}
   }
  },
 };
}

function normalizeRequests(raw){
 if(!Array.isArray(raw))return [];
 return raw.filter(item=>item&&typeof item==='object'&&typeof item.requestId==='string'&&typeof item.sessionId==='string');
}

function remoteErrorCode(issue){
 const msg=String(issue?.message??issue??'');
 const bracket=/\[([A-Z0-9_]+)\]/u.exec(msg);
 if(bracket)return bracket[1];
 if(msg.includes('SUITE_NAMESPACE_MISSING')||msg.includes('SUITE_READ_TIMEOUT'))return 'REMOTE_UNAVAILABLE';
 return 'REMOTE_FAILED';
}

/**
 * ADR-136 Client entrypoint: registers right-sidebar tab, recovery dock, cross-session reminder toast,
 * session list badge, and Host Remote stream/mutation wiring.
 */
export function applySecretInputClient(ctx){
 ctx.effect(()=>ctx.locale.register(SECRET_LOCALE_NS,{en,zh}),'omnisurge: secret input locale');

 const bindT=typeof ctx.locale?.bind==='function'?ctx.locale.bind(SECRET_LOCALE_NS):null;
 const tr=(key,params)=>{
  const raw=bindT?bindT(key):zh[key];
  const text=typeof raw==='string'&&raw.length>0&&raw!==key?raw:(zh[key]??key);
  return params?fillTemplate(text,params):text;
 };

 const store=createObservableState({
  requests:[],
  remoteReady:false,
  visibleSessions:new Set(),
 });

 let remoteNamespace=null;
 const wire={
  get namespace(){return remoteNamespace;},
 };
 const callRemote=createRemoteCaller(wire,{timeoutMs:15000});

 const notifiedRequestIds=new Set();
 const pendingOpenSessions=new Set();
 const openRetryTimers=new Map();
 const sessionsWithRequests=new Set();
 const activeToasts=new Set();
 let disposed=false;
 let streamAbort=null;
 let activeStreamHandle=null;
 let retryTimer=null;

 const trackToast=handle=>{
  if(!handle)return;
  activeToasts.add(handle);
 };

 const publish=patch=>{
  const prev=store.getSnapshot();
  store.set({...prev,...patch});
 };

 const pendingForSession=(requests,sessionId)=>{
  if(!sessionId)return [];
  return requests.filter(req=>req.sessionId===sessionId);
 };

 const openSecretTab=sessionId=>{
  if(disposed||!sessionId)return;
  const sidebarRight=ctx.sidebarRight;
  if(!sidebarRight)return;
  if(typeof sidebarRight.openTabIn==='function'){
   sidebarRight.openTabIn(sessionId,SECRET_TAB_KIND,{revealIfOpened:true});
   return;
  }
  const mounted=sidebarRight.mounted?.getSnapshot?.();
  if(mounted===sessionId&&typeof sidebarRight.openTab==='function'){
   sidebarRight.openTab(SECRET_TAB_KIND,{revealIfOpened:true});
  }
 };

 const clearOpenRetry=sessionId=>{
  const timer=openRetryTimers.get(sessionId);
  if(timer!==undefined){
   clearTimeout(timer);
   openRetryTimers.delete(sessionId);
  }
 };

 const clearAllOpenRetries=()=>{
  for(const timer of openRetryTimers.values()){
   clearTimeout(timer);
  }
  openRetryTimers.clear();
 };

 const hasOpenSecretTab=sessionId=>{
  if(!sessionId)return false;
  if(store.getSnapshot().visibleSessions.has(sessionId))return true;
  const tabs=ctx.sidebarRight?.tabsIn?.(sessionId);
  if(!Array.isArray(tabs))return false;
  return tabs.some(tab=>tab&&tab.kind===SECRET_TAB_KIND);
 };

 const schedulePendingOpen=(sessionId,attempt=0)=>{
  if(disposed||!sessionId||!pendingOpenSessions.has(sessionId))return;
  if(pendingForSession(store.getSnapshot().requests,sessionId).length===0){
   pendingOpenSessions.delete(sessionId);
   clearOpenRetry(sessionId);
   return;
  }
  if(ctx.sidebarRight?.mounted?.getSnapshot?.()!==sessionId){
   clearOpenRetry(sessionId);
   return;
  }
  clearOpenRetry(sessionId);
  const delay=OPEN_RETRY_DELAYS_MS[attempt];
  if(typeof delay!=='number'){
   pendingOpenSessions.delete(sessionId);
   return;
  }
  const timer=setTimeout(()=>{
   openRetryTimers.delete(sessionId);
   if(disposed||!pendingOpenSessions.has(sessionId))return;
   if(pendingForSession(store.getSnapshot().requests,sessionId).length===0){
    pendingOpenSessions.delete(sessionId);
    return;
   }
   if(ctx.sidebarRight?.mounted?.getSnapshot?.()!==sessionId)return;
   openSecretTab(sessionId);
   if(typeof ctx.sidebarRight?.tabsIn!=='function'||hasOpenSecretTab(sessionId)){
    pendingOpenSessions.delete(sessionId);
    return;
   }
   schedulePendingOpen(sessionId,attempt+1);
  },delay);
  openRetryTimers.set(sessionId,timer);
 };

 const closeSessionSecretTabs=sessionId=>{
  if(!sessionId)return;
  const sidebarRight=ctx.sidebarRight;
  if(!sidebarRight)return;
  if(typeof sidebarRight.tabsIn==='function'&&typeof sidebarRight.closeIn==='function'){
   const tabs=sidebarRight.tabsIn(sessionId)??[];
   for(const tab of tabs){
    if(tab&&tab.kind===SECRET_TAB_KIND&&typeof tab.id==='string'){
     try{sidebarRight.closeIn(sessionId,tab.id);}catch{/* Ignore close failures when tab already removed */}
    }
   }
  }
 };

 const notifyCrossSession=(req)=>{
  const safeTitle=sanitizeSecretDisplayText(req.title,48)||tr('tabTitle');
  const workspace=typeof ctx.get==='function'?ctx.get('uiWorkspace'):undefined;
  const canNavigate=typeof workspace?.openSession==='function';
  trackToast(showToast({
   kind:TOAST_KIND,
   tone:'warn',
   text:tr('toastCrossSession',{title:safeTitle}),
   durationMs:ACTION_TOAST_DURATION_MS,
   closeLabel:tr('closeToast'),
   ...(canNavigate?{
    action:{
     label:tr('toastCrossAction'),
     run:()=>{
      try{workspace.openSession(req.sessionId);}catch{/* Ignore navigation failures */}
     },
    },
   }:{}),
  }));
 };

 const reconcileSnapshot=(rawRequests)=>{
  const nextRequests=normalizeRequests(rawRequests);
  const prevRequests=store.getSnapshot().requests;
  const activeIds=new Set(nextRequests.map(req=>req.requestId));
  const activeSessions=new Set(nextRequests.map(req=>req.sessionId));

  for(const id of [...notifiedRequestIds]){
   if(!activeIds.has(id))notifiedRequestIds.delete(id);
  }
  for(const sid of [...pendingOpenSessions]){
   if(!activeSessions.has(sid)){
    pendingOpenSessions.delete(sid);
    clearOpenRetry(sid);
   }
  }
  for(const req of prevRequests){
   sessionsWithRequests.add(req.sessionId);
  }
  for(const req of nextRequests){
   sessionsWithRequests.add(req.sessionId);
  }

  publish({requests:nextRequests});

  // Close the tab automatically when a session that had active secret prompts reaches 0 pending.
  for(const sid of [...sessionsWithRequests]){
   if(!activeSessions.has(sid)){
    sessionsWithRequests.delete(sid);
    clearOpenRetry(sid);
    closeSessionSecretTabs(sid);
   }
  }

  const mountedSession=ctx.sidebarRight?.mounted?.getSnapshot?.();
  for(const req of nextRequests){
   if(notifiedRequestIds.has(req.requestId))continue;
   notifiedRequestIds.add(req.requestId);
   if(mountedSession===req.sessionId){
    openSecretTab(req.sessionId);
    if(typeof ctx.sidebarRight?.tabsIn==='function'&&!hasOpenSecretTab(req.sessionId)){
     pendingOpenSessions.add(req.sessionId);
     schedulePendingOpen(req.sessionId,0);
    }else{
     pendingOpenSessions.delete(req.sessionId);
     clearOpenRetry(req.sessionId);
    }
   }else{
    pendingOpenSessions.add(req.sessionId);
    notifyCrossSession(req);
   }
  }
 };

 const setTabVisible=(sessionId,visible)=>{
  if(!sessionId)return;
  const prev=store.getSnapshot().visibleSessions;
  const has=prev.has(sessionId);
  if(visible===has)return;
  const next=new Set(prev);
  if(visible)next.add(sessionId);
  else next.delete(sessionId);
  publish({visibleSessions:next});
 };

 let surfaces=null;
 const withdraw=()=>{
  if(!surfaces)return;
  reconcileSnapshot([]);
  for(const sid of store.getSnapshot().visibleSessions)closeSessionSecretTabs(sid);
  publish({remoteReady:false,visibleSessions:new Set()});
  for(const stop of surfaces.reverse())stop();
  surfaces=null;
  for(const handle of activeToasts)handle.close?.();
  activeToasts.clear();
 };
 const stopStream=()=>{
  withdraw();
  if(retryTimer!==null){
   clearTimeout(retryTimer);
   retryTimer=null;
  }
  if(streamAbort){
   streamAbort.abort();
   streamAbort=null;
  }
  if(activeStreamHandle){
   try{activeStreamHandle.dispose?.();}catch{/* Ignore stream dispose failures */}
   activeStreamHandle=null;
  }
 };

 const scheduleReconnect=()=>{
  if(disposed||!remoteNamespace||typeof remoteNamespace.followSecretRequests!=='function')return;
  if(retryTimer!==null)return;
  retryTimer=setTimeout(()=>{
   retryTimer=null;
   if(!disposed&&remoteNamespace)startStream();
  },STREAM_RETRY_MS);
 };

 const startStream=()=>{
  stopStream();
  if(disposed||!remoteNamespace||typeof remoteNamespace.followSecretRequests!=='function')return;
  const ctrl=new AbortController();
  streamAbort=ctrl;
  let stream;
  try{
   stream=remoteNamespace.followSecretRequests(ctrl.signal);
   activeStreamHandle=stream;
  }catch{
   scheduleReconnect();
   return;
  }
  (async()=>{
   try{
    for await(const frame of stream){
     if(disposed||ctrl.signal.aborted||streamAbort!==ctrl)return;
     if(frame&&frame.type==='snapshot'){
      if(!surfaces){surfaces=mountSurfaces();publish({remoteReady:true});}
      reconcileSnapshot(frame.requests);
     }
    }
   }catch{
    // Stream disconnected; retry below while mounted.
   }finally{
    if(activeStreamHandle===stream){
     try{stream.dispose?.();}catch{/* Ignore stream cleanup errors */}
     activeStreamHandle=null;
    }
    if(streamAbort===ctrl){
     withdraw();
     streamAbort=null;
     if(!disposed&&remoteNamespace)scheduleReconnect();
    }
   }
  })();
 };

 // Follow mounted session switches to auto-open any queued prompt that arrived while away.
 const stopMountedWatch=ctx.sidebarRight?.mounted?.subscribe?.(()=>{
  const mounted=ctx.sidebarRight.mounted.getSnapshot();
  if(typeof mounted!=='string'||!pendingOpenSessions.has(mounted))return;
  const snapshot=store.getSnapshot();
  if(pendingForSession(snapshot.requests,mounted).length===0){
   pendingOpenSessions.delete(mounted);
   clearOpenRetry(mounted);
   return;
  }
  queueMicrotask(()=>{
   if(disposed||!pendingOpenSessions.has(mounted))return;
   if(ctx.sidebarRight?.mounted?.getSnapshot?.()!==mounted)return;
   if(pendingForSession(store.getSnapshot().requests,mounted).length===0){
    pendingOpenSessions.delete(mounted);
    clearOpenRetry(mounted);
    return;
   }
   openSecretTab(mounted);
   if(typeof ctx.sidebarRight?.tabsIn!=='function'||hasOpenSecretTab(mounted)){
    pendingOpenSessions.delete(mounted);
    clearOpenRetry(mounted);
   }else{
    schedulePendingOpen(mounted,0);
   }
  });
 });

 ctx.effect(()=>{
  return ()=>{
   disposed=true;
   stopStream();
   clearAllOpenRetries();
   stopMountedWatch?.();
   for(const handle of activeToasts){
    try{handle.close?.();}catch{/* Ignore toast cleanup errors */}
   }
   activeToasts.clear();
  };
 },'omnisurge: secret input controller cleanup');

 // Scoped Remote namespace inject so we never trigger Cordis's undeclared-namespace trap.
 ctx.effect(()=>{
  const innerDisposer=ctx.inject(['remote','remote.omnisurgeSecretInput'],inner=>{
   remoteNamespace=inner.remote.omnisurgeSecretInput;
   startStream();
   const stopReset=typeof ctx.on==='function'?ctx.on('connection/reset',()=>{
    if(!disposed&&remoteNamespace)startStream();
   }):undefined;
   return ()=>{
    stopReset?.();
    remoteNamespace=null;
    stopStream();
   };
  });
  return ()=>{
   if(typeof innerDisposer==='function')innerDisposer();
   else innerDisposer?.dispose?.();
  };
 },'omnisurge: secret input remote stream');


 const submitHandler=async payload=>{
  try{
   const result=await callRemote('submitSecretRequest',payload);
   if(result&&result.ok){
    trackToast(showToast({
     kind:TOAST_KIND+'-result',
     tone:'ok',
     text:tr('toastSubmitted'),
     durationMs:STATUS_TOAST_DURATION_MS,
     closeLabel:tr('closeToast'),
    }));
   }
   return result;
  }catch(issue){
   const code=remoteErrorCode(issue);
   return {ok:false,requestId:payload.requestId,code,message:String(issue?.message??issue)};
  }
 };

 const rejectHandler=async requestId=>{
  try{
   const result=await callRemote('rejectSecretRequest',{requestId});
   if(result&&result.ok){
    trackToast(showToast({
     kind:TOAST_KIND+'-result',
     tone:'neutral',
     text:tr('toastRejected'),
     durationMs:STATUS_TOAST_DURATION_MS,
     closeLabel:tr('closeToast'),
    }));
   }
   return result;
  }catch(issue){
   const code=remoteErrorCode(issue);
   return {ok:false,requestId,code,message:String(issue?.message??issue)};
  }
 };

 const inspectRefHandler=async ref=>{
  try{
   return await callRemote('inspectSecretCredentialRef',ref);
  }catch{
   return null;
  }
 };

 function SecretTabBody(props){
  const snap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  const tabInfo=typeof props.useTabInfo==='function'?props.useTabInfo():null;
  const sessionId=props.sessionId;
  const isVisible=tabInfo?(tabInfo.tab?.visible!==false):true;

  React.useEffect(()=>{
   if(!sessionId)return undefined;
   setTabVisible(sessionId,isVisible);
   return ()=>{
    setTabVisible(sessionId,false);
   };
  },[sessionId,isVisible]);

  const queue=pendingForSession(snap.requests,sessionId);
  const current=queue[0]??null;
  const prevCountRef=React.useRef(queue.length);

  React.useEffect(()=>{
   if(!snap.remoteReady)return;
   const prev=prevCountRef.current;
   prevCountRef.current=queue.length;
   if(prev>0&&queue.length===0){
    const closeFn=tabInfo?.tab?.actions?.close;
    if(typeof closeFn==='function'){
     try{closeFn();}catch{/* Ignore close failures when tab already removed */}
    }else if(sessionId){
     closeSessionSecretTabs(sessionId);
    }
   }
  },[queue.length,snap.remoteReady,sessionId,tabInfo]);

  return h(SecretInputPanel,{
   request:current,
   queueLength:queue.length,
   remoteReady:snap.remoteReady,
   t:props.t,
   onSubmit:submitHandler,
   onReject:rejectHandler,
   onInspectRef:inspectRefHandler,
  });
 }

 function SecretTabTitle(props){
  const snap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  const count=pendingForSession(snap.requests,props.sessionId).length;
  const slotTr=key=>typeof props.t==='function'?props.t(key):tr(key);
  return h('span',{className:'omni-ui-tabTitleChip','data-testid':'secret-tab-title'},
   count>0&&h('span',{className:'omni-ui-tabTitleDot','aria-hidden':'true'}),
   h('span',null,slotTr('tabTitle')),
  );
 }

 function SecretRecoveryDock(props){
  const snap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  const [rejecting,setRejecting]=React.useState(false);
  const mountedRef=React.useRef(true);
  React.useEffect(()=>{
   mountedRef.current=true;
   return ()=>{mountedRef.current=false;};
  },[]);
  const sessionId=props.sessionId;
  const queue=pendingForSession(snap.requests,sessionId);
  React.useEffect(()=>{
   if(!sessionId||!pendingOpenSessions.has(sessionId))return;
   if(queue.length===0||snap.visibleSessions.has(sessionId))return;
   schedulePendingOpen(sessionId,0);
  },[sessionId,queue.length,snap.visibleSessions]);
  if(queue.length===0||snap.visibleSessions.has(sessionId)){
   return null;
  }
  const active=queue[0];
  const rawTitle=sanitizeSecretDisplayText(active.title,48)||tr('tabTitle');
  const slotTr=(key,params)=>{
   const raw=typeof props.t==='function'?props.t(key):tr(key);
   const text=typeof raw==='string'&&raw.length>0&&raw!==key?raw:tr(key);
   return params?fillTemplate(text,params):text;
  };
  const label=queue.length>1
   ?slotTr('dockText',{title:rawTitle})+slotTr('dockDismissedSuffix',{count:queue.length})
   :slotTr('dockSingleText',{title:rawTitle});

  const handleDockReject=async()=>{
   if(rejecting||!snap.remoteReady)return;
   setRejecting(true);
   try{
    await rejectHandler(active.requestId);
   }finally{
    if(mountedRef.current)setRejecting(false);
   }
  };

  return h('div',{className:'omni-ui-secretDock','data-testid':'secret-input-dock'},
   h('div',{className:'omni-ui-secretDockLead'},
    h('span',{className:'omni-ui-secretDockIcon','aria-hidden':'true'},String(queue.length)),
    h('span',{className:'omni-ui-secretDockText'},label),
   ),
   h('div',{className:'omni-ui-secretDockActions'},
    h(Button,{
     variant:'primary',
     size:'sm',
     disabled:rejecting,
     'data-testid':'secret-dock-open-btn',
     onClick:()=>openSecretTab(sessionId),
    },slotTr('dockOpenBtn')),
    h(Button,{
     variant:'danger-ghost',
     size:'sm',
     busy:rejecting,
     disabled:rejecting||!snap.remoteReady,
     'data-testid':'secret-dock-reject-btn',
     onClick:()=>void handleDockReject(),
    },slotTr('dockRejectBtn')),
   ),
  );
 }

 function SecretSessionRowTrailing(props){
  const snap=React.useSyncExternalStore(store.subscribe,store.getSnapshot,store.getSnapshot);
  const sessionId=props.sessionId;
  if(!sessionId||pendingForSession(snap.requests,sessionId).length===0){
   return null;
  }
  const slotTr=key=>typeof props.t==='function'?props.t(key):tr(key);
  return h(Badge,{tone:'warn','data-testid':'secret-row-badge-'+sessionId},slotTr('rowBadge'));
 }

 function mountSurfaces(){
  return [ctx.sidebarRightTabs.register({id:SECRET_TAB_ID,kind:SECRET_TAB_KIND,priority:'extension',title:()=>tr('tabTitle')}),
   ctx.slots.inject('sidebar.right.pane.tab',()=>ctx.slots.register({name:'sidebar.right.pane.tab',key:SECRET_TAB_ID,locale:SECRET_LOCALE_NS,inject:sessionId=>({sessionId})},SecretTabBody)),
   ctx.slots.inject('sidebar.right.pane.tab.title',()=>ctx.slots.register({name:'sidebar.right.pane.tab.title',key:SECRET_TAB_ID,locale:SECRET_LOCALE_NS,inject:sessionId=>({sessionId})},SecretTabTitle)),
   ctx.slots.inject('conversation.input.dock',()=>ctx.slots.register({name:'conversation.input.dock',id:'omnisurge-secret-dock',order:5,locale:SECRET_LOCALE_NS,inject:sessionId=>({sessionId})},SecretRecoveryDock)),
   ctx.slots.inject('sidebar.session.row.trailing',()=>ctx.slots.register({name:'sidebar.session.row.trailing',id:'omnisurge-secret-badge',order:10,locale:SECRET_LOCALE_NS},SecretSessionRowTrailing)),
  ];
 }
}
