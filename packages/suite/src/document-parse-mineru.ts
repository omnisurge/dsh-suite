import {readFile,stat} from 'node:fs/promises';
import {basename} from 'node:path';
import {inflateRawSync} from 'node:zlib';
import {DocumentParseRefusal, type DocumentParseModeDescriptor, type DocumentParseProvider, type DocumentParseProviderDescriptor, type DocumentParseProviderResult, type DocumentParseRequest} from './document-parse-types.js';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
const AGENT_BASE = 'https://mineru.net/api/v1/agent';
const API_BASE = 'https://mineru.net/api/v4';
/** The public flash API uses the same source header as the official mineru-open-sdk. */
const FLASH_SOURCE = 'open-api-sdk-js';
const timeoutRefusal = (message = 'MinerU request timed out') => new DocumentParseRefusal('DOCUMENT_PARSE_TIMEOUT', message);
const abortRefusal = () => new DocumentParseRefusal('DOCUMENT_PARSE_ABORTED', 'MinerU request was cancelled');

function sanitizeMessage(text: string, secrets: readonly string[] = []): string {
 let out = String(text ?? '');
 const sorted = secrets.filter(s => s.length > 0).sort((a, b) => b.length - a.length);
 for (const secret of sorted) out = out.split(secret).join('[REDACTED]');
 out = out.replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[REDACTED]').replace(/\s+/g, ' ').trim();
 return out.length > 300 ? out.slice(0, 297) + '...' : out;
}

const MAX_PROVIDER_TIMEOUT_MS = 600_000;
function clampProviderTimeoutMs(raw: unknown): number | undefined {
 if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
 return Math.max(1, Math.min(MAX_PROVIDER_TIMEOUT_MS, Math.floor(raw)));
}

function withTimeout<T>(task: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
 task.catch(() => {});
 if (signal?.aborted) return Promise.reject(abortRefusal());
 let timer: ReturnType<typeof setTimeout> | undefined;
 let onAbort: (() => void) | undefined;
 const guard = new Promise<T>((_resolve, reject) => {
  timer = setTimeout(() => reject(timeoutRefusal()), timeoutMs);
  if (signal !== undefined) {
   onAbort = () => reject(abortRefusal());
   signal.addEventListener('abort', onAbort, {once: true});
  }
 });
 return Promise.race([task, guard]).finally(() => {
  if (timer !== undefined) clearTimeout(timer);
  if (onAbort !== undefined && signal !== undefined) signal.removeEventListener('abort', onAbort);
 });
}

async function httpRequest(fetcher: FetchLike, url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
 if (signal?.aborted) throw abortRefusal();
 const controller = new AbortController();
 const onAbort = () => controller.abort();
 if (signal !== undefined) {
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', onAbort, {once: true});
 }
 const timer = setTimeout(() => controller.abort(), timeoutMs);
 try {
  return await withTimeout(fetcher(url, {...init, signal: controller.signal}), timeoutMs, signal);
 } catch (error) {
  if (error instanceof DocumentParseRefusal) throw error;
  if (signal?.aborted) throw abortRefusal();
  if (controller.signal.aborted) throw timeoutRefusal();
  throw error;
 } finally {
  clearTimeout(timer);
  if (signal !== undefined) signal.removeEventListener('abort', onAbort);
 }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
 if (signal?.aborted) throw abortRefusal();
 await new Promise<void>((resolve, reject) => {
  const onAbort = () => {clearTimeout(timer); reject(abortRefusal());};
  const timer = setTimeout(() => {signal?.removeEventListener('abort', onAbort); resolve();}, ms);
  signal?.addEventListener('abort', onAbort, {once: true});
 });
}

