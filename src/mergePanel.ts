import { webviewSecurity } from './webviewSecurity';
import * as vscode from 'vscode';
import { lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isRecord, isRepositoryPath } from './validation';
import { errorMessage } from './gitApi';
import { detectOperation, gitDirectory, OperationState } from './gitOperation';
import { GitService } from './gitService';
import { historyStack, mergeStages } from './merge';
import { mergeClient, styles } from './mergeClient';

async function snapshot(path: string) {
  if (await realpath(dirname(path)) !== dirname(path)) throw new Error('Cannot merge through a symbolic link.');
  const stat = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Only regular files can be merged.');
  return readFile(path);
}

export async function openMergePanel(git: GitService, initial: OperationState, refresh: () => Promise<void>, file?: string) {
  const [directory, root] = await Promise.all([gitDirectory(git), realpath(git.repository)]);
  const panel = vscode.window.createWebviewPanel('ideaGitGraph.merge', 'Conflicts Dashboard', vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
  const view = panel.webview;
  const known = new Set(initial.conflicts);
  const controller = new AbortController();
  const { signal } = controller;
  const post = (message: object) => !signal.aborted && view.postMessage(message);
  const detect = () => detectOperation(git, directory, signal);
  let operation = initial.operation === 'bisect' ? undefined : initial.operation;
  let current: Awaited<ReturnType<typeof load>> | undefined;
  let busy = false;
  async function load(name: string) {
    const path = join(root, name);
    const stages = await git.mergeStages(name, signal);
    const disk = await snapshot(path);
    const eol = (disk?.toString() || stages.left || stages.right || '').includes('\r\n') ? '\r\n' : '\n';
    const normalize = (s: string | null) => s?.replace(/\r\n/g, '\n') ?? null;
    const pieces = mergeStages(normalize(stages.base), normalize(stages.left), normalize(stages.right));
    return { name, path, stages, disk, eol, pieces };
  }
  async function update() {
    const state = await detect();
    operation = state?.operation === 'bisect' ? undefined : state?.operation;
    const conflicts = new Set(state?.conflicts);
    conflicts.forEach(name => known.add(name));
    await post({ type: 'status', label: state?.label ?? 'No conflicts', operation,
      files: [...known].map(name => ({ name, unresolved: conflicts.has(name) })) });
  }
  async function confirm(message: string, action: string) {
    return await vscode.window.showWarningMessage(message, { modal: true, detail: git.repository }, action) === action;
  }
  const messages = view.onDidReceiveMessage(async (msg: unknown) => {
    if (busy || signal.aborted || !vscode.workspace.isTrusted || !isRecord(msg) || typeof msg.type !== 'string') return;
    if (!['ready', 'refresh', 'open', 'save', 'operation'].includes(msg.type)) return;
    if (msg.dirty !== undefined && typeof msg.dirty !== 'boolean') return;
    busy = true;
    try {
      if (msg.dirty && !await confirm('Discard unsaved merge edits?', 'Discard')) return;
      if (msg.type === 'ready') {
        await update();
        if (!file) return;
      }
      if (msg.type === 'refresh') return await update();
      if (msg.type === 'open' || msg.type === 'ready') {
        const name = msg.type === 'ready' ? file : msg.name;
        if (!isRepositoryPath(name) || !known.has(name)) return;
        const next = await load(name);
        if (signal.aborted) return;
        current = next;
        panel.title = 'Merge · ' + next.name;
        await post({ type: 'file', name: next.name, pieces: next.pieces,
          leftDeleted: next.stages.left === null, rightDeleted: next.stages.right === null });
      }
      if (msg.type === 'save' && current && msg.name === current.name && typeof msg.text === 'string'
          && !msg.text.includes('\0') && typeof msg.pending === 'boolean' && typeof msg.remove === 'boolean') {
        const { name, path, stages, disk, eol } = current;
        if ((msg.pending || /^(?:<{7}|={7}|>{7}|\|{7})/m.test(msg.text)) &&
          !await confirm('Unresolved changes or conflict markers remain in ' + name + '. Stage anyway?', 'Stage Anyway')) return;
        const remove = msg.remove && !msg.text && (stages.left === null || stages.right === null);
        if (remove && !await confirm('Stage deletion of ' + name + '?', 'Delete & Stage')) return;
        if (await git.mergeIndex(name, signal) !== stages.index ||
          !diskEqual(disk, await snapshot(path)) ||
          vscode.workspace.textDocuments.some(doc => doc.uri.fsPath === join(git.repository, name) && doc.isDirty))
          throw new Error('The index or file changed, or has unsaved edits. Review it and reopen the merge tool.');
        if (signal.aborted) return;
        if (remove) {
          if (disk) await unlink(path);
        } else {
          await writeFile(path, msg.text.replace(/\n/g, eol), { flag: disk ? 'w' : 'wx' });
          if (current) current.disk = await snapshot(path);
        }
        await git.stage([name]);
        current = undefined;
        panel.title = 'Conflicts Dashboard';
        await post({ type: 'close' });
        await update();
        await refresh();
      }
      if (msg.type === 'operation' && operation && msg.operation === operation &&
        (msg.action === 'continue' || msg.action === 'abort' || msg.action === 'skip') && !(operation === 'merge' && msg.action === 'skip')) {
        const action = msg.action;
        if (action !== 'continue' && !await confirm((action === 'abort' ? 'Abort ' : 'Skip a step in ') + operation + '? Local resolutions may be lost.', 'Proceed')) return;
        if ((await detect())?.operation !== operation) return await update();
        try { await git.resolveOperation(operation, action); }
        finally {
          current = undefined;
          panel.title = 'Conflicts Dashboard';
          await post({ type: 'close' });
          await update();
          await refresh();
        }
      }
    } catch (error) { if (!signal.aborted) void vscode.window.showErrorMessage(errorMessage(error)); }
            finally { busy = false; await post({ type: 'idle' }); }
  });
  panel.onDidDispose(() => {
    controller.abort();
    messages.dispose();
    current = undefined;
    known.clear();
  });
  const { nonce, meta } = webviewSecurity(view, { inlineStyle: true });
  view.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    ${meta}
    <style nonce="${nonce}">${styles}</style></head><body><header></header><nav></nav><section></section><main></main>
    <script nonce="${nonce}">(${mergeClient})(acquireVsCodeApi(), ${historyStack})</script></body></html>`;
}

function diskEqual(a: Buffer | null, b: Buffer | null) {
  return a === null ? b === null : b !== null && a.equals(b);
}
