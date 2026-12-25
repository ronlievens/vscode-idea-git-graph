import type * as vscode from 'vscode';
import type { GitService, HistoryCommit } from './gitService';
import { webviewSecurity, webviewSender } from './webviewSecurity';
import { posix } from 'node:path';
import { isRecord, isRepositoryPath } from './validation';
import { t } from './l10n';

/** Opens history for a repository-relative Git path. */
export function openFileHistory(git: GitService, path: string, revision?: string, range?: [number, number]): vscode.WebviewPanel {
  const vscode = require('vscode') as typeof import('vscode');
  if (!isRepositoryPath(path)) throw new Error(t('Invalid path'));
  const panel = vscode.window.createWebviewPanel('ideaGitGraph.fileHistory', `History: ${posix.basename(path)}${range ? " · lines " + range.join("–") : ""}`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
  const { nonce, meta } = webviewSecurity(panel.webview, { inlineStyle: true });
  let commits: HistoryCommit[] = [];
  let request: AbortController | undefined;
  let disposed = false;
  const messages = panel.webview.onDidReceiveMessage(async (message: unknown) => {
    if (disposed || !vscode.workspace.isTrusted || !isRecord(message)) return;
    const entry = message.type === 'select' ? commits.find(item => item.hash === message.hash) : undefined;
    if (message.type !== 'ready' && !entry) return;
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    const send = webviewSender(panel.webview, () => !signal.aborted);
    try {
      if (entry) {
        const { hash, path, previousPath } = entry;
        const patch = entry.patch ?? await git.fileHistoryDiff(hash, path, previousPath, signal);
        send({ type: 'diff', hash, patch });
      } else {
        commits = [];
        const result = await git.fileHistory(path, revision, range, signal);
        if (signal.aborted) return;
        commits = result;
        send({ type: 'commits', commits: commits.map(({ patch, ...item }) => item), locale: vscode.env?.language });
      }
    } catch (error) {
      if (signal.aborted) return;
      const text = error instanceof Error ? error.message : String(error);
      if (entry) send({ type: 'diffError', hash: entry.hash, message: text });
      else {
        send({ type: 'error', message: text });
        void vscode.window.showErrorMessage(t('File history failed: {0}', text));
      }
    } finally {
      if (request?.signal === signal) request = undefined;
    }
  });
  panel.onDidDispose(() => {
    disposed = true;
    request?.abort();
    messages.dispose();
    commits = [];
  });
  panel.webview.html = `<!DOCTYPE html>
<html><head><meta charset="UTF-8">${meta}<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  * { box-sizing: border-box; } body { padding: 0; margin: 0; color: var(--vscode-foreground); font: var(--vscode-font-size) var(--vscode-font-family); }
  .layout { display: flex; height: 100vh; } .history { flex: 1 1 40%; overflow: auto; min-width: 0; border-right: 1px solid var(--vscode-panel-border); }
  table { width: 100%; border-collapse: collapse; text-align: left; }
  td { padding: 5px 10px; white-space: nowrap; } td:last-child { width: 100%; white-space: normal; } tbody tr { cursor: pointer; } tbody tr:hover { background: var(--vscode-list-hoverBackground); }
  tr.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); } tr:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .diff { flex: 1 1 60%; min-width: 0; overflow: auto; font: var(--vscode-editor-font-size) var(--vscode-editor-font-family); background: var(--vscode-editor-background); }
  .diff-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); width: 100%; }
  .diff-header, .hunk { color: var(--vscode-descriptionForeground); background: var(--vscode-sideBar-background); padding: 4px 10px; }
  .hunk { grid-column: 1 / -1; color: var(--vscode-textLink-foreground); white-space: pre; }
  .diff-line { display: flex; min-height: 1.4em; white-space: pre; overflow-x: auto; border-right: 1px solid var(--vscode-panel-border); }
  .line-number { min-width: 4em; padding: 0 1em; text-align: right; color: var(--vscode-editorLineNumber-foreground); user-select: none; }
  .line-text { padding-right: 10px; } .no-newline { color: var(--vscode-descriptionForeground); padding-left: 1em; }
  .added { background: var(--vscode-diffEditor-insertedLineBackground); } .removed { background: var(--vscode-diffEditor-removedLineBackground); } .muted { color: var(--vscode-descriptionForeground); } #status { padding: 10px; }
</style></head><body><div class="layout"><div class="history"><table><tbody id="commits"></tbody></table><div id="status"></div></div><section id="diff" class="diff" aria-label="File changes"><div class="diff-line muted"></div></section></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const list = document.getElementById('commits'), status = document.getElementById('status'), diff = document.getElementById('diff');
  const labels = ${JSON.stringify({
    loading: t('Loading…'), select: t('Select a commit'), empty: t('No history found'),
    limit: t('Showing the first 500 commits'), unchanged: t('No changes to display'),
    binary: t('No textual changes to display')
  }).replace(/</g, '\\u003c')};
  status.textContent = labels.loading;
  if (diff.firstElementChild) diff.firstElementChild.textContent = labels.select;
  let selected = '', historyCommits = [];
  function relativeDate(value, locale) {
    const time = new Date(value).getTime();
    if (!value || Number.isNaN(time)) return value || '';
    const seconds = (time - Date.now()) / 1000;
    const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
    const [unit, size] = units.find(([, size]) => Math.abs(seconds) >= size) || units[units.length - 1];
    return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(Math.round(seconds / size), unit);
  }
  function renderDiff(patch, commit) {
    diff.replaceChildren();
    if (!patch) { diff.textContent = labels.unchanged; return; }
    if (/^(Binary files .* differ|GIT binary patch)$/m.test(patch)) { diff.textContent = 'Binary files differ'; return; }
    const grid = document.createElement('div'); grid.className = 'diff-grid';
    function element(tag, className, text) {
      const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
    }
    const parent = commit.parents[0];
    const before = element('div', 'diff-header', parent ? 'Before: ' + parent.slice(0, 7) : 'Before: Empty');
    const after = element('div', 'diff-header', 'After: ' + commit.hash.slice(0, 7));
    if (parent) before.title = parent;
    after.title = commit.hash;
    if (commit.path) {
      before.textContent += ' · ' + (commit.previousPath || commit.path);
      after.textContent += ' · ' + commit.path;
    }
    grid.appendChild(before);
    grid.appendChild(after);
    function cell(line, kind) {
      const node = element('div', 'diff-line' + (line && kind ? ' ' + kind : ''), '');
      node.appendChild(element('span', 'line-number', line ? String(line.number) : ''));
      node.appendChild(element('span', 'line-text', line ? line.text : ''));
      if (line && line.noNewline) node.appendChild(element('span', 'no-newline', 'No newline at end of file'));
      if (line) line.node = node;
      return node;
    }
    function row(left, right, changed) {
      grid.appendChild(cell(left, changed ? 'removed' : ''));
      grid.appendChild(cell(right, changed ? 'added' : ''));
    }
    let oldNumber = 0, newNumber = 0, inHunk = false, hasHunk = false, last = [], removed = [], added = [];
    function flush() {
      for (let i = 0; i < Math.max(removed.length, added.length); i++) row(removed[i], added[i], true);
      removed = []; added = [];
    }
    patch.split('\\n').forEach(line => {
      const header = /^@@ -(\\d+)(?:,\\d+)? \\+(\\d+)(?:,\\d+)? @@/.exec(line);
      if (header) {
        flush(); inHunk = true; hasHunk = true; oldNumber = Number(header[1]); newNumber = Number(header[2]); last = [];
        grid.appendChild(element('div', 'hunk', line));
      } else if (inHunk && line.startsWith('\\\\ No newline at end of file')) {
        last.forEach(item => { item.noNewline = true; if (item.node) item.node.appendChild(element('span', 'no-newline', 'No newline at end of file')); });
      } else if (inHunk && line.startsWith('-')) {
        const item = { number: oldNumber++, text: line.slice(1) }; removed.push(item); last = [item];
      } else if (inHunk && line.startsWith('+')) {
        const item = { number: newNumber++, text: line.slice(1) }; added.push(item); last = [item];
      } else if (inHunk && line.startsWith(' ')) {
        flush(); const left = { number: oldNumber++, text: line.slice(1) }, right = { number: newNumber++, text: line.slice(1) };
        row(left, right, false); last = [left, right];
      }
    });
    flush();
    if (hasHunk || commit.previousPath) diff.appendChild(grid); else diff.textContent = labels.binary;
  }
  function select(hash, row) {
    selected = hash; document.querySelectorAll('tr.selected').forEach(item => item.classList.remove('selected')); row.classList.add('selected');
    diff.textContent = labels.loading; vscode.postMessage({ type: 'select', hash });
  }
  window.addEventListener('message', event => {
    const message = event.data;
    if (message.type === 'commits') {
      selected = ''; historyCommits = message.commits; list.replaceChildren(); status.textContent = message.commits.length ? (message.commits.length === 500 ? labels.limit : '') : labels.empty;
      if (!message.commits.length) diff.textContent = labels.unchanged;
      message.commits.forEach(commit => {
        const row = document.createElement('tr'); row.tabIndex = 0;
        [commit.author, relativeDate(commit.date, message.locale), commit.subject + (commit.path ? ' · ' + commit.path : '')].forEach((value, index) => {
          const cell = document.createElement('td'); cell.textContent = value;
          if (index === 1 && commit.date && !Number.isNaN(new Date(commit.date).getTime())) cell.title = new Date(commit.date).toLocaleString(message.locale);
          row.appendChild(cell);
        });
        row.addEventListener('click', () => select(commit.hash, row));
        row.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(commit.hash, row); } });
        list.appendChild(row);
      });
      if (list.firstElementChild) select(message.commits[0].hash, list.firstElementChild);
    } else if (message.type === 'diff' && message.hash === selected) {
      renderDiff(message.patch, historyCommits.find(commit => commit.hash === selected));
      diff.scrollTop = 0; diff.scrollLeft = 0;
    } else if (message.type === 'diffError' && message.hash === selected) {
      diff.textContent = message.message;
    } else if (message.type === 'error') { status.textContent = message.message; }
  });
  vscode.postMessage({ type: 'ready' });
</script></body></html>`;
  return panel;
}
