import { rememberRedo, OfferUndo, Refresh, undoNotification } from './reflogUndo';
import type * as vscode from 'vscode';
import type { GitService } from './gitService';
import { parseRemotes } from './repositoryInfo';
import { gitText } from './gitProcess';
import { isArgument } from './validation';
import { errorMessage, getGitRepository } from './gitApi';
import { t } from './l10n';

// Each picker or graph panel owns its own cancellation scope.
export function createConflictPreview() {
  let active: AbortController | undefined;
  function cancel() {
    active?.abort();
    active = undefined;
  }
  async function inspect(service: GitService, target: string) {
    cancel();
    const controller = active = new AbortController();
    try {
      const result = await service.previewMergeConflicts('HEAD', target, controller.signal);
      if (!controller.signal.aborted && result.supported && result.hasConflicts)
        return [t('Possible conflicts (merge estimate)'), ...result.conflictingFiles].join('\n');
    } catch {
      // Advisory only, e.g. unborn HEAD or unrelated histories.
    } finally {
      if (active === controller) active = undefined;
    }
  }
  return { cancel, inspect };
}

const maskRemote = (url: string) => url.replace(/(:\/\/)[^/?#]*@/, '$1…@')
  .replace(/([?&](?:access_token|private_token|client_secret|oauth_token|auth|token|signature|sig|secret|password|api_?key)=)[^&#]+/gi, '$1…');

type RefAction = 'stash' | 'stashApply' | 'stashPop' | 'stashDrop' | 'stashBranch' | 'fetch' | 'fetchAllPrune' | 'pull' | 'push' | 'pullBranch' | 'pushBranch' | 'remoteAdd' | 'remoteRemove' | 'remoteManage' | 'createTag' | 'deleteTag' | 'pushTag' | 'deleteRemoteTag' | 'deleteRemoteBranch' | 'fetchRemoteBranch' | 'pullRemoteBranch' | 'pushRemoteBranch';

/** Injectable subset of VS Code's native dialogs, also useful to hosts and tests. */
export interface RefActionDialogs {
  offerUndo?: OfferUndo;
  input(options: vscode.InputBoxOptions): Promise<string | undefined>;
  pick(items: string[], options: vscode.QuickPickOptions): Promise<string | undefined>;
  confirm(message: string, detail: string, button?: string): Promise<boolean>;
  error(message: string): Promise<void>;
}

function nativeDialogs(service: GitService, refresh: Refresh): RefActionDialogs {
  const window = (require('vscode') as typeof vscode).window;
  return {
    offerUndo: undoNotification(service, refresh),
    input: async options => window.showInputBox(options),
    pick: async (items, options) => window.showQuickPick(items, options),
    confirm: async (message, detail, button) => { const proceed = button ?? t('Continue'); return (await window.showWarningMessage(message, { modal: true, detail }, proceed)) === proceed; },
    error: async message => { await window.showErrorMessage(message); },
  };
}

/**
 * Creates a workflow runner. `target` is a commit for createTag, a tag name for
 * deleteTag, a stash@{n} for stash operations, or a configured remote name for
 * fetch/pull/push. Omit it to prompt (an empty remote selects Git's default).
 * Additional actions use target as a stash, remote, or tag as appropriate;
 * remaining arguments are requested through dialogs. deleteRemoteBranch requires
 * a selected remote-tracking ref, either `remote/branch` or
 * `refs/remotes/remote/branch`. remoteManage offers add,
 * remove and fetch-all-prune. Returns false on cancellation or any error.
 * Refresh runs after every attempted mutation, including failures.
 * The host must enforce workspace trust and wire this runner into its UI.
 */
export function createRefActions(service: GitService, refresh: () => void | Promise<void>, dialogs: RefActionDialogs = nativeDialogs(service, refresh)): {
  run(action: RefAction, target?: string): Promise<boolean>;
} {
  const git = (args: string[]) => gitText(service.repository, args);
  const remote = async (target?: string): Promise<string | undefined> => {
    const remotes = (await git(['remote'])).split('\n').filter(Boolean);
    const selected = target === undefined ? await dialogs.pick(remotes, { placeHolder: t('Choose a remote') }) : target;
    if (selected !== undefined && (!isArgument(selected) || !remotes.includes(selected))) throw new Error(t('Invalid remote'));
    return selected;
  };
  const branch = async (name: string): Promise<void> => {
    if (!isArgument(name)) throw new Error(t('Invalid branch'));
    await git(['check-ref-format', `refs/heads/${name}`]);
  };
  const tag = async (name: string): Promise<void> => {
    if (!isArgument(name)) throw new Error(t('Invalid tag'));
    await git(['check-ref-format', `refs/tags/${name}`]);
  };
  async function run(action: RefAction, target?: string): Promise<boolean> {
      let attempted = false;
      let success = false;
      try {
        const mutate = async (operation: () => Promise<unknown>) => { attempted = true; await operation(); };
        switch (action) {
          case 'stash': {
            const message = await dialogs.input({ prompt: t('Stash message (optional)') });
            if (message === undefined) return false;
            await mutate(() => service.action('stash', message));
            break;
          }
          case 'stashApply': case 'stashPop': case 'stashDrop': case 'stashBranch': {
            const stashes = await service.stashes();
            const entries = stashes.map(line => ({ line, ref: /^(stash@\{[0-9]+\}):/.exec(line)?.[1] })).filter(entry => entry.ref !== undefined);
            if (target === undefined) {
              if (!entries.length) { await dialogs.error(t('No stashes available.')); return false; }
              const selected = await dialogs.pick(entries.map(entry => entry.line), { placeHolder: t('Choose a stash') });
              if (selected === undefined) return false;
              target = entries.find(entry => entry.line === selected)?.ref;
            }
            if (!target || !entries.some(entry => entry.ref === target)) throw new Error(t('Invalid or unavailable stash'));
            const displayTarget = target.replace(/^stash@\{([0-9]+)\}$/, 'Stash $1');
            // stash@{n} shifts when stashes are added or removed while a dialog is open.
            const unchanged = async () => {
              if ((await service.stashes()).join('\n') !== stashes.join('\n')) throw new Error(t('Invalid or unavailable stash'));
            };
            if (action === 'stashBranch') {
              const name = await dialogs.input({ prompt: t('New branch name') });
              if (name === undefined) return false;
              await branch(name);
              if (!await dialogs.confirm(t('Create branch {0} from {1}?', name, displayTarget), t('This checks out the new branch and applies the stash; the stash is dropped on success.'))) return false;
              await unchanged();
              await mutate(() => git(['stash', 'branch', name, target!]));
            } else {
              if (action === 'stashPop' && !await dialogs.confirm(t('Pop {0}?', displayTarget), t('Applies the stash to the working tree and removes it if successful. If applying fails, the stash is kept.'), t('Pop Stash'))) return false;
              if (action === 'stashDrop' && !await dialogs.confirm(t('Drop {0}?', displayTarget), t('Permanently removes the stash without applying its changes.'), t('Drop Stash'))) return false;
              await unchanged();
              await mutate(() => service.action(action, target!));
            }
            break;
          }
          case 'fetch': case 'pull': case 'push': {
            const remote = target === undefined ? await dialogs.input({ prompt: t('Remote for {0} (leave empty for default)', action) }) : target;
            if (remote === undefined) return false;
            await mutate(() => service.action(action, remote));
            break;
          }
          case 'remoteManage': {
            const actions: Record<string, RefAction> = { [t('Add remote')]: 'remoteAdd', [t('Remove remote')]: 'remoteRemove', [t('Fetch all and prune')]: 'fetchAllPrune', [t('Push to remote branch')]: 'pushBranch', [t('Pull from remote branch')]: 'pullBranch' };
            const remotes = parseRemotes(await git(['remote', '-v']));
            const labels = remotes.map(r => r.name + '   ' + [...new Set([...r.fetch, ...r.push])]
              .map(maskRemote).join(' · '));
            const choice = await dialogs.pick([...labels, ...Object.keys(actions)], { placeHolder: t('Manage remotes') });
            const selected = choice && remotes[labels.indexOf(choice)];
            if (selected) {
              const edit = t('Edit URL'), rename = t('Rename'), remove = t('Remove remote');
              const option = await dialogs.pick([edit, rename, remove], { placeHolder: selected.name });
              if (!option) return false;
              if (option === remove) return run('remoteRemove', selected.name);
              const original = selected.fetch[0] ?? '';
              const masked = maskRemote(original);
              const value = await dialogs.input(option === edit
                ? { prompt: t('Remote URL or path'), value: masked }
                : { prompt: t('New remote name'), value: selected.name });
              if (value === undefined || (option === edit && value === masked)) return false;
              if (option === edit && masked !== original && value.includes('…')) throw new Error(t('Replace masked credentials before changing the URL.'));
              if (!isArgument(value)) throw new Error(t('Invalid remote value'));
              if (option === rename) await git(['check-ref-format', 'refs/remotes/' + value + '/check']);
              await mutate(() => git(['remote', option === edit ? 'set-url' : 'rename', '--', selected.name, value]));
              return true;
            }
            if (choice === undefined) return false;
            if (!actions[choice]) throw new Error(t('Invalid remote action'));
            return await run(actions[choice], target);
          }
          case 'remoteAdd': {
            const name = target === undefined ? await dialogs.input({ prompt: t('Remote name') }) : target;
            if (name === undefined) return false;
            if (!isArgument(name)) throw new Error(t('Invalid remote name'));
            await git(['check-ref-format', `refs/remotes/${name}/check`]);
            const url = await dialogs.input({ prompt: t('Remote URL or path') });
            if (url === undefined) return false;
            if (!isArgument(url)) throw new Error(t('Invalid remote URL'));
            await mutate(() => git(['remote', 'add', '--', name, url]));
            break;
          }
          case 'remoteRemove': {
            const name = await remote(target);
            if (name === undefined) return false;
            if (!await dialogs.confirm(t('Remove remote {0}?', name), t('Remote-tracking references for this remote will be removed.'))) return false;
            await mutate(() => git(['remote', 'remove', '--', name]));
            break;
          }
          case 'fetchAllPrune':
            await mutate(() => git(['fetch', '--all', '--prune']));
            break;
          case 'pushBranch': case 'pullBranch': {
            const name = await remote(target);
            if (name === undefined) return false;
            const remoteBranch = await dialogs.input({ prompt: t('Remote branch name') });
            if (remoteBranch === undefined) return false;
            await branch(remoteBranch);
            if (action === 'pullBranch') await mutate(() => git(['pull', '--', name, `refs/heads/${remoteBranch}`]));
            else {
              const localBranch = await dialogs.input({ prompt: t('Local branch name') });
              if (localBranch === undefined) return false;
              await branch(localBranch);
              await mutate(() => service.pushRef(name, `refs/heads/${localBranch}:refs/heads/${remoteBranch}`));
            }
            break;
          }
          case 'fetchRemoteBranch': case 'pullRemoteBranch': case 'pushRemoteBranch': case 'deleteRemoteBranch': {
            if (!target || target.includes('\0')) throw new Error(t('Invalid remote branch'));
            const selected = target.startsWith('refs/remotes/') ? target.slice('refs/remotes/'.length) : target;
            const refs = (await git(['for-each-ref', '--format=%(refname)%00%(symref)', 'refs/remotes/'])).split('\n');
            if (!refs.some(ref => ref === `refs/remotes/${selected}\0`)) throw new Error(t('Invalid remote branch'));
            const remotes = (await git(['remote'])).split('\n').filter(name => name && !name.startsWith('-') && selected.startsWith(`${name}/`));
            if (remotes.length !== 1) throw new Error(t('Invalid or ambiguous remote branch'));
            const name = remotes[0];
            const remoteBranch = selected.slice(name.length + 1);
            await branch(remoteBranch);
            const ref = 'refs/heads/' + remoteBranch;
            if (action === 'deleteRemoteBranch') {
              if (!await dialogs.confirm(t('Delete branch {0} from {1}?', remoteBranch, name), t('This deletes the branch on the remote.'))) return false;
              const pushUrls = () => git(['remote', 'get-url', '--push', '--all', name]);
              const destination = await pushUrls();
              const oid = (await git(['rev-parse', '--verify', 'refs/remotes/' + selected])).trim();
              await mutate(() => git(['push', '--force-with-lease=' + ref + ':' + oid, '--', name, ':' + ref]));
              dialogs.offerUndo?.(t('Deleted remote branch {0}.', selected), async () => {
                if (await pushUrls() !== destination) throw new Error(t('Remote destination changed.'));
                await git(['push', '--force-with-lease=' + ref + ':', '--', name, oid + ':' + ref]);
              });
            } else if (action === 'pushRemoteBranch') {
              await mutate(() => service.pushRef(name, 'HEAD:' + ref));
            } else {
              const command = action === 'fetchRemoteBranch' ? 'fetch' : 'pull';
              const repository = command === 'fetch' && await getGitRepository(service.repository);
              await mutate(() => repository ? repository.fetch(name, ref) : git([command, '--', name, ref]));
            }
            break;
          }
          case 'pushTag': case 'deleteRemoteTag': {
            const name = target === undefined ? await dialogs.input({ prompt: t('Tag name') }) : target;
            if (name === undefined) return false;
            await tag(name);
            const destination = await remote();
            if (destination === undefined) return false;
            if (action === 'deleteRemoteTag' && !await dialogs.confirm(t('Delete tag {0} from {1}?', name, destination), t('This deletes the remote tag, not the local tag.'))) return false;
            const ref = `refs/tags/${name}`;
            await mutate(() => service.pushRef(destination, action === 'pushTag' ? `${ref}:${ref}` : `:${ref}`));
            break;
          }
          case 'createTag': {
            const revision = target === undefined ? await dialogs.input({ prompt: t('Commit for the new tag'), value: 'HEAD' }) : target;
            if (revision === undefined) return false;
            const name = await dialogs.input({ prompt: t('New tag name') });
            if (name === undefined) return false;
            await mutate(() => service.action('createTag', revision, name));
            break;
          }
          case 'deleteTag': {
            if (target === undefined) {
              const tags = (await service.refs()).filter(ref => ref.name.startsWith('refs/tags/')).map(ref => ref.name.slice(10));
              if (!tags.length) { await dialogs.error(t('No tags available.')); return false; }
              target = await dialogs.pick(tags, { placeHolder: t('Choose a tag to delete') });
              if (target === undefined) return false;
              if (!tags.includes(target)) throw new Error(t('Invalid tag selection'));
            }
            if (!target || target.startsWith('-') || target.includes('\0')) throw new Error(t('Invalid tag'));
            if (!await dialogs.confirm(t('Delete tag {0}?', target), t('This deletes the local tag.'))) return false;
            await mutate(() => service.action('deleteTag', target!));
            break;
          }
          default: throw new Error(t('Unsupported ref action'));
        }
        success = true;
      } catch (error) {
        await dialogs.error(t('Git workflow failed: {0}', errorMessage(error)));
      } finally {
        if (attempted) {
          try { await refresh(); }
          catch (error) { success = false; await dialogs.error(t('Refresh failed: {0}', error instanceof Error ? error.message : String(error))); }
        }
      }
      return success;
  }
  return { run };
}

export async function deleteBranchWithUndo(git: GitService, name: string, option: string | undefined,
  refresh: Refresh, offer = undoNotification(git, refresh)) {
  const ref = 'refs/heads/' + name;
  const oid = (await gitText(git.repository, ['rev-parse', '--verify', ref])).trim();
  const head = await git.revision('HEAD');
  const branch = (await gitText(git.repository, ['branch', '--show-current'])).trim();
  await git.action('deleteBranch', name, option);
  offer(t('Deleted branch {0}.', name), async checkEditors => {
    if (await git.revision('HEAD') !== head || (await gitText(git.repository, ['branch','--show-current'])).trim() !== branch)
      throw Error(t('Repository changed. Retry Undo.'));
    checkEditors();
    await gitText(git.repository, ['update-ref', '--no-deref', '-m', 'undo branch deletion', ref, oid, '']);
    await rememberRedo(git, head, branch, oid, name);
  });
}
