// Only presentation lives here. The official registry owns step capture, dispatch and revocation.
import {createHash} from 'node:crypto';
import type {Session} from '@deepseek-ai/dsh-session-store';
import type {PromptSectionLike, PtcSdkDedupOutcome} from './ptc-sdk-dedup.js';

type PromptSession = Pick<Session,'seq'|'readEvents'>;
type Block = {name:string; order:number; text:string; interpolate:false};
type Compact = (text:string) => PtcSdkDedupOutcome;
const sdk = 'tools:sdk';
const prefix = 'omnisurge:ptc-plus:sdk:';
const intro = 'PTC Plus tool additions. Use these extra members with the current tools:sdk only. Discard them when that SDK is replaced or withdrawn.';
const fence = '\n\n```ts\n';
// The 0.4.0-alpha.2 renderer drops the ToolArgsMap/ToolOutputMap declarations and emits the
// shared prelude plus one self-contained block per tool. Read that fixed prelude byte for byte
// so a different renderer never reaches the projection step.
/** Heading of the official PTC SDK guidance section; shared with the Lead ACP text cleanup. */
export const PTC_SDK_SECTION_HEADER = '## Writing code for run_code';
/** Heading that opens one 0.4.0-alpha.2 per-tool declaration block. */
export const PTC_SDK_PER_TOOL_HEADING = 'Available `run_code` tool `';
const sdkHead = PTC_SDK_SECTION_HEADER + '\n\n';
const sdkProgram = '\n\nProgram-only SDK bindings:\n\n```ts\n';
const sdkBlockHeading = PTC_SDK_PER_TOOL_HEADING;
/** Fixed declaration prelude the renderer emits before the first per-tool block. */
export const PTC_SDK_ALPHA2_PRELUDE = [
  'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
  '',
  'declare class Image { private constructor(); readonly attachmentId: string; readonly path: string; readonly width: number; readonly height: number; }',
  '',
  'declare function inspect(...values: unknown[]): void;',
  '',
  'declare class ToolCallError extends Error {',
  '  readonly name: "ToolCallError";',
  '  readonly toolName: string;',
  '}',
].join('\n');
const sdkPrelude = PTC_SDK_ALPHA2_PRELUDE;
const sdkPreludeEnd = '\n```';
const sdkBlockSeparator = '\n\n' + sdkBlockHeading;
// The prompt service captures registrations before its async waterfall runs. Register the
// next batches up front so normal Cordis disposal also retires committed additions if the
// entire Suite leaves. The ninth batch consolidates onto the current complete SDK.
export const sdkBatches=Array.from({length:8},(_,i)=>prefix+'batch-'+(i+1));
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const signed=(name:string,body:string)=>body+'\n<!-- '+digest(name+'\n'+body)+' -->';
export function sdkSource(name:string) {
  return sdkBatches.includes(name) || /^omnisurge:ptc-plus:sdk:[a-f0-9]{64}$/.test(name);
}
export function additionBody(name:string,text:string) {
  if (!text.startsWith(intro)) return;
  // Older isolated sessions used the content digest as the source name.
  if (!sdkBatches.includes(name)) return text.startsWith(intro+fence) && name===prefix+digest(text)?text:undefined;
  return batchBody(name,text);
}

export function isOwnedPlaceholder(s:PromptSectionLike) {
  return sdkBatches.includes(s.name) && s.text==='' && s.interpolate===false && !s.retire;
}
const argStart = 'interface ToolArgsMap {';
const outStart = 'interface ToolOutputMap {';

// The renderer emits one two-space member per tool, with optional single-line JSDoc.
// Read only the two outer maps. The existing dedup parser checks the types and footer.
// Keep original bytes (including documentation, quoting, multiline unions and ordering).
function entries(body:string) {
  const rows = new Map<string,string>();
  if (!body) return rows;
  const starts = body.matchAll(/^  (?:\/\*\* [^\n]* \*\/\n  )?([a-zA-Z_$][\w$]*|"(?:[^"\\\n]|\\.)*"): /gm);
  let start = 0, key: string | undefined;
  for (const match of starts) {
    if (key === undefined && match.index !== 0) return;
    if (key !== undefined) rows.set(key,body.slice(start,match.index-1));
    start = match.index;
    key = match[1][0] === '"' ? JSON.parse(match[1]) as string : match[1];
    if (rows.has(key)) return;
  }
  if (key === undefined) return;
  rows.set(key,body.slice(start));
  for (const row of rows.values()) if (!row.endsWith(';')) return;
  return rows;
}

