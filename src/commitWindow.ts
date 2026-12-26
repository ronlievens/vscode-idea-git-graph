import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/** The active slice stays in memory. Fixed-size blocks on either side are private
 * to this panel/query. No per-commit index survives eviction. */
export class CommitWindow<T extends { hash: string }> {
  private folder?: Promise<string>;
  private before = 0;
  private after = 0;
  more = false;
  constructor(readonly block = 2048, readonly capacity = 5 * block) {}
  get offset() { return this.before * this.block; }
  get hasNext() { return this.after > 0; }

  private async path(side: string, index: number) {
    this.folder ??= mkdtemp(join(tmpdir(), 'idea-graph-'));
    return join(await this.folder, side + index);
  }

  async trim(rows: T[], signal: AbortSignal) {
    while (rows.length > this.capacity) {
      signal.throwIfAborted();
      await writeFile(await this.path('before', this.before), JSON.stringify(rows.slice(0, this.block)), { signal });
      signal.throwIfAborted();
      this.before++;
      rows.splice(0, this.block);
    }
  }

  async shift(rows: T[], backwards: boolean, signal: AbortSignal) {
    if (!(backwards ? this.before : this.after)) return rows;
    const source = backwards ? await this.path('before', this.before - 1) : await this.path('after', this.after - 1);
    const target = backwards ? await this.path('after', this.after) : await this.path('before', this.before);
    const loaded: T[] = JSON.parse(await readFile(source, { encoding: 'utf8', signal }));
    const evicted = backwards ? rows.slice(-this.block) : rows.slice(0, this.block);
    await writeFile(target, JSON.stringify(evicted), { signal });
    signal.throwIfAborted();
    this.before += backwards ? -1 : 1;
    this.after += backwards ? 1 : -1;
    return backwards ? loaded.concat(rows.slice(0, -this.block)) : rows.slice(this.block).concat(loaded);
  }

  dispose() {
    if (this.folder) void this.folder.then(dir => rm(dir, { recursive: true, force: true, maxRetries: 3 })).catch(() => {});
  }
}
