/**
 * Tools management tab for the Capabilities & Connections panel (ADR-162).
 *
 * ADR-162 splits server configuration from global tool governance: this tab owns ONLY the global policy
 * (session purpose switch, progressive disclosure mode/threshold, code-mode type dedup) plus a read-only
 * view of the sources that contribute tools. Adding, editing, enabling, authorizing and per-server notes
 * belong to Connectors; the retired MCP tab's forms are gone, and the one action here navigates there.
 *
 * The Host sends machine facts only; every sentence is chosen here (AGENTS 5.10). The source-list read
 * chain lives in ./client.js; disclosure and PTC snapshots are independent facts read through the same
 * bounded `mutate` caller, so one refused read never blanks the other. A failed or unreadable governance
 * fact hides its controls (fail-closed) and names the reason with a redacted diagnostic.
 */
import * as React from 'react';
import {ActionGroup,Badge,Banner,Button,CapsuleSwitch,Card,EmptyState,Field,ListRow,NumberInput,StatusLine,Switch,showToast} from '@omnisurge/dsh-ui';
import {fillTemplate as fill} from '../shared/client-copy.js';
import {DiagnosticDisclosure} from '../shared/DiagnosticDisclosure.js';
import {MCP_STATE_KEYS,MCP_STATE_TONES,codeOf,mcpPurposeRefreshable,mcpPurposeSentence,mcpSentence,mcpSourceKey,mutationRaw} from './client-format.js';

const h=React.createElement;
const MCP_PURPOSES_METHOD='readMcpPurposes';
const MCP_ROUTING_WRITE='setMcpRouting';
const MCP_DISCLOSURE_READ='readMcpDisclosure';
const MCP_DISCLOSURE_CONFIG='setMcpDisclosureConfig';
const PTC_SDK_DEDUP_READ='ptcSdkDedupStatus';
const PTC_SDK_DEDUP_SET='setPtcSdkDedup';
const MCP_DISCLOSURE_MIN=1;
const MCP_DISCLOSURE_MAX=200;
const MCP_DISCLOSURE_DEFAULT_THRESHOLD=15;
const SERVER_POLICIES=new Set(['default','always-visible','on-demand']);

