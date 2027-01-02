import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeTextChunk } from '../src/threeWay';

test('merge text chunks expose a cursor for large conflict files', () => {
  const text = Array.from({ length: 2501 }, (_, index) => `line ${index}`).join('\n');
  const first = mergeTextChunk(text, 0, 2000);

  assert.equal(first.lines, 2000);
  assert.equal(first.hasMoreChunks, true);
  assert.equal(first.nextOffset, first.text.length);

  const second = mergeTextChunk(text, first.nextOffset, 2000);
  assert.equal(second.lines, 501);
  assert.equal(second.hasMoreChunks, false);
});

test('merge text chunking rejects invalid offsets', () => {
  assert.throws(() => mergeTextChunk('text', -1), /Invalid chunk offset/);
  assert.throws(() => mergeTextChunk('text', Number.NaN), /Invalid chunk offset/);
});
