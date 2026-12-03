import assert from 'node:assert/strict';
import test from 'node:test';
import { createDoctorChecks } from '../src/doctor.js';
import type { KubectlRunner, ResolvedConfig } from '../src/types.js';

test('doctor reports lifecycle permissions denied to an otherwise authorized role', async () => {
  const config: ResolvedConfig = {
    context: 'developer',
    namespace: 'agentbox-test',
    kubeconfig: '/tmp/doctor-kubeconfig',
    server: 'https://cluster.example.test',
    image: 'example.test/runtime:1',
    cpu: 2,
    memoryGiB: 4,
    diskGiB: 20,
    startupTimeoutMs: 5000,
    commandTimeoutMs: 5000,
    kubectl: 'kubectl',
  };
  // The role can create and mutate workloads, but cannot inspect the resources
  // needed for start/destroy or watch StatefulSet rollout readiness.
  const denied = new Set([
    'get statefulsets.apps',
    'watch statefulsets.apps',
    'get services',
    'get persistentvolumeclaims',
  ]);
  const runner: KubectlRunner = {
    binary: 'kubectl',
    async json<T>(args: string[]) {
      assert.deepEqual(args, ['version', '--client', '-o', 'json']);
      return { clientVersion: { gitVersion: 'v1.34.0' } } as T;
    },
    async run(args: string[]) {
      if (args[0] === 'get' && args[1] === 'namespace') {
        return { exitCode: 0, stdout: 'namespace/agentbox-test\n', stderr: '' };
      }
      assert.deepEqual(args.slice(0, 2), ['auth', 'can-i']);
      const allowed = !denied.has(`${args[2]} ${args[3]}`);
      return { exitCode: allowed ? 0 : 1, stdout: allowed ? 'yes\n' : 'no\n', stderr: '' };
    },
  };

  const checks = await createDoctorChecks(runner, async () => config)();
  const permissions = checks.find((check) => check.label === 'permissions');
  assert.ok(permissions, 'doctor must report whether required permissions are available');
  assert.equal(permissions.status, 'fail');
  for (const permission of denied) {
    assert.ok(
      permissions.detail.includes(permission),
      `doctor must identify missing ${permission}`,
    );
  }
});
