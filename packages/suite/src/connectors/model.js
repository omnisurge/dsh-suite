/**
 * ADR-161: Pure reconciliation, ownership routing, draft conversion, and validation for the unified Connectors surface.
 *
 * Shared JS module (no React, no Node builtins, no SDK imports) so Node unit tests and the browser Client bundle
 * execute the exact same bytes.
 */
import {CONNECTOR_TEMPLATES,classifyTemplateBinding,suggestConnectorName} from '../connector-templates.ts';

export const OFFICIAL_SERVER_ROW='@deepseek-ai/dsh-mcp-manager/server';
const SERVER_NAME_RE=/^[A-Za-z0-9_-]{1,32}$/;
const OAUTH_NAME_RE=/^[a-z][a-z0-9-]*$/;
const SECRET_VALUE_RE=/^\$\{credential:([^}]+)\}$/;
const BEARER_VALUE_RE=/^Bearer \$\{credential:([^}]+)\}$/;
const EXPRESSION_KEY='__jsExpr';

const isRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const textOf=value=>typeof value==='string'?value:'';

/** Matches official `dsh-client-ui-connectors/src/server-form.ts` credentialRef derivation verbatim. */
export function credentialRefOf(name,suffix){
 return ('MCP_'+textOf(name)+'_'+textOf(suffix)).toUpperCase().replace(/[^A-Z0-9_]/gu,'_');
}

export function emptyOfficialDraft(){
 return {
  name:'',
  transport:'streamable-http',
  url:'',
  headers:[],
  command:'',
  args:[],
  env:[],
  cwd:'',
  auth:'none',
  token:'',
  tokenRef:undefined,
  clientId:'',
  scope:'',
 };
}

function draftRowsFromMap(map){
 if(!isRecord(map))return [];
 return Object.entries(map).map(([key,raw])=>{
  const value=textOf(raw);
  const match=SECRET_VALUE_RE.exec(value);
  return match===null?{key,value,secret:false}:{key,value:'',secret:true,ref:match[1]};
 });
}

/** Exact structural match to official `draftFromEntry(name, raw)`. */
export function draftFromOfficialRaw(name,raw){
 if(!isRecord(raw))return {...emptyOfficialDraft(),name:textOf(name)};
 const headers=isRecord(raw.headers)?raw.headers:{};
 const authorizationKey=Object.keys(headers).find(key=>key.toLowerCase()==='authorization');
 const bearer=authorizationKey===undefined?null:BEARER_VALUE_RE.exec(textOf(headers[authorizationKey]));
 const oauth=isRecord(raw.oauth)?raw.oauth:{};
 const otherHeaders={};
 for(const [key,value] of Object.entries(headers)){
  if(bearer!==null&&key===authorizationKey)continue;
  otherHeaders[key]=value;
 }
 return {
  name:textOf(name),
  transport:raw.transport==='stdio'?'stdio':'streamable-http',
  url:textOf(raw.url),
  headers:draftRowsFromMap(otherHeaders),
  command:textOf(raw.command),
  args:Array.isArray(raw.args)?raw.args.map(textOf):[],
  env:draftRowsFromMap(isRecord(raw.env)?raw.env:{}),
  cwd:textOf(raw.cwd),
  auth:bearer!==null?'token':raw.oauth!==undefined?'oauth':'none',
  token:'',
  tokenRef:bearer?bearer[1]:undefined,
  clientId:textOf(oauth.clientId),
  scope:textOf(oauth.scope),
 };
}

/** Prefill a ServerDraft from a curated template, choosing a non-colliding server name. */
export function draftFromTemplate(template,takenNames=[]){
 return {
  ...emptyOfficialDraft(),
  name:suggestConnectorName(template.defaultName,takenNames),
  transport:template.transport,
  url:template.url,
  auth:template.auth,
 };
}

/**
 * Exact structural match to official `validateDraft(draft, taken, raw)`.
 * Returns an array of machine problem keys (empty when valid).
 */
