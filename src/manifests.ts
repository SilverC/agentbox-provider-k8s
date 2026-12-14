import type { CloudProvisionRequest } from '@madarco/agentbox-provider-sdk';
import {
  BOX_HOME,
  CONTAINER_NAME,
  INSTANCE_LABEL,
  MANAGED_BY,
  MANAGED_LABEL,
  type BoxIdentity,
  type ResolvedConfig,
} from './types.js';

export const DISPLAY_NAME_ANNOTATION = 'agentbox.dev/display-name';
export const DATA_VOLUME = 'box-data';
export const DATA_ROOT = '/var/lib/agentbox-data';
export const WEB_PORT = 8080;
export const BRIDGE_PORT = 8788;

export interface KubernetesObject {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    uid?: string;
    resourceVersion?: string;
    generation?: number;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    creationTimestamp?: string;
    deletionTimestamp?: string;
    ownerReferences?: Array<{ uid: string; kind?: string; name?: string; controller?: boolean }>;
  };
  spec?: Record<string, unknown>;
  status?: {
    phase?: string;
    readyReplicas?: number;
    replicas?: number;
    observedGeneration?: number;
    conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string }>;
    initContainerStatuses?: ContainerStatus[];
    containerStatuses?: ContainerStatus[];
  };
}

interface ContainerStatus {
  name?: string;
  ready?: boolean;
  state?: {
    waiting?: { reason?: string; message?: string };
    terminated?: { reason?: string; message?: string; exitCode?: number };
  };
}

export interface BoxManifests {
  pvc: KubernetesObject;
  service: KubernetesObject;
  statefulSet: KubernetesObject;
}

/** Reserve five characters for the PVC's -data suffix (Kubernetes DNS label <= 63). */
export function kubernetesName(name: string): string {
  const normalized = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (normalized || 'agentbox').slice(0, 58).replace(/-+$/g, '');
}

export function resourceNames(identity: BoxIdentity) {
  return {
    statefulSet: identity.name,
    service: identity.name,
    pvc: `${identity.name}-data`,
    pod: `${identity.name}-0`,
  };
}

export function managedLabels(identity: BoxIdentity): Record<string, string> {
  return { [MANAGED_LABEL]: MANAGED_BY, [INSTANCE_LABEL]: identity.instanceId };
}

function positive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
  return value;
}

export function requestedResources(config: ResolvedConfig, request: CloudProvisionRequest) {
  if (request.size !== undefined) {
    const match = /^([0-9]+(?:\.[0-9]+)?)-([0-9]+(?:\.[0-9]+)?)-([0-9]+)$/.exec(request.size);
    if (!match) {
      throw new Error('Kubernetes size must be <cpu>-<memoryGiB>-<diskGiB>, for example 2-4-20');
    }
    const cpu = positive(Number(match[1]), 'CPU');
    const memory = positive(Number(match[2]), 'Memory (GiB)');
    const disk = positive(Number(match[3]), 'Disk (GiB)');
    if (!Number.isSafeInteger(disk)) {
      throw new Error('Disk (GiB) must be a positive safe integer');
    }
    return { cpu, memory, disk };
  }
  const disk = positive(request.resources?.disk ?? config.diskGiB, 'Disk (GiB)');
  if (!Number.isSafeInteger(disk)) {
    throw new Error('Disk (GiB) must be a positive safe integer');
  }
  return {
    cpu: positive(request.resources?.cpu ?? config.cpu, 'CPU'),
    memory: positive(request.resources?.memory ?? config.memoryGiB, 'Memory (GiB)'),
    disk,
  };
}

