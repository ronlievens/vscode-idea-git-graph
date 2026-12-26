import type * as vscode from 'vscode';
import { lstat, open } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { errorMessage, GitRepository } from './gitApi';
import { gitText } from './gitProcess';
import { t } from './l10n';

export function parseLocks(output: string) {
  const data = JSON.parse(output);
  const locks: unknown = Array.isArray(data) ? data : data?.locks;
  if (!Array.isArray(locks)) throw new Error(t('Invalid Git LFS locks response'));
  return locks.map(lock => {
    if (typeof lock?.path !== 'string' || !lock.path) throw new Error(t('Invalid Git LFS lock'));
    return { path: lock.path as string, owner: String(lock.owner?.name ?? '?'), time: String(lock.locked_at ?? '?') };
  });
}

export function isLfsPointer(bytes: Buffer) {
  return bytes.length <= 1024 && /^version https:\/\/git-lfs.github.com\/spec\/v1\r?\n(?:ext-\d+-[^\r\n]+\r?\n)*oid sha256:[a-f0-9]{64}\r?\nsize \d+(?:\r?\n)?$/.test(bytes.toString());
}

const large = 10 * 1024 * 1024;
export function untrackedBinary(size: number, sample: Buffer, tracked: boolean) {
  return size >= large && !tracked && sample.includes(0);
}

async function sampleFile(path: string, limit: number) {
  const file = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(limit);
    const { bytesRead } = await file.read(bytes, 0, limit, 0);
    return bytes.subarray(0, bytesRead);
  } finally { await file.close(); }
}

export function filterPaths(output: string) {
  const fields = output.split('\0');
  const paths = new Set<string>();
  for (let i = 0; i + 2 < fields.length; i += 3) {
    if (fields[i + 2] === 'lfs') paths.add(fields[i]);
  }
  return paths;
}

