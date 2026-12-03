import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { format } from 'prettier';

const upstreamCommit = '8cd408dc0a2a949d9578718da0ca40e80f1336a5';
const sdkVersion = '4.6.0';
const sdkIntegrity =
  'sha512-PseG6PX0wL32zEMgTZ5XxHDIFi1me62YDMYf4C+qb+aX8YltT4RSX+a4kgv54qSDeo/S3DpaO0QtLqLbxsrDcg==';
const dependencyVersions = {
  esbuild: '0.25.12',
  'drizzle-orm': '0.45.2',
  'smol-toml': '1.7.0',
  prettier: '3.9.10',
};
const drizzleLicenseSource =
  'https://github.com/drizzle-team/drizzle-orm/blob/273c78071d4841b497f5144734b38294df7ec64b/LICENSE';
const drizzleLicenseSha256 = 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4';
const externalPackages = ['execa', 'yaml', 'pg'];
const entryName = 'agentbox-provider-sdk-entry.ts';
const entry = `import { registerAgentCloudModule } from '@agentbox/sandbox-cloud';
import { claudeCloudModule } from '@agentbox/agent-claude';
import { codexCloudModule } from '@agentbox/agent-codex';

registerAgentCloudModule(claudeCloudModule);
registerAgentCloudModule(codexCloudModule);

export * from './packages/provider-sdk/src/index.ts';
`;

const scriptPath = fileURLToPath(import.meta.url);
const projectRoot = dirname(dirname(scriptPath));
const dependencyRoot = join(projectRoot, 'node_modules');
const destination = join(projectRoot, 'vendor', 'agentbox-provider-sdk');
const args = process.argv.slice(2);
const check = args.includes('--check');
const positional = args.filter((arg) => arg !== '--check');
if (positional.length !== 1 || positional[0].startsWith('--') || args.length > 2) {
  throw new Error('Usage: node scripts/build-provider-sdk.mjs [--check] <upstream-checkout>');
}
const upstreamRoot = await realpath(resolve(positional[0]));
// The published Drizzle package omits its license. Keep the upstream notice as
// an explicit, hash-pinned build input instead of fetching during a rebuild.
const drizzleLicense = await readFile(join(destination, 'LICENSE.drizzle-orm'), 'utf8');
if (sha256(drizzleLicense) !== drizzleLicenseSha256) {
  throw new Error(`Drizzle's license must match the retained notice from ${drizzleLicenseSource}.`);
}

function git(...arguments_) {
  return execFileSync('git', ['-C', upstreamRoot, ...arguments_], { encoding: 'utf8' });
}

