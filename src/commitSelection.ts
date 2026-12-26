import { GitError, gitText } from './gitProcess';
import { t } from './l10n';
import { Lines, trackEdits } from './commitRanges';
import { isHash } from './validation';

/** Consume rev-list --first-parent --parents. Never throw from a stdout callback.
 * Stop on the oldest selected commit, including its parent in the same record. */
export function firstParentScan(selected: string[]) {
  const wanted = new Set(selected);
  const hits: string[] = [];
  let tail = '', count = 0, parent = '', merge = false, first = -1;
  return {
    consume(chunk: string) {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop()!;
      for (const line of lines) {
        const [hash, base, second] = line.split(' ');
        if (second) { merge = true; return true; }
        count++;
        if (!wanted.delete(hash)) continue;
        if (first < 0) first = count;
        hits.push(hash);
        if (!wanted.size) { parent = base; return true; }
      }
      return false;
    },
    result(consecutive: boolean) {
      if (merge) throw new Error(t('Merge commits are not supported'));
      if (wanted.size || (consecutive && count - first + 1 !== hits.length))
        throw new Error(t('Commits must be on the current HEAD history, consecutive for squash'));
      if (!parent) throw new Error(t('Selecting the root commit is not supported'));
      return { hits, count, parent };
    }
  };
}

/** Order only the supplied commits, even when their timestamps are skewed.
 * Direct parents need no additional Git calls. Gaps require ancestry checks. */
export async function linearSelection(root: string, hashes: string[]) {
  const raw = await gitText(root, ['rev-list', '--no-walk=unsorted', '--parents', ...hashes, '--']);
  const parents = new Map<string, string>();
  for (const line of raw.trim().split('\n')) {
    const [hash, parent, second] = line.split(' ');
    if (second) throw new Error(t('Merge commits are not supported'));
    parents.set(hash, parent);
  }
  async function ancestor(a: string, b: string) {
    if (parents.get(b) === a) return true;
    if (parents.get(a) === b) return false;
    try { await gitText(root, ['merge-base', '--is-ancestor', a, b]); return true; }
    catch (error) {
      if (error instanceof GitError && error.code === 1) return false;
      throw error;
    }
  }
  const ordered: string[] = [];
  for (const hash of parents.keys()) {
    const last = ordered[ordered.length - 1];
    if (!last || parents.get(hash) === last) { ordered.push(hash); continue; }
    if (parents.get(ordered[0]) === hash) { ordered.unshift(hash); continue; }
    let low = 0, high = ordered.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (await ancestor(ordered[mid], hash)) low = mid + 1;
      else high = mid;
    }
    if (low < ordered.length && !await ancestor(hash, ordered[low]))
      throw new Error(t('Commits must form a linear ancestor chain'));
    ordered.splice(low, 0, hash);
  }
  return ordered;
}


function parsePatch(raw: string) {
  const boundary = raw.indexOf('\0\0');
  if (boundary < 0 && raw) throw new Error(t('Incomplete Git patch'));
  const fields = raw.slice(0, boundary).split('\0');
  const patch = raw.slice(boundary + 2);
  const sections = patch.split(/^diff --git /m).slice(1);
  const files = sections.map((section, i) => ({
    path: fields[2*i+1], status: fields[2*i].slice(-1), section
  }));
  return { patch, files };
}

/** Input is graph order (newest first). Only collapse a proven first-parent chain. */
export async function selectionDiff(root: string, hashes: string[], signal: AbortSignal) {
  if (hashes.length < 2 || !hashes.every(isHash)) throw new Error(t('Expected full commit hashes'));
  let remaining = 8 * 1024 * 1024;
  const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--raw', '-z', '-p'];
  async function read(args: string[], input?: string) {
    let truncated = false;
    const raw = await gitText(root, args, { signal, input, maxBytes: remaining, onTruncate: () => { truncated = true; } });
    remaining -= Buffer.byteLength(raw);
    if (truncated || remaining < 0) throw new Error(t('Selection too large. Select fewer commits.'));
    return raw;
  }
  // Three NULs distinguish commit headers from the double NUL before a patch.
  const raw = await read(['log', '--no-walk=unsorted', '--no-show-signature',
    '--format=%x00%x00%x00%H%x00%P', '--root', '--diff-merges=first-parent', ...flags,
    '-U0', '--stdin', '--'], hashes.join('\n') + '\n');
  const commits = raw.split(/\0\0\0(?=[a-f0-9]{40,64}\0)/).slice(1).map(record => {
    const start = record.indexOf('\0');
    const end = record.indexOf('\0', start + 1);
    return { hash: record.slice(0, start), parent: record.slice(start + 1, end).split(' ')[0],
      ...parsePatch(record.slice(end + 1).replace(/^\n/, '')) };
  });
  if (commits.length !== hashes.length) throw new Error(t('Incomplete Git patch'));
  const byHash = new Map(commits.map(c => [c.hash, c]));
  const parents = new Set(commits.map(c => c.parent));
  const chain = [];
  for (let c = commits.find(c => !parents.has(c.hash)); c; c = byHash.get(c.parent)) chain.push(c);
  const linear = chain.length === commits.length;
  const paths = new Map<string, string>();
  const touched = new Map<string, Lines[]>();
  const overlaps = new Set<string>();
  const ordered = (linear ? chain : commits).reverse();
  for (const commit of ordered) {
    for (const {path, status, section} of commit.files) {
      const result = trackEdits(touched.get(path) ?? [], section);
      if (result.overlap) overlaps.add(path);
      touched.set(path, result.lines);
      paths.set(path, paths.has(path) && paths.get(path) !== status ? '±' : status);
    }
  }
  const oldest = ordered[0], newest = ordered[ordered.length-1];
  let patch;
  if (linear) {
    const base = oldest.parent || (await gitText(root, ['hash-object', '-t', 'tree', '--stdin'], {signal, input: ''})).trim();
    const diff = parsePatch(await read(['diff', ...flags, base, newest.hash, '--']));
    patch = diff.patch;
    paths.clear();
    for (const file of diff.files) paths.set(file.path, file.status);
  } else patch = ordered.map(c => c.hash + '\n' + c.patch).join('\n');
  return { range: linear ? oldest.hash.slice(0, 10) + (oldest.parent ? '^' : '') + '..' + newest.hash.slice(0, 10)
      : t('Selected patches') + ' · ' + hashes.length,
    patch, overlaps: [...overlaps], files: Array.from(paths, ([path, status]) => ({path, status})) };
}
