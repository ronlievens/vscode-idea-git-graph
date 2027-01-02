import { contextLines } from './hunks';
import { diffContextScript } from './diffContext';
import { historyFiles, historyIcons, readSnapshots } from './localHistory';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { GitCursor } from './gitCursor';
import { truncatedDiff } from './gitProcess';
import type * as vscode from 'vscode';
import type { GitService, HistoryCommit } from './gitService';
import { webviewSecurity, webviewSender } from './webviewSecurity';
import { posix } from 'node:path';
import { isWebviewMessage, isRepositoryPath } from './validation';
import { t } from './l10n';
import { PageWorker } from './pageWorker';

/** Opens history for a repository-relative Git path. */
export function openFileHistory(git: GitService, path: string, revision?: string, range?: [number, number]): vscode.WebviewPanel {
  const vscode = require('vscode') as typeof import('vscode');
  if (!isRepositoryPath(path)) throw new Error(t('Invalid path'));
  const panel = vscode.window.createWebviewPanel('ideaGitGraph.fileHistory', `History: ${posix.basename(path)}${range ? " · lines " + range.join("–") : ""}`, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: historyIcons ? [historyIcons] : [] });
  const { nonce, meta } = webviewSecurity(panel.webview, { icons: true });
  const historyPanel = randomUUID();
  const file = join(git.repository ?? '', path);
  historyFiles.set(historyPanel, file);
  const css = historyIcons && panel.webview.asWebviewUri(vscode.Uri.joinPath(historyIcons, 'codicon.css'));
  const commits = new Map<string, Pick<HistoryCommit, 'hash' | 'path' | 'previousPath' | 'patch'>>();
  const cursor = new GitCursor();
  const diffWorker = new PageWorker();
  const largeDiffThreshold = 256 * 1024;
  let page: AbortController | undefined, detail: AbortController | undefined;
  let next: HistoryCommit | undefined;
  let skip = 0, hasMore = false;
  let disposed = false;
  const messages = panel.webview.onDidReceiveMessage(async (message: unknown) => {
    if (disposed || !vscode.workspace.isTrusted || !isWebviewMessage(message)) return;
    if (message.type === 'snapshots') {
      const entries = await readSnapshots(vscode.Uri.file(file));
      if (!disposed) await panel.webview.postMessage({ type: 'snapshots', entries });
      return;
    }
    if (message.type === 'compareSnapshot' && typeof message.id === 'string') {
      await vscode.commands.executeCommand('ideaGitGraph.compareLocalHistory', { historyPanel, snapshot: message.id });
      return;
    }
    if (message.type === 'context' && typeof message.hash === 'string') {
      const entry = commits.get(message.hash);
      const signal = detail?.signal;
      if (!entry || !signal) return;
      const request = message.request;
      try {
        const lines = await contextLines(git.repository, entry.path, entry.hash, signal, message.from, message.count);
        if (!signal.aborted) await panel.webview.postMessage({ type: 'context', request, lines });
      } catch (error) {
        if (!signal.aborted) await panel.webview.postMessage({ type: 'context', request, error: String(error) });
      }
      return;
    }
    const entry = (message.type === 'select' || message.type === 'diffPage') && typeof message.hash === 'string' ? commits.get(message.hash) : undefined;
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
        if (entry.patch === undefined && git.fileDiffPage) {
          const offset = message.type === 'diffPage' && typeof message.offset === 'number' ? message.offset : 0;
          const result = await git.fileDiffPage(hash, path, offset, signal,
            patch => { void send({ type: 'diff', hash, patch, preview: true }); }, previousPath);
          send({ type: 'diff', hash, patch: result.continuation + result.text, offset,
            more: result.end < result.bytes ? result.end : undefined });
        } else {
          const patch = entry.patch ?? await git.fileHistoryDiff(hash, path, previousPath, signal);
          if (!signal.aborted && Buffer.byteLength(patch) > largeDiffThreshold) {
            const parsed = await diffWorker.convert<{ rows: unknown[]; truncated: boolean }>({
              diff: patch,
              byteThreshold: largeDiffThreshold,
            }, signal);
            send({ type: 'diff', hash, patch, rows: parsed.rows, workerParsed: true });
          } else {
            send({ type: 'diff', hash, patch });
          }
        }
      } else {
        const limit = typeof message.pageSize === 'number' && Number.isInteger(message.pageSize)
          ? Math.min(250, Math.max(50, message.pageSize)) : 50;
        const result = await git.fileHistory(next?.path ?? path, next?.hash ?? revision, range, signal, limit, skip, cursor);
        if (signal.aborted) return;
        next = result.next;
        if (range) skip += result.commits.length;
        hasMore = result.hasMore;
        const items = [];
        for (const commit of result.commits) {
          if (commits.has(commit.hash)) continue;
          const { patch, ...item } = commit;
          const { hash, path, previousPath } = item;
          commits.set(hash, { hash, path, previousPath, patch });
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
    }
  });
  panel.onDidDispose(() => {
    historyFiles.delete(historyPanel);
    cursor.dispose();
    diffWorker.dispose();
    disposed = true;
    page?.abort();
    detail?.abort();
    messages.dispose();
    commits.clear();
  });
  panel.webview.html = `<!DOCTYPE html>
<html><head><meta charset="UTF-8">${meta}<meta name="viewport" content="width=device-width, initial-scale=1.0">
${css ? `<link rel="stylesheet" href="${css}">` : ''}
<style nonce="${nonce}">
  * { box-sizing: border-box; } body { padding: 0; margin: 0; color: var(--vscode-foreground); font: var(--vscode-font-size) var(--vscode-font-family); }
  .layout { display: flex; height: 100vh; } .history { flex: 1 1 40%; overflow: auto; min-width: 0; border-right: 1px solid var(--border); }
  #snapshots { max-height: 35vh; overflow: auto; border-bottom: 1px solid var(--border); }
  #snapshots button { display: block; width: 100%; text-align: left; padding: 5px 10px; font: inherit; color: inherit; background: var(--vscode-editor-background); border: none; cursor: pointer; }
  #snapshots button:hover { background: var(--vscode-list-hoverBackground); }
  .codicon { vertical-align: middle; margin-right: 5px; }
  .kind { display: none; }
  .history:has(#local:checked) .kind { display: table-cell; }
  #sentinel { height: 1px; }
  #status, #retry { font-size: 12px; color: var(--vscode-descriptionForeground); }
  #status:not(:empty), #retry { padding: 3px 10px; }
  #retry { color: var(--vscode-textLink-foreground); }
  #warning { position: sticky; top: 0; padding: 6px 10px; color: var(--vscode-editorWarning-foreground); background: var(--vscode-editor-background); }
  table { width: 100%; border-collapse: collapse; text-align: left; }
  td { padding: 5px 10px; white-space: nowrap; } td:nth-child(3) { width: 100%; white-space: normal; } tbody tr { cursor: pointer; } tbody tr:hover { background: var(--vscode-list-hoverBackground); }
  tbody tr.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); } tr:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .diff { flex: 1 1 60%; min-width: 0; overflow: auto; font: var(--vscode-editor-font-size) var(--vscode-editor-font-family); background: var(--vscode-editor-background); }
  .diff-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); width: 100%; }
  .diff-header, .hunk { color: var(--vscode-descriptionForeground); background: var(--vscode-sideBar-background); padding: 4px 10px; }
  .context button { color:var(--vscode-button-secondaryForeground); background:var(--vscode-button-secondaryBackground);
    border:1px solid var(--vscode-button-border); padding:4px 9px; cursor:pointer }
  .context button:hover { background:var(--vscode-button-secondaryHoverBackground) }
  .hunk { grid-column: 1 / -1; color: var(--vscode-textLink-foreground); white-space: pre; }
  .diff-line { display: flex; min-height: 1.4em; white-space: pre; overflow-x: auto; border-right: 1px solid var(--border); }
  .line-number { min-width: 4em; padding: 0 1em; text-align: right; color: var(--vscode-editorLineNumber-foreground); user-select: none; }
  .line-text { padding-right: 10px; } .no-newline { color: var(--vscode-descriptionForeground); padding-left: 1em; }
  .muted { color: var(--vscode-descriptionForeground); }
</style></head><body data-vscode-context='{"historyPanel":"${historyPanel}"}'><div class="layout"><div class="history" id="history"><label><input id="local" type="checkbox"> Show Local History (whole file)</label>
<div id="snapshots" hidden></div><div id="warning"  role="status" hidden></div><table><tbody id="commits"><tr aria-hidden="true"><td>&nbsp;</td></tr></tbody></table>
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
    const visibleRows = panel.clientHeight / (list.firstElementChild?.offsetHeight || 24);
    observer.disconnect();
    loading = retry.hidden = true;
    status.textContent = type === 'more' ? labels.older : labels.loading;
    const pageSize = Math.min(250, Math.max(50, Math.ceil(visibleRows * 2.5)));
    vscode.postMessage({ type, pageSize });
  }
  retry.addEventListener('click', event => { event.preventDefault(); load('more'); });
  panel.addEventListener('keydown', event => {
    if (retry.hidden && (event.key === 'End' || event.key === 'PageDown') &&
        panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 150) load('more');
  });
  if (diff.firstElementChild) diff.firstElementChild.textContent = labels.select;
  let selected = '', selectedRow, diffObserver, relativeTime;
  const historyCommits = new Map();
  const timeUnits = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
  function relativeDate(time, locale) {
    const seconds = (time - Date.now()) / 1000;
    const [unit, size] = timeUnits.find(([, size]) => Math.abs(seconds) >= size) || timeUnits.at(-1);
    relativeTime ??= new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    return relativeTime.format(Math.round(seconds / size), unit);
  }
  ${diffContextScript}
  let offsets = [0];
  function renderDiff(patch, commit, page) {
    diffObserver?.disconnect();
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
      return node;
    }
    const gap = contextGaps((request, from, count) => vscode.postMessage({type:'context',from,count, request, hash:commit.hash}));
    const rows = page.rows || [];
    function renderRows(parent, start, end) {
      for (let i = start; i < end; i++) {
        const row = rows[i];
        if (row.gap) {
          if (!row.node) {
            row.node = element('div','diff-grid context-gap','');
            row.node.style.gridColumn = '1 / -1';
            gap(row.node, row.start, row.end, (fragment, text, i) => {
              fragment.appendChild(cell({number:i + row.delta + 1, text}));
              fragment.appendChild(cell({number:i + 1, text}));
            }, row.start === 0);
          }
          parent.appendChild(row.node);
        } else if (typeof row === 'string') parent.appendChild(element('div', 'hunk', row));
        else {
          parent.appendChild(cell(row.left, row.changed ? 'removed' : ''));
          parent.appendChild(cell(row.right, row.changed ? 'added' : ''));
        }
      }
    }
    let oldNumber = 0, newNumber = 0, inHunk = false, hasHunk = false, last = [], removed = [], added = [];
    function flush() {
      for (let i = 0; i < Math.max(removed.length, added.length); i++) rows.push({ left: removed[i], right: added[i], changed: true });
      removed = []; added = [];
    }
    const truncated = patch.endsWith(${JSON.stringify(truncatedDiff)});
    if (!page.rows) patch.split('\\n').forEach(line => {
      const header = /^@@ -(\\d+)(?:,\\d+)? \\+(\\d+)(?:,\\d+)? @@/.exec(line);
      if (header) {
        const start = Math.max(0, newNumber - 1), end = Number(header[2]) - 1;
        flush();
        if ((!page.offset || hasHunk) && end > start) rows.push({gap:true, start, end, delta:oldNumber - newNumber});
        inHunk = true; hasHunk = true; oldNumber = Number(header[1]); newNumber = Number(header[2]); last = [];
        rows.push(line);
      } else if (inHunk && line.startsWith('\\\\ No newline at end of file')) {
        last.forEach(item => item.noNewline = true);
      } else if (inHunk && line.startsWith('-')) {
        const item = { number: oldNumber++, text: line.slice(1) }; removed.push(item); last = [item];
      } else if (inHunk && line.startsWith('+')) {
        const item = { number: newNumber++, text: line.slice(1) }; added.push(item); last = [item];
      } else if (inHunk && line.startsWith(' ')) {
        flush(); const left = { number: oldNumber++, text: line.slice(1) }, right = { number: newNumber++, text: line.slice(1) };
        rows.push({ left, right }); last = [left, right];
      }
    });
    flush();
    if (page.rows) hasHunk = true;
    if (hasHunk && !page.more && !page.preview && !truncated && newNumber > 0)
      rows.push({gap:true, start:newNumber - 1, end:Infinity, delta:oldNumber - newNumber});
    const batch = 100;
    if (rows.length <= batch * 2) renderRows(grid, 0, rows.length);
    else {
      // Preserve measured heights, including horizontal scrollbars on long lines.
      diffObserver = new IntersectionObserver(entries => {
        for (const { target, isIntersecting, boundingClientRect } of entries) {
          if (isIntersecting && !target.firstElementChild) {
            target.style.height = '';
            renderRows(target, target.start, Math.min(target.start + batch, rows.length));
          } else if (!isIntersecting && target.firstElementChild && boundingClientRect.height) {
            target.style.height = boundingClientRect.height + 'px';
            target.replaceChildren();
          }
        }
      }, { root: diff, rootMargin: '800px 0px' });
      for (let start = 0; start < rows.length; start += batch) {
        const block = element('div', 'diff-grid', '');
        block.start = start;
        block.style.gridColumn = '1 / -1';
        block.style.height = Math.min(batch, rows.length - start) * 1.4 + 'em';
        grid.appendChild(block);
        diffObserver.observe(block);
      }
    }
    if (hasHunk || commit.previousPath) diff.appendChild(grid); else diff.textContent = labels.binary;
    if (truncated) diff.appendChild(element('div', 'hunk', 'Diff truncated'));
  }
  function renderPage(block, page, locale) {
    for (const commit of page) {
      const row = document.createElement('tr'); row.tabIndex = 0;
      const date = commit.date && new Date(commit.date);
      const valid = date && !Number.isNaN(date.getTime());
      const label = valid ? relativeDate(date.getTime(), locale) : commit.date || '';
      [commit.author, label, commit.subject + (commit.path ? ' · ' + commit.path : '')].forEach((value, index) => {
        const cell = document.createElement('td'); cell.textContent = value;
        if (index === 1 && valid) cell.title = date.toLocaleString(locale);
        row.appendChild(cell);
      });
      if (local) {
        const kind = document.createElement('td');
        kind.className = 'kind'; kind.textContent = 'Git Commit';
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-git-commit';
        kind.prepend(icon);
        row.appendChild(kind);
      }
      row.addEventListener('click', () => select(commit.hash, row));
      row.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(commit.hash, row); } });
      if (selected === commit.hash) {
        selectedRow = row;
        row.classList.add('selected');
      }
      block.appendChild(row);
    }
  }
  // Keep the first batch for viewport sizing. Wrapped subjects make later page heights variable.
  const blocks = new IntersectionObserver(entries => {
    for (const { target, isIntersecting, boundingClientRect } of entries) {
      if (isIntersecting && target.spacer) {
        target.replaceChildren();
        target.spacer = false;
        renderPage(target, target.page, target.locale);
      } else if (!isIntersecting && !target.spacer && boundingClientRect.height && !target.matches(':focus-within')) {
        const spacer = document.createElement('tr');
        spacer.style.height = boundingClientRect.height + 'px';
        target.replaceChildren(spacer);
        target.spacer = true;
      }
    }
  }, { root: panel, rootMargin: '800px 0px' });
  function select(hash, row) {
    diffObserver?.disconnect();
    diffObserver = undefined;
    selectedRow?.classList.remove('selected');
    selectedRow = row;
    selected = hash;
    row.classList.add('selected');
    diff.textContent = labels.loading; vscode.postMessage({ type: 'select', hash });
  }
  const local = document.getElementById('local'), snapshots = document.getElementById('snapshots');
  local?.addEventListener('change', () => {
    snapshots.hidden = !local.checked;
    if (local.checked) {
      snapshots.textContent = labels.loading;
      vscode.postMessage({ type: 'snapshots' });
    }
  });
  window.addEventListener('message', event => {
    const message = event.data;
    if (message.type === 'context') return receiveContext?.(message);
    if (message.type === 'snapshots') {
      snapshots.textContent = message.entries.length ? '' : 'No local snapshots available. Try Show Local History in the context menu.';
      for (const entry of message.entries) {
        const button = document.createElement('button');
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-history';
        button.textContent = 'Local Snapshot · ' + new Date(entry.timestamp).toLocaleString();
        button.prepend(icon);
        button.title = 'Compare with Working Copy';
        button.onclick = () => vscode.postMessage({ type: 'compareSnapshot', id: entry.id });
        snapshots.appendChild(button);
      }
    } else if (message.type === 'commits') {
      const warning = document.getElementById('warning');
      if (!message.append) {
        diffObserver?.disconnect();
        selectedRow = diffObserver = undefined;
        blocks.disconnect();
        list.parentElement.replaceChildren(list);
        selected = ''; historyCommits.clear(); list.replaceChildren();
        warning.hidden = true;
      }
      if (message.truncated) {
        warning.hidden = false;
        warning.textContent = labels.truncated;
      }
      loading = false;
      hasMore = message.hasMore;
      const page = [];
      for (const commit of message.commits) {
        if (historyCommits.has(commit.hash)) continue;
        historyCommits.set(commit.hash, commit);
        page.push(commit);
      }
      if (page.length) {
        const block = list.children.length >= 100 ? document.createElement('tbody') : list;
        if (block !== list) {
          list.parentElement.appendChild(block);
          block.page = page;
          block.locale = message.locale;
          blocks.observe(block);
        }
        renderPage(block, page, message.locale);
      }
      status.textContent = historyCommits.size ? '' : labels.empty;
      if (!historyCommits.size) diff.textContent = labels.unchanged;
      else if (!selected) select(message.commits[0].hash, list.firstElementChild);
      if (message.hasMore) observer.observe(sentinel);
    } else if (message.type === 'diff' && message.hash === selected) {
      renderDiff(message.patch, historyCommits.get(selected), message);
      if (!message.preview) {
        if (!message.offset) offsets = [0];
        const navigate = (label, offset) => {
          const button = document.createElement('button');
          button.textContent = label;
          button.onclick = () => vscode.postMessage({type:'diffPage', hash:selected, offset});
          diff.appendChild(button);
        };
        if (message.offset) navigate('Previous page', offsets[offsets.indexOf(message.offset)-1] || 0);
        if (message.more) {
          if (!offsets.includes(message.more)) offsets.push(message.more);
          navigate('Next page', message.more);
        }
      }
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
