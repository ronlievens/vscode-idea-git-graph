import * as vscode from 'vscode';
import { posix } from 'node:path';

interface IconTheme {
  iconDefinitions: Record<string, { iconPath?: string }>;
  fileNames?: Record<string, string>;
  fileExtensions?: Record<string, string>;
  folderNames?: Record<string, string>;
  file?: string;
  folder?: string;
}

// Image-based themes expose relative assets. Font themes use the webview fallback.
export async function changeIcons(view: vscode.Webview) {
  const id = vscode.workspace.getConfiguration('workbench').get<string>('iconTheme');
  if (!id) return;
  for (const extension of vscode.extensions.all) {
    const entry = extension.packageJSON.contributes?.iconThemes?.find((item: {id:string}) => item.id === id);
    if (!entry) continue;
    const root = extension.extensionUri;
    const uri = vscode.Uri.joinPath(root, entry.path);
    const bytes = await vscode.workspace.fs.readFile(uri);
    const theme: IconTheme = JSON.parse(Buffer.from(bytes).toString('utf8'));
    return {
      root,
      icon(name: string, folder = false) {
        const key = name.toLowerCase();
        const suffixes = key.split('.').slice(1);
        let definition = folder ? theme.folderNames?.[key] : theme.fileNames?.[key];
        while (!folder && !definition && suffixes.length) {
          definition = theme.fileExtensions?.[suffixes.join('.')];
          suffixes.shift();
        }
        definition ??= folder ? theme.folder : theme.file;
        const path = definition && theme.iconDefinitions?.[definition]?.iconPath;
        if (!path || typeof path !== 'string') return;
        const asset = uri.with({ path: posix.join(posix.dirname(uri.path), path) });
        if (asset.path.startsWith(root.path + '/')) return view.asWebviewUri(asset).toString();
      }
    };
  }
}
