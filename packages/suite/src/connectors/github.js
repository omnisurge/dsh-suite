import * as React from 'react';
import {
  ActionGroup, AgentEmblem, Badge, Banner, Button, Card, ChatTaskCard, Disclosure, Drawer, Field,
  KeyValueList, ListRow, SearchInput, Select, StatusLine, showToast,
} from '@omnisurge/dsh-ui';
import {fillTemplate} from '../shared/client-copy.js';
import {assertRemoteEnvelope} from '../shared/client-remote.js';
import {withTimeout} from '../remote-timeout.js';
import {en, zh} from './github-locale.js';

const h = React.createElement;
const translate = lang => (key, values) => fillTemplate((String(lang).startsWith('zh') ? zh : en)[key], values);
const errors = {
  REQUEST_EXPIRED:'expired', INVALID_BINDING:'expired', PROJECT_UNAVAILABLE:'noProject',
  PROJECT_UNVERIFIED:'noProject', SETTINGS_UNAVAILABLE:'notReady', CREDENTIAL_UNAVAILABLE:'auth',
  ACCOUNT_MISMATCH:'stale', REPOSITORY_MISMATCH:'stale', CLI_MISSING:'cli', AUTH_REQUIRED:'auth',
  READ_LIMIT:'limited', RATE_LIMIT:'limited', READ_TIMEOUT:'timeout', ACCESS_DENIED:'noAccess',
  SAVE_FAILED:'saveError', SAVED_INACTIVE:'savedInactive', INVALID_RESPONSE:'invalid',
  APPROVAL_UNAVAILABLE:'unavailable', APPROVAL_DENIED:'denied', APPROVAL_CANCELLED:'denied',
};
const errorText = (t, code) => t(Object.hasOwn(errors,code) ? errors[code] : 'readError');
class ConnectionError extends Error {}
function refused(error) {
  if (error?.code==='remote-access/denied') return new ConnectionError('noAccess');
  if (['gateway/service-unavailable','gateway/definition-unavailable'].includes(error?.code)) return new ConnectionError('notReady');
  return new ConnectionError('readError');
}
const positive = value => Number.isSafeInteger(value) && value > 0;
const link = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}\/)[a-z0-9._-]{1,100})\/actions\/runs\/[1-9]\d*\/(?:attempts|job)\/[1-9]\d*$/i;

function resultView(t, report) {
  const data = report?.data;
  if (!data || !['ok','partial','empty'].includes(report?.status)) {
    return {title:t('failed'), detail:errorText(t,report?.code), failed:true};
  }
  const jobs = Array.isArray(data.jobs) ? data.jobs.slice(0,10).filter(job => positive(job?.jobId)) : [];
  const first = jobs[0];
  const raw = first?.url ?? data.url;
  const match = typeof raw === 'string' ? link.exec(raw) : null;
  const steps = job => Array.isArray(job.steps) ? job.steps.filter(positive).slice(0,10).join(', ') : '';
  const title = report.status === 'empty' ? t(report.code === 'NO_MATCHING_JOB' ? 'noMatch' : 'empty')
    : first ? jobs.length === 1 && steps(first) ? t('failure',{step:steps(first)}) : t('failedJob') : t('failed');
  const scope = t('checked',{checked:data.checked,listed:data.listed,jobs:data.windowsJobs});
  const run = positive(data.runId) && positive(data.attempt) ? t('run',{run:data.runId,attempt:data.attempt}) : '';
  const evidence = typeof data.evidence === 'string' && /^(MSB\d{4}|TS\d{4,5}|ENOENT|EACCES|ETIMEDOUT|ECONNRESET|EXIT_\d{1,3})$/.test(data.evidence)
    ? data.evidence : '';
  const reason = Object.hasOwn(errors,report.code) ? errorText(t,report.code) : t(first?'noEvidence':'partial');
  const detail = [run, evidence, report.status === 'empty' ? t('counts',data) : null,
    report.status === 'partial' ? reason : null].filter(Boolean).join(' · ');
  const lines = jobs.map(job => [t('job',{job:job.jobId}),steps(job) && t('steps',{steps:steps(job)})].filter(Boolean).join(' · '));
  return {title, detail, scope, lines, repo:match?.[1], partial:report.status === 'partial',
    action:match ? h('a',{href:raw,rel:'noopener noreferrer',target:'_blank'},t('link')) : null};
}

function readToolResult(block) {
  if (block?.isError) return;
  const content = block?.content;
  const raw = typeof content === 'string' ? content : Array.isArray(content) && content.find(part=>part?.type==='text')?.text;
  if (!raw) return;
  try { return JSON.parse(raw); }
  catch { return {code:'INVALID_RESPONSE'}; }
}

