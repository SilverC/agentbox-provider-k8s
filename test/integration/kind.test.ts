import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { BoxRecord, CloudHandle, Provider } from '@madarco/agentbox-provider-sdk';
import { parseAllDocuments } from 'yaml';
import { createKubernetesBackend, type KubernetesBackend } from '../../src/backend.js';
import { resolveConfig } from '../../src/config.js';
import { decodeIdentity } from '../../src/identity.js';
import { createKubectlRunner } from '../../src/kubectl.js';
import { resourceNames } from '../../src/manifests.js';
import { createForwardManager } from '../../src/port-forward.js';
import { CONTAINER_NAME, type BoxIdentity, type ResolvedConfig } from '../../src/types.js';

const runFile = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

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

async function assertNoExistingRelay(): Promise<void> {
  // Upstream state is rooted in os.homedir(), with no general state-dir
  // override. This smoke test belongs in a disposable CI home, not a user's
  // active AgentBox session. Do not rewrite HOME or stop an incumbent relay.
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
    assert.fail(
      `SDK integration requires a clean CI home; an existing AgentBox process is running (${name})`,
    );
  }
}

async function eventually<T>(
  check: () => Promise<T>,
  accept: (value: T) => boolean,
  timeoutMs = 120_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const value = await check();
      if (accept(value)) {
        return value;
      }
      last = value;
    } catch (error) {
      last = error;
    }
    await delay(750);
  }
  throw new Error(`Condition did not become true: ${String(last)}`);
}