export function validateOfficialDraft(draft,taken=[],raw={}){
 const problems=[];
 const name=textOf(draft?.name).trim();
 if(!SERVER_NAME_RE.test(name))problems.push('name-invalid');
 else if(taken.some(other=>credentialRefOf(other,'')===credentialRefOf(name,'')))problems.push('name-taken');
 const transport=draft?.transport==='stdio'?'stdio':'streamable-http';
 const keyed=Array.isArray(transport==='stdio'?draft?.env:draft?.headers)?(transport==='stdio'?draft.env:draft.headers):[];
 if(keyed.some(row=>textOf(row?.key).trim()===''))problems.push('row-key-missing');
 if(keyed.some(row=>textOf(row?.key).trim()===EXPRESSION_KEY))problems.push('row-key-reserved');
 const prefix=transport==='stdio'?'ENV':'HEADER';
 const refs=keyed.filter(row=>Boolean(row?.secret)).map(row=>row.ref??credentialRefOf(name,prefix+'_'+textOf(row.key).trim()));
 const auth=draft?.auth==='token'||draft?.auth==='oauth'?draft.auth:'none';
 if(transport!=='stdio'&&auth==='token')refs.push(draft.tokenRef??credentialRefOf(name,'TOKEN'));
 if(new Set(keyed.map(row=>credentialRefOf('',textOf(row?.key).trim()))).size!==keyed.length||new Set(refs).size!==refs.length){
  problems.push('row-key-duplicate');
 }
 if(keyed.some(row=>Boolean(row?.secret)&&textOf(row?.value)===''&&row?.ref===undefined))problems.push('row-secret-missing');
 if(transport==='stdio'){
  if(textOf(draft?.command).trim()==='')problems.push('command-missing');
  return problems;
 }
 const url=textOf(draft?.url).trim();
 let validUrl=false;
 try{
  const parsed=new URL(url);
  validUrl=parsed.protocol==='http:'||parsed.protocol==='https:';
 }catch{validUrl=false;}
 if(!validUrl)problems.push('url-invalid');
 if(auth==='token'&&textOf(draft?.token)===''&&draft?.tokenRef===undefined)problems.push('token-missing');
 const priorOauth=isRecord(raw)&&isRecord(raw.oauth)?raw.oauth:{};
 const needsOauthName=auth==='oauth'&&priorOauth.credentialKey===undefined;
 if(needsOauthName&&SERVER_NAME_RE.test(name)&&!OAUTH_NAME_RE.test(name))problems.push('name-oauth');
 if(auth!=='none'&&keyed.some(row=>textOf(row?.key).trim().toLowerCase()==='authorization'))problems.push('authorization-header');
 return problems;
}

/** Produce a clean official ServerDraft payload ready for `remote.connectors.saveServer`. */
export function toOfficialServerDraft(draft){
 const transport=draft.transport==='stdio'?'stdio':'streamable-http';
 const cleanRows=list=>(Array.isArray(list)?list:[])
  .filter(row=>textOf(row?.key).trim().length>0||textOf(row?.value).length>0||row?.ref!==undefined)
  .map(row=>({
   key:textOf(row.key).trim(),
   value:textOf(row.value),
   secret:Boolean(row.secret),
   ...(row.ref!==undefined?{ref:row.ref}:{}),
  }));
 return {
  name:textOf(draft.name).trim(),
  transport,
  url:textOf(draft.url).trim(),
  headers:transport==='stdio'?[]:cleanRows(draft.headers),
  command:textOf(draft.command).trim(),
  args:transport==='stdio'?(Array.isArray(draft.args)?draft.args.map(arg=>textOf(arg).trim()).filter(Boolean):[]):[],
  env:transport==='stdio'?cleanRows(draft.env):[],
  cwd:transport==='stdio'?textOf(draft.cwd).trim():'',
  auth:transport==='stdio'?'none':(draft.auth==='token'||draft.auth==='oauth'?draft.auth:'none'),
  token:transport==='stdio'||draft.auth!=='token'?'':textOf(draft.token),
  ...(transport!=='stdio'&&draft.auth==='token'&&draft.tokenRef!==undefined?{tokenRef:draft.tokenRef}:{}),
  clientId:transport!=='stdio'&&draft.auth==='oauth'?textOf(draft.clientId).trim():'',
  scope:transport!=='stdio'&&draft.auth==='oauth'?textOf(draft.scope).trim():'',
 };
}

