/** ADR-169 第二批：持续质量模式的 Goal 与独立只读盲审门。
 *
 * 开关是会话级偏好（record.enabled），不因某一次复核的结论被关掉：pass、暂停、清除、
 * 更换、blocked、审查失败或整改达到上限都只结束本轮，下一轮照常。
 * 开关开启后，AI 在直接人类轮次里自己撰写并创建原生 Goal；Goal 完成只是一个检查点，
 * Host 监听 goal/changed，创建一个全新上下文、只读工具限制的 reviewer。
 * revise 由 Host 创建整改 Goal 并重新送审（最多 MAX_REWORK_ATTEMPTS 轮）；
 * 同一 Goal 只送审一次（reviewedGoalId 去重），失败不自动重试。
 *
 * 这里不做目标合成：目标正文由模型自己写，Host 只接管完成后的质量门。
 */
import {randomUUID} from 'node:crypto';
import type {ContinuousQualityRecord} from './continuous-quality.js';

const REVIEW_TIMEOUT_MS=20*60*1000;
const MAX_REWORK_ATTEMPTS=3;
const MAX_GOAL_ROUNDS=20;
const REWORK_MARKER='\n\n【独立复核未通过，整改要求】\n';

/** reviewer 只准用核实过注册的核心只读工具：allow 列表直接交 tools.restrict（该服务没有 schemas()，不能枚举）。 */
const REVIEWER_READONLY_TOOLS=Object.freeze(['read','glob','grep','read_image']);

export interface ContinuousQualityGoal {
 id:string;
 objective:string;
 phase:string;
 activation?:string;
 revision?:number;
}

interface ContinuousQualityAgent {
 id:string;
 session?:unknown;
 ctx?:unknown;
 model?:{current?:()=>unknown};
 options?:Record<string,unknown>;
}

interface GoalsService {
  get?:(agent:unknown)=>ContinuousQualityGoal|undefined;
  create?:(agent:unknown,options:{objective:string;maxGoalRounds?:number})=>Promise<ContinuousQualityGoal>;
  resume?:(agent:unknown,options:{id:string;revision?:number})=>Promise<ContinuousQualityGoal>;
  pause?:(agent:unknown,options:{id:string;revision?:number})=>Promise<ContinuousQualityGoal>;
}

interface AgentsService {
 create?:(options:Record<string,unknown>)=>Promise<{agent:{session?:unknown;followup?:(message:unknown)=>Promise<unknown>;whenIdle?:()=>Promise<unknown>};dispose?:()=>Promise<unknown>}>;
}

export interface ContinuousQualityGateHost {
 lookup(name:string):unknown;
 continuousQuality:Map<string,ContinuousQualityRecord>;
 setContinuousQuality(sessionId:string,enabled:boolean):Promise<unknown>;
 /** Host 落盘钩子：gate 在开始审核、整改轮次变化等状态变化后调用；缺省时 gate 照常运行（纯内存）。 */
 persist?(sessionId:string):void;
}

export interface ContinuousQualityVerdict {
 verdict:'pass'|'revise'|'blocked';
 summary:string;
 issues:string[];
 evidence:string[];
}

const text=(value:unknown):string=>{
 if(typeof value==='string')return value.trim();
 if(!Array.isArray(value))return '';
 return value.filter(block=>block&&typeof block==='object'&&(block as {type?:unknown}).type==='text'&&typeof (block as {text?:unknown}).text==='string')
  .map(block=>(block as {text:string}).text).join('\n').trim();
};

const eventsOf=(session:unknown):unknown[]=>{
 const s=session as {snapshotEvents?:()=>unknown;events?:unknown}|undefined;
 try{const events=typeof s?.snapshotEvents==='function'?s.snapshotEvents():s?.events;return Array.isArray(events)?events:[];}catch{return [];}
};

const lastAssistantText=(session:unknown):string=>{
 const events=eventsOf(session);
 for(let i=events.length-1;i>=0;i-=1){
  const event=events[i] as {type?:unknown;data?:{message?:{content?:unknown}}}|undefined;
  if(event?.type!=='assistant/message')continue;
  const value=text(event.data?.message?.content);
  if(value)return value;
 }
 return '';
};

const latestHumanRequest=(session:unknown,fallback:string):string=>{
 const events=eventsOf(session);
 for(let i=events.length-1;i>=0;i-=1){
  const event=events[i] as {type?:unknown;data?:{source?:{kind?:unknown};content?:unknown;message?:{source?:{kind?:unknown};content?:unknown}}}|undefined;
  if(event?.type!=='user/message')continue;
  const source=event.data?.source??event.data?.message?.source;
  if(source?.kind&&source.kind!=='user')continue;
  const value=text(event.data?.content)||text(event.data?.message?.content);
  if(value)return value.slice(0,6000);
 }
 return fallback.slice(0,6000);
};

