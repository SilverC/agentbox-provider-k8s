import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, chmod, rm, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createKubectlRunner, KubectlCommandError } from '../src/kubectl.js';
import { renderExecCommand } from '../src/shell.js';
import {
  createIdentity,
  encodeIdentity,
  decodeIdentity,
  assertCluster,
  assertManaged,
} from '../src/identity.js';
import { readProviderConfig, saveProviderConfig, resolveConfig } from '../src/config.js';
import {
  INSTANCE_LABEL,
  MANAGED_BY,
  MANAGED_LABEL,
  type CommandOptions,
  type KubeTarget,
  type KubectlRunner,
  type ResolvedConfig,
} from '../src/types.js';

const exec = promisify(execFile);
const config: ResolvedConfig = {
  context: 'dev',
  namespace: 'agents-casey',
  kubeconfig: '/tmp/kubeconfig',
  server: 'https://cluster.example.test',
  image: 'example.test/runtime:1',
  cpu: 2,
  memoryGiB: 4,
  diskGiB: 20,
  startupTimeoutMs: 5000,
  commandTimeoutMs: 5000,
  kubectl: 'kubectl',
};

test('saved identity survives current-context changes and rejects a retargeted cluster', async () => {
  const identity = decodeIdentity(
    encodeIdentity(createIdentity(config, 'A complicated / Box Name'.repeat(8))),
  );
  assert.equal(identity.context, 'dev');
  assert.equal(identity.namespace, 'agents-casey');
  assert.ok(identity.name.length <= 54);
  const seen: unknown[] = [];
  const runner: KubectlRunner = {
    binary: 'kubectl',
    run: async () => {
      throw new Error('unexpected');
    },
    async json<T>(_args: string[], target?: KubeTarget) {
      seen.push(target);
      return {
        contexts: [{ name: 'dev' }],
        clusters: [{ cluster: { server: 'https://different.test' } }],
      } as T;
    },
  };
  await assert.rejects(assertCluster(runner, identity), /no longer points/);
  assert.deepEqual(seen, [identity]);
  for (const invalid of [
    'other',
    'k8s:v1:not-json',
    'k8s:v1:' +
      Buffer.from(JSON.stringify({ ...identity, namespace: '--all-namespaces' })).toString(
        'base64url',
      ),
  ]) {
    assert.throws(() => decodeIdentity(invalid), /Invalid Kubernetes/);
  }
});

test('a resource with the right name but different instance ownership is refused', () => {
  const identity = createIdentity(config, 'backend');
  const owned = {
    metadata: {
      namespace: identity.namespace,
      labels: { [MANAGED_LABEL]: MANAGED_BY, [INSTANCE_LABEL]: identity.instanceId },
    },
  };
  assert.doesNotThrow(() => assertManaged(owned, identity));
  assert.throws(
    () =>
      assertManaged(
        {
          ...owned,
          metadata: {
            ...owned.metadata,
            labels: { ...owned.metadata.labels, [INSTANCE_LABEL]: 'other' },
          },
        },
        identity,
      ),
    /not owned/,
  );
  assert.throws(
    () =>
      assertManaged(
        { ...owned, metadata: { ...owned.metadata, namespace: 'someone-else' } },
        identity,
      ),
    /not owned/,
  );
});

test('exec preserves literal env/cwd values while returning the remote command exit status', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-shell-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, "a ' quoted workspace");
  await mkdir(cwd);
  const value = "$(touch SHOULD_NOT_EXIST) `id` ' ; $HOME\nsecond line";
  const argv = renderExecCommand('printf "%s\\n%s" "$PAYLOAD" "$PWD"', {
    user: 'root',
    cwd,
    env: { PAYLOAD: value },
  });
  const out = await exec(argv[0]!, argv.slice(1));
  assert.equal(out.stdout, `${value}\n${cwd}`);
  await assert.rejects(stat(join(cwd, 'SHOULD_NOT_EXIST')), { code: 'ENOENT' });
  assert.deepEqual(renderExecCommand('true').slice(0, 6), [
    'sudo',
    '-n',
    '-u',
    'vscode',
    '-H',
    'bash',
  ]);
  assert.throws(
    () => renderExecCommand('true', { env: { 'A; echo nope': 'x' } }),
    /environment variable/,
  );
  assert.throws(() => renderExecCommand('true', { user: 'root; id' }), /execution user/);
  const fail = renderExecCommand('exit 17', { user: 'root' });
  await assert.rejects(exec(fail[0]!, fail.slice(1)), { code: 17 });
});

