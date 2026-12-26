import * as vscode from 'vscode';
import { lstat } from 'node:fs/promises';
import { GitRepository } from './gitApi';
import { GitService } from './gitService';
import { addedTodos, CommitOptions } from './commitOptions';

async function updateDocument(uri: vscode.Uri, options: CommitOptions) {
  const doc = await vscode.workspace.openTextDocument(uri);
  if (doc.isDirty) throw new Error('Save changes to ' + uri.fsPath + ' before running commit checks.');
  const version = doc.version;
  if (options.organize) {
    const range = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
    const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
      'vscode.executeCodeActionProvider', uri, range, vscode.CodeActionKind.SourceOrganizeImports.value, 10);
    if (doc.version !== version) throw new Error('File changed during import checks.');
    for (const action of actions ?? []) {
      if (!action.kind || !vscode.CodeActionKind.SourceOrganizeImports.contains(action.kind) || action.disabled) continue;
      if (action.edit) {
        const edits = action.edit.get(uri);
        if (edits?.length) {
          const edit = new vscode.WorkspaceEdit();
          edit.set(uri, edits);
          if (!await vscode.workspace.applyEdit(edit)) throw new Error('Could not organize imports in ' + uri.fsPath);
        }
      }
      if (action.command) await vscode.commands.executeCommand(action.command.command, ...action.command.arguments ?? []);
      break;
    }
  }
  if (options.format) {
    const before = doc.version;
    const editor = vscode.workspace.getConfiguration('editor', doc);
    const edits = await vscode.commands.executeCommand<vscode.TextEdit[]>('vscode.executeFormatDocumentProvider', uri, {
      tabSize: editor.get<number>('tabSize', 4), insertSpaces: editor.get<boolean>('insertSpaces', true)
    });
    if (doc.version !== before) throw new Error('File changed during formatting.');
    if (edits?.length) {
      const edit = new vscode.WorkspaceEdit();
      edit.set(uri, edits);
      if (!await vscode.workspace.applyEdit(edit)) throw new Error('Could not format ' + uri.fsPath);
    }
  }
  if (doc.version === version) return false;
  if (doc.isDirty && !await doc.save()) throw new Error('Could not save ' + uri.fsPath);
  return true;
}

async function editFiles(repo: Pick<GitRepository, 'rootUri'>, git: GitService, files: string[], options: CommitOptions, tree: string) {
  const unstaged = new Set((await git.status(false)).filter(entry => entry.workingTree !== ' ').map(entry => entry.path));
  const text = await git.stagedTextFiles();
  const candidates: string[] = [];
  for (const path of files) {
    if (!text.has(path)) continue;
    if (unstaged.has(path)) throw new Error('File changed during checks: ' + path + '. Review and retry.');
    const uri = vscode.Uri.joinPath(repo.rootUri, path);
    const stat = await lstat(uri.fsPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (stat?.isFile()) candidates.push(path);
  }
  const changed: string[] = [];
  for (const path of candidates) {
    if (await updateDocument(vscode.Uri.joinPath(repo.rootUri, path), options)) changed.push(path);
  }
  if (await git.stagedTree() !== tree) throw new Error('The index changed during commit checks. Review and retry.');
  if (changed.length) await git.stageChanges(changed, false);
}

export async function checkCommit(repo: Pick<GitRepository, 'rootUri'>, git: GitService, options: CommitOptions, files: string[]) {
  const tree = await git.stagedTree();
  if (options.format || options.organize) await editFiles(repo, git, files, options, tree);
  const checked = options.format || options.organize ? await git.stagedTree() : tree;
  if (options.todo) {
    const hits = addedTodos(await git.stagedPatch());
    if (hits.length) {
      const proceed = 'Commit Anyway';
      const choice = await vscode.window.showWarningMessage(hits.length + (hits.length === 1 ? ' added line contains' : ' added lines contain') + ' TODO or FIXME.',
        { modal: true, detail: hits.slice(0, 5).map(line => line.slice(0, 180)).join('\n') }, proceed);
      if (choice !== proceed) return false;
    }
  }
  if (await git.stagedTree() !== checked) throw new Error('The index changed during commit checks. Review and retry.');
  return true;
}
