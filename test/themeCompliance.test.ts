import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const literal = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|device-cmyk|hwb|(?:ok)?l(?:ab|ch)|color)\s*\(/i;
// CSS named colors, including spelling aliases. Match only in paint values so
// class names such as "file-type blue" and token suffixes remain valid.
const names = `
  aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
  cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod
  darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon
  darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue
  dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod
  gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen
  lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink
  lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime
  limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen
  mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
  navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise
  palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue
  saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow
  springgreen steelblue tan teal thistle tomato transparent turquoise violet wheat white whitesmoke yellow yellowgreen
`.trim().split(/\s+/).join('|');

const paint = /(?:--[\w-]+|\b(?:[\w-]*color|background(?:-?image)?|accent-color|caret-color|fill(?:Style)?|stroke(?:Style)?|border(?:-?(?:top|right|bottom|left))?|outline|(?:box|text)-?shadow))/i;
const named = new RegExp(
  paint.source + "['\"]?\\s*[:=,]\\s*['\"`]?[^\"'`;{}<>\\n]*?(?<![\\w.-])(?:" + names + ")(?![\\w-])", 'i'
);

test('detects color literals in inline CSS, SVG, JS and canvas paint', () => {
  for (const value of ['#abc', '#abcd', '#123456', '#12345678', 'rgb(1 2 3)', 'rgba(0,0,0,.5)', 'hsl(80 10% 40%)', 'hsla(90,20%,30%,1)', 'device-cmyk(0 1 1 0)']) {
    assert.match(value, literal);
  }
  for (const value of ['border: 1px solid navy', 'fill="Tomato"', "ctx.strokeStyle = 'teal'",
    "setAttribute('stroke', 'red')", 'background:var(--surface, transparent)', "backgroundColor: 'rebeccapurple'"]) {
    assert.match(value, named);
  }
  for (const value of ['color:var(--vscode-charts-blue)', 'fill:currentColor', 'class="file-type blue"']) {
    assert.doesNotMatch(value, named);
  }
});

test('UI paint uses theme tokens in webviews and bundled SVGs', () => {
  const violations: string[] = [];
  for (const dir of ['media', 'src', 'images', 'assets', 'dist', 'out/webview', 'out/src']) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!/\.(css|scss|less|html?|vue|svelte|(?:[cm]?[jt]s|[jt]sx)|svg)$/i.test(file)) continue;
      const path = join(dir, file);
      let source = readFileSync(path, 'utf8');
      // vscode-textmate initializes its private palette before applying theme rules.
      if (dir === 'dist') source = source.replace(/(\.parentScopes,\w+\.parentScopes\).{0,90})"#[0]{6}",(\w+=)"#[f]{6}"/g, '$1"",$2""');
      for (const pattern of [literal, named, new RegExp(String.raw`(?:addColorStop|setProperty|setAttributeNS)\([^,]+,\s*['"](?:${names})['"]`, 'i')]) {
        for (const match of source.matchAll(new RegExp(pattern, 'gi'))) {
          const line = source.slice(0, match.index).split('\n').length;
          violations.push(`${path}:${line} ${match[0]}`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('canvas and merge use ordered native theme fallbacks', () => {
  assert.match(readFileSync('media/modules/graphRenderer.js', 'utf8'), /token\('charts-'[^;]+token\('gitDecoration-'[^;]+token\('foreground'\)/);
  const css = readFileSync('src/mergePanel.ts', 'utf8');
  assert.equal(css.match(/var\(--vscode-merge-\w+, var\(--vscode-diffEditor-\w+, var\(--vscode-editor-selectionBackground\)\)\)/g)?.length, 6);
});

test('merge and signing controls expose region labels and high contrast fallbacks', () => {
  const panel = readFileSync('src/mergePanel.ts','utf8');
  assert.match(panel,/field.setAttribute\('aria-label', title\)/);
  assert.match(panel,/control.setAttribute\('aria-label', label \+ ' · ' \+ group\)/);
  assert.match(panel,/vscode-high-contrast-light.*var\(--vscode-contrastBorder\)/);
  const changes = readFileSync('src/commitViewHtml.ts','utf8');
  assert.match(changes,/id="signingStatus" role="status" aria-atomic="true"/);
  assert.match(changes,/id="drawer" role="group" aria-label="Commit Options"/);
  const detail = readFileSync('media/modules/detailsPane.js','utf8');
  assert.match(detail,/badge.setAttribute\('aria-label',badge.title\)/);
});

test('all four theme classes and shared focus navigation cover transient panels', () => {
  const security = readFileSync('src/webviewSecurity.ts', 'utf8');
  for (const name of ['light','dark','high-contrast','high-contrast-light'])
    assert.ok(security.includes('vscode-' + name));
  for (const file of ['extension','commitViewHtml','pushDialog','rebasePlan'])
    assert.ok(readFileSync('src/' + file + '.ts','utf8').includes('(${panelKeys})()'));
});

test('Git trust levels and primary fingerprints are separate from signature validity', async () => {
  const { parseSignature } = await import('../src/gitService');
  assert.deepEqual(parseSignature(['G','Pat','sub','id','fully','primary'].join('\0')),
    {status:'G', signer:'Pat', key:'sub', trust:'fully', primary:'primary'});
});
