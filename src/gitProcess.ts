import { observeGit } from './gitConsoleStore';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { t } from './l10n';
import { resolveExecutable } from './executable';

export interface TruncationInfo {
  truncated: boolean;
  reason: 'maxBytes' | 'maxLines' | 'maxEntries';
  limit: number;
}

export function truncationInfo(reason: TruncationInfo['reason'], limit: number): TruncationInfo {
  return { truncated: true, reason, limit };
}

export class GitError extends Error {
  constructor(readonly args: string[], readonly code: number | null, readonly stderr: string, readonly truncation?: TruncationInfo) {
    super(t('git {0} failed: {1}', args[0], stderr.trim()));
    this.name = 'GitError';
  }
}

const literalPathEnv = {
  GIT_GLOB_PATHSPECS: '0', GIT_NOGLOB_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0', GIT_LITERAL_PATHSPECS: '1'
};

export const diffLimit = 2 * 1024 * 1024;
export const truncatedDiff = '\n[Diff truncated]';

export const budgets = { metadata: 16 << 20, diff: diffLimit, blame: 32 << 20, blob: 64 << 20 };

function startGit(cwd: string, args: string[], extra?: NodeJS.ProcessEnv, cursor = false) {
  if (args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error(t('Invalid Git argument'));
  const windows = process.platform === 'win32';
  const env = { ...process.env, ...extra };
  const started = performance.now();
  const child = spawn(resolveExecutable('git'), args, {
    cwd, shell: false, windowsHide: true, detached: !windows,
    env: { ...env, ...literalPathEnv, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', ...extra },
    stdio: [cursor ? 'ignore' : 'pipe', 'pipe', 'pipe']
  });
  let stopping = false, closed = false;
  child.once('close', () => { closed = true; });
  const abort = () => {
    if (stopping) return;
    stopping = true;
    if (!child.pid || closed) return;
    if (windows) {
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => child.kill());
      killer.once('close', code => { if (code !== 0) child.kill(); });
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); }
      catch { child.kill(); }
      const pid = child.pid;
      setTimeout(() => {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* group exited */ }
      }, 500).unref();
    }
  };
  return { child, abort, env, started };
}

export function startGitStream(cwd: string, args: string[], options: { allowUnbounded: true; signal: AbortSignal }) {
  options.signal.throwIfAborted();
  return startGit(cwd, args, { GIT_FLUSH: '1' }, true);
}

interface GitOptions {
  category?: keyof typeof budgets;
  allowUnbounded?: true;
  maxBytes?: number;
  onTruncate?: () => void;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  signal?: AbortSignal;
  binary?: (chunk: Buffer) => void;
  consume?: (chunk: string) => boolean;
}

/** Cancellable reads can launch a verifier. Stop the entire process tree on abort. */
export function gitResult(cwd: string, args: string[], options: GitOptions = {}) {
  const { signal, consume } = options;
  return new Promise<{ code: number | null; stdout: Buffer; stderr: string; truncated: boolean; truncation?: TruncationInfo; bytesRead: number }>((resolve, reject) => {
    signal?.throwIfAborted();
    const category = options.category ?? (args[0] === 'blame' ? 'blame' :
      args[0] === 'cat-file' || args[0] === 'show' ? 'blob' :
      args[0] === 'diff' || args[0] === 'diff-tree' ? 'diff' : 'metadata');
    const limit = options.maxBytes ?? budgets[category];
    if (!Number.isSafeInteger(limit) || limit < 0 || (options.allowUnbounded && !consume)) throw new RangeError('Invalid Git output budget');
    const { child, abort, env, started } = startGit(cwd, args, options.env);
    signal?.addEventListener('abort', abort, { once: true });
    const output: Buffer[] = [];
    let stderr = '';
    let complete = false;
    const record = observeGit(child, cwd, args, abort, started, signal, env, () => complete);
    let bytesRead = 0, truncated = false;
    let failure: unknown;
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    child.stdout!.on('data', (chunk: Buffer) => {
      if (complete || signal?.aborted) return;
      record(chunk);
      const data = options.allowUnbounded && options.maxBytes === undefined ? chunk : chunk.subarray(0, limit - bytesRead);
      bytesRead += data.length;
      try {
        if (options.binary) options.binary(data);
        else if (consume) complete = consume(decoder.decode(data, { stream: true }));
        else output.push(data);
        if (signal?.aborted) return;
        if (!complete && data.length < chunk.length) {
          truncated = complete = true;
          options.onTruncate?.();
        }
      } catch (error) { failure = error; complete = true; }
      if (complete) abort();
    });
    child.stderr!.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    child.once('error', reject);
    child.once('close', code => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else {
        try {
          const tail = decoder.decode();
          if (consume && tail && (!complete || truncated)) consume(tail);
          const stdout = Buffer.allocUnsafe(consume || options.binary ? 0 : bytesRead);
          let offset = 0;
          for (const data of output) offset += data.copy(stdout, offset);
          resolve({ code: complete ? 0 : code, stdout, stderr, bytesRead, truncated,
            ...(truncated && { truncation: truncationInfo('maxBytes', limit) }) });
        } catch (error) { reject(error); }
      }
    });
    child.stdin?.on('error', () => { });
    child.stdin?.end(options.input);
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
  if (result.truncated && options?.maxBytes === undefined) throw new GitError(args, null, 'Git output budget exceeded', result.truncation);
  return result.stdout;
}

export function records(delimiter: string, accept: (record: string) => void) {
  let tail = '';
  return {
    consume(chunk: string) {
      const parts = (tail + chunk).split(delimiter);
      tail = parts.pop()!;
      for (const part of parts) accept(part);
      return false;
    },
    finish() { if (tail) accept(tail); tail = ''; }
  };
}

export async function gitText(repository: string, args: string[], options?: GitOptions) {
  if (options?.allowUnbounded && !options.consume) throw new RangeError('Streaming requires a consumer');
  let clipped = false, text = '';
  await runGit(repository, args, { ...options, consume: options?.consume ?? (chunk => {
    text += chunk;
    return false;
  }), onTruncate() {
    clipped = true;
    options?.onTruncate?.();
  } });
  return text + (clipped ? truncatedDiff : '');
}

export const patchLimit = 32 << 20;

export async function assemblePatch(parts: Buffer[], signal?: AbortSignal) {
  const size = parts.reduce((n, part) => n + part.length, 0);
  if (size > patchLimit) throw new RangeError('Patch exceeds 32 MiB');
  signal?.throwIfAborted();
  const result = Buffer.allocUnsafe(size);
  let offset = 0, next = 1 << 20;
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1 << 20) {
      offset += part.copy(result, offset, i, Math.min(part.length, i + (1 << 20)));
      if (offset >= next) {
        await new Promise<void>(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
        next = offset + (1 << 20);
      }
    }
  }
  return result;
}
