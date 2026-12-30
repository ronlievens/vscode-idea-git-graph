import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { sortedChanges, ChangeRow, ChangeSort, changeRows, changePaths, compareChangePaths } from '../src/changesPlus';
import { bulkArguments, GitService } from '../src/gitService';
import { defaults } from '../src/commitOptions';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'changes-plus-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const run = (...args: string[]) => execFileSync('git', args, {cwd:root,encoding:'utf8'}).trim();
  run('init','-q');
  run('config','user.name','Test');
  run('config','user.email','test@example.com');
  run('config','commit.gpgsign','false');
  const write = (name:string, value:string) => writeFile(join(root,name),value);
  return {root, run, write, git:new GitService(root)};
}

test('partially staged files have independent index and worktree rows', () => {
  const rows = changeRows([
    {path:'file', index:'A', workingTree:'M'},
    {path:'new', index:'?', workingTree:'?'},
    {path:'conflict', index:'U', workingTree:'U'}
  ]);
  assert.deepEqual(rows.map(row => [row.status,row.staged]), [['A',true],['M',false],['?',false],['U',false]]);
});

test('Publish Branch respects the configured push remote and sets the upstream', async t => {
  const {root, run, git} = await fixture(t);
  run('checkout', '-qb', 'topic');
  run('commit', '--allow-empty', '-qm', 'initial');
  for (const name of ['origin', 'fork']) {
    const path = join(root, '.git', name + '.git');
    run('init', '-q', '--bare', path);
    run('remote', 'add', name, path);
  }
  run('config', 'remote.pushDefault', 'fork');
  const noPrompt = async () => assert.fail('Unexpected remote picker');
  await git.publishBranch('topic', noPrompt);
  assert.equal(run('rev-parse', '--abbrev-ref', '@{u}'), 'fork/topic');
  assert.equal(run('rev-parse', '@{u}'), run('rev-parse', 'HEAD'));
  await assert.rejects(git.publishBranch('topic', noPrompt), /upstream changed/);
});

test('selection commits full checked files and ignores unchecked staged TODOs without losing partial staging', async t => {
  const {run,write,git} = await fixture(t);
  await write('keep','base');
  await write('take','base');
  run('add','.');
  run('commit','-qm','base');
  await write('keep','TODO staged only');
  await write('take','first');
  run('add','.');
  await write('keep','unrelated worktree edits');
  await write('take','FIXME selected');
  await write('new [1]','new file');
  const rows = changeRows(await git.status()).filter(row => row.path !== 'keep');
  const paths = changePaths(rows);
  const check = async (index:GitService) => {
    assert.deepEqual(await index.stagedFiles(), ['new [1]','take']);
    const todos = await index.stagedTodos();
    assert.equal(todos.count, 1);
    assert.ok(todos.preview.includes('+FIXME selected'));
    return true;
  };
  const before = await git.stagedTree();
  assert.equal(await git.commitSelection(paths, 'skip', defaults, async index => {
    await check(index);
    return false;
  }), false);
  assert.equal(await git.stagedTree(),before);
  await git.commitSelection(paths,'accepted',{...defaults, signoff:true, author:'A Person <a@example.com>'},check);
  assert.equal(run('show','HEAD:take'),'FIXME selected');
  assert.equal(run('show','HEAD:keep'),'base');
  assert.equal(run('show',':keep'),'TODO staged only');
  assert.equal(run('log','-1','--format=%an'),'A Person');
  assert.match(run('log','-1','--format=%B'),/Signed-off-by: Test/);
  assert.equal(run('status','--porcelain'),'MM keep');
});

test('first commit and selected renames and deletions leave other additions staged', async t => {
  const {root,run,write,git} = await fixture(t);
  const approve = async () => true;
  await write('old','rename me');
  await write('remove','delete me');
  await write('leave','staged');
  run('add','leave');
  await git.commitSelection(['old','remove'],'initial',defaults,approve);
  assert.deepEqual(await git.stagedFiles(),['leave']);
  run('mv','old','new name');
  await unlink(join(root,'remove'));
  const rows = changeRows(await git.status()).filter(row => row.path !== 'leave');
  assert.deepEqual(changePaths(rows).sort(), ['new name','old','remove']);
  await git.commitSelection(changePaths(rows),'changes',defaults,approve);
  assert.equal(run('ls-tree','-r','--name-only','HEAD'),'new name');
  assert.equal(run('status','--porcelain'),'A  leave');
});

