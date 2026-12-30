import type * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { runGit } from './gitProcess';

async function fingerprint(paths: string[], signal: AbortSignal) {
  const roots: string[] = [];
  for (const path of paths) {
    const hash = createHash('sha256');
    try {
      // Include detached HEAD and distinguish branches pointing at the same commit.
      hash.update(await runGit(path, ['rev-parse', '--revs-only', 'HEAD'], { signal }));
      hash.update('\0');
      await runGit(path, ['for-each-ref', '--format=%(HEAD) %(objectname) %(refname) %(symref)'], {
        signal, allowUnbounded: true,
        consume(chunk) { hash.update(chunk); return false; }
      });
      roots.push(hash.digest('hex'));
    } catch (error) {
      // An unavailable workspace root must not block checks of healthy repositories.
      if (signal.aborted || paths.length === 1) throw error;
      roots.push('unavailable');
    }
  }
  return roots.join(',');
}

export function autoRefresh(vs: typeof vscode, panel: vscode.WebviewPanel, uri: vscode.Uri,
  paths: string[], busy: () => boolean, refresh: () => Promise<void>) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let controller: AbortController | undefined;
  let previous: string | undefined;
  let running = false, started = false;
  const active = () => !!controller && !controller.signal.aborted && panel.visible && panel.active && vs.window.state.focused;

  async function check(signal: AbortSignal, initial = false) {
    if (running || signal.aborted || (!initial && (!active() || busy()))) return;
    running = true;
    try {
      const current = await fingerprint(paths, signal);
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
