import * as React from 'react';
import {ActionGroup, Badge, Button, Dialog, IconButton, ListRow, showToast} from '@omnisurge/dsh-ui';
import {CLIENT_READ_TIMEOUT_MS, fetchWithTimeout} from '../remote-timeout.js';

export const en = {
  open:'Open', openFile:'Open file or show its location', menu:'Open with', close:'Close',
  reveal:'Show file location', defaultApp:'Default', empty:'No associated apps found.',
  looking:'Finding apps…', opened:'Open request accepted.', revealed:'File location requested.',
  readError:'Could not find apps. Check file access and try again.',
  openError:'Could not open the file. Check file access or choose another app.',
  revealError:'Could not show the file location. Check file access and try again.',
};
export const zh = {
  open:'打开', openFile:'打开文件或显示所在位置', menu:'打开方式', close:'关闭',
  reveal:'显示所在位置', defaultApp:'默认', empty:'没有找到关联应用。',
  looking:'正在查找打开方式…', opened:'已请求打开文件。', revealed:'已请求显示文件位置。',
  readError:'无法查询打开方式，请检查文件访问权限后重试。',
  openError:'无法打开文件，请检查访问权限或选择其他应用。',
  revealError:'无法显示文件位置，请检查文件访问权限后重试。',
};

type App = {id:string; name:string; default:boolean};
type Owner = {
  actionUrl:string;
  available:boolean;
  pending:boolean;
  onAction:(action:'open'|'reveal', application?:string) => Promise<{kind:'opened'|'revealed'|'failed'|'skipped'}>;
  t:(key:keyof typeof en)=>string;
  lifetime:AbortSignal;
};

async function readApps(url:string, signal:AbortSignal):Promise<App[]> {
  return fetchWithTimeout(async (input:string, init:RequestInit) => {
    const response = await fetch(input,init);
    if (!response.ok) throw Error('DELIVERY_READ_FAILED');
    const list:unknown = await response.json();
    if (!Array.isArray(list) || !list.every(app => typeof app?.id === 'string' && app.id
        && typeof app.name === 'string' && typeof app.default === 'boolean')) {
      throw Error('DELIVERY_APPS_INVALID');
    }
    return list;
  },url,{mode:'same-origin'},CLIENT_READ_TIMEOUT_MS,{signal,message:'DELIVERY_READ_TIMEOUT'});
}

export function DeliveryActions(props:Owner) {
  return props.available ? <FileButtons key={props.actionUrl} {...props}/> : null;
}

function FileButtons({actionUrl,pending,onAction,t,lifetime}:Owner) {
  const [apps,setApps] = React.useState<App[] | null>(null);
  const [busy,setBusy] = React.useState<'open'|'menu'|null>(null);
  const current = React.useRef<AbortController | null>(null);
  const toast = React.useRef<ReturnType<typeof showToast> | null>(null);
  const disabled = pending || busy !== null;

  React.useLayoutEffect(() => () => {
    current.current?.abort();
    toast.current?.close();
  },[]);

  function notify(key:keyof typeof en, tone:'ok'|'danger') {
    toast.current?.close();
    toast.current = showToast({text:t(key),tone,closeLabel:t('close')});
  }

  // One gesture owns both the lookup and the eventual handoff. Opening from the
  // dialog reuses its selection. The card owns the POST and rechecks access.
  async function run(intent:'open'|'menu'|'reveal', choice?:App) {
    if (pending || current.current || lifetime.aborted) return;
    const request = current.current = new AbortController();
    const signal = AbortSignal.any([request.signal,lifetime]);
    setBusy(intent === 'menu' ? 'menu' : 'open');
    let failure:keyof typeof en = 'readError';
    try {
      let action:Parameters<Owner['onAction']> = choice ? ['open',choice.id] : ['reveal'];
      if (intent !== 'reveal' && !choice) {
        const list = await readApps(actionUrl,signal);
        if (signal.aborted) return;
        if (intent === 'menu') {
          setApps(list);
          return;
        }
        // The native default is resolved at open time. Pin an id only for
        // explicit selections or when the desktop provided no default.
        if (list.some(app => app.default)) action = ['open'];
        else if (list.length) action = ['open',list[0].id];
      }
      setApps(null);
      failure = action[0] === 'open' ? 'openError' : 'revealError';
      const outcome = await onAction(...action);
      if (signal.aborted || outcome.kind === 'skipped') return;
      if (outcome.kind === 'opened' || outcome.kind === 'revealed') notify(outcome.kind,'ok');
      else notify(failure,'danger');
    } catch {
      if (!signal.aborted) notify(failure,'danger');
    } finally {
      current.current = null;
      if (!signal.aborted) setBusy(null);
    }
  }

  const openLabel = t(busy === 'open' ? 'looking' : 'openFile');
  const menuLabel = t(busy === 'menu' ? 'looking' : 'menu');
  return <>
    <ActionGroup className="omni-ui-tokens">
      <IconButton data-omni-file-open="" aria-label={openLabel} title={openLabel}
        disabled={disabled} aria-busy={busy === 'open'} onClick={()=>void run('open')}>
        {busy === 'open' ? '…' : <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M7 3H3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V9M9 2h5v5M14 2 7 9"/>
        </svg>}
      </IconButton>
      <IconButton data-omni-file-menu="" aria-label={menuLabel} title={menuLabel} aria-haspopup="dialog"
        disabled={disabled} aria-busy={busy === 'menu'} onClick={()=>void run('menu')}>
        {busy === 'menu' ? '…' : <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m4 6 4 4 4-4"/>
        </svg>}
      </IconButton>
    </ActionGroup>
    {apps && <Dialog open title={t('menu')} closeLabel={t('close')} onClose={()=>setApps(null)}
      footer={<ActionGroup><Button disabled={disabled} onClick={()=>void run('reveal')}>{t('reveal')}</Button></ActionGroup>}>
      {apps.length === 0 ? t('empty') : <ul className="omni-ui-list omni-ui-list--flush">
        {apps.map(app=><ListRow key={app.id} title={app.name}
          badge={app.default ? <Badge>{t('defaultApp')}</Badge> : undefined}
          actions={<Button size="sm" disabled={disabled} aria-label={t('open')+' · '+app.name}
            onClick={()=>void run('open',app)}>{t('open')}</Button>}/>)}
      </ul>}
    </Dialog>}
  </>;
}
