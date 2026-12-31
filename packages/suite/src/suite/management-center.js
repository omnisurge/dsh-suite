import * as React from 'react';
import {
  Button, Card, Disclosure, Drawer, PageHead, SearchInput, SectionTabs, StatusLine, Switch,
  SETTINGS_HOST_SERVICE, officialPluginSlotHost,
} from '@omnisurge/dsh-ui';
import {fillTemplate} from '../shared/client-copy.js';
import {createCenterInventory} from './center-inventory.js';
import {CENTER_ID} from './quick-dock.js';

const h = React.createElement;
const SETTINGS = 'omnisurge.suite.settings';
const sections = ['Overview','Plugins','Settings','Maintain'];
const cards = [
  {id:'omnisurge-web-search-searxng', component:'web-search-searxng', name:'Search', icon:'globe', summary:true},
  {id:'omnisurge.acp', component:'acp', name:'Acp', icon:'terminal'},
  {id:'omnisurge-agent-teams-team', component:'agent-teams', name:'Team', icon:'team', summary:true},
  {id:'omnisurge.ocr', component:'multimodal', name:'Media', icon:'file'},
  {id:'omnisurge-agent-teams-notes', component:'agent-teams', name:'Notes', icon:'sliders'},
];

// ADR-151: the same settings component, injection and disposer lifetime are
// shared by the native Plugins page and the on-demand drawer.
export function provideCenterSettings(ctx) {
  const host = {
    register(owner, spec, component) {
      const release = officialPluginSlotHost.register(owner,spec,component);
      const remove = owner.slots.inject(SETTINGS, () =>
        owner.slots.register({...spec,name:SETTINGS},component));
      return () => { remove(); release(); };
    },
  };
  ctx.provide(SETTINGS_HOST_SERVICE,host);
  return host;
}

const icons = {
  stack:"m12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5",
  back:"M19 12H5m6-6-6 6 6 6",
  next:"m9 6 6 6-6 6",
  globe:"M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M3 12h18M12 3c-5 4-5 14 0 18 5-4 5-14 0-18",
  terminal:"M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm2 5 3 3-3 3m6 0h4",
  team:"M3 19v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1M12.5 7.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0M16 4.5a3.4 3.4 0 0 1 0 6.4M17 13.5c3 .75 4 2.5 4 5.5",
  file:"M5 4a1 1 0 0 1 1-1h8l5 5v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1zM14 3v6h5M9 13h6m-6 4h4",
  sliders:"M4 7h4m4 0h8M4 17h8m4 0h4M8 5h4v4H8zm4 10h4v4h-4z",
};
function icon(name, size = 18) {
  return h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',
    strokeWidth:1.75,strokeLinejoin:'round',strokeLinecap:'round','aria-hidden':true},h('path',{d:icons[name]}));
}

function Layers() {
  const prefix = 'suite' + React.useId().replace(/[^a-z0-9]/gi,'');
  const colors = [['#82b4fe','#436ce1'],['#ade9fe','#5484f2'],['#d6f5ff','#84b1ff']];
  const layer = 'm42 38 53-27q5-2 10 0l53 27q6 3 0 7l-53 27q-5 2-10 0L42 45q-6-4 0-7';
  return h('svg',{className:'omni-ui-centerArt',viewBox:'0 0 200 140',fill:'none','aria-hidden':true},
    h('defs',null,colors.map(([a,b],i) => h('linearGradient',{key:i,id:prefix+i,x1:0,x2:.7,y1:0,y2:1},
      h('stop',{stopColor:a}), h('stop',{offset:1,stopColor:b})))),
    [false,true].map(flip => h('g',{key:String(flip),opacity:.28,stroke:'#91bafa',strokeWidth:.8,
      transform:flip?'translate(200 0) scale(-1 1)':undefined},
      [-48,0,48,96,144,192,240].map(x=>h('path',{key:x,d:'M'+x+' 0l280 140'})))),
    colors.map((_,i)=>h('g',{key:i,transform:'translate(0 '+(49-22*i)+')'},
      h('path',{d:layer,transform:'translate(0 4)',fill:'#426dd9',opacity:.82}),
      h('path',{d:layer,fill:'url(#'+prefix+i+')',stroke:'#fff',strokeOpacity:.9}))),
    h('path',{stroke:'#fff',strokeWidth:3.2,strokeLinejoin:'round',d:'m100 31 24 12-24 12-24-12zM77 50l23 12 23-12'}));
}

