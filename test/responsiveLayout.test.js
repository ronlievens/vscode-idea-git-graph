const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('responsive layout preserves splitter columns or hides splitters when stacked', () => {
  const css = fs.readFileSync(path.join(__dirname, '../media/style.css'), 'utf8');
  const medium = css.match(/@media \(max-width: 850px\)\s*\{([^\n]*)/)?.[1] ?? '';
  const narrow = css.match(/@media \(max-width: 630px\)\s*\{([^\n]*)/)[1];
  assert.doesNotMatch(medium, /grid-template-columns/);
  assert.match(narrow, /\.splitter\s*\{\s*display:\s*none/);
});

test('commit columns stay visible and the graph clips at its width cap', () => {
  const css = fs.readFileSync(path.join(__dirname, '../media/style.css'), 'utf8');
  assert.match(css, /\.commit-main\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.match(css, /\.graph\s*\{[^}]*max-width: min\(140px, 35%\)[^}]*overflow: hidden/);
  assert.doesNotMatch(css, /\.commit-author\s*\{[^}]*display: none/);
});