test(
  'kind: persistent boxes, byte-exact transfer, lifecycle and automatic bridge recovery',
  {
    skip: process.env.AGENTBOX_K8S_INTEGRATION !== '1',
    timeout: 15 * 60_000,
  },
  async (t) => {
    const temporary = await mkdtemp(join(tmpdir(), 'agentbox-k8s-kind-'));
    const namespace = `abx-it-${randomUUID().slice(0, 8)}`;
    const context = process.env.AGENTBOX_K8S_CONTEXT ?? 'kind-agentbox-ci';
    const image = process.env.AGENTBOX_K8S_IMAGE ?? 'agentbox-k8s-runtime:ci';
    const runner = createKubectlRunner({ timeoutMs: 180_000 });
    const config = await resolveConfig(runner, {
      context,
      namespace,
      image,
      kubeconfig: process.env.KUBECONFIG,
      cpu: 0.5,
      memoryGiB: 1,
      diskGiB: 1,
      startupTimeoutMs: 240_000,
      podAnnotations: { 'example.com/network-profile': 'kind-pilot' },
    });
    // This suite is deliberately confined to a local ephemeral kind cluster.
    assert.ok(config.context.startsWith('kind-'), 'Integration tests require a kind context');
    assert.ok(
      ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(config.server).hostname),
      'Integration tests require a localhost API endpoint',
    );
    const forwards = createForwardManager({
      runner,
      stateDir: join(temporary, 'forwards'),
      startupTimeoutMs: 30_000,
    });
    const execForwards = createForwardManager({
      runner,
      stateDir: join(temporary, 'exec-forwards'),
      startupTimeoutMs: 30_000,
    });
    const backend = createKubernetesBackend({
      runner,
      resolveConfig: async () => config,
      forwards,
    });
    const handles: CloudHandle[] = [];
    const identities: BoxIdentity[] = [];
    const providerConfigPath = join(temporary, 'provider-config.json');
    let namespaceCreated = false;

    async function exec(handle: CloudHandle, command: string, user?: string): Promise<string> {
      const result = await backend.exec(handle, command, user ? { user } : undefined);
      assert.equal(result.exitCode, 0, result.stderr || result.stdout);
      return result.stdout.trim();
    }
    async function uploadText(
      handle: CloudHandle,
      text: string,
      destination: string,
    ): Promise<void> {
      const source = join(temporary, randomUUID());
      await writeFile(source, text);
      await backend.uploadFile(handle, source, destination);
    }
    async function bridge(handle: CloudHandle, token: string): Promise<string> {
      const { url } = await backend.previewUrl(handle, 8788);
      await eventually(
        async () => {
          const response = await fetch(`${url}/bridge/healthz`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(3000),
          });
          return { status: response.status, body: (await response.json()) as { ok?: boolean } };
        },
        (result) => result.status === 200 && result.body.ok === true,
      );
      return url;
    }

    try {
      await runner.run(['create', 'namespace', namespace], config);
      namespaceCreated = true;
      await t.test('local configuration command selects the existing cluster', async () => {
        await runFile(
          process.execPath,
          [
            join(root, 'dist/cli.js'),
            'configure',
            '--context',
            context,
            '--namespace',
            namespace,
            '--image',
            image,
            '--kubeconfig',
            config.kubeconfig,
          ],
          { env: { ...process.env, AGENTBOX_K8S_CONFIG: providerConfigPath }, timeout: 30_000 },
        );
        const saved = JSON.parse(await readFile(providerConfigPath, 'utf8')) as Record<
          string,
          unknown
        >;
        assert.equal(saved.context, context);
        assert.equal(saved.namespace, namespace);
        assert.equal(saved.image, image);
      });

      const bridgeToken = `integration-bridge-${randomUUID()}`;
      const relayToken = `integration-relay-${randomUUID()}`;
      const boxId = `integration-${randomUUID()}`;
      const first = await backend.provision({
        name: 'first',
        image,
        env: {
          AGENTBOX_BOX_ID: boxId,
          AGENTBOX_BOX_NAME: 'first',
          AGENTBOX_BOX_KIND: 'cloud',
          AGENTBOX_RELAY_URL: 'http://127.0.0.1:8788',
          AGENTBOX_RELAY_TOKEN: relayToken,
          AGENTBOX_BRIDGE_TOKEN: bridgeToken,
          AGENTBOX_CREDENTIAL_SYNC: '0',
        },
      });
      handles.push(first);
      const identity = decodeIdentity(first.sandboxId);
      identities.push(identity);
      const names = resourceNames(identity);

      await t.test('configured Pod annotations reach the Kubernetes Pod', async () => {
        const pod = await runner.json<{ metadata: { annotations?: Record<string, string> } }>(
          ['get', 'pod', names.pod, '-o', 'json'],
          identity,
        );
        assert.equal(pod.metadata.annotations?.['example.com/network-profile'], 'kind-pilot');
      });

      await t.test('runtime supports both execution users and persistent npm prefix', async () => {
        assert.equal(await exec(first, 'id -un'), 'vscode');
        assert.equal(await exec(first, 'id -un', 'root'), 'root');
        assert.equal(await exec(first, 'printf "%s" "$HOME"'), '/home/vscode');
        assert.equal(await exec(first, 'npm prefix -g', 'root'), '/home/vscode/.local/share/npm');
        assert.match(await exec(first, 'agentbox-ctl --help'), /bootstrap/);
        await exec(
          first,
          'test -w /home/vscode && test -w /workspace && test -f /run/agentbox-k8s-ready',
        );
        await exec(
          first,
          'printf "# keep-my-profile\\n" >> "$HOME/.profile"; printf "durable\\n" > "$HOME/home-marker"',
        );
      });

      const binary = randomBytes(256 * 1024 + 17);
      const upload = join(temporary, 'bytes.bin');
      const download = join(temporary, 'download.bin');
      const remote = "/workspace/binary file ' quote.bin";
      await t.test('upload/download preserves binary data and quoted filenames', async () => {
        await writeFile(upload, binary);
        await backend.uploadFile(first, upload, remote);
        await backend.downloadFile(first, remote, download);
        assert.deepEqual(await readFile(download), binary);
        const files = await backend.listFiles(first, '/workspace');
        assert.ok(files.some((file) => file.name === "binary file ' quote.bin" && !file.isDir));
      });

      await t.test('npm-installed native-style binary is stored on the PVC', async () => {
        await uploadText(
          first,
          JSON.stringify({
            name: 'agentbox-ci-native',
            version: '1.0.0',
            bin: { 'agentbox-ci-native': 'bin.js' },
          }),
          '/workspace/fixture-agent/package.json',
        );
        await uploadText(
          first,
          '#!/usr/bin/env node\nprocess.stdout.write("fixture-native-1.0.0\\n");\n',
          '/workspace/fixture-agent/bin.js',
        );
        await exec(
          first,
          'chmod +x /workspace/fixture-agent/bin.js && npm pack --ignore-scripts --pack-destination /workspace /workspace/fixture-agent',
          'root',
        );
        await exec(
          first,
          'npm install -g --ignore-scripts --offline /workspace/agentbox-ci-native-1.0.0.tgz',
          'root',
        );
        assert.equal(await exec(first, 'agentbox-ci-native'), 'fixture-native-1.0.0');
      });

      await t.test('a second box is independently listed', async () => {
        const second = await backend.provision({ name: 'second', image });
        handles.push(second);
        identities.push(decodeIdentity(second.sandboxId));
        const boxes = await backend.list!();
        assert.equal(boxes.length, 2);
        assert.ok(boxes.some((box) => box.sandboxId === first.sandboxId));
        assert.ok(boxes.some((box) => box.sandboxId === second.sandboxId));
        assert.equal(
          await exec(second, 'test ! -e /home/vscode/home-marker && printf independent'),
          'independent',
        );
        await backend.stop(second);
      });

      await t.test('the real control runtime and authenticated bridge start', async () => {
        await uploadText(first, '{}\n', '/workspace/agentbox.yaml');
        await uploadText(
          first,
          `AGENTBOX_BOX_ID='${boxId}'\nAGENTBOX_BOX_NAME=first\nAGENTBOX_BOX_KIND=cloud\n`,
          '/etc/agentbox/box.env',
        );
        await exec(
          first,
          `export AGENTBOX_BOX_ID='${boxId}' AGENTBOX_BOX_NAME=first AGENTBOX_BOX_KIND=cloud ` +
            `AGENTBOX_RELAY_URL=http://127.0.0.1:8788 AGENTBOX_RELAY_TOKEN='${relayToken}' ` +
            `AGENTBOX_BRIDGE_TOKEN='${bridgeToken}' AGENTBOX_CREDENTIAL_SYNC=0 ` +
            'AGENTBOX_LAUNCH_DOCKERD=0 AGENTBOX_VNC_ENABLED=0; agentbox-ctl bootstrap',
        );
        const url = await bridge(first, bridgeToken);
        assert.equal(
          (await fetch(`${url}/bridge/healthz`, { signal: AbortSignal.timeout(3000) })).status,
          401,
        );
      });

      await t.test(
        'opt-in exec forwarding reaches guest loopback with authentication and binary responses',
        async () => {
          const execBackend = createKubernetesBackend({
            runner,
            resolveConfig: async () => ({ ...config, forwardTransport: 'exec' }),
            forwards: execForwards,
          });
          const { url: bridgeUrl } = await execBackend.previewUrl(first, 8788);
          assert.equal(new URL(bridgeUrl).hostname, '127.0.0.1');
          assert.equal(
            (await fetch(`${bridgeUrl}/bridge/healthz`, { signal: AbortSignal.timeout(5000) }))
              .status,
            401,
          );
          const authenticated = await fetch(`${bridgeUrl}/bridge/healthz`, {
            headers: { Authorization: `Bearer ${bridgeToken}` },
            signal: AbortSignal.timeout(5000),
          });
          assert.equal(authenticated.status, 200);
          assert.equal(((await authenticated.json()) as { ok: boolean }).ok, true);
          const previewPort = 18987;
          await exec(
            first,
            `nohup python3 -m http.server ${previewPort} --bind 127.0.0.1 --directory /workspace >/tmp/exec-preview.log 2>&1 </dev/null &`,
          );
          await eventually(
            () => backend.exec(first, `curl -fsS http://127.0.0.1:${previewPort}/ >/dev/null`),
            (result) => result.exitCode === 0,
            15_000,
          );
          const { url } = await execBackend.previewUrl(first, previewPort);
          assert.equal(new URL(url).hostname, '127.0.0.1');
          await Promise.all(
            Array.from({ length: 3 }, async () => {
              const response = await fetch(
                `${url}/${encodeURIComponent("binary file ' quote.bin")}`,
                {
                  signal: AbortSignal.timeout(15_000),
                },
              );
              assert.equal(response.status, 200);
              assert.deepEqual(Buffer.from(await response.arrayBuffer()), binary);
            }),
          );
        },
      );

      let generatedEnvIdentity = '';
      await t.test(
        'an SDK-style generated agent environment is installed atomically with private permissions',
        async () => {
          await uploadText(
            first,
            "export AGENTBOX_TEST_PERSISTED='harmless-integration-fixture'\n",
            '/tmp/integration-agent.env',
          );
          await exec(
            first,
            'install -m 600 /tmp/integration-agent.env /run/agentbox/agent.env.new && ' +
              'mv -f /run/agentbox/agent.env.new /run/agentbox/agent.env && rm /tmp/integration-agent.env',
          );
          assert.equal(
            await exec(first, 'stat -c "%U:%G:%a" /run/agentbox/agent.env'),
            'vscode:vscode:600',
          );
          generatedEnvIdentity = await exec(first, 'stat -c "%u:%g:%a:%i" /run/agentbox/agent.env');
        },
      );

      await t.test(
        'stop/start retains the claim, files, settings, binary and bridge identity',
        async () => {
          await backend.stop(first);
          assert.equal(await backend.state(first), 'stopped');
          assert.ok(
            (await backend.list!()).some(
              (box) => box.sandboxId === first.sandboxId && box.state === 'stopped',
            ),
          );
          await runner.run(['get', 'pvc', names.pvc, '-o', 'name'], identity);
          await backend.start(first);
          assert.equal(await exec(first, 'cat "$HOME/home-marker"'), 'durable');
          assert.match(await exec(first, 'cat "$HOME/.profile"'), /keep-my-profile/);
          assert.equal(await exec(first, 'agentbox-ci-native'), 'fixture-native-1.0.0');
          assert.equal(
            await exec(first, '. /run/agentbox/agent.env; printf "%s" "$AGENTBOX_TEST_PERSISTED"'),
            'harmless-integration-fixture',
          );
          assert.equal(
            await exec(first, 'stat -c "%u:%g:%a:%i" /run/agentbox/agent.env'),
            generatedEnvIdentity,
          );
          await bridge(first, bridgeToken);
          await rm(download);
          await backend.downloadFile(first, remote, download);
          assert.deepEqual(await readFile(download), binary);
        },
      );

      await t.test(
        'controller-driven Pod replacement recovers without provider.start',
        async () => {
          await exec(
            first,
            'mkdir -p /run/agentbox/stale-ci-directory && ' +
              'printf stale > /run/agentbox/stale-ci-directory/cache && ' +
              'printf stale > /run/agentbox/stale-ci-sentinel && ' +
              'printf 999999 > /run/agentbox/stale-ci.pid && ' +
              'printf incomplete > /run/agentbox/agent.env.new && ' +
              'printf incomplete > /run/agentbox/.agent-env-abandoned',
          );
          const old = await runner.json<{ metadata: { uid: string } }>(
            ['get', 'pod', names.pod, '-o', 'json'],
            identity,
          );
          await runner.run(['delete', 'pod', names.pod, '--wait=true', '--timeout=90s'], identity);
          await eventually(
            async () =>
              runner.json<{
                metadata: { uid: string };
                status?: { conditions?: Array<{ type: string; status: string }> };
              }>(['get', 'pod', names.pod, '-o', 'json'], identity),
            (pod) =>
              pod.metadata.uid !== old.metadata.uid &&
              Boolean(
                pod.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'),
              ),
          );
          assert.equal(await exec(first, 'cat "$HOME/home-marker"'), 'durable');
          assert.equal(await exec(first, 'agentbox-ci-native'), 'fixture-native-1.0.0');
          assert.equal(
            await exec(first, '. /run/agentbox/agent.env; printf "%s" "$AGENTBOX_TEST_PERSISTED"'),
            'harmless-integration-fixture',
          );
          assert.equal(
            await exec(first, 'stat -c "%u:%g:%a:%i" /run/agentbox/agent.env'),
            generatedEnvIdentity,
          );
          await exec(
            first,
            'test ! -e /run/agentbox/stale-ci-directory && ' +
              'test ! -e /run/agentbox/stale-ci-sentinel && test ! -e /run/agentbox/stale-ci.pid && ' +
              'test ! -e /run/agentbox/agent.env.new && test ! -e /run/agentbox/.agent-env-abandoned',
          );
          await bridge(first, bridgeToken);
        },
      );

      await t.test('destroy removes workload, Service and its PVC', async () => {
        await backend.destroy(first);
        assert.equal(await backend.get(first.sandboxId), null);
        for (const [type, name] of [
          ['statefulset', names.statefulSet],
          ['service', names.service],
          ['pvc', names.pvc],
        ]) {
          const result = await runner.run(
            ['get', type!, name!, '--ignore-not-found', '-o', 'name'],
            identity,
          );
          assert.equal(result.stdout.trim(), '');
        }
        assert.equal((await backend.list!()).length, 1);
      });

      await t.test(
        'developer RBAC permits own boxes and denies cross-namespace access',
        async (rbacTest) => {
          const accessDirectory = await mkdtemp(join(temporary, 'developers-'));
          const example = await readFile(join(root, 'examples/namespace-rbac.yaml'), 'utf8');
          const cleanup: Array<{ path: string; uid: string }> = [];
          const developers: Array<{
            config: ResolvedConfig;
            backend: KubernetesBackend;
            handle: CloudHandle;
            identity: BoxIdentity;
            username: string;
            uid: string;
          }> = [];
          try {
            // Only public cluster material is copied; admin users/client keys never enter
            // either developer kubeconfig or a captured config-view result.
            const authority = await runner.run(
              [
                'config',
                'view',
                '--minify',
                '--flatten',
                '--raw',
                '-o',
                'jsonpath={.clusters[0].cluster.certificate-authority-data}',
              ],
              config,
            );
            assert.ok(authority.stdout.trim(), 'The kind cluster must expose its public CA');
            for (const name of ['alice', 'bob']) {
              const developerNamespace = `abx-dev-${randomUUID().slice(0, 8)}-${name}`;
              const developerContext = `${context}-${name}`;
              const username = `system:serviceaccount:${developerNamespace}:developer`;
              const readerName = `${developerNamespace}-reader`;
              const administrator = { ...config, namespace: developerNamespace };
              for (const document of parseAllDocuments(example)) {
                assert.equal(document.errors.length, 0, 'The checked-in RBAC example must parse');
                const kind = document.get('kind');
                if (kind === 'Namespace') {
                  document.setIn(['metadata', 'name'], developerNamespace);
                }
                if (document.hasIn(['metadata', 'namespace'])) {
                  document.setIn(['metadata', 'namespace'], developerNamespace);
                }
                if (kind === 'ClusterRole' || kind === 'ClusterRoleBinding') {
                  document.setIn(['metadata', 'name'], readerName);
                }
                if (kind === 'ClusterRole') {
                  document.setIn(['rules', 0, 'resourceNames'], [developerNamespace]);
                }
                if (kind === 'ClusterRoleBinding') {
                  document.setIn(['roleRef', 'name'], readerName);
                }
                if (kind === 'RoleBinding' || kind === 'ClusterRoleBinding') {
                  document.setIn(['subjects', 0, 'name'], username);
                }
                const created = await runner.json<{ metadata: { uid: string } }>(
                  ['create', '-f', '-', '-o', 'json'],
                  administrator,
                  { input: document.toString() },
                );
                // Exclusive create establishes ownership. Namespace deletion covers its
                // Role, binding, account and any partially provisioned box resources.
                const path =
                  kind === 'Namespace'
                    ? `/api/v1/namespaces/${developerNamespace}`
                    : kind === 'ClusterRole'
                      ? `/apis/rbac.authorization.k8s.io/v1/clusterroles/${readerName}`
                      : kind === 'ClusterRoleBinding'
                        ? `/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/${readerName}`
                        : undefined;
                if (path) {
                  assert.ok(created.metadata.uid);
                  cleanup.push({ path, uid: created.metadata.uid });
                }
              }
              await runner.run(['create', 'serviceaccount', 'developer'], administrator);
              const token = await runner.run(
                ['create', 'token', 'developer', '--duration=30m'],
                administrator,
              );
              assert.ok(token.stdout.trim(), 'The test-owned service account must receive a token');
              const kubeconfig = join(accessDirectory, `${name}.json`);
              await writeFile(
                kubeconfig,
                JSON.stringify({
                  apiVersion: 'v1',
                  kind: 'Config',
                  'current-context': developerContext,
                  clusters: [
                    {
                      name: 'kind',
                      cluster: {
                        server: config.server,
                        'certificate-authority-data': authority.stdout.trim(),
                      },
                    },
                  ],
                  contexts: [
                    {
                      name: developerContext,
                      context: { cluster: 'kind', user: name, namespace: developerNamespace },
                    },
                  ],
                  users: [{ name, user: { token: token.stdout.trim() } }],
                }),
                { flag: 'wx', mode: 0o600 },
              );
              assert.equal((await stat(kubeconfig)).mode & 0o777, 0o600);
              const developerConfig = await resolveConfig(runner, {
                context: developerContext,
                namespace: developerNamespace,
                kubeconfig,
                image,
                cpu: config.cpu,
                memoryGiB: config.memoryGiB,
                diskGiB: config.diskGiB,
                startupTimeoutMs: config.startupTimeoutMs,
              });
              const authenticated = await runner.json<{
                status: { userInfo: { username: string } };
              }>(['auth', 'whoami', '-o', 'json'], developerConfig);
              assert.equal(authenticated.status.userInfo.username, username);
              await runner.run(
                ['get', 'namespace', developerNamespace, '-o', 'name'],
                developerConfig,
              );
              const developerBackend = createKubernetesBackend({
                runner,
                resolveConfig: async () => developerConfig,
                forwards,
              });
              const handle = await developerBackend.provision({ name: 'developer-box', image });
              const developerIdentity = decodeIdentity(handle.sandboxId);
              const workload = await runner.json<{ metadata: { uid: string } }>(
                ['get', 'statefulset', developerIdentity.name, '-o', 'json'],
                developerConfig,
              );
              assert.ok(workload.metadata.uid);
              developers.push({
                config: developerConfig,
                backend: developerBackend,
                handle,
                identity: developerIdentity,
                username,
                uid: workload.metadata.uid,
              });
            }
            for (const developer of developers) {
              assert.deepEqual(
                (await developer.backend.list!()).map((box) => box.sandboxId),
                [developer.handle.sandboxId],
              );
              const seeded = await developer.backend.exec(
                developer.handle,
                `printf '%s' '${developer.config.namespace}' > /workspace/developer-marker`,
              );
              assert.equal(seeded.exitCode, 0, seeded.stderr);
              await developer.backend.stop(developer.handle);
              assert.equal(await developer.backend.state(developer.handle), 'stopped');
              await developer.backend.start(developer.handle);
              assert.equal(await developer.backend.state(developer.handle), 'running');
            }
            assert.equal(developers.length, 2);
            for (const [attacker, victim] of [
              [developers[0]!, developers[1]!],
              [developers[1]!, developers[0]!],
            ] as const) {
              const victimNamespace = victim.config.namespace;
              const forbiddenForward = {
                ...victim.identity,
                context: attacker.config.context,
                kubeconfig: attacker.config.kubeconfig,
              };
              try {
                await assert.rejects(
                  execForwards.ensure(forbiddenForward, 8788, 'exec'),
                  (error: unknown) =>
                    error instanceof Error &&
                    error.message.includes('(Forbidden)') &&
                    error.message.includes(attacker.username) &&
                    error.message.includes(victimNamespace),
                );
              } finally {
                await execForwards.stop(forbiddenForward);
              }
              const probes = [
                {
                  args: [
                    'get',
                    '--raw',
                    `/apis/apps/v1/namespaces/${victimNamespace}/statefulsets`,
                  ],
                  verb: 'list',
                  resource: 'statefulsets',
                },
                {
                  args: [
                    'create',
                    '--raw',
                    `/api/v1/namespaces/${victimNamespace}/pods/${resourceNames(victim.identity).pod}/exec?container=${CONTAINER_NAME}&command=true&stdout=true&stderr=true`,
                    '-f',
                    '-',
                  ],
                  input: '',
                  verb: 'create',
                  resource: 'pods/exec',
                },
                {
                  args: [
                    'delete',
                    '--raw',
                    `/apis/apps/v1/namespaces/${victimNamespace}/statefulsets/${victim.identity.name}`,
                    '-f',
                    '-',
                  ],
                  input: JSON.stringify({
                    apiVersion: 'v1',
                    kind: 'DeleteOptions',
                    preconditions: { uid: victim.uid },
                  }),
                  verb: 'delete',
                  resource: 'statefulsets',
                },
              ];
              for (const probe of probes) {
                // A victim's saved handle contains their kubeconfig path. Explicit raw
                // requests keep the attacker's identity while targeting the other box.
                const denied = await runner.run(probe.args, attacker.config, {
                  input: probe.input,
                  allowFailure: true,
                });
                assert.notEqual(denied.exitCode, 0);
                assert.match(denied.stderr, /\(Forbidden\)/);
                assert.ok(denied.stderr.includes(`User "${attacker.username}"`), denied.stderr);
                assert.ok(
                  denied.stderr.includes(`cannot ${probe.verb} resource "${probe.resource}"`),
                  denied.stderr,
                );
                assert.ok(denied.stderr.includes(`namespace "${victimNamespace}"`), denied.stderr);
              }
              const retained = await victim.backend.exec(
                victim.handle,
                'cat /workspace/developer-marker',
              );
              assert.equal(retained.exitCode, 0, retained.stderr);
              assert.equal(retained.stdout, victimNamespace);
            }
            for (const developer of developers) {
              await developer.backend.destroy(developer.handle);
              assert.equal(await developer.backend.get(developer.handle.sandboxId), null);
              assert.deepEqual(await developer.backend.list!(), []);
            }
          } finally {
            for (const owned of cleanup.reverse()) {
              try {
                await runner.run(['delete', '--raw', owned.path, '-f', '-'], config, {
                  input: JSON.stringify({
                    apiVersion: 'v1',
                    kind: 'DeleteOptions',
                    preconditions: { uid: owned.uid },
                    propagationPolicy: 'Background',
                  }),
                });
              } catch (error) {
                rbacTest.diagnostic(`RBAC fixture cleanup: ${String(error)}`);
              }
            }
            await rm(accessDirectory, { recursive: true, force: true });
          }
        },
      );

      await t.test(
        'actual SDK create seeds native accounts and a Git workspace with a capable cold host relay',
        {
          timeout: 6 * 60_000,
        },
        async (sdkTest) => {
          const runtimeDirectory = process.env.AGENTBOX_CLI_RUNTIME_DIR;
          assert.ok(
            runtimeDirectory,
            'Install @madarco/agentbox@0.34.0 and supply its normal AGENTBOX_CLI_RUNTIME_DIR stamp',
          );
          assert.equal(process.env.AGENTBOX_CLI_VERSION, '0.34.0');
          const cliEntry = resolve(runtimeDirectory, '..', 'bin', 'agentbox.js');
          await stat(cliEntry);
          await stat(join(runtimeDirectory, '_shared', 'ctl.cjs'));
          assert.equal(
            process.env.AGENTBOX_RELAY_BIN,
            undefined,
            'The test must not hide cold SDK relay resolution behind an explicit relay binary',
          );
          assert.equal(
            process.env.AGENTBOX_CLI_ENTRY,
            undefined,
            'The provider must derive the real CLI entry from its normal runtime stamp',
          );
          await assertNoExistingRelay();
          // Never inspect or overwrite a developer's account/configuration files.
          // The SDK uses the real home, so this scenario requires disposable CI state.
          for (const path of [
            '.claude',
            '.claude.json',
            '.codex',
            '.agentbox/accounts.json',
            '.agentbox/auth.json',
            '.agentbox/credentials',
            '.agentbox/secrets.env',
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
            assert.fail(`SDK account integration requires a clean CI home; ${path} exists`);
          }
          for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY']) {
            assert.ok(!process.env[key], `SDK account integration must not use ${key}`);
          }

          const relayPort = await unusedPort();
          const relayUrl = `http://127.0.0.1:${relayPort}`;
          const previous = new Map(
            [
              'AGENTBOX_RELAY_PORT',
              'AGENTBOX_K8S_CONFIG',
              'AGENTBOX_RELAY_BIN',
              'AGENTBOX_CLI_ENTRY',
            ].map((key) => [key, process.env[key]]),
          );
          process.env.AGENTBOX_RELAY_PORT = String(relayPort);
          process.env.AGENTBOX_K8S_CONFIG = providerConfigPath;
          let provider: Provider | undefined;
          let created: BoxRecord | undefined;
          let attemptedCreate = false;
          const logs: string[] = [];
          const hostFixtures: string[] = [];
          const credentials = [
            {
              agent: 'claude',
              path: '/home/vscode/.claude/.credentials.json',
              contents: `${JSON.stringify({
                claudeAiOauth: {
                  accessToken: 'synthetic-claude-access-token',
                  refreshToken: 'synthetic-claude-refresh-token',
                  expiresAt: 4_102_444_800_000,
                  accountUuid: 'synthetic-claude-account',
                },
              })}\n`,
            },
            {
              agent: 'codex',
              path: '/home/vscode/.codex/auth.json',
              contents: `${JSON.stringify({
                tokens: {
                  access_token: 'synthetic-codex-access-token',
                  refresh_token: 'synthetic-codex-refresh-token',
                  account_id: 'synthetic-codex-account',
                },
              })}\n`,
            },
          ];
          async function writeHostFixture(path: string, contents: string): Promise<void> {
            const file = await open(path, 'wx', 0o600);
            hostFixtures.push(path);
            try {
              await file.writeFile(contents);
            } finally {
              await file.close();
            }
          }
          async function assertCredentials(handle: CloudHandle): Promise<void> {
            for (const credential of credentials) {
              const result = await backend.exec(handle, `cat ${credential.path}`);
              assert.equal(result.exitCode, 0, result.stderr || result.stdout);
              assert.equal(
                result.stdout,
                credential.contents,
                `${credential.agent} credential bytes`,
              );
              assert.equal(
                await exec(handle, `stat -Lc "%U:%G:%a" ${credential.path}`),
                'vscode:vscode:600',
              );
            }
          }
          async function relayJson<T>(path: string): Promise<T> {
            const response = await fetch(`${relayUrl}${path}`, {
              signal: AbortSignal.timeout(3000),
            });
            assert.equal(response.status, 200, `Host relay ${path} must succeed`);
            return (await response.json()) as T;
          }
          try {
            const { createKubernetesProviderModule } = await import('../../src/index.js');
            const { readState } = await import('@madarco/agentbox-provider-sdk');
            assert.equal(
              (await readState()).boxes.length,
              0,
              'SDK integration requires a disposable home with no existing AgentBox boxes',
            );
            await mkdir(join(homedir(), '.agentbox'), { recursive: true });
            for (const credential of credentials) {
              await writeHostFixture(
                join(homedir(), '.agentbox', `${credential.agent}-credentials.json`),
                credential.contents,
              );
            }
            await writeHostFixture(
              join(homedir(), '.claude.json'),
              JSON.stringify({
                theme: 'light',
                installMethod: 'npm',
                hasCompletedOnboarding: true,
              }),
            );
            provider = createKubernetesProviderModule({
              runner,
              resolveConfig: async () => config,
              forwards,
              backend: {
                ...backend,
                async provision(request) {
                  const handle = await backend.provision(request);
                  handles.push(handle);
                  identities.push(decodeIdentity(handle.sandboxId));
                  // An existing binary bypasses the installer's separate credential
                  // fallback, exposing the cloud stager regression. Only the agent
                  // executables/post-install layout are fixtures; credentials must
                  // arrive through the actual SDK and Kubernetes upload/extract path.
                  for (const { agent } of credentials) {
                    await uploadText(
                      handle,
                      `#!/bin/sh\nprintf '%s\\n' 'synthetic-${agent}-binary'\n`,
                      `/home/vscode/.local/bin/${agent}`,
                    );
                  }
                  await exec(
                    handle,
                    'chmod 0755 /home/vscode/.local/bin/claude /home/vscode/.local/bin/codex && ' +
                      'mkdir -p /home/vscode/.claude /home/vscode/.codex ' +
                      '/home/vscode/.agentbox-creds/claude /home/vscode/.agentbox-creds/codex && ' +
                      'ln -s /home/vscode/.agentbox-creds/claude/.credentials.json /home/vscode/.claude/.credentials.json && ' +
                      'ln -s /home/vscode/.agentbox-creds/codex/auth.json /home/vscode/.codex/auth.json && ' +
                      'ln -s /home/vscode/.claude/_claude.json /home/vscode/.claude.json',
                  );
                  return handle;
                },
              },
            }).provider;
            const plugins = await runFile(process.execPath, [cliEntry, 'plugin', 'list'], {
              timeout: 30_000,
            });
            assert.match(
              plugins.stdout,
              /kubernetes/,
              'Register the built provider with the actual CLI before the SDK test',
            );
            await assert.rejects(
              fetch(`${relayUrl}/healthz`, { signal: AbortSignal.timeout(500) }),
              (error: unknown) =>
                error instanceof TypeError &&
                (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED',
              'The host relay must refuse connections before create',
            );
            const fixture = join(temporary, 'sdk-workspace');
            await mkdir(fixture);
            const git = (args: string[]) =>
              runFile('git', ['-C', fixture, ...args], { timeout: 15_000 });
            await git(['init', '--initial-branch=main']);
            await git(['config', 'user.name', 'AgentBox Integration']);
            await git(['config', 'user.email', 'agentbox-integration@example.invalid']);
            await git(['config', 'core.hooksPath', '/dev/null']);
            await writeFile(join(fixture, 'agentbox.yaml'), '{}\n');
            await writeFile(join(fixture, 'tracked.txt'), 'committed fixture\n');
            await git(['add', '--', 'agentbox.yaml', 'tracked.txt']);
            await git(['-c', 'commit.gpgsign=false', 'commit', '-m', 'Integration fixture']);
            await writeFile(join(fixture, 'tracked.txt'), 'uncommitted tracked edit\n');
            await writeFile(join(fixture, 'untracked.txt'), 'untracked fixture\n');

            attemptedCreate = true;
            const built = await provider.create({
              workspacePath: fixture,
              projectRoot: fixture,
              name: 'sdk-smoke',
              image,
              agents: ['claude', 'codex'],
              // Initial account seeding is independent of the live credential watcher.
              credentialSync: false,
              persistent: false,
              withPlaywright: false,
              withEnv: false,
              providerOptions: { portless: false },
              onLog: (line) => logs.push(line),
            });
            created = built.record;
            assert.equal(created.provider, 'kubernetes');
            assert.deepEqual(created.agents, ['claude', 'codex']);
            assert.ok(created.cloud?.sandboxId);
            assert.ok(created.cloud.bridgeToken);
            const sdkHandle = { sandboxId: created.cloud.sandboxId };
            await assertCredentials(sdkHandle);
            const claudeConfig = JSON.parse(
              await exec(sdkHandle, 'cat /home/vscode/.claude.json'),
            ) as { theme?: string; installMethod?: string };
            assert.equal(claudeConfig.theme, 'light');
            assert.equal(claudeConfig.installMethod, 'native');
            assert.ok(
              !logs.some((line) => line.includes('no host credential stager')),
              'Selected native agents must have their SDK credential stagers registered',
            );
            assert.equal(
              await exec(sdkHandle, 'git -C /workspace branch --show-current'),
              'agentbox/sdk-smoke',
            );
            assert.equal(
              await exec(sdkHandle, 'cat /workspace/tracked.txt'),
              'uncommitted tracked edit',
            );
            assert.equal(
              await exec(sdkHandle, 'cat /workspace/untracked.txt'),
              'untracked fixture',
            );
            assert.equal(
              await exec(sdkHandle, 'stat -c "%U:%G:%a" /run/agentbox/agent.env'),
              'vscode:vscode:600',
            );
            // SDK 4.6 persists identity in the login-shell file, while daemon flags
            // are exported to bootstrap and credentialSync is in the Pod's env.
            assert.equal(
              await exec(
                sdkHandle,
                '. /etc/agentbox/box.env; printf "%s:%s" ' +
                  '"$AGENTBOX_BOX_ID" "$AGENTBOX_BOX_KIND"',
              ),
              `${created.id}:cloud`,
            );
            const sdkIdentity = decodeIdentity(sdkHandle.sandboxId);
            const workload = await runner.json<{
              spec: {
                template: {
                  spec: {
                    containers: Array<{
                      name: string;
                      env?: Array<{ name: string; value?: string }>;
                    }>;
                  };
                };
              };
            }>(['get', 'statefulset', sdkIdentity.name, '-o', 'json'], sdkIdentity);
            assert.equal(
              workload.spec.template.spec.containers
                .find((container) => container.name === CONTAINER_NAME)
                ?.env?.find((variable) => variable.name === 'AGENTBOX_CREDENTIAL_SYNC')?.value,
              '0',
            );
            assert.ok(
              logs.some(
                (line) => line.includes('dockerd=disabled') && line.includes('vnc=disabled'),
              ),
              'The actual bootstrap must report Docker-in-Docker and VNC disabled',
            );
            const health = await eventually(
              () =>
                relayJson<{
                  ok: boolean;
                  boxes: number;
                  cliEntry: boolean;
                  version: string;
                  pid: number;
                }>('/healthz'),
              (value) => value.ok && value.boxes >= 1 && value.cliEntry,
              30_000,
            );
            assert.equal(health.version, '0.34.0');
            assert.ok(Number.isSafeInteger(health.pid) && health.pid > 0);
            const registered = await eventually(
              async () => {
                const registration = await relayJson<{
                  boxes: Array<{ boxId: string; name: string; projectIndex?: number }>;
                }>('/admin/registry');
                return registration.boxes.find((box) => box.boxId === created!.id);
              },
              (box) => box !== undefined,
              30_000,
            );
            assert.ok(
              registered,
              'SDK create must actually register the box; a caught registration error is a test failure',
            );
            assert.equal(registered.name, 'sdk-smoke');
            assert.equal(registered.projectIndex, created.projectIndex);
            // The pinned SDK's classic host registration does not send worktrees;
            // workspace contents/branch are verified in-box, and its host path in
            // the BoxRecord, instead of asserting a control-plane-only wire field.
            assert.equal(created.workspacePath, fixture);
            assert.ok(
              !logs.some((line) => /relay ensure failed/i.test(line)),
              'Cold relay startup must succeed rather than be swallowed by the SDK',
            );
            const sdkBridge = await bridge(sdkHandle, created.cloud.bridgeToken);
            assert.equal(
              (await fetch(`${sdkBridge}/bridge/healthz`, { signal: AbortSignal.timeout(3000) }))
                .status,
              401,
            );

            await provider.stop(created);
            assert.equal(await backend.state(sdkHandle), 'stopped');
            created = await provider.start(created);
            await assertCredentials(sdkHandle);
            assert.equal(
              await exec(sdkHandle, 'cat /workspace/tracked.txt'),
              'uncommitted tracked edit',
            );
            assert.equal(
              await exec(sdkHandle, 'stat -c "%U:%G:%a" /run/agentbox/agent.env'),
              'vscode:vscode:600',
            );
            assert.equal(
              await exec(sdkHandle, 'printf "%s" "$AGENTBOX_CREDENTIAL_SYNC"', 'root'),
              '0',
            );
            await bridge(sdkHandle, created.cloud!.bridgeToken!);
            await provider.destroy(created);
            const destroyedId = created.id;
            created = undefined;
            assert.equal(await backend.get(sdkHandle.sandboxId), null);
            assert.ok(!(await readState()).boxes.some((box) => box.id === destroyedId));
            const afterDestroy = await relayJson<{ boxes: Array<{ boxId: string }> }>(
              '/admin/registry',
            );
            assert.ok(!afterDestroy.boxes.some((box) => box.boxId === destroyedId));
          } catch (error) {
            if (logs.length) {
              sdkTest.diagnostic(
                `SDK lifecycle progress (last 30 lines):\n${logs.slice(-30).join('\n')}`,
              );
            }
            throw error;
          } finally {
            if (created && provider) {
              try {
                await provider.destroy(created);
              } catch (error) {
                sdkTest.diagnostic(`SDK box cleanup: ${String(error)}`);
              }
            }
            // Only a cold, test-owned relay may have been started above. Use the
            // ordinary CLI lifecycle so its pollers and pidfile are cleaned too.
            if (attemptedCreate) {
              try {
                await runFile(process.execPath, [cliEntry, 'relay', 'stop'], { timeout: 30_000 });
              } catch (error) {
                sdkTest.diagnostic(`SDK relay cleanup: ${String(error)}`);
              }
            }
            for (const [key, value] of previous) {
              if (value === undefined) {
                delete process.env[key];
              } else {
                process.env[key] = value;
              }
            }
            for (const path of hostFixtures) {
              await rm(path, { force: true });
            }
          }
        },
      );
    } finally {
      // No shared namespace/resources are touched. The suite owns this random namespace.
      for (const handle of handles) {
        try {
          await backend.destroy(handle);
        } catch (error) {
          t.diagnostic(`Cleanup: ${String(error)}`);
        }
      }
      for (const identity of identities) {
        for (const manager of [forwards, execForwards]) {
          try {
            await manager.stop(identity);
          } catch (error) {
            t.diagnostic(`Forward cleanup: ${String(error)}`);
          }
        }
      }
      if (namespaceCreated) {
        await runner.run(['delete', 'namespace', namespace, '--wait=false'], config, {
          allowFailure: true,
        });
      }
      await rm(temporary, { recursive: true, force: true });
    }
  },
);