function GithubTool({t, remote, wire, phase, block, guide}) {
  const [open,setOpen] = React.useState(false);
  const [dismissed,dismiss] = React.useState(false);
  const common = {title:t('title'),emblem:'GH',emblemTone:'slate',expandLabel:t('expand'),collapseLabel:t('collapse')};
  if (phase !== 'result') return h(ChatTaskCard,{...common,state:'running',statusLabel:t('reading')});
  const report = readToolResult(block);
  if (guide && report?.code === 'USER_CONNECTION_REQUIRED') {
    const activate = () => {dismiss(false);setOpen(true);};
    return h(React.Fragment,null,
      h(ChatTaskCard,{...common,state:dismissed?'stopped':'waiting',waitingKind:'manual',statusLabel:t('need'),
        summary:dismissed?t('paused'):undefined,
        approval:dismissed?undefined:{title:t('intro'),detail:t('guide'),actions:h(ActionGroup,null,
          h(Button,{variant:'ghost',size:'sm',onClick:()=>dismiss(true)},t('dismiss')),
          h(Button,{variant:'primary',size:'sm',onClick:activate},t('open')))}}),
      open && h(GithubDrawer,{t,remote,wire,onClose:()=>setOpen(false)}));
  }
  const v = resultView(t,report);
  return h(ChatTaskCard,{...common,state:v.failed?'error':'done',defaultExpanded:true,
    subtitle:v.repo, summary:v.title,statusLabel:t(v.failed?'failed':v.partial?'incomplete':'read'),
    stepsTitle:v.title,steps:[v.detail,...(v.lines??[]),v.scope].filter(Boolean).map(detail=>({
      detail,status:v.failed?'err':v.partial?'warn':'ok',
    })),
    footerActions:v.action});
}

function Choice({t, label, placeholder, rows, value, choose, disabled}) {
  const [query,setQuery] = React.useState('');
  const visible = rows.filter(row=>row.title.toLowerCase().includes(query.trim().toLowerCase()));
  return h(React.Fragment,null,
    rows.length>8 && h(SearchInput,{disabled,value:query,placeholder:t('find'),'aria-label':t('find'),
      onChange:event=>{setQuery(event.target.value);choose('');}}),
    h(Field,{label},h(Select,{disabled,value,'aria-label':label,onChange:event=>choose(event.target.value)},
      h('option',{value:'',disabled:true},placeholder),
      visible.map(row=>h('option',{key:row.id,value:row.id},row.title)))));
}

const sample = {status:'ok',code:'FAILED_JOB',data:{runId:214,attempt:2,listed:10,checked:10,windowsJobs:10,
  evidence:'MSB4019',jobs:[{jobId:80,steps:[4]}]}};
