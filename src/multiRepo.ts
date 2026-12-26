import { Timeline, timelineGroup } from './timeline';
import { CommitWindow } from './commitWindow';
import { MultiRepoFilter, mergePage } from './multiRepoFilter';
import type { presentationSettings } from './graphPresentation';
import { basename, join } from 'node:path';
import type * as vscode from 'vscode';
import { getGitApi, GitRepository, errorMessage } from './gitApi';
import { GitService, Ref } from './gitService';
import { isRecord, isWebviewMessage, isRepositoryPath } from './validation';
import { runCommitActionWorkflow } from './commitActions';
import { checkoutRef, commitCheckoutTarget } from './refCheckout';
import { t } from './l10n';

export async function discoverRepositories(selected: GitRepository) {
  const roots = new Map<string, GitRepository>();
  const api = await getGitApi();
  for (const repo of [selected, ...api?.repositories ?? []])
    if (repo.rootUri.scheme === 'file') roots.set(repo.rootUri.fsPath, repo);
  // Iterating the map also visits newly opened nested submodules.
  for (const [root, repo] of roots) {
    for (const module of repo.state.submodules ?? []) {
      if (!isRepositoryPath(module.path)) continue;
      const path = join(root, module.path);
      if (roots.has(path)) continue;
      const child = await api?.openRepository?.(require('vscode').Uri.file(path)).catch(() => undefined);
      if (child?.rootUri.fsPath === path) roots.set(path, child);
    }
  }
  return [...roots.values()];
}

export function repoNames(repos: GitRepository[]) {
  const names = repos.map(repo => basename(repo.rootUri.fsPath));
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return names.map((name, i) => counts.get(name) === 1 ? name : repos[i].rootUri.fsPath);
}

export { mergePage } from './multiRepoFilter';

