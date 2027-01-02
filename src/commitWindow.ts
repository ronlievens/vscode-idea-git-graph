import { PageWorker } from './pageWorker';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const prefix = 'idea-graph-window-';
const quota = 512 * 1024 * 1024;
const lru = new Map<string, number>();
let used = 0;
const memory = new Map<string[], () => void>();
function release(page: string[]) {
  memory.get(page)?.();
  memory.delete(page);
}
let queue = Promise.resolve();

async function cleanup() {
  for (const name of await readdir(tmpdir())) {
    const match = /^idea-graph-window-(\d+)-[A-Za-z0-9]{6}$/.exec(name);
    if (!match) continue;
    try { process.kill(Number(match[1]), 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH')
        await rm(join(tmpdir(), name), { recursive: true, force: true });
    }
  }
}

function exclusive<T>(action: () => Promise<T>) {
  const operation = queue.then(action);
  queue = operation.then(() => {}, () => {});
  return operation;
}

async function discard(path: string) {
  await rm(path, { force: true });
  used -= lru.get(path) ?? 0;
  lru.delete(path);
}

const startup = cleanup().catch(() => {});

// Logical pages retain a fixed row count for the webview slide protocol.
// A page can occupy multiple independently byte-limited files.
export class CommitWindow<T extends { hash: string }> {
  private pinned = 0;
  private prefetchedBytes = 0;
  // Leave room for details, ref indexes, worker messages and the current page.
  private readonly rowBudget = 96 << 20;

  // Active rows are pinned while the host and renderer both display them.
  // Reserve space for both copies and their decoded strings.
  async reserve(rows: T[], signal: AbortSignal) {
    const bytes = rows.length < 32 ? 4 * Buffer.byteLength(JSON.stringify(rows)) : await this.codec.convert<number>({ measure: rows }, signal);
    await exclusive(async () => {
      signal.throwIfAborted();
      if (bytes > this.rowBudget) throw new RangeError('Active graph exceeds row budget');
      if (bytes + this.prefetchedBytes > this.rowBudget)
        for (const page of this.prefetch.keys()) release(page);
      const delta = bytes - this.pinned;
      while (memory.size && used + delta > quota) release(memory.keys().next().value!);
      while (used + delta > quota) {
        const path = lru.keys().next().value;
        if (!path) throw Error('Active graph exceeds cache quota');
        await discard(path);
      }
      used += delta;
      this.pinned = bytes;
    });
  }

  private codec = new PageWorker();
  private folder?: Promise<string>;
  private before: string[][] = [];
  private after: string[][] = [];
  private prefetch = new Map<string[], Promise<T[] | undefined>>();
  private serial = 0;
  more = false;
  constructor(readonly block = 2048, readonly capacity = 5 * block, readonly maxBytes = 2 << 20) {
    if (!Number.isInteger(block) || block < 1 || block > 2048 || !Number.isSafeInteger(capacity) || capacity < block ||
        !Number.isSafeInteger(maxBytes) || maxBytes < 2 || maxBytes > (2 << 20))
      throw new RangeError('Invalid commit window limits');
  }
  get offset() { return this.before.length * this.block; }
  get hasNext() { return this.after.length > 0; }

  layout(commits: T[], collapse: boolean, signal: AbortSignal) {
    return this.codec.convert({ commits, collapse }, signal);
  }

  private async save(rows: T[], signal: AbortSignal) {
    await startup;
    signal.throwIfAborted();
    this.folder ??= mkdtemp(join(tmpdir(), prefix + process.pid + '-'));
    const dir = await this.folder;
    const paths: string[] = [];
    let data = '[', size = 2;
    const flush = async () => {
      const path = join(dir, String(this.serial++));
      await exclusive(async () => {
        signal.throwIfAborted();
        while (memory.size && used + size > quota) release(memory.keys().next().value!);
        while (used + size > quota) {
          const oldest = lru.keys().next().value;
          if (!oldest || paths.includes(oldest)) throw new Error('Commit page exceeds disk quota');
          await discard(oldest);
        }
        paths.push(path);
        await writeFile(path, data + ']', { signal });
        lru.set(path, size);
        used += size;
      });
      data = '[';
      size = 2;
    };
    try {
      for (const json of await this.codec.convert<string[]>(rows, signal)) {
        signal.throwIfAborted();
        const bytes = Buffer.byteLength(json);
        if (bytes + 2 > this.maxBytes) throw new RangeError('Commit exceeds disk block budget');
        if (size + bytes + Number(size > 2) > this.maxBytes) await flush();
        data += (size > 2 ? ',' : '') + json;
        size += bytes + Number(size > 2);
      }
      await flush();
      signal.throwIfAborted();
      return paths;
    } catch (error) {
      await exclusive(async () => { for (const path of paths) await discard(path); });
      throw error;
    }
  }

  private read(paths: string[], signal?: AbortSignal) {
    return exclusive(async () => {
      const rows: T[] = [];
      for (const path of paths) {
        const size = lru.get(path);
        if (!size) throw new Error('History cache expired. Refresh the graph.');
        lru.delete(path);
        lru.set(path, size);
        rows.push(...await this.codec.convert<T[]>(await readFile(path, 'utf8'), signal));
      }
      return rows;
    });
  }

  private visible = true;
  get prefetchedPages() { return this.prefetch.size; }

  setVisible(visible: boolean) {
    if (this.visible === visible) return;
    this.visible = visible;
    this.warm(false);
  }

  private warm(backwards: boolean) {
    for (const page of this.prefetch.keys()) release(page);
    if (!this.visible) return;
    for (const stack of backwards ? [this.before, this.after] : [this.after, this.before]) {
      const paths = stack[stack.length - 1];
      if (!paths) continue;
      const bytes = 4 * paths.reduce((sum, path) => sum + (lru.get(path) ?? 0), 0);
      while (memory.size && used + bytes > quota) release(memory.keys().next().value!);
      if (!bytes || used + bytes > quota || this.pinned + this.prefetchedBytes + bytes > this.rowBudget) continue;
      this.prefetchedBytes += bytes;
      used += bytes;
      memory.set(paths, () => { used -= bytes; this.prefetchedBytes -= bytes; this.prefetch.delete(paths); });
      this.prefetch.set(paths, this.read(paths).catch(() => undefined));
    }
  }

  async trim(rows: T[], signal: AbortSignal) {
    const previous = this.before.length;
    while (rows.length > this.capacity) {
      this.before.push(await this.save(rows.slice(0, this.block), signal));
      rows.splice(0, this.block);
    }
    if (previous !== this.before.length) this.warm(false);
  }

  async shift(rows: T[], backwards: boolean, signal: AbortSignal) {
    const [from, to] = backwards ? [this.before, this.after] : [this.after, this.before];
    const page = from[from.length - 1];
    if (!page) return rows;
    signal.throwIfAborted();
    const loaded = await this.prefetch.get(page) ?? await this.read(page, signal);
    const evicted = backwards ? rows.slice(-this.block) : rows.slice(0, this.block);
    to.push(await this.save(evicted, signal));
    from.pop();
    void exclusive(async () => { for (const path of page) await discard(path); }).catch(() => {});
    this.warm(backwards);
    return backwards ? loaded.concat(rows.slice(0, -this.block)) : rows.slice(this.block).concat(loaded);
  }

  dispose() {
    used -= this.pinned;
    this.pinned = 0;
    this.codec.dispose();
    for (const page of this.prefetch.keys()) release(page);
    const folder = this.folder;
    if (folder) void exclusive(async () => {
      const dir = await folder;
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      for (const [path, size] of lru) if (dirname(path) === dir) {
        used -= size;
        lru.delete(path);
      }
    }).catch(() => {});
  }
}
