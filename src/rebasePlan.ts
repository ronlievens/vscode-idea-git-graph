import type * as vscode from 'vscode';
import { gitText } from './gitProcess';
import { webviewSecurity } from './webviewSecurity';
import { t } from './l10n';

export type RebaseStep = { commit: string; action: 'pick' | 'fixup' | 'squash' | 'drop' | 'reword' | 'edit'; message?: string };
type Row = RebaseStep & { subject: string; link?: string };

export async function planRebase(window: typeof vscode.window, repo: string, upstream: string, head: string) {
  const raw = await gitText(repo, ['log', '--reverse', '--topo-order', '--format=%H %P%x00%s', upstream + '..' + head]);
  const rows: Row[] = [];
  let merges = false;
  for (const line of raw.trimEnd().split('\n').filter(Boolean)) {
    const [ids, subject] = line.split('\0');
    const [commit, , merge] = ids.split(' ');
    if (merge) { merges = true; continue; }
    const match = /^(fixup|squash)! (.+)/.exec(subject);
    const target = match && (rows.find(r => r.subject === match[2] || r.commit.startsWith(match[2])) ??
      rows.find(r => r.subject.startsWith(match[2])));
    rows.push({ commit, subject, action: 'pick', link: target ? target.commit : undefined });
  }
  let mode: 'preserve' | 'flatten' | undefined;
  if (merges) {
    const preserve = t('Preserve merges (--rebase-merges)');
    const choice = await window.showQuickPick([preserve, t('Flatten history (omit merges and their manual resolutions)')], { placeHolder: t('This range contains merge commits') });
    if (!choice) return;
    mode = choice === preserve ? 'preserve' : 'flatten';
  }
  if (!rows.length) throw new Error(t('No non-merge commits to edit.'));
  const actions = mode === 'preserve' ? ['pick', 'edit', 'drop'] : ['pick', 'fixup', 'squash', 'drop', 'reword', 'edit'];
  async function edit(row: Row) {
    const index = rows.indexOf(row);
    const earlier = t('Move earlier');
    const later = t('Move later');
    const options = [...actions];
    if (mode !== 'preserve' && index > 0) options.push(earlier);
    if (mode !== 'preserve' && index + 1 < rows.length) options.push(later);
    const action = await window.showQuickPick(options, { placeHolder: row.commit.slice(0, 9) + ' ' + row.subject });
    if (!action) return false;
    if (action === earlier || action === later) {
      rows.splice(index, 1);
      rows.splice(index + (action === earlier ? -1 : 1), 0, row);
      return true;
    }
    const message = action === 'reword' ? await window.showInputBox({ prompt: t('New commit message for {0}', row.commit), value: row.message ?? row.subject }) : undefined;
    if (action === 'reword' && !message?.trim()) return false;
    Object.assign(row, { action, message });
    return true;
  }
  const original = rows.slice();
  if (rows.length === 1) {
    if (!await edit(rows[0])) return;
  } else {
    while (true) {
      let position = 0;
      const items = rows.map(row => {
        const folded = ['fixup', 'squash'].includes(row.action);
        const number = row.action === 'drop' ? '×' : folded ? '↳ ' + position : String(++position);
        return { label: number + '  ' + row.action + '  ' + (row.message ?? row.subject),
          description: row.commit.slice(0, 9) + (row.link ? '  Autosquash → ' + row.link.slice(0, 9) : ''), row };
      });
      const auto = t('Apply Autosquash');
      const commands = [{ label: t('Review and run rebase') }];
      const visual = t('Visual rebase plan');
      if (mode !== 'preserve') commands.push({ label: visual });
      if (mode !== 'preserve' && rows.some(r => r.link)) commands.push({ label: auto });
      const item = await window.showQuickPick([...items, ...commands], { placeHolder: mode === 'preserve'
        ? t('Non-merge commits in topological order · Git preserves branch structure')
        : t('Preview · oldest first · select a row to edit') });
      if (!item) return;
      if ('row' in item) { await edit(item.row as Row); continue; }
      if (item.label === visual) {
        const updated = await visualPlan(window, rows);
        if (updated) rows.splice(0, rows.length, ...updated);
        continue;
      }
      if (item.label !== auto) break;
      for (const row of [...rows].reverse()) {
        if (!row.link) continue;
        rows.splice(rows.indexOf(row), 1);
        rows.splice(rows.findIndex(r => r.commit === row.link) + 1, 0, row);
        row.action = row.subject.startsWith('fixup!') ? 'fixup' : 'squash';
      }
    }
  }
  return { steps: rows, mode, unedited: rows.every((row, i) => row === original[i] && row.action === 'pick') };
}

