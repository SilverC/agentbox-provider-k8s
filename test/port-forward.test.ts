import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { createKubectlRunner } from '../src/kubectl.js';
import {
  createForwardManager,
  forwardTargetKey,
  type ForwardPointer,
  type ForwardWorkerStatus,
} from '../src/port-forward.js';
import type { BoxIdentity } from '../src/types.js';

const runFile = promisify(execFile);
const tsx = createRequire(import.meta.url).resolve('tsx');
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function accepts(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(url).port) });
    const finish = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(700, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

interface FakeState {
  target: BoxIdentity;
  podUid: string;
  behavior?: 'fail' | 'hang';
}
interface ForwardEvent {
  kind: string;
  pid: number;
  args?: string[];
  kubeconfig?: string;
  port?: number;
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'agentbox-k8s-forward-'));
  const binary = join(directory, 'kubectl');
  const stateFile = join(directory, 'fake-state.json');
  const eventFile = join(directory, 'events.jsonl');
  const stateDir = join(directory, 'forward-state');
  const target: BoxIdentity = {
    version: 1,
    name: 'abx-test-12345678',
    instanceId: randomUUID(),
    context: 'saved-context',
    namespace: 'dev-a',
    kubeconfig: join(directory, 'saved kubeconfig'),
    server: 'https://saved-cluster.example',
  };
  const state: FakeState = { target, podUid: 'pod-uid-1' };
  await writeFile(stateFile, JSON.stringify(state));
  await writeFile(
    binary,
    '#!/usr/bin/env node\n' +
      String.raw`
const fs = require('node:fs');
const net = require('node:net');
const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
const args = process.argv.slice(2);
const event = value => fs.appendFileSync(EVENT_FILE, JSON.stringify({pid:process.pid,...value})+'\n');
const labels = {'app.kubernetes.io/managed-by':'agentbox-provider-k8s','agentbox.dev/instance':state.target.instanceId};
if(args.includes('config')) {
  process.stdout.write(JSON.stringify({clusters:[{cluster:{server:state.target.server}}],contexts:[{name:state.target.context}]}));
} else if(args.includes('get')) {
  const pod = args.includes('pod');
  process.stdout.write(JSON.stringify({metadata:{name:state.target.name+(pod?'-0':''),namespace:state.target.namespace,uid:pod?state.podUid:'sts-uid',labels,...(pod?{ownerReferences:[{uid:'sts-uid',kind:'StatefulSet',controller:true}]}:{})},spec:{replicas:1},status:{phase:'Running',conditions:[{type:'Ready',status:'True'}]}}));
} else if(args.includes('port-forward')) {
  event({kind:'spawn',args,kubeconfig:process.env.KUBECONFIG});
  if(state.behavior==='fail') {process.stderr.write('forced forwarding failure\n');process.exit(7);}
  if(state.behavior==='hang') {setInterval(()=>{},1000);}
  else {
    const remote = Number(args.at(-1).slice(1));
    const server = net.createServer(socket=>{socket.on('error',()=>{});socket.end('ok');});
    server.listen(0,'127.0.0.1',()=>{
      const port=server.address().port;
      event({kind:'ready',port});
      process.stdout.write('Forwarding from 127.0.0.1:'+port+' -> '+remote+'\n');
    });
    process.on('SIGTERM',()=>{event({kind:'stop'});server.close(()=>process.exit(0));setTimeout(()=>process.exit(0),100).unref();});
  }
} else {process.stderr.write('unexpected fake kubectl command');process.exit(2);}
`
        .replaceAll('STATE_FILE', JSON.stringify(stateFile))
        .replaceAll('EVENT_FILE', JSON.stringify(eventFile)),
    { mode: 0o755 },
  );
  const runner = createKubectlRunner({ binary, timeoutMs: 3000 });
  const options = { runner, stateDir, startupTimeoutMs: 6000 };
  const manager = createForwardManager(options);
  const events = async (): Promise<ForwardEvent[]> => {
    const text = await readFile(eventFile, 'utf8').catch(() => '');
    return text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ForwardEvent);
  };
  const update = async (patch: Partial<FakeState>) => {
    Object.assign(state, patch);
    await writeFile(stateFile, JSON.stringify(state));
  };
  const pointer = async (port = 8788) =>
    JSON.parse(
      await readFile(join(stateDir, forwardTargetKey(target), `port-${port}.json`), 'utf8'),
    ) as ForwardPointer;
  const cleanup = async () => {
    await manager.stop(target);
    await rm(directory, { recursive: true, force: true });
  };
  return {
    directory,
    binary,
    target,
    state,
    stateDir,
    options,
    manager,
    events,
    update,
    pointer,
    cleanup,
  };
}

