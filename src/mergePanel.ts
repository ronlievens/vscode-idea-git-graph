/// <reference lib="dom" />
import { webviewSecurity, webviewSender } from './webviewSecurity';
import * as vscode from 'vscode';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { isWebviewMessage, isRepositoryPath } from './validation';
import { errorMessage, getGitApi } from './gitApi';
import { detectOperation, gitDirectory, OperationState } from './gitOperation';
import { GitService } from './gitService';

import { acceptConflict, conflictSides, scanConflicts } from './conflictTracker';

const lastConflict = new Map<string, { path: string, line: number }>();

export async function navigateConflict(git: GitService, direction: 1 | -1) {
  const editor = vscode.window.activeTextEditor;
  const paths = (await git.unmergedPaths()).filter(isRepositoryPath).map(name => join(git.repository, name));
  if (!paths.length) {
    lastConflict.delete(git.repository);
    return vscode.window.showInformationMessage('No unresolved conflicts.');
  }
  const cursor = editor && paths.includes(editor.document.uri.fsPath)
    ? { path: editor.document.uri.fsPath, line: editor.selection.active.line }
    : lastConflict.get(git.repository);
  const index = cursor ? paths.indexOf(cursor.path) : -1;
  const start = index >= 0 ? index : direction > 0 ? 0 : paths.length - 1;
  for (let i = 0; i < paths.length + Number(index >= 0); i++) {
    const path = paths[(start + direction * i + paths.length) % paths.length];
    const { lines } = await scanConflicts(path);
    // Unmerged paths without markers (e.g. delete/modify) are still actionable.
    const targets = lines.length ? lines : [0];
    if (direction < 0) lines.reverse();
    const line = targets.find(n => i !== 0 || index < 0 || (n - cursor!.line) * direction > 0);
    if (line === undefined) continue;
    lastConflict.set(git.repository, { path, line });
    if (!lines.length) return vscode.commands.executeCommand('git.openMergeEditor', vscode.Uri.file(path));
    const selection = new vscode.Range(line, 0, line, 0);
    await vscode.window.showTextDocument(vscode.Uri.file(path), { selection });
    return;
  }
}

const panels = new Map<string, () => Promise<void>>();