test('configuration persists without credentials and environment overrides are validated', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { AGENTBOX_K8S_CONFIG: join(dir, 'settings.json') };
  await saveProviderConfig(
    { context: 'saved', namespace: 'dev', image: 'runtime:v1', cpu: 2, forwardTransport: 'exec' },
    env,
  );
  assert.equal((await stat(env.AGENTBOX_K8S_CONFIG)).mode & 0o777, 0o600);
  const overridden = readProviderConfig({
    ...env,
    AGENTBOX_K8S_CPU: '3.5',
    AGENTBOX_K8S_NAMESPACE: 'dev-b',
  });
  assert.equal(overridden.context, 'saved');
  assert.equal(overridden.cpu, 3.5);
  assert.equal(overridden.namespace, 'dev-b');
  assert.equal(overridden.forwardTransport, 'exec');
  assert.equal(
    readProviderConfig({ ...env, AGENTBOX_K8S_FORWARD_TRANSPORT: 'kubectl' }).forwardTransport,
    'kubectl',
  );
  assert.throws(
    () => readProviderConfig({ ...env, AGENTBOX_K8S_FORWARD_TRANSPORT: 'automatic' }),
    /forwardTransport/,
  );
  assert.throws(() => readProviderConfig({ ...env, AGENTBOX_K8S_CPU: 'NaN' }), /positive number/);
  assert.throws(
    () => readProviderConfig({ ...env, AGENTBOX_K8S_NAMESPACE: 'dev/other' }),
    /DNS label/,
  );
  assert.throws(() => readProviderConfig({ ...env, AGENTBOX_K8S_DISK_GIB: '1.2' }), /whole number/);
  await writeFile(env.AGENTBOX_K8S_CONFIG, '{"apiKey":"not-a-setting"}');
  assert.throws(() => readProviderConfig(env), /Unknown Kubernetes provider setting/);
});

test('config resolver pins the selected context, namespace and API server', async () => {
  const calls: Array<{ args: string[]; env: unknown }> = [];
  const runner: KubectlRunner = {
    binary: 'kubectl',
    run: async () => {
      throw new Error('unexpected');
    },
    async json<T>(args: string[], _target?: KubeTarget, options?: CommandOptions) {
      calls.push({ args, env: options?.env });
      return {
        'current-context': 'saved',
        contexts: [{ name: 'saved', context: { namespace: 'from-context' } }],
        clusters: [{ cluster: { server: config.server } }],
      } as T;
    },
  };
  const resolved = await resolveConfig(runner, {
    context: 'saved',
    kubeconfig: '/tmp/kubeconfig',
    image: 'runtime:v1',
  });
  assert.equal(resolved.namespace, 'from-context');
  assert.equal(resolved.server, config.server);
  assert.deepEqual(calls[0]?.args, [
    'config',
    'view',
    '--minify',
    '--context',
    'saved',
    '-o',
    'json',
  ]);
  assert.deepEqual(calls[0]?.env, { KUBECONFIG: '/tmp/kubeconfig' });
});

