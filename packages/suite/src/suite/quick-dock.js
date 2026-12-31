import * as React from 'react';
import {QuickDock,subscribeOverlayStack,topmostDialog} from '@omnisurge/dsh-ui';

const h = React.createElement;
export const CENTER_ID = 'omnisurge-suite-center';
const extensionSlots = ['omnisurge.dock.actions', 'omnisurge.dock.panels', 'omnisurge.dock.utilities'];
const icons = {
  return: 'M19 12H5m6-6-6 6 6 6',
  add: 'M4 12h16M12 4v16',
  suite: 'm2 8 10-5.6L22 8l-10 5.6z M2 12l10 5.6L22 12 M2 16l10 5.6L22 16',
  settings: 'M10 2h4l.65 2.55 2.1 1.19L19 5l2.1 3.6-1.8 2V13l1.8 2.3-2.1 3.6-2.4-.65-2 1.2L14 22h-4l-.7-2.5-2-1.15-2.5.6-2-3.6L4.6 13v-2.4L2.9 8.5l2-3.5 2.5.8 2-1.25z M15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 0 1 6.6 0',
};

function icon(name, size) {
  const whale = name === 'sidebar';
  return h('svg', {width:whale ? size + 4 : size, height:size, viewBox:whale ? '0 0 32 28' : '0 0 24 24', 'aria-hidden':true},
    whale ? h('path', {fill:'currentColor',fillRule:'evenodd',
      d:'M30 5c-1 3-2 5-5 6-1 6-5 10-11 10-6 0-12-4-13-10C0 5 6 3 12 5c4 1 7 5 10 7 1-3 1-4 0-6l1-3c3 1 3 2 4 3l3-1ZM4 10c1 6 6 9 11 9l-4-4 2 1-2-4C7 8 4 8 4 10Zm9-1a1.2 1.2 0 1 0-2.4 0A1.2 1.2 0 0 0 13 9Z'})
    : h('path', {fill:'none',stroke:'currentColor',strokeWidth:1.75,strokeLinecap:'round',strokeLinejoin:'round',d:icons[name]}));
}

// A growing draft and a sliding sidebar both translate their marker without
// resizing it. Re-arm a tight intersection band when the position changes.
function observeMarker(node, measure) {
  let position;
  let disposed = false;
  const read = () => {
    if (disposed) return;
    const rect = node.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < innerWidth &&
      rect.bottom > 0 && rect.top < innerHeight;
    position?.disconnect();
    const insets = [rect.top,innerWidth-rect.right,innerHeight-rect.bottom,rect.left];
    const band = {
      rootMargin:visible ? insets.map(gap => -Math.max(0,Math.floor(gap))+'px').join(' ') : '0px',
      threshold:[0,1],
    };
    position = new IntersectionObserver(([entry], watcher) => {
      if (disposed || position !== watcher) return;
      const {top,left} = node.getBoundingClientRect();
      if (top !== rect.top || left !== rect.left) return read();
      const intersection = entry.intersectionRect;
      measure(entry.isIntersecting && intersection.width > 0 && intersection.height > 0 ? rect : null);
    }, band);
    position.observe(node);
  };
  const resize = new ResizeObserver(read);
  resize.observe(node);
  window.addEventListener('resize', read);
  read();
  return () => {
    disposed = true;
    window.removeEventListener('resize', read);
    resize.disconnect();
    position.disconnect();
  };
}

