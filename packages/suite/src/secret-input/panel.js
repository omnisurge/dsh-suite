import * as React from 'react';
import {ActionGroup,Badge,Banner,Button,CapsuleSwitch,Card,Checkbox,EmptyState,Field,PasswordInput,Select,TextInput} from '@omnisurge/dsh-ui';
import {SECRET_EPHEMERAL_DEFAULT_TTL_MS,SECRET_POSIX_REF_RE} from '../secret-input-types.js';
import {fillTemplate} from '../shared/client-copy.js';
import {zh as fallbackDict} from './locale.js';

const h=React.createElement;
const EMPTY_ARRAY=Object.freeze([]);
const TTL_MINUTES=Math.max(1,Math.round(SECRET_EPHEMERAL_DEFAULT_TTL_MS/60000));

function sameStrings(a,b){
 if(a===b)return true;
 if(a.length!==b.length)return false;
 for(let i=0;i<a.length;i+=1){
  if(a[i]!==b[i])return false;
 }
 return true;
}

function formatCountdown(ms){
 const totalSeconds=Math.max(0,Math.ceil(ms/1000));
 const minutes=Math.floor(totalSeconds/60);
 const seconds=totalSeconds%60;
 return String(minutes).padStart(2,'0')+':'+String(seconds).padStart(2,'0');
}

function buildHintMap(secretFields){
 const map={};
 for(const field of secretFields){
  const raw=typeof field.credentialRefHint==='string'?field.credentialRefHint.trim():'';
  map[field.id]=raw&&SECRET_POSIX_REF_RE.test(raw)?raw:'';
 }
 return map;
}

function defaultPresetSelection(request,matchingPresets,secretFields){
 const customRefs=buildHintMap(secretFields);
 if(request.suggestedPresetId){
  const matched=matchingPresets.find(item=>item.id===request.suggestedPresetId);
  if(matched){
   return {preset:matched.id,customRefs,explicitDestination:true};
  }
 }
 if(secretFields.some(field=>customRefs[field.id].length>0)){
  const allFilled=secretFields.every(field=>customRefs[field.id].length>0);
  const distinctCount=new Set(secretFields.map(field=>customRefs[field.id])).size;
  return {
   preset:'custom',
   customRefs,
   explicitDestination:secretFields.length>0&&allFilled&&distinctCount===secretFields.length,
  };
 }
 if(matchingPresets.length>0){
  return {preset:matchingPresets[0].id,customRefs,explicitDestination:false};
 }
 return {preset:'custom',customRefs,explicitDestination:false};
}

function resolveInitialStorageMode(request,matchingPresets,secretFields,initial){
 if(request.consumer!=='credential'||request.credentialStoreWritable!==true){
  return 'ephemeral';
 }
 if(secretFields.length===0||initial.explicitDestination!==true){
  return 'ephemeral';
 }
 const candidateRefs=initial.preset!=='custom'
  ?(matchingPresets.find(item=>item.id===initial.preset)?.refs??[])
  :secretFields.map(field=>initial.customRefs[field.id]??'');
 if(candidateRefs.length!==secretFields.length){
  return 'ephemeral';
 }
 const targetsByRef=new Map();
 for(const target of request.credentialTargets){
  targetsByRef.set(target.ref,target);
 }
 for(const ref of candidateRefs){
  const info=targetsByRef.get(ref);
  if(!info||info.configured!==false||info.writable!==true){
   return 'ephemeral';
  }
 }
 return 'credential';
}

function clearCustomFieldErrors(prev){
 let changed=false;
 const next={...prev};
 for(const key of Object.keys(next)){
  if(key==='_customRef'||key.startsWith('_customRef_')){
   delete next[key];
   changed=true;
  }
 }
 return changed?next:prev;
}