test('pod annotation configuration round-trips strings and enforces Kubernetes names and byte limits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-annotations-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { AGENTBOX_K8S_CONFIG: join(dir, 'settings.json') };
  const annotations = {
    'v1.multus-cni.io/default-network': 'agentbox-kata-primary',
    'Example.COM/Mixed_Case.Key': 'a=b\nsecond line',
    ['a'.repeat(63)]: '',
    [`${['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(61)].join('.')}/key`]: 'value',
  };
  await saveProviderConfig({ podAnnotations: annotations }, env);
  assert.deepEqual(readProviderConfig(env).podAnnotations, annotations);

  const invalid: Array<[unknown, RegExp]> = [
    [null, /podAnnotations must be an object/],
    [[], /podAnnotations must be an object/],
    ['key=value', /podAnnotations must be an object/],
    [{ key: 1 }, /must be a string/],
    [{ key: null }, /must be a string/],
    [{ '': 'value' }, /Invalid Kubernetes pod annotation key/],
    [{ 'example.com/': 'value' }, /Invalid Kubernetes pod annotation key/],
    [{ '/key': 'value' }, /Invalid Kubernetes pod annotation key/],
    [{ 'example.com/key/extra': 'value' }, /Invalid Kubernetes pod annotation key/],
    [{ 'example..com/key': 'value' }, /Invalid Kubernetes pod annotation key/],
    [{ 'example.-com/key': 'value' }, /Invalid Kubernetes pod annotation key/],
    [{ [`${'a'.repeat(254)}/key`]: 'value' }, /Invalid Kubernetes pod annotation key/],
    [{ ['a'.repeat(64)]: 'value' }, /Invalid Kubernetes pod annotation key/],
    [{ key_: 'value' }, /Invalid Kubernetes pod annotation key/],
    [{ 'key\n': 'value' }, /Invalid Kubernetes pod annotation key/],
  ];
  for (const [podAnnotations, message] of invalid) {
    await writeFile(env.AGENTBOX_K8S_CONFIG, JSON.stringify({ podAnnotations }));
    assert.throws(() => readProviderConfig(env), message);
  }

  const atLimit = { a: 'é'.repeat((256 * 1024 - 2) / 2), b: '' };
  await saveProviderConfig({ podAnnotations: atLimit }, env);
  assert.deepEqual(readProviderConfig(env).podAnnotations, atLimit);
  await assert.rejects(
    saveProviderConfig({ podAnnotations: { ...atLimit, b: 'é' } }, env),
    /at most 256 KiB/,
  );
  await saveProviderConfig({ podAnnotations: {} }, env);
  assert.deepEqual(readProviderConfig(env).podAnnotations, {});
});

test('configure accepts repeated pod annotations, preserves literal values and replaces the saved map', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-configure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'kubectl-fixture.mjs');
  await writeFile(
    binary,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.slice(0, 3).join(' ') === 'config view --minify') {
  console.log(JSON.stringify({
    'current-context': 'dev',
    contexts: [{ name: 'dev', context: { namespace: 'agents' } }],
    clusters: [{ cluster: { server: 'https://cluster.example.test' } }],
  }));
} else if (args.includes('namespace') && args.includes('agents')) {
  console.log('namespace/agents');
} else {
  process.stderr.write('unexpected kubectl arguments');
  process.exitCode = 2;
}
`,
    { mode: 0o755 },
  );
  const env = { ...process.env, AGENTBOX_K8S_CONFIG: join(dir, 'settings.json') };
  const configure = (...args: string[]) =>
    exec(
      process.execPath,
      [
        '--import',
        'tsx',
        fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
        'configure',
        '--kubectl',
        binary,
        ...args,
      ],
      { env },
    );
  await configure(
    '--pod-annotation',
    'v1.multus-cni.io/default-network=agentbox-kata-primary',
    '--pod-annotation',
    'example.com/value=old',
    '--pod-annotation',
    'example.com/value=a=b',
    '--pod-annotation',
    'empty=',
  );
  const expected = {
    'v1.multus-cni.io/default-network': 'agentbox-kata-primary',
    'example.com/value': 'a=b',
    empty: '',
  };
  assert.deepEqual(readProviderConfig(env).podAnnotations, expected);
  await configure('--cpu', '1');
  assert.deepEqual(readProviderConfig(env).podAnnotations, expected);
  await configure('--pod-annotation', 'example.com/replacement=new');
  assert.deepEqual(readProviderConfig(env).podAnnotations, { 'example.com/replacement': 'new' });
  await assert.rejects(configure('--pod-annotation', 'missing-equals'), {
    code: 1,
    stderr: /--pod-annotation must be KEY=VALUE/,
  });
  await assert.rejects(configure('--pod-annotation', 'bad..prefix/key=value'), {
    code: 1,
    stderr: /Invalid Kubernetes pod annotation key/,
  });
  assert.deepEqual(readProviderConfig(env).podAnnotations, { 'example.com/replacement': 'new' });
});

async function fixture(t: { after(fn: () => Promise<void>): void }, signal?: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), 'agentbox-kubectl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'kubectl-fixture.mjs');
  const helper = `