function useSettings(slots, t) {
  const [entries,setEntries] = React.useState(() => slots.entriesOfSlot(SETTINGS));
  React.useEffect(() => {
    const sync = () => setEntries(slots.entriesOfSlot(SETTINGS));
    const off = slots.subscribe(SETTINGS,sync);
    sync();
    return off;
  },[slots]);
  const list = cards.map(card => ({...card,label:t('center'+card.name),
    available:entries.some(e => e.options.id === card.id)}));
  for (const {options} of entries) {
    if (!options.id || list.some(c => c.id === options.id)) continue;
    const label = typeof options.label === 'function' ? options.label() : options.label;
    if (typeof label === 'string' && label) list.push({id:options.id,label,icon:'sliders',available:true});
  }
  return list;
}

function SettingRows({items,rows,t,renderSlot,editing,onOpen}) {
  return items.map(item => {
    const disabled = rows.find(row => row.id === item.component)?.enabled === false;
    const label = disabled ? t('centerDisabled') : !item.available ? t('centerGone') :
      item.summary && editing !== item.id ? renderSlot(SETTINGS,{view:'center-summary'},{only:item.id}) : t('centerMore');
    return h(Button,{key:item.id,variant:'ghost',className:'omni-ui-centerLink',
      'data-testid':'center-open-'+item.id,disabled:!disabled && !item.available,
      title:!item.available && !disabled ? t('centerGone') : undefined,
      onClick:()=>onOpen(item,disabled)},
      h('span',{className:'omni-ui-centerIcon','data-glyph':item.icon},icon(item.icon)),
      h('span',{className:'omni-ui-centerLabel'},item.label),
      h('span',{className:'omni-ui-centerValue'},label),icon('next',15));
  });
}

function resultKey({code,row}) {
  if (code === 'applied') return row.enabled ? 'centerDisabledOk' : 'centerEnabledOk';
  return ({stale:'centerChanged',overridden:'centerOverridden','restart-required':'centerRestart',
    failed:'centerFailed',cancelled:'centerFailed'})[code] ?? 'centerUnconfirmed';
}

function Plugins({state,inventory,t,nameOf,counts,locked,canChange,initialSearch}) {
  const [query,setQuery] = React.useState(initialSearch);
  const [armed,arm] = React.useState(null);
  React.useEffect(()=>{
    if (!armed) return;
    const timer = setTimeout(()=>arm(null),3000);
    return () => clearTimeout(timer);
  },[armed]);
  const {rows,pending,loading,result} = state;
  const term = query.trim().toLowerCase();
  const matches = rows.filter(row=>[row.id,row.rowId,row.display.en,row.display.zh].some(
    field=>field.toLowerCase().includes(term)));
  const search = value => {arm(null); setQuery(value);};
  const change = row => {
    if (row.enabled && armed !== row) { arm(row); return; }
    arm(null);
    void inventory.toggle(row);
  };
  return h(React.Fragment,null,
    h('div',{className:'omni-ui-centerBar'},
      h(SearchInput,{value:query,placeholder:t('centerFilter'),'aria-label':t('centerFilter'),onChange:e=>search(e.target.value)}),
      h('span',null,fillTemplate(t('centerRatio'),counts))),
    locked && h(StatusLine,{tone:'warn'},t('centerBusy')),
    pending ? h(StatusLine,{tone:'loading',role:'status'},fillTemplate(t('centerPending'),{name:nameOf(rows.find(r=>r.id===pending))}))
      : result && h(StatusLine,{tone:result.code==='applied'?'ok':'warn',role:'status','data-testid':'center-change-result'},
        fillTemplate(t(resultKey(result)),{name:nameOf(result.row)})),
    h('div',{className:'omni-ui-centerList'}, matches.map(row =>
      h(Switch,{key:row.id,align:'between',label:nameOf(row),checked:row.enabled===true,
        'data-testid':'center-toggle-'+row.id,busy:pending===row.id,
        disabled:!canChange || locked || !row.entry || loading || !!pending,
        description:armed===row?t('centerConfirm'):!row.entry||!canChange?t('centerLocked'):
          row.state==='restart-required'?t('centerRestart'):undefined,
        onChange:()=>change(row)}))),
    !matches.length && !loading && rows.length>0 && h('p',null,t('centerEmpty'),' ',
      h(Button,{size:'sm',variant:'link',onClick:()=>search('')},t('centerClear'))));
}

