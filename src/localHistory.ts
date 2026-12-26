import type * as vscode from 'vscode';
import { basename, dirname, join } from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { isRecord, isRepositoryPath } from './validation';

export const historyFiles = new Map<string, string>();
let historyRoot: string | undefined;
export let historyIcons: vscode.Uri | undefined;

// VS Code's WorkingCopyHistoryModel indexes each resource by hash(uri.toString()).
export function historyKey(resource: string) {
  let hash = 149417;
  for (let i = 0; i < resource.length; i++) hash = (31 * hash + resource.charCodeAt(i)) | 0;
  return hash.toString(16);
}

export function snapshots(index: unknown, resource: string) {
  if (!isRecord(index) || index.resource !== resource || !Array.isArray(index.entries)) return [];
  return index.entries.flatMap((entry: unknown) =>
    isRecord(entry) && typeof entry.id === 'string' && /^[a-zA-Z0-9]{4}(\.[^/\\:\0\r\n]*)?$/.test(entry.id)
      && typeof entry.timestamp === 'number' && Number.isFinite(new Date(entry.timestamp).getTime())
      ? [{ kind: 'local' as const, id: entry.id, timestamp: entry.timestamp }] : []
  ).sort((a, b) => b.timestamp - a.timestamp);
}

export async function readSnapshots(uri: vscode.Uri) {
  if (!historyRoot || uri.scheme !== 'file') return [];
  const resource = uri.toString();
  const file = join(historyRoot, historyKey(resource), 'entries.json');
  try {
    if (!(await lstat(dirname(file))).isDirectory() || !(await lstat(file)).isFile()) return [];
    return snapshots(JSON.parse(await readFile(file, 'utf8')), resource);
  } catch {
    return [];
  }
}

export function registerLocalHistory(api: typeof vscode, context: vscode.ExtensionContext, activeRoot: () => string | undefined) {
  const storage = context.globalStorageUri;
  const profile = storage?.scheme === 'file' ? dirname(dirname(storage.fsPath)) : undefined;
  historyRoot = profile && join(basename(dirname(profile)) === 'profiles' ? dirname(dirname(profile)) : profile, 'History');
  historyIcons = context.extensionUri && api.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
  for (const action of ['showLocalHistory', 'compareLocalHistory']) {
    context.subscriptions.push(api.commands.registerCommand('ideaGitGraph.' + action, async (data: unknown) => {
      if (!api.workspace.isTrusted || !isRecord(data)) return;
      const file = typeof data.historyPanel === 'string' ? historyFiles.get(data.historyPanel)
        : typeof data.root === 'string' && data.root === activeRoot() && isRepositoryPath(data.historyPath)
          ? join(data.root, data.historyPath) : undefined;
      if (!file) return;
      const uri = api.Uri.file(file);
      try {
        if (action === 'compareLocalHistory') {
          const entries = await readSnapshots(uri);
          const entry = data.snapshot === undefined ? entries[0] : entries.find(e => e.id === data.snapshot);
          if (entry) {
            await api.commands.executeCommand('workbench.action.localHistory.compareWithFile', { uri, handle: entry.id });
            return;
          }
          void api.window.showInformationMessage('Local snapshot unavailable. Check the Timeline for this file.');
        }
        await api.commands.executeCommand('files.openTimeline', uri);
        await api.commands.executeCommand('timeline.focus');
      } catch (error) {
        void api.window.showErrorMessage('Local History: ' + String(error));
      }
    }));
  }
}
