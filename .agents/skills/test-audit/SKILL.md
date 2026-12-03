---
name: test-audit
description: Gate and audit AgentBox provider tests for observable contracts, credible regressions, duplicate proof, and unnecessary test-only production seams.
---

# Test audit

Use this gate when adding or changing tests. For an audit, inspect the selected
tests, production owner, callers, overlapping coverage, and relevant history
before editing. Preserve scenario and invariant comments.

## Authoring gate

Answer these questions before adding a case:

1. Which observable behavior or independent contract does it protect?
2. What credible regression would make it fail?
3. Why would existing coverage miss that regression? Can an existing scenario
   exercise it without duplicating setup or assertions?
4. Would it require a production export, flag, wrapper, or hook with no real
   consumer? Prefer the existing owning boundary instead.

Expected outcomes must be independent of the implementation. A fake runner can
prove argument handling or error propagation; it cannot prove Kubernetes storage,
rollout, auth, or transport behavior. Do not copy application logic into fixtures
or assert an outcome invented by a mock.

For a bug regression, demonstrate failure before the fix for the intended reason
and success after it when feasible. Preserve unrelated work; use an isolated
comparison if needed. Report when this comparison was not run.

## Audit decisions

Treat source-string checks, copied inventories, private call-shape assertions,
self-comparisons, duplicate scenarios, and test-only exports as candidates for
inspection, not automatic deletions. Retain independent packaging, protocol,
configuration, ownership, and failure-ordering contracts. Static checks can be
useful; they do not establish runtime behavior.

Before removing or rewriting a test, record its name/path, the regression it can
detect, real consumers of its production seam, stronger remaining proof, and the
focused validation command. Keep uncertain candidates and explain why. Remove
obsolete production seams only within the authorized scope; avoid replacement
aliases that exist solely for tests.

Select checks with [provider-testing](../provider-testing/SKILL.md). Stop once the
changed contract and required checks are covered. Report retained false positives,
actual results, skips, and missing proof rather than optimizing deletion counts.

[Provenance and licenses](../PROVENANCE.md).