/** Pure manifest construction. No namespace, cluster-wide, or shared resources are created. */
export function buildManifests(
  identity: BoxIdentity,
  config: ResolvedConfig,
  request: CloudProvisionRequest,
): BoxManifests {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/.test(identity.name)) {
    throw new Error('Box resource name must be a DNS label of at most 58 characters');
  }
  const names = resourceNames(identity);
  const labels = managedLabels(identity);
  const sizes = requestedResources(config, request);
  const image = request.image || config.image;
  if (!image?.trim()) {
    throw new Error('A Kubernetes runtime image is required');
  }
  const metadata = (name: string) => ({
    name,
    namespace: identity.namespace,
    labels: { ...labels },
    annotations: { [DISPLAY_NAME_ANNOTATION]: request.name },
  });
  const ports = [...new Set([WEB_PORT, BRIDGE_PORT, ...(request.exposePorts ?? [])])];
  for (const port of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid exposed port: ${port}`);
    }
  }
  const env = Object.entries(request.env ?? {}).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Invalid environment variable name: ${name}`);
    }
    if (typeof value !== 'string' || value.includes('\0')) {
      throw new Error(`Invalid value for environment variable ${name}`);
    }
    return { name, value };
  });
  const volumeMounts = [{ name: DATA_VOLUME, mountPath: DATA_ROOT }];
  const resources = { cpu: String(sizes.cpu), memory: `${sizes.memory}Gi` };
  const readyCommand = [
    'test -f /run/agentbox-k8s-ready',
    `sudo -n -u vscode -H bash -lc 'test -w ${BOX_HOME} && test -w /workspace && test -x /usr/local/bin/agentbox-ctl'`,
  ].join(' && ');

  return {
    pvc: {
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: metadata(names.pvc),
      spec: {
        accessModes: ['ReadWriteOnce'],
        resources: { requests: { storage: `${sizes.disk}Gi` } },
        ...(config.storageClass !== undefined ? { storageClassName: config.storageClass } : {}),
      },
    },
    service: {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: metadata(names.service),
      spec: {
        clusterIP: 'None',
        selector: { ...labels },
        ports: ports.map((port) => ({ name: `p${port}`, port, targetPort: port, protocol: 'TCP' })),
      },
    },
    statefulSet: {
      apiVersion: 'apps/v1',
      kind: 'StatefulSet',
      metadata: metadata(names.statefulSet),
      spec: {
        serviceName: names.service,
        replicas: 1,
        selector: { matchLabels: { ...labels } },
        template: {
          metadata: {
            labels: { ...labels },
            ...(config.podAnnotations ? { annotations: { ...config.podAnnotations } } : {}),
          },
          spec: {
            automountServiceAccountToken: false,
            terminationGracePeriodSeconds: 30,
            ...(config.runtimeClass ? { runtimeClassName: config.runtimeClass } : {}),
            ...(config.serviceAccount ? { serviceAccountName: config.serviceAccount } : {}),
            ...(config.imagePullSecret
              ? { imagePullSecrets: [{ name: config.imagePullSecret }] }
              : {}),
            initContainers: [
              {
                name: 'initialize-data',
                image,
                imagePullPolicy: 'IfNotPresent',
                securityContext: { runAsUser: 0, runAsGroup: 0 },
                command: [
                  'bash',
                  '-lc',
                  [
                    'set -eu',
                    `mkdir -p ${DATA_ROOT}/home ${DATA_ROOT}/workspace ${DATA_ROOT}/run`,
                    `chown "$(id -u vscode):$(id -g vscode)" ${DATA_ROOT}/home ${DATA_ROOT}/workspace ${DATA_ROOT}/run`,
                  ].join('; '),
                ],
                volumeMounts,
              },
            ],
            containers: [
              {
                name: CONTAINER_NAME,
                image,
                imagePullPolicy: 'IfNotPresent',
                securityContext: { runAsUser: 0, runAsGroup: 0 },
                env,
                resources: { requests: { ...resources }, limits: { ...resources } },
                ports: ports.map((containerPort) => ({ name: `p${containerPort}`, containerPort })),
                volumeMounts: [
                  ...volumeMounts,
                  { name: DATA_VOLUME, mountPath: BOX_HOME, subPath: 'home' },
                  { name: DATA_VOLUME, mountPath: '/workspace', subPath: 'workspace' },
                  { name: DATA_VOLUME, mountPath: '/run/agentbox', subPath: 'run' },
                ],
                readinessProbe: {
                  exec: { command: ['bash', '-lc', readyCommand] },
                  initialDelaySeconds: 1,
                  periodSeconds: 2,
                  timeoutSeconds: 3,
                  failureThreshold: 3,
                },
              },
            ],
            volumes: [{ name: DATA_VOLUME, persistentVolumeClaim: { claimName: names.pvc } }],
          },
        },
      },
    },
  };
}
