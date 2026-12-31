import * as React from 'react';
import {boundedRemoteCall, CLIENT_READ_TIMEOUT_MS} from '../remote-timeout.js';
import {assertRemoteEnvelope} from '../shared/client-remote.js';
import {DELIVERY_CAPABILITY, registerCapabilityOnContext} from '../suite/capability-overview.js';
import {DeliveryActions, en, zh} from './actions.tsx';

const slot = 'deliverables.file.actions';
const locale = 'omnisurge.deliverableActions';

// A mounted Suite client can outlive individual rows. The official inventory
// is the switch, including when a change is still waiting for a restart.
function enabled(rows) {
  const owners = rows.filter(row => row.moduleName === '@omnisurge/dsh-suite/deliverable-actions');
  return owners.length === 1 && owners[0].patchId === 'omnisurge-deliverable-actions'
    && owners[0].enabled === true && owners[0].fiberPhase === 'active'
    && rows.some(row => row.moduleName === '@deepseek-ai/dsh-client-ui-open-in-app'
      && row.enabled === true && row.fiberPhase === 'active');
}

function attach(ctx) {
  const owner = new AbortController();
  const unregister = ctx.slots.register({
    name:slot, id:'open-in-app', priority:-1, locale,
  }, props => React.createElement(DeliveryActions, {...props, lifetime:owner.signal}));
  return () => {
    owner.abort();
    unregister();
  };
}

export function applyDeliveryActions(root) {
  root.effect(() => registerCapabilityOnContext(root,DELIVERY_CAPABILITY), 'delivery actions: capability');
  root.inject(['slots','locale','remote','remote.pluginManager'], ctx => {
    ctx.effect(() => ctx.locale.register(locale,{en,zh}), 'delivery actions: locale');
    ctx.slots.inject(slot, () => {
      let reading, detach;
      const withdraw = () => {
        detach?.();
        detach = undefined;
      };
      async function refresh() {
        reading?.abort();
        reading = new AbortController();
        const {signal} = reading;
        let issue = 'INVENTORY_UNAVAILABLE';
        try {
          const response = await boundedRemoteCall(ctx.remote.pluginManager,'listPlugins',[],{
            signal, timeoutMs:CLIENT_READ_TIMEOUT_MS,
          });
          if (signal.aborted) return;
          issue = response?.ok === false ? 'INVENTORY_REFUSED' : 'INVENTORY_INVALID';
          const active = enabled(assertRemoteEnvelope(response,'listPlugins'));
          issue = 'SLOT_REGISTRATION';
          if (active) detach ??= attach(ctx);
          else withdraw();
        } catch {
          if (signal.aborted) return;
          withdraw();
          // The management center owns user-facing switch receipts. Background
          // checks restore the official control without showing unsolicited toasts.
          console.warn('[suite] DELIVERY_ACTIONS_UNAVAILABLE',issue);
        }
      }
      const off = ctx.remote.$on('plugin-manager/changed',refresh);
      const reset = ctx.on('connection/reset',() => { withdraw(); void refresh(); });
      void refresh();
      return () => {
        reading.abort();
        off();
        reset();
        withdraw();
      };
    });
  });
}