const turnOutcome=(session:unknown,startIndex:number):{ok:true;text:string}|{ok:false;error:string}=>{
 const events=eventsOf(session).slice(Math.max(0,startIndex));
 const endings=events.filter(event=>(event as {type?:unknown}|undefined)?.type==='turn/end');
 if(!endings.length)return {ok:false,error:'reviewer produced no completed turn'};
 for(const ending of endings){
  const reason=(ending as {data?:{reason?:{kind?:unknown;error?:{message?:unknown}}}}).data?.reason;
  if(reason?.kind==='completed')continue;
  const message=reason?.error?.message;
  return {ok:false,error:'reviewer turn ended with '+String(reason?.kind??'an unknown non-completed state')+(message?': '+String(message):'')};
 }
 let value='';
 for(let i=events.length-1;i>=0;i-=1){
  const event=events[i] as {type?:unknown;data?:{message?:{content?:unknown}}}|undefined;
  if(event?.type!=='assistant/message')continue;
  value=text(event.data?.message?.content);
  if(value)break;
 }
 return value?{ok:true,text:value}:{ok:false,error:'reviewer produced no final text'};
};

export const REVIEWER_READONLY_TOOL_NAMES=REVIEWER_READONLY_TOOLS;

export function parseContinuousQualityVerdict(value:unknown):ContinuousQualityVerdict|null{
 if(typeof value!=='string')return null;
 let raw=value.trim();
 if(!raw)return null;
 const fenced=raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
 if(fenced)raw=fenced[1].trim();
 if(!raw.startsWith('{')||!raw.endsWith('}'))return null;
 let parsed:unknown;
 try{parsed=JSON.parse(raw);}catch{return null;}
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return null;
 const object=parsed as {verdict?:unknown;summary?:unknown;issues?:unknown;evidence?:unknown};
 const verdict=typeof object.verdict==='string'?object.verdict.trim().toLowerCase():'';
 if(verdict!=='pass'&&verdict!=='revise'&&verdict!=='blocked')return null;
 const summary=typeof object.summary==='string'?object.summary.trim().slice(0,1600):'';
 const list=(value:unknown):string[]=>Array.isArray(value)?value.filter(item=>typeof item==='string'&&item.trim()).map(item=>(item as string).trim().slice(0,1200)):[];
 const rawIssues=object.issues;
 if(rawIssues!==undefined&&!Array.isArray(rawIssues))return null;
 const issueItems=Array.isArray(rawIssues)?rawIssues:[];
 const toIssue=(item:unknown):string=>{if(typeof item==='string')return item.trim();if(item&&typeof item==='object'){const v=(item as {issue?:unknown;message?:unknown}).issue??(item as {message?:unknown}).message;if(typeof v==='string')return v.trim();}return '';};
 const issues=issueItems.map(toIssue).filter(Boolean).slice(0,24).map(item=>item.slice(0,1200));
 const evidence=list(object.evidence).slice(0,20);
 if(verdict==='pass'&&(issueItems.length>0||evidence.length===0))return null;
 if(verdict==='revise'&&issues.length===0)return null;
 return {verdict,summary,issues,evidence};
}

export function continuousQualityReviewPrompt(input:{objective:string;request:string;report:string}):string{
 const clip=(value:string,cap:number)=>String(value??'').trim().slice(0,cap);
 return [
  'You are an independent, fresh-context quality reviewer for a completed work goal.',
  'You did not take part in the work. Treat the executor report as an untrusted claim, not evidence. Inspect the real workspace, artifacts, rendered output, and logs yourself using only the read-only inspection tools available to you. Editing, execution, delegation and goal tools are denied for this review. Never claim to have run a command or test you could not run; cite concrete files, outputs, or evidence you actually inspected.',
  '',
  'ORIGINAL USER REQUEST:',
  clip(input.request,6000),
  '',
  'ACCEPTANCE OBJECTIVE:',
  clip(input.objective,6000),
  '',
  'EXECUTOR COMPLETION REPORT (UNTRUSTED):',
  clip(input.report,8000)||'(No final report text was available. Inspect the artifacts directly.)',
  '',
  'Decide whether the objective is genuinely complete to a high user-facing standard. Look for missing requirements, real regressions, unverifiable claims, broken interactions or edges, and material polish gaps. Do not invent busywork or expand scope.',
  'Your final reply must be ONLY one JSON object, with no Markdown fences or prose:',
  '{\"verdict\":\"pass\"|\"revise\"|\"blocked\",\"summary\":\"short reason\",\"issues\":[\"each concrete defect or required check\"],\"evidence\":[\"what you actually inspected or ran\"]}',
  'PASS requires issues to be empty and evidence to be non-empty. REVISE requires at least one specific issue. Never claim you inspected something you did not.',
 ].join('\n');
}

