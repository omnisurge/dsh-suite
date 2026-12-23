/** 模型能力分类（ADR-163 D 批）：纯函数，不读盘、不联网。
 *
 * 优先级固定：手工标注 > 内置已核实型号系列精确规则 > models.dev 目录提示 > 弱命名建议 > 未知。
 * 自动隐藏只认「明确纯专用高可信」：只有已核实规则，或同一型号的目录提示得到网关自身/多家一致支持时才隐藏。
 * 纯文本输出不足以证明能聊天（chat 仍为 unknown）。manual visibility 最高；enabled=false 时全部恢复可见。
 */

export interface Route {provider:string;id:string;name:string;providerName:string;}
export interface Tags {inputs:string[];outputs:string[];tasks:string[];chat:string;visibility:string;}
export interface Classified extends Route, Tags {source:string;hidden:boolean;}
export interface Hint {provider:string;id:string;inputs:string[];outputs:string[];tasks:string[];chat:string;}

export const MODEL_INPUTS=['text','image','audio','video','file'] as const;
export const MODEL_OUTPUTS=['text','image','audio','video','vector','scores'] as const;
export const MODEL_TASKS=['chat','reasoning','code','translation','vision','ocr','document','textToImage','imageEdit','textToVideo','videoEdit','asr','audioQA','tts','music','videoQA','embedding','rerank'] as const;
export const MODEL_CHAT=['yes','no','unknown'] as const;
export const MODEL_VISIBILITY=['auto','show','hide'] as const;
export const MODEL_SOURCES=['manual','provider','catalog','rule','hint','unknown','conflict'] as const;

type Core={inputs:string[];outputs:string[];tasks:string[];chat:string};
type HintEntry={provider:string;core:Core};

const INPUT_SET:ReadonlySet<string>=new Set(MODEL_INPUTS);
const OUTPUT_SET:ReadonlySet<string>=new Set(MODEL_OUTPUTS);
const TASK_SET:ReadonlySet<string>=new Set(MODEL_TASKS);
const CHAT_SET:ReadonlySet<string>=new Set(MODEL_CHAT);
const VISIBILITY_SET:ReadonlySet<string>=new Set(MODEL_VISIBILITY);

const isRecord=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);

function isEnumArray(value:unknown,allowed:ReadonlySet<string>):value is string[]{
 return Array.isArray(value)&&value.every(item=>typeof item==='string'&&allowed.has(item));
}

/** 手工标注的完整形状守卫。五个字段缺一不可；空数组合法（表示未知）。 */
export function validTags(value:unknown):value is Tags{
 if(!isRecord(value))return false;
 return isEnumArray(value.inputs,INPUT_SET)&&isEnumArray(value.outputs,OUTPUT_SET)&&isEnumArray(value.tasks,TASK_SET)
  &&typeof value.chat==='string'&&CHAT_SET.has(value.chat)
  &&typeof value.visibility==='string'&&VISIBILITY_SET.has(value.visibility);
}

/* 已知命名空间白名单：只有这些前缀才在匹配前剥掉，陌生路由的 vendor/model 原样保留。 */
const KNOWN_NAMESPACES=new Set<string>([
 'auto','openai','anthropic','google','google-vertex','vertex','vertexai','azure','azure-openai','deepseek','xai','grok',
 'meta','meta-llama','mistral','mistralai','cohere','perplexity','qwen','alibaba','dashscope','moonshot','moonshotai',
 'zhipu','zhipuai','zai','minimax','baidu','ernie','bytedance','volcengine','doubao','tencent','hunyuan','huggingface',
 'openrouter','together','together-ai','fireworks','fireworks-ai','groq','bedrock','ollama','lmstudio','siliconflow',
 'modelscope','teleai','nvidia','sambanova','cerebras','deepinfra','novita','stepfun','kimi','baai',
]);

/** 匹配 models.dev 公共 hint 用的归一化 key：trim、小写，并剥掉已知命名空间（可多层）。 */
export function modelKey(id:string):string{
 let key=typeof id==='string'?id.trim().toLowerCase():'';
 for(let round=0;round<3;round++){
  const match=/^([a-z0-9][a-z0-9._-]*)[/:](.+)$/u.exec(key);
  if(match===null||!KNOWN_NAMESPACES.has(match[1]))break;
  key=match[2];
 }
 return key;
}

