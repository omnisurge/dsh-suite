import {copyFile, lstat, mkdir, realpath, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {sdkNotices, verifySdk} from './sdk-mcp.mjs';

export const rootResources = ['LICENSE','NOCLAUDE.md',...sdkNotices];

export const suiteTerms = ['DATA-TERMS.md','SERVICE-TERMS.md','NOTICE-MIT.txt'];
export const suiteResources = [
  ...suiteTerms,'ATTRIBUTION-effort-slider.md','README.md','cordis.patch.yml',
  'locale/detail.en.md','locale/detail.zh.md','locale/en.json','locale/zh.json',
];
const generated = 'components/manifest.json';

// Both packers populate an empty, owned directory. No directory globs or local component snapshots.
export async function stageSuite(root, target, suite, modules) {
  if (suite.license !== 'SEE LICENSE IN LICENSE') throw Error('SUITE_LICENSE_REQUIRED');
  const resources = new Set([...rootResources, ...suiteResources, generated]);
  const base = await realpath(root);
  verifySdk(base);
  for (const file of suite.files) {
    if (!resources.delete(file) && !/^lib\/[\w.-]+\.(?:js|cjs|d\.ts)$/.test(file) &&
        !['lib/limits.json','lib/omnidesign.html','lib/omnidesign-LICENSE.txt','lib/esbuild.wasm'].includes(file)) {
      throw Error('SUITE_UNAPPROVED_FILE: ' + file);
    }
    if (file === generated) continue;
    const source = rootResources.includes(file) ? join(base, file) : join(base, 'packages/suite', file);
    if (!(await lstat(source)).isFile() || await realpath(source) !== source) {
      throw Error('SUITE_UNSAFE_INPUT: ' + file);
    }
    const destination = join(target, file);
    await mkdir(dirname(destination), {recursive:true});
    await copyFile(source, destination);
  }
  if (resources.size) throw Error('SUITE_RESOURCE_REQUIRED: ' + [...resources].join(', '));
  await mkdir(join(target, 'components'));
  await writeFile(join(target, generated), JSON.stringify({protocol:2, components:modules}, null, 2) + '\n', {flag:'wx'});
  await writeFile(join(target, 'package.json'), JSON.stringify(suite, null, 2) + '\n', {flag:'wx'});
}
