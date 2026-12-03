#!/usr/bin/env node
// Documentation budgets and heading checks adapted from OpenClaw Enterprise at
// 343722dea6f150b3c4943fbbda334898624a66aa; source paths and MIT notice are in
// .agents/skills/PROVENANCE.md and .agents/skills/LICENSE.openclaw-enterprise.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import GithubSlugger from 'github-slugger';
import MarkdownIt from 'markdown-it';
import { parseDocument } from 'yaml';

const markdown = new MarkdownIt({ html: true });
const word = /[\p{L}\p{N}]/u;
const words = (text) => text.split(/\s+/u).filter((part) => word.test(part)).length;

function frontmatter(source) {
  const lines = source.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  if (lines[0]?.trim() !== '---') {
    return { metadata: undefined, body: source };
  }
  const end = lines.findIndex((line, index) => index > 0 && ['---', '...'].includes(line.trim()));
  if (end < 0) {
    throw new Error('frontmatter has no closing delimiter');
  }
  const parsed = parseDocument(lines.slice(1, end).join('\n'), { uniqueKeys: true });
  if (parsed.errors.length) {
    throw new Error(`invalid YAML frontmatter: ${parsed.errors[0].message}`);
  }
  const metadata = parsed.toJS({ maxAliasCount: 100 });
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('frontmatter must be a YAML mapping');
  }
  return { metadata, body: lines.slice(end + 1).join('\n') };
}

function visibleText(token, includeImages = true) {
  if (token.type === 'image' && !includeImages) {
    return '';
  }
  if (token.type === 'text' || token.type === 'code_inline') {
    return token.content;
  }
  if (token.type === 'softbreak' || token.type === 'hardbreak') {
    return ' ';
  }
  return (token.children ?? []).map((child) => visibleText(child, includeImages)).join('');
}

function descendants(tokens) {
  return tokens.flatMap((token) => [token, ...descendants(token.children ?? [])]);
}

function checkDocs(root) {
  const errors = [];
  const notices = [];
  const documents = new Map();
  const selected = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '*.md'],
    {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    },
  )
    .split('\0')
    .filter(Boolean);

  function withinRoot(path) {
    const local = relative(root, path);
    if (local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local)) {
      throw new Error('target is outside the repository');
    }
  }

  function realTarget(path) {
    withinRoot(path);
    const target = realpathSync(path);
    withinRoot(target);
    return target;
  }

  function document(path) {
    const real = realTarget(path);
    if (documents.has(real)) {
      return documents.get(real);
    }
    if (!statSync(real).isFile()) {
      throw new Error('Markdown target is not a regular file');
    }
    const { metadata, body } = frontmatter(readFileSync(real, 'utf8'));
    const tokens = markdown.parse(body, {});
    const slugger = new GithubSlugger();
    const anchors = new Set();
    let count = 0;
    for (const [index, token] of tokens.entries()) {
      if (token.type === 'heading_open') {
        anchors.add(slugger.slug(visibleText(tokens[index + 1], false)));
      }
      if (token.type === 'inline') {
        count += words(visibleText(token));
      } else if (token.type === 'fence' || token.type === 'code_block') {
        count += words(token.content);
      }
    }
    const links = descendants(tokens).flatMap((token) => {
      const link =
        token.type === 'link_open'
          ? token.attrGet('href')
          : token.type === 'image'
            ? token.attrGet('src')
            : null;
      return link ? [link] : [];
    });
    const parsed = { real, metadata, anchors, count, links: new Set(links) };
    documents.set(real, parsed);
    return parsed;
  }

  function checkLink(source, href) {
    if (/^[a-z][a-z\d+.-]*:/iu.test(href) || href.startsWith('//')) {
      return;
    }
    const hash = href.indexOf('#');
    const fragment = hash < 0 ? '' : decodeURIComponent(href.slice(hash + 1));
    const path = decodeURIComponent((hash < 0 ? href : href.slice(0, hash)).split('?')[0]);
    const target = path
      ? resolve(path.startsWith('/') ? root : dirname(source), path.replace(/^\//u, ''))
      : source;
    const real = realTarget(target);
    if (
      fragment &&
      extname(real).toLowerCase() === '.md' &&
      !document(target).anchors.has(fragment)
    ) {
      throw new Error(`heading #${fragment} does not exist`);
    }
  }

  let checked = 0;
  for (const file of [...new Set(selected)].sort()) {
    const path = resolve(root, file);
    try {
      // Tracked deletions are normal worktree changes; broken symlinks still fail.
      try {
        lstatSync(path);
      } catch (error) {
        if (error.code === 'ENOENT') {
          continue;
        }
        throw error;
      }
      const doc = document(path);
      checked++;
      if (file.startsWith('.agents/skills/') && basename(file) === 'SKILL.md') {
        const name = doc.metadata?.name;
        const description = doc.metadata?.description;
        if (
          typeof name !== 'string' ||
          name.length > 64 ||
          !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) ||
          name !== basename(dirname(file))
        ) {
          errors.push(
            `${file}: skill name must match its directory and use lowercase letters, digits, and single hyphens (maximum 64 characters)`,
          );
        }
        if (typeof description !== 'string' || !description.trim() || description.length > 1024) {
          errors.push(
            `${file}: skill description must be a nonempty string of at most 1024 characters`,
          );
        }
      }
      // As in OCE, exemptions follow the resolved instruction file, not aliases.
      if (doc.real !== resolve(root, 'AGENTS.md')) {
        if (doc.count > 2500) {
          errors.push(`${file}: ${doc.count} words exceeds the 2500-word limit`);
        } else if (doc.count > 1500) {
          notices.push(`${file}: ${doc.count} words; review scope and repetition (threshold 1500)`);
        }
      }
      for (const href of doc.links) {
        try {
          checkLink(path, href);
        } catch (error) {
          errors.push(`${file}: broken local link ${JSON.stringify(href)}: ${error.message}`);
        }
      }
    } catch (error) {
      errors.push(`${file}: ${error.message}`);
    }
  }
  return { checked, errors, notices };
}

try {
  const root = realpathSync(
    execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim(),
  );
  const { checked, errors, notices } = checkDocs(root);
  console.log(`Checked ${checked} Markdown files and skill metadata.`);
  for (const notice of notices) {
    console.log(`Review: ${notice}`);
  }
  for (const error of errors) {
    console.error(`Error: ${error}`);
  }
  process.exitCode = errors.length ? 1 : 0;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
