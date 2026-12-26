import type * as vscode from 'vscode';
import { gitText } from './gitProcess';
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
      if (mode !== 'preserve' && rows.some(r => r.link)) commands.push({ label: auto });
      const item = await window.showQuickPick([...items, ...commands], { placeHolder: mode === 'preserve'
        ? t('Non-merge commits in topological order · Git preserves branch structure')
        : t('Preview · oldest first · select a row to edit') });
      if (!item) return;
      if ('row' in item) { await edit(item.row as Row); continue; }
      if (item.label !== auto) break;
      for (const row of [...rows].reverse()) {
        if (!row.link) continue;
        rows.splice(rows.indexOf(row), 1);
        rows.splice(rows.findIndex(r => r.commit === row.link) + 1, 0, row);
        row.action = row.subject.startsWith('fixup!') ? 'fixup' : 'squash';
      }
    }
  }
  return { steps: rows, mode };
}
