import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { BoxRecord, CloudHandle, Provider } from '@madarco/agentbox-provider-sdk';
import { createKubernetesBackend } from '../../src/backend.js';
import { resolveConfig, saveProviderConfig } from '../../src/config.js';
import { decodeIdentity } from '../../src/identity.js';
import { createKubectlRunner } from '../../src/kubectl.js';
import { resourceNames } from '../../src/manifests.js';
import { createForwardManager } from '../../src/port-forward.js';

const runFile = promisify(execFile);

async function assertCleanHost(): Promise<void> {
  assert.equal(process.platform, 'linux', 'Use a disposable Linux CI host for native installation');
  // The SDK owns its normal home-based state. Refuse personal account/config
  // files rather than relocating HOME or reading credentials to classify them.
  for (const path of [
    '.claude',
    '.claude.json',
    '.codex',
    '.agentbox/accounts.json',
    '.agentbox/auth.json',
    '.agentbox/credentials',
    '.agentbox/secrets.env',
    '.agentbox/config.yaml',
    '.agentbox/claude-credentials.json',
    '.agentbox/codex-credentials.json',
  ]) {
    try {
      await lstat(join(homedir(), path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    assert.fail(`Native installation requires a clean CI home; ${path} exists`);
  }
  for (const key of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENAI_API_KEY',
    'CODEX_API_KEY',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
  ]) {
    assert.ok(!process.env[key], `Native installation must not use ${key}`);
  }
  for (const name of ['relay.pid', 'hub.pid']) {
    let text: string;
    try {
      text = await readFile(join(homedir(), '.agentbox', name), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    const pid = Number(text.trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      continue;
    }
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        continue;
      }
      throw error;
    }
    assert.fail(`Native installation must not reuse an existing AgentBox process (${name})`);
  }
}

async function unusedPort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolveListen, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolveListen);
  });
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolveClose, reject) =>
    listener.close((error) => (error ? reject(error) : resolveClose())),
  );
  return address.port;
}

