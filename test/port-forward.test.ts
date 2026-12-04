import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test, { type TestContext } from 'node:test';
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
  behavior?: 'fail' | 'hang' | 'exec-hang';
  replacePodOnExec?: string;
  execInputDelayMs?: number;
}
interface ForwardEvent {
  kind: string;
  pid: number;
  args?: string[];
  kubeconfig?: string;
  port?: number;
  relayPid?: number;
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
const {spawn} = require('node:child_process');
const {Transform} = require('node:stream');
const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
const args = process.argv.slice(2);
const event = value => fs.appendFileSync(EVENT_FILE, JSON.stringify({pid:process.pid,...value})+'\n');
const labels = {'app.kubernetes.io/managed-by':'agentbox-provider-k8s','agentbox.dev/instance':state.target.instanceId};
if(!args.includes('config') && args[args.indexOf('--namespace')+1]!==state.target.namespace) {
  event({kind:'denied',args});
  process.stderr.write('Error from server (Forbidden): developer cannot access this namespace\n');
  process.exit(1);
}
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
} else if(args.includes('exec')) {
  const command=args.slice(args.indexOf('--')+1);
  if(JSON.stringify(command.slice(0,6))!==JSON.stringify(['sudo','-n','-u','vscode','-H','--'])) {
    process.stderr.write('unexpected exec user wrapper\n');process.exit(2);
  }
  if(state.replacePodOnExec) {
    fs.writeFileSync(STATE_FILE,JSON.stringify({...state,podUid:state.replacePodOnExec,replacePodOnExec:undefined}));
    event({kind:'pod-replaced'});
  }
  let relay;
  if(state.behavior==='exec-hang') {
    event({kind:'exec-pending',args,kubeconfig:process.env.KUBECONFIG});
    setInterval(()=>{},1000);
  } else {
    // Only Kubernetes/user switching is faked: run the production Python relay.
    relay=spawn(command[6],command.slice(7),{stdio:state.execInputDelayMs?['pipe','inherit','inherit']:'inherit'});
    if(state.execInputDelayMs) {
      process.stdin.pipe(new Transform({highWaterMark:65536,transform(chunk,encoding,callback){
        setTimeout(()=>callback(null,chunk),state.execInputDelayMs);
      }})).pipe(relay.stdin);
      relay.stdin.on('error',()=>{});
    }
    event({kind:'exec',args,kubeconfig:process.env.KUBECONFIG,relayPid:relay.pid});
    relay.once('error',()=>process.exit(2));
    relay.once('exit',code=>process.exit(code??1));
  }
  // Do not signal Python here. Closing the real exec pipes must cancel it.
  process.on('SIGTERM',()=>{
    event({kind:'exec-stop'});
    if(!relay) process.exit(0);
    else setTimeout(()=>process.exit(0),2000).unref();
  });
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

async function waitFor<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const value = await read();
    if (accept(value)) {
      return value;
    }
    await delay(30);
  }
  throw new Error('Forwarding observation did not converge within 8 seconds');
}

