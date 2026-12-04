# Develop and verify the provider

Use Node.js 24+ (recommended), or Node.js 22.13+ on the 22.x line, and npm from the
repository root. This development minimum accommodates ESLint 10; the provider's
runtime requirement remains Node.js 22.12+. Start with the selected outcome,
working-tree state, owning source, and existing tests. Install the locked
dependencies with `npm ci` when needed. [AGENTS.md](../AGENTS.md) defines repository
instructions; [CLAUDE.md](../CLAUDE.md) imports them for Claude Code.

The local skills cover [implementation](../.agents/skills/local-dev/SKILL.md),
[diff cleanup](../.agents/skills/deslop/SKILL.md),
[test quality](../.agents/skills/test-audit/SKILL.md), and
[verification/CI diagnosis](../.agents/skills/provider-testing/SKILL.md).
Their [provenance](../.agents/skills/PROVENANCE.md) records the pinned sources and
intentional adaptations. They require no personal skill installation.

## Select verification

Run the smallest check that proves the changed contract. Complete applicable
repository/CI gates, then stop. Broad reruns need a concrete reason.

| Change                                                  | Starting proof                                                                                                       | What it does not prove                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Prose or skill instructions only                        | `npm run format:check`, `npm run docs:check`, link/command inspection, `git diff --check`                            | Provider runtime or account behavior; do not run those suites just for prose |
| TypeScript or JavaScript                                | `npm run lint`, `npm run typecheck`, and the affected test file                                                      | Live Kubernetes behavior behind a fake runner                                |
| Identity, configuration, or shell/attach contracts      | `node --import tsx --test test/core.test.ts test/attach.test.ts` as relevant                                         | Cluster authorization or native interactive account login                    |
| Resource/cleanup policy                                 | `node --import tsx --test test/backend.test.ts test/manifests.test.ts`, then relevant kind proof for runtime changes | A manifest or mock response alone does not prove rollout or PVC semantics    |
| Forward ownership or process lifecycle                  | `node --import tsx --test test/port-forward.test.ts`, then kind for Kubernetes transport changes                     | Unit processes alone do not prove a Kubernetes tunnel                        |
| Package exports, CLI registration, SDK/version boundary | `npm run pack:check`; use its documented Docker smoke when registration changes                                      | Successful import does not prove SDK creation or accounts                    |
| Runtime image, persistence, bootstrap, or SDK creation  | Build and run the [kind workflow](../README.md#development-and-verification)                                         | Real account login, connectors, or cloud deployment                          |
| Native login, hosted connectors, or renewal claims      | [Manual account acceptance](auth.md#account-and-connector-acceptance-test)                                           | Other account modes or connectors not exercised                              |

`npm run quality` runs lint, formatting, and documentation/skill checks.
`npm run check` adds typecheck, the unit suite, and build. `npm run pack:check`
builds and checks a packed installation. Set `AGENTBOX_K8S_CLI_SMOKE=1` for its
ephemeral Docker registration check. `npm run lint:fix` and `npm run format:fix`
apply mechanical edits; inspect the resulting diff and preserve unrelated work.

For a focused test, substitute the actual owning file, not a placeholder. Do not
edit inputs while a check is running. When changing test or CI tooling, test that
tool's selection/error behavior; prose-only rules do not exempt executable tools.

The [CI workflow](../.github/workflows/ci.yml) owns automatic selection and job
prerequisites. `impact` compares a PR's merge base to its head, or a push's before
and after revisions. Documentation/skill Markdown alone selects quality checks;
operational or unknown files, missing history, forced pushes, and manual runs
select full verification. `package` always runs `npm run quality` and adds types,
unit tests, build, package/CLI smoke, and shell syntax checks for full selection.
`kind` runs for full selection. The stable `CI Required` job checks that the
selected jobs completed successfully, including intentional kind skips.

### Automated guards

ESLint checks JavaScript and TypeScript, unused bindings, explicit control-flow
braces, and focused `test.only`/`describe.only`/`it.only` calls. The imported error
assertion rule rejects missing, message-only, broad, and always-true matchers in
`assert.throws` and `assert.rejects`, including common aliases that would hide
those calls. It is a syntax guard; a reviewer still needs to judge whether a
custom predicate proves the intended failure. TypeScript also checks unused
locals and parameters. Prettier owns mechanical formatting.

The documentation checker reads tracked and untracked, nonignored Markdown. It
checks local Markdown links and images, heading fragments, skill names and YAML
metadata, and repository-contained resource paths. Documents above 1,500 words
receive a review notice; above 2,500 words fail, with only the resolved root
`AGENTS.md` exempt. Counts include prose and code examples. External URLs, raw
HTML links/IDs and HTML blocks, and fragments on non-Markdown targets are outside
this check; inspect those manually when changed. Link skill resources with
Markdown so missing files are detected.

Inspect the selected jobs and exact tested revision. A successful aggregate or
skipped integration test does not establish kind or account proof. The kind suite
requires a disposable loopback cluster and fresh AgentBox state; it starts a real
relay, creates its own namespace, and uses no model credentials. Do not replace a
missing dependency with a fake and claim the original proof ran.

## Follow the provider lifecycle

These source pointers explain the boundaries most changes cross. Update the
affected row when that boundary changes; extend an existing runtime/operator
guide when a reader needs more detail.

| Phase          | Source owner and behavior                                                                                                                                                                                                                                                                                                    |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI/SDK entry  | [createKubernetesProviderModule](../src/index.ts) composes the provider without contacting a cluster on import. Operation-time [configureSdkRuntime](../src/sdk-runtime.ts) resolves the stamped CLI runtime when needed.                                                                                                    |
| Provision      | [createKubernetesBackend](../src/backend.ts) resolves and pins the target, creates an independent PVC, Service, and StatefulSet from [buildManifests](../src/manifests.ts), then verifies rollout and owned Pod identity. Failed creation cleans up only matching resources and retains storage if controller cleanup fails. |
| Runtime ready  | [entrypoint.sh](../runtime/entrypoint.sh) initializes persisted directories, retains regular `agent.env`, removes transient runtime files, and recovers a previously configured control runtime. Initial readiness precedes SDK configuration/bootstrap so creation does not deadlock.                                       |
| Attach/forward | [buildKubernetesAttach](../src/attach.ts) checks cluster and Pod ownership before constructing native terminal execution. [createForwardManager](../src/port-forward.ts) binds local forwards to the current Pod UID and authenticates worker control. A saved PID alone cannot authorize cleanup.                           |
| Stop/recover   | The backend scales to zero/one and waits for the relevant state. The PVC survives; processes do not. Controller-driven Pod replacement uses the runtime entrypoint to recover the bridge without a local `start` call.                                                                                                       |
| Destroy        | The backend validates owned objects before mutation, uses UID/resource-version preconditions, waits for workload termination, and only then removes retained storage.                                                                                                                                                        |

The [runtime contract](../runtime/README.md), [AKS guide](aks.md), and
[account guide](auth.md) own their detailed procedures and limits. Do not copy
their inventories into a separate architecture or per-change flow document.

On failure or timeout, the [kubectl runner](../src/kubectl.ts) cancels local
input/output transfers and terminates its owned child, allowing a two-second
grace before forceful termination. A credential helper retaining inherited pipes
cannot keep the caller waiting. Detached helper process trees remain the
authentication plugin's responsibility.

The [forward worker](../src/port-forward-worker.ts) records its selected transport
and Pod UID, so a mode change or replacement cannot reuse the old connection.
Exec forwarding rechecks identity after its guest helper starts and before
releasing client data. Its [stream protocol](../src/exec-tunnel.ts) distinguishes
TCP half-close from exec cancellation, preserving responses and pending uploads.
Setup, stalled writes, and final draining have bounded waits; healthy idle
connections remain open. Shutdown closes only that worker's sockets and children.

## Review the final change

Apply deslop and test-audit to the selected scope, then freeze the diff for a fresh
independent reviewer. Supply the requested outcome, verified base/head or patch,
relevant files, preserved invariants, and evidence already collected. Ask for
actionable regressions, correctness issues, and missing proof; optional style
preferences are not findings by themselves.

Keep review read-only and independent from the author's reasoning. Each finding
needs a concrete location, failure scenario, and consequence. Verify it against
source and available evidence before changing code. Rerun affected checks after
a fix; if the change alters a material boundary, have that repair reviewed too.
Report when no actionable findings remain or when a finding cannot be verified.

This repository does not bundle the shared OpenClaw `autoreview` helper and does
not claim to run it. A fresh review agent or a separate reviewer can perform the
workflow. If neither is available, report the limitation instead of describing
self-review or an absent report as independent approval.

## Hand off evidence

State what behavior changed and why, the tested revision/scope, exact checks and
their results, any skipped/manual lanes, and remaining risks. Link actual CI runs
when used. Distinguish a built package, a tested image, a published artifact, and
a deployed runtime. Keep account details and credentials out of reports.
