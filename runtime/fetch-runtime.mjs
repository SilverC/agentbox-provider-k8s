#!/usr/bin/env node
/**
 * Extract a small, explicit runtime surface from the pinned upstream npm
 * artifact. Nothing in the downloaded package is installed or executed.
 * AgentBox is MIT licensed; its notice is retained in LICENSE.agentbox.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const version = '0.34.0';
const source = `https://registry.npmjs.org/@madarco/agentbox/-/agentbox-${version}.tgz`;
const integrity =
  'sha512-S+A/SaD2s5mAjMNUeLuqz9CwZ4XI2aEfE/Puzr8XeDmwidxHrPp8ESuQejnpnC3s14Lm+Tc/Hf/ASVPx1QsMXg==';
const destination = resolve(process.argv[2] ?? '/out');
const localArchive = process.argv[3];
const assets = [
  ['ctl.cjs', 'usr/local/bin/agentbox-ctl', 0o755],
  ['agentbox-open', 'usr/local/bin/agentbox-open', 0o755],
  ['agentbox-tool-shim', 'usr/local/bin/agentbox-tool-shim', 0o755],
  ['git-shim', 'usr/local/bin/git', 0o755],
  ['gh-shim', 'usr/local/bin/gh', 0o755],
  ['claude-managed-settings.json', 'etc/claude-code/managed-settings.json', 0o644],
  ['agentbox-codex-hooks.json', 'usr/local/share/agentbox/codex-hooks.json', 0o644],
  ['opencode-agentbox-plugin.js', 'usr/local/share/agentbox/opencode-agentbox-plugin.js', 0o644],
  ['pi-agentbox-extension.js', 'usr/local/share/agentbox/pi-agentbox-extension.js', 0o644],
  ['agentbox-setup-skill.md', 'usr/local/share/agentbox/setup-guide.md', 0o644],
  ['agentbox-identity-skill.md', 'usr/local/share/agentbox/identity-skill.md', 0o644],
];

const temporary = await mkdtemp(join(tmpdir(), 'agentbox-runtime-'));
try {
  let archive;
  if (localArchive) {
    archive = await readFile(localArchive);
  } else {
    const response = await fetch(source, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) {
      throw new Error(`Download failed: ${response.status} ${source}`);
    }
    archive = Buffer.from(await response.arrayBuffer());
  }
  const actual = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  if (actual !== integrity) {
    throw new Error(`AgentBox ${version} archive integrity mismatch`);
  }
  const archivePath = join(temporary, 'agentbox.tgz');
  await writeFile(archivePath, archive);

  for (const [name, target, mode] of assets) {
    const contents = execFileSync(
      'tar',
      ['-xOzf', archivePath, `package/runtime/_shared/${name}`],
      {
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    const output = join(destination, target);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, contents);
    await chmod(output, mode);
  }
  await writeFile(
    join(destination, 'usr/local/share/agentbox/runtime-artifact.json'),
    `${JSON.stringify({ package: '@madarco/agentbox', version, source, integrity }, null, 2)}\n`,
  );
  process.stdout.write(`Extracted ${assets.length} AgentBox ${version} runtime assets.\n`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
