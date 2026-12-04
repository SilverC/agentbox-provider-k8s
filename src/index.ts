import { dirname, join } from 'node:path';
import {
  createCloudProvider,
  SDK_API_VERSION,
  type CloudBackend,
  type ProviderModule,
  type ProviderDescriptor,
} from '../vendor/agentbox-provider-sdk/index.mjs';
import { createKubernetesBackend } from './backend.js';
import { buildKubernetesAttach } from './attach.js';
import { createForwardManager } from './port-forward.js';
import { configPath, readProviderConfig, resolveConfig, configureProvider } from './config.js';
import { createKubectlRunner } from './kubectl.js';
import { decodeIdentity } from './identity.js';
import { createDoctorChecks } from './doctor.js';
import { configureSdkRuntime } from './sdk-runtime.js';
import {
  PROVIDER_NAME,
  type ConfigResolver,
  type ForwardManager,
  type KubectlRunner,
} from './types.js';

export { SDK_API_VERSION };
export { createKubernetesBackend } from './backend.js';
export { createKubectlRunner } from './kubectl.js';
export { createForwardManager } from './port-forward.js';
export { resolveConfig, configureProvider, readProviderConfig } from './config.js';
export { decodeIdentity, encodeIdentity } from './identity.js';
export type { BoxIdentity, ForwardTransport, ProviderConfig, ResolvedConfig } from './types.js';

export const kubernetesDescriptor: ProviderDescriptor = {
  name: PROVIDER_NAME,
  kind: 'cloud',
  label: 'Kubernetes / AKS',
  loginHint:
    'Use your kubeconfig; configure a context, namespace, and runtime image with agentbox-k8s configure',
  credentials: {
    envKeys: [],
    fields: [
      { key: 'context', label: 'Kubeconfig context', optional: true, secret: false },
      { key: 'namespace', label: 'Namespace', secret: false },
      { key: 'image', label: 'Runtime image', secret: false },
    ],
  },
  bake: { required: false, approxMinutes: '0', createProgressSteps: 20 },
  capabilities: {
    checkpoints: false,
    checkpointReboots: false,
    ssh: false,
    persistentSsh: false,
    directBoxSsh: false,
    inbound: false,
    directGit: true,
    resync: true,
    // Namespace listings include other developers' boxes. Keep orphan pruning
    // off until listing can filter by user or AgentBox installation ownership.
    prune: false,
    vnc: false,
    dind: false,
    pauseSemantics: 'stop',
    hubRoutable: false,
  },
  sizeHint: 'cpu-memoryGiB-diskGiB, for example 2-4-20',
  sizeAppliesAt: 'create',
  blurb: 'Persistent agent workspaces on your Kubernetes cluster',
  sizeDesc: 'CPU, memory GiB, and disk GiB for a newly created Kubernetes box',
  imageDesc: 'A compatible AgentBox Kubernetes runtime image available to the cluster',
};

/** Importing a plugin must not contact a cluster; resolve settings when an operation runs. */
function dynamicRunner(): KubectlRunner {
  function runner() {
    const cfg = readProviderConfig();
    return createKubectlRunner({ binary: cfg.kubectl, timeoutMs: cfg.commandTimeoutMs });
  }
  return {
    get binary() {
      return readProviderConfig().kubectl ?? 'kubectl';
    },
    run: (args, target, options) => runner().run(args, target, options),
    json: (args, target, options) => runner().json(args, target, options),
  };
}

export function createKubernetesProviderModule(
  options: {
    runner?: KubectlRunner;
    resolveConfig?: ConfigResolver;
    forwards?: ForwardManager;
    /** For SDK integration tests and applications embedding their own transport. */
    backend?: CloudBackend;
  } = {},
): ProviderModule {
  const runner = options.runner ?? dynamicRunner();
  const resolver: ConfigResolver =
    options.resolveConfig ??
    ((target) =>
      resolveConfig(runner, {
        ...readProviderConfig(),
        ...(target
          ? { context: target.context, namespace: target.namespace, kubeconfig: target.kubeconfig }
          : {}),
      }));
  const forwards =
    options.forwards ??
    createForwardManager({ runner, stateDir: join(dirname(configPath()), 'forwards') });
  const backend =
    options.backend ?? createKubernetesBackend({ runner, resolveConfig: resolver, forwards });
  const base = createCloudProvider(backend, {
    launchDockerd: false,
    // Empty overrides let the backend apply current configuration rather than SDK static defaults.
    defaultResources: {},
    async provisionImage(req) {
      if (req.image && req.image !== 'agentbox/box:dev') {
        return req.image;
      }
      const config = await resolver();
      if (!config.image) {
        throw new Error(
          'Configure a Kubernetes runtime image with agentbox-k8s configure --image <registry/image:tag>, or pass --image. See runtime/README.md for the image build.',
        );
      }
      return config.image;
    },
  });
  const doctorChecks = createDoctorChecks(runner, resolver);
  return {
    provider: {
      ...base,
      async create(req) {
        if (req.checkpointRef) {
          throw new Error('Kubernetes checkpoints are not supported by this provider');
        }
        if (req.controlPlaneUrl) {
          throw new Error('This provider currently runs from the local AgentBox CLI and hub');
        }
        configureSdkRuntime();
        // SDK defaults VNC on independently of descriptor capabilities. This runtime has no VNC.
        return base.create({ ...req, vnc: { enabled: false } });
      },
      async start(box) {
        configureSdkRuntime();
        return base.start(box);
      },
      async reconnect(box) {
        configureSdkRuntime();
        return base.reconnect(box);
      },
      async resume(box) {
        configureSdkRuntime();
        return base.resume(box);
      },
      async buildAttach(box, kind, opts) {
        if (!box.cloud?.sandboxId) {
          throw new Error(`Box ${box.name} has no Kubernetes sandbox identity`);
        }
        return buildKubernetesAttach(runner, decodeIdentity(box.cloud.sandboxId), kind, opts);
      },
    },
    backend,
    descriptor: kubernetesDescriptor,
    doctorChecks,
    async ensureCredentials() {
      const config = await resolver();
      await runner.run(['get', 'namespace', config.namespace, '-o', 'name'], config);
    },
    readCredStatus() {
      try {
        const cfg = readProviderConfig();
        return {
          configured: Boolean(cfg.image),
          label: cfg.context ? `kubeconfig: ${cfg.context}` : 'current kubeconfig context',
        };
      } catch {
        return { configured: false, label: 'Kubernetes configuration needs attention' };
      }
    },
    async setCredentials(fields) {
      try {
        const config = await configureProvider({
          ...(fields.context ? { context: fields.context } : {}),
          ...(fields.namespace ? { namespace: fields.namespace } : {}),
          ...(fields.image ? { image: fields.image } : {}),
        });
        return {
          ok: true,
          status: { configured: true, label: `${config.context} / ${config.namespace}` },
        };
      } catch (error) {
        return { ok: false, error: (error as Error).message, status: { configured: false } };
      }
    },
  };
}

export const providerModule = createKubernetesProviderModule();
