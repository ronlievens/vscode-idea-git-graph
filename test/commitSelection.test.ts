import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstParentScan } from '../src/commitSelection';
import { selectionDiff } from '../src/commitSelection';
import { GitService } from '../src/gitService';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('first-parent validation exits inside a chunk before unrelated merge or root', () => {
  const scan = firstParentScan(['c', 'b']);
  assert.equal(scan.consume('a b\nb '), false);
  assert.equal(scan.consume('c\nc d\nd e f\ne\n'), true);
  assert.deepEqual(scan.result(true), {hits:['b','c'], count:3, parent:'d'});
});

test('first-parent validation rejects intervening merges, roots, gaps and missing selections', () => {
  for (const [input, reason] of [['a b\nb c d\n',/merge/i], ['a c\nc\n',/root/i],
    ['a b\nb c\nc d\n',/consecutive/i], ['a b\nb\n',/history/i]] as const) {
    const scan = firstParentScan(['a','c']);
    scan.consume(input);
    assert.throws(() => scan.result(true),reason);
  }
});


test('range includes root, reports repeated edits and omits unselected patches', async ctx => {
  const cwd = await mkdtemp(join(tmpdir(), 'range-'));
  ctx.after(() => rm(cwd, {recursive:true, force:true}));
  const run = (...args: string[]) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.com',...args],{cwd}).toString().trim();
  run('init','-q');
  const hashes = [];
  for (const [file, text] of [['a','one'], ['a','two'], ['b','three']]) {
    await writeFile(join(cwd,file), text);
    run('add',file);
    run('commit','--no-gpg-sign','-qm',text);
    hashes.unshift(run('rev-parse','HEAD'));
  }
  const {signal} = new AbortController();
  const all = await selectionDiff(cwd, hashes, signal);
  assert.deepEqual(all.overlaps,['a']);
  assert.deepEqual(all.files.map(f => f.path), ['a','b']);
  assert.match(all.patch,/\+two/);
  assert.doesNotMatch(all.patch,/\+one/);
  const sparse = await selectionDiff(cwd,[hashes[0],hashes[2]],signal);
  assert.match(sparse.patch,/\+one/);
  assert.doesNotMatch(sparse.patch,/\+two/);
  const graph = new GitService(cwd);
  assert.deepEqual((await graph.log({simplified:true})).map(c => c.hash), [hashes[0], hashes[2]]);
  run('tag','--no-sign','kept',hashes[1]);
  assert.equal((await graph.log({simplified:true})).length,3);
});
