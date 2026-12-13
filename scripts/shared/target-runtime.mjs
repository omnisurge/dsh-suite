import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const suite=JSON.parse(readFileSync(new URL('../../packages/suite/package.json', import.meta.url),'utf8'));
/** The DSH generation this plugin claims, as the one range it ships in `engines.dsh`. */
export const compatibilityRange=suite.engines?.dsh;
if(typeof compatibilityRange!=='string'||compatibilityRange.trim()==='')throw Error('COMPATIBILITY_DECLARATION_MISSING: packages/suite/package.json must carry engines.dsh');
/**
 * The runtimes this generation was actually exercised on, read from the one owned record. The Client uses
 * this list (never a range evaluation of its own) to tell "verified" from "loadable but unverified".
 */
export const verifiedRuntimes=(()=>{
 // The record lives in the package manifest: it travels with every publish, is part of the same file the
 // official loader reads, and cannot drift away from the package it describes.
 const versions=(suite.omnisurge?.verifiedRuntimes??[]).map(entry=>entry?.version).filter(version=>typeof version==='string');
 if(versions.length===0)throw Error('VERIFIED_RUNTIMES_MISSING: packages/suite/package.json omnisurge.verifiedRuntimes must list at least one runtime');
 return versions;
})();
/** The exact runtime the repository's gates actually run against: the installed dev SDK, never a literal. */
export const verifiedRuntime=require('@deepseek-ai/dsh-app-boot/package.json').version;
const semver=require('semver');
/** Official compatibility semantics: prereleases count (dsh-app-boot plugin-compatibility). */
export const satisfies=runtime=>semver.satisfies(runtime,compatibilityRange,{includePrerelease:true});
/** One failure shape for admission: the code is both the message prefix and `error.code`, so a caller can
 * branch on the code without parsing prose and no failure can be mistaken for "nothing to check". */
const admissionError=(code,detail)=>{const error=new Error(code+': '+detail);error.code=code;return error;};
/**
 * Admission is a different decision from compatibility (ADR-015): `engines.dsh` says what the official loader
 * may load; `verifiedRuntimes` says what was actually exercised. Narrowing `engines.dsh` is not a safe way to
 * fence candidates — that is ADR-040's job (the candidate gate compares a candidate against the running
 * version). The official loader turns any plugin whose engines range rejects the running version into
 * `disabled`, and the suite page and self-upgrade entry disappear with the row. So the shipped range must stay
 * a superset of the shipped record: a recorded runtime outside the range is a packaging defect, not a user
 * error, and must fail here rather than as a silently missing page.
 *
 * Throws instead of returning a boolean: `false` would be indistinguishable from an empty list, and this
 * invariant only has force when it stops the import that every gate and build script already performs.
 */
export function assertVerifiedRuntimesAdmitted(runtimes, range){
 if(!Array.isArray(runtimes))throw admissionError('VERIFIED_RUNTIMES_INVALID','expected an array of recorded runtime versions, got '+JSON.stringify(runtimes));
 if(typeof range!=='string'||range.trim()==='')throw admissionError('ADMISSION_RANGE_INVALID','engines.dsh must be a non-empty semver range, got '+JSON.stringify(range));
 if(semver.validRange(range)===null)throw admissionError('ADMISSION_RANGE_INVALID','engines.dsh '+JSON.stringify(range)+' is not a valid semver range; admission must be decidable');
 const offenders=[];
 for(const runtime of runtimes){
  if(typeof runtime!=='string'||semver.valid(runtime)===null)throw admissionError('VERIFIED_RUNTIME_INVALID','recorded runtime '+JSON.stringify(runtime)+' is not a semver version, so it cannot be compared with engines.dsh');
  if(!semver.satisfies(runtime,range,{includePrerelease:true}))offenders.push(runtime);
 }
 if(offenders.length>0)throw admissionError('VERIFIED_RUNTIME_OUT_OF_RANGE','engines.dsh "'+range+'" excludes recorded verified runtime(s) '+offenders.join(', ')+'; narrowing the admission range hides the suite row from the official loader');
 return true;
}
// A matrix run tests the same dev-SDK artifact on an explicitly named desktop.
// The child still verifies this exact version against its own installed SDK.
export function guiRuntimeFor(requested, artifactRange){
 const version=requested===undefined?verifiedRuntime:requested;
 assertVerifiedRuntimesAdmitted([version],artifactRange);
 return version;
}
if(!verifiedRuntimes.includes(verifiedRuntime))throw Error('VERIFIED_RUNTIME_UNRECORDED: the installed dev runtime '+verifiedRuntime+' is not listed in packages/suite/package.json omnisurge.verifiedRuntimes');
// Every importer (check-target, pack, build) now re-checks the pair at import time: a range narrowed without
// dropping the recorded runtime fails here, not in the official loader where the symptom is a disabled row.
assertVerifiedRuntimesAdmitted(verifiedRuntimes, compatibilityRange);
