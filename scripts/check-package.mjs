#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporary = await mkdtemp(join(tmpdir(), 'agentbox-k8s-package-'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const cliSmoke = process.env.AGENTBOX_K8S_CLI_SMOKE === '1';
try {
  const output = execFileSync(
    npm,
    ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  const [pack] = JSON.parse(output);
  assert.ok(pack?.filename && Array.isArray(pack.files), 'npm pack did not return an artifact');
  const paths = new Set(pack.files.map((file) => file.path));
  for (const path of [
    'dist/index.js',
    'dist/index.d.ts',
    'dist/cli.js',
    'vendor/agentbox-provider-sdk/index.mjs',
    'vendor/agentbox-provider-sdk/index.d.mts',
    'vendor/agentbox-provider-sdk/PROVENANCE.md',
    'vendor/agentbox-provider-sdk/integrity.json',
    'vendor/agentbox-provider-sdk/SOURCE.sha256',
    'vendor/agentbox-provider-sdk/LICENSE.agentbox',
    'vendor/agentbox-provider-sdk/LICENSE.drizzle-orm',
    'vendor/agentbox-provider-sdk/LICENSE.smol-toml',
    'runtime/Dockerfile',
    'runtime/entrypoint.sh',
    'runtime/fetch-runtime.mjs',
    'runtime/LICENSE.agentbox',
    'runtime/home/.profile',
    'runtime/home/.bashrc',
    'examples/namespace-rbac.yaml',
    'docs/auth.md',
    'docs/development.md',
    'README.md',
    'AGENTS.md',
    'CLAUDE.md',
    '.agents/skills/deslop/SKILL.md',
    '.agents/skills/local-dev/SKILL.md',
    '.agents/skills/test-audit/SKILL.md',
    '.agents/skills/provider-testing/SKILL.md',
    '.agents/skills/PROVENANCE.md',
    '.agents/skills/SOURCE.sha256',
    '.agents/skills/LICENSE.openclaw-enterprise',
    '.agents/skills/LICENSE.openclaw',
    '.agents/skills/LICENSE.agent-skills',
    'LICENSE',
  ]) {
    assert.ok(paths.has(path), `Package is missing ${path}`);
  }
  for (const path of paths) {
    assert.ok(!/(^|\/)(\.git|node_modules)(\/|$)/.test(path), `Unexpected packaged path: ${path}`);
    assert.ok(
      !/(^|\/)(\.env|config\.json|secrets\.env)$/.test(path),
      `Unexpected local state: ${path}`,
    );
  }

  const install = join(temporary, 'consumer');
  await mkdir(install);
  execFileSync(
    npm,
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--prefix',
      install,
      join(temporary, pack.filename),
      ...(cliSmoke ? ['@madarco/agentbox@0.34.0'] : []),
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  const installed = join(install, 'node_modules', 'agentbox-provider-k8s');
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
  assert.equal(manifest.agentbox.providerApiVersion, 4);
  assert.equal(manifest.license, 'GPL-3.0-only');
  const vendoredSdk = join(installed, 'vendor', 'agentbox-provider-sdk');
  const integrity = JSON.parse(await readFile(join(vendoredSdk, 'integrity.json'), 'utf8'));
  for (const [filename, expected] of Object.entries(integrity.artifacts)) {
    const bytes = await readFile(join(vendoredSdk, filename));
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      expected,
      `Packaged SDK artifact differs from its recorded build: ${filename}`,
    );
  }
  const importCheck = `
    import assert from 'node:assert/strict';
    const { providerModule } = await import(${JSON.stringify(pathToFileURL(join(installed, 'dist/index.js')).href)});
    assert.equal(providerModule.provider.name, 'kubernetes');
    assert.equal(typeof providerModule.doctorChecks, 'function');
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', importCheck], {
    cwd: install,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const help = execFileSync(process.execPath, [join(installed, 'dist/cli.js'), '--help'], {
    cwd: install,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  assert.match(help, /configure/);
  assert.match(
    await readFile(join(installed, 'LICENSE'), 'utf8'),
    /GNU GENERAL PUBLIC LICENSE[\s\S]*Version 3/,
  );
  if (cliSmoke) {
    // Give the unmodified upstream CLI a genuinely separate home/filesystem.
    // It can register plugins without a cluster, Docker socket, or network.
    const output = execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--mount',
        `type=bind,source=${install},target=/consumer,readonly`,
        'node:24-bookworm-slim',
        'sh',
        '-ec',
        'node /consumer/node_modules/@madarco/agentbox/bin/agentbox.js plugin add /consumer/node_modules/agentbox-provider-k8s --yes\n' +
          'node /consumer/node_modules/@madarco/agentbox/bin/agentbox.js plugin list',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 120_000 },
    );
    assert.match(output, /kubernetes/);
    process.stdout.write(
      'AgentBox 0.34.0 registered and listed the packed provider in an ephemeral container.\n',
    );
  }
  process.stdout.write(
    `Package verified: ${pack.filename} (${paths.size} files), isolated import and CLI help passed.\n`,
  );
} finally {
  await rm(temporary, { recursive: true, force: true });
}
