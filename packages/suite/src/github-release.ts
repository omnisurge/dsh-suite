import {createHash} from 'node:crypto';
import {mkdir,mkdtemp,open,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {UpdateSource} from './config.js';
import type {BlockedRelease} from './types.js';
import {SUITE_PACKAGE,UnverifiedRuntimeError,assertVerifiedRuntime,compareVersions,matchesReleaseRepository,parseSums,updateSourceKey,verifiedRuntimes} from './upgrade.js';

/** ADR-068: the GitHub Release fetcher.
 *
 * It produces exactly one thing: a compliant \`<version>/\` directory under the append-only fetched root
 * (\`<DSH_HOME>/omnisurge/fetched/\`, ADR-068 D1). It never decides installability and never installs:
 * the candidate check is \`SuiteUpgrade.inspect()\` — the very code the install path runs — so a download
 * can only become a candidate when that check admits it. Every failure is "no update" plus one machine
 * code, and a failed attempt leaves no version directory behind.
 *
 * Why the fetched root is separate from the release directory (AGENTS 5.9): candidates reach the release
 * shelf only through the release publisher. This fetcher writes bytes nobody published, so
 * it writes where the shelf cannot see them, and discovery treats that root as one more candidate root.
 * It is not a temporary directory either: the official installer pins a profile dependency to
 * \`file:<that directory>/<tgz>\`, so a landed version directory is never moved or deleted here.
 */

export const GITHUB_API_ORIGIN='https://api.github.com';
const GITHUB_API_HOST='api.github.com';
/** The one asset the fetcher reads as the checksum authority; the archive is named for its version. */
export const SUMS_ASSET='SHA256SUMS';
const ARCHIVE_NAME=/^omnisurge-dsh-suite-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/;

/** ADR-068 D3: the closed code table. Runtime-gate refusals keep their existing UPGRADE_* codes instead of
 * minting a synonym, so a fetch is never a second opinion about compatibility. */
export type FetchCode='FETCH_NETWORK_UNREACHABLE'|'FETCH_ASSET_MISSING'|'FETCH_CHECKSUM_MISMATCH'|'FETCH_COMPONENT_MANIFEST_MISMATCH'|'FETCH_VERSION_STALE'|'FETCH_TOKEN_MISSING'|'FETCH_ABORTED'|'FETCH_REDIRECT_REFUSED'|'FETCH_RATE_LIMITED';
export const FETCH_CODES:readonly FetchCode[]=['FETCH_NETWORK_UNREACHABLE','FETCH_ASSET_MISSING','FETCH_CHECKSUM_MISMATCH','FETCH_COMPONENT_MANIFEST_MISMATCH','FETCH_VERSION_STALE','FETCH_TOKEN_MISSING','FETCH_ABORTED','FETCH_REDIRECT_REFUSED','FETCH_RATE_LIMITED'];

/** ADR-068 D5 (2026-10-29 decision): the metadata request stays strictly no-redirect, because the API answer
 * is what names the assets. Asset bodies are fetched by following hops by hand instead, with three hard
 * rules: HTTPS only, a closed host allowlist, and never carrying the Authorization header across an origin.
 * Anything outside that is refused with its own code rather than silently followed. */
const REDIRECT_HOSTS=new Set(['github.com','api.github.com','release-assets.githubusercontent.com','objects.githubusercontent.com']);
const MAX_REDIRECT_HOPS=3;
// At most one listing and ten pairs of sums/manifest, inside the Client's 25s check window.
const MAX_PROBE_RELEASES=10;
const MAX_PROBE_MS=20_000;
/** One URL as a developer diagnostic may see it: no query, no fragment (a signed asset URL keeps its
 * signature in the query), no credentials. */
export function describeUrl(value:string):string{
 try{const url=new URL(value);return url.protocol+'//'+url.host+url.pathname;}
 catch{return '(unparsable URL)';}
}

/** What one check produced. \`code===null\` means a verified version directory is in place (or nothing needed
 * doing); any code means "no update", never a half-landed candidate. */
export interface ReleaseFetchOutcome {
 version:string|null;
 code:string|null;
 diagnostic:string|null;
 /** The fetched root this check looked at, so a refusal can name where it looked. */
 directory:string|null;
}
/** The facts the canonical candidate check returns: the fetcher records them, it does not re-derive them. */
export interface ReleaseInspection {version:string;filename:string;suiteSha256:string;suiteBytes:number;verifiedRuntimes?:string[];}
export interface ReleaseFetchBudgets {
 /** Budget for the release metadata (the API answer), held in memory only up to this size. */
 metadataBytes:number;
 /** Budget for the checksum record. */
 sumsBytes:number;
 /** Budget for the archive bytes written to disk, aligned with the tar reader's own 64 MiB ceiling. */
 archiveBytes:number;
 metadataTimeoutMs:number;
 archiveTimeoutMs:number;
}
export const DEFAULT_FETCH_BUDGETS:ReleaseFetchBudgets={metadataBytes:2*1024*1024,sumsBytes:256*1024,archiveBytes:64*1024*1024,metadataTimeoutMs:15000,archiveTimeoutMs:120000};
export interface ReleaseFetcherOptions {
 /** The configured source. \`local\` and "no repository named" mean this fetcher does nothing at all. */
 source:()=>UpdateSource;
 /** The fetched root, or null when this Host has none (no DSH_HOME, no fetched channel). */
 fetchedDirectory:()=>string|null;
 /** The running Suite version, for the "is this even newer" pre-check before spending bytes. */
 currentVersion:()=>Promise<string>;
 /** \`SuiteUpgrade.inspect\`: the same candidate check the install path runs. Never reimplemented here. */
 inspect:(directory:string)=>Promise<ReleaseInspection>;
 /** The network seam (offline tests script it). A missing override uses the platform fetch. Metadata is
  * requested with redirect:'error' and asset bodies with redirect:'manual' — see the hop rules above. */
 fetch?:(url:string,init:RequestInit)=>Promise<Response>;
 /** Resolve a credential reference through the official credential service. Absent means "this Host cannot
  * resolve references", which degrades to public repositories only (a configured reference is refused). */
 resolveCredential?:(ref:string)=>Promise<string|undefined>;
 lifetime?:AbortSignal;
 logger?:(message:string,detail:Record<string,unknown>)=>void;
 budgets?:Partial<ReleaseFetchBudgets>;
}

/** A refusal that already knows its own machine code. Its message is developer diagnosis only: no secret,
 * no user-visible sentence (the Client owns wording, AGENTS 5.10). */
class FetchFailure extends Error {
 constructor(readonly code:string,message:string){super(message);this.name='FetchFailure';}
}

interface ReleaseListing {tag_name?:unknown;draft?:unknown;prerelease?:unknown;assets?:unknown;}
interface SelectedRelease {version:string;archiveName:string;archiveUrl:string;archiveDigest:string|null;sumsUrl:string;manifestUrl:string|null;}
/** Host-only capability produced by probe. Never project asset URLs or the whole object to the Client. */
export interface ReleaseDownloadCandidate {
 sourceKey:string;version:string;filename:string;directory:string;suiteSha256:string;suiteBytes:number;
 archiveUrl:string;sumsUrl:string;verifiedRuntimes:string[];
}
export type ReleaseProbeOutcome={sourceKey:string;directory:string|null}&(
 {state:'available';candidate:ReleaseDownloadCandidate;blockedRelease?:BlockedRelease}|{state:'up-to-date';version?:string}|{state:'refused';code:string;diagnostic:string|null;blockedRelease?:BlockedRelease}
);

export class GitHubReleaseFetcher {
 constructor(private readonly options:ReleaseFetcherOptions){}
 private budgets():ReleaseFetchBudgets{return {...DEFAULT_FETCH_BUDGETS,...this.options.budgets};}

 /** Compatibility entry point for older callers: new checks use probe without landing any bytes. */
 async ensure(request:{currentVersion?:string;runtimeVersion?:string}={}):Promise<ReleaseFetchOutcome>{
  const result=await this.probe(request);
  if(result.state==='available')return this.download(result.candidate);
  return {version:null,directory:result.directory,code:result.state==='refused'?result.code:result.version?'FETCH_VERSION_STALE':null,diagnostic:result.state==='refused'?result.diagnostic:null};
 }

 async probe(request:{currentVersion?:string;runtimeVersion?:string|null}):Promise<ReleaseProbeOutcome>{
  const directory=this.options.fetchedDirectory(),source=this.options.source();
  const sourceKey=updateSourceKey(source),context={sourceKey,directory};
  if(directory===null||source.kind!=='github')return {...context,state:'up-to-date'};
  const budgets=this.budgets();
  const deadline=performance.now()+MAX_PROBE_MS;
  const nextBudget=()=>{
   const remaining=deadline-performance.now();
   if(this.aborted())throw new FetchFailure('FETCH_ABORTED','the release check was cancelled');
   if(remaining<=0)throw new FetchFailure('FETCH_NETWORK_UNREACHABLE','the release check timed out');
   return {...budgets,metadataTimeoutMs:Math.min(budgets.metadataTimeoutMs,Math.ceil(remaining))};
  };
  try{
   if(source.owner===''||source.repo==='')throw new FetchFailure('FETCH_ASSET_MISSING','the update source names no repository');
   const current=request.currentVersion??await this.options.currentVersion();
   const token=await this.resolveToken(source);
   let newestRefusal:UnverifiedRuntimeError|undefined;
   for await(const release of this.releases(source,token,current,nextBudget)){
    const {version,archiveName:filename,archiveUrl,sumsUrl}=release;
    if(compareReleaseVersions(version,current)<=0)return {...context,state:'up-to-date',version};
    // A legacy API head may defer verification to inspect(). It cannot establish a compatible alternative.
    if(newestRefusal&&release.manifestUrl===null)throw new FetchFailure('UPGRADE_RUNTIME_UNDECLARED','no compatibility manifest for '+version);
    const {digest:suiteSha256}=await this.checksum(token,sumsUrl,filename,nextBudget());
    if(release.archiveDigest!==null&&release.archiveDigest!==suiteSha256)throw new FetchFailure('FETCH_CHECKSUM_MISMATCH','the release asset digest disagrees with '+SUMS_ASSET);
    let suiteBytes=0,runtimes:string[]=[];
    if(release.manifestUrl!==null){
     const text=await this.downloadText(token,release.manifestUrl,budgets.metadataBytes,nextBudget().metadataTimeoutMs);
     let manifest;
     try{manifest=JSON.parse(text);}catch{throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH','the release manifest is not readable JSON');}
     const entry=Array.isArray(manifest?.packages)?manifest.packages.find((pkg:{name?:unknown})=>pkg?.name===SUITE_PACKAGE):null;
     if(!entry||entry.filename!==filename||entry.version!==version||entry.sha256!==suiteSha256)throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH','the release manifest does not describe the selected Suite archive');
     suiteBytes=Number.isSafeInteger(entry.bytes)&&entry.bytes>=0?entry.bytes:0;
     runtimes=verifiedRuntimes(entry.verifiedRuntimes,manifest.targetDsh);
     try{assertVerifiedRuntime(runtimes,request.runtimeVersion??'',version);}
     catch(error){
      if(!(error instanceof UnverifiedRuntimeError&&error.blockedRelease))throw error;
      newestRefusal??=error;
      continue;
     }
    }
    return {...context,state:'available',...(newestRefusal&&{blockedRelease:newestRefusal.blockedRelease}),
     candidate:{sourceKey,version,filename,directory:join(directory,version),suiteSha256,suiteBytes,archiveUrl,sumsUrl,verifiedRuntimes:runtimes}};
   }
   if(newestRefusal)throw newestRefusal;
   return {...context,state:'up-to-date'};
  }catch(error){
   const blockedRelease=error instanceof UnverifiedRuntimeError?error.blockedRelease:undefined;
   return {...context,state:'refused',...this.failure(error,directory),...(blockedRelease&&{blockedRelease})};
  }
 }

 private async checksum(token:string|null,url:string,name:string,budgets:ReleaseFetchBudgets,signal?:AbortSignal){
  const text=await this.downloadText(token,url,budgets.sumsBytes,budgets.metadataTimeoutMs,signal);
  const digest=parseSumsOrRefuse(text).get(name);
  if(!digest)throw new FetchFailure('FETCH_CHECKSUM_MISMATCH',SUMS_ASSET+' does not list '+name);
  return {text,digest};
 }

 async download(candidate:ReleaseDownloadCandidate,signal?:AbortSignal):Promise<ReleaseFetchOutcome>{
  const directory=this.options.fetchedDirectory(),source=this.options.source();
  const {version,filename,archiveUrl,sumsUrl,suiteSha256}=candidate;
  let incoming:string|null=null;
  try{
   if(directory===null||source.kind!=='github'||candidate.sourceKey!==updateSourceKey(source))throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH','the probed update source is no longer active');
   const budgets=this.budgets(),token=await this.resolveToken(source);
   const {text,digest}=await this.checksum(token,sumsUrl,filename,budgets,signal);
   if(digest!==suiteSha256)throw new FetchFailure('FETCH_CHECKSUM_MISMATCH',SUMS_ASSET+' changed since the release check');
   const landed=join(directory,version);
   // Both the fast path and a lost rename race must prove the same repository and the same bytes.
   const reuse=async()=>{
    const existing=await this.inspectDirectory(landed);
    const record=await readFile(join(landed,'manifest.json'),'utf8').then(JSON.parse).catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return null;throw error;});
    if(existing.version!==version||existing.suiteSha256!==digest||!matchesReleaseRepository(record?.source,source))throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH','the landed version belongs to another repository or archive');
   };
   if(await this.exists(landed)){await reuse();return {version,code:null,diagnostic:null,directory};}
   await mkdir(directory,{recursive:true,mode:0o700});
   incoming=await mkdtemp(join(directory,'.incoming-'));
   const archivePath=join(incoming,filename);
   await this.downloadFile(token,archiveUrl,archivePath,budgets.archiveBytes,budgets.archiveTimeoutMs,signal);
   if(await this.digestOfFile(archivePath,budgets.archiveBytes)!==digest)throw new FetchFailure('FETCH_CHECKSUM_MISMATCH','the bytes written to disk do not match '+SUMS_ASSET);
   await writeFile(join(incoming,SUMS_ASSET),text,{flag:'wx'});
   const inspected=await this.inspectDirectory(incoming);
   if(inspected.version!==version)throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH','the archive version disagrees with the selected release');
   const record={protocol:1,version,source:{kind:source.kind,owner:source.owner,repo:source.repo,channel:source.channel},packages:[{name:SUITE_PACKAGE,version,filename,sha256:digest,bytes:inspected.suiteBytes,verifiedRuntimes:inspected.verifiedRuntimes??candidate.verifiedRuntimes}]};
   await writeFile(join(incoming,'manifest.json'),JSON.stringify(record,null,2)+'\n',{flag:'wx'});
   await this.inspectDirectory(incoming);
   const renamed=await rename(incoming,landed).then(()=>true).catch((error:NodeJS.ErrnoException)=>error.code==='EEXIST'||error.code==='ENOTEMPTY'?false:Promise.reject(error));
   if(renamed)incoming=null;
   else await reuse();
   return {version,code:null,diagnostic:null,directory};
  }catch(error){return {version:null,directory,...this.failure(error,directory)};}
  finally{if(incoming!==null)await rm(incoming,{recursive:true,force:true}).catch(()=>undefined);}
 }

 private failure(error:unknown,directory:string|null){
  const code=this.codeOfFailure(error);
  const diagnostic=String((error as Error)?.message??error);
  this.options.logger?.('SUITE_RELEASE_FETCH_REFUSED',{code,directory});
  return {code,diagnostic};
 }

 /** Translate anything thrown by the canonical candidate check into the fetch code table. The ADR-040 runtime
  * gate keeps its own UPGRADE_* code (ADR-068 D3): a second, near-identical code would be a second fact. */
 private codeOfFailure(error:unknown):string{
  if(error instanceof FetchFailure)return error.code;
  const declared=/^UPGRADE_[A-Z0-9_]+/.exec(String((error as Error)?.message??error))?.[0];
  if(declared!==undefined)return mapCandidateCode(declared);
  if(this.aborted())return 'FETCH_ABORTED';
  return 'FETCH_NETWORK_UNREACHABLE';
 }

 private aborted():boolean{return this.options.lifetime?.aborted===true;}

 private async exists(path:string):Promise<boolean>{
  try{await readdir(path);return true;}
  catch(error){const code=(error as NodeJS.ErrnoException).code;if(code==='ENOENT')return false;throw error;}
 }

 /** Verify one directory through the install path's own check, with its refusals translated. */
 private async inspectDirectory(directory:string):Promise<ReleaseInspection>{
  try{return await this.options.inspect(directory);}
  catch(error){
   const declared=/^UPGRADE_[A-Z0-9_]+/.exec(String((error as Error)?.message??error))?.[0];
   throw new FetchFailure(mapCandidateCode(declared),String((error as Error)?.message??error));
  }
 }

 /** A credential reference is resolved per operation through the official service; the secret never leaves
  * this method's caller. No reference means "public repository", which sends no Authorization header. */
 private async resolveToken(source:UpdateSource):Promise<string|null>{
  const ref=source.credentialRef;
  if(ref==='')return null;
  const resolve=this.options.resolveCredential;
  // Three distinct readable reasons, one code (the closed table has no per-cause token codes):
  // no service here, a service that refused to resolve, and a reference that stores no value.
  if(resolve===undefined)throw new FetchFailure('FETCH_TOKEN_MISSING','credential reference "'+ref+'" is configured but this Host has no credential service, so a private repository cannot be read');
  let secret:string|undefined;
  try{secret=await resolve(ref);}
  catch{throw new FetchFailure('FETCH_TOKEN_MISSING','credential reference "'+ref+'" could not be resolved: the credential service refused the lookup');}
  const value=typeof secret==='string'?secret.trim():'';
  if(value==='')throw new FetchFailure('FETCH_TOKEN_MISSING','credential reference "'+ref+'" is not configured: no value is stored for it, so a private repository cannot be read');
  return value;
 }

 private headers(token:string|null,accept:string):Record<string,string>{
  const headers:Record<string,string>={accept,'user-agent':'Omnisurge-DSH-Suite/ReleaseFetcher','x-github-api-version':'2022-11-28'};
  if(token!==null)headers.authorization='Bearer '+token;
  return headers;
 }

 private async readPublicStableWebRelease(repository:string,budgets:ReleaseFetchBudgets):Promise<SelectedRelease|null>{
  const latest=repository+'/releases/latest';
  return this.request(latest,{method:'GET',redirect:'manual'},budgets.metadataTimeoutMs,async response=>{
   if(!isRedirect(response.status))this.ensureOk(response);
   await response.body?.cancel();
   const location=resolveLink(response.headers.get('location'),latest);
   if(response.status===302&&location?.href===repository+'/releases')return null;
   const tag=repositoryTag(location,repository);
   if(!isRedirect(response.status)||!tag)throw new FetchFailure('FETCH_REDIRECT_REFUSED','latest did not redirect to a valid tag in the configured repository');
   if(tag.includes('-'))throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH','latest names a prerelease on the stable channel');
   return webRelease(repository,tag);
  });
 }
 private async readPublicAtom(repository:string,budgets:ReleaseFetchBudgets):Promise<ReleaseListing[]>{
  const atom=repository+'/releases.atom';
  const feed=await this.request(atom,{method:'GET',redirect:'error',headers:{accept:'application/atom+xml,application/xml,text/xml'}},budgets.metadataTimeoutMs,async response=>{
   this.ensureOk(response);
   return this.readText(response,budgets.metadataBytes);
  });
  const entries:ReleaseListing[]=[];
  // Literal XML fragments in release notes and comments are not feed links.
  const elements=feed.replace(/<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>/g,'');
  for(const match of elements.matchAll(/<link\b[^<>]*?\shref\s*=\s*(["'])([^"'<>]+)\1[^<>]*>/g)){
   const tag=repositoryTag(resolveLink(match[2],atom),repository);
   if(tag)entries.push({tag_name:tag});
  }
  return entries;
 }
 /** Only a verified runtime miss advances this iterator. Stable discovery keeps latest as its ceiling,
  * and a compatible head never incurs a list request. Do not inspect the assets of unselected releases. */
 private async *releases(source:UpdateSource,token:string|null,current:string,nextBudget:()=>ReleaseFetchBudgets):AsyncGenerator<SelectedRelease>{
  const path='/'+encodeURIComponent(source.owner)+'/'+encodeURIComponent(source.repo);
  const repository='https://github.com'+path;
  const stable=source.channel==='stable';
  let head:string|undefined;
  if(stable){
   const latest=token===null?await this.readPublicStableWebRelease(repository,nextBudget())
    :this.apiRelease((await this.readApi(path,token,true,nextBudget()))[0],true);
   if(!latest)return;
   head=latest.version;
   yield latest;
  }
  const entries=token===null?await this.readPublicAtom(repository,nextBudget()):await this.readApi(path,token,false,nextBudget());
  const byVersion=new Map<string,ReleaseListing>();
  for(const entry of entries){
   const version=releaseTag(entry?.tag_name)?.replace(/^v/,'');
   if(!version||entry.draft===true||byVersion.has(version))continue;
   if(stable&&(entry.prerelease===true||version.includes('-')))continue;
   if(head&&compareReleaseVersions(version,head)>=0)continue;
   byVersion.set(version,entry);
  }
  let checked=head?1:0;
  for(const version of [...byVersion.keys()].sort((a,b)=>compareReleaseVersions(b,a))){
   if(checked>=MAX_PROBE_RELEASES||(checked>0&&compareReleaseVersions(version,current)<=0))break;
   const entry=byVersion.get(version)!;
   checked++;
   yield token===null?webRelease(repository,String(entry.tag_name)):this.apiRelease(entry,stable);
  }
 }
 private async readApi(path:string,token:string,latest:boolean,budgets:ReleaseFetchBudgets):Promise<ReleaseListing[]>{
  const url=GITHUB_API_ORIGIN+'/repos'+path+'/releases'+(latest?'/latest':'?per_page=30');
  return this.request(url,{headers:this.headers(token,'application/vnd.github+json'),method:'GET'},budgets.metadataTimeoutMs,async response=>{
   this.ensureOk(response);
   const text=await this.readText(response,budgets.metadataBytes);
   let payload;
   try{payload=JSON.parse(text);}catch{throw new FetchFailure('FETCH_ASSET_MISSING','the release source returned no readable JSON');}
   if(latest){
    if(!payload||typeof payload!=='object'||Array.isArray(payload))throw new FetchFailure('FETCH_ASSET_MISSING','the release source returned no release object');
    return [payload];
   }
   if(!Array.isArray(payload))throw new FetchFailure('FETCH_ASSET_MISSING','the release source returned no release list');
   return payload;
  });
 }
 private apiRelease(release:ReleaseListing,stable:boolean):SelectedRelease{
  if(release.draft===true||(stable&&release.prerelease===true))throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH','the release is ineligible for the configured channel');
  const assets=(Array.isArray(release.assets)?release.assets:[]).filter((entry):entry is {name?:unknown;url?:unknown;digest?:unknown}=>entry!==null&&typeof entry==='object');
  const archives=assets.filter(asset=>typeof asset.name==='string'&&ARCHIVE_NAME.test(asset.name));
  if(archives.length!==1)throw new FetchFailure('FETCH_ASSET_MISSING','the release carries '+archives.length+' Suite archives; exactly one is required');
  const sums=assets.find(asset=>asset.name===SUMS_ASSET);
  if(sums===undefined)throw new FetchFailure('FETCH_ASSET_MISSING','the release carries no '+SUMS_ASSET+' asset');
  const archive=archives[0];
  const tag=typeof release.tag_name==='string'?release.tag_name.trim():'';
  const archiveName=String(archive.name),version=ARCHIVE_NAME.exec(archiveName)![1];
  if(stable&&version.includes('-'))throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH','the stable release names a prerelease archive');
  if(tag.replace(/^v/,'')!==version)throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH','the release tag and archive version disagree');
  const manifest=assets.find(asset=>asset.name==='manifest.json');
  return {
   version,archiveName,manifestUrl:manifest?this.assetUrl(manifest.url):null,
   // The asset URL must live on the API origin: a release JSON can never point this fetcher at another
   // host, so a bearer token can never be carried to a third party by a crafted asset entry.
   archiveUrl:this.assetUrl(archive.url),
   archiveDigest:typeof archive.digest==='string'&&archive.digest.startsWith('sha256:')?archive.digest.slice('sha256:'.length).trim():null,
   sumsUrl:this.assetUrl(sums.url),
  };
 }

 private assetUrl(value:unknown):string{
  if(typeof value!=='string')throw new FetchFailure('FETCH_ASSET_MISSING','a release asset carries no URL');
  let url:URL;
  try{url=new URL(value);}
  catch{throw new FetchFailure('FETCH_ASSET_MISSING','a release asset URL is not a URL');}
  if(url.origin!==GITHUB_API_ORIGIN||url.username!==''||url.password!=='')throw new FetchFailure('FETCH_ASSET_MISSING','a release asset URL is not served by '+GITHUB_API_HOST);
  return url.toString();
 }

 private ensureOk(response:Response):void{
  if(response.ok)return;
  if(response.status===429||(response.status===403&&(response.headers.get('x-ratelimit-remaining')==='0'||response.headers.has('retry-after'))))throw new FetchFailure('FETCH_RATE_LIMITED','the release source rate-limited the request with HTTP '+response.status);
  if(response.status===401||response.status===403)throw new FetchFailure('FETCH_TOKEN_MISSING','the release source refused the request with HTTP '+response.status+'; a private repository needs a resolvable credential reference');
  if(response.status===404)throw new FetchFailure('FETCH_ASSET_MISSING','the release source answered HTTP 404: no such repository, release or asset');
  throw new FetchFailure('FETCH_NETWORK_UNREACHABLE','the release source answered HTTP '+response.status);
 }

 /** One deadline for a whole request (headers and body): the timer stays armed while the body is consumed,
  * so a stalled body cannot outlive the budget, and the caller's lifetime keeps abort precedence. */
 private async timed<T>(timeoutMs:number,work:(signal:AbortSignal,fail:()=>FetchFailure)=>Promise<T>,caller?:AbortSignal):Promise<T>{
  const timeout=new AbortController();
  const timer=setTimeout(()=>timeout.abort(),timeoutMs);
  timer.unref?.();
  const lifetime=this.options.lifetime;
  const signal=AbortSignal.any([timeout.signal,...(lifetime?[lifetime]:[]),...(caller?[caller]:[])]);
  const fail=():FetchFailure=>lifetime?.aborted===true||caller?.aborted===true
   ?new FetchFailure('FETCH_ABORTED','the release check was cancelled')
   :timeout.signal.aborted?new FetchFailure('FETCH_NETWORK_UNREACHABLE','the release request timed out after '+timeoutMs+' ms'):new FetchFailure('FETCH_ABORTED','the release request was cancelled');
  try{
   if(signal.aborted)throw fail();
   return await work(signal,fail);
  }catch(error){
   if(error instanceof FetchFailure)throw error;
   if(signal.aborted)throw fail();
   throw new FetchFailure('FETCH_NETWORK_UNREACHABLE','the release source is unreachable ('+String((error as Error)?.message??error)+')');
  }finally{clearTimeout(timer);}
 }
 private async fetchOnce(signal:AbortSignal,fail:()=>FetchFailure,url:string,init:RequestInit):Promise<Response>{
  const fetchImpl=this.options.fetch??((target:string,settings:RequestInit)=>fetch(target,settings));
  try{return await fetchImpl(url,{...init,signal});}
  catch(error){
   if(signal.aborted)throw fail();
   throw new FetchFailure('FETCH_NETWORK_UNREACHABLE','the release source is unreachable ('+String((error as Error)?.message??error)+')');
  }
 }
 /** No metadata redirects are followed. Only the stable route reads a manual Location. */
 private async request<T>(url:string,init:RequestInit,timeoutMs:number,consume:(response:Response)=>Promise<T>):Promise<T>{
  return this.timed(timeoutMs,async (signal,fail)=>consume(await this.fetchOnce(signal,fail,url,{redirect:'error',...init})));
 }
 /** Asset bodies: follow hops by hand, HTTPS only, host allowlist, and drop the bearer token the
  * moment a hop leaves the current origin. The final chain is logged as a developer diagnostic with every
  * URL reduced to scheme+host+path, so a signed query string never reaches a log. */
 private async assetRequest<T>(token:string|null,url:string,timeoutMs:number,consume:(response:Response)=>Promise<T>,caller?:AbortSignal):Promise<T>{
  return this.timed(timeoutMs,async (signal,fail)=>{
   let current=url,authorization=token,hops=0;
   const chain:string[]=[];
   for(;;){
    const headers=this.headers(authorization,'application/octet-stream');
    const response=await this.fetchOnce(signal,fail,current,{headers,method:'GET',redirect:'manual'});
    chain.push(describeUrl(current));
    if(!isRedirect(response.status)){
     if(chain.length>1)this.options.logger?.('SUITE_RELEASE_FETCH_REDIRECT',{hops:chain.length-1,chain});
     return consume(response);
    }
    const location=response.headers.get('location');
    await response.body?.cancel();
    if(hops>=MAX_REDIRECT_HOPS)throw new FetchFailure('FETCH_REDIRECT_REFUSED','the release asset exceeded '+MAX_REDIRECT_HOPS+' redirects: '+chain.join(' -> '));
    if(location===null)throw new FetchFailure('FETCH_REDIRECT_REFUSED','the release asset answered HTTP '+response.status+' without a Location: '+chain.join(' -> '));
    let next:URL;
    try{next=new URL(location,current);}
    catch{throw new FetchFailure('FETCH_REDIRECT_REFUSED','the release asset redirect is not a URL: '+chain.join(' -> '));}
    if(next.protocol!=='https:')throw new FetchFailure('FETCH_REDIRECT_REFUSED','the release asset redirect is not HTTPS: '+describeUrl(next.toString()));
    if(!REDIRECT_HOSTS.has(next.host)||next.username||next.password||(token===null&&next.host===GITHUB_API_HOST))throw new FetchFailure('FETCH_REDIRECT_REFUSED','the release asset redirect left the allowlist: '+describeUrl(next.toString()));
    // The token belongs to the API origin only: any hop to another origin continues without it.
    if(next.origin!==new URL(current).origin)authorization=null;
    current=next.toString();
    hops+=1;
   }
  },caller);
 }

 private async readText(response:Response,cap:number):Promise<string>{
  const bytes=await this.readBytes(response,cap,'metadata');
  return Buffer.from(bytes).toString('utf8');
 }
 private async readBytes(response:Response,cap:number,budget:'metadata'|'checksum'):Promise<Uint8Array>{
  if(!response.body)throw new FetchFailure('FETCH_ASSET_MISSING','the release source returned an empty body');
  const reader=response.body.getReader();
  const chunks:Uint8Array[]=[];
  let size=0;
  try{
   for(;;){
    const {done,value}=await reader.read();
    if(done)break;
    if(value===undefined)continue;
    size+=value.byteLength;
    if(size>cap)throw new FetchFailure('FETCH_ASSET_MISSING','the '+budget+' response exceeds the '+cap+'-byte budget');
    chunks.push(value);
   }
  }finally{
   await reader.cancel().catch(()=>undefined);
   reader.releaseLock();
  }
  return Buffer.concat(chunks);
 }

 private async downloadText(token:string|null,url:string,cap:number,timeoutMs:number,signal?:AbortSignal):Promise<string>{
  return this.assetRequest(token,url,timeoutMs,async response=>{
   this.ensureOk(response);
   return this.readText(response,cap);
  },signal);
 }

 private async downloadFile(token:string|null,url:string,path:string,cap:number,timeoutMs:number,signal?:AbortSignal):Promise<void>{
  await this.assetRequest(token,url,timeoutMs,async response=>{
   this.ensureOk(response);
   if(!response.body)throw new FetchFailure('FETCH_ASSET_MISSING','the release asset has no body');
   const reader=response.body.getReader();
   const handle=await open(path,'wx',0o600);
   let size=0;
   try{
    for(;;){
     const {done,value}=await reader.read();
     if(done)break;
     if(value===undefined)continue;
     size+=value.byteLength;
     // An asset above the budget is not an acceptable asset at all; with a closed code table (ADR-068 D3)
     // that reads as "the release carries no usable asset", never as a checksum opinion about bytes we
     // refused to hold.
     if(size>cap)throw new FetchFailure('FETCH_ASSET_MISSING','the release asset exceeds the '+cap+'-byte download budget');
     await handle.write(value);
    }
   }catch(error){
    await reader.cancel().catch(()=>undefined);
    throw error;
   }finally{await handle.close();}
  },signal);
 }

 /** Hash what is on disk. The streamed chunks are never hashed: the bytes that count are the bytes that
  * were written, and the install path will read those same bytes again. */
 private async digestOfFile(path:string,cap:number):Promise<string>{
  const handle=await open(path,'r');
  const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);
  let total=0;
  try{
   for(;;){
    const {bytesRead}=await handle.read(buffer,0,buffer.length,null);
    if(bytesRead===0)break;
    total+=bytesRead;
    if(total>cap)throw new FetchFailure('FETCH_ASSET_MISSING','the landed archive exceeds the '+cap+'-byte budget');
    hash.update(buffer.subarray(0,bytesRead));
   }
  }finally{await handle.close();}
  return hash.digest('hex');
 }
}

/** Translate one candidate-check refusal into the fetch code table. Runtime-gate codes pass through
 * unchanged (ADR-068 D3): the fetcher has no second opinion about compatibility. */
export function mapCandidateCode(declared:string|undefined):string{
 if(declared===undefined||declared==='')return 'FETCH_COMPONENT_MANIFEST_MISMATCH';
 if(declared==='UPGRADE_NOT_NEWER')return 'FETCH_VERSION_STALE';
 if(declared.startsWith('UPGRADE_RUNTIME_'))return declared;
 if(declared==='UPGRADE_SUITE_NAME_MISMATCH'||declared==='UPGRADE_SUITE_VERSION_MISSING'||declared==='UPGRADE_SUITE_MANIFEST_MISSING'||declared.startsWith('UPGRADE_COMPONENT'))return 'FETCH_COMPONENT_MANIFEST_MISMATCH';
 if(declared==='UPGRADE_CANDIDATE_INVALID'||declared==='UPGRADE_NOT_A_CANDIDATE'||declared==='UPGRADE_CANDIDATE_ALIAS')return 'FETCH_COMPONENT_MANIFEST_MISMATCH';
 // Everything left is about the bytes and their record: a missing checksum, an unlisted archive, byte or
 // record drift, or an archive the reader cannot parse.
 return 'FETCH_CHECKSUM_MISMATCH';
}
// The repository and tag are consumed as data, never followed as a caller-selected target.
function resolveLink(location:string|null,documentUrl:string):URL|null{
 if(!location)return null;
 try{return new URL(location,documentUrl);}catch{return null;}
}
function repositoryTag(url:URL|null,repository:string):string|null{
 const base=new URL(repository);
 if(!url||url.origin!==base.origin||url.username||url.password||url.search||url.hash)return null;
 const prefix=base.pathname+'/releases/tag/';
 if(!url.pathname.toLowerCase().startsWith(prefix.toLowerCase()))return null;
 return releaseTag(url.pathname.slice(prefix.length));
}
function releaseTag(tag:unknown):string|null{
 if(typeof tag!=='string')return null;
 const match=/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([A-Za-z0-9.-]+))?$/.exec(tag);
 if(!match||match[1]?.split('.').some(id=>!id||/^0\d+$/.test(id)))return null;
 return tag;
}
function webRelease(repository:string,tag:string):SelectedRelease{
 const version=tag.replace(/^v/,''),archiveName='omnisurge-dsh-suite-'+version+'.tgz',base=repository+'/releases/download/'+tag+'/';
 return {version,archiveName,archiveUrl:base+archiveName,archiveDigest:null,sumsUrl:base+SUMS_ASSET,manifestUrl:base+'manifest.json'};
}
function isRedirect(status:number):boolean{return status===301||status===302||status===303||status===307||status===308;}
function parseSumsOrRefuse(text:string):Map<string,string>{
 try{return parseSums(text);}
 catch(error){throw new FetchFailure('FETCH_CHECKSUM_MISMATCH',String((error as Error)?.message??error));}
}
function compareReleaseVersions(left:string,right:string):number{
 try{return compareVersions(left,right);}
 catch(error){throw new FetchFailure('FETCH_COMPONENT_MANIFEST_MISMATCH',String((error as Error)?.message??error));}
}
