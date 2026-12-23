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
  if (!text.startsWith(intro+fence)) return;
  // Older isolated sessions used the content digest as the source name.
  if (!sdkBatches.includes(name)) return name===prefix+digest(text)?text:undefined;
  const body=text.slice(0,text.lastIndexOf('\n<!-- '));
  return body.endsWith('\n```') && signed(name,body)===text ? body : undefined;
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
      !raw.startsWith('## Writing code for run_code\n') || raw===base.text) return;
  const current=maps(raw), before=maps(base.text);
  if (!current || !before || !before.keys.size) return;
  const known=before.keys;
  for (const key of known) if (!current.keys.has(key)) return;
  const subset=current.whole(known);
  if (subset!==base.text && compact(subset).text!==base.text) return;
  for (const part of parts) {
    const body=additionBody(part.name,part.text);
    const parsed=body && maps(body);
    if (!parsed || !parsed.keys.size) return;
    for (const key of parsed.keys) {
      if (known.has(key) || !current.keys.has(key)) return;
      known.add(key);
    }
    if (intro+fence+current.select(parsed.keys)+'\n```'!==body) return;
  }
  const added=new Set([...current.keys].filter(k=>!known.has(k)));
  if (!added.size) return parts.length ? [base,...parts] : undefined;
  const name=sdkBatches[parts.length];
  if (!name || occupied.has(name) || parts.some(part=>part.name===name)) return;
  const text=signed(name,intro+fence+current.select(added)+'\n```');
  if (text.length>=target.text.length) return;
  return [base,...parts,{name,text,order:base.order+1+parts.length,interpolate:false}];
}
