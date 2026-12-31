import {observeMcpEntry,type McpEntry,type McpOwner} from '@omnisurge/dsh-sdk/mcp';
/** MCP server management: read the live server rows, and route writes to the owner of the runtime.
 *
 * Two facts decide the design. (1) The write target depends on the runtime: rc.2+ delegates generic static
 * servers to the official `mcp-manager` (`mcp-managed.ts`); the Suite's own OAuth/dual clients still write
 * the profile patch. On old runtimes without that manager the page is read-only and no write path exists
 * (ADR-095 D3: 0.3.0 retires the rc.1 generic patch path). The capability check picks exactly one config
 * owner; ADR-122 adds only a row-level enabled toggle for bundle rows through the same profile patch, not
 * a second config owner or a bundle payload editor.
 * (2) The Loader and the tool table know `running`/`failed`/`disabled`/`pending` plus a tool count. Client
 * plugins that DO publish a loopback control plane (the dual v2 client and the OAuth client) add the kind and
 * the negotiated protocol era, read from their own `status`/`probe` endpoints (ADR-030).
 *
 * Secrets: `headers`/`env` values exist only inside the write path. They are never returned, logged, or
 * embedded in an error message; the catalog carries counts only. */
import {RemoteError} from '@deepseek-ai/dsh-typert-protocol';
import type {Context} from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-typert-protocol/types';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {copyFile,mkdir,open,readFile,rename,stat,unlink,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {isMap,isSeq,parseDocument} from 'yaml';
import {MANAGED_ROW_PREFIX,MCP_MANAGER_MODULE,discoverManagedAuthority,managedCatalogRead,managedEntryFromDraft,managedProbe,managedStatusOf,managedToolRows,managedWrite} from './mcp-managed.js';
import type {ManagedAuthority} from './mcp-managed.js';
import {failureOf,fileStateOf} from './mcp-purpose.js';
import type {McpPurposeRow,PurposeRemoval,PurposeStoreLike} from './mcp-purpose.js';
import type {McpCatalogIssue,McpDraftInvalidDetail,McpProbeResult,McpPurposePartialDetail,McpPurposeWriteFailureDetail,McpRuntimeState,McpRuntimeStatus,McpServerCatalog,McpServerDraft,McpServerEntry,McpServerKind,McpServerMutation,McpServerState,McpServerTransport,McpWriteFailureDetail} from './types.js';
export type {McpProbeResult,McpRuntimeStatus,McpServerCatalog,McpServerDraft,McpServerEntry,McpServerMutation} from './types.js';

declare module '@deepseek-ai/dsh-typert-protocol/types'{
 interface RemoteErrorDetailsMap{
  'mcp/profile-unavailable':{};
  'mcp/profile-patch-unreadable':{};
  'mcp/draft-invalid':{};
  'mcp/server-exists':{};
  'mcp/server-missing':{};
  'mcp/server-not-editable':{};
  'mcp/server-inherited':{};
  'mcp/catalog-unreadable':{code:'read-failed'|'namespace-missing';raw:string};
  'mcp/write-locked':{};
  'mcp/managed-unavailable':{};
  'mcp/managed-write-failed':{reason:'refused';detail?:string};
  'mcp/write-failed':McpWriteFailureDetail;
  'mcp/row-missing':{};
  'mcp/probe-unavailable':{};
  'mcp/unsupported':{};
  'mcp/purpose-conflict':{};
  'mcp/purpose-key-unknown':{};
  'mcp/purpose-invalid':{};
  'mcp/purpose-write-failed':McpPurposeWriteFailureDetail;
  'mcp/purpose-unavailable':{};
  'mcp/purpose-partial':McpPurposePartialDetail;
 }
}

/** Verified against the target runtime's cordis typings (`lib/types/fiber.d.ts`): the enum is inlined, so
 * these numbers are the ABI. Only ACTIVE/FAILED/DISPOSED/UNLOADING are distinguished; everything earlier
 * than ACTIVE is reported as `pending`. */
const FIBER_ACTIVE=2;
const FIBER_FAILED=3;
const FIBER_DISPOSED=4;
const FIBER_UNLOADING=5;

const SERVER_NAME_PATTERN=/^[A-Za-z0-9_-]{1,32}$/;
/** The client packages whose own loopback control plane this build can read (ADR-030 D1/D2). The prefix is
 * the plugin's public path on the official webServer; nothing here guesses a port, and an unlisted package
 * is reported as "no connection status to read" instead of being probed on an invented path. */
export const CLIENT_ADAPTERS:Readonly<Record<string,{prefix:string;kind:McpServerKind}>>=Object.freeze({
 // ADR-033: the Suite now carries both clients as subpath modules. The external package names stay listed
 // with the same prefix/kind so a row written before the migration keeps being described (read-only
 // compatibility): the adapter table is about what a row loads, not about which file ships it.
 '@omnisurge/dsh-mcp-dual-client':{prefix:'/mcp-dual-client',kind:'static'},
 '@omnisurge/dsh-suite/mcp-dual':{prefix:'/mcp-dual-client',kind:'static'},
 '@omnisurge/dsh-mcp-oauth-client':{prefix:'/mcp-oauth-client',kind:'oauth'},
 '@omnisurge/dsh-suite/mcp-oauth':{prefix:'/mcp-oauth-client',kind:'oauth'},
});
/** The historical external name of the v2-capable static client (SDK v2 + version negotiation, ADR-041 in
 * omnidsh). Kept as the read-compatible identity of old rows; 0.3.0 does not write it. */
export const V2_CLIENT='@omnisurge/dsh-mcp-dual-client';
/** The subpath the Suite carries (ADR-033): read-compatible for old rows; 0.3.0 does not write it. */
export const SUITE_V2_CLIENT='@omnisurge/dsh-suite/mcp-dual';
/** The only client package a new profile-patch row writes (ADR-095 D6.3). */
export const SUITE_OAUTH_CLIENT='@omnisurge/dsh-suite/mcp-oauth';
/** The one profile-level package (ADR-033): it carries both client subpaths, so a profile that depends on it
 * can load either without naming an external package anywhere. */
/** The historical external name of the OAuth client (ADR-033 D4): read-compatible only. */
export const OAUTH_CLIENT='@omnisurge/dsh-mcp-oauth-client';
const V2_CLIENTS:ReadonlySet<string>=new Set([V2_CLIENT,SUITE_V2_CLIENT]);
/** The two historical names and the subpath each one moves to (ADR-033 D4). One table: the row fact
 * (`clientSource`) reads it, so a legacy name cannot be mistaken for a current one.
 */
const LEGACY_TO_SUITE:Readonly<Record<string,string>>=Object.freeze({[V2_CLIENT]:SUITE_V2_CLIENT,[OAUTH_CLIENT]:SUITE_OAUTH_CLIENT});
/** The official client: initialize only, so its rows are v1 and it has no status endpoint. */
export const OFFICIAL_CLIENT='@deepseek-ai/dsh-mcp-client';
/** Official 0.3.0-rc.1 connectors/mcp-manager server row: owned exclusively by remote.connectors, never edited by legacy patch writes. */
export const OFFICIAL_SERVER_ROW='@deepseek-ai/dsh-mcp-manager/server';
/** ADR-033 D4: which layer provides a row's client. Derived from the same constants the adapter table and the
 * one adapter table, so the page never keeps its own package-name list. */
export function clientSourceOf(clientPackage:string):McpServerEntry['clientSource']{
 if(clientPackage===OFFICIAL_CLIENT||clientPackage===OFFICIAL_SERVER_ROW)return 'official';
 if(LEGACY_TO_SUITE[clientPackage]!==undefined)return 'external-legacy';
 if(clientPackage===SUITE_V2_CLIENT||clientPackage===SUITE_OAUTH_CLIENT)return 'suite';
 return 'unknown';
}
/** ADR-126 D1 / ADR-161: in-place profile patch writes apply to Suite-owned and local official-client rows;
 * official connectors server rows (`@deepseek-ai/dsh-mcp-manager/server`), historical external packages, and unknown clients remain read-only here. */
const isEditablePatchSource=(clientPackage:string,clientSource:McpServerEntry['clientSource']):boolean=>clientSource==='suite'||clientPackage===OFFICIAL_CLIENT;
/** A reader answers the client plugin's own raw body. `mcp-servers` is the only place it becomes the public
 * type; `normalizeRuntime` stays idempotent so a caller that passes a normalized value back cannot lose its
 * state (the double-normalization bug G5 found, ADR-030 D2). */
export type McpRuntimeReader=(clientPackage:string,serverName:string,action:'status'|'probe')=>Promise<unknown|null>;
/** One bounded timeout for every loopback status read (ADR-030 D2). */
export const RUNTIME_TIMEOUT_MS=1200;
/** At most this many loopback reads are in flight at once (ADR-030 D2). */
export const RUNTIME_CONCURRENCY=4;
/** A web server bound off-loopback is not asked for status: the answer belongs to this machine only (ADR-030 D2).
 * The predicate itself lives in shared/loopback-origin so the carried MCP clients can read the same rule. */
import {loopbackOrigin} from './loopback-origin.js';
export {loopbackOrigin};
export function kindOf(clientPackage:string):McpServerKind{
 return CLIENT_ADAPTERS[clientPackage]?.kind==='oauth'?'oauth':'static';
}
/** Why a check could not be offered, in the two shapes the page and the Remote both name. The available
 * branch carries the reader the predicate already proved exists, so the action cannot re-check it. */
type ProbeUnavailableReason='not-running'|'not-probeable';
type ProbeAvailability={available:true;reader:McpRuntimeReader}|{available:false;reason:ProbeUnavailableReason};
/** The ONE availability predicate (ADR-031 D3): an adapter package, an HTTP row, a loopback to ask, and a
 * row the Loader actually started. The catalog renders the action from it and probeMcpServer refuses from
 * it, so the button and the Remote can never disagree — a stdio row, a disabled row and a pending row are
 * all "no check" for the same reason on both sides (ADR-030 D3). */
