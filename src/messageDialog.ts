import type * as vscode from 'vscode';
import { webviewSecurity } from './webviewSecurity';
import { isWebviewMessage } from './validation';
import { t } from './l10n';

const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const isMessage = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && !value.includes('\0');

/** A multiline commit message dialog; showInputBox would drop the line breaks. Resolves undefined on cancel. */
export function askCommitMessage(api: typeof vscode, title: string, prompt: string, value: string): Promise<string | undefined> {
  const panel = api.window.createWebviewPanel('ideaGitGraph.commitMessage', title, api.ViewColumn.Active,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] });
  const { nonce, meta } = webviewSecurity(panel.webview);
  return new Promise(resolve => {
    let result: string | undefined;
    panel.onDidDispose(() => { messages.dispose(); resolve(result); });
    const messages = panel.webview.onDidReceiveMessage((message: unknown) => {
      if (!isWebviewMessage(message)) return;
      if (message.type === 'ok' && isMessage(message.value)) result = message.value;
      else if (message.type !== 'cancel') return;
      panel.dispose();
    });
    // The parser drops one newline after <textarea>, so add it to keep any that the message starts with.
    panel.webview.html = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
${meta}
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
body { color: var(--vscode-foreground); font: var(--vscode-font-size) var(--vscode-font-family); max-width: 800px; margin: auto; padding: 16px; }
label { display: block; margin-bottom: 8px; overflow-wrap: anywhere; }
textarea { box-sizing: border-box; width: 100%; resize: vertical; padding: 8px; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--border)); }
textarea:focus { outline: 1px solid var(--vscode-focusBorder); }
div { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
button { font: inherit; padding: 4px 16px; border: 1px solid var(--vscode-button-border,var(--border)); border-radius: 3px; cursor: pointer; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
#ok { color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
button:disabled { opacity: .6; cursor: default; }
</style>
</head><body>
<label for="message">${escape(prompt)}</label>
<textarea id="message" rows="16">
${escape(value)}</textarea>
<div><button id="cancel">${escape(t('Cancel'))}</button><button id="ok">${escape(t('OK'))}</button></div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const message = document.getElementById('message');
const ok = document.getElementById('ok');
const validate = () => { ok.disabled = !message.value.trim(); };
const submit = () => { if (!ok.disabled) vscode.postMessage({ type: 'ok', value: message.value }); };
const cancel = () => vscode.postMessage({ type: 'cancel' });
message.addEventListener('input', validate);
ok.addEventListener('click', submit);
document.getElementById('cancel').addEventListener('click', cancel);
addEventListener('keydown', event => {
  if (event.key === 'Escape') cancel();
  else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) submit();
});
validate();
message.focus();
message.select();
</script>
</body></html>`;
  });
}
