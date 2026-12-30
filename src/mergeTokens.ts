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
export async function tokenizeMerge(texts: string[], scope: string, paths: Map<string, string>,
                                    theme: string, overrides: Rules = []): Promise<Highlight> {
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
    const deadline = Date.now() + 300;
    let count = 0;
    const spans = texts.map(text => {
      const ranges: number[] = [];
      let state = INITIAL, offset = 0;
      for (const line of text.split('\n')) {
        if (line.length > 20000 || Date.now() > deadline) throw new Error('Merge highlighting limit');
        const result = grammar.tokenizeLine2(line, state, 25);
        if (result.stoppedEarly) throw new Error('Merge tokenization timed out');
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
        offset += line.length + 1;
      }
      return ranges;
    });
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

export async function highlightMerge(api: typeof import('vscode'), uri: import('vscode').Uri, texts: string[]) {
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
    return await tokenizeMerge(texts, scope, paths, path,
      [...custom?.textMateRules ?? [], ...custom?.['[' + theme + ']']?.textMateRules ?? []]);
  } catch {
    // Missing working files, unsupported themes and expensive grammars still allow editing.
    return undefined;
  }
}
