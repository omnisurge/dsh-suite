import {boundedRemoteCall, CLIENT_READ_TIMEOUT_MS} from '../remote-timeout.js';
import {assertRemoteEnvelope} from '../shared/client-remote.js';
import {visibleCapabilityComponents} from './capability-overview.js';

const SUITE = '@omnisurge/dsh-suite';

async function request(manager, signal, method, ...args) {
  const result = await boundedRemoteCall(manager, method, args, {
    signal, ...(method === 'setPluginEnabled' ? {} : {timeoutMs: CLIENT_READ_TIMEOUT_MS}),
  });
  return assertRemoteEnvelope(result, method);
}

// componentsStatus already checks the bundle and row ownership. The official
// inventory supplies the live entry id; a module name alone is not a write key.
export function joinCenterRows(components, plugins) {
  if (!Array.isArray(components) || !components.length || !Array.isArray(plugins))
    throw Error('SUITE_RESULT_INVALID inventory');
  const visible = visibleCapabilityComponents(components);
  if (!visible.length || visible.some(({module,rowId,display}) =>
    !module?.startsWith(SUITE + '/') || !rowId || typeof display?.en !== 'string' || typeof display.zh !== 'string'))
    throw Error('SUITE_RESULT_INVALID components');
  return visible.map(component => {
    const owners = plugins.filter(p => p.moduleName === component.module);
    const owner = owners.length === 1 ? owners[0] : null;
    const matches = owner &&
      component.state !== 'owner-missing' && owner.patchId === component.rowId &&
      typeof owner.enabled === 'boolean' && owner.enabled === component.rowEnabled;
    const editable = matches && !owner.readOnlyReason && !component.legacyEnabled && owner.entryId;
    return {...component, enabled: matches ? owner.enabled : null, entry: editable || null};
  });
}

export async function switchCenterRow(manager, signal, row, enabled) {
  if (!row.entry || row.enabled !== !enabled) return 'stale';
  // Re-read both sides immediately before writing. A hot reload or a different
  // window may have replaced the entry while the user was confirming.
  const [bundles, plugins] = await Promise.all([
    request(manager, signal, 'listBundles', {}), request(manager, signal, 'listPlugins'),
  ]);
  const suites = bundles.filter(item => item.name === SUITE);
  const bundle = suites.length === 1 ? suites[0] : null;
  const matches = bundle?.rows.filter(item => item.rowId === row.rowId && item.moduleName === row.module);
  if (!bundle?.enabled || bundle.error || bundle.meta?.error ||
      matches?.length !== 1 || matches[0].entryId !== row.entry ||
      joinCenterRows([row],plugins)[0]?.entry !== row.entry || signal.aborted) return 'stale';
  const result = await request(manager, signal, 'setPluginEnabled', row.entry, enabled);
  return result?.application ?? 'unknown';
}

function issueKey(issue) {
  const message = String(issue?.message);
  if (message.startsWith('SUITE_NAMESPACE_MISSING')) return 'centerDisconnected';
  if (message.startsWith('SUITE_RESULT_INVALID')) return 'centerInvalid';
  if (message.startsWith('SUITE_HOST_REFUSED')) return 'centerRefused';
  return 'centerUnavailable';
}

// One store per Cordis owner. No reads while the panel is closed. Profile
// changes invalidate reads, never replay a write or overwrite its receipt.
export function createCenterInventory(ctx) {
  const listeners = new Set();
  let manager = null, suite = null, reading = null, writing = null;
  let confirmation = null;
  let snapshot = {rows: [], loading: true};
  function publish(patch) {
    snapshot = {...snapshot, ...patch};
    for (const notify of listeners) notify();
  }
  // A plugin-manager/changed notification can supersede our post-write read.
  // Only the read that actually publishes the new rows may settle the receipt.
  function finish(rows, issue = null) {
    const patch = {rows, issue, loading:false};
    const result = confirmation ?? snapshot.result;
    if (result?.code === 'applied') {
      const {row} = result;
      const observed = rows.find(item=>item.id===row.id);
      // A different window can change the row again. Keep a successful
      // result only while the same entry still has the confirmed value.
      if (observed?.enabled !== !row.enabled || observed.entry !== row.entry)
        patch.result = confirmation ? {row,code:'unknown'} : null;
    }
    confirmation = null;
    publish({pending:null, result, ...patch});
  }
  async function refresh() {
    if (!listeners.size || writing) return;
    reading?.abort();
    if (!manager || !suite) {
      finish([], 'centerDisconnected');
      return;
    }
    const controller = reading = new AbortController();
    const {signal} = controller;
    publish({loading:true, issue:null});
    try {
      const [status, plugins] = await Promise.all([
        request(suite, signal, 'componentsStatus'), request(manager, signal, 'listPlugins'),
      ]);
      if (!signal.aborted) finish(joinCenterRows(status?.components, plugins));
    } catch (issue) {
      if (!signal.aborted) {
        controller.abort();
        finish([], issueKey(issue));
      }
    } finally {
      if (controller === reading) reading = null;
    }
  }
  function detach() {
    manager = suite = null;
    confirmation = null;
    reading?.abort();
    writing?.abort();
    writing = null;
    publish({rows:[], pending:null, result:null, loading:false, issue:'centerDisconnected'});
  }
  ctx.inject(['remote','remote.pluginManager','remote.omnisurgeSuiteDev'], inner => {
    manager = inner.remote.pluginManager;
    suite = inner.remote.omnisurgeSuiteDev;
    const off = inner.remote.$on('plugin-manager/changed', refresh);
    inner.on('connection/reset', refresh);
    void refresh();
    return () => { off(); detach(); };
  });
  return {
    refresh,
    getSnapshot: () => snapshot,
    subscribe(notify) {
      listeners.add(notify);
      if (listeners.size === 1) void refresh();
      return () => {
        listeners.delete(notify);
        if (!listeners.size) {
          confirmation = null;
          reading?.abort();
          writing?.abort();
          writing = null;
          snapshot = {rows:[], loading:true};
        }
      };
    },
    async toggle(row) {
      if (writing || snapshot.pending || !manager || !row.entry || snapshot.loading || !snapshot.rows.includes(row)) return;
      const {signal} = writing = new AbortController();
      publish({pending: row.id, result:null});
      let result;
      try {
        result = await switchCenterRow(manager, signal, row, !row.enabled);
      } catch (issue) {
        result = issueKey(issue) === 'centerRefused' ? 'failed' : 'unknown';
      }
      if (signal.aborted) return;
      writing = null;
      confirmation = {row,code:result};
      await refresh();
    },
  };
}
