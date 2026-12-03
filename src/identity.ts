import { randomUUID } from 'node:crypto';
import type { BoxIdentity, KubeTarget, KubectlRunner, ResolvedConfig } from './types.js';
import { INSTANCE_LABEL, MANAGED_BY, MANAGED_LABEL } from './types.js';

const PREFIX = 'k8s:v1:';
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// These control characters are deliberately rejected in saved context names.
// eslint-disable-next-line no-control-regex
const CONTEXT_CONTROL_CHARACTER = /[\x00-\x1f]/;

export function createIdentity(config: ResolvedConfig, boxName: string): BoxIdentity {
  const instanceId = randomUUID();
  const slug =
    boxName
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 38)
      .replace(/-+$/g, '') || 'box';
  return {
    version: 1,
    context: config.context,
    namespace: config.namespace,
    kubeconfig: config.kubeconfig,
    server: config.server,
    name: `abx-${slug}-${instanceId.slice(0, 8)}`,
    instanceId,
  };
}

export function encodeIdentity(identity: BoxIdentity): string {
  validateIdentity(identity);
  return PREFIX + Buffer.from(JSON.stringify(identity)).toString('base64url');
}

export function decodeIdentity(sandboxId: string): BoxIdentity {
  if (!sandboxId.startsWith(PREFIX) || sandboxId.length > 32_768) {
    throw new Error('Invalid Kubernetes sandbox ID');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(sandboxId.slice(PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw new Error('Invalid Kubernetes sandbox ID');
  }
  validateIdentity(decoded);
  return decoded;
}

function validateIdentity(value: unknown): asserts value is BoxIdentity {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid Kubernetes sandbox identity');
  }
  const v = value as Record<string, unknown>;
  if (
    v.version !== 1 ||
    typeof v.context !== 'string' ||
    !v.context ||
    CONTEXT_CONTROL_CHARACTER.test(v.context) ||
    typeof v.kubeconfig !== 'string' ||
    !v.kubeconfig ||
    v.kubeconfig.includes('\0') ||
    /[\r\n]/.test(v.kubeconfig) ||
    typeof v.namespace !== 'string' ||
    !DNS_LABEL.test(v.namespace) ||
    typeof v.name !== 'string' ||
    !DNS_LABEL.test(v.name) ||
    v.name.length > 54 ||
    typeof v.instanceId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v.instanceId) ||
    typeof v.server !== 'string' ||
    !/^https?:\/\/[^\s]+$/.test(v.server)
  ) {
    throw new Error('Invalid Kubernetes sandbox identity');
  }
}

export async function assertCluster(runner: KubectlRunner, target: KubeTarget): Promise<void> {
  const view = await runner.json<{
    clusters?: Array<{ cluster?: { server?: string } }>;
    contexts?: Array<{ name?: string }>;
  }>(['config', 'view', '--minify', '-o', 'json'], target);
  if (
    view.clusters?.[0]?.cluster?.server !== target.server ||
    view.contexts?.[0]?.name !== target.context
  ) {
    throw new Error(
      `Kubeconfig context ${JSON.stringify(target.context)} no longer points to this box's saved cluster. Restore the original context before operating on the box.`,
    );
  }
}

export function assertManaged(resource: unknown, identity: BoxIdentity): void {
  const r = resource as {
    metadata?: { name?: string; namespace?: string; labels?: Record<string, string> };
  } | null;
  if (
    r?.metadata?.labels?.[MANAGED_LABEL] !== MANAGED_BY ||
    r.metadata.labels[INSTANCE_LABEL] !== identity.instanceId ||
    (r.metadata.namespace !== undefined && r.metadata.namespace !== identity.namespace)
  ) {
    throw new Error(`Refusing to modify a Kubernetes resource not owned by box ${identity.name}`);
  }
}

/** Shared guard for terminal and port-forward transports before they address a named Pod. */
export function assertRunningPod(statefulSet: unknown, pod: unknown, target: BoxIdentity): void {
  assertManaged(statefulSet, target);
  assertManaged(pod, target);
  type ObjectShape = {
    metadata: {
      name?: string;
      namespace?: string;
      uid?: string;
      deletionTimestamp?: string;
      ownerReferences?: Array<{ uid?: string; kind?: string; controller?: boolean }>;
    };
    spec?: { replicas?: number };
    status?: { phase?: string; conditions?: Array<{ type?: string; status?: string }> };
  };
  const sts = statefulSet as ObjectShape;
  const current = pod as ObjectShape;
  if (
    sts.metadata.name !== target.name ||
    sts.metadata.namespace !== target.namespace ||
    current.metadata.name !== `${target.name}-0` ||
    current.metadata.namespace !== target.namespace
  ) {
    throw new Error('Kubernetes returned a workload outside the saved box identity');
  }
  if (sts.spec?.replicas === 0) {
    throw new Error(`Box ${target.name} is stopped; start it first`);
  }
  if (sts.metadata.deletionTimestamp || current.metadata.deletionTimestamp) {
    throw new Error(`Box ${target.name} is being replaced or deleted`);
  }
  if (
    !sts.metadata.uid ||
    !current.metadata.uid ||
    !current.metadata.ownerReferences?.some(
      (owner) =>
        owner.uid === sts.metadata.uid && owner.kind === 'StatefulSet' && owner.controller === true,
    )
  ) {
    throw new Error(`Pod ${current.metadata.name} does not belong to this box's StatefulSet`);
  }
  if (
    current.status?.phase !== 'Running' ||
    !current.status.conditions?.some((c) => c.type === 'Ready' && c.status === 'True')
  ) {
    throw new Error(`Box ${target.name} has no ready Pod; start or recover it before attaching`);
  }
}
