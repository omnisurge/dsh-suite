import * as React from 'react';
import {ActionGroup,Badge,Banner,Button,Field,ListRow,Select,SettingsCard,StatusLine,Switch,TextInput,showToast} from '@omnisurge/dsh-ui';
import {CREDENTIAL_SAVE_BLOCKED,CREDENTIAL_SAVE_EMPTY,CREDENTIAL_SAVE_FAILED,CREDENTIAL_SAVE_OK,CREDENTIAL_SAVE_PARTIAL,credentialRolesText,saveCredentialRoles} from '../credential-save.js';
import {fillTemplate as fill} from '../shared/client-copy.js';
import {DiagnosticDisclosure} from '../shared/DiagnosticDisclosure.js';

const roleLabel=role=>role==='apiKey'?'API Key':role==='token'?'Token':role;
const diagnosticDetail=(raw,code)=>{
 if(typeof raw!=='string')return null;
 const text=raw.replace(/\b(?:Bearer|Basic)\s+\S+/gi,'[REDACTED]').replace(/\s+/g,' ').trim();
 if(!text||text===code)return null;
 return text.length>300?text.slice(0,297)+'...':text;
};
const diagnosticText=(code,detail)=>{
 const cleanCode=typeof code==='string'&&code.length>0?code:null;
 const cleanDetail=diagnosticDetail(detail,cleanCode);
 if(cleanCode&&cleanDetail)return cleanCode+'\n'+cleanDetail;
 return cleanCode??cleanDetail??null;
};
const errorMessageFor=(t,code,mode,timeoutSeconds,fallbackKey)=>{
 if(code==='DOCUMENT_PARSE_DISABLED')return t('documentParseTestNeedEnabled');
 if(code==='DOCUMENT_PARSE_AUTH_FAILED'||code==='DOCUMENT_PARSE_CREDENTIAL_MISSING')return t('documentParseTestAuthFailed');
 if(code==='DOCUMENT_PARSE_PROVIDER_QUEUE_UNAVAILABLE')return t('documentParseTestQueueUnavailable');
 if(code==='DOCUMENT_PARSE_QUOTA_EXHAUSTED')return t('documentParseTestQuotaExhausted');
 if(code==='DOCUMENT_PARSE_RATE_LIMITED')return t('documentParseTestRateLimited');
 if(code==='DOCUMENT_PARSE_TEST_TIMEOUT'||code==='DOCUMENT_PARSE_TIMEOUT'){
  if(timeoutSeconds!==undefined){
   return mode==='mineru-agent'?fill(t('documentParseTestTimeoutAgent'),{seconds:String(timeoutSeconds)}):fill(t('documentParseTestTimeout'),{seconds:String(timeoutSeconds)});
  }
 }
 return t(fallbackKey);
};

/** The second multimodal subcard (ADR-086). Renders a single collapsible SettingsCard containing
 * flush ListRow entries per provider (zero 3rd-layer card borders). */
const PROVIDER_KEY_LINKS={
 mineru:{href:'https://mineru.net/apiManage/token',labelKey:'documentParseMineruKey'},
 paddleocr:{href:'https://aistudio.baidu.com/account/accessToken',labelKey:'documentParsePaddleKey'},
};

