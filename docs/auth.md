# Native account sessions

The Kubernetes provider supplies compute, storage and terminal transport.
AgentBox supplies its existing native-agent installation, configuration and
credential synchronization. Claude Code and Codex themselves perform their
normal account authentication and hosted-tool requests inside the Pod.

Use the full native account login when you want the account's hosted connectors.
Successful model inference alone does not verify connector access. This
repository's infrastructure tests do not authenticate a model account; complete
the manual acceptance test below before relying on that end-to-end workflow.

## SDK account module wiring

The published external provider SDK **4.6.0** has a separate cloud-agent module
registry from the CLI. The CLI registers native handlers in its own bundle;
the SDK's registry stays empty. Default credential staging and agent-specific
configuration hooks are therefore skipped. First-time agent installation has a
separate best-effort credential copy that can mask the defect, but an already
installed agent does not take that fallback.

This provider uses a vendored SDK build from the exact 4.6.0 release commit,
registering the upstream Claude and Codex cloud modules in the same bundle as
`createCloudProvider`. This restores their credential stagers, Claude's JSON
overlay/config filtering, and Codex's configuration sanitization and box
instructions. It uses upstream account resolution and transfer behavior; it
does not introduce an OAuth exchange or convert account logins into API keys.
The repair ships in the package and works with install scripts disabled.

[SDK provenance](../vendor/agentbox-provider-sdk/PROVENANCE.md) records the source
revision, build inputs, licenses and reproducible rebuild procedure. The original
SDK remains the public type contract. Only Claude and Codex native cloud modules
are registered by this repair; additional agents require their own integration.

The kind regression selects both agents with preinstalled offline executable
fixtures, so the install-time fallback cannot hide a missing cloud stager. It
checks exact synthetic credential contents, private file ownership/permissions,
Claude configuration transfer, and retention after stop/start through the real
SDK and Kubernetes transport. The test disables the live credential watcher;
initial staging is independent of that setting. It proves transfer and
persistence, not real login, hosted connectors, token refresh, or fan-out.

Source owners at the SDK release revision:
[agent module registry](https://github.com/madarco/agentbox/blob/8cd408dc0a2a949d9578718da0ca40e80f1336a5/packages/sandbox-cloud/src/sync/agent-cloud-module.ts),
[credential seeding](https://github.com/madarco/agentbox/blob/8cd408dc0a2a949d9578718da0ca40e80f1336a5/packages/sandbox-cloud/src/sync/agent-credentials.ts),
[plugin loading](https://github.com/madarco/agentbox/blob/8cd408dc0a2a949d9578718da0ca40e80f1336a5/apps/cli/src/provider/loaders.ts).

## Local login handoff

With AgentBox 0.34.0 installed:

```sh
agentbox claude login
# Finish the browser approval/code handoff shown by AgentBox.
agentbox claude --provider kubernetes

# Separately, for a ChatGPT account:
agentbox codex login
# Finish the device/browser flow shown by AgentBox.
agentbox codex --provider kubernetes
```

These are upstream AgentBox login commands. In the pinned version, guided login
runs in a temporary **local Docker container**, even when the eventual box is
Kubernetes. A working local Docker engine is therefore still required for this
guided path. The plugin does not replace that upstream login helper.

The integration transfers account/configuration state through AgentBox's normal
synchronization and retains it in `/home/vscode` on the box's PVC. Account renewal,
named-account selection and sync policies remain AgentBox behavior and require
acceptance testing through this external provider. Refer to the version's CLI help and
[upstream agent guide](https://agent-box.sh/docs/run-an-agent).

The SDK's generated `/run/agentbox/agent.env` also lives on the PVC. It retains
forwarded environment variables and named-account settings when Kubernetes
replaces a Pod without a local CLI wake operation. The entrypoint preserves
this regular file and its ownership/mode while clearing other transient runtime
files before starting the control runtime. Account state may therefore be
stored both in the persistent home and in this SDK-managed environment file.

Signing in directly inside an attached native agent is also an upstream agent
operation. Its localhost/browser or code handoff depends on that agent's
current login mode. The provider does not invent an OAuth exchange or promise
that every browser callback port is forwarded automatically. This has not been
validated as an alternative handoff in this repository.

## Account and connector acceptance test

Run this manually with an account and cluster you intend to use. Do not put
real account credentials in CI, issue attachments, container images or logs.

1. On the laptop, complete `agentbox claude login` or `agentbox codex login`
   using the intended normal subscription account. Confirm which account is
   selected before starting the box.
2. Launch that native CLI with `--provider kubernetes`. Confirm the ordinary
   native terminal UI appears, the account identity is correct, and a simple
   prompt succeeds.
3. Open the native CLI's current connected-tools/MCP/apps view. Check that a
   hosted connector already enabled for that account is present. Do not treat
   a copied local MCP definition as proof that a hosted connector is working.
4. Make a read-only request through that connector, for example retrieving a
   known test document the account can access. Check that the answer actually
   came from the connector and that its authorization is correct.
5. Exit the attachment and reconnect. Confirm session files and the connector
   remain available.
6. Stop and start the box with AgentBox, then reconnect. The previous process
   is gone; verify the retained native login and an actual connector call.
7. Have the operator replace only this box's Pod, retaining its StatefulSet
   and PVC. After readiness returns, reconnect and repeat the identity and
   connector checks. Do not delete the PVC for this step.
8. Repeat for the other native agent if both Claude and Codex are required.
   Record AgentBox, provider, runtime-image and native-agent versions plus the
   connector tested. Recheck renewal after the account's normal token-refresh
   interval before treating long-running use as accepted.

If model calls work but the hosted connector does not, inspect the native
agent's account mode, connector entitlement/approval, and upstream sync behavior.
This provider has no separate connector proxy or hosted-account API of its own.

## Disconnect, stop, and deletion

A local terminal disconnect does not delete the Pod. Stop, pause, and Pod
replacement terminate its processes while retaining the PVC. `destroy` removes
the PVC as part of deleting the box; its backing storage then follows the
cluster's reclaim policy.
