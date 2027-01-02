import { Worker } from 'node:worker_threads';
import { gitResult, gitText, diffLimit } from './gitProcess';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface Hunk {
  start: number;
  end: number;
  left: number;
  right: number;
  base: string;
  yours: string;
  theirs: string;
}

export function resolveChange(h: Hunk, mode: boolean | 'simple') {
  const { base, yours, theirs } = h;
  if (mode === 'simple' && yours === theirs) return;
  if (yours === theirs || theirs === base) return yours;
  if (yours === base) return theirs;
  if (mode !== true) return;
  const compact = (s: string) => s.replace(/\s+/g, '');
  if (compact(yours) === compact(theirs)) return yours;
  if (compact(base) === compact(yours)) return theirs;
  if (compact(base) === compact(theirs)) return yours;
  // Independent insertions at opposite ends of a shared line.
  const core = base.replace(/\n$/, '');
  if (!core || ![yours, theirs].every(s => s.endsWith('\n') === base.endsWith('\n'))) return;
  for (const [first, second] of [[yours, theirs], [theirs, yours]]) {
    if (first.endsWith(base) && second.startsWith(core))
      return first.slice(0, -base.length) + second;
  }
}

export function parseChanges(texts: string[], patches: string[]): Hunk[] {
  const offsets = texts.map(text => {
    const positions = [0];
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\n' || i === text.length - 1) positions.push(i + 1);
      if (positions.length > 200001) throw new Error('Merge exceeds 200,000 lines. Use the VS Code merge editor.');
    }
    return positions;
  });
  function* edits(patch: string, side: number) {
    for (const m of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const count = Number(m[2] ?? 1);
      const start = Number(m[1]) - Number(count > 0);
      yield { start, end: start + count, side, delta: Number(m[4] ?? 1) - count };
    }
  }
  // Git emits each side in order. Merge the two iterators as conflicts close.
  const streams = patches.map(edits);
  const next = streams.map(stream => stream.next());
  function take() {
    const [a, b] = next;
    if (a.done && b.done) return;
    const side = b.done || (!a.done && (a.value.start < b.value.start ||
      a.value.start === b.value.start && a.value.end <= b.value.end)) ? 0 : 1;
    const item = next[side];
    next[side] = streams[side].next();
    return item.done ? undefined : item.value;
  }
  const result: Hunk[] = [];
  const shift = [0, 0];
  let edit = take();
  while (edit) {
    const start = edit.start;
    const from = [start, start + shift[0], start + shift[1]];
    let end = start;
    do {
      end = Math.max(end, edit.end);
      shift[edit.side] += edit.delta;
      edit = take();
    } while (edit && (edit.start < end || edit.start === start && end === start && edit.end === start));
    const [base, yours, theirs] = [end, end + shift[0], end + shift[1]].map((to, k) =>
      texts[k].slice(offsets[k][from[k]], offsets[k][to]));
    if (result.length >= 20000) throw new Error('Too many changes. Use the VS Code merge editor.');
    result.push({ start: offsets[0][start], end: offsets[0][end], left: offsets[1][from[1]],
      right: offsets[2][from[2]], base, yours, theirs });
  }
  return result;
}

async function headers(repo: string, args: string[], signal: AbortSignal) {
  let prefix = '', result = '';
  await gitText(repo, args, { signal, allowUnbounded: true, consume(chunk) {
    for (let i = 0; i < chunk.length;) {
      const end = chunk.indexOf('\n', i);
      prefix += chunk.slice(i, Math.min(end < 0 ? chunk.length : end, i + 128 - prefix.length));
      if (end < 0) break;
      if (prefix.startsWith('@@ ')) result += prefix + '\n';
      if (result.length > diffLimit) throw new Error('Too many changes. Use the VS Code merge editor.');
      prefix = '';
      i = end + 1;
    }
    return false;
  } });
  return result;
}

const mergeLimit = 8 * 1024 * 1024;

export function mergeTextChunk(text: string, offset = 0, lineLimit = 2000, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length)
    throw new RangeError('Invalid chunk offset');
  if (!Number.isSafeInteger(lineLimit) || lineLimit < 1)
    throw new RangeError('Invalid chunk line limit');
  let end = offset;
  let lines = 0;
  while (lines < lineLimit && end < text.length) {
    const newline = text.indexOf('\n', end);
    if (newline < 0) {
      end = text.length;
      lines++;
      break;
    }
    end = newline + 1;
    lines++;
  }
  signal?.throwIfAborted();
  return {
    text: text.slice(offset, end),
    lines,
    nextOffset: end,
    hasMoreChunks: end < text.length
  };
}

export class MergeLimitError extends Error {
  readonly truncation = { truncated: true, reason: 'maxBytes', limit: mergeLimit } as const;
  constructor() { super('Merge preview limited to 8 MiB. Use the VS Code merge editor for larger files.'); }
}

async function bounded(repo: string, args: string[], signal: AbortSignal) {
  const r = await gitResult(repo, args, { signal, maxBytes: mergeLimit });
  if (r.truncated) throw new MergeLimitError();
  if (r.code !== 0 || r.stdout.includes(0) && args[0] !== 'ls-files')
    throw new Error('Cannot load merge data. Use the VS Code merge editor for binary or large files.');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(r.stdout);
}

export async function snapshot(repo: string, name: string, signal: AbortSignal) {
  const path = join(repo, name);
  const stat = await lstat(path);
  if (stat.isFile() && stat.size > mergeLimit) throw new MergeLimitError();
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a regular file up to 8 MiB. Use the VS Code merge editor for larger files.');
  const [index, work] = await Promise.all([
    bounded(repo, ['ls-files', '-u', '-z', '--', name], signal), readFile(path, { signal })
  ]);
  if (!index || work.includes(0)) throw new Error('Expected an unresolved text conflict.');
  return { index, work };
}

export async function loadMerge(repo: string, name: string, signal: AbortSignal) {
  const saved = await snapshot(repo, name, signal);
  const ids = ['', '', ''];
  for (const entry of saved.index.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) ([a-f0-9]+) ([123])\t/.exec(entry);
    if (!match || entry.slice(match[0].length) !== name) throw new Error('Unsupported conflict type.');
    ids[Number(match[2]) - 1] = match[1];
  }
  const [texts, patches] = await Promise.all([
    Promise.all(ids.map(async id => id && (await bounded(repo, ['cat-file', 'blob', id], signal)).replace(/\r\n/g, '\n'))),
    Promise.all(ids.slice(1).map(id => ids.every(Boolean) && id !== ids[0]
      ? headers(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-U0', ids[0], id], signal) : ''))
  ]);
  const [base, yours, theirs] = texts;
  const hunks = ids.every(Boolean) ? await reconstruct(texts, patches, signal) :
    [{ start: 0, end: base.length, left: 0, right: 0, base, yours, theirs }];
  return { saved, model: { name, base, yours, theirs, hunks, deleted: !ids[1] ? 'Yours' : !ids[2] ? 'Theirs' : '' } };
}

export async function reconstruct(texts: string[], patches: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<Hunk[]>((resolve, reject) => {
    const worker = new Worker(join(__dirname, 'mergeWorker.js'), { workerData: { texts, patches } });
    const abort = () => { reject(signal.reason); void worker.terminate(); };
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('Merge reconstruction stopped'));
    });
  });
}
