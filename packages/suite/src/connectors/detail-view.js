/**
 * ADR-161: Unified Connector detail / create / edit view inside the official `connectors.custom` surface.
 *
 * Uses exclusively `@omnisurge/dsh-ui` primitives and delegates standard MCP writes to official
 * `remote.connectors` while integrating curated third-party templates, official OAuth account slots,
 * Suite OAuth control-plane actions, live probing, and per-server usage notes.
 */
import * as React from 'react';
import {ActionGroup,Badge,Banner,Button,CapsuleSwitch,Card,Checkbox,Dialog,Disclosure,Field,FormGrid,KeyValueList,NumberInput,PasswordInput,Select,StatusLine,Switch,TextArea,TextInput,showToast} from '@omnisurge/dsh-ui';
import {fillTemplate as fill} from '../shared/client-copy.js';
import {DiagnosticDisclosure} from '../shared/DiagnosticDisclosure.js';
import {unwrapRemoteResult} from '../shared/client-remote.js';
import {MCP_OAUTH_POLL_MS,mcpAuthorizationOf,mcpOauthPost,mcpOauthStatus,mcpOauthStatusOf,mcpOauthWaitBudgetMs,mcpRedactCode} from '../tools/oauth-control.js';
import {TEMPLATE_COPY} from './locale.js';
import {draftFromOfficialRaw,draftFromTemplate,emptyOfficialDraft,redactDiagnostic,toOfficialServerDraft,validateOfficialDraft} from './model.js';

const h=React.createElement;
const PURPOSE_MAX=200;
const DELETE_ARM_MS=3000;
const AUTH_TIMEOUT_MIN=1000;
const AUTH_TIMEOUT_MAX=600000;

const PROBLEM_KEYS={
  'name-invalid':'errNameInvalid',
  'name-taken':'errNameTaken',
  'name-oauth':'errNameOauth',
  'url-invalid':'errUrlInvalid',
  'command-missing':'errCommandMissing',
  'token-missing':'errTokenMissing',
  'authorization-header':'errAuthHeader',
  'row-key-missing':'errRowKeyMissing',
  'row-key-reserved':'errRowKeyReserved',
  'row-key-duplicate':'errRowKeyDuplicate',
  'row-secret-missing':'errRowSecretMissing',
};

const statusBadgeFor=(t,state)=>{
  if(state==='on')return {tone:'ok',label:t('statusOn')};
  if(state==='failed')return {tone:'err',label:t('statusFailed')};
  if(state==='needs-login'||state==='pending')return {tone:'warn',label:state==='needs-login'?t('statusNeedsLogin'):t('statusPending')};
  if(state==='not-connected')return {tone:'muted',label:t('statusNotConnected')};
  return {tone:'muted',label:t('statusOff')};
};

const formatToolsCount=(t,count,truncated)=>fill(t(truncated?'toolsCountTruncated':'toolsCount'),{count});

function initialFormState(mode,templateSpec,item,allNames){
  if(mode==='new'){
    const base=templateSpec?draftFromTemplate(templateSpec,allNames):emptyOfficialDraft();
    return {
      setupKind:'official',
      serverName:base.name,
      transport:base.transport,
      serverUrl:base.url,
      headers:base.headers,
      headersMode:'replace',
      commandText:base.command,
      argsText:base.args.join('\n'),
      argsTouched:false,
      env:base.env,
      envMode:'replace',
      cwdText:base.cwd,
      authKind:base.auth,
      tokenText:base.token,
      tokenRef:base.tokenRef,
      oauthAppId:base.clientId,
      oauthScopesText:base.scope,
      authTimeoutText:'',
    };
  }
  if(item?.owner==='official'&&item.raw){
    const base=draftFromOfficialRaw(item.name,item.raw);
    return {
      setupKind:'official',
      serverName:base.name,
      transport:base.transport,
      serverUrl:base.url,
      headers:base.headers,
      headersMode:'replace',
      commandText:base.command,
      argsText:base.args.join('\n'),
      argsTouched:false,
      env:base.env,
      envMode:'replace',
      cwdText:base.cwd,
      authKind:base.auth,
      tokenText:base.token,
      tokenRef:base.tokenRef,
      oauthAppId:base.clientId,
      oauthScopesText:base.scope,
      authTimeoutText:'',
    };
  }
  const entry=item?.suiteEntry;
  const setupKind=item?.owner==='suite-oauth'
    ?'suite-oauth'
    :item?.owner==='suite-managed'
      ?'suite-managed'
      :'suite-patch';
  return {
    setupKind,
    serverName:item?.name??'',
    transport:entry?.transport==='stdio'?'stdio':'streamable-http',
    serverUrl:'',
    headers:[],
    headersMode:'keep',
    commandText:typeof entry?.command==='string'?entry.command:'',
    argsText:Array.isArray(entry?.args)?entry.args.join('\n'):'',
    argsTouched:false,
    env:[],
    envMode:'keep',
    cwdText:typeof entry?.cwd==='string'?entry.cwd:'',
    authKind:item?.owner==='suite-oauth'?'oauth':'none',
    tokenText:'',
    tokenRef:undefined,
    oauthAppId:typeof entry?.staticClientId==='string'?entry.staticClientId:'',
    oauthScopesText:'',
    authTimeoutText:typeof entry?.authorizationTimeoutMs==='number'?String(entry.authorizationTimeoutMs):'',
  };
}

function formToDraft(form){
  return {
    name:form.serverName,
    transport:form.transport,
    url:form.serverUrl,
    headers:form.headers,
    command:form.commandText,
    args:form.argsText.split(/\r?\n/u).map(line=>line.trim()).filter(Boolean),
    env:form.env,
    cwd:form.cwdText,
    auth:form.authKind,
    token:form.tokenText,
    tokenRef:form.tokenRef,
    clientId:form.oauthAppId,
    scope:form.oauthScopesText,
  };
}

function KeyValueEditor({t,rows,onChange,allowSecret,disabled,testIdPrefix}){
  const updateRow=(index,patch)=>{
    const next=rows.map((row,i)=>i===index?{...row,...patch}:row);
    onChange(next);
  };
  const removeRow=index=>onChange(rows.filter((_,i)=>i!==index));
  const addRow=()=>onChange([...rows,{key:'',value:'',secret:false}]);
  return h('div',{className:'omni-ui-stack','data-testid':testIdPrefix+'-editor'},
    rows.map((row,index)=>h('div',{key:index,className:'omni-ui-formGrid','data-testid':testIdPrefix+'-row-'+index},
      h(TextInput,{
        value:row.key,
        disabled,
        placeholder:t('rowKeyPlaceholder'),
        'aria-label':t('rowKeyPlaceholder'),
        'data-testid':testIdPrefix+'-key-'+index,
        onChange:event=>updateRow(index,{key:event.target.value}),
      }),
      row.secret
        ?h(PasswordInput,{
          value:row.value,
          disabled,
          placeholder:row.ref?t('rowValueSavedPlaceholder'):t('rowValuePlaceholder'),
          showLabel:t('showSecret'),
          hideLabel:t('hideSecret'),
          'aria-label':t('rowValuePlaceholder'),
          'data-testid':testIdPrefix+'-val-'+index,
          onChange:event=>updateRow(index,{value:event.target.value}),
        })
        :h(TextInput,{
          value:row.value,
          disabled,
          placeholder:t('rowValuePlaceholder'),
          'aria-label':t('rowValuePlaceholder'),
          'data-testid':testIdPrefix+'-val-'+index,
          onChange:event=>updateRow(index,{value:event.target.value}),
        }),
      h(ActionGroup,{align:'start'},
        allowSecret?h(Checkbox,{
          label:t('rowSecretToggle'),
          checked:Boolean(row.secret),
          disabled,
          'data-testid':testIdPrefix+'-secret-'+index,
          onChange:event=>updateRow(index,{secret:event.target.checked,ref:event.target.checked?row.ref:undefined}),
        }):null,
        h(Button,{
          size:'sm',
          variant:'ghost',
          disabled,
          'data-testid':testIdPrefix+'-remove-'+index,
          onClick:()=>removeRow(index),
        },t('removeRow')),
      ),
    )),
    h(ActionGroup,{align:'start'},
      h(Button,{
        size:'sm',
        variant:'ghost',
        disabled,
        'data-testid':testIdPrefix+'-add',
        onClick:addRow,
      },t('addRow')),
    ),
  );
}