function mapSubmitFailure(code,tr){
 switch(code){
  case 'SECRET_REQUEST_NOT_FOUND':return tr('errRequestNotFound');
  case 'SECRET_REQUEST_BUSY':return tr('errRequestBusy');
  case 'SECRET_CREDENTIAL_READ_ONLY':return tr('errCredentialReadOnly');
  case 'SECRET_CREDENTIAL_WRITE_FAILED':return tr('errCredentialWriteFailed');
  case 'SECRET_CREDENTIAL_REF_MISMATCH':
  case 'SECRET_PRESET_UNKNOWN':return tr('errPresetMismatch');
  case 'SECRET_VALIDATION_FAILED':return tr('errValidationFailed');
  case 'REMOTE_UNAVAILABLE':return tr('errRemoteUnavailable');
  default:return tr('errGenericSubmit',{code:code||'UNKNOWN'});
 }
}

function dropUnknownRefs(prev){
 let changed=false;
 const next={};
 for(const [k,v] of Object.entries(prev)){
  if(v&&v.unknown){
   changed=true;
   continue;
  }
  next[k]=v;
 }
 return changed?next:prev;
}

/**
 * Isolated right-sidebar secret input panel (ADR-136).
 * Strictly uses `@omnisurge/dsh-ui` primitives + tokens; plaintext drafts live only in memory and are wiped
 * immediately on request change, submit, reject, or unmount.
 */
