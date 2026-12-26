import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChangeStatus } from '../src/gitApi';
import { GitService } from '../src/gitService';
import { changesPlusView } from '../src/commitViewHtml';
import { revisionUri } from '../src/revisionUri';

test('Changes Plus mirrors Git status, keeps cancelled drafts and checks only selected files', async ctx => {
  const root = await mkdtemp(join(tmpdir(), 'scm-views-'));
  ctx.after(() => rm(root, {recursive:true, force:true}));
  const run = (...args: string[]) => execFileSync('git', args, {cwd:root,encoding:'utf8'}).trim();
  run('init','-q');
  run('config','user.name','Test');
  run('config','user.email','test@example.com');
  run('config','commit.gpgsign','false');
  await writeFile(join(root,'file'), 'initial');
  run('add','file');
  run('commit','-qm','initial','-m','details');
  const initial = run('rev-parse','HEAD');
  const service = new GitService(root);
  const providers = new Map<string, any>(), commands = new Map<string, any>();
  const errors: string[] = [], warnings: string[] = [];
  const prompts: unknown[] = [];
  let input: string | undefined;
  const opened: any[] = [];
  const groups: [string, unknown[]][] = [];
  let multiDiffAvailable = true;
  const syncs: string[] = [];
  const treeModes: boolean[] = [];
  const disposable = {dispose() {}};
  const uri = (fsPath: string) => ({scheme:'file', fsPath});
  type Change = { uri: ReturnType<typeof uri>; originalUri?: ReturnType<typeof uri>; status: number };
  let changed = () => {};
  let diagnostics!: (event: { uris: ReturnType<typeof uri>[] }) => void;
  const reads: string[] = [];
  const repo = {
    rootUri: uri(root),
    state: {
      HEAD: {name:"main"},
      onDidChange(fn: typeof changed) { changed = fn; return disposable; },
      indexChanges: [] as Change[], workingTreeChanges: [] as Change[], untrackedChanges: [], mergeChanges: []
    },
    async push() { run('push', '-q'); },
    async status() {
      const entries = await service.status();
      const change = (item: typeof entries[number]) => ({
        uri: uri(join(root, item.path)), status: item.workingTree === '?' ? 7 : item.index === 'A' ? 1 : 0
      });
      this.state.indexChanges = entries.filter(e => ![' ', '?'].includes(e.index)).map(change);
      this.state.workingTreeChanges = entries.filter(e => e.workingTree !== ' ').map(change);
      changed();
    }
  };
  let available = true;
  const gitApi = {
    toGitUri:(file: ReturnType<typeof uri>, ref: string) => ({...file, scheme:'git', ref}),
    repositories:[repo], onDidOpenRepository:() => disposable, onDidCloseRepository:() => disposable
  };
  let approve = false;
  const checks: string[] = [];
  let text = '';
  const document = {
    version: 1, isDirty: false, getText: () => text, positionAt: (n:number) => n,
    async save() { await writeFile(join(root,'file'), text); this.isDirty = false; return true; }
  };
  const organize = {value:'source.organizeImports', contains:(kind:any) => kind.value === 'source.organizeImports'};
  const mock = {
    Range: class {},
    CodeActionKind: {SourceOrganizeImports:organize},
    WorkspaceEdit: class {
      value = '';
      set(target:any, edits:string[]) {
        assert.equal(target.fsPath,join(root,'file'));
        this.value = edits[0];
      }
    },
    Uri: {file:uri, from:(uri:unknown) => uri, joinPath: (base: {fsPath:string}, ...parts:string[]) => uri(join(base.fsPath,...parts))},
    ConfigurationTarget:{Workspace:2},
    languages: { getDiagnostics(file: {fsPath:string}) { reads.push(file.fsPath); return []; },
      onDidChangeDiagnostics(fn: typeof diagnostics) { diagnostics = fn; return disposable; } },
    workspace: { onDidChangeConfiguration: () => disposable, isTrusted:true, fs: { async delete(file: {fsPath:string}, options: unknown) {
        assert.deepEqual(options, { recursive:false, useTrash:true });
        await rm(file.fsPath);
      } }, workspaceFolders:[{uri: uri(root)}],
      createFileSystemWatcher: () => ({ ...disposable, onDidChange: () => disposable, onDidCreate: () => disposable, onDidDelete: () => disposable }), textDocuments:[],
      async openTextDocument(target:any) {
        assert.equal(target.fsPath, join(root,'file'));
        text = await readFile(target.fsPath,'utf8');
        return document;
      },
      async applyEdit(edit:any) {
        text = edit.value;
        document.isDirty = true;
        document.version++;
        return true;
      },
      getConfiguration:() => ({
      get:(_key:string, fallback:unknown) => fallback, update:async () => assert.fail('Unexpected settings update')
    }) },
    commands: {
      async getCommands() { return multiDiffAvailable ? ['vscode.changes', 'vscode.diff'] : ['vscode.diff']; },
      async executeCommand(id:string, target:any, after:any, ...args:unknown[]) {
        if (id === 'setContext') {
          assert.equal(target, 'ideaGitGraph.changesPlusTreeView');
          treeModes.push(after);
          return;
        }
        if (id === 'git.sync') {
          assert.equal(main.state().isLoading, true);
          assert.equal(target, repo.rootUri);
          syncs.push(run('log','-1','--format=%s'));
          return;
        }
        if (id === 'vscode.changes') {
          if (!multiDiffAvailable) throw new Error('Command not found');
          groups.push([target, after]);
          return;
        }
        if (id === 'vscode.diff') {opened.push([target,after,...args]);return;}
        assert.equal(main.state().isLoading, true, id);
        assert.equal(target.fsPath, join(root,'file'));
        checks.push(id);
        if (id === 'vscode.executeCodeActionProvider') return [{kind:organize, edit:{get:() => [text + ' organized']}}];
        return [text + ' formatted'];
      },
      registerCommand(id:string, handler:any) { commands.set(id,handler); return disposable; }},
    window: {
      showTextDocument:(file:unknown) => opened.push(file),
      registerWebviewViewProvider(id:string, provider:any) {providers.set(id,provider); return disposable;},
      showWarningMessage:async (text:string, options:any, proceed:string) => {
        assert.ok(options.modal);
        warnings.push(text);
        return approve ? proceed : undefined;
      },
      showErrorMessage:(text:string) => errors.push(text),
      showInputBox:async (options:unknown) => { prompts.push(options); return input; },
      showQuickPick:async (items:any[]) => items[0]
    }
  };
  const loader = Module as unknown as {_load: (...args:any[]) => any};
  const original = loader._load;
  let views: typeof import('../src/commitViews');
  try {
    loader._load = function(id, ...args) {
      if (id === 'vscode') return mock;
      if (id === './gitApi') return { getGitApi:async () => available ? gitApi : undefined, errorMessage:(e:Error) => e.message };
      return original.call(this,id,...args);
    };
    views = require('../src/commitViews');
  } finally { loader._load = original; }
  const subscriptions: {dispose():void}[] = [];
  ctx.after(() => subscriptions.forEach(d => d.dispose()));
  views.registerCommitViews({subscriptions, extensionUri:uri(root), workspaceState:{get() {},update:async () => {}}} as any,
    async () => repo.status());
  async function resolve(id:string) {
    const states:any[] = [];
    let state: any = {};
    let receive!: (message:object) => Promise<void>;
    const webview = {
      html:'', asWebviewUri:() => 'icons', postMessage:(value:any) => { states.push(value); state = { ...state, ...value }; },
      onDidReceiveMessage(handler:typeof receive) {receive = handler; return disposable;}
    };
    providers.get(id).resolveWebviewView({webview,onDidDispose:() => disposable});
    const send = (type:string, data = {}) => receive({root,type,...data});
    await send('ready');
    assert.doesNotThrow(() => new Function(webview.html.split(/<script[^>]*>/)[1].split('</script>')[0]));
    return {send, states, state:() => state, change:(key:string,value:unknown) => send('option',{key,value})};
  }
  const main = await resolve(changesPlusView);
  const refresh = commands.get('ideaGitGraph.refreshChangesPlus');
  async function expectLoading(operation: () => Promise<void>) {
    const start = main.states.length;
    const pending = operation();
    assert.equal(main.state().isLoading, true);
    await pending;
    assert.ok(main.states.slice(start, -1).every(state => state.isLoading), 'loading stopped during the operation');
    assert.equal(main.state().isLoading, false);
  }
  assert.equal(main.state().isLoading, false);
  assert.equal(main.state().branch,'main');
  repo.state.HEAD.name = 'feature/test';
  const before = main.states.length;
  for (let i = 0; i < 20; i++) changed();
  assert.equal(main.states.length, before);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(main.states.at(-1).type, 'updateState');
  assert.equal(main.states.at(-1).files, undefined);
  assert.equal(main.states.length, before + 1);
  assert.equal(main.state().isLoading, false);
  assert.equal(main.state().branch, 'feature/test');
  const commit = (message:string) => main.send('commit',{message, paths:main.state().files.filter((f:any) => f.staged).map((f:any) => f.path)});
  await main.change('amend',true);
  assert.equal(main.state().message,'initial\n\ndetails');
  assert.equal(main.state().options.amend,true);
  await main.change('amend',false);
  assert.equal(main.state().options.amend,false);
  await main.send('history');
  assert.equal(main.state().message,'initial\n\ndetails');
  await writeFile(join(root,'file'),'// TODO new\n');
  await writeFile(join(root,'new'),'not staged');
  await expectLoading(refresh);
  assert.equal(main.state().branch,'feature/test');
  assert.deepEqual(main.state().files.map((f:any) => [f.path,f.staged]), [['file',false],['new',false]]);
  await ctx.test('diagnostics only patch matching local paths once per burst', async () => {
    reads.length = 0;
    const count = main.states.length;
    diagnostics({ uris: [uri(join(root, 'other')), { ...uri(join(root, 'file')), scheme: 'git' }] });
    for (let i = 0; i < 5; i++) diagnostics({ uris: [uri(join(root, 'file'))] });
    assert.equal(main.states.length, count);
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.deepEqual(reads, [join(root, 'file')]);
    assert.equal(main.states.length, count + 1);
    assert.deepEqual(main.states.at(-1), { type: 'updateState', root, badges: [{path:'file', severity:0, problems:0}] });
  });
  await ctx.test('manual refresh blocks duplicate operations and unlocks after an error', async t => {
    const status = t.mock.method(repo, 'status', async () => { throw new Error('refresh failed'); });
    const pending = refresh();
    assert.equal(main.state().isLoading, true);
    await Promise.all([pending, refresh(), commit('duplicate'), main.send('bulk',{action:'stage',folder:''})]);
    assert.equal(status.mock.callCount(), 1);
    assert.equal(errors.pop(), 'refresh failed');
    assert.equal(main.state().isLoading, false);
    assert.equal(run('diff','--cached','--name-only'), '');
  });
  await main.send('diff',{path:'file'});
  await main.send('open',{path:'new'});
  assert.equal(opened[0][0].scheme,'git');
  assert.equal(opened[0][1].fsPath,join(root,'file'));
  assert.equal(opened[1].fsPath,join(root,'new'));
  await main.send('stage',{path:'file'});
  await main.send('diff',{path:'file',staged:true});
  assert.equal(JSON.parse(opened[2][0].query).revision,initial);
  assert.equal(opened[2][1].scheme,'git');
  await main.send('unstage',{path:'file',staged:true});
  assert.equal(run('diff','--cached','--name-only'),'');
  await main.send('stage',{path:'file'});
  await commands.get('ideaGitGraph.changesPlusTree')();
  assert.equal(main.state().tree,true);
  await commands.get('ideaGitGraph.changesPlusList')();
  assert.equal(main.state().tree,false);
  assert.deepEqual(treeModes,[false,true,false]);
  const prompt = { prompt: 'Commit message', placeHolder: 'Enter commit message...' };
  await commit('');
  input = '   ';
  await commit('  ');
  assert.deepEqual(prompts, [prompt, prompt]);
  assert.equal(main.state().isLoading, false);
  assert.equal(run('rev-parse','HEAD'), initial);
  assert.equal(run('diff','--cached','--name-only'), 'file');
  await main.change('todo',true);
  input = 'draft';
  await expectLoading(() => commit(''));
  assert.match(warnings[0], /TODO/);
  assert.equal(run('rev-parse','HEAD'),initial);
  assert.equal(run('diff','--cached','--name-only'),'file');
  await main.send('ready');
  assert.equal(main.state().message,'draft');
  approve = true;
  await commit('draft');
  assert.equal(run('show','HEAD:file'),'// TODO new');
  assert.equal(run('log','-1','--format=%s'),'draft');
  assert.equal(main.state().files.length,1);
  await main.send('ready');
  assert.equal(main.state().message,'');
  await writeFile(join(root,'file'),'unstaged');
  run('add','file');
  await refresh();
  await main.change('format',true);
  await main.change('organize',true);
  await expectLoading(() => commit('run checks'));
  assert.deepEqual(checks, ['vscode.executeCodeActionProvider','vscode.executeFormatDocumentProvider']);
  assert.equal(run('show','HEAD:file'),'unstaged organized formatted');
  assert.equal(run('status','--porcelain'),'?? new');
  await writeFile(join(root,'file'),'discard me');
  await refresh();
  approve = false;
  await main.send('discard', {path:'file'});
  assert.equal(await readFile(join(root,'file'),'utf8'),'discard me');
  approve = true;
  await main.send('discard', {path:'file'});
  assert.equal(await readFile(join(root,'file'),'utf8'),'unstaged organized formatted');
  await main.change('format',false);
  await main.change('organize',false);
  await main.change('after','remote');
  await main.send('stage',{path:'new'});
  await expectLoading(() => main.send('commit',{message:'sync selected',paths:['new'],sync:true}));
  assert.deepEqual(syncs,['sync selected']);
  assert.equal(main.state().options.after,'remote');
  assert.equal(run('status','--porcelain'),'');
  await writeFile(join(root,'scratch'), 'new');
  await writeFile(join(root,'file'), 'edited');
  await refresh();
  approve = false;
  await expectLoading(() => main.send('bulk',{action:'discard',folder:''}));
  assert.equal(warnings.at(-1), 'Are you sure you want to discard all changes?');
  assert.equal(main.state().files.length, 2);
  approve = true;
  await expectLoading(() => main.send('bulk',{action:'discard',folder:''}));
  assert.equal(main.state().files.length, 0);
  assert.equal(run('status','--porcelain'),'');
  await ctx.test('bulk and folder actions show progress until the file list is refreshed', async () => {
    await mkdir(join(root, 'src'));
    await writeFile(join(root, 'src', 'example'), 'new');
    await refresh();
    await commands.get('ideaGitGraph.changesPlusTree')();
    for (const folder of ['', 'src']) {
      for (const action of ['stage', 'unstage']) {
        await expectLoading(() => main.send('bulk', {action, folder}));
        assert.equal(main.state().files[0].staged, action === 'stage');
      }
    }
    await expectLoading(() => main.send('bulk', {action:'discard', folder:'src'}));
    assert.equal(main.state().files.length, 0);
    await commands.get('ideaGitGraph.changesPlusList')();
  });
  await ctx.test('clean Changes Plus publishes the current branch and syncs only after a successful pull', async t => {
    const branch = 'feature/test';
    const remote = join(root, '.git', 'origin.git');
    run('init', '-q', '--bare', remote);
    run('remote', 'add', 'origin', remote);
    run('checkout', '-qb', branch);
    await main.change('after', 'none');
    await main.change('amend', true);
    const tree = run('rev-parse', 'HEAD^{tree}');
    await commit('message only');
    assert.equal(run('log','-1','--format=%s'), 'message only');
    assert.equal(run('rev-parse', 'HEAD^{tree}'), tree);
    assert.equal(main.state().upstream, false);
    await main.send('publish', {branch:'other'});
    assert.equal(await service.pushDestination(), undefined);
    await expectLoading(() => main.send('publish', {branch}));
    assert.deepEqual(await service.pushDestination(), {remote:'origin', ref:'refs/heads/' + branch});
    Object.assign(repo.state.HEAD, {upstream:{remote:'origin', name:branch}, ahead:0, behind:0});
    await main.send('ready');
    assert.equal(main.state().upstream, true);
    approve = false;
    await commit('empty');
    assert.equal(run('rev-parse', 'HEAD'), run('rev-parse', '@{u}'));
    approve = true;
    await commit('empty');
    assert.equal(run('log','-1','--format=%s'), 'empty');
    assert.equal(run('rev-parse', 'HEAD^{tree}'), tree);
    Object.assign(repo.state.HEAD, {ahead:1});
    await main.send('ready');
    assert.equal(main.state().ahead, 1);
    assert.equal(main.state().behind, 0);
    const push = t.mock.method(repo, 'push');
    const pull = t.mock.method(GitService.prototype, 'pullUpstream');
    t.mock.method(mock.workspace, 'getConfiguration', () => ({
      get: (key:string) => key === 'updateProject.strategy' ? 'ff-only' : false
    }));
    await main.send('pull', {branch});
    assert.deepEqual(pull.mock.calls[0].arguments, ['ff-only', false]);
    assert.equal(push.mock.callCount(), 0);
    await main.send('push', {branch});
    assert.equal(pull.mock.callCount(), 1);
    assert.equal(push.mock.callCount(), 1);
    assert.equal(run('rev-parse', 'HEAD'), run('rev-parse', '@{u}'));
    run('commit','--allow-empty','-qm','next');
    pull.mock.mockImplementationOnce(async () => { throw new Error('pull failed'); });
    await expectLoading(() => main.send('sync', {branch}));
    assert.equal(errors.pop(), 'pull failed');
    assert.equal(push.mock.callCount(), 1);
    await expectLoading(() => main.send('sync', {branch}));
    assert.equal(pull.mock.callCount(), 3);
    assert.equal(push.mock.callCount(), 2);
    assert.equal(run('rev-parse', 'HEAD'), run('rev-parse', '@{u}'));
  });
  await ctx.test('Commit & Push uses the prompted message and blank Amend reuses it without prompting', async () => {
    assert.deepEqual(prompts, [prompt, prompt, prompt]);
    await writeFile(join(root,'file'), 'push this');
    await refresh();
    await main.send('stage',{path:'file'});
    input = 'prompted push';
    await expectLoading(() => main.send('commit',{message:'',paths:['file'],push:true}));
    assert.equal(prompts.length, 4);
    assert.equal(run('log','-1','--format=%s','@{u}'), input);
    assert.equal(run('rev-parse','HEAD'), run('rev-parse','@{u}'));
    await main.change('amend', true);
    await commit('');
    assert.equal(main.state().options.amend, false);
    assert.equal(run('log','-1','--format=%s'), input);
    assert.equal(prompts.length, 4);
  });
  await ctx.test('Open Changes scopes multi-file and fallback diffs to the selected group', async () => {
    await main.send('openChanges', {staged:false});
    const file = (path:string) => uri(join(root, path));
    const index = (path:string) => gitApi.toGitUri(file(path), '');
    const head = run('rev-parse','HEAD');
    const revision = (path:string, ref = '') => revisionUri(mock.Uri as any, root, ref, path);
    repo.state.indexChanges = [
      {uri:file('file'), status:ChangeStatus.IndexModified},
      {uri:file('renamed'), originalUri:file('new'), status:ChangeStatus.IndexRenamed},
      {uri:file('added'), status:ChangeStatus.IndexAdded}
    ];
    repo.state.workingTreeChanges = [
      {uri:file('file'), status:ChangeStatus.Modified},
      {uri:file('untracked'), status:ChangeStatus.Untracked},
      {uri:file('deleted'), status:ChangeStatus.Deleted}
    ];
    await main.send('ready');
    await main.send('openChanges', {staged:'false'});
    await main.send('openChanges', {staged:true});
    await main.send('openChanges', {staged:false});
    assert.deepEqual(groups, [
      ['Staged Changes', [
        [file('file'), revision('file', head), index('file')],
        [file('renamed'), revision('new', head), index('renamed')],
        [file('added'), revision('added'), index('added')]
      ]],
      ['Changes', [
        [file('file'), index('file'), file('file')],
        [file('untracked'), revision('untracked'), file('untracked')],
        [file('deleted'), index('deleted'), revision('deleted')]
      ]]
    ]);
    multiDiffAvailable = false;
    opened.length = 0;
    await main.send('openChanges', {staged:true});
    assert.deepEqual(opened, [
      [revision('file', head), index('file'), 'file (HEAD ↔ Index)', {preview:false}],
      [revision('new', head), index('renamed'), 'renamed (HEAD ↔ Index)', {preview:false}],
      [revision('added'), index('added'), 'added (HEAD ↔ Index)', {preview:false}]
    ]);
  });
  await ctx.test('without vscode.git, refresh reads porcelain from the workspace root', async () => {
    available = false;
    await writeFile(join(root,'fallback.txt'), 'new');
    const fallback = await resolve(changesPlusView);
    assert.ok(fallback.state().files.some((f:any) => f.path === 'fallback.txt' && f.status === '?'));
    await rm(join(root,'fallback.txt'));
    await refresh();
    assert.ok(!fallback.state().files.some((f:any) => f.path === 'fallback.txt'));
  });
  assert.deepEqual(errors,[]);
});
