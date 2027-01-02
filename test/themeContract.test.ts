import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const roots = ['commitViewHtml.ts', 'fileHistory.ts', 'mergePanel.ts'];

test('target webviews use only VS Code theme CSS tokens', () => {
  for (const file of roots) {
    const source = readFileSync(join(__dirname, '../../src', file), 'utf8');
    const styles = source.match(/<style\b[^>]*>[\s\S]*?<\/style>|style\s*=\s*["'][^"']*/gi) ?? [];
    for (const style of styles) {
      assert.doesNotMatch(style, /#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(/);
    }
  }
});
