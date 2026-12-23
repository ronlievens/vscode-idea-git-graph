import * as vscode from 'vscode';
import { Conflict, ConflictGit, Snapshot } from './conflictGit';
import { errorMessage, GitRepository } from './gitApi';

const panels = new Map<string, () => void>();
const settings = (repo: GitRepository) => vscode.workspace.getConfiguration('ideaGitGraph.threeWayMerge', repo.rootUri);

export async function showNewConflicts(context: vscode.ExtensionContext, repo: GitRepository) {
  if (repo.state?.mergeChanges?.length && !panels.has(repo.rootUri.fsPath)) await openConflicts(context, repo);
}

export async function openConflicts(context: vscode.ExtensionContext, repo: GitRepository) {
  if (!vscode.workspace.isTrusted || !settings(repo).get('enabled', true)) return false;
  const root = repo.rootUri.fsPath;
  const existing = panels.get(root);
  if (existing) { existing(); return true; }
  const git = new ConflictGit(root);
  let operation = await git.operation();
  const resource = (...parts: string[]) => vscode.Uri.joinPath(context.extensionUri, ...parts);
  const media = resource('media');
  const icons = resource('node_modules', '@vscode', 'codicons', 'dist');
  const diff = resource('node_modules', 'diff', 'dist');
  const panel = vscode.window.createWebviewPanel('ideaGitGraph.conflicts', 'Git Conflicts', vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media, icons, diff] });
  context.subscriptions.push(panel);
  const view = panel.webview;
  const url = (folder: vscode.Uri, name: string) => view.asWebviewUri(vscode.Uri.joinPath(folder, name));
  const resolved = new Map<string, { original: Snapshot; after: Snapshot; label: string }>();
  let files: Conflict[] = [];
  let editing: { file: Conflict; original: Snapshot; binary: boolean } | undefined;
  const binaryFiles = new Map<string, boolean>();
  let busy = false;

  async function dashboard() {
    editing = undefined;
    const next = await git.operation();
    if (operation.id !== next.id) {
      resolved.clear();
      binaryFiles.clear();
    }
    operation = next;
    files = await git.files(operation.kind === 'rebase');
    const rows = [];
    for (const file of files) {
      resolved.delete(file.path);
      if (!file.special && !binaryFiles.has(file.record)) binaryFiles.set(file.record, (await git.contents(file)).binary);
      const binary = binaryFiles.get(file.record);
      rows.push({ path: file.path, badge: file.special ? 'Resolve in Source Control' : file.badge + (binary ? ' · binary' : ''), special: file.special });
    }
    for (const [path, entry] of resolved) rows.push({ path, resolved: entry.label });
    await view.postMessage({ type: 'dashboard', operation, rows });
  }

  function checkDirty(path: string) {
    const uri = vscode.Uri.joinPath(repo.rootUri, path);
    if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.toString() === uri.toString())) {
      throw new Error('Save or discard unsaved editor changes first.');
    }
  }

  async function confirm(message: string, label: string) {
    return await vscode.window.showWarningMessage(message, { modal: true }, label) === label;
  }

  async function handle({ type, path, result, remaining }: any) {
    if (!vscode.workspace.isTrusted || !settings(repo).get('enabled', true)) { panel.dispose(); return; }
    if (type === 'ready' || type === 'close' || type === 'refresh') return dashboard();
    const verify = async () => {
      if ((await git.operation()).id !== operation.id) throw new Error('Git operation changed. Refresh conflicts.');
    };
    if (['continue', 'abort', 'skip'].includes(type)) {
      if (!operation.kind || editing) return;
      const label = type[0].toUpperCase() + type.slice(1);
      const detail = type === 'continue' ? 'Git will use the staged changes and default commit message.' : 'This can discard changes.';
      if (!await confirm(label + ' ' + operation.kind + '? ' + detail, label)) return;
      await verify();
      if (type === 'continue' && (await git.files(operation.kind === 'rebase')).length) return dashboard();
      try { await git.control(operation.kind, type); }
      finally { await repo.status(); await dashboard(); }
      return;
    }
    if (type === 'undo') {
      const entry = resolved.get(path);
      if (!entry || !await confirm('Restore the original conflict in ' + path + '?', 'Undo')) return;
      await verify();
      checkDirty(path);
      await git.check(path, entry.after);
      await git.restore(path, entry.original);
      resolved.delete(path);
    } else {
      const file = files.find(item => item.path === path);
      if (!file || file.special || (editing && editing.file !== file)) return;
      if (type === 'apply') {
        if (!editing || editing.binary || !file.yours || !file.theirs || typeof result !== 'string') return;
        if (remaining && !await confirm(remaining + ' unresolved changes will use the current result. Apply and stage?', 'Apply')) return;
      } else if (!['edit', 'yours', 'theirs', 'delete'].includes(type)) return;
      await verify();
      checkDirty(path);
      const original = editing?.original ?? await git.snapshot(path);
      if (!(await git.files(operation.kind === 'rebase')).some(item => item.record === file.record)) {
        throw new Error('Conflict changed. Refresh conflicts.');
      }
      if (type === 'edit') {
        const content = await git.contents(file);
        editing = { file, original, binary: content.binary };
        await view.postMessage({ type: 'editor', operation, path, badge: file.badge, yours: !!file.yours, theirs: !!file.theirs,
          binary: content.binary, content: content.binary ? undefined : content, auto: settings(repo).get('autoApplyNonConflicting', false) });
        return;
      }
      const stage = type === 'yours' ? file.yours : type === 'theirs' ? file.theirs : 0;
      if (!stage && type !== 'apply') {
        if (!await confirm('Delete and stage ' + path + '?', 'Delete File')) return;
        await verify();
        checkDirty(path);
      }
      const after = await git.resolveFile(file, original, stage, type === 'apply' ? result : undefined);
      resolved.set(path, { original, after, label: type === 'apply' ? 'Merged' : stage ? 'Accepted ' + type : 'Deleted' });
    }
    await repo.status();
    await dashboard();
  }

  const listener = repo.state.onDidChange(() => {
    if (!busy && !editing && panel.visible) void dispatch({ type: 'refresh' });
  });
  async function dispatch(message: unknown) {
    if (busy) return;
    busy = true;
    try { await handle(message); }
    catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
    finally { busy = false; }
  }
  panels.set(root, () => {
    panel.reveal();
    if (!editing) void dispatch({ type: 'refresh' });
  });
  panel.onDidDispose(() => { panels.delete(root); listener.dispose(); });
  view.onDidReceiveMessage(dispatch);
  view.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${view.cspSource}; style-src ${view.cspSource} 'unsafe-inline'; script-src ${view.cspSource};">
    <link rel="stylesheet" href="${url(icons, 'codicon.css')}"><link rel="stylesheet" href="${url(media, 'merge.css')}">
    </head><body><script src="${url(diff, 'diff.min.js')}"></script><script src="${url(media, 'mergeModel.js')}"></script>
    <script src="${url(media, 'merge.js')}"></script></body></html>`;
  return true;
}
