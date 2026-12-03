import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import test from 'node:test';
import { createKubernetesBackend } from '../src/backend.js';
import { decodeIdentity } from '../src/identity.js';
import { resourceNames, type KubernetesObject } from '../src/manifests.js';
import {
  INSTANCE_LABEL,
  MANAGED_BY,
  MANAGED_LABEL,
  type CommandOptions,
  type CommandResult,
  type ConfigResolver,
  type KubeTarget,
  type KubectlRunner,
  type ResolvedConfig,
} from '../src/types.js';

const config: ResolvedConfig = {
  context: 'kind-test',
  namespace: 'developers',
  kubeconfig: '/tmp/test-kubeconfig',
  server: 'https://127.0.0.1:6443',
  image: 'test/runtime:latest',
  cpu: 2,
  memoryGiB: 4,
  diskGiB: 20,
  startupTimeoutMs: 500,
  commandTimeoutMs: 3000,
  kubectl: 'kubectl',
};
const result = (stdout = '', exitCode = 0, stderr = ''): CommandResult => ({
  stdout,
  exitCode,
  stderr,
});
const clone = <T>(value: T): T => structuredClone(value);
const typeKind: Record<string, string> = {
  statefulset: 'StatefulSet',
  statefulsets: 'StatefulSet',
  service: 'Service',
  services: 'Service',
  pvc: 'PersistentVolumeClaim',
  persistentvolumeclaims: 'PersistentVolumeClaim',
  pod: 'Pod',
  pods: 'Pod',
};

/** A tiny API model with independent PVCs, controller-owned Pods and UID preconditions. */
class Cluster implements KubectlRunner {
  binary = 'kubectl';
  server = config.server;
  resources = new Map<string, KubernetesObject>();
  calls: Array<{ args: string[]; target?: KubeTarget; options?: CommandOptions }> = [];
  removed: string[] = [];
  nextUid = 0;
  failGet?: string;
  failRollout = false;
  failDeleteKind?: string;
  onCreate?: (resource: KubernetesObject) => void;
  beforeDelete?: (resource: KubernetesObject) => void;
  failNextUpload = false;

