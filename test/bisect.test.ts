import Module from 'node:module';
import type { GitRepository } from '../src/gitApi';
import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bisectGraph, bisectCommand, parseBisectOutput } from '../src/bisect';
import { detectOperation, gitDirectory } from '../src/gitOperation';
import { GitService } from '../src/gitService';

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'graph-bisect-'));
  t.after(() => rm(cwd, { recursive:true, force:true }));
  const run = (...args: string[]) => execFileSync('git', args, {cwd, encoding:'utf8'}).trim();
  run('init','-qb','main');
  run('config','user.name','Test');
  run('config','user.email','test@example.com');
  const hashes: string[] = [];
  for (let i = 0; i < 8; i++) {
    await writeFile(join(cwd, 'version'), String(i) + '\n');
    run('add', 'version');
    run('commit','--no-gpg-sign','-qm','version ' + i);
    hashes.push(run('rev-parse','HEAD'));
  }
  const git = new GitService(cwd);
  const dir = await gitDirectory(git);
  return { git, hashes, run, dir, detect: () => detectOperation(git, dir) };
}

test('bisect parser recognizes the Git result and singular, plural and zero step estimates', () => {
  for (const hash of ['a'.repeat(40), 'b'.repeat(64)]) {
    for (const status of ["'bad'", '"bad"', 'bad']) {
      assert.equal(parseBisectOutput(hash + ' is the first ' + status + ' commit').culprit, hash);
    }
    assert.equal(parseBisectOutput('running test\r\n' + hash + ' is the first bad commit\r\ncommit ' + hash).culprit, hash);
    assert.equal(parseBisectOutput('    ' + hash + ' is the first bad commit').culprit, undefined);
  }
  assert.equal(parseBisectOutput('The first bad commit could be any of:').culprit, undefined);
  assert.equal(parseBisectOutput('Bisecting: 1 revision left to test after this (roughly 1 step)').steps, 1);
  assert.equal(parseBisectOutput('Bisecting: 7 revisions left to test after this (roughly 3 steps)').steps, 3);
  assert.equal(parseBisectOutput('bisect_steps=0\n').steps, 0);
});

test('BISECT_START alone, refs alone, and linked worktrees are detected independently', async t => {
  const {git, hashes, run, dir, detect} = await fixture(t);
  await writeFile(join(dir,'BISECT_START'), 'main\n');
  assert.deepEqual(await detect(), {operation:'bisect', label:'Bisect in progress', conflicts:[]});
  await rm(join(dir,'BISECT_START'));
  run('update-ref','refs/bisect/bad', hashes[7]);
  assert.equal((await detect())?.operation, 'bisect');
  run('update-ref','-d','refs/bisect/bad');
  assert.equal(await detect(), undefined);
  const path = join(git.repository,'linked');
  run('worktree','add','-q','--detach',path,'HEAD');
  const linked = new GitService(path);
  await linked.bisect('start');
  assert.equal((await detectOperation(linked, await gitDirectory(linked)))?.operation, 'bisect');
  assert.equal((await git.bisectState()).active, false);
  await linked.bisect('reset');
});

test('bisect marks selected commits, detects estimates, finds the first bad commit and resets', async t => {
  const {git, hashes, run, detect} = await fixture(t);
  await git.bisect('start');
  await git.bisect('bad', hashes[7]);
  const output = await git.bisect('good', hashes[0]);
  const steps = parseBisectOutput(output).steps;
  assert.equal(steps, 2);
  assert.equal((await detect())?.label, 'Bisect in progress (~2 steps)');
  const {marks} = await git.bisectState();
  assert.equal(marks.get(hashes[7]), 'bad');
  assert.equal(marks.get(hashes[0]), 'good');
  let culprit: string | undefined;
  for (let i = 0; i < 5 && !culprit; i++) {
    const current = hashes.indexOf(run('rev-parse','HEAD'));
    culprit = parseBisectOutput(await git.bisect(current < 4 ? 'good' : 'bad')).culprit;
  }
  assert.equal(culprit, hashes[4]);
  assert.equal((await git.log({revision:culprit,limit:1}))[0].subject, 'version 4');
  await git.bisect('reset');
  assert.equal(await detect(), undefined);
  assert.equal(run('branch','--show-current'),'main');
});