/* 内置已核实型号系列精确规则：只认归一化后的整串（不 contains、不看显示名），
 * 且不接受额外后缀（例如 xxx-chat 不会命中）。每条都给全纯专用用途。 */
const SPECIAL_TASKS=new Set(['ocr','textToImage','imageEdit','textToVideo','videoEdit','asr','tts','music','embedding','rerank']);
const CHAT_EVIDENCE_TASKS=new Set(['chat','vision','audioQA','videoQA','document','translation','code']);

const RULE_IMAGE:Core={inputs:['text','image'],outputs:['image'],tasks:['textToImage','imageEdit'],chat:'no'};
const RULE_DRAW:Core={inputs:['text'],outputs:['image'],tasks:['textToImage'],chat:'no'};
const RULE_VIDEO:Core={inputs:['text','image'],outputs:['video'],tasks:['textToVideo'],chat:'no'};
const RULE_ASR:Core={inputs:['audio'],outputs:['text'],tasks:['asr'],chat:'no'};
const RULE_TTS:Core={inputs:['text'],outputs:['audio'],tasks:['tts'],chat:'no'};
const RULE_EMBED:Core={inputs:['text'],outputs:['vector'],tasks:['embedding'],chat:'no'};
const RULE_RERANK:Core={inputs:['text'],outputs:['scores'],tasks:['rerank'],chat:'no'};

const EXACT_RULES:ReadonlyArray<{pattern:RegExp;core:Core}>=[
 {pattern:/^telespeechasr$/u,core:RULE_ASR},
 {pattern:/^gpt-image(?:-\d+(?:\.\d+)?)?(?:-(?:mini|flare|sunburst))?$/u,core:RULE_IMAGE},
 {pattern:/^dall-e(?:-[23])?$/u,core:RULE_DRAW},
 {pattern:/^imagen(?:-\d+(?:\.\d+)?(?:-(?:ultra|fast))?(?:-generate(?:-\d+)?)?)?$/u,core:RULE_DRAW},
 {pattern:/^sora(?:-\d+(?:-pro)?)?$/u,core:RULE_VIDEO},
 {pattern:/^veo(?:-\d+(?:\.\d+)?(?:-fast)?(?:-generate)?(?:-preview|-\d+)?)?$/u,core:RULE_VIDEO},
 {pattern:/^(?:whisper-1|whisper-large-v[23](?:-turbo)?)$/u,core:RULE_ASR},
 {pattern:/^sensevoice(?:-?(?:small|large|base))?$/u,core:RULE_ASR},
 {pattern:/^(?:tts-1(?:-hd)?|gpt-4o-mini-tts)$/u,core:RULE_TTS},
 {pattern:/^cosyvoice(?:-?v?\d+(?:\.\d+)?)?$/u,core:RULE_TTS},
 {pattern:/^text-embedding(?:-3-(?:small|large)|-ada-002)?$/u,core:RULE_EMBED},
 {pattern:/^bge-(?:m3|(?:large|base|small)(?:-en|-zh)?(?:-v1\.5)?)$/u,core:RULE_EMBED},
 {pattern:/^qwen3-embedding(?:-\d+(?:\.\d+)?b)?$/u,core:RULE_EMBED},
 {pattern:/^qwen3-reranker(?:-\d+(?:\.\d+)?b)?$/u,core:RULE_RERANK},
 {pattern:/^bge-reranker(?:-v2)?(?:-m3|-large|-base|-gemma|-minicpm-layerwise)?$/u,core:RULE_RERANK},
];

const CHAT_VARIANT=/(?:^|[-_/])(?:chat|instruct|thinking)(?:$|[-_/])/u;

function matchRule(id:string):Core|null{
 const key=modelKey(id);
 if(CHAT_VARIANT.test(key))return null;
 for(const rule of EXACT_RULES)if(rule.pattern.test(key))return{inputs:[...rule.core.inputs],outputs:[...rule.core.outputs],tasks:[...rule.core.tasks],chat:rule.core.chat};
 return null;
}