const MODE_AGENT: DocumentParseModeDescriptor = {
 id: 'mineru-agent', provider: 'mineru', displayKey: 'modeMineruAgent', auth: 'none', credentialRoles: [],
 transport: 'async', inputs: ['pdf', 'image', 'office', 'url'], outputs: ['markdown'], maxBytes: 10 * 1024 * 1024, maxPages: 20,
};
const MODE_API: DocumentParseModeDescriptor = {
 id: 'mineru-api', provider: 'mineru', displayKey: 'modeMineruApi', auth: 'credential', credentialRoles: ['apiKey'],
 transport: 'async', inputs: ['pdf', 'image', 'office', 'url'], outputs: ['markdown', 'json', 'zip'], maxBytes: 200 * 1024 * 1024, maxPages: 200,
};
export const MINERU_DESCRIPTOR: DocumentParseProviderDescriptor = {id: 'mineru', displayKey: 'providerMineru', modes: [MODE_AGENT, MODE_API]};

interface MineruOptions { modelVersion?: 'pipeline' | 'vlm' | 'MinerU-HTML'; language?: string; pageRange?: string; isOcr?: boolean; enableTable?: boolean; enableFormula?: boolean; timeoutMs?: number; }

const BUSINESS_ERRORS: Record<string, {code: string; retryAfter?: number}> = {
 'A0202': {code: 'DOCUMENT_PARSE_AUTH_FAILED'},
 'A0211': {code: 'DOCUMENT_PARSE_AUTH_FAILED'},
 '-30001': {code: 'DOCUMENT_PARSE_TOO_LARGE'},
 '-30002': {code: 'DOCUMENT_PARSE_UNSUPPORTED'},
 '-30003': {code: 'DOCUMENT_PARSE_TOO_MANY_PAGES'},
 '-30004': {code: 'DOCUMENT_PARSE_PROVIDER_ERROR'},
 '-60005': {code: 'DOCUMENT_PARSE_TOO_LARGE'},
 '-60006': {code: 'DOCUMENT_PARSE_TOO_MANY_PAGES'},
 '-60007': {code: 'DOCUMENT_PARSE_PROVIDER_ERROR', retryAfter: 300},
 '-60009': {code: 'DOCUMENT_PARSE_PROVIDER_QUEUE_UNAVAILABLE', retryAfter: 300},
 '-60010': {code: 'DOCUMENT_PARSE_TASK_FAILED'},
 '-60011': {code: 'DOCUMENT_PARSE_UPLOAD_FAILED'},
 '-60018': {code: 'DOCUMENT_PARSE_QUOTA_EXHAUSTED', retryAfter: 86400},
 '-60019': {code: 'DOCUMENT_PARSE_QUOTA_EXHAUSTED', retryAfter: 86400},
};
const option = (request: DocumentParseRequest): MineruOptions => {
 const raw = request.options ?? {};
 const modelVersion = raw.modelVersion === 'vlm' || raw.modelVersion === 'MinerU-HTML' ? raw.modelVersion : 'pipeline';
 return {
  modelVersion,
  ...(typeof raw.language === 'string' ? {language: raw.language} : {}),
  ...(typeof raw.pageRange === 'string' ? {pageRange: raw.pageRange} : {}),
  ...(typeof raw.isOcr === 'boolean' ? {isOcr: raw.isOcr} : {}),
  ...(typeof raw.enableTable === 'boolean' ? {enableTable: raw.enableTable} : {}),
  ...(typeof raw.enableFormula === 'boolean' ? {enableFormula: raw.enableFormula} : {}),
  ...(typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0 ? {timeoutMs: clampProviderTimeoutMs(raw.timeoutMs)} : {}),
 };
};