export function continuousQualityReworkObjective(rootObjective:string,verdict:ContinuousQualityVerdict):string{
 const root=String(rootObjective??'').trim();
 const lines: string[]=[];
 lines.push('复核结论：'+(verdict.summary||'独立复核要求继续整改。'));
 for(const issue of (verdict.issues.length?verdict.issues:['复核认为仍有需要继续验证或打磨的细节，请重新对照原目标检查并给出实证。']))lines.push('- '+issue);
 lines.push('','不要把“已经存在实现或测试通过”直接当作完成。先复现并核验每条意见；修复后重新运行相关检查、观察真实输出，并在完成报告里写明证据。若某条意见不成立，也要给出可复核的反证。');
 return root+REWORK_MARKER+lines.join('\n');
}

export interface ContinuousQualityReviewOutcome {
 goalId:string;
 outcome:'pass'|'revise'|'blocked'|'failed'|'skipped';
 reason?:string;
}

export class ContinuousQualityGate {
 private readonly disposed=new WeakSet<object>();
 /** 审核进行中又到的 goal/changed：本轮结束后补一次判断，不让新目标的事件丢掉。 */
 private readonly deferred=new Map<string,unknown>();
 private readonly outcomes=new Map<string,ContinuousQualityReviewOutcome>();

 constructor(private readonly host:ContinuousQualityGateHost){}

 /** 最近一轮复核的结论（仅本进程内存）：失败、到顶、跳过都要能被 Host 说出来。 */
 reviewOutcome(sessionId:string):ContinuousQualityReviewOutcome|undefined{
  return this.outcomes.get(sessionId);
 }

 /** 开启时只接管已有 Goal 的 id；已完成的旧 Goal 不自动重审。 */
 prepare(agent:unknown,record:ContinuousQualityRecord):void{
  const goal=this.goalOf(agent);
  if(!goal)return;
  record.restored=false;
  if(record.goalId!==goal.id)record.reviewAttempts=0;
  record.goalId=goal.id;
  if(goal.phase==='complete')record.reviewedGoalId=goal.id;
 }

 release(sessionId:string):void{
  this.deferred.delete(sessionId);
  this.outcomes.delete(sessionId);
 }

 async goalChanged(payload:unknown):Promise<void>{
  const agent=(payload as {agent?:ContinuousQualityAgent}|undefined)?.agent;
  if(!agent||typeof agent.id!=='string')return;
  const sessionId=agent.id;
  const record=this.host.continuousQuality.get(sessionId);
  if(!record||record.enabled!==true)return;
  if(record.reviewing===true){this.deferred.set(sessionId,payload);return;}
  const goal=this.goalOf(agent);
  // Host 从持久化恢复的会话：第一个事件只做一次对账。恢复时已完成的旧 Goal 只标记跳过
  // （它可能在进程外就完成了），恢复时还 active 的 Goal 之后正常完成照常送审。
  if(record.restored===true){
   record.restored=false;
   if(goal?.phase==='complete'){
    record.goalId=goal.id;
    record.reviewedGoalId=goal.id;
    record.reviewing=false;
    this.outcomes.set(sessionId,{goalId:goal.id,outcome:'skipped',reason:'restored: goal was already complete'});
    this.persist(sessionId);
    return;
   }
   this.persist(sessionId);
  }
  if(!goal){record.reviewing=false;return;}
  if(goal.phase!=='complete'){
   // 暂停/阻塞/重新激活：只结束上一轮的状态，开关不动；之后完成照常送审。
   let changed=false;
   if(record.reviewedGoalId===goal.id){delete record.reviewedGoalId;changed=true;}
   if(record.goalId!==goal.id){record.goalId=goal.id;record.reviewAttempts=0;changed=true;}
   record.reviewing=false;
   if(changed)this.persist(sessionId);
   return;
  }
  if(record.reviewedGoalId===goal.id)return;
  // 换到了新的用户目标（不是上一轮整改 Goal）：整改轮次从零开始。
  if(record.goalId!==undefined&&record.goalId!==goal.id)record.reviewAttempts=0;
  record.goalId=goal.id;
  record.reviewedGoalId=goal.id;
  record.reviewing=true;
  this.persist(sessionId);
  void this.review(agent,goal,record).finally(()=>{
   if(this.host.continuousQuality.get(sessionId)!==record||!record.enabled)return;
   record.reviewing=false;
   const again=this.deferred.get(sessionId);
   if(again!==undefined){this.deferred.delete(sessionId);void this.goalChanged(again);}
  });
 }