// LFS interprets include as a comma-separated list of patterns.
export function pullArgs(path: string) {
  if (!path || path.trim() !== path || /[,?*\[\]\\\r\n]/.test(path) || /^[!#]/.test(path)) {
    throw new Error(t('Cannot safely select this path with Git LFS --include.'));
  }
  return ['pull', '--include=/' + path, '--exclude='];
}

interface Row extends vscode.QuickPickItem { path?: string }

export async function inspectLfs(vs: typeof vscode, repo: GitRepository, lifetime: AbortSignal, readRules: () => Promise<string[]>) {
  const root = repo.rootUri.fsPath;
  const installed = await gitText(root, ['lfs', 'version'], { signal: lifetime }).then(v => v.startsWith('git-lfs/'), () => false);
  const rules = installed ? [] : await readRules();
  lifetime.throwIfAborted();
  if (!installed && !rules.length) {
    void vs.window.showInformationMessage(t('No Git LFS installation or LFS rules found.'));
    return;
  }
  const panel = vs.window.createQuickPick<Row>();
  panel.title = 'Git LFS · ' + root;
  panel.placeholder = t('Search files, owners and patterns. Use the buttons on each file for actions.');
  panel.matchOnDescription = true;
  panel.matchOnDetail = true;
  const button = (icon: string, tooltip: string) => ({ iconPath: new vs.ThemeIcon(icon), tooltip });
  const fetch = button('cloud-download', t('Fetch LFS Object'));
  const lock = button('lock', t('Lock File'));
  const unlock = button('unlock', t('Unlock File'));
  panel.buttons = [button('refresh', t('Refresh'))];
  const controller = new AbortController();
  const signal = controller.signal;
  const close = () => {
    lifetime.removeEventListener('abort', close);
    controller.abort();
    panel.dispose();
  };
  lifetime.addEventListener('abort', close, { once: true });
  panel.onDidHide(close);
  const git = (args: string[], input?: string) => gitText(root, args, { signal, input });
  const lfs = (...args: string[]) => git(['lfs', ...args]);
  const section = (label: string): Row => ({ label, kind: vs.QuickPickItemKind.Separator });

  async function refresh(action?: () => Promise<string>) {
    if (panel.busy || signal.aborted) return;
    panel.busy = true;
    try {
      if (action) {
        await action();
        await repo.status();
      }
      const errors: Row[] = [];
      const report = (error: unknown) => errors.push({ label: '$(warning) ' + errorMessage(error) });
      const changed = new Set([...repo.state.indexChanges, ...repo.state.workingTreeChanges, ...repo.state.untrackedChanges]
        .map(change => relative(root, change.uri.fsPath).split(sep).join('/')));
      const paths = new Set<string>(changed);
      const patterns: Row[] = [];
      const locks: Row[] = [];
      const locked = new Set<string>();
      if (installed) {
        await Promise.all([
          lfs('ls-files').then(output => {
            for (const line of output.split('\n')) {
              const match = /^[a-f0-9]+ [*-] (.+)$/.exec(line);
              if (match) paths.add(match[1]);
            }
          }).catch(report),
          lfs('track').then(output => {
            for (const line of output.split(/\r?\n/)) if (line.trim()) patterns.push({ label: line.trim() });
          }).catch(report),
          lfs('locks', '--json').then(output => {
            for (const entry of parseLocks(output)) {
              locked.add(entry.path);
              locks.push({ label: entry.path, path: entry.path, description: entry.owner, detail: entry.time, buttons: [unlock] });
            }
          }).catch(report)
        ]);
      } else {
        errors.push({ label: t('Git LFS is unavailable. Showing files matching Git attributes.') });
        for (const path of (await git(['ls-files', '-z'])).split('\0')) if (path) paths.add(path);
        for (const label of rules) patterns.push({ label });
      }
      const tracked = paths.size ? filterPaths(await git(['check-attr', '-z', '--stdin', 'filter'], [...paths].join('\0') + '\0')) : new Set<string>();
      const warnings: Row[] = [];
      const files: Row[] = [];
      for (const path of paths) {
        signal.throwIfAborted();
        const isTracked = tracked.has(path);
        if (!isTracked && !installed && !changed.has(path)) continue;
        const full = join(root, path);
        try {
          const stat = await lstat(full).catch(error => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
          });
          if (stat && !stat.isFile()) continue;
          if (!isTracked && changed.has(path) && stat && stat.size >= large &&
              untrackedBinary(stat.size, await sampleFile(full, 8000), isTracked)) {
            warnings.push({ label: '$(warning) ' + path, description: t('Large binary without LFS tracking') });
          }
          if (!isTracked && changed.has(path)) continue;
          const pointer = stat && stat.size <= 1024 && isLfsPointer(await sampleFile(full, 1025));
          const description = !stat ? t('Missing') : pointer ? t('Pointer Only (Not Fetched)') : t('Downloaded (Hydrated)');
          const buttons = installed ? [locked.has(path) ? unlock : lock] : [];
          if (installed && pointer) buttons.unshift(fetch);
          files.push({ label: path, path, description, buttons });
        } catch (error) { report(error); }
      }
      if (!signal.aborted) panel.items = [...errors, ...warnings, section(t('LFS files ({0})', files.length)), ...files,
        section(t('File locks ({0})', locks.length)), ...locks, section(t('Tracking patterns')), ...patterns];
    } catch (error) {
      if (!signal.aborted) panel.items = [{ label: '$(warning) ' + errorMessage(error) }, ...panel.items];
    } finally { if (!signal.aborted) panel.busy = false; }
  }
  panel.onDidTriggerButton(() => void refresh());
  panel.onDidTriggerItemButton(({ item, button }) => {
    const path = item.path;
    if (path) void refresh(() => button === fetch ? lfs(...pullArgs(path)) : lfs(button === lock ? 'lock' : 'unlock', '--', path));
  });
  panel.show();
  await refresh();
}