  key(kind: string, name: string) {
    return `${kind}/${name}`;
  }
  get(kind: string, name: string) {
    return this.resources.get(this.key(kind, name));
  }
  save(resource: KubernetesObject) {
    this.resources.set(this.key(resource.kind, resource.metadata.name), resource);
  }
  podFor(statefulSet: KubernetesObject) {
    const name = `${statefulSet.metadata.name}-0`;
    const pod: KubernetesObject = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name,
        namespace: config.namespace,
        uid: `pod-${++this.nextUid}`,
        resourceVersion: '1',
        labels: clone(statefulSet.metadata.labels),
        ownerReferences: [
          { kind: 'StatefulSet', uid: statefulSet.metadata.uid!, controller: true },
        ],
      },
      status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
    };
    this.save(pod);
    return pod;
  }

  async run(args: string[], target?: KubeTarget, options?: CommandOptions): Promise<CommandResult> {
    this.calls.push({ args: [...args], target, options });
    const response = await this.dispatch(args, target, options);
    if (response.exitCode && !options?.allowFailure) {
      throw new Error(response.stderr || `kubectl exited ${response.exitCode}`);
    }
    return response;
  }
  async json<T>(args: string[], target?: KubeTarget, options?: CommandOptions): Promise<T> {
    return JSON.parse((await this.run(args, target, options)).stdout) as T;
  }

  private async dispatch(
    args: string[],
    target?: KubeTarget,
    options?: CommandOptions,
  ): Promise<CommandResult> {
    if (args[0] === 'config') {
      return result(
        JSON.stringify({
          contexts: [{ name: target?.context }],
          clusters: [{ cluster: { server: this.server } }],
        }),
      );
    }
    assert.equal(
      target?.namespace,
      config.namespace,
      'every cluster operation has an explicit namespace',
    );
    assert.equal(target?.context, config.context, 'every cluster operation has its saved context');
    if (args[0] === 'get') {
      if (this.failGet) {
        throw new Error(this.failGet);
      }
      if (args[1] === 'events') {
        return result(
          JSON.stringify({
            items: [{ reason: 'FailedScheduling', message: 'Insufficient memory' }],
          }),
        );
      }
      if (args.includes('-l')) {
        return result(
          JSON.stringify({
            items: [...this.resources.values()].filter(
              (r) => r.kind === 'StatefulSet' && r.metadata.labels?.[MANAGED_LABEL] === MANAGED_BY,
            ),
          }),
        );
      }
      const resource = this.get(typeKind[args[1]!]!, args[2]!);
      return result(resource ? JSON.stringify(resource) : '');
    }
    if (args[0] === 'create') {
      const resource = JSON.parse(String(options?.input)) as KubernetesObject;
      this.onCreate?.(resource);
      if (this.get(resource.kind, resource.metadata.name)) {
        return result('', 1, 'Error from server (AlreadyExists): resource already exists');
      }
      resource.metadata.uid = `uid-${++this.nextUid}`;
      resource.metadata.resourceVersion = '1';
      resource.metadata.creationTimestamp = '2026-01-01T00:00:00Z';
      if (resource.kind === 'PersistentVolumeClaim') {
        resource.status = { phase: 'Bound' };
      }
      this.save(resource);
      if (resource.kind === 'StatefulSet') {
        this.podFor(resource);
      }
      return result(JSON.stringify(resource));
    }
    if (args[0] === 'rollout') {
      if (this.failRollout) {
        throw new Error('timed out waiting for rollout');
      }
      return result('statefulset rolling update complete');
    }
    if (args[0] === 'patch') {
      const resource = this.get('StatefulSet', args[2]!)!;
      const patch = JSON.parse(args[args.indexOf('-p') + 1]!) as Array<{
        op: string;
        path: string;
        value: unknown;
      }>;
      for (const operation of patch) {
        const path = operation.path
          .slice(1)
          .split('/')
          .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
        let object = resource as object;
        for (const key of path.slice(0, -1)) {
          object = (object as Record<string, object>)[key]!;
        }
        const key = path[path.length - 1]!;
        const fields = object as Record<string, unknown>;
        if (operation.op === 'test') {
          assert.deepEqual(
            fields[key],
            operation.value,
            'server rejects failed JSON Patch preconditions',
          );
        } else {
          fields[key] = operation.value;
        }
      }
      if (resource.spec?.replicas === 0) {
        this.resources.delete(this.key('Pod', `${resource.metadata.name}-0`));
      } else if (!this.get('Pod', `${resource.metadata.name}-0`)) {
        this.podFor(resource);
      }
      return result(JSON.stringify(resource));
    }
    if (args[0] === 'delete') {
      assert.equal(args[1], '--raw', 'delete must carry API preconditions');
      const parts = args[2]!.split('/');
      const name = parts[parts.length - 1]!;
      const kind = typeKind[parts[parts.length - 2]!]!;
      let resource = this.get(kind, name);
      if (!resource) {
        return result('', 1, 'Error from server (NotFound): missing');
      }
      this.beforeDelete?.(resource);
      resource = this.get(kind, name)!;
      if (this.failDeleteKind === kind) {
        return result('', 1, 'Error from server (Forbidden): delete denied');
      }
      const optionsBody = JSON.parse(String(options?.input));
      if (
        optionsBody.preconditions.uid !== resource.metadata.uid ||
        (optionsBody.preconditions.resourceVersion &&
          optionsBody.preconditions.resourceVersion !== resource.metadata.resourceVersion)
      ) {
        return result(
          '',
          1,
          'Error from server (Conflict): UID or resourceVersion precondition failed',
        );
      }
      this.removed.push(this.key(kind, name));
      this.resources.delete(this.key(kind, name));
      if (kind === 'StatefulSet') {
        this.resources.delete(this.key('Pod', `${name}-0`));
      }
      return result(JSON.stringify({ kind: 'Status', status: 'Success' }));
    }
    if (args[0] === 'exec') {
      const command = args.slice(args.indexOf('--') + 1);
      const bash = command.indexOf('bash');
      assert.ok(bash >= 0);
      let script = command[bash + 2]!;
      if (this.failNextUpload && options?.inputFile) {
        this.failNextUpload = false;
        script = script.replace('cat > "$tmp"', 'head -c 2 > "$tmp"; false');
      }
      // Execute the actual generated shell against a temporary local directory.
      // User selection is asserted separately; this test does not require sudo.
      return localShell(script, options);
    }
    throw new Error(`Unexpected kubectl invocation: ${args.join(' ')}`);
  }
}