const redactRaw=raw=>{
  const text=String(raw??'').trim();
  if(text.length===0)return '';
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/giu,'$1[REDACTED]')
    .replace(/([?&](?:token|code|secret|key|api_key|access_token|refresh_token|password)=)[^&\s]+/giu,'$1[REDACTED]')
    .replace(/\b(token|secret|api[_-]?key|password|authorization)\s*[:=]\s*(['"]?)[^\s,'";]+\2/giu,'$1=$2[REDACTED]$2')
    .replace(/(?:\/Users\/|\/home\/)[^/\s]+/gu,'~')
    .slice(0,1200);
};
const isUnsupportedError=failed=>{
  if(!failed||typeof failed!=='object')return false;
  if(failed.failure&&failed.failure.kind==='namespace')return true;
  if(failed.failure&&failed.failure.kind==='mount')return true;
  const code=String(codeOf(failed)??failed.failure?.code??'');
  const message=String(failed.message??failed.failure?.raw??'');
  return /SUITE_NAMESPACE_MISSING|Unexpected mutate|METHOD_NOT_FOUND|UNKNOWN_METHOD|NOT_IMPLEMENTED|not a function|not implemented/iu.test(code+' '+message);
};
const isConflictError=failed=>{
  if(!failed||typeof failed!=='object')return false;
  const code=String(codeOf(failed)??failed.failure?.code??'');
  const message=String(failed.message??failed.failure?.raw??'');
  return /conflict|stale|revision|mismatch|cas/iu.test(code+' '+message);
};
const isDisclosureSnapshot=value=>Boolean(value&&typeof value==='object'&&!Array.isArray(value)&&(value.unreadable!==undefined&&value.unreadable!==null||(typeof value.mode==='string'&&Number.isFinite(value.revision))));
const normalizeDisclosureSnapshot=(value,fallbackSummary=null)=>({
  schema:Number.isFinite(value?.schema)?value.schema:1,
  mode:value?.mode==='always'||value?.mode==='off'?value.mode:'auto',
  threshold:Number.isFinite(value?.threshold)?value.threshold:MCP_DISCLOSURE_DEFAULT_THRESHOLD,
  servers:value?.servers&&typeof value.servers==='object'&&!Array.isArray(value.servers)?value.servers:{},
  revision:Number.isFinite(value?.revision)?value.revision:0,
  summary:value?.summary&&typeof value.summary==='object'?value.summary:fallbackSummary,
  unreadable:value?.unreadable??null,
});
const policyOf=(disclosure,serverName)=>{
  const raw=disclosure&&disclosure.servers&&typeof disclosure.servers[serverName]==='string'?disclosure.servers[serverName]:'default';
  return SERVER_POLICIES.has(raw)?raw:'default';
};
const policyLabelKey=policy=>policy==='always-visible'?'mcpDisclosureServerAlways':policy==='on-demand'?'mcpDisclosureServerOnDemand':'mcpDisclosureServerDefault';
const policyTone=policy=>policy==='always-visible'?'ok':policy==='on-demand'?'warn':'muted';

/**
 * The tools management tab. Two cards only (ADR-162): global governance, then a read-only source list.
 * It renders no server form, no Drawer, no enable switch, no OAuth card and no purpose editor: those
 * live in the Connectors detail view, and duplicating them here is exactly what ADR-162 retires.
 */
export function ToolsTab(props){
  const t=props.t;
  const slot=props.panel??{};
  const start=typeof props.start==='function'?props.start:()=>undefined;
  const mutate=props.mutate;
  const catalog=slot.data??null;
  const servers=catalog!==null&&Array.isArray(catalog.servers)?catalog.servers:[];
  const busy=slot.phase==='loading';
  const catalogIssue=catalog!==null&&catalog.issue&&typeof catalog.issue==='object'?catalog.issue:null;
  const failureIssue=slot.issue??(catalogIssue!==null?{kind:'catalog-unreadable',raw:catalogIssue.raw}:null);
  const sentence=mcpSentence(t,failureIssue??null);
  const mountedRef=React.useRef(true);
  const [purposeSnapshot,setPurposeSnapshot]=React.useState(null);
  const purposeSnapshotRef=React.useRef(null);
  const [routingBusy,setRoutingBusy]=React.useState(false);
  const [routingIssue,setRoutingIssue]=React.useState(null);
  // undefined: no routing write error; null: an error not tied to a revision (clears on the next
  // snapshot); number: the snapshot revision the error was reported against.
  const routingIssueRef=React.useRef(undefined);
  const [disclosureSnapshot,setDisclosureSnapshot]=React.useState(null);
  const disclosureRef=React.useRef(null);
  const disclosureGenRef=React.useRef(0);
  // Writes and reads must not share a generation: a read that starts while a write is in flight bumps the
  // read generation, and the failure of that write still owes the user a receipt (ADR-162 D2).
  const disclosureWriteRef=React.useRef(0);
  const disclosureReadRef=React.useRef(null);
  const [thresholdDraft,setThresholdDraftState]=React.useState(String(MCP_DISCLOSURE_DEFAULT_THRESHOLD));
  const thresholdDraftRef=React.useRef(String(MCP_DISCLOSURE_DEFAULT_THRESHOLD));
  const setThresholdDraft=value=>{thresholdDraftRef.current=value;setThresholdDraftState(value);};
  const [disclosureBusy,setDisclosureBusy]=React.useState(null);
  const [disclosureIssue,setDisclosureIssue]=React.useState(null);
  const [ptcDedupStatus,setPtcDedupStatus]=React.useState(null);
  const [ptcDedupBusy,setPtcDedupBusy]=React.useState(false);
  const [ptcDedupIssue,setPtcDedupIssue]=React.useState(null);
  const ptcReadRef=React.useRef(null);
  const topErrorRef=React.useRef(null);
  React.useEffect(()=>()=>{mountedRef.current=false;disclosureGenRef.current+=1;},[]);

  const applyDisclosureSnapshot=(value,fallbackSummary=null,{forceDraft=false}={})=>{
    const next=normalizeDisclosureSnapshot(value,fallbackSummary);
    const previous=disclosureRef.current;
    disclosureRef.current=next;
    setDisclosureSnapshot(next);
    // The threshold box belongs to the user while it holds an unsaved edit: a background read must not erase
    // what they typed. A read that answers their own write (conflict re-read, post-save refresh) may replace it,
    // and a draft that still matches the snapshot it came from is just that snapshot's projection.
    if(next.unreadable===null&&(forceDraft||previous===null||thresholdDraftRef.current===String(previous.threshold))){
      setThresholdDraft(String(next.threshold));
    }
    return next;
  };
  const loadDisclosure=async({clearIssue=true,forceDraft=false}={})=>{
    if(disclosureReadRef.current!==null)return disclosureReadRef.current;
    const gen=++disclosureGenRef.current;
    const run=(async()=>{
      try{
        const raw=await mutate(MCP_DISCLOSURE_READ);
        if(!mountedRef.current||gen!==disclosureGenRef.current)return null;
        if(!isDisclosureSnapshot(raw)){
          disclosureRef.current=null;
          setDisclosureSnapshot(null);
          if(clearIssue)setDisclosureIssue(null);
          return null;
        }
        const next=applyDisclosureSnapshot(raw,null,{forceDraft});
        if(clearIssue)setDisclosureIssue(null);
        return next;
      }catch(failed){
        if(!mountedRef.current||gen!==disclosureGenRef.current)return null;
        if(isUnsupportedError(failed)){
          disclosureRef.current=null;
          setDisclosureSnapshot(null);
          if(clearIssue)setDisclosureIssue(null);
          return null;
        }
        setDisclosureIssue({sentence:t('mcpDisclosureReadFailed'),raw:redactRaw(mutationRaw(failed))});
        return null;
      }
    })().finally(()=>{disclosureReadRef.current=null;});
    disclosureReadRef.current=run;
    return run;
  };
  const loadPtcDedup=async()=>{
    if(ptcReadRef.current!==null)return ptcReadRef.current;
    const run=(async()=>{
      try{
        const raw=await mutate(PTC_SDK_DEDUP_READ);
        if(!mountedRef.current)return;
        if(raw&&typeof raw==='object'&&raw.available!==false){
          setPtcDedupStatus(raw);
          setPtcDedupIssue(null);
        }else{
          setPtcDedupStatus(null);
        }
      }catch(failed){
        if(!mountedRef.current)return;
        if(isUnsupportedError(failed)){
          setPtcDedupStatus(null);
          return;
        }
        setPtcDedupIssue({sentence:t('ptcSdkDedupReadFailed'),raw:redactRaw(mutationRaw(failed))});
      }
    })().finally(()=>{ptcReadRef.current=null;});
    ptcReadRef.current=run;
    return run;
  };
  const ready=catalog!==null||slot.issue!==null||slot.purposesIssue!==null;
  // One governance read per settled tab read: waiting for `phase` to leave loading keeps the initial
  // activation and every refresh to exactly one disclosure/PTC read, never two racing ones.
  React.useEffect(()=>{
    if(!ready||slot.phase==='loading')return;
    void loadDisclosure();
    void loadPtcDedup();
  },[ready,slot.phase,slot.lastRead,catalog]);
  React.useEffect(()=>{
    const answered=slot.purposes===undefined?null:slot.purposes;
    if(answered!==purposeSnapshotRef.current){
      purposeSnapshotRef.current=answered;
      setPurposeSnapshot(answered);
      if(routingIssueRef.current!==undefined&&(routingIssueRef.current===null||answered===null||answered.revision!==routingIssueRef.current)){
        routingIssueRef.current=undefined;
        setRoutingIssue(null);
      }
    }
  },[slot.purposes]);

  const notifyTopFailure=sentenceText=>{
    showToast({
      text:sentenceText,
      kind:'tools-inline-error',
      tone:'danger',
      closeLabel:t('closeToast'),
      action:{
        label:t('viewDetails'),
        run:()=>{
          const reduced=typeof window!=='undefined'&&typeof window.matchMedia==='function'&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;
          topErrorRef.current?.scrollIntoView?.({behavior:reduced?'auto':'smooth',block:'center'});
        },
      },
    });
  };
  const applyPurposeFacts=value=>{
    if(!value||typeof value!=='object')return;
    const current=purposeSnapshotRef.current;
    const next={
      routing:value.routing===true,
      revision:Number.isFinite(value.revision)?value.revision:(current!==null?current.revision:0),
      purposes:value.purposes&&typeof value.purposes==='object'?value.purposes:{},
      servers:current!==null&&Array.isArray(current.servers)?current.servers:[],
      unreadable:null,
    };
    purposeSnapshotRef.current=next;
    setPurposeSnapshot(next);
  };
  const reloadPurposes=async()=>{
    try{
      const value=await mutate(MCP_PURPOSES_METHOD);
      if(!value||typeof value!=='object'||typeof value.routing!=='boolean'||!Number.isFinite(value.revision)){
        throw Object.assign(new Error('SUITE_RESULT_INVALID '+MCP_PURPOSES_METHOD),{failure:{kind:'answer',raw:'SUITE_RESULT_INVALID '+MCP_PURPOSES_METHOD}});
      }
      purposeSnapshotRef.current=value;
      setPurposeSnapshot(value);
    }catch(failed){
      routingIssueRef.current=null;
      setRoutingIssue({sentence:t('mcpPurposeReadFailed'),raw:redactRaw(mutationRaw(failed))});
    }
  };
  const purposes=purposeSnapshot??slot.purposes??null;
  const purposesIssue=slot.purposesIssue??null;
  const purposesUnreadable=purposes!==null&&purposes.unreadable!==null&&purposes.unreadable!==undefined;
  const saveRouting=async next=>{
    if(purposes===null||purposesUnreadable||routingBusy)return;
    setRoutingBusy(true);setRoutingIssue(null);routingIssueRef.current=undefined;
    try{
      const value=await mutate(MCP_ROUTING_WRITE,{routing:next===true,expectedRevision:purposes.revision});
      applyPurposeFacts(value);
      showToast({text:t('mcpRoutingSaved'),kind:'tools-routing',tone:'ok',closeLabel:t('closeToast')});
    }catch(failed){
      const refreshable=mcpPurposeRefreshable(failed);
      if(refreshable)await reloadPurposes();
      if(mountedRef.current){
        // A conflict was already answered by the reload above: record the revision the notice is about, so
        // that reload does not erase the notice and a later, different snapshot does.
        routingIssueRef.current=refreshable&&purposeSnapshotRef.current!==null?purposeSnapshotRef.current.revision:null;
        setRoutingIssue({sentence:mcpPurposeSentence(t,failed),raw:redactRaw(mutationRaw(failed))});
        notifyTopFailure(mcpPurposeSentence(t,failed));
      }
    }finally{
      if(mountedRef.current)setRoutingBusy(false);
    }
  };
  const refreshDisclosureAfterWrite=async(gen,minRevision,writeFacts)=>{
    try{
      const fresh=await mutate(MCP_DISCLOSURE_READ);
      if(!mountedRef.current||gen!==disclosureGenRef.current||!isDisclosureSnapshot(fresh))return;
      if(fresh.unreadable!==undefined&&fresh.unreadable!==null){
        applyDisclosureSnapshot(fresh);
        return;
      }
      if(Number.isFinite(fresh.revision)&&fresh.revision>=minRevision){
        applyDisclosureSnapshot(fresh);
      }else if(fresh.summary&&typeof fresh.summary==='object'){
        applyDisclosureSnapshot({...writeFacts,summary:fresh.summary});
      }
    }catch{
      // Best-effort summary refresh after a committed write; keep the committed write facts.
    }
  };
  const handleDisclosureFailure=async failed=>{
    const conflict=isConflictError(failed);
    const sentenceText=conflict?t('mcpDisclosureConflict'):t('mcpDisclosureSaveFailed');
    if(conflict)await loadDisclosure({clearIssue:false,forceDraft:true});
    if(!mountedRef.current)return;
    setDisclosureIssue({sentence:sentenceText,raw:redactRaw(mutationRaw(failed))});
    notifyTopFailure(sentenceText);
  };
  const disclosure=disclosureSnapshot;
  const disclosureUnreadable=disclosure!==null&&disclosure.unreadable!==null&&disclosure.unreadable!==undefined;
  const disclosureReadable=disclosure!==null&&!disclosureUnreadable;
  const saveDisclosureConfig=async patch=>{
    const current=disclosureRef.current??disclosure;
    if(current===null||disclosureUnreadable||disclosureBusy!==null)return;
    const busyKey=Object.prototype.hasOwnProperty.call(patch,'threshold')?'threshold':'mode';
    setDisclosureBusy(busyKey);setDisclosureIssue(null);
    const gen=++disclosureGenRef.current;
    const write=++disclosureWriteRef.current;
    try{
      const value=await mutate(MCP_DISCLOSURE_CONFIG,{...patch,revision:current.revision});
      if(!mountedRef.current)return;
      const committed={...current,...(value&&typeof value==='object'?value:{}),unreadable:null};
      const shown=disclosureRef.current;
      // A read that started while the write was in flight bumps the generation; that must not swallow the fact
      // that the Host committed the write. Apply the committed facts unless the page already shows a newer
      // revision, and always land the receipt: the user acted and the action succeeded.
      const merged=(shown===null||!Number.isFinite(committed.revision)||!Number.isFinite(shown.revision)||committed.revision>=shown.revision)
        ?applyDisclosureSnapshot(committed,current.summary,{forceDraft:true})
        :{...committed,summary:shown.summary??current.summary};
      showToast({text:t('mcpDisclosureSaved'),kind:'tools-disclosure',tone:'ok',closeLabel:t('closeToast')});
      if(!(value&&typeof value==='object'&&value.summary&&typeof value.summary==='object')){
        await refreshDisclosureAfterWrite(disclosureGenRef.current,merged.revision,merged);
      }
    }catch(failed){
      // Only a newer *write* may supersede this failure. A concurrent read is a different instruction and
      // must never swallow the fact that the Host refused the write the user asked for.
      if(mountedRef.current&&write===disclosureWriteRef.current)await handleDisclosureFailure(failed);
    }finally{
      if(mountedRef.current)setDisclosureBusy(null);
    }
  };
  const saveDisclosureThreshold=async()=>{
    const raw=String(thresholdDraft).trim();
    if(!/^\d+$/u.test(raw)){
      setDisclosureIssue({sentence:t('mcpDisclosureThresholdInvalid'),raw:redactRaw('INVALID_THRESHOLD:'+raw)});
      notifyTopFailure(t('mcpDisclosureThresholdInvalid'));
      return;
    }
    const parsed=Number(raw);
    if(!Number.isSafeInteger(parsed)||parsed<MCP_DISCLOSURE_MIN||parsed>MCP_DISCLOSURE_MAX){
      setDisclosureIssue({sentence:t('mcpDisclosureThresholdInvalid'),raw:redactRaw('THRESHOLD_OUT_OF_RANGE:'+raw)});
      notifyTopFailure(t('mcpDisclosureThresholdInvalid'));
      return;
    }
    await saveDisclosureConfig({threshold:parsed});
  };
  const togglePtcSdkDedup=async nextEnabled=>{
    if(ptcDedupBusy)return;
    setPtcDedupBusy(true);setPtcDedupIssue(null);
    try{
      const result=await mutate(PTC_SDK_DEDUP_SET,nextEnabled===true);
      if(!mountedRef.current)return;
      if(result&&typeof result==='object'){
        if(typeof result.code==='string'&&result.code.length>0){
          setPtcDedupIssue({sentence:t('ptcSdkDedupSaveFailed'),raw:redactRaw(result.code)});
          notifyTopFailure(t('ptcSdkDedupSaveFailed'));
        }else{
          setPtcDedupStatus(result);
          showToast({text:t('ptcSdkDedupSaved'),kind:'tools-ptc-dedup',tone:'ok',closeLabel:t('closeToast')});
        }
      }
    }catch(failed){
      if(!mountedRef.current)return;
      setPtcDedupIssue({sentence:t('ptcSdkDedupSaveFailed'),raw:redactRaw(mutationRaw(failed))});
      notifyTopFailure(t('ptcSdkDedupSaveFailed'));
    }finally{
      if(mountedRef.current)setPtcDedupBusy(false);
    }
  };

  const receipt=slot.lastRead===null||slot.lastRead===undefined?null:h('span',{className:'omni-ui-hint','data-testid':'tools-checked'},fill(t('checkedAt'),{time:slot.lastRead}));
  const runningCount=servers.filter(server=>server.state==='running').length;
  const toolCount=servers.reduce((total,server)=>total+(Number.isFinite(server.toolCount)?server.toolCount:0),0);
  const summary=catalog===null
    ?(busy?t('toolsReading'):t('summaryPending'))
    :(failureIssue!==null?t('toolsReadFailedBody'):fill(t('toolsSummary'),{servers:servers.length,running:runningCount,tools:toolCount}));
  const summaryTone=catalog===null&&busy?'loading':failureIssue!==null?'err':'neutral';
  // The navigation seam is optional: a fixture or a window that did not mount the official plugin page
  // gets an inline explanation instead of a button that silently does nothing.
  const navigation=props.navigation??null;
  // ADR-162: the official connectors page registers as a plugins.tab, and the public navigation seam only opens
  // the plugin page's list (it selects the Installed tab); it cannot select a sibling tab from outside. So the
  // card offers exactly what the seam can do — open Plugins — and its copy names the tab to pick next.
  const canOpenList=navigation!==null&&typeof navigation.openList==='function';
  const canNavigate=canOpenList;
  const manageConnectors=()=>{
    if(canOpenList)navigation.openList();
  };
  const manageButton=testId=>h(Button,{variant:'primary','data-testid':testId,onClick:manageConnectors},t('toolsManageConnectors'));
  const navHint=canNavigate?null:h(Banner,{tone:'neutral',role:'note','data-testid':'tools-nav-unavailable'},t('toolsNavUnavailable'));

  const disclosureBlock=disclosureReadable
    ?(()=>{
      const dSummary=disclosure.summary;
      const totalTools=Number.isFinite(dSummary?.totalTools)?dSummary.totalTools:toolCount;
      const visibleTools=Number.isFinite(dSummary?.visibleTools)?dSummary.visibleTools:totalTools;
      const hiddenTools=Number.isFinite(dSummary?.hiddenTools)?dSummary.hiddenTools:0;
      const hiddenServerCount=Array.isArray(dSummary?.hiddenServers)?dSummary.hiddenServers.length:0;
      const modeLabel=disclosure.mode==='always'?t('mcpDisclosureModeAlways'):disclosure.mode==='off'?t('mcpDisclosureModeOff'):t('mcpDisclosureModeAuto');
      const summaryText=dSummary?.active===true
        ?fill(t('mcpDisclosureSummaryActive'),{visible:visibleTools,total:totalTools,hidden:hiddenTools,servers:hiddenServerCount})
        :fill(t('mcpDisclosureSummaryInactive'),{mode:modeLabel,total:totalTools});
      const thresholdDirty=String(thresholdDraft).trim()!==String(disclosure.threshold);
      return h('div',{className:'omni-ui-stack','data-testid':'tools-disclosure-row'},
        h(Field,{
          label:t('mcpDisclosureTitle'),
          hint:t('mcpDisclosureHint'),
          action:h('div',{'data-testid':'tools-disclosure-mode'},
            h(CapsuleSwitch,{
              options:[
                {id:'auto',label:t('mcpDisclosureModeAuto')},
                {id:'always',label:t('mcpDisclosureModeAlways')},
                {id:'off',label:t('mcpDisclosureModeOff')},
              ],
              value:disclosure.mode,
              disabled:disclosureBusy!==null,
              onChange:nextMode=>{if(nextMode!==disclosure.mode)void saveDisclosureConfig({mode:nextMode});},
              'aria-label':t('mcpDisclosureTitle'),
            })),
        }),
        disclosure.mode==='auto'
          ?h(Field,{
            label:t('mcpDisclosureThreshold'),
            hint:t('mcpDisclosureThresholdHint'),
            action:h(Button,{
              variant:'default',
              size:'sm',
              busy:disclosureBusy==='threshold',
              disabled:disclosureBusy!==null||!thresholdDirty,
              onClick:()=>{void saveDisclosureThreshold();},
              'data-testid':'tools-disclosure-threshold-save',
            },disclosureBusy==='threshold'?t('mcpDisclosureThresholdSaving'):t('mcpDisclosureThresholdSave')),
          },
            h(NumberInput,{
              name:'toolsDisclosureThreshold',
              min:MCP_DISCLOSURE_MIN,
              max:MCP_DISCLOSURE_MAX,
              step:1,
              value:thresholdDraft,
              disabled:disclosureBusy!==null,
              onChange:event=>setThresholdDraft(event.target.value),
              onKeyDown:event=>{
                if(event.key==='Enter'&&!event.nativeEvent?.isComposing){
                  event.preventDefault();
                  void saveDisclosureThreshold();
                }
              },
              'data-testid':'tools-disclosure-threshold',
            }))
          :null,
        h(StatusLine,{tone:dSummary?.active===true?'ok':'neutral','data-testid':'tools-disclosure-summary'},summaryText));
    })()
    :null;
  const ptcBlock=ptcDedupStatus!==null&&ptcDedupStatus.available!==false
    ?(()=>{
      const run=ptcDedupStatus.lastRun;
      const summaryLine=ptcDedupStatus.enabled!==true
        ?t('ptcSdkDedupDisabledSummary')
        :run&&run.status==='deduped'&&run.originalChars>0
          ?fill(t('ptcSdkDedupSavedSummary'),{saved:run.savedChars,pct:Math.max(1,Math.round((run.savedChars*100)/run.originalChars)),hoisted:run.hoistedTypes,factored:run.factoredUnions})
          :run&&run.status==='unchanged'
            ?t('ptcSdkDedupUnchangedSummary')
            :t('ptcSdkDedupIdleSummary');
      return h('div',{className:'omni-ui-stack','data-testid':'tools-ptc-dedup-row'},
        h(Switch,{
          label:t('ptcSdkDedupTitle'),
          description:t('ptcSdkDedupHint'),
          align:'between',
          busy:ptcDedupBusy,
          checked:ptcDedupStatus.enabled!==false,
          disabled:ptcDedupBusy,
          onChange:event=>{void togglePtcSdkDedup(event.target.checked);},
          'data-testid':'tools-ptc-dedup-switch',
        }),
        h(StatusLine,{tone:ptcDedupStatus.enabled!==false&&run?.status==='deduped'?'ok':'neutral','data-testid':'tools-ptc-dedup-summary'},summaryLine));
    })()
    :null;
  const disclosureDiagnostics=[
    disclosureIssue===null?null:h(Banner,{key:'disclosure',tone:'err',role:'alert','data-testid':'tools-disclosure-failure'},h('span',{'data-testid':'tools-disclosure-error'},disclosureIssue.sentence),h(DiagnosticDisclosure,{testId:'tools-disclosure-raw',title:t('rawDetails'),text:disclosureIssue.raw})),
    ptcDedupIssue===null?null:h(Banner,{key:'ptc',tone:'err',role:'alert','data-testid':'tools-ptc-dedup-failure'},h('span',{'data-testid':'tools-ptc-dedup-error'},ptcDedupIssue.sentence),h(DiagnosticDisclosure,{testId:'tools-ptc-dedup-raw',title:t('rawDetails'),text:ptcDedupIssue.raw})),
    routingIssue===null?null:h(Banner,{key:'routing',tone:'err',role:'alert','data-testid':'tools-routing-failure'},h('span',{'data-testid':'tools-routing-error'},routingIssue.sentence),h(DiagnosticDisclosure,{testId:'tools-routing-raw',title:t('rawDetails'),text:routingIssue.raw})),
  ].filter(Boolean);

  const row=server=>{
    const id=String(server.rowId??server.name);
    const serverName=String(server.name??'');
    const loaded=server.origin==='loaded'&&server.clientSource==='suite';
    const stateKey=MCP_STATE_KEYS.get(server.state);
    const stateWord=stateKey===undefined?String(server.state):t(stateKey);
    const count=Number.isFinite(server.toolCount)?server.toolCount:0;
    const sourceKey=mcpSourceKey(server,loaded);
    const metaParts=[stateWord,fill(t('mcpToolCount'),{count})];
    if(sourceKey!==null)metaParts.push(t(sourceKey));
    const policy=policyOf(disclosure,serverName);
    return h(ListRow,{
      key:id,
      'data-testid':'tools-source-'+id,
      title:h('span',{className:'omni-ui-mono','data-testid':'tools-source-name-'+id},serverName),
      badge:disclosureReadable?h(Badge,{tone:policyTone(policy),'data-testid':'tools-source-policy-'+id},t(policyLabelKey(policy))):null,
      meta:h('span',{'data-testid':'tools-source-meta-'+id},metaParts.join(' · ')),
    });
  };

  const sourcesBody=catalog===null&&busy
    ?h('ul',{className:'omni-ui-list omni-ui-list--flush','data-testid':'tools-loading-list'},
      h(ListRow,{key:'loading-0',loading:true,title:''}),
      h(ListRow,{key:'loading-1',loading:true,title:''}),
      h(ListRow,{key:'loading-2',loading:true,title:''}))
    :catalog===null
      ?h('p',{className:'omni-ui-hint','data-testid':'tools-read-failed-hint'},t('toolsReadFailedBody'))
      :servers.length>0
        ?h('ul',{className:'omni-ui-list omni-ui-list--flush','data-testid':'tools-source-list'},servers.map(row))
        :h('div',{'data-testid':'tools-empty'},h(EmptyState,{
          surface:'inline',
          align:'center',
          title:t('toolsEmptyTitle'),
          description:t('toolsEmptyDesc'),
          action:canNavigate?manageButton('tools-empty-manage'):undefined,
        }));

  return h('section',{className:'omni-ui-stack','data-testid':'tools-management-section','aria-label':t('tabTools')},
    h(Card,{
      'data-testid':'tools-overview-card',
      title:t('toolsOverviewTitle'),
      description:t('toolsOverviewDesc'),
      meta:receipt,
      headerActions:h(ActionGroup,null,h(Button,{'data-testid':'tools-refresh',busy,onClick:()=>start()},busy?t('refreshing'):t('refresh'))),
    },
      h(StatusLine,{'data-testid':'tools-summary',tone:summaryTone},summary),
      purposes!==null&&!purposesUnreadable
        ?h('div',{'data-testid':'tools-routing-row'},
          h(Switch,{
            label:t('mcpRouting'),
            description:t('mcpRoutingHint'),
            align:'between',
            busy:routingBusy,
            checked:purposes.routing===true,
            disabled:routingBusy,
            onChange:event=>{void saveRouting(event.target.checked);},
            'data-testid':'tools-routing',
          }))
        :null,
      disclosureBlock,
      ptcBlock,
      sentence===null?null:h(Banner,{tone:'err',role:'alert','data-testid':'tools-failure-block'},h('span',{'data-testid':'tools-failure'},sentence),h(DiagnosticDisclosure,{testId:'tools-failure-raw',title:t('rawDetails'),text:redactRaw(String(failureIssue.raw??''))})),
      purposesIssue===null?null:h(Banner,{tone:'err',role:'alert','data-testid':'tools-purpose-read-failure'},h('span',{'data-testid':'tools-purpose-read-error'},t('mcpPurposeReadFailed')),h(DiagnosticDisclosure,{testId:'tools-purpose-read-raw',title:t('rawDetails'),text:redactRaw(String(purposesIssue.raw??''))})),
      purposes!==null&&purposesUnreadable
        ?h(Banner,{tone:'err',role:'alert','data-testid':'tools-purpose-unreadable'},h('span',{'data-testid':'tools-purpose-unreadable-line'},t('mcpPurposeUnreadable')),h(DiagnosticDisclosure,{testId:'tools-purpose-unreadable-raw',title:t('rawDetails'),text:redactRaw(String(purposes.unreadable.code??'')+'\n'+String(purposes.unreadable.raw??''))}))
        :null,
      disclosure!==null&&disclosureUnreadable
        ?h(Banner,{tone:'err',role:'alert','data-testid':'tools-disclosure-unreadable'},h('span',{'data-testid':'tools-disclosure-unreadable-line'},t('mcpDisclosureUnreadable')),h(DiagnosticDisclosure,{testId:'tools-disclosure-unreadable-raw',title:t('rawDetails'),text:redactRaw(String(disclosure.unreadable.code??'')+'\n'+String(disclosure.unreadable.raw??''))}))
        :null,
      disclosureDiagnostics.length>0?h('div',{ref:topErrorRef,className:'omni-ui-stack'},disclosureDiagnostics):null),
    h(Card,{
      'data-testid':'tools-sources-card',
      title:t('toolsSourcesTitle'),
      description:t('toolsSourcesDesc'),
      headerActions:servers.length>0&&canNavigate?h(ActionGroup,null,manageButton('tools-manage-connectors')):null,
    },
      navHint,
      sourcesBody));
}
