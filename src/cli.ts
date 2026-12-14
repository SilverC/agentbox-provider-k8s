#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { configureProvider, configPath, readProviderConfig } from './config.js';
import { providerModule } from './index.js';
import type { ProviderConfig } from './types.js';

const HELP = `AgentBox Kubernetes provider configuration

Usage:
  agentbox-k8s configure --context <context> --namespace <namespace> --image <image>
  agentbox-k8s config
  agentbox-k8s doctor [--json]

Configure options:
  --context <name>           Existing kubeconfig context (defaults to current context)
  --namespace <name>         Existing namespace (defaults to context namespace)
  --image <reference>        Runtime image built from this package's runtime/Dockerfile
  --kubeconfig <paths>       Kubeconfig path(s), using the platform path delimiter
  --storage-class <name>     PVC storage class (defaults to cluster default)
  --runtime-class <name>     Optional Kubernetes RuntimeClass
  --forward-transport <mode> kubectl (default), or exec for Kata guest ports
  --service-account <name>   Optional workload service account
  --image-pull-secret <name> Namespace image-pull Secret for a private registry
  --pod-annotation <key=value> Pod annotation for new boxes (repeatable)
  --cpu <cores>             Default CPU request/limit (2)
  --memory <GiB>            Default memory request/limit (4)
  --disk <GiB>              Per-box persistent disk (20)
  --startup-timeout <ms>    Provision/start deadline (300000)
  --kubectl <path>          kubectl executable

Settings are saved locally. Configure verifies kubeconfig and namespace access.
Claude/Codex account login remains: agentbox claude login / agentbox codex login.
`;

async function main(): Promise<void> {
  const parsed = parseArgs({
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      context: { type: 'string' },
      namespace: { type: 'string' },
      image: { type: 'string' },
      kubeconfig: { type: 'string' },
      'storage-class': { type: 'string' },
      'runtime-class': { type: 'string' },
      'forward-transport': { type: 'string' },
      'service-account': { type: 'string' },
      'image-pull-secret': { type: 'string' },
      'pod-annotation': { type: 'string', multiple: true },
      cpu: { type: 'string' },
      memory: { type: 'string' },
      disk: { type: 'string' },
      'startup-timeout': { type: 'string' },
      kubectl: { type: 'string' },
    },
  });
  if (parsed.values.help || parsed.positionals.length === 0) {
    console.log(HELP);
    return;
  }
  if (parsed.positionals.length !== 1) {
    throw new Error('Expected one command: configure, config, or doctor');
  }
  const command = parsed.positionals[0];
  if (command === 'configure') {
    const v = parsed.values;
    const mapping: Record<string, keyof ProviderConfig> = {
      context: 'context',
      namespace: 'namespace',
      image: 'image',
      kubeconfig: 'kubeconfig',
      'storage-class': 'storageClass',
      'runtime-class': 'runtimeClass',
      'forward-transport': 'forwardTransport',
      'service-account': 'serviceAccount',
      'image-pull-secret': 'imagePullSecret',
      cpu: 'cpu',
      memory: 'memoryGiB',
      disk: 'diskGiB',
      'startup-timeout': 'startupTimeoutMs',
      kubectl: 'kubectl',
    };
    const update: Record<string, string | number | Record<string, string>> = {};
    for (const [flag, key] of Object.entries(mapping)) {
      const value = v[flag as keyof typeof v];
      if (typeof value === 'string') {
        update[key] = ['cpu', 'memoryGiB', 'diskGiB', 'startupTimeoutMs'].includes(key)
          ? Number(value)
          : value;
      }
    }
    if (v['pod-annotation']) {
      update.podAnnotations = Object.fromEntries(
        v['pod-annotation'].map((annotation) => {
          const separator = annotation.indexOf('=');
          if (separator < 1) {
            throw new Error('--pod-annotation must be KEY=VALUE');
          }
          return [annotation.slice(0, separator), annotation.slice(separator + 1)];
        }),
      );
    }
    const config = await configureProvider(update as ProviderConfig);
    console.log(`Saved ${config.context} / ${config.namespace} to ${configPath()}`);
    console.log(
      config.image
        ? `Runtime image: ${config.image}`
        : 'Pass --image when creating a box, or configure a default runtime image.',
    );
  } else if (command === 'config') {
    console.log(JSON.stringify(readProviderConfig(), null, 2));
  } else if (command === 'doctor') {
    const checks = await providerModule.doctorChecks();
    if (parsed.values.json) {
      console.log(JSON.stringify(checks, null, 2));
    } else {
      for (const check of checks) {
        console.log(
          `[${check.status}] ${check.label}: ${check.detail}${check.hint ? `\n  ${check.hint}` : ''}`,
        );
      }
    }
    if (checks.some((check) => check.status === 'fail')) {
      process.exitCode = 1;
    }
  } else {
    throw new Error(`Unknown command ${JSON.stringify(command)}. Use --help.`);
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