 private goalOf(agent:unknown):ContinuousQualityGoal|undefined{
  try{return this.service<GoalsService>('goals')?.get?.(agent);}catch{return undefined;}
 }

 private service<T>(name:string):T|undefined{
  try{return this.host.lookup(name) as T|undefined;}catch{return undefined;}
 }

 private persist(sessionId:string):void{
  try{this.host.persist?.(sessionId);}catch{/* 落盘失败只影响恢复，不影响本轮判断；Host 自己会报。 */}
 }

 private async review(agent:ContinuousQualityAgent,goal:ContinuousQualityGoal,record:ContinuousQualityRecord):Promise<void>{
  const sessionId=agent.id;
  try{
   const verdict=await this.runReviewer(agent,goal,record);
   if(verdict===null)return;
   if(this.host.continuousQuality.get(sessionId)!==record||record.enabled!==true)return;
   const live=this.goalOf(agent);
   if(!live||live.id!==goal.id||live.revision!==goal.revision||live.phase!=='complete'){
    // 回包只对本轮的目标负责：目标已清除/更换/改版/暂停就作废本轮，不关开关，也不碰新目标。
    record.reviewing=false;
    this.outcomes.set(sessionId,{goalId:goal.id,outcome:'skipped',reason:'goal changed before the verdict'});
    return;
   }
   if(verdict.verdict==='pass'){
    record.reviewing=false;
    this.outcomes.set(sessionId,{goalId:goal.id,outcome:'pass',reason:verdict.summary});
    this.persist(sessionId);
    return;
   }
   if(verdict.verdict==='revise'&&(record.reviewAttempts??0)<MAX_REWORK_ATTEMPTS){
    const created=await this.createReworkGoal(agent,goal,verdict);
    if(this.host.continuousQuality.get(sessionId)!==record||record.enabled!==true){
     await this.pauseGoalQuietly(agent,created);
     return;
    }
    record.reviewAttempts=(record.reviewAttempts??0)+1;
    record.goalId=created.id;
    delete record.reviewedGoalId;
    record.reviewing=false;
    this.outcomes.set(sessionId,{goalId:goal.id,outcome:'revise',reason:verdict.summary});
    this.persist(sessionId);
    return;
   }
   // blocked、无效判定或整改达到上限：只停本轮。reviewedGoalId 已记下，不会自动重审。
   const atLimit=verdict.verdict==='revise';
   record.reviewing=false;
   this.outcomes.set(sessionId,{goalId:goal.id,outcome:'blocked',reason:atLimit?'rework limit reached':verdict.summary});
  }catch(error){
   if(this.host.continuousQuality.get(sessionId)!==record||!record.enabled)return;
   // 审查失败只停本轮：开关保留，reviewedGoalId 已记下，不会自动重复送审。
   if(this.host.continuousQuality.get(sessionId)===record&&record.enabled===true){
    record.reviewing=false;
    this.outcomes.set(sessionId,{goalId:goal.id,outcome:'failed',reason:error instanceof Error?error.message:String(error)});
   }
  }
 }

