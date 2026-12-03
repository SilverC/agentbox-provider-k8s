# agentbox-provider-k8s

Run native Claude Code, Codex, and other AgentBox agents in persistent workspaces
on an existing Kubernetes cluster, including AKS, from the local AgentBox CLI.

This is an external provider for [madarco/agentbox](https://github.com/madarco/agentbox).
Its provider name is **`kubernetes`**. Each box has one StatefulSet, one persistent
volume claim, and one headless Service. The local CLI uses your kubeconfig and
`kubectl` for execution, terminal attachment, file transfer, and local port forwarding.

**Initial implementation:** uses provider SDK **4.6.0** and runtime assets from
AgentBox CLI **0.34.0**. No npm package or prebuilt image is published by this
repository yet. Build the plugin and runtime below. Infrastructure tests run on
an ephemeral kind cluster; live account login and hosted connectors require the
[manual acceptance test](docs/auth.md#account-and-connector-acceptance-test).

## Quick start

Requirements: Node.js 22.12+, AgentBox 0.34.0, `kubectl`, an existing reachable
cluster and namespace, and a StorageClass able to provision a `ReadWriteOnce`
PVC. Install your cluster's kubeconfig authentication plugin as usual. Docker
is needed to build the image; AgentBox's current guided account login also uses
local Docker.

```sh
npm ci
npm run build
npm install -g @madarco/agentbox@0.34.0
agentbox plugin add "$PWD"
```

Build the runtime and make it available to your cluster. Replace the example
registry with one you control:

```sh
docker build -f runtime/Dockerfile -t REGISTRY/agentbox-k8s-runtime:0.1.0 .
docker push REGISTRY/agentbox-k8s-runtime:0.1.0

node dist/cli.js configure \
  --context YOUR_CONTEXT \
  --namespace agentbox \
  --image REGISTRY/agentbox-k8s-runtime:0.1.0

agentbox doctor
```

The namespace must already exist. A cluster administrator can adapt
[examples/namespace-rbac.yaml](examples/namespace-rbac.yaml) to grant access.
For a private image, configure an existing namespace image-pull secret with
`--image-pull-secret NAME`.

A separate namespace for each developer is recommended. Automatic orphan pruning
is intentionally unsupported because shared namespace listings can include other
developers' boxes.

Sign in with the ordinary account flow, then launch the native terminal agent:

```sh
cd /path/to/your/project
agentbox claude login
agentbox claude --provider kubernetes

# Or use the normal ChatGPT account login for Codex:
agentbox codex login
agentbox codex --provider kubernetes
```

The plugin reuses AgentBox's account/configuration synchronization. Native
account state lives in the box's persistent home. The runtime is initially
agentless; AgentBox installs the selected agent on first use. Native installs
and npm-based installs use persistent paths so the binary survives Pod replacement.
See [account setup](docs/auth.md) for the login handoff and connector checks.

For a project default, use [examples/agentbox.yaml](examples/agentbox.yaml):

```yaml
box:
  provider: kubernetes
```

## What works

| Operation                            | Behavior                                                          |
| ------------------------------------ | ----------------------------------------------------------------- |
| Create, list, inspect, destroy       | Namespaced Kubernetes resources, labeled per box                  |
| Native terminal / shell              | `kubectl exec -it`, with AgentBox's tmux session handling         |
| File transfer and workspace sync     | Binary-safe streaming through `kubectl exec`                      |
| Web previews and the AgentBox bridge | Supervised localhost port-forward workers                         |
| Stop/start, pause/resume             | Scale to zero/one; retain files and account state                 |
| Pod replacement                      | Reuse the PVC and restart the existing control runtime            |
| CPU, memory and disk size            | Set at creation; CPU/memory requests and limits, PVC disk request |

Stopping or replacing a Pod terminates its running processes and tmux sessions.
Resume starts new processes from retained files; it is not memory suspension.
The runtime preserves `/home/vscode`, `/workspace`, AgentBox control state,
and its generated `agent.env` settings. Other files in `/run/agentbox` are cleared
at boot.
System packages installed into the writable container layer are lost on
replacement; bake them into the runtime image.

This provider does not implement checkpoints, live-memory snapshots, SSH,
VNC/browser desktops, Docker-in-Docker, public ingress, or a remotely hosted
dashboard. Preview URLs work on the computer running this provider. A normal
container Pod is not a VM; a compatible administrator-provided RuntimeClass
can be selected if the cluster has one.

## Configuration

`agentbox-k8s configure` is available after installing this package. From a
checkout, use `node dist/cli.js configure`. It stores configuration at
`~/.agentbox/kubernetes/config.json`; `--help` lists all flags. Each box records
its original context, namespace, kubeconfig paths, and API endpoint so a later
global context change cannot silently redirect operations.

| Environment variable                                                   | Setting                                              |
| ---------------------------------------------------------------------- | ---------------------------------------------------- |
| `AGENTBOX_K8S_CONTEXT`, `AGENTBOX_K8S_NAMESPACE`                       | Cluster context and existing namespace               |
| `AGENTBOX_K8S_IMAGE`                                                   | Runtime image accessible to cluster nodes            |
| `AGENTBOX_K8S_STORAGE_CLASS`                                           | StorageClass; omitted means cluster default          |
| `AGENTBOX_K8S_CPU`, `AGENTBOX_K8S_MEMORY_GIB`, `AGENTBOX_K8S_DISK_GIB` | New-box defaults: 2 CPU, 4 GiB memory, 20 GiB disk   |
| `AGENTBOX_K8S_RUNTIME_CLASS`                                           | Existing RuntimeClass name                           |
| `AGENTBOX_K8S_SERVICE_ACCOUNT`                                         | Existing Pod service account; token automount is off |
| `AGENTBOX_K8S_IMAGE_PULL_SECRET`                                       | Existing namespace image-pull secret                 |
| `AGENTBOX_K8S_KUBECTL`                                                 | kubectl executable                                   |
| `AGENTBOX_K8S_STARTUP_TIMEOUT_MS`, `AGENTBOX_K8S_COMMAND_TIMEOUT_MS`   | Readiness and command timeout                        |
| `AGENTBOX_K8S_CONFIG`                                                  | Alternative provider configuration file              |
| `KUBECONFIG`                                                           | Standard kubeconfig file or path list                |

For AKS, reuse a working `kubectl` context with `kubelogin` on PATH. Azure CLI
authentication can use the developer's existing `az login`; this plugin does
not create an AKS cluster or require an Azure management SDK. Detailed steps:
[docs/aks.md](docs/aks.md).

## Development and verification

Read the [development workflow](docs/development.md) for scoped checks, deslop, test review, and CI evidence.

```sh
npm ci
npm run check
npm run pack:check
```

Run the full integration suite in a disposable Linux runner or VM with Docker,
kind, kubectl, and fresh AgentBox state. It starts the actual AgentBox host relay;
the suite refuses to run alongside existing boxes or a running relay.

```sh
agentbox_test_cli="$(mktemp -d)"
npm install --prefix "$agentbox_test_cli" --no-audit --no-fund @madarco/agentbox@0.34.0
node "$agentbox_test_cli/node_modules/@madarco/agentbox/bin/agentbox.js" plugin add "$PWD" --yes

docker build -f runtime/Dockerfile -t agentbox-k8s-runtime:ci .
kind create cluster --name agentbox-ci --image kindest/node:v1.34.0 --wait 120s
kind load docker-image agentbox-k8s-runtime:ci --name agentbox-ci
AGENTBOX_CLI_RUNTIME_DIR="$agentbox_test_cli/node_modules/@madarco/agentbox/runtime" \
AGENTBOX_CLI_VERSION=0.34.0 \
AGENTBOX_K8S_INTEGRATION=1 \
AGENTBOX_K8S_CONTEXT=kind-agentbox-ci \
AGENTBOX_K8S_IMAGE=agentbox-k8s-runtime:ci \
  npm run test:integration
kind delete cluster --name agentbox-ci
rm -rf -- "$agentbox_test_cli"
```

The integration suite requires a localhost kind API endpoint and creates its
own temporary namespace. It checks real provisioning, both execution users,
byte-exact transfer, independent boxes, stopped-box discovery, retained files
and npm-installed binaries, retained `agent.env` with transient runtime cleanup,
authenticated bridge recovery after Pod deletion, and complete PVC cleanup.
It also creates a box through the full provider SDK with the packaged AgentBox
relay. It uses synthetic bridge tokens and no model account; live login and
hosted connector access remain manual acceptance checks.
The package check installs the packed artifact into an isolated directory and
checks its import and CLI entrypoint. CI additionally registers and lists the
packed plugin with the actual AgentBox 0.34.0 CLI in an ephemeral Docker container.

## License and upstream

This repository retains its **GPL-2.0-only** license. The runtime downloads a
small allowlist of AgentBox **MIT** runtime assets from a pinned, integrity-checked
npm tarball; the upstream notice is included in
[runtime/LICENSE.agentbox](runtime/LICENSE.agentbox) and the built image.
See [runtime/README.md](runtime/README.md) for the image contract and provenance.