export function DocumentParseCard({t,wire}) {
 const mountedRef=React.useRef(true);
 React.useEffect(()=>{mountedRef.current=true;return()=>{mountedRef.current=false;};},[]);
 const [livenessEpoch,setLivenessEpoch]=React.useState(()=>wire?.liveness?.getSnapshot?.()?.epoch??0);
 const [hostActive,setHostActive]=React.useState(()=>{
  const snap=wire?.liveness?.getSnapshot?.();
  return !snap||!snap.tracked||snap.active===true;
 });
 const [caps,setCaps]=React.useState(null);
 const [loadPhase,setLoadPhase]=React.useState('loading');
 const [issue,setIssue]=React.useState(null);
 const [switchCode,setSwitchCode]=React.useState(null);
 const [enabledBusy,setEnabledBusy]=React.useState(false);
 const [expanded,setExpanded]=React.useState(null);
 const [drafts,setDrafts]=React.useState({});
 const [save,setSave]=React.useState(null);
 const [saveNotice,setSaveNotice]=React.useState(null);
 const [tests,setTests]=React.useState({});
 const [modes,setModes]=React.useState({});
 React.useEffect(()=>{
  const liveness=wire?.liveness;
  if(!liveness||typeof liveness.subscribe!=='function')return undefined;
  const sync=()=>{
   const snap=liveness.getSnapshot();
   const active=!snap.tracked||snap.active===true;
   setHostActive(active);
   setLivenessEpoch(snap.epoch);
   if(!active){
    setCaps(null);setIssue('DOCUMENT_PARSE_STATUS_UNAVAILABLE');setSwitchCode(null);setLoadPhase('failed');
    setExpanded(null);setDrafts({});setSave(null);setSaveNotice(null);
   }
  };
  sync();
  return liveness.subscribe(sync);
 },[wire]);
 React.useEffect(()=>{
  if(!hostActive)return undefined;
  let cancelled=false;
  wire.documentParseCapabilities().then(
   value=>{if(!cancelled){setCaps(value);setIssue(null);setSwitchCode(null);setLoadPhase('ready');}},
   failure=>{if(!cancelled){setIssue(failure&&failure.code?String(failure.code):'DOCUMENT_PARSE_STATUS_UNAVAILABLE');setLoadPhase('failed');}},
  );
  return()=>{cancelled=true;};
 },[wire,hostActive,livenessEpoch]);
 const providerName=option=>{
  const translated=t(option.displayKey??('provider'+(option.id==='mineru'?'Mineru':'PaddleOcr')));
  return translated===option.displayKey?(option.id==='mineru'?'MinerU':'PaddleOCR'):translated;
 };
 const modeLabel=mode=>{
  const translated=t(mode.displayKey);
  return translated===mode.displayKey?mode.id:translated;
 };
 const selectedMode=option=>{
  const wanted=modes[option.id];
  if(option.modes.some(mode=>mode.id===wanted))return wanted;
  // Prefer the precise API when its key is already configured; the shared agent queue has no SLA.
  if(option.id==='mineru'&&caps?.providerStates?.mineru?.credentials?.apiKey?.configured===true){
   const api=option.modes.find(mode=>mode.id==='mineru-api');
   if(api!==undefined)return api.id;
  }
  return option.modes[0]?.id;
 };
 const setMode=(provider,mode)=>setModes(current=>({...current,[provider]:mode}));
 const setDraft=(provider,role,value)=>setDrafts(current=>({...current,[provider]:{...(current[provider]??{}),[role]:value}}));
 const cancelCredentialForm=providerId=>{
  setExpanded(null);
  setDrafts(current=>({...current,[providerId]:{}}));
  setSave(current=>current&&current.provider===providerId?null:current);
 };
 const saveCredentials=async option=>{
  const state=caps?.providerStates?.[option.id];
  setSaveNotice(null);
  if(!state){setSave({provider:option.id,phase:'failed'});setSaveNotice({tone:'err',text:t('documentParseSaveFailed')});return;}
  const initialEntries=Object.entries(state.refs??{}).map(([role,ref])=>({role,ref,value:drafts[option.id]?.[role]}));
  if(initialEntries.every(item=>typeof item.value!=='string'||item.value.trim().length===0)){
   setSave({provider:option.id,phase:'failed',code:'EMPTY'});setSaveNotice({tone:'err',text:t('saveEmpty')});return;
  }
  const startEpoch=wire?.liveness?.getSnapshot?.()?.epoch??null;
  setSave({provider:option.id,phase:'busy'});
  let freshCaps;
  try{
   freshCaps=await wire.documentParseCapabilities();
   if(!mountedRef.current)return;
   setCaps(freshCaps);setIssue(null);setSwitchCode(null);setLoadPhase('ready');
  }catch(failure){
   if(!mountedRef.current)return;
   setCaps(null);setIssue(failure&&failure.code?String(failure.code):'DOCUMENT_PARSE_STATUS_UNAVAILABLE');setLoadPhase('failed');
   setExpanded(null);setDrafts({});setSave(null);setSaveNotice(null);
   return;
  }
  const freshState=freshCaps?.providerStates?.[option.id];
  if(!freshState){setSave({provider:option.id,phase:'failed'});setSaveNotice({tone:'err',text:t('documentParseSaveFailed')});return;}
  const entries=Object.entries(freshState.refs??{}).map(([role,ref])=>({role,ref,value:drafts[option.id]?.[role]}));
  const beforeWrite=async entry=>{
   if(!mountedRef.current)throw Object.assign(new Error('DOCUMENT_PARSE_CARD_UNMOUNTED'),{code:'DOCUMENT_PARSE_CARD_UNMOUNTED',reason:'UNMOUNTED'});
   const snap=wire?.liveness?.getSnapshot?.();
   if(snap&&snap.tracked&&(!snap.active||snap.epoch!==startEpoch)){
    throw Object.assign(new Error('DOCUMENT_PARSE_STATUS_UNAVAILABLE'),{code:'DOCUMENT_PARSE_STATUS_UNAVAILABLE',reason:'HOST_UNAVAILABLE'});
   }
   const verifiedCaps=await wire.documentParseCapabilities();
   if(!mountedRef.current)throw Object.assign(new Error('DOCUMENT_PARSE_CARD_UNMOUNTED'),{code:'DOCUMENT_PARSE_CARD_UNMOUNTED',reason:'UNMOUNTED'});
   const postSnap=wire?.liveness?.getSnapshot?.();
   if(postSnap&&postSnap.tracked&&(!postSnap.active||postSnap.epoch!==startEpoch)){
    throw Object.assign(new Error('DOCUMENT_PARSE_STATUS_UNAVAILABLE'),{code:'DOCUMENT_PARSE_STATUS_UNAVAILABLE',reason:'HOST_UNAVAILABLE'});
   }
   const verifiedState=verifiedCaps?.providerStates?.[option.id];
   if(!verifiedState||verifiedState.refs?.[entry.role]!==entry.ref){
    throw Object.assign(new Error('DOCUMENT_PARSE_CREDENTIAL_REF_CHANGED'),{code:'DOCUMENT_PARSE_CREDENTIAL_REF_CHANGED',reason:'REF_CHANGED'});
   }
  };
  const outcome=await saveCredentialRoles(entries,{describe:wire.describeCredentials,set:wire.setCredential,beforeWrite});
  if(!mountedRef.current)return;
  if(outcome.hostUnavailable===true&&outcome.status!==CREDENTIAL_SAVE_PARTIAL){
   setCaps(null);setIssue(outcome.code??'DOCUMENT_PARSE_STATUS_UNAVAILABLE');setLoadPhase('failed');
   setExpanded(null);setDrafts({});setSave(null);setSaveNotice(null);
   return;
  }
  if(outcome.status===CREDENTIAL_SAVE_EMPTY){setSave({provider:option.id,phase:'failed',code:'EMPTY'});setSaveNotice({tone:'err',text:t('saveEmpty')});return;}
  if(outcome.status===CREDENTIAL_SAVE_BLOCKED){
   setSave({provider:option.id,phase:'failed',code:'PRECHECK',roles:outcome.blockedRoles});
   setSaveNotice({tone:'err',text:fill(t('documentParseSaveBlocked'),{roles:credentialRolesText(outcome.blockedRoles,roleLabel)})});
   return;
  }
  if(outcome.status===CREDENTIAL_SAVE_FAILED){
   setSave({provider:option.id,phase:'failed',failedRole:outcome.failedRole});
   setSaveNotice({tone:'err',text:fill(t('documentParseSaveFailedRole'),{role:roleLabel(outcome.failedRole)})});
   return;
  }
  const refresh=async()=>{
   try{
    const next=await wire.documentParseCapabilities();
    if(!mountedRef.current)return false;
    setCaps(next);setIssue(null);setSwitchCode(null);setLoadPhase('ready');
    return true;
   }catch(failure){
    if(!mountedRef.current)return false;
    setCaps(null);setIssue(failure&&failure.code?String(failure.code):'DOCUMENT_PARSE_STATUS_UNAVAILABLE');setLoadPhase('failed');
    setExpanded(null);setDrafts({});setSave(null);
    return false;
   }
  };
  if(outcome.status===CREDENTIAL_SAVE_PARTIAL){
   setSave({provider:option.id,phase:'partial',roles:outcome.savedRoles,failedRole:outcome.failedRole});
   setSaveNotice({tone:'err',text:fill(t('documentParseSavePartial'),{saved:credentialRolesText(outcome.savedRoles,roleLabel),failed:roleLabel(outcome.failedRole)})});
   const saved=new Set(outcome.savedRoles);
   setDrafts(current=>({...current,[option.id]:Object.fromEntries(Object.entries(current[option.id]??{}).filter(([role])=>!saved.has(role)))}));
   await refresh();
   return;
  }
  if(outcome.status===CREDENTIAL_SAVE_OK){
   const refreshed=await refresh();
   if(!refreshed||!mountedRef.current)return;
   const savedText=fill(t('documentParseSaveDoneRoles'),{roles:credentialRolesText(outcome.savedRoles,roleLabel)});
   setDrafts(current=>({...current,[option.id]:{}}));setSave({provider:option.id,phase:'done'});setSaveNotice({tone:'ok',text:savedText});setExpanded(null);
   showToast({tone:'ok',kind:'document-parse-credentials-'+option.id,text:savedText,closeLabel:t('closeToast')});
   return;
  }
  setSave({provider:option.id,phase:'failed',code:outcome.reason??'FAILED'});setSaveNotice({tone:'err',text:t('documentParseSaveFailed')});
 };
 const testProvider=async option=>{
  const mode=selectedMode(option);
  const timeoutMs=mode==='mineru-agent'?45000:90000;
  const timeoutSeconds=mode==='mineru-agent'?45:90;
  if(caps?.enabled!==true){setTests(current=>({...current,[option.id]:{phase:'failed',code:'DOCUMENT_PARSE_DISABLED',detail:null,mode,timeoutSeconds}}));return;}
  setTests(current=>({...current,[option.id]:{phase:'busy',mode,timeoutSeconds}}));
  try{
   const answer=await wire.documentParse({url:'https://cdn-mineru.openxlab.org.cn/demo/example.pdf',provider:option.id,mode,options:{timeoutMs}});
   if(answer&&answer.error){
    const code=String(answer.error.code??'DOCUMENT_PARSE_PROVIDER_ERROR');
    const detail=diagnosticDetail(answer.error.detail??answer.error.message,code);
    setTests(current=>({...current,[option.id]:{phase:'failed',code,detail,mode,timeoutSeconds}}));
   }else{
    const result=answer?.result??answer??{};
    const pages=result?.pages?.extracted;
    setTests(current=>({...current,[option.id]:{phase:'done',pages:typeof pages==='number'?pages:null,seconds:((Number(result?.ms)||0)/1000).toFixed(1),mode,timeoutSeconds}}));
   }
  }catch(failure){
   const code=String(failure?.code??'DOCUMENT_PARSE_PROVIDER_ERROR');
   const detail=diagnosticDetail(failure?.detail??failure?.message,code);
   setTests(current=>({...current,[option.id]:{phase:'failed',code,detail,mode,timeoutSeconds}}));
  }
  try{setCaps(await wire.documentParseCapabilities());}catch{}
 };
 const setEnabled=async next=>{
  setEnabledBusy(true);
  try{setCaps(await wire.documentParseSetEnabled(next));setIssue(null);setSwitchCode(null);}
  catch(failure){setIssue('DOCUMENT_PARSE_SWITCH_FAILED');setSwitchCode(failure&&failure.code?String(failure.code):null);}
  finally{setEnabledBusy(false);}
 };
 const credentialForm=(option,state)=>{
  const saveBusy=save!==null&&save.provider===option.id&&save.phase==='busy';
  return React.createElement('div',{className:'omni-ui-roleForm','data-testid':'document-parse-credentials-'+option.id},
   Object.entries(state.refs??{}).map(([role])=>React.createElement(Field,{key:role,label:role==='apiKey'?'API Key':'Token',hint:t('documentParseCredentialHint')},
    React.createElement(TextInput,{type:'password',autoComplete:'new-password',value:drafts[option.id]?.[role]??'','data-testid':'document-parse-credential-'+role,placeholder:state.credentials?.[role]?.configured===true?t('documentParseConfigured'):t('documentParseNotConfigured'),onChange:event=>setDraft(option.id,role,event.target.value)}))),
   (()=>{const link=PROVIDER_KEY_LINKS[option.id];return link?React.createElement('p',{className:'omni-ui-hint','data-testid':'document-parse-provider-key-link-'+option.id},t('documentParseNeedKey'),' ',React.createElement('a',{className:'omni-ui-link',href:link.href,target:'_blank',rel:'noreferrer','data-testid':'document-parse-provider-key-'+option.id},t(link.labelKey))):null;})(),
   React.createElement(ActionGroup,{align:'start'},
    React.createElement(Button,{'data-testid':'document-parse-save-'+option.id,variant:'primary',size:'sm',busy:saveBusy,onClick:()=>void saveCredentials(option)},saveBusy?t('documentParseSaveBusy'):t('documentParseSave')),
    React.createElement(Button,{'data-testid':'document-parse-cancel-'+option.id,variant:'ghost',size:'sm',disabled:saveBusy,onClick:()=>cancelCredentialForm(option.id)},t('cancel'))),
   save!==null&&save.provider===option.id&&save.phase==='done'?React.createElement(StatusLine,{tone:'ok'},t('documentParseSaved')):null,
   save!==null&&save.provider===option.id&&save.phase==='failed'?React.createElement(StatusLine,{tone:'err',role:'alert'},save.code==='EMPTY'?t('saveEmpty'):t('documentParseSaveFailed')):null);
 };
 const enabled=caps?.enabled===true;
 const providerRows=(caps?.providers??[]).map(option=>{
  const state=caps?.providerStates?.[option.id];
  const configured=state?.configured===true;
  const open=expanded===option.id;
  const mode=selectedMode(option);
  const modeDescriptor=(option.modes??[]).find(item=>item.id===mode);
  const modeRequiresCred=modeDescriptor?.auth==='credential';
  const modeRolesConfigured=modeRequiresCred&&Array.isArray(modeDescriptor?.credentialRoles)&&modeDescriptor.credentialRoles.length>0&&state?.credentials
   ?modeDescriptor.credentialRoles.every(role=>state.credentials?.[role]?.configured===true)
   :configured;
  const canTest=enabled&&configured&&(!modeRequiresCred||modeRolesConfigured);
  const usage=state?.usage;
  const usageText=usage===null||usage===undefined?t('documentParseUsageEmpty'):fill(t('documentParseUsage'),{calls:Number(usage.calls)||0,pages:Number(usage.pages)||0});
  const hasLastError=Boolean(state?.lastError&&state.lastError.mode===mode);
  const rawTest=tests[option.id];
  const test=rawTest!==undefined&&rawTest.mode===mode?rawTest:undefined;
  const showLastError=hasLastError&&test===undefined;
  const testDiagnostic=test?diagnosticText(test.code,test.detail):null;
  const lastErrorDiagnostic=showLastError?diagnosticText(state.lastError?.code,state.lastError?.detail):null;
  const testLine=test===undefined?null:test.phase==='busy'
   ?React.createElement(StatusLine,{tone:'loading','data-testid':'document-parse-test-result-'+option.id},t('documentParseTestRunning'))
   :test.phase==='done'
    ?React.createElement(StatusLine,{tone:'ok','data-testid':'document-parse-test-result-'+option.id},fill(t('documentParseTestDone'),{mode:String(test.mode??''),pages:test.pages===null?t('documentParseTestPagesUnknown'):String(test.pages)+' '+t('documentParseTestPageUnit'),seconds:String(test.seconds??'0.0')}))
    :React.createElement('div',{className:'omni-ui-stack','data-testid':'document-parse-test-failure-'+option.id},
     React.createElement(StatusLine,{tone:'err',role:'alert','data-testid':'document-parse-test-result-'+option.id},errorMessageFor(t,test.code,test.mode,test.timeoutSeconds,'documentParseTestFailed')),
     testDiagnostic?React.createElement(DiagnosticDisclosure,{testId:'document-parse-test-raw-'+option.id,title:t('rawDetails'),text:testDiagnostic}):null);
  const hasApiKey=state?.credentials?.apiKey?.configured===true;
  const providerBadgeTone=!configured?'warn':'ok';
  const providerBadgeText=option.id==='mineru'
   ?(!configured?t('documentParseNotConfigured'):hasApiKey?t('documentParseConfigured'):t('documentParseAgentReady'))
   :(configured?t('documentParseConfigured'):t('documentParseNotConfigured'));
  const actionsNode=React.createElement(ActionGroup,null,
   React.createElement(Button,{variant:'default',size:'sm','data-testid':'document-parse-configure-'+option.id,onClick:()=>open?cancelCredentialForm(option.id):setExpanded(option.id)},open?t('hideCredentials'):t('configureCredentials')),
   React.createElement(Button,{variant:'default',size:'sm','data-testid':'document-parse-test-'+option.id,busy:test!==undefined&&test.phase==='busy',disabled:!canTest||test?.phase==='busy',onClick:()=>void testProvider(option)},test!==undefined&&test.phase==='busy'?t('documentParseTestRunning'):t('statusTestButton')));
  return React.createElement(ListRow,{
   key:option.id,
   'data-testid':'document-parse-provider-'+option.id,
   title:providerName(option),
   badge:React.createElement(Badge,{tone:providerBadgeTone,'data-testid':'document-parse-provider-status-'+option.id},providerBadgeText),
   meta:React.createElement('span',{'data-testid':'document-parse-usage-'+option.id},usageText),
   actions:actionsNode,
  },
  React.createElement('div',{className:'omni-ui-listFacts','data-testid':'document-parse-facts-'+option.id},
   React.createElement(Field,{label:t('documentParseMode')},React.createElement(Select,{value:mode??'','data-testid':'document-parse-mode-'+option.id,onChange:event=>setMode(option.id,event.target.value)},...(option.modes??[]).map(item=>React.createElement('option',{key:item.id,value:item.id},modeLabel(item))))),
   React.createElement('p',{className:'omni-ui-hint'},t('documentParseTestHint')),
   !enabled?React.createElement('p',{className:'omni-ui-hint','data-testid':'document-parse-test-disabled-hint-'+option.id},t('documentParseTestNeedEnabled')):(configured&&modeRequiresCred&&!modeRolesConfigured?React.createElement('p',{className:'omni-ui-hint','data-testid':'document-parse-api-key-hint-'+option.id},t('documentParseApiNeedsKey')):null),
   testLine,
   showLastError?React.createElement('div',{className:'omni-ui-stack','data-testid':'document-parse-last-error-block-'+option.id},
    React.createElement(StatusLine,{tone:'err',role:'alert','data-testid':'document-parse-last-error-'+option.id},errorMessageFor(t,state.lastError?.code,mode,undefined,'documentParseLastError')),
    lastErrorDiagnostic?React.createElement(DiagnosticDisclosure,{testId:'document-parse-last-error-raw-'+option.id,title:t('rawDetails'),text:lastErrorDiagnostic}):null):null,
   open&&state!==undefined?credentialForm(option,state):null));
 });
 const configured=(caps?.providers??[]).some(option=>caps?.providerStates?.[option.id]?.configured===true);
 const statusTone=!enabled?'muted':configured?'ok':'warn';
 const statusText=!enabled?t('capabilityDisabled'):configured?t('capabilityAvailable'):t('capabilityNeedsSetup');
 const issueDiagnostic=issue==='DOCUMENT_PARSE_SWITCH_FAILED'?switchCode:issue;
 const issueLine=issue===null?null:React.createElement(Banner,{tone:'err',role:'alert','data-testid':'document-parse-issue'},
  React.createElement('span',{'data-testid':'document-parse-issue-message'},issue==='DOCUMENT_PARSE_SWITCH_FAILED'?t('documentParseSwitchFailed'):t('documentParseLoadFailed')),
  issueDiagnostic?React.createElement(DiagnosticDisclosure,{testId:'document-parse-issue-raw',title:t('rawDetails'),text:String(issueDiagnostic)}):null);
 const card=React.createElement(SettingsCard,{collapsible:true,defaultOpen:true,'data-testid':'document-parse-card',title:t('documentParseTitle'),description:t('documentParseSubtitle'),badge:React.createElement(Badge,{tone:statusTone,'data-testid':'document-parse-status'},statusText)},
  React.createElement(Switch,{'data-testid':'document-parse-enabled',align:'between',busy:enabledBusy,checked:enabled,disabled:enabledBusy||caps===null,label:t('documentParseSwitch'),description:t('documentParseSwitchHint'),onChange:event=>void setEnabled(event.target.checked)}),
  loadPhase==='loading'?React.createElement(StatusLine,{tone:'loading','data-testid':'document-parse-loading'},t('loading')):null,
  issueLine,
  React.createElement('div',{className:'omni-ui-stack','data-testid':'document-parse-provider-access'},
   React.createElement('p',{className:'omni-ui-cardTitle'},t('providerAccessTitle')),
   React.createElement('p',{className:'omni-ui-hint'},t('documentParseProviderAccessHint')),
   providerRows.length>0?React.createElement('ul',{className:'omni-ui-list omni-ui-list--flush','data-testid':'document-parse-provider-list'},...providerRows):null,
   saveNotice===null?null:React.createElement(StatusLine,{tone:saveNotice.tone,role:saveNotice.tone==='err'?'alert':'status','data-testid':'document-parse-save-notice'},saveNotice.text)),
  React.createElement('div',{className:'omni-ui-stack','data-testid':'document-parse-credentials-note'},
   React.createElement('p',{className:'omni-ui-cardTitle'},t('credentialsTitle')),
   React.createElement('p',{className:'omni-ui-hint'},t('credentialsHidden'))),
  React.createElement('p',{className:'omni-ui-hint','data-testid':'document-parse-caveat'},t('documentParseCaveat')));
 return card;
}
