import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { CloudHandle } from '@madarco/agentbox-provider-sdk';
import { createKubernetesBackend } from '../../src/backend.js';
import { resolveConfig } from '../../src/config.js';
import { decodeIdentity } from '../../src/identity.js';
import { createKubectlRunner } from '../../src/kubectl.js';
import { resourceNames } from '../../src/manifests.js';
import { createForwardManager } from '../../src/port-forward.js';
import type { BoxIdentity } from '../../src/types.js';

const runFile = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

async function eventually<T>(check: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 120_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < until) {
    try {
      const value = await check();
      if (accept(value)) return value;
      last = value;
    } catch (error) { last = error; }
    await delay(750);
  }
  throw new Error(`Condition did not become true: ${String(last)}`);
}

test('kind: persistent boxes, byte-exact transfer, lifecycle and automatic bridge recovery', {
  skip: process.env.AGENTBOX_K8S_INTEGRATION !== '1',
  timeout: 15 * 60_000,
}, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'agentbox-k8s-kind-'));
  const namespace = `abx-it-${randomUUID().slice(0, 8)}`;
  const context = process.env.AGENTBOX_K8S_CONTEXT ?? 'kind-agentbox-ci';
  const image = process.env.AGENTBOX_K8S_IMAGE ?? 'agentbox-k8s-runtime:ci';
  const runner = createKubectlRunner({ timeoutMs: 180_000 });
  const config = await resolveConfig(runner, {
    context, namespace, image, kubeconfig: process.env.KUBECONFIG,
    cpu: 0.5, memoryGiB: 1, diskGiB: 1, startupTimeoutMs: 240_000,
  });
  // This suite is deliberately confined to a local ephemeral kind cluster.
  assert.ok(config.context.startsWith('kind-'), 'Integration tests require a kind context');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(config.server).hostname),
    'Integration tests require a localhost API endpoint');
  const forwards = createForwardManager({ runner, stateDir: join(temporary, 'forwards'), startupTimeoutMs: 30_000 });
  const backend = createKubernetesBackend({ runner, resolveConfig: async () => config, forwards });
  const handles: CloudHandle[] = [];
  const identities: BoxIdentity[] = [];
  let namespaceCreated = false;

  async function exec(handle: CloudHandle, command: string, user?: string): Promise<string> {
    const result = await backend.exec(handle, command, user ? { user } : undefined);
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    return result.stdout.trim();
  }
  async function uploadText(handle: CloudHandle, text: string, destination: string): Promise<void> {
    const source = join(temporary, randomUUID());
    await writeFile(source, text);
    await backend.uploadFile(handle, source, destination);
  }
  async function bridge(handle: CloudHandle, token: string): Promise<string> {
    const { url } = await backend.previewUrl(handle, 8788);
    await eventually(async () => {
      const response = await fetch(`${url}/bridge/healthz`, {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000),
      });
      return { status: response.status, body: await response.json() as { ok?: boolean } };
    }, result => result.status === 200 && result.body.ok === true);
    return url;
  }

  try {
    await runner.run(['create', 'namespace', namespace], config);
    namespaceCreated = true;
    await t.test('local configuration command selects the existing cluster', async () => {
      const configPath = join(temporary, 'provider-config.json');
      await runFile(process.execPath, [join(root, 'dist/cli.js'), 'configure',
        '--context', context, '--namespace', namespace, '--image', image,
        '--kubeconfig', config.kubeconfig,
      ], { env: { ...process.env, AGENTBOX_K8S_CONFIG: configPath }, timeout: 30_000 });
      const saved = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
      assert.equal(saved.context, context);
      assert.equal(saved.namespace, namespace);
      assert.equal(saved.image, image);
    });

    const bridgeToken = `integration-bridge-${randomUUID()}`;
    const relayToken = `integration-relay-${randomUUID()}`;
    const boxId = `integration-${randomUUID()}`;
    const first = await backend.provision({ name: 'first', image, env: {
      AGENTBOX_BOX_ID: boxId,
      AGENTBOX_BOX_NAME: 'first',
      AGENTBOX_BOX_KIND: 'cloud',
      AGENTBOX_RELAY_URL: 'http://127.0.0.1:8788',
      AGENTBOX_RELAY_TOKEN: relayToken,
      AGENTBOX_BRIDGE_TOKEN: bridgeToken,
      AGENTBOX_CREDENTIAL_SYNC: '0',
    } });
    handles.push(first);
    const identity = decodeIdentity(first.sandboxId);
    identities.push(identity);
    const names = resourceNames(identity);

    await t.test('runtime supports both execution users and persistent npm prefix', async () => {
      assert.equal(await exec(first, 'id -un'), 'vscode');
      assert.equal(await exec(first, 'id -un', 'root'), 'root');
      assert.equal(await exec(first, 'printf "%s" "$HOME"'), '/home/vscode');
      assert.equal(await exec(first, 'npm prefix -g', 'root'), '/home/vscode/.local/share/npm');
      assert.match(await exec(first, 'agentbox-ctl --help'), /bootstrap/);
      await exec(first, 'test -w /home/vscode && test -w /workspace && test -f /run/agentbox-k8s-ready');
      await exec(first, 'printf "# keep-my-profile\\n" >> "$HOME/.profile"; printf "durable\\n" > "$HOME/home-marker"');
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
      assert.ok(files.some(file => file.name === "binary file ' quote.bin" && !file.isDir));
    });

    await t.test('npm-installed native-style binary is stored on the PVC', async () => {
      await uploadText(first, JSON.stringify({ name: 'agentbox-ci-native', version: '1.0.0',
        bin: { 'agentbox-ci-native': 'bin.js' } }), '/workspace/fixture-agent/package.json');
      await uploadText(first, '#!/usr/bin/env node\nprocess.stdout.write("fixture-native-1.0.0\\n");\n', '/workspace/fixture-agent/bin.js');
      await exec(first, 'chmod +x /workspace/fixture-agent/bin.js && npm pack --ignore-scripts --pack-destination /workspace /workspace/fixture-agent', 'root');
      await exec(first, 'npm install -g --ignore-scripts --offline /workspace/agentbox-ci-native-1.0.0.tgz', 'root');
      assert.equal(await exec(first, 'agentbox-ci-native'), 'fixture-native-1.0.0');
    });

    await t.test('a second box is independently listed', async () => {
      const second = await backend.provision({ name: 'second', image });
      handles.push(second);
      identities.push(decodeIdentity(second.sandboxId));
      const boxes = await backend.list!();
      assert.equal(boxes.length, 2);
      assert.ok(boxes.some(box => box.sandboxId === first.sandboxId));
      assert.ok(boxes.some(box => box.sandboxId === second.sandboxId));
      assert.equal(await exec(second, 'test ! -e /home/vscode/home-marker && printf independent'), 'independent');
    });

    await t.test('the real control runtime and authenticated bridge start', async () => {
      await uploadText(first, '{}\n', '/workspace/agentbox.yaml');
      await uploadText(first, `AGENTBOX_BOX_ID='${boxId}'\nAGENTBOX_BOX_NAME=first\nAGENTBOX_BOX_KIND=cloud\n`, '/etc/agentbox/box.env');
      await exec(first, `export AGENTBOX_BOX_ID='${boxId}' AGENTBOX_BOX_NAME=first AGENTBOX_BOX_KIND=cloud ` +
        `AGENTBOX_RELAY_URL=http://127.0.0.1:8788 AGENTBOX_RELAY_TOKEN='${relayToken}' ` +
        `AGENTBOX_BRIDGE_TOKEN='${bridgeToken}' AGENTBOX_CREDENTIAL_SYNC=0 ` +
        'AGENTBOX_LAUNCH_DOCKERD=0 AGENTBOX_VNC_ENABLED=0; agentbox-ctl bootstrap');
      const url = await bridge(first, bridgeToken);
      assert.equal((await fetch(`${url}/bridge/healthz`, { signal: AbortSignal.timeout(3000) })).status, 401);
    });

    await t.test('stop/start retains the claim, files, settings, binary and bridge identity', async () => {
      await backend.stop(first);
      assert.equal(await backend.state(first), 'stopped');
      assert.ok((await backend.list!()).some(box => box.sandboxId === first.sandboxId && box.state === 'stopped'));
      await runner.run(['get', 'pvc', names.pvc, '-o', 'name'], identity);
      await backend.start(first);
      assert.equal(await exec(first, 'cat "$HOME/home-marker"'), 'durable');
      assert.match(await exec(first, 'cat "$HOME/.profile"'), /keep-my-profile/);
      assert.equal(await exec(first, 'agentbox-ci-native'), 'fixture-native-1.0.0');
      await bridge(first, bridgeToken);
      await rm(download);
      await backend.downloadFile(first, remote, download);
      assert.deepEqual(await readFile(download), binary);
    });

    await t.test('controller-driven Pod replacement recovers without provider.start', async () => {
      const old = await runner.json<{ metadata: { uid: string } }>(['get', 'pod', names.pod, '-o', 'json'], identity);
      await runner.run(['delete', 'pod', names.pod, '--wait=true', '--timeout=90s'], identity);
      await eventually(async () => runner.json<{
        metadata: { uid: string }; status?: { conditions?: Array<{ type: string; status: string }> };
      }>(['get', 'pod', names.pod, '-o', 'json'], identity), pod =>
        pod.metadata.uid !== old.metadata.uid && Boolean(pod.status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True')));
      assert.equal(await exec(first, 'cat "$HOME/home-marker"'), 'durable');
      assert.equal(await exec(first, 'agentbox-ci-native'), 'fixture-native-1.0.0');
      await bridge(first, bridgeToken);
    });

    await t.test('destroy removes workload, Service and its PVC', async () => {
      await backend.destroy(first);
      assert.equal(await backend.get(first.sandboxId), null);
      for (const [type, name] of [['statefulset', names.statefulSet], ['service', names.service], ['pvc', names.pvc]]) {
        const result = await runner.run(['get', type!, name!, '--ignore-not-found', '-o', 'name'], identity);
        assert.equal(result.stdout.trim(), '');
      }
      assert.equal((await backend.list!()).length, 1);
    });
  } finally {
    // No shared namespace/resources are touched. The suite owns this random namespace.
    for (const handle of handles) {
      try { await backend.destroy(handle); } catch (error) { t.diagnostic(`Cleanup: ${String(error)}`); }
    }
    for (const identity of identities) {
      try { await forwards.stop(identity); } catch (error) { t.diagnostic(`Forward cleanup: ${String(error)}`); }
    }
    if (namespaceCreated) await runner.run(['delete', 'namespace', namespace, '--wait=false'], config, { allowFailure: true });
    await rm(temporary, { recursive: true, force: true });
  }
});
