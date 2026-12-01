import type {OcrImage,OcrMode,OcrProvider,OcrRefusalCode} from './ocr-types.js';
export type {OcrImage,OcrLine,OcrProvider,OcrChannelOutcome,OcrPolygonPoint} from './ocr-types.js';

/** One provider's refusal. The code is machine readable; the message is developer diagnosis only (AGENTS 5.10). */
export class OcrRefusal extends Error{
 constructor(readonly code:OcrRefusalCode,message:string){super(message);this.name='OcrRefusal';}
}

export const DEFAULT_OCR_REQUEST_TIMEOUT_MS=30_000;

export function ocrAbortRefusal():OcrRefusal{
 return new OcrRefusal('OCR_ABORTED','OCR request cancelled');
}

export function ocrTimeoutRefusal():OcrRefusal{
 return new OcrRefusal('OCR_TIMEOUT','OCR request timed out');
}

export function throwIfOcrAborted(signal?:AbortSignal):void{
 if(signal?.aborted)throw ocrAbortRefusal();
}

export function raceOcrTimeout<T>(task:Promise<T>,timeoutMs:number,signal?:AbortSignal):Promise<T>{
 task.catch(()=>{});
 if(signal?.aborted)return Promise.reject(ocrAbortRefusal());
 let timer:ReturnType<typeof setTimeout>|undefined;
 let onAbort:(()=>void)|undefined;
 const guard=new Promise<T>((_resolve,reject)=>{
  timer=setTimeout(()=>reject(ocrTimeoutRefusal()),Math.max(1,timeoutMs));
  if(signal!==undefined){
   onAbort=()=>reject(ocrAbortRefusal());
   signal.addEventListener('abort',onAbort,{once:true});
  }
 });
 return Promise.race([task,guard]).finally(()=>{
  if(timer!==undefined)clearTimeout(timer);
  if(signal!==undefined&&onAbort!==undefined)signal.removeEventListener('abort',onAbort);
 });
}

export function sleepOcrWithSignal(ms:number,sleepFn:(ms:number)=>Promise<void>,signal?:AbortSignal):Promise<void>{
 if(signal?.aborted)return Promise.reject(ocrAbortRefusal());
 if(signal===undefined)return sleepFn(ms);
 let onAbort:(()=>void)|undefined;
 return Promise.race([
  sleepFn(ms),
  new Promise<never>((_resolve,reject)=>{
   onAbort=()=>reject(ocrAbortRefusal());
   signal.addEventListener('abort',onAbort,{once:true});
  }),
 ]).finally(()=>{
  if(onAbort!==undefined)signal.removeEventListener('abort',onAbort);
 });
}

export async function fetchOcrJson<T>(
 transport:(url:string,init:RequestInit)=>Promise<Response>,
 url:string,
 init:RequestInit,
 timeoutMs:number,
 signal?:AbortSignal,
):Promise<T>{
 throwIfOcrAborted(signal);
 const controller=new AbortController();
 let timedOut=false;
 let timer:ReturnType<typeof setTimeout>|undefined;
 let onAbort:(()=>void)|undefined;
 const guard=new Promise<never>((_resolve,reject)=>{
  timer=setTimeout(()=>{
   timedOut=true;
   controller.abort();
   reject(ocrTimeoutRefusal());
  },Math.max(1,timeoutMs));
  if(signal!==undefined){
   onAbort=()=>{
    controller.abort();
    reject(ocrAbortRefusal());
   };
   signal.addEventListener('abort',onAbort,{once:true});
  }
 });
 try{
  const fetchTask=transport(url,{...init,signal:controller.signal});
  fetchTask.catch(()=>{});
  const response=await Promise.race([fetchTask,guard]);
  throwIfOcrAborted(signal);
  const jsonTask=response.json() as Promise<T>;
  jsonTask.catch(()=>{});
  const envelope=await Promise.race([jsonTask,guard]);
  if(envelope===null||typeof envelope!=='object'||Array.isArray(envelope)){
   throw new OcrRefusal('OCR_UPSTREAM_ERROR','the provider answered with an unexpected JSON envelope');
  }
  return envelope;
 }catch(error){
  if(signal?.aborted)throw ocrAbortRefusal();
  if(timedOut)throw ocrTimeoutRefusal();
  throw error;
 }finally{
  if(timer!==undefined)clearTimeout(timer);
  if(signal!==undefined&&onAbort!==undefined)signal.removeEventListener('abort',onAbort);
 }
}

/** The public mode vocabulary (ADR-036 D2). Provider private switches never appear here. */
export const OCR_MODES:readonly OcrMode[]=['accurate','handwriting','both'];

export function channelsFor(mode:OcrMode):('accurate'|'handwriting')[]{
 if(mode==='both')return ['accurate','handwriting'];
 return [mode];
}

/** Fail closed before spending bytes: unknown provider, unsupported mode, oversized image. */
export function validateRequest(provider:OcrProvider|null,request:{mode:OcrMode;image:OcrImage}):void{
 if(provider===null)throw new OcrRefusal('OCR_PROVIDER_UNKNOWN','no provider with that id is registered');
 if(!OCR_MODES.includes(request.mode))throw new OcrRefusal('OCR_MODE_UNKNOWN','mode "'+String(request.mode)+'" is not in the vocabulary');
 const wanted=channelsFor(request.mode);
 const missing=wanted.filter(channel=>!provider.descriptor.channels.includes(channel));
 if(missing.length>0)throw new OcrRefusal('OCR_CAPABILITY_UNSUPPORTED',provider.descriptor.id+' does not offer '+missing.join('/'));
 if(request.image.bytes.byteLength===0)throw new OcrRefusal('OCR_IMAGE_EMPTY','the image has no bytes');
 if(request.image.bytes.byteLength>provider.descriptor.maxBytes)throw new OcrRefusal('OCR_IMAGE_TOO_LARGE','the image exceeds '+provider.descriptor.maxBytes+' bytes');
}