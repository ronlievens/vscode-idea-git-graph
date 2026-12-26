import { gitText } from './gitProcess';
import { isHash } from './validation';

export function parseCherry(raw: string) {
  return raw.split('\n').filter(line => line.startsWith('- ') && isHash(line.slice(2))).map(line => line.slice(2));
}

export class CherryCache {
  private entries = new Map<string, string[]>();

  async applied(root: string, head: string, tip: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (head === tip || !isHash(head) || !isHash(tip)) return [];
    const key = head + ':' + tip;
    const matches = this.entries.get(key) ?? parseCherry(await gitText(root, ['cherry', head, tip], { signal }));
    signal.throwIfAborted();
    this.entries.delete(key);
    this.entries.set(key, matches);
    if (this.entries.size > 8) this.entries.delete(this.entries.keys().next().value!);
    return matches;
  }
}
