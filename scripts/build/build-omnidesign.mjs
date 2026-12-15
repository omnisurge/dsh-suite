import {copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {FaceModelEmitter, WorkspaceAnalyzer} from '@deepseek-ai/dsh-typert-generator';
import {build as esbuild} from 'esbuild';
import {omniDesignRoot, suiteDesignAdapter, suiteDesignSource} from './build-management-client.mjs';

const hostSources = [
  'core/safe-fs.ts', 'core/schema.ts',
  'core/compiler.ts', 'core/store.ts',
  'core/cdp-driver.ts', 'core/verify.ts',
  'adapters/dsh/types.ts', 'adapters/dsh/service.ts',
  'adapters/dsh/tools.ts', 'adapters/dsh/host.ts',
];
export const omniDesignSources = [
  ...hostSources,
  'core/stage-ui/app.ts', 'core/stage-ui/bridge.ts',
  'core/stage-ui/export-html.ts', 'core/stage-ui/iframe-runtime.ts',
  'core/stage-ui/styles.css', 'adapters/dsh/client.js',
];

function escapeInlineScriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeInlineJs(text) {
  return text.replace(/<\/script(?=[\s/>])/gi, '<\\/script');
}

function escapeInlineCss(text) {
  return text.replace(/<\/style(?=[\s/>])/gi, '<\\/style');
}

function assembleSingleFileHtml({ css, appJs, runtimeJs, title = 'OmniDesign Stage' }) {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${title}</title>`,
    `<style id="od-stage-style">${escapeInlineCss(css)}</style>`,
    '</head>',
    '<body>',
    '<div id="od-app"></div>',
    `<script id="od-bootstrap">window.__OMNIDESIGN_IFRAME_RUNTIME__ = ${escapeInlineScriptJson(runtimeJs)};</script>`,
    `<script id="od-stage-bundle">${escapeInlineJs(appJs)}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}

function assertStageHtmlContract(html) {
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes === 0 || bytes >= 2 * 1024 * 1024) {
    throw new Error(`Stage HTML byte size out of bounds: ${bytes}`);
  }
  if (/<script\b[^>]*\bsrc\s*=/i.test(html)) {
    throw new Error('Stage HTML violates strict CSP: external <script src=...> found');
  }
  if (/<link\b[^>]*\bhref\s*=\s*["']?https?:\/\//i.test(html)) {
    throw new Error('Stage HTML violates strict CSP: external <link> found');
  }
  return bytes;
}

export async function buildStageUi(pkgRoot, pkgVersion, stageDist) {
  const runtimeRes = await esbuild({
    entryPoints: [join(pkgRoot, 'src/core/stage-ui/iframe-runtime.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });
  const runtimeJs = runtimeRes.outputFiles[0].text;

  const appRes = await esbuild({
    entryPoints: [join(pkgRoot, 'src/core/stage-ui/app.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    metafile: true,
    define: {
      __OMNIDESIGN_VERSION__: JSON.stringify(pkgVersion),
    },
  });
  const appJs = appRes.outputFiles[0].text;

  const css = await readFile(join(pkgRoot, 'src/core/stage-ui/styles.css'), 'utf8');
  const stageHtml = assembleSingleFileHtml({ css, appJs, runtimeJs });
  const bytes = assertStageHtmlContract(stageHtml);

  if (stageDist) {
    await mkdir(stageDist, { recursive: true });
    await writeFile(join(stageDist, 'app.html'), stageHtml, 'utf8');
  }
  return { stageHtml, bytes, metafile: appRes.metafile };
}

export async function generateDshTypertArtifacts(pkgRoot, libDir, {name, version}, projectHost = source => source) {
  const repoRoot = resolve(pkgRoot, '../..');
  const req = createRequire(join(repoRoot, 'package.json'));
  const protocolDir = dirname(req.resolve('@deepseek-ai/dsh-typert-protocol/package.json'));
  const protocolMeta = JSON.parse(await readFile(join(protocolDir, 'package.json'), 'utf8'));

  await mkdir(join(repoRoot, '.scratch'), { recursive: true });
  const analysis = await mkdtemp(join(repoRoot, '.scratch', 'omnidesign-typert-'));
  try {
    const pkgDir = join(analysis, 'packages', 'omnidesign-plugin');
    const typesDir = join(analysis, 'packages', 'protocol-types');
    await mkdir(join(pkgDir, 'src', 'core'), { recursive: true });
    await mkdir(join(pkgDir, 'src', 'adapters', 'dsh'), { recursive: true });
    await mkdir(join(typesDir, 'src'), { recursive: true });

    for (const file of hostSources) {
      const source = join(pkgRoot, 'src', file), output = join(pkgDir, 'src', file);
      if (file === 'adapters/dsh/host.ts') await writeFile(output, projectHost(await readFile(source, 'utf8')));
      else await copyFile(source, output);
    }

    // Host entry lives at src/adapters/dsh/host.ts -> map both "." and "./types" to their sources under lib/.
    const templatePkg = {name, version, type: 'module', exports: {
      '.': './lib/adapters/dsh/host.js',
      './types': './lib/adapters/dsh/types.js',
      './package.json': './package.json',
    }};
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify(templatePkg, null, 2));

    for (const file of await readdir(join(protocolDir, 'lib', 'types'))) {
      if (file.endsWith('.d.ts')) {
        await writeFile(
          join(typesDir, 'src', file.replace(/\.d\.ts$/, '.ts')),
          await readFile(join(protocolDir, 'lib', 'types', file)),
        );
      }
    }
    await writeFile(
      join(typesDir, 'package.json'),
      JSON.stringify({
        name: protocolMeta.name,
        version: protocolMeta.version,
        type: 'module',
        exports: {
          '.': './src/index.ts',
          './types': './src/types.ts',
          './remote-info': './src/remote-info.ts',
          './package.json': './package.json',
        },
      }),
    );

    const compilerOptions = {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      skipLibCheck: true,
      types: ['node'],
      noEmit: true,
      allowImportingTsExtensions: true,
      baseUrl: analysis,
      paths: {
        '@deepseek-ai/dsh-typert-protocol': [join(typesDir, 'src/index.ts')],
        '@deepseek-ai/dsh-typert-protocol/types': [join(typesDir, 'src/types.ts')],
        '@deepseek-ai/dsh-typert-protocol/remote-info': [join(typesDir, 'src/remote-info.ts')],
      },
    };

    await writeFile(
      join(analysis, 'tsconfig.host.json'),
      JSON.stringify({
        compilerOptions,
        files: [],
        references: [
          { path: './packages/omnidesign-plugin/tsconfig.json' },
          { path: './packages/protocol-types/tsconfig.json' },
        ],
      }),
    );
    await writeFile(join(pkgDir, 'tsconfig.json'), JSON.stringify({ compilerOptions, include: ['src/**/*.ts'] }));
    await writeFile(join(typesDir, 'tsconfig.json'), JSON.stringify({ compilerOptions, include: ['src/**/*.ts'] }));

    const workspace = new WorkspaceAnalyzer({
      root: analysis,
      packages: [name],
      faces: ['host'],
    }).analyze();
    const face = workspace.faces.find((f) => f.face === 'host');
    if (!face) {
      throw new Error('TYPERT_FACE_MISSING: no host face produced');
    }
    const modeled = face.packages.find((p) => p.name === name);
    if (!modeled) {
      throw new Error('TYPERT_PACKAGE_MISSING: package not found in host face');
    }
    const serviceKeys = new Set(modeled.services.map((s) => s.key));
    for (const inv of modeled.invocations) {
      if (!serviceKeys.has(inv.namespace)) {
        throw new Error(`TYPERT_SERVICE_UNMODELED: ${inv.namespace} is missing service record`);
      }
    }
    const artifact = new FaceModelEmitter(face).emit(name);
    if (typeof artifact.remote?.js !== 'string') {
      throw new Error('TYPERT_REMOTE_MISSING: host face emitted no remote-client module');
    }
    if (libDir) {
      await writeFile(join(libDir, 'typert.host.js'), artifact.js, 'utf8');
      await writeFile(join(libDir, 'typert.host.d.ts'), artifact.dts, 'utf8');
      await writeFile(join(libDir, 'typert.remote-client.js'), artifact.remote.js, 'utf8');
      await writeFile(join(libDir, 'typert.remote-client.d.ts'), artifact.remote.dts, 'utf8');
    }
    return artifact;
  } finally {
    await rm(analysis, { recursive: true, force: true });
  }
}

// The old Suite installer publishes flat files without executable modes. Keep the pinned Node API and
// its Windows pipe workarounds, relocating only the launcher, Go bootstrap and wasm to this directory.
async function installCompiler(lib, wasmRoot) {
  const api = await readFile(join(wasmRoot, 'lib/main.js'), 'utf8');
  const runner = await readFile(join(wasmRoot, 'bin/esbuild'), 'utf8');
  const go = await readFile(join(wasmRoot, 'wasm_exec.js'), 'utf8');
  const init = await readFile(join(wasmRoot, 'wasm_exec_node.js'), 'utf8');
  const command = api.indexOf('var esbuildCommandAndArgs = () => {');
  const end = api.indexOf('var isTTY = ', command);
  const spawn = 'windowsHide: true,\n    stdio: ["pipe", "pipe", "inherit"]';
  const readInit = "fs.readFileSync(wasm_exec_node, 'utf8')";
  const readGo = 'require("./wasm_exec");';
  if (command < 0 || end < 0 || !api.includes(spawn) || !runner.includes(readInit) || !init.includes(readGo)) {
    throw Error('OMNIDESIGN_WASM_LAYOUT_CHANGED: check the pinned esbuild-wasm launcher');
  }
  const launch = 'var esbuildCommandAndArgs = () => [process.execPath, [path2.join(__dirname, "omnidesign-esbuild-runner.cjs")]];';
  const relocated = (api.slice(0, command) + launch + '\n' + api.slice(end))
    .replace(spawn, `env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, ${spawn}`);
  const loader = runner.replaceAll("path.join(__dirname, '..', ", 'path.join(__dirname, ')
    .replace(readInit, () => JSON.stringify(init.replace(readGo, () => go)));
  await writeFile(join(lib, 'omnidesign-esbuild.cjs'), relocated);
  await writeFile(join(lib, 'omnidesign-esbuild-runner.cjs'), loader);
  await copyFile(join(wasmRoot, 'esbuild.wasm'), join(lib, 'esbuild.wasm'));
}

// Include complete upstream notices for the modules actually emitted, including both versions of Zod.
async function writeNotices(lib, packages, ...metafiles) {
  const roots = new Set(packages);
  for (const meta of metafiles) {
    for (const output of Object.values(meta.outputs)) {
      for (const [input, {bytesInOutput}] of Object.entries(output.inputs)) {
        const marker = 'node_modules/';
        const offset = input.lastIndexOf(marker);
        if (!bytesInOutput || offset < 0) continue;
        const prefix = input.slice(0, offset + marker.length);
        const path = input.slice(prefix.length);
        roots.add(resolve(prefix, ...path.split('/').slice(0, path.startsWith('@') ? 2 : 1)));
      }
    }
  }
  const notices = [];
  for (const dir of roots) {
    const {name, version} = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const files = (await readdir(dir)).filter(name => /^(LICENSE|NOTICE)([.](md|txt))?$/i.test(name)).sort();
    if (!files.length) throw Error('OMNIDESIGN_LICENSE_MISSING: ' + name);
    const texts = await Promise.all(files.map(file => readFile(join(dir, file), 'utf8')));
    notices.push(`${name} ${version}\n${texts.join('\n')}`);
  }
  notices.push(`Go runtime and WebAssembly bootstrap (esbuild-wasm)\nCopyright 2009 The Go Authors.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * Neither the name of Google LLC nor the names of its
contributors may be used to endorse or promote products derived from
this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`);
  await writeFile(join(lib, 'omnidesign-LICENSE.txt'), notices.sort().join('\n\n') + '\n');
}

export async function buildOmniDesign(root, lib, suite) {
  const pkgRoot = omniDesignRoot(root);
  const req = createRequire(join(root, 'package.json'));
  const wasmRoot = dirname(req.resolve('esbuild-wasm/package.json'));
  await installCompiler(lib, wasmRoot);

  // Only the sandboxed TSX document uses this runtime. The Suite Client still imports the host React.
  const preview = await esbuild({
    stdin: {resolveDir: root, contents: [
      'module.exports = {',
      '  react: require("react"), "react/jsx-runtime": require("react/jsx-runtime"),',
      '  "react-dom": require("react-dom"), "react-dom/client": require("react-dom/client")',
      '};',
    ].join('\n')},
    bundle: true, minify: true, format: 'cjs', platform: 'browser', target: 'es2022', metafile: true,
    outfile: join(lib, 'omnidesign-react.cjs'),
  });
  const stage = await buildStageUi(pkgRoot, suite.version);
  await writeFile(join(lib, 'omnidesign.html'), stage.stageHtml);
  await writeNotices(lib, [wasmRoot, dirname(req.resolve('@deepseek-ai/dsh-typert-protocol/package.json'))],
    stage.metafile, preview.metafile);

  // Gateway owns contributions by package key, including independently disposable subpaths.
  const design = await generateDshTypertArtifacts(pkgRoot, null, {...suite, name: suite.name + '/omnidesign'}, suiteDesignSource);
  await writeFile(join(lib, 'omnidesign.remote-client.js'), design.remote.js);
  // Compose the two emitted Host faces without changing the checked-in Suite artifacts or loading an SDK copy.
  await writeFile(join(lib, '../omnidesign-typert.js'), design.js);
  const merged = await esbuild({
    stdin: {resolveDir: lib, contents: [
      "import { TYPERT as base } from './typert.host.js';",
      "import { TYPERT as design } from '../omnidesign-typert.js';",
      'export const TYPERT = {',
      '  package: base.package, face: base.face, schemas: [...base.schemas, ...design.schemas],',
      '  get invocations() { return [...base.invocations, ...design.invocations]; },',
      '  model: { ...base.model, services: [...base.model.services, ...design.model.services] },',
      '};',
    ].join('\n')},
    platform: 'node', format: 'esm', target: 'node22', bundle: true, packages: 'external',
    minifyWhitespace: true, write: false,
  });
  await writeFile(join(lib, 'typert.host.js'), merged.outputFiles[0].contents);
  await esbuild({
    entryPoints: [join(root, 'packages/suite/src/omnidesign.ts')],
    bundle: true, format: 'esm', platform: 'node', target: 'node22', minifyWhitespace: true,
    external: ['@deepseek-ai/*', 'node:*', 'playwright', 'esbuild'],
    define: {__OMNIDESIGN_SUITE__: 'true'},
    plugins: [suiteDesignAdapter],
    alias: {'@omnisurge/omnidesign-host': join(pkgRoot, 'src/adapters/dsh/host.ts')},
    outfile: join(lib, 'omnidesign.js'),
  });
}