test('bisect run executes the user test in each checkout and identifies the culprit after a skip', async t => {
  const {git, hashes} = await fixture(t);
  await git.bisect('start');
  await git.bisect('bad', hashes[7]);
  await git.bisect('good', hashes[0]);
  await git.bisect('skip', hashes[1]);
  await writeFile(join(git.repository, '.git', 'test version.cjs'),
    "process.exit(Number(require('node:fs').readFileSync('version')) < 5 ? 0 : 1)");
  const result = await git.bisect('run', 'node ".git/test version.cjs"');
  assert.equal(parseBisectOutput(result).culprit, hashes[5]);
  await git.bisect('reset');
});

test('culprit notification offers independent graph and reset actions after choosing a good tag', async t => {
  const {git, hashes, run, detect} = await fixture(t);
  run('tag', '--no-sign', 'known-good', hashes[6]);
  const events: string[] = [];
  let choice = 'Show Commit in Graph';
  const vscode = {
    workspace: {isTrusted:true},
    window: {
      showQuickPick(items: {hash: string; label: string}[]) {
        const tag = items.find(item => item.label.includes('known-good'));
        assert.equal(tag?.hash, hashes[6]);
        events.push('pick');
        return tag;
      },
      showInformationMessage(message: string, ...buttons: string[]) {
        assert.deepEqual(buttons, ['Show Commit in Graph','Reset Bisect']);
        assert.ok(message.includes(hashes[7]) && message.includes('version 7'));
        events.push('result');
        return choice;
      }
    }
  };
  const loader = Module as unknown as { _load: (...args:any[]) => any };
  const original = loader._load;
  let actions: typeof import('../src/bisectActions');
  try {
    loader._load = function(id, ...args) { return id === 'vscode' ? vscode : original.call(this,id,...args); };
    actions = require('../src/bisectActions');
  } finally { loader._load = original; }
  const repo = { rootUri: {fsPath:git.repository} } as GitRepository;
  const start = () => actions.runBisect(repo,'start',hashes[7],async () => {},async (selected, hash) => {
    assert.equal(selected,repo);
    assert.equal(hash,hashes[7]);
    events.push('selected');
    return true;
  });
  await start();
  assert.deepEqual(events,['pick','result','selected']);
  assert.equal((await detect())?.operation,'bisect');
  await git.bisect('reset');
  choice = 'Reset Bisect';
  await start();
  assert.deepEqual(events,['pick','result','selected','pick','result']);
  assert.equal(await detect(),undefined);
  assert.equal(run('branch','--show-current'),'main');
});

test('bisect accepts literal arguments and rejects option and shell injection', () => {
  assert.deepEqual(bisectCommand('npm test -- "two words"'), ['npm', 'test', '--', 'two words']);
  for (const command of ['--help', 'sh -c "echo test"', 'cmd.exe /c dir', 'npm test; exit 0', 'echo $(pwd)', 'test | cat', 'a\nb', 'npm "test']) {
    assert.throws(() => bisectCommand(command), /program and arguments/);
  }
});

test('bisect graph excludes good ancestors and keeps skipped suspects in the log', async t => {
  const {git, hashes} = await fixture(t);
  await git.bisect('start');
  await git.bisect('bad', hashes[7]);
  await git.bisect('good', hashes[1]);
  const skipped = await git.revision('HEAD');
  await git.bisect('skip');
  const {marks} = await git.bisectState();
  assert.equal(marks.get(skipped), 'skip');
  const {suspects, banner} = await bisectGraph(git, marks, new AbortController().signal);
  assert.deepEqual(suspects, new Set(hashes.slice(2)));
  assert.equal(banner.head, await git.revision('HEAD'));
  assert.deepEqual(banner.tested.at(-1), { status: 'skip', hash: skipped });
});