export function unifiedGraph(panel: vscode.WebviewPanel, repos: GitRepository[], settings: ReturnType<typeof presentationSettings>, open: (repo: GitRepository, ref?: string, hash?: string) => Promise<void>, compare?: (git: GitService, hash: string, base: string) => Promise<void>) {
  const vs = require('vscode') as typeof vscode;
  const names = repoNames(repos);
  const services = repos.map(repo => new GitService(repo.rootUri.fsPath));
  const send = (message: object) => panel.webview.postMessage(message);
  const disposables: vscode.Disposable[] = [];
  let refs: Ref[][] = [];
  const roots = () => ({ roots: refs.map((list, i) => ({ name: names[i], refs: list.map(ref => ref.name) })) });
  const statusChanged = (repo: number, status: string, error?: string, branches?: string[]) => {
    void send({ type: 'rootStatus', repo, status, error, branches });
    if (error && !warned.has(repo)) {
      warned.add(repo);
      void vs.window.showWarningMessage(t('Cannot load history for {0}: {1}', names[repo], error));
    } else if (status === 'ready') warned.delete(repo);
  };
  const activity = new Timeline();
  let detailRequest: AbortController | undefined;
  const controller = new MultiRepoFilter(services, statusChanged);
  type Row = ReturnType<typeof mergePage>['commits'][number];
  let history = new CommitWindow<Row>();
  let rows = new Map<string, Row>();
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let size = 100;
  let ready = false;
  const warned = new Set<number>();
  async function load(append = false, previous = false) {
    if (!ready || (append && request)) return;
    request?.abort();
    const { signal } = request = new AbortController();
    try {
      if (append && (previous ? history.offset > 0 : history.hasNext)) {
        const commits = await history.shift([...rows.values()], previous, signal);
        signal.throwIfAborted();
        rows = new Map(commits.map(row => [row.hash, row]));
        const block = previous ? commits.slice(0, history.block) : commits.slice(-history.block);
        await send({ type: 'state', state: { commits: block, appendFrom: rows.size, windowOffset: history.offset, slide: true, hasMore: history.hasNext || history.more } });
        return;
      }
      const limit = append ? size : Math.max(size, Math.min(1000, rows.size));
      const result = await controller.page(limit, append, signal, (commits, trees) => {
        rows = new Map(commits.map(row => [row.hash, row]));
        refs = trees;
        void send({ type: 'state', state: { commits, refs: roots(), hasMore: false, windowOffset: 0 } });
      });
      signal.throwIfAborted();
      const appendFrom = append ? rows.size : undefined;
      if (!append) { history.dispose(); history = new CommitWindow<Row>(); rows.clear(); }
      refs = result.trees;
      const commits = result.commits.filter(commit => !rows.has(commit.hash));
      if (rows.size + commits.length > history.capacity) {
        const active = [...rows.values(), ...commits];
        await history.trim(active, signal);
        signal.throwIfAborted();
        rows = new Map(active.map(row => [row.hash, row]));
      } else for (const commit of commits) rows.set(commit.hash, commit);
      history.more = result.hasMore;
      await send({ type: 'state', state: { commits, appendFrom, windowOffset: history.offset, slide: append, hasMore: result.hasMore,
        refs: append ? undefined : roots() } });
    } catch (error) {
      if (!signal.aborted) {
        request?.abort();
        await send({ type: append ? 'pageError' : 'error', message: errorMessage(error) });
      }
    } finally { if (request?.signal === signal) request = undefined; }
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => void load(), 250);
  }
  function target(data: unknown) {
    if (!isRecord(data) || typeof data.repo !== 'number' || !Number.isInteger(data.repo) || typeof data.target !== 'string') return;
    const i = data.repo, name = data.target;
    if (!repos[i]) return;
    if (rows.has(i + ':' + name) || refs[i]?.some(ref => ref.name === name)) return { i, name };
  }
  for (const action of ['checkout', 'cherryPick', 'reset', 'createBranch', 'pushDialog'] as const) {
    disposables.push(vs.commands.registerCommand('ideaGitGraph.context.' + action, async data => {
      const item = target(data);
      if (!item || !vs.workspace.isTrusted) return;
      const { i, name } = item, git = services[i], repo = repos[i];
      try {
        if (action === 'pushDialog') return await (await import('./pushDialog')).showPushDialog(git, () => repo.status(), name.startsWith('refs/heads/') ? name.slice(11) : undefined);
        if (action === 'checkout') {
          const ref = name.startsWith('refs/') ? name : await commitCheckoutTarget(vs.window, git, name);
          if (!ref) return;
          const proceed = t('Continue');
          if (await vs.window.showWarningMessage(t('Check out {0} in {1}?', ref, names[i]), { modal: true }, proceed) !== proceed) return;
          await checkoutRef(vs.window, git, ref, async () => { await repo.status(); });
        } else if (action === 'createBranch') {
          const branch = await vs.window.showInputBox({ prompt: t('Name for new branch'), title: names[i] });
          if (branch) await git.action(action, name, branch);
        } else await runCommitActionWorkflow(git.repository, action, name);
        await repo.status();
      } catch (error) { void vs.window.showErrorMessage(errorMessage(error)); }
    }));
  }
  disposables.push(vs.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('ideaGitGraph.graph')) void send({ type: 'graphConfig', ...settings.read() });
  }));
  disposables.push(...repos.map(repo => repo.state.onDidChange(schedule)), panel.webview.onDidReceiveMessage(async raw => {
    if (!isWebviewMessage(raw) || !vs.workspace.isTrusted) return;
    try { const update = settings.update(raw); if (update) { await update; return; } }
    catch (error) { return send({ type: 'error', message: errorMessage(error) }); }
    if (raw.type === 'activity') {
      if (typeof raw.id === 'number') await activity.load(raw.id, controller.timelineSources(refs), send, timelineGroup(raw.group));
      else activity.cancel();
      return;
    }
    if (raw.type === 'activityDetail' && typeof raw.hash === 'string' && activity.hashes.has(raw.hash)) {
      detailRequest?.abort();
      const { signal } = detailRequest = new AbortController();
      const [repo, hash] = raw.hash.split(':');
      try {
        const d = await services[Number(repo)].commitDetails(hash, { signal, patch: false, refs: false, fileLimit: 1000 });
        if (!signal.aborted) await send({ type: 'details', request: raw.request, details: {
          hash: raw.hash, author: d.author, email: d.email, committer: d.committer, date: d.date,
          message: d.subject + '\n' + d.body, files: d.diff.files.map(({ path, status }) => ({ path, status }))
        } });
      } catch (error) { if (!signal.aborted) await send({ type: 'error', message: errorMessage(error) }); }
      return;
    }
    if (raw.type === 'cancelSearch' || raw.type === 'cancelDetails') detailRequest?.abort();
    if (raw.type === 'cancelSearch') {
      activity.cancel();
      request?.abort();
      controller.dispose();
      clearTimeout(timer);
      return;
    }
    if (raw.type === 'rootFilters' && ready) {
      request?.abort();
      clearTimeout(timer);
      try { controller.reset(raw); }
      catch (error) { return send({ type: 'error', message: errorMessage(error) }); }
      rows.clear();
      return load();
    }
    if (raw.type === 'compareRoots' && typeof raw.hash === 'string' && typeof raw.base === 'string') {
      const row = rows.get(raw.hash), base = rows.get(raw.base);
      if (!row || !base || row === base) return;
      if (row.repo !== base.repo) return send({ type: 'error', message: t('Select two commits from the same repository.') });
      try { await compare?.(services[row.repo], row.hash.split(':')[1], base.hash.split(':')[1]); }
      catch (error) { await send({ type: 'error', message: errorMessage(error) }); }
      return;
    }
    if (raw.type === 'ready' || raw.type === 'loadMore' || raw.type === 'refresh') {
      if (typeof raw.pageSize === 'number' && Number.isInteger(raw.pageSize)) size = Math.max(50, Math.min(250, raw.pageSize));
      if (raw.type === 'ready') {
        ready = true;
        await send({ type: 'init', ...settings.read() });
        await send({ type: 'repositories', names, selected: -1 });
      }
      return load(raw.type === 'loadMore', raw.previous === true);
    }
    if (raw.type === 'repository' && typeof raw.repo === 'number' && repos[raw.repo]) return open(repos[raw.repo]);
    if (raw.type === 'openRoot') {
      const item = target(raw);
      if (item) return item.name.startsWith('refs/') ? open(repos[item.i], item.name) : open(repos[item.i], undefined, item.name);
    }
  }));
  panel.onDidDispose(() => {
    activity.cancel();
    detailRequest?.abort();
    history.dispose();
    controller.dispose();
    ready = false;
    request?.abort();
    clearTimeout(timer);
    disposables.forEach(d => d.dispose());
  });
  return () => load();
}
