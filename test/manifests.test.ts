import assert from 'node:assert/strict';
import test from 'node:test';
import { buildManifests, kubernetesName, managedLabels, requestedResources, resourceNames } from '../src/manifests.js';
import type { BoxIdentity, ResolvedConfig } from '../src/types.js';

const config: ResolvedConfig = {
  context: 'kind-test', namespace: 'developers', kubeconfig: '/tmp/test-kubeconfig', server: 'https://127.0.0.1:6443',
  image: 'example/runtime@sha256:0123456789', cpu: 2, memoryGiB: 4, diskGiB: 20,
  startupTimeoutMs: 120_000, commandTimeoutMs: 30_000, kubectl: 'kubectl',
};
const identity: BoxIdentity = {
  version: 1, ...config, name: 'abx-example-12345678', instanceId: '01234567-89ab-cdef-0123-456789abcdef',
};
const request = { name: 'My Project', image: config.image };

test('home, workspace and the agent environment share an independent retained PVC', () => {
  const { pvc, service, statefulSet } = buildManifests(identity, config, request);
  assert.equal(pvc.metadata.ownerReferences, undefined);
  assert.equal(statefulSet.spec?.volumeClaimTemplates, undefined);
  assert.equal(statefulSet.spec?.replicas, 1);
  assert.deepEqual(pvc.spec?.accessModes, ['ReadWriteOnce']);
  const template = statefulSet.spec?.template as any;
  const pod = template.spec;
  assert.deepEqual(pod.volumes, [{ name: 'box-data', persistentVolumeClaim: { claimName: resourceNames(identity).pvc } }]);
  const agent = pod.containers[0];
  assert.deepEqual(agent.volumeMounts, [
    { name: 'box-data', mountPath: '/var/lib/agentbox-data' },
    { name: 'box-data', mountPath: '/home/vscode', subPath: 'home' },
    { name: 'box-data', mountPath: '/workspace', subPath: 'workspace' },
    { name: 'box-data', mountPath: '/run/agentbox', subPath: 'run' },
  ]);
  assert.equal(pod.initContainers[0].volumeMounts[0].mountPath, '/var/lib/agentbox-data');
  assert.match(pod.initContainers[0].command.join(' '), /mkdir -p[^;]*\/var\/lib\/agentbox-data\/run/);
  assert.doesNotMatch(pod.initContainers[0].command.join(' '), /chown\s+-R|rm\s+-rf/);
  assert.deepEqual(template.metadata.labels, managedLabels(identity));
  assert.deepEqual(statefulSet.spec?.selector, { matchLabels: managedLabels(identity) });
  assert.deepEqual(service.spec?.selector, managedLabels(identity));
  assert.equal(service.spec?.clusterIP, 'None');
});

test('readiness waits for initialized runtime but not AgentBox bootstrap, avoiding the seed/bootstrap deadlock', () => {
  const { statefulSet } = buildManifests(identity, config, request);
  const pod = (statefulSet.spec?.template as any).spec;
  const probe = pod.containers[0].readinessProbe.exec.command.join(' ');
  assert.match(probe, /\/run\/agentbox-k8s-ready/);
  assert.match(probe, /test -w \/home\/vscode/);
  assert.doesNotMatch(probe, /8788|curl|bootstrap|health/);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.containers[0].securityContext.privileged, undefined);
});

test('resource requests, storage class, image pull secret and runtime placement are explicit', () => {
  const { pvc, statefulSet, service } = buildManifests(identity, {
    ...config, storageClass: 'managed-csi', runtimeClass: 'kata', imagePullSecret: 'registry-login', serviceAccount: 'agents',
  }, {
    ...request, resources: { cpu: 0.5, memory: 2, disk: 12 }, exposePorts: [3000, 8080, 3000],
    env: { SAFE_VALUE: 'a=b\nc' },
  });
  const pod = (statefulSet.spec?.template as any).spec;
  assert.equal(pvc.spec?.storageClassName, 'managed-csi');
  assert.deepEqual(pvc.spec?.resources, { requests: { storage: '12Gi' } });
  assert.equal(pod.runtimeClassName, 'kata');
  assert.equal(pod.serviceAccountName, 'agents');
  assert.deepEqual(pod.imagePullSecrets, [{ name: 'registry-login' }]);
  assert.deepEqual(pod.containers[0].resources, {
    requests: { cpu: '0.5', memory: '2Gi' }, limits: { cpu: '0.5', memory: '2Gi' },
  });
  assert.deepEqual(pod.containers[0].env, [{ name: 'SAFE_VALUE', value: 'a=b\nc' }]);
  assert.deepEqual((service.spec?.ports as any[]).map((p) => p.port), [8080, 8788, 3000]);
});

test('invalid resources are rejected before a manifest can reach Kubernetes', () => {
  assert.throws(() => buildManifests(identity, config, { ...request, resources: { cpu: Number.NaN } }), /positive finite/);
  assert.throws(() => buildManifests(identity, config, { ...request, resources: { disk: 0 } }), /positive finite/);
  assert.throws(() => buildManifests(identity, config, { ...request, resources: { disk: 2.5 } }), /safe integer/);
  assert.throws(() => buildManifests(identity, config, { ...request, exposePorts: [65536] }), /Invalid exposed port/);
  assert.throws(() => buildManifests(identity, config, { ...request, env: { 'BAD;NAME': 'oops' } }), /environment variable name/);
  assert.throws(() => buildManifests(identity, config, { ...request, env: { GOOD: 'nul\0value' } }), /Invalid value/);
});

test('explicit sizing overrides scaffold defaults and rejects unknown or fractional-disk sizes', () => {
  assert.deepEqual(requestedResources(config, {
    ...request, size: '0.5-1.5-30', resources: { cpu: 2, memory: 4, disk: 20 },
  }), { cpu: 0.5, memory: 1.5, disk: 30 });
  for (const size of ['large', '2-4-1.5', '0-4-20', '2-4-0', '2-4-9007199254740992', '2-4-20-extra']) {
    assert.throws(() => requestedResources(config, { ...request, size }));
  }
});

test('names remain valid DNS labels including all provider-generated resource suffixes', () => {
  for (const input of ['Hello World', '_', 'A'.repeat(200), 'a'.repeat(57) + '--', '0.project']) {
    const name = kubernetesName(input);
    assert.match(name, /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
    assert.ok(name.length <= 58);
    for (const resourceName of Object.values(resourceNames({ ...identity, name }))) assert.ok(resourceName.length <= 63);
  }
});