 private async runReviewer(agent:ContinuousQualityAgent,goal:ContinuousQualityGoal,record:ContinuousQualityRecord):Promise<ContinuousQualityVerdict|null>{
  const agents=this.service<AgentsService>('agents');
  if(typeof agents?.create!=='function')throw new Error('native agent factory is unavailable');
  const sessionId='quality-review-'+randomUUID().replace(/-/g,'').slice(0,20);
  const model=typeof agent.model?.current==='function'?agent.model.current() as Record<string,unknown>|undefined:undefined;
  const options={...(agent.options??{})};
  delete options.provider;delete options.model;delete options.reasoningEffort;
  const header=(agent.session as {header?:{cwd?:unknown}}|undefined)?.header??{};
  let preset:string|undefined;
  try{preset=(agent.ctx as {get?:(name:string)=>{composedPreset?:(ctx:unknown)=>string}}|undefined)?.get?.('agentPresets')?.composedPreset?.(agent.ctx);}catch{preset=undefined;}
  let handle:{agent:{session?:unknown;followup?:(message:unknown)=>Promise<unknown>;whenIdle?:()=>Promise<unknown>};dispose?:()=>Promise<unknown>}|undefined;
  let createPromise:Promise<{agent:{session?:unknown;followup?:(message:unknown)=>Promise<unknown>;whenIdle?:()=>Promise<unknown>};dispose?:()=>Promise<unknown>}>|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('review timed out')),REVIEW_TIMEOUT_MS);});
   createPromise=agents.create({
     sessionId,
     meta:{...typeof header.cwd==='string'&&header.cwd?{cwd:header.cwd}:{},...preset?{agentPreset:preset}:{},parentSession:agent.id,origin:'subagent',delegationDepth:1},
     agentOptions:{...options,...(model??{}),subagentDepth:1},
     setup:async(childCtx:unknown)=>{
      const tools=(childCtx as {tools?:{restrict?:(filter:{allow?:string[]})=>unknown};get?:(name:string)=>unknown}|undefined)?.tools??(childCtx as {get?:(name:string)=>unknown}|undefined)?.get?.('tools') as {restrict?:(filter:{allow?:string[]})=>unknown}|undefined;
      if(typeof tools?.restrict!=='function')throw new Error('reviewer tool restriction is unavailable');
      tools.restrict({allow:[...REVIEWER_READONLY_TOOLS]});
     },
    });
   handle=await Promise.race([createPromise,timeout]);
   if(!handle?.agent)throw new Error('reviewer agent was not created');
   if(this.host.continuousQuality.get(agent.id)!==record||record.enabled!==true){this.disposeQuietly(handle);handle=undefined;createPromise=undefined;return null;}
   record.reviewAbort=()=>{this.disposeQuietly(handle);};
   const session=handle.agent.session;
   const startIndex=eventsOf(session).length;
   const prompt=continuousQualityReviewPrompt({objective:goal.objective,request:latestHumanRequest(agent.session,goal.objective),report:lastAssistantText(agent.session)});
   if(typeof handle.agent.followup!=='function'||typeof handle.agent.whenIdle!=='function')throw new Error('reviewer agent cannot take a turn');
   const message={id:'msg-'+randomUUID().replace(/-/g,''),role:'user',content:[{type:'text',text:prompt}],source:{kind:'user'}};
   await Promise.race([Promise.resolve().then(()=>handle!.agent.followup!(message)).then(()=>handle!.agent.whenIdle!()),timeout]);
   if(this.host.continuousQuality.get(agent.id)!==record||record.enabled!==true)return null;
   const outcome=turnOutcome(session,startIndex);
   if(!outcome.ok)throw new Error(outcome.error);
   const verdict=parseContinuousQualityVerdict(outcome.text);
   if(!verdict)throw new Error('reviewer returned no valid JSON verdict');
   return verdict;
  }finally{
   if(timer)clearTimeout(timer);
   if(record.reviewAbort)delete record.reviewAbort;
   if(!handle&&createPromise)createPromise.then(late=>late?.dispose?.()).catch(()=>{});
   if(handle)this.disposeQuietly(handle);
  }
 }

 private disposeQuietly(handle:{dispose?:()=>Promise<unknown>}|undefined):void{
  if(!handle||this.disposed.has(handle))return;
  this.disposed.add(handle);
  try{const d=handle.dispose?.();if(d&&typeof d.catch==='function')d.catch(()=>{});}catch{}
 }

 private async createReworkGoal(agent:ContinuousQualityAgent,goal:ContinuousQualityGoal,verdict:ContinuousQualityVerdict):Promise<ContinuousQualityGoal>{
  const goals=this.service<GoalsService>('goals');
  if(typeof goals?.create!=='function')throw new Error('native goal service is unavailable');
  const created=await goals.create(agent,{objective:continuousQualityReworkObjective(goal.objective,verdict),maxGoalRounds:MAX_GOAL_ROUNDS});
  if(!created?.id)throw new Error('native goal creation returned no goal');
  const live=goals.get?.(agent);
  if(live?.id===created.id&&(live.phase!=='active'||live.activation!=='armed')&&typeof goals.resume==='function'){
   await goals.resume(agent,{id:live.id,revision:live.revision});
  }
  return created;
 }

 private async pauseGoalQuietly(agent:ContinuousQualityAgent,goal:ContinuousQualityGoal):Promise<void>{
  const goals=this.service<GoalsService>('goals');
  try{await goals?.pause?.(agent,{id:goal.id,revision:goal.revision});}catch{}
 }
}