const { existsSync, writeFileSync } = require('node:fs');
const [release, ready, exited] = process.argv.slice(1);
writeFileSync(ready, 'ready');
process.stdout.on('error', () => {});
const finish = () => {
  process.stdout.write('late helper output');
  writeFileSync(exited, 'exited');
  process.exit(0);
};
setInterval(() => { if (existsSync(release)) finish(); }, 10);
setTimeout(finish, 15000);
`;
  await writeFile(
    binary,
    `#!/usr/bin/env node
import {writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const args=process.argv.slice(2);
const mode=args.find(x=>x.startsWith('mode:'))?.slice(5);
if(mode==='echo') process.stdin.pipe(process.stdout);
else if(mode==='fail') {process.stderr.write('remote command failed');process.exitCode=23;}
else if(mode==='flood') process.stdout.write('x'.repeat(8192));
else if(mode==='wait') {
  if(args[1]) writeFileSync(args[1], String(process.pid));
  setInterval(()=>{},1000);
}
else if(mode==='inherited-pipes') {
  process.stdout.write('partial download');
  spawn(process.execPath, ['-e', ${JSON.stringify(helper)}, ...args.slice(1, 4)], {
    stdio: ['inherit', 'inherit', 'inherit'],
  }).unref();
  if (args.includes('ignore-term')) process.on('SIGTERM', () => {});
  setInterval(()=>{},1000);
}
else process.stdout.write(JSON.stringify({args,kubeconfig:process.env.KUBECONFIG}));
`,
  );
  await chmod(binary, 0o755);
  return { dir, runner: createKubectlRunner({ binary, timeoutMs: 2000, signal }) };
}

test('kubectl uses argument arrays and the saved kubeconfig without shell interpolation', async (t) => {
  const { dir, runner } = await fixture(t);
  const target = createIdentity({ ...config, kubeconfig: join(dir, 'kube file') }, 'shell');
  const result = await runner.json<{ args: string[]; kubeconfig: string }>(
    ['get', 'pods', '$(touch NEVER)'],
    target,
  );
  assert.deepEqual(result.args, [
    '--context',
    'dev',
    '--namespace',
    'agents-casey',
    'get',
    'pods',
    '$(touch NEVER)',
  ]);
  assert.equal(result.kubeconfig, target.kubeconfig);
});

test('kubectl streaming transfers preserve arbitrary bytes and file paths with spaces', async (t) => {
  const { dir, runner } = await fixture(t);
  const input = join(dir, 'input bytes');
  const output = join(dir, 'output bytes');
  const bytes = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = i % 256;
  }
  await writeFile(input, bytes);
  const result = await runner.run(['mode:echo'], undefined, {
    inputFile: input,
    outputFile: output,
    maxOutputBytes: 32,
  });
  assert.equal(result.stdout, '');
  assert.deepEqual(await readFile(output), bytes);
  await assert.rejects(
    runner.run(['mode:echo'], undefined, { inputFile: input, input: 'also input' }),
    /mutually exclusive/,
  );
});

test('kubectl preserves nonzero results, distinguishes missing executable and enforces limits', async (t) => {
  const { runner, dir } = await fixture(t);
  const result = await runner.run(['mode:fail'], undefined, { allowFailure: true });
  assert.equal(result.exitCode, 23);
  await assert.rejects(runner.run(['mode:fail']), KubectlCommandError);
  await assert.rejects(
    runner.run(['mode:flood'], undefined, { maxOutputBytes: 1024 }),
    /output exceeded/,
  );
  await assert.rejects(runner.run(['mode:wait'], undefined, { timeoutMs: 150 }), /timed out/);
  await assert.rejects(
    createKubectlRunner({ binary: join(dir, 'absent') }).run(['version']),
    /Cannot find kubectl/,
  );
});

test('kubectl abort cancels its owned child and rejects later calls before spawning', async (t) => {
  const controller = new AbortController();
  const { runner, dir } = await fixture(t, controller.signal);
  const pidPath = join(dir, 'running-pid');
  const operation = runner.run(['mode:wait', pidPath], undefined, { timeoutMs: 5000 });
  const aborted = assert.rejects(operation, { name: 'AbortError' });
  let pid: number | undefined;
  try {
    for (let attempt = 0; attempt < 100 && pid === undefined; attempt++) {
      try {
        pid = Number(await readFile(pidPath, 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
        await delay(20);
      }
    }
    assert.ok(pid && Number.isSafeInteger(pid), 'The owned validation child started');
    controller.abort();
    await aborted;
    assert.throws(() => process.kill(pid!, 0), { code: 'ESRCH' });
    const laterPid = join(dir, 'must-not-spawn');
    await assert.rejects(runner.run(['mode:wait', laterPid]), { name: 'AbortError' });
    await assert.rejects(stat(laterPid), { code: 'ENOENT' });
  } finally {
    controller.abort();
    await aborted;
  }
});

test('kubectl timeouts cancel inherited pipes and streamed transfers', async (t) => {
  const { runner, dir } = await fixture(t);
  for (const streamed of [false, true]) {
    await t.test(
      streamed ? 'streamed input/output' : 'buffered output and kill escalation',
      async () => {
        const name = streamed ? 'streamed' : 'buffered';
        const release = join(dir, `${name}-release`);
        const ready = join(dir, `${name}-ready`);
        const exited = join(dir, `${name}-exited`);
        const waitForHelperExit = async () => {
          for (let attempt = 0; attempt < 100; attempt += 1) {
            try {
              await stat(exited);
              return;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt === 99) {
                throw error;
              }
              await delay(10);
            }
          }
        };
        const output = join(dir, `${name}-download`);
        const input = join(dir, `${name}-upload`);
        if (streamed) {
          await writeFile(input, Buffer.alloc(2 * 1024 * 1024, 0xa5));
        }
        const operation = runner.run(
          ['mode:inherited-pipes', release, ready, exited, ...(!streamed ? ['ignore-term'] : [])],
          undefined,
          { timeoutMs: 2000, ...(streamed ? { inputFile: input, outputFile: output } : {}) },
        );
        let deadline: NodeJS.Timeout | undefined;
        try {
          await assert.rejects(
            Promise.race([
              operation,
              new Promise<never>((_resolve, reject) => {
                deadline = setTimeout(
                  () =>
                    reject(
                      new Error('Inherited pipes outlived the command timeout and kill grace'),
                    ),
                  7000,
                );
              }),
            ]),
            /^Error: kubectl mode:inherited-pipes timed out after 2000ms$/,
          );
          assert.equal(
            await readFile(ready, 'utf8'),
            'ready',
            'The helper must actually have started',
          );
          if (streamed) {
            assert.equal(await readFile(output, 'utf8'), 'partial download');
            await writeFile(output, 'replacement');
          }
        } finally {
          clearTimeout(deadline);
          // Release the test-owned helper without relying on a persisted PID. Its
          // fallback deadline also bounds cleanup if the test process is interrupted.
          await writeFile(release, 'release');
          await operation.catch(() => {});
          await waitForHelperExit();
        }
        if (streamed) {
          // The released helper attempted a late write through the inherited pipe.
          assert.equal(await readFile(output, 'utf8'), 'replacement');
        }
      },
    );
  }
});
