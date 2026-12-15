/**
 * ADR-161: Curated third-party connector template catalog and pure lookup/classification helpers.
 *
 * Shared between Host (`connector-templates-store.ts`) and Client (`connectors/model.js`).
 * Zero Node, React, or runtime SDK dependencies.
 */
import type {ConnectorTemplateBinding,ConnectorTemplateSpec,ConnectorTemplateStatus} from './types.js';

export const CONNECTOR_TEMPLATES:readonly ConnectorTemplateSpec[]=Object.freeze([
 Object.freeze({
  id:'github',
  version:1,
  status:'active',
  defaultName:'github',
  transport:'streamable-http',
  url:'https://api.githubcopilot.com/mcp/',
  alternateUrls:Object.freeze([
   Object.freeze({id:'default',url:'https://api.githubcopilot.com/mcp/',labelKey:'tplGithubUrlDefault'}),
   Object.freeze({id:'readonly',url:'https://api.githubcopilot.com/mcp/readonly',labelKey:'tplGithubUrlReadonly'}),
  ]),
  auth:'token',
  tokenRefPrefix:'MCP_GITHUB_TOKEN',
  docsUrl:'https://github.com/github/github-mcp-server',
  tokenSetupUrl:'https://github.com/settings/personal-access-tokens',
 }),
 Object.freeze({
  id:'kdocs',
  version:1,
  status:'active',
  defaultName:'kdocs',
  transport:'streamable-http',
  url:'https://mcp-center.wps.cn/skill_hub/mcp',
  alternateUrls:Object.freeze([
   Object.freeze({id:'personal',url:'https://mcp-center.wps.cn/skill_hub/mcp',labelKey:'tplKdocsUrlPersonal'}),
   Object.freeze({id:'wps365',url:'https://openapi.wps.cn/mcp/v2/kso-yundoc/message',labelKey:'tplKdocsUrlWps365'}),
  ]),
  auth:'token',
  tokenRefPrefix:'MCP_KDOCS_TOKEN',
  docsUrl:'https://www.kdocs.cn/latest',
  tokenSetupUrl:'https://www.kdocs.cn/latest',
 }),
]);

/** Official credential-reference normalization matching `dsh-client-ui-connectors/src/server-form.ts`. */
export function normalizeServerKey(name:string):string{
 return name.toUpperCase().replace(/[^A-Z0-9_]/gu,'_');
}

export function findConnectorTemplate(
 templateId:string,
 catalog:readonly ConnectorTemplateSpec[]=CONNECTOR_TEMPLATES,
):ConnectorTemplateSpec|undefined{
 return catalog.find(item=>item.id===templateId);
}

/** Only active or deprecated templates may be used to create a new instance; retired templates cannot create new rows. */
export function isConnectorTemplateCreatable(spec:ConnectorTemplateSpec|undefined):boolean{
 return spec!==undefined&&(spec.status==='active'||spec.status==='deprecated');
}

/** Suggest a unique server name matching `[A-Za-z0-9_-]{1,32}` that does not collide under official ref normalization. */
export function suggestConnectorName(baseName:string,takenNames:readonly string[]):string{
 const cleanBase=baseName.replace(/[^A-Za-z0-9_-]+/gu,'-').replace(/^-+|-+$/gu,'').slice(0,28)||'connector';
 const taken=new Set(takenNames.map(normalizeServerKey));
 if(!taken.has(normalizeServerKey(cleanBase)))return cleanBase;
 for(let index=2;index<1000;index+=1){
  const suffix='-'+String(index);
  const candidate=cleanBase.slice(0,32-suffix.length)+suffix;
  if(!taken.has(normalizeServerKey(candidate)))return candidate;
 }
 return cleanBase;
}

export type ClassifiedTemplateBinding=
 | {readonly kind:'custom'}
 | {
  readonly kind:'template';
  readonly templateId:string;
  readonly templateVersion:number;
  readonly status:ConnectorTemplateStatus|'unknown';
  readonly template:ConnectorTemplateSpec|null;
  readonly outdated:boolean;
 };

/**
 * Explicit binding-only classification: a row without an explicit binding is always `custom`,
 * even when its server name happens to match a curated template's `defaultName`.
 */
export function classifyTemplateBinding(
 binding:ConnectorTemplateBinding|undefined,
 catalog:readonly ConnectorTemplateSpec[]=CONNECTOR_TEMPLATES,
):ClassifiedTemplateBinding{
 if(binding===undefined)return {kind:'custom'};
 const template=findConnectorTemplate(binding.templateId,catalog)??null;
 if(template===null){
  return {
   kind:'template',
   templateId:binding.templateId,
   templateVersion:binding.templateVersion,
   status:'unknown',
   template:null,
   outdated:false,
  };
 }
 return {
  kind:'template',
  templateId:binding.templateId,
  templateVersion:binding.templateVersion,
  status:template.status,
  template,
  outdated:template.version>binding.templateVersion,
 };
}
