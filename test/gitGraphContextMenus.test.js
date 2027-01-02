const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const ts = require('typescript');
const { setup, Node } = require('./graphHarness.cjs');
const messages = require('../out/src/graphMessages');
const { sidebarRef } = require('../out/src/refCheckout');
const { revisionUri } = require('../out/src/revisionUri');
const repoPath = '/work/project', local = 'feature/next', remote = 'origin/' + local;
const tag = 'v2.0', path = 'src/a file.ts', branch = 'refs/heads/' + local;
const [hash, base, root] = ['a', 'b', 'c'].map(c => c.repeat(40));
const commits = [
  { hash, parents: [base], localCommit: true },
  { hash: base, parents: [root, 'd'.repeat(40)], refs: [branch, 'refs/tags/' + tag] },
  { hash: root, parents: [] }
];
const refs = { head: 'main', local: ['main', local], remote: [remote], tags: [tag],
  tracked: [local], stashes: ['stash@{2}: WIP on main'] };
const context = node => JSON.parse(node.attributes['data-vscode-context']);
const words = s => s.split(' ');
const entries = require('../package.json').contributes.menus['webview/context']
  .filter(e => e.when.includes('webviewId == ideaGitGraph &&'));

// Evaluate the subset of VS Code when clauses used by the graph.
function matches(expression, values) {
  function evaluate(s) {
    return s.split(' || ').some(group => group.split(' && ').every(term => {
      if (term === 'true' || term === 'false') return term === 'true';
      const [key, value] = term.split(' == ');
      if (value) return values[key] === value;
      return key.startsWith('!') ? !values[key.slice(1)] : !!values[key];
    }));
  }
  return evaluate(expression.replace(/\(([^()]+)\)/g, (_, group) => String(evaluate(group))));
}

function menu(data, expected, trusted = true) {
  const values = { webviewId: 'ideaGitGraph', isWorkspaceTrusted: trusted, ...data };
  const ids = entries.filter(e => matches(e.when, values)).map(e => e.command);
  assert.deepEqual(ids.map(id => id.split('.').pop()).sort(), [...expected].sort(), JSON.stringify(data));
  return ids;
}

// Instantiate the real panel-local handler with isolated Git/UI dependencies.
const source = fs.readFileSync(require.resolve('../src/extension.ts'), 'utf8');
const file = ts.createSourceFile('extension.ts', source, ts.ScriptTarget.Latest);
function findHandler(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'handleMessage') return node.initializer;
  return ts.forEachChild(node, findHandler);
}
const js = ts.transpile('const handleMessage = ' + findHandler(file).getText(file), { target: ts.ScriptTarget.ES2022 });

