import * as vscode from 'vscode';
import { commandFooter } from './commitViewHtml';
import { commandLine } from './gitConsoleStore';
import { mergeArguments, mergeFlags } from './operationArguments';
import { webviewSecurity } from './webviewSecurity';
import { t } from './l10n';

let media: vscode.Uri, icons: vscode.Uri;
export function configurePreview(root: vscode.Uri) {
  media = vscode.Uri.joinPath(root, 'media');
  icons = vscode.Uri.joinPath(root, 'node_modules', '@vscode', 'codicons', 'dist');
}

export function previewOptions() {
  return { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media, icons] };
}

export function previewAssets(view: vscode.Webview) {
  const { nonce, meta } = webviewSecurity(view, { icons: true });
  const uri = (root: vscode.Uri, name: string) => view.asWebviewUri(vscode.Uri.joinPath(root, name));
  return { nonce, meta: meta + `<link rel="stylesheet" href="${uri(icons, 'codicon.css')}">
    <link rel="stylesheet" href="${uri(media, 'commandPreview.css')}">`,
    footer: commandFooter() + `<script nonce="${nonce}" src="${uri(media, 'gitConsole.js')}"></script>` };
}

export function attachPreview(panel: vscode.WebviewPanel, build: (flags: string[], remote: string, target: string) => string[]) {
  let command = '';
  const listener = panel.webview.onDidReceiveMessage(msg => {
    if (!vscode.workspace.isTrusted) return;
    if (msg?.type === 'copyCommand' && command && msg.command === command)
      return vscode.env.clipboard.writeText(command);
    if (msg?.type !== 'command' || !Array.isArray(msg.flags)) return;
    try { command = commandLine(build(msg.flags, msg.remote, msg.target)); }
    catch { command = ''; }
    return panel.webview.postMessage({ type: 'command', command, sequence: msg.sequence });
  });
  panel.onDidDispose(() => listener.dispose());
}

export function operationDialog(title: string, flags: string[], build: (selected: string[]) => string[],
  exclusive = false, hint = '') {
  const panel = vscode.window.createWebviewPanel('ideaGitGraph.command', title, vscode.ViewColumn.Active, previewOptions());
  const { nonce, meta, footer } = previewAssets(panel.webview);
  const selected = (values: unknown[]) => flags.filter(flag => values.includes(flag));
  attachPreview(panel, values => build(selected(values)));
  return new Promise<string[] | undefined>(resolve => {
    panel.onDidDispose(() => resolve(undefined));
    panel.webview.onDidReceiveMessage(msg => {
      if (msg?.type === 'cancel') panel.dispose();
      if (msg?.type !== 'run' || !Array.isArray(msg.flags) || !vscode.workspace.isTrusted) return;
      const options = selected(msg.flags);
      if (exclusive && options.length > 1) return;
      resolve(options);
      panel.dispose();
    });
    panel.webview.html = `<!DOCTYPE html><html><head>${meta}<style nonce="${nonce}">
      body {max-width: 760px; margin:auto; padding: 16px}
      label {display:block; margin: 10px 0}
      footer {display:flex; gap:8px; margin:12px 0}
      footer button {background:var(--vscode-button-background); color:var(--vscode-button-foreground); border:0; padding:5px 12px; cursor:pointer}
    </style></head><body><h2>${title}</h2><p>${hint}</p>
      ${(exclusive ? ['', ...flags] : flags).map(flag =>
        `<label><input name="flag" type="${exclusive ? 'radio' : 'checkbox'}" value="${flag}" ${flag ? '' : 'checked'}> ${flag || t('Default')}</label>`).join('')}
      <footer><button id="run" disabled>${title}</button><button id="cancel">${t('Cancel')}</button></footer>
      ${footer}</body></html>`;
  });
}

export async function mergeDialog(target: string) {
  const flags = await operationDialog(t('Merge'), mergeFlags, values => mergeArguments(target, values[0]), true,
    t('This can change the working tree.'));
  return flags && (flags[0] ?? '');
}

export function gitPalette(graph: boolean, conflicts: boolean, initial = '') {
  const picker = vscode.window.createQuickPick<vscode.QuickPickItem & {command: string}>();
  picker.title = t('Git Command Palette');
  picker.placeholder = t('Search Git actions');
  picker.value = initial;
  const modifier = process.platform === 'darwin' ? '⌘' : 'Ctrl+';
  const actions = [
    ...(conflicts ? [['nextConflict', t('Next Conflict'), 'Alt+F8'], ['previousConflict', t('Previous Conflict'), 'Shift+Alt+F8']] : []),
    ...(graph ? [['quickSelectBranch', t('Select Branch'), 'Alt+B']] : [['open', t('Open Git Graph'), '']]),
    ['popup.commit', t('Commit'), modifier + 'K'], ['popup.push', t('Push'), modifier + 'Shift+K'],
    ['popup.update', t('Update Project'), modifier + 'T'], ['showReflog', t('Show Reflog'), ''],
    ['recoveryTimeline', t('History Editing and Recovery...'), ''],
    ['buildPatch', t('Build Patch from Hunks...'), ''],
    ['undoLastAction', t('Undo Last Git Action'), ''], ['redoLastAction', t('Redo Last Git Action'), '']
  ];
  picker.items = actions.map(([command,label,description]) => ({command:'ideaGitGraph.' + command,label,description}));
  picker.onDidAccept(() => {
    const item = picker.selectedItems[0];
    if (!item) return;
    picker.hide();
    void vscode.commands.executeCommand(item.command).then(undefined, error => vscode.window.showErrorMessage(String(error)));
  });
  picker.onDidHide(() => picker.dispose());
  picker.show();
}
