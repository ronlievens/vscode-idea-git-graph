export function t(message: string, ...args: (string | number | boolean)[]): string {
  let vscode: typeof import('vscode');
  try { vscode = require('vscode') as typeof import('vscode'); }
  catch { return message.replace(/\{(\d+)\}/g, (match, index: string) => String(args[Number(index)] ?? match)); }
  return vscode.l10n.t(message, ...args);
}