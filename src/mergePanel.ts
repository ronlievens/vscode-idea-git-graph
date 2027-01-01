/// <reference lib="dom" />
import { panelKeys } from './panelKeys';
import { createHash } from 'node:crypto';
import { resolveWithUndo } from './reflogUndo';
import { webviewSecurity, webviewSender } from './webviewSecurity';
import * as vscode from 'vscode';
import { canHighlightMerge, highlightMerge, Highlight } from './mergeTokens';
import { MergeLimitError, loadMerge, snapshot, resolveChange, Hunk } from './threeWay';
import { gitText } from './gitProcess';
import { lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isWebviewMessage, isRepositoryPath } from './validation';
import { errorMessage, getGitApi } from './gitApi';
import { detectOperation, gitDirectory, OperationState } from './gitOperation';
import { GitService } from './gitService';

import { acceptConflicts, conflictBranches, conflictStages, conflictSides, scanConflicts } from './conflictTracker';

const lastConflict = new Map<string, { path: string, line: number }>();

export async function navigateConflict(git: GitService, direction: 1 | -1) {
  const editor = vscode.window.activeTextEditor;
  const names = (await git.unmergedPaths()).filter(isRepositoryPath);
  const paths = names.map(name => join(git.repository, name));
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
    if (!lines.length) return openMergePanel(git, { label: 'Conflicts', conflicts: names }, async () => {}, names[paths.indexOf(path)]);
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
  let active: Awaited<ReturnType<typeof loadMerge>> | undefined;
  let openedHead = '';
  let transfer = '', transferId = 0;
  let highlightUri: vscode.Uri | undefined;
  const tokenJobs: AbortController[] = [];
  const cancelTokens = () => tokenJobs.splice(0).forEach(job => job.abort());
  const latest = [0, 0, 0];
  const chunkSize = 64 * 1024;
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
    const stages = await conflictStages(git);
    const files = [];
    let scanBudget = conflicts.size <= 50 ? 4 * 1024 * 1024 : 0;
    for (const name of conflicts) {
      if (!isRepositoryPath(name)) continue;
      const present = stages.get(name);
      const kind = present?.has(2) && present.has(3) ? 'Content' : 'Delete/modify';
      known.add(name);
      const path = join(git.repository, name);
      const size = scanBudget && (await lstat(path).catch(() => undefined))?.size;
      if (!size || size > scanBudget) {
        files.push({ name, kind, unresolved: true });
        continue;
      }
      scanBudget -= size;
      const scan = await scanConflicts(path, signal);
      stash ||= scan.stash;
      files.push({ name, kind, unresolved: true, count: scan.lines.length });
    }
    for (const name of resolved) {
      if (!conflicts.has(name) && isRepositoryPath(name) && (operation || known.has(name))) {
        known.add(name);
        files.push({ name, unresolved: false });
      }
    }
    const context = operation ?? (stash ? 'stash' : undefined);
    await post({ type: 'status', label: context === 'stash' ? 'Stash Apply' : state?.label ?? 'No conflicts',
      branches: await conflictBranches(git, directory, context), sides: conflictSides(context), operation, editing: state?.editing, files });
  }
  async function confirm(message: string, action: string) {
    return await vscode.window.showWarningMessage(message, { modal: true, detail: git.repository }, action) === action;
  }
  const messages = view.onDidReceiveMessage(async (msg: unknown) => {
    if (!signal.aborted && vscode.workspace.isTrusted && isWebviewMessage(msg) && msg.type === 'tokens') {
      const { id, pane, start, end, request } = msg;
      if (!active || id !== transferId || !highlightUri || typeof pane !== 'number' || ![0, 1, 2].includes(pane) ||
          typeof request !== 'number' || !Number.isSafeInteger(request) || request <= latest[pane] ||
          typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || end <= start || end - start > 128 * 1024) return;
      tokenJobs[pane]?.abort();
      const job = tokenJobs[pane] = new AbortController();
      latest[pane] = request;
      const { yours, base, theirs } = active.model;
      const text = [yours, base, theirs][pane].slice(start, end);
      const highlight = await highlightMerge(vscode, highlightUri, [text], job.signal);
      if (highlight && !job.signal.aborted && !signal.aborted && id === transferId && latest[pane] === request)
        await post({ type: 'tokens', id, request, pane, highlight });
      return;
    }
    if (!signal.aborted && vscode.workspace.isTrusted && isWebviewMessage(msg) && msg.type === 'chunk') {
      if (msg.id !== transferId || !transfer || typeof msg.offset !== 'number' || !Number.isSafeInteger(msg.offset) ||
          msg.offset < 0 || msg.offset >= transfer.length || msg.offset % chunkSize) return;
      const data = transfer.slice(msg.offset, msg.offset + chunkSize);
      const done = msg.offset + data.length === transfer.length;
      if (done) transfer = '';
      await post({ type: 'chunk', id: transferId, offset: msg.offset, data, done });
      return;
    }
    if (busy || signal.aborted || !vscode.workspace.isTrusted || !isWebviewMessage(msg) || typeof msg.type !== 'string') return;
    if (!['ready', 'refresh', 'open', 'native', 'stage', 'accept', 'preview', 'reset', 'next', 'previous', 'operation'].includes(msg.type)) return;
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
        const side = msg.side;
        const names = Array.isArray(msg.names) ? msg.names : [msg.name];
        if (!names.length || !names.every(name => isRepositoryPath(name) && known.has(name)) ||
            (side !== 'Yours' && side !== 'Theirs')) return;
        const stages = await conflictStages(git);
        if (!names.every(name => stages.has(name))) return await update();
        const paths = names.map(name => (stages.get(name)!.has(side === 'Yours' ? 2 : 3) ? '' : 'Delete: ') + name);
        const before = head;
        if (!await confirm('Replace and stage ' + names.length + ' entire file(s)? Local resolutions will be lost.\n' +
            paths.join('\n'), 'Accept ' + side) || signal.aborted) return;
        const affected = new Set(names.map(name => join(git.repository, name)));
        if (vscode.workspace.textDocuments.some(doc => affected.has(doc.uri.fsPath) && doc.isDirty))
          throw new Error('Save or discard unsaved edits first.');
        try { await acceptConflicts(git, names, side, before); }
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
      if (msg.type === 'stage' && active && msg.name === active.model.name && typeof msg.result === 'string') {
        const { model: { name, deleted }, saved } = active;
        const path = join(git.repository, name);
        const remove = !!deleted && msg.remove === true && !msg.result;
        if (!await confirm((remove ? 'Delete and stage ' : 'Replace the working copy with Result and stage ') + name + '?', 'Apply & Stage')) return;
        const [current, revision] = await Promise.all([snapshot(git.repository, name, signal), git.headHash(signal)]);
        if (revision !== openedHead || current.index !== saved.index || !current.work.equals(saved.work) ||
            vscode.workspace.textDocuments.some(doc => doc.uri.fsPath === path && doc.isDirty))
          throw new Error('Conflict or working copy changed. Save edits and reopen the merge.');
        signal.throwIfAborted();
        if (remove) await gitText(git.repository, ['rm', '--', name]);
        else {
          const result = saved.work.includes('\r\n') ? msg.result.replace(/\r?\n/g, '\r\n') : msg.result;
          await writeFile(path, result);
          await gitText(git.repository, ['add', '--', name]);
        }
        cancelTokens();
        active = undefined;
        await post({ type: 'staged' });
        await update();
        await refresh();
      }
      if (msg.type === 'native' || msg.type === 'preview' || msg.type === 'open' || msg.type === 'ready') {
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
        if (msg.type === 'native') {
          await vscode.commands.executeCommand('git.openMergeEditor', resourceUri);
          return;
        }
        openedHead = head;
        cancelTokens();
        try {
          active = await loadMerge(git.repository, name, signal);
        } catch (error) {
          if (signal.aborted || !(error instanceof MergeLimitError)) throw error;
          const action = 'Open raw';
          if (await vscode.window.showWarningMessage(errorMessage(error), action) === action && !signal.aborted)
            await vscode.commands.executeCommand('vscode.open', resourceUri);
          return;
        }
        const model = active.model;
        highlightUri = canHighlightMerge(vscode, resourceUri, [model.yours, model.base, model.theirs]) ? resourceUri : undefined;
        latest.fill(0);
        const key = createHash('sha256').update(name).update(active.saved.index).update(active.saved.work).digest('hex');
        if (signal.aborted) return;
        transfer = JSON.stringify({ model, highlight: !!highlightUri, key });
        await post({ type: 'merge', id: ++transferId });
      }
      if (msg.type === 'operation' && msg.action === 'amend' && operation === 'rebase') {
        if (!await confirm('Amend the stopped commit with staged changes and continue?', 'Amend & Continue')) return;
        const current = await detect();
        if (!current?.editing || head !== await git.headHash(signal)) return await update();
        await gitText(git.repository, ['commit', '--amend', '--no-edit'], { signal });
        try { await resolveWithUndo(git, 'rebase', 'continue', refresh); }
        finally { await update(); await refresh(); }
        return;
      }
      if (msg.type === 'operation' && operation && msg.operation === operation &&
        (msg.action === 'continue' || msg.action === 'abort' || msg.action === 'skip') && !(operation === 'merge' && msg.action === 'skip')) {
        const action = msg.action;
        if (action !== 'continue' && !await confirm((action === 'abort' ? 'Abort ' : 'Skip a step in ') + operation + '? Local resolutions may be lost.', 'Proceed')) return;
        const current = await detect();
        if (current?.operation !== operation || (action === 'continue' && current.conflicts.length)) return await update();
        try { await resolveWithUndo(git, operation, action, refresh); }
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
    cancelTokens();
    controller.abort();
    messages.dispose();
    known.clear();
  });
  const { nonce, meta } = webviewSecurity(view);
  view.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    ${meta}
    <style nonce="${nonce}">${styles}</style></head><body><header></header><nav></nav>
    <script nonce="${nonce}">(${panelKeys})();(${dashboard})(acquireVsCodeApi(), ${resolveChange})</script></body></html>`;
}

const styles = `
main,section{display:flex;flex-direction:column;min-height:0;flex:1}
main div{display:flex;flex-wrap:wrap;gap:5px;padding:5px;align-items:center}
article{display:flex;flex:1;min-height:0}
section{min-width:0;border:1px solid var(--vscode-panel-border)}
section pre{height:4em;overflow:auto;padding:4px;margin:0;font-family:var(--vscode-editor-font-family)}
.editor{position:relative;flex:1;min-height:0}
.editor code,.editor textarea{position:absolute;inset:0;box-sizing:border-box;width:100%;height:100%;padding:2px;margin:0;resize:none;white-space:pre;font:var(--vscode-editor-font-size) var(--vscode-editor-font-family);line-height:20px;color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);border:0}
.editor code{overflow:hidden;pointer-events:none}
.editor samp{display:block;font:inherit}
.editor textarea.colored:not(:focus){opacity:0}
body:is(.vscode-high-contrast,.vscode-high-contrast-light) .editor textarea.colored:not(:focus){opacity:1}
body:is(.vscode-high-contrast,.vscode-high-contrast-light) button{outline:1px solid var(--vscode-contrastBorder)}
.editor textarea.colored:focus{caret-color:var(--vscode-editor-foreground)}
textarea:focus{outline:1px solid var(--vscode-list-focusOutline,var(--vscode-focusBorder));outline-offset:-1px}
.current textarea::selection{background:var(--vscode-diffEditor-removedTextBackground)}
.incoming textarea::selection{background:var(--vscode-diffEditor-insertedTextBackground)}
body:has(main) :is(header,nav){display:none}

