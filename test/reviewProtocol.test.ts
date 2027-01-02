import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportReviewPayload, importReviewPayload, findDelegatedReviewProvider } from '../src/reviewProtocol';

test('review payload export and import is deterministic and deduplicated', () => {
  const threads = [{ id:'b', file:'z.ts', line:4, commitOid:'abc', author:'Ada', body:'note', resolved:false }];
  const payload = exportReviewPayload(threads);
  assert.equal(payload.schemaVersion, 1);
  assert.equal(JSON.parse(JSON.stringify(importReviewPayload(payload, [threads[0]]))).length, 1);
  assert.ok(findDelegatedReviewProvider([]).provider === undefined);
});