async function listen(t: TestContext, onConnection: (socket: Socket) => void): Promise<number> {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

function exchange(url: string, payload: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(url).port) });
    const chunks: Buffer[] = [];
    socket.setTimeout(8000, () => socket.destroy(new Error('Tunnel response timed out')));
    socket.once('error', reject);
    socket.once('connect', () => socket.end(payload));
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('end', () => {
      socket.destroy();
      if (chunks.length === 0) {
        reject(new Error('Tunnel closed before returning data'));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      return false;
    }
    throw error;
  }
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

  const pointer = await f.pointer();
  // Pointers saved before transport selection must continue to reuse native forwarding.
  const { transport: _transport, ...legacyPointer } = pointer;
  await writeFile(
    join(f.stateDir, forwardTargetKey(f.target), 'port-8788.json'),
    JSON.stringify(legacyPointer),
  );
  assert.equal(await f.manager.ensure(f.target, 8788), results[0]);
  assert.equal((await f.events()).filter((event) => event.kind === 'spawn').length, 1);
  const statusPath = join(
    f.stateDir,
    forwardTargetKey(f.target),
    'workers',
    pointer.workerId,
    'status.json',
  );
  const status = JSON.parse(await readFile(statusPath, 'utf8')) as ForwardWorkerStatus;
  // A malicious/stale PID in saved metadata must not turn stop into kill(PID).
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

test('exec forwarding streams concurrent binary data and drains responses after client half-close', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const greeting = randomBytes(31);
  const trailer = randomBytes(37);
  const port = await listen(t, (socket) => {
    socket.write(greeting);
    socket.pipe(socket, { end: false });
    socket.pause();
    setTimeout(() => socket.resume(), 80).unref();
    socket.once('end', () => socket.end(trailer));
  });
  const url = await f.manager.ensure(f.target, port, 'exec');
  const payloads = [
    randomBytes(2 * 1024 * 1024 + 97),
    randomBytes(1024 * 1024 + 31),
    randomBytes(65537),
  ];
  const responses = await Promise.all(payloads.map((payload) => exchange(url, payload)));
  responses.forEach((response, index) => {
    const expected = Buffer.concat([greeting, payloads[index]!, trailer]);
    assert.equal(response.length, expected.length, 'The complete response must survive client FIN');
    assert.deepEqual(response, expected);
  });
  const events = await f.events();
  assert.equal(events.filter((event) => event.kind === 'spawn').length, 0);
  const executions = events.filter((event) => event.kind === 'exec');
  assert.ok(executions.length >= payloads.length);
  for (const event of executions) {
    assert.equal(event.kubeconfig, f.target.kubeconfig);
    assert.deepEqual(event.args?.slice(0, 4), [
      '--context',
      f.target.context,
      '--namespace',
      f.target.namespace,
    ]);
    assert.ok(event.args?.includes('-i'));
    assert.ok(event.args?.includes('-I'), 'The guest Python relay must use isolated imports');
    assert.ok(!event.args?.some((arg) => ['-t', '-it', '--tty'].includes(arg)));
  }
});

test('exec forwarding preserves uploads after the guest half-closes its response', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  await f.update({ execInputDelayMs: 20 });
  const response = randomBytes(512 * 1024 + 19);
  const payload = randomBytes(2 * 1024 * 1024 + 7);
  const uploads: Buffer[] = [];
  const port = await listen(t, (socket) => {
    const chunks: Buffer[] = [];
    socket.end(response);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('end', () => {
      if (chunks.length > 0) {
        uploads.push(Buffer.concat(chunks));
      }
    });
  });
  const url = await f.manager.ensure(f.target, port, 'exec');
  const socket = createConnection({
    host: '127.0.0.1',
    port: Number(new URL(url).port),
    allowHalfOpen: true,
  });
  t.after(() => socket.destroy());
  const received = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.setTimeout(8000, () => socket.destroy(new Error('Guest half-close timed out')));
    socket.once('error', reject);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('end', () => {
      socket.end(payload);
      resolve(Buffer.concat(chunks));
    });
  });
  assert.equal(received.length, response.length);
  assert.deepEqual(received, response);
  await waitFor(
    async () => uploads,
    (values) => values.length === 1,
  );
  assert.equal(uploads[0]!.length, payload.length, 'The complete upload must survive guest FIN');
  assert.deepEqual(uploads[0], payload);
});

test('exec forwards replace other transports and refuse stale Pod UIDs or unauthorized namespaces', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const port = await listen(t, (socket) => socket.pipe(socket));
  const native = await f.manager.ensure(f.target, port);
  const nativeWorker = (await f.pointer(port)).workerId;
  const tunneled = await f.manager.ensure(f.target, port, 'exec');
  assert.notEqual((await f.pointer(port)).workerId, nativeWorker);
  assert.equal((await f.pointer(port)).transport, 'exec');
  assert.equal(await accepts(native), false);
  const payload = randomBytes(4097);
  assert.deepEqual(await exchange(tunneled, payload), payload);
  await f.update({ podUid: 'pod-uid-replacement' });
  const before = (await f.events()).filter((event) => event.kind === 'exec').length;
  await assert.rejects(exchange(tunneled, payload), /closed before returning data|ECONNRESET/);
  assert.equal((await f.events()).filter((event) => event.kind === 'exec').length, before);
  await assert.rejects(
    f.manager.ensure({ ...f.target, namespace: 'dev-b' }, port, 'exec'),
    /Forbidden/,
  );
  assert.equal((await f.events()).filter((event) => event.kind === 'exec').length, before);
  const replacement = await f.manager.ensure(f.target, port, 'exec');
  assert.equal((await f.pointer(port)).podUid, 'pod-uid-replacement');
  assert.deepEqual(await exchange(replacement, payload), payload);
  const restored = await f.manager.ensure(f.target, port, 'kubectl');
  assert.equal((await f.pointer(port)).transport, 'kubectl');
  assert.equal(await accepts(replacement), false);
  assert.equal(await accepts(restored), true);
});

