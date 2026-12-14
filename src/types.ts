import type { CloudExecResult } from '@madarco/agentbox-provider-sdk';

export const PROVIDER_NAME = 'kubernetes';
export const MANAGED_BY = 'agentbox-provider-k8s';
export const MANAGED_LABEL = 'app.kubernetes.io/managed-by';
export const INSTANCE_LABEL = 'agentbox.dev/instance';
export const CONTAINER_NAME = 'agent';
export const BOX_USER = 'vscode';
export const BOX_HOME = '/home/vscode';

export interface KubeTarget {
  context: string;
  namespace: string;
  /** Absolute kubeconfig paths joined with the platform path delimiter. Never credential contents. */
  kubeconfig: string;
  /** Saved API endpoint; operations reject a context retargeted to another cluster. */
  server: string;
}

export interface BoxIdentity extends KubeTarget {
  version: 1;
  name: string;
  instanceId: string;
}

export type ForwardTransport = 'kubectl' | 'exec';

export interface ProviderConfig {
  context?: string;
  namespace?: string;
  kubeconfig?: string;
  image?: string;
  storageClass?: string;
  runtimeClass?: string;
  forwardTransport?: ForwardTransport;
  serviceAccount?: string;
  imagePullSecret?: string;
  podAnnotations?: Record<string, string>;
  cpu?: number;
  memoryGiB?: number;
  diskGiB?: number;
  startupTimeoutMs?: number;
  commandTimeoutMs?: number;
  kubectl?: string;
}
export interface ResolvedConfig
  extends Omit<ProviderConfig, 'context' | 'namespace' | 'kubeconfig'>, KubeTarget {
  image: string;
  cpu: number;
  memoryGiB: number;
  diskGiB: number;
  startupTimeoutMs: number;
  commandTimeoutMs: number;
  kubectl: string;
}

export interface CommandOptions {
  input?: string | Buffer;
  /** Stream file bytes without buffering or decoding them. Mutually exclusive with input. */
  inputFile?: string;
  /** Stream stdout to a file; returned stdout is empty. Caller owns atomic rename/cleanup. */
  outputFile?: string;
  timeoutMs?: number;
  allowFailure?: boolean;
  env?: NodeJS.ProcessEnv;
  maxOutputBytes?: number;
}
export type CommandResult = CloudExecResult;
export interface KubectlRunner {
  readonly binary: string;
  /** Target is always explicit for cluster operations. Local config commands may omit it. */
  run(args: string[], target?: KubeTarget, options?: CommandOptions): Promise<CommandResult>;
  json<T>(args: string[], target?: KubeTarget, options?: CommandOptions): Promise<T>;
}
export interface ForwardManager {
  ensure(target: BoxIdentity, remotePort: number, transport?: ForwardTransport): Promise<string>;
  refresh(target: BoxIdentity, remotePort: number, transport?: ForwardTransport): Promise<string>;
  stop(target: BoxIdentity): Promise<void>;
}
/** Existing boxes pass their saved target so current-context changes do not affect operations. */
export type ConfigResolver = (target?: KubeTarget) => Promise<ResolvedConfig>;
