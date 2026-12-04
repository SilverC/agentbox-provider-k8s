import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCluster, assertRunningPod } from './identity.js';
import { createKubectlRunner } from './kubectl.js';
import type { BoxIdentity, ForwardManager, ForwardTransport, KubectlRunner } from './types.js';

export interface ForwardManagerOptions {
  runner?: KubectlRunner;
  stateDir?: string;
  startupTimeoutMs?: number;
  lockTimeoutMs?: number;
  /** Primarily for source-tree tests. Packaged workers run the adjacent compiled JavaScript. */
  workerFile?: string;
  workerExecArgv?: string[];
}

export interface ForwardPointer {
  version: 1;
  workerId: string;
  token: string;
  key: string;
  podUid: string;
  remotePort: number;
  /** Absent in older workers, whose transport is always kubectl port-forward. */
  transport?: ForwardTransport;
  createdAt: number;
}

export interface ForwardWorkerStatus {
  version: 1;
  workerId: string;
  key: string;
  podUid: string;
  remotePort: number;
  transport?: ForwardTransport;
  controlPort: number;
  /** Diagnostic only. Persisted PIDs are NEVER used to signal processes. */
  workerPid: number;
  localPort?: number;
  state: 'starting' | 'ready' | 'failed' | 'stopped';
  error?: string;
}

export interface ForwardWorkerConfig extends ForwardPointer {
  transport: ForwardTransport;
  target: BoxIdentity;
  binary: string;
  statusPath: string;
  startupTimeoutMs: number;
}

interface Pod {
  metadata?: { uid?: string };
}
interface LockOwner {
  pid: number;
  id: string;
  choosing: boolean;
  ticket: number;
  birth?: string;
}

const delay = (ms: number) => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));
const UUID = /^[a-f0-9-]{36}$/;

export function forwardTargetKey(target: BoxIdentity): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        target.context,
        target.namespace,
        target.kubeconfig,
        target.server,
        target.name,
        target.instanceId,
      ]),
    )
    .digest('hex')
    .slice(0, 32);
}

/** Workers only write their own unique status files; managers serialize pointer replacement. */
export async function writeForwardStatus(path: string, status: ForwardWorkerStatus): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(status), { mode: 0o600 });
  await rename(temporary, path);
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function processBirth(pid: number): Promise<string | undefined> {
  if (process.platform !== 'linux') {
    return undefined;
  }
  try {
    const value = await readFile(`/proc/${pid}/stat`, 'utf8');
    return value
      .slice(value.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/)[19];
  } catch {
    return undefined;
  }
}

/**
 * A filesystem bakery lock: each contender publishes its own atomic record and
 * waits for lower (ticket, UUID) pairs. No process removes another live process's
 * lock, and abandoned unique records can be ignored without a stale-lock unlink
 * race. PIDs determine liveness only; Linux also checks the process birth marker.
 */
