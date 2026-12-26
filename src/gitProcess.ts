import { observeGit } from './gitConsoleStore';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { t } from './l10n';
import { resolveExecutable } from './executable';

export class GitError extends Error {
  constructor(readonly args: string[], readonly code: number | null, readonly stderr: string) {
    super(t('git {0} failed: {1}', args[0], stderr.trim()));
    this.name = 'GitError';
  }
}

export const diffLimit = 2 * 1024 * 1024;
export const truncatedDiff = '\n[Diff truncated]';

interface GitOptions {
  maxBytes?: number;
  onTruncate?: () => void;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  signal?: AbortSignal;
  consume?: (chunk: string) => boolean;
}

/** Cancellable reads can launch a verifier. Stop the entire process tree on abort. */
export function gitResult(cwd: string, args: string[], options: GitOptions = {}) {
  const { signal, consume } = options;
  return new Promise<{ code: number | null; stdout: Buffer; stderr: string }>((resolve, reject) => {
    signal?.throwIfAborted();
    if (args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error(t('Invalid Git argument'));
    const windows = process.platform === 'win32';
    const env = { ...process.env, ...options.env };
    const child = spawn(resolveExecutable('git'), args, {
      cwd, shell: false, windowsHide: true, detached: !windows,
      env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_LITERAL_PATHSPECS: '1', ...options.env },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const abort = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (windows) {
        const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => child.kill());
        killer.once('close', code => { if (code !== 0) child.kill(); });
      } else {
        try { process.kill(-child.pid, 'SIGTERM'); }
        catch { child.kill(); }
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    const output: Buffer[] = [];
    let stderr = '';
    let complete = false;
    const record = observeGit(child, cwd, args, abort, signal, env, () => complete);
    if (consume) {
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        record(chunk);
        if (!complete && !signal?.aborted && consume(chunk)) {
          complete = true;
          child.kill();
        }
      });
    } else {
      let remaining = options.maxBytes ?? Infinity;
      child.stdout.on('data', (chunk: Buffer) => {
        record(chunk);
        if (complete) return;
        if (chunk.length > remaining) {
          options.onTruncate?.();
          output.push(chunk.subarray(0, remaining), Buffer.from(truncatedDiff));
          complete = true;
          child.kill();
        } else {
          output.push(chunk);
          remaining -= chunk.length;
        }
      });
    }
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    child.once('error', reject);
    child.once('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else resolve({ code: complete ? 0 : code, stdout: Buffer.concat(output), stderr });
    });
    child.stdin.on('error', () => { });
    child.stdin.end(options.input);
  });
}

type ConflictHandler = (repository: string) => Promise<void>;
let handler: ConflictHandler | undefined;

export function registerConflictHandler(open: ConflictHandler) {
  handler = open;
  return { dispose() { if (handler === open) handler = undefined; } };
}

export function notifyConflicts(repository: string) {
  return handler?.(repository);
}

export async function runGit(repository: string, args: string[], options?: GitOptions) {
  const result = await gitResult(repository, args, options);
  if (handler && !options?.env?.GIT_INDEX_FILE) {
    let i = 0;
    while (args[i] === '-c') i += 2;
    if (['merge', 'rebase', 'pull', 'cherry-pick', 'revert'].includes(args[i]) ||
        (args[i] === 'stash' && ['apply', 'pop'].includes(args[i + 1]))) await notifyConflicts(repository);
  }
  if (result.code !== 0) throw new GitError(args, result.code, result.stderr);
  return result.stdout;
}

export async function gitText(repository: string, args: string[], options?: GitOptions) {
  return (await runGit(repository, args, options)).toString('utf8');
}