function probeAvailability(ctx:McpServerContext,transport:McpServerTransport,clientPackage:string,state:McpServerState):ProbeAvailability{
 const reader=ctx.runtime;
 // Transport/adapter/loopback first: without a control plane there is no endpoint to ask at all.
 if(CLIENT_ADAPTERS[clientPackage]===undefined||transport!=='streamable-http'||reader===undefined)return {available:false,reason:'not-probeable'};
 // Then the row: a disabled or not-yet-loaded row has no live client that could answer.
 if(state!=='running'&&state!=='failed')return {available:false,reason:'not-running'};
 return {available:true,reader};
}
/** What the row could negotiate at best. An unknown client package is `unknown`: not the same as v1-only, and
 * the page must not claim a protocol nobody promised (ADR-030 D4). */
export function protocolSupportOf(clientPackage:string,transport:McpServerTransport):'v1-only'|'negotiable'|'unknown'{
 const adapter=CLIENT_ADAPTERS[clientPackage];
 if(adapter!==undefined)return V2_CLIENTS.has(clientPackage)&&transport==='streamable-http'?'negotiable':'v1-only';
 if(clientPackage===OFFICIAL_CLIENT)return 'v1-only';
 return 'unknown';
}
const LOCK_SUFFIX='.omnisurge.lock';
const BACKUP_SUFFIX='.omnisurge-backup';
const RELOAD_WAIT_MS=8000;

/** The slice of the Loader entry this module reads; only declared fields are named. */
export interface LoaderEntryLike {
 options:{id:string;name?:string;config?:Record<string,unknown>;disabled?:boolean};
 fiber?:{state?:number};
 parent?:{tree?:{ctx?:{fiber?:{entry?:{id?:string}}}}};
}
export interface LoaderLike{entries():Iterable<LoaderEntryLike>;}
export interface ToolSchemaLike{name?:string;}
export type ToolsLike={getAll():readonly ToolSchemaLike[]};

export interface McpServerContext {
 loader:LoaderLike|undefined;
 tools:ToolsLike|undefined;
 /** Profile patch file; null when the running process has no profile context. */
 patchPath:string|null;
 /** Profile directory, used only to find which installed package backs MCP rows. */
 profileDir:string|null;
 signal?:AbortSignal;
 /** How long a mutation waits for the runtime to reload the row; tests pass 0. */
 reloadWaitMs?:number;
 /** Reads one client plugin's connection report through its loopback control plane (ADR-030).
  * Absent (or returning null) means "no connection status to read" — never an error for the page. */
 runtime?:McpRuntimeReader;
 /** ADR-032 D5: the purpose bypass file, so a row deletion cleans its key inside the same lock. Absent means
  * this caller owns no purposes (tests and older callers) and the deletion stays patch-only. */
 purposes?:PurposeStoreLike;
 /** ADR-094: the official MCP manager is the authority when this runtime provides it. Absent means the
  * runtime predates it and the profile-patch path below stays the only write target. */
 managed?:ManagedAuthority;
}

const unreadable=()=>new RemoteError('mcp/profile-patch-unreadable','MCP_PROFILE_PATCH_UNREADABLE: the profile patch is not a YAML sequence this build can edit',{});
const unavailable=()=>new RemoteError('mcp/profile-unavailable','MCP_PROFILE_UNAVAILABLE: this process has no profile patch to write',{});
/** ADR-095 D3: 0.3.0 no longer writes the old generic profile-patch rows. A runtime without the official
 * manager is read-only, and this is the one refusal every write entry point uses. */
const unsupportedRuntime=()=>new RemoteError('mcp/unsupported','MCP_UNSUPPORTED: this DSH does not provide the official MCP manager; the Suite no longer supports the old profile-patch write path',{});
/** A refusal carries the machine fact the page renders (field + reason, and the range when the value has one)
 * next to the readable diagnostic: the Host owns the fact, the Client owns the sentence (AGENTS §5.10). The
 * second parameter is required so no validation path can refuse without naming what it refused. */
const invalid=(detail:string,fact:McpDraftInvalidDetail)=>new RemoteError('mcp/draft-invalid','MCP_DRAFT_INVALID: '+detail,fact);

const sleep=(ms:number)=>new Promise<void>(resolve=>{setTimeout(resolve,ms);});

function codeOf(error:unknown):string|undefined {
 return typeof error==='object'&&error!==null&&typeof (error as NodeJS.ErrnoException).code==='string'?(error as NodeJS.ErrnoException).code:undefined;
}

function toPlain(node:unknown):unknown {
 const value=node as {toJSON?:()=>unknown}|null|undefined;
 return value&&typeof value.toJSON==='function'?value.toJSON():node;
}

function includeScope(entry:LoaderEntryLike):boolean {
 // Addressable profile rows live under the profile's `include` row, exactly as the official editor scopes them.
 const id=entry.parent?.tree?.ctx?.fiber?.entry?.id;
 return id===undefined||id==='include';
}

function readConfig(entry:LoaderEntryLike):Record<string,unknown>|null {
 const config=entry.options.config;
 return config&&typeof config==='object'?config:null;
}

function transportOf(config:Record<string,unknown>):McpServerTransport|null {
 const value=config.transport;
 if(value==='stdio'||value==='streamable-http')return value;
 if(typeof config.command==='string')return 'stdio';
 if(typeof config.url==='string')return 'streamable-http';
 return null;
}

export function serverNameOf(entry:LoaderEntryLike):string|null {
 const config=readConfig(entry);
 if(!config)return null;
 const name=config.serverName;
 return typeof name==='string'&&name.length>0&&transportOf(config)!==null?name:null;
}

/** Unique addressable entries: the same id twice is not addressable, matching the official editor rule. */
export function loadedEntries(loader:LoaderLike|undefined):LoaderEntryLike[] {
 if(!loader)return [];
 const candidates=[...loader.entries()].filter(includeScope);
 const counts=new Map<string,number>();
 for(const entry of candidates)counts.set(entry.options.id,(counts.get(entry.options.id)??0)+1);
 return candidates.filter(entry=>counts.get(entry.options.id)===1);
}

/** ADR-032 D3: the row set the purpose section may name. It reuses the catalog's own identification
 * (`loadedEntries` + `serverNameOf` + `stateOf`) instead of adding a second table; `enabled:false` rows are
 * still addressable by the page, they are just never shown in the section. */
export function mcpRowsOf(loader:LoaderLike|undefined):McpPurposeRow[] {
 const rows:McpPurposeRow[]=[];
 for(const entry of loadedEntries(loader)){
  const rowId=typeof entry.options.id==='string'?entry.options.id:null;
  if(rowId===null)continue;
  const serverName=serverNameOf(entry);
  if(serverName===null)continue;
  rows.push({rowId,serverName,enabled:entry.options.disabled!==true&&stateOf(entry)!=='disabled'});
 }
 return rows;
}
/** One loader snapshot per operation. Discover the manager before filtering to local profile entries. */
export function mcpToolRows(ctx:Context,loader:LoaderLike|undefined):McpPurposeRow[]{
 if(!loader)return [];
 const entries=[...loader.entries()];
 const managers=entries.map(entry=>entry.options).filter(options=>options.name===MCP_MANAGER_MODULE);
 const authority=discoverManagedAuthority(managers,name=>ctx.get(name as never));
 const rows=mcpRowsOf({entries:()=>entries});
 if(authority){
  const managed=managedToolRows(authority,managers.length===1);
  if(managed.issue)ctx.logger?.warn?.('SUITE_MCP_TOOL_DIRECTORY_UNAVAILABLE',managed.issue.code);
  rows.push(...managed.rows);
 }
 return rows;
}
function stateOf(entry:LoaderEntryLike):McpServerState {
 const state=entry.fiber?.state;
 if(state===FIBER_DISPOSED)return 'disabled';
 if(state===FIBER_UNLOADING)return 'pending';
 if(state===FIBER_ACTIVE)return entry.options.disabled===true?'pending':'running';
 if(state===FIBER_FAILED)return 'failed';
 return entry.options.disabled===true?'disabled':'pending';
}

/** A row-level mutation receipt may say live only after the Loader has actually settled. `stateOf` is the
 * catalog projection: a raw `disabled: true` on an entry whose fiber is still active/unloading is not proof
 * that the row's tools have been torn down. Keep the mutation predicate separate so the page does not lie
 * about a transition and the write path does not return early on `pending`. */
function mutationSettled(entry:LoaderEntryLike|undefined,targetDisabled:boolean):boolean {
 if(targetDisabled){
  // A vanished row is not proof that the old fiber and its tools have been disposed; keep the receipt
  // pending until a concrete disabled entry is observed. This also avoids mistaking a same-id replacement
  // or a loader race for a successful disable.
  if(entry===undefined)return false;
  if(entry.options.disabled!==true)return false;
  const state=entry.fiber?.state;
  return state===undefined||state===FIBER_DISPOSED||state===FIBER_FAILED;
 }
 if(entry===undefined||entry.options.disabled===true)return false;
 const state=entry.fiber?.state;
 return state===FIBER_ACTIVE||state===FIBER_FAILED;
}

function toolCountOf(toolNames:readonly string[],serverName:string):number {
 const prefix='mcp__'+serverName+'__';
 let count=0;
 for(const name of toolNames)if(name.startsWith(prefix))count+=1;
 return count;
}

function toolNamesOf(tools:ToolsLike|undefined):string[] {
 const names:string[]=[];
 if(!tools)return names;
 for(const schema of tools.getAll()){
  const name=schema?.name;
  if(typeof name==='string')names.push(name);
 }
 return names;
}

interface PatchRow {rowId:string;config:Record<string,unknown>;serverName:string|null;packageName:string|null;outerIndex:number;innerIndex:number;disabled:boolean;}

