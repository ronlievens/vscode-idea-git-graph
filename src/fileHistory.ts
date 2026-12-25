import { truncatedDiff } from './gitProcess';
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
  const commits = new Map<string, HistoryCommit>();
  let page: AbortController | undefined, detail: AbortController | undefined;
  let next: HistoryCommit | undefined;
  let skip = 0, hasMore = false;
  let disposed = false;
  const messages = panel.webview.onDidReceiveMessage(async (message: unknown) => {
    if (disposed || !vscode.workspace.isTrusted || !isRecord(message)) return;
    const entry = message.type === 'select' && typeof message.hash === 'string' ? commits.get(message.hash) : undefined;
    const append = message.type === 'more';
    const request = new AbortController();
    if (entry) {
      detail?.abort();
      detail = request;
    } else {
      if (message.type === 'ready') {
        page?.abort();
        detail?.abort();
        commits.clear();
        next = undefined;
        skip = 0;
        hasMore = false;
      } else if (!append || !hasMore || page) return;
      page = request;
    }
    const { signal } = request;
    const send = webviewSender(panel.webview, () => !signal.aborted);
    try {
      if (entry) {
        const { hash, path, previousPath } = entry;
        const patch = entry.patch ?? await git.fileHistoryDiff(hash, path, previousPath, signal);
        send({ type: 'diff', hash, patch });
      } else {
        const limit = typeof message.pageSize === 'number' && Number.isInteger(message.pageSize)
          ? Math.min(250, Math.max(50, message.pageSize)) : 50;
        const result = await git.fileHistory(next?.path ?? path, next?.hash ?? revision, range, signal, limit, skip);
        if (signal.aborted) return;
        next = result.next;
        if (range) skip += result.commits.length;
        hasMore = result.hasMore;
        const items = [];
        for (const commit of result.commits) {
          if (commits.has(commit.hash)) continue;
          commits.set(commit.hash, commit);
          const { patch, ...item } = commit;
          items.push(item);
        }
        send({ type: 'commits', append, hasMore, truncated: result.truncated, commits: items, locale: vscode.env?.language });
      }
    } catch (error) {
      if (signal.aborted) return;
      const text = error instanceof Error ? error.message : String(error);
      if (entry) send({ type: 'diffError', hash: entry.hash, message: text });
      else if (append) send({ type: 'pageError', message: text });
      else {
        send({ type: 'error', message: text });
        void vscode.window.showErrorMessage(t('File history failed: {0}', text));
      }
    } finally {
      if (page === request) page = undefined;
      if (detail === request) detail = undefined;
    }
  });
  panel.onDidDispose(() => {
    disposed = true;
    page?.abort();
    detail?.abort();
    messages.dispose();
    commits.clear();
  });
  panel.webview.html = `<!DOCTYPE html>
<html><head><meta charset="UTF-8">${meta}<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  * { box-sizing: border-box; } body { padding: 0; margin: 0; color: var(--vscode-foreground); font: var(--vscode-font-size) var(--vscode-font-family); }
  .layout { display: flex; height: 100vh; } .history { flex: 1 1 40%; overflow: auto; min-width: 0; border-right: 1px solid var(--vscode-panel-border); }
  #sentinel { height: 1px; }
  #status, #retry { font-size: 12px; color: var(--vscode-descriptionForeground); }
  #status:not(:empty), #retry { padding: 3px 10px; }
  #retry { color: var(--vscode-textLink-foreground); }
  #warning { position: sticky; top: 0; padding: 6px 10px; color: var(--vscode-editorWarning-foreground); background: var(--vscode-editor-background); }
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
  .added { background: var(--vscode-diffEditor-insertedLineBackground); } .removed { background: var(--vscode-diffEditor-removedLineBackground); } .muted { color: var(--vscode-descriptionForeground); }
</style></head><body><div class="layout"><div class="history" id="history"><div id="warning" role="status" hidden></div><table><tbody id="commits"><tr aria-hidden="true"><td>&nbsp;</td></tr></tbody></table>
<div id="status" role="status"></div><a id="retry" href="#" hidden></a><div id="sentinel" aria-hidden="true"></div></div><section id="diff" class="diff" aria-label="File changes"><div class="diff-line muted"></div></section></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const list = document.getElementById('commits'), status = document.getElementById('status'), diff = document.getElementById('diff');
  const labels = ${JSON.stringify({
    loading: t('Loading…'), select: t('Select a commit'), empty: t('No history found'),
    older: t('Loading older commits…'), retry: t('Retry loading older commits'), unchanged: t('No changes to display'),
    truncated: t('Selection history truncated at 2 MiB. Older commits may be missing.'),
    binary: t('No textual changes to display')
  }).replace(/</g, '\\u003c')};
  const panel = document.getElementById('history'), sentinel = document.getElementById('sentinel'), retry = document.getElementById('retry');
  retry.textContent = labels.retry;
  let hasMore = false, loading = false;
  const observer = new IntersectionObserver(entries => {
    if (retry.hidden && entries.some(entry => entry.isIntersecting)) load('more');
  }, { root: panel, rootMargin: '0px 0px 150px' });
  function load(type) {
    if (loading || (type === 'more' && !hasMore)) return;
    observer.disconnect();
    loading = retry.hidden = true;
    status.textContent = type === 'more' ? labels.older : labels.loading;
    const visibleRows = panel.clientHeight / (list.firstElementChild?.offsetHeight || 24);
    const pageSize = Math.min(250, Math.max(50, Math.ceil(visibleRows * 2.5)));
    vscode.postMessage({ type, pageSize });
  }
  retry.addEventListener('click', event => { event.preventDefault(); load('more'); });
  panel.addEventListener('keydown', event => {
    if (retry.hidden && (event.key === 'End' || event.key === 'PageDown') &&
        panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 150) load('more');
  });
  if (diff.firstElementChild) diff.firstElementChild.textContent = labels.select;
  let selected = '';
  const historyCommits = new Map();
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
    const lines = patch.split('\\n', 10001);
    const truncated = lines.length > 10000 || patch.endsWith(${JSON.stringify(truncatedDiff)});
    lines.slice(0, 10000).forEach(line => {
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
    if (truncated) diff.appendChild(element('div', 'hunk', 'Diff truncated'));
  }
  function select(hash, row) {
    selected = hash; document.querySelectorAll('tr.selected').forEach(item => item.classList.remove('selected')); row.classList.add('selected');
    diff.textContent = labels.loading; vscode.postMessage({ type: 'select', hash });
  }
  window.addEventListener('message', event => {
    const message = event.data;
    if (message.type === 'commits') {
      const warning = document.getElementById('warning');
      if (!message.append) {
        selected = ''; historyCommits.clear(); list.replaceChildren();
        warning.hidden = true;
      }
      if (message.truncated) {
        warning.hidden = false;
        warning.textContent = labels.truncated;
      }
      loading = false;
      hasMore = message.hasMore;
      message.commits.forEach(commit => {
        if (historyCommits.has(commit.hash)) return;
        historyCommits.set(commit.hash, commit);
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
      status.textContent = historyCommits.size ? '' : labels.empty;
      if (!historyCommits.size) diff.textContent = labels.unchanged;
      else if (!selected) select(message.commits[0].hash, list.firstElementChild);
      if (message.hasMore) observer.observe(sentinel);
    } else if (message.type === 'diff' && message.hash === selected) {
      renderDiff(message.patch, historyCommits.get(selected));
      diff.scrollTop = 0; diff.scrollLeft = 0;
    } else if (message.type === 'diffError' && message.hash === selected) {
      diff.textContent = message.message;
    } else if (message.type === 'pageError') {
      loading = retry.hidden = false;
      retry.title = message.message;
      status.textContent = '';
    } else if (message.type === 'error') { loading = false; status.textContent = message.message; }
  });
  load('ready');
  list.replaceChildren();
</script></body></html>`;
  return panel;
}