function TemplateGuideBlock({t,templateSpec,collapsible}){
  if(!templateSpec)return null;
  const copy=TEMPLATE_COPY[templateSpec.id];
  if(!copy)return null;
  const steps=Array.isArray(copy.guideStepKeys)?copy.guideStepKeys:[];
  const content=h('div',{className:'omni-ui-stack','data-testid':'connector-template-guide'},
    h('ol',{className:'omni-ui-stack'},
      steps.map((stepKey,idx)=>h('li',{key:stepKey,className:'omni-ui-hint','data-testid':'connector-template-step-'+idx},t(stepKey))),
    ),
    templateSpec.tokenSetupUrl?h('p',{className:'omni-ui-metaLine'},
      t('fieldTokenSetupUrl')+': ',
      h('a',{href:templateSpec.tokenSetupUrl,target:'_blank',rel:'noreferrer noopener','data-testid':'connector-template-token-url'},templateSpec.tokenSetupUrl),
    ):null,
    templateSpec.docsUrl&&templateSpec.docsUrl!==templateSpec.tokenSetupUrl?h('p',{className:'omni-ui-metaLine'},
      t('fieldDocsUrl')+': ',
      h('a',{href:templateSpec.docsUrl,target:'_blank',rel:'noreferrer noopener','data-testid':'connector-template-docs-url'},templateSpec.docsUrl),
    ):null,
  );
  if(collapsible){
    return h(Disclosure,{title:t(copy.guideTitleKey),defaultOpen:false,'data-testid':'connector-template-guide-disclosure'},content);
  }
  return h(Card,{variant:'subtle',title:t(copy.guideTitleKey),'data-testid':'connector-template-guide-card'},content);
}

function SuiteOauthSection({t,item,onRefreshSuite}){
  const [session,setSession]=React.useState(null);
  const [codeInput,setCodeInput]=React.useState('');
  const [busy,setBusy]=React.useState(null);
  const [errorText,setErrorText]=React.useState(null);
  const pollTimerRef=React.useRef(null);
  const pollTokenRef=React.useRef(0);
  const startAbortRef=React.useRef(null);
  const mountedRef=React.useRef(true);

  const stopWait=React.useCallback(()=>{
    pollTokenRef.current+=1;
    if(pollTimerRef.current!==null){clearTimeout(pollTimerRef.current);pollTimerRef.current=null;}
    if(startAbortRef.current){startAbortRef.current.abort();startAbortRef.current=null;}
  },[]);

  React.useEffect(()=>{
    mountedRef.current=true;
    return ()=>{mountedRef.current=false;stopWait();};
  },[stopWait,item.name]);

  const pollUntilDone=React.useCallback((token,deadline)=>{
    const tick=async()=>{
      if(!mountedRef.current||pollTokenRef.current!==token)return;
      try{
        const view=await mcpOauthStatus(item.name);
        if(!mountedRef.current||pollTokenRef.current!==token)return;
        const status=mcpOauthStatusOf(view);
        const auth=mcpAuthorizationOf(view);
        if(status==='connected'||auth.state!=='waiting'){
          setSession(null);
          await onRefreshSuite();
          return;
        }
        setSession({authorizationUrl:auth.authorizationUrl,prefer:auth.prefer,waiting:true});
        if(Date.now()<deadline){
          pollTimerRef.current=setTimeout(tick,MCP_OAUTH_POLL_MS);
        }else{
          setSession(null);
        }
      }catch(err){
        if(!mountedRef.current||pollTokenRef.current!==token)return;
        setErrorText(redactDiagnostic(err?.message??err));
        setSession(null);
      }
    };
    pollTimerRef.current=setTimeout(tick,MCP_OAUTH_POLL_MS);
  },[item.name,onRefreshSuite]);

  const startAuth=async prefer=>{
    stopWait();
    setErrorText(null);
    setBusy(prefer);
    const ctrl=new AbortController();
    startAbortRef.current=ctrl;
    try{
      // ADR-052 D1/D2: control-plane action is `login` with `deferWait: true`; only loopback/auto waits
      // in the background (`state === 'waiting'`), whereas paste stays `idle` awaiting `/submit`.
      const view=await mcpOauthPost(item.name,'login',{prefer,deferWait:true},{signal:ctrl.signal});
      if(!mountedRef.current)return;
      const auth=mcpAuthorizationOf(view);
      const waiting=auth.state==='waiting';
      setSession({authorizationUrl:auth.authorizationUrl,prefer:auth.prefer??prefer,waiting});
      if(waiting){
        const token=pollTokenRef.current;
        pollUntilDone(token,Date.now()+mcpOauthWaitBudgetMs(item.suiteEntry));
      }
    }catch(err){
      if(!mountedRef.current||ctrl.signal.aborted)return;
      setErrorText(redactDiagnostic(err?.message??err));
    }finally{
      if(mountedRef.current)setBusy(null);
    }
  };

  const submitCode=async()=>{
    const trimmed=codeInput.trim();
    if(!trimmed)return;
    setErrorText(null);
    setBusy('submit');
    try{
      await mcpOauthPost(item.name,'submit',{code:trimmed});
      if(!mountedRef.current)return;
      setCodeInput('');
      stopWait();
      setSession(null);
      await onRefreshSuite();
    }catch(err){
      if(!mountedRef.current)return;
      setErrorText(redactDiagnostic(mcpRedactCode(err?.message??err,trimmed)));
    }finally{
      if(mountedRef.current)setBusy(null);
    }
  };

  const cancelAuth=async()=>{
    stopWait();
    setBusy('cancel');
    setErrorText(null);
    try{await mcpOauthPost(item.name,'cancel',{});}
    catch(err){if(mountedRef.current)setErrorText(redactDiagnostic(err?.message??err));}
    finally{if(mountedRef.current){setSession(null);setBusy(null);}}
  };

  const disconnect=async()=>{
    stopWait();
    setBusy('disconnect');
    setErrorText(null);
    try{
      await mcpOauthPost(item.name,'logout',{});
      if(mountedRef.current)await onRefreshSuite();
    }catch(err){
      if(mountedRef.current)setErrorText(redactDiagnostic(err?.message??err));
    }finally{
      if(mountedRef.current)setBusy(null);
    }
  };

  return h(Card,{title:t('sectionAccount'),description:t('suiteOauthHint'),'data-testid':'connector-suite-oauth-card'},
    h('div',{className:'omni-ui-stack'},
      errorText?h(Banner,{tone:'err',role:'alert'},errorText):null,
      session?.waiting?h(StatusLine,{tone:'loading'},t('suiteOauthWaiting')):null,
      session?.authorizationUrl?h('p',{className:'omni-ui-metaLine'},
        h('a',{href:session.authorizationUrl,target:'_blank',rel:'noreferrer noopener','data-testid':'connector-suite-oauth-link'},t('suiteOauthOpenLink')),
      ):null,
      session?.prefer==='paste'?h('div',{className:'omni-ui-stack'},
        h(PasswordInput,{
          value:codeInput,
          disabled:busy!==null,
          placeholder:t('suiteOauthCodePlaceholder'),
          showLabel:t('showSecret'),
          hideLabel:t('hideSecret'),
          'data-testid':'connector-suite-oauth-code',
          onChange:event=>setCodeInput(event.target.value),
        }),
        h(ActionGroup,{align:'start'},
          h(Button,{variant:'primary',size:'sm',busy:busy==='submit',disabled:!codeInput.trim()||busy!==null,'data-testid':'connector-suite-oauth-submit',onClick:()=>void submitCode()},t('suiteOauthSubmitCode')),
        ),
      ):null,
      h(ActionGroup,{align:'start'},
        h(Button,{variant:'primary',size:'sm',busy:busy==='loopback',disabled:busy!==null,'data-testid':'connector-suite-oauth-start',onClick:()=>void startAuth('loopback')},t('suiteOauthStart')),
        h(Button,{size:'sm',busy:busy==='paste',disabled:busy!==null,'data-testid':'connector-suite-oauth-paste',onClick:()=>void startAuth('paste')},t('suiteOauthPasteStart')),
        session?h(Button,{size:'sm',variant:'ghost',busy:busy==='cancel',disabled:busy!==null,'data-testid':'connector-suite-oauth-cancel',onClick:()=>void cancelAuth()},t('suiteOauthCancel')):null,
        item.state==='on'?h(Button,{size:'sm',variant:'danger-ghost',busy:busy==='disconnect',disabled:busy!==null,'data-testid':'connector-suite-oauth-logout',onClick:()=>void disconnect()},t('suiteOauthDisconnect')):null,
      ),
    ),
  );
}

