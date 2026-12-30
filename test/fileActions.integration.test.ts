import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import Module from 'node:module';
import { GitService } from '../src/gitService';
import { createFileActions, FileAction } from '../src/fileActions';

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'file-actions-integration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'file.txt'), 'old\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'file.txt'), 'new\n');
  git('add', '.');
  git('commit', '-qm', 'change');
  const hash = git('rev-parse', 'HEAD');
  const commands: any[][] = [], opened: any[] = [], written: any[] = [], copied: string[] = [];
  let confirm: () => Promise<boolean> = async () => false;
  let save = false, refreshes = 0;
  const documents: { isDirty: boolean; uri: { scheme: string; fsPath: string } }[] = [];
  const vscode = {
    Uri: { from: (uri: object) => uri, file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
    env: { clipboard: { writeText: async (text: string) => { copied.push(text); } } },
    commands: { executeCommand: async (...args: any[]) => { commands.push(args); } },
    workspace: { textDocuments: documents, fs: { writeFile: async (...args: any[]) => { written.push(args); } } },
    window: {
      showTextDocument: async (uri: any) => { opened.push(uri); },
      showSaveDialog: async () => save ? { path: 'output.patch' } : undefined,
      showQuickPick: async () => undefined,
      showWarningMessage: async (_message: string, _options: object, action: string) => await confirm() ? action : undefined,
    },
  };
  const loader = Module as unknown as { _load: (...args: any[]) => any };
  const original = loader._load;
  let actions: ReturnType<typeof createFileActions>;
  try {
    loader._load = function (id: string, ...args: any[]) { return id === 'vscode' ? vscode : original.call(this, id, ...args); };
    actions = createFileActions(new GitService(dir), async () => { refreshes++; });
  } finally { loader._load = original; }
  const request = (type: FileAction) => ({ type, hash, paths: ['file.txt'] });
  return { dir, git, base, hash, actions, request, commands, opened, written, copied, documents,
    setConfirm: (fn: () => Promise<boolean>) => { confirm = fn; },
    setSave: (value: boolean) => { save = value; }, getRefreshes: () => refreshes };
}

test('view actions use the correct revisions, local URI, and reject invalid selections', async t => {
  const f = await fixture(t);
  const revision = (uri: any) => JSON.parse(uri.query).revision;
  await f.actions.run(f.request('diff'));
  assert.equal(f.commands[0][0], 'vscode.diff');
  assert.equal(revision(f.commands[0][1]), f.base);
  assert.equal(revision(f.commands[0][2]), f.hash);
  await f.actions.run(f.request('diffNewTab'));
  assert.equal(f.commands[1][0], 'vscode.diff');
  assert.deepEqual(f.commands[1][4], { preview: false });
  await f.actions.run(f.request('diffLocal'));
  assert.equal(revision(f.commands[2][1]), f.hash);
  assert.equal(f.commands[2][2].fsPath, await realpath(join(f.dir, 'file.txt')));
  await f.actions.run(f.request('compareBeforeLocal'));
  assert.equal(revision(f.commands[3][1]), f.base);
  await f.actions.run(f.request('showChangesToParents'));
  assert.equal(revision(f.commands[4][1]), f.base);
  await f.actions.run(f.request('before'));
  await f.actions.run(f.request('openRevision'));
  await f.actions.run(f.request('edit'));
  assert.equal(revision(f.opened[0]), f.base);
  assert.equal(revision(f.opened[1]), f.hash);
  assert.equal(f.opened[2].fsPath, await realpath(join(f.dir, 'file.txt')));
  await f.actions.run(f.request('copyPath'));
  assert.deepEqual(f.copied, ['file.txt']);
  await assert.rejects(f.actions.run({ ...f.request('diff'), paths: ['missing'] }), /not part/);
  await assert.rejects(f.actions.run({ ...f.request('diff'), paths: ['file.txt', 'file.txt'] }), /Duplicate/);
  await assert.rejects(f.actions.run({ ...f.request('diff'), hash: '--bad' }), /Invalid revision/);
  await assert.rejects(f.actions.run({ ...f.request('diff'), type: 'unknown' as FileAction }), /Unsupported/);
  await unlink(join(f.dir, 'file.txt'));
  await f.actions.run(f.request('diffLocal'));
  assert.equal(revision(f.commands[5][2]), '');
  await assert.rejects(f.actions.run(f.request('edit')), /ENOENT/);
});

test('patch export supports cancellation, content and rejects root commits', async t => {
  const f = await fixture(t);
  assert.equal(await f.actions.run(f.request('patch')), false);
  assert.equal(f.written.length, 0);
  f.setSave(true);
  assert.equal(await f.actions.run(f.request('patch')), true);
  assert.match(f.written[0][1].toString(), /-old\n\+new/);
  await assert.rejects(f.actions.run({ ...f.request('patch'), hash: f.base }), /root commit/);
});

test('restore rejects dirty or unsafe files, cancellation and HEAD changes', async t => {
  const f = await fixture(t);
  const request = f.request('getFromRevision');
  assert.equal(await f.actions.run(request), false);
  assert.equal(f.getRefreshes(), 0);
  f.documents.push({ isDirty: true, uri: { scheme: 'file', fsPath: join(f.dir, 'file.txt') } });
  await assert.rejects(f.actions.run(request), /unsaved files/);
  f.documents.length = 0;
  await writeFile(join(f.dir, 'untracked'), 'dirty');
  await assert.rejects(f.actions.run(request), /clean working tree/);
  await unlink(join(f.dir, 'untracked'));
  f.setConfirm(async () => { f.git('commit', '--allow-empty', '-qm', 'move HEAD'); return true; });
  await assert.rejects(f.actions.run(request), /HEAD changed/);
  assert.equal(f.getRefreshes(), 0);
  await writeFile(join(f.dir, 'file.txt'), 'latest\n');
  f.git('add', 'file.txt');
  f.git('commit', '-qm', 'latest');
  f.setConfirm(async () => true);
  assert.equal(await f.actions.run(request), true);
  assert.equal(f.getRefreshes(), 1);
  assert.equal(await readFile(join(f.dir, 'file.txt'), 'utf8'), 'new\n');
  assert.equal(f.git('show', ':file.txt'), 'latest');
  await unlink(join(f.dir, 'file.txt'));
  await symlink(tmpdir(), join(f.dir, 'file.txt'));
  await assert.rejects(f.actions.run(f.request('edit')), /Invalid path/);
});