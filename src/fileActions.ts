import { revisionUri } from './revisionUri';
import type { GitService } from './gitService';
import { runGit } from './gitProcess';
import { CommitDetailsCache } from './commitDetailsCache';
import { isHash, isRepositoryPath } from './validation';
import { appendFile, lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { openFileHistory } from './fileHistory';
import { t } from './l10n';

export type FileAction = 'diff' | 'diffNewTab' | 'diffLocal' | 'compareBeforeLocal' | 'getFromRevision' | 'showChangesToParents' | 'before' | 'openRevision' | 'edit' | 'history' | 'patch' | 'cherryPick' | 'revert' | 'copyPath';
interface FileActionRequest { type: FileAction; hash: string; paths: string[]; compare?: string; }

/** Uses the existing idea-git-graph content provider. The caller registers commands,
 * catches errors, and refreshes the graph and Git status after mutations. */
export function createFileActions(git: GitService, refresh: () => Promise<void>, details = new CommitDetailsCache(git)) {
  const vscode = require('vscode') as typeof import('vscode');
  const localUri = async (path: string) => {
    const root = await realpath(git.repository);
    const actual = await realpath(resolve(root, path));
    const rel = relative(root, actual);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(t('Invalid path'));
    return vscode.Uri.file(actual);
  };
  const localOrEmptyUri = async (path: string) => {
    try { return await localUri(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return revisionUri(vscode.Uri, git.repository, '', path);
      throw error;
    }
  };
  const clean = async (signal?: AbortSignal) => {
    if ((await runGit(git.repository, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], { signal })).length) throw new Error(t('A clean working tree and index are required'));
    const root = await realpath(git.repository);
    for (const document of vscode.workspace.textDocuments) {
      if (!document.isDirty || document.uri.scheme !== 'file') continue;
      const actual = await realpath(document.uri.fsPath).catch(() => document.uri.fsPath);
      for (const [directory, path] of [[root, actual], [resolve(git.repository), document.uri.fsPath]]) {
        const rel = relative(directory, path);
        if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) throw new Error(t('Save or close unsaved files before applying changes'));
      }
    }
  };
  return {
    async run(request: FileActionRequest, signal?: AbortSignal): Promise<boolean> {
      if (!request || !Array.isArray(request.paths) || !request.paths.length || !request.paths.every(isRepositoryPath)) throw new Error(t('Invalid path'));
      if (new Set(request.paths).size !== request.paths.length) throw new Error(t('Duplicate paths are not supported'));
      const run = (args: string[], input?: Buffer) => runGit(git.repository, args, { input, signal });
      const compare = request.compare && !isHash(request.compare) ? await git.revision(request.compare, signal) : request.compare;
      const detail = details.current(request.hash, compare) ?? await details.load(request.hash, compare, signal);
      const base = compare || detail.parents[0];
      const { diff } = detail;
      const files = request.paths.map(path => {
        const file = diff.files.find(item => item.path === path);
        if (!file) throw new Error(t('File is not part of this comparison'));
        return file;
      });
      const one = () => {
        if (files.length !== 1) throw new Error(t('Select exactly one file'));
        return files[0];
      };
      switch (request.type) {
        case 'copyPath': await vscode.env.clipboard.writeText(one().path); return true;
        case 'diff': case 'diffNewTab': {
          const file = one();
          await vscode.commands.executeCommand('vscode.diff', revisionUri(vscode.Uri, git.repository, file.status.startsWith('A') ? '' : base || '', file.originalPath || file.path), revisionUri(vscode.Uri, git.repository, file.status.startsWith('D') ? '' : detail.hash, file.path), `${file.path} (${base?.slice(0, 7) || t('empty')} ↔ ${detail.hash.slice(0, 7)})`, ...(request.type === 'diffNewTab' ? [{ preview: false }] : []));
          return true;
        }
        case 'diffLocal': case 'compareBeforeLocal': {
          const file = one();
          const before = request.type === 'compareBeforeLocal';
          const original = before && compare ? await details.load(detail.hash, undefined, signal) : detail;
          const parentFile = before ? original.diff.files.find(item => item.path === file.path) : file;
          if (!parentFile) throw new Error(t('File is not part of this comparison'));
          const revision = before ? (parentFile.status.startsWith('A') ? '' : detail.parents[0] || '') : (file.status.startsWith('D') ? '' : detail.hash);
          await vscode.commands.executeCommand('vscode.diff', revisionUri(vscode.Uri, git.repository, revision, before ? parentFile.originalPath || file.path : file.path), await localOrEmptyUri(file.path), `${file.path} (${revision.slice(0, 7) || t('empty')} ↔ ${t('Local')})`);
          return true;
        }
        case 'showChangesToParents': {
          const file = one();
          let parent = detail.parents[0];
          if (detail.parents.length > 1) {
            const selected = await vscode.window.showQuickPick(detail.parents.map(hash => ({ label: hash.slice(0, 7), description: hash, hash })), { placeHolder: t('Select a parent') });
            if (!selected) return false;
            parent = selected.hash;
          }
          const parentDiff = parent === base ? diff : (await details.load(detail.hash, parent, signal)).diff;
          const parentFile = parentDiff.files.find(item => item.path === file.path);
          if (!parentFile) throw new Error(t('File is not part of this comparison'));
          await vscode.commands.executeCommand('vscode.diff', revisionUri(vscode.Uri, git.repository, parentFile.status.startsWith('A') ? '' : parent || '', parentFile.originalPath || parentFile.path), revisionUri(vscode.Uri, git.repository, parentFile.status.startsWith('D') ? '' : detail.hash, parentFile.path), `${file.path} (${parent?.slice(0, 7) || t('empty')} ↔ ${detail.hash.slice(0, 7)})`);
          return true;
        }
        case 'getFromRevision': {
          const file = one();
          const tree = async (revision: string) => (await run(['ls-tree', '-z', revision, '--', file.path])).toString('utf8');
          await clean(signal);
          const head = (await run(['rev-parse', '--verify', 'HEAD^{commit}'])).toString().trim();
          if (!/^100(644|755) blob [0-9a-f]+\t/.test(await tree(detail.hash)) || !/^100(644|755) blob [0-9a-f]+\t/.test(await tree(head))) throw new Error(t('Only existing tracked regular files can be restored'));
          await localUri(file.path);
          const proceed = t('Restore');
          if (await vscode.window.showWarningMessage(t('Restore {0} from {1} to the working tree?', file.path, detail.hash.slice(0, 7)), { modal: true }, proceed) !== proceed) return false;
          await clean(signal);
          if ((await run(['rev-parse', '--verify', 'HEAD^{commit}'])).toString().trim() !== head) throw new Error(t('HEAD changed while awaiting confirmation'));
          await localUri(file.path);
          try { await runGit(git.repository, ['restore', '--source', detail.hash, '--worktree', '--', file.path]); } finally { await refresh(); }
          return true;
        }
        case 'before': case 'openRevision': {
          const file = one();
          const before = request.type === 'before';
          const revision = before ? (file.status.startsWith('A') ? '' : base || '') : (file.status.startsWith('D') ? '' : detail.hash);
          await vscode.window.showTextDocument(revisionUri(vscode.Uri, git.repository, revision, before ? file.originalPath || file.path : file.path));
          return true;
        }
        case 'edit': await vscode.window.showTextDocument(await localUri(one().path)); return true;
        case 'history': {
          const file = one();
          openFileHistory(git, file.path, detail.hash);
          return true;
        }
        case 'patch': {
          if (!base) throw new Error(t('Patch export for a root commit is not supported'));
          const paths = Array.from(new Set(files.flatMap(file => file.originalPath ? [file.originalPath, file.path] : [file.path])));
          const patch = await run(['diff', '--no-ext-diff', '--no-textconv', '--binary', '-M', base, detail.hash, '--', ...paths]);
          const destination = await vscode.window.showSaveDialog({ filters: { Patch: ['patch', 'diff'] }, saveLabel: t('Save patch') });
          if (!destination) return false;
          await vscode.workspace.fs.writeFile(destination, patch);
          return true;
        }
        case 'cherryPick': case 'revert': {
          if (request.compare || detail.parents.length !== 1 || files.some(file => file.status !== 'M')) throw new Error(t('Only modified files in single-parent commits are supported'));
          const tree = async (rev: string, path: string) => (await run(['ls-tree', '-z', rev, '--', path])).toString('utf8');
          for (const file of files) {
            const old = await tree(base!, file.path), current = await tree(detail.hash, file.path);
            if (!/^100(644|755) blob [0-9a-f]+\t/.test(old) || old.slice(0, 6) !== current.slice(0, 6)) throw new Error(t('Only regular files without mode changes are supported'));
          }
          await clean(signal);
          const head = (await run(['rev-parse', '--verify', 'HEAD^{commit}'])).toString().trim();
          const patch = await run(['diff', '--no-ext-diff', '--no-textconv', '--binary', '--no-renames', base!, detail.hash, '--', ...request.paths]);
          if (!patch.length) throw new Error(t('No changes to apply'));
          const args = ['apply', '--index', ...(request.type === 'revert' ? ['--reverse'] : []), '-'];
          await run(['apply', '--check', '--index', ...(request.type === 'revert' ? ['--reverse'] : []), '-'], patch);
          const proceed = t('Apply');
          if (await vscode.window.showWarningMessage(t('Apply {0} changes from {1} to the index and working tree?\n{2}', request.type, detail.hash.slice(0, 7), request.paths.join('\n')), { modal: true }, proceed) !== proceed) return false;
          await clean(signal);
          if ((await run(['rev-parse', '--verify', 'HEAD^{commit}'])).toString().trim() !== head) throw new Error(t('HEAD changed while awaiting confirmation'));
          try { await runGit(git.repository, args, { input: patch }); } finally { await refresh(); }
          return true;
        }
        default: throw new Error(t('Unsupported file action'));
      }
    }
  };
}

export async function addToGitignore(repository: string, path: string) {
  if (!isRepositoryPath(path) || /[\r\n]/.test(path)) throw new Error(t('Invalid path'));
  const root = await realpath(repository);
  const parts = path.split('/');
  for (let depth = parts.length - 1; depth >= 0; depth--) {
    const parent = resolve(root, ...parts.slice(0, depth));
    if (await realpath(parent) !== parent) throw new Error(t('Invalid path'));
    const file = resolve(parent, '.gitignore');
    const stat = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!stat && depth) continue;
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(t('Invalid ignore file'));
    const previous = stat ? await readFile(file, 'utf8') : '';
    const pattern = '/' + parts.slice(depth).join('/').replace(/[\\*?\[\] ]/g, '\\$&');
    if (previous.split(/\r?\n/).includes(pattern)) return;
    const eol = previous.includes('\r\n') ? '\r\n' : '\n';
    await appendFile(file, (previous && !previous.endsWith('\n') ? eol : '') + pattern + eol, { flag: stat ? 'a' : 'ax' });
    return;
  }
}
