import { accessSync, constants, statSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * SDK 4.6.0 inlines the cloud provider's host-relay launcher. Its fallback
 * paths are relative to the SDK bundle, not the CLI bundle that owns those
 * files. The CLI already identifies its own runtime with this environment
 * stamp; bridge that supported stamp to the launcher's existing overrides.
 *
 * Resolve at operation time, never during plugin import. An embedding without
 * the CLI stamp keeps the SDK's existing override/fallback behavior. Explicit
 * launcher overrides remain authoritative, including intentionally empty ones.
 */
export function configureSdkRuntime(env: NodeJS.ProcessEnv = process.env): void {
  const runtime = env.AGENTBOX_CLI_RUNTIME_DIR;
  if (!runtime) {
    return;
  }

  const candidates = [
    {
      key: 'AGENTBOX_RELAY_BIN',
      path: resolve(runtime, 'relay', 'bin.cjs'),
      label: 'runtime/relay/bin.cjs',
    },
    {
      key: 'AGENTBOX_CLI_ENTRY',
      path: resolve(runtime, '..', 'dist', 'index.js'),
      label: 'dist/index.js',
    },
  ];
  const pending = candidates.filter(({ key }) => env[key] === undefined);

  // Validate the complete change before setting either variable. A partial
  // runtime must not leave the process with half of a new launch configuration.
  for (const { key, path, label } of pending) {
    try {
      if (!statSync(path).isFile()) {
        throw new Error('not a regular file');
      }
      accessSync(path, constants.R_OK);
    } catch {
      throw new Error(
        `The AgentBox CLI runtime identified by AGENTBOX_CLI_RUNTIME_DIR is incomplete: ${label} is not a readable file. ` +
          `Reinstall AgentBox 0.34.0 or provide an explicit ${key} override.`,
      );
    }
  }
  for (const { key, path } of pending) {
    env[key] = path;
  }
}
