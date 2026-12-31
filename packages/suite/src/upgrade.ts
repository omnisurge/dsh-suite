import {createHash} from 'node:crypto';
import {mkdir,readFile,readdir,realpath,rm,stat} from 'node:fs/promises';
import {basename,isAbsolute,join} from 'node:path';
import {readTarGz} from './tar.js';
import {validateReleaseComponentManifest} from './components.js';
import type {BlockedRelease,ComponentDefinition,UpgradeCandidate,UpgradeInstallRecord,UpgradeResult,UpgradeStatus} from './types.js';
// ADR-068: the fetcher's outcome and the facts the canonical candidate check returns to it. Type-only: the
// fetcher imports this module's value exports (the version comparison and the checksum parser), so the two
// modules stay one dependency direction at runtime.
import type {ReleaseFetchOutcome,ReleaseInspection,ReleaseProbeOutcome,ReleaseDownloadCandidate} from './github-release.js';
import type {UpdateSource} from './config.js';

export const SUITE_PACKAGE='@omnisurge/dsh-suite';
/** Official pnpm refuses a profile whose node_modules was linked from another store major. The code is
 * stable in pnpm's output; the sentence is the fallback when the log is translated. This is a profile
 * fact, not a Suite failure: the bytes never changed, and only the official installer may repair them
 * (AGENTS 1.7), so the page names the fact and the next step instead of pretending it can rewrite them. */
const PROFILE_STORE_MISMATCH=/ERR_PNPM_UNEXPECTED_STORE|Unexpected store location/;
const installFailureCode=(installed:{code:string|null;diagnostic:string|null}):string=>PROFILE_STORE_MISMATCH.test([installed.code,installed.diagnostic].filter(Boolean).join('\n'))?'UPGRADE_PROFILE_STORE_MISMATCH':'UPGRADE_SUITE_INCOMPLETE';
export interface UpgradeDeps {
 /** Configured release directory, or an empty string when the profile must not self-upgrade. */
 releaseDirectory:()=>string;
 /** The running Suite's own manifest, for its version. */
 currentManifest:()=>Promise<{version:string;peers?:Record<string,string>}>;
 /** Official package transaction for the Suite itself; this module never writes a profile manifest. */
 installSuite:(archivePath:string,signal:AbortSignal)=>Promise<{application:string;changed:boolean;code:string|null;diagnostic:string|null}>;
 /** Owned scratch area for extracting the candidate's component archives before preparation. */
 scratch:()=>Promise<string>;
 /** The running DSH release, as the page observed it in its boot manifest (ADR-040). Empty when no page has
  * asserted it yet in this process: an unknown runtime is refused rather than assumed compatible. */
 runtimeVersion?:()=>string;
 /** Version the profile actually holds right now, read from disk (ADR-047 D3). The install call's own
  * outcome is never the authority for whether the bytes landed; a fixture without a profile omits this. */
 installedVersion?:()=>Promise<string|null>;
 /** ADR-137: exactly one root is active; source-less local fixtures keep using the configured shelf. */
 fetchedDirectory?:()=>string|null;
 source?:()=>UpdateSource;
 sourceKind?:()=>'local'|'github';
 devUpdateUnlocked?:()=>boolean;
 probeRelease?:(request:{currentVersion:string;runtimeVersion:string})=>Promise<ReleaseProbeOutcome>;
 downloadRelease?:(candidate:ReleaseDownloadCandidate,signal:AbortSignal)=>Promise<ReleaseFetchOutcome>;
 /** Legacy one-step check, only used by callers without the two-stage fetcher. */
 fetchRelease?:(request:{currentVersion:string})=>Promise<ReleaseFetchOutcome>;
 /** ADR-079: where the durable install record lives, implemented by the Host with the profile's own atomic
  * writer. Absent in fixtures without a profile: the record then does not exist and the reply stays the only
  * witness — which is exactly the limitation this dependency removes in production. */
 installRecord?:{read:()=>Promise<UpgradeInstallRecord|null>;write:(record:UpgradeInstallRecord)=>Promise<void>};
}
interface VerifiedComponent {definition:ComponentDefinition;}
interface VerifiedCandidate {
 version:string;filename:string;directory:string;suitePath:string;suiteSha256:string;suiteBytes:number;components:VerifiedComponent[];verifiedRuntimes:string[];
}
interface DiscoveryContext {sourceKey:string|null;runtime:string;}
interface DiscoveryCache extends DiscoveryContext {
 key:string;
 entries:Map<string,{layout:string;archive:string;candidate:VerifiedCandidate}>;
}
const fileStamp=async(path:string):Promise<string>=>{
 const {mtimeMs,ctimeMs,size,mode,dev,ino}=await stat(path);
 return JSON.stringify([mtimeMs,ctimeMs,size,mode,dev,ino]);
};
async function layoutStamp(root:string):Promise<string|null>{
 try{
  return JSON.stringify(await Promise.all([
   fileStamp(root),fileStamp(join(root,'SHA256SUMS')),
   fileStamp(join(root,'manifest.json')).catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return null;throw error;}),
  ]));
 }catch{return null;} // A failed metadata lookup disables reuse; verify() still owns the refusal and its precedence.
}
const sha256=(bytes:Uint8Array):string=>createHash('sha256').update(bytes).digest('hex');