function insertRows(doc:ReturnType<typeof parseDocument>):PatchRow[] {
 const rows:PatchRow[]=[];
 const contents=doc.contents;
 if(!isSeq(contents))return rows;
 // A row can also be switched off from outside its insert list: "- id: X, disabled: true" is the
 // override form this build writes for rows an installed bundle owns. An override is folded into the insert
 // row it disables; an orphan override (no insert, and no loaded row) is NOT a server the page can describe --
 // it has no config, so showing it would invent one. Inserts without an override stay enabled.
 const overrides=new Map<string,Array<{index:number;packageName:string|null;disabled:boolean}>>();
 contents.items.forEach((item,index)=>{
  if(!isMap(item)||item.has('insert'))return;
  const id=toPlain(item.get('id'));
  if(typeof id!=='string'||item.get('disabled')===undefined)return;
  const itemName=toPlain(item.get('name'));
  const packageName=typeof itemName==='string'&&itemName.length>0?itemName:null;
  const list=overrides.get(id)??[];
  list.push({index,packageName,disabled:toPlain(item.get('disabled'))===true});
  overrides.set(id,list);
 });
 contents.items.forEach((outer,outerIndex)=>{
  if(!isMap(outer)||!outer.has('insert'))return;
  const insert=outer.get('insert');
  if(!isSeq(insert))return;
  insert.items.forEach((inner,innerIndex)=>{
   if(!isMap(inner))return;
   const id=toPlain(inner.get('id'));
   const config=toPlain(inner.get('config'));
   if(typeof id!=='string')return;
   const plain=config&&typeof config==='object'&&!Array.isArray(config)?config as Record<string,unknown>:{};
   const name=plain.serverName;
   const declared=toPlain(inner.get('name'));
   const packageName=typeof declared==='string'?declared:null;
   let disabled=toPlain(inner.get('disabled'))===true;
   for(const ov of overrides.get(id)??[]){
    if(ov.packageName!==null&&ov.packageName!==packageName)continue;
    if(ov.index>outerIndex||ov.disabled)disabled=ov.disabled;
   }
   rows.push({rowId:id,config:plain,serverName:typeof name==='string'?name:null,packageName,outerIndex,innerIndex,disabled});
  });
 });
 return rows;
}

/** yaml types keys as nodes on a parsed map; the runtime accepts plain string keys. */
function setMapValue(map:unknown,key:string,value:unknown):void {
 (map as {set:(key:string,value:unknown)=>void}).set(key,value);
}

function parsePatch(text:string){
 // An absent or emptied profile patch is an empty sequence, not a parse failure.
 const source=text.trim().length===0?'[]\n':text;
 const doc=parseDocument(source,{customTags:[{tag:'tag:yaml.org,2002:js',resolve:(value:string)=>value}]});
 if(doc.errors.length>0)throw unreadable();
 if(!isSeq(doc.contents))throw unreadable();
 return doc;
}

async function readPatchText(path:string):Promise<string> {
 try{
  return await readFile(path,'utf8');
 }catch(error){
  if(codeOf(error)==='ENOENT')return '[]\n';
  throw unavailable();
 }
}

export function reloadModeOf(profilePackage:Record<string,unknown>|null):'live'|'manual' {
 const dsh=profilePackage?.dsh;
 const profile=typeof dsh==='object'&&dsh!==null?(dsh as Record<string,unknown>).profile:undefined;
 const mode=typeof profile==='object'&&profile!==null?(profile as Record<string,unknown>).patchReload:undefined;
 return mode==='live'?'live':'manual';
}

export async function readProfilePackage(profileDir:string|null):Promise<Record<string,unknown>|null> {
 if(!profileDir)return null;
 try{
  return JSON.parse(await readFile(join(profileDir,'package.json'),'utf8')) as Record<string,unknown>;
 }catch{
  return null;
 }
}

/** The live server list. `origin` and `reload` come from the profile patch itself, not from a cache. */
export async function readMcpServers(ctx:McpServerContext):Promise<McpServerCatalog> {
 ctx.signal?.throwIfAborted();
 const entries=loadedEntries(ctx.loader);
 const owners=new Map<string,McpOwner>();
 const toolNames=toolNamesOf(ctx.tools);
 const profilePackage=await readProfilePackage(ctx.profileDir);
 const reload=reloadModeOf(profilePackage);
 const authority:McpServerCatalog['authority']=ctx.managed?'official':'unsupported';
 const unsupported=authority==='unsupported';
 const rows=ctx.patchPath?insertRows(parsePatch(await readPatchText(ctx.patchPath))):[];
 let catalogIssue:McpCatalogIssue|null=null;
 const rowById=new Map(rows.map(row=>[row.rowId,row] as const));
 const profileRowIds=new Set(rows.map(row=>row.rowId));
 const servers:McpServerEntry[]=[],seen=new Set<string>(),seenRows=new Set<string>();
 for(const entry of entries){
  seenRows.add(entry.options.id);
  const name=serverNameOf(entry);
  const profileRow=rowById.get(entry.options.id);
  const clientPackage=typeof entry.options.name==='string'&&entry.options.name.length>0?entry.options.name:profileRow?.packageName??'';
  const clientSource=clientSourceOf(clientPackage);
  // ADR-095 D3: on a runtime without the official manager the page is read-only. Keep the Suite's own
  // OAuth/dual rows visible, but do not turn the Loader/tool table back into a general server directory.
  if(unsupported&&clientSource!=='suite'&&clientSource!=='external-legacy')continue;
  if(name===null||seen.has(name))continue;
  seen.add(name);
  const config=readConfig(entry)??{};
  const transport=transportOf(config)??'streamable-http';
  const headers=config.headers;
  const env=config.env;
  const state=stateOf(entry);
  if(ctx.runtime&&state==='running'&&transport==='streamable-http'&&CLIENT_ADAPTERS[clientPackage]){
   const {owner}=observeMcpEntry(entry as McpEntry);
   if(owner)owners.set(entry.options.id,owner);
  }
  // ADR-126 D1: when official manager is present, local profile patch rows for Suite clients or
  // @deepseek-ai/dsh-mcp-client are editable in-place; official connectors server rows, bundle-provided and legacy/unknown rows stay read-only.
  const editable=authority==='official'&&profileRow!==undefined&&isEditablePatchSource(clientPackage,clientSource);
  servers.push({
   name,
   transport,
   state,
   toolCount:toolCountOf(toolNames,name),
   rowId:entry.options.id,
   origin:profileRowIds.has(entry.options.id)?'profile':'loaded',
   managed:false,
   editable,
   headerCount:headers&&typeof headers==='object'&&!Array.isArray(headers)?Object.keys(headers).length:0,
   envCount:env&&typeof env==='object'&&!Array.isArray(env)?Object.keys(env).length:0,
   ...(editable&&profileRow!==undefined?{enabled:!profileRow.disabled&&state!=='disabled'}:{}),
   ...stdioFactsOf(transport,config,editable),
   clientPackage,
   clientSource,
   kind:kindOf(clientPackage),
   ...oauthFactsOf(clientPackage,config),
   runtime:null,
   probeAvailable:probeAvailability(ctx,transport,clientPackage,state).available,
   protocolSupport:protocolSupportOf(clientPackage,transport),
  });
 }
 // Rows written to the profile that the Loader has not picked up yet (or that are switched off) are still
 // rows the user must be able to see, edit and delete: a write that never loads must not vanish silently.
 for(const row of rows){
  const clientPackage=row.packageName??'';
  const clientSource=clientSourceOf(clientPackage);
  if(unsupported&&clientSource!=='suite'&&clientSource!=='external-legacy')continue;
  if(seenRows.has(row.rowId))continue;
  seenRows.add(row.rowId);
  const name=row.serverName??row.rowId;
  const headers=row.config.headers;
  const env=row.config.env;
  // A patch row the Loader has no entry for is either switched off or not mounted yet: neither has a live
  // client, so neither may offer a check (ADR-031 D3).
  const state:McpServerState=row.disabled?'disabled':'pending';
  const editable=authority==='official'&&isEditablePatchSource(clientPackage,clientSource);
  servers.push({
   name,
   transport:transportOf(row.config)??'streamable-http',
   state,
   toolCount:row.serverName===null?0:toolCountOf(toolNames,row.serverName),
   rowId:row.rowId,
   origin:'profile',
   managed:false,
   editable,
   headerCount:headers&&typeof headers==='object'&&!Array.isArray(headers)?Object.keys(headers).length:0,
   envCount:env&&typeof env==='object'&&!Array.isArray(env)?Object.keys(env).length:0,
   ...(editable?{enabled:!row.disabled}:{}),
   ...stdioFactsOf(transportOf(row.config)??'streamable-http',row.config,editable),
   clientPackage,
   clientSource,
   kind:kindOf(clientPackage),
   ...oauthFactsOf(clientPackage,row.config),
   runtime:null,
   probeAvailable:probeAvailability(ctx,transportOf(row.config)??'streamable-http',clientPackage,state).available,
   protocolSupport:protocolSupportOf(clientPackage,transportOf(row.config)??'streamable-http'),
  });
 }
 // ADR-094：官方 manager 的条目与状态是权威；rowId 用 managed:<name> 与 profile 行区分，写操作据此路由。
 if(ctx.managed){
  const managed=managedCatalogRead(ctx.managed);
  catalogIssue=managed.issue;
  for(const row of managed.rows){
   const transport=transportOf(row.entry)??'streamable-http';
   const status=managedStatusOf(row.view);
   const headers=row.entry.headers;
   const env=row.entry.env;
   servers.push({
    name:row.name,
    transport,
    state:status.state,
    toolCount:toolCountOf(toolNames,row.name),
    rowId:MANAGED_ROW_PREFIX+row.name,
    origin:'profile',
    managed:true,
    enabled:row.entry.enabled!==false,
    editable:true,
    headerCount:headers&&typeof headers==='object'&&!Array.isArray(headers)?Object.keys(headers).length:0,
    envCount:env&&typeof env==='object'&&!Array.isArray(env)?Object.keys(env).length:0,
    // A managed row's launch line is owned by the official manager's config.servers; like every non
    // profile-owned row it keeps command/args/cwd out of the Remote catalog.
    clientPackage:OFFICIAL_CLIENT,
    clientSource:'official',
    kind:'static',
    // The official manager's diagnostic is a client report like any other: mask endpoints and truncate it at
    // the same boundary the legacy path uses (ADR-030 D2), instead of passing raw text through.
    runtime:status.runtime===null?null:{...status.runtime,...(typeof status.runtime.error==='string'?{error:sanitizeDiagnostic(status.runtime.error)}:{})},
    probeAvailable:true,
    protocolSupport:protocolSupportOf(OFFICIAL_CLIENT,transport),
   });
  }
 }
 servers.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
 await readRuntimes(ctx,servers);
 if(owners.size){
  const live=new Map(loadedEntries(ctx.loader).map(row=>[row.options.id,row]));
  for(const server of servers){
   if(server.managed||!server.runtime)continue;
   const owner=owners.get(server.rowId);
   if(owner&&observeMcpEntry(live.get(server.rowId) as McpEntry|undefined,owner).state!=='running')server.runtime=null;
  }
 }
 return {servers,reload,authority,issue:catalogIssue};
}