function host() {
  const commands = new Map(), calls = [];
  const record = name => (...args) => { calls.push([name, ...args]); };
  const fail = error => { throw Error(String(error)); };
  const vscode = {
    l10n: { t: text => text },
    workspace: { isTrusted: true, onDidChangeConfiguration() {} },
    commands: {
      registerCommand: (id, fn) => commands.set(id, fn),
      executeCommand: (id, ...args) => id === 'vscode.diff'
        ? record('diff')(...args.slice(0, 2).map(uri => JSON.parse(uri.query)))
        : commands.get(id)(...args)
    },
    Uri: { from: data => data, file: p => p, joinPath: (p, file) => p + '/' + file },
    env: { clipboard: { writeText: record('clipboard') } },
    ProgressLocation: { Notification: 1 },
    window: {
      withProgress: (_, run) => run(), showWarningMessage: (_, options, choice) => choice,
      showInputBox: () => 'new', showErrorMessage: fail, showInformationMessage() {},
      showTextDocument: uri => record('open')(uri.query ? JSON.parse(uri.query) : uri)
    }
  };
  class GitService {
    constructor(repository) { this.repository = repository; }
    action(...args) { record('git')(this.repository, ...args); }
    integrationTarget(target) { return target; }
    containingBranches(target) { record('branches')(target); return []; }
    compareCurrent(target) { record('compare')(target); }
    restoreFile = record('restore');
    renameBranch(old, name) { record('rename')(old, name); }
  }
  const service = new GitService(repoPath);
  const selectedRepository = { rootUri: { fsPath: repoPath }, status() {} };
  const panel = { onDidDispose() {}, webview: {} };
  const details = { current: () => ({ hash, parents: [base], diff: { files: [{ path, status: 'M' }] } }) };
  const runCommitActionWorkflow = (repo, action, target) => record('workflow')(repo, action, target);
  const checkoutRef = (_, git, target) => record('checkout')(git.repository, target);
  const commitCheckoutTarget = (_, git, target) => target;
  const createRefActions = () => ({ run: record('ref') });
  const mocks = {
    vscode, '../bisectActions': { runBisect: (_, action, target) => record('bisect')(action, target) },
    '../fileActions': { createFileActions: () => ({ run: data => record('file')(data) }) },
    '../gitApi': { getGitRepository() {} }, '../refActions': { createRefActions },
    './autoRefresh': { autoRefresh: () => ({ configure() {} }) },
    './gitService': { GitService }, './commitActions': { runCommitActionWorkflow },
    './refCheckout': { checkoutRef, commitCheckoutTarget },
    './multiRepoFilter': { MultiRepoFilter: class {
      page() { return { commits: [{ hash: '1:' + hash, repo: 1, parents: [] }],
        trees: [[], [{ name: branch }, { name: 'refs/remotes/' + remote }]] }; }
    } }
  };
  mocks['./pushDialog'] = mocks['../pushDialog'] = {
    showPushDialog: (git, refresh, name) => record('push')(git.repository, name)
  };
  const load = Module._load;
  const mockedLoad = Module._load = function (id, ...args) { return mocks[id] ?? load.call(this, id, ...args); };
  try {
    const graph = require('../out/src/commands/graph');
    const { registerFileCommands } = require('../out/src/commands/files');
    const { unifiedGraph } = require('../out/src/multiRepo');
    const publishedHashes = new Set([hash, base, root]);
    const options = {
      service, selectedRepository, publishedHashes, details, panelDisposables: [], filters: {},
      refs: [branch, 'refs/heads/main', 'refs/remotes/' + remote, 'refs/tags/' + tag].map(name => ({ name })),
      pins: { update: record('pin'), visible: () => [], rename() {} }, lifetime: new AbortController(),
      pushForce: (_, target) => record('force')(target), refresh() {}, updateIndicator() {}, load() {},
      send() {}, reportFileError: fail
    };
    const scope = {
      ...options, ...messages, ...require('../out/src/validation'), vscode, panel, currentPanel: panel,
      lastQuery: 0, debug: false, settings: { update() {} }, unified: false, t: s => s, errorMessage: String,
      selection: [], activity: { hashes: new Set() }, detailRequest: new AbortController(), revisionUri, sidebarRef, checkoutRef, commitCheckoutTarget,
      routeSidebarCommand: graph.routeSidebarCommand, runCommitActionWorkflow, createRefActions,
      rememberBranch() {}, mergeDialog: () => 'option', rebaseBranch: (_, git, uri, target) => record('rebase')(target),
      deleteBranchWithUndo: (_, target) => record('delete')(target),
      refactorHistory: (_, git, target, file) => record('extract')(target, file),
      splitCommit: (_, git, target) => record('split')(target), moveCommit: (_, git, target) => record('move')(target),
      pickPatchDestination: () => '/patch', commitsPatch: (repo, hashes) => ({ repo, hashes }), savePatch: record('patch')
    };
    const receive = Function(...Object.keys(scope), js + '\nreturn handleMessage;')(...Object.values(scope));
    options.handleMessage = receive;
    commands.set('ideaGitGraph.review.branch', data => record('reviewBranch')(data.repoPath, data.kind, data.target));
    commands.set('ideaGitGraph.review.openWorktree', data => record('openReviewWorktree')(data.repoPath, data.kind, data.target));
    graph.registerGraphCommands(options);
    registerFileCommands(options);
    graph.registerBrowseCommand(panel, undefined, () => repoPath, record('browse'));
    async function unified(send) {
      const repos = [selectedRepository, { rootUri: { fsPath: '/work/second' }, status() {} }];
      commands.clear();
      graph.registerBrowseCommand(panel, repos, null, record('browse'));
      let listener;
      panel.webview = { onDidReceiveMessage(fn) { listener = fn; }, postMessage: data => { if (data.type === 'error') fail(data.message); send(data); } };
      unifiedGraph(panel, repos, { read: () => ({}), update() {} });
      await listener({ type: 'ready' });
    }
    async function withUnified(send, run) {
      const original = new Map(commands);
      Module._load = mockedLoad;
      try { await unified(send); await run(); }
      finally {
        Module._load = load;
        commands.clear();
        for (const [id, fn] of original) commands.set(id, fn);
      }
    }
    return { receive, withUnified, execute: vscode.commands.executeCommand, calls };
  } finally { Module._load = load; }
}
const extension = host();
async function check(id, data, ...expected) {
  await extension.execute(id, data);
  assert.deepEqual(extension.calls.splice(0), expected, id);
}

