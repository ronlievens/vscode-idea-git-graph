import { gitText } from './gitProcess';
import { t } from './l10n';
import { isRepositoryPath } from './validation';

export interface Hunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: string[];
}

function invalid(): never {
  throw new Error(t('Expected a complete text diff for one modified file.'));
}

export function parseHunks(raw: string, path: string): Hunk[] {
  if (!raw) return [];
  if (!isRepositoryPath(path) || /["\r\n\t]/.test(path) || /[\0\uFFFD]/.test(raw) || !raw.endsWith('\n')) invalid();
  const lines = raw.slice(0, -1).split('\n');
  if (lines[0] !== 'diff --git a/' + path + ' b/' + path ||
      !/^index [a-f0-9]+\.\.[a-f0-9]+ 100(644|755)$/.test(lines[1]) ||
      lines[2]?.replace(/\t$/, '') !== '--- a/' + path || lines[3]?.replace(/\t$/, '') !== '+++ b/' + path) invalid();
  const hunks: Hunk[] = [];
  let i = 4;
  while (i < lines.length) {
    const header = lines[i++];
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
    if (!match) invalid();
    const body: string[] = [];
    let oldCount = 0, newCount = 0;
    while (i < lines.length && !lines[i].startsWith('@@ ')) {
      const line = lines[i++];
      if (!/^[ +\-]/.test(line)) invalid();
      if (line[0] !== '+') oldCount++;
      if (line[0] !== '-') newCount++;
      const marker = lines[i] === '\\ No newline at end of file' ? '\n' + lines[i++] : '';
      body.push(line + marker);
    }
    const oldStart = Number(match[1]), newStart = Number(match[3]);
    if (oldCount !== Number(match[2] ?? 1) || newCount !== Number(match[4] ?? 1) ||
        !Number.isSafeInteger(oldStart) || !Number.isSafeInteger(newStart) ||
        (!oldStart && oldCount) || (!newStart && newCount) || !body.some(line => line[0] !== ' ')) invalid();
    hunks.push({ header, oldStart, newStart, lines: body });
  }
  if (!hunks.length) invalid();
  return hunks;
}

export function selectedPatch(raw: string, path: string, index: number, selected: number[] | undefined, reverse: boolean) {
  const hunk = parseHunks(raw, path)[index];
  if (!hunk) invalid();
  return renderHunk(raw.split('\n', 4).slice(2), hunk, selected, reverse);
}

function renderHunk(headers: string[], hunk: Hunk, selected: number[] | undefined, reverse: boolean) {
  const keep = selected && new Set(selected);
  if (selected && (!selected.length || selected.some(i => !Number.isInteger(i) || !/^[+-]/.test(hunk.lines[i] ?? ''))))
    throw new Error(t('Select at least one changed line.'));
  const body: string[] = [];
  hunk.lines.forEach((line, i) => {
    if (!keep || keep.has(i) || line[0] === ' ') body.push(line);
    else if (line[0] === (reverse ? '+' : '-')) body.push(' ' + line.slice(1));
  });
  // A retained final line needs a terminator if the selection appends more text.
  // Keep the original marker on the source side for git apply's context check.
  const source = reverse ? '+' : '-';
  let moreText = false;
  for (let i = body.length - 1; i >= 0; i--) {
    const line = body[i];
    if (line[0] === source) continue;
    const marker = line.indexOf('\n');
    if (moreText && marker >= 0) {
      const content = line.slice(1, marker);
      if (line[0] === ' ') {
        const original = source + line.slice(1);
        body.splice(i, 1, ...(reverse ? ['-' + content, original] : [original, '+' + content]));
      } else body[i] = line.slice(0, marker);
    }
    moreText = true;
  }
  const oldCount = body.filter(line => line[0] !== '+').length;
  const newCount = body.filter(line => line[0] !== '-').length;
  // Only this hunk is applied. Anchor both sides to the unchanged source file.
  const start = Math.max(1, reverse ? hunk.newStart : hunk.oldStart);
  const range = (count: number) => (count ? start : start - 1) + ',' + count;
  return [...headers, '@@ -' + range(oldCount) + ' +' + range(newCount) + ' @@', ...body, ''].join('\n');
}

export function readRawPatch(root: string, path: string, staged: boolean, signal: AbortSignal) {
  if (!isRepositoryPath(path)) invalid();
  return gitText(root, ['-c', 'core.quotePath=false', 'diff', ...(staged ? ['--cached'] : []),
    '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/',
    '--diff-filter=M', '-U3', '--', path], { signal, category: 'blob', env: { LC_ALL: 'C' } });
}

export async function readPatch(root: string, path: string, staged: boolean, signal: AbortSignal) {
  const raw = await readRawPatch(root, path, staged, signal);
  return { raw, hunks: parseHunks(raw, path) };
}

// Unchanged gaps have identical content on both sides. Use the preimage
// for local diffs so Git's clean filters and newline conversion match.
export async function contextLines(root: string, path: string, revision: string, signal: AbortSignal,
  offset: unknown, count: unknown) {
  if (typeof offset !== 'number' || typeof count !== 'number') invalid();
  let from = offset;
  if (!isRepositoryPath(path) || !/^(?:HEAD|[a-f0-9]{40}|[a-f0-9]{64})?$/.test(revision) ||
      !Number.isSafeInteger(from) || from < 0 || !Number.isInteger(count) || count < 1 || count > 20) invalid();
  const rows: string[] = [];
  let tail = '', bytes = 0;
  await gitText(root, ['cat-file', 'blob', revision + ':' + path], { signal, allowUnbounded: true, consume(chunk) {
    let pos = 0;
    while (pos < chunk.length) {
      const newline = chunk.indexOf('\n', pos);
      if (!from) {
        const part = chunk.slice(pos, newline < 0 ? undefined : newline);
        bytes += Buffer.byteLength(part);
        if (bytes > 256 * 1024) return true;
        tail += part;
        if (newline >= 0) {
          rows.push(tail);
          tail = '';
          if (rows.length === count) return true;
        }
      } else if (newline >= 0) from--;
      if (newline < 0) break;
      pos = newline + 1;
    }
    return false;
  } });
  if (tail) rows.push(tail);
  if (bytes > 256 * 1024 || rows.some(row => /[\0\uFFFD]/.test(row))) invalid();
  return rows;
}

export function changedLines(hunk: Hunk) {
  let old = hunk.oldStart, next = hunk.newStart;
  return hunk.lines.flatMap((line, index) => {
    const before = old, after = next;
    if (!line.startsWith('+')) old++;
    if (!line.startsWith('-')) next++;
    return /^[+-]/.test(line) ? [{ index, label: line.split('\n', 1)[0],
      description: String(line.startsWith('+') ? after : before) }] : [];
  });
}

// Editor ranges are one-based and inclusive on the modified side. Pair
// replacement lines by position, anchoring pure deletions to the next line.
export function rangePatch(raw: string, path: string, ranges: [number, number][], reverse: boolean) {
  const parts: string[] = [];
  for (const hunk of parseHunks(raw, path)) {
    let line = Math.max(1, hunk.newStart);
    const selected: number[] = [];
    const paired: string[] = [];
    for (let i = 0; i < hunk.lines.length;) {
      if (hunk.lines[i][0] === ' ') { paired.push(hunk.lines[i++]); line++; continue; }
      const start = i;
      while (hunk.lines[i]?.startsWith('-')) i++;
      const added = i;
      while (hunk.lines[i]?.startsWith('+')) i++;
      for (let n = 0; n < Math.max(added - start, i - added); n++) {
        const row = line + Math.min(n, Math.max(0, i - added - 1));
        const include = ranges.some(([from, to]) => row >= from && row <= to);
        for (const index of [start + n < added ? start + n : -1, added + n < i ? added + n : -1]) {
          if (index < 0) continue;
          if (include) selected.push(paired.length);
          paired.push(hunk.lines[index]);
        }
      }
      line += i - added;
    }
    if (selected.length) parts.push(renderHunk(parts.length ? [] : raw.split('\n', 4).slice(2), { ...hunk, lines: paired }, selected, reverse));
  }
  if (!parts.length) throw new Error(t('Select at least one changed line.'));
  return parts.join('');
}

export function composePatch(items: { raw: string; path: string; index: number; staged: boolean }[]) {
  const parts: string[] = [];
  let bytes = 0;
  for (const item of [...items].sort((a,b) => Number(b.staged) - Number(a.staged) ||
      a.path.localeCompare(b.path) || b.index - a.index)) {
    const part = selectedPatch(item.raw, item.path, item.index, undefined, false);
    bytes += Buffer.byteLength(part);
    if (bytes > 32 << 20) throw new RangeError('Patch exceeds 32 MiB');
    parts.push(part);
  }
  return parts.join('');
}
