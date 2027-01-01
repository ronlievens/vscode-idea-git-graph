import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/gitService';
import { parseChanges, resolveChange, loadMerge } from '../src/threeWay';
import { readFileSync } from 'node:fs';
test('dashboard opens current conflicts internally and offers the native editor explicitly', async ctx => {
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
  const opened: string[][] = [];
  const webview = {
    html: '', cspSource: 'test',
    onDidReceiveMessage(handler: typeof receive) { receive = handler; return { dispose() { } }; },
    postMessage(data: object) { messages.push(data); }
  };
  const selections: [string, number][] = [];
  const vscode = {
    Range: class { constructor(public line: number) {} },
    ViewColumn: { Active: 1 }, workspace: { isTrusted: true, textDocuments: [] },
    Uri: { file: (file: string) => file },
    commands: { executeCommand: (...args: string[]) => opened.push(args) },
    window: {
      showTextDocument(file: string, options: { selection: { line: number } }) {
        selections.push([file, options.selection.line]);
      },
      createWebviewPanel: () => ({ webview, onDidDispose() { } }),
      showWarningMessage: () => 'Apply & Stage',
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
  await panel.openMergePanel(new GitService(cwd), { label:'Conflicts', conflicts:[name] }, async () => {}, name);
  await receive({ type:'ready' });
  assert.deepEqual(opened, []);
  const transfer = messages.find(m => m.type === 'merge');
  assert.ok(transfer, errors.join());
  assert.equal(transfer.model, undefined);
  await receive({ type: 'chunk', id: transfer.id, offset: 0 });
  const merge = JSON.parse(messages.find(m => m.type === 'chunk').data).model;
  assert.ok(merge, errors.join());
  assert.match(webview.html, /Resolve Simple Conflicts/);
  assert.deepEqual([merge.base, merge.yours, merge.theirs], ['base', 'left', 'right']);
  assert.equal(merge.hunks.length, 1);
  await receive({ type: 'native', name });
  assert.deepEqual(opened, [['git.openMergeEditor', path]]);
  assert.ok(messages.some(m => m.type === 'status' && m.files[0].unresolved));
  await receive({ type: 'open', name: '../outside' });
  await receive({ type: 'open', name: 'other.txt' });
  run(['add', '--', name]);
  await receive({ type: 'open', name });
  assert.equal(opened.length, 1);
  assert.equal(messages.filter(m => m.type === 'status').at(-1).files[0].unresolved, false);
  assert.equal(await readFile(path, 'utf8'), 'before');
  assert.deepEqual(errors, []);
  const second = join(cwd, 'second.txt');
  const block = '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> branch\n';
  await writeFile(path, block.repeat(2));
  await writeFile(second, block);
  run(['update-index', '--index-info'], entries.join('') + entries.join('').split(name).join('second.txt'));
  for (const type of ['next', 'next', 'next', 'next', 'previous']) await receive({ type });
  assert.deepEqual(selections, [[path, 0], [path, 5], [second, 0], [path, 0], [second, 0]]);
  assert.deepEqual(errors, []);
  await receive({ type: 'open', name });
  await writeFile(path, 'external edit');
  await receive({ type: 'stage', name, result: 'stale' });
  assert.match(errors.pop()!, /working copy changed/);
  assert.equal(await readFile(path, 'utf8'), 'external edit');
  await receive({ type: 'open', name });
  await receive({ type: 'stage', name, result: 'combined' });
  assert.deepEqual(errors, []);
  assert.equal(run(['show', ':' + name]), 'combined');
  for (const missing of [0, 1, 2]) {
    run(['update-index', '--force-remove', '--', name]);
    run(['update-index', '--index-info'], entries.filter((_, i) => i !== missing).join(''));
    const { model } = await loadMerge(cwd, name, new AbortController().signal);
    assert.equal(model.deleted, ['', 'Yours', 'Theirs'][missing]);
    assert.equal(model.hunks.length, 1);
  }
});

test('three-way ranges and Apply Non-Conflicting preserve independent additions', () => {
  const hunks = parseChanges(['a\nb\n', 'x\na\nb\n', 'a\nb\ny\n'], ['@@ -0,0 +1 @@', '@@ -2,0 +3 @@']);
  assert.deepEqual(hunks.map(h => [h.start, resolveChange(h, false)]), [[0, 'x\n'], [4, 'y\n']]);
});

test('Magic Resolve handles whitespace, identical edits and independent additions conservatively', () => {
  const h = { start: 0, end: 1, left: 0, right: 0, base: 'a', yours: 'a b\r\n', theirs: 'ab\n' };
  assert.equal(resolveChange(h, false), undefined);
  assert.equal(resolveChange(h, true), h.yours);
  assert.equal(resolveChange({ ...h, theirs: h.yours }, true), h.yours);
  assert.equal(resolveChange({ ...h, yours: 'xa', theirs: 'ay' }, true), 'xay');
  assert.equal(resolveChange({ ...h, yours: 'x', theirs: 'y' }, true), undefined);
});

test('merge styles use only theme colors', () => {
  const css = readFileSync('src/mergePanel.ts', 'utf8').split('const styles = `')[1].split('`')[0];
  assert.doesNotMatch(css, /#[\da-f]{3,8}\b|(?:rgb|hsl)a?\(/i);
  for (const [, value] of css.matchAll(/(?:color|background|border(?:-bottom)?|outline):([^;}]+)/g))
    assert.match(value, /var\(--vscode-|^(?:0|transparent)$/);
});

test('large merge stores only changed ranges after 12k common lines', () => {
  const prefix = 'same\n'.repeat(12000);
  const patch = '@@ -12001 +12001 @@';
  const hunks = parseChanges(['base', 'left', 'right'].map(s => prefix + s), [patch, patch]);
  assert.deepEqual(hunks, [{ start: prefix.length, end: prefix.length + 4, left: prefix.length,
    right: prefix.length, base: 'base', yours: 'left', theirs: 'right' }]);
});

test('Resolve Simple Conflicts accepts only one-sided edits, including deletion', () => {
  const hunks = parseChanges(['a\nb\nc\n', 'b\nleft\n', 'a\nB\nright\n'],
    ['@@ -1 +0,0 @@\n@@ -3 +2 @@', '@@ -2,2 +2,2 @@']);
  assert.deepEqual(hunks.map(h => resolveChange(h, 'simple')), ['', undefined]);
  const h = hunks[0];
  assert.equal(resolveChange({ ...h, yours: h.base, theirs: 'new' }, 'simple'), 'new');
  assert.equal(resolveChange({ ...h, yours: 'same', theirs: 'same' }, 'simple'), undefined);
});

test('TextMate spans use inherited theme colors, UTF-16 offsets and independent multiline states', async ctx => {
  const { tokenizeMerge } = await import('../src/mergeTokens');
  const { writeFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'merge-tokens-'));
  ctx.after(() => rm(dir, { recursive: true, force: true }));
  const grammar = join(dir, 'grammar.json');
  const theme = join(dir, 'theme.json');
  await writeFile(grammar, JSON.stringify({ scopeName: 'source.test', patterns: [
    { begin: '<', end: '>', name: 'comment.block' }, { match: 'let', name: 'keyword' }
  ] }));
  await writeFile(join(dir, 'parent.json'), JSON.stringify({ tokenColors: [
    { scope: 'comment', settings: { foreground: '#123456' } }
  ] }));
  await writeFile(theme, JSON.stringify({ include: './parent.json', tokenColors: [
    { scope: 'keyword', settings: { foreground: '#ABCDEF' } }
  ] }));
  const { colors, spans } = await tokenizeMerge(['<a\nb', '😀 let', 'let'], 'source.test',
    new Map([['source.test', grammar]]), theme);
  const comment = colors.indexOf('#123456'), keyword = colors.indexOf('#ABCDEF');
  assert.deepEqual(spans, [[0, 2, comment, 3, 4, comment], [3, 6, keyword], [0, 3, keyword]]);
});

test('viewport and overscan precede background work and cancellation stops it', async () => {
  const { visitMergeLines } = await import('../src/mergeTokens');
  const controller = new AbortController();
  const order: number[] = [];
  await assert.rejects(visitMergeLines(Array(100).fill('x'), (_, i) => {
    order.push(i);
    if (i === 50) setImmediate(() => controller.abort());
  }, controller.signal, [50, 51]), { name: 'AbortError' });
  assert.deepEqual(order, [47, 48, 49, 50, 51, 52, 53, 54]);
});

test('large merge viewport processes visible lines before cancellation', async () => {
  const { visitMergeLines } = await import('../src/mergeTokens');
  const controller = new AbortController();
  const visited: number[] = [];
  await assert.rejects(visitMergeLines(Array(50000).fill('const x = 1'), (_, index) => {
    visited.push(index);
    if (index === 25003) controller.abort();
  }, controller.signal, [25000,25001]), {name:'AbortError'});
  assert.deepEqual(visited, [24997,24998,24999,25000,25001,25002,25003]);
});