function graph(extra = {}) {
  const ui = setup();
  ui.send({ type: 'state', state: { commits, refs, headHash: hash, dirty: true, ...extra } });
  return ui;
}
const rows = ui => ui.all().filter(n => n.classList.contains('commit-row'));
const single = words('browseRevision containingBranches checkout createBranch createTag cherryPick revert reset interactiveRebase editMessage fixup fixupAndAutosquash squash createPatch extractChanges splitCommit drop reviewBranch openReviewWorktree');
const selection = words('multiSquash multiCherryPick copyRevisions createPatch multiRevert multiDrop');
for (const active of [false, true]) test('commit, merge and root actions with bisect ' + active, async () => {
  const ui = graph({ bisectActive: active });
  assert.equal(ui.byClass('commit-refs').attributes['data-vscode-context'], undefined);
  assert.equal(ui.byClass('dirty').attributes['data-vscode-context'], undefined);
  assert.equal(ui.byClass('dirty').events.contextmenu, undefined);
  assert.equal(rows(ui).length, commits.length);
  for (const [i, row] of rows(ui).entries()) {
    const data = context(row), target = commits[i].hash;
    assert.deepEqual(data, { webviewSection: 'commit', hash: target, target, isHead: i === 0,
      localCommit: i === 0, bisectActive: active, ...(i === 1 ? { branchName: branch } : {}) });
    const expected = [...single, ...words(i ? 'merge rebase' : 'undo amendHead moveCommit'),
      ...words(active ? 'bisectGood bisectBad bisectSkip bisectReset' : 'bisectStart')];
    menu(data, expected.filter(a => !['moveCommit', 'splitCommit', 'extractChanges', 'reviewBranch', 'openReviewWorktree'].includes(a)), false);
    const integration = i === 1 ? branch : target;
    const routes = {
      browseRevision: ['browse', repoPath, target], containingBranches: ['branches', target],
      checkout: ['checkout', repoPath, target], createBranch: ['git', repoPath, 'createBranch', target, 'new'],
      createTag: ['ref', 'createTag', target], createPatch: ['patch', '/patch', { repo: repoPath, hashes: [target] }],
      merge: ['git', repoPath, 'merge', integration, 'option'], rebase: ['rebase', integration],
      extractChanges: ['extract', target, undefined], splitCommit: ['split', target], moveCommit: ['move', target],
      reviewBranch: ['reviewBranch', repoPath, data.kind, data.target],
      openReviewWorktree: ['openReviewWorktree', repoPath, data.kind, data.target]
    };
    for (const id of menu(data, expected)) {
      const action = id.split('.').pop();
      const route = action.startsWith('bisect')
        ? ['bisect', action.slice(6).toLowerCase(), action === 'bisectReset' ? undefined : target]
        : routes[action] ?? ['workflow', repoPath, action, target];
      await check(id, data, route);
    }
  }
});

test('multi-selection compares and routes ordered full hashes', async () => {
  const ui = graph();
  rows(ui)[0].firstChild.firstChild.events.click({});
  rows(ui)[1].firstChild.firstChild.events.click({ ctrlKey: true });
  assert.equal(ui.messages.at(-1).compare, base);
  const hashes = [hash, base];
  for (const row of rows(ui).slice(0, 2)) {
    const data = context(row);
    assert.deepEqual(data.hashes, hashes);
    for (const id of menu(data, selection)) {
      const action = id.split('.').pop();
      await check(id, data, action === 'copyRevisions' ? ['clipboard', hashes.join('\n')]
        : action === 'createPatch' ? ['patch', '/patch', { repo: repoPath, hashes }]
        : ['workflow', repoPath, action, hashes]);
    }
  }
});

test('stash row passes only the stash selector to every action', async () => {
  const data = context(graph().all().find(n => n.classList.contains('ref-row') && context(n).kind === 'stashes'));
  assert.equal(data.target, 'stash@{2}');
  for (const id of menu(data, words('stashApply stashPop stashDrop stashBranch')))
    await check(id, data, ['ref', id.split('.').pop(), 'stash@{2}']);
});

