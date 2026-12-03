# Native account sessions

The Kubernetes provider supplies compute, storage and terminal transport.
AgentBox supplies its existing native-agent installation, configuration and
credential synchronization. Claude Code and Codex themselves perform their
normal account authentication and hosted-tool requests inside the Pod.

Use the full native account login when you want the account's hosted connectors.
Successful model inference alone does not verify connector access. This
repository's infrastructure tests do not authenticate a model account; complete
the manual acceptance test below before relying on that end-to-end workflow.

## Current integration gap

Source inspection of the pinned external provider SDK **4.6.0** found that its
bundled cloud-agent module registry has no registrations. For default accounts,
`agentSpecs()` therefore supplies no `stageCredentials` hook and
`seedCredentialsOne()` skips initial credential staging. The CLI's registrations
are in a separate bundle and are not injected when it loads this external plugin.
The same registry also supplies agent-specific configuration handling.

Consequently, a successful fresh Kubernetes box creation does not currently prove
that the locally authenticated Claude or ChatGPT account reached the box. The
login commands below describe the upstream interface, not a verified workaround.
The existing full-SDK integration test selects no agents and disables credential
sync, so it does not cover this defect. Named accounts, start-time reconciliation
and direct in-box login have not been accepted as workarounds here.

The handoff needs a fix at the SDK/plugin boundary, a regression test with an
agent selected, and the real-account acceptance test below. Kata changes the
isolation runtime; it does not change this credential-staging path.

Source owners in the pinned upstream revision:
[agent module registry](https://github.com/madarco/agentbox/blob/fbaa124a1534f1f2e00697a3e575ac5f3329c27d/packages/sandbox-cloud/src/sync/agent-cloud-module.ts),
[credential seeding](https://github.com/madarco/agentbox/blob/fbaa124a1534f1f2e00697a3e575ac5f3329c27d/packages/sandbox-cloud/src/sync/agent-credentials.ts),
[plugin loading](https://github.com/madarco/agentbox/blob/fbaa124a1534f1f2e00697a3e575ac5f3329c27d/apps/cli/src/provider/loaders.ts).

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

The intended integration transfers account/configuration state through AgentBox's
normal synchronization and retains it in `/home/vscode` on the box's PVC. The
default-account path is blocked by the gap above. Account renewal, named-account
selection and sync policies remain AgentBox behavior and require acceptance
testing through this external provider. Refer to the version's CLI help and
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