function throwFor(response: Response, payload: any, secrets: readonly string[] = []): void {
 const rawCode = (payload?.code !== undefined && payload?.code !== null && payload?.code !== 0 && payload?.code !== '0')
  ? payload.code
  : (payload?.msgCode ?? payload?.code);
 const hasCode = rawCode !== undefined && rawCode !== null && String(rawCode).length > 0;
 const codeOk = !hasCode || rawCode === 0 || rawCode === '0';
 if (response.ok && payload?.success !== false && codeOk) return;
 const upstreamCode = hasCode ? String(rawCode) : null;
 const status = response.status;
 const business = upstreamCode === null ? undefined : BUSINESS_ERRORS[upstreamCode];
 const code = business?.code ?? (status === 401 || status === 403 ? 'DOCUMENT_PARSE_AUTH_FAILED' : status === 429 ? 'DOCUMENT_PARSE_RATE_LIMITED' : 'DOCUMENT_PARSE_PROVIDER_ERROR');
 const retryAfter = business?.retryAfter ?? (status === 429 ? 60 : null);
 const rawMsg = typeof payload?.msg === 'string' ? payload.msg : (typeof payload?.message === 'string' ? payload.message : '');
 const cleanMsg = rawMsg ? sanitizeMessage(rawMsg, secrets) : '';
 const summary = 'MinerU refused with HTTP ' + status + (upstreamCode !== null ? ' [' + upstreamCode + ']' : '') + (cleanMsg ? ': ' + cleanMsg : '');
 throw new DocumentParseRefusal(code, sanitizeMessage(summary, secrets), {
  ...(retryAfter === null ? {} : {retryAfter}),
  upstreamCode,
 });
}

async function json(fetcher: FetchLike, url: string, init: RequestInit, timeoutMs = 300000, signal?: AbortSignal, secrets: readonly string[] = []): Promise<any> {
 const response = await httpRequest(fetcher, url, init, timeoutMs, signal);
 if (signal?.aborted) throw abortRefusal();
 let payload: any = null;
 try { payload = await withTimeout(response.json(), timeoutMs, signal); } catch (error) { if (error instanceof DocumentParseRefusal) throw error; payload = null; }
 throwFor(response, payload, secrets);
 return payload;
}

async function submitJson(
 fetcher: FetchLike,
 url: string,
 init: RequestInit,
 deadline: number,
 queueRetryDelaysMs: readonly number[],
 signal?: AbortSignal,
 secrets: readonly string[] = [],
): Promise<any> {
 for (let attempt = 0; ; attempt += 1) {
  if (signal?.aborted) throw abortRefusal();
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw timeoutRefusal();
  try {
   return await json(fetcher, url, init, remaining, signal, secrets);
  } catch (error) {
   const retryable = error instanceof DocumentParseRefusal && error.code === 'DOCUMENT_PARSE_PROVIDER_QUEUE_UNAVAILABLE';
   const delay = queueRetryDelaysMs[attempt];
   if (!retryable || delay === undefined || !Number.isFinite(delay) || delay < 0 || signal?.aborted) throw error;
   const left = deadline - Date.now();
   if (left <= delay) throw error;
   await sleep(delay, signal);
  }
 }
}

async function putBytes(fetcher: FetchLike, url: string, bytes: Uint8Array, timeoutMs = 300000, signal?: AbortSignal): Promise<void> {
 const response = await httpRequest(fetcher, url, {method: 'PUT', body: bytes as unknown as BodyInit}, timeoutMs, signal);
 if (!response.ok) throw new DocumentParseRefusal('DOCUMENT_PARSE_UPLOAD_FAILED', 'MinerU file upload failed with HTTP ' + response.status);
}

async function downloadText(fetcher: FetchLike, url: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
 const response = await httpRequest(fetcher, url, {}, timeoutMs, signal);
 if (!response.ok) throw new DocumentParseRefusal('DOCUMENT_PARSE_RESULT_DOWNLOAD_FAILED', 'MinerU markdown download failed');
 if (signal?.aborted) throw abortRefusal();
 return withTimeout(response.text(), timeoutMs, signal);
}

/** A result ZIP can contain the source PDF; cap what we pull into memory. */
const MAX_RESULT_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_MARKDOWN_BYTES = 8 * 1024 * 1024;

interface ZipEntry {name:string;method:number;compressedSize:number;uncompressedSize:number;localOffset:number;}