/** Official target summary string (URL or stdio command), never exposing secrets. */
export function summaryOfItem(item){
 if(item.owner==='official'){
  if(!isRecord(item.raw))return '';
  const target=item.raw.transport==='stdio'?item.raw.command:item.raw.url;
  return textOf(target);
 }
 if(item.suiteEntry){
  if(item.suiteEntry.transport==='stdio'&&typeof item.suiteEntry.command==='string'&&item.suiteEntry.command.length>0){
   return item.suiteEntry.command;
  }
  return item.suiteEntry.transport==='stdio'?'stdio':'streamable-http';
 }
 return '';
}

function ownerOfSuiteRow(row){
 if(row.managed===true)return 'suite-managed';
 if(row.origin==='loaded')return 'bundle';
 if(row.editable===true&&row.kind==='oauth')return 'suite-oauth';
 if(row.editable===true)return 'suite-patch';
 return 'readonly';
}

function statusOfSuiteRow(row){
 if(row.state==='disabled')return 'off';
 if(row.state==='failed'||row.runtime?.state==='failed')return 'failed';
 if(row.runtime?.state==='needs-login')return 'needs-login';
 if(row.runtime?.state==='not-connected')return 'not-connected';
 if(row.state==='pending')return 'pending';
 return 'on';
}

/**
 * Unified single-instance reconciliation & ownership routing across:
 *   1. Official `remote.connectors` (`@deepseek-ai/dsh-mcp-manager/server` rows)
 *   2. Suite `remote.omnisurgeSkillsMcp` catalog (Suite OAuth/dual, ADR-126 local, ADR-122 bundle, legacy)
 *   3. Explicit per-row template bindings (`connector-templates.json`)
 *
 * Guarantees:
 * - Zero duplicate instances (official rows win by both `id` and `name`).
 * - Explicit binding-only classification: same-name manual rows stay in `customItems`.
 * - Retired/unknown bound instances stay visible with detach/convert path; retired templates never offer creation.
 */