/** Every status read is bounded and non-fatal: a slow or broken client plugin degrades that one row to
/** `runtime: null`, never the whole list (ADR-030 D2). */
async function withDeadline<T>(work:Promise<T>,timeoutMs:number):Promise<T|null>{
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{
  return await Promise.race([work,new Promise<null>(resolve=>{timer=setTimeout(()=>resolve(null),timeoutMs);})]);
 }catch{
  return null;
 }finally{
  if(timer!==undefined)clearTimeout(timer);
 }
}
async function readRuntimes(ctx:McpServerContext,servers:McpServerEntry[]):Promise<void>{
 const reader=ctx.runtime;
 if(!reader)return;
 // A row the Loader never started (disabled/pending) has no live connection to report, and the page does not show
 // a connection word for it: asking would be a request nobody reads (ADR-030 D2).
 const rows=servers.filter(server=>server.transport==='streamable-http'&&CLIENT_ADAPTERS[server.clientPackage]!==undefined&&(server.state==='running'||server.state==='failed'));
 let cursor=0;
 const worker=async()=>{
  while(cursor<rows.length){
   const server=rows[cursor];cursor+=1;
   // 状态不是本模块的事实来源：客户端插件说什么就是什么，读失败就是不读（null），不推断、不重试到绿。
   const runtime=await withDeadline(reader(server.clientPackage,server.name,'status'),RUNTIME_TIMEOUT_MS);
   server.runtime=runtime===null?null:normalizeRuntime(runtime);
  }
 };
 await Promise.all(Array.from({length:Math.min(RUNTIME_CONCURRENCY,rows.length)},()=>worker()));
}
/** Reduce one client plugin's report to the public facts: state/era/tool count/raw error only. */
const RUNTIME_STATES:ReadonlySet<string>=new Set(['connected','failed','not-connected','needs-login','unknown']);
/** Diagnostics may quote the endpoint they failed on — as a URL or as `host:port` (dial errors do). Mask both
 * shapes before the value can reach a Remote result, and cap the length. */
function sanitizeDiagnostic(text:string):string{
 return text
  .replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+/gu,'<endpoint>')
  // A bare `host:port` is masked too, but only where the host is unmistakably a host (a dotted name,
  // `localhost`, or a bracketed IPv6): a clock reading like `09:15` must stay readable.
  .replace(/(?<![0-9A-Za-z])(?:[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+|(?!T\d{2}:\d{2}\b)[A-Za-z][A-Za-z0-9-]*|\[[0-9a-fA-F:]+\]):\d{2,5}/gu,'<endpoint>')
  .slice(0,300);
}
export function normalizeRuntime(body:unknown):McpRuntimeStatus|null{
 if(!body||typeof body!=='object')return null;
 const value=body as Record<string,unknown>;
 // Idempotent by contract: the Host reader already normalizes one client report, and a caller that passes that
 // value back in must not lose the state it already carries (a second pass used to collapse it to `unknown`).
 const normalized=typeof value.state==='string'&&RUNTIME_STATES.has(value.state);
 const raw=normalized?String(value.state):typeof value.status==='string'?value.status:'unknown';
 const state:McpRuntimeState=normalized?raw as McpRuntimeState:raw==='connected'?'connected':raw==='error'?'failed':raw==='needs_login'?'needs-login':raw==='idle'?'not-connected':'unknown';
 const era=value.protocolEra==='modern'||value.protocolEra==='legacy'?value.protocolEra:undefined;
 const toolCount=typeof value.toolCount==='number'&&Number.isFinite(value.toolCount)?value.toolCount:undefined;
 // A client's error text is a diagnostic, not a place for endpoints: URLs are masked before the value can
 // reach a Remote result or a rendered disclosure (ADR-030 D2, AGENTS §1.1).
 const error=typeof value.error==='string'&&value.error.length>0?sanitizeDiagnostic(value.error):undefined;
 const result:McpRuntimeStatus={state};
 if(toolCount!==undefined)result.toolCount=toolCount;
 if(era!==undefined)result.protocolEra=era;
 if(error!==undefined)result.error=error;
 return result;
}
/** User-triggered live probe of one row (ADR-030 D3): reads the client plugin's `probe` endpoint, which is a
 * real round trip; the page shows a busy state and a receipt, and never presents it as a background poll. */
export async function probeMcpServer(ctx:McpServerContext,rowId:string):Promise<McpProbeResult>{
 const managedName=managedNameOf(rowId);
 if(managedName!==null){
  if(!ctx.managed)throw managedMissing();
  const runtime=await managedProbe(ctx.managed,managedName);
  return {rowId,name:managedName,runtime:runtime===null?null:{...runtime,...(typeof runtime.error==='string'?{error:sanitizeDiagnostic(runtime.error)}:{})}};
 }
 if(!ctx.patchPath)throw unavailable();
 const rows=insertRows(parsePatch(await readPatchText(ctx.patchPath)));
 const entry=loadedEntries(ctx.loader).find(item=>item.options.id===rowId);
 const row=rows.find(item=>item.rowId===rowId);
 // The state a check must be judged on: a loaded row reports its own fiber state, a stored row the Loader
 // never mounted is pending by definition.
 const state:McpServerState=entry!==undefined?stateOf(entry):'pending';
 const name=entry?serverNameOf(entry):row?.serverName??null;
 const clientPackage=entry?.options.name??row?.packageName??'';
 if(name===null)throw new RemoteError('mcp/row-missing','MCP_ROW_MISSING: this row is not a loaded or stored MCP server',{});
 // The same predicate the catalog renders the action from (ADR-031 D3): refusing here with a different
 // judgement is what let a running stdio row be probed over the Remote while the page offered no button.
 const transport=transportOf(entry?readConfig(entry)??{}:row?.config??{})??'streamable-http';
 const availability=probeAvailability(ctx,transport,clientPackage,state);
 if(!availability.available){
  const detail=availability.reason==='not-running'
   ?'this row is not running, so no client can answer a check'
   :'this row has no control plane this process can ask (no adapter, no loopback, or a non-HTTP transport)';
  throw new RemoteError('mcp/probe-unavailable','MCP_PROBE_UNAVAILABLE: '+detail,{});
 }
 // The in-process client can still be negotiating after the page's probe deadline.
 const runtime=await withDeadline(availability.reader(clientPackage,name,'probe'),RUNTIME_TIMEOUT_MS);
 return {rowId,name,runtime:runtime===null?null:normalizeRuntime(runtime)};
}
/** MCP 写锁的归属事实：pid 定位进程、start 区分同一 pid 的新进程（PID 复用）、time/ttl 说明锁龄。
 *  坏锁/空锁/读不懂的锁一律按 live 处理（fail-closed），绝不删除；stale 只在能证明 owner 已死，
 *  或 pid 活着但进程实例已不是锁的 owner 时回收。回收本身用 rename 做成一次性认领，避免两个进程
 *  同时删除后各自建立一把“自己的”锁。 */
const LOCK_TTL_MS=120_000;
const LOCK_WAIT_MS=1_000;
const LOCK_RETRY_MS=50;
interface LockRecord {pid:number;start:string|null;time:number;ttl:number;token:string;}
type LockAttempt={acquired:true;token:string}|{acquired:false;retry:boolean};

function processAlive(pid:number):boolean{
 try{process.kill(pid,0);return true;}catch(error){return codeOf(error)==='EPERM';}
}

/** The process-instance token: /proc starttime on Linux, `ps -o lstart=` on macOS. A PID alone can be
 *  reused; the start fact stops a recycled PID from keeping an old lock alive forever. */
async function processStartOf(pid:number):Promise<string|null>{
 if(process.platform==='linux'){
  try{
   const text=await readFile('/proc/'+String(pid)+'/stat','utf8');
   const close=text.lastIndexOf(')');
   if(close<0)return null;
   const fields=text.slice(close+1).trim().split(/\s+/u);
   // After the comm field, index 0 is field 3 (state); starttime is field 22.
   return typeof fields[19]==='string'?fields[19]:null;
  }catch{return null;}
 }
 if(process.platform==='darwin'){
  try{
   const printed=execFileSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8'}).trim();
   return printed.length>0?printed:null;
  }catch{return null;}
 }
 return null;
}

async function readLockRecord(lock:string):Promise<{record:LockRecord|null;missing:boolean}>{
 try{
  const text=await readFile(lock,'utf8');
  const value=JSON.parse(text) as Record<string,unknown>;
  const pid=typeof value.pid==='number'&&Number.isInteger(value.pid)&&value.pid>0?value.pid:null;
  const start=typeof value.start==='string'?value.start:typeof value.start==='number'?String(value.start):null;
  const time=typeof value.time==='number'&&Number.isFinite(value.time)?value.time:null;
  const ttl=typeof value.ttl==='number'&&Number.isFinite(value.ttl)&&value.ttl>0?value.ttl:null;
  const token=typeof value.token==='string'&&value.token.length>0?value.token:null;
  if(pid===null||time===null||ttl===null||token===null)return {record:null,missing:false};
  return {record:{pid,start,time,ttl,token},missing:false};
 }catch(error){
  // Empty (a legacy lock file) or unparseable is deliberately not stale: an unknown owner is treated live.
  return {record:null,missing:codeOf(error)==='ENOENT'};
 }
}

async function lockIsStale(record:LockRecord):Promise<boolean>{
 if(record.pid===process.pid)return false;
 if(!processAlive(record.pid))return true;
 const actual=await processStartOf(record.pid);
 if(actual!==null&&record.start!==null)return actual!==record.start;
 // No process-instance fact to compare (old lock/unsupported platform): only an expired TTL may abandon it.
 return Date.now()-record.time>record.ttl;
}

/** Claim a stale lock by renaming it away; rename is the one step at most one contender can win. The inode
 *  check makes sure we moved the very file we judged stale — a replacement created between read and rename
 *  is put back and reported as busy instead of being deleted. */
async function claimStaleLock(lock:string,record:LockRecord):Promise<boolean>{
 let before;
 try{before=await stat(lock);}catch{return false;}
 const claimed=lock+'.stale-'+randomUUID();
 try{
  await rename(lock,claimed);
 }catch(error){
  if(codeOf(error)==='ENOENT')return false;
  throw error;
 }
 try{
  const after=await stat(claimed);
  // Both the inode and the token must be the ones judged stale: a replacement (or an in-place rewrite)
  // between inspection and rename is a live lock and must be put back, never deleted.
  const moved=await readLockRecord(claimed);
  if(before.ino!==after.ino||before.dev!==after.dev||moved.record===null||moved.record.token!==record.token){
   await rename(claimed,lock).catch(()=>undefined);
   return false;
  }
 }catch{return false;}
 await unlink(claimed).catch(()=>undefined);
 return true;
}

