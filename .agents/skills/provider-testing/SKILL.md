---
name: provider-testing
description: Choose proportional AgentBox Kubernetes provider proof and diagnose exact CI attempts without confusing unit, package, kind, and native account evidence.
---

# Provider testing

Read [AGENTS.md](../../../AGENTS.md) and use the
[verification table](../../../docs/development.md#select-verification) to choose
the smallest meaningful check. Run commands from the repository root with
Node.js 24+ (recommended), or Node.js 22.13+ on the 22.x line, and lockfile-matching
npm dependencies. Finish required checks, then stop; repeat or broaden only for
a new change, failure, or unresolved risk.

Use [test-audit](../test-audit/SKILL.md) when authoring or reviewing coverage.
For prose-only changes, run formatting and docs/skill checks, inspect commands
and links, and avoid product runtime tests. Tests for the checking tools themselves
are appropriate when their implementation changes.

## Respect proof boundaries

- Focused tests exercise actual imported implementation, but their fake kubectl
  responses do not establish live Kubernetes behavior.
- The packed-artifact check proves installation and exports. Its Docker CLI smoke
  additionally proves registration with the pinned AgentBox CLI.
- Kind exercises real storage, lifecycle, transport, runtime recovery, and SDK
  creation through the supported caller. Use the documented disposable cluster
  and fresh AgentBox state; preserve default kubeconfig and unrelated resources.
- A skipped kind test has not proved integration. Missing infrastructure must be
  reported; do not substitute mock success or silently disable selected cases.
- Native account login, hosted connectors, and token renewal require the
  [manual acceptance test](../../../docs/auth.md#account-and-connector-acceptance-test).
  CI uses synthetic values and does not establish those outcomes.

Do not provision a cloud cluster, log in to a real account, expose credentials,
or broaden cleanup beyond the resources owned by the selected test.

## Diagnose the actual CI attempt

Record the branch head, workflow run SHA, run/attempt and job identifiers, selected
checks, and pass/fail/skip results. A PR may run a merge commit; establish that
relationship. Read the failing job's logs instead of inferring a cause from its
name or the aggregate status. Check whether a newer run superseded cancellation.

Classify the evidence: product contract failure, harness/selection error,
infrastructure or image failure, or missing account/access prerequisites. State
uncertainty when logs are unavailable. Repair the owning layer without weakening
the proof and retry the affected job only when justified. Report missing kind or
manual proof even when other jobs are green.

[Provenance and licenses](../PROVENANCE.md).
