import { mkdir, rename, writeFile, chmod, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, delimiter, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { KubectlRunner, ProviderConfig, ResolvedConfig } from './types.js';
import { createKubectlRunner } from './kubectl.js';

const ENV_KEYS = {
  context: 'CONTEXT',
  namespace: 'NAMESPACE',
  image: 'IMAGE',
  storageClass: 'STORAGE_CLASS',
  runtimeClass: 'RUNTIME_CLASS',
  forwardTransport: 'FORWARD_TRANSPORT',
  serviceAccount: 'SERVICE_ACCOUNT',
  imagePullSecret: 'IMAGE_PULL_SECRET',
  cpu: 'CPU',
  memoryGiB: 'MEMORY_GIB',
  diskGiB: 'DISK_GIB',
  startupTimeoutMs: 'STARTUP_TIMEOUT_MS',
  commandTimeoutMs: 'COMMAND_TIMEOUT_MS',
  kubectl: 'KUBECTL',
} as const;
const NUMBER_KEYS = new Set([
  'cpu',
  'memoryGiB',
  'diskGiB',
  'startupTimeoutMs',
  'commandTimeoutMs',
]);
const ALLOWED_KEYS = new Set([...Object.keys(ENV_KEYS), 'kubeconfig', 'podAnnotations']);
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DNS_SUBDOMAIN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const ANNOTATION_NAME = /^[a-z0-9](?:[a-z0-9_.-]{0,61}[a-z0-9])?$/i;
const ANNOTATION_PREFIX =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;

function parsePodAnnotations(data: unknown): Record<string, string> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('podAnnotations must be an object of string values');
  }
  const annotations: Record<string, string> = {};
  let bytes = 0;
  for (const [key, value] of Object.entries(data)) {
    const parts = key.split('/');
    if (
      parts.length > 2 ||
      /[\r\n]/.test(key) ||
      !ANNOTATION_NAME.test(parts.at(-1)!) ||
      (parts.length === 2 && (parts[0]!.length > 253 || !ANNOTATION_PREFIX.test(parts[0]!)))
    ) {
      throw new Error(`Invalid Kubernetes pod annotation key: ${JSON.stringify(key)}`);
    }
    if (typeof value !== 'string') {
      throw new Error(`podAnnotations value for ${JSON.stringify(key)} must be a string`);
    }
    bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
    annotations[key] = value;
  }
  if (bytes > 256 * 1024) {
    throw new Error('podAnnotations keys and values must total at most 256 KiB');
  }
  return annotations;
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(
    env.AGENTBOX_K8S_CONFIG ?? join(homedir(), '.agentbox', 'kubernetes', 'config.json'),
  );
}