async function tryAcquireLock(lock:string):Promise<LockAttempt>{
 const token=randomUUID();
 let handle:Awaited<ReturnType<typeof open>>|undefined;
 try{
  handle=await open(lock,'wx',0o600);
 }catch(error){
  // A lock that cannot even be created (permissions, read-only profile dir) is a write refusal, not a crash:
  // the caller must never see a raw fs error instead of a code it can explain.
  if(codeOf(error)!=='EEXIST')throw new RemoteError('mcp/write-locked','MCP_PROFILE_LOCK_BUSY: the profile patch lock could not be created',{});
  const read=await readLockRecord(lock);
  if(read.missing)return {acquired:false,retry:true};
  if(read.record===null)return {acquired:false,retry:false};
  if(!await lockIsStale(read.record))return {acquired:false,retry:false};
  return {acquired:false,retry:await claimStaleLock(lock,read.record)};
 }
 try{
  const record:LockRecord={pid:process.pid,start:await processStartOf(process.pid),time:Date.now(),ttl:LOCK_TTL_MS,token};
  await handle.writeFile(JSON.stringify(record),'utf8');
 }catch{
  await handle.close().catch(()=>undefined);
  await unlink(lock).catch(()=>undefined);
  throw new RemoteError('mcp/write-locked','MCP_PROFILE_LOCK_BUSY: the profile patch lock could not be created',{});
 }
 await handle.close().catch(()=>undefined);
 return {acquired:true,token};
}

/** Release only a lock whose token is still ours: if the lock was taken over (e.g. after an over-long
 *  operation), the new owner's file must survive. */
async function releaseLock(lock:string,token:string):Promise<void>{
 try{
  const text=await readFile(lock,'utf8');
  const value=JSON.parse(text) as {token?:unknown};
  if(value.token!==token)return;
 }catch{return;}
 await unlink(lock).catch(()=>undefined);
}

async function withPatchLock<T>(path:string,work:()=>Promise<T>):Promise<T> {
 const lock=path+LOCK_SUFFIX;
 const deadline=Date.now()+LOCK_WAIT_MS;
 let token:string|null=null;
 for(;;){
  const attempt=await tryAcquireLock(lock);
  if(attempt.acquired){token=attempt.token;break;}
  if(attempt.retry){
   if(Date.now()>=deadline)break;
   continue;
  }
  if(Date.now()>=deadline)break;
  await sleep(LOCK_RETRY_MS);
 }
 if(token===null)throw new RemoteError('mcp/write-locked','MCP_PROFILE_LOCK_BUSY: another writer is editing the profile patch',{});
 try{
  return await work();
 }finally{
  await releaseLock(lock,token);
 }
}

/** The same lock the patch writer uses, exported so a caller that writes another profile file can serialize
 * with it (ADR-032 D5: one lock, two files, one transaction). */
export const withProfileLock=withPatchLock;

/** A patch write refusal that keeps the underlying code/message: the detail must name EPERM, never the suite's
 * own wrapper code (ADR-032 D5: the original failure is never swallowed). */
function writeFailure(detail:string,error:unknown):RemoteError {
 const cause=failureOf(error);
 return new RemoteError('mcp/write-failed','MCP_PROFILE_WRITE_FAILED: '+detail,{code:cause.code,message:cause.message});
}
/** Stage a patch replacement without renaming it: the caller may need to write a second file first and rename
 * both in a fixed order (ADR-032 D5). `commit` renames; `rollback` only drops the temporary file. */
async function stagePatchText(path:string,text:string):Promise<{commit:()=>Promise<void>;rollback:()=>Promise<void>}> {
 await mkdir(dirname(path),{recursive:true});
 const backup=path+BACKUP_SUFFIX;
 const temporary=path+'.omnisurge-'+String(process.pid)+'.tmp';
 let hadFile=false;
 try{
  await copyFile(path,backup);
  hadFile=true;
 }catch(error){
  if(codeOf(error)!=='ENOENT')throw error;
 }
 try{
  await writeFile(temporary,text,'utf8');
  parsePatch(text);
 }catch(error){
  await unlink(temporary).catch(()=>undefined);
  if(error instanceof RemoteError)throw error;
  throw writeFailure('the profile patch was not changed',error);
 }
 return {
  commit:async():Promise<void>=>{
   try{
    await rename(temporary,path);
   }catch(error){
    await unlink(temporary).catch(()=>undefined);
    if(hadFile){
     try{
      await copyFile(backup,path);
     }catch{/* the rollback is best effort; the error below names the original cause */}
    }
    if(error instanceof RemoteError)throw error;
    throw writeFailure('the profile patch was not changed',error);
   }
  },
  rollback:async():Promise<void>=>{await unlink(temporary).catch(()=>undefined);},
 };
}

/** The one-shot form: stage, then commit. */
async function writePatchAtomic(path:string,text:string):Promise<void> {
 const staged=await stagePatchText(path,text);
 await staged.commit();
}

/** Only the fields the draft actually names; an absent field is "leave the stored value alone". */
const AUTHORIZATION_TIMEOUT_MIN_MS=1000;
const AUTHORIZATION_TIMEOUT_MAX_MS=600_000;
/** The stdio launch facts an edit form may show (ADR-055, 0.2.0-13). A launch command is not a credential:
 * the secret in a stdio row is its env values, and those stay counts. Only a row this profile owns **and may
 * edit** carries the three keys; a bundle/loader row and an official-manager row keep their launch line at
 * their owner, so a third-party command/args/cwd (API keys, private registry tokens, internal paths) never
 * crosses the Host boundary. An HTTP row gets none of the three keys rather than three empty ones, so
 * "absent" and "empty" stay distinguishable on the page. */
function stdioFactsOf(transport:McpServerTransport,config:Record<string,unknown>,editable:boolean):{command?:string;args?:string[];cwd?:string} {
 if(!editable||transport!=='stdio')return {};
 const command=typeof config.command==='string'?config.command:'';
 const args=Array.isArray(config.args)?config.args.filter((arg):arg is string=>typeof arg==='string'):[];
 const cwd=typeof config.cwd==='string'?config.cwd:'';
 return {command,args,...(cwd!==''?{cwd}:{})};
}
/** The two non-secret facts an OAuth row exposes so its edit form can show and change them (0.2.0-5). A client id
 * is not a credential — the secret stays in the credential service — so the catalog may carry it. Every other row
 * omits both keys instead of inventing a default, and `credentialId` is never part of this shape. */
function oauthFactsOf(clientPackage:string,config:Record<string,unknown>):{staticClientId?:string;authorizationTimeoutMs?:number} {
 if(clientPackage!==SUITE_OAUTH_CLIENT&&clientPackage!==OAUTH_CLIENT)return {};
 const staticClientId=typeof config.staticClientId==='string'?config.staticClientId:'';
 const timeout=config.authorizationTimeoutMs;
 return {staticClientId,...(typeof timeout==='number'&&Number.isFinite(timeout)?{authorizationTimeoutMs:timeout}:{})};
}
/** The one list-to-object fold for headers/env (ADR-035 controlled exception: an entry without a usable
 * key is an empty form row and is skipped; a non-string value becomes an empty string). An all-empty list
 * folds to an empty object, which is a named, empty field — never "not named" (ADR-055). */
function pairsObject(pairs:Array<{key:string;value:string}>):Record<string,string> {
 const out:Record<string,string>={};
 for(const entry of pairs)if(entry&&typeof entry.key==='string'&&entry.key.length>0)out[entry.key]=typeof entry.value==='string'?entry.value:'';
 return out;
}
/** A draft field is "named" when it carries a value: `undefined`, `null` and a blank string all mean "not named"
 * (ADR-035 D3). Every field uses this one predicate so "named but invalid" cannot differ per field. The single
 * deliberate exception is `transport`, whose blank string is a value no row may have — see `updateConfig`. */
const draftNames=(value:unknown):boolean=>value!==undefined&&value!==null&&!(typeof value==='string'&&value.trim()==='');
/** `kind` is the row's fact, resolved by the caller: an add takes it from the draft (the page names it), an edit
 * derives it from the stored row's package (ADR-035 D3). Reading `draft.kind` here would make the edit path a
 * second, silently different semantic. */
function draftFacts(draft:McpServerDraft,kind:McpServerKind|undefined):{name:string;transport:McpServerTransport|null;config:Record<string,unknown>} {
 const name=typeof draft?.name==='string'?draft.name.trim():'';
 if(!SERVER_NAME_PATTERN.test(name))throw invalid('serverName must match [A-Za-z0-9_-]{1,32}',{field:'name',reason:'pattern'});
 const raw=draft?.transport;
 const transport=raw==='stdio'||raw==='streamable-http'?raw:null;
 const config:Record<string,unknown>={};
 if(typeof draft.url==='string'&&draft.url.trim().length>0)config.url=draft.url.trim();
 if(typeof draft.command==='string'&&draft.command.trim().length>0)config.command=draft.command.trim();
 if(Array.isArray(draft.args))config.args=draft.args.filter(arg=>typeof arg==='string');
 if(typeof draft.cwd==='string'&&draft.cwd.trim().length>0)config.cwd=draft.cwd.trim();
 if(typeof draft.toolCallTimeoutMs==='number'&&Number.isFinite(draft.toolCallTimeoutMs)&&draft.toolCallTimeoutMs>0)config.toolCallTimeoutMs=Math.trunc(draft.toolCallTimeoutMs);
 if(typeof draft.failOnStartupError==='boolean')config.failOnStartupError=draft.failOnStartupError;
 // CONTROLLED EXCEPTION (ADR-035 D3 boundary, maintained with the spec layer): element shape is retained rather
 // than refused. An entry without a usable key is an empty form row and is skipped; a non-string value is stored
 // as an empty string. Rejecting either would couple this validator to the page form, so it is a named exception
 // with its own test anchor instead of a silent filter; the named field itself is validated before this runs.
 // ADR-055 (0.2.0-13): a NAMED list is written even when it is empty. It used to be dropped as "nothing
 // to write", which left the stored object untouched — so a user who cleared every row had no way to empty
 // the field at all (the spec already says an empty array is a named, empty field). One semantic for both
 // arrays: named means the field's new value is exactly what the draft says, empty included.
 if(Array.isArray(draft.headers))config.headers=pairsObject(draft.headers);
 if(Array.isArray(draft.env))config.env=pairsObject(draft.env);
 // The OAuth client is the only one with these two facts (0.2.0-5): a pre-registered client id for an AS that
 // refuses dynamic registration, and how long the browser/callback wait may last.
 if(kind==='oauth'){
  if(typeof draft.staticClientId==='string'&&draft.staticClientId.trim().length>0)config.staticClientId=draft.staticClientId.trim();
  if(draftNames(draft.authorizationTimeoutMs))config.authorizationTimeoutMs=draft.authorizationTimeoutMs;
 }
 return {name,transport,config};
}