function zipEntries(bytes:Uint8Array): ZipEntry[] {
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const len=bytes.byteLength;
 if(len<22)throw new Error('ZIP is too short');
 let eocd=-1;
 const lower=Math.max(0,len-22-0xffff);
 for(let at=len-22;at>=lower;at-=1){
  if(view.getUint32(at,true)===0x06054b50){eocd=at;break;}
 }
 if(eocd<0)throw new Error('ZIP end-of-central-directory not found');
 const count=view.getUint16(eocd+10,true);
 const cdSize=view.getUint32(eocd+12,true);
 const cdOffset=view.getUint32(eocd+16,true);
 if(count===0xffff||cdOffset===0xffffffff||cdSize===0xffffffff)throw new Error('ZIP64 is not supported');
 if(cdOffset+cdSize>len)throw new Error('ZIP central directory is out of bounds');
 const entries:ZipEntry[]=[];
 let offset=cdOffset;
 for(let index=0;index<count;index+=1){
  if(offset+46>len||view.getUint32(offset,true)!==0x02014b50)throw new Error('ZIP central directory entry is invalid');
  const method=view.getUint16(offset+10,true);
  const compressedSize=view.getUint32(offset+20,true);
  const uncompressedSize=view.getUint32(offset+24,true);
  const nameLength=view.getUint16(offset+28,true);
  const extraLength=view.getUint16(offset+30,true);
  const commentLength=view.getUint16(offset+32,true);
  const localOffset=view.getUint32(offset+42,true);
  if(offset+46+nameLength+extraLength+commentLength>len)throw new Error('ZIP entry name is out of bounds');
  const name=new TextDecoder().decode(bytes.subarray(offset+46,offset+46+nameLength));
  entries.push({name,method,compressedSize,uncompressedSize,localOffset});
  offset+=46+nameLength+extraLength+commentLength;
 }
 return entries;
}

function zipEntryBytes(bytes:Uint8Array,entry:ZipEntry): Uint8Array {
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 const local=entry.localOffset;
 if(local+30>bytes.byteLength||view.getUint32(local,true)!==0x04034b50)throw new Error('ZIP local entry is invalid');
 const nameLength=view.getUint16(local+26,true);
 const extraLength=view.getUint16(local+28,true);
 const start=local+30+nameLength+extraLength;
 const end=start+entry.compressedSize;
 if(start>bytes.byteLength||end>bytes.byteLength)throw new Error('ZIP entry data is out of bounds');
 const compressed=bytes.subarray(start,end);
 if(entry.method===0){
  if(compressed.byteLength>MAX_MARKDOWN_BYTES)throw new Error('ZIP entry exceeds the size limit');
  return compressed;
 }
 if(entry.method===8){
  const output=inflateRawSync(compressed,{maxOutputLength:MAX_MARKDOWN_BYTES});
  if(output.byteLength>MAX_MARKDOWN_BYTES)throw new Error('ZIP entry exceeds the size limit');
  return new Uint8Array(output);
 }
 throw new Error('ZIP compression method is not supported');
}

function zipText(bytes:Uint8Array,entries:ZipEntry[],matcher:(name:string)=>boolean): {name:string;text:string}|null {
 const entry=entries.find(candidate=>matcher(candidate.name));
 if(entry===undefined)return null;
 if(entry.uncompressedSize>MAX_MARKDOWN_BYTES)throw new Error('ZIP entry is too large');
 const text=new TextDecoder().decode(zipEntryBytes(bytes,entry));
 return {name:entry.name,text};
}

