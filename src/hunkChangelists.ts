import { createHash } from 'node:crypto';
import { Hunk, readPatch, selectedPatch } from './hunks';
import { t } from './l10n';

interface Mark { unique: boolean; hash: string; context: string; start: number; line: number; owner: string }
interface Split { marks: Mark[]; counts: [string, number][]; total: number; review: boolean }
export interface PartialFile { staged: boolean; working?: string[]; indexReverse?: string[]; patches: string[]; reverse: string[] }

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const warning = () => t('Unassigned / needs review');
function scan(hunks: Hunk[], owner: string, previous: Mark[]) {
  const candidates = new Map<string, Mark[]>();
  const positions = new Map<string, Mark | undefined>();
  const groups = hunks.map(hunk => {
    const context = digest(JSON.stringify(hunk.lines));
    return hunk.lines.flatMap((text, line) => {
      if (text.startsWith(' ')) return [];
      const mark = { unique: true, hash: digest(text), context, start: hunk.oldStart, line, owner };
      const bucket = candidates.get(mark.hash) ?? [];
      if (bucket.length) mark.unique = bucket[0].unique = false;
      const key = context + ':' + line;
      positions.set(key, positions.has(key) ? undefined : mark);
      bucket.push(mark);
      candidates.set(mark.hash, bucket);
      return [mark];
    });
  });
  const used = new Set<Mark>();
  let review = false;
  for (const old of previous) {
    const bucket = candidates.get(old.hash) ?? [];
    // A changed context is only safe if the line was unique in both diffs.
    const exact = positions.get(old.context + ':' + old.line);
    const match = exact ?? (old.unique && bucket.length === 1 ? bucket[0] : undefined);
    if (!match || used.has(match)) review = true;
    else { match.owner = old.owner; used.add(match); }
  }
  return { groups, review };
}

export class HunkChangelists {
  entries = new Map<string, Split>();

  badges(path: string, fallback: string) {
    const split = this.entries.get(path);
    if (!split) return [{ listId: fallback, hunkBadge: '' }];
    return split.counts.map(([listId, count]) => ({ listId,
      hunkBadge: split.review ? warning() : t('{0}/{1} hunks', count, split.total) }));
  }

  inspect(path: string, hunks: Hunk[], fallback: string, move?: { index: number; lines?: number[]; owner: string }) {
    const previous = this.entries.get(path);
    const result = scan(hunks, fallback, previous?.marks ?? []);
    if (result.review) {
      if (previous) previous.review = true;
      if (move) throw new Error(t('Move the whole file to a changelist to reset unmatched lines.'));
      return result;
    }
    if (move) {
      const selected = move.lines && new Set(move.lines);
      for (const mark of result.groups[move.index]) if (!selected || selected.has(mark.line)) mark.owner = move.owner;
    }
    const marks = result.groups.flat().filter(mark => mark.owner !== fallback);
    if (!marks.length) this.entries.delete(path);
    else {
      const counts = new Map<string, number>();
      for (const group of result.groups) for (const id of new Set(group.map(mark => mark.owner)))
        counts.set(id, (counts.get(id) ?? 0) + 1);
      this.entries.set(path, { marks, counts: [...counts], total: hunks.length, review: false });
    }
    return result;
  }

  async prepare(root: string, paths: string[], id: string, owner: (path: string) => string, signal: AbortSignal) {
    const files = new Map<string, PartialFile>();
    for (const path of paths) {
      const entry = this.entries.get(path);
      if (!entry) continue;
      const index = await readPatch(root, path, true, signal);
      const work = await readPatch(root, path, false, signal);
      const staged = !!index.hunks.length;
      const { groups, review } = this.inspect(path, [...index.hunks, ...work.hunks], owner(path));
      if (review) throw new Error(path + ' — ' + warning());
      const build = (side: typeof index, reverse: boolean) => side.hunks.flatMap((_, i) => {
        const group = groups[i + (side === work ? index.hunks.length : 0)];
        const lines = group.filter(mark => mark.owner === id).map(mark => mark.line);
        return lines.length ? [selectedPatch(side.raw, path, i, lines, reverse)] : [];
      }).reverse();
      const cached = build(index, false), working = build(work, false);
      const patches = [...cached, ...working];
      if (!patches.length) throw new Error(path + ' — ' + warning());
      const indexReverse = build(index, true);
      files.set(path, { staged, patches, reverse: [...build(work, true), ...indexReverse],
        ...(staged && work.hunks.length ? { working, indexReverse } : {}) });
    }
    return files;
  }
}
