import type {Context} from '@deepseek-ai/cordis';
import {Remote,TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import {notesPathOf,parseEnvironmentNotes,readNotes} from './environment-notes.js';
import {SSH_PROMPT_ORDER,SSH_PROMPT_SECTION,sshSectionTextSync} from './ssh-prompt.js';
import {createSshService,type SshService} from './ssh-service.js';
import type {CredentialProviderLike} from './ssh-store.js';
import {registerSshTools} from './ssh-tool.js';
import type {SshConnectionDraft,SshConnectionsCatalog,SshDeleteResult,SshNoteReference,SshSaveMode,SshSaveResult,SshTestInput,SshTestResult,SshTrustHostKeyInput} from './ssh-types.js';
import type {HostLivenessFrame} from './types.js';

export const name='omnisurge-ssh';
export const inject=['tools'];
declare module '@deepseek-ai/cordis' {interface Context {omnisurgeSsh:SshHost;}}
export function apply(ctx:Context){new SshHost(ctx);}

export class SshHost extends TypertRemoteService {
 readonly version:string='__OMNISURGE_PACKAGE_VERSION__';
 private readonly lifetimeAbort=new AbortController();
 readonly sshService:SshService;

 constructor(ctx:Context){
  super(ctx,'omnisurgeSsh');
  ctx.effect(()=>()=>{
   this.lifetimeAbort.abort();
  },'omnisurge ssh: close state streams on dispose');
  this.sshService=createSshService({
   profileDir:()=>this.profileDir(),
   credentials:()=>ctx.get('credentials') as CredentialProviderLike|undefined,
  });
  ctx.effect(()=>registerSshTools(ctx,this.sshService),'omnisurge: ssh agent tools');
  this.registerSshPromptSection(ctx);
 }

 @Remote({mode:'stream'})
 async *followSshState(signal?:AbortSignal):AsyncIterable<HostLivenessFrame>{
  if(this.lifetimeAbort.signal.aborted||signal?.aborted)return;
  const combinedSignal=signal?AbortSignal.any([signal,this.lifetimeAbort.signal]):this.lifetimeAbort.signal;
  yield {active:true};
  if(combinedSignal.aborted)return;
  await new Promise<void>(resolve=>{
   combinedSignal.addEventListener('abort',()=>resolve(),{once:true});
  });
 }

 private profileDir():string|null{
  const profile=(this.ctx as unknown as {get(name:string):unknown}).get('profileContext') as {dir?:unknown}|undefined;
  return typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
 }

 private registerSshPromptSection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:()=>string;interpolate:boolean}):()=>void;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     return promptCtx.systemPrompt.section({
      name:SSH_PROMPT_SECTION,
      order:SSH_PROMPT_ORDER,
      interpolate:false,
      text:()=>sshSectionTextSync(this.profileDir()),
     });
    }catch(error){
     ctx.logger?.warn?.('SUITE_SSH_PROMPT_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:ssh');
  });
 }

 @Remote
 async listSshConnections():Promise<SshConnectionsCatalog>{
  const catalog=await this.sshService.listConnections();
  if(!catalog.available||catalog.connections.length===0)return catalog;
  try{
   const notes=await readNotes(notesPathOf(this.profileDir()));
   if(!notes.available||!notes.text)return catalog;
   const doc=parseEnvironmentNotes(notes.text);
   const refsByConn=new Map<string,SshNoteReference[]>();
   for(const entry of doc.entries){
    if(entry.status==='historical')continue;
    const connId=entry.fields?.connectionId;
    if(typeof connId!=='string'||connId.length===0)continue;
    const list=refsByConn.get(connId)??[];
    list.push({id:entry.id,name:entry.name,kind:entry.kind,scope:entry.scope,summary:entry.summary});
    refsByConn.set(connId,list);
   }
   if(refsByConn.size===0)return catalog;
   return {
    ...catalog,
    connections:catalog.connections.map(conn=>{
     const refs=refsByConn.get(conn.id);
     return refs&&refs.length>0?{...conn,referencedByNotes:refs}:conn;
    }),
   };
  }catch{
   return catalog;
  }
 }

 @Remote
 async saveSshConnection(draft:SshConnectionDraft,mode?:SshSaveMode):Promise<SshSaveResult>{
  return this.sshService.saveConnection(draft,mode);
 }

 @Remote
 async testSshConnection(input:SshTestInput,signal?:AbortSignal):Promise<SshTestResult>{
  return this.sshService.testConnection(input,signal);
 }

 @Remote
 async trustSshHostKey(input:SshTrustHostKeyInput):Promise<SshSaveResult>{
  return this.sshService.trustHostKey(input);
 }

 @Remote
 async setSshAgentAccess(connectionId:string,enabled:boolean):Promise<SshSaveResult>{
  return this.sshService.setAgentAccess(connectionId,enabled);
 }

 @Remote
 async deleteSshConnection(connectionId:string):Promise<SshDeleteResult>{
  return this.sshService.deleteConnection(connectionId);
 }
}