export function SecretInputPanel({request,queueLength=0,remoteReady=true,t,onSubmit,onReject,onInspectRef}){
 const tr=React.useCallback((key,params)=>{
  const raw=typeof t==='function'?t(key):fallbackDict[key];
  const text=typeof raw==='string'&&raw.length>0&&raw!==key?raw:(fallbackDict[key]??key);
  return params?fillTemplate(text,params):text;
 },[t]);

 const trPreset=React.useCallback(presetId=>{
  const key='preset_'+presetId;
  const raw=typeof t==='function'?t(key):fallbackDict[key];
  if(typeof raw==='string'&&raw.length>0&&raw!==key)return raw;
  if(typeof fallbackDict[key]==='string')return fallbackDict[key];
  return presetId;
 },[t]);

 const [values,setValues]=React.useState(()=>({}));
 const [storageMode,setStorageMode]=React.useState('ephemeral');
 const [singleUse,setSingleUse]=React.useState(false);
 const [selectedPreset,setSelectedPreset]=React.useState('custom');
 const [customRefs,setCustomRefs]=React.useState(()=>({}));
 const [fieldErrors,setFieldErrors]=React.useState(()=>({}));
 const [bannerError,setBannerError]=React.useState('');
 const [submitting,setSubmitting]=React.useState(false);
 const [nowMs,setNowMs]=React.useState(()=>Date.now());
 const [inspectedRefs,setInspectedRefs]=React.useState(()=>({}));
 const [checkingRefs,setCheckingRefs]=React.useState(EMPTY_ARRAY);

 const inputRefs=React.useRef({});
 const paneRef=React.useRef(null);
 const inspectTokenRef=React.useRef(0);
 const mountedRef=React.useRef(true);
 const activeRequestId=request?request.requestId:'';
 const activeRequestIdRef=React.useRef(activeRequestId);
 activeRequestIdRef.current=activeRequestId;
 const prevRemoteReadyRef=React.useRef(remoteReady);

 React.useEffect(()=>{
  mountedRef.current=true;
  return ()=>{
   mountedRef.current=false;
   setValues({});
   setCustomRefs({});
  };
 },[]);

 React.useEffect(()=>{
  inspectTokenRef.current+=1;
  setValues({});
  setFieldErrors({});
  setBannerError('');
  setSubmitting(false);
  setCheckingRefs(prev=>prev.length===0?prev:EMPTY_ARRAY);
  setSingleUse(false);
  if(!request){
   setStorageMode('ephemeral');
   setSelectedPreset('custom');
   setCustomRefs({});
   setInspectedRefs({});
   return;
  }
  const reqSecretFields=request.fields.filter(field=>field.secret);
  const matching=request.managedPresets.filter(preset=>preset.refs.length===reqSecretFields.length);
  const initial=defaultPresetSelection(request,matching,reqSecretFields);
  setSelectedPreset(initial.preset);
  setCustomRefs(initial.customRefs);
  setStorageMode(resolveInitialStorageMode(request,matching,reqSecretFields,initial));
  const seeded={};
  for(const target of request.credentialTargets){
   seeded[target.ref]=target;
  }
  setInspectedRefs(seeded);
  setNowMs(Date.now());
 },[activeRequestId]);

 React.useEffect(()=>{
  if(!request)return undefined;
  const timer=setInterval(()=>{
   if(mountedRef.current)setNowMs(Date.now());
  },1000);
  return ()=>clearInterval(timer);
 },[activeRequestId]);

 const fields=request?request.fields:EMPTY_ARRAY;
 const secretFields=React.useMemo(()=>fields.filter(field=>field.secret),[fields]);
 const nonEmptySecretFields=React.useMemo(
  ()=>secretFields.filter(field=>(values[field.id]??'').trim().length>0),
  [secretFields,values],
 );
 const matchingPresets=React.useMemo(
  ()=>request?request.managedPresets.filter(preset=>preset.refs.length===secretFields.length):[],
  [request,secretFields.length],
 );

 React.useEffect(()=>{
  if(!request)return;
  if(selectedPreset!=='custom'&&!matchingPresets.some(preset=>preset.id===selectedPreset)){
   setSelectedPreset(matchingPresets.length>0?matchingPresets[0].id:'custom');
  }
 },[request,matchingPresets,selectedPreset]);

 const customTargetState=React.useMemo(()=>{
  const refs=[];
  const seen=new Set();
  let allValid=secretFields.length>0;
  for(const field of secretFields){
   const ref=String(customRefs[field.id]??'').trim();
   if(!ref||!SECRET_POSIX_REF_RE.test(ref)||seen.has(ref)){
    allValid=false;
   }
   if(ref&&SECRET_POSIX_REF_RE.test(ref)&&!seen.has(ref)){
    seen.add(ref);
    refs.push(ref);
   }
  }
  return {allValid,refs};
 },[secretFields,customRefs]);

 const selectedManaged=selectedPreset!=='custom'
  ?matchingPresets.find(preset=>preset.id===selectedPreset)??null
  :null;
 const activeManagedRefs=React.useMemo(()=>{
  if(!selectedManaged)return EMPTY_ARRAY;
  if(nonEmptySecretFields.length===0)return selectedManaged.refs;
  return secretFields.flatMap((field,idx)=>(values[field.id]??'').trim().length>0?[selectedManaged.refs[idx]]:[]);
 },[selectedManaged,nonEmptySecretFields,secretFields,values]);
 const activeCustomRefs=React.useMemo(()=>{
  if(selectedManaged)return EMPTY_ARRAY;
  if(nonEmptySecretFields.length===0)return customTargetState.refs;
  const refs=[];
  const seen=new Set();
  for(const field of nonEmptySecretFields){
   const ref=String(customRefs[field.id]??'').trim();
   if(ref&&SECRET_POSIX_REF_RE.test(ref)&&!seen.has(ref)){
    seen.add(ref);
    refs.push(ref);
   }
  }
  return refs;
 },[selectedManaged,nonEmptySecretFields,customRefs,customTargetState.refs]);
 const targetRefs=storageMode==='credential'&&request&&request.credentialStoreWritable
  ?(selectedManaged?activeManagedRefs:activeCustomRefs)
  :EMPTY_ARRAY;
 const primaryTargetRef=targetRefs[0]??'';

 const customTargetKey=customTargetState.refs.join('\0');

 React.useEffect(()=>{
  const wasReady=prevRemoteReadyRef.current;
  prevRemoteReadyRef.current=remoteReady;
  if(!wasReady&&remoteReady){
   setInspectedRefs(dropUnknownRefs);
  }
 },[remoteReady]);

 React.useEffect(()=>{
  if(!request||!remoteReady||storageMode!=='credential'||selectedPreset!=='custom'||!request.credentialStoreWritable){
   setCheckingRefs(prev=>prev.length===0?prev:EMPTY_ARRAY);
   return undefined;
  }
  if(typeof onInspectRef!=='function'){
   setCheckingRefs(prev=>prev.length===0?prev:EMPTY_ARRAY);
   return undefined;
  }
  const missing=customTargetState.refs.filter(ref=>!Object.prototype.hasOwnProperty.call(inspectedRefs,ref));
  if(missing.length===0){
   setCheckingRefs(prev=>prev.length===0?prev:EMPTY_ARRAY);
   return undefined;
  }
  const token=inspectTokenRef.current+1;
  inspectTokenRef.current=token;
  setCheckingRefs(prev=>sameStrings(prev,missing)?prev:missing);
  const timer=setTimeout(()=>{
   Promise.all(missing.map(ref=>Promise.resolve(onInspectRef(ref)).catch(()=>null))).then(results=>{
    if(!mountedRef.current||inspectTokenRef.current!==token)return;
    setCheckingRefs(prev=>prev.length===0?prev:EMPTY_ARRAY);
    setInspectedRefs(prev=>{
     let changed=false;
     const next={...prev};
     for(let i=0;i<missing.length;i+=1){
      const ref=missing[i];
      const res=results[i];
      const entry=res&&typeof res==='object'
       ?{ref,configured:res.configured===true,writable:res.writable===true}
       :{ref,configured:false,writable:false,unknown:true};
      const cur=prev[ref];
      if(
       !cur||
       Boolean(cur.unknown)!==Boolean(entry.unknown)||
       cur.configured!==entry.configured||
       cur.writable!==entry.writable
      ){
       next[ref]=entry;
       changed=true;
      }
     }
     return changed?next:prev;
    });
   });
  },150);
  return ()=>clearTimeout(timer);
 },[request,remoteReady,storageMode,selectedPreset,customTargetKey,inspectedRefs,onInspectRef]);

 if(!request){
  return h('div',{ref:paneRef,className:'omni-ui-secretPane','data-testid':'secret-input-pane'},
   h('div',{className:'omni-ui-secretBody'},
    h(EmptyState,{
     'data-testid':'secret-input-empty',
     title:tr('emptyTitle'),
     description:tr('emptyDesc'),
    }),
   ),
  );
 }

 const remainingMs=Math.max(0,request.expiresAt-nowMs);
 const overlapRefs=targetRefs.filter(ref=>inspectedRefs[ref]?.configured===true);
 const isOverwrite=storageMode==='credential'&&request.credentialStoreWritable&&overlapRefs.length>0;

 const destText=request.consumer==='credential'
  ?tr('destCredential')
  :request.consumer==='ephemeral'
   ?tr('destEphemeral')
   :tr('destBoth');

 const focusField=key=>{
  let target=inputRefs.current[key]??null;
  if(!target&&paneRef.current){
   if(key==='_customRef'){
    target=paneRef.current.querySelector('#secret-custom-ref-input');
   }else if(key.startsWith('_customRef_')){
    const fid=key.slice('_customRef_'.length);
    target=paneRef.current.querySelector('#secret-custom-ref-'+fid)
     ??(secretFields.length===1?paneRef.current.querySelector('#secret-custom-ref-input'):null);
   }else{
    target=paneRef.current.querySelector('#secret-field-'+key);
   }
  }
  if(target&&typeof target.focus==='function'){
   target.focus();
  }
 };

 const handleValueChange=(fieldId,nextValue)=>{
  setValues(prev=>({...prev,[fieldId]:nextValue}));
  if(fieldErrors[fieldId]){
   setFieldErrors(prev=>{
    const next={...prev};
    delete next[fieldId];
    return next;
   });
  }
  if(bannerError)setBannerError('');
 };

 const handleCustomRefChange=(fieldId,nextValue)=>{
  setCustomRefs(prev=>({...prev,[fieldId]:nextValue}));
  const nextTrimmed=String(nextValue??'').trim();
  if(nextTrimmed){
   setInspectedRefs(prev=>{
    if(!prev[nextTrimmed]?.unknown)return prev;
    const next={...prev};
    delete next[nextTrimmed];
    return next;
   });
  }
  if(bannerError)setBannerError('');
  setFieldErrors(prev=>clearCustomFieldErrors(prev));
 };

 const handleSubmit=async()=>{
  if(submitting||!remoteReady||!request)return;
  if(storageMode==='credential'&&!request.credentialStoreWritable){
   setBannerError(tr('errCredentialReadOnly'));
   return;
  }

  const nextErrors={};
  let firstInvalidKey=null;
  for(const field of request.fields){
   const raw=values[field.id]??'';
   if(field.required&&raw.trim().length===0){
    nextErrors[field.id]=tr('requiredError',{label:field.label});
    if(firstInvalidKey===null)firstInvalidKey=field.id;
   }
  }

  if(storageMode==='credential'&&nonEmptySecretFields.length>0){
   if(selectedPreset==='custom'){
    const seen=new Set();
    for(const field of nonEmptySecretFields){
     const ref=String(customRefs[field.id]??'').trim();
     const errKey=secretFields.length===1?'_customRef':('_customRef_'+field.id);
     if(!ref||!SECRET_POSIX_REF_RE.test(ref)){
      nextErrors[errKey]=tr('customRefInvalid');
      if(firstInvalidKey===null)firstInvalidKey=errKey;
      continue;
     }
     if(seen.has(ref)){
      nextErrors[errKey]=tr('customRefDuplicate');
      if(firstInvalidKey===null)firstInvalidKey=errKey;
      continue;
     }
     seen.add(ref);
    }
   }else if(!selectedManaged){
    nextErrors._customRef=tr('errPresetMismatch');
    if(firstInvalidKey===null)firstInvalidKey='_customRef';
   }
  }

  if(Object.keys(nextErrors).length>0){
   setFieldErrors(nextErrors);
   setBannerError(tr('errValidationFailed'));
   if(firstInvalidKey!==null)focusField(firstInvalidKey);
   return;
  }

  const targetRequestId=request.requestId;
  const submittedSecretCount=secretFields.length;
  const submittedFields=request.fields;
  setSubmitting(true);
  setBannerError('');
  try{
   const singleCustomRef=submittedSecretCount===1?String(customRefs[secretFields[0].id]??'').trim():'';
   const payload={
    requestId:targetRequestId,
    storageMode,
    ...(storageMode==='ephemeral'?{singleUse}:{
     managedPresetId:selectedManaged?selectedManaged.id:'custom',
     ...(!selectedManaged&&submittedSecretCount===1?{customCredentialRef:singleCustomRef}:{}),
    }),
    fields:submittedFields.map(field=>{
     const val=values[field.id]??'';
     if(storageMode==='credential'&&!selectedManaged&&field.secret&&val.trim().length>0){
      return {id:field.id,value:val,credentialRef:String(customRefs[field.id]??'').trim()};
     }
     return {id:field.id,value:val};
    }),
   };
   const res=await onSubmit(payload);
   if(!mountedRef.current||activeRequestIdRef.current!==targetRequestId)return;
   if(res&&res.ok){
    setValues({});
    setCustomRefs({});
    setFieldErrors({});
    setBannerError('');
    return;
   }
   const nextFieldErrors={};
   if(res&&res.fieldErrors&&typeof res.fieldErrors==='object'){
    for(const [k,v] of Object.entries(res.fieldErrors)){
     if(k==='_customRef'){
      nextFieldErrors._customRef=tr('customRefInvalid');
     }else if(k.startsWith('_customRef_')){
      const targetKey=submittedSecretCount===1?'_customRef':k;
      const msgLower=String(v).toLowerCase();
      nextFieldErrors[targetKey]=msgLower.includes('duplicate')?tr('customRefDuplicate'):tr('customRefInvalid');
     }else{
      const matched=submittedFields.find(f=>f.id===k);
      nextFieldErrors[k]=matched?tr('requiredError',{label:matched.label}):String(v);
     }
    }
   }
   if(Object.keys(nextFieldErrors).length>0){
    setFieldErrors(nextFieldErrors);
    const firstServerKey=Object.keys(nextFieldErrors)[0];
    if(firstServerKey)focusField(firstServerKey);
   }
   setBannerError(mapSubmitFailure(res?.code,tr));
  }finally{
   if(mountedRef.current&&activeRequestIdRef.current===targetRequestId)setSubmitting(false);
  }
 };

 const handleReject=async()=>{
  if(submitting||!request||typeof onReject!=='function')return;
  const targetRequestId=request.requestId;
  setSubmitting(true);
  setBannerError('');
  try{
   const res=await onReject(targetRequestId);
   if(!mountedRef.current||activeRequestIdRef.current!==targetRequestId)return;
   if(res&&res.ok){
    setValues({});
    setCustomRefs({});
    setFieldErrors({});
    setBannerError('');
   }else{
    setBannerError(mapSubmitFailure(res?.code,tr));
   }
  }finally{
   if(mountedRef.current&&activeRequestIdRef.current===targetRequestId)setSubmitting(false);
  }
 };

 const hintForCustomRef=fieldId=>{
  const trimmed=String(customRefs[fieldId]??'').trim();
  if(trimmed&&checkingRefs.includes(trimmed)){
   return tr('customRefChecking',{ref:trimmed});
  }
  if(trimmed&&SECRET_POSIX_REF_RE.test(trimmed)){
   if(inspectedRefs[trimmed]?.configured===true){
    return tr('customRefExistsWarn',{ref:trimmed});
   }
   if(Object.prototype.hasOwnProperty.call(inspectedRefs,trimmed)){
    if(inspectedRefs[trimmed]?.unknown){
     return tr('customRefHint');
    }
    return tr('customRefNewInfo',{ref:trimmed});
   }
  }
  return tr('customRefHint');
 };

 const submitDisabled=submitting||!remoteReady||(storageMode==='credential'&&!request.credentialStoreWritable);
 const submitLabel=submitting
  ?tr('submitting')
  :storageMode==='ephemeral'
   ?tr('submitEphemeral')
   :isOverwrite
    ?tr('submitOverwrite')
    :tr('submitCredential');

 const footerHint=storageMode==='credential'
  ?(targetRefs.length>0?tr('footerHintCredential',{ref:targetRefs.join(' / ')}):tr('footerHintCredentialGeneric'))
  :tr('footerHintEphemeral');

 return h('div',{ref:paneRef,className:'omni-ui-secretPane','data-testid':'secret-input-pane'},
  h('div',{className:'omni-ui-secretBody'},
   h('div',{className:'omni-ui-secretOrigin'},
    h('span',{className:'omni-ui-secretEyebrow','data-testid':'secret-origin-eyebrow'},tr('originEyebrow')),
    h('div',{className:'omni-ui-filterRow'},
     h('h2',{className:'omni-ui-secretTitle','data-testid':'secret-request-title'},request.title),
     h('span',{className:'omni-ui-badgeRow'},
      queueLength>1&&h(Badge,{tone:'muted','data-testid':'secret-queue-badge'},tr('queueBadge',{index:1,total:queueLength})),
      h(Badge,{tone:remainingMs<=30000?'warn':'muted','data-testid':'secret-countdown-badge'},
       remainingMs>0?tr('countdownBadge',{time:formatCountdown(remainingMs)}):tr('countdownExpired'),
      ),
     ),
    ),
   ),
   h(Card,{variant:'subtle','data-testid':'secret-purpose-card'},
    h('div',{className:'omni-ui-stack'},
     h('p',{className:'omni-ui-secretPurpose','data-testid':'secret-request-purpose'},request.purpose),
     h('div',{className:'omni-ui-secretDest'},
      h('span',null,tr('destLabel')),
      h('span',null,destText),
     ),
     queueLength>1&&h('p',{className:'omni-ui-hint','data-testid':'secret-queue-hint'},tr('queueHint',{remaining:queueLength-1})),
    ),
   ),
   !remoteReady&&h(Banner,{tone:'warn',role:'status','data-testid':'secret-remote-warning'},
    h('p',null,tr('errRemoteUnavailable')),
   ),
   bannerError&&h(Banner,{tone:'err',role:'alert','data-testid':'secret-error-banner'},
    h('p',null,bannerError),
   ),
   h(Card,{
    title:tr('fieldsTitle'),
    badge:h(Badge,{tone:'muted'},tr('fieldsCount',{count:request.fields.length})),
    'data-testid':'secret-fields-card',
   },
    h('div',{className:'omni-ui-stack'},
     request.fields.map(field=>{
      const val=values[field.id]??'';
      const err=fieldErrors[field.id];
      const fieldHint=field.secret
       ?(field.description||undefined)
       :[field.description,tr('plainFieldNotice')].filter(Boolean).join(' · ');
      const controlId='secret-field-'+field.id;
      const control=field.secret
       ?h(PasswordInput,{
        id:controlId,
        name:field.id,
        'data-testid':'secret-input-'+field.id,
        value:val,
        placeholder:field.placeholder??'',
        showLabel:tr('showLabel',{label:field.label}),
        hideLabel:tr('hideLabel',{label:field.label}),
        disabled:submitting,
        autoComplete:'off',
        spellCheck:false,
        inputRef:el=>{inputRefs.current[field.id]=el;},
        onChange:e=>handleValueChange(field.id,e.target.value),
       })
       :h(TextInput,{
        id:controlId,
        name:field.id,
        type:'text',
        'data-testid':'secret-input-'+field.id,
        value:val,
        placeholder:field.placeholder??'',
        disabled:submitting,
        autoComplete:'off',
        spellCheck:false,
        onChange:e=>handleValueChange(field.id,e.target.value),
       });

      return h(Field,{
       key:activeRequestId+':'+field.id,
       id:controlId,
       label:field.label,
       required:field.required,
       optionalLabel:field.required?undefined:tr('optionalTag'),
       error:err,
       hint:fieldHint,
       action:h(Badge,{
        tone:field.secret?'ok':'warn',
        'data-testid':'secret-field-kind-'+field.id,
       },tr(field.secret?'secretFieldBadge':'plainFieldBadge')),
      },control);
     }),
    ),
   ),
   secretFields.length>0&&h(Card,{title:tr('storageTitle'),'data-testid':'secret-storage-card'},
    h('div',{className:'omni-ui-stack'},
     h(CapsuleSwitch,{
      fullWidth:true,
      'aria-label':tr('storageAriaLabel'),
      disabled:submitting,
      value:storageMode,
      options:[
       {id:'ephemeral',label:tr('storageEphemeral')},
       {id:'credential',label:tr('storageCredential'),disabled:request.consumer==='ephemeral'},
      ],
      onChange:nextMode=>{
       setStorageMode(nextMode);
       setInspectedRefs(dropUnknownRefs);
       setBannerError('');
       setFieldErrors(prev=>clearCustomFieldErrors(prev));
      },
     }),
     storageMode==='ephemeral'
      ?h('div',{className:'omni-ui-stack'},
       h(Checkbox,{
        'data-testid':'secret-single-use',
        label:tr('singleUseLabel'),
        checked:singleUse,
        disabled:submitting,
        onChange:e=>setSingleUse(Boolean(e.target.checked)),
       }),
       h('p',{className:'omni-ui-hint'},singleUse?tr('ephemeralSingleHint'):tr('ephemeralTtlHint',{minutes:TTL_MINUTES})),
      )
      :!request.credentialStoreWritable
       ?h(Banner,{tone:'warn',role:'status','data-testid':'secret-readonly-banner'},
        h('p',null,tr('readonlyBanner')),
       )
       :h('div',{className:'omni-ui-stack'},
        h(Field,{label:tr('targetPresetLabel')},
         h(Select,{
          'data-testid':'secret-preset-select',
          value:selectedPreset,
          disabled:submitting,
          onChange:e=>{
           setSelectedPreset(e.target.value);
           setInspectedRefs(dropUnknownRefs);
           setBannerError('');
           setFieldErrors(prev=>clearCustomFieldErrors(prev));
          },
         },
          ...matchingPresets.map(preset=>h('option',{key:preset.id,value:preset.id},trPreset(preset.id))),
          h('option',{key:'custom',value:'custom'},tr('presetCustom')),
         ),
        ),
        selectedPreset==='custom'
         ?(secretFields.length===1
          ?h(Field,{
           id:'secret-custom-ref-input',
           label:tr('customRefLabel'),
           required:true,
           error:fieldErrors._customRef??fieldErrors['_customRef_'+secretFields[0].id],
           hint:hintForCustomRef(secretFields[0].id),
          },
           h(TextInput,{
            id:'secret-custom-ref-input',
            'data-testid':'secret-custom-ref-input',
            type:'text',
            className:'omni-ui-mono',
            value:customRefs[secretFields[0].id]??'',
            placeholder:tr('customRefPlaceholder'),
            disabled:submitting,
            autoComplete:'off',
            spellCheck:false,
            onChange:e=>handleCustomRefChange(secretFields[0].id,e.target.value),
           }),
          )
          :h('div',{className:'omni-ui-stack'},
           secretFields.map(sf=>{
            const inputId='secret-custom-ref-'+sf.id;
            const errKey='_customRef_'+sf.id;
            return h(Field,{
             key:sf.id,
             id:inputId,
             label:tr('customRefForFieldLabel',{label:sf.label}),
             required:true,
             error:fieldErrors[errKey],
             hint:hintForCustomRef(sf.id),
            },
             h(TextInput,{
              id:inputId,
              'data-testid':'secret-custom-ref-'+sf.id,
              type:'text',
              className:'omni-ui-mono',
              value:customRefs[sf.id]??'',
              placeholder:tr('customRefPlaceholder'),
              disabled:submitting,
              autoComplete:'off',
              spellCheck:false,
              onChange:e=>handleCustomRefChange(sf.id,e.target.value),
             }),
            );
           }),
          ))
         :(selectedManaged&&activeManagedRefs.length>0&&h('p',{className:'omni-ui-hint'},
          tr('managedRefsPrefix'),
          ...activeManagedRefs.flatMap((ref,idx)=>[
           idx>0?'、':null,
           h('span',{key:ref,className:'omni-ui-monoTag'+(overlapRefs.includes(ref)?' omni-ui-monoTag--warn':'')},ref),
          ]),
         )),
        overlapRefs.length>0
         ?h(Banner,{tone:'warn',role:'alert','data-testid':'secret-overwrite-banner'},
          h('p',null,tr('overwriteBanner',{refs:overlapRefs.join(' / ')})),
         )
         :(targetRefs.length>0&&h(Banner,{tone:'neutral',role:'status','data-testid':'secret-new-credential-banner'},
          h('p',null,tr('newCredentialBanner',{refs:targetRefs.join(' / ')})),
         )),
       ),
    ),
   ),
  ),
  h('div',{className:'omni-ui-secretFooter'},
   h('p',{className:'omni-ui-secretFooterHint'},footerHint),
   h(ActionGroup,{align:'between'},
    h(Button,{
     variant:'ghost',
     disabled:submitting,
     'data-testid':'secret-reject-btn',
     onClick:()=>void handleReject(),
    },tr('cancelAction')),
    h(Button,{
     variant:isOverwrite?'danger':'primary',
     busy:submitting,
     disabled:submitDisabled,
     'data-testid':'secret-submit-btn',
     onClick:()=>void handleSubmit(),
    },submitLabel),
   ),
  ),
 );
}
