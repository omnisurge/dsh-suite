import {execFile} from 'node:child_process';
import {mkdtemp,open,readFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {extname,join} from 'node:path';
import {sniffBinaryMediaType,sniffImageMediaType} from './mime-sniff.js';
import {OcrRefusal,ocrAbortRefusal,ocrTimeoutRefusal,raceOcrTimeout,throwIfOcrAborted} from './ocr-contract.js';

/** One page as the adapters see it: raster bytes and the facts the caller may show. */
export interface RasterPage{bytes:Uint8Array;mediaType:'image/png'|'image/jpeg';page:number;width:number;height:number;}
export interface RasterSource{kind:'image'|'pdf';path:string;pages:number;bytes:number;}

export interface RasterDeps{
 /** Runs one child process and resolves its stdout; rejects on a non-zero exit. */
 run?:(file:string,args:string[],options?:{signal?:AbortSignal;timeoutMs?:number})=>Promise<{stdout:string;stderr:string}>;
 tempRoot?:(prefix:string)=>Promise<string>;
 createTemp?:(prefix:string)=>Promise<string>;
 cleanup?:(directory:string)=>Promise<void>;
 maxPages?:number;
 dpi?:number;
 signal?:AbortSignal;
 timeoutMs?:number;
}

const IMAGE_TYPES:Record<string, 'image/png'|'image/jpeg'>={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg'};
export const DEFAULT_MAX_PAGES=40;
export const HARD_MAX_PAGES=200;
export const DEFAULT_DPI=300;
export const DEFAULT_RASTER_TIMEOUT_MS=60_000;
const PY_PROBE='import pymupdf;print("ok")';
const PY_COUNT=['-c','import pymupdf,sys;print(pymupdf.open(sys.argv[1]).page_count)'];

function rasterTimeoutMs(deps:RasterDeps):number{
 return typeof deps.timeoutMs==='number'&&Number.isFinite(deps.timeoutMs)&&deps.timeoutMs>0?Math.max(1,Math.floor(deps.timeoutMs)):DEFAULT_RASTER_TIMEOUT_MS;
}

function defaultRun(file:string,args:string[],options?:{signal?:AbortSignal;timeoutMs?:number}):Promise<{stdout:string;stderr:string}>{
 throwIfOcrAborted(options?.signal);
 const timeout=options?.timeoutMs??DEFAULT_RASTER_TIMEOUT_MS;
 return new Promise((resolve,reject)=>{
  execFile(file,args,{maxBuffer:4*1024*1024,windowsHide:true,timeout,signal:options?.signal},(error,stdout,stderr)=>{
   if(error){
    if(options?.signal?.aborted||error.name==='AbortError'){reject(ocrAbortRefusal());return;}
    if((error as NodeJS.ErrnoException&{killed?:boolean}).killed===true&&error.signal!==null){reject(ocrTimeoutRefusal());return;}
    reject(Object.assign(error,{stdout:String(stdout),stderr:String(stderr)}));
    return;
   }
   resolve({stdout:String(stdout),stderr:String(stderr)});
  });
 });
}

function throwRasterFailure(error:unknown,signal:AbortSignal|undefined,message:string):never{
 if(error instanceof OcrRefusal)throw error;
 throwIfOcrAborted(signal);
 throw new OcrRefusal('PDF_UNREADABLE',message);
}

async function runRaster(deps:RasterDeps,file:string,args:string[],failureMessage:string):Promise<{stdout:string;stderr:string}>{
 throwIfOcrAborted(deps.signal);
 const run=deps.run??defaultRun;
 const timeoutMs=rasterTimeoutMs(deps);
 try{
  return await raceOcrTimeout(run(file,args,{signal:deps.signal,timeoutMs}),timeoutMs,deps.signal);
 }catch(error){
  throwRasterFailure(error,deps.signal,failureMessage);
 }
}

async function readImageBytes(path:string,signal?:AbortSignal,fallback='the file cannot be read'):Promise<Uint8Array>{
 throwIfOcrAborted(signal);
 try{
  return new Uint8Array(await readFile(path,signal?{signal}:undefined));
 }catch(error){
  if((error as Error|undefined)?.name==='AbortError'||signal?.aborted)throw ocrAbortRefusal();
  throw new OcrRefusal('PDF_UNREADABLE',fallback);
 }
}

/** A renderer that exits 0 but writes nothing must be a refusal, never an ENOENT leak. */
async function readRendered(path:string,signal?:AbortSignal):Promise<Uint8Array>{
 return readImageBytes(path,signal,'the rasterizer produced no page image');
}

async function detect(_file:string,deps:RasterDeps):Promise<'pymupdf'|'sips'|null>{
 throwIfOcrAborted(deps.signal);
 const run=deps.run??defaultRun;
 const timeoutMs=rasterTimeoutMs(deps);
 for(const [bin,args,tool] of [['python3',['-c',PY_PROBE],'pymupdf'],['sips',['--version'],'sips']] as const){
  throwIfOcrAborted(deps.signal);
  try{
   await raceOcrTimeout(run(bin,[...args],{signal:deps.signal,timeoutMs}),timeoutMs,deps.signal);
   return tool;
  }catch(error){
   if(error instanceof OcrRefusal)throw error;
   throwIfOcrAborted(deps.signal);
  }
 }
 return null;
}

async function readFileHead(path:string,maxBytes=16,signal?:AbortSignal):Promise<Uint8Array>{
 throwIfOcrAborted(signal);
 let handle:Awaited<ReturnType<typeof open>>|undefined;
 try{
  handle=await open(path,'r');
  throwIfOcrAborted(signal);
  const buffer=Buffer.alloc(maxBytes);
  const {bytesRead}=await handle.read(buffer,0,maxBytes,0);
  return new Uint8Array(buffer.subarray(0,bytesRead));
 }catch(error){
  if(error instanceof OcrRefusal)throw error;
  if((error as Error|undefined)?.name==='AbortError'||signal?.aborted)throw ocrAbortRefusal();
  throw new OcrRefusal('PDF_UNREADABLE','the file cannot be read');
 }finally{
  await handle?.close().catch(()=>{});
 }
}

function resolveRasterImageMediaType(bytes:Uint8Array,path:string):'image/png'|'image/jpeg'{
 const sniffed=sniffImageMediaType(bytes);
 if(sniffed==='image/png'||sniffed==='image/jpeg')return sniffed;
 return IMAGE_TYPES[extname(path).toLowerCase()]??'image/png';
}

/** Reads the source's shape without rendering anything: kind, byte size, page count. */
export async function inspectSource(path:string,deps:RasterDeps={}):Promise<RasterSource>{
 throwIfOcrAborted(deps.signal);
 const info=await stat(path).catch(error=>{throwIfOcrAborted(deps.signal);throw error instanceof OcrRefusal?error:new OcrRefusal('PDF_UNREADABLE','the file cannot be read');});
 if(!info.isFile())throw new OcrRefusal('PDF_UNREADABLE','the file cannot be read');
 const head=await readFileHead(path,16,deps.signal);
 const sniffed=sniffBinaryMediaType(head);
 if(sniffed==='image/png'||sniffed==='image/jpeg')return {kind:'image',path,pages:1,bytes:info.size};
 const extension=extname(path).toLowerCase();
 if(sniffed!==null&&sniffed!=='application/pdf'){
  throw new OcrRefusal('PDF_UNREADABLE','only PDF and PNG/JPEG inputs are supported');
 }
 if(sniffed===null){
  const mediaType=IMAGE_TYPES[extension];
  if(mediaType!==undefined)return {kind:'image',path,pages:1,bytes:info.size};
  if(extension!=='.pdf')throw new OcrRefusal('PDF_UNREADABLE','only PDF and PNG/JPEG inputs are supported');
 }
 if(await detect(path,deps)==='pymupdf'){
  const {stdout}=await runRaster(deps,'python3',[...PY_COUNT,path],'the PDF could not be opened');
  const pages=Number.parseInt(stdout.trim(),10);
  if(!Number.isFinite(pages)||pages<1)throw new OcrRefusal('PDF_UNREADABLE','the PDF reports no pages');
  return {kind:'pdf',path,pages,bytes:info.size};
 }
 throw new OcrRefusal('PDF_RASTERIZER_MISSING','no rasterizer on this machine can open a PDF');
}

/** Parses "1-10,12" into 1-based page numbers. A bad spec is its own refusal: guessing would render the
 * wrong pages silently. Bounds are checked against the document, not just the range syntax. */
export function parsePageRange(spec:string,pages:number):number[]{
 const wanted:number[]=[];
 for(const part of spec.split(',').map(value=>value.trim()).filter(value=>value.length>0)){
  const match=/^(\d+)(?:\s*-\s*(\d+))?$/.exec(part);
  if(match===null)throw new OcrRefusal('PDF_PAGE_RANGE_INVALID','"'+part+'" is not a page or a page range');
  const start=Number.parseInt(match[1],10);
  const end=match[2]===undefined?start:Number.parseInt(match[2],10);
  if(end<start)throw new OcrRefusal('PDF_PAGE_RANGE_INVALID','"'+part+'" runs backwards');
  for(let page=start;page<=end;page+=1){
   if(page<1||page>pages)throw new OcrRefusal('PDF_PAGE_OUT_OF_RANGE','page '+page+' is outside 1..'+pages);
   if(!wanted.includes(page))wanted.push(page);
  }
 }
 if(wanted.length===0)throw new OcrRefusal('PDF_PAGE_RANGE_INVALID','the range names no page');
 return wanted.sort((left,right)=>left-right);
}

/** Renders one page. Page numbers are 1-based; the budget is checked before any rendering happens. */
export async function rasterizePage(source:RasterSource,page:number,deps:RasterDeps={}):Promise<RasterPage>{
 throwIfOcrAborted(deps.signal);
 const dpi=deps.dpi??DEFAULT_DPI;
 if(!Number.isInteger(page)||page<1||page>source.pages)throw new OcrRefusal('PDF_PAGE_OUT_OF_RANGE','page '+String(page)+' is outside 1..'+source.pages);
 if(source.kind==='image'){
  if(page!==1)throw new OcrRefusal('PDF_PAGE_OUT_OF_RANGE','an image has a single page');
  const bytes=await readImageBytes(source.path,deps.signal);
  return {bytes,mediaType:resolveRasterImageMediaType(bytes,source.path),page,width:0,height:0};
 }
 const tool=await detect(source.path,deps);
 if(tool===null)throw new OcrRefusal('PDF_RASTERIZER_MISSING','no rasterizer on this machine can open a PDF');
 if(tool==='sips'&&page!==1)throw new OcrRefusal('PDF_RASTERIZER_MISSING','the available rasterizer only renders the first page; install PyMuPDF or split the PDF');
 throwIfOcrAborted(deps.signal);
 const directory=await (deps.createTemp??(async prefix=>mkdtemp(join(tmpdir(),prefix))))('ocr-raster-');
 const target=join(directory,'page-'+page+'.png');
 try{
  if(tool==='pymupdf'){
   const script=['-c','import pymupdf,sys;d=pymupdf.open(sys.argv[1]);p=d[int(sys.argv[2])-1];pix=p.get_pixmap(dpi=int(sys.argv[3]));pix.save(sys.argv[4]);print(pix.width,pix.height)',source.path,String(page),String(dpi),target];
   const {stdout}=await runRaster(deps,'python3',script,'the page could not be rendered');
   const [width,height]=stdout.trim().split(/\s+/).map(value=>Number.parseInt(value,10));
   return {bytes:await readRendered(target,deps.signal),mediaType:'image/png',page,width:width||0,height:height||0};
  }
  await runRaster(deps,'sips',['-s','format','png','--resampleWidth',String(Math.round(dpi*8.27)),source.path,'--out',target],'the page could not be rendered');
  return {bytes:await readRendered(target,deps.signal),mediaType:'image/png',page,width:0,height:0};
 }finally{await (deps.cleanup??(async directory=>{await rm(directory,{recursive:true,force:true});}))(directory);}
}
/** A region of one page, rendered for a human or a model to look at. The box is in PDF points
 * (x0,y0,x1,y1); omitting it renders the whole page. Coordinates are clamped to the page, because a
 * caller that guesses a box must not get an empty image and assume the page was blank. */
export async function renderRegion(source:RasterSource,page:number,box?:{x0:number;y0:number;x1:number;y1:number},deps:RasterDeps={}):Promise<{bytes:Uint8Array;mediaType:'image/png'|'image/jpeg';page:number;width:number;height:number}>{
 throwIfOcrAborted(deps.signal);
 const dpi=deps.dpi??DEFAULT_DPI;
 if(!Number.isInteger(page)||page<1||page>source.pages)throw new OcrRefusal('PDF_PAGE_OUT_OF_RANGE','page '+String(page)+' is outside 1..'+source.pages);
 if(source.kind==='image'){
  if(page!==1)throw new OcrRefusal('PDF_PAGE_OUT_OF_RANGE','an image has a single page');
  // Returning the whole image while silently ignoring a crop box would be a lie: the caller would look at a
  // full page and believe it saw the crop (review 0.2.2-5 #8).
  if(box!==undefined)throw new OcrRefusal('OCR_CROP_UNSUPPORTED','cropping an image is not supported; pass a PDF page instead');
  const bytes=await readImageBytes(source.path,deps.signal);
  return {bytes,mediaType:resolveRasterImageMediaType(bytes,source.path),page,width:0,height:0};
 }
 throwIfOcrAborted(deps.signal);
 const directory=await (deps.createTemp??(async prefix=>mkdtemp(join(tmpdir(),prefix))))('ocr-render-');
 const target=join(directory,'page-'+page+'.png');
 try{
  const clip=box===undefined?['0','0','0','0']:[String(box.x0),String(box.y0),String(box.x1),String(box.y1)];
  const script=['-c','import pymupdf,sys;d=pymupdf.open(sys.argv[1]);p=d[int(sys.argv[2])-1];b=[float(v) for v in sys.argv[3:7]];r=pymupdf.Rect(*b) if b[2]>b[0] and b[3]>b[1] else None;pix=p.get_pixmap(clip=r,dpi=int(sys.argv[7]));pix.save(sys.argv[8]);print(pix.width,pix.height)',source.path,String(page),...clip,String(dpi),target];
  const {stdout}=await runRaster(deps,'python3',script,'the page could not be rendered');
  const [width,height]=stdout.trim().split(/\s+/).map(value=>Number.parseInt(value,10));
  return {bytes:await readRendered(target,deps.signal),mediaType:'image/png',page,width:width||0,height:height||0};
 }finally{await (deps.cleanup??(async directory=>{await rm(directory,{recursive:true,force:true});}))(directory);}
}