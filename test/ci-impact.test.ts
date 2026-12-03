import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/ci-impact.mjs', import.meta.url));

async function repository(t: TestContext) {
  const temporary = await mkdtemp(join(tmpdir(), 'agentbox-ci-impact-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const directory = join(temporary, 'repository');
  await mkdir(directory);
  const environment = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'CI Selection Fixture',
    GIT_AUTHOR_EMAIL: 'ci-selection@example.invalid',
    GIT_COMMITTER_NAME: 'CI Selection Fixture',
    GIT_COMMITTER_EMAIL: 'ci-selection@example.invalid',
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: directory,
      env: environment,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    }).trim();
  async function write(path: string, contents = 'fixture\n') {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), contents);
  }
  function commit() {
    git('add', '--all');
    git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '--message', 'Fixture change');
    return git('rev-parse', 'HEAD');
  }
  git('init', '--quiet', '--initial-branch=main');
  await write('README.md');
  await write('src/backend.ts', 'export const fixture = 1;\n');
  const base = commit();
  async function select(eventName: string, event: unknown, tested = git('rev-parse', 'HEAD')) {
    const eventPath = join(temporary, 'event.json');
    const outputPath = join(temporary, 'output');
    await writeFile(eventPath, typeof event === 'string' ? event : JSON.stringify(event));
    await writeFile(outputPath, '');
    const command = spawnSync(process.execPath, [script, 'select'], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 15_000,
      env: {
        ...environment,
        GITHUB_EVENT_NAME: eventName,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: tested,
        GITHUB_OUTPUT: outputPath,
      },
    });
    assert.equal(command.status, 0, command.stderr);
    const selected = JSON.parse(command.stdout) as {
      mode: 'docs' | 'full';
      base?: string;
      head?: string;
    };
    assert.equal(await readFile(outputPath, 'utf8'), `mode=${selected.mode}\n`);
    return selected;
  }
  return { directory, git, write, commit, base, select };
}

function push(before: string, after: string) {
  return {
    before,
    after,
    forced: false,
    created: false,
    deleted: false,
    ref: 'refs/heads/develop',
  };
}

test('documentation and skill changes select quality checks without runtime jobs', async (t) => {
  const repo = await repository(t);
  await repo.write('README.md', 'Updated introduction\n');
  await repo.write('AGENTS.md', 'Repository guidance\n');
  await repo.write('CLAUDE.md', 'See AGENTS.md\n');
  await repo.write('LICENSE', 'Fixture license\n');
  await repo.write('docs/development.md');
  await repo.write('.agents/skills/local-dev/SKILL.md');
  await repo.write('.agents/skills/LICENSE.openclaw-enterprise', 'Fixture license\n');
  await repo.write('.agents/skills/LICENSE.agent-skills', 'Fixture license\n');
  await repo.write('.agents/skills/LICENSE.openclaw', 'Fixture license\n');
  await repo.write('.agents/skills/SOURCE.sha256', 'Fixture source digest\n');
  await repo.write('runtime/README.md');
  const head = repo.commit();
  const selected = await repo.select('push', push(repo.base, head));
  assert.equal(selected.mode, 'docs');
  assert.equal(selected.base, repo.base);
  assert.equal(selected.head, head);
});

test('runtime, transport, configuration, dependencies and unknown files always require full checks', async (t) => {
  const repo = await repository(t);
  for (const path of [
    'src/backend.ts',
    'src/manifests.ts',
    'src/config.ts',
    'src/sdk-runtime.ts',
    'src/port-forward.ts',
    'runtime/Dockerfile',
    'package.json',
    'package-lock.json',
    'test/integration/kind.test.ts',
    '.github/workflows/ci.yml',
    'scripts/ci-impact.mjs',
    '.agents/skills/local-dev/run.sh',
    'docs/generated-tool.js',
    'unknown.data',
  ]) {
    repo.git('checkout', '--quiet', '-B', 'scenario', repo.base);
    await repo.write(path, 'changed\n');
    const head = repo.commit();
    assert.equal((await repo.select('push', push(repo.base, head))).mode, 'full', path);
  }
});

