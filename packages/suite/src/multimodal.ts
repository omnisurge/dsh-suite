import type {Context} from '@deepseek-ai/cordis';
import {Remote,RemoteError,TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {resolveMultimodalConfig,type OcrConfig} from './config.js';
import {DOCUMENT_PARSE_PRESENCE_TEXT,DOCUMENT_PARSE_SECTION,DOCUMENT_PARSE_SECTION_ORDER} from './document-parse-presence.js';
import {createDocumentParseService,documentParseRemoteError,sanitizeDiagnostic} from './document-parse-service.js';
import {registerDocumentParseTool} from './document-parse-tool.js';
import type {DocumentParseCapabilities,DocumentParseRequest,DocumentParseResult,DocumentParseService,DocumentParseState} from './document-parse-types.js';
import {normalizeDeclaredMediaType,sniffImageMediaType} from './mime-sniff.js';
import {OcrRefusal} from './ocr-contract.js';
import {createOcrService,type OcrService} from './ocr-service.js';
import type {OcrCapabilities,OcrImageAttachment,OcrRecognizeResult,OcrRenderResult} from './ocr-types.js';
import {profileStateDirectory,writeProfileState} from './recovery.js';
import {registerOcrTool} from './tool.js';

export const name='omnisurge-multimodal';
export const inject=['loader','tools'];
declare module '@deepseek-ai/cordis' {interface Context {omnisurgeMultimodal:MultimodalHost;}}
export function apply(ctx:Context,config?:unknown){new MultimodalHost(ctx,config);}

function combined(signal:AbortSignal|undefined,lifetime:AbortSignal):AbortSignal{
 return signal?AbortSignal.any([signal,lifetime]):lifetime;
}

function ocrRemoteError(error:unknown):unknown{
 if(error instanceof OcrRefusal){
  const detail=sanitizeDiagnostic(error.message);
  return new RemoteError('ocr/refused',detail||error.code,{code:error.code,detail});
 }
 return error;
}

export class MultimodalHost extends TypertRemoteService {
 readonly version:string='__OMNISURGE_PACKAGE_VERSION__';
 private readonly lifetimeAbort=new AbortController();
 private readonly ocr:OcrService;
 private readonly documentParseService:DocumentParseService;

 constructor(ctx:Context,private readonly ownConfig?:unknown){
  super(ctx,'omnisurgeMultimodal');
  this.ocr=createOcrService({
   config:()=>{
    const current=this.readConfig();
    return {
     provider:current.provider,
     secretIdRef:current.secretIdRef,
     secretKeyRef:current.secretKeyRef,
     baiduApiKeyRef:current.baiduApiKeyRef,
     baiduSecretKeyRef:current.baiduSecretKeyRef,
     maxPages:current.maxPages,
    };
   },
   profileDirectory:async()=>this.profileDir(),
   resolveCredential:ref=>this.resolveOcrCredential(ref),
   describeCredential:ref=>this.describeOcrCredential(ref),
   readState:()=>this.readOcrState(),
   writeState:next=>this.writeOcrState(next),
   readAttachment:async(attachment,signal)=>{
    const attachments=this.lookup('attachments') as {readImage?:(ref:OcrImageAttachment,signal?:AbortSignal)=>Promise<{data:Uint8Array;ref:{mediaType:string;width:number;height:number}}>}|undefined;
    if(typeof attachments?.readImage!=='function')throw new OcrRefusal('OCR_IMAGE_UNSUPPORTED','this Host has no durable attachment service');
    const stored=await attachments.readImage(attachment,signal);
    const sniffed=sniffImageMediaType(stored.data);
    const declared=normalizeDeclaredMediaType(stored.ref?.mediaType);
    const mediaType=sniffed==='image/png'||sniffed==='image/jpeg'
     ?sniffed
     :(declared==='image/png'||declared==='image/jpeg'?declared:null);
    if(mediaType===null)throw new OcrRefusal('OCR_IMAGE_UNSUPPORTED','conversation attachment media type '+String(stored.ref?.mediaType)+' is not PNG/JPEG');
    return {bytes:stored.data,mediaType,page:1,width:stored.ref.width,height:stored.ref.height};
   },
  });
  this.documentParseService=createDocumentParseService({
   config:()=>{
    const current=this.readConfig();
    return {mineruApiKeyRef:current.mineruApiKeyRef,paddleOcrTokenRef:current.paddleOcrTokenRef};
   },
   profileDirectory:async()=>this.profileDir(),
   resolveCredential:ref=>this.resolveOcrCredential(ref),
   describeCredential:ref=>this.describeOcrCredential(ref),
   readState:()=>this.readDocumentParseState(),
   writeState:next=>this.writeDocumentParseState(next),
  });
  ctx.effect(()=>()=>{
   this.lifetimeAbort.abort();
  },'omnisurge multimodal: abort in-flight requests on dispose');
  this.registerDocumentParseSection(ctx);
  registerOcrTool(ctx,{
   capabilities:()=>this.ocr.capabilities(),
   recognize:(input,signal)=>this.ocr.recognize(input,combined(signal,this.lifetimeAbort.signal)),
   render:(input,signal)=>this.ocr.render(input,combined(signal,this.lifetimeAbort.signal)),
  });
  registerDocumentParseTool(ctx,{
   capabilities:()=>this.documentParseService.capabilities(),
   parse:(input,signal)=>this.documentParseService.parse(input,combined(signal,this.lifetimeAbort.signal)),
  });
 }

 private lookup(serviceName:string):unknown{
  return (this.ctx as unknown as {get(name:string):unknown}).get(serviceName);
 }

 private profileDir():string|null{
  const profile=this.lookup('profileContext') as {dir?:unknown}|undefined;
  return typeof profile?.dir==='string'&&profile.dir.length>0?profile.dir:null;
 }

 private readConfig():OcrConfig{
  const loader=this.lookup('loader') as {entries?:()=>Iterable<{options?:{id?:unknown;name?:unknown;config?:unknown}}>}|undefined;
  const rows=typeof loader?.entries==='function'?[...loader.entries()].map(entry=>entry?.options??{}):[];
  const ownRow=rows.find(row=>row.name==='@omnisurge/dsh-suite/multimodal'||row.id==='omnisurge-multimodal');
  const legacyRow=rows.find(row=>row.name==='@omnisurge/dsh-suite'||row.id==='omnisurge-suite-development');
  return resolveMultimodalConfig(ownRow?.config??this.ownConfig,(legacyRow?.config as {multimodal?:unknown}|undefined)?.multimodal);
 }

 /** ADR-091: the document-parsing presence line. A section that cannot register degrades to
  * "no section" and the session still starts. */
 private registerDocumentParseSection(ctx:Context):void{
  type PromptSectionHost={section(input:{name:string;order:number;text:()=>string;interpolate:boolean}):()=>void;};
  const injectable=ctx as unknown as {inject(keys:string[],callback:(promptCtx:{effect:(fn:()=>unknown,name?:string)=>unknown;systemPrompt:PromptSectionHost})=>void):void;};
  injectable.inject(['systemPrompt'],promptCtx=>{
   promptCtx.effect(()=>{
    try{
     return promptCtx.systemPrompt.section({
      name:DOCUMENT_PARSE_SECTION,
      order:DOCUMENT_PARSE_SECTION_ORDER,
      interpolate:false,
      text:()=>DOCUMENT_PARSE_PRESENCE_TEXT,
     });
    }catch(error){
     ctx.logger?.warn?.('SUITE_DOCUMENT_PARSE_SECTION_UNAVAILABLE',{message:String((error as Error)?.message??error)});
     return ()=>{};
    }
   },'omnisurge:document-parse');
  });
 }

 private async describeOcrCredential(ref:string):Promise<{configured:boolean;writable:boolean}|undefined>{
  const credentials=this.lookup('credentials') as {describe?:(reference:string)=>Promise<{configured?:boolean;writable?:boolean}>}|undefined;
  if(typeof credentials?.describe!=='function')return undefined;
  const info=await credentials.describe(ref);
  return {configured:info?.configured===true,writable:info?.writable===true};
 }

 private async resolveOcrCredential(ref:string):Promise<string|undefined>{
  const credentials=this.lookup('credentials') as {resolve?:(reference:string)=>Promise<{value?:string}|undefined>|{value?:string}|undefined}|undefined;
  if(typeof credentials?.resolve!=='function')return undefined;
  const resolved=await credentials.resolve(ref);
  return typeof resolved?.value==='string'?resolved.value:undefined;
 }

 private async readOcrState():Promise<{enabled:boolean;provider?:string}>{
  const directory=this.profileDir();
  if(directory===null)return {enabled:false};
  try{
   const parsed=JSON.parse(await readFile(join(await profileStateDirectory(directory),'ocr.json'),'utf8')) as {enabled?:unknown;provider?:unknown};
   const provider=typeof parsed?.provider==='string'&&(parsed.provider==='tencent'||parsed.provider==='baidu')?parsed.provider:undefined;
   return {enabled:parsed!==null&&typeof parsed==='object'&&parsed.enabled===true,...(provider===undefined?{}:{provider})};
  }catch{return {enabled:false};}
 }

 private async writeOcrState(next:{enabled?:boolean;provider?:string}):Promise<void>{
  const directory=this.profileDir();
  if(directory===null)throw new Error('OCR_STATE_UNWRITABLE: this Host has no profile directory to store the switch in');
  const current=await this.readOcrState();
  const provider=next.provider==='tencent'||next.provider==='baidu'?next.provider:current.provider;
  await writeProfileState(await profileStateDirectory(directory),'ocr.json',{enabled:next.enabled??current.enabled,...(provider===undefined?{}:{provider})});
 }

 private async readDocumentParseState():Promise<DocumentParseState>{
  const directory=this.profileDir();
  if(directory===null)return {enabled:false};
  try{
   const parsed=JSON.parse(await readFile(join(await profileStateDirectory(directory),'document-parse.json'),'utf8')) as {enabled?:unknown;lastErrors?:unknown};
   const lastErrors=parsed!==null&&typeof parsed==='object'&&parsed.lastErrors!==null&&typeof parsed.lastErrors==='object'?parsed.lastErrors as DocumentParseState['lastErrors']:undefined;
   return {enabled:parsed!==null&&typeof parsed==='object'&&parsed.enabled===true,...(lastErrors===undefined?{}:{lastErrors})};
  }catch{return {enabled:false};}
 }

 private async writeDocumentParseState(next:DocumentParseState):Promise<void>{
  const directory=this.profileDir();
  if(directory===null)throw new Error('DOCUMENT_PARSE_STATE_UNWRITABLE: this Host has no profile directory to store the switch in');
  const payload:DocumentParseState={
   enabled:next.enabled===true,
   ...(next.lastErrors!==undefined&&Object.keys(next.lastErrors).length>0?{lastErrors:next.lastErrors}:{}),
  };
  await writeProfileState(await profileStateDirectory(directory),'document-parse.json',payload);
 }

 private async recentOcrImages():Promise<{attachment:OcrImageAttachment;label:string}[]>{
  const sessions=this.lookup('sessions') as {list?:()=>Array<{id:string;readEvents?:()=>Promise<readonly {type?:string;data?:unknown}[]>}>}|undefined;
  if(typeof sessions?.list!=='function')return [];
  const found:{attachment:OcrImageAttachment;label:string}[]=[];
  const seen=new Set<string>();
  for(const session of [...sessions.list()].reverse()){
   // The official Session exposes the asynchronous read; the synchronous one is deprecated.
   const events=typeof session.readEvents==='function'?await session.readEvents():[];
   for(const event of [...events].reverse()){
    const payload=event.type==='user/message'?event.data:(event.data as {message?:unknown}|undefined)?.message;
    const content=(payload as {content?:unknown}|undefined)?.content;
    if(!Array.isArray(content))continue;
    for(const block of content as {type?:unknown;attachment?:OcrImageAttachment}[]){
     if(block?.type!=='image'||block.attachment===undefined)continue;
     const attachment=block.attachment;
     if(typeof attachment.attachmentId!=='string'||seen.has(attachment.attachmentId))continue;
     const normalizedType=normalizeDeclaredMediaType(attachment.mediaType);
     if(normalizedType!=='image/png'&&normalizedType!=='image/jpeg')continue;
     seen.add(attachment.attachmentId);
     found.push({attachment,label:attachment.name??attachment.attachmentId.slice(0,24)});
     if(found.length>=5)return found;
    }
   }
  }
  return found;
 }

 @Remote({mode:'stream'})
 async *followMultimodalState(signal?:AbortSignal):AsyncIterable<{readonly active:boolean}>{
  if(this.lifetimeAbort.signal.aborted||signal?.aborted)return;
  const combinedSignal=signal?AbortSignal.any([signal,this.lifetimeAbort.signal]):this.lifetimeAbort.signal;
  yield {active:true};
  if(combinedSignal.aborted)return;
  await new Promise<void>(resolve=>{
   combinedSignal.addEventListener('abort',()=>resolve(),{once:true});
  });
 }

 @Remote
 async ocrCapabilities():Promise<OcrCapabilities>{return this.ocr.capabilities();}

 @Remote
 async ocrSetEnabled(enabled:boolean):Promise<OcrCapabilities>{
  await this.writeOcrState({enabled:enabled===true});
  return this.ocr.capabilities();
 }

 @Remote
 async ocrSetProvider(provider:string):Promise<OcrCapabilities>{
  if(provider!=='tencent'&&provider!=='baidu')throw new Error('OCR_PROVIDER_UNKNOWN: '+provider);
  await this.writeOcrState({provider});
  return this.ocr.capabilities();
 }

 @Remote
 async ocrRecentImages():Promise<{attachment:OcrImageAttachment;label:string}[]>{return this.recentOcrImages();}

 @Remote
 async ocrRecognize(input:{path?:string;attachment?:OcrImageAttachment;mode:'accurate'|'handwriting'|'both';provider?:string;page?:number;pages?:string;reconcile?:boolean},signal?:AbortSignal):Promise<OcrRecognizeResult>{
  try{return await this.ocr.recognize(input,combined(signal,this.lifetimeAbort.signal));}
  catch(error){throw ocrRemoteError(error);}
 }

 @Remote
 async ocrRender(input:{path:string;page:number;box?:{x0:number;y0:number;x1:number;y1:number};dpi?:number;polygon?:{x:number;y:number}[];sourceDpi?:number;outputDirectory?:string},signal?:AbortSignal):Promise<OcrRenderResult>{
  try{return await this.ocr.render(input,combined(signal,this.lifetimeAbort.signal));}
  catch(error){throw ocrRemoteError(error);}
 }

 @Remote
 async documentParseCapabilities():Promise<DocumentParseCapabilities>{return this.documentParseService.capabilities();}

 @Remote
 async documentParse(input:DocumentParseRequest,signal?:AbortSignal):Promise<DocumentParseResult>{
  try{return await this.documentParseService.parse(input,combined(signal,this.lifetimeAbort.signal));}
  catch(error){throw documentParseRemoteError(error);}
 }

 @Remote
 async documentParseSetEnabled(enabled:boolean):Promise<DocumentParseCapabilities>{
  const current=await this.readDocumentParseState();
  await this.writeDocumentParseState({...current,enabled:enabled===true});
  return this.documentParseService.capabilities();
 }
}