/** Which fields a row may name depends on the client that loads it (0.2.0-5): the OAuth client has no env/headers,
 * and the dual/official clients have no client id or authorization timeout. A named field must be valid for the
 * row or be refused — silently dropping it would be a second hidden semantic (ADR-035 D3, AGENTS §8.3).
 *
 * This reads the draft itself, never the filtered config: a field that is present but empty or wrongly typed is
 * still named. `undefined`, `null` and a blank string are the only ways to say "not named". Messages name the
 * field and the expectation and never echo the value. One semantic for add and edit: the page hides those fields,
 * but Remote is a public entry point. */
function assertDraftShape(draft:McpServerDraft,kind:McpServerKind|undefined):void {
 const named=draftNames;
 const oauth=kind==='oauth';
 const clientId=draft.staticClientId;
 const timeout=draft.authorizationTimeoutMs;
 // R6: a named endpoint fact must be the documented string. A number/object used to fall through
 // `draftFacts`'s type filter and become "not named", so an edit silently kept the stored value while
 // reporting success. The refusal names the field before the endpoint-required checks, for add and edit.
 if(named(draft.url)&&typeof draft.url!=='string')throw invalid('url must be a string when it is named',{field:'url',reason:'wrong-type'});
 if(named(draft.command)&&typeof draft.command!=='string')throw invalid('command must be a string when it is named',{field:'command',reason:'wrong-type'});
 if(oauth){
  if(named(draft.headers))throw invalid('an OAuth row has no custom headers: remove the named field',{field:'headers',reason:'not-allowed'});
  if(named(draft.env))throw invalid('an OAuth row has no environment variables: remove the named field',{field:'env',reason:'not-allowed'});
  if(named(clientId)&&typeof clientId!=='string')throw invalid('staticClientId must be a string when it is named',{field:'staticClientId',reason:'wrong-type'});
  if(named(timeout)){
   if(typeof timeout!=='number'||!Number.isInteger(timeout)||timeout<AUTHORIZATION_TIMEOUT_MIN_MS||timeout>AUTHORIZATION_TIMEOUT_MAX_MS)throw invalid('authorizationTimeoutMs must be an integer from 1000 to 600000',{field:'authorizationTimeoutMs',reason:'out-of-range',min:AUTHORIZATION_TIMEOUT_MIN_MS,max:AUTHORIZATION_TIMEOUT_MAX_MS});
  }
  return;
 }
 // A named list must be a list on every row: an object or a scalar used to be filtered away as if it were
 // absent, which is the same hidden second semantic this function exists to remove.
 if(named(draft.headers)&&!Array.isArray(draft.headers))throw invalid('headers must be a list of {key,value} entries',{field:'headers',reason:'wrong-type'});
 if(named(draft.env)&&!Array.isArray(draft.env))throw invalid('env must be a list of {key,value} entries',{field:'env',reason:'wrong-type'});
 if(named(clientId)){
  if(typeof clientId!=='string')throw invalid('staticClientId must be a string when it is named',{field:'staticClientId',reason:'wrong-type'});
  if(clientId.trim().length>0)throw invalid('staticClientId belongs to an OAuth row only',{field:'staticClientId',reason:'not-allowed'});
 }
 if(named(timeout)){
  if(typeof timeout!=='number')throw invalid('authorizationTimeoutMs must be a number when it is named',{field:'authorizationTimeoutMs',reason:'wrong-type'});
  throw invalid('authorizationTimeoutMs belongs to an OAuth row only',{field:'authorizationTimeoutMs',reason:'not-allowed'});
 }
}
/** A new row must name its transport and its endpoint: there is nothing stored to fall back on. */
function createConfig(draft:McpServerDraft):{name:string;transport:McpServerTransport;config:Record<string,unknown>} {
 // `kind` is a named field here too: a value that is neither documented kind is refused, never silently treated
 // as static. The edit path refuses a conflicting kind the same way — one semantic for both entries (AGENTS §8.3).
 if(draftNames(draft.kind)&&draft.kind!=='static'&&draft.kind!=='oauth')throw invalid('kind must be static or oauth',{field:'kind',reason:'invalid-value'});
 const facts=draftFacts(draft,draft.kind);
 const transport=facts.transport;
 if(transport===null)throw invalid('transport must be stdio or streamable-http',{field:'transport',reason:'required'});
 // One semantic for every entry point (AGENTS §8.3): the page forces OAuth rows onto HTTP, and a direct Remote
 // call must not silently produce an official static stdio row instead — that is a different row than asked for.
 if(draft.kind==='oauth'&&transport==='stdio')throw invalid('an OAuth row only supports the HTTP transport',{field:'transport',reason:'transport-mismatch'});
 assertDraftShape(draft,draft.kind);
 if(transport==='streamable-http'&&typeof facts.config.url!=='string')throw invalid('the HTTP transport needs a URL',{field:'url',reason:'required'});
 if(transport==='stdio'&&typeof facts.config.command!=='string')throw invalid('the stdio transport needs a command',{field:'command',reason:'required'});
 return {name:facts.name,transport,config:{transport,serverName:facts.name,...facts.config}};
}

/** An edit replaces only what it names. The page never receives the stored endpoint or credential values, so
 * requiring them here would force every edit to retype facts the user cannot see. */
/** An edit draft carries no `kind` (the page only sends it on add), so the row's package decides which fields the
 * row may name — the same source the adapter table uses for transport and client identity. */
function updateConfig(draft:McpServerDraft,row:PatchRow,kind:McpServerKind):{name:string;transport:McpServerTransport;config:Record<string,unknown>} {
 // `kind` is a new-row fact: an edit that names a different one is a conflict, not a no-op to swallow. It is
 // checked first because it decides which row this draft is describing at all.
 if(draftNames(draft.kind)&&draft.kind!==kind)throw invalid('kind is a new-row fact: an edit must not name a different one',{field:'kind',reason:'kind-conflict'});
 const facts=draftFacts(draft,kind);
 assertDraftShape(draft,kind);
 // A named transport must be one of the two the row may have. `''` is refused here rather than treated as "not
 // named": no row may carry it, and the add path already refuses it — the asymmetry would be a second semantic.
 // Everything else follows `draftNames`, where a blank string means "not named".
 if(draft.transport!==undefined&&draft.transport!==null&&draft.transport!=='stdio'&&draft.transport!=='streamable-http')throw invalid('transport must be stdio or streamable-http',{field:'transport',reason:'invalid-value'});
 const stored=transportOf(row.config)??'streamable-http';
 const transport=facts.transport??stored;
 if(transport!==stored){
  if(transport==='streamable-http'&&typeof facts.config.url!=='string')throw invalid('switching to the HTTP transport needs a URL',{field:'url',reason:'required'});
  if(transport==='stdio'&&typeof facts.config.command!=='string')throw invalid('switching to the stdio transport needs a command',{field:'command',reason:'required'});
 }
 return {name:facts.name,transport,config:{transport,serverName:facts.name,...facts.config}};
}

function nextRowId(base:string,used:Set<string>):string {
 if(!used.has(base))return base;
 for(let index=2;index<1000;index+=1){
  const candidate=base+'-'+String(index);
  if(!used.has(candidate))return candidate;
 }
 throw invalid('cannot derive a unique row id',{field:'rowId',reason:'not-unique'});
}

async function waitFor(loader:LoaderLike|undefined,predicate:(entries:LoaderEntryLike[])=>boolean,timeoutMs=RELOAD_WAIT_MS):Promise<boolean> {
 const deadline=Date.now()+timeoutMs;
 for(;;){
  if(predicate(loadedEntries(loader)))return true;
  if(Date.now()>=deadline)return false;
  await sleep(200);
 }
}

const managedNameOf=(rowId:string):string|null=>rowId.startsWith(MANAGED_ROW_PREFIX)?rowId.slice(MANAGED_ROW_PREFIX.length):null;

function managedMissing():RemoteError{
 return new RemoteError('mcp/server-not-editable','MCP_SERVER_NOT_EDITABLE: this server is managed by the official MCP manager',{});
}
/** F2a: on rc.2 only the Suite's own client rows may use the profile patch. A historical official-client
 * static row or a bundle-provided row belongs to another owner and is read-only here. */
function externalRow():RemoteError{
 return new RemoteError('mcp/server-not-editable','MCP_SERVER_NOT_EDITABLE: this row is provided by another client or bundle; edit it at its owner',{});
}
/** F6: a directory read failure is not “no servers”. Writes that depend on the directory (duplicate-name
 * checks, managed row lookup) must fail closed instead of writing against an empty catalog. */
function catalogUnreadable(issue:McpCatalogIssue):RemoteError{
 return new RemoteError('mcp/catalog-unreadable','MCP_CATALOG_UNREADABLE: the official MCP directory could not be read; no write was attempted',{code:issue.code,raw:issue.raw});
}
function managedRowsForWrite(authority:ManagedAuthority):ReturnType<typeof managedCatalogRead>['rows']{
 const read=managedCatalogRead(authority);
 if(read.issue!==null)throw catalogUnreadable(read.issue);
 return read.rows;
}

/** ADR-094: the official manager owns generic servers. The draft keeps its existing shape; only the storage
 *  (config.servers via the Settings revision fence) differs from the legacy profile-patch path. */
