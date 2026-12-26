import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const literal = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\s*\(/i;
const named = /(?:color|background|fill|stroke|border|outline)\s*[:=]\s*['"]?(?:white|black|gr[ae]y|red|green|blue|orange|yellow|purple|cyan|magenta)\b/i;

test('UI paint uses theme tokens in webviews and bundled SVGs', () => {
  const violations: string[] = [];
  for (const dir of ['media', 'src', 'images']) {
    for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!/\.(css|html|[jt]sx?|svg)$/i.test(file)) continue;
      const path = join(dir, file);
      const source = readFileSync(path, 'utf8');
      for (const pattern of [literal, named]) {
        for (const match of source.matchAll(new RegExp(pattern, 'gi'))) {
          const line = source.slice(0, match.index).split('\n').length;
          violations.push(`${path}:${line} ${match[0]}`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});
