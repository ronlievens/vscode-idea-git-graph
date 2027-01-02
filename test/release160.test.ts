import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedLines, parseHunks, readPatch, selectedPatch } from '../src/hunks';
import { commitArguments, defaults } from '../src/commitOptions';
import { GitService } from '../src/gitService';
import { gitText } from '../src/gitProcess';
import { parseGraphMessage } from '../src/graphMessages';

const file = 'two words.txt';
async function repository(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'igg-hunks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  const write = (value: string) => writeFile(join(root, file), value);
  const commit = async (value: string, subject: string) => {
    await write(value);
    git('add', '--', file);
    git('commit', '-qm', subject);
  };
  return { root, git, write, commit, service: new GitService(root), signal: new AbortController().signal };
}

test('mixed selection recalculates both ranges and preserves source context in either direction', () => {
  const raw = 'diff --git a/f b/f\nindex abc..def 100644\n--- a/f\n+++ b/f\n@@ -12,4 +15,4 @@ name\n a\n-b\n-c\n+B\n+C\n d\n';
  assert.match(selectedPatch(raw, 'f', 0, [1, 3], false), /@@ -12,4 \+12,4 @@\n a\n-b\n c\n\+B\n d\n$/);
  assert.match(selectedPatch(raw, 'f', 0, [2, 4], true), /@@ -15,4 \+15,4 @@\n a\n-c\n B\n\+C\n d\n$/);
  assert.match(selectedPatch(raw, 'f', 0, [4], false), /@@ -12,4 \+12,5 @@/);
  assert.match(selectedPatch(raw, 'f', 0, [1], true), /@@ -15,5 \+15,4 @@/);
  for (const lines of [[], [0], [-1], [6]]) assert.throws(() => selectedPatch(raw, 'f', 0, lines, false));
  for (const bad of [raw.replace('12,4', '12,5'), raw.replace('+++ b/f', '+++ b/g'), raw + raw, raw.slice(0, -1)])
    assert.throws(() => parseHunks(bad, 'f'));
});

test('apply a later hunk, partial stage, unstage and revert without touching other edits', async t => {
  const { root, signal, git, write, commit } = await repository(t);
  const middle = Array.from({ length: 12 }, (_, i) => i + '\n').join('');
  await commit('old\n' + middle + 'end', 'initial');
  await write('new\nextra\n' + middle + 'END');
  async function apply(staged: boolean, reverse: boolean, index: number, lines?: number[]) {
    const { raw } = await readPatch(root, file, staged, signal);
    const input = selectedPatch(raw, file, index, lines, reverse);
    await gitText(root, ['apply', ...(staged || !reverse ? ['--cached'] : []), ...(reverse ? ['--reverse'] : []), '-'], { input });
  }
  await apply(false, false, 1);
  assert.equal(git('show', ':' + file), 'old\n' + middle + 'END');
  await apply(false, false, 0, [0, 1]);
  assert.equal(git('show', ':' + file), 'new\n' + middle + 'END');
  await apply(true, true, 0, [1]);
  assert.equal(git('show', ':' + file), middle + 'END');
  await apply(false, true, 0, [1]);
  assert.equal(await readFile(join(root, file), 'utf8'), 'new\n' + middle + 'END');
});

test('empty file boundary, binary and untracked input', async t => {
  const { root, signal, git, write, commit } = await repository(t);
  await commit('', 'empty');
  await write('line\nsecond\n');
  const { raw } = await readPatch(root, file, false, signal);
  const input = selectedPatch(raw, file, 0, [0], false);
  assert.match(input, /@@ -0,0 \+1,1 @@/);
  await gitText(root, ['apply', '--cached', '-'], { input });
  assert.equal(git('show', ':' + file), 'line\n');
  await write('\0binary');
  await assert.rejects(readPatch(root, file, false, signal));
  await writeFile(join(root, 'untracked'), 'new');
  assert.deepEqual((await readPatch(root, 'untracked', false, signal)).hunks, []);
});

test('pickaxe uses literal counts or changed-line regex including hex queries, case and path filters', async t => {
  const { service, commit } = await repository(t);
  await commit('ABCD one\n', 'first');
  await commit('ABCD two\n', 'second');
  await commit('none\n', 'third');
  const subjects = async (mode: 'literal' | 'pattern', text: string, caseSensitive = false) =>
    (await service.log({ mode, text, caseSensitive, paths: [file], all: true })).map(item => item.subject);
  assert.deepEqual(await subjects('literal', 'abcd'), ['third', 'first']);
  assert.deepEqual(await subjects('literal', 'abcd', true), []);
  assert.deepEqual(await subjects('pattern', '^AB.D', true), ['third', 'second', 'first']);
  assert.deepEqual(await subjects('literal', '^AB.D'), []);
  assert.equal(parseGraphMessage({ type: 'filter', filters: { mode: '--all' } }), undefined);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(service.log({ text: 'abcd', mode: 'literal', signal: controller.signal }), { name: 'AbortError' });
});

test('fixup replaces amend and message arguments while retaining sign-off and checks', async t => {
  const { git, service, commit, write } = await repository(t);
  await commit('one', 'original');
  const hash = git('rev-parse', 'HEAD').trim();
  assert.deepEqual(commitArguments({ ...defaults, amend: true, signoff: true }, hash),
    ['commit', '--fixup=' + hash, '--signoff']);
  assert.throws(() => commitArguments(defaults, '--all'));
  await write('two');
  git('add', '--', file);
  await write('three');
  const run = (allow: boolean) => service.commitSelection([file], '', { ...defaults, signoff: true },
    async () => allow, true, hash);
  assert.equal(await run(false), false);
  assert.equal(await run(true), true);
  assert.match(git('log', '-1', '--format=%B'), /^fixup! original\n\nSigned-off-by: Test/);
  assert.equal(git('show', 'HEAD:' + file), 'two');
  assert.match(git('diff'), /\+three/);
});

