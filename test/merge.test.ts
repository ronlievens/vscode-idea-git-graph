import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/gitService';
import { mergeStages, historyStack } from '../src/merge';

test('adjacent independent changes remain separate and identical edits initialize the result', () => {
  const pieces = mergeStages('a\nb\nc\nd\n', 'A\nb\nc\nD\n', 'a\nB\nc\nD\n');
  assert.deepEqual(pieces.map(p => p.kind), ['left', 'right', 'same', 'both']);
  assert.equal(pieces.map(p => p.result).join(''), 'a\nb\nc\nD\n');
});

test('overlapping replacements are one conflict with word-level highlights', () => {
  const [p] = mergeStages('hello world\n', 'hello local\n', 'hello incoming\n');
  assert.equal(p.kind, 'conflict');
  assert.equal(p.result, 'hello world\n');
  assert.deepEqual(p.leftWords.filter(w => w[1]), [['local', true]]);
  assert.deepEqual(p.rightWords.filter(w => w[1]), [['incoming', true]]);
});

test('insertions at the same point conflict and deletions preserve final newline semantics', () => {
  const pieces = mergeStages('a\nb\nc', 'x\na\nb\n', 'y\na\nb\nc');
  assert.deepEqual(pieces.map(p => p.kind), ['conflict', 'same', 'left']);
  assert.equal(pieces[2].left, '');
  assert.equal(mergeStages('a', null, 'changed')[0].kind, 'conflict');
});

test('AA reads real index blobs without a base, including literal pathspec characters', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'idea-merge-'));
  ctx.after(() => rm(cwd, { recursive:true, force:true }));
  const run = (args: string[], input = '') => execFileSync('git', args, {cwd, input}).toString().trim();
  run(['init','-q']);
  const path = 'file [1]';
  const entry = (stage: number, value: string) =>
    '100644 ' + run(['hash-object','-w','--stdin'], value) + ' ' + stage + '\t' + path + '\n';
  run(['update-index','--index-info'], entry(2, 'left\n') + entry(3, 'right'));
  const git = new GitService(cwd);
  const { base, left, right } = await git.mergeStages(path);
  assert.deepEqual([base,left,right], [null,'left\n','right']);
  assert.equal(mergeStages(base,left,right)[0].kind, 'conflict');
  assert.equal(mergeStages(base,left,left)[0].kind, 'both');
  run(['update-index','--index-info'], entry(1, 'ancestor\n'));
  assert.equal((await git.mergeStages(path)).base, 'ancestor\n');
  run(['update-index','--index-info'], entry(1, 'ø\n') + entry(2, '') + entry(3, '終'));
  const stages = await git.mergeStages(path);
  assert.deepEqual([stages.base, stages.left, stages.right], ['ø\n', '', '終']);
  run(['update-index','--index-info'], entry(2, 'a\0b'));
  await assert.rejects(git.mergeStages(path), /UTF-8/);
});

test('named undo and redo handle boundaries and discard divergent future edits', () => {
  const history = historyStack('base');
  history.undo();
  history.push('Accept Yours','left');
  history.push('Edit Result','custom');
  history.undo();
  assert.equal(history.value, 'left');
  assert.equal(history.undoName, 'Accept Yours');
  assert.equal(history.redoName, 'Edit Result');
  history.redo();
  history.redo();
  assert.equal(history.value, 'custom');
  history.undo();
  history.push('Restore', 'base');
  assert.equal(history.redoName, undefined);
  history.redo();
  assert.equal(history.value, 'base');
});

test('dashboard guards stale worktree edits, warns on markers and stages only the selected result', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'idea-merge-panel-'));
  ctx.after(() => rm(cwd, { recursive:true, force:true }));
  const run = (args: string[], input = '') => execFileSync('git', args, {cwd, input}).toString();
  run(['init','-q']);
  const name = 'conflict.txt';
  const entries = ['base','left','right'].map((value, i) =>
    '100644 ' + run(['hash-object','-w','--stdin'], value).trim() + ' ' + (i+1) + '\t' + name + '\n');
  run(['update-index','--index-info'], entries.join(''));
  const { writeFile, readFile } = await import('node:fs/promises');
  const path = join(cwd, name);
  await writeFile(path, 'before');
  const messages: any[] = [], errors: string[] = [];
  let receive!: (message: object) => Promise<void>;
  let warnings = 0, refreshed = 0;
  const webview = {
    html: '', cspSource: 'test',
    onDidReceiveMessage(handler: typeof receive) { receive = handler; return { dispose() { } }; },
    postMessage(data: object) { messages.push(data); }
  };
  const vscode = {
    ViewColumn: { Active: 1 }, workspace: { isTrusted: true, textDocuments: [] },
    window: {
      createWebviewPanel: () => ({ webview, onDidDispose() { } }),
      showWarningMessage() { warnings++; },
      showErrorMessage(message: string) { errors.push(message); }
    }
  };
  const loader = require('node:module');
  const original = loader._load;
  let panel: typeof import('../src/mergePanel');
  try {
    loader._load = function(id: string, ...args: unknown[]) {
      return id === 'vscode' ? vscode : original.call(this, id, ...args);
    };
    panel = require('../src/mergePanel');
  } finally { loader._load = original; }
  await panel.openMergePanel(new GitService(cwd), { label:'Conflicts', conflicts:[name] }, async () => { refreshed++; }, name);
  await receive({ type:'ready' });
  assert.equal(messages.find(m => m.type === 'file').pieces[0].kind, 'conflict');
  await receive({ type: 'save', name, pending: false, remove: false, text: '<<<<<<< unresolved' });
  assert.equal(warnings, 1);
  await writeFile(path, 'external');
  const save = { type: 'save', name, pending: false, remove: false, text: 'resolved\n' };
  await receive(save);
  assert.match(errors[0], /changed/);
  assert.equal(await readFile(path, 'utf8'), 'external');
  await receive({ type:'open', name });
  await receive(save);
  assert.equal(run(['show', ':' + name]), save.text);
  assert.equal(run(['ls-files','-u']), '');
  assert.equal(refreshed, 1);
  assert.equal(messages.filter(m => m.type === 'status').pop().files[0].unresolved, false);
});

test('one overlapping edit joins multiple hunks without absorbing a distant safe change', () => {
  const pieces = mergeStages('a\nb\nc\nd\ne\n', 'A\nb\nC\nd\ne\n', 'replacement\nd\nE\n');
  assert.deepEqual(pieces.map(p => p.kind), ['conflict', 'same', 'right']);
  assert.equal(pieces[0].result, 'a\nb\nc\n');
  assert.equal(pieces[0].left, 'A\nb\nC\n');
  assert.equal(pieces[0].right, 'replacement\n');
});