function GithubPanel({t,remote,wire}) {
  const [state,set] = React.useState({page:'loading'});
  const [warning,warn] = React.useState('');
  const [busy,working] = React.useState('');
  const [armed,arm] = React.useState(false);
  const [query,filter] = React.useState('');
  const pending = React.useRef(null);
  const {page,selected,login,accounts=[],repos=[],number,chosen,accountId,info,report} = state;
  const binding = info?.binding;
  const projects = info?.projects??[];
  const project = projects.find(item=>item.id===selected);
  const repo = repos.find(row=>row.id===chosen);
  const back = () => {
    pending.current?.abort();
    pending.current=null;
    working('');warn('');arm(false);filter('');
    set({page:binding?'ready':'start',info,selected});
  };
  const run = async (action,fields={}) => {
    if (pending.current) return;
    const owner = new AbortController();
    pending.current=owner;
    working(action);warn('');arm(false);
    const request = async input => {
      if (typeof remote?.githubConnection!=='function') throw new ConnectionError('notReady');
      const envelope = await withTimeout(()=>remote.githubConnection(input,owner.signal),35_000,
        {signal:owner.signal,code:'GITHUB_READ_TIMEOUT'});
      owner.signal.throwIfAborted();
      const value = assertRemoteEnvelope(envelope,'githubConnection',{
        onInvalid:()=>new ConnectionError('invalid'), onRefused:refused,
      });
      if (typeof value?.code!=='string') throw new ConnectionError('invalid');
      return value;
    };
    try {
      const result = await request(action==='status'?{action}:{action,workspaceId:selected,revision:info.revision,...fields});
      if (result.code==='AUTH_REQUIRED' && (action==='accounts'||action==='repositories'||action==='connect')) {
        set({page:'login',info,selected});return;
      }
      const saved = result.code==='CONNECTED'||result.code==='DISABLED';
      if (saved) {
        set({page:'loading'});
        showToast({text:t(result.code==='CONNECTED'?'connected':'disabled'),tone:'ok',closeLabel:t('close'),kind:'github-builds'});
      }
      const value = saved ? await request({action:'status'}) : result;
      if (action==='status'||saved) {
        if (!value.revision || !['OK','PROJECT_UNAVAILABLE'].includes(value.code)) {
          set({page:'missing'});warn(errorText(t,value.code));return;
        }
        set({page:value.binding?'ready':'start',info:value,selected:value.binding?.workspaceId??''});
        if (value.code!=='OK') warn(errorText(t,value.code));
        return;
      }
      if (value.code!=='OK') {
        if (['REQUEST_EXPIRED','SAVED_INACTIVE','SAVE_FAILED'].includes(value.code)) set({page:'missing'});
        warn(errorText(t,value.code));return;
      }
      if (action==='accounts' && Array.isArray(value.accounts)) {
        filter('');set({page:value.accounts.length?'accounts':'login',info,selected,accounts:value.accounts});
      } else if (action==='repositories' && Array.isArray(value.repositories) && value.accountId) {
        set({page:'choose',info,selected,login:fields.login,accountId:value.accountId,number:fields.page,
          repos:value.repositories,chosen:''});
      } else if (action==='check' && value.report) set({page:'result',info,selected,report:value.report});
      else warn(t('invalid'));
    } catch (error) {
      if (owner.signal.aborted) return;
      warn(t(error instanceof ConnectionError?error.message:error?.code==='GITHUB_READ_TIMEOUT'?'timeout':'offline'));
      if (['status','connect','disable'].includes(action)) set({page:'missing'});
    } finally {
      owner.abort();
      if (pending.current===owner) {pending.current=null;working('');}
    }
  };
  React.useEffect(()=>{
    set({page:'loading'});
    void run('status');
    return ()=>{pending.current?.abort();pending.current=null;};
  },[remote,wire]);
  React.useEffect(()=>{
    if (!armed) return;
    const timer = setTimeout(()=>arm(false),3000);
    return ()=>clearTimeout(timer);
  },[armed]);

  const button = (key,onClick,variant='link',disabled=false) =>
    h(Button,{variant,onClick,disabled:!!busy||disabled},t(key));
  const cancel = button('cancel',back,'ghost');
  const fetchRepos = (name,page)=>run('repositories',{login:name,page});
  const caption = h(ActionGroup,{align:'start'},h(AgentEmblem,{tone:'slate'},'GH'),t('title'));
  const readOnly = h(Badge,{tone:'muted'},t('readOnly'));
  const footer = (...items)=>h(ActionGroup,null,...items);
  const begin = ()=>run('accounts');
  function body() {
    if (page==='missing'||page==='loading') return null;
    if (page==='start') {
      const rows=projects.map(item=>projects.some(other=>other.id!==item.id&&other.title===item.title)
        ? {...item,title:item.title+' · '+item.id}:item);
      return h(Card,{title:caption,description:t('intro'),footer:footer(
        button('sample',()=>set({...state,page:'sample'}),'ghost'),button('pick',begin,'primary',!project))},
        rows.length?h(Choice,{rows,t,disabled:!!busy,label:t('workspace'),placeholder:t('selectProject'),value:selected,choose:id=>set({...state,selected:id})})
          :h(StatusLine,{tone:'warn'},t('noProjects')),
        h(StatusLine,{tone:'neutral'},t('scope')));
    }
    if (page==='login') return h(Card,{title:t('login'),description:t('loginHelp'),
      footer:footer(cancel,button('refresh',begin,'primary'))},h('span',{className:'omni-ui-hint'},'gh auth login --hostname github.com --web'));
    if (page==='accounts') return h(Card,{title:t('choose'),description:t('pickHint'),
      footer:footer(cancel,button('pickOther',()=>set({...state,page:'login'})))},
      accounts.length>8 && h(SearchInput,{placeholder:t('find'),'aria-label':t('find'),value:query,onChange:e=>filter(e.target.value)}),
      h('ul',{className:'omni-ui-list omni-ui-list--flush'},accounts.filter(name=>name.toLowerCase().includes(query.toLowerCase())).map(name=>
        h(ListRow,{key:name,title:'@'+name,actions:button('select',()=>fetchRepos(name,1))}))));
    if (page==='choose') return h(Card,{title:t('target'),description:'@'+login+' · '+project.title,badge:readOnly,
      footer:footer(cancel,button('connect',()=>run('connect',{login,accountId,repository:repo.name,repositoryId:repo.id}),'primary',!repo))},
      repos.length ? h(Choice,{key:number,t,disabled:!!busy,label:t('repository'),placeholder:t('selectRepo'),rows:repos.map(r=>({id:r.id,title:r.name})),
        value:chosen,choose:id=>set({...state,chosen:id})}) : h(StatusLine,{tone:'warn'},t('noRepos')),
      h(ActionGroup,{align:'start'},button('change',begin),
        number>1 && button('previous',()=>fetchRepos(login,number-1)),
        repos.length===50 && number<20 && button('next',()=>fetchRepos(login,number+1))),
      h(StatusLine,{tone:'neutral'},t('consent')));
    if (page==='sample'||page==='result') {
      const demo=page==='sample';
      const v=resultView(t,demo?sample:report);
      return h(Card,{title:v.title,description:v.detail,badge:demo?h(Badge,{tone:'muted'},t('example')):readOnly,
        footer:footer(button('back',back,'ghost'),demo?button('tryOwn',begin,'primary',!project):v.action)},
        v.scope && h(Disclosure,{title:t('scopeDetails'),meta:demo?'sample/atlas':binding.repository},
          h('span',{className:'omni-ui-hint'},[v.scope,...v.lines].join(' · '))));
    }
    if (!binding) return null;
    const stop = button(armed?'confirm':'disable',()=>armed?run('disable'):arm(true),armed?'danger':'ghost');
    return h(Card,{title:caption,badge:h(Badge,{tone:project?'ok':'warn'},t(project?'connected':'missing')),
      footer:h(ActionGroup,{align:'between',danger:stop},button('edit',begin,'link',!project))},
      h(KeyValueList,{items:[{label:t('workspace'),value:project?.title??t('missing')},
        {label:t('account'),value:binding.login?'@'+binding.login:'—'},{label:t('repository'),value:binding.repository}]}),
      h(ListRow,{title:t('question'),actions:button('try',()=>run('check'),'link',!project)}));
  }
  return h('div',{className:'omni-ui-tokens omni-ui-stack','data-testid':'github-builds'},
    warning && h(Banner,{tone:'warn',role:'alert'},warning,button('retry',()=>run('status'))),
    busy && h(StatusLine,{tone:'loading',role:'status'},t(busy==='status'?'loading':busy==='disable'?'saving':busy==='connect'?'checking':'reading')),
    body());
}