/** Per-injection view state. A plugin contributes a real Cordis slot, never a stored callback. */
export function applyQuickDock(ctx, locale, {readUpdate,subscribeUpdate,describeUpdate,renderUpdate}) {
  const {slots,layout,uiWorkspace} = ctx;
  const toggle = () => layout.toggleSidebar();
  const subscribers = new Set();
  let snapshot = {sidebar:null,composer:null,settings:null,target:null};
  const read = () => snapshot;
  const subscribe = fn => { subscribers.add(fn); return () => subscribers.delete(fn); };
  const update = patch => {
    snapshot = {...snapshot,...patch};
    for (const fn of subscribers) fn();
  };
  ctx.inject(['settingsNavigation'], inner => {
    update({settings:() => inner.settingsNavigation.open({section:'general'})});
    return () => update({settings:null});
  });

  // A mounted Suite page owns the measured element and decides when navigation is safe.
  ctx.provide('omnisurgeQuickDock',{
    attachPanel(target) {
      update({target});
      return () => { if (snapshot.target === target) update({target:null}); };
    },
  });

  function SidebarEdge({wide}) {
    const ref = React.useRef(null);
    React.useLayoutEffect(() => {
      const stop = observeMarker(ref.current, rect => {
        // The footer fills the column or centers its contents in the rail.
        // A translated drawer can still report wide=true while off screen.
        const edge = rect ? Math.round(rect.right + Math.max(0,rect.left)) : 0;
        if (snapshot.sidebar?.edge !== edge || snapshot.sidebar.wide !== wide) update({sidebar:{edge,wide}});
      });
      return () => { stop(); update({sidebar:null}); };
    },[wide]);
    return h('span',{ref,className:'omni-ui-dockEdge','aria-hidden':true,'data-testid':'suite-dock-edge'});
  }

  function ComposerMarker() {
    const ref = React.useRef(null);
    React.useLayoutEffect(() => {
      const stop = observeMarker(ref.current, rect => update({composer:rect}));
      return () => { stop(); update({composer:null}); };
    }, []);
    return h('span',{ref,className:'omni-ui-quickDockMarker','aria-hidden':true});
  }

  function useExtensions(current) {
    const readEntries = () => extensionSlots.map(name => ({name,entries:slots.entriesOfSlot(name)}));
    const [groups,setGroups] = React.useState(readEntries);
    React.useLayoutEffect(() => {
      const sync = () => setGroups(readEntries());
      const disposers = extensionSlots.map(name => slots.subscribe(name,sync));
      sync();
      return () => { for (const dispose of disposers) dispose(); };
    },[]);
    return groups.flatMap(({name,entries}) => {
      if (current && name === 'omnisurge.dock.panels') {
        return entries.filter(e => e.options.id !== current).map(e => ({name,only:e.options.id}));
      }
      return entries.length ? [{name}] : [];
    });
  }
  function Overlay({renderSlot,t,useRemoteAccess,usePanelInfo,useMobile}) {
    const {sidebar,composer,settings,target} = React.useSyncExternalStore(subscribe,read);
    const status = React.useSyncExternalStore(subscribeUpdate,readUpdate,readUpdate);
    const notice = describeUpdate(status,t);
    const modal = React.useSyncExternalStore(subscribeOverlayStack,topmostDialog);
    const create = useRemoteAccess('session/create');
    const panel = usePanelInfo(info => info.activePanelId);
    const touch = useMobile() || window.matchMedia('(pointer: coarse)').matches;
    const mobile = touch || window.innerWidth <= 700;
    const active = target && target.id === panel ? target : null;
    const extensions = useExtensions(active?.id);
    const [bounds,setBounds] = React.useState(null);
    React.useLayoutEffect(() => {
      if (!active) return;
      active.setMode(mobile ? 'phone' : 'desktop');
      const stop = observeMarker(active.element,setBounds);
      return () => { stop(); setBounds(null); active.setMode(null); };
    },[active,mobile]);
    const [typing,setTyping] = React.useState(false);
    React.useEffect(() => {
      if (!touch) return;
      const sync = () => {
        const item = document.activeElement;
        setTyping(Boolean(item?.isContentEditable || item?.matches('textarea,input')));
      };
      sync();
      document.addEventListener('focusin',sync);
      document.addEventListener('focusout',sync);
      return () => {
        document.removeEventListener('focusin',sync);
        document.removeEventListener('focusout',sync);
      };
    },[touch]);
    if (modal || !sidebar) return null;
    if (!active && (!composer || (panel && panel !== 'conversation'))) return null;
    if (mobile && (sidebar.edge > 0 || (touch && typing))) return null;
    const mini = !active && sidebar.edge > 0 && sidebar.wide;
    const folded = mobile || (!active && (composer.left - sidebar.edge < 68 || innerHeight - composer.top < (mini ? 82 : 142) + (notice ? 24 : 0)));
    if (active && (!bounds || bounds.height < (mobile ? 220 : notice ? 176 : 152))) return null;
    if (!active && folded && composer.top < 368) return null;
    const size = folded ? 21 : 18;
    const label = key => notice ? t(key)+' · '+notice.label : t(key);
    const openPanel = id => {
      if (active) active.requestLeave(() => layout.selectPanel(id));
      else layout.selectPanel(id);
    };
    const suite = {id:'suite',icon:icon('suite',size),label:t('dockSuite'),run:()=>openPanel(CENTER_ID),primary:!active};
    const actions = active ? [
      {id:'return',icon:icon('return',folded?23:20),label:t('centerBack'),run:()=>openPanel(null),primary:true},
      suite,
    ] : mini ? [suite] : [
      {id:'sidebar',icon:icon('sidebar',size),label:t('dockSidebar'),run:toggle},
      ...(create ? [{id:'add',icon:icon('add',size),label:t('dockNew'),run:() => uiWorkspace.startSession()}] : []),
      suite,
      {id:'settings',icon:icon('settings',size),label:t(settings ? 'dockSettings' : 'dockSettingsSidebar'),run:settings ?? toggle},
    ];
    return h(QuickDock, {
      key:active?(mobile?'panel-phone':'panel'):mobile?'phone':folded?'compact':mini?'mini':'full',mobile:folded,actions,mark:notice?.kind,
      update:notice ? renderUpdate(status,notice,t) : null,
      ...(active ? {panelBounds:bounds} : {composerTop:composer.top,inset:sidebar.edge}),
      storageKey:mobile ? 'omnisurge.suite.quickDock.position.v1' : undefined,
      labels:{group:t('dockGroup'),open:active?t('centerBack')+' · '+label('dockOpen'):label('dockOpen'),move:t('dockMove'),more:t('dockMore'),
        empty:t('dockEmpty'),left:t('dockLeft'),right:t('dockRight')},
      extensions:extensions.length ? dismiss => extensions.map(({name,only}) =>
        h(React.Fragment,{key:only?name+':'+only:name},renderSlot(name,{dismiss,mobile:folded,openPanel},only?{only}:undefined))) : undefined,
    });
  }

  slots.inject('sidebar.footer.action', () => slots.register({
    name:'sidebar.footer.action',id:'omnisurge-dock-edge',
  },SidebarEdge));
  slots.inject('conversation.input.overlay', () => slots.register({
    name:'conversation.input.overlay',id:'omnisurge-dock-anchor',locale,
  },ComposerMarker));
  slots.inject('shell.overlay', () => slots.register({
    name:'shell.overlay',id:'omnisurge-dock',locale,
    children:Object.fromEntries(extensionSlots.map(name => [name,{kind:'list',scope:'root'}])),
  },Overlay));
}