async function localShell(script: string, options?: CommandOptions): Promise<CommandResult> {
  const child = spawn('bash', ['-lc', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const output = options?.outputFile
    ? createWriteStream(options.outputFile, { flags: 'wx', mode: 0o600 })
    : undefined;
  if (output) {
    child.stdout.pipe(output);
  } else {
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  }
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  child.stdin.on('error', () => {
    /* Early failing commands can close stdin before a file finishes. */
  });
  const input = options?.inputFile ? createReadStream(options.inputFile) : undefined;
  if (input) {
    input.pipe(child.stdin);
  } else {
    child.stdin.end(options?.input);
  }
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
  input?.destroy();
  if (output) {
    await finished(output);
  }
  return result(Buffer.concat(stdout).toString(), exitCode, Buffer.concat(stderr).toString());
}

function fixture(resolveConfig?: ConfigResolver) {
  const cluster = new Cluster();
  const forwardCalls: string[] = [];
  const backend = createKubernetesBackend({
    runner: cluster,
    resolveConfig: resolveConfig ?? (async () => config),
    forwards: {
      async ensure(_identity, port) {
        forwardCalls.push(`ensure:${port}`);
        return `http://127.0.0.1:${port}`;
      },
      async refresh(_identity, port) {
        forwardCalls.push(`refresh:${port}`);
        return `http://127.0.0.1:${port + 1}`;
      },
      async stop() {
        forwardCalls.push('stop');
      },
    },
  });
  const provision = () => backend.provision({ name: 'Project One', image: config.image });
  return { cluster, backend, forwardCalls, provision };
}

test('stop/resume replaces the Pod while retaining the exact PVC, home data and list identity', async () => {
  const { cluster, backend, provision } = fixture();
  const handle = await provision();
  const identity = decodeIdentity(handle.sandboxId);
  const names = resourceNames(identity);
  const pvc = cluster.get('PersistentVolumeClaim', names.pvc)!;
  pvc.metadata.annotations = { 'test/persistent-home': 'native-account-session' };
  const originalPodUid = cluster.get('Pod', names.pod)!.metadata.uid;
  await backend.pause(handle);
  assert.equal(await backend.state(handle), 'stopped');
  assert.equal(cluster.get('Pod', names.pod), undefined);
  assert.equal((await backend.list!())[0]?.state, 'stopped');
  assert.equal((await backend.list!())[0]?.sandboxId, handle.sandboxId);
  assert.equal((await backend.list!())[0]?.name, 'Project One');
  await backend.resume(handle);
  assert.equal(await backend.state(handle), 'running');
  assert.notEqual(cluster.get('Pod', names.pod)!.metadata.uid, originalPodUid);
  assert.equal(cluster.get('PersistentVolumeClaim', names.pvc), pvc);
  assert.equal(pvc.metadata.annotations['test/persistent-home'], 'native-account-session');
  await backend.destroy(handle);
  assert.equal(cluster.resources.size, 0);
  assert.equal(await backend.get(handle.sandboxId), null);
  assert.equal(await backend.state(handle), 'missing');
});

test('transient unready Pods do not turn desired running state into stopped', async () => {
  const { cluster, backend, provision } = fixture();
  const handle = await provision();
  const identity = decodeIdentity(handle.sandboxId);
  cluster.get('Pod', resourceNames(identity).pod)!.status = { phase: 'Pending' };
  assert.equal(await backend.state(handle), 'running');
  await assert.rejects(backend.exec(handle, 'true'), /no ready Pod/);
});

test('multiple boxes from one project retain independent identity and storage', async () => {
  const { cluster, backend, provision } = fixture();
  const first = await provision();
  const second = await provision();
  const firstIdentity = decodeIdentity(first.sandboxId);
  const secondIdentity = decodeIdentity(second.sandboxId);
  assert.notEqual(firstIdentity.name, secondIdentity.name);
  assert.notEqual(firstIdentity.instanceId, secondIdentity.instanceId);
  await backend.stop(first);
  assert.equal(await backend.state(first), 'stopped');
  assert.equal(await backend.state(second), 'running');
  assert.equal((await backend.list!()).length, 2);
  await backend.destroy(first);
  assert.equal(await backend.state(second), 'running');
  assert.ok(cluster.get('PersistentVolumeClaim', resourceNames(secondIdentity).pvc));
  assert.equal((await backend.list!()).length, 1);
});

test('existing box operations resolve settings with the saved target after current-context changes', async () => {
  let changed = false;
  const targets: Array<KubeTarget | undefined> = [];
  const { backend, provision } = fixture(async (target) => {
    targets.push(target);
    if (changed && !target) {
      throw new Error('The new current context is unavailable');
    }
    if (target) {
      assert.equal(target.context, config.context);
      assert.equal(target.namespace, config.namespace);
      assert.equal(target.kubeconfig, config.kubeconfig);
      assert.equal(target.server, config.server);
    }
    return { ...config, ...target };
  });
  const handle = await provision();
  changed = true;
  await backend.stop(handle);
  await backend.start(handle);
  assert.equal(
    (await backend.exec(handle, 'printf still-on-original-cluster')).stdout,
    'still-on-original-cluster',
  );
  await backend.destroy(handle);
  assert.equal(targets[0], undefined);
  assert.ok(targets.slice(1).every((target) => target !== undefined));
});

test('authentication and transport failures are surfaced, never reported as a missing box', async () => {
  const { cluster, backend, provision } = fixture();
  const handle = await provision();
  for (const failure of [
    'Error from server (Forbidden): access denied',
    'Unable to connect to the server: connection refused',
  ]) {
    cluster.failGet = failure;
    await assert.rejects(backend.get(handle.sandboxId), { message: failure });
    await assert.rejects(backend.state(handle), { message: failure });
  }
});

test('retargeted kubeconfig and alien resource ownership block changes before any deletion', async () => {
  const { cluster, backend, provision } = fixture();
  const handle = await provision();
  cluster.server = 'https://another-cluster.example';
  await assert.rejects(backend.stop(handle), /no longer points/);
  assert.equal(
    cluster.calls.some((c) => c.args[0] === 'patch'),
    false,
  );
  cluster.server = config.server;
  const identity = decodeIdentity(handle.sandboxId);
  const pvc = cluster.get('PersistentVolumeClaim', resourceNames(identity).pvc)!;
  pvc.metadata.labels![INSTANCE_LABEL] = 'someone-else';
  await assert.rejects(backend.destroy(handle), /not owned/);
  assert.deepEqual(cluster.removed, []);
});

test('a Pod with matching labels but another controller cannot receive exec or account files', async () => {
  const { cluster, backend, provision } = fixture();
  const handle = await provision();
  const identity = decodeIdentity(handle.sandboxId);
  cluster.get('Pod', resourceNames(identity).pod)!.metadata.ownerReferences![0]!.uid =
    'alien-controller';
  await assert.rejects(backend.exec(handle, 'printf secret'), /does not belong/);
  assert.equal(
    cluster.calls.some((c) => c.args[0] === 'exec'),
    false,
  );
});

test('UID preconditions protect a same-name resource replaced during destroy', async () => {
  const { cluster, backend, provision } = fixture();
  const handle = await provision();
  cluster.beforeDelete = (resource) => {
    cluster.beforeDelete = undefined;
    resource.metadata.uid = 'replacement-uid';
  };
  await assert.rejects(backend.destroy(handle), /replaced; refusing/);
  assert.deepEqual(cluster.removed, []);
  assert.equal(
    [...cluster.resources.values()].filter((r) => r.kind === 'PersistentVolumeClaim').length,
    1,
  );
});

test('partial creation rolls back its PVC but preserves a colliding foreign Service', async () => {
  const { cluster, provision } = fixture();
  cluster.onCreate = (resource) => {
    if (resource.kind === 'Service') {
      cluster.save({
        ...clone(resource),
        metadata: { ...resource.metadata, uid: 'foreign-uid', labels: { owner: 'someone-else' } },
      });
    }
  };
  await assert.rejects(provision(), /AlreadyExists/);
  assert.deepEqual(
    [...cluster.resources.values()].map((r) => r.kind),
    ['Service'],
  );
  assert.equal([...cluster.resources.values()][0]!.metadata.uid, 'foreign-uid');
});

test('readiness failure includes scheduling diagnostics and cleans resources it created', async () => {
  const { cluster, provision } = fixture();
  cluster.failRollout = true;
  await assert.rejects(provision(), /did not become ready[\s\S]*Insufficient memory/);
  assert.equal(cluster.resources.size, 0);
});

test('failed controller cleanup retains storage instead of deleting data underneath a running box', async () => {
  const { cluster, provision } = fixture();
  cluster.failRollout = true;
  cluster.failDeleteKind = 'StatefulSet';
  await assert.rejects(
    provision(),
    /Partial-create cleanup:[\s\S]*persistent|Partial-create cleanup:[\s\S]*Retained/,
  );
  assert.equal(
    [...cluster.resources.values()].some((r) => r.kind === 'PersistentVolumeClaim'),
    true,
  );
  assert.equal(
    cluster.removed.some((name) => name.startsWith('PersistentVolumeClaim/')),
    false,
  );
});

test('exec preserves shell exit status, quotes cwd/env data, and honors user/timeout without retries', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agentbox-exec-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, "directory with 'quotes'");
  await mkdir(cwd);
  const injected = join(directory, 'injected');
  const value = `literal '; touch ${injected}; # $(echo unexpected)\nsecond line`;
  const { cluster, backend, provision } = fixture();
  const handle = await provision();
  const response = await backend.exec(handle, 'printf "%s\\n" "$EXAMPLE"; pwd; exit 7', {
    cwd,
    env: { EXAMPLE: value },
    attemptTimeoutMs: 777,
    noRetry: true,
  });
  assert.equal(response.exitCode, 7);
  assert.equal(response.stdout, `${value}\n${cwd}\n`);
  await assert.rejects(stat(injected), { code: 'ENOENT' });
  const call = cluster.calls.filter((c) => c.args[0] === 'exec')[0]!;
  assert.deepEqual(call.args.slice(call.args.indexOf('--') + 1, -1), [
    'sudo',
    '-n',
    '-u',
    'vscode',
    '-H',
    'bash',
    '-lc',
  ]);
  assert.equal(call.options?.timeoutMs, 777);
  assert.equal(cluster.calls.filter((c) => c.args[0] === 'exec').length, 1);
  await backend.exec(handle, 'true', { user: 'root' });
  const rootCall = cluster.calls.filter((c) => c.args[0] === 'exec').at(-1)!;
  assert.deepEqual(rootCall.args.slice(rootCall.args.indexOf('--') + 1, -1), ['bash', '-lc']);
  await assert.rejects(
    backend.exec(handle, 'true', { env: { 'BAD;NAME': 'x' } }),
    /environment variable name/,
  );
});