test('pull request selection compares its merge base to head, excluding unrelated base-branch work', async (t) => {
  const repo = await repository(t);
  repo.git('checkout', '--quiet', '-b', 'documentation');
  await repo.write('docs/guide.md');
  const head = repo.commit();
  repo.git('checkout', '--quiet', 'main');
  await repo.write('src/backend.ts', 'export const fixture = 2;\n');
  const baseTip = repo.commit();
  repo.git(
    '-c',
    'commit.gpgsign=false',
    'merge',
    '--quiet',
    '--no-ff',
    '--no-edit',
    'documentation',
  );
  const event = { pull_request: { base: { sha: baseTip }, head: { sha: head } } };
  const selected = await repo.select('pull_request', event);
  assert.equal(selected.mode, 'docs');
  assert.equal(selected.base, repo.base);
  assert.equal(selected.head, head);
});

test('push selection includes every commit since before, not just the final documentation commit', async (t) => {
  const repo = await repository(t);
  await repo.write('src/backend.ts', 'export const fixture = 2;\n');
  repo.commit();
  await repo.write('docs/guide.md');
  const head = repo.commit();
  assert.equal((await repo.select('push', push(repo.base, head))).mode, 'full');
});

test('renaming operational code into a documentation path cannot hide the deleted source', async (t) => {
  const repo = await repository(t);
  await mkdir(join(repo.directory, 'docs'));
  repo.git('mv', 'src/backend.ts', 'docs/moved.md');
  const head = repo.commit();
  assert.equal((await repo.select('push', push(repo.base, head))).mode, 'full');
});

test('executable files, symlinks and newline-containing names cannot use the documentation exemption', async (t) => {
  const repo = await repository(t);
  await chmod(join(repo.directory, 'README.md'), 0o755);
  let head = repo.commit();
  assert.equal((await repo.select('push', push(repo.base, head))).mode, 'full');
  repo.git('checkout', '--quiet', '-B', 'symlink', repo.base);
  await rm(join(repo.directory, 'README.md'));
  await symlink('src/backend.ts', join(repo.directory, 'README.md'));
  head = repo.commit();
  assert.equal((await repo.select('push', push(repo.base, head))).mode, 'full');
  repo.git('checkout', '--quiet', '-B', 'newline', repo.base);
  // A newline-split name list would mistake this one path for two allowed files.
  await repo.write('docs/guide.md\nAGENTS.md');
  head = repo.commit();
  assert.equal((await repo.select('push', push(repo.base, head))).mode, 'full');
});

test('missing history, invalid identity, forced pushes and manual dispatch retain all checks', async (t) => {
  const repo = await repository(t);
  await repo.write('README.md', 'Only prose changed\n');
  const head = repo.commit();
  for (const event of [
    { ...push(repo.base, head), before: '0'.repeat(40), created: true },
    { ...push(repo.base, head), before: 'f'.repeat(40) },
    { ...push(repo.base, head), forced: true },
    { ...push(repo.base, head), before: '--output=unexpected' },
    { ...push(repo.base, head), after: '$(touch unexpected)' },
    'not-json',
  ]) {
    assert.equal((await repo.select('push', event)).mode, 'full');
  }
  assert.equal((await repo.select('push', push(repo.base, head), repo.base)).mode, 'full');
  assert.equal((await repo.select('workflow_dispatch', {})).mode, 'full');
  assert.equal((await repo.select('merge_group', {})).mode, 'full');
});

test('the stable aggregate fails when any selected job is skipped, missing, cancelled or failed', () => {
  const full = {
    impact: { result: 'success', outputs: { mode: 'full' } },
    package: { result: 'success' },
    kind: { result: 'success' },
  };
  const docs = {
    ...full,
    impact: { result: 'success', outputs: { mode: 'docs' } },
    kind: { result: 'skipped' },
  };
  const gate = (needs: unknown) =>
    spawnSync(process.execPath, [script, 'gate'], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, CI_NEEDS_JSON: JSON.stringify(needs) },
    });
  assert.equal(gate(full).status, 0);
  assert.equal(gate(docs).status, 0);
  for (const result of ['skipped', 'cancelled', 'failure']) {
    assert.equal(gate({ ...full, kind: { result } }).status, 1, `kind ${result}`);
    assert.equal(gate({ ...docs, package: { result } }).status, 1, `package ${result}`);
  }
  assert.equal(gate({ impact: full.impact, package: full.package }).status, 1);
  assert.equal(
    gate({ ...full, impact: { result: 'failure', outputs: { mode: 'full' } } }).status,
    1,
  );
  assert.equal(
    gate({ ...full, impact: { result: 'success', outputs: { mode: 'unknown' } } }).status,
    1,
  );
  assert.equal(gate({ ...full, forgottenJob: { result: 'failure' } }).status, 1);
});
