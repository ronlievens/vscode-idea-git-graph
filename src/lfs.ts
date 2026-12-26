import type * as vscode from 'vscode';
import { readFile } from 'node:fs/promises';
import { relative, sep, join } from 'node:path';
import { errorMessage, getGitApi, GitRepository } from './gitApi';
import { gitText } from './gitProcess';
import { inspectLfs } from './lfsInspector';
import { t } from './l10n';

export function tracksLfs(attributes: string) {
  return attributes.split(/\r?\n/).some(line => !/^\s*#/.test(line) && /\sfilter=lfs(?:\s|$)/.test(line));
}

export function registerLfs(vs: typeof vscode, context: vscode.ExtensionContext, pick: () => Promise<GitRepository | undefined>) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const attributes = async (root: string) => tracksLfs(await readFile(join(root, '.gitattributes'), 'utf8').catch(() => ''));
  context.subscriptions.push({ dispose: () => lifetime.abort() });
  for (const action of ['inspect', 'status', 'track']) {
    context.subscriptions.push(vs.commands.registerCommand('ideaGitGraph.lfs.' + action, async (uri?: vscode.Uri) => {
      if (!vs.workspace.isTrusted) return;
      try {
        const repo = uri?.scheme === 'file' ? (await getGitApi())?.getRepository(uri) : await pick();
        if (!repo) throw new Error(t('No Git repository for the selected item.'));
        const root = repo.rootUri.fsPath;
        if (action === 'inspect') {
          await inspectLfs(vs, repo, signal, async () => {
            const names = await gitText(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
              '.gitattributes', '**/.gitattributes'], { signal, env: { GIT_LITERAL_PATHSPECS: '0' } });
            const rules: string[] = [];
            for (const name of new Set(['.gitattributes', ...names.split('\0').filter(Boolean)])) {
              const content = await readFile(join(root, name), 'utf8').catch(() => '');
              for (const line of content.split(/\r?\n/)) if (tracksLfs(line)) rules.push(name + ' · ' + line);
            }
            return rules;
          });
          return;
        }
        const args = ['lfs', action];
        if (action === 'track') {
          const value = uri ? relative(root, uri.fsPath).split(sep).join('/') : '';
          const pattern = await vs.window.showInputBox({ prompt: t('Git LFS pattern'), value,
            validateInput: input => !input.trim() || /^-|[\r\n\0]/.test(input) ? t('Enter a valid LFS pattern') : undefined });
          if (!pattern) return;
          args.push(pattern);
        }
        const output = await vs.window.withProgress({
          location: vs.ProgressLocation.Notification, title: 'Git LFS · ' + action, cancellable: true
        }, async (_, token) => {
          const request = new AbortController();
          const abort = () => request.abort();
          const listener = token.onCancellationRequested(abort);
          signal.addEventListener('abort', abort, { once: true });
          try { return await gitText(root, args, { signal: request.signal }); }
          finally { listener.dispose(); signal.removeEventListener('abort', abort); }
        });
        if (action === 'status') {
          const label = await attributes(root) ? t('LFS rules detected') : t('No root LFS rules');
          await vs.window.showTextDocument(await vs.workspace.openTextDocument({ language: 'plaintext', content: root + ' · ' + label + '\n\n' + output }));
        } else {
          await repo.status();
          void vs.window.showInformationMessage(output.trim() || t('Git LFS operation completed.'));
        }
      } catch (error) {
        if ((error as Error).name !== 'AbortError') void vs.window.showErrorMessage(errorMessage(error));
      }
    }));
  }
}
