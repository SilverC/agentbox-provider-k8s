import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  CloudBackend,
  CloudExecOptions,
  CloudHandle,
  CloudProvisionRequest,
  CloudSandboxSummary,
  CloudState,
} from '@madarco/agentbox-provider-sdk';
import {
  assertCluster,
  assertManaged,
  assertRunningPod,
  createIdentity,
  decodeIdentity,
  encodeIdentity,
} from './identity.js';
import {
  buildManifests,
  DISPLAY_NAME_ANNOTATION,
  kubernetesName,
  requestedResources,
  resourceNames,
  WEB_PORT,
  type KubernetesObject,
} from './manifests.js';
import { renderExecCommand, shellQuote } from './shell.js';
import {
  CONTAINER_NAME,
  INSTANCE_LABEL,
  MANAGED_BY,
  MANAGED_LABEL,
  PROVIDER_NAME,
  type BoxIdentity,
  type ConfigResolver,
  type ForwardManager,
  type KubectlRunner,
} from './types.js';

export interface KubernetesBackendOptions {
  runner: KubectlRunner;
  resolveConfig: ConfigResolver;
  forwards: ForwardManager;
}

export interface KubernetesBackend extends CloudBackend {
  /** Revalidate the pinned cluster, controller and current Pod before attach. */
  resolveRunningBox(handle: CloudHandle): Promise<{ identity: BoxIdentity; pod: KubernetesObject }>;
}

