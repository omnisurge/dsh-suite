/**
 * Suite self-upgrade transport, runtime fallback, and bounded on-disk readback controller
 * (ADR-043/047/059/079/087). Extracted from packages/suite/src/client.js per ADR-117 D4.
 */
import {CLIENT_CHECK_TIMEOUT_MS,CLIENT_READ_TIMEOUT_MS,CLIENT_UPGRADE_TIMEOUT_MS,withTimeout} from '../remote-timeout.js';
import {assertRemoteEnvelope} from '../shared/client-remote.js';

const reason=error=>error&&typeof error==='object'?String(error.code??error.name??'REMOTE_ERROR')+': '+String(error.message??error):String(error);
const issueText=issue=>String(issue?.message??issue);
const carrierLost=issue=>issue?.code==='gateway/internal'&&/client api: (?:omnisurgeSuiteDev\/(?:status|componentsStatus|upgradeStatus|upgradeSuite) failed:|Remote method omnisurgeSuiteDev\/(?:status|componentsStatus|upgradeStatus|upgradeSuite) is no longer mounted)/.test(issueText(issue));
export const isSuiteReloadDisconnect=issue=>/^SUITE_(?:NAMESPACE_MISSING|REMOTE_LOST)\b/.test(issueText(issue))||issue?.code==='gateway/cancelled'||issue?.code==='gateway/offline'||issue?.code==='SUITE_REMOTE_TIMEOUT'||carrierLost(issue);

