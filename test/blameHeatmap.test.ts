import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heatBucket, branchHeatBucket } from '../src/blame';

test('heat buckets guard identical timestamps and branch boundaries', () => {
  assert.equal(heatBucket(100, 100, 100), 4);
  assert.equal(heatBucket(50, 0, 100), 2);
  assert.equal(heatBucket(-100, 0, 100), 0);
  assert.equal(heatBucket(200, 0, 100), 4);
});

test('branch mode normalizes relative to the branch fork and HEAD', () => {
  assert.equal(branchHeatBucket(150, 100, 200), 2);
  assert.equal(branchHeatBucket(200, 100, 200), 4);
  assert.equal(branchHeatBucket(100, 100, 100), 4);
});
