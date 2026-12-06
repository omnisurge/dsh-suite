/** Skills management tab for the Capabilities & Connections panel (ADR-026/027/051/123). Extracted per ADR-117 D4. */
import * as React from 'react';
import {ActionGroup,Badge,Banner,Button,CapsuleSwitch,Card,Disclosure,Drawer,EmptyState,Field,KeyValueList,ListGroup,ListRow,SearchInput,Select,StatusLine,Switch,TextArea,TextInput,showConfirm,showToast,useListGroupCollapse} from '@omnisurge/dsh-ui';
import {fillTemplate as fill} from '../shared/client-copy.js';
import {DiagnosticDisclosure} from '../shared/DiagnosticDisclosure.js';
import {SOURCE_WORDS,codeOf,maskedSkillPath,mutationRaw,skillsFormDirty,skillsMutationSentence,skillsReadOnlyReasonKey,skillsSentence} from './client-format.js';

const h=React.createElement;
const isBridgeUnsupportedError=failed=>{
  if(!failed||typeof failed!=='object')return false;
  if(failed.failure&&failed.failure.kind==='namespace')return true;
  const code=String(codeOf(failed)??failed.failure?.code??'');
  const message=String(failed.message??failed.failure?.raw??'');
  return /SUITE_NAMESPACE_MISSING|Unexpected mutate|METHOD_NOT_FOUND|UNKNOWN_METHOD|NOT_IMPLEMENTED|not a function|not implemented/iu.test(code+' '+message);
};
/** The Host's write path can only reach these two roots (ADR-026): $DSH_HOME/skills and <project>/.dsh/skills.
 * A skill from ~/.agents/skills, <project>/.agents/skills or a custom root is someone else's file, so this page
 * must not offer an action the Host would refuse; those rows are read-only with their own reason. */
const WRITABLE_SKILL_SOURCES=new Set(['user-dsh','project-dsh']);
const skillWritable=skill=>{
  const path=typeof skill.path==='string'&&skill.path.length>0;
  const source=typeof skill.source==='string'?skill.source:'';
  return path&&WRITABLE_SKILL_SOURCES.has(source);
};
/** The source also names the root. removeSkill/readSkill without a scope search the user root only, so a project
 * row must pass 'project' or the Host answers skills/not-editable. Unwritable sources never reach these calls. */
const skillScopeOf=source=>source==='user-dsh'?'user':source==='project-dsh'?'project':undefined;
const skillSourceGroup=skill=>{
  const source=typeof skill?.source==='string'?skill.source:'';
  if(source==='user-dsh'||source==='user-agents')return 'user';
  if(source==='project-dsh'||source==='project-agents')return 'project';
  if(source==='custom')return 'custom';
  return 'builtin';
};
const SKILLS_GROUP_DEFS=[
  {key:'user',titleKey:'skillsGroupUser',metaKey:'skillsGroupUserMeta'},
  {key:'project',titleKey:'skillsGroupProject',metaKey:'skillsGroupProjectMeta'},
  {key:'custom',titleKey:'skillsGroupCustom',metaKey:null},
  {key:'builtin',titleKey:'skillsGroupBuiltin',metaKey:'skillsGroupBuiltinMeta'},
];

/**
 * The skills tab: two-card overview + list structure (ADR-123) with create/edit/delete.
 *
 * Rows keep the read-only facts (provider, source, invocation, path, expansion) and add one action cluster.
 * Non-writable skills hide Edit and disable Delete with the read-only reason in listMain linked via
 * aria-describedby (OD-01 A): the page must not offer a write the Host would refuse or squeeze text into
 * ActionGroup. Editing first calls readSkill for the body, because the list entry deliberately carries no body;
 * a failed read lands as a page-level sentence, never as a half-filled form. Every sentence is dictionary copy.
 */
