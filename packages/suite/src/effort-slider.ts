import type {Context} from '@deepseek-ai/cordis';
import {Remote,TypertRemoteService} from '@deepseek-ai/dsh-typert-protocol';
import type {EffortSliderStateFrame} from './types.js';

export const name='omnisurge-effort-slider';
export const inject:string[]=[];
declare module '@deepseek-ai/cordis' {interface Context {omnisurgeEffortSlider:EffortSliderHost;}}
export function apply(ctx:Context){new EffortSliderHost(ctx);}

export class EffortSliderHost extends TypertRemoteService {
 readonly version:string='__OMNISURGE_PACKAGE_VERSION__';
 private readonly lifetimeAbort=new AbortController();

 constructor(ctx:Context){
  super(ctx,'omnisurgeEffortSlider');
  ctx.effect(()=>()=>{
   this.lifetimeAbort.abort();
  },'omnisurge effort-slider: close state streams on dispose');
 }

 @Remote({mode:'stream'})
 async *followEffortSliderState(signal?:AbortSignal):AsyncIterable<EffortSliderStateFrame>{
  if(this.lifetimeAbort.signal.aborted||signal?.aborted)return;
  const combinedSignal=signal?AbortSignal.any([signal,this.lifetimeAbort.signal]):this.lifetimeAbort.signal;
  yield {active:true};
  if(combinedSignal.aborted)return;
  await new Promise<void>(resolve=>{
   combinedSignal.addEventListener('abort',()=>resolve(),{once:true});
  });
 }
}
