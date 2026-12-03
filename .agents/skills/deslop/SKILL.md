---
name: deslop
description: Clean only the selected AgentBox provider diff while preserving behavior, ownership and security guards, useful intent comments, and meaningful tests.
---

# Deslop

Keep cleanup confined to the selected diff and demonstrably behavior-neutral.
Read [AGENTS.md](../../../AGENTS.md) and surrounding code. Establish the intended
base from the task or repository metadata, then include the selected committed,
staged, unstaged, and untracked changes. Do not expand the scope by choosing a
different base or sweeping unrelated files.

Look for syntax-narrating comments, redundant explanations, vague names,
unnecessary intermediate values, wrappers that explain no responsibility,
inconsistent imports/control flow, and casts that conceal a type problem.
Use the configured linter and formatter for mechanical changes; review their diff.

A guard, catch, retry, fallback, type assertion, or one-use helper can carry a real
contract. Remove it only when behavior neutrality is clear. Otherwise leave it
and report the candidate separately. Preserve:

- Cluster/box identity validation, mutation preconditions, Pod replacement checks,
  localhost binding, authenticated worker control, and owned-process cleanup.
- Atomic file replacement, byte integrity, credential boundaries, explicit
  unsupported-state errors, and retained-data behavior after failures.
- Comments explaining scenarios, non-obvious setup, ownership, expected outcomes,
  and security invariants; meaningful TODOs with an unmet removal condition.

Do not widen types, swallow errors, weaken tests, or remove a defense just because
it appears redundant. Keep meaningful functions even when they have one caller.
For prose, name the actor and action, remove filler and repeated claims, and
preserve prerequisites, limits, uncertainty, and recovery instructions.

Use [provider-testing](../provider-testing/SKILL.md) for proportional verification
and run `git diff --check`. Cleanup does not replace independent review. Report
what changed and any behavior-changing candidates left for separate work.

[Provenance and licenses](../PROVENANCE.md).
