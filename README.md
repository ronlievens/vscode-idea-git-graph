# IDEA Git Graph for VS Code

1. **Maximum IntelliJ IDEA Git Feature Parity in VS Code.** Follow a change from its first commit through review, conflict resolution and release. Stage files, rewrite local history, sign commits and recover lost work in one editor. The extension requires no account, collects no telemetry and puts no features behind a paywall.
2. **100% Dynamic VS Code Theme Variables.** The graph, file lists, diffs and merge editor use native `--vscode-*` tokens from the active light, dark or high-contrast theme. The IntelliJ-style timeline blends chart colors with the editor background for soft pastel lanes.
3. **High Performance at Scale.** Designed for repositories with over a million commits, such as the Linux kernel, the graph loads refs and history in parallel, detects Git commit-graphs and sizes each page to your viewport. Cancellable Jump arrows let you skip thousands of rows. An LRU cache speeds up repeat visits, and `AbortController` stops obsolete Git processes. [How history loads](#large-repositories) explains the limits and caches.

![Git Graph with a branch sidebar, a jump to a child commit and split commit details](assets/screenshots/git-graph-overview.png)

[Start](#quick-start) · [Graph](#read-the-commit-graph) · [Changes Plus](#commit-with-changes-plus) · [Branches](#branches-and-remotes) · [History](#file-and-selection-history) · [Merge](#three-way-merge) · [Rebase](#interactive-rebase) · [Recovery](#reflog-and-bisect) · [Signing](#signatures-and-pgp-keys) · [Commands](#commands-and-shortcuts) · [Settings](#settings)

## Quick start

1. Install Git on your `PATH` and enable the built-in **Git** extension in VS Code 1.85 or later.
2. Search Extensions for `@id:ronlievens.idea-git-graph` and install it, or use **Extensions → … → Install from VSIX…** with a packaged build.
3. Open a local repository you trust. In **Source Control**, click **Git Graph** or run **IDEA Git Graph: Git Graph** from the Command Palette. Select the repository if prompted.
4. Click a commit, then open a changed file to review its diff. To prepare your own commit, open **Source Control → Changes Plus**.

You can hide the standard **Changes** view by right-clicking a Source Control view heading. Keep **Git** enabled. Remote operations use your Git credentials. Fetching remote data and looking up public keys require network access.

## Read the commit graph

### Find a revision

The left tree selects refs. The top bar filters history. **Single-clicking a branch or tag leaves the log unchanged**, so you can inspect its context menu without losing your place. Double-click to check it out. Use **Branch or tag** to search the tree.

Local branches, branches under each remote and tags appear newest first. Worktrees use the checked-out commit’s time when available. Stashes follow Git’s order, starting at `stash@{0}`. The sidebar hides empty **Tags**, **Stashes** and **Worktrees** groups.

| Top filter | How to narrow the log | How to clear it |
| --- | --- | --- |
| Branch | Choose a branch or tag | Select **All branches** for Git’s `--all` scope |
| Text or hash | Type a message fragment or hash prefix. **Cc** matches case and `.*` enables extended regular expressions. Turn regex off for hashes. | Empty the field |
| User | Pick an author from the loaded commits | Select **All users** |
| Date | Choose a starting date | Select **Any time** |
| Paths | Submit a repository-relative path such as `src/cache/tiles.ts` | Submit an empty path |

Filters combine. If a revision seems missing, clear the path, user, date and text filters as well as the branch filter.

### Follow parents and children

Follow connecting lines through a merge. Lane colors can change along a branch. A combined badge such as **origin & main** marks matching tips. Hover to see all names when a badge shows **+N** or a tag icon.

By default, an edge spanning more than 16 rows breaks into two **Jump arrows**, freeing the lane for nearby commits.

- Click **`v`** below the child to go to its parent. Click **`^`** above the parent to return to the child. If commit dates put a parent above its child, the arrow points upward to that parent.
- Hover or focus an arrow for the destination subject and author. An unloaded destination shows its short hash. You can also click a parent hash in **Commit Details**.
- For an unloaded target, Git Graph verifies the commit and seeks through history in batches of 1,000. The banner counts loaded commits. Choose **Cancel** to stop. A successful jump selects the row and briefly highlights it. Scrolling respects reduced motion.

Open **Presentation Settings** (the eye icon, `$(eye)`, at the right of the toolbar) and uncheck **Collapse Long Edges (Jump Arrows)** for continuous lines. The layout changes immediately without another Git query. VS Code remembers the choice in `ideaGitGraph.graph.collapseLongEdges`.

### Inspect and compare commits

The right-hand **Commit Details** pane has two independently scrolling sections. Drag the horizontal splitter to resize them. The webview remembers the split.

- **Top** — Browse changed files and open diffs. For commits with more than 1,000 files, choose **Show all** to expand the list.
- **Bottom** — Copy the hash, follow parent links and check the author, committer, date and signatures. The full subject and message follow the metadata.

Ctrl-click (Cmd-click on macOS) to toggle rows or Shift-click for a range. Select exactly two commits to see **COMPARE**. Open an individual file or choose **Open multi-file diff**. Press Esc outside a text field to clear the selection.

## Commit with Changes Plus

![Changes Plus with commit options and checks in the tree view and the split menu in the list view](assets/screenshots/changes-plus.png)

*Changes Plus in VS Code’s Dark Modern theme with sample changes. The gear opens commit options on the left. The arrow beside Commit opens the action menu on the right.*

1. Pick a repository and choose **View as Tree** or **View as List**. Click a file for its diff or use **Open Changes** on a group. Image-based file icon themes supply their own icons. Font themes use built-in fallbacks.
2. Stage with **+** and unstage with **−** on a file, folder or group. A partially staged file appears in both lists. Only its staged edits enter the commit. With an empty index, **Stage All and Commit** also includes untracked files.
3. Enter a message or recall one from **Commit History**. Open the gear to review the settings below.
4. Choose **Commit** or press Ctrl+Enter (Cmd+Enter on macOS) in the message field. For **Commit & Push** or **Commit & Sync**, open the split-button menu. If the commit succeeds and the network step fails, retry only the network step.

| Control | What it does |
| --- | --- |
| Commit Options | Override the author with `Name <email>`, amend HEAD, add a sign-off trailer or request a GPG/SSH signature. |
| Commit Checks | Format modified files, organize imports and check added lines for TODO or FIXME markers. Review changes made by formatters. |
| After Commit | Leave the commit local or push to the upstream or a chosen remote. |
| Commit dropdown | Toggle Amend, Sign-off or GPG/SSH Sign, create a patch, stash changes or commit and publish. |
| Clean working tree | **Publish Branch** sets up an upstream. **Sync Changes** shows outgoing and incoming counts and offers separate **Push** and **Pull** actions. |

## Branches and remotes

Check out the destination branch before integrating another branch. Checking out a remote branch creates a tracking branch if its name is free. If it’s taken, choose the existing local branch or supply a different name. **Checkout...** on a commit lets you use a branch tip when available. Checking out a tag or a commit without a branch tip detaches HEAD. Create a branch to keep new work.

| Task | Steps |
| --- | --- |
| Start work | Right-click a branch or commit and choose **Create Branch...**. Verify the current branch before committing. |
| Compare tips | Use **Compare with Current** or run **Compare Branches...** and choose two tips. Review **Files** or up to 500 unique commits per side. |
| Merge | Right-click the source and choose **Merge into Current...**. |
| Rebase | On your topic branch, right-click the new base and choose **Rebase Current onto Here...**. This rewrites local commits. |
| Update | Run **Update Project** on a tracking branch. The default is rebase. See [Settings](#settings) for merge and fast-forward only. |
| Manage remotes | Add or remove remotes, fetch and prune, or push or pull a branch in **Manage Remotes**. Use a remote branch’s menu for targeted actions. |
| Tag a release | Choose **Create Tag...** on a commit. Use the tag menu to push it or delete it locally or remotely. |
| Delete a branch | Choose the local or remote delete action. Force-deleting an unmerged branch can lose unique commits. |

Update Project and branch rebase use autostash unless you explicitly set `git.autoStash` to `false`. If restoring edits conflicts, check **Stashes** before reapplying them.

**Push after a rewrite.** Coordinate with collaborators and verify the destination. Run **Push (Force)** for the current branch or choose **Push (Force)...** on a local branch with an upstream. This separate command uses `--force-with-lease` and, with Git 2.30 or later, `--force-if-includes`. It checks `git.branchProtection` and respects `git.confirmForcePush`. Replacing remote history can discard others’ commits.

### Worktrees, submodules and stashes

- **Worktrees** — Run **Add Worktree...**, select an unused local branch or create one from HEAD, then enter an absolute folder path. Open a linked worktree in a new window from the graph. The current folder is omitted. Lock a worktree to protect it or unlock it before removal. Save your changes first.
- **Submodules** — Use **Sync** to synchronize configuration, **Update** to update the checkout, or open the folder in another window.
- **Stashes** — Choose **Stash Changes** and enter an optional message. **Apply** keeps the stash. **Pop** removes it on success. **Create Branch from Stash...** restores work on a new branch at the original base and drops the entry on success. **Drop** deletes it without applying it.

## File and selection history

![File history with the selected revision’s previous and new tile cache settings side by side](assets/screenshots/file-history.png)

Right-click a file in Explorer and choose **Git → Show History**. Select a revision to read **Before** and **After** side by side. File history follows renames. To trace a particular block, select its lines in the editor and choose **Show History for Selection**. Scroll to load older revisions.

Use **Annotate with Blame** for line attribution or enable inline blame for the active line. In Explorer you can also compare against a revision, branch or tag. In Commit Details, right-click a file for **History up to Here**, parent diffs or a comparison with local work.

**Before restoring files**, save local edits. **Get from Revision** replaces the working copy of a tracked file. **Restore File from Revision...** replaces both the staged and working copies. **Cherry-Pick Selected Changes** and **Revert Selected Changes...** apply a file change forward or backward to both copies. Review the index afterward.

### Exchange patches

Choose **Create Patch** for all, staged or unstaged local changes. Resolve conflicts first and stage new files to include them. You can also export one changed file from Commit Details or select non-merge commits to create a mail-formatted patch series, oldest first.

In the destination repository, save outstanding edits and run **Apply Patch**. Review and commit the result of `git apply`. If the patch fails, **Try 3-Way Merge** can leave staged changes or conflicts. **Apply with Rejects** applies matching hunks and writes the rest to `.rej` files for manual resolution.

## Three-way merge

![Three-way merge with Yours, editable Result and Theirs showing two conflicts](assets/screenshots/three-way-merge.png)

1. Click the Git operation indicator in the status bar. Open **Conflicts Dashboard**, then choose **Open in 3-Way Merge Tool** for the file.
2. Compare **Yours** (left) with **Theirs** (right). During rebase, Yours is the branch being built and Theirs is the commit being replayed.
3. Choose **Apply All Non-Conflicting**. Use F7 and Shift+F7 to visit conflicts. Accept a side with the arrows or edit **Result** in the middle. Undo and redo are available.
4. Check for remaining markers, then **Apply & Stage** each resolved file. Continue the merge, rebase, cherry-pick or revert. **Abort** cancels the operation. **Skip Commit** omits the current commit where supported.

## Edit commit history

Create a backup branch before rewriting history. Right-click a commit or selection to choose an action. For published work, prefer a revert to preserve shared history.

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

1. Right-click the commit immediately **before** the range you want to edit. Choose **Interactively Rebase from Commit...**. The base stays unchanged. Use a linear range through HEAD.
2. Review each commit from oldest to newest. Choose `pick` to keep it, `reword` to change its message, `edit` to pause or `drop` to remove it. Both `fixup` and `squash` fold changes into a preceding kept commit. Fixup discards the folded message.
3. Confirm the plan. Use separate passes to combine reword with squash or edit. At an edit stop, stage the corrections, run `git commit --amend`, then `git rebase --continue`. For conflicts, follow [Three-way merge](#three-way-merge).

## Reflog and bisect

**Recover a lost tip.** Click the history icon beside the graph filters or run **Show Reflog**. Search up to 200 recent local HEAD movements by action, message, author or short hash. Check **Unreachable** entries after a reset. Use the diff button to compare with HEAD, then choose **Create Branch Here...** to preserve the recovered revision. Enter also offers cherry-pick, detached checkout and reset.

**Find a regression.** Right-click a known bad commit, choose **Start Bisect (Mark Bad)** and select a known good commit or tag. Test each checkout and mark it good, bad or skipped in the status bar. **Bisect: Run Command...** takes a program and arguments without a shell. Exit code 0 means good and 125 skips a revision. Finish with **Bisect: Reset (Stop)** to return to the original checkout.

## Signatures and PGP keys

1. Configure signing in Git. For OpenPGP, install GnuPG and set `user.signingkey` to your signing fingerprint. Key management honors `gpg.openpgp.program` and `gpg.program`.
2. Enable **GPG/SSH Sign** in Changes Plus to use Git’s configured signing format. **Sign-off** adds a `Signed-off-by` trailer and carries no cryptographic proof.
3. Inspect commit and tag signatures in Commit Details. For missing OpenPGP keys, open **PGP Keys → Repository Keys → Scan Repository**. The scan covers up to 2,000 recent commits across refs and OpenPGP-signed tags.
4. Use **Lookup & Import** to preview a public key. Verify its full fingerprint independently before granting trust. Importing alone does not grant trust.
5. In **External PGP Keys...**, copy fingerprints or delete external public keys. **Trust Key** locally signs the verified key with your own GPG key. **Revoke Trust** clears legacy ownertrust only. Manage local certifications in GnuPG.

## Large repositories

- **Startup** — Ref discovery and the initial history query run in parallel. Git Graph detects single and split commit-graphs and uses date ordering when available. It can show a preview while the remaining state loads.
- **Infinite scrolling** — The graph renders the visible window. An invisible 1 px sentinel marks the end of each list. The graph requests more history when you scroll within 150 px of the bottom. File history watches its sentinel to load the next page. Graph and file history request about 2.5 screens at a time, normally 50–250 commits. Scroll near the bottom or press End or Page Down there to load more.
- **Repeat visits** — A least-recently-used (LRU) cache holds up to 50 commit detail entries and 15,000 changed files. Ref caching tracks repository changes, including reftable updates.
- **Background work** — An `AbortController` cancels superseded Git processes and user-cancelled seeks. Repository refreshes wait for an active seek. Changes Plus reads live state from VS Code’s Git extension when available and patches the file list and diagnostic badges in place.

## Commands and shortcuts

Search for **IDEA Git Graph** in the Command Palette. The extension assigns no global shortcuts. It no longer binds **Ctrl+T** or **Cmd+T** to Update Project. Use the command IDs in **Keyboard Shortcuts** to create your own bindings.

| Command | Command ID |
| --- | --- |
| Git Graph | `ideaGitGraph.open` |
| Update Project | `ideaGitGraph.updateProject` |
| Compare Branches... | `ideaGitGraph.compareBranches` |
| Manage Remotes | `ideaGitGraph.manageRemotes` |
| Add Worktree... | `ideaGitGraph.addWorktree` |
| Stash Changes | `ideaGitGraph.stash` |
| Push (Force) | `ideaGitGraph.pushForce` |
| Create Patch | `ideaGitGraph.createPatch` |
| Apply Patch | `ideaGitGraph.applyPatch` |
| Show Reflog | `ideaGitGraph.showReflog` |
| PGP Keys | `ideaGitGraph.openPgpKeys` |
| External PGP Keys... | `ideaGitGraph.manageExternalPgpKeys` |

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
| Jump arrow | Tab, then Enter or Space | Focus an arrow to preview its destination, then jump. |
| Graph or file history | End or Page Down at the bottom | Request older commits. |
| Graph | Ctrl-click / Cmd-click, Shift-click, Esc | Toggle a commit, select a range, or clear the selection. |
| Changes Plus message | Ctrl+Enter / Cmd+Enter | Commit or amend while that action is active. |
| File history row | Enter or Space | Show the selected revision. |
| Three-way merge | F7 / Shift+F7 | Next or previous conflict. |

## Settings

In Settings, search for `@ext:ronlievens.idea-git-graph` or use these keys in `settings.json`.

| Setting | Default | Description |
| --- | --- | --- |
| `ideaGitGraph.updateProject.strategy` | `rebase` | Choose how Update Project integrates upstream changes. `rebase` replays local commits, `merge` allows a merge commit, and `ff-only` requires a fast-forward. |
| `ideaGitGraph.inlineBlame.enabled` | `false` | Show Git blame information after the active editor line. |
| `ideaGitGraph.graph.collapseLongEdges` | `true` | Collapse edges spanning more than 16 rows into clickable jump arrows. Disable for continuous branch lines. Change this in **Presentation Settings** (eye icon). |
| `ideaGitGraph.pageSize` | `100` | Initial graph batch size (20–500). Later batches use the panel height (50–250 commits), with an explicitly configured value as the minimum. |