test('exec startup rechecks Pod UID before releasing queued bytes into a replacement guest', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const guests: Socket[] = [];
  const received: Buffer[] = [];
  const port = await listen(t, (socket) => {
    guests.push(socket);
    socket.on('data', (chunk: Buffer) => received.push(chunk));
    socket.once('end', () => socket.end());
  });
  const url = await f.manager.ensure(f.target, port, 'exec');
  await f.update({ replacePodOnExec: 'pod-uid-during-exec' });
  const before = guests.length;
  await assert.rejects(
    exchange(url, randomBytes(128 * 1024 + 7)),
    /closed before returning data|ECONNRESET/,
  );
  assert.ok(guests.length > before, 'The real Python relay reached the guest TCP socket');
  assert.ok((await f.events()).some((event) => event.kind === 'pod-replaced'));
  await waitFor(async () => guests.every((socket) => socket.destroyed), Boolean);
  assert.equal(Buffer.concat(received).length, 0, 'No client bytes may cross the Pod replacement');
});

test('exec client cancellation and owned stop close guest sockets and reap active or pending children', async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const peers = new Map<string, Socket>();
  const port = await listen(t, (socket) => {
    let marker = '';
    let identified = false;
    socket.on('data', (chunk: Buffer) => {
      if (identified) {
        return;
      }
      marker += chunk.toString();
      if (['cancel-me', 'blocked-me', 'stop-me'].includes(marker)) {
        identified = true;
        peers.set(marker, socket);
        if (marker === 'blocked-me') {
          socket.pause();
        }
      }
    });
    socket.once('end', () => socket.end());
  });
  let url = await f.manager.ensure(f.target, port, 'exec');
  const connect = async (marker: string) => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(url).port) });
    socket.on('error', () => {});
    t.after(() => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.write(marker);
        resolve();
      });
    });
    return socket;
  };
  const noChildren = async () =>
    (await f.events())
      .filter((event) => event.kind === 'exec' || event.kind === 'exec-pending')
      .every((event) => !alive(event.pid) && (!event.relayPid || !alive(event.relayPid)));
  const cancelled = await connect('cancel-me');
  const cancelledPeer = await waitFor(
    async () => peers.get('cancel-me'),
    (peer) => peer !== undefined,
  );
  cancelled.resetAndDestroy();
  await waitFor(async () => cancelledPeer!.destroyed, Boolean);
  await waitFor(noChildren, Boolean);

  const blocked = await connect('blocked-me');
  const blockedPeer = await waitFor(
    async () => peers.get('blocked-me'),
    (peer) => peer !== undefined,
  );
  let uploaded = false;
  blocked.write(Buffer.alloc(32 * 1024 * 1024, 0xa5), (error) => {
    uploaded = !error;
  });
  await delay(300);
  assert.equal(uploaded, false, 'The paused guest must backpressure the real tunnel');
  assert.ok(blocked.writableLength > 0);
  blocked.resetAndDestroy();
  await waitFor(noChildren, Boolean);
  blockedPeer!.resume();
  await waitFor(async () => blockedPeer!.destroyed, Boolean);

  await connect('stop-me');
  const stoppedPeer = await waitFor(
    async () => peers.get('stop-me'),
    (peer) => peer !== undefined,
  );
  await f.manager.stop(f.target);
  await waitFor(async () => stoppedPeer!.destroyed, Boolean);
  await waitFor(noChildren, Boolean);
  assert.equal(await accepts(url), false);

  await f.update({ behavior: 'exec-hang' });
  url = await f.manager.ensure(f.target, port, 'exec');
  await connect('pending-exec');
  await waitFor(f.events, (events) =>
    events.some((event) => event.kind === 'exec-pending' && alive(event.pid)),
  );
  await f.manager.stop(f.target);
  await waitFor(noChildren, Boolean);
  assert.equal(await accepts(url), false);
});
