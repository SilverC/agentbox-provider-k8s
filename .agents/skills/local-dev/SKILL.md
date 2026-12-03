---
name: local-dev
description: Implement AgentBox Kubernetes provider changes through their real callers with bounded verification, source-backed lifecycle notes, and independent review.
---

# Local development

Read [AGENTS.md](../../../AGENTS.md), the affected guide, source, tests, and diff.
Run commands from the repository root with npm and Node.js 24+ (recommended),
or Node.js 22.13+ on the 22.x line. Preserve unrelated changes and coordinate
file ownership with other contributors.

## Workflow

1. State the intended outcome, current behavior, real caller, and affected
   boundary. Inspect the relevant part of the
   [provider lifecycle](../../../docs/development.md#follow-the-provider-lifecycle).
2. Make the smallest complete change through the owning implementation. Preserve
   identity checks, resource ownership, atomic writes, and cleanup on failure.
   Keep helper APIs private unless a production consumer needs them.
3. If lifecycle, persistence, ownership, external handoff, or consequential
   failure behavior changes, update its existing documentation with source
   pointers. Cover trigger, state transition, failure, and resulting owner.
   Prefer a short correction to the current page over a new flow document.
   Typos, formatting, comments, local renames, and instruction-only work need
   no new runtime narrative when existing claims remain accurate.
4. Apply [test-audit](../test-audit/SKILL.md) to changed tests and
   [provider-testing](../provider-testing/SKILL.md) to verification. A meaningful
   new provider/runtime path needs proof through the existing kind/SDK workflow;
   unit mocks alone cannot establish it. Report unavailable infrastructure.
5. Apply [deslop](../deslop/SKILL.md) to the selected diff. Preserve intent and
   uncertainty. Check instructions, examples, links, and skills for prose changes;
   do not run runtime suites just because documentation changed.
6. Freeze the review scope, request a fresh independent review when available,
   and follow [review guidance](../../../docs/development.md#review-the-final-change).
   Verify findings before fixing them. Rerun only checks affected by the repair.
7. Hand off changed behavior, evidence, and material gaps. Distinguish source
   changes, passing local checks, actual kind execution, and manual account tests.

Do not start publication, account login, cloud provisioning, or unrelated
maintenance as a side effect of this workflow. Existing task authorization still
applies; this skill adds no separate approval process.

[Provenance and licenses](../PROVENANCE.md).