test('changed file actions preserve repository, path and revision', async () => {
  const ui = graph();
  rows(ui)[0].firstChild.firstChild.events.click({});
  ui.send({ type: 'details', details: { hash, message: 'subject', parents: [base], files: [{ path, status: 'M' }] } });
  const data = context(ui.byClass('file-row'));
  assert.deepEqual(data, { webviewSection: 'file', target: path, path, hash, status: 'M' });
  const types = {
    showDiffNewTab: 'diffNewTab', compareLocal: 'diffLocal', compareBeforeLocal: 'compareBeforeLocal',
    editSource: 'edit', cherryPickSelectedChanges: 'cherryPick', revertSelectedChanges: 'revert',
    createPatch: 'patch', getFromRevision: 'getFromRevision', historyUpToHere: 'history',
    showChangesToParents: 'showChangesToParents'
  };
  const revision = revision => ({ repository: repoPath, revision, path });
  const routes = {
    copyPath: [['clipboard', path]], showDiff: [['diff', revision(base), revision(hash)]],
    openRevision: [['open', revision(hash)]], extractChanges: [['extract', hash, path]],
    revertFile: [['restore', hash, path], ['open', repoPath + '/' + path]]
  };
  for (const id of menu(data, [...Object.keys(routes), ...Object.keys(types)])) {
    const action = id.split('.').pop();
    await check(id, data, ...(routes[action] ?? [['file', { type: types[action], hash, paths: [path] }]]));
  }
});