export const updateSourceKey=(source:UpdateSource):string=>JSON.stringify([source.kind,source.owner.toLowerCase(),source.repo.toLowerCase(),source.channel,source.credentialRef]);
export function matchesReleaseRepository(recorded:unknown,source:UpdateSource):boolean{
 if(recorded===undefined)return true; // Legacy fetched fixture without provenance.
 const origin=recorded as Partial<UpdateSource>|null;
 return origin?.kind==='github'&&typeof origin.owner==='string'&&typeof origin.repo==='string'&&origin.owner.toLowerCase()===source.owner.toLowerCase()&&origin.repo.toLowerCase()===source.repo.toLowerCase();
}
// Package manifests carry {version} entries; release records carry strings. A present but unreadable
// declaration never falls back to the legacy single target (ADR-040).
export function verifiedRuntimes(field:unknown,targetDsh?:unknown):string[]{
 const entries=field===undefined&&typeof targetDsh==='string'?[targetDsh]:Array.isArray(field)?field:[];
 return entries.map(entry=>typeof entry==='string'?entry:entry?.version).filter((value):value is string=>typeof value==='string').map(value=>value.trim()).filter(Boolean);
}
export class UnverifiedRuntimeError extends Error {
 readonly blockedRelease?:BlockedRelease;
 constructor(versions:string[],running:string,version?:string){
  super('UPGRADE_RUNTIME_UNVERIFIED: '+running+' is not one of '+versions.join(', '));
  if(version&&VERSION.test(version)&&versions.every(item=>VERSION.test(item))){
   this.blockedRelease={version,runtimeVersion:running,verifiedRuntimes:[...new Set(versions)]};
  }
 }
}
export function assertVerifiedRuntime(versions:string[],runtime:string,version?:string):void{
 if(versions.length===0)throw Error('UPGRADE_RUNTIME_UNDECLARED');
 const running=runtime.trim();
 if(!VERSION.test(running))throw Error('UPGRADE_RUNTIME_UNKNOWN');
 if(!versions.includes(running))throw new UnverifiedRuntimeError(versions,running,version);
}
const VERSION=/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Compare two x.y.z[-pre] versions. Numeric identifiers compare numerically, a release outranks its
 * own prereleases, and anything unparsable is refused instead of guessed. */
export function compareVersions(left:string,right:string):number{
 const parse=(value:string)=>{
  const match=VERSION.exec(value);
  if(!match)throw Error('VERSION_INVALID: '+value);
  return {core:[Number(match[1]),Number(match[2]),Number(match[3])],pre:match[4]?match[4].split('.'):null};
 };
 const a=parse(left),b=parse(right);
 for(let index=0;index<3;index+=1)if(a.core[index]!==b.core[index])return a.core[index]<b.core[index]?-1:1;
 if(a.pre===null&&b.pre===null)return 0;
 if(a.pre===null)return 1;
 if(b.pre===null)return -1;
 for(let index=0;index<Math.max(a.pre.length,b.pre.length);index+=1){
  const left=a.pre[index],right=b.pre[index];
  if(left===undefined)return -1;
  if(right===undefined)return 1;
  if(left===right)continue;
  const numeric=/^\d+$/.test(left)&&/^\d+$/.test(right);
  if(numeric)return Number(left)<Number(right)?-1:1;
  if(/^\d+$/.test(left))return -1;
  if(/^\d+$/.test(right))return 1;
  return left<right?-1:1;
 }
 return 0;
}
const STRICT_SEMVER=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const PARTIAL_SEMVER=/^(0|[1-9]\d*)(?:\.(0|[1-9]\d*|x|X|\*))?(?:\.(0|[1-9]\d*|x|X|\*))?$/;
const isWild=(value:string|undefined):boolean=>value===undefined||value==='x'||value==='X'||value==='*';
/** Evaluate a semver peer range against a running x.y.z[-pre] runtime with prerelease inclusion
 * (matching DSH's own admission semantics). Empty or unparseable ranges fail closed. */