/* 无目录可查时的弱命名建议：只给用途提示，永不作为隐藏依据。 */
const WEAK_SUFFIX_RULES:ReadonlyArray<{pattern:RegExp;core:Core}>=[
 {pattern:/[-_](?:tts|text-to-speech)$/u,core:{inputs:['text'],outputs:['audio'],tasks:['tts'],chat:'unknown'}},
 {pattern:/[-_](?:asr|speech-to-text|stt)$/u,core:{inputs:['audio'],outputs:['text'],tasks:['asr'],chat:'unknown'}},
 {pattern:/[-_](?:embedding|embed)$/u,core:{inputs:['text'],outputs:['vector'],tasks:['embedding'],chat:'unknown'}},
 {pattern:/[-_](?:reranker|rerank)$/u,core:{inputs:['text'],outputs:['scores'],tasks:['rerank'],chat:'unknown'}},
];

function weakRule(id:string):Core|null{
 const key=modelKey(id);
 for(const rule of WEAK_SUFFIX_RULES)if(rule.pattern.test(key))return{inputs:[...rule.core.inputs],outputs:[...rule.core.outputs],tasks:[...rule.core.tasks],chat:'unknown'};
 return null;
}

function canonical(value:unknown,allowed:readonly string[]):string[]{
 if(!Array.isArray(value))return[];
 const index=new Map(allowed.map((item,i)=>[item,i]));
 const out=new Set<string>();
 for(const raw of value){
  if(typeof raw!=='string')continue;
  const text=raw.trim();
  if(index.has(text))out.add(text);
  else if(index.has(text.toLowerCase()))out.add(text.toLowerCase());
 }
 return [...out].sort((a,b)=>(index.get(a)??0)-(index.get(b)??0));
}

function normalizeChat(value:unknown):string{
 if(typeof value!=='string')return'unknown';
 const text=value.trim().toLowerCase();
 return CHAT_SET.has(text)?text:'unknown';
}

function coreOfHint(hint:Hint):Core{
 return{inputs:canonical(hint.inputs,MODEL_INPUTS),outputs:canonical(hint.outputs,MODEL_OUTPUTS),tasks:canonical(hint.tasks,MODEL_TASKS),chat:normalizeChat(hint.chat)};
}

function informative(core:Core):boolean{
 return core.inputs.length>0||core.outputs.length>0||core.tasks.length>0||core.chat!=='unknown';
}

function hintEntries(hints:Hint[]):HintEntry[]{
 const entries:HintEntry[]=[];
 if(!Array.isArray(hints))return entries;
 for(const hint of hints){
  if(!isRecord(hint))continue;
  const core=coreOfHint(hint as unknown as Hint);
  if(informative(core))entries.push({provider:String(hint.provider??'').trim().toLowerCase(),core});
 }
 return entries;
}

function sameList(a:string[],b:string[]):boolean{
 return a.length===b.length&&a.every((item,i)=>item===b[i]);
}

/** 把一致的多条提示并成一份；任何实质不一致都记为 conflict（不猜、不隐藏）。 */
function mergeCores(cores:Core[]):{core:Core;conflict:boolean}{
 const core:Core={inputs:[],outputs:[],tasks:[],chat:'unknown'};
 let conflict=false;
 for(const next of cores){
  for(const key of ['inputs','outputs','tasks'] as const){
   if(next[key].length===0)continue;
   if(core[key].length===0)core[key]=[...next[key]];
   else if(!sameList(core[key],next[key])){conflict=true;core[key]=[...new Set([...core[key],...next[key]])].sort();}
  }
  if(next.chat!=='unknown'){
   if(core.chat!=='unknown'&&core.chat!==next.chat)conflict=true;
   else core.chat=next.chat;
  }
 }
 if(conflict&&core.chat==='yes')core.chat='unknown';
 return{core,conflict};
}

function providerKey(value:string):string{
 return value.trim().toLowerCase().replace(/[\s_-]+/gu,'');
}

/** models.dev 目录提示的汇总。单一跨供应商提示只是建议（strong=false），不隐藏；
 * 与 route.provider 同名的 hint 优先（仍只是 catalog），多家一致也算较强。 */