function zipPages(bytes:Uint8Array,entries:ZipEntry[]): {extracted:number;total:number}|null {
 const content=zipText(bytes,entries,name=>/(^|\/)content_list\.json$/i.test(name));
 if(content!==null){
  try{
   const parsed=JSON.parse(content.text);
   if(Array.isArray(parsed)){
    const indexes=[...new Set(parsed.map(item=>Number((item as Record<string,unknown>)?.page_idx)).filter(Number.isFinite))];
    if(indexes.length>0)return {extracted:indexes.length,total:Math.max(...indexes)+1};
   }
  }catch{}
 }
 const layout=zipText(bytes,entries,name=>/(^|\/)layout\.json$/i.test(name));
 if(layout!==null){
  try{
   const parsed=JSON.parse(layout.text);
   if(Array.isArray(parsed?.pdf_info))return {extracted:parsed.pdf_info.length,total:parsed.pdf_info.length};
  }catch{}
 }
 return null;
}

async function downloadBytes(fetcher:FetchLike,url:string,timeoutMs:number,signal?:AbortSignal):Promise<Uint8Array>{
 let response:Response;
 try{response=await httpRequest(fetcher,url,{},timeoutMs,signal);}
 catch(error){if(error instanceof DocumentParseRefusal)throw error;throw new DocumentParseRefusal('DOCUMENT_PARSE_RESULT_DOWNLOAD_FAILED','MinerU result ZIP download failed');}
 if(!response.ok)throw new DocumentParseRefusal('DOCUMENT_PARSE_RESULT_DOWNLOAD_FAILED','MinerU result ZIP download failed');
 const declared=Number(response.headers.get('content-length')??0);
 if(Number.isFinite(declared)&&declared>MAX_RESULT_ZIP_BYTES)throw new DocumentParseRefusal('DOCUMENT_PARSE_RESULT_DOWNLOAD_FAILED','MinerU result ZIP is too large');
 if(signal?.aborted)throw abortRefusal();
 let buffer:ArrayBuffer;
 try{buffer=await withTimeout(response.arrayBuffer(),timeoutMs,signal);}
 catch(error){if(error instanceof DocumentParseRefusal)throw error;throw new DocumentParseRefusal('DOCUMENT_PARSE_RESULT_DOWNLOAD_FAILED','MinerU result ZIP download failed');}
 if(buffer.byteLength>MAX_RESULT_ZIP_BYTES)throw new DocumentParseRefusal('DOCUMENT_PARSE_RESULT_DOWNLOAD_FAILED','MinerU result ZIP is too large');
 return new Uint8Array(buffer);
}

function nonEmptyUrl(...candidates: unknown[]): string | null {
 for (const value of candidates) {
  if (typeof value === 'string') {
   const trimmed = value.trim();
   if (trimmed.length > 0) return trimmed;
  }
 }
 return null;
}

