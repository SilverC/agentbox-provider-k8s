# Using an existing AKS cluster

This provider works through Kubernetes APIs and your local `kubectl`. It does
not provision or reconfigure an AKS cluster. An administrator must provide the
namespace, appropriate access, working persistent storage and a runtime image
the AKS nodes can pull.

A separate namespace for each developer is recommended. Automatic orphan pruning
is intentionally unsupported because shared namespace listings can include other
developers' boxes.

## Authenticate the local CLI

Use your organization's existing AKS login procedure. A common Azure CLI flow
is:

```sh
az login
az aks get-credentials --resource-group YOUR_RESOURCE_GROUP --name YOUR_CLUSTER
kubelogin convert-kubeconfig -l azurecli
kubectl --context YOUR_CONTEXT get namespace agentbox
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
  --namespace agentbox \
  --image YOUR_REGISTRY/agentbox-k8s-runtime:0.1.0
agentbox doctor
```

Set `--storage-class NAME` only when you need a specific existing StorageClass;
otherwise the cluster default applies. `--image-pull-secret NAME` selects an
existing secret in the namespace if the cluster needs one for your registry.

The [RBAC example](../examples/namespace-rbac.yaml) grants namespaced workload,
storage, exec and port-forward operations, plus read access to the selected
namespace. It must be adapted and applied by an administrator. It does not
grant permission to create a cluster, alter node pools or create shared storage
classes.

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
that existing class must support the image, writable PVCs, exec and forwarding.
A regular Pod shares the node kernel; this provider does not create a separate
VM or promise microVM isolation.

Local forward workers survive a CLI command exiting. A Pod replacement ends
the underlying Kubernetes forward; the next provider URL/attach operation
revalidates the Pod identity and creates a new worker. URLs bind to localhost,
so a hosted dashboard on another machine cannot use them.
