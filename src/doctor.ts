import type { CheckResult } from '@madarco/agentbox-provider-sdk';
import type { ConfigResolver, KubectlRunner } from './types.js';

export function createDoctorChecks(
  runner: KubectlRunner,
  resolveConfig: ConfigResolver,
): () => Promise<CheckResult[]> {
  return async () => {
    const checks: CheckResult[] = [];
    try {
      const version = await runner.json<{ clientVersion?: { gitVersion?: string } }>([
        'version',
        '--client',
        '-o',
        'json',
      ]);
      checks.push({
        label: 'kubectl',
        status: 'ok',
        detail: version.clientVersion?.gitVersion ?? 'available',
      });
    } catch (error) {
      return [
        {
          label: 'kubectl',
          status: 'fail',
          detail: (error as Error).message,
          hint: 'Install kubectl and the authentication plugin required by your cluster.',
        },
      ];
    }
    let config;
    try {
      config = await resolveConfig();
      checks.push({
        label: 'context',
        status: 'ok',
        detail: `${config.context} / ${config.namespace}`,
      });
    } catch (error) {
      return [...checks, { label: 'context', status: 'fail', detail: (error as Error).message }];
    }
    checks.push(
      config.image
        ? { label: 'runtime image', status: 'ok', detail: config.image }
        : {
            label: 'runtime image',
            status: 'warn',
            detail: 'No default image configured',
            hint: 'Set an image with agentbox-k8s configure --image <registry/image:tag>, or pass AgentBox --image.',
          },
    );
    try {
      await runner.run(['get', 'namespace', config.namespace, '-o', 'name'], config, {
        timeoutMs: 15_000,
      });
      checks.push({
        label: 'namespace',
        status: 'ok',
        detail: 'Namespace exists and cluster authentication works',
      });
      const required = [
        ['create', 'statefulsets.apps'],
        ['get', 'statefulsets.apps'],
        ['patch', 'statefulsets.apps'],
        ['delete', 'statefulsets.apps'],
        ['list', 'statefulsets.apps'],
        ['watch', 'statefulsets.apps'],
        ['get', 'pods'],
        ['create', 'pods/exec'],
        ...(config.forwardTransport === 'exec' ? [] : [['create', 'pods/portforward']]),
        ['create', 'services'],
        ['get', 'services'],
        ['delete', 'services'],
        ['create', 'persistentvolumeclaims'],
        ['get', 'persistentvolumeclaims'],
        ['delete', 'persistentvolumeclaims'],
      ];
      const permissions = await Promise.all(
        required.map(async ([verb, resource]) => {
          // kubectl interprets resource/name separately from --subresource.
          const [resourceType, subresource] = resource!.split('/');
          const args = ['auth', 'can-i', verb!, resourceType!];
          if (subresource) {
            args.push(`--subresource=${subresource}`);
          }
          const r = await runner.run(args, config, {
            allowFailure: true,
            timeoutMs: 15_000,
          });
          return r.exitCode === 0 && r.stdout.trim() === 'yes' ? null : `${verb} ${resource}`;
        }),
      );
      const missing = permissions.filter(Boolean);
      checks.push(
        missing.length
          ? {
              label: 'permissions',
              status: 'fail',
              detail: `Missing: ${missing.join(', ')}`,
              hint: 'See examples/namespace-rbac.yaml for the required namespace permissions.',
            }
          : {
              label: 'permissions',
              status: 'ok',
              detail:
                'Required workload, exec, storage, and selected forwarding permissions are available',
            },
      );
    } catch (error) {
      checks.push({ label: 'cluster', status: 'fail', detail: (error as Error).message });
    }
    if (config.storageClass) {
      checks.push({
        label: 'storage',
        status: 'info',
        detail: `PVCs request storage class ${config.storageClass}`,
      });
    } else {
      checks.push({
        label: 'storage',
        status: 'info',
        detail: 'PVCs use the cluster default storage class',
      });
    }
    checks.push({
      label: 'sessions',
      status: 'info',
      detail:
        'Uses AgentBox native agent login and credential sync; pause preserves files and restarts processes.',
    });
    return checks;
  };
}
