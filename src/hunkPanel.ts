import { diffContextScript } from './diffContext';
import { GitService } from './gitService';
import type { Changelists } from './changelists';
import * as vscode from 'vscode';
import { gitText } from './gitProcess';
import { errorMessage } from './gitApi';
import { contextLines, readPatch, readRawPatch, selectedPatch } from './hunks';
import { t } from './l10n';
import { isWebviewMessage } from './validation';
import { webviewSecurity } from './webviewSecurity';

export function openHunks(root: string, path: string, staged: boolean,
  run: (operation: () => Promise<void>, discard: boolean) => Promise<void>, lists?: Changelists, refresh?: () => void) {
  const panel = vscode.window.createWebviewPanel('ideaGitGraph.hunks', path, vscode.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
  const view = panel.webview;
  const { nonce, meta } = webviewSecurity(view);
  const controller = new AbortController();
  const { signal } = controller;
  panel.onDidDispose(() => { controller.abort(); messages.dispose(); });
  let raw = '', version = 0, busy = false;
  async function load(next = staged) {
    const patch = await readPatch(root, path, next, signal);
    const mixed = lists && patch.hunks.length && await readRawPatch(root, path, !next, signal);
    const state = lists && !mixed && patch.hunks.length ? await lists.inspect(path, patch.hunks) : undefined;
    if (state) refresh?.();
    const owners = state?.groups.map(group => state.review ? t('Unassigned / needs review') :
      [...new Set(group.map(mark => lists!.get(mark.owner).name))].join(', '));
    const lineOwners = state && !state.review ? state.groups.map(group =>
      Object.fromEntries(group.map(mark => [mark.line, lists!.get(mark.owner).name]))) : undefined;
    staged = next;
    raw = patch.raw;
    await view.postMessage({ version: ++version, staged, owners, lineOwners, hunks: patch.hunks, labels: {
      move: state && !state.review && t('Move Hunk to Changelist'),
      lines: t('Move Selected Lines to Changelist'),
      notice: mixed ? t('Unstage all changes in {0} before splitting this file.', path) :
        state?.review ? t('Move the whole file to a changelist to reset unmatched lines.') : '',
      staged: t('Staged'), unstaged: t('Unstaged'), refresh: t('Refresh'), more: t('Show more'),
      empty: t('No modified lines in this view.'), revert: t('Revert Hunk'), discard: t('Revert Selected Lines'),
      apply: staged ? t('Unstage Hunk') : t('Stage Hunk'),
      selected: staged ? t('Unstage Selected Lines') : t('Stage Selected Lines')
    } });
  }
  const messages = view.onDidReceiveMessage(async msg => {
    if (signal.aborted || !vscode.workspace.isTrusted || !isWebviewMessage(msg)) return;
    if (msg.type === 'context' && msg.version === version) {
      const request = msg.request;
      try {
        const lines = await contextLines(root, path, staged ? 'HEAD' : '', signal);
        if (await readRawPatch(root, path, staged, signal) !== raw)
          throw new Error(t('The diff changed. Refresh and review the selection.'));
        await view.postMessage({ request, lines });
      } catch (error) {
        if (!signal.aborted) {
          await view.postMessage({ request, error: errorMessage(error) });
          void vscode.window.showErrorMessage(errorMessage(error));
        }
      }
      return;
    }
    if (busy) return;
    busy = true;
    try {
      if (msg.type === 'load') {
        await load(typeof msg.staged === 'boolean' ? msg.staged : staged);
        return;
      }
      if (msg.type === 'edit' && staged && msg.version === version && Number.isInteger(msg.index) &&
          typeof msg.text === 'string' && (msg.line === undefined || Number.isInteger(msg.line))) {
        const { index, line, text } = msg;
        await run(() => new GitService(root).editStaged(path, raw, index as number, line as number | undefined, text, signal), false);
        await load();
        return;
      }
      if (msg.version !== version || !Number.isInteger(msg.index) ||
          (msg.type !== 'move' && msg.type !== 'apply' && (msg.type !== 'revert' || staged)) ||
          (msg.lines !== undefined && !Array.isArray(msg.lines))) return;
      const reverse = staged || msg.type === 'revert';
      const patch = selectedPatch(raw, path, msg.index as number, msg.lines, reverse);
      if (msg.type === 'move' && lists) {
        const choice = await vscode.window.showQuickPick([
          ...lists.lists.map(list => ({ label: list.name, id: list.id })),
          { label: t('New Changelist...'), id: '' }
        ]);
        if (!choice) return;
        const name = choice.id ? '' : await vscode.window.showInputBox({ prompt: t('Changelist name') });
        if (!choice.id && !name) return;
        await run(async () => {
          const current = await readPatch(root, path, staged, signal);
          if (current.raw !== raw || await readRawPatch(root, path, !staged, signal))
            throw new Error(t('The diff changed. Refresh and review the selection.'));
          const owner = choice.id || (await lists.edit(name!, '')).id;
          await lists.inspect(path, current.hunks, { index: msg.index as number, lines: msg.lines as number[] | undefined, owner });
        }, false);
        await load();
        return;
      }
      if (msg.type === 'move') return;
      if (msg.type === 'revert') {
        const confirm = t('Revert');
        if (await vscode.window.showWarningMessage(t('Discard the selected changes in {0}? This cannot be undone.', path),
          { modal: true }, confirm) !== confirm) return;
      }
      await run(async () => {
        if (await readRawPatch(root, path, staged, signal) !== raw)
          throw new Error(t('The diff changed. Refresh and review the selection.'));
        await gitText(root, ['apply', ...(msg.type === 'apply' ? ['--cached'] : []), ...(reverse ? ['--reverse'] : []),
          '--whitespace=nowarn', '-'], { input: patch, signal });
      }, msg.type === 'revert');
      await load();
    } catch (error) {
      if (!signal.aborted) {
        const message = errorMessage(error);
        void vscode.window.showErrorMessage(message);
        await view.postMessage({ error: message });
      }
    } finally { busy = false; }
  });
  view.html = `<!DOCTYPE html><html><head>${meta}<style nonce="${nonce}">
    body { padding:0; color:var(--vscode-editor-foreground); background:var(--vscode-editor-background) }
    nav,header { display:flex; flex-wrap:wrap; gap:6px; align-items:center; padding:6px 10px; background:var(--vscode-sideBar-background) }
    nav { position:sticky; top:0; z-index:1; border-bottom:1px solid var(--border) }
    button { font:inherit; border:1px solid var(--vscode-button-border,var(--border)); padding:4px 9px;
      color:var(--vscode-button-secondaryForeground); background:var(--vscode-button-secondaryBackground); cursor:pointer }
    button:hover { background:var(--vscode-button-secondaryHoverBackground) }
    button[aria-pressed=true] { color:var(--vscode-button-foreground); background:var(--vscode-button-background) }
    button:disabled { opacity:.5; cursor:default }
    :focus-visible { outline:1px solid var(--vscode-focusBorder) }
    code,label { font:var(--vscode-editor-font-size) var(--vscode-editor-font-family) }
    code { flex:1 1 200px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--vscode-descriptionForeground) }
    section { overflow:auto }
    label { display:block; white-space:pre; min-width:max-content; line-height:1.55; padding-left:30px }
    .editable { display:flex; align-items:center; gap:8px; min-width:max-content }
    .editable button { padding:0 6px; font-size:var(--vscode-font-size) }
    label:has(input) { padding-left:0; cursor:pointer }
    input { width:20px; margin:0 6px 0 4px; vertical-align:middle }
    label:has(:checked) { background:var(--vscode-list-activeSelectionBackground); color:var(--vscode-list-activeSelectionForeground) }
    textarea { display:block; width:100%; box-sizing:border-box; color:var(--vscode-input-foreground);
      background:var(--vscode-input-background); border:1px solid var(--vscode-input-border);
      font:var(--vscode-editor-font-size) var(--vscode-editor-font-family) }
    .context { padding:4px 10px; background:var(--vscode-sideBar-background) }
    p { padding:0 12px }
  </style></head><body><nav></nav><main></main><script nonce="${nonce}">
    const api = acquireVsCodeApi(), nav = document.querySelector('nav'), main = document.querySelector('main');
    function node(parent, tag, text) {
      const item = document.createElement(tag);
      item.textContent = text || '';
      parent.append(item);
      return item;
    }
    function button(parent, text, click) {
      const item = node(parent, 'button', text);
      item.onclick = click;
      return item;
    }
    ${diffContextScript}
    let previous, shown = 0;
    window.addEventListener('message', ({data}) => {
      if ('request' in data) return receiveContext?.(data);
      if (data.error) {
        if (!nav.children.length) button(nav, data.error, () => api.postMessage({type:'load'}));
        return;
      }
      const {staged, version, hunks, labels} = data;
      const top = previous === staged ? scrollY : 0;
      if (previous !== staged) shown = 0;
      previous = staged;
      nav.replaceChildren();
      main.replaceChildren();
      for (const value of [false,true]) {
        button(nav, value ? labels.staged : labels.unstaged, () => api.postMessage({type:'load', staged:value}))
          .setAttribute('aria-pressed', String(staged === value));
      }
      button(nav, labels.refresh, () => api.postMessage({type:'load'}));
      if (labels.notice) node(main,'p',labels.notice);
      if (!hunks.length) node(main,'p',labels.empty);
      const page = Math.max(100, Math.ceil(innerHeight / 16) * 5);
      let index = 0, count = 0;
      const gap = contextGaps(request => api.postMessage({type:'context',version,request}));
      let cursor = 0, editor;
      const contextRow = (parent, line) => node(parent,'label',' ' + line);
      function* rows() {
        while (index < hunks.length) {
          const id = index++, hunk = hunks[id], selected = new Set(), controls = [];
          const before = hunk.lines.filter(line => line[0] !== '+').length;
          const start = hunk.oldStart - (before ? 1 : 0);
          gap(main, cursor, start, contextRow, id === 0);
          cursor = start + before;
          const header = node(main,'header');
          node(header,'code',hunk.header).title = hunk.header;
          for (const type of staged ? ['apply'] : ['apply','revert']) {
            const send = lines => api.postMessage({type, version, index:id, lines});
            button(header, type === 'apply' ? labels.apply : labels.revert, () => send());
            const control = button(header, type === 'apply' ? labels.selected : labels.discard, () => send([...selected]));
            control.disabled = true;
            controls.push(control);
          }
          if (data.owners) node(header,'span',data.owners[id]);
          if (labels.move) {
            const move = lines => api.postMessage({type:'move',version,index:id,lines});
            button(header,labels.move,() => move());
            const control = button(header,labels.lines,() => move([...selected]));
            control.disabled = true;
            controls.push(control);
          }
          function edit(anchor, line) {
            if (editor) { editor.querySelector('textarea').focus(); return; }
            editor = document.createElement('div');
            anchor.after(editor);
            const input = node(editor,'textarea');
            input.setAttribute('aria-label','Edit staged content');
            const rows = line === undefined ? hunk.lines.filter(row => row[0] !== '-') : [hunk.lines[line]];
            input.value = rows.map(row => row.slice(1).split('\\n')[0].replace(/\\r$/, '') +
              (row.includes('\\n') ? '' : '\\n')).join('');
            input.rows = Math.min(24, rows.length + 2);
            button(editor,'Save to Index',() => api.postMessage({type:'edit',version,index:id,line,text:input.value}));
            button(editor,'Cancel',() => { editor.remove(); editor = undefined; });
            input.focus();
          }
          if (staged) button(header,'Edit Hunk',() => edit(header));
          const body = node(main,'section');
          for (const [i, line] of hunk.lines.entries()) {
            const editable = staged && line[0] === '+';
            const row = editable ? node(body,'div') : body;
            if (editable) row.className = 'editable';
            const label = node(row,'label');
            if (line[0] !== ' ') {
              label.className = line[0] === '+' ? 'add' : 'remove';
              if (data.lineOwners) label.title = data.lineOwners[id][i];
              const box = node(label,'input');
              box.type = 'checkbox';
              box.onchange = () => {
                if (box.checked) selected.add(i); else selected.delete(i);
                for (const control of controls) control.disabled = !selected.size;
              };
            }
            label.append(document.createTextNode(line));
            if (editable) button(row,'Edit Line',() => edit(row,i));
            yield;
          }
        }
        if (hunks.length) gap(main, cursor, Infinity, contextRow);
      }
      const iterator = rows();
      function render(limit) {
        while (count < limit) {
          if (iterator.next().done) return;
          shown = ++count;
        }
        const more = button(main, labels.more, () => { more.remove(); render(count + page); });
      }
      render(Math.max(page, shown));
      scrollTo(0,top);
    });
    api.postMessage({type:'load'});
  </script></body></html>`;
  return panel;
}