export function satisfiesPeerRange(runtime:string,range:unknown):boolean{
 if(!STRICT_SEMVER.test(runtime)||typeof range!=='string')return false;
 const trimmed=range.trim();
 if(!trimmed)return false;
 const clauses=trimmed.split('||');
 let matched=false;
 for(const clause of clauses){
  const rawClause=clause.trim();
  if(!rawClause)return false;
  const hyphen=/^(\S+)\s+-\s+(\S+)$/.exec(rawClause);
  let tokens:string[];
  if(hyphen){
   const [,lo,hi]=hyphen;
   const expandBound=(bound:string,upper:boolean):string|null=>{
    if(STRICT_SEMVER.test(bound))return (upper?'<=':'>=')+bound;
    const p=PARTIAL_SEMVER.exec(bound);
    if(!p)return null;
    const major=Number(p[1]);
    if(isWild(p[2])){if(!isWild(p[3]))return null;return upper?`<${major+1}.0.0-0`:`>=${major}.0.0-0`;}
    const minor=Number(p[2]);
    if(isWild(p[3]))return upper?`<${major}.${minor+1}.0-0`:`>=${major}.${minor}.0-0`;
    return (upper?'<=':'>=')+`${major}.${minor}.${Number(p[3])}`;
   };
   const loTok=expandBound(lo!,false),hiTok=expandBound(hi!,true);
   if(!loTok||!hiTok)return false;
   tokens=[loTok,hiTok];
  }else{
   const normalized=rawClause.replace(/(>=|<=|>|<|=|\^|~)\s+/g,'$1');
   tokens=normalized.split(/\s+/).filter(Boolean);
  }
  if(tokens.length===0)return false;
  let clauseMatches=true;
  for(const token of tokens){
   if(token==='*'||token==='x'||token==='X')continue;
   const match=/^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
   if(!match)return false;
   const op=match[1]??'=',target=match[2]!;
   const parsed=STRICT_SEMVER.exec(target);
   let ok=false;
   if(!parsed){
    const partial=op==='='?PARTIAL_SEMVER.exec(target):null;
    if(!partial)return false;
    const major=Number(partial[1]);
    if(isWild(partial[2])){
     if(!isWild(partial[3]))return false;
     ok=compareVersions(runtime,`${major}.0.0-0`)>=0&&compareVersions(runtime,`${major+1}.0.0-0`)<0;
    }else if(isWild(partial[3])){
     const minor=Number(partial[2]);
     ok=compareVersions(runtime,`${major}.${minor}.0-0`)>=0&&compareVersions(runtime,`${major}.${minor+1}.0-0`)<0;
    }else return false;
   }else{
    const cmp=compareVersions(runtime,target);
    if(op==='=')ok=cmp===0;
    else if(op==='>=')ok=cmp>=0;
    else if(op==='>')ok=cmp>0;
    else if(op==='<=')ok=cmp<=0;
    else if(op==='<')ok=cmp<0;
    else if(op==='~')ok=cmp>=0&&compareVersions(runtime,`${Number(parsed[1])}.${Number(parsed[2])+1}.0-0`)<0;
    else{
     const major=Number(parsed[1]),minor=Number(parsed[2]),patch=Number(parsed[3]);
     const upper=major>0?`${major+1}.0.0-0`:minor>0?`0.${minor+1}.0-0`:`0.0.${patch+1}-0`;
     ok=cmp>=0&&compareVersions(runtime,upper)<0;
    }
   }
   if(!ok)clauseMatches=false;
  }
  if(clauseMatches)matched=true;
 }
 return matched;
}
/** Parse a SHA256SUMS file: one `<64hex>  <filename>` line per artifact, binary-mode markers allowed. */
export function parseSums(text:string):Map<string,string>{
 const sums=new Map<string,string>();
 for(const raw of text.split('\n')){
  const line=raw.trim();if(!line)continue;
  const match=/^([a-f0-9]{64})\s+\*?(.+)$/.exec(line);
  if(!match)throw Error('SUM_LINE_INVALID: '+line.slice(0,80));
  sums.set(match[2].trim(),match[1]);
 }
 return sums;
}

/** Discovery and the one authorized batch that replaces the Suite and every declared component.
 * Candidates are read-only verified against their own SHA256SUMS plus the fixed manifest they carry;
 * a downgrade, an unlisted archive, a foreign package or a differently pinned runtime is refused. */
