import { spawn, type ChildProcess } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { assertCluster, assertRunningPod } from './identity.js';
import { buildKubectlArgs, createKubectlRunner, kubectlEnv } from './kubectl.js';
import {
  writeForwardStatus,
  type ForwardWorkerConfig,
  type ForwardWorkerStatus,
} from './port-forward.js';

/** Private worker protocol, deliberately stdin-based so no auth material appears in argv. */
async function readConfig(): Promise<ForwardWorkerConfig> {
  let input = '';
  for await (const chunk of process.stdin) {
    input += String(chunk);
    if (input.length > 64 * 1024) {
      throw new Error('Forward worker configuration is too large.');
    }
  }
  const value = JSON.parse(input) as ForwardWorkerConfig;
  if (
    value.version !== 1 ||
    !/^[a-f0-9]{64}$/.test(value.token) ||
    !value.target ||
    !value.statusPath ||
    !Number.isInteger(value.remotePort) ||
    value.remotePort < 1 ||
    value.remotePort > 65535 ||
    !Number.isFinite(value.startupTimeoutMs) ||
    value.startupTimeoutMs < 1 ||
    value.startupTimeoutMs > 300_000
  ) {
    throw new Error('Invalid forward worker configuration.');
  }
  return value;
}

const delay = (ms: number) => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));

