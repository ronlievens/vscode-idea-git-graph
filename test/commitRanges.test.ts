import test from 'node:test';
import assert from 'node:assert/strict';
import type { Range } from 'vscode';
import { decision, intersects, onDisk, selectedLines } from '../src/commitRanges';
import { trackEdits } from '../src/commitRanges';

test('selected destination lines exclude deletion-only hunks and retain unusual rename paths', () => {
  const ranges = selectedLines(':100644 100644 aaa bbb R090\0old\0new\nname\0\0diff --git a/old b/new\n' +
    '@@ -1 +1,0 @@\n-x\n@@ -4 +3,2 @@\n@@ -9 +9 @@\n');
  assert.deepEqual(ranges.get('new\nname'), [{start:2,end:4},{start:8,end:9}]);
});

test('diagnostics intersect only selected lines, respecting exclusive end columns and points', () => {
  const hit = (start:number,end=start,character=0) => intersects({
    start:{line:start,character:0}, end:{line:end,character}
  } as Range,[{start:2,end:4},{start:7,end:8}]);
  assert.equal(hit(1,2),false);
  assert.equal(hit(1,2,1),true);
  assert.equal(hit(3),true);
  assert.equal(hit(4,7),false);
  assert.equal(hit(7),true);
  assert.equal(hit(8),false);
});

test('unstaged insertion, replacement and deletion never introduce extra checked lines', () => {
  assert.deepEqual(onDisk([{start:1,end:7}], '@@ -2,0 +3 @@\n@@ -4 +5,2 @@\n@@ -6 +7,0 @@\n'),
    [{start:1,end:2},{start:3,end:4},{start:6,end:7},{start:7,end:8}]);
});

test('only warnings can be overridden and blocking findings always win', () => {
  assert.equal(decision([]),'pass');
  assert.equal(decision(['off']),'pass');
  assert.equal(decision(['warn','off']),'warn');
  assert.equal(decision(['warn','block']),'block');
  assert.equal(decision(['block','warn']),'block');
});


test('overlap follows inserted lines and detects a later deletion', () => {
  const moved = trackEdits([{start:2,end:3}], '@@ -0,0 +1,2 @@');
  assert.equal(moved.overlap,false);
  assert.equal(trackEdits(moved.lines,'@@ -5 +4,0 @@').overlap,true);
  assert.equal(trackEdits(moved.lines,'@@ -4 +4 @@').overlap,false);
});