type ResourceType = 'statefulset' | 'service' | 'pvc' | 'pod';
const resourceTypeByKind: Record<string, ResourceType> = {
  StatefulSet: 'statefulset',
  Service: 'service',
  PersistentVolumeClaim: 'pvc',
  Pod: 'pod',
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function objectUid(resource: KubernetesObject): string {
  const uid = resource.metadata.uid;
  if (!uid) {
    throw new Error(
      `${resource.kind}/${resource.metadata.name} has no UID; refusing an unsafe operation`,
    );
  }
  return uid;
}

function desiredState(resource: KubernetesObject): CloudState {
  // CloudState has no Pending/Starting state. Readiness is enforced separately
  // by provision/start/exec, never confused with an intentionally stopped box.
  return resource.spec?.replicas === 0 ? 'stopped' : 'running';
}

function checkedPath(value: string): string {
  if (!value || value.includes('\0')) {
    throw new Error('A non-empty file path without NUL bytes is required');
  }
  return value;
}

function notFound(stderr: string): boolean {
  // Do not mistake a forbidden context, expired login or transport failure for absence.
  return /(?:^|\n)Error from server \(NotFound\):/.test(stderr);
}

export function createKubernetesBackend({
  runner,
  resolveConfig,
  forwards,
}: KubernetesBackendOptions): KubernetesBackend {
  async function targetFor(handle: CloudHandle): Promise<BoxIdentity> {
    const identity = decodeIdentity(handle.sandboxId);
    await assertCluster(runner, identity);
    return identity;
  }

  async function readResource(
    identity: BoxIdentity,
    type: ResourceType,
    name: string,
  ): Promise<KubernetesObject | null> {
    const result = await runner.run(
      ['get', type, name, '--ignore-not-found', '-o', 'json'],
      identity,
    );
    if (!result.stdout.trim()) {
      return null;
    }
    let value: unknown;
    try {
      value = JSON.parse(result.stdout);
    } catch {
      throw new Error(`Kubernetes returned invalid JSON for ${type}/${name}`);
    }
    if (!value || typeof value !== 'object' || !('metadata' in value)) {
      throw new Error(`Kubernetes returned an invalid object for ${type}/${name}`);
    }
    const resource = value as KubernetesObject;
    if (resource.metadata?.name !== name || resource.metadata?.namespace !== identity.namespace) {
      throw new Error(`Kubernetes returned an unexpected resource for ${type}/${name}`);
    }
    return resource;
  }

  async function ownedResource(
    identity: BoxIdentity,
    type: ResourceType,
    name: string,
  ): Promise<KubernetesObject | null> {
    const resource = await readResource(identity, type, name);
    if (resource) {
      assertManaged(resource, identity);
    }
    return resource;
  }

  async function controller(identity: BoxIdentity): Promise<KubernetesObject> {
    const resource = await ownedResource(identity, 'statefulset', identity.name);
    if (!resource) {
      throw new Error(`Kubernetes box ${identity.name} is missing`);
    }
    if (resource.metadata.deletionTimestamp) {
      throw new Error(`Kubernetes box ${identity.name} is being deleted`);
    }
    return resource;
  }

  async function ownedPod(
    identity: BoxIdentity,
    statefulSet: KubernetesObject,
  ): Promise<KubernetesObject | null> {
    const pod = await ownedResource(identity, 'pod', resourceNames(identity).pod);
    if (
      pod &&
      !pod.metadata.ownerReferences?.some(
        (owner) =>
          owner.uid === objectUid(statefulSet) &&
          owner.kind === 'StatefulSet' &&
          owner.controller === true,
      )
    ) {
      throw new Error(`Pod ${pod.metadata.name} does not belong to this box's StatefulSet`);
    }
    return pod;
  }

  async function runningBox(handle: CloudHandle) {
    const identity = await targetFor(handle);
    const statefulSet = await controller(identity);
    if (desiredState(statefulSet) === 'stopped') {
      throw new Error(`Box ${identity.name} is stopped; start it first`);
    }
    const pod = await ownedPod(identity, statefulSet);
    if (!pod) {
      throw new Error(
        `Box ${identity.name} has no ready Pod; use start/recover and inspect Kubernetes scheduling or image errors`,
      );
    }
    assertRunningPod(statefulSet, pod, identity);
    return { identity, pod };
  }

  function execArgs(pod: KubernetesObject, command: string[], interactiveInput = false): string[] {
    return [
      'exec',
      ...(interactiveInput ? ['-i'] : []),
      pod.metadata.name,
      '-c',
      CONTAINER_NAME,
      '--',
      ...command,
    ];
  }

  async function diagnostics(identity: BoxIdentity): Promise<string> {
    const details: string[] = [];
    try {
      const pod = await ownedResource(identity, 'pod', resourceNames(identity).pod);
      if (pod) {
        details.push(`Pod phase: ${pod.status?.phase ?? 'unknown'}`);
        for (const condition of pod.status?.conditions ?? []) {
          if (condition.status === 'False' && (condition.reason || condition.message)) {
            details.push(
              `${condition.type}: ${condition.reason ?? ''} ${condition.message ?? ''}`.trim(),
            );
          }
        }
        for (const container of [
          ...(pod.status?.initContainerStatuses ?? []),
          ...(pod.status?.containerStatuses ?? []),
        ]) {
          const state = container.state?.waiting ?? container.state?.terminated;
          if (state) {
            details.push(
              `${container.name ?? 'container'}: ${state.reason ?? ''} ${state.message ?? ''}`.trim(),
            );
          }
        }
      } else {
        details.push('Pod has not been created');
      }
      const pvc = await ownedResource(identity, 'pvc', resourceNames(identity).pvc);
      details.push(`PVC phase: ${pvc?.status?.phase ?? (pvc ? 'unknown' : 'missing')}`);
      const events = await runner.json<{ items: Array<{ reason?: string; message?: string }> }>(
        [
          'get',
          'events',
          '--field-selector',
          `involvedObject.name=${resourceNames(identity).pod}`,
          '--sort-by=.lastTimestamp',
          '-o',
          'json',
        ],
        identity,
        { timeoutMs: 10_000, maxOutputBytes: 128 * 1024 },
      );
      for (const event of events.items.slice(-5)) {
        details.push(`${event.reason ?? 'Event'}: ${event.message ?? ''}`);
      }
    } catch (error) {
      details.push(`Additional diagnostics unavailable: ${message(error)}`);
    }
    return details.join('\n').slice(0, 6000);
  }

  async function waitReady(identity: BoxIdentity, uid: string, timeoutMs: number): Promise<void> {
    try {
      await runner.run(
        [
          'rollout',
          'status',
          `statefulset/${identity.name}`,
          `--timeout=${Math.ceil(timeoutMs / 1000)}s`,
        ],
        identity,
        { timeoutMs: timeoutMs + 5000 },
      );
      const current = await controller(identity);
      if (objectUid(current) !== uid) {
        throw new Error('The StatefulSet was replaced while waiting for readiness');
      }
      const pod = await ownedPod(identity, current);
      if (!pod) {
        throw new Error('StatefulSet rollout returned before a ready Pod was available');
      }
      assertRunningPod(current, pod, identity);
    } catch (error) {
      throw new Error(
        `Box ${identity.name} did not become ready: ${message(error)}\n${await diagnostics(identity)}`,
        { cause: error },
      );
    }
  }

  async function waitAbsent(
    identity: BoxIdentity,
    type: ResourceType,
    name: string,
    timeoutMs: number,
    expectedUid?: string,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const resource = await ownedResource(identity, type, name);
      if (!resource) {
        return;
      }
      if (expectedUid && objectUid(resource) !== expectedUid) {
        throw new Error(
          `${type}/${name} was replaced while waiting for deletion; refusing to continue`,
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for ${type}/${name} to terminate; its persistent data has been retained`,
        );
      }
      await delay(Math.min(250, Math.max(1, deadline - Date.now())));
    }
  }

  async function deleteResource(
    identity: BoxIdentity,
    resource: KubernetesObject,
    retry = 0,
  ): Promise<void> {
    assertManaged(resource, identity);
    const uid = objectUid(resource);
    const type = resourceTypeByKind[resource.kind];
    if (!type || type === 'pod') {
      throw new Error(`Refusing to delete unsupported resource kind ${resource.kind}`);
    }
    const prefix = type === 'statefulset' ? '/apis/apps/v1' : '/api/v1';
    const plural = {
      statefulset: 'statefulsets',
      service: 'services',
      pvc: 'persistentvolumeclaims',
    }[type];
    const path = `${prefix}/namespaces/${encodeURIComponent(identity.namespace)}/${plural}/${encodeURIComponent(resource.metadata.name)}`;
    const result = await runner.run(['delete', '--raw', path, '-f', '-'], identity, {
      input: JSON.stringify({
        apiVersion: 'v1',
        kind: 'DeleteOptions',
        propagationPolicy: 'Foreground',
        preconditions: {
          uid,
          ...(resource.metadata.resourceVersion
            ? { resourceVersion: resource.metadata.resourceVersion }
            : {}),
        },
      }),
      allowFailure: true,
    });
    if (result.exitCode === 0 || notFound(result.stderr)) {
      return;
    }
    if (/\(Conflict\)/.test(result.stderr) && retry < 2) {
      const current = await ownedResource(identity, type, resource.metadata.name);
      if (!current) {
        return;
      }
      if (objectUid(current) !== uid) {
        throw new Error(`${type}/${resource.metadata.name} was replaced; refusing to delete it`);
      }
      return deleteResource(identity, current, retry + 1);
    }
    throw new Error(
      `Could not delete ${type}/${resource.metadata.name}: ${(result.stderr || result.stdout).trim().slice(0, 1500)}`,
    );
  }

  async function patchReplicas(identity: BoxIdentity, resource: KubernetesObject, replicas: 0 | 1) {
    const escapePointer = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
    await runner.run(
      [
        'patch',
        'statefulset',
        identity.name,
        '--type=json',
        '-p',
        JSON.stringify([
          { op: 'test', path: '/metadata/uid', value: objectUid(resource) },
          {
            op: 'test',
            path: `/metadata/labels/${escapePointer(MANAGED_LABEL)}`,
            value: MANAGED_BY,
          },
          {
            op: 'test',
            path: `/metadata/labels/${escapePointer(INSTANCE_LABEL)}`,
            value: identity.instanceId,
          },
          { op: 'replace', path: '/spec/replicas', value: replicas },
        ]),
      ],
      identity,
    );
  }

  async function start(handle: CloudHandle): Promise<void> {
    const identity = await targetFor(handle);
    const config = await resolveConfig(identity);
    const statefulSet = await controller(identity);
    await ownedPod(identity, statefulSet);
    for (const [type, name] of [
      ['pvc', resourceNames(identity).pvc],
      ['service', identity.name],
    ] as const) {
      if (!(await ownedResource(identity, type, name))) {
        throw new Error(`Cannot start ${identity.name}: ${type}/${name} is missing`);
      }
    }
    await patchReplicas(identity, statefulSet, 1);
    await waitReady(identity, objectUid(statefulSet), config.startupTimeoutMs);
  }

  async function stop(handle: CloudHandle): Promise<void> {
    const identity = await targetFor(handle);
    const config = await resolveConfig(identity);
    const statefulSet = await controller(identity);
    const pod = await ownedPod(identity, statefulSet);
    await forwards.stop(identity);
    await patchReplicas(identity, statefulSet, 0);
    await waitAbsent(
      identity,
      'pod',
      resourceNames(identity).pod,
      config.startupTimeoutMs,
      pod?.metadata.uid,
    );
  }

  const backend: KubernetesBackend = {
    name: PROVIDER_NAME,
    webProxyPort: WEB_PORT,
    stageFilesAsRoot: true,
    seedsAgentStaticAtCreate: true,

    async provision(request: CloudProvisionRequest): Promise<CloudHandle> {
      if (request.snapshot) {
        throw new Error('Kubernetes checkpoint restore is not supported');
      }
      if (request.volumes?.length) {
        throw new Error(
          'Shared provider credential volumes are not supported; each Kubernetes box has its own persistent home',
        );
      }
      const config = await resolveConfig();
      const identity = createIdentity(config, kubernetesName(request.name));
      await assertCluster(runner, identity);
      const manifests = buildManifests(identity, config, request);
      const attempted: KubernetesObject[] = [];
      try {
        let statefulSet: KubernetesObject | undefined;
        for (const resource of [manifests.pvc, manifests.service, manifests.statefulSet]) {
          attempted.push(resource);
          request.onLog?.(`Creating ${resource.kind}/${resource.metadata.name}`);
          const created = await runner.json<KubernetesObject>(
            ['create', '-f', '-', '-o', 'json'],
            identity,
            {
              input: JSON.stringify(resource),
              timeoutMs: config.commandTimeoutMs,
            },
          );
          assertManaged(created, identity);
          if (resource.kind === 'StatefulSet') {
            statefulSet = created;
          }
        }
        if (!statefulSet) {
          throw new Error('StatefulSet was not created');
        }
        request.onLog?.(`Waiting for ${identity.name} to become ready`);
        await waitReady(identity, objectUid(statefulSet), config.startupTimeoutMs);
        return {
          sandboxId: encodeIdentity(identity),
          resources: requestedResources(config, request),
        };
      } catch (error) {
        const failures: string[] = [];
        let controllerRemoved = true;
        for (const attemptedResource of attempted.reverse()) {
          const type = resourceTypeByKind[attemptedResource.kind];
          if (!type) {
            continue;
          }
          if (type === 'pvc' && !controllerRemoved) {
            failures.push(
              `Retained ${attemptedResource.metadata.name} because its controller could not be removed`,
            );
            continue;
          }
          try {
            const current = await readResource(identity, type, attemptedResource.metadata.name);
            if (!current) {
              continue;
            }
            // A name collision may have caused create to fail. Never touch that pre-existing object.
            if (
              current.metadata.labels?.[MANAGED_LABEL] !== MANAGED_BY ||
              current.metadata.labels?.[INSTANCE_LABEL] !== identity.instanceId
            ) {
              continue;
            }
            await deleteResource(identity, current);
            await waitAbsent(
              identity,
              type,
              current.metadata.name,
              config.startupTimeoutMs,
              objectUid(current),
            );
          } catch (cleanupError) {
            if (type === 'statefulset') {
              controllerRemoved = false;
            }
            failures.push(message(cleanupError));
          }
        }
        if (failures.length) {
          throw new Error(`${message(error)}\nPartial-create cleanup: ${failures.join('; ')}`, {
            cause: error,
          });
        }
        throw error;
      }
    },

    async get(sandboxId: string): Promise<CloudHandle | null> {
      const identity = await targetFor({ sandboxId });
      return (await ownedResource(identity, 'statefulset', identity.name)) ? { sandboxId } : null;
    },

    async list(): Promise<CloudSandboxSummary[]> {
      const config = await resolveConfig();
      await assertCluster(runner, config);
      const result = await runner.json<{ items: KubernetesObject[] }>(
        ['get', 'statefulsets', '-l', `${MANAGED_LABEL}=${MANAGED_BY}`, '-o', 'json'],
        config,
      );
      return result.items.map((resource) => {
        const instanceId = resource.metadata.labels?.[INSTANCE_LABEL];
        if (!instanceId) {
          throw new Error(`Managed StatefulSet ${resource.metadata.name} has no instance identity`);
        }
        const identity: BoxIdentity = {
          version: 1,
          context: config.context,
          namespace: config.namespace,
          kubeconfig: config.kubeconfig,
          server: config.server,
          name: resource.metadata.name,
          instanceId,
        };
        const sandboxId = encodeIdentity(identity);
        decodeIdentity(sandboxId);
        assertManaged(resource, identity);
        return {
          sandboxId,
          name: resource.metadata.annotations?.[DISPLAY_NAME_ANNOTATION] ?? resource.metadata.name,
          createdAt: resource.metadata.creationTimestamp,
          state: desiredState(resource),
        };
      });
    },

    start,
    stop,
    pause: stop,
    resume: start,

    async destroy(handle: CloudHandle): Promise<void> {
      const identity = await targetFor(handle);
      const config = await resolveConfig(identity);
      const names = resourceNames(identity);
      // Validate every object before mutating any of them, including a retained PVC
      // after an externally removed StatefulSet.
      const resources = await Promise.all([
        ownedResource(identity, 'statefulset', names.statefulSet),
        ownedResource(identity, 'service', names.service),
        ownedResource(identity, 'pvc', names.pvc),
      ]);
      const statefulSet = resources[0];
      const pod = statefulSet
        ? await ownedPod(identity, statefulSet)
        : await ownedResource(identity, 'pod', names.pod);
      if (!statefulSet && pod) {
        throw new Error(
          `Cannot destroy retained storage while Pod ${names.pod} still exists without its controller`,
        );
      }
      await forwards.stop(identity);
      for (const resource of resources) {
        if (!resource) {
          continue;
        }
        const type = resourceTypeByKind[resource.kind]!;
        await deleteResource(identity, resource);
        await waitAbsent(
          identity,
          type,
          resource.metadata.name,
          config.startupTimeoutMs,
          objectUid(resource),
        );
        if (type === 'statefulset') {
          await waitAbsent(identity, 'pod', names.pod, config.startupTimeoutMs, pod?.metadata.uid);
        }
      }
    },

    async state(handle: CloudHandle): Promise<CloudState> {
      const identity = await targetFor(handle);
      const resource = await ownedResource(identity, 'statefulset', identity.name);
      return resource ? desiredState(resource) : 'missing';
    },

    async exec(handle: CloudHandle, command: string, options?: CloudExecOptions) {
      const { identity, pod } = await runningBox(handle);
      const config = await resolveConfig(identity);
      // The runner makes one attempt. noRetry is therefore honored even when an
      // interrupted remote command might still be executing in the container.
      return runner.run(execArgs(pod, renderExecCommand(command, options)), identity, {
        timeoutMs: options?.attemptTimeoutMs ?? config.commandTimeoutMs,
        allowFailure: true,
      });
    },

    async uploadFile(handle: CloudHandle, localPath: string, remotePath: string): Promise<void> {
      checkedPath(localPath);
      checkedPath(remotePath);
      const file = await stat(localPath);
      if (!file.isFile()) {
        throw new Error(`Upload source is not a regular file: ${localPath}`);
      }
      const { identity, pod } = await runningBox(handle);
      const config = await resolveConfig(identity);
      const temporary = `${remotePath}.agentbox-upload-${randomUUID()}`;
      const script = [
        'set -eu',
        `mkdir -p -- ${shellQuote(posix.dirname(remotePath))}`,
        `tmp=${shellQuote(temporary)}`,
        `trap 'rm -f -- "$tmp"' EXIT`,
        'cat > "$tmp"',
        `chmod -- ${(file.mode & 0o777).toString(8)} "$tmp"`,
        `mv -fT -- "$tmp" ${shellQuote(remotePath)}`,
        'trap - EXIT',
      ].join('; ');
      try {
        await runner.run(execArgs(pod, renderExecCommand(script), true), identity, {
          inputFile: localPath,
          timeoutMs: config.commandTimeoutMs,
        });
      } catch (error) {
        // A disconnected kubectl can leave a remote cat alive. Unlink its temp
        // name so it cannot later replace the destination with incomplete data.
        try {
          await runner.run(
            execArgs(pod, renderExecCommand(`rm -f -- ${shellQuote(temporary)}`)),
            identity,
            { timeoutMs: 10_000, allowFailure: true },
          );
        } catch {
          /* Preserve the upload error. */
        }
        throw error;
      }
    },

    async downloadFile(handle: CloudHandle, remotePath: string, localPath: string): Promise<void> {
      checkedPath(remotePath);
      checkedPath(localPath);
      const { identity, pod } = await runningBox(handle);
      const config = await resolveConfig(identity);
      await mkdir(dirname(localPath), { recursive: true });
      const temporary = join(dirname(localPath), `.agentbox-download-${randomUUID()}`);
      try {
        await runner.run(
          execArgs(pod, renderExecCommand(`cat -- ${shellQuote(remotePath)}`)),
          identity,
          {
            outputFile: temporary,
            timeoutMs: config.commandTimeoutMs,
          },
        );
        await rename(temporary, localPath);
      } finally {
        await rm(temporary, { force: true });
      }
    },

    async listFiles(handle: CloudHandle, remoteDir: string) {
      checkedPath(remoteDir);
      const { identity, pod } = await runningBox(handle);
      const config = await resolveConfig(identity);
      const directory = posix.isAbsolute(remoteDir) ? remoteDir : `./${remoteDir}`;
      const result = await runner.run(
        execArgs(
          pod,
          renderExecCommand(
            `find ${shellQuote(directory)} -mindepth 1 -maxdepth 1 -printf '%f\\0%y\\0'`,
          ),
        ),
        identity,
        { timeoutMs: config.commandTimeoutMs },
      );
      const fields = result.stdout.split('\0');
      if (fields.pop() !== '') {
        throw new Error('Invalid directory listing returned by the box');
      }
      if (fields.length % 2 !== 0) {
        throw new Error('Truncated directory listing returned by the box');
      }
      const files: Array<{ name: string; isDir: boolean }> = [];
      for (let i = 0; i < fields.length; i += 2) {
        files.push({ name: fields[i]!, isDir: fields[i + 1] === 'd' });
      }
      return files;
    },

    async previewUrl(handle: CloudHandle, port: number) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid preview port: ${port}`);
      }
      const { identity } = await runningBox(handle);
      const config = await resolveConfig(identity);
      return { url: await forwards.ensure(identity, port, config.forwardTransport) };
    },

    async refreshPreviewUrl(handle: CloudHandle, port: number) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid preview port: ${port}`);
      }
      const { identity } = await runningBox(handle);
      const config = await resolveConfig(identity);
      return { url: await forwards.refresh(identity, port, config.forwardTransport) };
    },

    resolveRunningBox: runningBox,
  };
  return backend;
}
