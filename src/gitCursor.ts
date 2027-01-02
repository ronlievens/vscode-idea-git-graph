import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { observeGit } from './gitConsoleStore';
import { GitError, startGitStream, budgets, diffLimit, truncatedDiff } from './gitProcess';

type Format = 'line' | 'message' | 'hash' | 'commit' | 'range' | 'files';

/** Keep Git's own traversal frontier, including disconnected tips and merge ordering.
 * A suspended async iterator applies pipe backpressure between pages. */
async function* records(root: string, args: string[], format: Format, signal: AbortSignal) {
  const { child, abort: stop, started } = startGitStream(root, args, { allowUnbounded: true, signal });
  let stderr = '', failure: Error | undefined;
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
  child.on('error', error => { failure = error; });
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  const record = observeGit(child, root, args, stop, started, signal);
  signal.addEventListener('abort', stop, { once: true });
  const delimiter = format === 'hash' || format === 'line' ? '\n' : '\0';
  let width = delimiter === '\n' ? 1 : format === 'message' ? 7 : 6;
  let pending = '', row = '', fields = 0, clipped = false;
  function patch(text: string) {
    if (clipped || Buffer.byteLength(text) <= diffLimit) return text;
    clipped = true;
    const data = Buffer.from(text);
    let end = diffLimit;
    while (end && (data[end] & 192) === 128) end--;
    return data.toString('utf8', 0, end) + truncatedDiff;
  }
  try {
    for await (const chunk of child.stdout!.setEncoding('utf8')) {
      signal.throwIfAborted();
      record(chunk);

      if (clipped && !chunk.includes(delimiter)) continue;
      const parts = (pending + (clipped ? chunk.slice(chunk.indexOf(delimiter)) : chunk)).split(delimiter);
      pending = parts.pop()!;
      for (const part of parts) {
        if (format === 'range' && fields === 0 && !row) { row = '\0'; continue; }
        if (format === 'files' && fields === 0) width = /(?:^| )[RC]\d*$/.test(part.trimStart()) ? 3 : 2;
        row += (format === 'range' && fields === 5 ? patch(part) : part) + delimiter;
        if (Buffer.byteLength(row) > budgets.metadata) throw new GitError(args, null, 'Git record too large');
        if (++fields === width) {
          yield row;
          row = format === 'range' ? '\0' : '';
          fields = 0;
          clipped = false;
        }
      }
      if (format === 'range' && fields === 5) pending = patch(pending);
      if (Buffer.byteLength(pending) > budgets.metadata) throw new GitError(args, null, 'Git field too large');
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
  constructor(private readonly storage?: string) {}

  // Index materialized result pages by repository generation and exact Git
  // predicates, including changed paths. Fixed slots bound disk use to 64 MiB.
  async search(key: unknown, generation: () => Promise<string>, read: () => Promise<string[]>, signal?: AbortSignal) {
    if (!this.storage) return read();
    signal?.throwIfAborted();
    const stamp = await generation();
    const id = createHash('sha256').update(JSON.stringify([key, stamp])).digest('hex');
    const dir = join(this.storage, 'search-v1');
    const path = join(dir, id.slice(0, 2));
    try {
      const page = JSON.parse(await readFile(path, { encoding: 'utf8', signal }));
      signal?.throwIfAborted();
      if (page.id === id && Array.isArray(page.rows) && page.rows.every((row: unknown) => typeof row === 'string')) {
        this.dispose();
        return page.rows as string[];
      }
    } catch { signal?.throwIfAborted(); }
    const rows = await read();
    if (rows.length > 1024 || rows.reduce((n, row) => n + row.length, 0) > 262144) return rows;
    const data = JSON.stringify({ id, rows });
    if (Buffer.byteLength(data) <= 262144 && stamp === await generation()) {
      const tmp = path + '.' + randomUUID();
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(tmp, data, { signal, mode: 0o600, flag: 'wx' });
        signal?.throwIfAborted();
        await rename(tmp, path);
      } catch {
        await unlink(tmp).catch(() => {});
        signal?.throwIfAborted();
      }
    }
    return rows;
  }

  private generation = 0;
  private walk?: { key: string; abort: AbortController; iterator: AsyncGenerator<string>; start: number; rows: string[]; busy: boolean; detach?: () => void };
  dispose() {
    this.generation++;
    const walk = this.walk;
    this.walk = undefined;
    walk?.detach?.();
    walk?.abort.abort();
    void walk?.iterator.return(undefined).catch(() => {});
  }

  async read(root: string, args: string[], format: Format, offset: number, count: number, signal?: AbortSignal, match?: (row: string) => boolean, filterKey?: string) {
    signal?.throwIfAborted();
    const key = JSON.stringify([root, args, format, filterKey]);
    let walk = this.walk;
    if (!walk || walk.busy || walk.key !== key || !offset || offset < walk.start) {
      this.dispose();
      const abort = new AbortController();
      walk = this.walk = { key, abort, iterator: records(root, args, format, abort.signal), start: 0, rows: [], busy: false };
    }
    const request = ++this.generation;
    const cancel = () => { if (this.walk === walk) this.dispose(); };
    walk.detach?.();
    walk.detach = () => signal?.removeEventListener('abort', cancel);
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
        if (item.done) { walk.detach(); break; }
        if (match && !match(item.value)) continue;
        if (walk.start < offset) { walk.start++; continue; }
        walk.rows.push(item.value);
      }
      if (request !== this.generation) throw new DOMException("Superseded", "AbortError");
      return walk.rows.slice(0, take);
    } catch (error) { cancel(); throw error; }
    finally { walk.busy = false; }
  }
}

// A verified object ID is a Git revision cursor. Resolve one bounded ancestry
// window directly instead of counting every descendant from --all.
export function revisionWindow(hash: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw Error('Invalid revision');
  return { revision: hash, limit: Math.min(500, Math.max(1, limit)), signal };
}
