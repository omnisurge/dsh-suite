import {DEFAULT_OCR_REQUEST_TIMEOUT_MS,OcrRefusal,fetchOcrJson,sleepOcrWithSignal,throwIfOcrAborted} from './ocr-contract.js';
import type {OcrChannel,OcrImage,OcrLine,OcrProvider,OcrProviderDescriptor,OcrRefusalCode} from './ocr-types.js';

/** Baidu OCR supports application OAuth and the original IAM bearer pair. Never expose request URLs or upstream error text. */
export const BAIDU_HOST='aip.baidubce.com';
const ENDPOINTS:Record<OcrChannel,string>={accurate:'accurate',handwriting:'handwriting'};
const RETRYABLE=new Set([4,18]);
const AUTH_CODES=new Set([6,14,23,110,111]);
const RATE_CODES=new Set([4,17,18,19]);

export const BAIDU_DESCRIPTOR:OcrProviderDescriptor={
 id:'baidu',displayKey:'providerBaidu',channels:['accurate','handwriting'],inputs:['image','pdf'],
 returnsConfidence:true,returnsPolygon:true,maxBytes:4*1024*1024,
};

export function refusalForBaidu(code:number):OcrRefusalCode{
 if(AUTH_CODES.has(code))return 'OCR_CREDENTIAL_INVALID';
 if(RATE_CODES.has(code))return 'OCR_RATE_LIMITED';
 return 'OCR_UPSTREAM_ERROR';
}

interface BaiduWord{words?:unknown;probability?:{average?:unknown};location?:{left?:unknown;top?:unknown;width?:unknown;height?:unknown};}
interface BaiduEnvelope{words_result?:unknown;error_code?:unknown;error_msg?:unknown;log_id?:unknown;}

export function normalizeBaiduWords(raw:unknown):OcrLine[]{
 if(!Array.isArray(raw))return [];
 const lines:OcrLine[]=[];
 for(const entry of raw as BaiduWord[]){
  if(entry===null||typeof entry!=='object')continue;
  const text=entry.words;
  if(typeof text!=='string'||text.length===0)continue;
  const average=entry.probability?.average;
  const confidence=typeof average==='number'&&Number.isFinite(average)?Math.round(average*1000)/10:0;
  const location=entry.location;
  const polygon=location!==undefined
   &&typeof location.left==='number'&&typeof location.top==='number'&&typeof location.width==='number'&&typeof location.height==='number'
   ?[{x:location.left,y:location.top},{x:location.left+location.width,y:location.top},{x:location.left+location.width,y:location.top+location.height},{x:location.left,y:location.top+location.height}]
   :[];
  lines.push({text,confidence,polygon});
 }
 return lines;
}

export interface BaiduDeps{
 fetch?:(url:string,init:RequestInit)=>Promise<Response>;
 now?:()=>number;
 sleep?:(ms:number)=>Promise<void>;
 maxAttempts?:number;
 timeoutMs?:number;
 host?:string;
}

export class BaiduOcr implements OcrProvider{
 readonly descriptor=BAIDU_DESCRIPTOR;
 constructor(private readonly deps:BaiduDeps={}){}
 // recognizeOnce resolves a fresh object per page. Share only between its sequential channels.
 private readonly tokens=new WeakMap<Record<string,string>,{token:string;until:number}>();
 private async accessToken(credentials:Record<string,string>,transport:NonNullable<BaiduDeps['fetch']>,origin:string,timeout:number,signal?:AbortSignal){
  const now=this.deps.now??Date.now;
  const cached=this.tokens.get(credentials);
  if(cached&&cached.until>now())return cached.token;
  const body=new URLSearchParams({grant_type:'client_credentials',client_id:credentials.apiKey,client_secret:credentials.secretKey});
  let answer:{access_token?:unknown;error?:unknown;expires_in?:unknown};
  try{
   answer=await fetchOcrJson(transport,origin+'/oauth/2.0/token',{method:'POST',redirect:'error',headers:{'content-type':'application/x-www-form-urlencoded'},body:body.toString()},timeout,signal);
  }catch(error){
   if(error instanceof OcrRefusal)throw error;
   throw new OcrRefusal('OCR_UPSTREAM_ERROR','baidu token exchange failed');
  }
  if(answer.error==='invalid_client'||answer.error==='invalid_grant')throw new OcrRefusal('OCR_CREDENTIAL_INVALID','baidu rejected the application credentials');
  if(typeof answer.access_token!=='string'||!answer.access_token.trim())throw new OcrRefusal('OCR_UPSTREAM_ERROR','baidu token response missing access token');
  const token=answer.access_token;
  if(typeof answer.expires_in==='number'&&answer.expires_in>60)this.tokens.set(credentials,{token,until:now()+Math.min(60000,(answer.expires_in-60)*1000)});
  return token;
 }

