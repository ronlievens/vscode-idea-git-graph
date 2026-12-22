const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('responsive layout preserves splitter columns or hides splitters when stacked', () => {
  const css = fs.readFileSync(path.join(__dirname, '../media/style.css'), 'utf8');
  const medium = css.match(/@media \(max-width: 850px\)\s*\{([^\n]*)/)[1];
  const narrow = css.match(/@media \(max-width: 630px\)\s*\{([^\n]*)/)[1];
  assert.doesNotMatch(medium, /grid-template-columns/);
  assert.match(narrow, /\.splitter\s*\{\s*display:\s*none/);
});