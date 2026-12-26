import { diffLimit, gitText } from './gitProcess';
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
  return [...raw.split('\n', 4).slice(2), '@@ -' + range(oldCount) + ' +' + range(newCount) + ' @@', ...body, ''].join('\n');
}

export function readRawPatch(root: string, path: string, staged: boolean, signal: AbortSignal, indexFile?: string) {
  if (!isRepositoryPath(path)) invalid();
  return gitText(root, ['-c', 'core.quotePath=false', 'diff', ...(staged ? ['--cached'] : []),
    '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/',
    '--diff-filter=M', '-U3', '--', path], { signal, maxBytes: diffLimit, env: { LC_ALL: 'C', ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}) } });
}

export async function readPatch(root: string, path: string, staged: boolean, signal: AbortSignal) {
  const raw = await readRawPatch(root, path, staged, signal);
  return { raw, hunks: parseHunks(raw, path) };
}

// Unchanged gaps have identical content on both sides. Use the preimage
// for local diffs so Git's clean filters and newline conversion match.
export async function contextLines(root: string, path: string, revision: string, signal: AbortSignal) {
  if (!isRepositoryPath(path) || !/^(?:HEAD|[a-f0-9]{40}|[a-f0-9]{64})?$/.test(revision)) invalid();
  const value = await gitText(root, ['show', revision + ':' + path], { signal, maxBytes: diffLimit });
  if (Buffer.byteLength(value) > diffLimit || /[\0\uFFFD]/.test(value)) invalid();
  const rows = value.split('\n');
  if (!rows[rows.length - 1]) rows.pop();
  return rows;
}

export function editPatch(raw: string, path: string, index: number, line: number | undefined, text: string, blob: string) {
  const hunk = parseHunks(raw, path)[index];
  if (!hunk || /[\0\r\uFFFD]/.test(text) || /[\0\uFFFD]/.test(blob) ||
      Buffer.byteLength(text) > diffLimit || Buffer.byteLength(blob) > diffLimit ||
      (line !== undefined && (!Number.isInteger(line) || hunk.lines[line]?.[0] !== '+'))) invalid();
  const split = (value: string) => value.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const original = split(blob);
  const post = hunk.lines.filter(row => row[0] !== '-');
  const start = post.length ? hunk.newStart - 1 : hunk.newStart;
  const expected = post.map(row => row.slice(1).split('\n')[0] + (row.includes('\n') ? '' : '\n'));
  if (start > original.length || expected.some((row, i) => original[start + i] !== row)) invalid();
  const offset = line === undefined ? start : start + hunk.lines.slice(0, line).filter(row => row[0] !== '-').length;
  const end = offset + (line === undefined ? post.length : 1);
  const eol = (original[offset] ?? original[offset - 1])?.endsWith('\r\n') ? '\r\n' : '\n';
  const replacement = split(text.replace(/\n/g, eol));
  if (end < original.length && replacement.length && !text.endsWith('\n')) replacement[replacement.length - 1] += eol;
  if (original.slice(offset, end).join('') === replacement.join('')) return '';
  const encode = (prefix: string, rows: string[]) => rows.map(row =>
    prefix + row + (row.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('');
  // Anchor both ends of the index blob, including repeated identical hunks.
  const length = original.length - (end - offset) + replacement.length;
  return '--- a/' + path + '\n+++ b/' + path + '\n@@ -' + (original.length ? 1 : 0) + ',' + original.length +
    ' +' + (length ? 1 : 0) + ',' + length + ' @@\n' +
    encode(' ', original.slice(0, offset)) + encode('-', original.slice(offset, end)) +
    encode('+', replacement) + encode(' ', original.slice(end));
}