test('file transfers are binary-safe and atomic with quotes/newlines in filenames', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agentbox-file-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'source.bin');
  const remote = join(directory, "remote 'quotes'\n$(echo hello).bin");
  const downloaded = join(directory, 'downloaded.bin');
  const bytes = Buffer.from(Array.from({ length: 65_537 }, (_, i) => i % 256));
  await writeFile(source, bytes);
  await chmod(source, 0o640);
  await writeFile(remote, 'original');
  const { cluster, backend, provision } = fixture();
  const handle = await provision();
  await backend.uploadFile(handle, source, remote);
  assert.deepEqual(await readFile(remote), bytes);
  assert.equal((await stat(remote)).mode & 0o777, 0o640);
  await backend.downloadFile(handle, remote, downloaded);
  assert.deepEqual(await readFile(downloaded), bytes);
  assert.equal((await stat(downloaded)).mode & 0o777, 0o600);
  const upload = cluster.calls.find((c) => c.options?.inputFile)!;
  const download = cluster.calls.find((c) => c.options?.outputFile)!;
  assert.equal(upload.options?.input, undefined);
  assert.equal(upload.options?.inputFile, source);
  assert.ok(
    download.options?.outputFile !== downloaded,
    'download stages beside destination before rename',
  );

  await writeFile(downloaded, 'keep this successful download');
  await assert.rejects(
    backend.downloadFile(handle, join(directory, 'missing-file'), downloaded),
    /No such file/,
  );
  assert.equal(await readFile(downloaded, 'utf8'), 'keep this successful download');
  assert.equal(
    (await readdir(directory)).some((name) => name.startsWith('.agentbox-download-')),
    false,
  );

  await writeFile(remote, 'keep this successful upload');
  cluster.failNextUpload = true;
  await assert.rejects(backend.uploadFile(handle, source, remote), { message: 'kubectl exited 1' });
  assert.equal(await readFile(remote, 'utf8'), 'keep this successful upload');
  assert.equal(
    (await readdir(directory)).some((name) => name.includes('.agentbox-upload-')),
    false,
  );
});

test('directory listings preserve newlines and classify directories without parsing ls output', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agentbox-list-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "file\nwith 'quotes'"), 'data');
  await mkdir(join(directory, 'sub directory'));
  const { backend, provision } = fixture();
  const handle = await provision();
  const files = await backend.listFiles(handle, directory);
  assert.deepEqual(
    files.sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: "file\nwith 'quotes'", isDir: false },
      { name: 'sub directory', isDir: true },
    ],
  );
});

test('preview refresh replaces its transport and pause closes forwards', async () => {
  const { backend, provision, forwardCalls } = fixture();
  const handle = await provision();
  assert.deepEqual(await backend.previewUrl(handle, 8788), { url: 'http://127.0.0.1:8788' });
  assert.deepEqual(await backend.refreshPreviewUrl!(handle, 8788), {
    url: 'http://127.0.0.1:8789',
  });
  await backend.pause(handle);
  assert.deepEqual(forwardCalls, ['ensure:8788', 'refresh:8788', 'stop']);
  await assert.rejects(backend.previewUrl(handle, 8788), /stopped/);
});