function assertPristineUpstream() {
  if (git('rev-parse', 'HEAD').trim() !== upstreamCommit) {
    throw new Error(`The upstream checkout must be at ${upstreamCommit}.`);
  }
  if (git('status', '--porcelain=v1', '-z', '--untracked-files=all') !== '') {
    throw new Error('The upstream checkout must have no modified or untracked files.');
  }
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function portable(path) {
  return path.split(sep).join('/');
}

function inside(root, path) {
  const pathFromRoot = relative(root, path);
  return pathFromRoot !== '..' && !pathFromRoot.startsWith(`..${sep}`) && !isAbsolute(pathFromRoot);
}

async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

assertPristineUpstream();
const trackedPaths = new Set(git('ls-files', '-z').split('\0').filter(Boolean));
const lock = await json(join(projectRoot, 'package-lock.json'));
const dependencies = {};
for (const [name, version] of Object.entries(dependencyVersions)) {
  const manifest = await json(join(dependencyRoot, name, 'package.json'));
  const locked = lock.packages[`node_modules/${name}`];
  if (manifest.version !== version || locked?.version !== version || !locked.integrity) {
    throw new Error(`Install the lockfile-pinned build dependency ${name}@${version} with npm ci.`);
  }
  dependencies[name] = { version, integrity: locked.integrity };
}

const sourceInputs = new Set([
  'pnpm-lock.yaml',
  'tsconfig.base.json',
  'LICENSE',
  'packages/provider-sdk/package.json',
]);
const workspacePackages = new Map();
for (const directory of (
  await readdir(join(upstreamRoot, 'packages'), { withFileTypes: true })
).sort((a, b) => a.name.localeCompare(b.name))) {
  if (!directory.isDirectory()) {
    continue;
  }
  const manifestPath = `packages/${directory.name}/package.json`;
  if (!trackedPaths.has(manifestPath)) {
    continue;
  }
  const manifest = await json(join(upstreamRoot, manifestPath));
  workspacePackages.set(manifest.name, { directory: directory.name, manifest, manifestPath });
}
if (workspacePackages.get('@madarco/agentbox-provider-sdk')?.manifest.version !== sdkVersion) {
  throw new Error(`Expected the upstream provider SDK to be version ${sdkVersion}.`);
}

const nodeBuiltins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const result = await build({
  absWorkingDir: upstreamRoot,
  stdin: { contents: entry, sourcefile: entryName, resolveDir: upstreamRoot, loader: 'ts' },
  outfile: 'index.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  write: false,
  metafile: true,
  sourcemap: false,
  legalComments: 'eof',
  external: externalPackages,
  logLevel: 'warning',
  plugins: [
    {
      name: 'pinned-agentbox-sources',
      setup(builder) {
        builder.onResolve({ filter: /^@agentbox\// }, async ({ path }) => {
          const parts = path.split('/');
          const packageName = parts.slice(0, 2).join('/');
          const package_ = workspacePackages.get(packageName);
          const subpath = parts.length === 2 ? '.' : `./${parts.slice(2).join('/')}`;
          const exported = package_?.manifest.exports?.[subpath];
          const emitted = typeof exported === 'string' ? exported : exported?.import;
          if (!emitted?.startsWith('./dist/') || !emitted.endsWith('.js')) {
            throw new Error(`No pinned TypeScript source export for ${path}.`);
          }
          const sourcePath = `packages/${package_.directory}/${emitted
            .replace(/^\.\/dist\//, 'src/')
            .replace(/\.js$/, '.ts')}`;
          if (!trackedPaths.has(sourcePath)) {
            throw new Error(`The workspace export is not a tracked source file: ${sourcePath}.`);
          }
          sourceInputs.add(package_.manifestPath);
          return { path: join(upstreamRoot, sourcePath) };
        });
        builder.onResolve({ filter: /^[^./]/ }, async (request) => {
          if (request.pluginData?.dependencyResolution) {
            return;
          }
          if (nodeBuiltins.has(request.path) || externalPackages.includes(request.path)) {
            return { path: request.path, external: true };
          }
          const packageName = request.path.startsWith('@')
            ? request.path.split('/').slice(0, 2).join('/')
            : request.path.split('/')[0];
          if (!['drizzle-orm', 'smol-toml'].includes(packageName)) {
            throw new Error(`Unexpected bundled dependency: ${request.path}.`);
          }
          // Never resolve third-party code from an upstream checkout's node_modules.
          return builder.resolve(request.path, {
            resolveDir: projectRoot,
            kind: request.kind,
            pluginData: { dependencyResolution: true },
          });
        });
      },
    },
  ],
});

const inputHashes = new Map([[entryName, sha256(entry)]]);
for (const input of Object.keys(result.metafile.inputs)) {
  if (input === entryName) {
    continue;
  }
  const path = resolve(upstreamRoot, input);
  if (inside(upstreamRoot, path)) {
    const sourcePath = portable(relative(upstreamRoot, path));
    if (!trackedPaths.has(sourcePath)) {
      throw new Error(`The bundle used an untracked upstream source: ${sourcePath}.`);
    }
    sourceInputs.add(sourcePath);
  } else if (inside(dependencyRoot, path)) {
    inputHashes.set(
      `npm/${portable(relative(dependencyRoot, path))}`,
      sha256(await readFile(path)),
    );
  } else {
    throw new Error(`The bundle used a source outside the pinned input directories: ${input}.`);
  }
}
for (const path of sourceInputs) {
  inputHashes.set(`upstream/${path}`, sha256(await readFile(join(upstreamRoot, path))));
}

// Canonicalize esbuild's generated source comments and initializer labels;
// their checkout-relative prefixes have no runtime meaning.
const dependencyPrefix = portable(relative(upstreamRoot, dependencyRoot));
const output = result.outputFiles[0].text
  .replaceAll(`// ${dependencyPrefix}/`, '// node_modules/')
  .replaceAll(`  "${dependencyPrefix}/`, '  "node_modules/');
const checkoutPath = output
  .split('\n')
  .find((line) =>
    [upstreamRoot, projectRoot, dependencyPrefix].some((path) => line.includes(path)),
  );
if (checkoutPath) {
  throw new Error(`The bundle contains a checkout-specific path: ${checkoutPath.slice(0, 250)}`);
}
const artifacts = new Map([
  ['index.mjs', '// Generated by scripts/build-provider-sdk.mjs. See PROVENANCE.md.\n' + output],
  [
    'index.d.mts',
    "// Runtime API is the pinned public SDK 4.6.0.\nexport * from '@madarco/agentbox-provider-sdk';\n",
  ],
  ['LICENSE.agentbox', await readFile(join(upstreamRoot, 'LICENSE'), 'utf8')],
  ['LICENSE.drizzle-orm', drizzleLicense],
  ['LICENSE.smol-toml', await readFile(join(dependencyRoot, 'smol-toml', 'LICENSE'), 'utf8')],
  [
    'SOURCE.sha256',
    [...inputHashes]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, hash]) => `${hash}  ${path}\n`)
      .join(''),
  ],
  [
    'PROVENANCE.md',
    `# Vendored AgentBox provider SDK\n\n` +
      `This bundle uses the public SDK ${sdkVersion} and the native Claude and Codex\n` +
      `cloud modules from [madarco/agentbox at ${upstreamCommit}](https://github.com/madarco/agentbox/tree/${upstreamCommit}).\n` +
      `The release commit comes from the published SDK's npm \`gitHead\` metadata.\n\n` +
      `The generated entry registers those two modules in the same bundled registry\n` +
      `used by \`createCloudProvider\`, then reexports the public SDK. No upstream\n` +
      `source is patched. This restores native credential staging and agent-specific\n` +
      `configuration handling; it does not implement a new login flow. Other agent\n` +
      `cloud modules are not registered by this bundle.\n\n` +
      `The published SDK supplies TypeScript declarations. Runtime imports must use\n` +
      `this bundle so registration and cloud lifecycle share one module instance.\n\n` +
      `## Rebuild and verify\n\n` +
      `From this repository, install the checked-in dependencies with \`npm ci\`.\n` +
      `Use a clean upstream checkout at the commit above, then run:\n\n` +
      '```sh\n' +
      'node scripts/build-provider-sdk.mjs /path/to/agentbox\n' +
      'node scripts/build-provider-sdk.mjs --check /path/to/agentbox\n' +
      '```\n\n' +
      `The script rejects a different revision, dirty sources, unexpected imports,\n` +
      `or mismatched build dependencies. It performs no package installation and\n` +
      `does not modify the upstream checkout. \`--check\` rebuilds in memory and\n` +
      `compares every generated artifact byte for byte. No postinstall patching is\n` +
      `required. \`integrity.json\` records versions, input and artifact hashes;\n` +
      `\`SOURCE.sha256\` records each compiled input. No source maps are shipped.\n\n` +
      `## Licenses and runtime dependencies\n\n` +
      `AgentBox source is MIT licensed; its notice is in \`LICENSE.agentbox\`.\n` +
      `Bundled Drizzle ORM ${dependencyVersions['drizzle-orm']} retains its Apache-2.0\n` +
      `notice in \`LICENSE.drizzle-orm\`, copied from its npm provenance's\n` +
      `[source commit](${drizzleLicenseSource}) because the npm package omits it.\n` +
      `Only its redundant trailing blank line was removed; the legal text is unchanged.\n` +
      `smol-toml ${dependencyVersions['smol-toml']}\n` +
      `retains its BSD-3-Clause notice in \`LICENSE.smol-toml\`. These notices apply to their\n` +
      `respective code and do not change this provider's license.\n\n` +
      `\`execa\` and \`yaml\` remain external runtime dependencies. \`pg\` stays external\n` +
      `and optional, matching upstream: only the relay's lazy Postgres path needs\n` +
      `it, and the Kubernetes provider does not run that path.\n`,
  ],
]);
const integrity = {
  upstream: {
    repository: 'https://github.com/madarco/agentbox',
    commit: upstreamCommit,
    package: '@madarco/agentbox-provider-sdk',
    version: sdkVersion,
    publishedIntegrity: sdkIntegrity,
  },
  build: {
    script: 'scripts/build-provider-sdk.mjs',
    scriptSha256: sha256(await readFile(scriptPath)),
    dependencies,
    retainedLicense: {
      source: drizzleLicenseSource,
      sha256: drizzleLicenseSha256,
      normalization: 'One trailing blank line removed; final newline retained.',
    },
    target: 'node22',
    format: 'esm',
    registeredCloudModules: ['claude', 'codex'],
    externalPackages,
  },
  inputs: inputHashes.size,
  artifacts: Object.fromEntries([...artifacts].map(([name, contents]) => [name, sha256(contents)])),
};
artifacts.set(
  'integrity.json',
  await format(JSON.stringify(integrity), { parser: 'json', printWidth: 100 }),
);
assertPristineUpstream();
if (!check) {
  await mkdir(destination, { recursive: true });
}
for (const [name, contents] of artifacts) {
  const path = join(destination, name);
  if (check) {
    if ((await readFile(path, 'utf8')) !== contents) {
      throw new Error(`Vendored SDK artifact differs: ${name}. Rebuild and review the change.`);
    }
  } else {
    await writeFile(path, contents);
  }
}
console.log(
  `${check ? 'Verified' : 'Built'} SDK ${sdkVersion} with Claude/Codex cloud modules: ${artifacts.size} artifacts, ${inputHashes.size} pinned inputs.`,
);
