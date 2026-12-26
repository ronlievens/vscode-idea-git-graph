import { isWebviewMessage } from './validation';
import * as vscode from 'vscode';
import { gitConsole } from './gitConsoleStore';
import { webviewSecurity } from './webviewSecurity';

export function registerGitConsole(context: vscode.ExtensionContext) {
  let panel: vscode.WebviewPanel | undefined;
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.console', () => {
    if (panel) return panel.reveal();
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    const current = panel = vscode.window.createWebviewPanel('ideaGitGraph.console', 'Git Console',
      vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [media] });
    const view = current.webview;
    const { meta, nonce } = webviewSecurity(view);
    const script = view.asWebviewUri(vscode.Uri.joinPath(media, 'gitConsole.js'));
    let timer: NodeJS.Timeout | undefined;
    const sent = new Map<number, string>();
    function update() {
      timer = undefined;
      if (!current.visible || current !== panel) return;
      const entries = gitConsole.entries();
      const ids = entries.map(e => e.id);
      for (const id of sent.keys()) if (!gitConsole.get(id)) sent.delete(id);
      const changes = entries.flatMap(entry => {
        const more = !!gitConsole.full(entry.id);
        const version = entry.status + more;
        if (sent.get(entry.id) === version) return [];
        sent.set(entry.id, version);
        return [{ ...entry, more }];
      });
      void view.postMessage({ ids, changes });
    }
    gitConsole.changed = () => { timer ??= setTimeout(update, 100); };
    current.onDidDispose(() => {
      clearTimeout(timer);
      gitConsole.changed = undefined;
      panel = undefined;
    });
    current.onDidChangeViewState(() => gitConsole.changed?.());
    view.onDidReceiveMessage(message => {
      if (!vscode.workspace.isTrusted || !isWebviewMessage(message)) return;
      if (message?.type === 'ready') { sent.clear(); gitConsole.changed?.(); return; }
      if (message?.type === 'clear') return gitConsole.clear();
      if (typeof message.id !== 'number' || !Number.isSafeInteger(message.id)) return;
      const entry = gitConsole.get(message.id);
      if (!entry) return;
      if (message.type === 'copy') void vscode.env.clipboard.writeText(entry.command);
      if (message.type === 'cancel') gitConsole.cancel(entry.id);
      if (message.type === 'more') void view.postMessage({ id: entry.id, full: gitConsole.full(entry.id) });
    });
    view.html = `<!doctype html><html><head><meta charset="utf-8">${meta}
<style nonce="${nonce}">
body { padding:0 12px }
header, .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:8px 0 }
header { position:sticky; top:0; background:var(--vscode-editor-background) }
input,select,button { font:inherit; padding:4px 7px; color:var(--vscode-input-foreground); background:var(--vscode-input-background); border:1px solid var(--border) }
input,code { flex:1 1 270px; min-width:0 }
button { cursor:pointer; color:var(--vscode-button-secondaryForeground); background:var(--vscode-button-secondaryBackground) }
button:hover { background:var(--vscode-button-secondaryHoverBackground) }
article { border-top:1px solid var(--border); padding-bottom:6px; overflow-wrap:anywhere }
summary { cursor:pointer; color:var(--vscode-textLink-foreground) }
pre,code { font-family:var(--vscode-editor-font-family); white-space:pre-wrap }
pre { max-height:45vh; overflow:auto; background:var(--vscode-textCodeBlock-background); padding:8px }
.failed,.stderr { color:var(--vscode-errorForeground) }
.success { color:var(--vscode-testing-iconPassed) }
.running { color:var(--vscode-progressBar-background) }
small { color:var(--vscode-descriptionForeground) }
</style></head><body>
<header><input type="search" aria-label="Search" placeholder="Search command, file or output…">
<select aria-label="Repository"><option value="">All repositories</option></select>
<select aria-label="Status"><option value="">All statuses</option><option>running</option><option>failed</option><option>success</option><option>cancelled</option></select>
<label><input type="checkbox"> Hide reads</label><button>Clear</button><small></small></header>
<main></main><script nonce="${nonce}" src="${script}"></script></body></html>`;
  }), { dispose: () => panel?.dispose() });
}
