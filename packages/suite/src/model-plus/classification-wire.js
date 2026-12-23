import {createRemoteCaller} from '../shared/client-remote.js';
import {CLIENT_ACTION_TIMEOUT_MS} from '../remote-timeout.js';

const EMPTY = {available:false, busy:false, error:null, enabled:false, revision:0, updatedAt:0, rows:[]};
const key = (provider, id) => JSON.stringify([provider,id]);

// One binding per Client. Only route identifiers and public labels cross the local Remote.
export function createClassificationWire(onSettingsChange) {
  const listeners = new Set();
  let state = EMPTY;
  let hidden = new Set();
  let predicate = () => false;
  let observed = [];
  let connection = null;
  let dirty = false;
  function publish(next) {
    if (state.rows !== next.rows || state.enabled !== next.enabled) {
      const ids = new Set(next.enabled ? next.rows.filter(r=>r.hidden).map(r=>key(r.provider,r.id)) : []);
      if (ids.size !== hidden.size || [...ids].some(id=>!hidden.has(id))) {
        hidden = ids;
        predicate = (provider,id) => ids.has(key(provider,id));
      }
    }
    state = next;
    for (const notify of listeners) notify();
  }
  const subscribe = fn => {listeners.add(fn);return () => listeners.delete(fn);};
  async function run(method,...args) {
    const active = connection;
    if (!active) return false;
    if (state.busy) {if (!method) dirty=true;return false;}
    dirty=false;
    publish({...state,busy:true,error:null});
    try {
      const call = createRemoteCaller(active,{timeoutMs:CLIENT_ACTION_TIMEOUT_MS});
      const result = method ? await call(method,...args) : {code:null};
      if (connection!==active) return false;
      if (result.code && result.code!=='CONFLICT') {
        publish({...state,busy:false,error:result.code});return false;
      }
      dirty=false;
      const response = await call('modelClasses',observed);
      if (connection!==active) return false;
      if (response.code!==null || !Array.isArray(response.rows) || !Number.isSafeInteger(response.revision)) throw Error('UNAVAILABLE');
      publish({...response,available:true,busy:false,error:result.code});
      return result.code===null;
    } catch {
      if (connection===active) publish({...EMPTY,error:'UNAVAILABLE'});
      return false;
    } finally {
      if (connection===active && dirty) void run();
    }
  }
  function attach(namespace) {
    if (typeof namespace?.followModelClasses!=='function') return;
    let stream, timer, attempt=0;
    const abort = new AbortController();
    async function watch() {
      if (abort.signal.aborted) return;
      const active={namespace};
      connection=active;
      try {
        stream=namespace.followModelClasses(abort.signal);
        for await (const frame of stream) {
          if (connection!==active) return;
          if (!Number.isSafeInteger(frame?.generation)) break;
          if (frame.generation > 0) void onSettingsChange?.();
          attempt=0;void run();
        }
      } catch { /* A disabled component also ends the stream. Restore the unfiltered view below. */ }
      finally {
        stream?.dispose?.();
        if (connection===active) {
          connection=null;
          publish({...EMPTY,error:'UNAVAILABLE'});
          timer=setTimeout(watch,Math.min(30000,1000*2**Math.min(5,attempt++)));
          timer?.unref?.();
        }
      }
    }
    void watch();
    return () => {
      connection=null;clearTimeout(timer);abort.abort();stream?.dispose?.();publish(EMPTY);
    };
  }
  return {attach,
    store:{getSnapshot:()=>state,subscribe,reload:()=>run(),refresh:()=>run('refreshModelClasses'),
      toggle:(enabled,revision)=>run('toggleModelFilter',enabled,revision),
      save:({provider,id},tags,revision)=>run('saveModelClass',{provider,id,tags,revision})},
    filter:{getSnapshot:()=>predicate,subscribe,observe(groups){
      const next=groups.flatMap(group=>group.models.map(model=>({provider:group.id,providerName:group.name||group.id,id:model.id,name:model.name||model.id})));
      if (JSON.stringify(next)===JSON.stringify(observed)) return;
      observed=next;
      if (connection) void run();
    }},
  };
}