function classifyHints(route:Route,entries:HintEntry[]):{core:Core;source:string;strong:boolean}{
 if(entries.length===0)return{core:{inputs:[],outputs:[],tasks:[],chat:'unknown'},source:'unknown',strong:false};
 const own=entries.filter(entry=>providerKey(entry.provider).length>0&&providerKey(entry.provider)===providerKey(route.provider));
 const chosen=own.length>0?own:entries;
 const merged=mergeCores(chosen.map(entry=>entry.core));
 if(merged.conflict)return{core:merged.core,source:'conflict',strong:false};
 if(own.length>0)return{core:merged.core,source:'catalog',strong:true};
 const distinct=new Set(entries.map(entry=>entry.provider).filter(Boolean)).size;
 return{core:merged.core,source:'catalog',strong:distinct>=2};
}

function contradictsRule(entries:HintEntry[],rule:Core):boolean{
 for(const entry of entries){
  const core=entry.core;
  if(core.chat==='yes')return true;
  if(core.tasks.some(task=>CHAT_EVIDENCE_TASKS.has(task)))return true;
  if(core.outputs.includes('text')&&!rule.outputs.includes('text'))return true;
 }
 return false;
}

/** A lone cross-provider suggestion, naming hint or conflict cannot disable chat fill. */
function modelSpecialty(row:Classified,strong:boolean):string|undefined{
 if(row.chat!=='no'||(!strong&&row.source!=='manual'))return undefined;
 return row.tasks.find(task=>SPECIAL_TASKS.has(task))??'specialized';
}

/** 明确纯专用高可信：有对话任务或 chat=yes 就不隐藏；只有专用任务/非文本输出才隐藏。 */
function clearlySpecial(core:Core):boolean{
 if(core.chat==='yes'||(core.outputs.includes('text')&&core.outputs.some(kind=>kind!=='text')))return false;
 if(core.tasks.length>0){
  const special=core.tasks.filter(task=>SPECIAL_TASKS.has(task));
  return special.length>0&&core.tasks.every(task=>SPECIAL_TASKS.has(task)||task==='reasoning');
 }
 if(core.chat==='no')return true;
 const out=core.outputs;
 return out.length>0&&!out.includes('text')&&out.some(item=>item==='image'||item==='audio'||item==='video'||item==='vector'||item==='scores');
}

function decideHidden(tags:Tags,source:string,enabled:boolean,strong:boolean):boolean{
 if(enabled!==true)return false;
 if(tags.visibility==='show')return false;
 if(tags.visibility==='hide')return true;
 if(source==='manual'||source==='rule')return clearlySpecial({inputs:tags.inputs,outputs:tags.outputs,tasks:tags.tasks,chat:tags.chat});
 if(source==='catalog'&&strong)return clearlySpecial({inputs:tags.inputs,outputs:tags.outputs,tasks:tags.tasks,chat:tags.chat});
 return false;
}

export function classifyModel(route:Route,hints:Hint[],manual:Tags|null,enabled:boolean):Classified{
 return classifyModelDecision(route,hints,manual,enabled).row;
}

export function classifyModelDecision(route:Route,hints:Hint[],manual:Tags|null,enabled:boolean):{row:Classified;specialty:string|undefined}{
 let core:Core;
 let source:string;
 let visibility:string='auto';
 let strong=false;
 if(manual!==null&&validTags(manual)){
  core={inputs:[...manual.inputs],outputs:[...manual.outputs],tasks:[...manual.tasks],chat:manual.chat};
  visibility=manual.visibility;
  source='manual';
 }else{
  const entries=hintEntries(hints);
  const rule=matchRule(route.id);
  if(rule!==null){
   const merged=mergeCores(entries.map(entry=>entry.core));
   if(merged.conflict||contradictsRule(entries,rule)){core=merged.core;source='conflict';}
   else{core=rule;source='rule';strong=true;}
  }else{
   const hinted=classifyHints(route,entries);
   if(hinted.source!=='unknown'){core=hinted.core;source=hinted.source;strong=hinted.strong;}
   else{
    const weak=weakRule(route.id);
    if(weak!==null){core=weak;source='hint';}
    else{core={inputs:[],outputs:[],tasks:[],chat:'unknown'};source='unknown';}
   }
  }
 }
 const tags:Tags={inputs:core.inputs,outputs:core.outputs,tasks:core.tasks,chat:core.chat,visibility};
 const row={provider:route.provider,id:route.id,name:route.name,providerName:route.providerName,...tags,source,hidden:decideHidden(tags,source,enabled,strong)};
 return{row,specialty:modelSpecialty(row,strong)};
}