export function SkillsTab(props){
  const t=props.t,skillsT=props.skillsT,slot=props.panel,start=props.start,mutate=props.mutate;
  const [filter,setFilter]=React.useState('');
  const [sourceFilter,setSourceFilter]=React.useState('all');
  const [form,setForm]=React.useState(null);
  const [values,setValues]=React.useState(null);
  const [initialValues,setInitialValues]=React.useState(null);
  const [savePhase,setSavePhase]=React.useState('idle');
  const [saveIssue,setSaveIssue]=React.useState(null);
  const [actionIssue,setActionIssue]=React.useState(null);
  const [opening,setOpening]=React.useState(null);
  const [removing,setRemoving]=React.useState(null);
  const [bridgeStatus,setBridgeStatus]=React.useState(null);
  const [bridgeBusy,setBridgeBusy]=React.useState(false);
  const [bridgeIssue,setBridgeIssue]=React.useState(null);
  const mountedRef=React.useRef(false);
  const bridgeBusyRef=React.useRef(false);
  const bridgeEpochRef=React.useRef(0);
  const bridgeReadTicketRef=React.useRef(0);
  const bridgeSyncRef=React.useRef(null);
  const bridgeToastRef=React.useRef(null);
  const confirmRef=React.useRef(null);
  const openerRef=React.useRef(null);
  const topErrorRef=React.useRef(null);
  const wasFormOpenRef=React.useRef(false);
  const onDirtyChangeRef=React.useRef(props.onDirtyChange);
  onDirtyChangeRef.current=props.onDirtyChange;
  const dirty=form!==null&&skillsFormDirty(values,initialValues);
  const formOpen=form!==null&&values!==null;
  React.useEffect(()=>{onDirtyChangeRef.current?.(dirty);},[dirty]);
  React.useEffect(()=>{
    if(formOpen){
      wasFormOpenRef.current=true;
      return;
    }
    if(!wasFormOpenRef.current)return;
    wasFormOpenRef.current=false;
    const opener=openerRef.current;
    openerRef.current=null;
    if(opener!==null&&opener.isConnected&&!opener.disabled&&typeof opener.focus==='function'){
      opener.focus({preventScroll:true});
    }
  },[formOpen]);
  React.useEffect(()=>{
    mountedRef.current=true;
    return ()=>{
      mountedRef.current=false;
      bridgeEpochRef.current+=1;
      bridgeReadTicketRef.current+=1;
      onDirtyChangeRef.current?.(false);
      if(confirmRef.current!==null){confirmRef.current.close();confirmRef.current=null;}
      bridgeToastRef.current?.close?.();
      bridgeToastRef.current=null;
    };
  },[]);
  const busy=slot.phase==='loading';
  const catalog=slot.data;
  const loadBridgeStatus=async()=>{
    if(bridgeBusyRef.current)return;
    const epoch=bridgeEpochRef.current;
    const readTicket=++bridgeReadTicketRef.current;
    try{
      const raw=await mutate('skillCacheBridgeStatus');
      if(!mountedRef.current||bridgeBusyRef.current||bridgeEpochRef.current!==epoch||bridgeReadTicketRef.current!==readTicket)return;
      if(raw&&typeof raw==='object'&&raw.available!==false){
        setBridgeStatus(raw);
      }else{
        setBridgeStatus(null);
      }
    }catch(failed){
      if(!mountedRef.current||bridgeBusyRef.current||bridgeEpochRef.current!==epoch||bridgeReadTicketRef.current!==readTicket)return;
      if(isBridgeUnsupportedError(failed)){
        setBridgeStatus(null);
      }
    }
  };
  React.useEffect(()=>{
    if(catalog===null)return;
    if(bridgeSyncRef.current===catalog)return;
    bridgeSyncRef.current=catalog;
    if(bridgeBusyRef.current)return;
    void loadBridgeStatus();
  },[catalog]);
  const toggleBridge=async nextEnabled=>{
    if(bridgeBusyRef.current)return;
    bridgeBusyRef.current=true;
    const writeEpoch=++bridgeEpochRef.current;
    setBridgeBusy(true);
    setBridgeIssue(null);
    try{
      const result=await mutate('setSkillCacheBridge',nextEnabled===true);
      if(!mountedRef.current||bridgeEpochRef.current!==writeEpoch)return;
      if(result&&typeof result==='object'){
        if(typeof result.code==='string'&&result.code.length>0){
          const sentence=t('skillCacheBridgeSaveFailed');
          setBridgeIssue({sentence,raw:result.code});
          notifyActionFailure(sentence);
        }else{
          setBridgeStatus(result);
          bridgeToastRef.current?.close?.();
          bridgeToastRef.current=showToast({text:t('skillCacheBridgeSaved'),kind:'skills-cache-bridge',tone:'ok',closeLabel:t('closeToast')});
        }
      }
    }catch(failed){
      if(!mountedRef.current||bridgeEpochRef.current!==writeEpoch)return;
      const sentence=t('skillCacheBridgeSaveFailed');
      setBridgeIssue({sentence,raw:mutationRaw(failed)});
      notifyActionFailure(sentence);
    }finally{
      bridgeBusyRef.current=false;
      if(mountedRef.current)setBridgeBusy(false);
    }
  };
  const skills=catalog!==null&&Array.isArray(catalog.skills)?catalog.skills:[];
  const roots=catalog!==null&&catalog.roots!==null&&typeof catalog.roots==='object'?catalog.roots:{};
  const userRoot=typeof roots.user==='string'&&roots.user.length>0?roots.user:null;
  const projectRoot=typeof roots.project==='string'&&roots.project.length>0?roots.project:null;
  const sourceCounts={user:0,project:0,custom:0,builtin:0};
  for(const skill of skills){sourceCounts[skillSourceGroup(skill)]+=1;}
  const effectiveSourceFilter=sourceFilter==='custom'&&sourceCounts.custom===0?'all':sourceFilter;
  React.useEffect(()=>{if(sourceFilter==='custom'&&sourceCounts.custom===0)setSourceFilter('all');},[sourceFilter,sourceCounts.custom]);
  const sourceFiltered=effectiveSourceFilter==='all'?skills:skills.filter(skill=>skillSourceGroup(skill)===effectiveSourceFilter);
  const query=filter.trim().toLowerCase();
  const visible=query.length===0?sourceFiltered:sourceFiltered.filter(skill=>{
    const haystack=[skill.name,skill.description,skill.whenToUse,skill.path].filter(value=>typeof value==='string').join('\n').toLowerCase();
    return haystack.includes(query);
  });
  const visibleGroups=SKILLS_GROUP_DEFS
    .map(def=>({
      key:def.key,
      title:t(def.titleKey),
      meta:def.metaKey?t(def.metaKey):undefined,
      items:visible.filter(skill=>skillSourceGroup(skill)===def.key),
    }))
    .filter(group=>group.items.length>0);
  const skillsGrouped=effectiveSourceFilter==='all'&&visibleGroups.length>=2;
  const collapse=useListGroupCollapse({
    groupKeys:visibleGroups.map(group=>group.key),
    defaultCollapsedKeys:['builtin'],
    searchActive:query.length>0,
  });
  const sentence=skillsSentence(skillsT,slot.issue);
  const sources=new Set(skills.filter(skill=>typeof skill.source==='string'&&skill.source.length>0).map(skill=>skill.source)).size;
  const providers=new Set(skills.filter(skill=>typeof skill.provider==='string'&&skill.provider.length>0).map(skill=>skill.provider)).size;
  const summary=catalog===null?t('summaryPending'):fill(t('skillsSummary'),{skills:skills.length,sources,providers});
  const receipt=slot.lastRead===null?null:h('span',{className:'omni-ui-hint','data-testid':'skills-checked'},fill(t('checkedAt'),{time:slot.lastRead}));
  const setValue=(key,value)=>setValues(current=>current===null?current:{...current,[key]:value});
  const closeForm=()=>{
    setForm(null);setValues(null);setInitialValues(null);setSaveIssue(null);setSavePhase('idle');
    onDirtyChangeRef.current?.(false);
  };
  const requestCloseForm=()=>{
    if(savePhase==='saving')return;
    if(!dirty){closeForm();return;}
    if(confirmRef.current!==null)confirmRef.current.close();
    confirmRef.current=showConfirm({
      title:t('unsavedTitle'),
      text:t('unsavedSkillsText'),
      cancelLabel:t('keepEditing'),
      confirmLabel:t('discardChanges'),
      tone:'danger',
      onCancel:()=>{confirmRef.current=null;},
      onConfirm:()=>{confirmRef.current=null;closeForm();},
    });
  };
  const openAdd=event=>{
    openerRef.current=event?.currentTarget instanceof HTMLElement?event.currentTarget:null;
    setActionIssue(null);setSaveIssue(null);
    const snapshot={name:'',description:'',whenToUse:'',body:'',modelInvocable:true,userInvocable:true,scope:'user'};
    setValues(snapshot);
    setInitialValues(snapshot);
    setForm({mode:'add',document:null});
  };
  const notifyActionFailure=sentence=>{
    showToast({
      text:sentence,
      kind:'skills-inline-error',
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
  const openEdit=async(skill,event)=>{
    openerRef.current=event?.currentTarget instanceof HTMLElement?event.currentTarget:null;
    setActionIssue(null);setSaveIssue(null);setOpening(String(skill.name));
    try{
      const scope=skillScopeOf(typeof skill.source==='string'?skill.source:'');
      const document=scope===undefined?await mutate('readSkill',String(skill.name)):await mutate('readSkill',String(skill.name),scope);
      const snapshot={
        name:typeof document.name==='string'?document.name:String(skill.name),
        description:typeof document.description==='string'?document.description:'',
        whenToUse:typeof document.whenToUse==='string'?document.whenToUse:'',
        body:typeof document.body==='string'?document.body:'',
        modelInvocable:document.modelInvocable===true,
        userInvocable:document.userInvocable===true,
        scope:document.scope==='project'?'project':'user',
      };
      setValues(snapshot);
      setInitialValues(snapshot);
      setForm({mode:'edit',document});
    }catch(failed){
      openerRef.current=null;
      const sentence=skillsMutationSentence(t,failed);
      setActionIssue({sentence,raw:mutationRaw(failed)});
      notifyActionFailure(sentence);
    }finally{
      setOpening(null);
    }
  };
  const buildDraft=()=>{
    const draft={
      name:String(values.name).trim(),
      description:String(values.description).trim(),
      body:String(values.body),
      modelInvocable:values.modelInvocable===true,
      userInvocable:values.userInvocable===true,
      scope:values.scope==='project'?'project':'user',
    };
    const when=String(values.whenToUse).trim();
    if(when.length>0)draft.whenToUse=when;
    return draft;
  };
  const submit=async()=>{
    if(savePhase==='saving'||form===null)return;
    setSavePhase('saving');setSaveIssue(null);
    try{
      const draft=buildDraft();
      const mutation=form.mode==='add'
        ?await mutate('createSkill',draft)
        :await mutate('updateSkill',String(form.document?.name??draft.name),draft);
      const name=mutation&&typeof mutation.name==='string'?mutation.name:draft.name;
      showToast({text:fill(t('mutationToast'),{action:t(form.mode==='add'?'skillsCreated':'skillsUpdated'),state:t('skillsWritten'),name}),kind:'skills-mutation',tone:'ok',closeLabel:t('closeToast')});
      closeForm();
      start();
    }catch(failed){
      setSaveIssue({sentence:skillsMutationSentence(t,failed),raw:mutationRaw(failed)});
    }finally{
      setSavePhase('idle');
    }
  };
  const remove=async skill=>{
    setActionIssue(null);setRemoving(String(skill.name));
    try{
      const scope=skillScopeOf(typeof skill.source==='string'?skill.source:'');
      const mutation=scope===undefined?await mutate('removeSkill',String(skill.name)):await mutate('removeSkill',String(skill.name),scope);
      const name=mutation&&typeof mutation.name==='string'?mutation.name:String(skill.name);
      showToast({text:fill(t('skillsRemovedToast'),{action:t('skillsDeleted'),name}),kind:'skills-mutation',tone:'ok',closeLabel:t('closeToast')});
      start();
    }catch(failed){
      const sentence=skillsMutationSentence(t,failed);
      setActionIssue({sentence,raw:mutationRaw(failed)});
      notifyActionFailure(sentence);
    }finally{
      setRemoving(null);
    }
  };
  const askRemove=skill=>{
    if(confirmRef.current!==null)confirmRef.current.close();
    const name=String(skill.name??'');
    const scope=skillScopeOf(typeof skill.source==='string'?skill.source:'');
    const maskedPath=maskedSkillPath(scope,name,skill.path,roots);
    const text=scope==='project'?fill(skillsT('deleteTextProject'),{name,maskedPath}):scope==='user'?fill(skillsT('deleteTextUser'),{name,maskedPath}):fill(t('skillsDeleteText'),{name,maskedPath});
    confirmRef.current=showConfirm({
      title:t('skillsDeleteTitle'),
      text,
      cancelLabel:t('cancel'),
      confirmLabel:t('remove'),
      tone:'danger',
      onCancel:()=>{confirmRef.current=null;},
      onConfirm:()=>{confirmRef.current=null;void remove(skill);},
    });
  };
  const formSection=()=>{
    const add=form.mode==='add';
    const document=form.document;
    const scopeRoot=values.scope==='project'?projectRoot:userRoot;
    return h(Drawer,{
      open:true,
      size:'lg',
      placement:'right',
      'data-testid':'skills-form-section',
      title:add?t('skillsAddTitle'):t('skillsEditTitle'),
      badge:h('span',{hidden:!dirty,'data-testid':'skills-form-dirty'},h(Badge,{tone:'warn'},t('unsavedBadge'))),
      closeLabel:t('closeToast'),
      busy:savePhase==='saving',
      onClose:()=>requestCloseForm(),
      footerNotice:saveIssue===null?undefined:h(Banner,{tone:'err',role:'alert','data-testid':'skills-save-failure'},
        h('span',{'data-testid':'skills-save-error'},saveIssue.sentence),
        h(DiagnosticDisclosure,{testId:'skills-save-raw',title:t('rawDetails'),text:saveIssue.raw})),
      footer:h(ActionGroup,{align:'end',stackOnMobile:true},
        h(Button,{variant:'ghost',disabled:savePhase==='saving',onClick:requestCloseForm,'data-testid':'skills-form-cancel'},t('cancel')),
        h(Button,{variant:'primary',busy:savePhase==='saving',onClick:()=>{void submit();},'data-testid':'skills-form-save'},savePhase==='saving'?t('saving'):t('save'))),
    },
      h('div',{className:'omni-ui-stack','data-testid':'skills-form'},
        h(Card,{title:t('skillsFormBasicTitle'),'data-testid':'skills-form-basic-card'},
          h(Field,{label:t('skillsName'),hint:t('skillsNameHint'),required:true},
            h(TextInput,{name:'skillName',autoComplete:'off',className:'omni-ui-mono',disabled:!add,value:values.name,onChange:event=>setValue('name',event.target.value),'data-testid':'skills-form-name'})),
          h(Field,{label:t('skillsDescription'),required:true},
            h(TextInput,{name:'description',autoComplete:'off',value:values.description,onChange:event=>setValue('description',event.target.value),'data-testid':'skills-form-description'})),
          h(Field,{label:t('whenToUse'),optionalLabel:t('optional')},
            h(TextInput,{name:'whenToUse',autoComplete:'off',value:values.whenToUse,onChange:event=>setValue('whenToUse',event.target.value),'data-testid':'skills-form-when'}))),
        h(Card,{title:t('skillsFormBodyTitle'),'data-testid':'skills-form-body-card'},
          h(Field,{label:t('skillsBody'),hint:t('skillsBodyHint'),required:true},
            h(TextArea,{name:'body',rows:12,variant:'notes',className:'omni-ui-mono',value:values.body,onChange:event=>setValue('body',event.target.value),'data-testid':'skills-form-body'}))),
        h(Card,{title:t('skillsFormScopeTitle'),'data-testid':'skills-form-scope-card'},
          h(Switch,{label:skillsT('invocationModel'),align:'between',checked:values.modelInvocable,onChange:event=>setValue('modelInvocable',event.target.checked),'data-testid':'skills-form-model'}),
          h(Switch,{label:skillsT('invocationUser'),align:'between',checked:values.userInvocable,onChange:event=>setValue('userInvocable',event.target.checked),'data-testid':'skills-form-user'}),
          h(Field,{label:t('skillsScope'),hint:values.scope==='project'?t('skillsScopeProjectHint'):t('skillsScopeUserHint')},
            h(Select,{name:'scope',disabled:!add,value:values.scope,onChange:event=>setValue('scope',event.target.value),'data-testid':'skills-form-scope'},
              h('option',{value:'user'},t('skillsScopeUser')),
              projectRoot!==null||values.scope==='project'?h('option',{value:'project'},t('skillsScopeProject')):null),
            scopeRoot===null?null:h('p',{className:'omni-ui-hint'},h('code',{className:'omni-ui-mono','data-testid':'skills-form-scope-path'},scopeRoot)),
            values.scope==='project'?h('p',{className:'omni-ui-hint','data-testid':'skills-form-scope-note'},skillsT('scopeProjectNote')):null,
            add&&projectRoot===null?h('p',{className:'omni-ui-hint','data-testid':'skills-form-scope-unavailable'},skillsT('scopeProjectUnavailable')):null),
          document!==null&&typeof document.path==='string'&&document.path.length>0?h(KeyValueList,{items:[{label:skillsT('path'),value:document.path,mono:true,copy:document.path,copyLabel:skillsT('copyPath'),copiedLabel:skillsT('copiedPath'),'data-value-testid':'skills-form-path'}]}):null)));
  };
  const skillsProviderWord=skill=>{
    const provider=typeof skill.provider==='string'&&skill.provider.length>0?skill.provider:null;
    if(provider===null)return null;
    return provider==='runtime'?skillsT('providerRuntime'):provider==='filesystem'?skillsT('providerFilesystem'):provider;
  };
  const sourceWord=skill=>{
    const source=typeof skill.source==='string'&&skill.source.length>0?skill.source:null;
    if(source===null)return null;
    const key=SOURCE_WORDS.get(source);
    return key===undefined?source:skillsT(key);
  };
  // One fact, one badge word: the scope when the skill has one, otherwise its provider (ADR-051).
  const skillsBadgeWord=skill=>{const scope=sourceWord(skill);return scope!==null?scope:skillsProviderWord(skill);};
  // ADR-051: every skill row carries exactly one badge in its title row. The scope wins (deleting a project
  // skill is not the same loss as a user skill); a runtime-provided skill has no scope, so its provider stands
  // in — a row must never read as "badgeless", because then the badge stops meaning anything.
  const skillsBadge=skill=>{
    const word=skillsBadgeWord(skill);
    if(word===null)return null;
    const scope=sourceWord(skill);
    return scope!==null
      ?h(Badge,{key:'source',tone:'muted','data-testid':'skills-source-'+skill.name},word)
      :h(Badge,{key:'provider',tone:'muted','data-testid':'skills-provider-'+skill.name},word);
  };
  // ADR-049 D1/D2: a badge carries the fact with consequences (scope: deleting a project skill is not the
  // same loss as a user skill); provider and invocation are background and read as one grey meta line.
  const skillsMeta=skill=>{
    const name=String(skill.name);
    const providerWord=skillsProviderWord(skill);
    const model=skill.modelInvocable===true,user=skill.userInvocable===true;
    const parts=[];
    // The provider is the badge when the skill has no scope; showing it twice would make the badge look like noise.
    if(providerWord!==null&&skillsBadgeWord(skill)!==providerWord)parts.push(h('span',{key:'provider','data-testid':'skills-provider-'+name},providerWord));
    if(!model&&!user)parts.push(h('span',{key:'none','data-testid':'skills-invocation-none-'+name},skillsT('invocationNone')));
    if(model)parts.push(h('span',{key:'model','data-testid':'skills-model-'+name},skillsT('invocationModel')));
    if(user)parts.push(h('span',{key:'user','data-testid':'skills-user-'+name},skillsT('invocationUser')));
    return h('span',{'data-testid':'skills-meta-'+name},parts.flatMap((part,index)=>index===0?[part]:[' · ',part]));
  };
  const row=skill=>{
    const name=String(skill.name);
    const path=typeof skill.path==='string'&&skill.path.length>0?skill.path:null;
    const when=typeof skill.whenToUse==='string'&&skill.whenToUse.length>0?skill.whenToUse:null;
    const writable=skillWritable(skill);
    const readOnlyReason=skillsReadOnlyReasonKey(skill);
    const facts=[
      {label:t('providerLabel'),value:typeof skill.provider==='string'?skill.provider:'',mono:true},
      {label:t('sourceLabel'),value:typeof skill.source==='string'?skill.source:'',mono:true},
    ];
    return h(ListRow,{
      key:name,
      'data-testid':'skills-row-'+name,
      selected:form!==null&&form.mode==='edit'&&String(form.document?.name??'')===name,
      title:name,
      badge:skillsBadge(skill),
      meta:skillsMeta(skill),
      description:skill.description,
      actions:h(ActionGroup,{
        danger:h(Button,{
          variant:'danger-ghost',
          disabled:!writable,
          busy:removing===name,
          'aria-describedby':writable?undefined:'skills-ro-hint-'+name,
          onClick:()=>askRemove(skill),
          'data-testid':'skills-delete-'+name,
        },t('remove')),
      },
        writable?h(Button,{variant:'ghost',busy:opening===name,onClick:event=>{void openEdit(skill,event);},'data-testid':'skills-edit-'+name},t('edit')):null),
    },
      writable?null:h('p',{key:'ro-hint',id:'skills-ro-hint-'+name,className:'omni-ui-hint','data-testid':'skills-readonly-'+name},t(readOnlyReason)),
      h('div',{key:'facts-zone',className:'omni-ui-listFacts','data-testid':'skills-facts-zone-'+name},
        h(Disclosure,{'data-testid':'skills-details-'+name,title:t('details')},
          when===null?null:h('p',{className:'omni-ui-hint','data-testid':'skills-when-'+name},t('whenToUse')+': '+when),
          path===null?null:h(KeyValueList,{items:[{
            label:skillsT('path'),
            value:path,
            mono:true,
            copy:path,
            copyLabel:skillsT('copyPath'),
            copiedLabel:skillsT('copiedPath'),
            'data-value-testid':'skills-path-'+name,
          }]}),
          h(KeyValueList,{'data-testid':'skills-facts-'+name,items:facts}))));
  };
  return h('section',{className:'omni-ui-stack','data-testid':'skills-section','aria-label':t('title')},
    h(Card,{
      'data-testid':'skills-overview-card',
      title:t('skillsOverviewTitle'),
      meta:receipt,
      headerActions:h(ActionGroup,null,h(Button,{'data-testid':'skills-refresh',busy,onClick:()=>start()},busy?t('refreshing'):t('refresh'))),
    },
      h(StatusLine,{'data-testid':'skills-status-line',tone:catalog===null&&busy?'loading':'neutral'},catalog===null&&busy?t('skillsReading'):summary),
      bridgeStatus!==null&&bridgeStatus.available!==false
        ?(()=>{
          const supported=bridgeStatus.supported!==false;
          const enabled=bridgeStatus.enabled!==false;
          const count=Number(bridgeStatus.forwardedCount??0);
          const summaryLine=!supported
            ?t('skillCacheBridgeUnsupportedSummary')
            :enabled
              ?(count>0?fill(t('skillCacheBridgeActiveSummary'),{count:String(count)}):t('skillCacheBridgeIdleSummary'))
              :t('skillCacheBridgeDisabledSummary');
          return h('div',{className:'omni-ui-stack','data-testid':'skills-cache-bridge-row'},
            h(Switch,{
              label:t('skillCacheBridgeTitle'),
              description:t('skillCacheBridgeHint'),
              align:'between',
              busy:bridgeBusy,
              checked:supported&&enabled,
              disabled:!supported||bridgeBusy,
              onChange:event=>{void toggleBridge(event.target.checked);},
              'data-testid':'skills-cache-bridge-switch',
            }),
            h(StatusLine,{tone:!supported?'warn':enabled&&count>0?'ok':'neutral','data-testid':'skills-cache-bridge-summary'},summaryLine),
            bridgeIssue===null?null:h(Banner,{tone:'err',role:'alert','data-testid':'skills-cache-bridge-failure'},
              h('span',{'data-testid':'skills-cache-bridge-error'},bridgeIssue.sentence),
              h(DiagnosticDisclosure,{testId:'skills-cache-bridge-raw',title:t('rawDetails'),text:bridgeIssue.raw})));
        })()
        :null,
      catalog!==null&&slot.complete===false&&sentence===null?h(Banner,{tone:'warn',role:'status','data-testid':'skills-incomplete'},skillsT('incomplete')):null,
      sentence===null?null:h(Banner,{tone:'err',role:'alert','data-testid':'skills-failure-block'},
        h('span',{'data-testid':'skills-failure'},sentence),
        h(DiagnosticDisclosure,{testId:'skills-failure-raw',title:t('rawDetails'),text:String(slot.issue?.raw??'')})),
      actionIssue===null?null:h('div',{ref:topErrorRef,className:'omni-ui-stack'},
        h(Banner,{tone:'err',role:'alert','data-testid':'skills-action-failure'},
          h('span',{'data-testid':'skills-action-error'},actionIssue.sentence),
          h(DiagnosticDisclosure,{testId:'skills-action-raw',title:t('rawDetails'),text:actionIssue.raw})))),
    h(Card,{
      'data-testid':'skills-list-card',
      title:t('skillsListTitle'),
      headerActions:skills.length>0?h(ActionGroup,null,h(Button,{variant:'primary',onClick:event=>openAdd(event),'data-testid':'skills-create'},t('skillsCreate'))):null,
    },
      catalog===null&&busy
        ?h('ul',{className:'omni-ui-list omni-ui-list--flush','data-testid':'skills-loading-list'},
          h(ListRow,{key:'loading-0',loading:true,title:''}),
          h(ListRow,{key:'loading-1',loading:true,title:''}),
          h(ListRow,{key:'loading-2',loading:true,title:''}))
        :catalog===null&&!busy&&sentence!==null
          ?h('p',{className:'omni-ui-hint','data-testid':'skills-read-failed-hint'},t('skillsReadFailedBody'))
          :skills.length>0
            ?h(React.Fragment,null,
              h('div',{className:'omni-ui-filterBar','data-testid':'skills-filter-bar'},
                h(SearchInput,{
                  name:'skills-filter',
                  'aria-label':skillsT('filterLabel'),
                  placeholder:skillsT('filterPlaceholder'),
                  value:filter,
                  onChange:event=>setFilter(event.target.value),
                  'data-testid':'skills-filter',
                }),
                h('div',{className:'omni-ui-filterRow'},
                  h('div',{'data-testid':'skills-source-filter'},
                    h(CapsuleSwitch,{
                      value:effectiveSourceFilter,
                      'aria-label':t('skillsSourceFilterLabel'),
                      options:[
                        {id:'all',label:fill(t('skillsFilterAll'),{count:String(skills.length)})},
                        {id:'user',label:fill(t('skillsFilterUser'),{count:String(sourceCounts.user)})},
                        {id:'project',label:fill(t('skillsFilterProject'),{count:String(sourceCounts.project)})},
                        ...(sourceCounts.custom>0?[{id:'custom',label:fill(t('skillsFilterCustom'),{count:String(sourceCounts.custom)})}]:[]),
                        {id:'builtin',label:fill(t('skillsFilterBuiltin'),{count:String(sourceCounts.builtin)})},
                      ],
                      onChange:id=>setSourceFilter(id),
                    })),
                  skillsGrouped&&query.length===0
                    ?h(Button,{
                      variant:'ghost',
                      size:'sm',
                      onClick:()=>collapse.anyExpanded?collapse.collapseAll():collapse.expandAll(),
                      'data-testid':'skills-toggle-all',
                    },collapse.anyExpanded?t('collapseAllGroups'):t('expandAllGroups'))
                    :null)),
              visible.length>0
                ?(skillsGrouped
                  ?h('div',{className:'omni-ui-stack','data-testid':'skills-list'},
                    visibleGroups.map(group=>h(ListGroup,{
                      key:group.key,
                      'data-testid':'skills-group-'+group.key,
                      titleTestId:'skills-group-label-'+group.key,
                      collapsible:true,
                      collapsed:collapse.isCollapsed(group.key),
                      onCollapsedChange:c=>collapse.setCollapsed(group.key,c),
                      title:group.title,
                      count:group.items.length,
                      meta:group.meta,
                    },
                      h('ul',{className:'omni-ui-list omni-ui-list--flush','data-testid':'skills-list-'+group.key},group.items.map(row)))))
                  :h('ul',{className:'omni-ui-list omni-ui-list--flush','data-testid':'skills-list'},visible.map(row)))
                :h('div',{'data-testid':'skills-filter-empty'},
                  h(EmptyState,{
                    surface:'inline',
                    align:'center',
                    title:t('skillsFilterEmptyTitle'),
                    description:t('skillsFilterEmptyDesc'),
                    action:h(Button,{variant:'default',onClick:()=>{setFilter('');setSourceFilter('all');},'data-testid':'skills-filter-clear'},t('skillsClearFilter')),
                  })))
            :catalog!==null&&skills.length===0&&slot.complete===true&&sentence===null
              ?h('div',{'data-testid':'skills-empty'},
                h(EmptyState,{
                  surface:'inline',
                  align:'center',
                  title:t('skillsEmptyTitle'),
                  description:t('skillsEmptyDesc'),
                  action:h(Button,{variant:'primary',onClick:event=>openAdd(event),'data-testid':'skills-create'},t('skillsCreate')),
                }))
              :catalog!==null&&skills.length===0&&sentence!==null
                ?h('p',{className:'omni-ui-hint','data-testid':'skills-read-failed-hint'},t('skillsReadFailedBody'))
                :null),
    form!==null&&values!==null?formSection():null);
}