test('concurrent callers share one detached loopback forward and stop only its authenticated owner', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const results = await Promise.all(
    Array.from({ length: 6 }, () => createForwardManager(f.options).ensure(f.target, 8788)),
  );
  assert.equal(new Set(results).size, 1);
  assert.match(results[0]!, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await accepts(results[0]!), true);
  const events = await f.events();
  assert.equal(events.filter((event) => event.kind === 'spawn').length, 1);
  const spawn = events.find((event) => event.kind === 'spawn')!;
  assert.equal(spawn.kubeconfig, f.target.kubeconfig);
  assert.deepEqual(spawn.args?.slice(0, 4), [
    '--context',
    f.target.context,
    '--namespace',
    f.target.namespace,
  ]);
  assert.ok(spawn.args?.includes('127.0.0.1'));
  assert.ok(!spawn.args?.includes('0.0.0.0'));

  // A malicious/stale PID in saved metadata must not turn stop into kill(PID).
  const pointer = await f.pointer();
  const statusPath = join(
    f.stateDir,
    forwardTargetKey(f.target),
    'workers',
    pointer.workerId,
    'status.json',
  );
  const status = JSON.parse(await readFile(statusPath, 'utf8')) as ForwardWorkerStatus;
  status.workerPid = process.pid;
  await writeFile(statusPath, JSON.stringify(status));
  await f.manager.stop(f.target);
  assert.equal(await accepts(results[0]!), false);
  assert.equal((await f.events()).filter((event) => event.kind === 'stop').length, 1);
});

test('forward outlives the initiating CLI and is reused across independent processes', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const script = join(f.directory, 'client.mjs');
  await writeFile(
    script,
    `
import {createForwardManager} from ${JSON.stringify(new URL('../src/port-forward.ts', import.meta.url).href)};
import {createKubectlRunner} from ${JSON.stringify(new URL('../src/kubectl.ts', import.meta.url).href)};
const manager=createForwardManager({runner:createKubectlRunner({binary:${JSON.stringify(f.binary)}}),stateDir:${JSON.stringify(f.stateDir)},startupTimeoutMs:6000});
process.stdout.write(await manager.ensure(${JSON.stringify(f.target)},8788));
`,
  );
  const invoke = () => runFile(process.execPath, ['--import', tsx, script], { timeout: 18_000 });
  const [result, ...simultaneous] = await Promise.all([invoke(), invoke(), invoke()]);
  assert.ok(result);
  assert.ok(simultaneous.every((other) => other.stdout === result.stdout));
  assert.equal(await accepts(result.stdout), true);
  const others = await Promise.all([invoke(), invoke(), invoke()]);
  assert.ok(others.every((other) => other.stdout === result.stdout));
  assert.equal((await f.events()).filter((event) => event.kind === 'spawn').length, 1);
});

test('a replacement pod or explicit refresh replaces the forward and cleans up its predecessor', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const first = await f.manager.ensure(f.target, 8788);
  const firstWorker = (await f.pointer()).workerId;
  await f.update({ podUid: 'pod-uid-2' });
  const second = await f.manager.ensure(f.target, 8788);
  assert.notEqual((await f.pointer()).workerId, firstWorker);
  assert.equal((await f.pointer()).podUid, 'pod-uid-2');
  assert.equal(await accepts(first), false);
  assert.equal(await accepts(second), true);
  const secondWorker = (await f.pointer()).workerId;
  const third = await f.manager.refresh(f.target, 8788);
  assert.notEqual((await f.pointer()).workerId, secondWorker);
  assert.equal(await accepts(second), false);
  assert.equal(await accepts(third), true);
  assert.equal((await f.events()).filter((event) => event.kind === 'stop').length, 2);
});

test('failed startup is reported, cleaned up, and retryable', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.update({ behavior: 'fail' });
  await assert.rejects(f.manager.ensure(f.target, 8788), /exited.*7/);
  const entries = await readdir(join(f.stateDir, forwardTargetKey(f.target)));
  assert.ok(!entries.includes('port-8788.json'));
  await f.update({ behavior: undefined });
  const url = await f.manager.ensure(f.target, 8788);
  assert.equal(await accepts(url), true);
});

test('readiness timeout terminates the owned kubectl child and removes the active pointer', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.update({ behavior: 'hang' });
  const manager = createForwardManager({ ...f.options, startupTimeoutMs: 2000 });
  await assert.rejects(manager.ensure(f.target, 8788), /did not become ready/);
  const spawned = (await f.events()).find((event) => event.kind === 'spawn');
  assert.ok(spawned, 'the forwarding subprocess started');
  await delay(100);
  assert.throws(() => process.kill(spawned.pid, 0), /ESRCH/);
  await assert.rejects(f.pointer(), /ENOENT/);
});

test('cluster changes and invalid ports are rejected before creating a forwarding subprocess', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  await assert.rejects(f.manager.ensure(f.target, 0), /Remote port/);
  await f.update({ target: { ...f.target, server: 'https://different.example' } });
  await assert.rejects(f.manager.ensure(f.target, 8788), /saved cluster/);
  assert.equal((await f.events()).length, 0);
});