interface Polled {state: string; markdownUrl: string | null; zipUrl: string | null; pages: {extracted: number; total: number} | null; error: string | null; errorCode: string | null; requestId: string | null;}
async function poll(
 fetcher: FetchLike,
 url: string,
 headers: Record<string, string>,
 deadline: number,
 batch = false,
 queueMessage = 'MinerU task stayed in the provider queue and did not start in time',
 signal?: AbortSignal,
 secrets: readonly string[] = [],
): Promise<Polled> {
 const started = Date.now();
 let lastState = '';
 let lastPages: {extracted: number; total: number} | null = null;
 while (true) {
  if (signal?.aborted) throw abortRefusal();
  const remaining = deadline - Date.now();
  if (remaining <= 0) break;
  const payload = await json(fetcher, url, {headers}, remaining, signal, secrets);
  const envelope = payload?.data ?? {};
  const data = batch ? (Array.isArray(envelope.extract_result) ? envelope.extract_result[0] ?? {} : {}) : envelope;
  const state = String(data.state ?? '');
  lastState = state;
  const progress = data.extract_progress ?? data.extractProgress;
  const pages: {extracted: number; total: number} | null = progress === undefined ? lastPages : {extracted: Number(progress.extracted_pages ?? progress.extractedPages ?? 0) || 0, total: Number(progress.total_pages ?? progress.totalPages ?? 0) || 0};
  lastPages = pages;
  if (state === 'done') return {state, markdownUrl: nonEmptyUrl(data.markdown_url, data.markdownUrl), zipUrl: nonEmptyUrl(data.full_zip_url, data.zipUrl), pages, error: null, errorCode: null, requestId: typeof data.task_id === 'string' ? data.task_id : (typeof envelope.batch_id === 'string' ? envelope.batch_id : null)};
  if (state === 'failed') return {state, markdownUrl: null, zipUrl: null, pages, error: String(data.err_msg ?? data.errorMsg ?? 'MinerU task failed'), errorCode: data.err_code === undefined && data.errorCode === undefined ? null : String(data.err_code ?? data.errorCode), requestId: typeof data.task_id === 'string' ? data.task_id : null};
  const left = deadline - Date.now();
  if (left <= 0) break;
  const waitMs = Math.min(3000, left);
  await sleep(waitMs, signal);
  if (waitMs === left) break;
 }
 const elapsedSeconds = ((Date.now() - started) / 1000).toFixed(1);
 const stateLabel = lastState || 'unknown';
 if (lastState === 'pending') throw new DocumentParseRefusal('DOCUMENT_PARSE_PROVIDER_QUEUE_UNAVAILABLE', `${queueMessage} (state=${stateLabel}, elapsed=${elapsedSeconds}s)`, {retryAfter: 300});
 throw new DocumentParseRefusal('DOCUMENT_PARSE_TIMEOUT', `MinerU task did not finish in time (state=${stateLabel}, elapsed=${elapsedSeconds}s)`);
}

export class MineruDocumentParse implements DocumentParseProvider {
 readonly descriptor = MINERU_DESCRIPTOR;
 constructor(
  private readonly fetcher: FetchLike = fetch,
  private readonly timeoutMs = 300000,
  private readonly queueRetryDelaysMs: readonly number[] = [2000, 4000],
 ) {}

