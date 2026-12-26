import { isWebviewMessage } from './validation';
import * as vscode from 'vscode';

export function syncTreeIndent(webview: vscode.Webview, listeners: vscode.Disposable[]) {
  const send = () => {
    const indent = vscode.workspace.getConfiguration('workbench.tree').get<number>('indent', 8);
    void webview.postMessage({ type: 'treeIndent', indent: Math.max(4, Math.min(40, indent)) });
  };
  listeners.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('workbench.tree.indent')) send();
  }));
  listeners.push(webview.onDidReceiveMessage(message => {
    if (isWebviewMessage(message) && message.type === 'ready') send();
  }));
}
