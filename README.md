# IDEA Git Graph

IDEA Git Graph brings an IntelliJ IDEA-inspired Git log to Visual Studio Code. Browse branches and commits, inspect changes, compare revisions, and run common Git actions without leaving the editor.

## Requirements

- Visual Studio Code 1.85 or later.
- Git installed and available on your `PATH`.
- The built-in VS Code Git extension enabled.
- A trusted workspace containing a local Git repository.
- Optional for PGP key management and verification, a local GnuPG (`gpg`) installation. The extension respects Git’s `gpg.openpgp.program` and `gpg.program` settings and checks the bundled Git for Windows executable if needed.

Remote operations may require Git credentials or SSH authentication. Configure your Git author name and email before creating commits.

## Git operation indicator

A warning appears at the bottom left of the VS Code status bar during a rebase, cherry-pick, merge, or revert. It shows the rebase step when available. Unresolved conflicts turn the indicator red. If there is no operation marker, for example after applying a stash, it shows the conflict count. The indicator disappears when the operation ends and all conflicts are resolved. Ordinary staged and unstaged changes leave it hidden.

Click the indicator and choose **Conflicts Dashboard** to see unresolved files and track files resolved during this session. Choose **Open in 3-Way Merge Tool** to jump directly to a conflict.

### Resolving conflicts

The editor reads the Git index. **Yours** is stage 2, **Theirs** is stage 3, and **Result** starts with the stage 1 base plus identical changes. Add/add conflicts start with an empty base. During a rebase, Git treats the branch being rebased onto as ours and the replayed commit as theirs.

- Use **Apply All Non-Conflicting** or **Left** and **Right** to accept independent changes. Press **F7** or **Shift+F7** to jump between conflicts.
- Choose **>>** or **<<** to accept a side. **×** keeps the current result for that hunk, dismissing both alternatives in a conflict. Use **↶** to restore a hunk or edit the center pane directly. Undo and redo are available in the toolbar.
- Review the result before choosing **Apply & Stage**. This replaces the working file and stages it. The editor warns about remaining decisions or conflict markers. It starts from the index, so preserve any manual working-file edits you want to keep before opening it.
- After staging, choose **Continue** to resume the operation. **Skip** drops the current step during rebase, cherry-pick or revert. **Abort** cancels the operation. Skip and Abort ask for confirmation.

## Installation

To install a packaged `.vsix`, open the Extensions view, select **...** > **Install from VSIX...**, and choose the package. Alternatively:

```sh
code --install-extension path/to/idea-git-graph-1.0.0.vsix
```

