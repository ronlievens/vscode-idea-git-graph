import * as vscode from 'vscode';
import { lstat } from 'node:fs/promises';
import { GitRepository } from './gitApi';
import { GitService } from './gitService';
import { CommitOptions } from './commitOptions';
import { updateDocument } from './commitChecks';
import { decision, intersects, Lines, Mode, onDisk, selectedLines, trailingWhitespace } from './commitRanges';

interface Profile {
  format?: boolean;
  organize?: boolean;
  todo?: Mode;
  trailingWhitespace?: Mode;
  errors?: Mode;
  warnings?: Mode;
  task?: string;
  taskFailure?: Mode;
  timeoutMs?: number;
}

export async function snapshot(root: vscode.Uri, paths: string[]) {
  const values = new Map<string,string>();
  for (const path of new Set(paths)) {
    const stat = await lstat(vscode.Uri.joinPath(root,path).fsPath, { bigint: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    values.set(path, stat ? [stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/') : 'missing');
  }
  return values;
}

function verifyPreview(previous: Map<string,string>, current: Map<string,string>) {
  for (const [path,value] of current) {
    if (previous.get(path) !== value) throw new Error(path + ' changed. Review the refreshed selection and retry.');
  }
}

async function runTask(root: vscode.Uri, profile: Profile, selection: Map<string,Lines[]>, signal?: AbortSignal) {
  if (!vscode.workspace.isTrusted) throw new Error('Commit tasks require a trusted workspace.');
  const folder = vscode.workspace.getWorkspaceFolder(root);
  const matches = (await vscode.tasks.fetchTasks()).filter(t => folder && t.name === profile.task &&
    typeof t.scope === 'object' && t.scope.uri.fsPath === folder.uri.fsPath);
  const task = matches[0];
  const marker = '__COMMIT_RANGES__';
  if (matches.length !== 1 || task.isBackground || !(task.execution instanceof vscode.ProcessExecution)
    || !task.execution.args.includes(marker)) throw new Error('Choose a foreground process task with ' + marker + ' in args.');
  const input = JSON.stringify({root:root.fsPath, files:Object.fromEntries(selection)});
  const process = task.execution;
  // A standalone execution excludes task dependencies and build groups.
  const scoped = new vscode.Task({type:'ideaGitGraph.commit'}, folder!, task.name, 'Changes Plus',
    new vscode.ProcessExecution(process.process, process.args.map(arg => arg === marker ? input : arg), process.options));
  const timeout = profile.timeoutMs ?? 30000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2147483647) throw new Error('Invalid commit task timeout.');
  return vscode.window.withProgress({location:vscode.ProgressLocation.Notification, title:task.name, cancellable:true},
    (_, token) => new Promise<number | undefined>((resolve,reject) => {
      let execution: vscode.TaskExecution | undefined;
      let done = false;
      const early = new Map<vscode.TaskExecution,number | undefined>();
      const end = vscode.tasks.onDidEndTaskProcess(event => {
        if (!execution) early.set(event.execution,event.exitCode);
        else if (event.execution === execution) finish(event.exitCode);
      });
      const cancel = () => finish(undefined,new vscode.CancellationError());
      const listener = token.onCancellationRequested(cancel);
      signal?.addEventListener('abort',cancel);
      const timer = setTimeout(() => finish(undefined,new Error('Commit task timed out.')),timeout);
      function finish(code?: number,error?: unknown) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        listener.dispose();
        end.dispose();
        signal?.removeEventListener('abort',cancel);
        if (error) {
          reject(error);
          execution?.terminate();
        } else resolve(code);
      }
      if (signal?.aborted || token.isCancellationRequested) return cancel();
      vscode.tasks.executeTask(scoped).then(value => {
        execution = value;
        if (done) value.terminate();
        else if (early.has(value)) finish(early.get(value));
      },error => finish(undefined,error));
    }));
}

export async function checkCommit(repo: Pick<GitRepository,'rootUri'>, git: GitService, options: CommitOptions,
  files: string[], preview: Map<string,string>, signal?: AbortSignal) {
  const root = repo.rootUri;
  const config = vscode.workspace.getConfiguration('ideaGitGraph.commitChecks',root);
  const name = config.get('activeProfile','');
  const profiles = config.get<Record<string,Profile>>('profiles',{});
  if (name && !Object.prototype.hasOwnProperty.call(profiles,name)) throw new Error('Unknown commit profile: ' + name);
  const profile = profiles[name] ?? {};
  const edits = {...options, format:profile.format ?? options.format, organize:profile.organize ?? options.organize};
  const todo = profile.todo ?? (options.todo ? 'warn' : 'off');
  let tree = await git.stagedTree(signal);
  let disk = await snapshot(root,files);
  verifyPreview(preview,disk);
  let ranges = selectedLines(await git.checkPatch(signal));
  const unstaged = await git.unstagedCheckPaths([...ranges.keys()],signal);
  if (edits.format || edits.organize) {
    if (unstaged.size) throw new Error('Unstaged changes in ' + [...unstaged][0] + '. Disable automatic edits or stage the file.');
    const changed: string[] = [];
    for (const [path,lines] of ranges) {
      if (await updateDocument(vscode.Uri.joinPath(root,path),edits,lines)) {
        changed.push(path);
        disk.set(path,(await snapshot(root,[path])).get(path)!);
      }
    }
    if (tree !== await git.stagedTree(signal)) throw new Error('Index changed during checks.');
    if (changed.length) {
      await git.stageChanges(changed,false,signal);
      tree = await git.stagedTree(signal);
      ranges = selectedLines(await git.checkPatch(signal));
    }
  }
  let errors = 0, warnings = 0;
  const selection = new Map<string,Lines[]>();
  for (const [path,lines] of ranges) {
    const uri = vscode.Uri.joinPath(root,path);
    if (vscode.workspace.textDocuments.some(doc => doc.uri.fsPath === uri.fsPath && doc.isDirty))
      throw new Error('Save changes to ' + path + ' and retry.');
    const mapped = unstaged.has(path) ? onDisk(lines,await git.checkPatch(signal,path)) : lines;
    if (!mapped.length) continue;
    selection.set(path,mapped);
    if (profile.errors === 'off' && profile.warnings === 'off') continue;
    for (const diagnostic of vscode.languages.getDiagnostics(uri)) {
      if (!intersects(diagnostic.range,mapped)) continue;
      if (diagnostic.severity === vscode.DiagnosticSeverity.Error && profile.errors !== 'off') errors++;
      if (diagnostic.severity === vscode.DiagnosticSeverity.Warning && profile.warnings !== 'off') warnings++;
    }
  }
  const todos = todo !== 'off' ? await git.stagedTodos(signal) : {count:0,preview:''};
  const whitespace = profile.trailingWhitespace ?? 'off';
  const dirty = whitespace === 'off' ? new Map<string, number[]>() : trailingWhitespace(await git.checkPatch(signal));
  const results: Mode[] = [];
  if (dirty.size) results.push(whitespace);
  if (errors) results.push(profile.errors ?? 'warn');
  if (warnings) results.push(profile.warnings ?? 'warn');
  if (todos.count) results.push(todo);
  let failure = '';
  if (profile.task && profile.taskFailure !== 'off' && selection.size) {
    try {
      const code = await runTask(root,profile,selection,signal);
      if (code !== 0) failure = profile.task + ' failed (exit ' + (code ?? 'unknown') + ')';
    } catch (error) {
      if (error instanceof vscode.CancellationError) return false;
      failure = String(error);
    }
    if (failure) results.push(profile.taskFailure ?? 'block');
  }
  const outcome = decision(results);
  if (outcome !== 'pass') {
    const proceed = 'Commit Anyway', problems = 'Review Problems', diff = 'Review TODO Diff';
    const fix = 'Trim Selected Lines and Review';
    const canFix = dirty.size && [...dirty.keys()].every(path => !unstaged.has(path));
    const blocked = outcome === 'block';
    const choice = await vscode.window.showWarningMessage(
      (blocked ? 'Commit blocked. ' : '') + `Errors: ${errors} · Warnings: ${warnings} · New TODO/FIXME lines: ${todos.count}`,
      {modal:true,detail:[errors && 'Errors: ' + (profile.errors ?? 'warn'),warnings && 'Warnings: ' + (profile.warnings ?? 'warn'),
        dirty.size && 'Trailing whitespace (' + whitespace + '): ' + [...dirty.keys()].join(', '),
        todos.count && 'TODO/FIXME: ' + todo, failure && (profile.taskFailure ?? 'block') + ': ' + failure].filter(Boolean).join('\n')},
      ...(!blocked ? [proceed] : []), ...(errors || warnings ? [problems] : []), ...(todos.count ? [diff] : []), ...(canFix ? [fix] : []));
    if (choice === fix && canFix) {
      verifyPreview(disk, await snapshot(root,files));
      if (tree !== await git.stagedTree(signal)) throw new Error('Index changed during checks.');
      const edit = new vscode.WorkspaceEdit();
      for (const [path, lines] of dirty) {
        const uri = vscode.Uri.joinPath(root,path);
        const doc = await vscode.workspace.openTextDocument(uri);
        if (doc.isDirty) throw new Error('Save changes and retry.');
        for (const line of lines) {
          const text = doc.lineAt(line).text;
          edit.delete(uri, new vscode.Range(line, text.replace(/[ \t]+$/, '').length, line, text.length));
        }
      }
      if (!await vscode.workspace.applyEdit(edit)) throw new Error('Could not trim whitespace.');
      void vscode.window.showInformationMessage('Review, save and stage the trimmed lines before retrying.');
      return false;
    }
    if (choice === problems) await vscode.commands.executeCommand('workbench.actions.view.problems');
    if (choice === diff) await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({language:'diff',content:todos.preview}));
    if (blocked || choice !== proceed) return false;
  }
  verifyPreview(disk,await snapshot(root,files));
  if (tree !== await git.stagedTree(signal)) throw new Error('Index changed during checks.');
  return !signal?.aborted;
}
