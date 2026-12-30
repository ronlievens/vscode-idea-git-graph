import { gitText } from './gitProcess';

function top(counts: Map<string, number>) {
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5);
}

async function aggregate(root: string, hash: string, path: string, signal: AbortSignal) {
  const months = new Map<string, { month: string; commits: number; added: number; deleted: number; authors: Map<string, number> }>();
  const authors = new Map<string, number>();
  let renamePaths = 0;
  let tail = '', bucket: ReturnType<typeof months.get>;
  // NUL records keep tabs and newlines in filenames out of the header parser.
  await gitText(root, ['log', '--no-show-signature', '--no-ext-diff', '--no-textconv', '--find-renames', '-l1000',
    '--numstat', '-z', '--format=%x00%ct|%an', hash, '--', ...(path ? [path] : [])], {
    signal, allowUnbounded: true, consume(chunk) {
      const records = (tail + chunk).split('\0');
      tail = records.pop()!;
      for (const record of records) {
        if (renamePaths) { renamePaths--; continue; }
        if (/^\n?(?:\d+|-)\t(?:\d+|-)\t$/.test(record)) renamePaths = 2;
        const header = /^(\d+)\|(.*)$/.exec(record);
        if (header) {
          const date = new Date(Number(header[1]) * 1000);
          const month = date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0');
          bucket = months.get(month) ?? { month, commits: 0, added: 0, deleted: 0, authors: new Map() };
          months.set(month, bucket);
          bucket.commits++;
          for (const counts of [authors, bucket.authors]) counts.set(header[2], (counts.get(header[2]) ?? 0) + 1);
        } else if (bucket) {
          const stat = /^\n?(\d+)\t(\d+)\t/.exec(record);
          if (stat) { bucket.added += Number(stat[1]); bucket.deleted += Number(stat[2]); }
        }
      }
      return false;
    }
  });
  return { authors: top(authors), months: [...months.values()].sort((a, b) => a.month.localeCompare(b.month))
    .map(item => ({ ...item, authors: top(item.authors) })) };
}

const cache = new Map<string, Awaited<ReturnType<typeof aggregate>>>();
export async function historyStats(root: string, hash: string, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const key = JSON.stringify([root, hash, path]);
  const result = cache.get(key) ?? await aggregate(root, hash, path, signal);
  signal.throwIfAborted();
  cache.delete(key);
  cache.set(key, result);
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  return result;
}
