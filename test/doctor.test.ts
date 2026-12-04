import assert from 'node:assert/strict';
import test from 'node:test';
import { createDoctorChecks } from '../src/doctor.js';
import type { KubectlRunner, ResolvedConfig } from '../src/types.js';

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

function permissionRunner(authorize: (args: string[]) => boolean): KubectlRunner {
  return {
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
      const allowed = authorize(args);
      return { exitCode: allowed ? 0 : 1, stdout: allowed ? 'yes\n' : 'no\n', stderr: '' };
    },
  };
}

test('doctor reports lifecycle permissions denied to an otherwise authorized role', async () => {
  // The role can create and mutate workloads, but cannot inspect the resources
  // needed for start/destroy or watch StatefulSet rollout readiness.
  const denied = new Set([
    'get statefulsets.apps',
    'watch statefulsets.apps',
    'get services',
    'get persistentvolumeclaims',
  ]);
  const runner = permissionRunner((args) => !denied.has(`${args[2]} ${args[3]}`));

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

test('doctor checks pod subresource grants for the selected forwarding transport', async (t) => {
  for (const scenario of [
    { name: 'native forwarding allowed', transport: 'kubectl', grants: ['exec', 'portforward'] },
    { name: 'exec forwarding without native port forwarding', transport: 'exec', grants: ['exec'] },
    { name: 'exec denied', transport: 'exec', grants: [], missing: 'create pods/exec' },
    {
      name: 'native forwarding denied',
      transport: 'kubectl',
      grants: ['exec'],
      missing: 'create pods/portforward',
    },
  ] as const) {
    await t.test(scenario.name, async () => {
      const runner = permissionRunner((args) => {
        if (args[2] !== 'create' || !args[3]?.startsWith('pods')) {
          return true;
        }
        // kubectl treats TYPE/NAME as a named resource, not a subresource grant.
        // This role grants pod subresources but cannot create Pods themselves.
        const subresource = args.find((arg) => arg.startsWith('--subresource='))?.split('=')[1];
        return args[3] === 'pods' && scenario.grants.some((grant) => grant === subresource);
      });
      const checks = await createDoctorChecks(runner, async () => ({
        ...config,
        forwardTransport: scenario.transport,
      }))();
      const permissions = checks.find((check) => check.label === 'permissions');
      assert.ok(permissions);
      assert.equal(permissions.status, 'missing' in scenario ? 'fail' : 'ok');
      if ('missing' in scenario) {
        assert.equal(permissions.detail, `Missing: ${scenario.missing}`);
      }
    });
  }
});