export function GithubDrawer({remote,wire,lang,t=translate(lang),onClose}) {
  return h(Drawer,{open:true,title:t('title'),size:'lg',onClose,closeLabel:t('close')},h(GithubPanel,{remote,t,wire}));
}
export function githubEntry(lang) {return translate(lang)('entry');}

// Mount the settings and tool slots even when the official connector catalog or the driver is absent.
export function applyGithubClient(ctx) {
  let connection={remote:null};
  const listeners=new Set();
  const setRemote = remote => {connection={remote};for(const listener of listeners) listener();};
  const subscribe = fn => {listeners.add(fn);return ()=>listeners.delete(fn);};
  const source = ctx.inject(['remote','remote.omnisurgeSkillsMcp'],scope=>{
    setRemote(scope.remote.omnisurgeSkillsMcp);
    const reset=scope.on('connection/reset',()=>setRemote(scope.remote.omnisurgeSkillsMcp));
    return ()=>{reset();setRemote(null);};
  });
  const readLanguage = ()=>ctx.locale.getLocale?.().active??'en';
  const language = fn => ctx.locale.subscribe?.(fn)??(()=>{});
  function Surface(props) {
    const t=translate(React.useSyncExternalStore(language,readLanguage,readLanguage));
    const wire=React.useSyncExternalStore(subscribe,()=>connection,()=>connection);
    const tool=props.toolName;
    return tool?h(GithubTool,{...props,key:props.callId,t,remote:wire.remote,wire,guide:tool==='omnisurge_github_connection'})
      :h(GithubPanel,{t,remote:wire.remote,wire});
  }
  const settings=ctx.slots.inject('omnisurge.suite.settings',()=>ctx.slots.register({
    name:'omnisurge.suite.settings',id:'omnisurge.github.actions',label:()=>translate(readLanguage())('title'),
  },Surface));
  const guide=ctx.slots.inject('tool.call.toolview',()=>ctx.slots.register({
    name:'tool.call.toolview',key:'omnisurge_github_connection',
  },Surface));
  const result=ctx.slots.inject('tool.call.toolview',()=>ctx.slots.register({
    name:'tool.call.toolview',key:'omnisurge_github_explain_failure',
  },Surface));
  return ()=>{result();guide();settings();source.dispose();listeners.clear();};
}