export function createSuiteTransport({wire,remoteState,observedRuntime}){
 // 安装后的读回是有界重试：用对象而不是两个裸常量，保留可命中的 `attempts` 变异锚点。
 const UPGRADE_READBACK={attempts:5,delayMs:500,timeoutMs:2500}; // 5 × 2.5 s + 4 × 0.5 s at most.
 const call=async(method,...args)=>{
  const namespace=wire.namespace;
  if(!namespace||typeof namespace[method]!=='function')throw Error('SUITE_NAMESPACE_MISSING '+method+(remoteState.mountError?' (owned Remote mount failed: '+remoteState.mountError+')':' (the Host namespace is not mounted in this window)'));
  const result=await namespace[method](...args);
  return assertRemoteEnvelope(result,method,{
   onInvalid:()=>Error('SUITE_RESULT_INVALID '+method+' did not answer a RemoteResult envelope'),
   onRefused:error=>{
    const refused=Error('SUITE_HOST_REFUSED '+method+' \u2192 '+reason(error));
    refused.code=typeof error?.code==='string'&&error.code.length>0?error.code:'SUITE_HOST_REFUSED';
    refused.method=method;
    return refused;
   },
  });
 };
 const bounded=(transport,method,timeout,args)=>withTimeout(()=>transport(method,...args),timeout,{code:'SUITE_REMOTE_TIMEOUT',message:'SUITE_REMOTE_TIMEOUT '+method+' (no answer within '+timeout/1000+'s)'});
 const callRead=(method,...args)=>bounded(call,method,CLIENT_READ_TIMEOUT_MS,args);
 let staleHost=false;
 const callWithRuntime=async(method,...required)=>{
  try{const value=await call(method,...required,observedRuntime());staleHost=false;return value;}
  catch(issue){
   const raw=String((issue&&issue.message)||issue);
   if(!raw.includes('gateway/arguments-invalid')){staleHost=false;throw issue;}
   const value=await call(method,...required);
   staleHost=true;
   return value;
  }
 };
 const callWithRuntimeRead=(method,...args)=>bounded(callWithRuntime,method,CLIENT_READ_TIMEOUT_MS,args);
 const callWithRuntimeCheck=(method,...args)=>bounded(callWithRuntime,method,CLIENT_CHECK_TIMEOUT_MS,args);
 const upgradeOutcome=async version=>{
  let receipt=null,failure=null;
  const couldDispatch=Boolean(wire.namespace&&typeof wire.namespace.upgradeSuite==='function');
  await bounded(callWithRuntime,'upgradeSuite',CLIENT_UPGRADE_TIMEOUT_MS,[version]).then(value=>{receipt=value;},issue=>{failure=issue;});
  const transport=failure===null?null:String((failure&&failure.message)||failure);
  const refusalCode=failure&&typeof failure.code==='string'&&failure.code.length>0?failure.code:null;
  const code=receipt&&typeof receipt.code==='string'?receipt.code:null;
  const operations=receipt&&Array.isArray(receipt.operations)?receipt.operations:[];
  const diagnostic=(receipt&&typeof receipt.diagnostic==='string'?receipt.diagnostic:null)??transport;
  const onDisk=receipt&&typeof receipt.onDisk==='string'?receipt.onDisk:null;
  const unconfirmed=Boolean(receipt&&receipt.activationUnconfirmed);
  const receiptRecord=receipt&&receipt.lastInstall&&typeof receipt.lastInstall==='object'?receipt.lastInstall:null;
  const TRANSPORT_LOSS=new Set(['gateway/cancelled','SUITE_HOST_REFUSED','SUITE_REMOTE_TIMEOUT']);
  // The official client wraps both a disconnected carrier and a withdrawn endpoint in gateway/internal.
   const heardVerdict=(code!==null&&!TRANSPORT_LOSS.has(code))||(refusalCode!==null&&!TRANSPORT_LOSS.has(refusalCode)&&!carrierLost(failure));
  if(code==='SUITE_UPGRADE_RESTART_REQUIRED')return {state:'restart',code,operations,diagnostic,target:version,onDisk,activationUnconfirmed:unconfirmed,readback:false};
  if(heardVerdict&&code!==null)return {state:'failed',code,operations,diagnostic,target:version,onDisk:onDisk??null,activationUnconfirmed:false,readback:false};
  if(heardVerdict&&refusalCode!==null)return {state:'failed',code:refusalCode,operations,diagnostic,target:version,onDisk:onDisk??null,activationUnconfirmed:false,readback:false};
  if(!onDisk&&receiptRecord!==null&&receiptRecord.target===version&&receiptRecord.phase==='written')
   return {state:'restart',code:'SUITE_UPGRADE_RESTART_REQUIRED',operations,diagnostic,target:version,onDisk:receiptRecord.onDisk??onDisk??version,activationUnconfirmed:true,readback:false,record:true};
  if(!heardVerdict&&onDisk!==null&&onDisk===version)
   return {state:'restart',code:'SUITE_UPGRADE_RESTART_REQUIRED',operations,diagnostic,target:version,onDisk,activationUnconfirmed:true,readback:false};
  if(!couldDispatch)return {state:'failed',code:'SUITE_NAMESPACE_MISSING',operations,diagnostic,target:version,onDisk:onDisk??null,activationUnconfirmed:false,readback:false};
  if(wire.namespace===null&&!heardVerdict)return {state:'submitted',code:'SUITE_UPGRADE_SUBMITTED',operations,diagnostic,target:version,onDisk:onDisk??null,activationUnconfirmed:true,readback:false};
  const readbackBudget=UPGRADE_READBACK.attempts;
  const recordWrittenStatus=status=>status!==null&&typeof status==='object'&&status.lastInstall!==null&&typeof status.lastInstall==='object'?status.lastInstall:null;
  let installed=null,record=null,namespaceLost=false;
  for(let attempt=0;attempt<readbackBudget;attempt+=1){
   try{const status=await bounded(callWithRuntime,'upgradeStatus',UPGRADE_READBACK.timeoutMs,[]);installed=status?.onDiskVersion===undefined?status?.currentVersion??null:status.onDiskVersion;record=status?.onDiskVersion&&status.onDiskVersion!==version?null:recordWrittenStatus(status);}
   catch(issue){
    installed=null;record=null;
    if(/^SUITE_NAMESPACE_MISSING/.test(String((issue&&issue.message)||issue))){namespaceLost=true;break;}
   }
   if(installed!==null&&installed===version)break;
   if(record!==null&&record.target===version&&record.phase==='written')break;
   if(attempt<readbackBudget-1)await new Promise(resolve=>setTimeout(resolve,UPGRADE_READBACK.delayMs));
  }
  const recordSaysWritten=record!==null&&record.target===version&&record.phase==='written';
  const settled=[diagnostic,installed===null?null:'installed '+installed,record===null?null:'record '+record.phase].filter(Boolean).join('; ')||null;
  if(installed!==null&&installed===version)return {state:'restart',code:'SUITE_UPGRADE_RESTART_REQUIRED',operations,diagnostic:settled,target:version,onDisk:installed,activationUnconfirmed:false,readback:true};
  if(recordSaysWritten)return {state:'restart',code:'SUITE_UPGRADE_RESTART_REQUIRED',operations,diagnostic:settled,target:version,onDisk:record.onDisk??version,activationUnconfirmed:true,readback:true,record:true};
  if(namespaceLost&&!heardVerdict)return {state:'submitted',code:'SUITE_UPGRADE_SUBMITTED',operations,diagnostic:settled,target:version,onDisk:onDisk??installed,activationUnconfirmed:true,readback:true};
  return {state:'unknown',code:'SUITE_UPGRADE_UNCONFIRMED',operations,diagnostic:settled,target:version,onDisk:onDisk??installed,activationUnconfirmed:true,readback:true};
 };
 return {
  call,
  callRead,
  callWithRuntime,
  callWithRuntimeRead,
  callWithRuntimeCheck,
  upgradeOutcome,
  isStaleHost:()=>staleHost,
  markStaleHost:()=>{staleHost=true;},
 };
}
