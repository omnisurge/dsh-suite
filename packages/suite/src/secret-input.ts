import type {Context} from '@deepseek-ai/cordis';
import {Remote,TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import {resolveMultimodalConfig,normalizeUpdateSource} from './config.js';
import {createSecretInputService,type CredentialsServiceLike as SecretCredentialsServiceLike,type SecretInputService} from './secret-input-service.js';
import {isChildSessionScope,SECRET_INPUT_PROMPT} from './acp-lead-prompt.js';
import {registerSecretInputTools} from './secret-input-tool.js';
import {createToolCatalog} from './tool-catalog.js';
import {SECRET_POSIX_REF_RE} from './secret-input-types.js';
import type {SecretInspectRefResponse,SecretManagedPreset,SecretRejectRequest,SecretRejectResponse,SecretRequestsStreamFrame,SecretSubmitRequest,SecretSubmitResponse} from './types.js';

export const name='omnisurge-secret-input';
export const inject=['loader','tools'];
declare module '@deepseek-ai/cordis' {interface Context {omnisurgeSecretInput:SecretInputHost;}}
export function apply(ctx:Context){new SecretInputHost(ctx);}
export class SecretInputHost extends TypertRemoteService {
 readonly version:string='__OMNISURGE_PACKAGE_VERSION__';
 private readonly secretInputService:SecretInputService;
 constructor(ctx:Context){
  super(ctx,'omnisurgeSecretInput');
  this.secretInputService=createSecretInputService({credentials:()=>ctx.get('credentials') as SecretCredentialsServiceLike|undefined,managedPresets:()=>this.managedPresets()});
  ctx.effect(()=>()=>this.secretInputService.dispose());
  ctx.effect(()=>registerSecretInputTools(ctx,this.secretInputService));
  const catalog=createToolCatalog(ctx)??ctx.tools;
  ctx.inject(['systemPrompt'], promptCtx => {
   promptCtx.effect(() => promptCtx.systemPrompt.section({
    name: 'omnisurge:secret-input',
    order: 3050,
    interpolate: false,
    text: (assembleCtx) => {
     if (isChildSessionScope(assembleCtx?.agent) || isChildSessionScope(assembleCtx?.scope)) return '';
     if (typeof catalog?.get === 'function' && catalog.get('request_secret', assembleCtx?.scope) === undefined) return '';
     return SECRET_INPUT_PROMPT;
    },
   }));
  });
  ctx.on('session/disposed' as never,(session:unknown)=>{
   const rec=session as {id?:unknown;header?:{id?:unknown}}|undefined;
   const sessionId=typeof rec?.header?.id==='string'&&rec.header.id.trim().length>0?rec.header.id.trim():(typeof rec?.id==='string'?rec.id.trim():'');
   if(sessionId)this.secretInputService.clearSession(sessionId);
  },{global:true});
 }
 private managedPresets():SecretManagedPreset[]{
  const rows=[...this.ctx.loader.entries()].map(entry=>entry.options);
  const config=rows.find(row=>row.name==='@omnisurge/dsh-suite'||row.id==='omnisurge-suite-development')?.config;
  const ownMultimodal=rows.find(row=>row.name==='@omnisurge/dsh-suite/multimodal'||row.id==='omnisurge-multimodal')?.config;
  const presets:SecretManagedPreset[]=[];
  const ocr=resolveMultimodalConfig(ownMultimodal,config?.multimodal);
  if(SECRET_POSIX_REF_RE.test(ocr.secretIdRef)&&SECRET_POSIX_REF_RE.test(ocr.secretKeyRef)){
   presets.push({id:'tencent-ocr',label:'tencent-ocr',category:'ocr',refs:[ocr.secretIdRef,ocr.secretKeyRef]});
  }
  if(SECRET_POSIX_REF_RE.test(ocr.baiduApiKeyRef)&&SECRET_POSIX_REF_RE.test(ocr.baiduSecretKeyRef)){
   presets.push({id:'baidu-ocr',label:'baidu-ocr',category:'ocr',refs:[ocr.baiduApiKeyRef,ocr.baiduSecretKeyRef]});
  }
  if(SECRET_POSIX_REF_RE.test(ocr.mineruApiKeyRef)){
   presets.push({id:'mineru-doc',label:'mineru-doc',category:'document',refs:[ocr.mineruApiKeyRef]});
  }
  if(SECRET_POSIX_REF_RE.test(ocr.paddleOcrTokenRef)){
   presets.push({id:'paddle-doc',label:'paddle-doc',category:'document',refs:[ocr.paddleOcrTokenRef]});
  }
  const update=normalizeUpdateSource(config?.updateSource);
  if(SECRET_POSIX_REF_RE.test(update.credentialRef)){
   presets.push({id:'suite-update',label:'suite-update',category:'suite',refs:[update.credentialRef]});
  }
  const raw=rows.find(row=>row.name==='@omnisurge/dsh-suite/searxng'||row.id==='omnisurge-web-search-searxng')?.config?.basicAuthEnv;
  const candidate=typeof raw==='string'?raw:raw?.get?.();
  const searxngRef=typeof candidate==='string'?candidate.trim():'';
  if(SECRET_POSIX_REF_RE.test(searxngRef)){
   presets.push({id:'searxng-basic-auth',label:'searxng-basic-auth',category:'search',refs:[searxngRef]});
  }
  return presets;
 }
 @Remote({mode:'stream'})
 followSecretRequests(signal?:AbortSignal):AsyncIterable<SecretRequestsStreamFrame>{
  return this.secretInputService.followRequests(signal);
 }
 @Remote
 async submitSecretRequest(request:SecretSubmitRequest):Promise<SecretSubmitResponse>{
  return this.secretInputService.submitRequest(request);
 }
 @Remote
 async rejectSecretRequest(request:SecretRejectRequest):Promise<SecretRejectResponse>{
  return this.secretInputService.rejectRequest(request);
 }
 @Remote
 async inspectSecretCredentialRef(ref:string):Promise<SecretInspectRefResponse>{
  return this.secretInputService.inspectCredentialRef(ref);
 }
}
