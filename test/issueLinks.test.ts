import { test } from 'node:test';
import assert from 'node:assert/strict';
import { issueLinks } from '../src/blame';

test('issue links support regex templates and reject unsafe URLs', () => {
  const links = issueLinks(
    'Fixes ABC-12 and ABC-34',
    [
      { pattern: '([A-Z]+-\\d+)', url: 'https://tracker.local/$1' },
      { pattern: 'ABC-(\\d+)', url: 'javascript:alert($1)' },
      { prefix: 'BUG-', url: 'https://tracker.local/<num>' }
    ] as any
  );
  assert.equal(links.filter(part => part.url).length, 2);
  assert.ok(links.some(part => part.url === 'https://tracker.local/ABC-12'));
  assert.ok(links.some(part => part.text === 'BUG-42') === false);
});

test('invalid regex patterns are ignored', () => {
  assert.doesNotThrow(() => issueLinks('text', [{ pattern: '(', url: 'https://tracker.local/$1' }] as any));
  assert.equal(issueLinks('text', [{ pattern: '(', url: 'https://tracker.local/$1' }] as any).length, 1);
});
