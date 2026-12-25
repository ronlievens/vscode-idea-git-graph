import type { CommitDetails, GitService } from './gitService';
import { isHash } from './validation';

/** One graph owns this cache. Only immutable revisions can be reused. */
export class CommitDetailsCache {
  private entries = new Map<string, CommitDetails>();
  private files = 0;

  constructor(private readonly git: Pick<GitService, 'repository' | 'commitDetails'>) {}

  clear() {
    this.entries.clear();
    this.files = 0;
  }

  async load(hash: string, compare?: string, signal?: AbortSignal, debounce = false) {
    signal?.throwIfAborted();
    const key = this.git.repository + '\0' + hash + ':' + (compare ?? '');
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    if (debounce) {
      await new Promise(resolve => setTimeout(resolve, 12));
      signal?.throwIfAborted();
    }
    const detail = await this.git.commitDetails(hash, false, { signal, patch: false, refs: false, compare });
    signal?.throwIfAborted();
    const count = detail.diff.files.length;
    if (!isHash(hash) || (compare && !isHash(compare)) || count > 15_000 || this.entries.has(key)) return detail;
    this.entries.set(key, detail);
    this.files += count;
    while (this.entries.size > 50 || this.files > 15_000) {
      const oldest = this.entries.keys().next().value!;
      this.files -= this.entries.get(oldest)!.diff.files.length;
      this.entries.delete(oldest);
    }
    return detail;
  }
}