async function run(config: ForwardWorkerConfig): Promise<void> {
  const status: ForwardWorkerStatus = {
    version: 1,
    workerId: config.workerId,
    key: config.key,
    podUid: config.podUid,
    remotePort: config.remotePort,
    workerPid: process.pid,
    controlPort: 0,
    state: 'starting',
  };
  let child: ChildProcess | undefined;
  let stopping = false;
  let shutdownPromise: Promise<void> | undefined;
  // Shutdown may run while listen/persist is pending, before this timer is assigned.
  // eslint-disable-next-line prefer-const
  let startupTimer: NodeJS.Timeout | undefined;
  let persistQueue = Promise.resolve();
  const persist = () => {
    const snapshot = { ...status };
    persistQueue = persistQueue.then(() => writeForwardStatus(config.statusPath, snapshot));
    return persistQueue;
  };
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(2000, () => socket.destroy());
    let input = '';
    let handled = false;
    socket.on('data', (chunk: Buffer) => {
      if (handled) {
        return;
      }
      input += chunk.toString('utf8');
      if (input.length > 4096) {
        return socket.destroy();
      }
      const newline = input.indexOf('\n');
      if (newline < 0) {
        return;
      }
      handled = true;
      void (async () => {
        try {
          const request = JSON.parse(input.slice(0, newline)) as {
            token?: string;
            workerId?: string;
            method?: string;
          };
          const token = Buffer.from(request.token ?? '');
          const expected = Buffer.from(config.token);
          if (
            request.workerId !== config.workerId ||
            token.length !== expected.length ||
            !timingSafeEqual(token, expected)
          ) {
            socket.end('{"ok":false}\n');
            return;
          }
          if (request.method === 'stop') {
            socket.setTimeout(0);
            await shutdown('stopped');
          } else if (request.method !== 'status') {
            socket.end('{"ok":false}\n');
            return;
          }
          socket.end(JSON.stringify({ ok: true, status }) + '\n');
        } catch {
          socket.destroy();
        }
      })();
    });
  });

  function shutdown(state: 'failed' | 'stopped', error?: string): Promise<void> {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    stopping = true;
    if (startupTimer) {
      clearTimeout(startupTimer);
    }
    shutdownPromise = (async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const deadline = Date.now() + 2000;
        while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
          await delay(25);
        }
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await Promise.race([
            new Promise<void>((resolvePromise) => child!.once('exit', () => resolvePromise())),
            delay(2000),
          ]);
        }
      }
      status.state = state;
      if (error) {
        status.error = error;
      }
      await persist().catch(() => {});
      server.close();
      // Authenticated stop's socket gets its acknowledgment first. Other idle
      // clients are bounded and cannot hold an exited worker open forever.
      const reap = setTimeout(() => {
        for (const socket of sockets) {
          socket.destroy();
        }
      }, 1500);
      reap.unref();
    })();
    return shutdownPromise;
  }

  process.once('SIGTERM', () => {
    void shutdown('stopped');
  });
  process.once('SIGINT', () => {
    void shutdown('stopped');
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Forward worker did not bind its loopback control endpoint.');
  }
  status.controlPort = address.port;
  await persist();
  startupTimer = setTimeout(() => {
    void shutdown(
      'failed',
      `kubectl port-forward did not become ready within ${config.startupTimeoutMs}ms.`,
    );
  }, config.startupTimeoutMs);

  try {
    const runner = createKubectlRunner({
      binary: config.binary,
      timeoutMs: config.startupTimeoutMs,
    });
    await assertCluster(runner, config.target);
    const workload = await runner.json(
      ['get', 'statefulset', config.target.name, '-o', 'json'],
      config.target,
    );
    const pod = await runner.json<{ metadata?: { uid?: string } }>(
      ['get', 'pod', `${config.target.name}-0`, '-o', 'json'],
      config.target,
    );
    assertRunningPod(workload, pod, config.target);
    if (pod.metadata?.uid !== config.podUid) {
      throw new Error('The Kubernetes pod changed before the port-forward started; retry.');
    }
    if (stopping) {
      return;
    }
    child = spawn(
      config.binary,
      buildKubectlArgs(config.target, [
        'port-forward',
        '--address',
        '127.0.0.1',
        `pod/${config.target.name}-0`,
        `:${config.remotePort}`,
      ]),
      { stdio: ['ignore', 'pipe', 'pipe'], env: kubectlEnv(config.target), windowsHide: true },
    );
    child.once('error', () => {
      void shutdown('failed', 'Could not start kubectl port-forward; see worker.log.');
    });
    child.once('exit', (code, signal) => {
      if (!stopping) {
        void shutdown(
          'failed',
          `kubectl port-forward exited (${signal ?? code ?? 'unknown'}); see worker.log.`,
        );
      }
    });
    let output = '';
    let checkingReady = false;
    let loggedBytes = 0;
    const maxLogBytes = 64 * 1024;
    const onOutput = (chunk: Buffer) => {
      // kubectl logs every connection, including the relay's endless polling.
      // Keep diagnostics bounded over a forward that can run for days.
      if (loggedBytes < maxLogBytes) {
        const remaining = maxLogBytes - loggedBytes;
        process.stdout.write(chunk.subarray(0, remaining));
        loggedBytes += Math.min(chunk.length, remaining);
        if (loggedBytes === maxLogBytes) {
          process.stdout.write('\nForward log limit reached; further transport output omitted.\n');
        }
      }
      if (stopping || checkingReady || status.state === 'ready') {
        return;
      }
      output = (output + chunk.toString('utf8')).slice(-8192);
      const match = /Forwarding from 127\.0\.0\.1:(\d+) -> (\d+)/.exec(output);
      if (!match || Number(match[2]) !== config.remotePort) {
        return;
      }
      const port = Number(match[1]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return;
      }
      checkingReady = true;
      void (async () => {
        // Name-based forwarding must still refer to the pod we validated, not
        // a replacement that appeared between the API read and kubectl startup.
        const current = await runner.json<{ metadata?: { uid?: string } }>(
          ['get', 'pod', `${config.target.name}-0`, '-o', 'json'],
          config.target,
        );
        assertRunningPod(workload, current, config.target);
        if (current.metadata?.uid !== config.podUid) {
          throw new Error('The Kubernetes pod changed during port-forward startup; retry.');
        }
        if (stopping) {
          return;
        }
        status.localPort = port;
        status.state = 'ready';
        if (startupTimer) {
          clearTimeout(startupTimer);
        }
        await persist();
      })().catch((error: unknown) => {
        void shutdown(
          'failed',
          error instanceof Error ? error.message : 'Port-forward readiness check failed.',
        );
      });
    };
    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);
  } catch (error) {
    await shutdown(
      'failed',
      error instanceof Error ? error.message : 'Port-forward startup failed.',
    );
  }
}

void readConfig()
  .then(run)
  .catch((error: unknown) => {
    process.stderr.write(
      `Kubernetes forward worker: ${error instanceof Error ? error.message : 'startup failed'}\n`,
    );
    process.exitCode = 1;
  });
