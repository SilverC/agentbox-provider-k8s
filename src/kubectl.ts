import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { CommandOptions, CommandResult, KubeTarget, KubectlRunner } from './types.js';

export function buildKubectlArgs(target: KubeTarget | undefined, args: string[]): string[] {
  return target
    ? ['--context', target.context, '--namespace', target.namespace, ...args]
    : [...args];
}

export function kubectlEnv(target?: KubeTarget): NodeJS.ProcessEnv {
  return { ...process.env, ...(target ? { KUBECONFIG: target.kubeconfig } : {}) };
}

export class KubectlCommandError extends Error {
  constructor(
    public readonly result: CommandResult,
    command: string,
  ) {
    // Never include input, env, or the complete exec argv: those may contain account credentials.
    super(
      `kubectl ${command} failed (exit ${result.exitCode}): ${result.stderr.trim().slice(-2000) || 'no diagnostic output'}`,
    );
    this.name = 'KubectlCommandError';
  }
}

export function createKubectlRunner(
  options: { binary?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): KubectlRunner {
  const binary = options.binary ?? process.env.AGENTBOX_K8S_KUBECTL ?? 'kubectl';
  const defaultTimeout = options.timeoutMs ?? 120_000;
  async function run(
    args: string[],
    target?: KubeTarget,
    opts: CommandOptions = {},
  ): Promise<CommandResult> {
    options.signal?.throwIfAborted();
    if (opts.input !== undefined && opts.inputFile !== undefined) {
      throw new Error('input and inputFile are mutually exclusive');
    }
    const maxOutput = opts.maxOutputBytes ?? 16 * 1024 * 1024;
    const timeoutMs = opts.timeoutMs ?? defaultTimeout;
    if (!(maxOutput > 0) || !(timeoutMs > 0)) {
      throw new Error('Invalid kubectl timeout or output limit');
    }
    const child = spawn(binary, buildKubectlArgs(target, args), {
      env: { ...kubectlEnv(target), ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      signal: options.signal,
    });
    let failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const transfersAbort = new AbortController();
    const fail = (error: Error): void => {
      if (failure) {
        return;
      }
      failure = error;
      // Credential helpers may inherit kubectl's pipes and outlive it. Abort
      // local transfers too, so their open descriptors cannot defeat the timeout.
      transfersAbort.abort();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
        }, 2000);
        killTimer.unref();
      }
    };
    const timer = setTimeout(
      () => fail(new Error(`kubectl ${args[0] ?? 'command'} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref();
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    const collect =
      (chunks: Buffer[]) =>
      (chunk: Buffer): void => {
        bytes += chunk.length;
        if (bytes > maxOutput) {
          fail(new Error('kubectl output exceeded its configured limit'));
          return;
        }
        chunks.push(chunk);
      };
    child.stderr.on('data', collect(stderr));
    const transfers: Promise<void>[] = [];
    if (opts.outputFile) {
      transfers.push(
        pipeline(child.stdout, createWriteStream(opts.outputFile, { flags: 'wx', mode: 0o600 }), {
          signal: transfersAbort.signal,
        }).catch((error: Error) => {
          fail(error);
        }),
      );
    } else {
      child.stdout.on('data', collect(stdout));
    }
    if (opts.inputFile) {
      transfers.push(
        pipeline(createReadStream(opts.inputFile), child.stdin, {
          signal: transfersAbort.signal,
        }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EPIPE') {
            fail(error);
          }
        }),
      );
    } else {
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') {
          fail(error);
        }
      });
      child.stdin.end(opts.input);
    }
    const exitCode = await new Promise<number>((resolve) => {
      child.on('error', (error: NodeJS.ErrnoException) => {
        fail(
          error.code === 'ENOENT'
            ? new Error(
                `Cannot find kubectl executable ${JSON.stringify(binary)}. Install kubectl or set AGENTBOX_K8S_KUBECTL.`,
              )
            : error,
        );
      });
      child.on('close', (code) => resolve(code ?? 1));
    });
    await Promise.all(transfers);
    clearTimeout(timer);
    if (killTimer) {
      clearTimeout(killTimer);
    }
    if (failure) {
      throw failure;
    }
    const result = {
      exitCode,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    };
    if (exitCode !== 0 && !opts.allowFailure) {
      throw new KubectlCommandError(result, args[0] ?? 'command');
    }
    return result;
  }
  return {
    binary,
    run,
    async json<T>(args: string[], target?: KubeTarget, opts?: CommandOptions): Promise<T> {
      const result = await run(args, target, opts);
      try {
        return JSON.parse(result.stdout) as T;
      } catch {
        throw new Error(`kubectl ${args[0] ?? 'command'} returned invalid JSON`);
      }
    },
  };
}
