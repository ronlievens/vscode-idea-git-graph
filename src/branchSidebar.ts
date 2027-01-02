import { gitText } from './gitProcess';
import type { Memento } from 'vscode';

export class BranchPins {
  private readonly key: string;
  private readonly names: Set<string>;

  constructor(private readonly state: Memento, root: string) {
    this.key = 'graph.pinnedBranches:' + root;
    this.names = new Set(state.get<string[]>(this.key));
  }

  get priority() {
    return [...this.names].filter(name => name.startsWith('refs/remotes/') && !/[\\*?\[\0\r\n]/.test(name));
  }

  visible(refs: { name: string }[]) {
    if (!this.names.size) return [];
    return refs.filter(ref => this.names.has(ref.name)).map(ref => ref.name);
  }

  update(ref: string, replacement?: string) {
    this.names.delete(ref);
    if (replacement) this.names.add(replacement);
    return this.state.update(this.key, [...this.names]);
  }

  rename(ref: string, replacement: string) {
    if (this.names.has(ref)) return this.update(ref, replacement);
  }
}

export function parseTracking(raw: string) {
  const result = [];
  for (const line of raw.split('\n')) {
    const [ref, upstream, track] = line.split('\0');
    if (!ref || track === undefined) continue;
    const ahead = Number(/ahead (\d+)/.exec(track)?.[1] ?? 0);
    const behind = Number(/behind (\d+)/.exec(track)?.[1] ?? 0);
    result.push({ ref, upstream: upstream || null, ahead, behind, gone: track === '[gone]' });
  }
  return result;
}

// A sidebar refresh replaces this index. Keep only a bounded first-parent prefix.
export function localHistory(root: string, head: string) {
  const known = new Set<string>();
  let cursor = head;
  let pending: Promise<void> | undefined;
  async function find(page: { hash: string }[], signal: AbortSignal) {
    const wanted = new Set(page.map(item => item.hash));
    while (pending) await pending.catch(() => {});
    signal.throwIfAborted();
    const hashes: string[] = [];
    for (const hash of wanted) if (known.has(hash)) { hashes.push(hash); wanted.delete(hash); }
    if (!cursor || !wanted.size) return hashes;
    let tail = '', next = '';
    const prefix: string[] = [];
    pending = gitText(root, ['rev-list', '--first-parent', '--parents', cursor, '--not', '--remotes', '--'], {
      signal, allowUnbounded: true, consume(chunk) {
        const lines = (tail + chunk).split('\n');
        tail = lines.pop()!;
        for (const line of lines) {
          const [id, parent, merge] = line.split(' ');
          if (merge || !parent) return true;
          if (known.size + prefix.length < 4096) prefix.push(id);
          else if (!next) next = id;
          if (wanted.delete(id)) hashes.push(id);
          if (!wanted.size) { next ||= parent; return true; }
        }
        return false;
      }
    }).then(() => {
      signal.throwIfAborted();
      for (const hash of prefix) known.add(hash);
      cursor = next;
    });
    try { await pending; }
    finally { pending = undefined; }
    return hashes;
  }
  return { known, find, get complete() { return !cursor; } };
}

export function trackingTargets(names: unknown[]) {
  return [...new Set(names.filter((name): name is string =>
    typeof name === 'string' && name.startsWith('refs/heads/') && name.length > 11 &&
    !/[\x00-\x20*?[\\]/.test(name)))].slice(0, 32);
}

// Serialize visible batches and discard queued work from superseded snapshots.
export class TrackingQueue {
  private pending = Promise.resolve();

  enqueue(signal: AbortSignal, current: () => boolean, names: unknown[], allowed: Set<string>,
    read: (names: string[]) => Promise<ReturnType<typeof parseTracking>>,
    publish: (counts: ReturnType<typeof parseTracking>) => unknown) {
    const batch = trackingTargets(names.slice(0, 32)).filter(name => allowed.has(name));
    const valid = () => !signal.aborted && current();
    if (!batch.length || !valid()) return this.pending;
    return this.pending = this.pending.then(async () => {
      if (!valid()) return;
      const counts = await read(batch);
      if (valid()) await publish(counts);
    }).catch(error => { if (valid()) console.warn(error); });
  }
}

// Git updates loose refs by atomic rename. A directory timestamp identifies
// the affected subtree. Packed refs and HEAD require a complete refresh.
export function changedNamespaces(paths: string[], before: string, after: string) {
  const old = before.split(','), next = after.split(',');
  const prefixes = new Set<string>();
  for (let i = 0; i < paths.length; i++) {
    if (old[i] === next[i]) continue;
    const match = paths[i].split('\\').join('/').match(/\/(refs\/(?:heads|tags|remotes)(?:\/[^*?\[]+)?)$/);
    if (!match) return undefined;
    prefixes.add(match[1]);
  }
  return [...prefixes];
}
