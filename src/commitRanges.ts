import type { Range } from 'vscode';

export type Mode = 'off' | 'warn' | 'block';
export type Lines = { start: number; end: number }; // zero-based, end exclusive

export function decision(results: Mode[]) {
  return results.includes('block') ? 'block' : results.includes('warn') ? 'warn' : 'pass';
}

export function intersects(range: Range, lines: Lines[]) {
  const end = Math.max(range.start.line + 1, range.end.line + Number(range.end.character > 0));
  return lines.some(r => range.start.line < r.end && end > r.start);
}

function hunks(patch: string) {
  return Array.from(patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm), m => {
    const removed = Number(m[2] ?? 1), added = Number(m[4] ?? 1);
    const start = Number(m[3]) - Number(added > 0);
    return { old: Number(m[1]) - Number(removed > 0), removed, start, end: start + added };
  });
}

// Split around unstaged edits. Replaced index lines have no matching editor line.
export function onDisk(lines: Lines[], patch: string) {
  const changes = hunks(patch);
  return lines.flatMap(({start, end}) => {
    const result: Lines[] = [];
    let offset = 0;
    for (const change of changes) {
      if (change.old >= end) break;
      if (change.old > start) result.push({start: start + offset, end: change.old + offset});
      start = Math.max(start, change.old + change.removed);
      offset += change.end - change.start - change.removed;
    }
    if (start < end) result.push({start: start + offset, end: end + offset});
    return result;
  });
}

// --raw -z supplies unquoted paths in patch order, including rename destinations.
export function selectedLines(diff: string) {
  const result = new Map<string, Lines[]>();
  if (!diff) return result;
  const boundary = diff.indexOf('\0\0');
  const raw = diff.slice(0, boundary).split('\0');
  const patches = diff.slice(boundary + 2).split(/^diff --git /m).slice(1);
  let i = 0;
  for (const patch of patches) {
    const header = raw[i++];
    if (/ [RC]\d+$/.test(header)) i++;
    const path = raw[i++];
    const ranges = hunks(patch).filter(r => r.start < r.end).map(({start,end}) => ({start,end}));
    if (ranges.length && /^:\d+ 100/.test(header)) result.set(path, ranges);
  }
  if (boundary < 0 || i !== raw.length) throw new Error('Cannot determine selected lines.');
  return result;
}

// Compare each edit against lines touched in the preceding revision, then
// translate surviving ranges through insertions and deletions.
export function trackEdits(previous: Lines[], patch: string) {
  const changes = hunks(patch);
  const overlap = changes.some(({old, removed}) => previous.some(({start, end}) =>
    removed ? old < end && old + removed > start : start < old && old < end));
  const lines = onDisk(previous, patch);
  for (const {start, end} of changes) if (end > start) lines.push({start, end});
  return { overlap, lines };
}

export function trailingWhitespace(diff: string) {
  const result = new Map<string, number[]>();
  const patches = diff.slice(diff.indexOf('\0\0') + 2).split(/^diff --git /m).slice(1);
  const raw = diff.split('\0\0', 1)[0].split('\0');
  let i = 0;
  for (const patch of patches) {
    const header = raw[i++];
    if (/ [RC]\d+$/.test(header)) i++;
    const path = raw[i++];
    if (!/^:\d+ 100/.test(header)) continue;
    let number = -1;
    for (const line of patch.split('\n')) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
      if (match) number = Number(match[1]) - 1;
      else if (number >= 0 && line.startsWith('+')) {
        if (/[ \t]+\r?$/.test(line)) {
          if (!result.has(path)) result.set(path, []);
          result.get(path)!.push(number);
        }
        number++;
      } else if (line.startsWith(' ')) number++;
    }
  }
  return result;
}
