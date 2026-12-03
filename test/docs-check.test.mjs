import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../scripts/check-docs.mjs', import.meta.url));

async function repository(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'agentbox-docs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet'], { cwd: root });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  return root;
}

function check(root) {
  const result = spawnSync(process.execPath, [checker], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}

test('docs CLI parses real Markdown links, headings, skill metadata, and Git file selection', async (t) => {
  const root = await repository(t, {
    'README.md':
      '# Start\n[Guide][guide]\n[Duplicate](docs/a%20guide.md#repeat-heading-1)\n[Unicode](/docs/a%20guide.md#café-guide)\n' +
      '\n[guide]: docs/a%20guide.md#repeat-heading\n\n' +
      '```md\n[example](missing.md)\n```\n`[inline](also-missing.md)`\n<!-- [comment](missing.md) -->\n' +
      '[External](https://unreachable.invalid/example)\n',
    'docs/a guide.md': '# Café guide\n## Repeat Heading\n## Repeat Heading\n',
    '.agents/skills/sample/SKILL.md':
      '---\nname: sample\ndescription: "Check docs: keep references valid."\n---\n[Resource](references/proof.md#proof)\n',
    '.agents/skills/sample/references/proof.md': '# Proof\n',
    '.gitignore': 'ignored.md\n',
    'ignored.md': '[broken](missing.md)\n',
    'AGENTS.md': '# Instructions\n',
  });
  execFileSync('git', ['add', 'README.md'], { cwd: root });
  await symlink('AGENTS.md', join(root, 'CLAUDE.md'));
  const result = check(root);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Checked 6 Markdown files/);
});

test('docs CLI reports broken local targets, heading fragments, and required skill resources', async (t) => {
  const root = await repository(t, {
    'README.md':
      '[Missing](missing.md)\n[Heading](guide.md#absent)\n[Reference][ref]\n\n[ref]: reference-missing.md\n',
    'guide.md': '# Present\n',
    '.agents/skills/sample/SKILL.md':
      '---\nname: sample\ndescription: Check resources.\n---\n[Required](references/missing.md)\n',
  });
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.output, /missing\.md/);
  assert.match(result.output, /heading #absent does not exist/);
  assert.match(result.output, /reference-missing\.md/);
  assert.match(result.output, /references\/missing\.md/);
});

test('docs CLI validates skill names and descriptions with the YAML parser', async (t) => {
  const root = await repository(t, {
    '.agents/skills/wrong/SKILL.md':
      '---\nname: another\ndescription: A description.\n---\n# Skill\n',
    '.agents/skills/numeric/SKILL.md': '---\nname: numeric\ndescription: 12\n---\n# Skill\n',
    '.agents/skills/duplicate/SKILL.md':
      '---\nname: duplicate\nname: duplicate\ndescription: A description.\n---\n# Skill\n',
    '.agents/skills/missing/SKILL.md': '# Missing frontmatter\n',
  });
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.output, /wrong\/SKILL\.md: skill name must match/);
  assert.match(result.output, /numeric\/SKILL\.md: skill description must be/);
  assert.match(result.output, /duplicate\/SKILL\.md: invalid YAML frontmatter/);
  assert.match(result.output, /missing\/SKILL\.md: skill name must match/);
});

test('word budgets count examples and visible labels while excluding metadata, comments, and destinations', async (t) => {
  const root = await repository(t, {
    'boundary.md':
      '---\ntitle: ' +
      'metadata '.repeat(2600) +
      '\n---\n' +
      'word '.repeat(1499) +
      '[visible](https://example.test/' +
      'hidden/'.repeat(100) +
      ')\n' +
      '<!-- ' +
      'comment '.repeat(2600) +
      ' -->\n',
    'review.md': 'word '.repeat(1500) + '`example`\n',
    'too-long.md': 'word '.repeat(2488) + '\n```text\n' + 'example '.repeat(13) + '\n```\n',
    'AGENTS.md': 'instruction '.repeat(2600),
  });
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.output, /Review: review\.md: 1501 words/);
  assert.match(result.output, /too-long\.md: 2501 words exceeds/);
  assert.doesNotMatch(result.output, /boundary\.md|AGENTS\.md/);
});

test('docs CLI rejects outside-repository symlinks and does not grant a length exemption through an alias', async (t) => {
  const root = await repository(t, {
    'README.md': '[Outside](escape.md)\n',
    'long.md': 'word '.repeat(2501),
  });
  const outside = await mkdtemp(join(tmpdir(), 'agentbox-outside-docs-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'document.md'), '# Outside\n');
  await symlink(join(outside, 'document.md'), join(root, 'escape.md'));
  await symlink('long.md', join(root, 'AGENTS.md'));
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.output, /escape\.md.*outside the repository/);
  assert.match(result.output, /AGENTS\.md: 2501 words exceeds/);
});