const labels = {
  checkout: 'Checkout...', compareCurrent: 'Compare with Current', merge: 'Merge into Current...',
  rebase: 'Rebase Current onto Here...', createBranch: 'Create Branch...', renameBranch: 'Rename Branch...',
  pinBranch: 'Pin Branch', unpinBranch: 'Unpin Branch', pushDialog: 'Push...', pushForce: 'Push (Force)...',
  deleteBranch: 'Delete Branch...', fetch: 'Fetch', pull: 'Pull...', push: 'Push...',
  deleteRemoteBranch: 'Delete Remote Branch...', reviewBranch: 'Review Branch / Compare with Base',
  openReviewWorktree: 'Open PR Ref in Worktree', pushTag: 'Push Tag...', deleteTag: 'Delete Tag...',
  deleteRemoteTag: 'Delete Remote Tag...'
};
const common = 'checkout compareCurrent merge rebase createBranch reviewBranch openReviewWorktree ';
for (const [kind, target, actions] of [
  ['local', 'main', 'merge rebase createBranch reviewBranch openReviewWorktree renameBranch pinBranch pushDialog deleteBranch'],
  ['local', local, common + 'renameBranch pinBranch pushDialog pushForce deleteBranch'],
  ['local', local, common + 'renameBranch unpinBranch pushDialog pushForce deleteBranch'],
  ['remote', remote, common + 'pinBranch fetch pull push deleteRemoteBranch'],
  ['tags', tag, 'checkout createBranch pushTag deleteTag deleteRemoteTag']
]) test('sidebar menu ' + target + (actions.includes('unpin') ? ' pinned' : ''), async () => {
  class Element extends Node {
    offsetWidth = 160;
    offsetHeight = 210;
    focus() { ui.document.activeElement = this; }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    remove() {
      assert.deepEqual(ui.messages.slice(before).map(m => ({ ...m })), expected);
      ui.body.children.splice(ui.body.children.indexOf(this), 1);
    }
  }
  const ui = setup(undefined, Element);
  Object.assign(ui.window, { innerWidth: 800, innerHeight: 600 });
  const pinned = actions.includes('unpin');
  ui.send({ type: 'init', repoPath, refs: { ...refs, pinned: pinned ? [branch] : [] } });
  const row = ui.all().find(n => n.classList.contains('ref-row') && context(n).target === target);
  const items = words(actions);
  menu(context(row), items);
  menu(context(row), items.filter(a => !['pushDialog', 'pushForce'].includes(a)), false);
  let before, expected;
  function open(x = 40, y = 60) {
    before = ui.messages.length;
    expected = [];
    let prevented = false, stopped = false;
    row.events.contextmenu({ clientX: x, clientY: y, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
    assert.ok(prevented && stopped);
    const popup = ui.byClass('branch-menu');
    assert.equal(popup.style.left, Math.min(x, 640) + 'px');
    assert.equal(popup.style.top, Math.min(y, 390) + 'px');
    assert.equal(ui.document.activeElement, popup);
    const buttons = popup.children.filter(n => n.tag === 'button');
    assert.deepEqual(buttons.map(b => b.textContent), items.map(a => labels[a]));
    return buttons;
  }
  function key(key) {
    const target = ui.document.activeElement;
    let prevented = false;
    ui.byClass('branch-menu').events.keydown({ key, target, preventDefault() { prevented = true; }, stopPropagation() {} });
    // Browser default activation of a focused button.
    if (!prevented && key === 'Enter' && target.tag === 'button') target.click();
    else assert.ok(prevented);
  }
  for (const dismiss of [
    () => key('Escape'), () => ui.window.pointerdown({ target: ui.body }),
    () => ui.window.resize({}), () => ui.window.scroll({ target: row }), () => ui.window.blur()
  ]) {
    open(799, 599);
    dismiss();
    assert.equal(ui.byClass('branch-menu'), undefined);
    assert.equal(ui.messages.length, before);
  }
  const payload = action => ({ type: 'sidebarCommand', repoPath, kind, target, action });
  const buttons = open();
  key('ArrowUp');
  assert.equal(ui.document.activeElement, buttons.at(-1));
  key('ArrowDown');
  assert.equal(ui.document.activeElement, buttons[0]);
  buttons[2].events.mouseenter();
  key('ArrowUp');
  assert.equal(ui.document.activeElement, buttons[1]);
  expected = [payload(items[1])];
  key('Enter');
  assert.equal(ui.byClass('branch-menu'), undefined);
  const ref = { local: 'refs/heads/', remote: 'refs/remotes/', tags: 'refs/tags/' }[kind] + target;
  const routes = {
    checkout: ['checkout', repoPath, ref], compareCurrent: ['compare', ref],
    merge: ['git', repoPath, 'merge', ref, 'option'], rebase: ['rebase', ref],
    createBranch: ['git', repoPath, 'createBranch', ref, 'new'], renameBranch: ['rename', target, 'new'],
    pinBranch: ['pin', ref, ref], unpinBranch: ['pin', ref, undefined],
    pushDialog: ['push', repoPath, target], pushForce: ['force', target], deleteBranch: ['delete', target],
    reviewBranch: ['reviewBranch', repoPath, kind, target],
    openReviewWorktree: ['openReviewWorktree', repoPath, kind, target]
  };
  for (const [index, action] of items.entries()) {
    const item = open()[index];
    expected = [payload(action)];
    item.click();
    assert.equal(ui.byClass('branch-menu'), undefined);
    await extension.receive(ui.messages.at(-1));
    const operation = ['fetch', 'pull', 'push'].includes(action) ? action + 'RemoteBranch' : action;
    assert.deepEqual(extension.calls.splice(0), [routes[action] ?? ['ref', operation, target]], action);
  }
});

test('unified graph dispatches commit and ref commands to the selected root', async () => {
  const ui = setup({ IntersectionObserver: class { observe() {} disconnect() {} }, setTimeout, clearTimeout });
  const repo = '/work/second';
  await extension.withUnified(ui.send, async () => {
    const targets = ui.all().filter(n => n.attributes['data-vscode-context']).map(context);
    assert.deepEqual(targets.map(d => d.target).sort(), [branch, 'refs/remotes/' + remote, hash].sort());
    for (const data of targets) {
      assert.equal(data.repo, 1);
      const commit = data.target === hash;
      const expected = commit ? words('browseRevision checkout createBranch reset cherryPick pushDialog')
        : words(data.target === branch ? 'checkout createBranch pushDialog' : 'checkout createBranch');
      menu(data, commit ? ['browseRevision'] : [], false);
      for (const id of menu(data, expected)) {
        const action = id.split('.').pop();
        const routes = {
          browseRevision: ['browse', repo, hash], checkout: ['checkout', repo, data.target],
          createBranch: ['git', repo, 'createBranch', data.target, 'new'],
          pushDialog: ['push', repo, commit ? undefined : local]
        };
        await check(id, data, routes[action] ?? ['workflow', repo, action, hash]);
      }
    }
  });
});
