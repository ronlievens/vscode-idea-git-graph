import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandLine } from '../src/gitConsoleStore';
import { pushArguments } from '../src/push';
import { mergeArguments, rebaseArguments } from '../src/operationArguments';

test('push preview tracks tag mode, hook bypass and version-specific lease protection', () => {
  const options = { remote: 'origin', source: 'topic', target: 'main', upstream: false, tags: false, force: false };
  const end = ' -- origin refs/heads/topic:refs/heads/main';
  assert.equal(commandLine(pushArguments(options)), 'git push' + end);
  assert.equal(commandLine(pushArguments({ ...options, tags: true })), 'git push --follow-tags' + end);
  const all = { ...options, force: true, allTags: true, noVerify: true };
  assert.equal(commandLine(pushArguments(all, 'git version 2.29')), 'git push --tags --no-verify --force-with-lease' + end);
  assert.equal(commandLine(pushArguments(all, 'git version 2.40')), 'git push --tags --no-verify --force-with-lease --force-if-includes' + end);
});

test('rebase preview replaces negative defaults and preserves deterministic flag order', () => {
  assert.equal(commandLine(rebaseArguments('base', false)),
    'git -c rebase.updateRefs=false -c rebase.abbreviateCommands=false rebase -i --no-rebase-merges --reapply-cherry-picks --no-autosquash --no-autostash base');
  assert.equal(commandLine(rebaseArguments('base', true, ['--update-refs', '--autostash', '--autosquash'])),
    'git -c rebase.abbreviateCommands=false rebase -i --rebase-merges --reapply-cherry-picks --autosquash --autostash --update-refs base');
  assert.match(commandLine(rebaseArguments('base', false, ['--autostash'])), /--no-autosquash --autostash base$/);
});

test('merge preview uses one strategy and console quoting', () => {
  for (const flag of ['', '--squash', '--ff-only', '--no-ff']) {
    assert.equal(commandLine(mergeArguments('topic', flag)), ['git merge', flag, 'topic'].filter(Boolean).join(' '));
  }
  assert.equal(commandLine(mergeArguments('topic$1')), "git merge 'topic$1'");
  assert.throws(() => mergeArguments('topic', '--abort'));
});