export async function openMergePanel(git: GitService, initial: OperationState, refresh: () => Promise<void>, file?: string) {
  const directory = await gitDirectory(git);
  let head = await git.headHash();
  const existing = panels.get(git.repository);
  if (existing && !file) return existing();
  const panel = vscode.window.createWebviewPanel('ideaGitGraph.merge', 'Conflicts Dashboard', vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
  const view = panel.webview;
  const known = new Set(initial.conflicts);
  const controller = new AbortController();
  const { signal } = controller;
  const post = webviewSender(view, () => !signal.aborted);
  const detect = () => detectOperation(git, directory, signal);
  let operation = initial.operation === 'bisect' ? undefined : initial.operation;
  let stash = false;
  let busy = false;
  async function update() {
    const state = await detect();
    operation = state?.operation === 'bisect' ? undefined : state?.operation;
    const conflicts = new Set(state?.conflicts);
    const currentHead = await git.headHash(signal);
    if (head !== currentHead) {
      known.clear();
      stash = false;
      head = currentHead;
    }
    const resolved = await git.resolvedConflicts(signal);
    const files = [];
    let scanBudget = conflicts.size <= 50 ? 4 * 1024 * 1024 : 0;
    for (const name of conflicts) {
      if (!isRepositoryPath(name)) continue;
      known.add(name);
      const path = join(git.repository, name);
      const size = scanBudget && (await lstat(path).catch(() => undefined))?.size;
      if (!size || size > scanBudget) {
        files.push({ name, unresolved: true });
        continue;
      }
      scanBudget -= size;
      const scan = await scanConflicts(path, signal);
      stash ||= scan.stash;
      files.push({ name, unresolved: true, count: scan.lines.length });
    }
    for (const name of resolved) {
      if (!conflicts.has(name) && isRepositoryPath(name) && (operation || known.has(name))) {
        known.add(name);
        files.push({ name, unresolved: false });
      }
    }
    const context = operation ?? (stash ? 'stash' : undefined);
    await post({ type: 'status', label: context === 'stash' ? 'Stash Apply' : state?.label ?? 'No conflicts',
      sides: conflictSides(context), operation, files });
  }
  async function confirm(message: string, action: string) {
    return await vscode.window.showWarningMessage(message, { modal: true, detail: git.repository }, action) === action;
  }
  const messages = view.onDidReceiveMessage(async (msg: unknown) => {
    if (busy || signal.aborted || !vscode.workspace.isTrusted || !isWebviewMessage(msg) || typeof msg.type !== 'string') return;
    if (!['ready', 'refresh', 'open', 'accept', 'preview', 'reset', 'next', 'previous', 'operation'].includes(msg.type)) return;
    busy = true;
    try {
      if (msg.type === 'ready') {
        await update();
        if (!file) return;
      }
      if (msg.type === 'refresh') return await update();
      if (msg.type === 'next' || msg.type === 'previous') {
        await navigateConflict(git, msg.type === 'next' ? 1 : -1);
      }
      if (msg.type === 'accept') {
        const { name, side } = msg;
        if (!isRepositoryPath(name) || !known.has(name) || (side !== 'Yours' && side !== 'Theirs')) return;
        if (!await confirm('Replace the entire file and stage it? ' + name, 'Accept ' + side) || signal.aborted) return;
        if (vscode.workspace.textDocuments.some(doc => doc.uri.fsPath === join(git.repository, name) && doc.isDirty))
          throw new Error('Save or discard unsaved edits first.');
        try { await acceptConflict(git, name, side, head); }
        finally { await update(); await refresh(); }
      }
      if (msg.type === 'reset') {
        const name = msg.name;
        if (!isRepositoryPath(name) || !known.has(name) || !(await git.resolvedConflicts(signal)).has(name)) return;
        if (!await confirm('Discard the staged resolution for ' + name + ' and recreate the conflict?', 'Reset Conflict')) return;
        if (signal.aborted) return;
        const path = join(git.repository, name);
        if (vscode.workspace.textDocuments.some(doc => doc.uri.fsPath === path && doc.isDirty)) {
          throw new Error('Save or discard unsaved edits first.');
        }
        await git.reopenConflict(name, head);
        await update();
        await refresh();
      }
      if (msg.type === 'preview' || msg.type === 'open' || msg.type === 'ready') {
        const name = msg.type === 'ready' ? file : msg.name;
        if (!isRepositoryPath(name) || !known.has(name)) return;
        const state = await detect();
        if (signal.aborted) return;
        if (!state?.conflicts.includes(name)) return await update();
        const resourceUri = vscode.Uri.file(join(git.repository, name));
        if (msg.type === 'preview') {
          if (msg.side !== 'Yours' && msg.side !== 'Theirs') return;
          const api = await getGitApi();
          if (!api) throw new Error('Enable the built-in Git extension for previews.');
          const side = api.toGitUri(resourceUri, msg.side === 'Yours' ? ':2' : ':3');
          await vscode.commands.executeCommand('vscode.diff', resourceUri, side, name + ' — Preview Accept ' + msg.side);
          return;
        }
        await vscode.commands.executeCommand('git.openMergeEditor', resourceUri);
      }
      if (msg.type === 'operation' && operation && msg.operation === operation &&
        (msg.action === 'continue' || msg.action === 'abort' || msg.action === 'skip') && !(operation === 'merge' && msg.action === 'skip')) {
        const action = msg.action;
        if (action !== 'continue' && !await confirm((action === 'abort' ? 'Abort ' : 'Skip a step in ') + operation + '? Local resolutions may be lost.', 'Proceed')) return;
        const current = await detect();
        if (current?.operation !== operation || (action === 'continue' && current.conflicts.length)) return await update();
        try { await git.resolveOperation(operation, action); }
        finally {
          await update();
          await refresh();
        }
      }
    } catch (error) { if (!signal.aborted) void vscode.window.showErrorMessage(errorMessage(error)); }
    finally { busy = false; await post({ type: 'idle' }); }
  });
  async function refreshPanel() {
    if (!panel.active || busy || signal.aborted || !vscode.workspace.isTrusted) return;
    busy = true;
    try { await update(); }
    catch (error) { if (!signal.aborted) void vscode.window.showErrorMessage(errorMessage(error)); }
    finally { busy = false; await post({ type: 'idle' }); }
  }
  const reveal = async () => {
    panel.reveal();
    await refreshPanel();
  };
  panels.set(git.repository, reveal);
  const focus = panel.onDidChangeViewState?.(refreshPanel);
  panel.onDidDispose(() => {
    if (panels.get(git.repository) === reveal) panels.delete(git.repository);
    focus?.dispose();
    controller.abort();
    messages.dispose();
    known.clear();
  });
  const { nonce, meta } = webviewSecurity(view);
  view.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    ${meta}
    <style nonce="${nonce}">${styles}</style></head><body><header></header><nav></nav>
    <script nonce="${nonce}">(${dashboard})(acquireVsCodeApi())</script></body></html>`;
}

const styles = `
body{margin:0;padding:0;display:flex;flex-direction:column;height:100vh;color:var(--vscode-editor-foreground);background:var(--vscode-editor-background)}
header,nav div{display:flex;align-items:center;gap:6px;padding:7px 10px;flex-wrap:wrap;border-bottom:1px solid var(--vscode-panel-border)}
h3,p{margin:10px}p{width:100%;margin:0}
strong{margin-right:auto;overflow-wrap:anywhere}button{font:inherit;border:0;border-radius:3px;padding:4px 8px;cursor:pointer;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
button:hover{background:var(--vscode-button-secondaryHoverBackground)}button:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}
.current{background:var(--vscode-merge-currentContentBackground)}
.current > span{background:var(--vscode-merge-currentHeaderBackground)}
.incoming{background:var(--vscode-merge-incomingContentBackground)}
.incoming > span{background:var(--vscode-merge-incomingHeaderBackground)}
.common{background:var(--vscode-merge-commonContentBackground)}
.common > span{background:var(--vscode-merge-commonHeaderBackground)}
.unresolved{color:var(--vscode-gitDecoration-conflictingResourceForeground,var(--vscode-errorForeground))}
header span{display:inline-block;padding:2px 6px;margin-right:6px;border:1px solid var(--vscode-contrastBorder)}
.badge{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);padding:3px 8px;border-radius:12px}
`;

function dashboard(api: { postMessage(msg: unknown): void }) {
  const header = document.querySelector('header')!, nav = document.querySelector('nav')!;
  function add<K extends keyof HTMLElementTagNameMap>(parent: ParentNode, tag: K, text = '', cls = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = cls;
    parent.append(node);
    return node;
  }
  function button(parent: Element, label: string, click: () => void) {
    add(parent, 'button', label).onclick = click;
  }
  function send(msg: object) {
    document.body.inert = true;
    api.postMessage(msg);
  }
  window.onmessage = ({ data }) => {
    if (data.type === 'idle') document.body.inert = false;
    if (data.type === 'status') {
      header.replaceChildren();
      nav.replaceChildren();
      function heading(side: string, title: string, value: string) {
        const line = add(header, 'p', '', side);
        add(line, 'span', title);
        line.append(value);
      }
      heading('common', 'Conflicts', data.label);
      heading('current', 'Yours (Local/Current)', data.sides[0]);
      heading('incoming', 'Theirs (Incoming)', data.sides[1]);
      button(header, 'Previous Unresolved Conflict', () => send({ type: 'previous' }));
      button(header, 'Next Unresolved Conflict', () => send({ type: 'next' }));
      button(header, 'Refresh', () => send({ type: 'refresh' }));
      if (data.operation) for (const action of ['Continue', 'Skip', 'Abort']) {
        if (action === 'Skip' && data.operation === 'merge') continue;
        if (action === 'Continue' && data.files.some((f: { unresolved: boolean }) => f.unresolved)) continue;
        button(header, action + ' ' + data.operation[0].toUpperCase() + data.operation.slice(1), () => send({ type: 'operation', operation: data.operation, action: action.toLowerCase() }));
      }
      for (const unresolved of [true, false]) {
        const files = data.files.filter((file: { unresolved: boolean }) => file.unresolved === unresolved);
        add(nav, 'h3', (unresolved ? 'Unresolved Conflicts' : 'Resolved (Staged)') + ' (' + files.length + ')');
        for (const { name, count } of files) {
          const row = add(nav, 'div');
          add(row, 'strong', name, unresolved ? 'unresolved' : '');
          if (unresolved) {
            if (count !== undefined) add(row, 'span', count + (count === 1 ? ' conflict' : ' conflicts'), 'badge');
            for (const side of ['Yours', 'Theirs']) {
              button(row, side === 'Yours' ? 'Accept Yours (Current)' : 'Accept Theirs (Incoming)', () => send({ type: 'accept', name, side }));
              button(row, 'Preview Accept ' + side, () => send({ type: 'preview', name, side }));
            }
            button(row, 'Open 3-Way Merge Editor', () => send({ type: 'open', name }));
          } else button(row, 'Re-open / Reset Conflict', () => send({ type: 'reset', name }));
        }
      }
    }
  };
  send({ type: 'ready' });
}
