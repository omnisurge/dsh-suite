/** Exact saved-route metadata. Listing only, never a completion or a user-supplied URL. */
type RecordValue=Record<string,unknown>;
const record=(v:unknown):v is RecordValue=>!!v&&typeof v==='object'&&!Array.isArray(v);
const levels=new Set(['off','minimal','low','medium','high','xhigh','max']);
const positive=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0;
const maxBytes=4*1024*1024;
export interface DirectoryRoute {provider:string;declared?:boolean;settingsNs:string;settingsPath:string[];error?:unknown;defaultBaseURL?:string;baseURLEnv?:string[];}

async function readListing(response:Response):Promise<unknown>{
 if(!response.body||Number(response.headers.get('content-length'))>maxBytes){await response.body?.cancel();return null;}
 const reader=response.body.getReader();const decoder=new TextDecoder();let size=0,text='';
 try{for(;;){
  const {done,value}=await reader.read();if(done)break;
  size+=value.byteLength;if(size>maxBytes){await reader.cancel();return null;}
  text+=decoder.decode(value,{stream:true});
 }}finally{reader.releaseLock();}
 return JSON.parse(text+decoder.decode());
}

function declaredEfforts(row:RecordValue){
 if(row.reasoning===false||row.reasoningEfforts===false)return false;
 const structured=Array.isArray(row.supported_reasoning_levels)
  ?row.supported_reasoning_levels.map(item=>record(item)?item.effort:item):undefined;
 const raw=row.reasoning_levels??row.reasoningLevels??row.reasoning_efforts??row.reasoningEfforts
  ??structured??(record(row.reasoning)?row.reasoning.supported_efforts:undefined);
 if(Array.isArray(raw)&&raw.length){
  const entries: [string,string][]=[];
  for(const key of raw){
   if(typeof key!=='string')return undefined;
   const name=key==='none'?'off':key;
   if(!levels.has(name)||entries.some(([k])=>k===name))return undefined;
   entries.push([name,key]);
  }
  if(entries.some(([key])=>key!=='off'))return Object.fromEntries(entries);
 }
 if(record(raw)&&Object.keys(raw).some(key=>key!=='off')&&Object.entries(raw).every(([key,v])=>levels.has(key)&&(
  key==='off'&&v===null||typeof v==='string'&&/^[a-zA-Z0-9_-]{1,40}$/.test(v))))return raw;
 return undefined;
}

export function upstreamFields(item:RecordValue,anthropic:boolean):RecordValue{
 const fields:RecordValue={};
 const limit=record(item.limit)?item.limit:{};
 const context=item.context_window??item.contextWindow??item.context_length??item.max_input_tokens??limit.context;
 const output=item.max_output_tokens??item.maxOutputTokens??item.max_tokens??item.maxTokens??limit.output??(record(item.top_provider)?item.top_provider.max_completion_tokens:undefined);
 if(positive(context))fields.contextWindow=context;
 if(positive(output))fields.maxTokens=output;
 const capabilities=record(item.capabilities)?item.capabilities:{};
 const input=item.input_modalities??item.inputModalities??item.input??(record(item.modalities)?item.modalities.input:undefined)??(record(item.architecture)?item.architecture.input_modalities:undefined);
 if(Array.isArray(input)&&input.includes('text'))fields.input=input.includes('image')?['text','image']:['text'];
 else if(record(capabilities.image_input)&&capabilities.image_input.supported===true)fields.input=['text','image'];
 const efforts=declaredEfforts(item);
 if(efforts!==undefined)fields.reasoningEfforts=efforts;
 else if(anthropic&&record(capabilities.effort)){
  const effort=capabilities.effort;const supported=[...levels].filter(k=>k!=='off'&&record(effort[k])&&effort[k].supported===true);
  if(effort.supported===true&&supported.length)fields.reasoningEfforts=Object.fromEntries(supported.map(k=>[k,k]));
 }
 return fields;
}