 async parse(request: DocumentParseRequest, credentials: Record<string, string>, signal?: AbortSignal): Promise<DocumentParseProviderResult> {
  if (signal?.aborted) throw abortRefusal();
  const started = Date.now();
  const mode = request.mode;
  if (mode !== 'mineru-agent' && mode !== 'mineru-api') throw new DocumentParseRefusal('DOCUMENT_PARSE_MODE_UNKNOWN', 'unknown MinerU mode ' + mode);
  const opts = option(request);
  const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
  const deadline = started + timeoutMs;
  const remainingBudget = () => Math.max(1, deadline - Date.now());
  const secrets = mode === 'mineru-api' && typeof credentials.apiKey === 'string' && credentials.apiKey.length > 0 ? [credentials.apiKey] : [];
  const modelVersion = mode === 'mineru-api' ? (opts.modelVersion ?? 'pipeline') : 'pipeline';
  const agentCommon: Record<string, unknown> = {
   ...(opts.language === undefined ? {} : {language: opts.language}),
   ...(opts.pageRange === undefined ? {} : {page_range: opts.pageRange}),
   ...(opts.isOcr === undefined ? {} : {is_ocr: opts.isOcr}),
   ...(opts.enableTable === undefined ? {} : {enable_table: opts.enableTable}),
   ...(opts.enableFormula === undefined ? {} : {enable_formula: opts.enableFormula}),
  };
  const apiCommon: Record<string, unknown> = {
   ...(opts.language === undefined ? {} : {language: opts.language}),
   ...(opts.pageRange === undefined ? {} : {page_ranges: opts.pageRange}),
   ...(opts.isOcr === undefined ? {} : {is_ocr: opts.isOcr}),
   ...(opts.enableTable === undefined ? {} : {enable_table: opts.enableTable}),
   ...(opts.enableFormula === undefined ? {} : {enable_formula: opts.enableFormula}),
  };
  const apiBatchCommon: Record<string, unknown> = {
   ...(opts.language === undefined ? {} : {language: opts.language}),
   ...(opts.enableTable === undefined ? {} : {enable_table: opts.enableTable}),
   ...(opts.enableFormula === undefined ? {} : {enable_formula: opts.enableFormula}),
  };
  let task: Polled;
  if (mode === 'mineru-agent') {
   if (request.url) {
    const submitted = await submitJson(this.fetcher, AGENT_BASE + '/parse/url', {method: 'POST', headers: {'content-type': 'application/json', source: FLASH_SOURCE, accept: '*/*'}, body: JSON.stringify({url: request.url, file_name: basename(new URL(request.url).pathname), ...agentCommon})}, deadline, this.queueRetryDelaysMs, signal, secrets);
    const taskId = String(submitted?.data?.task_id ?? '');
    if (!taskId) throw new DocumentParseRefusal('DOCUMENT_PARSE_PROVIDER_ERROR', 'MinerU did not return a task id');
    task = await poll(this.fetcher, AGENT_BASE + '/parse/' + encodeURIComponent(taskId), {}, deadline, false, 'MinerU public Agent queue did not start the task in time', signal, secrets);
   } else {
    if (!request.path) throw new DocumentParseRefusal('DOCUMENT_PARSE_INPUT_REQUIRED', 'MinerU requires a file path or URL');
    const info = await stat(request.path);
    if (info.size > MODE_AGENT.maxBytes!) throw new DocumentParseRefusal('DOCUMENT_PARSE_TOO_LARGE', 'MinerU agent mode accepts up to 10MB');
    const bytes = await readFile(request.path);
    if (signal?.aborted) throw abortRefusal();
    const submitted = await submitJson(this.fetcher, AGENT_BASE + '/parse/file', {method: 'POST', headers: {'content-type': 'application/json', source: FLASH_SOURCE, accept: '*/*'}, body: JSON.stringify({file_name: basename(request.path), ...agentCommon})}, deadline, this.queueRetryDelaysMs, signal, secrets);
    const taskId = String(submitted?.data?.task_id ?? '');
    const uploadUrl = String(submitted?.data?.file_url ?? '');
    if (!taskId || !uploadUrl) throw new DocumentParseRefusal('DOCUMENT_PARSE_PROVIDER_ERROR', 'MinerU did not return an upload URL');
    await putBytes(this.fetcher, uploadUrl, bytes, remainingBudget(), signal);
    task = await poll(this.fetcher, AGENT_BASE + '/parse/' + encodeURIComponent(taskId), {}, deadline, false, 'MinerU public Agent queue did not start the task in time', signal, secrets);
   }
  } else {
   const headers: Record<string, string> = {'content-type': 'application/json', authorization: 'Bearer ' + (credentials.apiKey ?? '')};
   if (request.url) {
    const submitted = await submitJson(this.fetcher, API_BASE + '/extract/task', {method: 'POST', headers, body: JSON.stringify({url: request.url, model_version: modelVersion, ...apiCommon})}, deadline, this.queueRetryDelaysMs, signal, secrets);
    const taskId = String(submitted?.data?.task_id ?? '');
    if (!taskId) throw new DocumentParseRefusal('DOCUMENT_PARSE_PROVIDER_ERROR', 'MinerU did not return a task id');
    task = await poll(this.fetcher, API_BASE + '/extract/task/' + encodeURIComponent(taskId), {authorization: headers.authorization}, deadline, false, undefined, signal, secrets);
   } else {
    if (!request.path) throw new DocumentParseRefusal('DOCUMENT_PARSE_INPUT_REQUIRED', 'MinerU requires a file path or URL');
    const info = await stat(request.path);
    if (info.size > MODE_API.maxBytes!) throw new DocumentParseRefusal('DOCUMENT_PARSE_TOO_LARGE', 'MinerU API mode accepts up to 200MB');
    const bytes = await readFile(request.path);
    if (signal?.aborted) throw abortRefusal();
    const submitted = await submitJson(this.fetcher, API_BASE + '/file-urls/batch', {method: 'POST', headers, body: JSON.stringify({files: [{
     name: basename(request.path),
     ...(opts.pageRange === undefined ? {} : {page_ranges: opts.pageRange}),
     ...(opts.isOcr === undefined ? {} : {is_ocr: opts.isOcr}),
    }], model_version: modelVersion, ...apiBatchCommon})}, deadline, this.queueRetryDelaysMs, signal, secrets);
    const batchId = String(submitted?.data?.batch_id ?? '');
    const uploadUrl = String(submitted?.data?.file_urls?.[0] ?? '');
    if (!batchId || !uploadUrl) throw new DocumentParseRefusal('DOCUMENT_PARSE_PROVIDER_ERROR', 'MinerU did not return an upload URL');
    await putBytes(this.fetcher, uploadUrl, bytes, remainingBudget(), signal);
    task = await poll(this.fetcher, API_BASE + '/extract-results/batch/' + encodeURIComponent(batchId), {authorization: headers.authorization}, deadline, true, undefined, signal, secrets);
   }
  }
  if (task.error !== null) {
   const mapped = task.errorCode === null ? undefined : BUSINESS_ERRORS[task.errorCode];
   throw new DocumentParseRefusal(mapped?.code ?? 'DOCUMENT_PARSE_TASK_FAILED', sanitizeMessage(task.error, secrets), {
    ...(mapped?.retryAfter === undefined ? {} : {retryAfter: mapped.retryAfter}),
    upstreamCode: task.errorCode,
   });
  }
  const markdownUrl = nonEmptyUrl(task.markdownUrl);
  const zipUrl = nonEmptyUrl(task.zipUrl);
  if (markdownUrl === null && zipUrl === null) throw new DocumentParseRefusal('DOCUMENT_PARSE_RESULT_MISSING', 'MinerU reported done without a markdown or zip result URL');
  const maxPages = mode === 'mineru-agent' ? MODE_AGENT.maxPages : MODE_API.maxPages;
  if (task.pages !== null && maxPages !== null && task.pages.total > maxPages) throw new DocumentParseRefusal('DOCUMENT_PARSE_TOO_MANY_PAGES', 'MinerU document exceeds the mode page limit');
  let markdown = markdownUrl === null ? null : await downloadText(this.fetcher, markdownUrl, remainingBudget(), signal);
  let pages = task.pages;
  const warnings: string[] = [];
  if (markdown === null && zipUrl !== null) {
   try {
    const bytes = await downloadBytes(this.fetcher, zipUrl, remainingBudget(), signal);
    const entries = zipEntries(bytes);
    const full = zipText(bytes, entries, name => /(^|\/)full\.md$/i.test(name));
    if (full === null || full.text.trim().length === 0) throw new Error('MinerU result ZIP has no full.md');
    markdown = full.text;
    const fromZip = zipPages(bytes, entries);
    if (fromZip !== null) {
     pages = pages === null ? fromZip : {extracted: Math.max(pages.extracted, fromZip.extracted), total: Math.max(pages.total, fromZip.total)};
     if (pages !== null && maxPages !== null && pages.total > maxPages) throw new DocumentParseRefusal('DOCUMENT_PARSE_TOO_MANY_PAGES', 'MinerU document exceeds the mode page limit');
    }
   } catch (error) {
    // Transport/provider failures stay failures. Only an unreadable ZIP body falls back to the ZIP artifact + warning.
    if (error instanceof DocumentParseRefusal) throw error;
    warnings.push('DOCUMENT_PARSE_ZIP_EXTRACT_FAILED');
   }
  }
  return {pages, markdown, artifacts: zipUrl === null ? [] : [{name: 'mineru-result.zip', url: zipUrl, mediaType: 'application/zip'}], requestId: task.requestId, ms: Date.now() - started, ...(warnings.length === 0 ? {} : {warnings})};
 }
}
