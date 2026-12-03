import {
  hostTermForCloud,
  renderInnerCommand,
  type AttachKind,
  type AttachSpec,
  type BuildAttachOptions,
} from '@madarco/agentbox-provider-sdk';
import { assertCluster, assertRunningPod } from './identity.js';
import { buildKubectlArgs } from './kubectl.js';
import { renderExecCommand } from './shell.js';
import { BOX_USER, CONTAINER_NAME, type BoxIdentity, type KubectlRunner } from './types.js';

/** Build the local argv without the shared cloud provider's SSH-only `-t` convention. */
export async function buildKubernetesAttach(
  runner: KubectlRunner,
  target: BoxIdentity,
  kind: AttachKind,
  options?: BuildAttachOptions,
): Promise<AttachSpec> {
  if (options?.user && options.user !== BOX_USER) {
    throw new Error(`Kubernetes agent sessions run as ${BOX_USER}; another user would use a different agent home.`);
  }
  await assertCluster(runner, target);
  const workload = await runner.json(['get', 'statefulset', target.name, '-o', 'json'], target);
  const pod = await runner.json(['get', 'pod', `${target.name}-0`, '-o', 'json'], target);
  assertRunningPod(workload, pod, target);

  const term = hostTermForCloud();
  const interactive = kind !== 'logs' && options?.detached !== true;
  const command = renderExecCommand(renderInnerCommand(kind, options), {
    user: BOX_USER,
    cwd: '/workspace',
    env: { TERM: term },
  });
  return {
    argv: [
      runner.binary,
      ...buildKubectlArgs(target, [
        'exec',
        ...(interactive ? ['-i', '-t'] : []),
        `pod/${target.name}-0`,
        '-c', CONTAINER_NAME,
        '--',
        ...command,
      ]),
    ],
    env: { KUBECONFIG: target.kubeconfig, TERM: term },
  };
}

export function createKubernetesAttach(runner: KubectlRunner) {
  return (target: BoxIdentity, kind: AttachKind, options?: BuildAttachOptions) =>
    buildKubernetesAttach(runner, target, kind, options);
}
