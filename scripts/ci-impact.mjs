#!/usr/bin/env node
// CI selection and job gating adapted from OpenClaw Enterprise at 343722dea6f150b3c4943fbbda334898624a66aa.
// Sources: scripts/ci/impact.ts and impact-gate.ts. MIT notice: .agents/skills/LICENSE.openclaw-enterprise.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const documentationFiles = new Set([
  'README.md',
  'AGENTS.md',
  'CLAUDE.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'LICENSE',
  'runtime/README.md',
  '.agents/skills/LICENSE.agent-skills',
  '.agents/skills/LICENSE.openclaw',
  '.agents/skills/LICENSE.openclaw-enterprise',
  '.agents/skills/SOURCE.sha256',
]);

function git(...args) {
  try {
    return execFileSync('git', ['--no-replace-objects', ...args], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    });
  } catch {
    throw new Error('Git comparison history is unavailable');
  }
}

function commit(value) {
  if (typeof value !== 'string' || !oid.test(value) || /^0+$/.test(value)) {
    throw new Error('Event commit identifiers are missing or invalid');
  }
  git('cat-file', '-e', `${value}^{commit}`);
  return value;
}

function documentationPath(path) {
  if (/\p{Cc}/u.test(path)) {
    return false;
  }
  return documentationFiles.has(path) || /^(?:docs|\.agents\/skills)\/.+\.md$/.test(path);
}

function full(reason) {
  return { mode: 'full', reason };
}

function select() {
  const eventName = process.env.GITHUB_EVENT_NAME;
  if (!['pull_request', 'push'].includes(eventName)) {
    return full('Manual or unsupported events require all checks');
  }
  try {
    let event;
    try {
      event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    } catch {
      throw new Error('GitHub event data is unavailable or invalid');
    }
    if (
      eventName === 'push' &&
      (event.forced !== false ||
        event.created !== false ||
        event.deleted !== false ||
        !['refs/heads/develop', 'refs/heads/main'].includes(event.ref))
    ) {
      return full('Only ordinary forward pushes qualify for documentation-only checks');
    }
    const base = commit(eventName === 'push' ? event.before : event.pull_request?.base?.sha);
    const head = commit(eventName === 'push' ? event.after : event.pull_request?.head?.sha);
    const tested = commit(process.env.GITHUB_SHA);
    const [actual, ...parents] = git('show', '-s', '--format=%H %P', 'HEAD', '--')
      .toString('ascii')
      .trim()
      .split(' ');
    if (actual !== tested) {
      throw new Error('Checkout does not match the tested commit');
    }
    let comparison = base;
    if (eventName === 'push') {
      if (head !== tested) {
        throw new Error('Push head does not match the checkout');
      }
      git('merge-base', '--is-ancestor', base, head);
    } else {
      // A PR checkout is its head or GitHub's two-parent merge. Unrecognized
      // merge identity is conservative, never a reason to skip runtime proof.
      if (tested !== head && (parents.length !== 2 || parents[0] !== base || parents[1] !== head)) {
        throw new Error('Pull request identity does not match the tested merge');
      }
      comparison = git('merge-base', '--all', base, head).toString('ascii').trim();
      if (!oid.test(comparison)) {
        throw new Error('Pull request has no single verified merge base');
      }
    }
    // Disable rename detection so moving runtime code into docs still exposes
    // the deleted operational path. NUL separators preserve filename boundaries.
    const raw = git(
      'diff',
      '--raw',
      '--no-abbrev',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=none',
      comparison,
      head,
      '--',
    );
    if (!raw.length || raw.at(-1) !== 0) {
      return full('No complete changed-file list could be verified');
    }
    const fields = raw.subarray(0, -1).toString('binary').split('\0');
    if (fields.length % 2 !== 0) {
      return full('Changed-file data is incomplete');
    }
    const modes = { A: ['000000', '100644'], M: ['100644', '100644'], D: ['100644', '000000'] };
    for (let index = 0; index < fields.length; index += 2) {
      const header = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([AMD])$/.exec(fields[index]);
      if (!header) {
        return full('A file type or unsupported change requires all checks');
      }
      const [, beforeMode, afterMode, status] = header;
      const expected = modes[status];
      const path = decoder.decode(Buffer.from(fields[index + 1], 'binary'));
      if (beforeMode !== expected[0] || afterMode !== expected[1]) {
        return full('Executable, symlink or non-regular changes require all checks');
      }
      if (!documentationPath(path)) {
        return full('An operational or unrecognized path changed');
      }
    }
    return {
      mode: 'docs',
      reason: 'Only allowlisted documentation or skill guidance changed',
      base: comparison,
      head,
      files: fields.length / 2,
    };
  } catch (error) {
    return full(error instanceof Error ? error.message : 'The comparison could not be verified');
  }
}

function gate() {
  const needs = JSON.parse(process.env.CI_NEEDS_JSON ?? 'null');
  if (!needs || typeof needs !== 'object' || Array.isArray(needs)) {
    throw new Error('Job results are missing');
  }
  const mode = needs.impact?.outputs?.mode;
  if (mode !== 'docs' && mode !== 'full') {
    throw new Error('CI impact did not produce a valid selection');
  }
  const expected = {
    impact: 'success',
    package: 'success',
    kind: mode === 'full' ? 'success' : 'skipped',
  };
  const problems = [];
  for (const job of Object.keys(needs)) {
    if (!Object.hasOwn(expected, job)) {
      problems.push(`Unexpected aggregate dependency: ${job}`);
    }
  }
  for (const [job, result] of Object.entries(expected)) {
    if (needs[job]?.result !== result) {
      problems.push(
        `${job}: expected ${result}, received ${JSON.stringify(needs[job]?.result ?? 'missing')}`,
      );
    }
  }
  if (problems.length) {
    throw new Error(problems.join('; '));
  }
  console.log(
    `CI Required passed: ${mode === 'docs' ? 'documentation quality' : 'package and Kubernetes integration'}`,
  );
}

try {
  const [command = 'select', ...extra] = process.argv.slice(2);
  if (extra.length) {
    throw new Error('Usage: node scripts/ci-impact.mjs select|gate');
  }
  if (command === 'gate') {
    gate();
  } else if (command === 'select') {
    const selection = select();
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `mode=${selection.mode}\n`);
    }
    console.log(JSON.stringify(selection, null, 2));
  } else {
    throw new Error('Usage: node scripts/ci-impact.mjs select|gate');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'CI verification failed');
  process.exitCode = 1;
}
