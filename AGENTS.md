# Repository development instructions

This repository implements the `kubernetes` provider for AgentBox. For development,
use Node.js 24 or newer (recommended), or Node.js 22.13+ on the 22.x line, with npm
and the checked-in lockfile. The provider's runtime requirement remains Node.js
22.12+. Run commands from the repository root. User instructions define the task;
these workflows add no approval gates.

## Work efficiently

- Read the requested outcome, `git status`, relevant diff, owning source, and
  neighboring tests before editing. Establish the intended comparison base from
  the task or repository metadata; do not assume `main`.
- Use narrow `rg` searches and batch independent reads. Keep edits within the
  selected change and preserve unrelated work. Delegate independent areas with
  explicit file ownership; do not run checks while their inputs are changing.
- Implement the smallest complete path through a real caller. Avoid speculative
  abstractions, compatibility aliases, dependencies, and test-only production APIs.
- Select the smallest meaningful proof, finish required checks, then stop.
  Broaden only for a changed contract, failure, or unresolved risk. A missing
  dependency is a reported verification gap, not a passing integration test.

## Use the local workflows

Read the matching skill before applying it. These skills live in this checkout;
no personal installation or external helper is required.

| Task                                              | Skill                                                        |
| ------------------------------------------------- | ------------------------------------------------------------ |
| Implement or fix repository behavior              | [local-dev](.agents/skills/local-dev/SKILL.md)               |
| Clean the selected diff without changing behavior | [deslop](.agents/skills/deslop/SKILL.md)                     |
| Add, change, or audit tests                       | [test-audit](.agents/skills/test-audit/SKILL.md)             |
| Select checks or diagnose CI                      | [provider-testing](.agents/skills/provider-testing/SKILL.md) |

[Development and verification](docs/development.md) owns commands, source pointers,
review, and evidence requirements. Use a fresh independent reviewer for a
non-trivial code, test, or CI change when that capability is available. Keep the
review read-only, verify findings, and rerun affected checks after fixes. Report
when independent review was unavailable; do not describe self-review as independent.

## Preserve the provider's boundaries

- Importing the package must not contact Kubernetes, start processes, or mutate
  environment configuration. Resolve operation-specific state when work starts.
- Keep context, kubeconfig, namespace, API endpoint, object labels, instance IDs,
  and controller/Pod UIDs tied to the selected box. Preserve mutation preconditions,
  replacement detection, and cleanup ownership. A resource name alone is not proof
  that this provider owns the resource.
- Keep forwards on localhost and authenticate worker control. A saved PID alone
  must not authorize a signal. Preserve bounded waits and child-process cleanup.
- Keep file transfers byte-exact and atomic. Preserve persistent home/workspace,
  `agent.env` ownership and mode, and stop-versus-destroy data semantics.
- Reuse AgentBox's account synchronization and native agent behavior. Do not
  replace auth or broaden capabilities as incidental cleanup. Orphan pruning,
  checkpoints, memory suspension, and hosted ingress remain unsupported unless
  the task explicitly implements their contracts and proof.

## Write readable code and useful tests

Follow the repository's lint and formatter configuration. Prefer explicit inputs,
stable bindings, meaningful names, and early exits that preserve effect order.
Give mutable state and acquired resources a clear owner; keep cleanup in that
owner's scope. Extract a function when it explains a responsibility, not to meet
a line quota. Avoid casts that conceal an invalid contract and catches that turn
operational failures into empty success.

Keep intended public exports curated in `src/index.ts`; use `export type` for
types. Do not expose internal modules through package subpaths solely for tests.
Preserve comments that explain intent, failure behavior, ownership, or security
invariants. Remove syntax narration. Keep meaningful deferred-work TODOs while
their removal condition remains unmet.

Tests must protect an observable contract and a credible regression. Extend
existing proof instead of duplicating it. Mock only outside the behavior being
proved; a mocked runner is not Kubernetes evidence. Never weaken an assertion,
guard, or CI selection rule merely to obtain a green result.

## Keep documentation proportional

Write concrete, source-verified instructions with prerequisites, working
directory, expected outcome, and consequential limits. Give each fact one owning
page and link to it. For a changed lifecycle, persistence rule, ownership boundary,
or consequential failure path, update the existing explanation with source
pointers. Do not generate a flow document for every small edit.

For prose-only changes, use formatting, link/skill checks, and inspection. Do not
add or run product runtime tests solely for documentation. Report actual commands,
revision, results, skips, and limits; CI success does not prove account login or
hosted connector access. [Source attribution](.agents/skills/PROVENANCE.md) records
the pinned upstream guidance and retained licenses.