See [Development](#development) to build and run the extension from source.

## Getting started

1. Open a trusted folder containing a Git repository.
2. Open **Source Control** and select the **Git Graph** icon in its title bar, or run **Git Graph** from the Command Palette.
3. Select a commit to inspect its message, author, signature status and changed files.
4. Select a changed file to open its diff in VS Code. Right-click a branch, commit, tag, stash or file for available actions.
5. Use **Load more commits** to fetch another page. Refresh Source Control after external changes if the graph needs updating.

The graph has three main areas: branches and other refs on the left, the commit graph in the middle, and commit details and changed files on the right. The interface follows the active VS Code theme.

![Git Graph alongside the VS Code Source Control view](images/git-graph.png)

## Browsing branches and commits

The left pane groups local branches, remote branches, tags and stashes. Branch names containing `/` appear in expandable folders. Use the branch search field to find a ref; select a branch to filter the log. Toggle the star to mark a branch as a favorite; favorites are stored per repository.

Use the log's text or hash search and the **Branch**, **User**, **Date** and **Paths** filters to narrow the history. Dates in the list are relative, with the exact timestamp available on hover. The author filter draws its choices from loaded commits. Commit rows are virtualized and history is loaded in pages. Changing a filter cancels the previous history query and reuses the loaded branches, tags and stashes.

Select a commit to see its details and expand or collapse directories in the changed-files tree. Signature information is shown when available from Git; verification depends on the local Git and signing configuration. Unsigned commits show no signature row. **Unverified (missing key)** means it is signed but cannot be checked (for example, the public key or `gpg.ssh.allowedSignersFile` is missing); **Signed (untrusted key)** means the signature is valid but the key is not trusted.

Tags that point directly at the selected commit are verified as well, after the details are shown, using `git verify-tag`. Each tag is listed below the commit signature as a good signature, signed (untrusted, expired or revoked key), unverified (missing public key or verification tool), or bad signature (lightweight and unsigned annotated tags are omitted), with the signer and key ID when Git provides them.

Git Graph verifies signatures only when you select a commit. Loading history and switching branches do not probe GPG or scan the keyring. The **PGP Keys** button stays visible in trusted workspaces. Opening it or using a key action checks for the local `gpg` CLI. If GPG is unavailable, the extension explains the requirement and disables key actions in the graph. Reload the VS Code window after installing GPG.

Opening or refreshing **PGP Keys** in Source Control loads only your local external public keys. Keys with local secret material are excluded from management.

Under **Repository Keys**, choose **Scan Repository** to search the latest 2,000 commits across all refs and OpenPGP-signed tags. Choose **Stop Scan** to cancel and keep the results shown so far. Closing the tab also stops the scan. Keys found in your local keyring show the signer, fingerprint and created/expiry dates, with **Copy Fingerprint**: your own keys (those with local secret material) are marked **Your Key**, and imported keys show their trust status. Missing keys offer **Lookup & Import** to preview them. Every row has **Copy Key ID**. Key changes refresh the local list and selected Git Graph signatures. Start a new scan to update repository results.

Use the download button beside a missing key to preview its signer, fingerprint, dates and key type. The extension queries `keys.openpgp.org`, `keyserver.ubuntu.com` and `pgp.mit.edu` over HTTPS in order, then tries Web Key Directory if an email is available. It inspects the key in a temporary GnuPG home. Choose **Import** to add it to your keyring.

For an untrusted key, select the shield, verify the fingerprint independently and choose **Continue** followed by **Trust Key**. Ultimate ownertrust also makes keys certified by that key valid. To remove an imported key from commit or tag details, select the key icon to check ownership. Only external keys show the trash button. Choose **Remove Key** to confirm.

Right-click a commit and choose **Edit Commit Message...** to change its message. The dialog starts with the full current message, selected; press Ctrl+Enter (Cmd+Enter on macOS) to accept or Escape to cancel. This rewrites the selected commit and any later commits; avoid rewriting shared history.

### Multiple commit selection

Select a range of loaded commits with Shift-click, or toggle individual commits with Ctrl-click (Cmd-click on macOS). Selecting two commits also opens their comparison. Right-click a selection of at least two commits for these actions:

- **Squash Selected Commits...** combines consecutive commits into one. The message dialog starts with their full messages, oldest first, separated by blank lines.
- **Cherry-Pick Selected Commits...** applies the commits to the current branch, oldest first.
- **Copy Revision Number** copies the selected commit hashes to the clipboard.
- **Create Patch...** saves the selected commits as a patch file.
- **Revert Commits...** creates reverse commits, newest first.
- **Drop Commits...** removes the selected commits by rewriting history; unselected commits are retained.

Cherry-pick requires an ancestor chain. Revert and drop require commits on the current HEAD history; squash additionally requires consecutive commits. These actions require a clean working tree and index, an attached branch and a non-shallow repository. Merge commits are not supported; squash, revert and drop also reject root commits and merges in the affected HEAD history.

Squash and drop rewrite later commits too, so avoid using them on history shared with others. If cherry-pick, revert or rebase stops on a conflict, resolve it and continue or abort using Git; earlier operations may already have been applied.

## Remotes, submodules and worktrees

Run **IDEA Git Graph: Manage Remotes** in the Command Palette. Select **Add remote** or choose a listed remote to edit its URL, rename it or remove it. Removing a remote also removes its remote-tracking refs.

When the repository contains submodules, the sidebar shows **Submodules**. **Update** initializes the selected submodule and checks out its recorded revision recursively. **Sync** copies the configured URL from `.gitmodules`. The arrow opens the folder in a new window.

Use **+** beside the branch search field or run **IDEA Git Graph: Add Worktree...**. Choose an available local branch or create one from HEAD, then enter an absolute folder path. When there are multiple checkouts, select a **Worktrees** row to open it in a new window or lock or unlock a linked worktree. Removal asks for confirmation and uses Git's normal safeguards. The main and current worktrees cannot be removed here.

## Recovering commits with the reflog

Run **IDEA Git Graph: Show Reflog** to search the latest 200 local HEAD movements. Pick an entry to check it out detached, create a branch there, cherry-pick the commit or reset the current branch. **Create Branch Here...** preserves the selected commit under a new name. Reset asks for a mode and modal confirmation. A hard reset can discard tracked changes.

## Update Project

Press **Ctrl+T** on Windows or Linux, or **Cmd+T** on macOS, to pull the checked-out branch from its upstream. You can also select **Update Project** in the Source Control title bar or run **IDEA Git Graph: Update Project** from the Command Palette. With multiple local repositories open, choose the one to update.

The shortcut applies in trusted workspaces with an open Git repository. It can take precedence over **Go to Symbol in Workspace**. To change it, open **Keyboard Shortcuts** and search for `ideaGitGraph.updateProject`.

Set `ideaGitGraph.updateProject.strategy` to choose how Git integrates changes:

- `rebase` (default) runs `git pull --rebase --autostash` and replays local commits on top of upstream changes.
- `merge` runs `git pull --no-rebase --autostash` and allows a merge commit when histories diverge.
- `ff-only` runs `git pull --ff-only --autostash` and stops if the branch cannot fast-forward.

Update Project stops before pulling if HEAD is detached or the branch has no upstream. After a conflict, resolve the files in Source Control and continue or abort the merge or rebase.

### Automatic stashing

Update Project and branch rebases from Git Graph and Explorer use Git’s native `--autostash` by default. Git temporarily saves tracked changes and reapplies them when the operation finishes. Untracked files stay in the working tree. Interactive history editing is unchanged.

Set VS Code’s built-in `git.autoStash` to `false` to pass `--no-autostash` instead. This overrides Git’s own autostash defaults. If you have not explicitly configured the setting, the extension enables automatic stashing.

If restoring changes causes conflicts **after** the pull or rebase completes, the extension warns you. Resolve the files in Source Control. Git keeps the autostash in `git stash list` for recovery. Check the restored changes before applying or dropping that entry.

## Stashing changes

1. In the **Source Control** title bar, select the **Stash Changes** archive icon next to **Git Graph**. If multiple repositories are open, select the repository.
2. Enter an optional message and press Enter. Tracked staged and unstaged changes are saved; untracked files are not included.
3. Open Git Graph and expand **Stashes** in the left pane. Entries use the same names as `git stash list`, for example `stash@{0}: On main: my changes`.
4. Use the buttons or right-click a stash to choose an action:
   - **Apply Stash** restores changes and keeps the stash.
   - **Pop Stash** restores changes and removes the stash if successful.
   - **Drop Stash** permanently deletes the stash without restoring its changes.
   - **Create Branch from Stash** creates and checks out a branch, applies the stash and removes it if successful.

Applying a stash may cause conflicts; resolve them before continuing. Pop and drop require confirmation.

## Patches

The **Source Control** title bar has two patch buttons. If multiple repositories are open, select the repository first. Both are also in the Command Palette.

- **Apply Patch** applies a `.patch` or `.diff` file to the working tree with `git apply`. If it does not apply cleanly, nothing changes and you can retry with a 3-way merge (may leave conflicts, and stages the result) or with rejects (writes failed parts to `.rej` files). Commits in a mail-formatted patch are not recreated.
- **Create Patch** saves all, staged or unstaged changes of tracked files. Stage new files to include them.

In Git Graph, right-click one or more selected commits and choose **Create Patch...**. Merge commits are not supported.

## Comparing changes

### Compare commits

1. Select the first commit in the log.
2. Hold **Ctrl** (Windows/Linux) or **Cmd** (macOS) and select the second commit.
3. Select a changed file to open its native diff, or use **Open multi-file diff** to inspect all changed files.

The file context menu also offers actions such as opening a revision, comparing it with the local file, copying a path, creating a patch and restoring a file from a revision. Availability and safety checks depend on the selection.

### Compare branches

Right-click a local or remote-tracking branch and choose **Compare with Current** to open a unified diff of its changes since the common ancestor with HEAD (`git diff HEAD...branch`).

Run **Git Graph: Compare Branches...** from the Command Palette and choose two local or remote-tracking branches. Select the unique commits on either side or the changed files between their branch tips. Selecting a file opens a native diff. The comparison uses the branch tips captured when it starts; fetch remote-tracking branches first if needed.

## File history and blame

Right-click a file in the VS Code Explorer and choose **Git** > **Show History**. The `History: <filename>` tab lists commits on the left and displays a side-by-side diff for the selected commit on the right. The file context menu in commit details also provides **History up to Here**. History follows Git-detected renames and shows the path used at each commit.

Select lines in a local editor, right-click and choose **Show History for Selection**. The side-by-side view shows the patches Git traced for that line range with `git log -L`. Line numbers are interpreted against HEAD, so uncommitted changes can shift the range.

![File history with a commit list and side-by-side diff](images/file-history.png)

Select a commit on the left to inspect its changes on the right. The diff headings identify the parent revision (**Before**) and selected revision (**After**); line numbers refer to their respective versions.

Inline blame is disabled by default. Enable `ideaGitGraph.inlineBlame.enabled` in Settings to show the author, commit information and timestamp for the active editor line; uncommitted changes are identified separately.

## Git actions

Right-click an item in the graph to access its native context menu. Depending on the selection, actions include:

- **Branches:** checkout, create, delete, merge and rebase; remote branches also offer fetch, pull and push.
- **Commits:** create a branch or tag, cherry-pick, revert, reset, undo HEAD, drop, fixup, squash and interactive rebase.
- **Tags:** checkout, create a branch, delete locally or on a remote, and push.
- **Stashes:** apply, pop, drop or create a branch from a stash.
- **Files:** open or compare revisions, restore a revision, export a patch and inspect history.

The **Git** submenu in the VS Code Explorer and supported Java Projects items provides additional file and repository actions, including stash and remote management. Some actions require confirmation or a clean working tree. Fixup and squash commits use staged changes. Fetch, pull and push from a remote-branch context do not automatically select the clicked tracking branch; check the prompts before proceeding.

![Git submenu in the Explorer next to the Git Graph](images/git-context-menu.png)

> **Warning:** Reset, rebase, drop, restore and rollback can rewrite history or overwrite changes. Review the target and confirmation dialogs, and back up work before proceeding. If a Git operation stops on conflicts, resolve them and continue or abort it using Git.

## Settings

Open **Settings** and search for `ideaGitGraph`, or add these settings to `settings.json`:

```json
{
  "ideaGitGraph.updateProject.strategy": "rebase",
  "ideaGitGraph.pageSize": 100,
  "ideaGitGraph.inlineBlame.enabled": false
}
```

| Setting | Default | Description |
| --- | --- | --- |
| `ideaGitGraph.updateProject.strategy` | `rebase` | Pull strategy for [Update Project](#update-project). Options are `rebase`, `merge` and `ff-only`. |
| `ideaGitGraph.pageSize` | `100` | Commits loaded per page; range `20`–`500`. |
| `ideaGitGraph.inlineBlame.enabled` | `false` | Show blame after the active editor line. |

## Known limitations

- The 3-way merge editor supports regular UTF-8 text files. Resolve binary, symlink and submodule conflicts with Git.
- File and selection history show up to 500 commits. Rename tracking depends on Git similarity detection. Merge comparisons use the first parent. History diffs do not provide word-level or binary diff support.
- Branch comparison is limited to 500 unique commits per side, without pagination or commit details. The separate **Compare with Current** action shows a combined patch.
- File actions operate on one selected file. Cherry-picking or reverting selected changes supports regular modified files from single-parent commits, requires a clean repository and does not create a commit. Restoring a revision also requires a clean repository. Patch export does not support root commits.
- Interactive rebase does not support merge commits or reordering. `reword` cannot be combined with `squash` or `edit` in one rebase. After an `edit` stop, use `git commit --amend` and `git rebase --continue`. Dropping a root commit is not supported.
- Regex and exclude filters, and commit highlighting are not implemented. Hexadecimal searches can be slow in large repositories. Revision content is read as UTF-8 and is unsuitable for binary diffs.
- Context menus and Git integrations have automated coverage but have not all been verified interactively in a VS Code Extension Development Host. IDEA Git Graph is not a complete replacement for IntelliJ IDEA or Git Graph.

## Troubleshooting

- **Graph is empty or unavailable:** open a local Git repository, trust the workspace, ensure Git is on `PATH`, and enable the built-in Git extension. An empty repository has no commits to display.
- **Changes are missing:** refresh Source Control or reload the graph; load more commits or clear filters if necessary.
- **An action fails:** read the VS Code error message and inspect the repository state with `git status`. Resolve conflicts before continuing or aborting the operation.
- **Remote operation fails:** check the remote URL, network connectivity and Git authentication. Remote-tracking refs do not update until fetched.
- **Blame is missing:** verify the setting is enabled and the file belongs to a repository with committed history.

## Development

From the project directory:

```sh
npm install
npm run compile
npm test
code --extensionDevelopmentPath="$(pwd)"
```

Open a Git repository in the Extension Development Host. Use `npm run watch` during development and reload the host after changes.

## License

MIT. See [LICENSE](LICENSE).