export class SuiteUpgrade {
 constructor(private readonly deps:UpgradeDeps,private readonly mode:()=>Promise<'release'|'source'>,private readonly logger:(message:string,detail:Record<string,unknown>)=>void){}
 private remoteProbe:(ReleaseProbeOutcome&{checkedRuntime:string})|null=null;
 private discoveryCache:DiscoveryCache|null=null;
 private channel(){
  const source=this.deps.source?.();
  const key=source?updateSourceKey(source):null;
  const runtime=this.deps.runtimeVersion?.()??'';
  if(this.remoteProbe&&(this.remoteProbe.sourceKey!==key||this.remoteProbe.checkedRuntime!==runtime))this.remoteProbe=null;
  const github=(source?.kind??this.deps.sourceKind?.()??(this.deps.fetchRelease?'github':'local'))==='github';
  const directory=github?(this.deps.fetchedDirectory?.()??''):this.deps.releaseDirectory();
  return {source,key,runtime,github,directory,probe:this.remoteProbe};
 }
 private async effectiveCurrentVersion():Promise<string|null>{
  try{return (await this.deps.currentManifest()).version;}
  catch(error){this.logger('SUITE_UPGRADE_CURRENT_UNREADABLE',{message:String(error)});}
  return this.readOnDisk();
 }
 async status():Promise<UpgradeStatus>{return this.statusCore(null);}
 /** An explicit check refreshes metadata; status/receipts never start a request. */
 async check():Promise<UpgradeStatus>{
  if((await this.mode())!=='release')return this.statusCore(null);
  const {github,directory,key,runtime}=this.channel();
  if(!github||!directory)return this.statusCore(null);
  const currentVersion=await this.effectiveCurrentVersion();
  if(currentVersion===null)return this.statusCore(null);
  if(this.deps.probeRelease){
   const probe=await this.deps.probeRelease({currentVersion,runtimeVersion:runtime});
   const active=this.channel();
   if(probe.sourceKey===key&&active.key===key&&active.runtime===runtime)this.remoteProbe={...probe,checkedRuntime:runtime};
  }else if(this.deps.fetchRelease){
   const outcome=await this.deps.fetchRelease({currentVersion});
   if(outcome.code!==null)return this.statusCore({directory,code:outcome.code,diagnostic:outcome.diagnostic});
  }
  return this.statusCore(null);
 }
 private async readOnDisk():Promise<string|null>{
  try{return this.deps.installedVersion===undefined?null:await this.deps.installedVersion();}
  catch{return null;}
 }
 private async readRecord():Promise<UpgradeInstallRecord|null>{
  try{return this.deps.installRecord===undefined?null:await this.deps.installRecord.read();}
  catch{return null;}
 }
 /** A record that cannot be written must never change the install's own outcome: it is a witness, not a step. */
 private async writeRecord(record:UpgradeInstallRecord):Promise<void>{
  try{await this.deps.installRecord?.write(record);}
  catch(error){this.logger('SUITE_UPGRADE_RECORD_UNWRITTEN',{message:String((error as Error)?.message??error),phase:record.phase,target:record.target});}
 }
 /** ADR-079: settle a record the previous process could not close. `installing` means the process was gone
  * before it could say what happened; the disk answers instead. A written/failed record is left alone. */
 private async reconcileRecord(onDisk:string|null):Promise<UpgradeInstallRecord|null>{
  const record=await this.readRecord();
  if(record===null||record.phase!=='installing')return record;
  // ADR-079 D6 (review R4): a record stamped with this process's pid belongs to an attempt that is still
  // running here. Settling it would replace a live `installing` with `interrupted` — telling every reader a
  // still-open attempt is dead, and leaving the record permanently wrong if this process then exits.
  if(typeof record.pid==='number'&&record.pid===process.pid)return record;
  const landed=onDisk!==null&&onDisk===record.target;
  const settled:UpgradeInstallRecord={...record,phase:landed?'written':'interrupted',code:landed?'SUITE_UPGRADE_RESTART_REQUIRED':'UPGRADE_RECORD_INTERRUPTED',onDisk,finishedAt:new Date().toISOString()};
  // Two readers may reconcile at once; both write the same bytes, and re-reading keeps a real transition from
  // being overwritten by a decision taken on a stale snapshot.
  const again=await this.readRecord();
  if(again!==null&&again.phase!=='installing')return again;
  await this.writeRecord(settled);
  this.logger('SUITE_UPGRADE_RECORD_RECONCILED',{target:record.target,phase:settled.phase,onDisk});
  return settled;
 }
 private async statusCore(fetchRefusal:UpgradeStatus['refusals'][number]|null):Promise<UpgradeStatus>{
  // The mode is derived from a filesystem fact, so it can only be answered asynchronously; reading it
  // without awaiting a promise is how a release install was misreported as a source checkout.
  let mode:'release'|'source'='release';
  try{mode=await this.mode();}catch(error){this.logger('SUITE_UPGRADE_MODE_UNREADABLE',{message:String(error)});}
  const {directory,github,source,key,probe,runtime}=this.channel();
  // The loaded package may have been replaced on disk while this Host is still the old generation. Its
  // packageRoot can briefly point at bytes the installer has already moved; that must not hide the durable
  // install record. Fall back to the profile's installed version, which is exactly the fact the record
  // reconciles against.
  let currentManifest:Awaited<ReturnType<UpgradeDeps['currentManifest']>>|null=null;
  try{currentManifest=await this.deps.currentManifest();}catch(error){this.logger('SUITE_UPGRADE_CURRENT_UNREADABLE',{message:String(error)});}
  const currentVersion=currentManifest?.version??null;
  const onDisk=await this.readOnDisk();
  // ADR-079: reading status is also the reconciliation point. An `installing` record left behind by a
  // process that died mid-transaction is settled against the disk here, so no reader ever sees a forever-
  // pending attempt. The write only happens on a phase transition, so polling status is not a write path.
  const lastInstall=await this.reconcileRecord(onDisk);
  // currentVersion stays the *running* version. An unreadable old package means "running version unknown",
  // not "runs the bytes now on disk": the Client decides "installed, restart required" from lastInstall,
  // and conflating the two would make the restart banner disappear before the app actually restarts.
  const base={mode,currentVersion:currentVersion??'',onDiskVersion:onDisk,releaseDirectory:directory,lastInstall,devUpdateUnlocked:this.deps.devUpdateUnlocked?.()??false};
  if(currentVersion===null&&onDisk===null)return {...base,latest:null,refusals:[{directory,code:'UPGRADE_CURRENT_UNREADABLE',diagnostic:'the current Suite manifest and the profile-installed version are both unreadable'}],canUpgrade:false};
  // Candidate discovery compares against what the profile will load, so the disk is the right proxy here.
  const effectiveVersion=currentVersion??onDisk!;
  // A source-linked Host installs nothing from the release directory, but an empty answer hides the reason:
  // the page must be able to say why no candidate is in play, including when the Host and the page disagree
  // about whether a source is linked at all.
  if(mode!=='release')return {...base,latest:null,refusals:[{directory,code:'UPGRADE_SOURCE_MODE',diagnostic:'this Host reports a linked source tree, so release candidates are not installable from here'}],canUpgrade:false};
  if(!directory&&github)return {...base,latest:null,refusals:[],canUpgrade:false};
  if(!isAbsolute(directory))return {...base,latest:null,refusals:[{directory,code:'UPGRADE_DIRECTORY_INVALID',diagnostic:'the release directory must be an absolute path'}],canUpgrade:false};
  const context={sourceKey:key,runtime};
  const {candidates,refusals}=await this.discover(directory,effectiveVersion,github,source,context);
  if(probe?.state==='refused'||(probe?.state==='available'&&probe.blockedRelease)){
   const {blockedRelease}=probe;
   const {code,diagnostic}=probe.state==='refused'?probe:{code:'UPGRADE_RUNTIME_UNVERIFIED',diagnostic:null};
   if(!blockedRelease||(blockedRelease.runtimeVersion===context.runtime&&compareVersions(blockedRelease.version,effectiveVersion)>0)){
    refusals.unshift({directory,code,diagnostic,...(blockedRelease&&{blockedRelease})});
   }
  }
  if(fetchRefusal!==null)refusals.push(fetchRefusal);
  const disk=candidates[0];
  const remote=this.unstaged(probe,disk,effectiveVersion);
  let latest=disk?this.wire(disk):null;
  if(remote){
   // Only these facts are wire-safe. The probe's request URLs and credential reference stay on the Host.
   const {version,filename,directory,suiteSha256,suiteBytes}=remote;
   latest={version,filename,directory,suiteSha256,suiteBytes,components:[],staged:false};
  }
  return {...base,latest,refusals,canUpgrade:latest!==null,upToDate:latest===null&&probe?.state==='up-to-date'};
 }
 private unstaged(probe:ReleaseProbeOutcome|null,disk:VerifiedCandidate|undefined,currentVersion:string):ReleaseDownloadCandidate|null{
  if(probe?.state!=='available')return null;
  const remote=probe.candidate;
  if(compareVersions(remote.version,currentVersion)<=0)return null;
  return !disk||compareVersions(remote.version,disk.version)>0||(remote.version===disk.version&&remote.suiteSha256!==disk.suiteSha256)?remote:null;
 }
 private wire(candidate:VerifiedCandidate):UpgradeCandidate{
  return {version:candidate.version,filename:candidate.filename,directory:candidate.directory,suiteSha256:candidate.suiteSha256,suiteBytes:candidate.suiteBytes,components:candidate.components.map(component=>({id:component.definition.id,module:component.definition.module,rowId:component.definition.rowId}))};
 }
 /** Status can reuse successful validations for the active discovery context. The authorized batch
  * omits that context and always runs the full verifier, including after a download (ADR-140). */
 private async discover(directory:string,currentVersion:string,github:boolean,source?:UpdateSource,context?:DiscoveryContext){
  let cache:DiscoveryCache|undefined;
  if(context){
   const key=JSON.stringify([directory,github,context.sourceKey,currentVersion,context.runtime]);
   cache=this.discoveryCache?.key===key?this.discoveryCache:{...context,key,entries:new Map()};
   this.discoveryCache=cache;
  }
  const candidates:VerifiedCandidate[]=[],refusals:UpgradeStatus['refusals']=[];
  let entries;
  try{entries=await readdir(directory,{withFileTypes:true});}
  catch(error){
   if(!github||(error as NodeJS.ErrnoException).code!=='ENOENT')refusals.push({directory,code:'UPGRADE_DIRECTORY_UNREADABLE',diagnostic:String(error)});
   cache?.entries.clear();
   return {candidates,refusals};
  }
  const paths=entries.filter(entry=>entry.isDirectory()&&!entry.name.startsWith('.')).map(entry=>join(directory,entry.name));
  if(cache){
   const present=new Set(paths);
   for(const path of cache.entries.keys())if(!present.has(path))cache.entries.delete(path);
  }
  for(const path of paths){
   try{
    const candidate=await this.verify(path,currentVersion,source,cache);
    if(candidate)candidates.push(candidate);
   }catch(error){
    const failure=error as {code?:string;message?:string};
    // Only the Suite's own codes are control-plane facts a page may render. A filesystem errno is evidence
    // for the technical view, never the reason a user is shown: `ENOENT` says nothing about their Suite.
    const declaredCode=/^UPGRADE_[A-Z0-9_]+$/.test(String(failure.code??''))?String(failure.code):undefined;
    const code=declaredCode??/^UPGRADE_[A-Z0-9_]+/.exec(String(failure.message??''))?.[0]??'UPGRADE_CANDIDATE_INVALID';
    const blockedRelease=error instanceof UnverifiedRuntimeError?error.blockedRelease:undefined;
    refusals.push({directory:path,code,diagnostic:String(failure.message??error),...(blockedRelease&&{blockedRelease})});
   }
  }
  candidates.sort((left,right)=>compareVersions(right.version,left.version));
  // The first runtime refusal drives the summary. Directory order is not version order.
  refusals.sort((left,right)=>{
   const a=left.blockedRelease,b=right.blockedRelease;
   return a&&b?compareVersions(b.version,a.version):a?-1:b?1:0;
  });
  return {candidates,refusals};
 }
 /** Verify one candidate directory against its own records and the fixed manifest it carries. */
 private verify(directory:string,currentVersion:string):Promise<VerifiedCandidate>;
 private verify(directory:string,currentVersion:string,source:UpdateSource|undefined,cache?:DiscoveryCache):Promise<VerifiedCandidate|null>;
 private async verify(directory:string,currentVersion:string,source?:UpdateSource,cache?:DiscoveryCache):Promise<VerifiedCandidate|null>{
  const root=await realpath(directory);
  if(await realpath(directory)!==root)throw Error('UPGRADE_CANDIDATE_ALIAS');
  const layout=cache?await layoutStamp(root):null;
  const prior=cache?.entries.get(directory);
  if(prior?.candidate.directory===root&&prior.layout===layout&&await fileStamp(prior.candidate.suitePath).catch(()=>null)===prior.archive)return prior.candidate;
  cache?.entries.delete(directory);
  // Screen provenance and a readable version hint before opening checksums or an archive.
  const names=await readdir(root);
  const archiveName=names.find(name=>/^omnisurge-dsh-suite-.+\.tgz$/.test(name));
  const hasRecord=names.includes('manifest.json');
  let record=null,recordError:unknown;
  if(hasRecord){
   try{record=JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));}
   catch(error){recordError=error;} // A version evident from the path is judged before a broken record.
  }
  if(source?.kind==='github'&&!matchesReleaseRepository(record?.source,source))return null;
  const packages=record?.packages;
  const declared=Array.isArray(packages)?packages.find(item=>item?.name===SUITE_PACKAGE):undefined;
  const filename=typeof declared?.filename==='string'?declared.filename:archiveName;
  const hint=[archiveName?.slice('omnisurge-dsh-suite-'.length,-4),basename(root),declared?.version,record?.version,filename?.match(/^omnisurge-dsh-suite-(.+)\.tgz$/)?.[1]].find((value):value is string=>typeof value==='string'&&VERSION.test(value));
  const stable=source?.kind==='github'&&source.channel==='stable';
  if(hint!==undefined){
   if(stable&&hint.includes('-'))return null;
   if(compareVersions(hint,currentVersion)<=0)throw Error('UPGRADE_NOT_NEWER');
  }
  if(recordError!==undefined)throw recordError;
  if(hasRecord&&(!record||typeof record!=='object'||Array.isArray(record)||(packages!==undefined&&!Array.isArray(packages))))throw Error('UPGRADE_CANDIDATE_INVALID');
  if(!hasRecord&&archiveName===undefined)throw Error('UPGRADE_NOT_A_CANDIDATE');
  const sumsBytes=await readFile(join(root,'SHA256SUMS'),'utf8').catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT'||error.code==='EISDIR')return null;throw error;});
  if(sumsBytes===null)throw Error('UPGRADE_SUMS_MISSING');
  const sums=parseSums(sumsBytes);
  if(typeof filename!=='string'||filename.includes('/'))throw Error('UPGRADE_SUITE_ARCHIVE_MISSING');
  const expected=sums.get(filename);
  if(!expected)throw Error('UPGRADE_SUITE_NOT_IN_SUMS');
  const suitePath=join(root,filename);
  const archive=layout===null?null:await fileStamp(suitePath).catch(()=>null);
  const bytes=await readFile(suitePath);
  const digest=sha256(bytes);
  if(digest!==expected)throw Error('UPGRADE_SUITE_BYTE_DRIFT');
  if(declared!==undefined&&(declared.sha256!==digest||declared.bytes!==bytes.length))throw Error('UPGRADE_SUITE_RECORD_DRIFT');
  const files=new Map(readTarGz(bytes).filter(entry=>entry.type==='file').map(entry=>[entry.name,entry.bytes]));
  const manifestBytes=files.get('package/package.json');
  if(!manifestBytes)throw Error('UPGRADE_SUITE_MANIFEST_MISSING');
  const manifest=JSON.parse(Buffer.from(manifestBytes).toString('utf8'));
  if(manifest.name!==SUITE_PACKAGE)throw Error('UPGRADE_SUITE_NAME_MISMATCH');
  if(typeof manifest.version!=='string')throw Error('UPGRADE_SUITE_VERSION_MISSING');
  if(stable&&manifest.version.includes('-'))return null;
  if(compareVersions(manifest.version,currentVersion)<=0)throw Error('UPGRADE_NOT_NEWER');
  // ADR-040: a candidate states the runtimes it was actually exercised on, and installing it on any other
  // release is refused here, per candidate. `engines.dsh` deliberately stays the loader's wide admission:
  // narrowing it would stop the row from loading after a DSH update and take this very page's upgrade path
  // with it, which is the dead end this gate exists to avoid.
  // A candidate that carries the field but no readable entry is *not* silently downgraded to the legacy
  // `targetDsh`: "the format is not understood" must never read as "there is a declaration" (ADR-040 D3).
  const runtime=(cache?.runtime??this.deps.runtimeVersion?.()??'').trim();
  const acceptedRuntimes=verifiedRuntimes(manifest.omnisurge?.verifiedRuntimes,record?.targetDsh);
  assertVerifiedRuntime(acceptedRuntimes,runtime,manifest.version);
  for(const [name,pin] of Object.entries(manifest.peerDependencies??{})){
   if(!name.startsWith('@deepseek-ai/dsh'))continue;
   if(!satisfiesPeerRange(runtime,pin))throw Error('UPGRADE_RUNTIME_MISMATCH: '+name+' '+String(pin)+' does not admit '+runtime);
  }
  const componentBytes=files.get('package/components/manifest.json');
  if(!componentBytes)throw Error('UPGRADE_COMPONENTS_MISSING');
  let declaredComponents;
  try{declaredComponents=validateReleaseComponentManifest(JSON.parse(Buffer.from(componentBytes).toString('utf8')));}
  catch(error){
   const message=String((error as Error)?.message??error);
   if(message.startsWith('COMPONENT_MODULE_NOT_OWNED'))throw Error('UPGRADE_COMPONENT_MODULE_NOT_OWNED'+message.slice('COMPONENT_MODULE_NOT_OWNED'.length));
   throw Error('UPGRADE_COMPONENTS_INVALID');
  }
  const components:VerifiedComponent[]=declaredComponents.map(definition=>({definition}));
  const candidate:VerifiedCandidate={version:manifest.version,filename,directory:root,suitePath,suiteSha256:digest,suiteBytes:bytes.length,components,verifiedRuntimes:acceptedRuntimes};
  if(layout!==null&&archive!==null)cache?.entries.set(directory,{layout,archive,candidate});
  return candidate;
 }
 /** ADR-068 D2: the candidate check exposed, never copied. The release fetcher must produce directories this
  * exact code admits, so a download cannot introduce a second, weaker verdict about what is installable.
  * It returns the facts the check produced (identity, digest, size); the fetcher records those, and the
  * install path re-runs this same check on the same bytes. */
 async inspect(directory:string):Promise<ReleaseInspection>{
  const current=await this.effectiveCurrentVersion();
  if(current===null)throw Error('UPGRADE_CURRENT_UNREADABLE');
  const candidate=await this.verify(directory,current);
  return {version:candidate.version,filename:candidate.filename,suiteSha256:candidate.suiteSha256,suiteBytes:candidate.suiteBytes,verifiedRuntimes:candidate.verifiedRuntimes};
 }
 /** One authorized batch: every declared component through the canonical core, then the Suite itself.
  * Both load only in a new process, so the receipt is a restart requirement, never a success claim. */
 async upgrade(expectedVersion:string,signal:AbortSignal):Promise<UpgradeResult>{
  const operations:UpgradeResult['operations']=[];
  const readOnDisk=async():Promise<string|null>=>{
   try{return this.deps.installedVersion===undefined?null:await this.deps.installedVersion();}
   catch{return null;}
  };
  // ADR-079: the record is written BEFORE the transaction and finalized at every exit, so the fact of an
  // install survives the reply being lost with the plugin tree. `record` stays null until a candidate is
  // actually about to be installed, which keeps every refusal path free of a profile write.
  let record:UpgradeInstallRecord|null=null;
  let recordClosed=false;
  // Review R6: `interrupted` is reserved for a record the NEXT process had to close (the only case where
  // nobody knows what happened). An exit this process observed is `written` when the bytes landed and `failed`
  // otherwise — collapsing both into one word is how a failed install started reading as a dead process.
  const closeRecord=async(code:string,onDisk:string|null):Promise<UpgradeInstallRecord|null>=>{
   if(record===null||recordClosed)return record;
   recordClosed=true;
   const phase:UpgradeInstallRecord['phase']=code==='SUITE_UPGRADE_RESTART_REQUIRED'?'written':'failed';
   record={...record,phase,code,onDisk,finishedAt:new Date().toISOString()};
   await this.writeRecord(record);
   return record;
  };
  const finish=async(code:string,diagnostic:string|null=null,target:string|null=null,extra:Partial<UpgradeResult>={}):Promise<UpgradeResult>=>{
   const onDisk=await readOnDisk();
   const lastInstall=await closeRecord(code,onDisk);
   if(code==='SUITE_UPGRADE_RESTART_REQUIRED')this.remoteProbe=null;
   // The receipt's status read reports what is on disk; starting a network check here would make an
   // install depend on the network and spend bytes on a fact the batch already decided (ADR-068 D5).
   try{return {code,target,onDisk,operations,diagnostic,status:await this.statusCore(null),lastInstall,...extra};}
   catch(error){return {code,target,onDisk,operations,status:null,lastInstall,diagnostic:[diagnostic,'UPGRADE_STATUS_UNCONFIRMED: '+String((error as Error)?.message??error)].filter(Boolean).join('; ')};}
  };
  // ADR-047 D3 + review B2: every exit goes through one judgement. The profile's bytes are the fact, so a
  // cancellation or an exception that happens after the bytes landed at the target is a restart, never a
  // failure -- the caller must not be told the install failed when the disk says otherwise.
  const settle=async(code:string,diagnostic:string|null=null,target:string|null=null,extra:Partial<UpgradeResult>={}):Promise<UpgradeResult>=>{
   if(code!=='UPGRADE_FAILED'&&code!=='UPGRADE_CANCELLED')return finish(code,diagnostic,target,extra);
   const onDisk=await readOnDisk();
   if(target!==null&&onDisk===target){
    this.logger('SUITE_UPGRADE_RESTART_REQUIRED',{target,activationUnconfirmed:true,reported:code});
    return finish('SUITE_UPGRADE_RESTART_REQUIRED',[diagnostic,'install transaction reported '+code].filter(Boolean).join('; '),target,{activationUnconfirmed:true,...extra});
   }
   return finish(code,diagnostic,target,extra);
  };

  let scratch:string|null=null;
  try{
   signal.throwIfAborted();
   if((await this.mode())!=='release')return finish('UPGRADE_SOURCE_MODE_REFUSED');
   const {directory,source,github,key,probe}=this.channel();
   if(!isAbsolute(directory))return finish('UPGRADE_DIRECTORY_INVALID');
   const current=await this.effectiveCurrentVersion();
   if(current===null)return finish('UPGRADE_CURRENT_UNREADABLE');
   const discover=async()=>(await this.discover(directory,current,github,source)).candidates[0];
   let candidate=await discover();
   const remote=this.unstaged(probe,candidate,current);
   if(remote){
    if(remote.version!==expectedVersion||this.channel().key!==key)return finish('UPGRADE_STALE_CONFIRMATION',null,remote.version);
    signal.throwIfAborted();
    if(!this.deps.downloadRelease)return finish('UPGRADE_NO_CANDIDATE');
    const outcome=await this.deps.downloadRelease(remote,signal);
    signal.throwIfAborted();
    if(outcome.code!==null)return finish(outcome.code,outcome.diagnostic,expectedVersion);
    candidate=await discover();
   }
   if(!candidate)return finish('UPGRADE_NO_CANDIDATE');
   if(candidate.version!==expectedVersion)return finish('UPGRADE_STALE_CONFIRMATION',null,candidate.version);
   if(remote&&candidate.suiteSha256!==remote.suiteSha256)return finish('FETCH_COMPONENT_MANIFEST_MISMATCH',null,expectedVersion);
   const root=await this.deps.scratch();
   scratch=join(root,'upgrade-'+candidate.version.replace(/[^0-9A-Za-z.-]/g,'_')+'-'+process.pid+'-'+Date.now());
   await mkdir(scratch,{recursive:true,mode:0o700});
   if(await realpath(scratch)!==scratch)throw Error('UPGRADE_SCRATCH_ALIAS');
   // The declared modules ship inside the Suite package: they are not profile dependencies, so the
   // batch installs the Suite once and the modules load from it in the new process.
   signal.throwIfAborted();
   const active=this.channel();
   if(active.key!==key||active.directory!==directory)return finish('UPGRADE_STALE_CONFIRMATION',null,expectedVersion);
   // ADR-079 D1: the intent is durable BEFORE the transaction starts. From here on, a lost reply (or a
   // killed process) is answerable from this profile instead of from a channel that may not survive.
   record={schema:1,target:candidate.version,sha256:candidate.suiteSha256,phase:'installing',startedAt:new Date().toISOString(),finishedAt:null,code:null,onDisk:null,pid:process.pid};
   await this.writeRecord(record);
   const installed=await this.deps.installSuite(candidate.suitePath,signal);
   operations.push({stage:'suite-install',target:SUITE_PACKAGE+'@'+candidate.version,application:installed.application,changed:installed.changed,code:installed.code,diagnostic:installed.diagnostic});
   // ADR-047 D3: the profile's bytes decide whether the install happened. Activation normally needs a new
   // process, and the official transaction can lose its own reply while it reloads the plugin tree.
   const modules=candidate.components.map(component=>component.definition.module);
   if(installed.application!=='applied'&&installed.application!=='restart-required'){
    const onDisk=await readOnDisk();
    if(onDisk!==candidate.version)return finish(installFailureCode(installed),[installed.diagnostic??installed.code,onDisk===null?null:'on disk: '+onDisk].filter(Boolean).join('; '),candidate.version);
    this.logger('SUITE_UPGRADE_RESTART_REQUIRED',{target:candidate.version,modules,activationUnconfirmed:true,application:installed.application,code:installed.code});
    return finish('SUITE_UPGRADE_RESTART_REQUIRED',[installed.diagnostic,installed.code===null?null:'install transaction reported '+installed.code].filter(Boolean).join('; ')||null,candidate.version,{activationUnconfirmed:true});
   }
   signal.throwIfAborted();
   this.logger('SUITE_UPGRADE_RESTART_REQUIRED',{target:candidate.version,modules});
   return finish('SUITE_UPGRADE_RESTART_REQUIRED',null,candidate.version);
  }catch(error){
   return settle(signal.aborted?'UPGRADE_CANCELLED':'UPGRADE_FAILED',String((error as Error)?.message??error),expectedVersion);
  }finally{
   if(scratch!==null)await rm(scratch,{recursive:true,force:true}).catch(()=>undefined);
  }
 }
}
