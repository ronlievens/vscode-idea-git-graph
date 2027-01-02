import { watch } from 'node:fs';
import { resolve } from 'node:path';
import type * as vscode from 'vscode';
import { refPaths, refStamp } from './gitService';
import { gitText } from './gitProcess';

export function refMonitor() {
  const cache = new Map<string, { paths: string[], stamp: string }>();
  const watched = new WeakMap<AbortSignal, Set<string>>();
  return async (root: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const previous = cache.get(root);
    if (watched.get(signal)?.has(root) && previous && await refStamp(previous.paths) === previous.stamp) return previous.stamp;
    const [refs, headLog] = await Promise.all([
      refPaths(root),
      gitText(root, ['rev-parse', '--git-path', 'logs/HEAD'], { signal })
    ]);
    const paths = [...refs, resolve(root, headLog.trim())];
    const stamp = await refStamp(paths);
    signal.throwIfAborted();
    const roots = watched.get(signal) ?? new Set<string>();
    roots.add(root);
    watched.set(signal, roots);
    cache.set(root, { paths, stamp });
    return stamp;
  };
}

export function autoRefresh(vs: typeof vscode, panel: vscode.WebviewPanel, uri: vscode.Uri,
  paths: string[], busy: () => boolean, refresh: () => Promise<void>, probe?: ReturnType<typeof refMonitor>,
  onCommit?: (signal: AbortSignal) => void | Promise<void>) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let controller: AbortController | undefined;
  let commitTimer: ReturnType<typeof setTimeout> | undefined;
  let commitController: AbortController | undefined;
  let pendingForcedCommit = false;
  let previous: string | undefined;
  let running = false, started = false;
  let disposed = false;
  const subscriptions: vscode.Disposable[] = [];
  const repositories = new Map<string, { repo: GitRepository; commit?: string; listener: vscode.Disposable }>();
  const watchedRoots = new WeakMap<AbortSignal, Set<string>>();
  const monitor = probe ?? refMonitor();
  type GitRepository = {
    rootUri: { fsPath: string };
    state: { HEAD?: { commit?: string }; onDidChange(listener: () => void): vscode.Disposable };
  };
  type GitApi = {
    repositories: readonly GitRepository[];
    onDidOpenRepository?: (listener: (repo: GitRepository) => void) => vscode.Disposable;
    onDidCloseRepository?: (listener: (repo: GitRepository) => void) => vscode.Disposable;
  };
  type GitExtensionApi = {
    enabled?: boolean;
    getAPI?(version: 1): GitApi;
  };
  const active = () => !!controller && !controller.signal.aborted && panel.visible && panel.active && vs.window.state.focused;

  function scheduleCommit(force = false) {
    if (!active()) return;
    pendingForcedCommit ||= force;
    clearTimeout(commitTimer);
    commitController?.abort();
    commitController = new AbortController();
    const current = commitController;
    commitTimer = setTimeout(async () => {
      commitTimer = undefined;
      if (!active() || current.signal.aborted) return;
      const forceRefresh = pendingForcedCommit;
      pendingForcedCommit = false;
      try {
        const stamp = await readStamp(controller!.signal);
        if (current.signal.aborted || !active()) return;
        const changed = stamp !== previous;
        previous = stamp;
        if (!forceRefresh && !changed) return;
        await (onCommit ? onCommit(current.signal) : refresh());
      } catch (error) {
        if (!current.signal.aborted) console.warn('Git Graph commit auto-refresh failed', error);
      }
    }, 200);
  }

  function attachRepository(repo: GitRepository) {
    const root = repo.rootUri.fsPath;
    const existing = repositories.get(root);
    if (existing?.repo === repo) return;
    existing?.listener.dispose();
    const previousCommit = existing?.commit;
    const currentCommit = repo.state.HEAD?.commit;
    const listener = repo.state.onDidChange(() => {
      const commit = repo.state.HEAD?.commit;
      const current = repositories.get(root);
      if (!current || current.repo !== repo || current.commit === commit) return;
      current.commit = commit;
      scheduleCommit(true);
    });
    repositories.set(root, { repo, commit: currentCommit, listener });
    if (existing && previousCommit !== currentCommit) scheduleCommit(true);
  }

  async function connectGit() {
    const extension = vs.extensions?.getExtension<GitExtensionApi>('vscode.git');
    if (!extension) return;
    try {
      const git = extension.isActive ? extension.exports : await extension.activate();
      if (disposed || !git || git.enabled === false) return;
      const api = git.getAPI?.(1);
      if (!api) return;
      for (const repo of api.repositories) attachRepository(repo);
      if (api.onDidOpenRepository) subscriptions.push(api.onDidOpenRepository(attachRepository));
      if (api.onDidCloseRepository) subscriptions.push(api.onDidCloseRepository(repo => {
        const current = repositories.get(repo.rootUri.fsPath);
        if (!current || current.repo !== repo) return;
        current.listener.dispose();
        repositories.delete(repo.rootUri.fsPath);
      }));
    } catch (error) {
      if (!disposed) console.warn('Git Graph could not connect to the VS Code Git API', error);
    }
  }

  async function watchRepository(root: string, signal: AbortSignal) {
    const watched = watchedRoots.get(signal) ?? new Set<string>();
    if (watched.has(root)) return;
    watched.add(root);
    watchedRoots.set(signal, watched);
    try {
      const [gitDirOutput, commonDirOutput] = await Promise.all([
        gitText(root, ['rev-parse', '--absolute-git-dir'], { signal }),
        gitText(root, ['rev-parse', '--git-common-dir'], { signal })
      ]);
      signal.throwIfAborted();
      const gitDir = resolve(root, gitDirOutput.trim());
      const commonDir = resolve(root, commonDirOutput.trim());
      const targets = [
        { directory: gitDir, names: new Set(['HEAD', 'HEAD.lock']) },
        { directory: resolve(gitDir, 'logs'), names: new Set(['HEAD', 'HEAD.lock']) },
        { directory: commonDir, names: new Set(['packed-refs', 'packed-refs.lock']) }
      ];
      for (const target of targets) {
        try {
          const watcher = watch(target.directory, { persistent: false, signal }, (_event, name) => {
            if (signal.aborted || (name && !target.names.has(name.toString()))) return;
            scheduleCommit();
          });
          watcher.on('error', error => {
            watcher.close();
            if (!signal.aborted) console.warn(`Git Graph could not watch ${target.directory}`, error);
          });
        } catch (error) {
          if (!signal.aborted) console.warn(`Git Graph could not watch ${target.directory}`, error);
        }
      }
    } catch (error) {
      if (!signal.aborted) console.warn(`Git Graph could not resolve Git metadata for ${root}`, error);
    }
  }

  async function check(signal: AbortSignal, initial = false) {
    if (running || signal.aborted || (!initial && (!active() || busy()))) return;
    running = true;
    try {
      const current = await readStamp(signal);
      if (signal.aborted) return;
      if (current !== previous) {
        if (!initial) {
          if (!active() || busy()) return;
          await refresh();
        }
        previous = current;
      }
    } catch (error) {
      if (!signal.aborted) console.warn('Git Graph auto-refresh failed', error);
    } finally { running = false; }
  }

  async function readStamp(signal: AbortSignal) {
    return JSON.stringify(await Promise.all(paths.map(root => monitor(root, signal).catch(error => {
      if (signal.aborted || paths.length === 1) throw error;
      return 'unavailable';
    }))));
  }

  function stop() {
    clearInterval(timer);
    clearTimeout(commitTimer);
    pendingForcedCommit = false;
    commitController?.abort();
    controller?.abort();
  }
  function configure() {
    const initial = !started;
    started = true;
    stop();
    const value = vs.workspace.getConfiguration('ideaGitGraph', uri).get<number>('autoRefreshInterval', 15);
    const interval = Number.isInteger(value) && value >= 0 && value <= 2147483 ? value : 15;
    void panel.webview.postMessage({ type: 'autoRefresh', autoRefreshInterval: interval });
    if (!interval) return;
    controller = new AbortController();
    const { signal } = controller;
    if (!probe && vs.extensions) for (const root of paths) void watchRepository(root, signal);
    if (initial) void check(signal, true);
    timer = setInterval(() => void check(signal), interval * 1000);
    timer.unref();
  }
  const listener = vs.workspace.onDidChangeConfiguration(event => {
    if (started && event.affectsConfiguration('ideaGitGraph.autoRefreshInterval', uri)) configure();
  });
  void connectGit();
  return { active, configure, dispose() {
    disposed = true;
    stop();
    listener.dispose();
    for (const subscription of subscriptions) subscription.dispose();
    for (const repository of repositories.values()) repository.listener.dispose();
    repositories.clear();
  } };
}