const DISCLOSURE_POLICIES=new Set(['default','always-visible','on-demand']);

/**
 * ADR-162: one connector's progressive-disclosure policy.
 *
 * The policy is stored by connector NAME, not by row id (ADR-159). Two consequences are visible here:
 * a name shared by more than one connector pauses editing, because one switch would silently rewrite the
 * sibling's policy too; and an unreadable snapshot pauses it for the same fail-closed reason. The card owns
 * only this one field — the official connector form keeps its own fields and write path untouched.
 */
function DisclosurePolicyCard({t,item,allNames,suiteRemote}){
  const name=item&&typeof item.name==='string'?item.name:'';
  const supported=Boolean(name.length>0&&suiteRemote&&typeof suiteRemote.readMcpDisclosure==='function'&&typeof suiteRemote.setMcpServerDisclosure==='function');
  const [snapshot,setSnapshot]=React.useState(null);
  const [reading,setReading]=React.useState(false);
  const [saving,setSaving]=React.useState(false);
  const [saved,setSaved]=React.useState(false);
  const [hidden,setHidden]=React.useState(false);
  const [issue,setIssue]=React.useState(null);
  const mountedRef=React.useRef(true);
  const genRef=React.useRef(0);
  const readRef=React.useRef(null);
  React.useEffect(()=>{
    mountedRef.current=true;
    return()=>{mountedRef.current=false;genRef.current+=1;};
  },[]);
  const unsupportedError=err=>{
    const text=String(err?.code??'')+' '+String(err?.message??err);
    return /SUITE_NAMESPACE_MISSING|METHOD_NOT_FOUND|UNKNOWN_METHOD|NOT_IMPLEMENTED|not a function|not implemented|mcp\/disclosure-unavailable/iu.test(text);
  };
  const conflictError=err=>{
    const text=String(err?.code??'')+' '+String(err?.message??err);
    return /mcp\/disclosure-conflict|conflict|stale|revision|mismatch|cas/iu.test(text);
  };
  const load=async({clearIssue=true}={})=>{
    if(!supported)return;
    if(readRef.current!==null)return readRef.current;
    const gen=++genRef.current;
    setReading(true);
    const run=(async()=>{
      try{
        const value=unwrapRemoteResult(await suiteRemote.readMcpDisclosure());
        if(!mountedRef.current||gen!==genRef.current)return;
        if(!value||typeof value!=='object'||(!('unreadable' in value)&&typeof value.mode!=='string')){
          setSnapshot(null);
          setIssue({tone:'err',sentence:t('disclosureUnavailable')});
          return;
        }
        setSnapshot({...value});
        if(clearIssue)setIssue(null);
      }catch(err){
        if(!mountedRef.current||gen!==genRef.current)return;
        if(unsupportedError(err)){setHidden(true);return;}
        setSnapshot(null);
        if(clearIssue)setIssue({tone:'err',sentence:t('disclosureUnavailable'),raw:redactDiagnostic(err?.message??err)});
      }finally{
        if(mountedRef.current&&gen===genRef.current)setReading(false);
      }
    })();
    readRef.current=run;
    try{await run;}finally{readRef.current=null;}
  };
  React.useEffect(()=>{
    setSnapshot(null);setIssue(null);setSaved(false);setHidden(false);
    if(supported)void load();
  },[supported,name]);
  if(!supported||hidden)return null;
  const unreadable=snapshot!==null&&snapshot.unreadable!==null&&snapshot.unreadable!==undefined;
  const rawPolicy=snapshot!==null&&snapshot.servers&&typeof snapshot.servers[name]==='string'?snapshot.servers[name]:'default';
  const policy=DISCLOSURE_POLICIES.has(rawPolicy)?rawPolicy:'default';
  const sameNameCount=Array.isArray(allNames)?allNames.filter(other=>other===name).length:1;
  const duplicate=sameNameCount>1;
  const disabled=reading||saving||duplicate||unreadable||snapshot===null;
  const save=async nextPolicy=>{
    if(disabled||snapshot===null||nextPolicy===policy)return;
    setSaving(true);setSaved(false);setIssue(null);
    const gen=++genRef.current;
    try{
      const value=unwrapRemoteResult(await suiteRemote.setMcpServerDisclosure(name,nextPolicy,snapshot.revision));
      if(!mountedRef.current||gen!==genRef.current)return;
      const base=value&&typeof value==='object'?value:{};
      setSnapshot(current=>current===null?current:({
        ...current,
        revision:Number.isFinite(base.revision)?base.revision:current.revision,
        mode:base.mode==='auto'||base.mode==='always'||base.mode==='off'?base.mode:current.mode,
        threshold:Number.isFinite(base.threshold)?base.threshold:current.threshold,
        servers:base.servers&&typeof base.servers==='object'?base.servers:current.servers,
        unreadable:null,
      }));
      setSaved(true);
    }catch(err){
      if(!mountedRef.current||gen!==genRef.current)return;
      if(conflictError(err)){
        setIssue({tone:'warn',sentence:t('disclosureConflict')});
        // Re-read for the latest revision, but keep the conflict notice: it is the reason the user must choose again.
        void load({clearIssue:false});
      }else{
        setIssue({tone:'err',sentence:t('disclosureSaveFailed'),raw:redactDiagnostic(err?.message??err)});
      }
    }finally{
      if(mountedRef.current)setSaving(false);
    }
  };
  const statusKey=policy==='always-visible'?'disclosureAlwaysHint':policy==='on-demand'?'disclosureOnDemandHint':'disclosureDefaultHint';
  return h(Card,{title:t('sectionDisclosure'),'data-testid':'connector-disclosure-card'},
    h('div',{className:'omni-ui-stack'},
      duplicate?h(Banner,{tone:'warn',role:'status','data-testid':'connector-disclosure-duplicate'},fill(t('disclosureDuplicate'),{count:sameNameCount,name})):null,
      unreadable?h(Banner,{tone:'warn',role:'status','data-testid':'connector-disclosure-unreadable'},t('disclosureUnreadable')):null,
      issue?h(Banner,{tone:issue.tone,role:issue.tone==='err'?'alert':'status','data-testid':'connector-disclosure-feedback'},
        h('div',{className:'omni-ui-stack'},
          h('span',null,issue.sentence),
          issue.raw?h(DiagnosticDisclosure,{title:t('technicalDetails'),text:issue.raw}):null,
          issue.tone==='err'&&snapshot===null?h(ActionGroup,{align:'start'},
            h(Button,{size:'sm',busy:reading,onClick:()=>void load(),'data-testid':'connector-disclosure-retry'},t('disclosureReload'))):null)):null,
      snapshot===null&&reading?h(StatusLine,{tone:'loading','data-testid':'connector-disclosure-loading'},t('disclosureLoading')):null,
      snapshot!==null?h(Field,{label:t('sectionDisclosure'),hint:t('disclosureHint')},
        h('div',{'data-testid':'connector-disclosure-mode'},
          h(CapsuleSwitch,{
            'aria-label':t('sectionDisclosure'),
            value:policy,
            disabled,
            options:[
              {id:'default',label:t('disclosureDefault')},
              {id:'always-visible',label:t('disclosureAlways')},
              {id:'on-demand',label:t('disclosureOnDemand')},
            ],
            onChange:next=>{void save(next);},
          }))):null,
      snapshot!==null&&!unreadable?h(StatusLine,{tone:saved?'ok':'neutral','data-testid':'connector-disclosure-summary'},saved?t('disclosureSaved'):t(statusKey)):null,
    ));
}

