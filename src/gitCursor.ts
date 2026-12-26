import { observeGit } from './gitConsoleStore';
import { spawn } from 'node:child_process';
import { resolveExecutable } from './executable';
import { GitError, diffLimit, truncatedDiff } from './gitProcess';

type Format = 'message' | 'hash' | 'commit' | 'range' | 'files';

/** Keep Git's own traversal frontier, including disconnected tips and merge ordering.
 * A suspended async iterator applies pipe backpressure between pages. */
async function* records(root: string, args: string[], format: Format, signal: AbortSignal) {
  const child = spawn(resolveExecutable('git'), args, {
    cwd: root, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_LITERAL_PATHSPECS: '1' }
  });
  let stderr = '', failure: Error | undefined;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
  child.on('error', error => { failure = error; });
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  const stop = () => { child.kill(); };
  const record = observeGit(child, root, args, stop, signal);
  signal.addEventListener('abort', stop, { once: true });
  const delimiter = format === 'hash' ? '\n' : '\0';
  let width = format === 'hash' ? 1 : format === 'message' ? 7 : 6;
  let pending = '', row = '', fields = 0, clipped = false;
  try {
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      signal.throwIfAborted();
      record(chunk);
      const parts = (pending + chunk).split(delimiter);
      pending = parts.pop()!;
      for (const part of parts) {
        if (format === 'range' && fields === 0 && !row) { row = '\0'; continue; }
        if (format === 'files' && fields === 0) width = /(?:^| )[RC]\d*$/.test(part.trimStart()) ? 3 : 2;
        row += part + delimiter;
        if (++fields === width) {
          yield row;
          row = format === 'range' ? '\0' : '';
          fields = 0;
          clipped = false;
        }
      }
      if (format === 'range' && fields === 5 && (clipped || pending.length > diffLimit)) {
        pending = pending.slice(0, diffLimit) + truncatedDiff;
        clipped = true;
      }
    }
    const code = await closed;
    signal.throwIfAborted();
    if (failure) throw failure;
    if (code !== 0) throw new GitError(args, code, stderr);
    if (format === 'range' && fields === 5) yield row + pending + '\0';
  } finally {
    signal.removeEventListener('abort', stop);
    if (child.exitCode === null) stop();
  }
}

export class GitCursor {
  private walk?: { key: string; abort: AbortController; iterator: AsyncGenerator<string>; start: number; rows: string[]; busy: boolean };
  dispose() {
    const walk = this.walk;
    this.walk = undefined;
    walk?.abort.abort();
    void walk?.iterator.return(undefined).catch(() => {});
  }

  async read(root: string, args: string[], format: Format, offset: number, count: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const key = JSON.stringify([root, args, format]);
    let walk = this.walk;
    if (!walk || walk.busy || walk.key !== key || !offset || offset < walk.start) {
      this.dispose();
      const abort = new AbortController();
      walk = this.walk = { key, abort, iterator: records(root, args, format, abort.signal), start: 0, rows: [], busy: false };
    }
    const cancel = () => { if (this.walk === walk) this.dispose(); };
    signal?.addEventListener('abort', cancel, { once: true });
    walk.busy = true;
    try {
      const drop = Math.min(offset - walk.start, walk.rows.length);
      walk.rows.splice(0, drop);
      walk.start += drop;
      let bytes = 0, take = 0;
      while (take < count) {
        if (take < walk.rows.length) {
          const row = walk.rows[take++];
          if (format === 'range' && bytes >= diffLimit) break;
          bytes += Buffer.byteLength(row);
          continue;
        }
        const item = await walk.iterator.next();
        walk.abort.signal.throwIfAborted();
        if (item.done) break;
        if (walk.start < offset) { walk.start++; continue; }
        walk.rows.push(item.value);
      }
      return walk.rows.slice(0, take);
    } catch (error) { cancel(); throw error; }
    finally { walk.busy = false; signal?.removeEventListener('abort', cancel); }
  }
}
