import { watch } from 'node:fs';
import { basename } from 'node:path';
import type * as vscode from 'vscode';
import { refPaths, refStamp } from './gitService';

export function refMonitor(notify?: () => void) {
  const cache = new Map<string, { paths: string[], stamp: string }>();
  const watched = new WeakMap<AbortSignal, Set<string>>();
  return async (root: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const previous = cache.get(root);
    if (watched.get(signal)?.has(root) && previous && await refStamp(previous.paths) === previous.stamp) return previous.stamp;
    const paths = await refPaths(root);
    const stamp = await refStamp(paths);
    signal.throwIfAborted();
    const roots = watched.get(signal) ?? new Set<string>();
    if (!roots.has(root)) {
      roots.add(root);
      watched.set(signal, roots);
      const refs = paths.find(path => basename(path) === 'refs');
      if (refs && notify) {
        try {
          watch(refs, { recursive: true, persistent: false, signal }, () => notify())
            .on('error', () => { /* Polling remains active. */ });
        } catch { /* Recursive watching is optional. */ }
      }
    }
    cache.set(root, { paths, stamp });
    return stamp;
  };
}

export function autoRefresh(vs: typeof vscode, panel: vscode.WebviewPanel, uri: vscode.Uri,
  paths: string[], busy: () => boolean, refresh: () => Promise<void>, probe?: ReturnType<typeof refMonitor>) {
  let pending: ReturnType<typeof setTimeout> | undefined;
  const monitor = probe ?? refMonitor(() => {
    clearTimeout(pending);
    pending = setTimeout(() => { if (controller) void check(controller.signal); }, 150);
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  let controller: AbortController | undefined;
  let previous: string | undefined;
  let running = false, started = false;
  const active = () => !!controller && !controller.signal.aborted && panel.visible && panel.active && vs.window.state.focused;

  async function check(signal: AbortSignal, initial = false) {
    if (running || signal.aborted || (!initial && (!active() || busy()))) return;
    running = true;
    try {
      const current = JSON.stringify(await Promise.all(paths.map(root => monitor(root, signal).catch(error => {
        if (signal.aborted || paths.length === 1) throw error;
        return 'unavailable';
      }))));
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

  function stop() {
    clearInterval(timer);
    clearTimeout(pending);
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
    if (initial) void check(signal, true);
    timer = setInterval(() => void check(signal), interval * 1000);
    timer.unref();
  }
  const listener = vs.workspace.onDidChangeConfiguration(event => {
    if (started && event.affectsConfiguration('ideaGitGraph.autoRefreshInterval', uri)) configure();
  });
  return { active, configure, dispose() { stop(); listener.dispose(); } };
}
