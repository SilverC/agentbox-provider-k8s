import assert from 'node:assert/strict';
import test from 'node:test';
import { buildKubernetesAttach } from '../src/attach.js';
import {
  INSTANCE_LABEL,
  MANAGED_BY,
  MANAGED_LABEL,
  type BoxIdentity,
  type KubectlRunner,
  type KubeTarget,
} from '../src/types.js';

const target: BoxIdentity = {
  version: 1,
  name: 'abx-test-12345678',
  instanceId: '12345678-1234-1234-1234-123456789abc',
  context: 'saved-context',
  namespace: 'developer-a',
  kubeconfig: '/tmp/saved kubeconfig',
  server: 'https://cluster.example',
};

function fakeRunner(
  overrides: {
    server?: string;
    instanceId?: string;
    podOwnerUid?: string;
    ready?: boolean;
    replicas?: number;
  } = {},
) {
  const calls: Array<{ args: string[]; target: unknown }> = [];
  const runner: KubectlRunner = {
    binary: '/custom/bin/kubectl',
    async run() {
      throw new Error('Not expected');
    },
    async json<T>(args: string[], selected?: KubeTarget) {
      calls.push({ args, target: selected });
      const pod = args.includes('pod');
      return (
        args[0] === 'config'
          ? {
              contexts: [{ name: target.context }],
              clusters: [{ cluster: { server: overrides.server ?? target.server } }],
            }
          : {
              metadata: {
                name: target.name + (pod ? '-0' : ''),
                namespace: target.namespace,
                uid: pod ? 'pod-uid' : 'sts-uid',
                ...(pod
                  ? {
                      ownerReferences: [
                        {
                          uid: overrides.podOwnerUid ?? 'sts-uid',
                          kind: 'StatefulSet',
                          controller: true,
                        },
                      ],
                    }
                  : {}),
                labels: {
                  [MANAGED_LABEL]: MANAGED_BY,
                  [INSTANCE_LABEL]: overrides.instanceId ?? target.instanceId,
                },
              },
              spec: { replicas: overrides.replicas ?? 1 },
              status: {
                phase: 'Running',
                conditions: [
                  { type: 'Ready', status: overrides.ready === false ? 'False' : 'True' },
                ],
              },
            }
      ) as T;
    },
  };
  return { runner, calls };
}

test('interactive attach pins target, container and agent user while preserving the tmux command', async () => {
  const { runner, calls } = fakeRunner();
  const spec = await buildKubernetesAttach(runner, target, 'agent', {
    sessionName: 'claude',
    command: 'claude --resume abc',
  });
  assert.deepEqual(spec.argv.slice(0, 13), [
    '/custom/bin/kubectl',
    '--context',
    target.context,
    '--namespace',
    target.namespace,
    'exec',
    '-i',
    '-t',
    `pod/${target.name}-0`,
    '-c',
    'agent',
    '--',
    'sudo',
  ]);
  assert.deepEqual(spec.argv.slice(13, 19), ['-n', '-u', 'vscode', '-H', 'bash', '-lc']);
  assert.match(spec.argv.at(-1)!, /tmux new-session/);
  assert.match(spec.argv.at(-1)!, /claude --resume abc/);
  assert.match(spec.argv.at(-1)!, /export TERM=/);
  assert.equal(spec.env?.KUBECONFIG, target.kubeconfig);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.target === target));
});

test('detached session creation and log streaming do not allocate a terminal', async () => {
  const { runner } = fakeRunner();
  const detached = await buildKubernetesAttach(runner, target, 'agent', {
    detached: true,
    command: 'codex',
  });
  assert.ok(!detached.argv.includes('-i'));
  assert.ok(!detached.argv.includes('-t'));
  assert.match(detached.argv.at(-1)!, /tmux new-session/);
  assert.doesNotMatch(detached.argv.at(-1)!, /exec tmux attach/);
  const logs = await buildKubernetesAttach(runner, target, 'logs', {
    service: 'api',
    follow: true,
  });
  assert.ok(!logs.argv.includes('-i'));
  assert.ok(!logs.argv.includes('-t'));
  assert.doesNotMatch(logs.argv.at(-1)!, /tmux/);
});

test('attach rejects retargeted clusters and unowned workloads before returning a command', async () => {
  await assert.rejects(
    buildKubernetesAttach(
      fakeRunner({ server: 'https://different.example' }).runner,
      target,
      'shell',
    ),
    /saved cluster/,
  );
  await assert.rejects(
    buildKubernetesAttach(fakeRunner({ instanceId: 'different' }).runner, target, 'shell'),
    /not owned/,
  );
  await assert.rejects(
    buildKubernetesAttach(fakeRunner({ podOwnerUid: 'another-sts' }).runner, target, 'shell'),
    /belong|owner|StatefulSet/,
  );
  await assert.rejects(
    buildKubernetesAttach(fakeRunner({ ready: false }).runner, target, 'shell'),
    /ready/i,
  );
  await assert.rejects(
    buildKubernetesAttach(fakeRunner({ replicas: 0 }).runner, target, 'shell'),
    /stopped|replica/i,
  );
  await assert.rejects(
    buildKubernetesAttach(fakeRunner().runner, target, 'shell', { user: 'root' }),
    /run as vscode/,
  );
});

test('TERM is sanitized before being sent to the remote shell', async (t) => {
  const previous = process.env.TERM;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.TERM;
    } else {
      process.env.TERM = previous;
    }
  });
  process.env.TERM = 'xterm; echo injected';
  const spec = await buildKubernetesAttach(fakeRunner().runner, target, 'shell');
  assert.equal(spec.env?.TERM, 'xterm-256color');
  assert.doesNotMatch(spec.argv.at(-1)!, /echo injected/);
});