test('selection rejects concurrent index updates and empty selections', async t => {
  const {run,write,git} = await fixture(t);
  await write('file','change');
  await write('other','unrelated');
  await assert.rejects(git.commitSelection([], 'empty', defaults, async () => true));
  await assert.rejects(git.commitSelection(['file'],'race',defaults,async () => {
    run('add','other');
    return true;
  }), /index changed/);
  assert.deepEqual(await git.stagedFiles(), ['other']);
});

test('recreated files remain separate from staged deletions', () => {
  const rows = changeRows([{path:'old',index:'D',workingTree:' '},{path:'old',index:'?',workingTree:'?'}]);
  assert.deepEqual(rows.map(row => [row.status,row.staged]), [['D',true],['?',false]]);
});

test('committing the index leaves partial edits on disk', async t => {
  const {run,write,git} = await fixture(t);
  await write('file','staged');
  run('add','file');
  await write('file','unstaged');
  await git.commitSelection(['file'],'partial',defaults,async () => true,true);
  assert.equal(run('show','HEAD:file'),'staged');
  assert.match(run('diff'),/\+unstaged/);
});


test('bulk commands keep folder paths literal and separate from options', () => {
  assert.deepEqual(bulkArguments('stage', ''), ['add', '-A']);
  assert.deepEqual(bulkArguments('unstage', ''), ['reset', 'HEAD', '--']);
  assert.deepEqual(bulkArguments('discard', ''), ['checkout', '--', '.']);
  const folder = '--odd name/[src]';
  assert.deepEqual(bulkArguments('stage', folder), ['add', '--', folder]);
  assert.deepEqual(bulkArguments('unstage', folder), ['reset', 'HEAD', '--', folder]);
  assert.deepEqual(bulkArguments('discard', folder), ['checkout', '--', folder]);
  for (const path of ['.', '../other', '/tmp', 'src/../other', 'a\0b'])
    assert.throws(() => bulkArguments('discard', path), /Invalid folder/);
});

test('bulk operations respect folder boundaries and preserve the index on discard', async t => {
  const {root, git, run, write} = await fixture(t);
  await mkdir(join(root, '-src'));
  await write('-src/file', 'base');
  await write('outside', 'base');
  await git.bulkChanges('stage', '');
  await git.bulkChanges('unstage', '-src');
  assert.deepEqual(await git.stagedFiles(), ['outside']);
  await git.bulkChanges('stage', '-src');
  run('commit','-qm','base');
  await write('-src/file', 'staged');
  await write('outside', 'other');
  await git.bulkChanges('stage', '-src');
  assert.deepEqual(await git.stagedFiles(), ['-src/file']);
  await write('-src/file', 'unstaged');
  await git.bulkChanges('discard', '-src');
  assert.equal(await readFile(join(root,'-src/file'),'utf8'), 'staged');
  assert.equal(await readFile(join(root,'outside'),'utf8'), 'other');
  await git.bulkChanges('unstage', '');
  assert.deepEqual(await git.stagedFiles(), []);
  await git.bulkChanges('discard', '');
  assert.equal(run('status','--porcelain'), '');
});

test('Changes Plus orders folders first at every depth', () => {
  const paths = ['package.json', 'test/Z.js', 'test/contextMenus.test.js', 'test/util/z.js', 'Alpha/a.js'];
  const rows = paths.map(path => ({ path, staged: false, status: 'M' as const }));
  assert.deepEqual(rows.sort(compareChangePaths).map(row => row.path),
    ['Alpha/a.js', 'test/util/z.js', 'test/contextMenus.test.js', 'test/Z.js', 'package.json']);
});

for (const tree of [false, true]) test('Changes Plus deterministic sorting in ' + (tree ? 'tree' : 'list'), () => {
  const rows: ChangeRow[] = ['a','b/z','b/c','b/a','b/e','b/d'].map((path,i) =>
    ({path, staged:false, status: ('?MDURA'[i] as ChangeRow['status'])}));
  const order = (mode: ChangeSort) => sortedChanges(rows, mode, tree).map(row => row.path);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(order('Path'), tree ? ['b/a','b/c','b/d','b/e','b/z','a'] : ['a','b/a','b/c','b/d','b/e','b/z']);
    assert.deepEqual(order('Name'), [...(tree ? ['b/a','a'] : ['a','b/a']),'b/c','b/d','b/e','b/z']);
    assert.deepEqual(order('Status'), ['b/a','b/z','b/d','b/c','b/e','a']);
    rows.reverse();
  }
});
