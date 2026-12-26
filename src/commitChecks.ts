import * as vscode from 'vscode';
import type { Lines } from './commitRanges';
import type { CommitOptions } from './commitOptions';

export async function updateDocument(uri: vscode.Uri, options: CommitOptions, lines: Lines[]) {
  const doc = await vscode.workspace.openTextDocument(uri);
  if (doc.isDirty) throw new Error('Save changes to ' + uri.fsPath + ' before running commit checks.');
  const version = doc.version;
  const editor = vscode.workspace.getConfiguration('editor', doc);
  // Work backwards so edits below a range cannot shift it.
  for (const {start, end} of [...lines].reverse()) {
    for (const kind of ['organize', 'format'] as const) {
      if (!options[kind]) continue;
      const before = doc.version;
      const range = new vscode.Range(doc.lineAt(start).range.start, doc.lineAt(end - 1).range.end);
      let edits: vscode.TextEdit[] | undefined;
      if (kind === 'organize') {
        const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
          'vscode.executeCodeActionProvider', uri, range, vscode.CodeActionKind.SourceOrganizeImports.value, 10);
        edits = actions?.find(a => a.kind && vscode.CodeActionKind.SourceOrganizeImports.contains(a.kind)
          && !a.disabled && a.edit)?.edit?.get(uri);
      } else {
        edits = await vscode.commands.executeCommand<vscode.TextEdit[]>('vscode.executeFormatRangeProvider', uri, range, {
          tabSize: editor.get<number>('tabSize', 4), insertSpaces: editor.get<boolean>('insertSpaces', true)
        });
      }
      if (doc.version !== before) throw new Error('File changed during checks.');
      if (!edits?.length || edits.some(e => !range.contains(e.range))) continue;
      const edit = new vscode.WorkspaceEdit();
      edit.set(uri, edits);
      if (!await vscode.workspace.applyEdit(edit)) throw new Error('Could not update ' + uri.fsPath);
      if (doc.lineCount < end || edits.some(e => e.range.start.line !== e.range.end.line || /[\r\n]/.test(e.newText))) break;
    }
  }
  if (doc.version === version) return false;
  if (doc.isDirty && !await doc.save()) throw new Error('Could not save ' + uri.fsPath);
  return true;
}
