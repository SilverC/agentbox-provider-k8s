# Using an existing AKS cluster

This provider works through Kubernetes APIs and your local `kubectl`. It does
not provision or reconfigure an AKS cluster. An administrator must provide the
namespace, appropriate access, working persistent storage and a runtime image
the AKS nodes can pull.

Use one namespace per developer, with multiple boxes inside that namespace.
The CLI lifecycle is in [Create and manage boxes](../README.md#create-and-manage-boxes).

## Kata isolation

The provider already accepts `--runtime-class NAME` and writes that name to
`StatefulSet.spec.template.spec.runtimeClassName` in [manifests.ts](../src/manifests.ts).
With a working Kata runtime, each box's Pod runs inside a separate lightweight
VM with its own guest kernel. Its init and main containers belong to that Pod
sandbox. Execution still uses Kubernetes exec and local port forwarding; no SSH
server or Docker daemon is needed in the box. Configure `--forward-transport exec`
for the bridge and previews; [Kata forwarding](../README.md#forwarding-with-kata)
explains the guest-networking boundary and runtime requirements.

For AKS, start with the generally available `kata-vm-isolation` RuntimeClass.
Microsoft also documents `kata-vm-isolation-v2` as a separate preview; this guide
uses the GA path. An operator can add a Kata pool to an existing eligible cluster:

```sh
az aks nodepool add \
  --resource-group YOUR_RESOURCE_GROUP \
  --cluster-name YOUR_CLUSTER \
  --name agentkata \
  --os-sku AzureLinux \
  --workload-runtime KataVmIsolation \
  --node-vm-size Standard_D4ads_v6 \
  --node-count 2

kubectl --context YOUR_CONTEXT get runtimeclass kata-vm-isolation -o yaml
```

This is an operator-run example, not an action performed by the provider. Choose
an available generation-2 size with nested virtualization and enough allocatable
CPU/memory for the planned boxes plus Kata overhead. Microsoft's current GA
prerequisites include Azure Linux nodes, Kubernetes 1.27+ and Azure CLI 2.80+;
the selected AKS Kubernetes release must also remain supported. FIPS, Trusted
Launch and Arm64 node pools are not supported for this AKS feature.

Inspect the installed RuntimeClass's handler, scheduling and overhead. On a
mixed-runtime cluster, its scheduling must select compatible nodes. To reserve a
particular pool, an operator can provide a RuntimeClass with the appropriate
`scheduling.nodeSelector` and tolerations, preserving the installed handler and
overhead; select that class in the provider. The provider has no separate Pod
node-selector or toleration flags. Do not invent a handler name or remove Kata's
overhead to make scheduling succeed.

The main container already has CPU/memory requests and limits. Allow for guest
kernel/agent memory within the Pod VM and host runtime overhead in node capacity.
The runtime uses root for initialization and switches ordinary commands to
`vscode`; a cluster policy that requires non-root containers still rejects it.
Kata does not bypass admission policies.

Kata execution has not been tested by this repository's kind suite. Before
rollout, verify the runtime image, Azure Disk PVC and subPath mounts, interactive
exec, bridge/preview forwarding, stop/start and Pod replacement on the actual
Kata node pool. Changing local configuration affects newly created boxes; it
does not migrate an existing StatefulSet to Kata. The account acceptance test
remains a separate [live-account check](auth.md#account-and-connector-acceptance-test).

References: [AKS Pod sandboxing](https://learn.microsoft.com/en-us/azure/aks/use-pod-sandboxing),
[resource and runtime considerations](https://learn.microsoft.com/en-us/azure/aks/considerations-pod-sandboxing),
[RuntimeClass scheduling](https://kubernetes.io/docs/concepts/containers/runtime-class/#scheduling).

## Authenticate the local CLI

Use your organization's existing AKS login procedure. A common Azure CLI flow
is:

```sh
az login
az aks get-credentials --resource-group YOUR_RESOURCE_GROUP --name YOUR_CLUSTER
kubelogin convert-kubeconfig -l azurecli
kubectl --context YOUR_CONTEXT get namespace agentbox-alice
```

Run these against the intended account/subscription/context. `kubelogin` must
be installed on PATH. In Azure CLI mode it uses the signed-in Azure CLI context.
Other supported kubelogin modes can be used according to organization policy.
The provider delegates kubeconfig exec authentication to `kubectl`.

Microsoft reference:
https://learn.microsoft.com/en-us/azure/aks/kubelogin-authentication

## Configure the provider

Build the image in [runtime/README.md](../runtime/README.md), push it to your
registry, and ensure AKS can pull it. Then configure the existing namespace:

```sh
agentbox-k8s configure \
  --context YOUR_CONTEXT \
  --namespace agentbox-alice \
  --image YOUR_REGISTRY/agentbox-k8s-runtime:0.1.0 \
  --runtime-class kata-vm-isolation \
  --forward-transport exec
agentbox doctor
```

Set `--storage-class NAME` only when you need a specific existing StorageClass;
otherwise the cluster default applies. `--image-pull-secret NAME` selects an
existing secret in the namespace if the cluster needs one for your registry.

The [RBAC example](../examples/namespace-rbac.yaml) grants namespaced workload,
storage, exec and port-forward operations, plus read access to the selected
namespace. It must be adapted and applied by an administrator. It does not
grant permission to create a cluster, alter node pools or create shared storage
classes. From a source checkout, use `node dist/cli.js configure` instead of
`agentbox-k8s configure`. Doctor currently checks Kubernetes access and required
permissions; it does not validate RuntimeClass availability or run a Kata smoke
test.

## Developer separation

Assign Alice an existing namespace such as `agentbox-alice` and Bob
`agentbox-bob`. Bind each authenticated developer's Kubernetes identity only to
their own namespace, adapting every namespace/resource name and subject in the
[RBAC example](../examples/namespace-rbac.yaml). Each developer can create multiple
independent boxes there using ordinary AgentBox commands. A dashboard or custom
operator is not required.

The [kind suite](../test/integration/kind.test.ts) exercises the RBAC example with
two restricted identities. Each manages its own box, while cross-namespace list,
exec and deletion requests must be rejected.

| Boundary                                    | Mechanism                                                                    |
| ------------------------------------------- | ---------------------------------------------------------------------------- |
| Who may list, exec, change or delete boxes  | Per-developer namespace and Kubernetes RBAC                                  |
| Kernel and compute separation between boxes | Kata RuntimeClass on every box Pod                                           |
| Network separation                          | Enforced NetworkPolicy, with required DNS/provider/connector traffic allowed |
| Persistent files and account state          | Separate dynamically provisioned PVC per box                                 |
| Resource consumption                        | Per-namespace quotas and workload requests/limits                            |

Namespaces alone do not restrict network traffic. A compatible CNI must enforce
the policies. Operators should also enforce the required RuntimeClass and block
host access through admission policy, while permitting the image's root startup.
Otherwise a developer with workload-creation permission can submit a Pod template
that omits Kata or mounts host resources. Keep policy administration outside the
developer role. These organization policies are not installed by this provider.

The missing developer filter is a discovery issue in [backend.list](../src/backend.ts):
it selects all provider-managed StatefulSets in the configured namespace. Its
instance labels and UID checks prove resource identity, not the requesting
developer's ownership. Adding an owner label would narrow discovery in a shared
namespace, but the current Role still grants exec/update/delete throughout that
namespace. The namespace and RBAC boundary makes that access enforceable.

Ordinary `agentbox list` uses the local AgentBox service's tracked inventory; it
does not list every result from `backend.list`. The latter supports provider-wide
discovery, including upstream orphan logic. Automatic pruning stays disabled:
another developer's box in a shared namespace, or the same developer's box created
from a second laptop, can be absent from the current laptop's records. Absence
from those records is not permission to delete the box. Cross-laptop adoption
and inventory reconciliation are not implemented for this external provider.

Reference: [Kubernetes multi-tenancy](https://kubernetes.io/docs/concepts/security/multi-tenancy/).

## Storage and lifecycle

Each box requests one `ReadWriteOnce` PVC. AKS Azure Disk classes commonly use
`WaitForFirstConsumer`; the provider creates the consuming StatefulSet before
waiting for readiness so volume provisioning can follow the chosen node's
topology. CPU/memory availability, volume attachment limits, zones, quotas and
image pull permissions can all leave a Pod Pending; startup failures include
Pod/PVC state and recent events where permission allows.

Scaling to zero keeps the PVC and its storage allocation. Starting or replacing
the Pod reuses it. Destroy explicitly deletes the claim; whether the backing
disk is also removed depends on the PV/StorageClass reclaim policy. This is
not a disk backup or a memory snapshot feature.

Microsoft storage reference:
https://learn.microsoft.com/en-us/azure/aks/create-volume-azure-disk

Kubernetes persistence reference:
https://kubernetes.io/docs/concepts/storage/persistent-volumes/

## Network and runtime constraints

The laptop must reach the Kubernetes API and be able to use exec/port-forward
streams. Native agent processes need the same outbound connectivity to their
providers and hosted connectors that they require on an ordinary Linux host.
No public ingress or LoadBalancer is created.

The default runtime uses a root container identity to initialize the PVC and
enter the normal vscode user through sudo. It is not compatible with a policy
that forbids root containers as written. If you select `--runtime-class NAME`,
that existing class must support the image, writable PVCs, and exec. The selected
forwarding transport must also pass the bridge and preview checks.
Omitting the RuntimeClass uses the cluster's default runtime. Kata's Pod VM
isolation depends on the operator's installed runtime and policies above.

Local forward workers survive a CLI command exiting. A Pod replacement ends
the underlying Kubernetes forward; the next provider URL/attach operation
revalidates the Pod identity and creates a new worker. URLs bind to localhost,
so a hosted dashboard on another machine cannot use them.