test('Git output budgets report exact bytes and require consumers for unbounded reads', async () => {
  const { gitResult } = await import('../src/gitProcess');
  const root = process.cwd();
  const result = await gitResult(root, ['--version'], { maxBytes: 3 });
  assert.equal(result.truncated, true);
  assert.deepEqual(result.truncation, { truncated: true, reason: 'maxBytes', limit: 3 });
  assert.equal(result.bytesRead, 3);
  assert.equal(result.stdout.toString(), 'git');
  await assert.rejects(gitResult(root, ['--version'], { allowUnbounded: true }), RangeError);
  const chunks: string[] = [];
  const streamed = await gitResult(root, ['--version'], { allowUnbounded: true, consume(chunk) {
    chunks.push(chunk);
    return false;
  } });
  assert.equal(streamed.stdout.length, 0);
  assert.equal(streamed.truncated, false);
  assert.equal(streamed.bytesRead, Buffer.byteLength(chunks.join('')));
});

test('file diff pages preserve UTF-8 across the 10k line boundary', async t => {
  const { commit, git, service, signal } = await repository(t);
  await commit('é\n'.repeat(10080), 'large file');
  const hash = git('rev-parse', 'HEAD').trim();
  const previews: string[] = [];
  const start = performance.now();
  const first = await service.fileDiffPage(hash, file, 0, signal, text => {
    assert.ok(performance.now() - start <= 200);
    previews.push(text);
  });
  assert.equal(previews.length, 1);
  assert.equal(previews[0], first.text.split('\n').slice(0, 80).join('\n') + '\n');
  assert.equal(first.lastLine, 10000);
  assert.ok(first.truncated);
  assert.deepEqual(first.truncation, { truncated: true, reason: 'maxLines', limit: 10000 });
  const next = await service.fileDiffPage(hash, file, first.end, signal);
  assert.equal(next.firstLine, 10001);
  assert.equal(next.end, first.bytes);
  assert.equal(first.text + next.text, await service.fileHistoryDiff(hash, file, undefined, signal));
});

test('ref streaming publishes pinned remotes with locals and deduplicates later tiers', async t => {
  const { git, service, signal, commit } = await repository(t);
  await commit('one', 'initial');
  const pin = 'refs/remotes/origin/priority';
  git('update-ref', pin, 'HEAD');
  git('update-ref', 'refs/remotes/origin/other', 'HEAD');
  git('update-ref', 'refs/tags/example', 'HEAD');
  const batches: string[][] = [];
  const { refs } = await service.indexedRefs(signal, () => {}, rows => batches.push(rows.map(row => row.name)), [pin]);
  assert.ok(batches[0].includes(pin) && batches[0].includes('refs/heads/main'));
  assert.ok(batches[1].includes('refs/tags/example'));
  assert.equal(new Set(batches.flat()).size, refs.length);
  assert.equal(refs.length, 4);
});

test('line picker keeps source indices and independent line numbers', () => {
  const hunk = {header:'',oldStart:7,newStart:10,lines:[' same','-old','+new','+more']};
  assert.deepEqual(changedLines(hunk).map(item => [item.index,item.description]), [[1,'8'],[2,'11'],[3,'12']]);
});

test('editor ranges pair replacements across hunks without adjacent changes', async () => {
  const { rangePatch } = await import('../src/hunks');
  const raw = 'diff --git a/f b/f\nindex abc..def 100644\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n-a\n-b\n+A\n+B\n@@ -20 +20 @@\n-c\n+C\n';
  for (const reverse of [true, false]) {
    const patch = rangePatch(raw, 'f', [[2,2],[20,20]], reverse);
    assert.match(patch, /-b\n\+B/);
    assert.match(patch, /-c\n\+C/);
    assert.doesNotMatch(patch, /-a|\+A/);
  }
  assert.throws(() => rangePatch(raw, 'f', [[3,5]], false));
});

test('extreme diff pages continue the same hunk and reconstruction can be cancelled', async t => {
  const { service, signal, commit, git } = await repository(t);
  const { reconstruct } = await import('../src/threeWay');
  const controller = new AbortController();
  const job = reconstruct(['a\n'.repeat(100000), '', ''], ['', ''], controller.signal);
  controller.abort();
  await assert.rejects(job, { name: 'AbortError' });
  await commit('x\n'.repeat(50001), 'large');
  const hash = git('rev-parse','HEAD').toString().trim();
  let offset = 0, count = 0;
  const start = performance.now();
  do {
    const page = await service.fileDiffPage(hash, file, offset, signal, () => {
      if (!offset) assert.ok(performance.now() - start < 200);
    });
    if (offset) assert.match(page.continuation, /^@@/);
    count += page.text.match(/^\+x$/gm)?.length ?? 0;
    offset = page.end < page.bytes ? page.end : 0;
  } while (offset);
  assert.equal(count, 50001);
});

test('persistent search reuses a path query across cursors and invalidates on new HEAD', async t => {
  const { GitCursor } = await import('../src/gitCursor');
  const { root, service, commit, signal } = await repository(t);
  await commit('first', 'match one');
  const query = async (hit = false) => {
    const cursor = new GitCursor(root);
    if (hit) cursor.read = async () => { throw Error('unexpected history walk'); };
    try { return await service.log({ text: 'match', path: file, cursor, signal }); }
    finally { cursor.dispose(); }
  };
  assert.equal((await query()).length, 1);
  const start = performance.now();
  assert.equal((await query(true)).length, 1);
  assert.ok(performance.now() - start < 100);
  await commit('second', 'match two');
  assert.equal((await query()).length, 2);
});