function maps(text:string) {
  const at = text.indexOf(fence);
  if (at < 0 || !text.endsWith('\n```')) return;
  const begin = text.indexOf(argStart,at+fence.length);
  const middle = text.indexOf('\n}\n\n'+outStart,begin);
  const end = text.indexOf('\n}\n',middle+4+outStart.length);
  if (begin<0 || middle<0 || end<0 || text[begin-1]!=='\n') return;
  const args = entries(text.slice(begin+argStart.length+1,middle));
  const outputs = entries(text.slice(middle+4+outStart.length+1,end));
  if (!args || !outputs || args.size!==outputs.size) return;
  for (const k of args.keys()) if (!outputs.has(k)) return;
  const keys = new Set(args.keys());
  const select = (part:ReadonlySet<string>) => {
    const lines = (rows:Map<string,string>) => [...rows].filter(([k])=>part.has(k)).map(([,value])=>value).join('\n');
    return `${argStart}\n${lines(args)}\n}\n\n${outStart}\n${lines(outputs)}\n}`;
  };
  const whole = (part:ReadonlySet<string>) => text.slice(0,begin)+select(part)+text.slice(end+2);
  if (whole(keys)!==text) return;
  return {keys,select,whole};
}

// One SDK shape: the tool names it declares and the two projections the batch protocol
// needs. The legacy map renderer and the per-tool block renderer both provide this.
interface Shape {
  readonly kind:'map'|'blocks';
  readonly keys:Set<string>;
  body(part:ReadonlySet<string>):string;
  whole(part:ReadonlySet<string>):string;
}

// Parse one rendered per-tool block back to its declared name. Only the exact heading,
// single-line description, signature fence and `tools.<binding>` line are accepted.
export function perToolBlockName(block:string) {
  if (!block.startsWith(sdkBlockHeading)) return;
  const close=block.indexOf('`:',sdkBlockHeading.length);
  if (close<0) return;
  const name=block.slice(sdkBlockHeading.length,close);
  if (!name || name.trim()!==name || name.includes('\\') || name.includes('`')) return;
  const after=block.slice(close+2);
  let signature:string;
  if (after.startsWith('\n```ts\n')) {
    signature=after.slice(1);
  } else {
    const at=after.indexOf('\n```ts\n');
    if (at<=2 || !after.startsWith('\n\n') || after.slice(2,at).includes('\n')) return;
    signature=after.slice(at+1);
  }
  if (!signature.startsWith('```ts\n') || !signature.endsWith('\n```')) return;
  const inner=signature.slice('```ts\n'.length,-'\n```'.length);
  const binding=/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)?'tools.'+name:'tools['+JSON.stringify(name)+']';
  if (!inner.startsWith(binding+': (args: ') || !inner.endsWith('>')) return;
  if (inner.indexOf(') => Promise<',binding.length+9)<=0) return;
  return name;
}

function blockRows(text:string) {
  const rows=new Map<string,string>();
  const chunks=text.split(sdkBlockSeparator);
  for (let i=0;i<chunks.length;i+=1) {
    const block=(i===0?'':sdkBlockHeading)+chunks[i];
    const name=perToolBlockName(block);
    if (!name || rows.has(name)) return;
    rows.set(name,block);
  }
  return rows.size>0?rows:undefined;
}

function rowsShape(rows:Map<string,string>,kind:Shape['kind'],head:string):Shape {
  const parts=[...rows];
  const body=(part:ReadonlySet<string>)=>parts.filter(([key])=>part.has(key)).map(([,value])=>value).join('\n\n');
  return {kind,keys:new Set(rows.keys()),body,whole:(part)=>head===''?body(part):head+'\n\n'+body(part)};
}

function blocksSdk(text:string) {
  if (!text.startsWith(sdkHead)) return;
  const at=text.indexOf(sdkProgram);
  if (at<sdkHead.length) return;
  const start=at+sdkProgram.length;
  if (!text.startsWith(sdkPrelude+sdkPreludeEnd,start)) return;
  const headEnd=start+sdkPrelude.length;
  const head=text.slice(0,headEnd+sdkPreludeEnd.length);
  const rest=text.slice(head.length);
  if (rest==='') return rowsShape(new Map(),'blocks',head);
  if (!rest.startsWith(sdkBlockSeparator)) return;
  const rows=blockRows(rest.slice(2));
  return rows?rowsShape(rows,'blocks',head):undefined;
}

function blocksPart(text:string) {
  if (!text.startsWith(sdkBlockSeparator)) return;
  const rows=blockRows(text.slice(2));
  return rows?rowsShape(rows,'blocks',''):undefined;
}

function shapeOf(text:string):Shape|undefined {
  const legacy=maps(text);
  if (legacy) return {kind:'map',keys:legacy.keys,body:legacy.select,whole:legacy.whole};
  return blocksSdk(text);
}

// A batch signed by this build. The legacy renderer wraps one map fence; the 0.4.0-alpha.2
// renderer appends the per-tool blocks the batch declares.
function batchBody(name:string,text:string) {
  const body=text.slice(0,text.lastIndexOf('\n<!-- '));
  if (signed(name,body)!==text) return;
  if (body.startsWith(intro+fence) && body.endsWith('\n```')) return body;
  if (body.startsWith(intro+sdkBlockSeparator) && body.endsWith('\n```') && blocksPart(body.slice(intro.length))) return body;
}

