# agentbox-provider-k8s

Run native Claude Code and Codex in persistent workspaces
on an existing Kubernetes cluster, including AKS, from the local AgentBox CLI.

This is an external provider for [madarco/agentbox](https://github.com/madarco/agentbox).
Its provider name is **`kubernetes`**. Each box has one StatefulSet, one persistent
volume claim, and one headless Service. The local CLI uses your kubeconfig and
`kubectl` for execution, terminal attachment, file transfer, and local port forwarding.

**Initial implementation:** uses provider SDK **4.6.0** with a pinned
[native-account wiring repair](docs/auth.md#sdk-account-module-wiring), and runtime
assets from AgentBox CLI **0.34.0**. No npm package or prebuilt image is published
by this repository yet. Build the plugin and runtime below. Infrastructure and
synthetic credential-transfer tests run on an ephemeral kind cluster. A
[DigitalOcean K3s/Kata run](https://github.com/SilverC/agentbox-provider-k8s/pull/4)
passed native installation, lifecycle, exec forwarding, and developer isolation.
AKS execution, live account login and hosted connectors still require acceptance
testing.

## Quick start

Requirements: Node.js 22.12+, AgentBox 0.34.0, `kubectl`, an existing reachable
cluster and developer namespace, and a StorageClass able to provision a
`ReadWriteOnce` PVC. The example below selects AKS's existing Kata RuntimeClass;
follow the [AKS setup](docs/aks.md#kata-isolation) first, or use the class installed
on your cluster. Install your cluster's kubeconfig authentication plugin as usual. Docker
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
  --namespace agentbox-alice \
  --image REGISTRY/agentbox-k8s-runtime:0.1.0 \
  --runtime-class kata-vm-isolation \
  --forward-transport exec

agentbox doctor
```

The namespace must already exist. A cluster administrator can adapt
[examples/namespace-rbac.yaml](examples/namespace-rbac.yaml) to grant access.
For a private image, configure an existing namespace image-pull secret with
`--image-pull-secret NAME`.

A separate namespace with scoped RBAC for each developer supplies the management
boundary; see [developer separation](docs/aks.md#developer-separation). Automatic
orphan pruning remains unsupported, including when one developer uses multiple
laptops with different local box records.

## Create and manage boxes

These commands are verified against AgentBox **0.34.0** source. The integration
suite checks native credential transfer with synthetic accounts; live login and
connector access require the [account acceptance test](docs/auth.md#account-and-connector-acceptance-test).

From the project directory, sign in locally and create two independent boxes:

```sh
cd /path/to/your/project
agentbox claude login
agentbox codex login

agentbox claude --provider kubernetes --name work-claude \
  --size 2-4-20 --no-portless --no-attach
agentbox codex --provider kubernetes --name work-codex \
  --size 2-4-20 --no-portless --no-attach

agentbox list
agentbox list --global

agentbox claude attach work-claude --inline
# After returning to your local terminal:
agentbox codex attach work-codex --inline
```

The `claude` and `codex` creation commands each create a box and install/start the
selected agent. `--no-attach` leaves its session in the background; `--inline`
attaches in the current terminal. `--no-portless` disables the optional local
Portless proxy. `--size 2-4-20` requests 2 CPU, 4 GiB memory and a 20 GiB PVC.
Use another `--name` to create another independent box, including a second box
for the same agent. There is no `--new` creation flag in this version.

The normal lifecycle uses the same box name:

```sh
agentbox shell work-claude
agentbox shell work-codex -- pwd
agentbox stop work-claude
agentbox start work-claude
agentbox claude attach work-claude --inline
```

Stop/start retains the PVC and account files already present, but restarts
processes. To remove a box **and its PVC**, run `agentbox destroy work-claude`
and confirm. Terminal detachment alone does not delete or stop the box.

For a deliberately agentless box, use:

```sh
agentbox create --provider kubernetes --name work-shell \
  --size 2-4-20 --no-portless
agentbox shell work-shell
```

`create` has no `--agents` option in 0.34.0. It does not install or seed a selected
agent; following it with `claude attach` is not a substitute for the agent-specific
creation flow. Use `agentbox claude attach NAME` to return to an existing Claude
box: the positional arguments of bare `agentbox claude` are agent arguments.

`agentbox list` shows records tracked by the local AgentBox service, scoped to the
current project; `--global` includes its other projects. It does not adopt every
box in a namespace or synchronize inventories between laptops.

Native installs and account files already present use persistent paths so they
survive Pod replacement. See [account setup](docs/auth.md) for the handoff and
connector checks. Upstream command definitions:
[agent commands](https://github.com/madarco/agentbox/blob/fbaa124a1534f1f2e00697a3e575ac5f3329c27d/apps/cli/src/agents/command/options.ts),
[create](https://github.com/madarco/agentbox/blob/fbaa124a1534f1f2e00697a3e575ac5f3329c27d/apps/cli/src/commands/create.ts),
[list](https://github.com/madarco/agentbox/blob/fbaa124a1534f1f2e00697a3e575ac5f3329c27d/apps/cli/src/commands/list.ts).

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
dashboard. Preview URLs work on the computer running this provider. A Kata
RuntimeClass supplies a separate Pod VM when installed on the cluster. Omitting
`runtimeClass` uses the cluster's default runtime. The provider neither installs
Kata nor upgrades existing boxes when its configuration changes.

## Configuration

`agentbox-k8s configure` is available after installing this package. From a
checkout, use `node dist/cli.js configure`. It stores configuration at
`~/.agentbox/kubernetes/config.json`; `--help` lists all flags. Each box records
its original context, namespace, kubeconfig paths, and API endpoint so a later
global context change cannot silently redirect operations.

Use repeated `--pod-annotation KEY=VALUE` flags when your cluster requires Pod
metadata, for example to select an administrator-provided Multus primary network:

```sh
agentbox-k8s configure \
  --pod-annotation v1.multus-cni.io/default-network=agentbox-kata-primary \
  --pod-annotation example.com/purpose=development
```

These flags replace the saved `podAnnotations` map; omitting them preserves it.
For a repeated key, the last value wins. Values may be empty or contain `=`.
Set `"podAnnotations": {}` in the configuration file to clear the map. Keys must
be valid Kubernetes annotation names, values must be strings, and their combined
UTF-8 size, including keys, must not exceed 256 KiB. There is no environment
variable for this setting.

Annotations apply only to the Pod template of newly created boxes. They do not
replace provider-managed labels or annotate the Service, PVC, or StatefulSet
itself. The network and its admission policy must already exist; configuring an
annotation does not install cluster components or change an existing box.

| Environment variable                                                   | Setting                                              |
| ---------------------------------------------------------------------- | ---------------------------------------------------- |
| `AGENTBOX_K8S_CONTEXT`, `AGENTBOX_K8S_NAMESPACE`                       | Cluster context and existing namespace               |
| `AGENTBOX_K8S_IMAGE`                                                   | Runtime image accessible to cluster nodes            |
| `AGENTBOX_K8S_STORAGE_CLASS`                                           | StorageClass; omitted means cluster default          |
| `AGENTBOX_K8S_CPU`, `AGENTBOX_K8S_MEMORY_GIB`, `AGENTBOX_K8S_DISK_GIB` | New-box defaults: 2 CPU, 4 GiB memory, 20 GiB disk   |
| `AGENTBOX_K8S_RUNTIME_CLASS`                                           | Existing RuntimeClass name                           |
| `AGENTBOX_K8S_FORWARD_TRANSPORT`                                       | `kubectl` (default) or `exec` for guest networking   |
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

### Forwarding with Kata

Use `--forward-transport exec` with Kata. Ordinary `kubectl port-forward` connects
inside the host-side network namespace, which cannot reach guest-local listeners
with Kata's default networking. Kata documents only limited native forwarding
support in its [upstream issue](https://github.com/kata-containers/kata-containers/issues/1693).

Exec forwarding keeps the local URL on `127.0.0.1`. Each TCP connection runs an
unprivileged Python relay in the selected box through `kubectl exec`, including
for services bound only to guest localhost. It uses the existing developer
kubeconfig and exec permissions. Python is already included in the runtime
image; custom images must retain it. The worker validates box and Pod identity,
authenticates its control requests, and cleans up its owned connections on stop.

The default remains `kubectl`; transport selection is explicit. This setting
does not publish a Service, open a public port, or change cluster network policy.

## Development and verification

Read the [development workflow](docs/development.md) for scoped checks, deslop, test review, and CI evidence.

```sh
npm ci
npm run check
npm run pack:check
```

Run the full integration suite in a disposable Linux runner or VM with Docker,
kind, kubectl, and fresh AgentBox state. It starts the actual AgentBox host relay;
the suite refuses to run alongside existing boxes or a running relay. The separate
native-install test also needs access to public Claude/Codex download hosts.

```sh
agentbox_test_cli="$(mktemp -d)"
npm install --prefix "$agentbox_test_cli" --no-audit --no-fund @madarco/agentbox@0.34.0
node "$agentbox_test_cli/node_modules/@madarco/agentbox/bin/agentbox.js" plugin add "$PWD" --yes

bash scripts/check-build-context.sh
docker build -f runtime/Dockerfile -t agentbox-k8s-runtime:ci .
kind create cluster --name agentbox-ci --image kindest/node:v1.34.0 --wait 120s
kind load docker-image agentbox-k8s-runtime:ci --name agentbox-ci
export AGENTBOX_CLI_RUNTIME_DIR="$agentbox_test_cli/node_modules/@madarco/agentbox/runtime"
export AGENTBOX_CLI_VERSION=0.34.0
export AGENTBOX_K8S_CONTEXT=kind-agentbox-ci
export AGENTBOX_K8S_IMAGE=agentbox-k8s-runtime:ci
AGENTBOX_K8S_INTEGRATION=1 npm run test:integration
AGENTBOX_K8S_NATIVE_INSTALL=1 node --import tsx --test test/integration/native-install.test.ts
kind delete cluster --name agentbox-ci
rm -rf -- "$agentbox_test_cli"
```

The integration suite requires a localhost kind API endpoint and creates its
own temporary namespace. It checks real provisioning, both execution users,
byte-exact transfer, independent boxes, stopped-box discovery, retained files
and npm-installed binaries, retained `agent.env` with transient runtime cleanup,
authenticated bridge recovery after Pod deletion, and complete PVC cleanup.
It also creates a box through the full provider SDK with the packaged AgentBox
relay and preinstalled offline Claude/Codex fixtures. Synthetic account files
must reach the native credential paths with private ownership/permissions before
first launch and remain present after stop/start. The fixture binaries prevent
the SDK's first-install credential fallback from masking a missing cloud stager.
No model account is used; live login, hosted connectors and credential renewal
remain manual acceptance checks.
The separately opted-in native-install test then runs the real SDK installers
in a clean box, verifies both CLI versions and persistent binary locations, and
checks that stop/start preserves them on the same PVC. Run the two suites
sequentially because both use the SDK's ordinary host state.
The package check installs the packed artifact into an isolated directory and
checks its import and CLI entrypoint. CI additionally registers and lists the
packed plugin with the actual AgentBox 0.34.0 CLI in an ephemeral Docker container.

## License and upstream

This provider is licensed under **GPL-3.0-only**. The runtime downloads a
small allowlist of AgentBox **MIT** runtime assets from a pinned, integrity-checked
npm tarball; the upstream notice is included in
[runtime/LICENSE.agentbox](runtime/LICENSE.agentbox) and the built image.
See [runtime/README.md](runtime/README.md) for the image contract and provenance.
