# Development workflow provenance

This repository adapts a small selection of guidance from
[OpenClaw Enterprise at `343722dea6f150b3c4943fbbda334898624a66aa`](https://github.com/openclaw/openclaw-enterprise/tree/343722dea6f150b3c4943fbbda334898624a66aa).
The source was inspected at that commit. [SOURCE.sha256](SOURCE.sha256) records
the exact upstream file hashes, not hashes of these adapted files.

| Local guidance                          | Pinned source                                                              | Intentional adaptation                                                                                                                                                                                                                                                 |
| --------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root instructions and development guide | `AGENTS.md`, `docs/contributing/readable-code.md`, technical-writing skill | Provider ownership, readable composition, bounded verification, plain instructions, source-backed lifecycle notes; no Enterprise architecture, RFC gates, PR-author policy, or release process                                                                         |
| `local-dev`                             | `.agents/skills/local-dev/SKILL.md`                                        | npm with Node 24+ recommended or Node 22.13+ on the 22.x line for development; existing provider callers and kind tests; update useful lifecycle explanations without mandatory document templates or a flow validator                                                 |
| `deslop`                                | `.agents/skills/deslop/SKILL.md`                                           | Selected-diff cleanup with explicit provider identity, persistence, process, and credential guards                                                                                                                                                                     |
| `test-audit`                            | `.agents/skills/test-audit/SKILL.md`                                       | Observable contracts, credible regressions, duplicate-proof review, and no test-only production seams                                                                                                                                                                  |
| `provider-testing`                      | `.agents/skills/enterprise-testing/SKILL.md`                               | Renamed for this repository; npm, node:test/tsx, packed CLI, kind, exact CI evidence, and separate manual account proof                                                                                                                                                |
| Independent review guidance             | `.agents/skills/autoreview/SKILL.md`, developer-skills catalog             | Fresh read-only review with verified findings; no copied entrypoint, personal install, claimed helper execution, or missing script links                                                                                                                               |
| Lint and formatting                     | `eslint.config.ts`, `.prettierrc.json`                                     | Retains the weak error-assertion and assertion-alias selectors, braces, and one-binding declarations; uses the maintained ESLint/TypeScript presets and preserves this repository's single-quote style. Adds a focused-test guard and TypeScript unused-symbol checks. |
| Documentation guard                     | `scripts/docs-site/word-count.ts`, `scripts/docs-site/github-anchors.ts`   | Small standalone CLI with standard Markdown/YAML parsers, upstream word thresholds, resolved-path exemption, heading anchors, and skill/resource validation; no docs-site build or vendored parser. Raw HTML checks are outside its scope.                             |
| CI selection and required aggregate     | `scripts/ci/impact.ts`, `scripts/ci/impact-gate.ts`                        | A two-mode selector for this repository, real Git event ranges, conservative fallback, and an aggregate that rejects missing or incorrectly skipped jobs; preserves the existing package and kind proof without Enterprise's matrix framework.                         |

Enterprise's provenance identifies its deslop, test-audit, and testing guidance as
adapted from [OpenClaw `4490500902033a1673aed8f42299c232d4b5696f`](https://github.com/openclaw/openclaw/tree/4490500902033a1673aed8f42299c232d4b5696f),
with matching source files at audit snapshot
`083b498270124a059db70714b5df93d973391ee0`. It also credits Specy 2.0.0 for flow
guidance and Docy for technical-writing guidance. No Specy/Docy program, validator,
template bundle, personal memory integration, or installer is copied here.

The shared `autoreview` implementation belongs to
[openclaw/agent-skills](https://github.com/openclaw/agent-skills).
Enterprise ships a delegating Markdown entrypoint, not that implementation.
This adaptation deliberately uses repository review guidance instead of a stub
that silently requires an uninstalled tool.

## Retained notices

- [LICENSE.openclaw-enterprise](LICENSE.openclaw-enterprise): Enterprise MIT
  notice, copyright 2026 OpenAI.
- [LICENSE.openclaw](LICENSE.openclaw): inherited OpenClaw MIT notice, copyright
  2026 OpenClaw Foundation. Its third-party-notice reference belongs to upstream.
- [LICENSE.agent-skills](LICENSE.agent-skills): shared skill MIT notice,
  copyright 2026 openclaw, retained with the review guidance attribution.

The repository's [GPL-2.0 license](../../LICENSE) remains unchanged. These notices
retain attribution for incorporated guidance; they do not claim the upstream
projects maintain this provider.

## Updating the adaptation

Compare the pinned source and its hashes with the proposed upstream revision.
Review each relevant change; do not overwrite this directory by bulk sync.
Keep npm commands, existing source/test paths, and proof limits accurate. Update
the pin, hashes, notices, and this account of adaptations together, then run the
repository's documentation/skill checks and inspect local links. Executable
tooling changes require their own meaningful verification.
