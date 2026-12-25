# IDEA Git Graph for VS Code

Follow a change from a line of code to the commit that introduced it, compare branches, and prepare your next commit without leaving VS Code. IDEA Git Graph brings IntelliJ IDEA–style Git workflows to the editor with native VS Code theme colors, fonts, and icons.

- **Git Graph** puts branches, commit history, and changed files side by side.
- **Changes Plus** brings staging, commit checks, signing, and publishing into Source Control.
- **History and recovery tools** let you rewrite local commits, find regressions, and recover a lost branch tip.
- **The three-way merge tool** lets you resolve conflicts and stage the result one file at a time.

[Get started](#getting-started) · [Graph](#commit-graph-and-navigation) · [Branches](#branches-tags-and-worktrees) · [Committing](#changes-plus-and-committing) · [Recovery](#history-editing-and-recovery) · [Diffs and patches](#diffs-file-history-and-patches) · [Merge](#resolve-conflicts-with-the-three-way-merge-tool) · [Signing](#signing-and-verification) · [Commands](#commands-and-keyboard-shortcuts) · [Settings](#extension-settings)

## Getting started

1. Use VS Code 1.85 or later with the built-in **Git** extension enabled and Git on your `PATH`.
2. In **Extensions**, search for `@id:ronlievens.idea-git-graph` and select **Install**. If you have a packaged extension, choose **Extensions → … → Install from VSIX…** and select the `.vsix` file.
3. Open a local Git repository. Grant workspace trust if you trust its contents.
4. Open **Source Control** and click **Git Graph** in the toolbar, or run **IDEA Git Graph: Git Graph** from the Command Palette. Choose a repository if prompted.
5. Select a commit, then click a changed file to open its diff.

**Optional sidebar setup.** To use Changes Plus exclusively, right-click a view heading in Source Control and uncheck **Changes**. Leave **Changes Plus** checked and keep the built-in Git extension enabled. Use the same menu to restore the view.

![Git Graph overview](assets/screenshots/git-graph-overview.png)

*The graph is filtered to master while linux-7.3.y remains checked out. The right pane shows the selected merge commit.*

## Commit graph and navigation

### Find a commit

| Control | How to use it |
| --- | --- |
| **Branch or tag** | Narrow the sidebar. Click a branch or tag once to filter the log to its history. Double-clicking checks it out. |
| **Text or hash** | Search commit messages or enter a hash prefix. Enable **Cc** for case-sensitive messages or `.*` for an extended regular expression. Turn off regex for hash lookup. |
| **Branch** | Pick a reference or choose **All branches** to clear the filter. |
| **User** | Choose an author from the loaded commits. Clear with **All users**. |
| **Date** | Choose a starting point or **Any time**. |
| **Paths** | Enter a repository-relative path such as `src/parser.ts`. Submit an empty value to clear it. |

Combine filters to narrow the results. The graph starts loading 100 commits by default while the panel opens. Later batches cover about 2.5 screens. Scroll near the bottom to load older commits automatically, or press **End** or **Page Down** at the bottom. Drag the pane dividers to give long messages or filenames more space.

### Read the graph

- Follow the colored lines through forks and merges. Colors come from the theme's chart palette and can change along a branch. Follow the connecting lines to identify parents.
- A badge such as `origin & main` means the same-named remote and local branches point to this commit. A `+N` counts additional names. A tag icon beside a branch indicates tags on the same commit. Hover over the badge for the full list.
- Click a row to inspect the message, author, revision, signature information when available, and changed files. Expand folders to browse the file tree.
- **Ctrl-click** (**Cmd-click** on macOS) toggles individual commits. **Shift-click** selects a range. With exactly two selected, look for **COMPARE**, then open a file or choose **Open multi-file diff**. Press **Esc** outside a text field to clear the selection.

## Branches, tags, and worktrees

### Switch branches and compare tips

1. Double-click a branch in the sidebar or use its checkout button. Check the target in the confirmation.
2. For a remote branch, Git Graph creates a tracking branch when its local name is free. If the name exists, switch to that local branch or supply a new tracking name.
3. To start from a commit, right-click it and choose **Checkout...**. A single branch tip is selected automatically. With several tips, choose a branch or detached HEAD. A commit without a branch tip and a tag checkout both detach HEAD. Create a branch before building on that revision.

Right-click a branch for **Compare with Current**. To compare any two tips, run **Compare Branches...**, choose left and right branches, then pick **Files** for a diff or inspect commits unique to either side (up to 500 per side).

### Create, integrate, and publish

| Goal | Action |
| --- | --- |
| Start a branch | Right-click the starting commit or branch, choose **Create Branch...**, and enter a name. Check which branch is active before committing. |
| Merge | Check out the destination, right-click the source, then choose **Merge into Current...**. |
| Rebase | Check out your topic branch, right-click its new base, then choose **Rebase Current onto Here...**. This rewrites the topic branch's commits. |
| Update from upstream | Run **Update Project** on a branch with an upstream. The default strategy is rebase. Choose merge or fast-forward only in [settings](#extension-settings). |
| Manage remotes | Run **Manage Remotes** to add or remove a remote, fetch all and prune, or push or pull a named branch. Right-click a remote branch for targeted fetch, pull, push, or deletion. |
| Mark a release | Right-click a commit, choose **Create Tag...**, and enter a name. Right-click the tag to push it, delete it locally, or delete it on a remote. |
| Remove a branch | Right-click the local or remote branch and choose the matching delete action. **Force Delete** can lose commits unique to an unmerged local branch. |

Update Project and branch rebase use Git autostash by default. Set VS Code's `git.autoStash` explicitly to `false` to disable it. If restoring your edits causes conflicts, Git keeps the stash. Resolve the files and check **Stashes** before applying anything again.

### Work in two branches at once

1. Run **Add Worktree...**. Pick a local branch unused by other worktrees or **Create new branch from HEAD…**.
2. Enter an absolute path for the new folder.
3. In the graph's **Worktrees** section, click the other worktree and choose **Open in New Window**. The current folder is omitted.
4. Use **Lock** to protect a linked worktree or **Unlock** to release it. To remove an unused, unlocked linked folder, choose **Remove Worktree** and confirm. Save or commit its work first.

For repositories with **Submodules**, use **Sync** to synchronize configuration, **Update** to update the checkout, or the open-folder button to work in a separate window.

## Changes Plus and committing

1. Open **Source Control → Changes Plus**. Select the repository if several are open. Use **View as Tree** or **View as List** in the view toolbar.
2. Click a file to review its diff. Use **+** to stage or **−** to unstage a file, folder, or group. **Open Changes** on a group opens its diffs together.
3. Review **Staged Changes**. A partially staged file appears in both groups. Only its staged edits go into the commit. If nothing is staged, **Stage All and Commit** includes untracked files too.
4. Enter a message or use **Commit History** to reuse a recent one. Open the gear for **Commit Options**.
5. Choose **Commit** or press **Ctrl+Enter** (**Cmd+Enter** on macOS) in the message field.

![Changes Plus commit menu](assets/screenshots/changes-plus.png)

*Open the arrow beside Commit to create a patch, stash changes, or toggle signing.*

### Choose what happens at commit time

- **Commit Options** lets you override the author with `Name <email>`, amend the last commit, add a sign-off, or sign with Git. **Commit Checks** offers formatting, organizing imports, and checking added lines for TODO or FIXME. **After Commit** can push to upstream or a chosen remote.
- Open the arrow beside **Commit** for **Commit & Push**, **Commit & Sync**, **Create Patch**, or **Stash Changes**. The menu also toggles **Amend**, **Sign-off**, and **GPG/SSH Sign**. If a push or sync fails after a successful commit, retry the network operation.
- On a clean branch without an upstream, choose **Publish Branch**. When ahead or behind, **Sync Changes** shows outgoing and incoming counts. Its arrow offers **Push** and **Pull** separately.

**Force push after a rewrite.** Run **Push (Force)** for the current branch or right-click a local branch with an upstream and choose **Push (Force)...**. This separate action uses `--force-with-lease` and, on Git 2.30 or newer, `--force-if-includes`, checks local and target names against `git.branchProtection`, and honors `git.confirmForcePush`. Verify the destination carefully. Replacing remote history can remove other people's commits.

### Save work in a stash

Choose **Stash Changes** and optionally enter a message. In the graph, expand **Stashes** and find the entry by its message.

- **Apply** restores changes and keeps the entry. **Pop** removes it after successful application.
- **Create Branch from Stash...** checks out a new branch at the stash's original base, applies the changes, and drops the entry on success.
- **Drop** deletes the entry without applying it.

## History editing and recovery

Before rewriting shared history, coordinate with collaborators. Create a backup branch at the current tip so you can return to it.

### Choose a commit action

Right-click a commit or a selection in the graph.

| Goal | Action and result |
| --- | --- |
| Bring a change onto this branch | **Cherry-Pick Commit...** applies the selected commit here. A multi-selection must form one ancestor chain and is applied oldest first. |
| Reverse published work | **Revert Commit...** records an inverse change in a new commit. |
| Correct the latest commit | Stage edits and choose **Amend HEAD with Staged Changes...**. **Undo Commit...** moves a single-parent HEAD back one commit and leaves changes staged. |
| Correct an earlier commit | Use **Edit Commit Message...** or stage corrections and choose **Fixup Commit...** or **Squash Commit...**. Create a follow-up commit only or run autosquash immediately. |
| Combine existing commits | Select consecutive commits, choose **Squash Selected Commits...**, and enter the combined message. |
| Remove unwanted commits | Choose **Drop Commit...** or **Drop Commits...** to rewrite the branch without them. |
| Move the branch tip | **Reset to Commit...** offers reset modes. Soft keeps changes staged, mixed resets the index, and hard also replaces tracked working files. |

For multi-commit cherry-pick, revert, squash, or drop, use a full clone with a clean working tree, an attached branch, and no operation in progress. For revert, squash, and drop, select commits on the current first-parent history. The range through HEAD must exclude merges and the selection must exclude the root.

### Interactive rebase

1. Right-click the commit **before** the first commit you want to change. Choose **Interactively Rebase from Commit...**. The selected base stays unchanged. Use a linear range through HEAD.
2. Answer the prompt for each subsequent commit, oldest first. Use `pick` to keep it, `reword` to replace its message, `edit` to pause, or `drop` to remove it. Use `fixup` or `squash` to fold it into a preceding kept commit. Fixup discards the folded message.
3. Review the proposed sequence and confirm. Run separate passes if you need both `reword` and either `squash` or `edit`.
4. At an edit stop, make and stage corrections, run `git commit --amend`, then `git rebase --continue`. For conflicts, use the [merge tool](#resolve-conflicts-with-the-three-way-merge-tool).

### Recover a lost commit with the reflog

1. Click the history icon beside the graph filters or run **Show Reflog**. The Quick Pick shows up to 200 recent local HEAD movements.
2. Search by action, message, author, or short hash. Look for **Unreachable** entries after a reset or rebase.
3. Use the row's diff button to **Compare with Current (HEAD)**. Reopen the picker and choose **Create Branch Here...** to check out a recovery branch at that revision.
4. Alternatively, press **Enter** on an entry for cherry-pick, detached checkout, or soft, mixed, and hard reset. Save local work before switching or resetting.

### Find a regression

Right-click a known bad commit and choose **Start Bisect (Mark Bad)**. Pick a known good commit or tag. Test each checkout and use the status bar to mark it good, bad, or skipped. **Bisect: Run Command...** accepts a program and arguments without a shell (exit 0 for good, 125 to skip). Choose **Bisect: Reset (Stop)** to return to the original checkout.

## Diffs, file history, and patches

### Trace a file or selection

In Explorer, right-click a file and open **Git → Show History**. Select a revision to compare **Before** and **After**. File history follows renames. For a smaller scope, select lines in the editor, right-click, and choose **Show History for Selection**. Both views load about 2.5 screens per batch (50–250 commits). Scroll near the bottom to load older commits automatically, or press **End** or **Page Down** at the bottom.

![File history with a side-by-side diff](images/file-history.png)

*Selecting a commit shows the file before and after that change.*

Use **Git → Annotate with Blame** for line attribution or enable inline blame in settings for the active line. The Explorer submenu also compares a file with a revision, branch, or tag.

![Explorer Git submenu](images/git-context-menu.png)

*The Git submenu groups file history, comparisons, and repository actions in Explorer.*

In a commit's changed-files tree, right-click a file to compare it with local work, view changes against a parent, or open **History up to Here**. Check the destination before restoring content.

- **Get from Revision** replaces the working copy of an existing tracked file. **Restore File from Revision...** replaces both the staged and working copies.
- **Cherry-Pick Selected Changes** and **Revert Selected Changes...** apply the file change forward or backward to the index and working tree. Review the staged result before committing.

### Create and apply a patch

| Source | How to export |
| --- | --- |
| Local work | Choose **Create Patch** in Changes Plus or the Command Palette. Pick **All changes**, **Staged changes**, or **Unstaged changes**. Resolve conflicts first. Stage new files to include them. |
| Commits | Select one or more non-merge commits and right-click **Create Patch...**. The file contains mail-formatted patches, oldest first. |
| One file | Right-click the changed file in commit details and choose **Create Patch...**. |

Save the patch, then open the destination repository. Save outstanding editor changes and run **Apply Patch**. Select the patch file. This applies changes with `git apply`. Review and commit the result yourself.

If the initial attempt fails cleanly, nothing has changed. **Try 3-Way Merge** can leave staged changes or conflicts. **Apply with Rejects** applies matching hunks and writes rejected ones to `.rej` files. Inspect those files and finish the edits manually.

## Resolve conflicts with the three-way merge tool

1. Click the Git operation indicator in the status bar. Choose **Conflicts Dashboard** for the file list or **Open in 3-Way Merge Tool** for a conflicted file.
2. Review **Yours** on the left and **Theirs** on the right. During a rebase, Yours is the branch being built and Theirs is the commit being replayed.
3. Choose **Apply All Non-Conflicting**. Move between conflicts with **F7** and **Shift+F7**. Accept a side with the arrows or edit **Result** in the middle. Use **Undo** and **Redo** to revise your choices.
4. Check the result for leftover markers and choose **Apply & Stage**. Repeat for each file.
5. Return to the operation indicator to continue the merge, rebase, cherry-pick, or revert. **Abort** cancels the operation. **Skip Commit** omits the current commit where supported.

![Three-way merge tool](assets/screenshots/three-way-merge.png)

*The editable result sits between the two versions, with controls for each conflicting change.*

## Signing and verification

1. Configure your signing key in Git. For OpenPGP, install GnuPG and set Git's `user.signingkey` to the fingerprint of your signing key. Git Graph recognizes `gpg.openpgp.program` and `gpg.program` for key management.
2. In Changes Plus, enable **GPG/SSH Sign** to ask Git to sign the commit using its configured format. **Sign-off** adds a `Signed-off-by` trailer and provides no cryptographic signature.
3. Select a commit to inspect its signature and signatures on associated signed tags. For missing OpenPGP keys, open **PGP Keys → Repository Keys → Scan Repository**. The scan covers up to 2,000 recent commits across refs and OpenPGP-signed tags.
4. Choose **Lookup & Import** to preview a missing public key. Verify its full fingerprint independently before trusting it. Import and trust are separate decisions.
5. Use **External PGP Keys...** to copy a fingerprint, revoke trust, or delete an external public key. **Trust Key** locally signs the verified key using your own GPG key. Revoke Trust only clears legacy ownertrust. Manage local certifications in GnuPG.

![PGP Keys showing imported public keys and repository scan results](assets/screenshots/pgp-keys.png)

*Check trust status and copy fingerprints under Imported External PGP Keys. Use Lookup & Import for missing keys under Repository Keys.*

## Commands and keyboard shortcuts

Search for **IDEA Git Graph** in the Command Palette. For actions that need a selection, use the menu shown below. You can assign shortcuts in Keyboard Shortcuts.

| Command | Command ID | Windows / Linux | macOS |
| --- | --- | --- | --- |
| Git Graph | `ideaGitGraph.open` | — | — |
| Update Project | `ideaGitGraph.updateProject` | — | — |
| Compare Branches... | `ideaGitGraph.compareBranches` | — | — |
| Manage Remotes | `ideaGitGraph.manageRemotes` | — | — |
| Add Worktree... | `ideaGitGraph.addWorktree` | — | — |
| Stash Changes | `ideaGitGraph.stash` | — | — |
| Push (Force) | `ideaGitGraph.pushForce` | — | — |
| Create Patch | `ideaGitGraph.createPatch` | — | — |
| Apply Patch | `ideaGitGraph.applyPatch` | — | — |
| Show Reflog | `ideaGitGraph.showReflog` | — | — |
| PGP Keys | `ideaGitGraph.openPgpKeys` | — | — |
| External PGP Keys... | `ideaGitGraph.manageExternalPgpKeys` | — | — |

### View and context commands

Availability depends on the selected item and repository state. These commands have no extension-defined global shortcuts.

| Where | Commands |
| --- | --- |
| Changes Plus toolbar | View as Tree · View as List · Refresh |
| Editor selection | Show History for Selection |
| Graph branch or commit | Checkout... · Merge into Current... · Rebase Current onto Here... · Create Branch... |
| Graph branches | Compare with Current · Delete Branch... · Delete Remote Branch... · Push (Force)... · Push Branch · Fetch Remote · Pull Remote |
| Commit and tag menus | Create Tag... · Delete Tag... · Push Tag... · Delete Tag on Remote... |
| Graph stashes | Apply Stash · Pop Stash... · Drop Stash... · Create Branch from Stash... |
| Command Palette with graph open | Stash Changes · Manage Remotes... |
| Commit | Cherry-Pick Commit... · Revert Commit... · Reset to Commit... · Interactively Rebase from Commit... · Edit Commit Message... · Fixup Commit... · Squash Commit... |
| HEAD and history | Amend HEAD with Staged Changes... · Undo Commit... · Drop Commit... |
| Commit selection | Squash Selected Commits... · Cherry-Pick Selected Commits... · Copy Revision Number · Create Patch... · Revert Commits... · Drop Commits... |
| Bisect | Start Bisect (Mark Bad) · Bisect: Mark Good · Bisect: Mark Bad · Bisect: Skip · Bisect: Reset |
| Changed file | Open Changes · Open Revision · Copy Path · Show Diff in New Tab · Compare with Local · Compare Before with Local · Edit Source |
| File actions and history | Restore File from Revision... · Cherry-Pick Selected Changes · Revert Selected Changes... · Create Patch... · Get from Revision · History up to Here · Show Changes to Parents |
| Explorer → Git (files) | Commit... · Add · Annotate with Blame · Show Diff · Compare with Revision... · Compare with Branch or Tag... · Show History · Show Current Revision · Rollback... |
| Explorer → Git (branches) | Push... · Pull... · Fetch · Merge... · Rebase... · Branches... · New Branch... · New Tag... · Reset... |
| Explorer → Git (repository) | Stash Changes · Unstash Changes... · Manage Remotes... · Clone... |

### Shortcuts inside views

| Focus | Keys | Action |
| --- | --- | --- |
| Commit list | ↑ / ↓, then Enter | Move focus, then select the commit. |
| Graph | Ctrl-click / Cmd-click, Shift-click, Esc | Toggle a commit, select a range, or clear the selection. |
| Changes Plus message | Ctrl+Enter / Cmd+Enter | Commit or amend while that action is active. |
| File history row | Enter or Space | Show the selected revision. |
| Three-way merge | F7 / Shift+F7 | Next or previous conflict. |

## Extension settings

In Settings, search for `@ext:ronlievens.idea-git-graph` or use these keys in `settings.json`.

| Setting | Default | Description |
| --- | --- | --- |
| `ideaGitGraph.updateProject.strategy` | `rebase` | Choose how Update Project integrates upstream changes. `rebase` replays local commits, `merge` allows a merge commit, and `ff-only` requires a fast-forward. |
| `ideaGitGraph.inlineBlame.enabled` | `false` | Show Git blame information after the active editor line. |
| `ideaGitGraph.pageSize` | `100` | Initial graph batch size (20–500). Later batches use the panel height (50–250 commits), with an explicitly configured value as the minimum. |

<!-- MANUAL SCREENSHOTS TODO:
- [ ] assets/screenshots/three-way-merge.png — 1600 × 900 (16:9). Show Yours, Result, Theirs, an unresolved hunk, and Apply & Stage.
-->
