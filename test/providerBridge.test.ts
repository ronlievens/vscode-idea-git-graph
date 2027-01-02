import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectProviderBridge } from '../src/prReview/providerBridge';

test('provider bridge requires a matching active extension and an advertised open command', () => {
  const active = new Set<string>();
  const lookups: string[] = [];
  const extensions = {
    getExtension(id: string) {
      lookups.push(id);
      return active.has(id) ? { isActive: true } : undefined;
    }
  };
  const remote = 'git@github.com:team/project.git';

  assert.equal(detectProviderBridge(remote, extensions, ['pr.openDescription']), undefined);
  active.add('GitHub.vscode-pull-request-github');
  assert.equal(detectProviderBridge(remote, extensions, []), undefined);
  assert.equal(detectProviderBridge(remote, extensions, ['pr.openDescription'])?.id,
    'GitHub.vscode-pull-request-github');
  assert.equal(detectProviderBridge('https://github.com.invalid/team/project', extensions,
    ['pr.openDescription']), undefined);
  assert.ok(lookups.every(id => id === 'GitHub.vscode-pull-request-github'));
});

test('provider bridge detects the installed GitLab extension independently', () => {
  const extensions = {
    getExtension: (id: string) => id === 'GitLab.gitlab-workflow' ? { isActive: true } : undefined
  };
  const provider = detectProviderBridge('https://gitlab.com/group/project.git', extensions,
    ['gl.showCurrentBranchMr']);
  assert.equal(provider?.id, 'GitLab.gitlab-workflow');
});