async function withBoxLock<T>(boxDir: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  await mkdir(boxDir, { recursive: true, mode: 0o700 });
  const owners = join(boxDir, 'locks');
  await mkdir(owners, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  const ownerPath = join(owners, `${id}.json`);
  const owner: LockOwner = {
    pid: process.pid,
    id,
    choosing: true,
    ticket: 0,
    birth: await processBirth(process.pid),
  };
  const publish = async () => {
    const temporary = join(owners, `${id}.tmp`);
    await writeFile(temporary, JSON.stringify(owner), { mode: 0o600 });
    await rename(temporary, ownerPath);
  };
  const participants = async (): Promise<LockOwner[]> => {
    const result: LockOwner[] = [];
    for (const filename of await readdir(owners)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(filename)) {
        continue;
      }
      const path = join(owners, filename);
      const peer = await readJson<LockOwner>(path);
      if (!peer || !UUID.test(peer.id) || !Number.isSafeInteger(peer.ticket)) {
        continue;
      }
      const birth = peer.birth ? await processBirth(peer.pid) : undefined;
      const live =
        pidAlive(peer.pid) && (!peer.birth || birth === undefined || peer.birth === birth);
      if (live) {
        result.push(peer);
      } else {
        await rm(path, { force: true });
      } // UUID paths are never reassigned.
    }
    return result;
  };
  const deadline = Date.now() + timeoutMs;
  try {
    await publish();
    owner.ticket = 1 + Math.max(0, ...(await participants()).map((peer) => peer.ticket));
    owner.choosing = false;
    await publish();
    for (;;) {
      const blocked = (await participants()).some(
        (peer) =>
          peer.id !== id &&
          (peer.choosing ||
            (peer.ticket > 0 &&
              (peer.ticket < owner.ticket || (peer.ticket === owner.ticket && peer.id < id)))),
      );
      if (!blocked) {
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for the Kubernetes forwarding lock for ${boxDir}.`);
      }
      await delay(35 + Math.floor(Math.random() * 40));
    }
    return await fn();
  } finally {
    await rm(ownerPath, { force: true });
    await rm(join(owners, `${id}.tmp`), { force: true });
  }
}

export async function requestForwardWorker(
  pointer: ForwardPointer,
  status: ForwardWorkerStatus,
  method: 'status' | 'stop',
  timeoutMs = 1500,
): Promise<ForwardWorkerStatus | undefined> {
  if (
    !Number.isInteger(status.controlPort) ||
    status.controlPort < 1 ||
    status.controlPort > 65535
  ) {
    return undefined;
  }
  if (status.workerId !== pointer.workerId || status.key !== pointer.key) {
    return undefined;
  }
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host: '127.0.0.1', port: status.controlPort });
    let buffer = '';
    let done = false;
    const finish = (result?: ForwardWorkerStatus) => {
      if (done) {
        return;
      }
      done = true;
      socket.destroy();
      resolvePromise(result);
    };
    socket.setTimeout(timeoutMs, () => finish());
    socket.on('error', () => finish());
    socket.on('end', () => finish());
    socket.on('connect', () =>
      socket.write(
        JSON.stringify({ workerId: pointer.workerId, token: pointer.token, method }) + '\n',
      ),
    );
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 16_384) {
        return finish();
      }
      if (!buffer.includes('\n')) {
        return;
      }
      try {
        const reply = JSON.parse(buffer.slice(0, buffer.indexOf('\n'))) as {
          ok?: boolean;
          status?: ForwardWorkerStatus;
        };
        const value = reply.status;
        if (
          reply.ok &&
          value?.workerId === pointer.workerId &&
          value.key === pointer.key &&
          value.podUid === pointer.podUid &&
          value.remotePort === pointer.remotePort &&
          (value.transport ?? 'kubectl') === (pointer.transport ?? 'kubectl')
        ) {
          finish(value);
        } else {
          finish();
        }
      } catch {
        finish();
      }
    });
  });
}

async function listens(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (value: boolean) => {
      socket.destroy();
      resolvePromise(value);
    };
    socket.setTimeout(700, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function validPointer(
  value: ForwardPointer | undefined,
  key: string,
  remotePort: number,
): value is ForwardPointer {
  return (
    value?.version === 1 &&
    UUID.test(value.workerId) &&
    value.key === key &&
    value.remotePort === remotePort &&
    (value.transport === undefined ||
      value.transport === 'kubectl' ||
      value.transport === 'exec') &&
    typeof value.podUid === 'string' &&
    typeof value.token === 'string' &&
    /^[a-f0-9]{64}$/.test(value.token)
  );
}

export function createForwardManager(options: ForwardManagerOptions = {}): ForwardManager {
  const runner = options.runner ?? createKubectlRunner();
  const root = resolve(
    options.stateDir ?? join(homedir(), '.agentbox', 'providers', 'kubernetes', 'forwards'),
  );
  const startupTimeoutMs = options.startupTimeoutMs ?? 30_000;
  const lockTimeoutMs = options.lockTimeoutMs ?? Math.max(90_000, startupTimeoutMs + 15_000);
  const compiledWorker = fileURLToPath(new URL('./port-forward-worker.js', import.meta.url));
  const workerFile =
    options.workerFile ??
    (existsSync(compiledWorker)
      ? compiledWorker
      : fileURLToPath(new URL('./port-forward-worker.ts', import.meta.url)));
  const workerExecArgv =
    options.workerExecArgv ??
    (workerFile.endsWith('.ts') ? ['--import', createRequire(import.meta.url).resolve('tsx')] : []);
  if (!(startupTimeoutMs > 0 && startupTimeoutMs <= 300_000)) {
    throw new Error('Forward startup timeout must be between 1 and 300000 milliseconds.');
  }

  function paths(boxDir: string, pointer: ForwardPointer) {
    const workerDir = join(boxDir, 'workers', pointer.workerId);
    return {
      workerDir,
      statusPath: join(workerDir, 'status.json'),
      logPath: join(workerDir, 'worker.log'),
    };
  }

  async function ownedStatus(
    boxDir: string,
    pointer: ForwardPointer,
  ): Promise<ForwardWorkerStatus | undefined> {
    const status = await readJson<ForwardWorkerStatus>(paths(boxDir, pointer).statusPath);
    return status && requestForwardWorker(pointer, status, 'status');
  }

  async function stopOwned(boxDir: string, pointer: ForwardPointer): Promise<void> {
    const file = paths(boxDir, pointer).statusPath;
    let status = await readJson<ForwardWorkerStatus>(file);
    // A creator can die after publishing the pointer but before its worker
    // writes the control endpoint. Give that worker a bounded opportunity.
    const deadline = Math.min(pointer.createdAt + startupTimeoutMs, Date.now() + startupTimeoutMs);
    while (!status && Date.now() < deadline) {
      await delay(60);
      status = await readJson<ForwardWorkerStatus>(file);
    }
    if (!status || status.state === 'stopped' || status.state === 'failed') {
      return;
    }
    const live = await requestForwardWorker(pointer, status, 'status');
    if (!live) {
      // A stale/reused PID cannot authorize a signal. The authenticated worker
      // endpoint is the sole owner of the subprocess we are allowed to stop.
      if (await listens(status.controlPort)) {
        throw new Error(
          'The saved Kubernetes forward control endpoint did not prove ownership; no process was stopped.',
        );
      }
      return;
    }
    const stopped = await requestForwardWorker(pointer, live, 'stop', 8000);
    if (stopped?.state !== 'stopped' && stopped?.state !== 'failed') {
      const after = await readJson<ForwardWorkerStatus>(file);
      if (
        after?.workerId !== pointer.workerId ||
        (after.state !== 'stopped' && after.state !== 'failed')
      ) {
        throw new Error('The Kubernetes port-forward worker did not confirm shutdown.');
      }
    }
  }

  async function podIdentity(target: BoxIdentity): Promise<string> {
    await assertCluster(runner, target);
    const workload = await runner.json(['get', 'statefulset', target.name, '-o', 'json'], target);
    const pod = await runner.json<Pod>(['get', 'pod', `${target.name}-0`, '-o', 'json'], target);
    assertRunningPod(workload, pod, target);
    if (!pod.metadata?.uid) {
      throw new Error(`Kubernetes pod ${target.name}-0 has no UID.`);
    }
    return pod.metadata.uid;
  }

  async function waitReady(boxDir: string, pointer: ForwardPointer): Promise<string> {
    const deadline = Date.now() + startupTimeoutMs + 2000;
    const statusPath = paths(boxDir, pointer).statusPath;
    while (Date.now() < deadline) {
      const status = await readJson<ForwardWorkerStatus>(statusPath);
      if (
        status?.workerId === pointer.workerId &&
        (status.state === 'failed' || status.state === 'stopped')
      ) {
        throw new Error(status.error ?? 'Kubernetes port-forward stopped before becoming ready.');
      }
      if (status?.state === 'ready' && status.localPort) {
        const live = await requestForwardWorker(pointer, status, 'status');
        if (live?.state === 'ready' && live.localPort && (await listens(live.localPort))) {
          return `http://127.0.0.1:${live.localPort}`;
        }
      }
      await delay(60);
    }
    throw new Error(`Kubernetes port-forward did not become ready within ${startupTimeoutMs}ms.`);
  }

  async function forward(
    target: BoxIdentity,
    remotePort: number,
    replace: boolean,
    transport: ForwardTransport,
  ): Promise<string> {
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      throw new Error('Remote port must be an integer from 1 to 65535.');
    }
    if (transport !== 'kubectl' && transport !== 'exec') {
      throw new Error('Forward transport must be kubectl or exec.');
    }
    const key = forwardTargetKey(target);
    const boxDir = join(root, key);
    return withBoxLock(boxDir, lockTimeoutMs, async () => {
      const podUid = await podIdentity(target);
      const pointerFile = join(boxDir, `port-${remotePort}.json`);
      const previous = await readJson<ForwardPointer>(pointerFile);
      if (validPointer(previous, key, remotePort)) {
        if (
          !replace &&
          previous.podUid === podUid &&
          (previous.transport ?? 'kubectl') === transport
        ) {
          const status = await ownedStatus(boxDir, previous);
          if (status?.state === 'ready' && status.localPort && (await listens(status.localPort))) {
            return `http://127.0.0.1:${status.localPort}`;
          }
          if (status?.state === 'starting') {
            try {
              return await waitReady(boxDir, previous);
            } catch {
              /* Stop the authenticated old worker before replacing it. */
            }
          }
        }
        await stopOwned(boxDir, previous);
      }

      const pointer: ForwardPointer = {
        version: 1,
        workerId: randomUUID(),
        token: randomBytes(32).toString('hex'),
        key,
        podUid,
        remotePort,
        transport,
        createdAt: Date.now(),
      };
      const { workerDir, statusPath, logPath } = paths(boxDir, pointer);
      await mkdir(workerDir, { recursive: true, mode: 0o700 });
      await writeFile(pointerFile, JSON.stringify(pointer), { mode: 0o600 });
      const log = await open(logPath, 'a', 0o600);
      let child: ChildProcess | undefined;
      let spawnError: Error | undefined;
      try {
        child = spawn(process.execPath, [...workerExecArgv, workerFile], {
          detached: true,
          stdio: ['pipe', log.fd, log.fd],
          windowsHide: true,
        });
        child.once('error', (error) => {
          spawnError = error;
        });
        child.stdin?.on('error', () => {});
        const config: ForwardWorkerConfig = {
          ...pointer,
          transport,
          target,
          binary: runner.binary,
          statusPath,
          startupTimeoutMs,
        };
        child.stdin?.end(JSON.stringify(config));
        child.unref();
        await log.close();
        const result = await waitReady(boxDir, pointer);
        if (spawnError) {
          throw spawnError;
        }
        return result;
      } catch (error) {
        await log.close().catch(() => {});
        try {
          await stopOwned(boxDir, pointer);
        } catch {
          /* Fall back to this invocation's child handle below. */
        }
        // This handle belongs to the child just spawned by this invocation;
        // unlike a PID from disk, it cannot authorize killing another job.
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
        }
        await rm(pointerFile, { force: true });
        throw spawnError ?? error;
      }
    });
  }

  return {
    ensure: (target, remotePort, transport = 'kubectl') =>
      forward(target, remotePort, false, transport),
    refresh: (target, remotePort, transport = 'kubectl') =>
      forward(target, remotePort, true, transport),
    async stop(target) {
      const key = forwardTargetKey(target);
      const boxDir = join(root, key);
      await withBoxLock(boxDir, lockTimeoutMs, async () => {
        for (const filename of await readdir(boxDir)) {
          const match = /^port-(\d+)\.json$/.exec(filename);
          if (!match) {
            continue;
          }
          const path = join(boxDir, filename);
          const pointer = await readJson<ForwardPointer>(path);
          if (validPointer(pointer, key, Number(match[1]))) {
            await stopOwned(boxDir, pointer);
          }
          await rm(path, { force: true });
        }
      });
    },
  };
}
