import * as vscode from 'vscode';
import { ownership } from './blame';
import type { registerEditorBlame } from './editorBlame';
import { t } from './l10n';

type Symbol = vscode.DocumentSymbol | vscode.SymbolInformation;
const command = 'ideaGitGraph.editor.';
const kinds = [vscode.SymbolKind.Class, vscode.SymbolKind.Interface, vscode.SymbolKind.Function, vscode.SymbolKind.Method];

export function createCodeLensProvider(source: ReturnType<typeof registerEditorBlame>): vscode.CodeLensProvider {
  let cached: { signal: AbortSignal; version: number; symbols: Promise<Symbol[] | undefined> } | undefined;

  async function provideCodeLenses(doc: vscode.TextDocument, token: vscode.CancellationToken) {
    if (token.isCancellationRequested || doc.uri.scheme !== 'file' || !vscode.workspace.isTrusted) return [];
    const signal = source.signalFor(doc);
    if (!signal || signal.aborted) return [];
    const config = vscode.workspace.getConfiguration('ideaGitGraph', doc.uri);
    const large = doc.lineCount > config.get('codeLens.maxLines', 5000);
    const visible = vscode.window?.activeTextEditor?.visibleRanges?.[0];
    if (large && !visible) return [];
    const from = large ? Math.max(0, visible!.start.line - 20) : 0;
    const to = large ? Math.min(doc.lineCount - 1, visible!.end.line + 20, from + 999) : doc.lineCount - 1;
    const recent = config.get('codeLens.recentChange.enabled', true);
    const authors = config.get('codeLens.authors.enabled', true);
    if (!config.get('codeLens.enabled', true) || !(recent || authors)) return [];
    const version = doc.version;
    const stale = () => signal.aborted || token.isCancellationRequested || version !== doc.version;
    // The editor invalidates its signal on edits, repository changes and editor switches.
    if (cached?.signal !== signal || cached.version !== version) {
      cached = { signal, version, symbols: Promise.resolve(
        vscode.commands.executeCommand<Symbol[]>('vscode.executeDocumentSymbolProvider', doc.uri)
      ).catch(() => undefined) };
    }
    let symbols = await cached.symbols;
    if (!symbols?.length && cached?.signal === signal) cached = undefined;
    if (stale()) return [];
    if (!symbols?.length && doc.lineAt) {
      symbols = [];
      for (let i = from; i <= to; i++) {
        const line = doc.lineAt(i);
        if (/^\s*(?:(?:export|default|async|public|private|static)\s+)*(?:class|interface|function|def|func|fn|struct)\s+\w/.test(line.text))
          symbols.push({ kind: vscode.SymbolKind.Function, range: line.range } as vscode.DocumentSymbol);
      }
    }
    if (!symbols?.length) return [];
    let data: Awaited<ReturnType<typeof source.load>>;
    const lenses: vscode.CodeLens[] = [];
    const uri = doc.uri.toString();
    const pending = [...symbols].reverse();
    while (pending.length) {
      const symbol = pending.pop()!;
      if ('children' in symbol) for (let i = symbol.children.length - 1; i >= 0; i--) pending.push(symbol.children[i]);
      if (!kinds.includes(symbol.kind)) continue;
      const range = 'range' in symbol ? symbol.range : symbol.location.range;
      if (range.start.line < from || range.start.line > to) continue;
      if (!data) {
        data = large ? await source.loadRange(doc, from, to) : await source.load(doc);
        if (!data || stale()) return [];
      }
      const start = range.start.line;
      const end = Math.max(start, range.end.line - Number(!range.end.character));
      const { newest, authors: people, commits } = ownership(data.lines, start, Math.min(end, to));
      if (newest < 0) continue;
      const line = data.lines[newest];
      const anchor = new vscode.Range(range.start, range.start);
      if (recent) lenses.push(new vscode.CodeLens(anchor, {
        command: command + 'graph', arguments: [uri, newest, line.hash], title: line.author + ', ' + source.formatDate(line.authorTime)
      }));
      if (authors) lenses.push(new vscode.CodeLens(anchor, {
        command: command + 'history', arguments: [uri, start, end],
        title: t('{0} ({1})', people === 1 ? t('1 author') : t('{0} authors', people),
          commits === 1 ? t('1 commit') : t('{0} commits', commits))
      }));
    }
    return lenses;
  }

  return { provideCodeLenses, onDidChangeCodeLenses: source.onDidChangeCodeLenses };
}
