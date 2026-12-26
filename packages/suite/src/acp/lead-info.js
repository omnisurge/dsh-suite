import * as React from 'react';
import { Badge, Drawer, Progress, QuotaDisplay } from '@omnisurge/dsh-ui';
import { SLOT_NAMES } from './lead-account.js';

const h = React.createElement;
const count = n => Number.isSafeInteger(n) && n >= 0;

export function formatCompactTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '0';
  const scaled = (candidate) => String(Math.round(candidate * 10) / 10);
  if (value < 1e3) return String(Math.round(value));
  if (value < 1e6) return `${scaled(value / 1e3)}K`;
  return `${scaled(value / 1e6)}M`;
}

// Whole-session projections are independent of the loaded chat window and of
// the active ACP account. Never infer cumulative tokens from the current context.
export function sessionReadings(stats, usage, tr) {
  const missing = '—';
  const buckets = [usage?.uncachedInputTokens, usage?.cacheReadTokens, usage?.cacheWriteTokens];
  const input = buckets.every(count) ? buckets.reduce((a, b) => a + b, 0) : null;
  const total = input !== null && count(usage?.outputTokens) ? input + usage.outputTokens : null;
  const hit = !input ? missing : usage.cacheReadTokens === input ? '100%'
    : Math.min(99, Math.round(100 * usage.cacheReadTokens / input)) + '%';
  const speed = count(stats?.decodeTokens) && Number.isFinite(stats?.decodeMs) && stats.decodeMs > 0
    ? Math.round(stats.decodeTokens * 1000 / stats.decodeMs * 10) / 10 : null;
  return [
    [tr('leadInfoActivity'), count(stats?.turns) && count(stats?.steps)
      ? tr('leadInfoCounts', {turns:stats.turns, steps:stats.steps}) : missing],
    [tr('leadInfoTotal'), total > 0 ? tr('leadInfoTokens', {tokens:formatCompactTokens(total)}) : missing],
    [tr('leadInfoCache'), hit],
    [tr('leadInfoSpeed'), speed !== null ? tr('leadInfoRate', {speed}) : missing],
  ];
}

function Readings({values, quick = false}) {
  return h('div', {className:'omni-ui-acpInfoStats', 'data-quick':quick || undefined},
    values.map(([label, value]) => h('div', {key:label}, h('span', null, label), h('strong', null, value))));
}

function ProjectedReadings({useProjection, tr}) {
  const stats = useProjection('sessionStats');
  const usage = useProjection('tokenUsage');
  return h(Readings, {values:sessionReadings(stats, usage, tr)});
}

function useShortScreen() {
  const [short, setShort] = React.useState(false);
  React.useLayoutEffect(() => {
    const view = window.visualViewport ?? window;
    const resize = () => setShort((window.visualViewport?.height ?? window.innerHeight) <= 500);
    resize();
    view.addEventListener('resize', resize);
    return () => view.removeEventListener('resize', resize);
  }, []);
  return short;
}

export function LeadInfoSheet({open, onClose, lead, context, quota, slot, tr, useProjection}) {
  const short = useShortScreen();
  const missing = tr('leadQuotaNoReading');
  const name = [lead.agentName || lead.agentId, slot && tr(SLOT_NAMES[slot]),
    quota?.stale && [tr('leadQuotaStale'), quota.time].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  const windows = slot ? ['fiveHour','weekly'].map((key, i) => {
    const reading = quota?.[key];
    const remaining = reading?.remaining;
    return {key, label:tr(i ? 'leadInfoWeekly' : 'leadInfoFive'), remaining,
      value:Number.isFinite(remaining) ? reading.value : missing, muted:quota?.stale};
  }) : [];
  const values = windows.map(item => [item.label, item.value]);
  const contextValue = context ? context.percent + '%' : missing;
  values.push([tr('leadInfoContext'), contextValue]);
  return h(Drawer, {
    open, onClose, size:'sm', className:'omni-ui-acpInfoSheet',
    title:tr('leadInfoTitle'), closeLabel:tr('drawerClose'),
    badge:h(Badge, {tone:quota?.stale?'warn':'muted'}, name),
  }, h('div', {className:'omni-ui-acpInfoBody', 'data-short':short || undefined, 'data-testid':'acp-lead-info-body'},
    short ? h(Readings, {values, quick:true}) : h(React.Fragment, null,
      windows.length > 0 && h(QuotaDisplay, {items:windows}),
      context ? h(Progress, {label:tr('leadInfoContext') + ' ' + contextValue, value:context.percent})
        : h('span', {className:'omni-ui-label'}, tr('leadInfoContext') + ' ' + missing)),
    typeof useProjection === 'function' ? h(ProjectedReadings, {useProjection, tr})
      : h(Readings, {values:sessionReadings(null, null, tr)})));
}