async function addManagedServer(ctx:McpServerContext,draft:McpServerDraft):Promise<McpServerMutation>{
 const authority=ctx.managed;
 if(!authority)throw unavailable();
 const {name,transport}=createConfig(draft);
 if(managedRowsForWrite(authority).some(row=>row.name===name)||loadedEntries(ctx.loader).some(entry=>serverNameOf(entry)===name))throw new RemoteError('mcp/server-exists','MCP_SERVER_EXISTS: a server with this name already exists',{});
 await managedWrite(authority,name,managedEntryFromDraft(null,draft,transport));
 return {mode:'added',rowId:MANAGED_ROW_PREFIX+name,name,applied:'live'};
}

async function updateManagedServer(ctx:McpServerContext,name:string,rowId:string,draft:McpServerDraft):Promise<McpServerMutation>{
 const authority=ctx.managed;
 if(!authority)throw managedMissing();
 const row=managedRowsForWrite(authority).find(item=>item.name===name);
 if(!row)throw new RemoteError('mcp/server-missing','MCP_SERVER_MISSING: no such managed server exists',{});
 if(typeof draft?.name==='string'&&draft.name.trim().length>0&&draft.name.trim()!==name)throw invalid('renaming a managed server is not supported; delete it and add the new name',{field:'name',reason:'not-editable'});
 // ADR-094: a managed row is a static server. An edit that names another kind is the same conflict the
 // patch path refuses; it must not be silently accepted as a static update.
 if(draftNames(draft.kind)&&draft.kind!=='static')throw invalid('kind is a new-row fact: a managed server is static',{field:'kind',reason:'kind-conflict'});
 assertDraftShape(draft,'static');
 if(draft.transport!==undefined&&draft.transport!==null&&draft.transport!=='stdio'&&draft.transport!=='streamable-http')throw invalid('transport must be stdio or streamable-http',{field:'transport',reason:'invalid-value'});
 const transport=draft.transport==='stdio'||draft.transport==='streamable-http'?draft.transport:transportOf(row.entry)??'streamable-http';
 const command=typeof draft.command==='string'&&draft.command.trim().length>0?draft.command:row.entry.command;
 const url=typeof draft.url==='string'&&draft.url.trim().length>0?draft.url:row.entry.url;
 // The official schema rejects an empty endpoint; name the missing field here instead of letting the write
 // fail as a generic managed-write-failed (the patch path already reports draft-invalid for the same fact).
 if(transport==='stdio'&&(typeof command!=='string'||command.trim().length===0))throw invalid('the stdio transport needs a command',{field:'command',reason:'required'});
 if(transport==='streamable-http'&&(typeof url!=='string'||url.trim().length===0))throw invalid('the HTTP transport needs a URL',{field:'url',reason:'required'});
 await managedWrite(authority,name,managedEntryFromDraft(row.entry,draft,transport));
 return {mode:'updated',rowId,name,applied:'live'};
}

export async function addMcpServer(ctx:McpServerContext,draft:McpServerDraft):Promise<McpServerMutation> {
 if(!ctx.managed)throw unsupportedRuntime();
 if(draft?.kind!=='oauth')return addManagedServer(ctx,draft);
 const path=ctx.patchPath;
 if(!path)throw unavailable();
 const {name,config}=createConfig(draft);
 // ADR-094: an OAuth row still lives in the profile patch, but its name must not shadow an official
 // managed entry — the two would register the same serverName and collide at the tool table.
 if(ctx.managed&&managedRowsForWrite(ctx.managed).some(row=>row.name===name))throw new RemoteError('mcp/server-exists','MCP_SERVER_EXISTS: the official MCP manager already has this name',{});
 return withPatchLock(path,async()=>{
  const text=await readPatchText(path);
  const doc=parsePatch(text);
  const entries=loadedEntries(ctx.loader);
  if(entries.some(entry=>serverNameOf(entry)===name))throw new RemoteError('mcp/server-exists','MCP_SERVER_EXISTS: a server with this name is already loaded',{});
  const rows=insertRows(doc);
  if(rows.some(row=>row.serverName===name))throw new RemoteError('mcp/server-exists','MCP_SERVER_EXISTS: this name is already in the profile patch',{});
  const used=new Set<string>([...entries.map(entry=>entry.options.id),...rows.map(row=>row.rowId)]);
  const rowId=nextRowId('mcp-'+name,used);
  // ADR-095 D6.3: an OAuth row is the only new profile-patch row this page writes; static rows are official.
  const packageName=SUITE_OAUTH_CLIENT;
  if(!isSeq(doc.contents))throw unreadable();
  (doc.contents as {add:(value:unknown)=>void}).add({insert:[{id:rowId,name:packageName,config}]});
  await writePatchAtomic(path,String(doc));
  // A row that is merely present is still settling: the loader has not finished mounting it, so the
  // mutation must report `pending` until its state leaves `pending` (running/failed/disabled are all
  // settled facts — a failed start is still an applied reload, and the list shows that state).
  const applied=await waitFor(ctx.loader,list=>list.some(entry=>entry.options.id===rowId&&serverNameOf(entry)===name&&stateOf(entry)!=='pending'),ctx.reloadWaitMs);
  return {mode:'added',rowId,name,applied:applied?'live':'pending'};
 });
}

export async function updateMcpServer(ctx:McpServerContext,rowId:string,draft:McpServerDraft):Promise<McpServerMutation> {
 if(!ctx.managed)throw unsupportedRuntime();
 const managedName=managedNameOf(rowId);
 if(managedName!==null)return updateManagedServer(ctx,managedName,rowId,draft);
 const path=ctx.patchPath;
 if(!path)throw unavailable();
 return withPatchLock(path,async()=>{
  const text=await readPatchText(path);
  const doc=parsePatch(text);
  const rows=insertRows(doc);
  const row=rows.find(item=>item.rowId===rowId);
  if(!row)throw new RemoteError('mcp/server-not-editable','MCP_SERVER_NOT_EDITABLE: this row is not owned by the profile patch',{});
  const clientPackage=row.packageName??'';
  const clientSource=clientSourceOf(clientPackage);
  if(!isEditablePatchSource(clientPackage,clientSource))throw externalRow();
  const kind=kindOf(row.packageName??'');
  const {name,config}=updateConfig(draft,row,kind);
  // Same semantic as the add path (AGENTS §8.3): a row loaded by an adapter client only speaks streamable-http,
  // so editing it into stdio would write a row that cannot start. The package is the row's fact, not the draft's.
  if(config.transport==='stdio'&&CLIENT_ADAPTERS[row.packageName??'']!==undefined)throw invalid('this row is loaded by an HTTP-only client: delete it and add a stdio row instead',{field:'row',reason:'not-editable'});
  if(name!==row.serverName){
   if((ctx.managed&&managedRowsForWrite(ctx.managed).some(item=>item.name===name))
    ||loadedEntries(ctx.loader).some(entry=>entry.options.id!==rowId&&serverNameOf(entry)===name)
    ||rows.some(item=>item.rowId!==rowId&&item.serverName===name)){
    throw new RemoteError('mcp/server-exists','MCP_SERVER_EXISTS: a server with this name already exists',{});
   }
  }
  const contents=doc.contents;
  if(!isSeq(contents))throw unreadable();
  const outer=contents.items[row.outerIndex];
  if(!isMap(outer))throw unreadable();
  const insert=outer.get('insert');
  if(!isSeq(insert))throw unreadable();
  const inner=insert.items[row.innerIndex];
  if(!isMap(inner))throw unreadable();
  // Keep fields this page does not own; only the keys the draft names are replaced. A transport switch also
  // drops the endpoint keys of the transport being left behind, so the row never carries two endpoints.
  const merged:Record<string,unknown>={...row.config,...config};
  if((transportOf(row.config)??'streamable-http')!==(config.transport as string)){
   if(config.transport==='stdio')delete merged.url;
   else{delete merged.command;delete merged.args;delete merged.cwd;}
  }
  if(clientSource==='official')delete merged.failOnStartupError;
  setMapValue(inner,'config',doc.createNode(merged));
  const targetDisabled=typeof draft.enabled==='boolean'?!draft.enabled:undefined;
  if(targetDisabled!==undefined){
   if(targetDisabled)setMapValue(inner,'disabled',true);
   else (inner as {delete?:(key:string)=>void}).delete?.('disabled');
   for(let i=contents.items.length-1;i>=0;i-=1){
    const item=contents.items[i];
    if(!isMap(item)||item.has('insert')||item.get('insert')!==undefined)continue;
    if(toPlain(item.get('id'))!==rowId)continue;
    const rawName=toPlain(item.get('name'));
    const itemName=typeof rawName==='string'&&rawName.length>0?rawName:'';
    if(itemName!==''&&itemName!==(row.packageName??''))continue;
    if(targetDisabled){
     if(item.get('disabled')!==undefined)setMapValue(item,'disabled',true);
    }else{
     (item as {delete?:(key:string)=>void}).delete?.('disabled');
     const pairs=(item as {items?:Array<{key?:unknown}>}).items??[];
     if(pairs.every(pair=>{const key=toPlain(pair?.key);return key==='id'||key==='name';})){
      contents.items.splice(i,1);
     }
    }
   }
  }
  await writePatchAtomic(path,String(doc));
  // A row that is merely present is still settling: the loader has not finished mounting it, so the
  // mutation must report `pending` until its state leaves `pending` (running/failed/disabled are all
  // settled facts — a failed start is still an applied reload, and the list shows that state).
  const applied=await waitFor(ctx.loader,list=>{
   const entry=list.find(item=>item.options.id===rowId);
   if(targetDisabled!==undefined){
    if(targetDisabled)return mutationSettled(entry,true);
    return entry!==undefined&&serverNameOf(entry)===name&&mutationSettled(entry,false);
   }
   if(row.disabled)return entry===undefined||stateOf(entry)!=='pending';
   return entry!==undefined&&serverNameOf(entry)===name&&stateOf(entry)!=='pending';
  },ctx.reloadWaitMs);
  return {mode:'updated',rowId,name,applied:applied?'live':'pending'};
 });
}

/** ADR-122: bundle-provided (origin:'loaded') rows get a row-level enabled toggle through the
 * profile patch's documented disabled override. This never edits the bundle payload and never removes
 * the package; profile rows keep the delete path and managed rows keep the official manager path. */