function visualPlan(window: typeof vscode.window, rows: Row[]) {
  const panel = window.createWebviewPanel('ideaGitGraph.rebase', t('Visual rebase plan'), 1,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
  const view = panel.webview;
  const { nonce, meta } = webviewSecurity(view);
  const choices = ['pick', 'edit', 'reword', 'fixup', 'squash', 'drop'];
  return new Promise<Row[] | undefined>(resolve => {
    const listener = view.onDidReceiveMessage(message => {
      if (message?.type === 'ready') return view.postMessage({ rows, choices });
      if (message?.type !== 'apply' || !Array.isArray(message.steps) || message.steps.length !== rows.length) return;
      const available = new Map(rows.map(row => [row.commit, row]));
      const result: Row[] = [];
      let picked = false;
      for (const step of message.steps) {
        const row = available.get(step?.commit);
        if (!row || !choices.includes(step.action)) return;
        available.delete(row.commit);
        if (step.action === 'reword' && (typeof step.message !== 'string' || !step.message.trim() || step.message.includes('\0'))) return;
        if (['fixup', 'squash'].includes(step.action) && !picked) return;
        if (step.action !== 'drop') picked = true;
        result.push({ ...row, action: step.action, message: step.action === 'reword' ? step.message : undefined });
      }
      if (!picked) return;
      resolve(result);
      panel.dispose();
    });
    panel.onDidDispose(() => { listener.dispose(); resolve(undefined); });
    view.html = `<!doctype html><html><head>${meta}<style nonce="${nonce}">
      main{display:grid;grid-template-columns:2fr 1fr;gap:16px}
      section{display:flex;align-items:center;gap:6px;padding:8px;cursor:grab;border-bottom:1px solid var(--vscode-panel-border)}
      section:hover{background:var(--vscode-list-hoverBackground)}
      span,textarea{flex:1;min-width:0;overflow-wrap:anywhere}
      select,textarea{color:var(--vscode-input-foreground);background:var(--vscode-input-background)}
      button{color:var(--vscode-button-foreground);background:var(--vscode-button-background);padding:6px}
      button:disabled{opacity:.5} aside{white-space:pre-wrap;overflow-wrap:anywhere}
      b{padding:5px;border:1px dashed var(--vscode-focusBorder)}
    </style></head><body><h2>Rebase · oldest first</h2>
    <p>Drag onto a row to insert before it, or onto Fixup or Squash to combine with that commit.</p>
    <main><div></div><aside aria-live="polite"></aside></main><button>Use plan</button>
    <script nonce="${nonce}">
      const api = acquireVsCodeApi(), list = document.querySelector('div'), apply = document.querySelector('button');
      let rows, choices, dragged;
      function preview() {
        let n = 0, valid = true;
        const graph = [];
        for (const row of rows) {
          if (row.action === 'drop') continue;
          const fold = ['fixup','squash'].includes(row.action);
          if (fold && !n || row.action === 'reword' && !row.message?.trim()) valid = false;
          graph.push((fold ? '  ↳ ' + row.action : '● ' + ++n) + '  ' + (row.message || row.subject));
        }
        apply.disabled = !valid || !n;
        document.querySelector('aside').textContent = 'Result\\n\\n' + graph.join('\\n');
      }
      function draw() {
        list.replaceChildren();
        for (const row of rows) {
          const line = document.createElement('section');
          line.draggable = true;
          line.ondragstart = e => { dragged = row; e.dataTransfer.setData('text/plain', row.commit); };
          line.ondragend = () => { dragged = undefined; };
          line.ondragover = e => e.preventDefault();
          line.ondrop = e => {
            e.preventDefault();
            if (!dragged || dragged === row) return;
            const fold = e.target.dataset.fold;
            rows.splice(rows.indexOf(dragged), 1);
            if (fold) { dragged.action = fold; delete dragged.message; }
            rows.splice(rows.indexOf(row) + (fold ? 1 : 0), 0, dragged);
            dragged = undefined;
            draw();
          };
          const select = document.createElement('select');
          for (const name of choices) select.add(new Option(name,name));
          select.value = row.action;
          select.onchange = () => {
            row.action = select.value;
            row.message = row.action === 'reword' ? row.subject : undefined;
            draw();
          };
          const text = document.createElement(row.action === 'reword' ? 'textarea' : 'span');
          if (row.action === 'reword') {
            text.value = row.message;
            text.oninput = () => { row.message = text.value; preview(); };
          } else text.textContent = row.subject;
          line.append(row.commit.slice(0,8),select,text);
          for (const action of ['fixup','squash']) {
            const zone = document.createElement('b');
            zone.dataset.fold = action;
            zone.textContent = action;
            line.append(zone);
          }
          list.append(line);
        }
        preview();
      }
      window.onmessage = ({ data }) => { rows = data.rows; choices = data.choices; draw(); };
      apply.onclick = () => api.postMessage({ type: 'apply', steps: rows });
      api.postMessage({ type: 'ready' });
    </script></body></html>`;
  });
}
