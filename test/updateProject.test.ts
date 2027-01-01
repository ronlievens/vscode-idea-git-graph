import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService, updateProjectArgs } from '../src/gitService';
import { autoStashEnabled, rebaseBranch, updateProject, updateWorkspace } from '../src/updateProject';

test('Update Project contributes a palette command and scoped strategy', () => {
  const { contributes } = require(join(process.cwd(), 'package.json'));
  const labels = require(join(process.cwd(), 'package.nls.json'));
  const id = 'ideaGitGraph.updateProject';
  const command = contributes.commands.find((entry: any) => entry.command === id);
  assert.equal(labels[command.title.slice(1, -1)], 'Update Project');
  assert.equal(command.icon, '$(repo-pull)');
  assert.ok(!contributes.menus['view/title'].some((entry: any) => entry.command === id && entry.when === 'view == ideaGitGraph.changesPlusView'));
  assert.ok(!contributes.keybindings?.some((entry: any) => entry.command === id));
  const setting = contributes.configuration.properties['ideaGitGraph.updateProject.strategy'];
  assert.equal(setting.default, 'rebase');
  assert.deepEqual(setting.enum, ['rebase', 'merge', 'ff-only']);
  assert.ok(labels[setting.description.slice(1, -1)]);
});

test('Update Project passes exactly one supported strategy flag to git pull', () => {
  assert.deepEqual(updateProjectArgs('rebase'), ['pull', '--rebase', '--autostash']);
  assert.deepEqual(updateProjectArgs('merge'), ['pull', '--no-rebase', '--autostash']);
  assert.deepEqual(updateProjectArgs('ff-only'), ['pull', '--ff-only', '--autostash']);
  assert.deepEqual(updateProjectArgs('rebase', false), ['pull', '--rebase', '--no-autostash']);
  assert.throws(() => updateProjectArgs('--force'), /Unknown Update Project strategy/);
});

function fixture(t: TestContext, submodules = false) {
  const dir = mkdtempSync(join(tmpdir(), 'git-update-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const commit = (text: string) => {
    writeFileSync(join(dir, 'file'), text + '\n');
    git('add', 'file');
    git('commit', '-qm', text);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'other'), 'base\n');
  git('add', 'other');
  commit('base');
  const rootUri = { fsPath: dir } as import('vscode').Uri;
  const events: string[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const api = (strategy?: string, autoStash?: boolean) => ({
    workspace: { getConfiguration: (section: string, scope: unknown) => {
      assert.equal(scope, rootUri);
      if (section === 'git') return { inspect: (name: string) => {
        assert.equal(name, 'autoStash');
        return { defaultValue: false, workspaceValue: autoStash };
      } };
      assert.equal(section, 'ideaGitGraph');
      return { get: (name: string, fallback: string) => {
        if (name === 'updateProject.submodules') return submodules;
        assert.equal(name, 'updateProject.strategy');
        assert.equal(fallback, 'rebase');
        return strategy ?? fallback;
      } };
    } },
    ProgressLocation: { Notification: 15 },
    window: {
      withProgress: async (options: unknown, task: () => Promise<void>) => {
        assert.deepEqual(options, { location: 15, title: 'Updating project...' });
        events.push('pull');
        return task();
      },
      setStatusBarMessage: (message: string) => events.push(message),
      showWarningMessage: (message: string) => warnings.push(message),
      showErrorMessage: (message: string) => errors.push(message)
    }
  } as any);
  const run = (strategy?: string, autoStash?: boolean) => updateProject(api(strategy, autoStash),
    { rootUri, status: async () => { events.push('status'); } } as any,
    async () => { events.push('graph'); });
  const rebase = (autoStash?: boolean) => rebaseBranch(api(undefined, autoStash), new GitService(dir), rootUri, 'upstream');
  const dirty = (path: string) => writeFileSync(join(dir, path), 'local edits\n');
  const read = (path: string) => readFileSync(join(dir, path), 'utf8');
  const track = () => {
    git('checkout', '-qb', 'upstream');
    commit('upstream change');
    git('checkout', '-q', 'main');
    git('branch', '--set-upstream-to=upstream', 'main');
  };
  return { rootUri, api, git, commit, track, run, rebase, dirty, read, events, warnings, errors };
}

test('recursive updates are opt-in after a successful pull', async t => {
  const update = t.mock.method(GitService.prototype, 'updateSubmodules', async () => {});
  for (const enabled of [false, true]) {
    const { track, run, errors } = fixture(t, enabled);
    track();
    await run();
    assert.deepEqual(errors, []);
    assert.equal(update.mock.callCount(), Number(enabled));
  }
});

test('no upstream and detached HEAD both stop before pulling', async t => {
  const { git, run, warnings, events } = fixture(t);
  await run();
  assert.match(warnings[0], /main.*no upstream/);
  git('checkout', '-q', '--detach');
  await run();
  assert.match(warnings[1], /HEAD is detached/);
  assert.deepEqual(events, []);
});

test('default update pulls the configured upstream and refreshes the repository and graph', async t => {
  const { git, track, run, events, errors } = fixture(t);
  track();
  await run();
  assert.deepEqual(errors, []);
  assert.equal(git('rev-parse', 'HEAD'), git('rev-parse', 'upstream'));
  assert.deepEqual(events, ['pull', 'Project updated', 'status', 'graph']);
});

for (const strategy of ['merge', 'rebase', 'ff-only']) {
  test(`a divergent ${strategy} update reports failure and refreshes both views`, async t => {
    const { git, track, commit, run, events, errors } = fixture(t);
    track();
    commit('local change');
    await run(strategy);
    assert.deepEqual(events, ['pull', 'status', 'graph']);
    assert.match(errors[0], /Resolve any conflicts or inspect the Git output/);
    assert.equal(git('diff', '--name-only', '--diff-filter=U'), strategy === 'ff-only' ? '' : 'file');
  });
}

test('autoStash defaults to true and respects explicit folder, workspace and user settings', () => {
  const enabled = (values: object) => autoStashEnabled({
    getConfiguration: () => ({ inspect: () => ({ defaultValue: false, ...values }) })
  } as any, {} as any);
  assert.equal(enabled({}), true);
  assert.equal(enabled({ globalValue: false }), false);
  assert.equal(enabled({ globalValue: false, workspaceValue: true }), true);
  assert.equal(enabled({ workspaceValue: true, workspaceFolderValue: false }), false);
});

for (const operation of ['rebase', 'merge', 'ff-only', 'branch rebase']) {
  test(`${operation} restores tracked edits without including untracked files`, async t => {
    const { git, track, run, rebase, dirty, read, errors, warnings } = fixture(t);
    track();
    dirty('other');
    dirty('untracked');
    if (operation === 'branch rebase') await rebase();
    else await run(operation);
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, []);
    assert.equal(git('rev-parse', 'HEAD'), git('rev-parse', 'upstream'));
    assert.equal(read('other'), 'local edits\n');
    assert.equal(read('untracked'), 'local edits\n');
    assert.equal(git('stash', 'list'), '');
  });

  test(`${operation} distinguishes an autostash restore conflict from a failed integration`, async t => {
    const { git, track, run, rebase, dirty, events, warnings, errors } = fixture(t);
    track();
    dirty('file');
    if (operation === 'branch rebase') await rebase();
    else await run(operation);
    assert.deepEqual(errors, []);
    assert.equal(git('rev-parse', 'HEAD'), git('rev-parse', 'upstream'));
    assert.equal(git('diff', '--name-only', '--diff-filter=U'), 'file');
    assert.equal(git('show', 'stash@{0}:file'), 'local edits');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /completed.*conflicts.*autostash.*git stash list/);
    assert.ok(!events.includes('Project updated'));
  });
}

