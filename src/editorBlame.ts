import * as vscode from 'vscode';
import { relative, sep } from 'node:path';
import { blameParser, BlameCache, BlameLine, heatBucket, heatColors, issueTokenizer } from './blame';
import { createFileActions } from './fileActions';
import { getGitApi, GitRepository, errorMessage } from './gitApi';
import { gitText, GitError } from './gitProcess';
import { GitService } from './gitService';
import { openFileHistory } from './fileHistory';
import { t } from './l10n';
import { isRepositoryPath } from './validation';

interface Attribution {
  repo: GitRepository;
  path: string;
  lines: BlameLine[];
}

const settings = (doc: vscode.TextDocument) => vscode.workspace.getConfiguration('ideaGitGraph', doc.uri);
const heatKey = 'blame.heatmap.enabled';
const inlineKey = 'inlineBlame.enabled';
const command = 'ideaGitGraph.editor.';
const actions = ['graph', 'diff', 'copy', 'history'];

function relativeDate(time: number, format: Intl.RelativeTimeFormat) {
  const age = time - Date.now() / 1000;
  for (const [unit, seconds] of [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]] as const)
    if (Math.abs(age) >= seconds) return format.format(Math.round(age / seconds), unit);
  return format.format(Math.round(age), 'second');
}

export function registerEditorBlame(context: vscode.ExtensionContext, reveal: (repo: GitRepository, hash: string) => Promise<boolean>) {
  const inline = vscode.window.createTextEditorDecorationType({
    after: { margin: '0 0 0 3em', color: new vscode.ThemeColor('editorCodeLens.foreground') }
  });
  const heat = heatColors.map(color => vscode.window.createTextEditorDecorationType({
    isWholeLine: true, borderStyle: 'solid', borderWidth: '0 0 0 3px', borderColor: new vscode.ThemeColor(color)
  }));
  const changed = new vscode.EventEmitter<void>();
  const cache = new BlameCache();
  const annotations = new WeakMap<vscode.TextDocument, Attribution>();
  const format = new Intl.RelativeTimeFormat(vscode.env.language, { numeric: 'auto' });
  let active: vscode.TextEditor | undefined;
  let task: Promise<Attribution | undefined> | undefined;
  let controller = new AbortController();
  let listener: vscode.Disposable | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hover: AbortController | undefined;
  let lastMessage: { root: string; hash: string; text: string } | undefined;
  let annotation: AbortController | undefined;

  async function read(doc: vscode.TextDocument, signal: AbortSignal): Promise<Attribution | undefined> {
    const repo = (await getGitApi())?.getRepository(doc.uri);
    signal.throwIfAborted();
    if (!repo) return;
    const root = repo.rootUri.fsPath;
    const path = relative(root, doc.uri.fsPath).split(sep).join('/');
    if (!isRepositoryPath(path)) return;
    if (signal === controller.signal) listener = repo.state.onDidChange(() => reset(true));
    const key = JSON.stringify([doc.uri.toString(), doc.version, root, repo.state.HEAD?.commit]);
    const lines = await cache.load(key, root, path, () => doc.getText(), signal);
    return { repo, path, lines };
  }

  let viewport: AbortController | undefined;
  async function loadRange(doc: vscode.TextDocument, start: number, end: number): Promise<Attribution | undefined> {
    if (doc !== active?.document || !vscode.workspace.isTrusted || doc.isDirty) return;
    viewport?.abort();
    const job = viewport = new AbortController();
    const parent = controller.signal;
    const stop = () => job.abort();
    parent.addEventListener('abort', stop, { once: true });
    try {
      const repo = (await getGitApi())?.getRepository(doc.uri);
      if (!repo || job.signal.aborted) return;
      const root = repo.rootUri.fsPath;
      const path = relative(root, doc.uri.fsPath).split(sep).join('/');
      if (!isRepositoryPath(path)) return;
      listener ??= repo.state.onDidChange(() => reset(true));
      const { lines, consume } = blameParser(path);
      await gitText(root, ['-c', 'core.quotePath=false', 'blame', '--porcelain', '-L',
        (start + 1) + ',' + (end + 1), '--', path], {
        signal: job.signal, category: 'blame', consume(chunk) { consume(chunk); return false; }
      });
      return { repo, path, lines };
    } catch (error) {
      if (!job.signal.aborted && !(error instanceof GitError)) throw error;
    } finally { parent.removeEventListener('abort', stop); }
  }

  function load(doc: vscode.TextDocument) {
    if (!vscode.workspace.isTrusted || doc !== active?.document) return;
    const snapshot = annotations.get(doc);
    if (snapshot) return snapshot;
    if (doc.uri.scheme !== 'file' || doc.lineCount > 50000 || doc.offsetAt(doc.lineAt(doc.lineCount - 1).range.end) > 4000000) return;
    const { signal } = controller;
    return task ??= read(doc, signal).catch(error => {
      if (!signal.aborted && !(error instanceof GitError)) console.error('Editor blame:', errorMessage(error));
      return undefined;
    });
  }

  function showLine(editor: vscode.TextEditor, lines: BlameLine[]) {
    const index = editor.selection.active.line;
    const line = lines[index];
    if (!line) return editor.setDecorations(inline, []);
    const date = new Date(line.authorTime * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const contentText = line.uncommitted ? t('Uncommitted changes') : [line.author, date, line.summary].filter(Boolean).join(' • ');
    const end = editor.document.lineAt(index).range.end;
    editor.setDecorations(inline, [{ range: new vscode.Range(end, end), renderOptions: { after: { contentText } } }]);
  }

  async function decorate(editor: vscode.TextEditor, signal: AbortSignal) {
    const config = settings(editor.document);
    const age = config.get(heatKey, false);
    const label = config.get(inlineKey, false) && !annotations.has(editor.document);
    if (!age && !label) return;
    const data = await load(editor.document);
    if (!data || signal.aborted) return;
    if (label) showLine(editor, data.lines);
    if (!age) return;
    let oldest = Infinity, newest = -Infinity;
    for (const line of data.lines) if (line && !line.uncommitted) {
      oldest = Math.min(oldest, line.authorTime);
      newest = Math.max(newest, line.authorTime);
    }
    const ranges = heat.map(() => [] as vscode.Range[]);
    data.lines.forEach((line, i) => {
      if (!line.uncommitted) ranges[heatBucket(line.authorTime, oldest, newest)].push(new vscode.Range(i, 0, i, 0));
    });
    heat.forEach((type, i) => editor.setDecorations(type, ranges[i]));
  }

  function stop() {
    controller.abort();
    hover?.abort();
    listener?.dispose();
    listener = task = undefined;
    clearTimeout(timer);
    if (active) for (const type of [inline, ...heat]) active.setDecorations(type, []);
  }

  let editing = false;
  function reset(invalidate = false, delay = 180) {
    stop();
    if (invalidate) cache.clear();
    active = vscode.window.activeTextEditor;
    controller = new AbortController();
    const editor = active;
    if (!editor || !vscode.workspace.isTrusted) return;
    timer = setTimeout(() => {
      editing = false;
      changed.fire();
      void decorate(editor, controller.signal);
    }, delay);
  }

  async function provideHover(doc: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken) {
    if (!annotations.has(doc) && !settings(doc).get(inlineKey) && !settings(doc).get(heatKey)) return;
    const data = await load(doc);
    const line = data?.lines[position.line];
    if (!data || !line || token.isCancellationRequested || doc !== active?.document) return;
    if (line.uncommitted) return new vscode.Hover(t('Uncommitted changes'));
    hover?.abort();
    const request = hover = new AbortController();
    const cancel = token.onCancellationRequested(() => request.abort());
    const root = data.repo.rootUri.fsPath;
    try {
      const message = lastMessage?.root === root && lastMessage.hash === line.hash ? lastMessage.text : await
          gitText(root, ['show', '-s', '--format=%B', line.hash, '--'], { signal: request.signal, maxBytes: 1024 * 1024 });
      if (request.signal.aborted) return;
      lastMessage = { root, hash: line.hash, text: message };
      const md = new vscode.MarkdownString();
      md.isTrusted = { enabledCommands: actions.slice(0, 3).map(action => command + action) };
      md.appendText(line.author + ' • ' + relativeDate(line.authorTime, format) + ' • ' + new Date(line.authorTime * 1000).toLocaleString(vscode.env.language));
      md.appendMarkdown('  \n`' + line.shortHash + '`\n\n');
      const tokenize = issueTokenizer(settings(doc));
      for (const part of tokenize(message.trimEnd() || line.summary)) {
        if (part.url) md.appendMarkdown('[');
        md.appendText(part.text);
        if (part.url) md.appendMarkdown('](' + part.url + ')');
      }
      const args = encodeURIComponent(JSON.stringify([doc.uri.toString(), position.line, line.hash]));
      md.appendMarkdown('\n\n' + [t('Open in Git Graph'), t('Diff with Previous'), t('Copy Commit Hash')]
        .map((label, i) => `[${label}](command:${command}${actions[i]}?${args})`).join(' · '));
      return new vscode.Hover(md);
    } catch {
      if (!request.signal.aborted) return new vscode.Hover(new vscode.MarkdownString().appendText(line.summary));
    } finally { cancel.dispose(); }
  }

  let scroll: ReturnType<typeof setTimeout> | undefined;
  if (vscode.window.onDidChangeTextEditorVisibleRanges) context.subscriptions.push(
    vscode.window.onDidChangeTextEditorVisibleRanges(event => {
      if (event.textEditor !== active || active.document.lineCount <= settings(active.document).get('codeLens.maxLines', 5000)) return;
      viewport?.abort();
      clearTimeout(scroll);
      scroll = setTimeout(() => changed.fire(), 100);
    }), { dispose() { clearTimeout(scroll); viewport?.abort(); } });
  context.subscriptions.push(inline, ...heat, changed,
    vscode.languages.registerHoverProvider([{ scheme: 'file' }, { scheme: 'untitled' }], { provideHover }),
    vscode.commands.registerCommand('ideaGitGraph.toggleHeatmap', () => {
      const config = vscode.workspace.getConfiguration('ideaGitGraph', active?.document.uri);
      return config.update(heatKey, !config.get(heatKey, false));
    }),
    ...actions.map(action => vscode.commands.registerCommand(command + action, async (uri, index, value) => {
      const doc = active?.document;
      if (!doc || doc.uri.toString() !== uri || !Number.isInteger(index) || index < 0 || index >= doc.lineCount) return;
      const data = await load(doc) ?? await loadRange(doc, index, index);
      if (!data || doc !== active?.document) return;
      const root = data.repo.rootUri.fsPath;
      if (action === 'history') {
        if (Number.isInteger(value) && value >= index && value < doc.lineCount)
          openFileHistory(new GitService(root), data.path, undefined, [index + 1, value + 1]);
        return;
      }
      const line = data.lines[index];
      if (!line || line.uncommitted || value !== line.hash) return;
      try {
        if (action === 'copy') await vscode.env.clipboard.writeText(line.hash);
        else if (action === 'graph') await reveal(data.repo, line.hash);
        else await createFileActions(new GitService(root), async () => {}).run({ type: 'diff', hash: line.hash, paths: [line.path] });
      } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
    })),
    vscode.window.onDidChangeActiveTextEditor(() => { annotation?.abort(); reset(); }),
    vscode.window.onDidChangeTextEditorSelection(async event => {
      if (event.textEditor !== active || !settings(active.document).get(inlineKey) || annotations.has(active.document)) return;
      const { signal } = controller;
      const data = await task;
      if (!signal.aborted && data) showLine(event.textEditor, data.lines);
    }),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (event.document === active?.document && event.contentChanges.length) {
        editing = true;
        reset(false, 750);
      }
    }),
    vscode.workspace.onDidCloseTextDocument(doc => cache.delete(doc.uri.toString())),
    vscode.workspace.onDidSaveTextDocument(doc => { if (doc === active?.document) reset(true); }),
    vscode.workspace.onDidChangeConfiguration(event => { if (event.affectsConfiguration('ideaGitGraph')) reset(); }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => reset()),
    { dispose() { stop(); annotation?.abort(); cache.clear(); } }
  );
  reset();
  const annotate = async (uri: vscode.Uri) => {
    annotation?.abort();
    const { signal } = annotation = new AbortController();
    const doc = await vscode.workspace.openTextDocument(uri);
    const version = doc.version;
    const data = doc === active?.document ? await load(doc) : await read(doc, signal);
    if (doc.version !== version) return;
    if (signal.aborted) return;
    if (!data?.lines.length) throw new Error(t('No blame information available for this file.'));
    const content = data.lines.map((line, i) =>
      `${line.shortHash} (${line.author} ${new Date(line.authorTime * 1000).toISOString().slice(0, 10)} ${i + 1}) ${doc.lineAt(i).text}`).join('\n');
    const snapshot = await vscode.workspace.openTextDocument({ content, language: 'plaintext' });
    annotations.set(snapshot, data);
    if (!signal.aborted) await vscode.window.showTextDocument(snapshot);
  };
  return {
    annotate, load, loadRange, onDidChangeCodeLenses: changed.event,
    signalFor: (doc: vscode.TextDocument) => !editing && doc === active?.document ? controller.signal : undefined,
    formatDate: (time: number) => relativeDate(time, format)
  };
}