function Center({t,renderSlot,useRemoteAccess,face}) {
  const {slots,layout,inventory,Maintenance,language,readUpdate,subscribeUpdate} = face;
  const [tab,setTab] = React.useState('Overview');
  const [editing,edit] = React.useState(null);
  const [filter,setFilter] = React.useState('');
  const page = React.useRef(null);
  const items = useSettings(slots,t);
  const state = React.useSyncExternalStore(inventory.subscribe,inventory.getSnapshot);
  const {install,navigation,upgrade} = React.useSyncExternalStore(subscribeUpdate,readUpdate);
  const canChange = useRemoteAccess('pluginManager/setPluginEnabled');
  const {rows,issue,loading} = state;
  const active = items.find(item=>item.id===editing);
  const lang = language();
  const nameOf = row => row?.display[lang] ?? '';
  const counts = {count:rows.filter(row=>row.enabled).length,total:rows.length};
  const version = rows[0]?.carriedVersion ?? upgrade?.currentVersion;
  const attention = rows.some(row=>row.enabled===null || ['check-owner','check-runtime','restart'].includes(row.nextAction));
  const select = (key,query='') => {
    edit(null); setFilter(query); setTab(key);
    if (page.current) page.current.scrollTop=0;
  };
  const settings = home => h('div',{className:'omni-ui-centerSection'},
    h('header',null,h('strong',null,t(home?'centerCommon':'centerSettings')),
      home && h(Button,{variant:'link',size:'sm',onClick:()=>select('Settings')},t('centerAll'),icon('next',14))),
    h(SettingRows,{items:home?items.slice(0,3):items,rows,t,renderSlot,editing,
      onOpen:(item,disabled)=>disabled?select('Plugins',item.component):edit(item.id)}));
  const home = tab==='Overview';
  const hasDock = slots.entriesOfSlot('shell.overlay').some(entry=>entry.options.id==='omnisurge-dock');
  return h('div',{ref:page,'data-testid':'suite-management-center',className:'omni-ui-tokens omni-ui-page omni-ui-center'},
    h(PageHead,{windowDrag:true,title:t('dockSuite'),mark:h('span',{className:'omni-ui-centerMark'},icon('stack',21)),
      actions:h(Button,{size:'sm',variant:'ghost','data-testid':'center-back',onClick:()=>layout.selectPanel(null)},
        icon('back',16),t('centerBack'))}),
    h('div',{className:'omni-ui-pageInner'},
      h(SectionTabs,{ariaLabel:t('centerNav'),options:sections.map(id=>({id,label:t('center'+id)})),
        value:tab,onChange:key=>select(key)}),
      home && !hasDock && renderSlot('omnisurge.suite.update',{}),
      tab!=='Maintain' && issue && h(StatusLine,{tone:'warn',role:'alert'},t(issue),' ',
        h(Button,{size:'sm',variant:'link',onClick:inventory.refresh},t('centerRetry'))),
      tab!=='Maintain' && loading && !state.pending && h(StatusLine,{tone:'loading',role:'status'},t('centerLoading')),
      home && rows.length>0 && h(Card,{className:'omni-ui-centerHero'},h(Layers),
        h('div',{className:'omni-ui-centerStat'},
          h('span',{'data-attention':attention},t(attention?'centerAttention':'centerHealthy')),
          h('b',{'data-testid':'center-count'},fillTemplate(t('centerCount'),counts)),
          h(Button,{size:'sm',variant:'link',onClick:()=>select('Plugins')},fillTemplate(t('centerManage'),counts),icon('next',14)))),
      (home || tab==='Settings') && settings(home),
      home && h('div',{className:'omni-ui-centerBar omni-ui-centerBase'},
        h('span',null,'Omnisurge Suite',version?'　v'+version:''),
        h(Button,{size:'sm',variant:'ghost',onClick:()=>select('Maintain')},t('centerUpdates'),icon('next',14))),
      tab==='Plugins' && rows.length>0 && h(Plugins,{state,inventory,t,nameOf,counts,locked:!!install,
        canChange,initialSearch:filter}),
      tab==='Maintain' && h(React.Fragment,null,
        h(Maintenance,{t,maintenance:true}),
        h(Disclosure,{title:t('centerRecovery')},
          h('p',null,t('centerRecoverHint')),
          navigation && h(Button,{onClick:()=>navigation.openBundle('@omnisurge/dsh-suite')},t('centerNative'))))),
    h(Drawer,{open:!!editing,title:active?.label??t('centerSettings'),size:'lg',
      closeLabel:t('centerClose'),onClose:()=>edit(null)},
      editing && (active?.available && !rows.some(row=>row.id===active.component && row.enabled===false)
        ? renderSlot(SETTINGS,{view:'page'},{only:editing})
        : h(StatusLine,{tone:'warn',role:'alert'},t('centerGone')))));
}

export function applyManagementCenter(ctx,{locale,...options}) {
  const {slots,layout}=ctx;
  const face = {...options,slots,layout,inventory:createCenterInventory(ctx)};
  slots.inject('main',()=>slots.register({
    name:'main',key:CENTER_ID,locale,inject:()=>({face}),
    children:{[SETTINGS]:{kind:'list',scope:'root'},'omnisurge.suite.update':{kind:'single',scope:'root'}},
  },Center));
}