interface Committed {
  seq: Session['seq'];
  sdk?: Block;
  parts: Map<string,Block>;
  rebuilding: boolean;
}

// A cold start can include a long inherited log. Read bounded ranges and retain only
// the current SDK contributions. Never advance a cursor on an uncommitted assembly.
export class SdkHistory {
  private readonly last = new WeakMap<PromptSession,Committed>();
  private readonly memo = new WeakMap<PromptSession,Map<string,PtcSdkDedupOutcome>>();

  async read(session:PromptSession) {
    const prior = this.last.get(session), seq = session.seq;
    if (prior?.seq===seq) return prior;
    const state:Committed = {seq,sdk:prior?.sdk,parts:new Map(prior?.parts),rebuilding:prior?.rebuilding??false};
    let from = prior?.seq;
    while ((from??0)<seq) {
      const end = Math.min((from??0)+256,seq) as Session['seq'];
      const events = await session.readEvents(from,end);
      for (const event of events) {
        const type:string = event.type;
        if (type==='compaction/summary') state.rebuilding=true;
        if (event.type!=='system/message') continue;
        const {source,content}=event.data.message;
        if (!source.sections || source.reset) {
          state.sdk=undefined; state.parts.clear(); state.rebuilding=!source.sections;
        }
        for (const item of source.sections??[]) {
          const {name}=item;
          if (name!==sdk && !name.startsWith(prefix)) continue;
          let block:Block|undefined;
          if (item.state==='active' && !source.complete) {
            const value=content[item.contentIndex];
            if (value?.type==='text') block={name,order:item.order,text:value.text,interpolate:false};
          }
          if (name===sdk) state.sdk=block;
          else if (block && additionBody(name,block.text)) state.parts.set(name,block);
          else state.parts.delete(name);
        }
      }
      from=end;
    }
    // An earlier read can finish later. Never regress committed state.
    if ((this.last.get(session)?.seq??-1)<seq) this.last.set(session,state);
    return state;
  }

  // Two pure transforms per live session (current request and original subset). Execution
  // handles, visibility decisions, and admission state are never memoized here.
  compact(session:PromptSession, text:string, render:Compact) {
    let entries=this.memo.get(session);
    if (!entries) this.memo.set(session,entries=new Map());
    const prior=entries.get(text);
    if (prior) return prior;
    const value=render(text);
    if (entries.size===2) entries.delete(entries.keys().next().value!);
    entries.set(text,value);
    return value;
  }
}

export function retireParts(parts:readonly Pick<Block,'name'|'order'>[]) {
  return parts.map(({name,order})=>({name,order,interpolate:false,retire:true,
    text:`The earlier instructions from ${name} no longer apply.`}));
}

// A fragment only extends a proven base. Reconstruct that exact subset using the old
// members in the current step, not aliases renumbered by dedup on the expanded SDK.
export function extendSdk(raw:string, target:PromptSectionLike, previous:Committed, parts:readonly Block[],
                          compact:Compact, occupied:ReadonlySet<string>): PromptSectionLike[]|undefined {
  const base=previous.sdk;
  if (!base || base.order!==target.order || target.interpolate!==false || target.replacement!==undefined ||
      !raw.startsWith(sdkHead) || raw===base.text) return;
  const current=shapeOf(raw), before=shapeOf(base.text);
  if (!current || !before || !before.keys.size || current.kind!==before.kind) return;
  const known=new Set(before.keys);
  for (const key of known) if (!current.keys.has(key)) return;
  const subset=current.whole(known);
  if (subset!==base.text && compact(subset).text!==base.text) return;
  const wrap=(shape:Shape,keys:ReadonlySet<string>)=>shape.kind==='map'?intro+fence+shape.body(keys)+'\n```':intro+'\n\n'+shape.body(keys);
  for (const part of parts) {
    const body=additionBody(part.name,part.text);
    const parsed=body && (current.kind==='map'?maps(body):blocksPart(body.slice(intro.length)));
    if (!parsed || !parsed.keys.size) return;
    for (const key of parsed.keys) {
      if (known.has(key) || !current.keys.has(key)) return;
      known.add(key);
    }
    if (wrap(current,parsed.keys)!==body) return;
  }
  const added=new Set([...current.keys].filter(k=>!known.has(k)));
  if (!added.size) return parts.length ? [base,...parts] : undefined;
  const name=sdkBatches[parts.length];
  if (!name || occupied.has(name) || parts.some(part=>part.name===name)) return;
  const text=signed(name,wrap(current,added));
  if (text.length>=target.text.length) return;
  return [base,...parts,{name,text,order:base.order+1+parts.length,interpolate:false}];
}