function parseConfig(data: unknown): ProviderConfig {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Kubernetes provider config must be a JSON object');
  }
  const obj = { ...(data as Record<string, unknown>) };
  for (const [key, value] of Object.entries(obj)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Unknown Kubernetes provider setting: ${key}`);
    }
    if (value === undefined) {
      continue;
    }
    if (key === 'podAnnotations') {
      obj[key] = parsePodAnnotations(value);
    } else if (NUMBER_KEYS.has(key)) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new Error(`${key} must be a positive number`);
      }
    } else if (
      typeof value !== 'string' ||
      !value.trim() ||
      value.includes('\0') ||
      /[\r\n]/.test(value)
    ) {
      throw new Error(`${key} must be a nonempty single-line string`);
    }
  }
  for (const key of ['namespace', 'serviceAccount', 'imagePullSecret'] as const) {
    if (obj[key] !== undefined && !DNS_LABEL.test(String(obj[key]))) {
      throw new Error(`${key} must be a Kubernetes DNS label`);
    }
  }
  for (const key of ['storageClass', 'runtimeClass'] as const) {
    if (
      obj[key] !== undefined &&
      (String(obj[key]).length > 253 || !DNS_SUBDOMAIN.test(String(obj[key])))
    ) {
      throw new Error(`${key} must be a Kubernetes DNS name`);
    }
  }
  if (obj.diskGiB !== undefined && !Number.isInteger(obj.diskGiB)) {
    throw new Error('diskGiB must be a whole number');
  }
  if (
    obj.forwardTransport !== undefined &&
    obj.forwardTransport !== 'kubectl' &&
    obj.forwardTransport !== 'exec'
  ) {
    throw new Error('forwardTransport must be kubectl or exec');
  }
  if (obj.image !== undefined && /\s/.test(String(obj.image))) {
    throw new Error('image cannot contain whitespace');
  }
  return { ...obj } as ProviderConfig;
}

export function readSavedConfig(env: NodeJS.ProcessEnv = process.env): ProviderConfig {
  try {
    return parseConfig(JSON.parse(readFileSync(configPath(env), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw new Error(`Cannot read Kubernetes provider config: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

export function readProviderConfig(env: NodeJS.ProcessEnv = process.env): ProviderConfig {
  const config = readSavedConfig(env) as Record<string, unknown>;
  for (const [key, suffix] of Object.entries(ENV_KEYS)) {
    const value = env[`AGENTBOX_K8S_${suffix}`];
    if (value !== undefined && value !== '') {
      config[key] = NUMBER_KEYS.has(key) ? Number(value) : value;
    }
  }
  if (env.KUBECONFIG) {
    config.kubeconfig = env.KUBECONFIG;
  }
  return parseConfig(config);
}

export async function saveProviderConfig(
  config: ProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const valid = parseConfig(config);
  const path = configPath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(valid, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
    await chmod(path, 0o600);
  } finally {
    await rm(temp, { force: true });
  }
}

/** Resolve a context once at create/configure; existing boxes use their saved identity. */
export async function resolveConfig(
  runner?: KubectlRunner,
  config: ProviderConfig = readProviderConfig(),
): Promise<ResolvedConfig> {
  config = parseConfig(config);
  const kubeconfig = (config.kubeconfig ?? join(homedir(), '.kube', 'config'))
    .split(delimiter)
    .filter(Boolean)
    .map((p) => (isAbsolute(p) ? p : resolve(p)))
    .join(delimiter);
  if (!kubeconfig) {
    throw new Error('KUBECONFIG contains no paths');
  }
  const kubectl = config.kubectl ?? 'kubectl';
  const client =
    runner ?? createKubectlRunner({ binary: kubectl, timeoutMs: config.commandTimeoutMs });
  const view = await client.json<{
    'current-context'?: string;
    contexts?: Array<{ name: string; context: { namespace?: string } }>;
    clusters?: Array<{ cluster: { server: string } }>;
  }>(
    [
      'config',
      'view',
      '--minify',
      ...(config.context ? ['--context', config.context] : []),
      '-o',
      'json',
    ],
    undefined,
    { env: { KUBECONFIG: kubeconfig } },
  );
  const context = config.context ?? view['current-context'] ?? view.contexts?.[0]?.name;
  const namespace = config.namespace ?? view.contexts?.[0]?.context.namespace ?? 'default';
  const server = view.clusters?.[0]?.cluster.server;
  if (!context || !server || !/^https?:\/\/[^\s]+$/.test(server)) {
    throw new Error('Select a valid kubeconfig context before using the Kubernetes provider');
  }
  if (!DNS_LABEL.test(namespace)) {
    throw new Error('Invalid Kubernetes namespace in kubeconfig');
  }
  return {
    ...config,
    context,
    namespace,
    server,
    kubeconfig,
    kubectl,
    forwardTransport: config.forwardTransport ?? 'kubectl',
    image: config.image ?? '',
    cpu: config.cpu ?? 2,
    memoryGiB: config.memoryGiB ?? 4,
    diskGiB: config.diskGiB ?? 20,
    startupTimeoutMs: config.startupTimeoutMs ?? 300_000,
    commandTimeoutMs: config.commandTimeoutMs ?? 120_000,
  };
}

export async function configureProvider(update: ProviderConfig): Promise<ResolvedConfig> {
  const config = parseConfig({ ...readSavedConfig(), ...update });
  const resolved = await resolveConfig(undefined, config);
  const runner = createKubectlRunner({
    binary: resolved.kubectl,
    timeoutMs: resolved.commandTimeoutMs,
  });
  await runner.run(['get', 'namespace', resolved.namespace, '-o', 'name'], resolved);
  await saveProviderConfig({
    ...config,
    context: resolved.context,
    namespace: resolved.namespace,
    kubeconfig: resolved.kubeconfig,
  });
  return resolved;
}
