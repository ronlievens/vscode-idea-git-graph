import { Worker } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parse } from 'jsonc-parser';
import * as onig from 'vscode-oniguruma';
import { INITIAL, IRawTheme, parseRawGrammar, Registry } from 'vscode-textmate';

type Rules = IRawTheme['settings'];
export type Highlight = { colors: string[], spans: number[][] };

async function themeRules(path: string, seen = new Set<string>()): Promise<Rules> {
  if (seen.has(path)) return [];
  seen.add(path);
  const theme = parse(await readFile(path, 'utf8'));
  const inherited = theme.include ? await themeRules(resolve(dirname(path), theme.include), seen) : [];
  return inherited.concat(Array.isArray(theme.tokenColors) ? theme.tokenColors : []);
}

let engine: Promise<typeof onig> | undefined;
const retryLine = Symbol();

export async function visitMergeLines(lines: string[], visit: (line: string, index: number) => unknown,
                                      signal?: AbortSignal, viewport?: readonly [number, number]) {
  const first = viewport ? Math.max(0, viewport[0] - 3) : 0;
  const end = viewport ? Math.min(lines.length, viewport[1] + 4) : lines.length;
  let deadline = performance.now() + 8;
  for (const [start, stop] of [[first, end], [0, Math.min(first, lines.length)], [Math.max(0, end), lines.length]]) {
    if (start >= stop) continue;
    if (start !== first) await new Promise<void>(resolve => setImmediate(resolve));
    for (let i = start; i < stop; i++) {
      if (performance.now() >= deadline) {
        await new Promise<void>(resolve => setImmediate(resolve));
        deadline = performance.now() + 8;
      }
      signal?.throwIfAborted();
      if (visit(lines[i], i) === retryLine) {
        await new Promise<void>(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
        deadline = performance.now() + 8;
        if (visit(lines[i], i) === retryLine) throw new Error('Merge tokenization timed out');
      }
    }
  }
  signal?.throwIfAborted();
}

export async function tokenizeMerge(texts: string[], scope: string, paths: Map<string, string>,
                                    theme: string, overrides: Rules = [], signal?: AbortSignal, viewport?: readonly [number, number]): Promise<Highlight> {
  signal?.throwIfAborted();
  engine ??= readFile(require.resolve('vscode-oniguruma/release/onig.wasm'))
    .then(bytes => onig.loadWASM(bytes)).then(() => onig);
  const registry = new Registry({
    onigLib: engine,
    theme: { settings: [...await themeRules(theme), ...overrides] },
    async loadGrammar(name) {
      const path = paths.get(name);
      return path ? parseRawGrammar(await readFile(path, 'utf8'), path) : null;
    }
  });
  try {
    const grammar = await registry.loadGrammar(scope);
    if (!grammar) throw new Error('Missing merge grammar');
    const colors: string[] = [];
    const palette = registry.getColorMap();

    let count = 0;
    const spans: number[][] = [];
    for (const text of texts) {
      const ranges: number[] = [];
      let state = INITIAL, previous = -1;
      const lines = text.split('\n');
      const offsets = [0];
      for (const line of lines) offsets.push(offsets[offsets.length - 1] + line.length + 1);
      const byLine: number[][] = [];
      await visitMergeLines(lines, (line, index) => {
        if (previous + 1 !== index) state = INITIAL;

        const offset = offsets[index];
        const ranges = byLine[index] = new Array<number>();
        if (line.length > 20000) throw new Error('Merge highlighting limit');
        const result = grammar.tokenizeLine2(line, state, 4);
        if (result.stoppedEarly) return retryLine;
        previous = index;
        state = result.ruleStack;
        const tokens = result.tokens;
        for (let i = 0; i < tokens.length; i += 2) {
          // TextMate packs the foreground index in bits 15–23. Index 1 is the default.
          const color = (tokens[i + 1] >>> 15) & 511;
          const end = tokens[i + 2] ?? line.length;
          if (color <= 1 || end <= tokens[i]) continue;
          if (++count > 30000) throw new Error('Too many merge tokens');
          colors[color] = palette[color];
          ranges.push(offset + tokens[i], offset + end, color);
        }
      }, signal, viewport);
      for (const line of byLine) ranges.push(...line);
      spans.push(ranges);
    }
    return { colors, spans };
  } finally {
    registry.dispose();
  }
}

export function canHighlightMerge(api: typeof import('vscode'), uri: import('vscode').Uri, texts: string[]) {
  const config = api.workspace.getConfiguration?.('ideaGitGraph', uri);
  const bytes = config?.get<number>('merge.maxHighlightBytes', 500000) ?? 500000;
  const lines = config?.get<number>('merge.maxHighlightLines', 10000) ?? 10000;
  return texts.every(text => Buffer.byteLength(text) <= bytes && text.split('\n', lines + 1).length <= lines);
}

export async function highlightMerge(api: typeof import('vscode'), uri: import('vscode').Uri, texts: string[], signal?: AbortSignal) {
  try {
    const theme = api.workspace.getConfiguration('workbench').get<string>('colorTheme');
    if (!theme) return;
    const language = (await api.workspace.openTextDocument(uri)).languageId;
    const paths = new Map<string, string>();
    let scope, path;
    for (const ext of api.extensions.all) {
      const contributions = ext.packageJSON.contributes;
      for (const item of contributions?.grammars ?? []) {
        paths.set(item.scopeName, resolve(ext.extensionPath, item.path));
        if (item.language === language) scope = item.scopeName;
      }
      for (const item of contributions?.themes ?? []) {
        if ((item.id ?? item.label) === theme) path = resolve(ext.extensionPath, item.path);
      }
    }
    if (!scope || !path) return;
    const custom = api.workspace.getConfiguration('editor').get<Record<string, any>>('tokenColorCustomizations');
    signal?.throwIfAborted();
    const rules = [...custom?.textMateRules ?? [], ...custom?.['[' + theme + ']']?.textMateRules ?? []];
    return await new Promise<Highlight | undefined>(resolveJob => {
      const worker = new Worker(resolve(__dirname, 'mergeWorker.js'), {
        workerData: { texts, scope, paths, theme: path, rules }
      });
      const stop = () => { void worker.terminate(); };
      signal?.addEventListener('abort', stop, { once: true });
      worker.once('message', data => { resolveJob(signal?.aborted ? undefined : data); stop(); });
      worker.once('error', () => resolveJob(undefined));
      worker.once('exit', () => {
        signal?.removeEventListener('abort', stop);
        resolveJob(undefined);
      });
    });
  } catch {
    // Missing working files, unsupported themes and expensive grammars still allow editing.
    return undefined;
  }
}
