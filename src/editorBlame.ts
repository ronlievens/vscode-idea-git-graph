import * as vscode from 'vscode';
import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import * as path from 'node:path';
import { getGitRepositories, GitRepository } from './gitApi';

export function registerEditorBlame(context: vscode.ExtensionContext): void {
  const decoration = vscode.window.createTextEditorDecorationType({
    after: { margin: '0 0 0 3em', color: new vscode.ThemeColor('editorCodeLens.foreground') }
  });
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  let decorated: vscode.TextEditor | undefined;
  let observedRepository: GitRepository | undefined;
  let repositoryListener: vscode.Disposable | undefined;
  let disposed = false;

  const observeRepository = (repository?: GitRepository) => {
    if (repository === observedRepository) return;
    repositoryListener?.dispose();
    observedRepository = repository;
    repositoryListener = repository?.state.onDidChange(() => update());
  };
  const reportError = (stage: string) => console.error('Inline blame:', stage);

  const clear = () => {
    if (decorated) decorated.setDecorations(decoration, []);
    decorated = undefined;
  };
  const update = () => {
    const id = ++generation;
    if (timer) clearTimeout(timer);
    child?.kill();
    child = undefined;
    clear();
    const editor = vscode.window.activeTextEditor;
    if (disposed || !vscode.workspace.isTrusted || !editor || editor.document.uri.scheme !== 'file' ||
        !vscode.workspace.getConfiguration('ideaGitGraph', editor.document.uri).get<boolean>('inlineBlame.enabled', false)) {
      observeRepository();
      return;
    }
    const document = editor.document;
    const line = editor.selection.active.line;
    const version = document.version;
    timer = setTimeout(() => {
      void (async () => {
        const repositories = await getGitRepositories();
        if (id !== generation || disposed) return;
        const candidates = repositories.map(repository => ({ repository, relative: path.relative(repository.rootUri.fsPath, document.uri.fsPath) }))
          .filter(item => item.repository.rootUri.scheme === 'file' && item.relative && item.relative !== '..' && !item.relative.startsWith(`..${path.sep}`) && !path.isAbsolute(item.relative))
          .sort((a, b) => b.repository.rootUri.fsPath.length - a.repository.rootUri.fsPath.length);
        const selected = candidates[0];
        observeRepository(selected?.repository);
        if (!selected) return;
        const proc = spawn('git', ['blame', '--line-porcelain', '-L', `${line + 1},${line + 1}`, '--contents', '-', '--', selected.relative], {
          cwd: selected.repository.rootUri.fsPath, shell: false,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' }, stdio: ['pipe', 'pipe', 'pipe']
        });
        child = proc;
        const chunks: Buffer[] = [];
        proc.stdout.on('data', chunk => chunks.push(chunk));
        proc.stderr.resume();
        proc.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE' && id === generation && !disposed) reportError('Writing input failed'); });
        proc.on('error', () => { if (id === generation && !disposed) reportError('Git process spawn failed'); });
        proc.on('close', code => {
          if (child === proc) child = undefined;
          if (code !== 0 || id !== generation || disposed || vscode.window.activeTextEditor !== editor || document.version !== version) return;
          const output = Buffer.concat(chunks).toString('utf8');
          const hash = /^([0-9a-f]+) /m.exec(output)?.[1];
          if (!hash) return;
          const author = /^author (.*)$/m.exec(output)?.[1] || '';
          const summary = /^summary (.*)$/m.exec(output)?.[1] || '';
          const timestamp = Number(/^author-time (\d+)$/m.exec(output)?.[1]);
          const parsedDate = new Date(timestamp * 1000);
          const date = timestamp && !isNaN(parsedDate.getTime()) ? parsedDate.toISOString().slice(0, 19).replace('T', ' ') : '';
          const uncommitted = /^0+$/.test(hash);
          const label = uncommitted ? 'Uncommitted changes' : [author, date, summary].filter(Boolean).join(' • ');
          const end = document.lineAt(line).range.end;
          decorated = editor;
          editor.setDecorations(decoration, [{ range: new vscode.Range(end, end), renderOptions: { after: { contentText: label } }, hoverMessage: uncommitted ? label : new vscode.MarkdownString().appendText(`${hash}\n\n${author} • ${date}\n\n${summary}`) }]);
        });
        proc.stdin.end(document.getText());
      })().catch(() => { if (id === generation && !disposed) reportError('Git repository lookup failed'); });
    }, 200);
  };
  context.subscriptions.push(
    decoration,
    vscode.window.onDidChangeActiveTextEditor(update),
    vscode.window.onDidChangeTextEditorSelection(event => { if (event.textEditor === vscode.window.activeTextEditor) update(); }),
    vscode.workspace.onDidChangeTextDocument(event => { if (event.document === vscode.window.activeTextEditor?.document) update(); }),
    vscode.workspace.onDidSaveTextDocument(event => { if (event === vscode.window.activeTextEditor?.document) update(); }),
    vscode.workspace.onDidChangeConfiguration(event => { if (event.affectsConfiguration('ideaGitGraph.inlineBlame.enabled')) update(); }),
    vscode.workspace.onDidGrantWorkspaceTrust(update),
    { dispose: () => { disposed = true; generation++; if (timer) clearTimeout(timer); child?.kill(); observeRepository(); clear(); } }
  );
  update();
}