 async recognize(request:{channel:OcrChannel;image:OcrImage;credentials:Record<string,string>;signal?:AbortSignal}):Promise<{channel:OcrChannel;lines:OcrLine[];requestId:string|null;ms:number}>{
  throwIfOcrAborted(request.signal);
  const apiKey=request.credentials['apiKey'];
  const secretKey=request.credentials['secretKey'];
  if(typeof apiKey!=='string'||apiKey.length===0||typeof secretKey!=='string'||secretKey.length===0){
   throw new OcrRefusal('OCR_CREDENTIAL_MISSING','the baidu provider needs both credential references resolved');
  }
  const transport=this.deps.fetch??((url:string,init:RequestInit)=>fetch(url,init));
  const now=this.deps.now??(()=>Date.now());
  const sleep=this.deps.sleep??((ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms)));
  const attempts=Math.max(1,this.deps.maxAttempts??4);
  const timeoutMs=typeof this.deps.timeoutMs==='number'&&Number.isFinite(this.deps.timeoutMs)&&this.deps.timeoutMs>0?Math.max(1,Math.floor(this.deps.timeoutMs)):DEFAULT_OCR_REQUEST_TIMEOUT_MS;
  const body=new URLSearchParams({
   image:Buffer.from(request.image.bytes).toString('base64'),
   language_type:'CHN_ENG',
   detect_direction:'true',
   probability:'true',
  }).toString();
  const origin='https://'+(this.deps.host??BAIDU_HOST);
  const endpoint=new URL(origin+'/rest/2.0/ocr/v1/'+ENDPOINTS[request.channel]);
  const headers:Record<string,string>={'content-type':'application/x-www-form-urlencoded'};
  // Classic OCR application keys and the split IAM bearer pair are different credential families.
  if(/^[A-Za-z0-9]{24}$/u.test(apiKey)&&/^[A-Za-z0-9]{32}$/u.test(secretKey)){
   endpoint.searchParams.set('access_token',await this.accessToken(request.credentials,transport,origin,timeoutMs,request.signal));
  }else{
   const id=apiKey.startsWith('ALTAK-')?apiKey:'ALTAK-'+apiKey;
   headers.authorization='Bearer bce-v3/'+id+'/'+secretKey;
  }
  let lastCode=0;
  for(let attempt=0;attempt<attempts;attempt+=1){
   throwIfOcrAborted(request.signal);
   const started=now();
   let envelope:BaiduEnvelope;
   try{
    envelope=await fetchOcrJson<BaiduEnvelope>(transport,endpoint.href,{method:'POST',redirect:'error',headers,body},timeoutMs,request.signal);
   }catch(error){
    if(error instanceof OcrRefusal)throw error;
    if(attempt+1<attempts){await sleepOcrWithSignal(250*2**attempt,sleep,request.signal);continue;}
    throw new OcrRefusal('OCR_UPSTREAM_ERROR','the baidu endpoint could not be reached');
   }
   const code=typeof envelope.error_code==='number'?envelope.error_code:Number(envelope.error_code??0);
   if(Number.isFinite(code)&&code!==0){
    lastCode=code;
    if(RETRYABLE.has(code)&&attempt+1<attempts){await sleepOcrWithSignal(250*2**attempt,sleep,request.signal);continue;}
    if(code===110||code===111)this.tokens.delete(request.credentials);
    throw new OcrRefusal(refusalForBaidu(code),'baidu refused '+request.channel+' with '+code);
   }
   if(!Array.isArray(envelope.words_result))throw new OcrRefusal('OCR_UPSTREAM_ERROR','the provider answered without words_result (a shape we do not recognise)');
   const lines=normalizeBaiduWords(envelope.words_result);
   if(lines.length===0)throw new OcrRefusal('OCR_NO_TEXT','the provider returned no text lines');
   const requestId=typeof envelope.log_id==='string'?envelope.log_id:null;
   return {channel:request.channel,lines,requestId,ms:now()-started};
  }
  throw new OcrRefusal(refusalForBaidu(lastCode),'baidu failed after '+attempts+' attempts with '+lastCode);
 }
}
