import {createHash} from 'node:crypto';
import {quotaGrant} from './model-classification-store.js';
import {ModelQuotaService,parseMagpieTarget,type ModelQuotaSnapshot,type ModelQuotaCard,type ModelQuotaShareGroup} from './model-quota.js';

export interface QuotaView {connected:boolean;state:string;error:string|null;checkedAt:number|null;fetchedAt:number|null;cards:ModelQuotaCard[];shareGroups:ModelQuotaShareGroup[];}
export interface GatewayConfig {baseURL?:unknown;apiKeyEnv?:unknown;}
export function unavailableQuota(state='unconfigured'):QuotaView{return {connected:false,state,error:null,checkedAt:null,fetchedAt:null,cards:[],shareGroups:[]};}
function view(snapshot:ModelQuotaSnapshot,connected:boolean):QuotaView{
 const {state,error,checkedAt,fetchedAt,cards,shareGroups}=snapshot;
 return {connected,state,error,checkedAt,fetchedAt,cards,shareGroups};
}
interface Binding {key:string;service:ModelQuotaService;}
interface Bindings {dir:()=>string|null;config:(provider:string)=>GatewayConfig|null;credential:(ref:string)=>Promise<string|undefined>;}
export class GatewayQuotas {
 private readonly active=new Map<string,Binding>();
 private readonly grants=new Map<string,Promise<void>>();
 private closed=false;
 private options:Bindings;
 constructor(options:Bindings){this.options=options;}
 clear(){for(const {service} of this.active.values())service.close();this.active.clear();}
 close(){this.closed=true;this.clear();}
 private resolve(provider:string){
  const cfg=this.options.config(provider);const dir=this.options.dir();
  if(!dir||!cfg||typeof cfg.baseURL!=='string')return null;
  const target=parseMagpieTarget(cfg.baseURL.replace(/\/v1\/?$/u,''));
  if(!target)return null;
  const ref=cfg.apiKeyEnv;
  if(ref!=null&&(typeof ref!=='string'||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)))return null;
  const key=createHash('sha256').update(JSON.stringify([provider,target.origin,ref??null])).digest('hex');
  return {key,dir,target,ref:typeof ref==='string'?ref:null};
 }
 async access(provider:string,action:string):Promise<QuotaView>{
  if(this.closed||!['snapshot','read','refresh','connect','disconnect'].includes(action))return unavailableQuota('unavailable');
  // Serialize changes of consent. Incoming reads cannot see a half-written grant.
  if(action==='connect'||action==='disconnect'){
   const pending=(this.grants.get(provider)??Promise.resolve()).then(()=>this.request(provider,action));
   const done=pending.then(()=>{},()=>{});this.grants.set(provider,done);
   try{return await pending;}finally{if(this.grants.get(provider)===done)this.grants.delete(provider);}
  }
  await this.grants.get(provider);return this.request(provider,action);
 }
 private async request(provider:string,action:string):Promise<QuotaView>{
  try{
   const current=this.resolve(provider);
   if(!current||this.closed)return unavailableQuota(action==='snapshot'?'unconfigured':'invalid_target');
   const {key,dir,target,ref}=current;
   let binding=this.active.get(provider);
   if(binding?.key!==key||action==='disconnect'){binding?.service.close();this.active.delete(provider);binding=undefined;}
   if(action==='disconnect'){await quotaGrant(dir,key,false);return unavailableQuota();}
   const connected=await quotaGrant(dir,key);
   if(!connected&&action!=='connect')return unavailableQuota();
   if(this.closed||this.resolve(provider)?.key!==key)return unavailableQuota();
   binding=this.active.get(provider);
   if(!binding){
    binding={key,service:new ModelQuotaService({
     target:target.origin,credentialRef:ref,allowRemote:true,resolveCredential:this.options.credential,
     savedHttpsOrigin:target.origin,
    })};
    this.active.set(provider,binding);
   }
   const svc=binding.service;
   const data=action==='snapshot'?svc.snapshot():action==='refresh'?await svc.refresh():await svc.read();
   if(this.closed||this.active.get(provider)!==binding||this.resolve(provider)?.key!==key)return unavailableQuota();
   if(!connected){
    if(data.state!=='ready'&&data.state!=='no_reading')return view(data,false);
    await quotaGrant(dir,key,true);
   }
   return view(data,true);
  }catch{return unavailableQuota('unavailable');}
 }
}