test('disabling autoStash overrides native Git defaults for pull and branch rebase', async t => {
  const { git, track, run, rebase, dirty, read, errors } = fixture(t);
  track();
  git('config', 'rebase.autoStash', 'true');
  git('config', 'pull.autoStash', 'true');
  const head = git('rev-parse', 'HEAD');
  dirty('file');
  await run('rebase', false);
  assert.equal(errors.length, 1);
  await assert.rejects(rebase(false), /rebase failed/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(read('file'), 'local edits\n');
  assert.equal(git('stash', 'list'), '');
});

test('workspace update skips untracked branches and continues with a tracked repository', async t => {
  const skipped = fixture(t), tracked = fixture(t);
  tracked.track();
  const api = tracked.api('ff-only');
  const events: string[] = [];
  api.window.withProgress = async (_: unknown, task: Function) => {
    events.push('progress');
    await task({ report() {} }, {});
  };
  api.window.showWarningMessage = (title: string, options: {detail:string}) => {
    assert.match(title, /1\/2/);
    assert.match(options.detail, /no upstream/);
    assert.match(options.detail, /Updated \(ff-only\)/);
    events.push('summary');
  };
  await updateWorkspace(api, [skipped, tracked].map(({rootUri}) => ({
    rootUri, status: async () => { events.push('status'); }
  } as any)), async () => { events.push('graph'); });
  assert.equal(tracked.read('file'), 'upstream change\n');
  assert.deepEqual(events, ['progress','status','status','graph','summary']);
});

test('Smart Update retries a blocked rebase and restores unstaged edits', async t => {
  const { track, dirty, api, rootUri, git, read, errors } = fixture(t);
  track();
  dirty('other');
  const ui = api('rebase', false);
  ui.window.showWarningMessage = async () => 'Smart Update';
  await updateProject(ui, { rootUri, status: async () => {} } as any, () => undefined);
  assert.deepEqual(errors, []);
  assert.equal(read('file'), 'upstream change\n');
  assert.equal(read('other'), 'local edits\n');
  assert.equal(git('stash', 'list'), '');
});

test('coordinated checkout detects divergence and offers guarded rollback on the second failure', async t => {
  const { coordinateRoots, recoverWorkspace, diverged } = await import('../src/updateProject');
  assert.equal(diverged(2,1),true);
  assert.equal(diverged(0,1),false);
  const a = fixture(t), b = fixture(t);
  const roots = [a.rootUri.fsPath,b.rootUri.fsPath];
  const signal = new AbortController().signal;
  a.git('branch','topic');
  await assert.rejects(coordinateRoots(roots,'checkout','topic',signal,()=>{},async()=>assert.fail()));
  assert.equal(a.git('branch','--show-current'),'main');
  b.git('branch','topic');
  let restored = false;
  await assert.rejects(coordinateRoots(roots,'checkout','topic',signal,(root,phase) => {
    if (root === roots[1] && phase === 'checkout') b.dirty('file');
  },async step => {
    assert.equal(a.git('branch','--show-current'),'topic');
    await recoverWorkspace(step,signal);
    restored = true;
  }));
  assert.equal(restored,true);
  assert.equal(a.git('branch','--show-current'),'main');
  assert.equal(b.read('file'),'local edits\n');
});
