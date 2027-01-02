import type { CommitDetails, CommitMetadata, GitService } from './gitService';
import { isHash } from './validation';

const detailPageSize = 500;

/** One graph owns this cache. Only immutable revisions can be reused. */
export class CommitDetailsCache {
  private static owners = new Map<CommitDetailsCache, number>();
  private entries = new Map<string, CommitDetails>();
  private files = 0;
  private bytes = 0;
  private sizes = new Map<string, number>();
  private displayed?: { hash: string; compare?: string; detail: CommitDetails };

  display(detail: CommitDetails, compare?: string) {
    if (this.visible) this.displayed = { hash: detail.hash, compare, detail };
  }

  current(hash: string, compare?: string) {
    const page = this.displayed;
    if (page && page.hash === hash && page.compare === compare) return page.detail;
  }

  hide() { this.displayed = undefined; }

  constructor(private readonly git: Pick<GitService, 'repository' | 'commitDetails'>, private readonly maxBytes = 16 * 1024 * 1024) {}

  private visible = true;

  setVisible(visible: boolean) {
    this.visible = visible;
    if (!visible) this.clear();
  }

  clear() {
    this.hide();
    this.evict();
  }

  private evict() {
    CommitDetailsCache.owners.delete(this);
    this.entries = new Map();
    this.files = 0;
    this.bytes = 0;
    this.sizes.clear();
  }

  async load(hash: string, compare?: string, signal?: AbortSignal, onMetadata?: (detail: CommitMetadata) => void) {
    signal?.throwIfAborted();
    const key = this.git.repository + '\0' + hash + ':' + (compare ?? '');
    const entries = this.entries;
    const cached = entries.get(key);
    if (cached && (!onMetadata || cached.diff.files.length <= detailPageSize)) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    const detail = await this.git.commitDetails(hash, { signal, patch: false, refs: false, compare, onMetadata, ...(onMetadata && { fileLimit: detailPageSize, countFiles: true }) });
    signal?.throwIfAborted();
    const count = detail.diff.files.length;
    if (!this.visible || detail.diff.more || entries !== this.entries || !isHash(hash) || (compare && !isHash(compare)) || count > 15_000 || this.entries.has(key)) return detail;
    // Estimate UTF-16 storage without serializing an entire large diff at once.
    let bytes = 2 * (key.length + JSON.stringify({ ...detail, diff: { ...detail.diff, files: [] } }).length);
    for (const file of detail.diff.files) {
      bytes += 96 + 2 * (JSON.stringify(file)?.length ?? 0);
      if (bytes > this.maxBytes) return detail;
    }
    if (bytes > this.maxBytes) return detail;
    this.sizes.set(key, bytes);
    this.bytes += bytes;
    this.entries.set(key, detail);
    this.files += count;
    while (this.entries.size > 50 || this.files > 15_000 || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value!;
      this.files -= this.entries.get(oldest)!.diff.files.length;
      this.bytes -= this.sizes.get(oldest)!;
      this.sizes.delete(oldest);
      this.entries.delete(oldest);
    }
    const owners = CommitDetailsCache.owners;
    owners.delete(this);
    owners.set(this, this.bytes);
    let total = 0;
    for (const size of owners.values()) total += size;
    for (const [owner, size] of owners) {
      if (total <= 48 * 1024 * 1024) break;
      owner.evict();
      total -= size;
    }
    return detail;
  }
}

// Share only immutable commit fields. Git replacement refs can change the
// metadata behind a hash, so compare the parsed values before reusing them.
const metadata = new Map<string, CommitMetadata>();
export function shareMetadata(value: CommitMetadata) {
  const prior = metadata.get(value.hash);
  if (prior && prior.body === value.body && prior.subject === value.subject && prior.email === value.email &&
      prior.author === value.author && prior.date === value.date && prior.parents.join() === value.parents.join() &&
      prior.committer.name === value.committer.name && prior.committer.email === value.committer.email &&
      prior.committer.date === value.committer.date) return prior;
  Object.freeze(value.parents);
  Object.freeze(value.committer);
  Object.freeze(value);
  if (value.body.length + value.subject.length <= 4096 && JSON.stringify(value).length <= 8192) {
    if (metadata.size >= 256) metadata.delete(metadata.keys().next().value!);
    metadata.set(value.hash, value);
  }
  return value;
}
