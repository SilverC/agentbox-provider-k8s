import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { configureSdkRuntime } from '../src/sdk-runtime.js';

const exec = promisify(execFile);

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agentbox-sdk-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'cli installation', 'runtime');
  const relay = join(runtime, 'relay', 'bin.cjs');
  const entry = join(runtime, '..', 'dist', 'index.js');
  await mkdir(join(runtime, 'relay'), { recursive: true });
  await mkdir(join(runtime, '..', 'dist'), { recursive: true });
  await writeFile(relay, '// synthetic relay fixture\n');
  await writeFile(entry, '// synthetic CLI fixture\n');
  return { root, runtime, relay, entry };
}

test('SDK relay paths resolve from the running CLI stamp, including paths with spaces', async (t) => {
  const { runtime, relay, entry } = await fixture(t);
  const env: NodeJS.ProcessEnv = {
    AGENTBOX_CLI_RUNTIME_DIR: runtime,
    AGENTBOX_CLI_VERSION: '0.34.0',
  };
  configureSdkRuntime(env);
  assert.deepEqual(env, {
    AGENTBOX_CLI_RUNTIME_DIR: runtime,
    AGENTBOX_CLI_VERSION: '0.34.0',
    AGENTBOX_RELAY_BIN: relay,
    AGENTBOX_CLI_ENTRY: entry,
  });
  configureSdkRuntime(env);
  assert.equal(env.AGENTBOX_RELAY_BIN, relay, 'repeat operations reuse the same explicit paths');
});

test('explicit launcher overrides are preserved and only missing paths are resolved', async (t) => {
  const { runtime, entry } = await fixture(t);
  const env: NodeJS.ProcessEnv = {
    AGENTBOX_CLI_RUNTIME_DIR: runtime,
    AGENTBOX_RELAY_BIN: '/custom/relay.cjs',
  };
  // The unused stamped relay does not need to exist when it was overridden.
  await rm(join(runtime, 'relay'), { recursive: true });
  configureSdkRuntime(env);
  assert.equal(env.AGENTBOX_RELAY_BIN, '/custom/relay.cjs');
  assert.equal(env.AGENTBOX_CLI_ENTRY, entry);

  const fullyOverridden: NodeJS.ProcessEnv = {
    AGENTBOX_CLI_RUNTIME_DIR: '/missing/stamped/runtime',
    AGENTBOX_RELAY_BIN: '',
    AGENTBOX_CLI_ENTRY: '/explicit/entry.js',
  };
  const before = { ...fullyOverridden };
  configureSdkRuntime(fullyOverridden);
  assert.deepEqual(fullyOverridden, before);
});

test('embedding without a CLI runtime stamp leaves the upstream fallback unchanged', () => {
  for (const env of [
    {},
    { AGENTBOX_CLI_RUNTIME_DIR: '' },
    { AGENTBOX_RELAY_BIN: '/explicit/relay.cjs' },
  ] satisfies NodeJS.ProcessEnv[]) {
    const before = { ...env };
    configureSdkRuntime(env);
    assert.deepEqual(env, before);
  }
});

test('an incomplete CLI runtime fails clearly before changing either launcher override', async (t) => {
  const { runtime, entry } = await fixture(t);
  await rm(entry);
  const env: NodeJS.ProcessEnv = { AGENTBOX_CLI_RUNTIME_DIR: runtime };
  assert.throws(
    () => configureSdkRuntime(env),
    /runtime.*incomplete: dist\/index\.js.*AGENTBOX_CLI_ENTRY/,
  );
  assert.deepEqual(env, { AGENTBOX_CLI_RUNTIME_DIR: runtime });

  // existsSync alone would accept a directory and defer the error until spawn.
  await mkdir(entry);
  assert.throws(() => configureSdkRuntime(env), /dist\/index\.js is not a readable file/);
  assert.deepEqual(env, { AGENTBOX_CLI_RUNTIME_DIR: runtime });
});

test('plain plugin import does not resolve or mutate the process runtime environment', async (t) => {
  const { root } = await fixture(t);
  const index = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENTBOX_CLI_RUNTIME_DIR: join(root, 'missing-runtime'),
  };
  delete env.AGENTBOX_RELAY_BIN;
  delete env.AGENTBOX_CLI_ENTRY;
  const script = `
    import assert from 'node:assert/strict';
    await import(${JSON.stringify(index)});
    assert.equal(process.env.AGENTBOX_RELAY_BIN, undefined);
    assert.equal(process.env.AGENTBOX_CLI_ENTRY, undefined);
  `;
  await exec(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env,
    timeout: 10_000,
  });
});

test('SDK create and wake operations resolve a stamped runtime before contacting the backend', async (t) => {
  const { root } = await fixture(t);
  const index = fileURLToPath(new URL('../src/index.ts', import.meta.url));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENTBOX_CLI_RUNTIME_DIR: join(root, 'missing-runtime'),
  };
  delete env.AGENTBOX_RELAY_BIN;
  delete env.AGENTBOX_CLI_ENTRY;
  const script = `
    import assert from 'node:assert/strict';
    const { createKubernetesProviderModule } = await import(${JSON.stringify(index)});
    const backend = new Proxy({ name: 'kubernetes' }, {
      get(object, key) {
        if (key in object) return object[key];
        return () => { throw new Error('unexpected backend contact'); };
      },
    });
    const { provider } = createKubernetesProviderModule({ backend });
    for (const method of ['create', 'start', 'reconnect', 'resume']) {
      await assert.rejects(provider[method]({}), /AgentBox CLI runtime.*incomplete/);
    }
  `;
  await exec(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env,
    timeout: 10_000,
  });
});
