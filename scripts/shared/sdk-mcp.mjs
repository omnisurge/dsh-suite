import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, realpathSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const sdkDir = 'vendor/dsh-sdk';
export const sdkSpec = 'file:./' + sdkDir;
export const sdkNotices = [sdkDir + '/LICENSE', sdkDir + '/NOTICE'];
const payload = ['dist/mcp.d.ts','dist/mcp.js','package.json','src/mcp.ts'];
export const sdkFiles = [...sdkNotices, ...['manifest.json', ...payload].map(file => sdkDir + '/' + file)];

// Original Suite delivery. The pinned manifest binds the four module files and both notices.
const manifestHash = '4c681a8cc9a957cf5f3afe922c168cbdc093bdacbf494282596f67923b1a094e';
function verified(file, expected) {
  if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw Error('SDK_MCP_UNSAFE: ' + file);
  const bytes = readFileSync(file);
  if (createHash('sha256').update(bytes).digest('hex') !== expected) throw Error('SDK_MCP_DIGEST: ' + file);
  return bytes;
}

export function verifySdk(root) {
  const dir = join(realpathSync(root), sdkDir);
  const manifest = JSON.parse(verified(join(dir,'manifest.json'), manifestHash));
  for (const [path, digest] of Object.entries(manifest.files)) verified(join(dir,path), digest);
  return manifest;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const pkg = JSON.parse(readFileSync(resolve(root,'package.json')));
  if (pkg.devDependencies['@omnisurge/dsh-sdk'] !== sdkSpec) throw Error('Unexpected SDK lock');
  const {module, version, scope} = verifySdk(root);
  console.log('SDK_MCP_VERIFIED',module,version,scope);
}