export function reconcileConnectors({
 officialServers=[],
 suiteCatalog=null,
 templateBindings={},
 templateCatalog=CONNECTOR_TEMPLATES,
 detachedRowIds=null,
}={}){
 const safeOfficial=Array.isArray(officialServers)?officialServers:[];
 const safeSuite=Array.isArray(suiteCatalog?.servers)?suiteCatalog.servers:[];
 const safeBindings=isRecord(templateBindings)?templateBindings:{};
 const detachedSet=detachedRowIds instanceof Set
  ?detachedRowIds
  :Array.isArray(detachedRowIds)
   ?new Set(detachedRowIds)
   :null;

 const suiteByRowId=new Map();
 const suiteByName=new Map();
 for(const row of safeSuite){
  if(typeof row?.rowId==='string')suiteByRowId.set(row.rowId,row);
  if(typeof row?.name==='string'&&!suiteByName.has(row.name))suiteByName.set(row.name,row);
 }

 const allItems=[];
 const officialIds=new Set();
 const officialNames=new Set();

 for(const server of safeOfficial){
  if(!server||typeof server.id!=='string'||typeof server.name!=='string')continue;
  officialIds.add(server.id);
  officialNames.add(server.name);
  const matchedSuite=suiteByRowId.get(server.id)??suiteByName.get(server.name)??null;
  const binding=!detachedSet?.has(server.id)&&isRecord(safeBindings[server.id])?safeBindings[server.id]:undefined;
  const classification=classifyTemplateBinding(binding,templateCatalog);
  const raw=isRecord(server.raw)?server.raw:undefined;
  allItems.push({
   id:server.id,
   name:server.name,
   owner:'official',
   state:server.state==='on'||server.state==='off'||server.state==='failed'?server.state:'off',
   error:typeof server.error==='string'&&server.error.length>0?server.error:undefined,
   inherited:server.inherited===true,
   raw,
   transport:raw?.transport==='stdio'?'stdio':'streamable-http',
   hasOfficialOauth:raw!==undefined&&raw.oauth!==undefined,
   editable:raw!==undefined,
   removable:server.inherited!==true&&raw!==undefined,
   toggleable:raw!==undefined,
   probeable:server.state==='on',
   toolCount:typeof matchedSuite?.toolCount==='number'?matchedSuite.toolCount:null,
   suiteEntry:matchedSuite,
   binding:binding??null,
   classification,
  });
 }

 const seenSuiteIds=new Set();
 for(const row of safeSuite){
  if(!row||typeof row.rowId!=='string'||typeof row.name!=='string')continue;
  // Single-instance deduplication: official `connectors` owns every `@deepseek-ai/dsh-mcp-manager/server`
  // row and any server sharing an official rowId or serverName.
  if(officialIds.has(row.rowId)||officialNames.has(row.name)||row.clientPackage===OFFICIAL_SERVER_ROW)continue;
  if(seenSuiteIds.has(row.rowId))continue;
  seenSuiteIds.add(row.rowId);
  const owner=ownerOfSuiteRow(row);
  const binding=!detachedSet?.has(row.rowId)&&isRecord(safeBindings[row.rowId])?safeBindings[row.rowId]:undefined;
  const classification=classifyTemplateBinding(binding,templateCatalog);
  const editable=owner==='suite-oauth'||owner==='suite-patch'||owner==='suite-managed';
  const bundleToggleable=owner==='bundle'&&row.clientSource==='suite';
  allItems.push({
   id:row.rowId,
   name:row.name,
   owner,
   state:statusOfSuiteRow(row),
   error:typeof row.runtime?.error==='string'&&row.runtime.error.length>0?row.runtime.error:undefined,
   inherited:false,
   raw:undefined,
   transport:row.transport==='stdio'?'stdio':'streamable-http',
   hasOfficialOauth:false,
   editable,
   removable:editable,
   toggleable:editable||bundleToggleable,
   probeable:row.probeAvailable===true,
   toolCount:typeof row.toolCount==='number'?row.toolCount:null,
   suiteEntry:row,
   binding:binding??null,
   classification,
  });
 }

 const thirdPartyItems=[];
 const customItems=[];
 for(const item of allItems){
  if(item.classification.kind==='template')thirdPartyItems.push(item);
  else customItems.push(item);
 }

 const byTemplateId=new Map();
 for(const item of thirdPartyItems){
  const tid=item.classification.templateId;
  const list=byTemplateId.get(tid)??[];
  list.push(item);
  byTemplateId.set(tid,list);
 }

 const templateDirectory=templateCatalog
  .filter(spec=>spec.status!=='retired')
  .map(spec=>({
   spec,
   instances:byTemplateId.get(spec.id)??[],
  }));

 const retiredOrUnknownItems=thirdPartyItems.filter(
  item=>item.classification.status==='retired'||item.classification.status==='unknown',
 );

 const allNames=allItems.map(item=>item.name);

 return {
  allItems,
  thirdPartyItems,
  customItems,
  templateDirectory,
  retiredOrUnknownItems,
  allNames,
 };
}

/** Redact bearer tokens, secrets, and user home directories before rendering diagnostics. */
export function redactDiagnostic(raw){
 const text=String(raw??'').trim();
 if(text.length===0)return '';
 return text
  .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/giu,'$1[REDACTED]')
  .replace(/([?&](?:token|code|secret|key|api_key|access_token|refresh_token|password)=)[^&\s]+/giu,'$1[REDACTED]')
  .replace(/\b(token|secret|api[_-]?key|password|authorization)\s*[:=]\s*(['"]?)[^\s,'";]+\2/giu,'$1=$2[REDACTED]$2')
  .replace(/(?:\/Users\/|\/home\/)[^/\s]+/gu,'~')
  .slice(0,1200);
}