export async function setMcpServerEnabled(ctx:McpServerContext,rowId:string,enabled:boolean):Promise<McpServerMutation> {
 if(managedNameOf(rowId)!==null)throw managedMissing();
 if(!ctx.managed)throw unsupportedRuntime();
 const path=ctx.patchPath;
 if(!path)throw unavailable();
 return withPatchLock(path,async()=>{
  const text=await readPatchText(path);
  const doc=parsePatch(text);
  const contents=doc.contents;
  if(!isSeq(contents))throw unreadable();
  if(insertRows(doc).some(row=>row.rowId===rowId)){
   throw new RemoteError('mcp/server-not-editable','MCP_SERVER_NOT_EDITABLE: this row is owned by the profile patch; use the delete path',{});
  }
  const entry=loadedEntries(ctx.loader).find(item=>item.options.id===rowId);
  if(entry===undefined){
   throw new RemoteError('mcp/server-missing','MCP_SERVER_MISSING: no such bundle-provided server is loaded',{});
  }
  // ADR-122 D2: the official manager and profile rows keep their own ownership; a Loader entry is not
  // proof that it is an MCP server, so the row name must resolve from a real MCP config. Never fall back to
  // the row id: that would let a non-MCP plugin row be written as disabled. A loaded non-official MCP client
  // row is bundle-provided and may use the row-level override; its config remains read-only elsewhere.
  const clientPackage=typeof entry.options.name==='string'?entry.options.name:'';
  if(clientPackage===OFFICIAL_CLIENT||clientPackage===OFFICIAL_SERVER_ROW)throw managedMissing();
  if(clientSourceOf(clientPackage)!=='suite')throw externalRow();
  const name=serverNameOf(entry);
  if(name===null)throw new RemoteError('mcp/server-not-editable','MCP_SERVER_NOT_EDITABLE: this loaded row is not an MCP server',{});
  const target=!enabled;
  const current=stateOf(entry)==='disabled';
  // `dsh-app-boot` applies top-level overrides in array order; the last applicable override for an id wins,
  // while an override whose `name` does not match the loaded package is skipped. Mutating the first match can
  // therefore write a value the loader immediately overrides, or leave the last entry untouched forever.
  let overrideNode: unknown;
  for(const item of contents.items){
   if(!isMap(item)||item.get('insert')!==undefined)continue;
   if(toPlain(item.get('id'))!==rowId)continue;
   const itemName=toPlain(item.get('name'));
   if(typeof itemName==='string'&&itemName.length>0&&itemName!==clientPackage)continue;
   // A later override with unrelated keys does not erase an earlier disabled value: dsh-app-boot assigns
   // only the keys present on each entry. Follow the last applicable entry that actually defines
   // `disabled`; only append a new override when none does.
   if(item.get('disabled')===undefined)continue;
   overrideNode=item;
  }
  const stored=isMap(overrideNode)?toPlain(overrideNode.get('disabled')):undefined;
  const waitForSettled=async()=>waitFor(ctx.loader,list=>{
   const currentEntry=loadedEntries({entries:()=>list}).find(item=>item.options.id===rowId);
   return mutationSettled(currentEntry,target);
  },ctx.reloadWaitMs);
  const alreadyPersisted=isMap(overrideNode)&&stored===target;
  if(alreadyPersisted){
   if(mutationSettled(entry,target))return {mode:enabled?'enabled':'disabled',rowId,name,applied:'live'};
   const settled=await waitForSettled();
   return {mode:enabled?'enabled':'disabled',rowId,name,applied:settled?'live':'pending'};
  }
  if(current===target&&stored===undefined){
   if(mutationSettled(entry,target))return {mode:enabled?'enabled':'disabled',rowId,name,applied:'live'};
   const settled=await waitForSettled();
   return {mode:enabled?'enabled':'disabled',rowId,name,applied:settled?'live':'pending'};
  }
  if(isMap(overrideNode))setMapValue(overrideNode,'disabled',target);
  else(contents as {add:(value:unknown)=>void}).add({id:rowId,disabled:target});
  await writePatchAtomic(path,String(doc));
  const applied=await waitForSettled();
  return {mode:enabled?'enabled':'disabled',rowId,name,applied:applied?'live':'pending'};
 });
}

export async function removeMcpServer(ctx:McpServerContext,rowId:string):Promise<McpServerMutation> {
 if(!ctx.managed)throw unsupportedRuntime();
 const managedName=managedNameOf(rowId);
 if(managedName!==null){
  const managedRow=managedRowsForWrite(ctx.managed).find(row=>row.name===managedName);
  if(managedRow===undefined)throw new RemoteError('mcp/server-missing','MCP_SERVER_MISSING: no such managed server exists',{});
  if(managedRow.inherited===true)throw new RemoteError('mcp/server-inherited','MCP_SERVER_INHERITED: this server comes from the composition base layer and cannot be deleted here; disable or override it instead',{});
  // ADR-032 D5：旁路文件里的用途键随条目一起删。官方条目与旁路文件不是同一份存储，先提交旁路、
  // 再删条目；条目删除失败就把旁路回滚（服务器仍在，用途也仍在），不留“服务器没了、用途还在”的半态。
  const removal=ctx.purposes?await ctx.purposes.removal(rowId):null;
  if(removal)await removal.commit();
  try{
   await managedWrite(ctx.managed,managedName,null);
  }catch(error){
   if(removal){
    const rollback=await removal.rollback();
    if(!rollback.ok)throw new RemoteError('mcp/managed-write-failed','MCP_MANAGED_WRITE_FAILED: the official MCP manager refused this change and the purpose file could not be restored',{reason:'refused',detail:'purpose rollback failed'});
   }
   throw error;
  }
  if(removal){removal.settle();await removal.cleanup();}
  return {mode:'removed',rowId,name:managedName,applied:'live'};
 }
 const path=ctx.patchPath;
 if(!path)throw unavailable();
 return withPatchLock(path,async()=>{
  const text=await readPatchText(path);
  const doc=parsePatch(text);
  const contents=doc.contents;
  if(!isSeq(contents))throw unreadable();
  const row=insertRows(doc).find(item=>item.rowId===rowId);
  if(!row){
   if(loadedEntries(ctx.loader).some(item=>item.options.id===rowId))throw externalRow();
   throw new RemoteError('mcp/server-missing','MCP_SERVER_MISSING: no such server row is stored in the profile patch',{});
  }
  // ADR-126 D1 / ADR-161: only Suite-owned or local official-client patch rows may be deleted; official
  // connectors server rows, external-legacy, unknown, and bundle-loaded rows stay read-only.
  const clientPackage=row.packageName??'';
  if(!isEditablePatchSource(clientPackage,clientSourceOf(clientPackage)))throw externalRow();
  const name=row.serverName??rowId;
  const outer=contents.items[row.outerIndex];
  if(!isMap(outer))throw unreadable();
  const insert=outer.get('insert');
  if(!isSeq(insert))throw unreadable();
  if(insert.items.length<=1)contents.items.splice(row.outerIndex,1);
  else insert.items.splice(row.innerIndex,1);
  // ADR-126 same-mechanism sweep: delete any matching top-level non-insert overrides after removing the
  // insert row (keeping outerIndex valid above, then walking backwards so splices never shift indices).
  for(let i=contents.items.length-1;i>=0;i-=1){
   const item=contents.items[i];
   if(!isMap(item)||item.has('insert')||item.get('insert')!==undefined)continue;
   if(toPlain(item.get('id'))!==rowId)continue;
   const rawName=toPlain(item.get('name'));
   const itemName=typeof rawName==='string'&&rawName.length>0?rawName:'';
   if(itemName!==''&&itemName!==(row.packageName??''))continue;
   contents.items.splice(i,1);
  }
  // ADR-032 D5: deleting a row is one transaction over two files — the cleaned purposes and the patch. Both
  // temporary files exist before either rename, the purpose file is renamed first, and a failed patch rename
  // rolls the purpose file back. A rollback that also fails is reported as a partial deletion with both files'
  // current state; it is never retried over the user's bytes and never reported as success.
  const patch=await stagePatchText(path,String(doc));
  const removal:PurposeRemoval|null=ctx.purposes?await ctx.purposes.removal(rowId):null;
  if(removal){
   try{
    await removal.commit();
   }catch(error){
    await patch.rollback();
    // The purpose rename is the first rename, so nothing was renamed: both files keep their old bytes. The
    // caller sees one code for "the deletion did not happen", with the failing step and its reason inside.
    // ADR-037 D5: a deletion that lost the CAS is the same semantics as a stale write, so it carries the same
    // outer code (mcp/purpose-conflict). One code per semantics — the page must not read details to know it is a
    // conflict, and the generic failure sentence must not stand in for it.
    if(failureOf(error).code==='mcp/purpose-conflict')throw error;
    throw new RemoteError('mcp/purpose-write-failed','MCP_PURPOSE_WRITE_FAILED: the deletion was not applied; both files keep their old bytes',{step:'purpose-rename',...failureOf(error)});
   }
  }
  try{
   await patch.commit();
  }catch(error){
   await patch.rollback();
   if(removal){
    const rolled=await removal.rollback();
    if(!rolled.ok){
     const detail:McpPurposePartialDetail={patch:await fileStateOf(path,text,String(doc)),purpose:await fileStateOf(removal.path,removal.oldText,removal.newText)};
     throw new RemoteError('mcp/purpose-partial','MCP_PURPOSE_PARTIAL: the row was not removed and the bypass file may be half-written',detail);
    }
    // Both files are back to their old bytes: same outcome state as a first-rename failure, so the same code.
    throw new RemoteError('mcp/purpose-write-failed','MCP_PURPOSE_WRITE_FAILED: the deletion was rolled back; both files keep their old bytes',{step:'patch-rename',...failureOf(error)});
   }
   throw error;
  }
  removal?.settle();
 // F3: the purpose backup was this transaction's rollback source, not an artifact the user asked for; the patch
 // backup stays as the rollback source for this transaction.
 await removal?.cleanup();
  // Deleting a bundle row can leave a disabled entry in the Loader rather than removing the id; both "gone"
  // and "disabled" are the effect the user asked for, so waiting only for absence would report pending
  // forever on the profile shape the desktop actually uses.
  const applied=await waitFor(ctx.loader,list=>!list.some(item=>item.options.id===rowId&&stateOf(item)!=='disabled'),ctx.reloadWaitMs);
  return {mode:'removed',rowId,name,applied:applied?'live':'pending'};
 });
}