body{margin:0;padding:0;display:flex;flex-direction:column;height:100vh;color:var(--vscode-editor-foreground);background:var(--vscode-editor-background)}
header,nav div{display:flex;align-items:center;gap:6px;padding:7px 10px;flex-wrap:wrap;border-bottom:1px solid var(--vscode-panel-border)}
h3,p{margin:10px}p{width:100%;margin:0}
strong{margin-right:auto;overflow-wrap:anywhere}button{font:inherit;border:0;border-radius:3px;padding:4px 8px;cursor:pointer;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
button:hover{background:var(--vscode-button-secondaryHoverBackground)}button:focus-visible,textarea:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:-2px}
.current{background:var(--vscode-merge-currentContentBackground, var(--vscode-diffEditor-removedTextBackground, var(--vscode-editor-selectionBackground)))}
.current > span{background:var(--vscode-merge-currentHeaderBackground, var(--vscode-diffEditor-removedTextBackground, var(--vscode-editor-selectionBackground)))}
.incoming{background:var(--vscode-merge-incomingContentBackground, var(--vscode-diffEditor-insertedTextBackground, var(--vscode-editor-selectionBackground)))}
.incoming > span{background:var(--vscode-merge-incomingHeaderBackground, var(--vscode-diffEditor-insertedTextBackground, var(--vscode-editor-selectionBackground)))}
.common{background:var(--vscode-merge-commonContentBackground, var(--vscode-diffEditor-insertedTextBackground, var(--vscode-editor-selectionBackground)))}
.common > span{background:var(--vscode-merge-commonHeaderBackground, var(--vscode-diffEditor-insertedTextBackground, var(--vscode-editor-selectionBackground)))}
.unresolved{color:var(--vscode-gitDecoration-conflictingResourceForeground,var(--vscode-errorForeground))}
header span{display:inline-block;padding:2px 6px;margin-right:6px;border:1px solid var(--vscode-contrastBorder)}
.badge{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);padding:3px 8px;border-radius:12px}
`;

function dashboard(api: { postMessage(msg: unknown): void; getState(): any; setState(value: unknown): void }, resolve: typeof resolveChange) {
  const header = document.querySelector('header')!, nav = document.querySelector('nav')!;
  function add<K extends keyof HTMLElementTagNameMap>(parent: ParentNode, tag: K, text = '', cls = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = cls;
    parent.append(node);
    return node;
  }
  function button(parent: Element, label: string, click: () => void) {
    const control = add(parent, 'button', label);
    const group = parent.closest('section')?.getAttribute('aria-label');
    if (group) control.setAttribute('aria-label', label + ' · ' + group);
    control.onclick = click;
  }
  function send(msg: object) {
    document.body.inert = true;
    api.postMessage(msg);
  }
  const tokenReplies = new Map<number, (request: number, highlight: Highlight) => void>();
  function edit(model: Awaited<ReturnType<typeof loadMerge>>['model'], key: string, highlight: boolean) {
    const { name, hunks, deleted } = model;
    const originals = [model.yours, model.base, model.theirs];
    tokenReplies.clear();
    const main = add(document.body, 'main');
    const bar = add(main, 'div');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Conflict actions');
    add(bar, 'strong', name);
    const status = add(bar, 'span');
    status.setAttribute('role', 'status');
    const panes = add(main, 'article');
    panes.setAttribute('aria-label', 'Three-way merge');
    const fields = ['Yours', 'Result', 'Theirs'].map((title, i) => {
      const section = add(panes, 'section', '', ['current', 'common', 'incoming'][i]);
      section.setAttribute('role', 'group');
      section.setAttribute('aria-label', title);
      const row = add(section, 'div');
      add(row, 'strong', title + (deleted === title ? ' (deleted)' : ''));
      if (i !== 1) {
        const side = i ? 'theirs' : 'yours';
        button(row, 'Accept', () => apply(h => h[side], title));
        button(row, 'Append', () => apply(h => result.value.slice(h.start, h.end) + h[side]));
        button(row, 'Ignore', () => apply(h => h[i ? 'yours' : 'theirs'], i ? 'Yours' : 'Theirs'));
      } else {
        button(row, 'Combine', () => apply(h => h.yours + h.theirs));
        button(row, 'Keep Result', () => apply(h => result.value.slice(h.start, h.end)));
      }
      add(section, 'pre');
      const editor = add(section, 'aside', '', 'editor');
      const layer = add(editor, 'code');
      layer.setAttribute('aria-hidden', 'true');
      const field = add(editor, 'textarea');
      field.setAttribute('aria-label', title);
      field.readOnly = i !== 1;
      field.spellcheck = false;
      field.wrap = 'off';
      field.value = originals[i];
      if (highlight) {
        const id = transferId;
        let request = 0, timer = 0;
        let visible: HTMLElement, text = '';
        tokenReplies.set(i, (response, tokens) => {
          if (request !== response || !visible?.isConnected) return;
          const spans = tokens.spans[0];
          visible.replaceChildren();
          let cursor = 0;
          for (let k = 0; k < spans.length; k += 3) {
            visible.append(text.slice(cursor, spans[k]));
            // TextMate foreground overrides come exclusively from the active editor theme.
            add(visible, 'span', text.slice(spans[k], spans[k+1])).style.color = tokens.colors[spans[k+2]];
            cursor = spans[k+1];
          }
          visible.append(text.slice(cursor));
        });
        const starts = [0];
        for (let at = originals[i].indexOf('\n'); at >= 0; at = originals[i].indexOf('\n', at + 1)) starts.push(at + 1);
        const render = () => {
          if (!field.isConnected || layer.hidden) return;
          const first = Math.max(0, Math.floor(field.scrollTop / 20) - 3);
          const end = first + Math.ceil(field.clientHeight / 20) + 7;
          const start = starts[first] ?? originals[i].length;
          layer.replaceChildren();
          visible = add(layer, 'samp');
          visible.style.transform = 'translate(' + -field.scrollLeft + 'px,' + (first * 20 - field.scrollTop) + 'px)';
          text = originals[i].slice(start, starts[end]);
          visible.textContent = text;
          clearTimeout(timer);
          request++;
          timer = window.setTimeout(() => {
            if (field.isConnected && !layer.hidden) api.postMessage({ type: 'tokens', id, request, pane: i, start, end: start + text.length });
          }, 75);
        };
        field.classList.add('colored');
        let frame = 0;
        field.addEventListener('scroll', () => {
          if (!frame) frame = requestAnimationFrame(() => { frame = 0; render(); });
        });
        const observer = new ResizeObserver(() => field.isConnected ? render() : observer.disconnect());
        observer.observe(field);
        render();
      }
      return field;
    });
    const result = fields[1];
    function syncResult() {
      const original = result.value === model.base && highlight;
      result.previousElementSibling!.toggleAttribute('hidden', !original);
      result.classList.toggle('colored', original);
    }
    let last = result.value, current = 0, remove = false, timer = 0;
    const done = new Set<Hunk>();
    const drafts = api.getState() || {};
    const saved = drafts[key];
    if (saved && saved.ranges.length === hunks.length) {
      result.value = last = saved.text;
      current = saved.current;
      remove = saved.remove;
      hunks.forEach((h, i) => {
        [h.start, h.end] = saved.ranges[i];
        if (saved.ranges[i][2]) done.add(h);
      });
      syncResult();
    }
    function persist() {
      drafts[key] = { text: last, current, remove, ranges: hunks.map(h => [h.start, h.end, done.has(h)]) };
      api.setState(drafts);
    }
    const anchors = [0, 0, 0];
    let frame = 0;
    fields.forEach((field, i) => field.onscroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        fields.forEach((other, j) => {
          if (i === j) return;
          other.scrollTop = field.scrollTop - anchors[i] + anchors[j];
          other.scrollLeft = field.scrollLeft;
        });
        requestAnimationFrame(() => frame = 0);
      });
    });
    function label() {
      status.textContent = remove ? 'Delete file' : hunks.length ?
        'Change ' + (current + 1) + '/' + hunks.length + ' · ' + (hunks.length - done.size) + ' pending' : 'Identical';
    }
    function show() {
      label();
      const h = hunks[current];
      if (!h) return;
      fields.forEach((field, i) => {
        const preview = field.parentElement!.previousElementSibling!;
        const snippet = i === 0 ? h.yours : i === 2 ? h.theirs : h.base;
        preview.textContent = i === 1 ? 'Base · ' : '';
        preview.append(snippet.slice(0, 2048));
        if (!snippet || snippet.length > 2048) preview.append(snippet ? '…' : '∅');
        const start = [h.left, h.start, h.right][i];
        field.setSelectionRange(start, [h.left + h.yours.length, h.end, h.right + h.theirs.length][i]);
        const before = field.value.slice(0, start);
        anchors[i] = (before.match(/\n/g)?.length ?? 0) * 20;
        field.scrollTop = anchors[i] - field.clientHeight / 3;
      });
      result.focus({ preventScroll: true });
    }
    // Map the edited span back to the original hunk boundaries once per burst.
    function flush() {
      clearTimeout(timer);
      const text = result.value;
      if (text === last) return;
      let a = 0, b = last.length;
      const delta = text.length - b;
      while (a < Math.min(b, text.length) && last[a] === text[a]) a++;
      while (b > a && b + delta > a && last[b-1] === text[b+delta-1]) b--;
      // An edit spanning multiple changes owns the replacement only once.
      let claimed = false;
      for (const h of hunks) {
        const insertion = a === b && h === hunks[current];
        if (h.end < a || (h.end === a && !insertion && h.start !== a)) continue;
        if (h.start > b || (h.start === b && !insertion && h.end !== b)) {
          h.start += delta;
          h.end += delta;
          continue;
        }
        h.start = claimed ? b + delta : Math.min(h.start, a);
        h.end = Math.max(h.end, b) + delta;
        done.add(h);
        claimed = true;
      }
      last = text;
      remove = false;
      persist();
      label();
    }
    result.onselect = () => { if (result.selectionStart !== result.selectionEnd) flush(); };
    result.oninput = () => { syncResult(); clearTimeout(timer); timer = window.setTimeout(flush, 150); };
    function move(step: number) {
      flush();
      for (let i = 0; i < hunks.length; i++) {
        current = (current + step + hunks.length) % hunks.length;
        if (done.size === hunks.length || !done.has(hunks[current])) break;
      }
      show();
    }
    function apply(pick: (h: Hunk) => string | undefined, side = '', bulk = false) {
      flush();
      let cursor = 0, shift = 0;
      const parts: string[] = [];
      for (const h of hunks) {
        const value = (bulk ? !done.has(h) : h === hunks[current]) ? pick(h) : undefined;
        const { start, end } = h;
        h.start += shift;
        if (value !== undefined) {
          parts.push(last.slice(cursor, start), value);
          cursor = end;
          shift += value.length - (end - start);
          done.add(h);
          remove = !!deleted && side === deleted;
        }
        h.end += shift;
      }
      parts.push(last.slice(cursor));
      result.value = last = parts.join('');
      persist();
      syncResult();
      if (done.size < hunks.length && done.has(hunks[current])) move(1);
      else show();
    }
    button(bar, 'Resolve Simple Conflicts', () => apply(h => deleted ? undefined : resolve(h, 'simple'), '', true));
    button(bar, 'Apply Non-Conflicting', () => apply(h => deleted ? undefined : resolve(h, false), '', true));
    button(bar, 'Magic Resolve', () => apply(h => deleted ? undefined : resolve(h, true), '', true));
    for (const side of ['Yours', 'Theirs']) button(bar, 'Accept All ' + side, () =>
      apply(h => side === 'Yours' ? h.yours : h.theirs, side, true));
    button(bar, 'Prev Conflict', () => move(-1));
    button(bar, 'Next Conflict', () => move(1));
    button(bar, 'Apply & Stage', () => {
      flush();
      if (done.size !== hunks.length) { status.textContent = 'Resolve pending changes first'; return; }
      send({ type: 'stage', name, result: last, remove });
    });
    button(bar, 'Discard & Back', () => { clearTimeout(timer); delete drafts[key]; api.setState(drafts); main.remove(); });
    show();
  }
  let transferId = 0, pending = '', activeKey = '';
  window.onmessage = ({ data }) => {
    if (data.type === 'tokens' && transferId === data.id) return tokenReplies.get(data.pane)?.(data.request, data.highlight);
    if (data.type === 'merge') {
      transferId = data.id;
      pending = '';
      return api.postMessage({ type: 'chunk', id: transferId, offset: 0 });
    }
    if (data.type === 'chunk' && transferId === data.id && pending.length === data.offset) {
      pending += data.data;
      if (!data.done) return api.postMessage({ type: 'chunk', id: transferId, offset: pending.length });
      const { model, key, highlight } = JSON.parse(pending);
      pending = '';
      activeKey = key;
      document.querySelector('main')?.remove();
      edit(model, key, highlight);
    }
    if (data.type === 'staged') {
      const drafts = api.getState() || {};
      delete drafts[activeKey];
      api.setState(drafts);
    }
    if (data.type === 'staged') document.querySelector('main')?.remove();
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
      heading('current', 'Current (' + data.branches[0] + ')', data.sides[0]);
      heading('incoming', 'Incoming (' + data.branches[1] + ')', data.sides[1]);
      button(header, 'Previous Unresolved Conflict', () => send({ type: 'previous' }));
      button(header, 'Next Unresolved Conflict', () => send({ type: 'next' }));
      button(header, 'Refresh', () => send({ type: 'refresh' }));
      if (data.editing) button(header, 'Amend & Continue', () => send({ type: 'operation', operation: 'rebase', action: 'amend' }));
      if (data.operation) for (const action of ['Continue', 'Skip', 'Abort']) {
        if (action === 'Skip' && data.operation === 'merge') continue;
        if (action === 'Continue' && data.files.some((f: { unresolved: boolean }) => f.unresolved)) continue;
        button(header, action + ' ' + data.operation[0].toUpperCase() + data.operation.slice(1), () => send({ type: 'operation', operation: data.operation, action: action.toLowerCase() }));
      }
      for (const unresolved of [true, false]) {
        const files = data.files.filter((file: { unresolved: boolean }) => file.unresolved === unresolved);
        add(nav, 'h3', (unresolved ? 'Unresolved Conflicts' : 'Resolved (Staged)') + ' (' + files.length + ')');
        const selected = new Set<string>();
        const updates: (() => void)[] = [];
        if (unresolved && files.length) {
          for (const side of ['Yours', 'Theirs']) {
            const action = add(nav, 'button');
            const title = side === 'Yours' ? 'Current (Yours)' : 'Incoming (Theirs)';
            const update = () => { action.textContent = 'Accept ' + (selected.size ? 'Selected' : 'All') + ' ' + title; };
            update();
            updates.push(update);
            action.onclick = () => send({ type:'accept', side, names:selected.size ? [...selected] : files.map((f: {name:string}) => f.name) });
          }
          files.sort((a: {kind:string}, b: {kind:string}) => a.kind.localeCompare(b.kind));
        }
        let group = '';
        for (const { name, count, kind } of files) {
          if (unresolved && kind !== group) {
            group = kind;
            add(nav, 'h4', group + ' · Current (' + data.branches[0] + ') ↔ Incoming (' + data.branches[1] + ')');
          }
          const row = add(nav, 'div');
          if (unresolved) {
            const box = add(row, 'input');
            box.type = 'checkbox';
            box.setAttribute('aria-label', name);
            box.onchange = () => {
              if (box.checked) selected.add(name); else selected.delete(name);
              for (const update of updates) update();
            };
          }
          add(row, 'strong', name, unresolved ? 'unresolved' : '');
          if (unresolved) {
            if (count !== undefined) add(row, 'span', count + (count === 1 ? ' conflict' : ' conflicts'), 'badge');
            for (const side of ['Yours', 'Theirs']) {
              button(row, side === 'Yours' ? 'Accept Yours (Current)' : 'Accept Theirs (Incoming)', () => send({ type: 'accept', name, side }));
              button(row, 'Preview Accept ' + side, () => send({ type: 'preview', name, side }));
            }
            button(row, 'Open 3-Way Merge Editor', () => send({ type: 'open', name }));
            button(row, 'Open in VS Code Merge Editor', () => send({ type: 'native', name }));
          } else button(row, 'Re-open / Reset Conflict', () => send({ type: 'reset', name }));
        }
      }
    }
  };
  send({ type: 'ready' });
}
