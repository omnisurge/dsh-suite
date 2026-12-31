import {mkdir,mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {stageSuite} from '../scripts/shared/suite-distribution.mjs';
import {execFileSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const out=resolve(process.argv[2]??join(root,'.scratch','suite-pack'));
await mkdir(out,{recursive:true});
const declarations=JSON.parse(await readFile(join(root,'packages','suite','components.json'),'utf8'));
const modules=declarations.map(item=>({id:item.id,module:'@omnisurge/dsh-suite'+item.export.slice(1),rowId:item.rowId,display:item.display,runtime:item.runtime??null,...(item.effect?{effect:item.effect}:{})}));
const suite=JSON.parse(await readFile(join(root,'packages/suite/package.json'),'utf8'));
const stage=await mkdtemp(join(tmpdir(),'suite-portable-'));
try{
 await stageSuite(root,stage,suite,modules);
 const pnpm=process.platform==='win32'?'pnpm.cmd':'pnpm';
 execFileSync(pnpm,['pack','--pack-destination',out],{cwd:stage,stdio:['ignore','inherit','inherit'],shell:process.platform==='win32'});
 const tarballs=(await readdir(out)).filter(name=>name.endsWith('.tgz')).sort();
 if(!tarballs.length)throw new Error('PACK_TARBALL_MISSING');
 console.log(join(out,tarballs.at(-1)));
}finally{
 await rm(stage,{recursive:true,force:true});
}
