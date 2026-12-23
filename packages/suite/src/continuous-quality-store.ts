import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,mkdirSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import type {ContinuousQualityRecord} from './continuous-quality.js';

// Session disposal includes cold unload. Keep the preference across unloads, but never inherit it on fork or ID reuse.
export function qualityKey(id:string,agent:unknown):string|null {
 const created=(agent as {session?:{header?:{createdAt?:unknown}}})?.session?.header?.createdAt;
 if(!id || typeof created!=='number'||!Number.isSafeInteger(created)||created<0)return null;
 return createHash('sha256').update(JSON.stringify([id,created])).digest('hex');
}

function location(profile:string,key:string,create:boolean){
 let dir=realpathSync(profile);
 for(const part of ['omnisurge','continuous-quality']){
  dir=join(dir,part);
  if(create)mkdirSync(dir,{recursive:true,mode:0o700});
  const info=lstatSync(dir,{throwIfNoEntry:false});
  if(!info)return;
  if(!info.isDirectory()||info.isSymbolicLink())throw Error('CQ_DIRECTORY_INVALID');
 }
 return join(dir,key+'.json');
}

export function readQuality(profile:string,key:string):ContinuousQualityRecord|undefined {
 const file=location(profile,key,false);
 if(!file)return;
 const stat=lstatSync(file,{throwIfNoEntry:false});
 if(!stat)return;
 if(!stat.isFile()||stat.size>16384)throw Error('CQ_FILE_INVALID');
 const saved=JSON.parse(readFileSync(file,'utf8'));
 if(saved?.version!==1||saved.key!==key||typeof saved.enabled!=='boolean')throw Error('CQ_DATA_INVALID');
 const record:ContinuousQualityRecord={enabled:saved.enabled,restored:true};
 if(saved.teamOwned===true)record.teamOwned=true;
 const effort=saved.effortRestore;
 if(effort!==undefined){
  if(!effort||typeof effort.provider!=='string'||typeof effort.model!=='string'||typeof effort.target!=='string'||
     !(effort.previousEffort===null||typeof effort.previousEffort==='string'))throw Error('CQ_EFFORT_INVALID');
  record.effortRestore={provider:effort.provider,model:effort.model,target:effort.target,previousEffort:effort.previousEffort};
 }
 for(const field of ['goalId','reviewedGoalId'] as const){
  if(saved[field]!==undefined && typeof saved[field]!=='string')throw Error('CQ_GOAL_INVALID');
  if(saved[field])record[field]=saved[field];
 }
 if(saved.reviewAttempts!==undefined){
  if(!Number.isSafeInteger(saved.reviewAttempts)||saved.reviewAttempts<0)throw Error('CQ_ATTEMPTS_INVALID');
  record.reviewAttempts=saved.reviewAttempts;
 }
 return record;
}

export function writeQuality(profile:string,key:string,record?:ContinuousQualityRecord):void {
 const file=location(profile,key,!!record);
 if(!file)return;
 if(!record){rmSync(file,{force:true});return;}
 const {enabled,teamOwned,effortRestore,goalId,reviewedGoalId,reviewAttempts}=record;
 const json=JSON.stringify({version:1,key,enabled,teamOwned,effortRestore,goalId,reviewedGoalId,reviewAttempts});
 if(Buffer.byteLength(json)>16384)throw Error('CQ_FILE_TOO_LARGE');
 const temp=file+'.'+randomUUID()+'.tmp';
 try{
  writeFileSync(temp,json,{mode:0o600,flag:'wx',flush:true});
  renameSync(temp,file);
 }finally{rmSync(temp,{force:true});}
}