/** Explicit but unusable upstream values are not gaps a catalog may replace. */
export interface ListingResult {code:string|null;fields:RecordValue;blocked?:string[];owner?:string;}
function blockedFields(item:RecordValue,fields:RecordValue){
 const has=(obj:unknown,...keys:string[])=>record(obj)&&keys.some(k=>Object.hasOwn(obj,k));
 const listed:Record<string,boolean>={
  contextWindow:has(item,'context_window','contextWindow','context_length','max_input_tokens')||has(item.limit,'context'),
  maxTokens:has(item,'max_output_tokens','maxOutputTokens','max_tokens','maxTokens')||has(item.limit,'output')||has(item.top_provider,'max_completion_tokens'),
  input:has(item,'input','input_modalities','inputModalities')||has(item.modalities,'input')||has(item.architecture,'input_modalities')||has(item.capabilities,'image_input'),
  reasoningEfforts:has(item,'reasoningEfforts','reasoning_levels','reasoningLevels','reasoning_efforts','supported_reasoning_levels','reasoning_options')||has(item.reasoning,'supported_efforts')||has(item.capabilities,'effort'),
 };
 return Object.keys(listed).filter(key=>listed[key]&&fields[key]===undefined);
}

/** Credentials stay on the exact endpoint selected by the saved profile. */
export async function upstreamModel(route:DirectoryRoute,profile:RecordValue,id:string,resolve:(ref:string)=>Promise<string|undefined>,signal:AbortSignal):Promise<ListingResult>{
 const fail=(code:string)=>({code,fields:{}});
 const raw=profile.baseURL??(route.baseURLEnv?.length?undefined:route.defaultBaseURL);
 if(typeof raw!=='string'||!raw)return fail('NO_ENDPOINT');
 const api=profile.api??(route.provider==='anthropic'?'anthropic-messages':'openai-completions');
 if(!['openai-completions','openai-responses','anthropic-messages'].includes(String(api)))return fail('UNSUPPORTED');
 const anthropic=api==='anthropic-messages';
 let endpoint:URL;try{endpoint=new URL(raw);}catch{return fail('NO_ENDPOINT');}
 const loopback=['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname);
 if(endpoint.username||endpoint.password||endpoint.search||endpoint.hash||!(endpoint.protocol==='https:'||loopback&&endpoint.protocol==='http:'))return fail('NO_ENDPOINT');
 const base=endpoint.pathname.replace(/\/+$/u,'');
 endpoint.pathname=anthropic?base.replace(/\/v1$/u,'')+'/v1/models':base+'/models';
 if(anthropic)endpoint.searchParams.set('limit','1000');
 const headers:Record<string,string>={accept:'application/json'};
 if(anthropic)headers['anthropic-version']='2023-06-01';
 if(profile.apiKeyEnv!=null||!loopback){
  const ref=profile.apiKeyEnv;if(typeof ref!=='string'||!ref)return fail('NO_CREDENTIAL');
  let key:string|undefined;try{key=await resolve(ref);}catch{return fail('NO_CREDENTIAL');}
  if(!key?.trim()||/[\r\n]/u.test(key))return fail('NO_CREDENTIAL');
  if(anthropic)headers['x-api-key']=key;else headers.authorization='Bearer '+key;
 }
 try{
  signal.throwIfAborted();
  const response=await fetch(endpoint.href,{method:'GET',redirect:'error',credentials:'omit',headers,signal});
  if(!response.ok){await response.body?.cancel();return fail(response.status===403||response.status===401?'DENIED':'LIST_FAILED');}
  const body=await readListing(response);const rows=record(body)?body.data??body.models:body;
  if(!Array.isArray(rows))return fail('LIST_FAILED');
  const matches=rows.filter((row):row is RecordValue=>record(row)&&row.id===id);
  if(matches.length!==1)return fail('NO_EXACT_MODEL');
  const item=matches[0]!;const fields=upstreamFields(item,anthropic);
  const owner=typeof item.owned_by==='string'?item.owned_by:'';
  return {code:null,fields,owner,blocked:blockedFields(item,fields)};
 }catch{return fail(signal.aborted?'ABORTED':'LIST_FAILED');}
}