test(
  'kind: fresh upstream Claude and Codex installs execute and survive Pod replacement',
  {
    // Opt in separately: installers download from public vendor/package hosts.
    // Run after kind.test.ts, since both use the SDK's ordinary host state.
    skip: process.env.AGENTBOX_K8S_NATIVE_INSTALL !== '1',
    timeout: 10 * 60_000,
  },
  async (t) => {
    await assertCleanHost();
    const runtimeDirectory = process.env.AGENTBOX_CLI_RUNTIME_DIR;
    assert.ok(runtimeDirectory, 'Install the real AgentBox CLI and supply its runtime stamp');
    assert.equal(process.env.AGENTBOX_CLI_VERSION, '0.34.0');
    const cliEntry = resolve(runtimeDirectory, '..', 'bin', 'agentbox.js');
    await stat(cliEntry);

    const temporary = await mkdtemp(join(tmpdir(), 'agentbox-native-install-'));
    t.after(() => rm(temporary, { recursive: true, force: true }));
    const namespace = `abx-native-${randomUUID().slice(0, 8)}`;
    const runner = createKubectlRunner({ timeoutMs: 180_000 });
    const settings = {
      context: process.env.AGENTBOX_K8S_CONTEXT ?? 'kind-agentbox-ci',
      namespace,
      image: process.env.AGENTBOX_K8S_IMAGE ?? 'agentbox-k8s-runtime:ci',
      kubeconfig: process.env.KUBECONFIG,
      cpu: 1,
      memoryGiB: 2,
      diskGiB: 2,
      startupTimeoutMs: 180_000,
      commandTimeoutMs: 180_000,
    };
    const config = await resolveConfig(runner, settings);
    assert.ok(config.context.startsWith('kind-'), 'Native installation requires a kind context');
    assert.ok(
      ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(config.server).hostname),
      'Native installation requires a localhost API endpoint',
    );
    const forwards = createForwardManager({ runner, stateDir: join(temporary, 'forwards') });
    const backend = createKubernetesBackend({
      runner,
      resolveConfig: async () => config,
      forwards,
    });
    const previous = new Map(
      [
        'AGENTBOX_RELAY_PORT',
        'AGENTBOX_K8S_CONFIG',
        'AGENTBOX_RELAY_BIN',
        'AGENTBOX_CLI_ENTRY',
      ].map((key) => [key, process.env[key]]),
    );
    process.env.AGENTBOX_RELAY_PORT = String(await unusedPort());
    process.env.AGENTBOX_K8S_CONFIG = join(temporary, 'provider-config.json');
    let namespaceCreated = false;
    let attemptedCreate = false;
    let handle: CloudHandle | undefined;
    let created: BoxRecord | undefined;
    let provider: Provider | undefined;
    const logs: string[] = [];

    async function exec(command: string): Promise<string> {
      assert.ok(handle);
      const result = await backend.exec(handle, command);
      assert.equal(result.exitCode, 0, result.stderr || result.stdout);
      return result.stdout.trim();
    }

    async function installed(agent: 'claude' | 'codex') {
      const version = await exec(`timeout 30s ${agent} --version`);
      assert.match(
        version,
        agent === 'claude'
          ? /^\d+\.\d+\.\d+[^\n]*\(Claude Code\)$/
          : /^codex-cli \d+\.\d+\.\d+[^\n]*$/,
      );
      const path = await exec(`readlink -f "$(command -v ${agent})"`);
      assert.ok(path.startsWith('/home/vscode/.local/'), `${agent} must be installed on the PVC`);
      const hash = (await exec(`sha256sum "$(command -v ${agent})"`)).split(/\s+/)[0];
      assert.match(hash ?? '', /^[0-9a-f]{64}$/);
      return { version, path, hash };
    }

    try {
      // Import after setting the relay endpoint, as the upstream SDK captures it.
      const { createKubernetesProviderModule } = await import('../../src/index.js');
      const { readState } = await import('@madarco/agentbox-provider-sdk');
      provider = createKubernetesProviderModule({
        runner,
        resolveConfig: async () => config,
        forwards,
        backend: {
          ...backend,
          async provision(request) {
            handle = await backend.provision(request);
            // Observe the clean runtime before the actual SDK installer runs.
            // No binary, post-install layout or credential fixture is injected.
            await exec('! command -v claude && ! command -v codex');
            return handle;
          },
        },
      }).provider;
      assert.equal(
        (await readState()).boxes.length,
        0,
        'Native installation requires no existing boxes',
      );
      await saveProviderConfig({ ...settings, kubeconfig: config.kubeconfig });
      await runner.run(['create', 'namespace', namespace], config);
      namespaceCreated = true;
      const workspace = join(temporary, 'workspace');
      await mkdir(workspace);
      const git = (args: string[]) =>
        runFile('git', ['-C', workspace, ...args], { timeout: 15_000 });
      await git(['init', '--initial-branch=main']);
      await git(['config', 'user.name', 'AgentBox Integration']);
      await git(['config', 'user.email', 'agentbox-integration@example.invalid']);
      await git(['config', 'core.hooksPath', '/dev/null']);
      await writeFile(join(workspace, 'agentbox.yaml'), '{}\n');
      await git(['add', '--', 'agentbox.yaml']);
      await git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'Native installation fixture']);

      attemptedCreate = true;
      created = (
        await provider.create({
          name: `native-install-${randomUUID().slice(0, 8)}`,
          workspacePath: workspace,
          projectRoot: workspace,
          image: config.image,
          agents: ['claude', 'codex'],
          credentialSync: false,
          persistent: false,
          withPlaywright: false,
          withEnv: false,
          providerOptions: { portless: false },
          onLog: (line) => logs.push(line),
        })
      ).record;
      assert.ok(handle);
      const identity = decodeIdentity(handle.sandboxId);
      const names = resourceNames(identity);
      const uid = async (kind: 'pod' | 'pvc', name: string) => {
        const object = await runner.json<{ metadata: { uid: string } }>(
          ['get', kind, name, '-o', 'json'],
          identity,
        );
        assert.ok(object.metadata.uid);
        return object.metadata.uid;
      };
      const before = { claude: await installed('claude'), codex: await installed('codex') };
      t.diagnostic(`Installed ${before.claude.version}; ${before.codex.version}`);
      await exec(
        'test ! -s /home/vscode/.claude/.credentials.json && test ! -s /home/vscode/.codex/auth.json',
      );
      assert.equal(
        await exec('readlink /home/vscode/.claude/.credentials.json'),
        '/home/vscode/.agentbox-creds/claude/.credentials.json',
      );
      assert.equal(
        await exec('readlink /home/vscode/.codex/auth.json'),
        '/home/vscode/.agentbox-creds/codex/auth.json',
      );
      const podUid = await uid('pod', names.pod);
      const pvcUid = await uid('pvc', names.pvc);
      await provider.stop(created);
      created = await provider.start(created);
      assert.notEqual(await uid('pod', names.pod), podUid);
      assert.equal(await uid('pvc', names.pvc), pvcUid);
      assert.deepEqual(
        { claude: await installed('claude'), codex: await installed('codex') },
        before,
      );
      await provider.destroy(created);
      created = undefined;
      assert.equal(await backend.get(handle.sandboxId), null);
    } catch (error) {
      t.diagnostic(`Native install progress (last 20 lines):\n${logs.slice(-20).join('\n')}`);
      throw error;
    } finally {
      if (created && provider) {
        await provider.destroy(created).catch((error: unknown) => {
          t.diagnostic(`Native box cleanup: ${String(error)}`);
        });
      }
      if (handle) {
        await backend.destroy(handle).catch((error: unknown) => {
          t.diagnostic(`Native workload cleanup: ${String(error)}`);
        });
        await forwards.stop(decodeIdentity(handle.sandboxId)).catch((error: unknown) => {
          t.diagnostic(`Native forward cleanup: ${String(error)}`);
        });
      }
      if (attemptedCreate) {
        await runFile(process.execPath, [cliEntry, 'relay', 'stop'], { timeout: 30_000 }).catch(
          (error: unknown) => t.diagnostic(`Native relay cleanup: ${String(error)}`),
        );
      }
      for (const [key, value] of previous) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      if (namespaceCreated) {
        await runner.run(['delete', 'namespace', namespace, '--wait=false'], config, {
          allowFailure: true,
        });
      }
    }
  },
);
