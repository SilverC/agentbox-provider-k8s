import type { CloudExecOptions } from '@madarco/agentbox-provider-sdk';
import { BOX_USER } from './types.js';

export function shellQuote(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Shell values cannot contain NUL bytes');
  }
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** The command is deliberately a shell program; cwd/env/user are data, never interpolated code. */
export function renderExecCommand(command: string, options: CloudExecOptions = {}): string[] {
  const user = options.user ?? BOX_USER;
  if (!/^[a-z_][a-z0-9_-]*[$]?$/i.test(user)) {
    throw new Error('Invalid execution user');
  }
  const prelude: string[] = [];
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`);
    }
    prelude.push(`export ${key}=${shellQuote(value)}`);
  }
  if (options.cwd !== undefined) {
    prelude.push(`cd -- ${shellQuote(options.cwd)} || exit $?`);
  }
  const script = [...prelude, command].join('\n');
  return user === 'root'
    ? ['bash', '-lc', script]
    : ['sudo', '-n', '-u', user, '-H', 'bash', '-lc', script];
}