export function ConnectorDetailView({
  t,
  mode,
  templateSpec,
  canCreateFromTemplate=true,
  item,
  allNames,
  connectorsRemote,
  mcpManagerRemote,
  suiteRemote,
  revision,
  templateRevision,
  purposesSnapshot,
  renderFactorySlot,
  onBack,
  onReload,
  onRefreshSuite,
  onCommitOfficialSave,
  onCommitOfficialDelete,
  onTemplateWriteResult,
  onPurposeWriteResult,
  onToggleItem,
}){
  const itemIdentity=mode==='new'?('new:'+(templateSpec?.id??'custom')):('server:'+(item?.id??'missing'));
  const itemSnapshotKey=mode==='server'&&item
    ?JSON.stringify([item.owner,item.raw??null,item.suiteEntry?.transport??null,item.suiteEntry?.command??null,item.suiteEntry?.args??null,item.suiteEntry?.cwd??null,item.suiteEntry?.staticClientId??null,item.suiteEntry?.authorizationTimeoutMs??null])
    :'';
  const [form,setForm]=React.useState(()=>initialFormState(mode,templateSpec,item,allNames));
  const [dirty,setDirty]=React.useState(false);
  const [baselineRevision,setBaselineRevision]=React.useState(revision);
  const [problems,setProblems]=React.useState([]);
  const [saveBusy,setSaveBusy]=React.useState(false);
  const [saveError,setSaveError]=React.useState(null);
  const [conflict,setConflict]=React.useState(false);
  const [stdioSavePrompt,setStdioSavePrompt]=React.useState(null);
  const [stdioSaveAck,setStdioSaveAck]=React.useState(false);
  const [converting,setConverting]=React.useState(false);
  const [probeBusy,setProbeBusy]=React.useState(false);
  const [probeResult,setProbeResult]=React.useState(null);
  const [purposeDraft,setPurposeDraft]=React.useState(()=>item?String(purposesSnapshot?.purposes?.[item.id]??''):'');
  const [purposeBusy,setPurposeBusy]=React.useState(false);
  const [purposeFeedback,setPurposeFeedback]=React.useState(null);
  const [deleteArmed,setDeleteArmed]=React.useState(false);
  const [deleteBusy,setDeleteBusy]=React.useState(false);
  const deleteTimerRef=React.useRef(null);
  const probeAbortRef=React.useRef(null);
  const mountedRef=React.useRef(true);
  const lastIdentityRef=React.useRef(itemIdentity);
  const lastSnapshotKeyRef=React.useRef(itemSnapshotKey);

  React.useEffect(()=>{
    mountedRef.current=true;
    return ()=>{
      mountedRef.current=false;
      if(deleteTimerRef.current!==null){clearTimeout(deleteTimerRef.current);deleteTimerRef.current=null;}
      if(probeAbortRef.current){probeAbortRef.current.abort();probeAbortRef.current=null;}
    };
  },[]);

  const cancelActiveProbe=React.useCallback(()=>{
    if(probeAbortRef.current){
      probeAbortRef.current.abort();
      probeAbortRef.current=null;
    }
    setProbeBusy(false);
  },[]);

  const resetFormFromCurrent=React.useCallback(()=>{
    cancelActiveProbe();
    setForm(initialFormState(mode,templateSpec,item,allNames));
    setDirty(false);
    setBaselineRevision(revision);
    setProblems([]);
    setSaveError(null);
    setConflict(false);
    setStdioSavePrompt(null);
    setStdioSaveAck(false);
    setProbeResult(null);
    setDeleteArmed(false);
    if(deleteTimerRef.current!==null){clearTimeout(deleteTimerRef.current);deleteTimerRef.current=null;}
  },[cancelActiveProbe,mode,templateSpec,item,allNames,revision]);

  // Re-initialize ONLY when switching identity, or when an untouched edit view receives updated item data.
  // Unrelated list revisions never wipe unsaved user edits.
  React.useEffect(()=>{
    if(lastIdentityRef.current!==itemIdentity){
      lastIdentityRef.current=itemIdentity;
      lastSnapshotKeyRef.current=itemSnapshotKey;
      resetFormFromCurrent();
      return;
    }
    if(mode==='server'&&!dirty&&lastSnapshotKeyRef.current!==itemSnapshotKey){
      lastSnapshotKeyRef.current=itemSnapshotKey;
      setForm(initialFormState(mode,templateSpec,item,allNames));
      setBaselineRevision(revision);
    }
  },[itemIdentity,itemSnapshotKey,mode,dirty,resetFormFromCurrent,templateSpec,item,allNames,revision]);

  // Keep baselineRevision aligned with live list revisions while the form is untouched (e.g. after in-detail toggle).
  React.useEffect(()=>{
    if(!dirty)setBaselineRevision(revision);
  },[dirty,revision]);

  // If the official revision changes while a stdio save confirmation dialog is open, revoke confirmation.
  React.useEffect(()=>{
    if(stdioSavePrompt===null)return;
    if(stdioSavePrompt.isOfficial&&stdioSavePrompt.expectedRevision!==revision){
      setStdioSavePrompt(null);
      setStdioSaveAck(false);
      setConflict(true);
    }
  },[stdioSavePrompt,revision]);

  React.useEffect(()=>{
    if(!item)return;
    setPurposeDraft(String(purposesSnapshot?.purposes?.[item.id]??''));
  },[item?.id,purposesSnapshot?.revision]);

  if(mode==='server'&&!item){
    return h('div',{className:'omni-ui-stack','data-testid':'connector-detail-gone'},
      h(ActionGroup,{align:'start'},
        h(Button,{variant:'ghost',size:'sm',onClick:onBack,'data-testid':'connector-back-btn'},t('backToList')),
      ),
      h(Banner,{tone:'warn',role:'status'},t('serverGone')),
    );
  }

  const patchForm=patch=>{
    cancelActiveProbe();
    setForm(prev=>({...prev,...patch}));
    setDirty(true);
    setProblems([]);
    setSaveError(null);
    setProbeResult(null);
  };

  const templateCopy=templateSpec?TEMPLATE_COPY[templateSpec.id]:null;
  const title=mode==='new'
    ?(templateSpec?fill(t('detailNewTemplateTitle'),{template:templateCopy?t(templateCopy.titleKey):templateSpec.id}):t('detailNewTitle'))
    :fill(t('detailEditTitle'),{name:item.name});

  const canEditOfficial=mode==='new'?form.setupKind==='official':(item.owner==='official'&&Boolean(item.raw));
  const canEditSuite=mode==='new'
    ?form.setupKind==='suite-oauth'
    :(item.owner==='suite-oauth'||item.owner==='suite-patch'||item.owner==='suite-managed');
  const managedLaunchHidden=mode==='server'&&form.setupKind==='suite-managed'&&item?.transport==='stdio'&&typeof item?.suiteEntry?.command!=='string';
  const isReadonly=mode==='server'&&!canEditOfficial&&!canEditSuite;
  const templateCreateBlocked=mode==='new'&&Boolean(templateSpec)&&!canCreateFromTemplate;

  const takenNames=mode==='server'&&item
    ?allNames.filter(name=>name!==item.name)
    :allNames;

  const executeOfficialSave=async(payload,expectedRevision)=>{
    setSaveBusy(true);
    try{
      const result=onCommitOfficialSave
        ?await onCommitOfficialSave({
          mode,
          payload,
          expectedRevision,
          rowId:mode==='server'?item.id:undefined,
          templateId:mode==='new'?templateSpec?.id??null:null,
          t,
        })
        :await (async()=>{
          const res=await connectorsRemote.saveServer(payload,expectedRevision,mode==='server'?item.id:undefined);
          if(!res||res.ok!==true){
            const code=res?.error?.code;
            return {ok:false,conflict:code==='connectors/conflict',refused:code==='connectors/refused',message:redactDiagnostic(res?.error?.message??'')};
          }
          return {ok:true};
        })();
      if(!mountedRef.current)return;
      if(!result||result.ok!==true){
        if(result?.conflict){setConflict(true);return;}
        setSaveError(result?.refused&&result.message?fill(t('refusedNotice'),{message:result.message}):(result?.message||t('saveFailed')));
        return;
      }
      setDirty(false);
      onBack();
    }catch(err){
      if(mountedRef.current)setSaveError(redactDiagnostic(err?.message??err)||t('saveFailed'));
    }finally{
      if(mountedRef.current)setSaveBusy(false);
    }
  };

  const executeSuiteSave=async(trimmedName,suiteDraft)=>{
    setSaveBusy(true);
    try{
      if(mode==='new'){
        unwrapRemoteResult(await suiteRemote.addMcpServer(suiteDraft));
      }else{
        unwrapRemoteResult(await suiteRemote.updateMcpServer(item.id,suiteDraft));
      }
      showToast({text:fill(t('savedToast'),{name:trimmedName}),kind:'suite-connectors',tone:'ok',durationMs:3500,closeLabel:t('close')});
      await onRefreshSuite?.();
      if(mountedRef.current){
        setDirty(false);
        onBack();
      }
    }catch(err){
      if(mountedRef.current)setSaveError(redactDiagnostic(err?.message??err)||t('saveFailed'));
    }finally{
      if(mountedRef.current)setSaveBusy(false);
    }
  };

  const handleSave=async event=>{
    event?.preventDefault?.();
    if(saveBusy)return;
    setSaveError(null);
    setConflict(false);

    if(templateCreateBlocked){
      setSaveError(t('templateCreateDisabledHint'));
      return;
    }

    if(canEditOfficial){
      const draft=formToDraft(form);
      const nextProblems=validateOfficialDraft(draft,takenNames,item?.raw??{});
      if(nextProblems.length>0){
        setProblems(nextProblems);
        return;
      }
      const payload=toOfficialServerDraft(draft);
      const expectedRevision=mode==='server'?baselineRevision:revision;
      if(payload.transport==='stdio'&&(mode==='new'||item?.state!=='off')){
        setStdioSaveAck(false);
        setStdioSavePrompt({
          isOfficial:true,
          name:payload.name,
          command:payload.command,
          expectedRevision,
          run:()=>executeOfficialSave(payload,expectedRevision),
        });
        return;
      }
      await executeOfficialSave(payload,expectedRevision);
      return;
    }

    if(canEditSuite&&suiteRemote){
      const trimmedName=form.serverName.trim();
      const trimmedUrl=form.serverUrl.trim();
      const suiteProblems=[];
      if(!trimmedName)suiteProblems.push('name-invalid');
      if(form.transport!=='stdio'){
        let validUrl=false;
        if(mode==='server'&&!trimmedUrl)validUrl=true;
        else{
          try{
            const parsed=new URL(trimmedUrl);
            validUrl=parsed.protocol==='http:'||parsed.protocol==='https:';
          }catch{validUrl=false;}
        }
        if(!validUrl)suiteProblems.push('url-invalid');
      }else if(!managedLaunchHidden&&!form.commandText.trim()){
        suiteProblems.push('command-missing');
      }
      let parsedTimeout;
      if(form.setupKind==='suite-oauth'&&form.authTimeoutText.trim()!==''){
        const n=Number(form.authTimeoutText.trim());
        if(!Number.isInteger(n)||n<AUTH_TIMEOUT_MIN||n>AUTH_TIMEOUT_MAX){
          setSaveError(t('errTimeoutRange'));
          return;
        }
        parsedTimeout=n;
      }
      if(suiteProblems.length>0){
        setProblems(suiteProblems);
        return;
      }
      const trimmedCommand=form.commandText.trim();
      const parsedArgs=form.argsText.split(/\r?\n/u).map(line=>line.trim()).filter(Boolean);
      const suiteDraft={
        name:trimmedName,
        ...(mode==='new'?{kind:form.setupKind==='suite-oauth'?'oauth':'static'}:{}),
        transport:form.transport,
        ...(trimmedUrl?{url:trimmedUrl}:{}),
        ...(form.transport==='stdio'?{
          ...(trimmedCommand?{command:trimmedCommand}:{}),
          ...(!managedLaunchHidden||form.argsTouched?{args:parsedArgs}:{}),
          ...(form.cwdText.trim()?{cwd:form.cwdText.trim()}:{}),
          ...(form.setupKind!=='suite-oauth'&&form.envMode==='clear'?{env:[]}:{}),
        }:{
          ...(form.setupKind!=='suite-oauth'&&form.headersMode==='clear'?{headers:[]}:{}),
        }),
        ...(form.setupKind==='suite-oauth'?{
          ...(form.oauthAppId.trim()?{staticClientId:form.oauthAppId.trim()}:{}),
          ...(parsedTimeout!==undefined?{authorizationTimeoutMs:parsedTimeout}:{}),
        }:{}),
      };
      if(form.transport==='stdio'&&(mode==='new'||item?.state!=='off')){
        setStdioSaveAck(false);
        setStdioSavePrompt({
          isOfficial:false,
          name:trimmedName,
          command:trimmedCommand||item?.name||trimmedName,
          expectedRevision:revision,
          run:()=>executeSuiteSave(trimmedName,suiteDraft),
        });
        return;
      }
      await executeSuiteSave(trimmedName,suiteDraft);
    }
  };

  const confirmStdioSave=async()=>{
    const pending=stdioSavePrompt;
    if(!pending||!stdioSaveAck)return;
    setStdioSavePrompt(null);
    setStdioSaveAck(false);
    if(pending.isOfficial&&pending.expectedRevision!==revision){
      setConflict(true);
      return;
    }
    await pending.run();
  };

  const handleDetailToggle=async nextEnabled=>{
    if(!item||!onToggleItem)return;
    setSaveError(null);
    setConflict(false);
    const res=await onToggleItem(item,nextEnabled);
    if(!mountedRef.current||!res||res.ok||res.cancelled)return;
    if(res.conflict){
      setConflict(true);
      return;
    }
    if(res.text)setSaveError(res.text);
  };

  const handleConvertToCustom=async()=>{
    if(!item||!suiteRemote||converting)return;
    setConverting(true);
    setSaveError(null);
    try{
      const next=unwrapRemoteResult(await suiteRemote.unbindConnectorTemplate({
        rowId:item.id,
        expectedRevision:templateRevision,
      }));
      if(!mountedRef.current)return;
      if(next)onTemplateWriteResult?.(next);
      showToast({text:fill(t('convertedToast'),{name:item.name}),kind:'suite-connectors',tone:'ok',durationMs:3500,closeLabel:t('close')});
    }catch(err){
      if(mountedRef.current)setSaveError(redactDiagnostic(err?.message??err));
    }finally{
      if(mountedRef.current)setConverting(false);
    }
  };

  const handleProbe=async()=>{
    if(!item||probeBusy||!item.probeable||dirty)return;
    if(probeAbortRef.current)probeAbortRef.current.abort();
    const ctrl=new AbortController();
    probeAbortRef.current=ctrl;
    setProbeBusy(true);
    setProbeResult(null);
    try{
      if(item.owner==='official'&&mcpManagerRemote&&typeof mcpManagerRemote.probe==='function'){
        const res=await mcpManagerRemote.probe(item.name,ctrl.signal);
        if(!mountedRef.current||ctrl.signal.aborted||probeAbortRef.current!==ctrl)return;
        if(res&&res.ok===true&&res.value?.ok===true){
          const count=Array.isArray(res.value.toolNames)?res.value.toolNames.length:0;
          setProbeResult({ok:true,count,truncated:Boolean(res.value.truncated)});
        }else{
          const rawMsg=res?.ok===true?res.value?.message:res?.error?.message;
          setProbeResult({ok:false,diagnostic:redactDiagnostic(rawMsg||'Probe failed')});
        }
      }else if(suiteRemote&&typeof suiteRemote.probeMcpServer==='function'){
        const res=unwrapRemoteResult(await suiteRemote.probeMcpServer(item.id));
        if(!mountedRef.current||ctrl.signal.aborted||probeAbortRef.current!==ctrl)return;
        const rt=res?.runtime;
        if(rt&&rt.state==='connected'){
          setProbeResult({ok:true,count:typeof rt.toolCount==='number'?rt.toolCount:0,truncated:false});
        }else{
          setProbeResult({ok:false,diagnostic:redactDiagnostic(rt?.error??rt?.state??'Probe failed')});
        }
      }
    }catch(err){
      if(mountedRef.current&&!ctrl.signal.aborted&&probeAbortRef.current===ctrl){
        setProbeResult({ok:false,diagnostic:redactDiagnostic(err?.message??err)});
      }
    }finally{
      if(mountedRef.current&&probeAbortRef.current===ctrl){
        probeAbortRef.current=null;
        setProbeBusy(false);
      }
    }
  };

  const handleSavePurpose=async nextText=>{
    if(!item||!suiteRemote||purposeBusy)return;
    const trimmed=String(nextText??'').trim();
    if(trimmed.length>PURPOSE_MAX){
      setPurposeFeedback({tone:'err',text:t('purposeTooLong')});
      return;
    }
    setPurposeBusy(true);
    setPurposeFeedback(null);
    try{
      const result=unwrapRemoteResult(await suiteRemote.writeMcpPurpose({
        rowId:item.id,
        purpose:trimmed,
        expectedRevision:purposesSnapshot?.revision??0,
      }));
      if(!mountedRef.current)return;
      if(result)onPurposeWriteResult?.(result);
      setPurposeDraft(trimmed);
      setPurposeFeedback({tone:'ok',text:t('purposeSaved')});
    }catch(err){
      if(!mountedRef.current)return;
      const msg=String(err?.code??err?.message??'');
      setPurposeFeedback({
        tone:'err',
        text:/conflict|revision|stale/iu.test(msg)?t('purposeConflict'):t('purposeUnavailable'),
      });
    }finally{
      if(mountedRef.current)setPurposeBusy(false);
    }
  };

  const handleDeleteClick=async()=>{
    if(!item||deleteBusy)return;
    if(!deleteArmed){
      setDeleteArmed(true);
      if(deleteTimerRef.current!==null)clearTimeout(deleteTimerRef.current);
      deleteTimerRef.current=setTimeout(()=>{
        deleteTimerRef.current=null;
        if(mountedRef.current)setDeleteArmed(false);
      },DELETE_ARM_MS);
      return;
    }
    if(deleteTimerRef.current!==null){clearTimeout(deleteTimerRef.current);deleteTimerRef.current=null;}
    setDeleteBusy(true);
    setSaveError(null);
    setConflict(false);
    try{
      if(item.owner==='official'){
        const result=onCommitOfficialDelete
          ?await onCommitOfficialDelete({item,expectedRevision:baselineRevision,t})
          :await (async()=>{
            const res=await connectorsRemote.removeServer(item.id,baselineRevision);
            if(!res||res.ok!==true){
              return {ok:false,conflict:res?.error?.code==='connectors/conflict',message:redactDiagnostic(res?.error?.message??'')};
            }
            return {ok:true};
          })();
        if(!mountedRef.current)return;
        if(!result||result.ok!==true){
          if(result?.conflict){setConflict(true);setDeleteArmed(false);return;}
          setSaveError(result?.message||t('saveFailed'));
          setDeleteArmed(false);
          return;
        }
        onBack();
        return;
      }
      if(suiteRemote&&typeof suiteRemote.removeMcpServer==='function'){
        unwrapRemoteResult(await suiteRemote.removeMcpServer(item.id));
        showToast({text:fill(t('deletedToast'),{name:item.name}),kind:'suite-connectors',tone:'ok',durationMs:3500,closeLabel:t('close')});
        await onRefreshSuite?.();
        if(mountedRef.current)onBack();
      }
    }catch(err){
      if(mountedRef.current){
        setSaveError(redactDiagnostic(err?.message??err)||t('saveFailed'));
        setDeleteArmed(false);
      }
    }finally{
      if(mountedRef.current)setDeleteBusy(false);
    }
  };

  const activeTemplateSpec=mode==='new'?templateSpec:item?.classification?.template??null;
  const templateStatus=item?.classification?.kind==='template'?item.classification.status:null;
  const templateOutdated=item?.classification?.kind==='template'&&item.classification.outdated===true;
  const statusBadge=item?statusBadgeFor(t,item.state):null;
  const urlOptions=Array.isArray(activeTemplateSpec?.alternateUrls)?activeTemplateSpec.alternateUrls:[];
  const matchedPresetUrl=urlOptions.find(opt=>opt.url===form.serverUrl)?.url??'';
  const showDeleteSection=mode==='server'&&item&&(item.inherited||item.removable||item.owner==='official');
  const showAdvancedSection=form.setupKind!=='suite-oauth';
  const storedHeadersCount=typeof item?.suiteEntry?.headerCount==='number'?item.suiteEntry.headerCount:0;
  const storedEnvCount=typeof item?.suiteEntry?.envCount==='number'?item.suiteEntry.envCount:0;

  return h('div',{className:'omni-ui-stack','data-testid':'connector-detail-view'},
    h(ActionGroup,{align:'between'},
      h(Button,{variant:'ghost',size:'sm',disabled:saveBusy||deleteBusy,onClick:onBack,'data-testid':'connector-back-btn'},t('backToList')),
      item&&item.toggleable?h(Switch,{
        label:item.state==='off'?t('off'):t('on'),
        checked:item.state!=='off',
        'aria-label':fill(t('enabledLabel'),{name:item.name}),
        'data-testid':'connector-detail-toggle',
        onChange:event=>void handleDetailToggle(event.target.checked),
      }):null,
    ),
    h('div',{className:'omni-ui-badgeRow'},
      h('h3',{className:'omni-ui-cardTitle'},title),
      statusBadge?h(Badge,{tone:statusBadge.tone,'data-testid':'connector-detail-status'},statusBadge.label):null,
      item?.inherited?h(Badge,{tone:'muted'},t('inheritedBadge')):null,
    ),
    conflict?h(Banner,{tone:'warn',role:'alert','data-testid':'connector-conflict-banner'},
      h('div',{className:'omni-ui-stack'},
        h('span',null,t('conflictNotice')),
        h(ActionGroup,{align:'start'},
          h(Button,{size:'sm',onClick:()=>{resetFormFromCurrent();onReload?.();},'data-testid':'connector-reload-btn'},t('reload')),
        ),
      ),
    ):null,
    templateCreateBlocked?h(Banner,{tone:'warn',role:'status','data-testid':'connector-template-blocked'},t('templateCreateDisabledHint')):null,
    saveError?h(Banner,{tone:'err',role:'alert','data-testid':'connector-save-error'},saveError):null,
    item?.error?h(Banner,{tone:'err',role:'alert','data-testid':'connector-runtime-error'},
      h('div',{className:'omni-ui-stack'},
        h('span',null,t('statusFailed')),
        h(DiagnosticDisclosure,{title:t('technicalDetails'),text:redactDiagnostic(item.error)}),
      ),
    ):null,
    templateOutdated&&templateStatus==='active'?h(Banner,{tone:'neutral',role:'note','data-testid':'connector-template-outdated'},t('templateOutdatedNotice')):null,
    templateStatus==='deprecated'?h(Banner,{tone:'warn',role:'note','data-testid':'connector-template-deprecated'},t('templateDeprecatedNotice')):null,
    templateStatus==='retired'?h(Banner,{tone:'warn',role:'note','data-testid':'connector-template-retired'},t('templateRetiredNotice')):null,
    templateStatus==='unknown'?h(Banner,{tone:'warn',role:'note','data-testid':'connector-template-unknown'},t('templateUnknownNotice')):null,
    item?.classification?.kind==='template'&&suiteRemote?h(ActionGroup,{align:'start'},
      h(Button,{
        size:'sm',
        variant:'ghost',
        busy:converting,
        'data-testid':'connector-convert-custom-btn',
        onClick:()=>void handleConvertToCustom(),
      },converting?t('converting'):t('convertToCustom')),
    ):null,
    activeTemplateSpec?h(TemplateGuideBlock,{t,templateSpec:activeTemplateSpec,collapsible:mode==='server'}):null,
    mode==='server'&&item.owner==='official'&&item.state==='on'&&item.hasOfficialOauth&&typeof renderFactorySlot==='function'
      ?h(Card,{title:t('sectionAccount'),'data-testid':'connector-official-account-card'},
        renderFactorySlot('connector.account',{account:'mcp:'+item.name,presentation:'section'}),
      )
      :null,
    mode==='server'&&item.owner==='suite-oauth'
      ?h(SuiteOauthSection,{t,item,onRefreshSuite})
      :null,
    mode==='server'&&item.owner==='official'&&!item.raw
      ?h(Banner,{tone:'warn',role:'status','data-testid':'connector-unreadable-raw'},t('unreadableRaw'))
      :null,
    isReadonly&&!(item.owner==='official'&&!item.raw)
      ?h(Card,{title:t('sectionBasic'),'data-testid':'connector-readonly-card'},
        h('div',{className:'omni-ui-stack'},
          h(Banner,{tone:'neutral',role:'note'},item.owner==='bundle'?t('bundleReadonlyNotice'):t('readonlyNotice')),
          h(KeyValueList,{items:[
            {label:t('fieldTransportSummary'),value:item.transport==='stdio'?t('transportStdio'):t('transportHttp')},
            ...(item.suiteEntry?.command?[{label:t('fieldCommandSummary'),value:item.suiteEntry.command,mono:true}]:[]),
            ...(typeof item.suiteEntry?.headerCount==='number'?[{label:t('fieldHeadersCount'),value:String(item.suiteEntry.headerCount)}]:[]),
            ...(typeof item.suiteEntry?.envCount==='number'?[{label:t('fieldEnvCount'),value:String(item.suiteEntry.envCount)}]:[]),
          ]}),
        ),
      )
      :null,
    canEditOfficial||canEditSuite
      ?h('form',{onSubmit:handleSave,className:'omni-ui-stack','data-testid':'connector-edit-form'},
        h(Card,{title:t('sectionBasic')},
          h('div',{className:'omni-ui-stack'},
            mode==='new'&&!templateSpec&&suiteRemote?h(Field,{label:t('fieldServerKind')},
              h(CapsuleSwitch,{
                'aria-label':t('fieldServerKind'),
                value:form.setupKind,
                options:[
                  {id:'official',label:t('kindOfficial')},
                  {id:'suite-oauth',label:t('kindSuiteOauth')},
                ],
                onChange:next=>patchForm({
                  setupKind:next,
                  transport:next==='suite-oauth'?'streamable-http':form.transport,
                  authKind:next==='suite-oauth'?'oauth':form.authKind,
                }),
              }),
            ):null,
            h(FormGrid,{columns:'2'},
              h(Field,{
                label:t('fieldName'),
                required:true,
                hint:form.authKind==='oauth'?t('fieldNameOauthHint'):t('fieldNameHint'),
                error:problems.includes('name-invalid')?t('errNameInvalid'):problems.includes('name-taken')?t('errNameTaken'):problems.includes('name-oauth')?t('errNameOauth'):undefined,
              },
                h(TextInput,{
                  value:form.serverName,
                  disabled:saveBusy||mode==='server',
                  'data-testid':'connector-name-input',
                  onChange:event=>patchForm({serverName:event.target.value}),
                }),
              ),
              form.setupKind==='official'&&!templateSpec?h(Field,{label:t('fieldTransport')},
                h(CapsuleSwitch,{
                  'aria-label':t('fieldTransport'),
                  value:form.transport,
                  disabled:saveBusy,
                  options:[
                    {id:'streamable-http',label:t('transportHttp')},
                    {id:'stdio',label:t('transportStdio')},
                  ],
                  onChange:next=>patchForm({transport:next}),
                }),
              ):null,
            ),
            form.transport==='streamable-http'&&urlOptions.length>1?h(Field,{label:t('fieldEndpointPreset')},
              h(Select,{
                value:matchedPresetUrl,
                disabled:saveBusy,
                'data-testid':'connector-endpoint-select',
                onChange:event=>{if(event.target.value)patchForm({serverUrl:event.target.value});},
              },
                urlOptions.map(opt=>h('option',{key:opt.url,value:opt.url},t(opt.labelKey))),
              ),
            ):null,
            form.transport==='streamable-http'?h(Field,{
              label:t('fieldUrl'),
              required:mode==='new'||canEditOfficial,
              hint:mode==='server'&&canEditSuite?t('suiteUrlKeepHint'):undefined,
              error:problems.includes('url-invalid')?t('errUrlInvalid'):undefined,
            },
              h(TextInput,{
                value:form.serverUrl,
                disabled:saveBusy,
                placeholder:t('fieldUrlPlaceholder'),
                'data-testid':'connector-url-input',
                onChange:event=>patchForm({serverUrl:event.target.value}),
              }),
            ):h('div',{className:'omni-ui-stack'},
              h(Field,{
                label:t('fieldCommand'),
                required:!managedLaunchHidden,
                hint:managedLaunchHidden?t('suiteCommandKeepHint'):undefined,
                error:problems.includes('command-missing')?t('errCommandMissing'):undefined,
              },
                h(TextInput,{
                  value:form.commandText,
                  disabled:saveBusy,
                  placeholder:t('fieldCommandPlaceholder'),
                  'data-testid':'connector-command-input',
                  onChange:event=>patchForm({commandText:event.target.value}),
                }),
              ),
              h(Field,{label:t('fieldArgs')},
                h(TextArea,{
                  value:form.argsText,
                  disabled:saveBusy,
                  rows:3,
                  'data-testid':'connector-args-input',
                  onChange:event=>patchForm({argsText:event.target.value,argsTouched:true}),
                }),
              ),
              h(Field,{label:t('fieldCwd')},
                h(TextInput,{
                  value:form.cwdText,
                  disabled:saveBusy,
                  'data-testid':'connector-cwd-input',
                  onChange:event=>patchForm({cwdText:event.target.value}),
                }),
              ),
            ),
          ),
        ),
        form.transport==='streamable-http'&&canEditOfficial?h(Card,{title:t('sectionAuth')},
          h('div',{className:'omni-ui-stack'},
            !templateSpec?h(Field,{label:t('fieldAuth')},
              h(CapsuleSwitch,{
                'aria-label':t('fieldAuth'),
                value:form.authKind,
                disabled:saveBusy,
                options:[
                  {id:'none',label:t('authNone')},
                  {id:'token',label:t('authToken')},
                  {id:'oauth',label:t('authOauth')},
                ],
                onChange:next=>patchForm({authKind:next}),
              }),
            ):null,
            form.authKind==='token'?h(Field,{
              label:t('fieldToken'),
              required:!form.tokenRef,
              hint:form.tokenRef?fill(t('fieldTokenSavedHint'),{ref:form.tokenRef}):undefined,
              error:problems.includes('token-missing')?t('errTokenMissing'):undefined,
            },
              h(PasswordInput,{
                value:form.tokenText,
                disabled:saveBusy,
                placeholder:form.tokenRef?t('rowValueSavedPlaceholder'):t('fieldTokenPlaceholder'),
                showLabel:t('showSecret'),
                hideLabel:t('hideSecret'),
                'data-testid':'connector-token-input',
                onChange:event=>patchForm({tokenText:event.target.value}),
              }),
            ):null,
            form.authKind==='oauth'?h(FormGrid,{columns:'2'},
              h(Field,{label:t('fieldClientId')},
                h(TextInput,{
                  value:form.oauthAppId,
                  disabled:saveBusy,
                  'data-testid':'connector-oauth-app-id',
                  onChange:event=>patchForm({oauthAppId:event.target.value}),
                }),
              ),
              h(Field,{label:t('fieldOauthScopes'),hint:t('fieldOauthScopesHint')},
                h(TextInput,{
                  value:form.oauthScopesText,
                  disabled:saveBusy,
                  'data-testid':'connector-oauth-scopes',
                  onChange:event=>patchForm({oauthScopesText:event.target.value}),
                }),
              ),
            ):null,
          ),
        ):null,
        form.setupKind==='suite-oauth'?h(Card,{title:t('sectionAuth')},
          h(FormGrid,{columns:'2'},
            h(Field,{label:t('fieldClientId')},
              h(TextInput,{
                value:form.oauthAppId,
                disabled:saveBusy,
                'data-testid':'connector-suite-app-id',
                onChange:event=>patchForm({oauthAppId:event.target.value}),
              }),
            ),
            h(Field,{label:t('fieldAuthTimeout')},
              h(NumberInput,{
                value:form.authTimeoutText,
                min:AUTH_TIMEOUT_MIN,
                max:AUTH_TIMEOUT_MAX,
                disabled:saveBusy,
                'data-testid':'connector-suite-auth-timeout',
                onChange:event=>patchForm({authTimeoutText:event.target.value}),
              }),
            ),
          ),
        ):null,
        showAdvancedSection?h(Disclosure,{title:t('sectionAdvanced'),defaultOpen:problems.some(p=>p.startsWith('row-')||p==='authorization-header')},
          problems.includes('authorization-header')?h(Banner,{tone:'err',role:'alert'},t('errAuthHeader')):null,
          problems.includes('row-key-missing')?h(Banner,{tone:'err',role:'alert'},t('errRowKeyMissing')):null,
          problems.includes('row-key-reserved')?h(Banner,{tone:'err',role:'alert'},t('errRowKeyReserved')):null,
          problems.includes('row-key-duplicate')?h(Banner,{tone:'err',role:'alert'},t('errRowKeyDuplicate')):null,
          problems.includes('row-secret-missing')?h(Banner,{tone:'err',role:'alert'},t('errRowSecretMissing')):null,
          form.transport==='stdio'
            ?h(Field,{label:t('fieldEnv')},
              canEditSuite&&mode==='server'?h('div',{className:'omni-ui-stack'},
                h(CapsuleSwitch,{
                  'aria-label':t('fieldEnv'),
                  value:form.envMode,
                  disabled:saveBusy,
                  options:[
                    {id:'keep',label:t('fieldKeepStored')},
                    {id:'clear',label:t('fieldClearStored')},
                  ],
                  onChange:next=>patchForm({envMode:next}),
                }),
                form.envMode==='keep'?h('p',{className:'omni-ui-hint'},fill(t('suiteKeepValuesHint'),{count:storedEnvCount})):null,
              ):h(KeyValueEditor,{
                t,
                rows:form.env,
                onChange:next=>patchForm({env:next}),
                allowSecret:canEditOfficial,
                disabled:saveBusy,
                testIdPrefix:'connector-env',
              }),
            )
            :h(Field,{label:t('fieldHeaders')},
              canEditSuite&&mode==='server'?h('div',{className:'omni-ui-stack'},
                h(CapsuleSwitch,{
                  'aria-label':t('fieldHeaders'),
                  value:form.headersMode,
                  disabled:saveBusy,
                  options:[
                    {id:'keep',label:t('fieldKeepStored')},
                    {id:'clear',label:t('fieldClearStored')},
                  ],
                  onChange:next=>patchForm({headersMode:next}),
                }),
                form.headersMode==='keep'?h('p',{className:'omni-ui-hint'},fill(t('suiteKeepValuesHint'),{count:storedHeadersCount})):null,
              ):h(KeyValueEditor,{
                t,
                rows:form.headers,
                onChange:next=>patchForm({headers:next}),
                allowSecret:canEditOfficial,
                disabled:saveBusy,
                testIdPrefix:'connector-headers',
              }),
            ),
        ):null,
        problems.length>0?h(Banner,{tone:'err',role:'alert','data-testid':'connector-validation-summary'},
          problems.map(code=>t(PROBLEM_KEYS[code]??'saveFailed')).join(' '),
        ):null,
        h(ActionGroup,{align:'end'},
          h(Button,{variant:'ghost',disabled:saveBusy,onClick:onBack},t('cancel')),
          h(Button,{variant:'primary',type:'submit',busy:saveBusy,disabled:templateCreateBlocked,'data-testid':'connector-save-btn'},saveBusy?t('saving'):t('save')),
        ),
      )
      :null,
    mode==='server'?h(Card,{title:t('sectionProbe'),'data-testid':'connector-probe-card'},
      h('div',{className:'omni-ui-stack'},
        probeResult===null
          ?h('p',{className:'omni-ui-hint'},!item.probeable?t('probeOffHint'):dirty?t('probeUnsavedHint'):t('probeIdle'))
          :probeResult.ok
            ?h(StatusLine,{tone:'ok','data-testid':'connector-probe-ok'},fill(t('probePassed'),{tools:formatToolsCount(t,probeResult.count,probeResult.truncated)}))
            :h('div',{className:'omni-ui-stack'},
              h(StatusLine,{tone:'err','data-testid':'connector-probe-err'},t('probeFailed')),
              probeResult.diagnostic?h(DiagnosticDisclosure,{title:t('technicalDetails'),text:probeResult.diagnostic,defaultOpen:true}):null,
            ),
        h(ActionGroup,{align:'start'},
          h(Button,{
            size:'sm',
            orbit:probeBusy,
            disabled:!item.probeable||probeBusy||dirty,
            'data-testid':'connector-probe-btn',
            onClick:()=>void handleProbe(),
          },probeBusy?t('testing'):t('testConnection')),
        ),
      ),
    ):null,
    mode==='server'&&suiteRemote?h(Card,{title:t('sectionPurpose'),'data-testid':'connector-purpose-card'},
      h('div',{className:'omni-ui-stack'},
        purposesSnapshot?.unreadable?h(Banner,{tone:'warn',role:'status'},t('purposeUnavailable')):null,
        h(Field,{
          label:t('purposeLabel'),
          hint:t('purposeHint'),
          counter:String(purposeDraft.length)+'/'+String(PURPOSE_MAX),
        },
          h(TextArea,{
            value:purposeDraft,
            rows:2,
            maxLength:PURPOSE_MAX+20,
            disabled:purposeBusy||Boolean(purposesSnapshot?.unreadable),
            placeholder:t('purposePlaceholder'),
            'data-testid':'connector-purpose-input',
            onChange:event=>{setPurposeDraft(event.target.value);setPurposeFeedback(null);},
          }),
        ),
        purposeFeedback?h(StatusLine,{tone:purposeFeedback.tone,'data-testid':'connector-purpose-feedback'},purposeFeedback.text):null,
        h(ActionGroup,{align:'start'},
          h(Button,{
            size:'sm',
            variant:'primary',
            busy:purposeBusy,
            disabled:Boolean(purposesSnapshot?.unreadable),
            'data-testid':'connector-purpose-save',
            onClick:()=>void handleSavePurpose(purposeDraft),
          },t('purposeSave')),
          purposeDraft.trim().length>0?h(Button,{
            size:'sm',
            variant:'ghost',
            disabled:purposeBusy||Boolean(purposesSnapshot?.unreadable),
            'data-testid':'connector-purpose-clear',
            onClick:()=>void handleSavePurpose(''),
          },t('purposeClear')):null,
        ),
      ),
    ):null,
    // ADR-162 / ADR-159: the one policy stored by connector name sits between the usage note and the
    // danger zone. It hides itself when the Suite Remote is absent, so the official form never depends on it.
    mode==='server'&&item?h(DisclosurePolicyCard,{key:'disclosure-policy',t,item,allNames,suiteRemote}):null,
    showDeleteSection?h(Card,{title:t('sectionDanger'),'data-testid':'connector-danger-card'},
      item.inherited
        ?h(Banner,{tone:'neutral',role:'note'},t('inheritedNotice'))
        :h('div',{className:'omni-ui-stack'},
          h('p',{className:'omni-ui-hint'},t('deleteHint')),
          h(ActionGroup,{align:'start',danger:h(Button,{
            size:'sm',
            variant:deleteArmed?'danger':'danger-ghost',
            busy:deleteBusy,
            'data-testid':'connector-delete-btn',
            onClick:()=>void handleDeleteClick(),
          },deleteBusy?t('deleting'):deleteArmed?t('confirmDelete'):t('deleteAction'))}),
        ),
    ):null,
    h(Dialog,{
      open:stdioSavePrompt!==null,
      onClose:()=>{setStdioSavePrompt(null);setStdioSaveAck(false);},
      role:'alertdialog',
      title:t('stdioRiskTitle'),
      description:stdioSavePrompt?fill(t('stdioSaveBody'),{name:stdioSavePrompt.name,command:stdioSavePrompt.command}):'',
      closeLabel:t('close'),
      'data-testid':'connector-stdio-save-dialog',
      footer:h(ActionGroup,{align:'end'},
        h(Button,{variant:'ghost',onClick:()=>{setStdioSavePrompt(null);setStdioSaveAck(false);}},t('cancel')),
        h(Button,{variant:'primary',disabled:!stdioSaveAck,'data-testid':'connector-stdio-save-confirm',onClick:()=>void confirmStdioSave()},t('stdioSaveConfirm')),
      ),
    },
      h(Checkbox,{
        label:t('stdioRiskAck'),
        checked:stdioSaveAck,
        'data-testid':'connector-stdio-save-ack',
        onChange:event=>setStdioSaveAck(event.target.checked),
      }),
    ),
  );
}
