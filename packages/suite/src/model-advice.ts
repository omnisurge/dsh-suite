/** Read-only selection evidence. Only compare fully qualified routes of one confirmed gateway. */
import type {ModelQuotaSnapshot} from './model-quota.js';
type Evidence=Pick<ModelQuotaSnapshot,'cards'> & {state:string};
export interface AdviceRequest {task:string;minContext:number;allowPaid:boolean;preferredPool:string;preferredUntil?:number;provider?:string;model?:string;requireTools?:boolean;}
export interface AdviceCandidate {provider:string;id:string;context:number|null;tasks:string[];inputs:string[];chat:string;tools:boolean|null;}
export interface AdviceWindow {name:string;remaining:number|null;resetsAt:number|null;unlimited:boolean;balance:number|null;unit:string|null;}
export interface AdviceRow {provider:string;id:string;context:number|null;quota:string;reason:string;paid:boolean;remaining:number|null;resetsAt:number|null;readAt:number|null;pool:string|null;windows:AdviceWindow[];}
export interface AdviceReport {rows:AdviceRow[];code:string|null;}
export interface AllowedRoute {provider:string;model:string;}
export interface Selection {allowedRoutes():readonly AllowedRoute[]|undefined;}
interface Parent {session?:{requestHeader?:()=>{config?:Partial<AllowedRoute>}|undefined};options?:Partial<AllowedRoute>;}
export function allowedModels(policy:Selection|undefined,agent:Parent):AllowedRoute[]{
 try{
  const routes=policy?.allowedRoutes();
  if(routes!==undefined){
   if(!Array.isArray(routes)||routes.some(r=>typeof r?.provider!=='string'||!r.provider||typeof r.model!=='string'||!r.model))throw Error();
   return routes.map(({provider,model})=>({provider,model}));
  }
  const {provider,model}=agent.session?.requestHeader?.()?.config??agent.options??{};
  return provider&&model?[{provider,model}]:[];
 }catch{throw Error('INVALID_POLICY');}
}

export function validAdvice(r:AdviceRequest):boolean{
 return !!r&&['chat','vision','code','reasoning'].includes(r.task)&&Number.isSafeInteger(r.minContext)&&r.minContext>=0&&
  typeof r.allowPaid==='boolean'&&typeof r.preferredPool==='string'&&(!r.model||!!r.provider);
}
const maxAge=15*60_000;
function describe(m:AdviceCandidate,snapshot:Evidence|undefined,now:number):AdviceRow{
 const {provider,id,context}=m;
 const row:AdviceRow={provider,id,context,quota:'unknown',reason:'unknown',paid:false,remaining:null,resetsAt:null,readAt:null,pool:null,windows:[]};
 if(!snapshot)return row;
 const prefix=id.slice(0,id.indexOf('/'));
 if(!id.includes('/')||!prefix||prefix==='group'||prefix==='auto')return row;
 const matches=snapshot.cards.filter(c=>c.provider===prefix);
 if(!matches.length)return row;
 row.pool=provider+'/'+prefix;
 row.paid=matches.some(c=>c.kind==='balance'||c.windows.some(w=>w.credits||w.balance!=null));
 if(matches.length>1){row.quota='ambiguous';return row;}
 const card=matches[0]!;row.readAt=card.asOf??card.readAt??null;
 const windows=card.windows.filter(w=>w.filterable||w.balance!=null&&!w.displayOnly&&!w.aside);
 if(snapshot.state!=='ready'||card.readError||card.fromCache||card.asOf!=null||card.hasError||row.readAt===null||row.readAt>now+60000||now-row.readAt>maxAge||windows.some(w=>w.notReadSince!=null||w.resetsAt!=null&&w.resetsAt<=now)){
  row.quota='stale';return row;
 }
 row.windows=windows.slice(0,8).map(w=>({name:typeof w.name==='string'&&/^(?:[0-9]+\s*(?:hours?|days?|weeks?|h|d)|weekly|daily|monthly|session|[0-9]+小时|每周|每日|每月)$/iu.test(w.name)?w.name:'window',remaining:w.balance!=null||w.unlimited?null:w.remaining??null,resetsAt:w.resetsAt??null,unlimited:w.unlimited===true,balance:w.balance??null,unit:typeof w.unit==='string'&&/^[a-zA-Z$€¥%]{1,12}$/.test(w.unit)?w.unit:null}));
 const finite=windows.filter(w=>!w.unlimited);
 const limiting=finite.filter(w=>w.balance==null&&w.remaining!=null).sort((a,b)=>a.remaining!-b.remaining!)[0];
 if(finite.some(w=>w.status==='exhausted'||w.balance==null&&w.remaining===0||w.balance===0))row.quota='exhausted';
 else if(windows.length&&!finite.length)row.quota='unlimited';
 else if(finite.length&&finite.every(w=>w.remaining!=null||w.balance!=null))row.quota='available';
 if(limiting){row.remaining=limiting.remaining;row.resetsAt=limiting.resetsAt??null;}
 return row;
}

export function rankModels(models:AdviceCandidate[],snapshots:ReadonlyMap<string,Evidence>,r:AdviceRequest,now=Date.now()):AdviceRow[]{
 if(!validAdvice(r))return [];
 const rows:AdviceRow[]=[];
 for(const m of models){
  if((r.provider&&m.provider!==r.provider)||(r.model&&m.id!==r.model)||m.chat==='no')continue;
  if(r.minContext>0&&(m.context===null||m.context<r.minContext))continue;
  if(r.requireTools&&m.tools!==true)continue;
  if(r.task!=='chat'&&!m.tasks.includes(r.task)&&!(r.task==='vision'&&m.inputs.includes('image')))continue;
  const row=describe(m,snapshots.get(m.provider),now);
  if(row.paid&&!r.allowPaid)continue;
  const preferred=row.pool===r.preferredPool&&(r.preferredUntil===undefined||r.preferredUntil>now);
  if(row.quota!=='exhausted'&&preferred)row.reason='preferred';
  else if(row.quota==='available'||row.quota==='unlimited')row.reason=row.resetsAt!==null&&row.resetsAt-now<3600000?'reset':'remaining';
  else if(row.quota==='unknown'&&m.tasks.includes(r.task))row.reason='matched';
  rows.push(row);
 }
 const weight=(x:AdviceRow)=>x.quota==='exhausted'?-1:x.reason==='preferred'?4:x.quota==='unlimited'?3:x.quota==='available'?2:1;
 return rows.sort((a,b)=>weight(b)-weight(a)||(b.remaining??-1)-(a.remaining??-1)||(a.resetsAt??Infinity)-(b.resetsAt??Infinity));
}
