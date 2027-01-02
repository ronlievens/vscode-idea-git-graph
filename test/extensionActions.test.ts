import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('graph context commands use the displayed comparison and dispose with the panel', async (testContext) => {
  const commands = new Map<string, (...args: any[]) => any>();
  const contexts: unknown[][] = [];
  const information: string[] = [];
  const disposers: (() => void)[] = [];
  const shown: any[] = [], errors: string[] = [], restored: string[][] = [], diffs: string[][] = [];
  const refCalls: any[][] = [], fileCalls: any[] = [], commitCalls: any[][] = [];
  let confirmed = false;
  let branchExists = true;
  let gitService: GitService;
  let clipboard = '';
  let destination: any;
  const saved: Uint8Array[] = [];
  let receive: (message: any) => Promise<void> = async () => {};
  const states: any[] = [];
  const startup: string[] = [];
  let refsReads = 0, stashReads = 0;
  let logCalls = 0, pageLimit = 0, override: number | undefined;
  let staleSignal: AbortSignal | undefined;
  const verified: string[] = [];
  const loaded: string[] = [];
  let changed!: () => void;
  const repository = { rootUri: { scheme: 'file', fsPath: '/repo' }, state: { HEAD: { name: "main", commit: "d".repeat(40) }, onDidChange(fn: () => void) { changed = fn; return { dispose() {} }; }, indexChanges: [], workingTreeChanges: [], untrackedChanges: [] }, status: async () => {} };
  const checkouts: string[][] = [];
  const selected = 'a'.repeat(40), base = 'b'.repeat(40);
  const one = '1'.repeat(40), two = '2'.repeat(40);
  const culprit = 'c'.repeat(40);
  let reveal!: (repo: typeof repository, hash: string) => Promise<boolean>;
  const jumps: string[] = [];
  let seekStart = 0;
  let seekSignal: AbortSignal | undefined;
  let resumeSeek!: () => void;
  const pausedSeek = new Promise<void>(resolve => { resumeSeek = resolve; });
  let deepHistory = false, missing = false, pauseRefresh = false;
  let interrupted: AbortSignal | undefined;
  let holdDetails = false, pendingDetails: AbortSignal | undefined;
  class GitService {
    async verifyCommit(hash: string, signal: AbortSignal) {
      if (hash === '0'.repeat(40)) {
        changed();
        throw new Error('Missing commit');
      }
      jumps.push(hash);
      seekSignal = signal;
      return hash;
    }
    authorState() {}
    async hasLocalBranch() { return false; }
    async checkoutRef(...args: string[]) { checkouts.push(args); }
    constructor(public repository: string) { gitService = this; }
    async commitSignature(hash: string) { verified.push(hash); return { status: 'G', key: '1234567890ABCDEF' }; }
    async containingBranches() { return ['refs/heads/main']; }
    async commitDetails(hash: string, options: { compare?: string; signal: AbortSignal; onMetadata?: (data: object) => void }) {
      if (holdDetails) {
        pendingDetails = options.signal;
        await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
      }
      loaded.push(hash);
      const data = { subject: 'Fix #123 and TEAM-42', body: '\n    <script>alert(1)</script> & "quotes" #123\n\nSee TEAM-42.\n', refs: [], committer: {}, signature: { status: '' }, hash: 'resolved-hash', parents: ['parent'] };
      options.onMetadata?.(data);
      return { ...data, diff: options.compare ? await this.diff(hash, options.compare) : { files: [{ path: 'commit.txt', status: 'M' }] } }; }
    async diff(hash: string, compare: string) { diffs.push([hash, compare]); return { files: [{ path: 'comparison.txt', status: 'M' }] }; }
    async restoreFile(...args: string[]) { restored.push(args); }
    async log(options: any) {
      logCalls++;
      tips = options.branchTips;
      scope = [options.all, options.revision];
      if (options.checkHash) {
        assert.equal(options.checkHash, one);
        return missing ? [] : [{ hash: one }];
      }
      if (pauseRefresh) {
        pauseRefresh = false;
        interrupted = options.signal;
        await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      pageLimit = options.limit;
      if (options.previewHead) return [{ hash: repository.state.HEAD.commit, parents: [] }];
      if (options.all) await historyReady;
      if (options.signal === seekSignal && seekSignal) {
        if (jumps.at(-1) === culprit) {
          if (options.revision === culprit) return [{ hash: culprit, parents: [] }];
          assert.equal(options.text, 'filtered');
          return [];
        }
        if (jumps.at(-1) === two) {
          await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
        }
        if (options.skip === 2) await pausedSeek;
        assert.equal(options.limit, 1000);
        assert.equal(options.skip, 2 + 1000 * (logCalls - seekStart - 1));
        if (options.skip === 9002) return [{ hash: one, parents: [] }];
        return Array.from({length: 1000}, (_, i) => ({ hash: String(options.skip + i), parents: [] }));
      }
      if (deepHistory) {
        // A newly inserted commit shifts the selected row one past the previous window.
        return Array.from({ length: Math.min(options.limit, 9004 - options.skip) }, (_, i) => {
          const index = options.skip + i;
          return { hash: index === 9003 ? one : String(index), parents: [] };
        });
      }
      if (options.revision === culprit) return [{ hash: culprit, parents: [], subject: 'first bad' }];
      if (options.text === 'slow') {
        staleSignal = options.signal;
        await new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      if (options.revision && !branchExists) throw new Error('fatal: Needed a single revision');
      if (options.skip === 2) return [{ hash: base, parents: [] }, { hash: one, parents: [] }];
      return [{ hash: selected, parents: [base] }, { hash: base, parents: [] }]; }
    async indexedRefs() { return { refs: await this.refs(), byHash: new Map() }; }
    async refs() { refsReads++; return branchExists ? [{ name: 'refs/heads/topic', hash: '123', head: false }, { name: 'refs/remotes/origin/feature', hash: 'abc', head: false }, { name: 'refs/tags/origin/feature', hash: 'def', head: false, nonCommitType: 'tree' }] : []; }
    async status() { return []; }
    async bisectState() { return { active: false, marks: new Map() }; }
    async worktrees() { return []; }
    async submodules() { return []; }
    async branchTracking() { return []; }
    async stashes() { stashReads++; return ['stash@{0}: On main: my saved changes']; }
  }
  let publishHistory!: () => void;
  let historyReady = new Promise<void>(resolve => { publishHistory = resolve; });
  let tips: string[] | undefined;
  let scope: [boolean | undefined, string | undefined] = [undefined, undefined];
  const other = { ...repository, rootUri: { scheme: 'file', fsPath: '/other' } };
  const targeted: string[] = [];
  const external: string[] = [];
  let payload: any;
  const panel = { active: true, visible: true, dispose() { for (const dispose of disposers.splice(0)) dispose(); }, webview: { asWebviewUri: (uri: any) => uri, cspSource: 'test', html: '', postMessage: async (message: any) => { startup.push(message.type); if (message.type === 'details') payload = message.details; if (message.type === 'state') states.push(message.state); return true; }, onDidReceiveMessage: (fn: typeof receive) => { receive = fn; return { dispose() { } }; } }, onDidChangeViewState() { return { dispose() { } }; }, onDidDispose: (fn: () => void) => disposers.push(fn), reveal() { } };
  const settings: unknown[][] = [];
  const vscode = {
    SymbolKind: {}, languages: { registerCodeLensProvider: () => ({ dispose() {} }) },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    commands: { registerCommand: (id: string, fn: (...args: any[]) => any) => { assert.ok(!commands.has(id)); commands.set(id, fn); return { dispose: () => commands.delete(id) }; }, executeCommand: async (...args: unknown[]) => { contexts.push(args); } },
    workspace: { onDidChangeConfiguration: () => ({ dispose() {} }), isTrusted: true, fs: { writeFile: async (_uri: any, data: Uint8Array) => { saved.push(data); } }, registerTextDocumentContentProvider: () => ({ dispose() {} }), getConfiguration: () => ({ update: async (...args: unknown[]) => { settings.push(args); }, inspect: () => ({ globalValue: override }), get: (key: string, value: unknown) => key === 'autolinks' ? [{ prefix: '#', url: 'https://tracker.test/issues/<num>' }, { prefix: 'TEAM-', url: 'https://tracker.test/<num>' }] : value }) },
    ProgressLocation: { Window: 10 },
    window: { state: { focused: true }, showOpenDialog: async (options: any) => { targeted.push(options.defaultUri.fsPath); }, withProgress: (_: unknown, task: () => unknown) => task(), createWebviewPanel: () => panel, showSaveDialog: async () => destination, showTextDocument: async (uri: any) => { shown.push(uri); }, showErrorMessage: async (message: string) => { errors.push(message); }, showInformationMessage: async (message: string) => { information.push(message); }, showWarningMessage: async (_message: string, _options: any, action: string) => confirmed ? action : undefined },
    Uri: { parse: (value: string) => value, joinPath: (...args: any[]) => args.join('/'), file: (path: string) => path, from: (uri: any) => uri }, ViewColumn: { One: 1 }, env: { openExternal: async (url: string) => external.push(url), clipboard: { writeText: async (text: string) => { clipboard = text; } } },
  };
  const loader = Module as unknown as { _load: (...args: any[]) => any };
  const original = loader._load;
  let activate: typeof import('../src/extension').activate;
  try {
    loader._load = function (id: string, ...args: any[]) {
      if (id === 'vscode') return vscode;
      if (id === './gitProcess' && args[0].filename.endsWith('autoRefresh.js')) return { runGit: async () => Buffer.from('HEAD') };
      if (id === './gitService' || id === '../gitService') return { GitService };
      if (id === './prReview/reviewSession') return { ReviewSessionStore: class {}, registerReviewRevisionProvider() {} };
      if (id === './prReview/commentController') return { registerReviewComments: () => ({}) };
      if (id === './prReview/reviewTreeView') return { registerReviewTreeView() {} };
      if (id === './gitApi' || id === '../gitApi') return { invalidateRepositoryPaths() {}, errorMessage: (error: Error) => error.message, getGitRepositories: async () => [repository], getGitRepository: async (root: string) => root === '/other' ? other : repository };
      if (id === './refActions' || id === '../refActions') return { createConflictPreview: () => ({ cancel() {} }), createRefActions: (_git: any, refresh: () => Promise<void>) => ({ run: async (...args: any[]) => { refCalls.push(args); if (args[0] === 'deleteRemoteBranch') { branchExists = false; await refresh(); } } }) };
      if (id === './updateProject' || id === '../updateProject') return { updateProject: async (_: unknown, repo: typeof repository) => targeted.push(repo.rootUri.fsPath) };
      if (id === './fileActions' || id === '../fileActions') return { createFileActions: () => ({ run: async (request: any) => { fileCalls.push(request); } }) };
      if (id === './commitActions') return { runCommitActionWorkflow: async (...args: any[]) => { commitCalls.push(args); return false; } };
      if (id === './commitViews') return { registerCommitViews() {} };
      if (id === './operationIndicator') return { registerOperationIndicator: (...args: any[]) => {
        reveal = args[3]; return () => {};
      } };
      if (id === './branchCompare') return { registerBranchCompare() {} };
      if (id === './explorerActions') return { registerExplorerActions() {} };
      if (id === './editorBlame') return { registerEditorBlame() { return {}; } };
      if (id === './l10n' || id === '../l10n') return { t: (s: string, ...values: string[]) => s.replace(/\{(\d+)\}/g, (_: string, n: string) => values[Number(n)]) };
      return original.call(this, id, ...args);
    };
    activate = require('../src/extension').activate;
  } finally { loader._load = original; }
  const workspace = new Map<string, unknown>();
  activate!({ workspaceState: {
    get(key: string, fallback: unknown) { return workspace.get(key) ?? fallback; },
    async update(key: string, value: unknown) { workspace.set(key, value); }
  }, subscriptions: [], extensionUri: '/extension' } as any);
  assert.deepEqual(contexts, []);
  const manifest = require(`${process.cwd()}/package.json`);
  assert.equal(manifest.contributes.menus['scm/title'].length, 1);
  await commands.get('ideaGitGraph.stash')!();
  assert.deepEqual(refCalls, [['stash']]);
  refCalls.length = 0;
  await testContext.test('SCM buttons target a second root and switch the graph without a picker', async () => {
    const openGraph = commands.get('ideaGitGraph.open')!;
    await openGraph(repository);
    await commands.get('ideaGitGraph.updateProject')!(other);
    await commands.get('ideaGitGraph.applyPatch')!(other);
    assert.deepEqual(targeted, ['/other', '/other']);
    await openGraph(other);
    assert.equal(gitService.repository, '/other');
    await openGraph(other);
    await openGraph(repository);
    assert.equal(gitService.repository, '/repo');
  });
  assert.equal(pageLimit, 100);
  const started = logCalls;
  const sidebarReads = refsReads;
  const opening = receive({ type: 'ready', pageSize: 64 });
  await new Promise(resolve => setImmediate(resolve));
  await testContext.test('preview selection delivers files while all-refs history is still blocked', async () => {
    const hash = repository.state.HEAD.commit;
    assert.ok(startup.includes('preview'));
    await receive({ type: 'select', hash, request: 1 });
    assert.ok(startup.includes('detailFiles'));
    assert.equal(states.length, 0);
    publishHistory();
    await opening;
    assert.ok(!states.at(-1).commits.some((row: any) => row.hash === hash));
    assert.equal(states.at(-1).reloadDetails, false);
    assert.equal(states.at(-1).detailRefs.hash, hash);
    assert.deepEqual(loaded.splice(0), [hash]);
    assert.deepEqual(verified.splice(0), [hash]);
    await receive({ type: 'cancelDetails' });
  });
  await receive({ type: 'setCollapseLongEdges', collapseLongEdges: false });
  await receive({ type: 'setCollapseLongEdges', collapseLongEdges: 'false' });
  assert.deepEqual(settings, [['graph.collapseLongEdges', false, vscode.ConfigurationTarget.Global]]);
  assert.equal(logCalls, started);
  assert.ok(startup.includes('preview') && startup.indexOf('preview') < startup.indexOf('state'));
  assert.deepEqual(states.at(-1).refs.stashes, ['stash@{0}: On main: my saved changes']);
  const slow = receive({ type: 'filter', filters: { text: 'slow' } });
  await new Promise(resolve => setImmediate(resolve));
  await receive({ type: 'filter', filters: { branch: 'origin/feature' } });
  assert.equal(staleSignal?.aborted, true);
  await slow;
  assert.equal(states.length, 2);
  assert.equal(states.at(-1).filters.branch, 'origin/feature');
  assert.equal(states.at(-1).refs, undefined);
  assert.equal(pageLimit, 100);
  override = 100;
  await receive({ type: 'loadMore', loaded: 2, pageSize: 75 });
  assert.equal(pageLimit, 100);
  assert.equal(states.at(-1).appendFrom, 2);
  assert.equal(states.at(-1).commits.length, 1);
  override = undefined;
  assert.equal(refsReads, sidebarReads);
  assert.equal(stashReads, sidebarReads);
  assert.ok(states.at(-1).commits.length);
  await receive({ type: 'filter', filters: { branch: 'origin/feature' } });
  assert.deepEqual(scope, [undefined, 'refs/remotes/origin/feature']);
  historyReady = new Promise<void>(resolve => { publishHistory = resolve; });
  const beforeReturn = startup.length;
  const returning = receive({ type: 'filter', filters: { branch: '', query: '', hash: '', pickaxe: '' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(scope, [true, undefined]);
  assert.ok(startup.slice(beforeReturn).includes('preview'));
  assert.ok(!startup.slice(beforeReturn).includes('state'));
  publishHistory();
  await returning;
  assert.equal(states.at(-1).filters.branch, '');
  await receive({ type: 'filter', filters: { branch: 'topic', branches: ['topic', 'origin/feature'] } });
  assert.deepEqual(tips, ['123', 'abc']);
  await receive({ type: 'filter', filters: { branch: 'refs/tags/origin/feature' } });
  assert.equal(states.at(-1).commits.length, 0);
  assert.equal(information.pop(), "Tag 'origin/feature' points to a tree object and has no commit history.");
  const previous = staleSignal;
  const pending = receive({ type: 'filter', filters: { text: 'slow' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.notEqual(staleSignal, previous);
  repository.state.HEAD.name = 'next';
  changed();
  assert.equal(staleSignal?.aborted, true);
  await pending;
  await receive({ type: 'filter', filters: {} });
  await testContext.test('repository changes defer until the seek finishes and refresh retains the shifted deep target', async () => {
    seekStart = logCalls;
    const jump = receive({ type: 'jump', hash: one, jumpId: 1 });
    await new Promise(resolve => setImmediate(resolve));
    repository.state.HEAD.name = 'during-seek';
    changed();
    changed();
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(seekSignal?.aborted, false);
    assert.equal(logCalls, seekStart + 1);
    deepHistory = true;
    resumeSeek();
    await jump;
    assert.deepEqual(jumps, [one]);
    assert.equal(startup.filter(type => type === 'jumpProgress').length, 9);
    assert.equal(states.at(-1).jumpHash, one);
    assert.equal(states.at(-1).commits.length, 9003);
    const before = states.length;
    for (let i = 0; i < 100 && states.length === before; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(states.length, before + 1);
    assert.equal(states.at(-1).commits[9003].hash, one);
    assert.deepEqual(states.at(-1).selection, [one]);
  });
  await testContext.test('cancelling a seek releases a pending background refresh', async () => {
    const before = states.length;
    const seeking = receive({ type: 'jump', hash: two, jumpId: 2 });
    await new Promise(resolve => setImmediate(resolve));
    changed();
    await receive({ type: 'cancelJump', jumpId: 2 });
    await seeking;
    assert.equal(seekSignal?.aborted, true);
    for (let i = 0; i < 100 && states.length === before; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(states.length, before + 1);
    assert.equal(states.at(-1).commits[9003].hash, one);
  });
  await testContext.test('a missing deep selection stops at the normal refresh window', async () => {
    missing = true;
    const before = logCalls;
    await receive({ type: 'refresh' });
    assert.equal(logCalls - before, 2); // One membership check and one bounded page.
    assert.equal(pageLimit, 4096);
    assert.equal(states.at(-1).commits.length, 4096);
    assert.deepEqual(states.at(-1).selection, []);
    assert.equal(states.at(-1).hasMore, true);
    deepHistory = missing = false;
  });
  await testContext.test('a jump interrupting an in-flight refresh queues exactly one replacement', async () => {
    pauseRefresh = true;
    const before = states.length;
    const refresh = receive({ type: 'refresh' });
    await new Promise(resolve => setImmediate(resolve));
    const jump = receive({ type: 'jump', hash: two, jumpId: 4 });
    await refresh;
    assert.equal(interrupted?.aborted, true);
    await receive({ type: 'cancelJump', jumpId: 4 });
    await jump;
    for (let i = 0; i < 100 && states.length === before; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(states.length, before + 1);
    assert.equal(states.at(-1).reloadDetails, true);
  });
  await testContext.test('a failed seek also releases the deferred refresh', async () => {
    const before = states.length;
    await receive({ type: 'jump', hash: '0'.repeat(40), jumpId: 0 });
    assert.equal(startup.at(-1), 'jumpError');
    for (let i = 0; i < 100 && states.length === before; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(states.length, before + 1);
  });
  await receive({ type: 'filter', filters: { text: 'filtered' } });
  await receive({ type: 'jump', hash: culprit, jumpId: 3 });
  assert.equal(states.at(-1).filters.text, 'filtered');
  assert.equal(states.at(-1).commits.at(-1).hash, culprit);
  assert.equal(states.at(-1).commits.at(-1).outsideScope, true);
  await receive({ type: 'filter', filters: {} });
  assert.deepEqual(verified, []);
  holdDetails = true;
  const previousRead = receive({ type: 'select', hash: base });
  assert.equal(pendingDetails?.aborted, false);
  const navigating = receive({ type: 'select', hash: selected, keyboard: true });
  assert.equal(pendingDetails?.aborted, true);
  holdDetails = false;
  const repeating = receive({ type: 'select', hash: base, keyboard: true });
  const click = receive({ type: 'select', hash: selected });
  assert.deepEqual(loaded, [selected]);
  await Promise.all([previousRead, navigating, repeating, click]);
  assert.deepEqual(verified, [selected]);
  assert.equal(payload.files, undefined);
  assert.ok(startup.indexOf('details') < startup.indexOf('detailFiles'));
  assert.ok(startup.indexOf('detailFiles') < startup.indexOf('commitSignature'));
  const issue = { text: '#123', url: 'https://tracker.test/issues/123' };
  const team = { text: 'TEAM-42', url: 'https://tracker.test/42' };
  assert.deepEqual(payload.subjectParts, [{ text: 'Fix ' }, issue, { text: ' and ' }, team]);
  assert.deepEqual(payload.bodyParts, [
    { text: '    <script>alert(1)</script> & "quotes" ' }, issue, { text: '\n\nSee ' }, team, { text: '.' }
  ]);
  for (const url of [issue.url, team.url, 'command:evil', 'https://other.test/'])
    await receive({ type: 'openIssue', url });
  assert.deepEqual(external, [issue.url, team.url]);
  await receive({ type: 'cancelDetails' });
  await receive({ type: 'openIssue', url: team.url });
  assert.equal(external.length, 2);
  await receive({ type: 'select', hash: selected, request: 2 });
  await receive({ type: 'diff', hash: selected, path: 'commit.txt' });
  assert.equal(contexts.at(-1)?.[0], 'vscode.diff');
  assert.deepEqual(loaded, [selected]);
  assert.equal(payload.files[0].path, 'commit.txt');
  assert.deepEqual(verified, [selected, selected]);
  await receive({ type: 'refresh' });
  await receive({ type: 'select', hash: selected, request: 3 });
  assert.deepEqual(loaded, [selected, selected]);
  assert.deepEqual(errors, []);
  const menus = require(`${process.cwd()}/package.json`).contributes.menus['webview/context'] as { command: string; when: string }[];
  for (const { command, when } of menus) if (!when.includes('ideaGitGraph.changesPlusView')) assert.ok(commands.has(command), `${command} is registered`);
  await commands.get('ideaGitGraph.file.compareLocal')!({ hash: selected, path: 'file.txt', compare: base });
  await commands.get('ideaGitGraph.file.compareLocal')!({ hash: selected });
  assert.deepEqual(fileCalls, [{ type: 'diffLocal', hash: selected, paths: ['file.txt'], compare: base }]);
  commands.get('ideaGitGraph.context.cherryPick')!({ hash: selected });
  commands.get('ideaGitGraph.context.deleteTag')!({ target: 'v1' });
  for (const action of ['fetch', 'pull', 'push']) {
    const invoke = commands.get(`ideaGitGraph.context.${action}`)!;
    await invoke({ target: 'origin/feature', kind: 'remote', hash: 'ignored' });
    await invoke({ target: 'origin/feature', kind: 'local' });
    await invoke({ hash: 'ignored', kind: 'remote' });
  }
  await new Promise(resolve => setImmediate(resolve));
  const refreshGraph = commitCalls[0]?.[4];
  assert.equal(typeof refreshGraph, 'function');
  assert.deepEqual(commitCalls, [['/repo', 'cherryPick', selected, undefined, refreshGraph]]);
  commands.get('ideaGitGraph.context.editMessage')!({ hash: selected });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commitCalls.at(-1), ['/repo', 'editMessage', selected, undefined, refreshGraph]);
  commands.get('ideaGitGraph.context.multiSquash')!({ hashes: [one, two] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commitCalls.at(-1), ['/repo', 'multiSquash', [one, two]]);
  await receive({ type: 'action', action: 'multiSquash', hashes: [two, one] });
  assert.deepEqual(commitCalls.at(-1), ['/repo', 'multiSquash', [two, one]]);
  commands.get('ideaGitGraph.context.multiCherryPick')!({ hashes: [one, two] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commitCalls.at(-1), ['/repo', 'multiCherryPick', [one, two]]);
  for (const action of ['multiRevert', 'multiDrop']) {
    commands.get(`ideaGitGraph.context.${action}`)!({ hashes: [one, two] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(commitCalls.at(-1), ['/repo', action, [one, two]]);
  }
  await receive({ type: 'action', action: 'multiSquash', hashes: 'bad' });
  assert.equal(errors.pop(), 'Expected commit hashes');
  assert.deepEqual(refCalls, [['deleteTag', 'v1'], ['fetchRemoteBranch', 'origin/feature'], ['pullRemoteBranch', 'origin/feature'], ['pushRemoteBranch', 'origin/feature']]);
  await commands.get('ideaGitGraph.context.amendHead')!({ hash: selected, isHead: true });
  assert.deepEqual(commitCalls.at(-1), ['/repo', 'amendHead', selected, undefined, refreshGraph]);
  const open = commands.get('ideaGitGraph.context.openRevision')!;
  const revert = commands.get('ideaGitGraph.context.revertFile')!;
  const data = { hash: selected, path: 'comparison.txt', compare: base };
  await open(data);
  assert.equal(JSON.parse(shown[0].query).revision, 'resolved-hash');
  await revert(data);
  assert.deepEqual(restored, []);
  confirmed = true;
  const checkout = commands.get('ideaGitGraph.context.checkout')!;
  await checkout({ webviewSection: 'branch', kind: 'local', target: 'team/local', hash: 'c46be76' });
  await checkout({ webviewSection: 'branch', kind: 'remote', target: 'origin/team/topic', hash: 'c46be76' });
  await checkout({ webviewSection: 'tag', kind: 'tags', target: 'v1', hash: 'c46be76' });
  await checkout({ webviewSection: 'branch', kind: 'local', hash: 'c46be76' });
  assert.deepEqual(checkouts, [['refs/heads/team/local'], ['refs/remotes/origin/team/topic', 'team/topic'], ['refs/tags/v1']]);
  await revert(data);
  assert.deepEqual(restored, [['resolved-hash', 'comparison.txt']]);
  assert.deepEqual(diffs, [[selected, base], [selected, base]]);
  await open({ ...data, path: 'commit.txt' });
  await revert({ ...data, path: 'commit.txt' });
  assert.equal(errors.length, 2);
  assert.equal(restored.length, 1);
  await open({ hash: selected, path: 'commit.txt' });
  assert.equal(shown.length, 3);
  await receive({ type: 'filter', filters: { branch: 'origin/feature', text: 'search' } });
  assert.equal(states.at(-1).refs, undefined);
  await receive({ type: 'action', action: 'deleteRemoteBranch', target: 'origin/feature' });
  assert.equal(errors.length, 2);
  assert.equal(states[states.length - 1].filters.branch, '');
  assert.equal(states[states.length - 1].filters.text, 'search');
  await commands.get('ideaGitGraph.context.copyRevisions')!({ hashes: [one, two] });
  assert.equal(clipboard, one + '\n' + two);
  const shownCulprit = reveal(repository, culprit);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(states.at(-1).focusHash, culprit);
  assert.equal(states.at(-1).commits[0].hash, culprit);
  await receive({ type: 'select', hash: culprit });
  assert.equal(await shownCulprit, true);
  const directory = mkdtempSync(join(process.cwd(), 'test-repo-'));
  testContext.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  const hashes: string[] = [];
  for (const name of ['first', 'middle', 'last']) {
    writeFileSync(join(directory, name), name);
    git('add', name);
    git('commit', '-qm', name);
    hashes.push(git('rev-parse', 'HEAD'));
  }
  gitService!.repository = directory;
  const patch = commands.get('ideaGitGraph.context.createPatch')!;
  await patch({ hashes: [hashes[2], hashes[0]] });
  assert.equal(saved.length, 0);
  destination = { scheme: 'file' };
  await patch({ hashes: [hashes[2], hashes[0]] });
  assert.equal(saved.length, 1);
  const text = Buffer.from(saved[0]).toString();
  assert.ok(text.indexOf('Subject: [PATCH] first') < text.indexOf('Subject: [PATCH] last'));
  assert.ok(text.includes('Subject: [PATCH] first'));
  assert.ok(text.includes('Subject: [PATCH] last'));
  assert.ok(!text.includes('Subject: [PATCH] middle'));
  await patch({ hashes: ['--help'] });
  assert.equal(errors.pop(), 'Expected full commit hashes');
  assert.equal(saved.length, 1);
  vscode.workspace.isTrusted = false;
  await commands.get('ideaGitGraph.context.multiDrop')!({ hashes: [one, two] });
  assert.equal(errors.pop(), 'Workspace trust is required');
  for (const dispose of disposers) dispose();
  assert.equal(commands.has('ideaGitGraph.context.openRevision'), false);
  assert.equal(commands.has('ideaGitGraph.context.revertFile'), false);
});
