# IDEA Git Graph for VS Code

## Overview and key features

Use **IDEA Git Graph** to trace a bug from a line of code to the commit that changed it, compare revisions and prepare a fix without leaving VS Code. Open one repository or follow work across a multi-root workspace and its initialized submodules in a single timeline.

- **Review a change.** Search commit messages or changed lines, compare two revisions and follow a file across renames.
- **Prepare a commit.** Stage individual lines, group files into changelists and run checks before committing.
- **Investigate a regression.** Inspect line authors, test commits with bisect and use the reflog to review recent Git actions.
- **Integrate changes.** Compare branches, review outgoing commits before pushing and resolve conflicts in a three-way editor.
- **Local by default.** No paywalls, extension account or telemetry. Local workflows use Git and VS Code’s built-in Git extension.
- **Privacy.** Author avatars fall back to initials. Optional remote lookups use hashed email addresses or public Git-host noreply usernames; disable them for strict offline or air-gapped privacy. Configured issue links open in your browser when you follow them.
- **Local reviews.** Review threads remain local and can be exported or imported as deterministic JSON. Optional provider delegation requires an explicitly installed VS Code extension and adds no account or network service.
- **Themes.** Webview colors use native `--vscode-*` tokens, including high-contrast variants.

![Git Graph with branches on the left, the selected commit in the log and its changed file on the right](assets/screenshots/overview.png)

[Start](#quick-start) · [Git Console](#git-console) · [Graph](#read-the-commit-graph) · [Statistics](#history-statistics) · [Changes Plus](#commit-with-changes-plus) · [Branches](#branches-and-remotes) · [Editor insights](#visual-code-insights-editor-layer) · [History](#file-and-selection-history) · [LFS](#git-lfs) · [Merge](#three-way-merge) · [Rebase](#interactive-rebase) · [Recovery](#reflog-and-bisect) · [Signing](#signing-and-verification) · [Performance](#large-repositories) · [Commands](#commands-and-shortcuts) · [Settings](#extension-settings) · [Troubleshooting](#troubleshooting-and-known-issues)

## Requirements

- VS Code 1.85.0 or later in the 1.x series, with the built-in **Git** extension enabled.
- Git on your `PATH` and a trusted workspace. Restricted Mode disables this extension. Only trust folders whose contents you know.
- No separate runtime or API key is required for basic use. Install Git LFS for LFS operations and configure your signing tools if you sign commits.

The extension activates after VS Code finishes starting or when you run **Git Graph**. It works across programming languages. Explorer actions target local files and folders. Line history and blame work best on tracked text files, and CodeLens requires language support for document symbols.

To check your setup, open **Terminal > New Terminal** in the project folder. Run `git --version` to check Git is available and `git status` to see which branch and working tree you’re about to use.

## Installation

Open **Extensions** with `Ctrl+Shift+X` (macOS `Cmd+Shift+X`), search for `@id:ronlievens.idea-git-graph` and select **Install**.

Alternatively, open **Quick Open** with `Ctrl+P` (macOS `Cmd+P`), enter `ext install ronlievens.idea-git-graph` and press **Enter**. For a packaged build, choose **Extensions > … > Install from VSIX…**.

## Quick start

For a guided tour, run **Welcome: Open Walkthrough...** from the Command Palette and choose **Get started with IDEA Git Graph**. The four steps cover the commit graph, changelists and Shelf, three-way merge and reflog undo.

### Review your first change

1. Open a local repository and select **Source Control**.
2. Click **Git Graph** in the Git toolbar or open the Command Palette with `Ctrl+Shift+P` (macOS `Cmd+Shift+P`) and run **IDEA Git Graph: Git Graph**. Pick a repository if prompted.
3. Select a commit. In **Commit Details**, open a changed file to see its diff. Follow a parent hash to see what came before it.
4. To compare two commits, select the first and Ctrl-click the second (Cmd-click on macOS). Under **COMPARE**, choose **Open multi-file diff**. Press Esc in the graph to clear the selection.

![Command Palette filtered to IDEA Git Graph commands](assets/screenshots/command-palette.png)

To review your own work before committing, open a modified file in **Changes Plus**, check the diff and stage the changes you want with **+**. [Review the commit options](#commit-with-changes-plus) before you commit.

Starting without a repository? In **Source Control → Changes Plus**, choose **Open Folder**. If the open folder has no Git repository, choose **Initialize Repository** to start tracking it.

You can hide the standard **Changes** view by right-clicking a Source Control view heading. Keep **Git** enabled. Remote operations use your Git credentials. Fetching remote data and looking up public keys require network access.

### Review a branch or local PR ref

In **Git Graph**, right-click a branch or commit and choose **Review Branch / Compare with Base**. Select the base branch to compare with the selected branch or commit. The **IDEA Git Review** view in Source Control lists changed files; open one to see a native diff without checking out either revision. The review list keeps viewed state and can be filtered to a pair of commits.

Add inline or multi-line comments in the diff or a working-tree editor. Threads, replies, resolved state and suggestions are stored locally in workspace state. **Submit Local Review Thread** only marks a note as submitted in this local review; it does not upload or submit a review to a hosting service. Use **Export Review as Markdown...** to save the local notes. Suggestions can be applied to the working-tree file.

The review uses refs already available in the local repository, including `refs/pull/<id>/head` and `refs/merge-requests/<id>/head` when present. **Open PR Ref in Worktree** creates a detached linked worktree at the selected revision and opens it in a new VS Code window. These review actions do not make network requests or alter the current checkout.

If the matching GitHub or GitLab extension is active, Git Graph can also offer its existing PR/MR actions for the current branch, such as opening the provider review or its review threads. This delegates to commands advertised by that extension; local IDEA Git Review threads are not synchronized or submitted to the provider.

### Find the controls

- **Source Control** hosts **Changes Plus** and, after you browse a commit, **Repository at Revision**. The Changes Plus toolbar lets you refresh, open the graph, update the selected repository or apply a patch.
- Right-click a local file or folder in **Explorer** for the **Git** submenu. Right-click selected text in an editor for line history.
- **Git Graph** opens in an editor tab. Right-click a branch, commit or changed file for actions specific to your selection. During a Git operation, click the status bar indicator for recovery actions.

<!-- TODO: Capture screenshot showing two selected commits, the COMPARE file list and Open multi-file diff in one repository.
![Two selected revisions and the files that differ between them](assets/screenshots/compare-commits.png)
-->

### Choose where to start

| I want to… | Start here |
| --- | --- |
| Find when a line changed | Select the lines in the editor, right-click and choose **Show History for Selection**. |
| Review a folder before merging | Right-click the folder in Explorer and choose **Git > Compare Folder with Branch or Tag...**. |
| Commit two unrelated fixes separately | Open **Source Control > Changes Plus** and [assign changes to changelists](#changelists-and-shelf). |
| Check what will go upstream | Run **IDEA Git Graph: Push...** and [review outgoing commits](#review-a-push). |
| Recover a commit after a reset | Run **IDEA Git Graph: Show Reflog** and [create a branch at the old tip](#reflog-and-bisect). |

## Git Console

Run **IDEA Git Graph: Git Console** from the Command Palette. The panel shows the latest 500 Git processes started by the extension's process runner and history cursor in this session. Filter by repository or status, select **Hide reads** to suppress common background queries, or search commands and captured output. Expand **stdout / stderr** after a command finishes. **Copy Command** copies the masked command. **Cancel** interrupts a running process and can leave an operation such as a rebase in progress. **Clear** forgets the entries without stopping processes.

A failed read can be harmless. For example, Git returns exit code 1 when `git config --get commit.template` finds no configured template. Expand the output and check which command failed before retrying an operation.

The console keeps a 50 KiB preview per stream in memory. **Show more** expands the searchable text while a larger capture is available in the shared 12 MiB cache. Capture stops at 256 Ki characters per stream and discards incomplete trailing lines at the limit. The console never records stdin. It masks recognized credentials and secret environment values, but arbitrary file contents and commit messages can still contain private data. Review output before sharing.

![Git Console showing the command, exit status, duration and expanded Git directory output](assets/screenshots/git-console.png)

## Read the commit graph

### Find the commit that introduced a change

1. Choose one repository. Enter `diff:"timeout"` to find commits whose added or removed lines match `timeout`. Use `code:"timeout"` to find changes in the number of occurrences instead.
2. Add `path:src` to narrow the results to the `src` directory. Select a commit and open a file in **Commit Details** to check the surrounding lines.
3. Follow a parent hash to inspect the preceding state. Clear the query to return to the full log.

### Multi-repository history

![All Repositories with a unified timeline, grouped refs and repository badges](assets/screenshots/multi-repo-graph.png)

With multiple local repositories open in VS Code, use the graph toolbar’s **Repository** selector to switch roots or choose **All Repositories**. The combined log merges pages by committer date. Each row shows its repository by default. The sidebar groups refs by root, including initialized submodules available through VS Code’s Git extension.

If a repository fails to load, the graph warns you and keeps the other repositories visible. Refresh to retry.

Select a row or ref to open its single-repository graph. Right-click a row to check out, cherry-pick, reset, create a branch or open the push dialog for its repository. Ctrl-click (Cmd-click on macOS) two commits from the same repository to open their changes. The first commit is the base.

Filter all selected repositories by author, inclusive dates, message or hash prefix. Enable `.*` for regular expressions against messages and hashes. Each repository has its own checkbox, branch selector, relative path and status indicator. Hover over the indicator for error details. Results appear as repositories finish and may reorder while others are loading.

### History statistics

![Monthly activity and churn for a folder, with the bisect banner, suspect range and tested commits](assets/screenshots/history-statistics-bisect.png)

In a single repository, click the **History statistics** chart icon. Choose **File** or **Folder** for the current checkout, or **Branch** for a local or remote branch. The chart lists the five most active contributors.

- Each column shows an active month by commit date. Blue counts commits. Green and red show lines added and deleted on a separate, shared scale.
- Hover for totals and monthly contributors. Click a month to replace the graph filters with that scope and date range. Paths containing commas are unsupported.

### Presentation settings

Open the eye menu to hide or reorder **Graph**, **Subject**, **Author**, **Date**, **Hash** and **Repo**. The arrows move visible columns left or right. At least one column stays visible. **Show Timeline** adds a date slider across loaded commits. Load older pages to extend its range.

**Show Author Avatars** displays author initials and, when available, remote images. `ideaGitGraph.avatars.local.enabled` (enabled by default) controls deterministic initials badges, while `ideaGitGraph.avatars.remote.enabled` (enabled by default) controls lookups: Gravatar receives a SHA-256 email hash, while recognized GitHub noreply addresses resolve to public profile images. Remote failures fall back to local initials only when local avatars are enabled. Disabling both settings removes the avatar slot entirely and prevents outbound avatar requests. Images are fetched by the Extension Host, limited to raster formats and 128 KiB, and cached locally.

In a single repository you can highlight commits matching your Git email and dim merge subjects. Enable **Show Cherry-Picked** to compare the filtered branch or a branch you choose with HEAD. A double check marks equivalent patches.

### Graph shortcuts

Focus a commit row in a single repository. Text fields keep their normal editing keys.

| Key | Action |
| --- | --- |
| `j` / ↓, `k` / ↑ | Select the next or previous commit |
| Enter | Focus the first changed file. Press Enter again to open its diff or submodule graph |
| `c` | Cherry-pick the focused commit |
| `b` | Create a branch at the focused commit |
| `r` | Start interactive rebase from the focused commit |
| `f` | Create a fixup for the focused commit using staged changes |
| `u` | Review and undo the last Git action via the reflog |
| `/` | Focus the search and filter field |

### Graph presentation

- **Collapse Linear Branches** groups consecutive commits between branch points, merges and refs. Click a group to expand it. **Load older commits** extends a short folded view.
- **Highlight Current Branch** marks commits reachable from HEAD, including merged history.
- **Show My Branches** includes local and remote branches with at least one ancestor or tip authored under your configured Git name or email. A shared ancestor counts.
- Select a commit to see containing branches in its details, or right-click it and choose **Branches Containing Commit**.

### Find a revision

In a single repository, use **Branch or tag** to search the sidebar. One click highlights a ref without changing the log. Double-click to check it out. Branches and tags are ordered by creator date. Stashes follow Git’s order, starting at `stash@{0}`.

Right-click a local or remote branch to **Pin Branch** or **Unpin Branch**. Pins are saved per repository in the workspace. **Rename Branch...** applies to local branches and updates pins. The ↑ and ↓ counts show how far a local branch is ahead of or behind its upstream. Hover for the upstream name. Empty **Pinned**, **Tags**, **Stashes** and **Worktrees** groups are hidden.

Type a message fragment or hash prefix in the search bar. Combine it with filters, for example `fix author:"Ada Test" branch:main path:src,media after:last-7-days is:no-merges`. Use ↑ and ↓ to select a suggestion, Enter or Tab to accept it, and Escape to dismiss it. Delete a term to clear that filter. **Cc** matches case and `.*` enables regular expressions for messages.

| Query | Effect |
| --- | --- |
| `author:"Ada Test"` or `user:Ada` | Match an author |
| `message:"fix bug"` | Search only commit messages |
| `hash:ab1234` | Match a commit ID prefix |
| `branch:main` | Limit history to a ref |
| `path:"src,a b"` | Search comma-separated repository-relative paths |
| `after:2025-01-01 before:2025-01-31` | Include both dates |
| `date:last-30-days` | Set a relative start date |
| `code:"old value"` or `diff:"foo.*bar"` | Find occurrence count changes with Git `-S` or changed lines with `-G` |
| `is:first-parent`, `is:no-merges`, `is:collapsed` | Follow first parents, omit merges, or fold linear runs in Graph |

### Visual timeline

The **Show Timeline** setting controls the date slider above the log. For a chart of activity, switch between **Graph** and **Timeline** without changing the query. Choose days, weeks or months, then group by **Branch**, **Author**, **Repository**, **File**, **Folder** or **Commit Type**. To narrow a busy file or folder chart, add a filter such as `path:src` to the query. Drag across the chart background to set both date bounds. Larger circles represent more commits. Click repeatedly to inspect each commit in a cluster. Vertical markers show tags on matching commits.

![Daily commits grouped by branch with a v1.0 tag marker](assets/screenshots/activity-timeline.png)

The timeline samples up to 10,000 matching commits, with the budget divided across enabled repositories. Branch labels follow first-parent links from visible tips. Shared ancestors have one label and disconnected history may appear under **Other history**.

### Follow parents and children

Follow connecting lines through a merge. Lane colors can change along a branch. A combined badge such as **origin & main** marks matching tips. Hover to see all names when a badge shows **+N** or a tag icon.

By default, an edge spanning more than 16 rows breaks into two **Jump arrows**, freeing the lane for nearby commits.

- Click **`v`** below the child to go to its parent. Click **`^`** above the parent to return to the child. If commit dates put a parent above its child, the arrow points upward to that parent.
- Hover or focus an arrow for the destination subject and author. An unloaded destination shows its short hash. You can also click a parent hash in **Commit Details**.
- For an unloaded target in a single repository, Git Graph verifies the commit and seeks through history in batches of 1,000. The banner counts loaded commits. Choose **Cancel** to stop. A successful jump selects the row and briefly highlights it. Scrolling respects reduced motion.

Open **Presentation Settings** (the eye icon at the right of the toolbar) and uncheck **Collapse Long Edges (Jump Arrows)** for continuous lines. The layout changes immediately without another Git query. VS Code remembers the choice in `ideaGitGraph.graph.collapseLongEdges`.

### Inspect and compare commits

The right-hand **Commit Details** pane has two independently scrolling sections. Drag the horizontal splitter to resize them. The webview remembers the split.

- **Top** — Browse changed files and open diffs. For commits with more than 1,000 files, choose **Show all** to expand the list.
- **Bottom** — Copy the hash, follow parent links and check the author, committer, date and signatures. The subject and body support [issue links](#issue-links). The commit table keeps plain text so clicks select rows.

Ctrl-click (Cmd-click on macOS) to toggle rows or Shift-click for a range. Select exactly two commits to see **COMPARE**. Open an individual file or choose **Open multi-file diff**. Press Esc outside a text field to clear the selection.

### Browse a repository at a commit

1. Right-click a commit and choose **Browse Repository at Revision** to inspect its files without switching branches.
2. In **Source Control > Repository at Revision**, expand folders or use **Search Revision** to find a path.
3. Open a file or compare it with your working tree. To save a separate copy, right-click a directory and choose **Export Selected Directory**. Save local edits before restoring files.

<!-- TODO: Capture screenshot showing an expanded revision folder and its file comparison menu in Source Control.
![Historical file comparison menu in Repository at Revision](assets/screenshots/revision-browser.png)
-->

## Commit with Changes Plus

Open **Source Control > Changes Plus**. The gear opens **Commit Options**. The arrow beside **Commit** opens the action menu.

![Changes Plus action menu with Commit & Push, Fixup Commit and New Changelist beside the graph](assets/screenshots/changes-plus-menu.png)

1. Pick a repository and choose **View as Tree** or **View as List**. Click a file for its diff or use **Open Changes** on a group. Image-based file icon themes supply their own icons. Font themes use built-in fallbacks.
2. Stage with **+** and unstage with **−** on a file, folder or group. A partially staged file appears in both lists. Only its staged edits enter the commit. With an empty index, **Stage All and Commit** also includes untracked files.
3. Enter a message, choose **Commit Templates**, or use **Recent Commit Messages** to reuse one of the last 15 messages on the current history matching your Git author email. Open the gear to review the settings below.
4. Choose **Commit** or press Ctrl+Enter (Cmd+Enter on macOS) in the message field. For **Commit & Push** or **Commit & Sync**, open the split-button menu. If the commit succeeds and the network step fails, retry only the network step.

To choose files without staging each one first, enable `ideaGitGraph.commit.checkboxes`. Check the files you want to commit. For a partially staged file, Git uses the staged version. Enable `ideaGitGraph.commit.preview` to see the temporary index as a diff after checks run. Review the diff and choose **Commit** to confirm.

<!-- TODO: Capture screenshot showing checked files alongside the temporary index diff and confirmation.
![Checked files and the staged content proposed for the commit](assets/screenshots/commit-preview.png)
-->

Use **F7** and **Shift+F7** in Changes Plus to move between changes. Press **Ctrl+M** (also on macOS) for recent messages. Right-click a file for **Add to .gitignore**. Ignore rules only affect untracked files.

Changes Plus fills an empty draft from Git’s local or global `commit.template`. If unset, it looks for `.gitmessage` in the repository root. Set `ideaGitGraph.commitTemplates.autoFill` to `false` to use templates manually. Git comment lines are removed before committing unless `commit.cleanup` specifies a mode that keeps them.

Add named templates to VS Code settings. The picker expands the current branch and local date (YYYY-MM-DD) when opened. Selecting a message replaces the draft.

```json
{
  "ideaGitGraph.commitTemplates.custom": {
    "Feature": "feat: ",
    "Fix": "fix: \n\nBranch: ${branch}\nDate: ${date}"
  }
}
```

Double-click a file, press **Enter**, or choose **Show Diff** to open the native VS Code diff editor. Right-click a modified file and choose **Hunk Actions...** to stage, unstage or revert a block. Reverting requires confirmation.

To correct a previous commit, choose **Fixup Commit...** from the Commit menu and select a recent commit. Git’s signing settings and commit checks still apply. On a clean working tree with linear history, you can then choose **Autosquash** to rewrite the affected commits.

| Control | What it does |
| --- | --- |
| Commit Options | Override the author with `Name <email>`, amend HEAD or add a sign-off trailer. |
| Commit Checks | Format modified files, organize imports and check added lines for TODO or FIXME markers. Review changes made by formatters. |
| After Commit | Leave the commit local or push to the upstream or a chosen remote. |
| Commit dropdown | Toggle Amend or Sign-off, create a patch, stash changes or commit and publish. |
| Clean working tree | **Publish Branch** sets up an upstream. **Sync Changes** shows outgoing and incoming counts and offers separate **Push** and **Pull** actions. |

### Commit check profiles

Save named profiles in `.vscode/settings.json` and switch with `activeProfile`.

```json
{
  "ideaGitGraph.commitChecks.activeProfile": "Quick Check",
  "ideaGitGraph.commitChecks.profiles": {
    "Quick Check": { "errors": "warn", "warnings": "off" },
    "Strict Release Check": {
      "errors": "block", "warnings": "warn", "todo": "block",
      "task": "Lint selection", "timeoutMs": 15000, "taskFailure": "block"
    }
  }
}
```

Choose `off`, `warn` (allows **Commit Anyway**) or `block`. Errors and warnings default to `warn`. The gear controls TODO checks, formatting and import organization unless a profile overrides `todo`, `format` or `organize`. The last two take booleans. Automatic edits require fully staged or fully selected files. Edits extending outside an added or modified range are skipped.

Checks read existing VS Code diagnostics. A language extension may have no results yet. Unstaged insertions shift the checked ranges. Staged lines replaced or deleted on disk have no corresponding editor diagnostics and are omitted from task input. TODO checks use the selected Git patch. If files change after preview, review the refreshed selection and retry.

To use a task, add a foreground process task like this to the `tasks` array in `.vscode/tasks.json` in a trusted workspace.

```json
{
  "label": "Lint selection",
  "type": "process",
  "command": "node",
  "args": ["${workspaceFolder}/scripts/lint-selection.js", "__COMMIT_RANGES__"]
}
```

Supply your own script that only checks the given ranges. The last argument is JSON such as `{"root":"/repo","files":{"src/a.ts":[{"start":2,"end":5}]}}`. Lines are zero-based with an exclusive end. The extension runs the process without task dependencies and cannot enforce what the script does internally. Avoid project-wide commands. Empty selections skip the task. The notification offers cancellation, which stops the commit. The default timeout is 30 seconds and task failures block by default.

### Changelists and Shelf

To set work aside quickly, right-click a file, folder or changelist and choose **Shelve Silently...** to skip the naming prompt. Check **Shelf** before continuing.

Use **New Changelist...** in the Changes Plus toolbar or Commit menu. The new list becomes active and receives newly changed files. With two or more lists, headers show a file count and a check mark identifies the active list. Ctrl-click or Cmd-click files to select several, then drag them onto a list header or choose **Move to Another Changelist...**. Right-click a list to activate, edit or delete it. Deleting a list returns its files to the default list.

To separate two fixes in one file, right-click the file and choose **Hunk Actions...**. Select a block, choose **Move Hunk to Changelist**, then pick a destination list. If the file contains both staged and unstaged edits, unstage the file first.
 -->

Choose **Commit Changelist...** on a list header to review its preset message and commit just that list. A partially staged file contributes its staged version. Files without staged edits contribute their working copies. The regular Commit button retains its usual index and Stage All behavior.

Choose **Shelve Changes...** for all changes, one list or selected files. Expand **Shelf** to preview a file or right-click an entry or file to unshelve it, export a patch or delete it. A normal unshelve restores the working files and staged edits separately. If the patch check fails, an automatic three-way merge stages the merged result and keeps the archive for recovery.

Search **Shelf** by shelf name, file path or text in working and staged patches. Sort by date (newest first) or name and switch between Tree and List. Check files within one shelf and choose **Unshelve Selected Files** to pick a changelist and decide whether to keep the restored files on the shelf. Check shelf names to export one patch per shelf or confirm deletion. These two actions cover entire shelves, even when a search shows only matching files.

<!-- TODO: Capture screenshot showing a filtered shelf with two checked files and Unshelve Selected Files.
![Two files selected for restoration from Shelf](assets/screenshots/shelf-restore.png)
-->

Each worktree keeps its own `idea-git-graph/changelists.json` and `idea-git-graph/shelf/` under its Git directory. Shelf archives contain binary-capable patches, with a separate index patch for staged edits. Export important shelves before removing a worktree.

## Branches and remotes

### Filter history without switching branches

1. Press `Alt+B` in Source Control, Changes Plus or the graph. You can also run **IDEA Git Graph: Quick Select Branch**.
2. Search for a branch or tag and press Enter. The graph filters the log while your working tree stays on its current branch.
3. Ctrl-click (Cmd-click on macOS) another ref to add or remove it. For example, `branch:main branch:topic` includes commits reachable from either branch. Choose **All Branches** to clear the branch filters.

<!-- TODO: Capture screenshot showing Quick Select Branch with two selected branches and the current branch visible in the sidebar.
![Quick Select Branch filtering the log to main and topic](assets/screenshots/quick-select-branch.png)
-->

### Switch branches and integrate changes

**Smart Checkout** is offered when Git would overwrite local edits. It saves staged, unstaged and untracked changes in a named shelf, retries checkout and restores the index and working tree. If restoration conflicts, resolve files in the Conflicts Dashboard and review the retained shelf under **Changes Plus → Shelf** before deleting it.

Check out the destination branch before integrating another branch. Checking out a remote branch creates a tracking branch if its name is free. If it’s taken, choose the existing local branch or supply a different name. **Checkout...** on a commit lets you use a branch tip when available. Checking out a tag or a commit without a branch tip detaches HEAD. Create a branch to keep new work.

| Task | Steps |
| --- | --- |
| Start work | Right-click a branch or commit and choose **Create Branch...**. Verify the current branch before committing. |
| Compare tips | Use **Compare with Current** or run **Compare Branches...** and choose two tips. Review **Files** or up to 500 unique commits per side. |
| Merge | Right-click the source and choose **Merge into Current...**. |
| Rebase | On your topic branch, right-click the new base and choose **Rebase Current onto Here...**. This rewrites local commits. |
| Update | Run **Update Project** on a tracking branch. The default is rebase. Change [the update strategy](#extension-settings) to merge or allow only fast-forward updates. |
| Manage remotes | Add or remove remotes, fetch and prune, or push or pull a branch in **Manage Remotes**. Use a remote branch’s menu for targeted actions. |
| Tag a release | Choose **Create Tag...** on a commit. Use the tag menu to push it or delete it locally or remotely. |
| Delete a branch | Choose the local or remote delete action. Force-deleting an unmerged branch can lose unique commits. |

Update Project and branch rebase use autostash unless you explicitly set `git.autoStash` to `false`. If restoring edits conflicts, check **Stashes** before reapplying them.

### Review a push

Fetch first to update remote-tracking refs. If the target has no local tracking ref, the preview lists the entire source history. The dialog can set the upstream, include reachable annotated tags and force push with a lease.

1. Run **IDEA Git Graph: Push...** or right-click a local branch and choose **Push...**.
2. Check the source branch, remote and destination branch. Select an outgoing commit to review its files. If the list includes unexpected work, close the dialog and check the branch comparison.
3. Expand **Git command** to check the destination and flags. **Copy Command** copies the preview to the clipboard without running it.
4. Choose **Push** when the destination and outgoing commits are correct. If the remote has advanced, fetch and review the new history before retrying.

<!-- TODO: Capture screenshot showing a selected outgoing commit, its files and a sample remote destination and the expanded Git command.
![Outgoing commit with its changed files and push destination](assets/screenshots/push-preview.png)
-->

**Push after a rewrite.** Coordinate with collaborators and verify the destination. Run **Push (Force)** for the current branch or choose **Push (Force)...** on a local branch with an upstream. This separate command uses `--force-with-lease` and, with Git 2.30 or later, `--force-if-includes`. It checks `git.branchProtection` and respects `git.confirmForcePush`. Replacing remote history can discard others’ commits.

### Worktrees, submodules and stashes

- **Worktrees** — Run **Add Worktree...**, select an unused local branch or create one from HEAD, then enter an absolute folder path. Open a linked worktree in a new window from the graph. The current folder is omitted. Lock a worktree to protect it or unlock it before removal. Save your changes first.
- **Submodule history** — Changed gitlinks show the old and new commit IDs and preview up to five commits. Select the file to open a graph tab with the one-line log for `old..new`. Select a commit in the tab to view its patch beside the graph. The submodule must be initialized with both commits available locally. A dash indicates a missing endpoint for additions or deletions.
- **Submodules** — Use **Sync** to synchronize configuration, **Update** to check out a locally available revision in an initialized submodule, or open the folder in another window.
- **Stashes** — Choose **Stash Changes** and enter an optional message. **Apply** keeps the stash. **Pop** removes it on success. **Create Branch from Stash...** restores work on a new branch at the original base and drops the entry on success. **Drop** deletes it without applying it.

## Visual Code Insights (Editor Layer)

![Example TypeScript editor with author CodeLens, line age colors and inline blame](assets/screenshots/editor-codelens-heatmap.png)

Open a tracked file in a trusted workspace. **Git CodeLens** shows the most recent author and relative date above classes, interfaces, functions and methods. Click that lens to compare the file with its previous revision. Click the author and commit counts (for example, **2 authors (5 commits)**) to open **Show History for Selection** for the symbol. Counts include distinct authors and commits represented by the current lines. Deleted lines and unsaved edits do not count.

CodeLens requires a document symbol provider and runs on active local files of up to 5,000 lines by default. Change `ideaGitGraph.codeLens.maxLines` to adjust the limit. It skips symbols without committed lines. Editor features share a [bounded blame cache](#large-repositories).

Run **IDEA Git Graph: Toggle Gutter Heatmap** to show which lines changed recently. The scale runs from the theme’s blue for older lines to red for newer lines. A single commit date uses red. Unsaved lines have no color. Enable inline blame or use **Annotate with Blame** in Explorer to inspect individual lines.

**Rich blame hovers** show the author, relative and exact dates, short hash and commit message (up to 1 MiB). Hover over a committed line when inline blame or the heatmap is enabled. Hovers also work in **Annotate with Blame** snapshots. Use the links to reveal the commit, compare the file with its parent or copy the hash.

### Issue links

Configured issue references are clickable in **Commit Details** and **blame hovers**.

For a custom tracker, add a literal prefix and an HTTP or HTTPS template containing `<num>` in `settings.json`. URLs with embedded credentials are skipped.

```json
{
  "ideaGitGraph.autolinks": [
    { "prefix": "TEAM-", "url": "https://issues.example.org/browse/TEAM-<num>" }
  ]
}
```

With this rule, `TEAM-42` links to the tracker’s `TEAM-42` page. The extension builds links locally and only opens the tracker when you click.

## File and selection history

Right-click a directory in Explorer and choose **Git → Compare Folder with Branch or Tag...** or **Compare Folder with Revision...**. The multi-file diff compares the selected revision with tracked working-tree files under that directory, including staged additions and deletions. Untracked files are excluded. Select the repository root to compare the entire worktree.

![File history with the selected revision’s previous and new tile cache settings side by side](assets/screenshots/file-history.png)

Right-click a file in Explorer and choose **Git → Show History**. Select a revision to read **Before** and **After** side by side. File history follows renames. To trace a particular block, select its lines in the editor and choose **Show History for Selection**. Scroll to load older revisions.

In Explorer you can also compare against a revision, branch or tag. In Commit Details, right-click a file for **History up to Here**, parent diffs or a comparison with local work.

**Before restoring files**, save local edits. **Get from Revision** replaces the working copy of a tracked file. **Restore File from Revision...** replaces both the staged and working copies. **Cherry-Pick Selected Changes** and **Revert Selected Changes...** apply a file change forward or backward to both copies. Review the index afterward.

### Compare local snapshots

Right-click a file in Changes Plus or use the file history context menu. Choose **Show Local History** to inspect VS Code snapshots or **Compare Working Copy with Local History** to compare against a saved snapshot. These snapshots can include edits you never committed.

### Exchange patches

Choose **Create Patch** for all, staged or unstaged local changes. Resolve conflicts first and stage new files to include them. You can also export one changed file from Commit Details or select non-merge commits to create a mail-formatted patch series, oldest first.

Save outstanding edits and resolve existing conflicts before running **Apply Patch**. Git first tries a normal apply, including matching context at shifted line numbers. If that fails, the extension checks whether a three-way merge is possible. A three-way merge stages changes and opens the Conflict Wizard for unresolved files. If Git cannot perform the merge, it automatically applies matching hunks and writes rejected hunks to `.rej` files for manual resolution. Review the working tree and index before committing.

## Git LFS

Install Git LFS, then run **IDEA Git Graph: LFS: Inspect Files, Locks and Tracking** from the Command Palette to review large files, locks and tracking rules.

1. Search for a file path, lock owner or tracking pattern. Check **LFS files** to see whether the file is downloaded, missing or still a pointer.
2. For **Pointer Only (Not Fetched)**, choose **Fetch LFS Object** on the file row to download its contents.
3. Before editing a shared binary, check **File locks**. If your remote supports locking, choose **Lock File** on the file row. After pushing your changes, choose **Unlock File** and refresh the list.

<!-- TODO: Capture screenshot showing a pointer-only file with Fetch LFS Object highlighted, a lock owner and a tracking pattern.
![Git LFS inspector showing a file awaiting download, a locked file and tracking patterns](assets/screenshots/lfs-inspector.png)
-->

For a quick status check, right-click a file or repository folder in Explorer and open **Git**. **LFS: Status** reports the current LFS state and whether the root `.gitattributes` has an active `filter=lfs` rule. **LFS: Track Pattern...** edits `.gitattributes` for the pattern you enter. Review and commit that file to share the rule.

## Three-way merge

With a Git repository open in a trusted workspace, use `Alt+F8` or `Shift+Alt+F8` to move to the next or previous unresolved conflict.

1. Click the Git operation indicator in the status bar and choose **Conflicts Dashboard**.
2. For an unresolved text file, choose **Open 3-Way Merge Editor**. Compare **Yours** and **Theirs** with the editable **Result** in the middle.
3. For each conflict, **Accept** one side, **Combine** both, or edit the middle pane and choose **Keep Result**. Use **Next Conflict** and **Prev Conflict** to review your choices.
4. Choose **Apply & Stage** and confirm the change to the working copy. Check the dashboard for remaining files. Use the status bar to continue or abort the operation, or skip a commit where supported.

If you close the editor, click the status bar indicator again. **Open Conflicted Files** lets you select files to inspect. Choose **Continue** after staging your resolutions. **Skip Commit** omits the current commit during a rebase, cherry-pick or revert. **Abort** cancels the operation and can discard work you did while resolving conflicts.

<!-- TODO: Capture screenshot showing the rebase status bar indicator and its menu with Conflicts Dashboard, Continue Rebase, Skip Commit and Abort Rebase.
![Recovery actions for an interrupted rebase](assets/screenshots/rebase-status-menu.png)
-->

<!-- TODO: Capture screenshot showing Yours, Result and Theirs with one conflict selected and Apply & Stage visible.
![Yours and Theirs beside the editable Result pane with Apply & Stage](assets/screenshots/three-way-merge.png)
-->

## Edit commit history

Create a backup branch before rewriting history. Right-click a commit or selection to choose an action. For published work, prefer a revert to preserve shared history.

| Goal | Action and result |
| --- | --- |
| Move an unpublished commit | **Move Commit to Another Branch...** copies it to an existing local branch or a new branch at its parent, then removes it from the original branch. Requires a clean, linear history. If cherry-picking conflicts, finish or abort on the destination. After continuing, drop the original manually. |
| Bring a change onto this branch | **Cherry-Pick Commit...** applies the selected commit here. A multi-selection must form one ancestor chain and is applied oldest first. |
| Reverse published work | **Revert Commit...** records an inverse change in a new commit. |
| Correct the latest commit | Stage edits and choose **Amend HEAD with Staged Changes...**. **Undo Commit...** moves a single-parent HEAD back one commit and leaves changes staged. |
| Correct an earlier commit | Use **Edit Commit Message...** or stage corrections and choose **Fixup Commit...** or **Squash Commit...**. Create a follow-up commit only or run autosquash immediately. |
| Combine existing commits | Select consecutive commits, choose **Squash Selected Commits...**, and enter the combined message. |
| Remove unwanted commits | Choose **Drop Commit...** or **Drop Commits...** to rewrite the branch without them. |
| Move the branch tip | **Reset to Commit...** offers reset modes. Soft keeps changes staged, mixed resets the index, hard also replaces tracked working files, and keep stops if local edits would be overwritten. |

For multi-commit cherry-pick, revert, squash, or drop, use a full clone with a clean working tree, an attached branch, and no operation in progress. For revert, squash, and drop, select commits on the current first-parent history. The range through HEAD must exclude merges and the selection must exclude the root.

### Extract selected changes or move hunks

Choose **Extract Selected Changes / Move Hunks...** on a commit or a file in Commit Details. Select whole files or individual text hunks. Choose a new commit immediately before or after the source, unstaged changes in the working tree, or another existing commit. Selecting every change leaves an empty source commit.

Start with a clean index and working tree. Source and destination must be non-root commits in the current branch’s linear history after the last merge. The extension tests the patches in a temporary index and verifies the final files before moving the branch. Rewritten commits get new IDs and lose their original signatures.

History edits check local remote-tracking branches. Fetch first to refresh them. If a commit is already published, coordinate with collaborators before replacing the remote history with `git push --force-with-lease`.

### Split a commit

Choose **Split Commit...** on a non-root commit in the current branch’s linear history. Start with a clean worktree. Changes Plus opens at the paused rebase with the original changes unstaged. Stage and commit the first part, then stage the remainder and click **Continue Split (Rebase Continue)** in the status bar. This commits the staged remainder with the original message and replays later commits. For custom messages, commit all parts yourself before continuing. The combined files must match the original commit. Use `git rebase --abort` to abandon the split.

### Interactive rebase

1. Right-click the commit immediately **before** the range you want to edit. Choose **Interactively Rebase from Commit...**. The base stays unchanged. For ranges with merges, choose whether to preserve the topology with `--rebase-merges` (pick, edit or drop) or flatten the range. Flattening omits merge commits and their manual conflict resolutions.
2. Review commits from oldest to newest. The preview renumbers the result after each edit. Autosquash arrows link matching `fixup!` and `squash!` subjects to their targets. Choose **Apply Autosquash** to move and fold those rows. Choose `pick` to keep it, `reword` to change its message, `edit` to pause or `drop` to remove it. Both `fixup` and `squash` fold changes into a preceding kept commit. Fixup discards the folded message.
3. Confirm the plan. Use separate passes to combine reword with squash or edit. At an edit stop, stage the corrections, run `git commit --amend`, then `git rebase --continue`. For conflicts, follow [Three-way merge](#three-way-merge).

<!-- TODO: Capture screenshot showing a fixup row linked to its target before applying autosquash.
![Interactive rebase plan pairing a fixup with its target commit](assets/screenshots/interactive-rebase.png)
-->

## Reflog and bisect

**Undo the last operation.** Run **IDEA Git Graph: Undo Last Git Action**. Review the proposed target before confirming. If you need to keep both versions, use the reflog to create a branch first. Undoing a hard reset can restore committed work only.

**Recover a lost tip.** Click the history icon beside the graph filters or run **Show Reflog**. Search up to 200 recent local HEAD movements by action, message, author or short hash. Check **Unreachable** entries after a reset. Use the diff button to compare with HEAD, then choose **Create Branch Here...** to preserve the recovered revision. Enter also offers cherry-pick, detached checkout and reset.

**Find a regression.** Right-click a known bad commit, choose **Start Bisect (Mark Bad)** and select a known good commit or tag. Rings mark the suspect range. **BISECT HEAD** identifies the current checkout. The banner estimates the remaining steps.

- Test the checkout and choose **Good**, **Bad** or **Skip** in the banner. Use **Tested commits** to jump to a previous result.
- **Run Command** accepts a program and arguments without a shell. Exit code 0 means good and 125 skips a revision. Choose **Reset** to return to the original checkout. The status bar also offers these actions.

<!-- TODO: Capture screenshot showing an unreachable tip after a reset and the Create Branch Here action.
![Unreachable reflog entry with the option to create a recovery branch](assets/screenshots/reflog-recovery.png)
-->

## Signing and verification

1. Configure signing in Git. For OpenPGP, install GnuPG and set `user.signingkey` to your signing fingerprint. Manage keys and trust outside the extension.
2. Run `git config commit.gpgsign true` to sign commits in this repository. Changes Plus follows Git’s configuration. **Sign-off** adds a `Signed-off-by` trailer and carries no cryptographic proof.
3. Set `tag.gpgSign` to `true` to sign new tags. The tag name becomes the annotation.
4. Inspect signatures in **Commit Details**. Git supplies the status, signer and fingerprint when available. If **Download Key** appears, check the key ID before confirming. This downloads the OpenPGP key from `keyserver.ubuntu.com` and imports it into your GPG keyring. Verify the fingerprint with the signer before trusting the key.

## Large repositories

Run **IDEA Git Graph: Write Commit Graph** to index reachable commits and changed paths. This can speed up history searches without rewriting commits.

Run `npm run bench:scale` to execute the reproducible synthetic Linux-scale graph and diff budgets. The benchmark uses local synthetic data and requires no network access.

- **Graph loading** — Ref discovery and history run in parallel. The graph can preview HEAD and renders the viewport plus a buffer. Single-repository history starts with 100 commits by default. Subsequent requests target 2.5 screens (50–250 commits). An explicit `pageSize` sets a minimum for those requests. Unified history uses viewport sizing and processes up to four repositories concurrently.
- **Scrolling** — Scroll within 150 px of the bottom to load more. File history uses the same viewport sizing and follows renames. Selection history uses Git’s `-L` line ranges. The file history diff renderer displays up to 10,000 lines.
- **Graph caches** — Each graph caches up to 50 commit detail entries with a combined budget of 15,000 changed files. The sidebar ref cache holds up to 16 repositories. History statistics stream Git output and cache eight results by repository, revision and path. A new search cancels stale Git reads. Refreshes wait for a running jump.
- **Editor limits** — Active-file blame skips documents over 50,000 lines or 4,000,000 UTF-16 code units. The parser stops at 16 MiB of porcelain output. The cache holds up to 12 entries and 50,000 lines in total. Edits and tab switches cancel stale reads.

## Commands and shortcuts

Search for **IDEA Git Graph** in the Command Palette. Use the IDs in **Keyboard Shortcuts** to assign keys. A dash means no default binding. Two entries share the title **Stash Changes**. Use the command ID to distinguish them when assigning a shortcut. Both conflict shortcuts require a trusted workspace with an open Git repository.

### Command Palette

| Command Palette title | Command ID | Action | Default shortcut |
| --- | --- | --- | --- |
| IDEA Git Graph: Add Worktree... | `ideaGitGraph.addWorktree` | Create another working directory | — |
| IDEA Git Graph: Apply Patch | `ideaGitGraph.applyPatch` | Apply changes from a patch file | — |
| IDEA Git Graph: Branches... | `ideaGitGraph.explorer.branches` | Browse branch actions | — |
| IDEA Git Graph: Compare Branches... | `ideaGitGraph.compareBranches` | Choose branches to compare | — |
| IDEA Git Graph: Continue Split (Rebase Continue) | `ideaGitGraph.continueSplit` | Resume the rebase after splitting | — |
| IDEA Git Graph: Create Patch | `ideaGitGraph.createPatch` | Export changes to a patch | — |
| IDEA Git Graph: Git Console | `ideaGitGraph.console` | Inspect Git commands and their output | — |
| IDEA Git Graph: Git Graph | `ideaGitGraph.open` | Browse repository history | — |
| IDEA Git Graph: LFS: Inspect Files, Locks and Tracking | `ideaGitGraph.lfs.inspect` | Review LFS files, locks and patterns | — |
| IDEA Git Graph: LFS: Status | `ideaGitGraph.lfs.status` | Check LFS changes | — |
| IDEA Git Graph: LFS: Track Pattern... | `ideaGitGraph.lfs.track` | Choose a pattern for Git LFS | — |
| IDEA Git Graph: Manage Remotes | `ideaGitGraph.manageRemotes` | Edit repository remotes | — |
| IDEA Git Graph: Manage Remotes... | `ideaGitGraph.explorer.remotes` | Manage repository remote connections | — |
| IDEA Git Graph: Merge... | `ideaGitGraph.explorer.merge` | Choose a revision to merge | — |
| IDEA Git Graph: New Branch... | `ideaGitGraph.explorer.newBranch` | Create a local branch | — |
| IDEA Git Graph: New Tag... | `ideaGitGraph.explorer.newTag` | Create a tag | — |
| IDEA Git Graph: Next Unresolved Conflict | `ideaGitGraph.nextConflict` | Navigate forward through unresolved conflicts | `Alt+F8` |
| IDEA Git Graph: Previous Unresolved Conflict | `ideaGitGraph.previousConflict` | Navigate backward through unresolved conflicts | `Shift+Alt+F8` |
| IDEA Git Graph: Push (Force) | `ideaGitGraph.pushForce` | Review a forced update of the upstream | — |
| IDEA Git Graph: Push... | `ideaGitGraph.pushDialog` | Review outgoing commits and destination | — |
| IDEA Git Graph: Rebase... | `ideaGitGraph.explorer.rebase` | Choose a base for your branch | — |
| IDEA Git Graph: Refresh | `ideaGitGraph.refreshChangesPlus` | Reload Changes Plus | — |
| IDEA Git Graph: Reset... | `ideaGitGraph.explorer.reset` | Choose a reset target and mode | — |
| IDEA Git Graph: Show Reflog | `ideaGitGraph.showReflog` | Inspect previous positions of HEAD | — |
| IDEA Git Graph: Stash Changes | `ideaGitGraph.explorer.stash` | Store local edits in Git | — |
| IDEA Git Graph: Stash Changes | `ideaGitGraph.stash` | Save working changes in Git | — |
| IDEA Git Graph: Toggle Gutter Heatmap | `ideaGitGraph.toggleHeatmap` | Switch line age colors on or off | — |
| IDEA Git Graph: Undo Last Git Action | `ideaGitGraph.undoLastAction` | Review recovery options for the latest reflog action | — |
| IDEA Git Graph: Unstash Changes... | `ideaGitGraph.explorer.unstash` | Choose stashed changes to restore | — |
| IDEA Git Graph: Update Project | `ideaGitGraph.updateProject` | Integrate upstream changes using your strategy | — |
| IDEA Git Graph: View as List | `ideaGitGraph.changesPlusList` | Show Changes Plus files in a flat list | — |
| IDEA Git Graph: View as Tree | `ideaGitGraph.changesPlusTree` | Group Changes Plus files by folder | — |
| IDEA Git Graph: Quick Select Branch | `ideaGitGraph.quickSelectBranch` | Search branches, tags and actions | Alt+B |
| IDEA Git Graph: Write Commit Graph | `ideaGit.writeCommitGraph` | Index reachable commits and changed paths | — |

**Alt+B** works with Source Control or Changes Plus focused or the graph active.

### View shortcuts and toolbar actions

The first four shortcuts work in the graph and Changes Plus. The remaining shortcuts require Changes Plus focus. The second key combination is for macOS. These actions have no Palette entry. **Recent Commit Messages** is the button label for an internal shortcut.

| Label | Command ID | Action | Default shortcut |
| --- | --- | --- | --- |
| Update Project... | `ideaGitGraph.popup.update` | Update the current repository | Ctrl+T / Cmd+T |
| Commit... | `ideaGitGraph.popup.commit` | Focus the commit message | Ctrl+K / Cmd+K |
| Push... | `ideaGitGraph.popup.push` | Review a push | Ctrl+Shift+K / Cmd+Shift+K |
| New Branch... | `ideaGitGraph.popup.newBranch` | Start a branch | Ctrl+Alt+N / Cmd+Alt+N |
| Next Change/File | `ideaGitGraph.changesPlus.nextChange` | Go to the next change | F7 |
| Previous Change/File | `ideaGitGraph.changesPlus.previousChange` | Go to the previous change | Shift+F7 |
| Update Project (Fetch & Merge/Rebase with Auto-Stash) | `ideaGitGraph.changesPlus.updateProject` | Update the repository selected in Changes Plus | — |
| Recent Commit Messages | `ideaGitGraph.changesPlus.shortcut` | Open recent messages with the argument `"history"` | Ctrl+M |

### Context actions

These commands are hidden from the Command Palette. The tables show their action labels without the **IDEA Git Graph** category. Use the indicated view, menu or editor link with a suitable selection.

#### Revision browser and local history

| Action label | Command ID | Action | Default shortcut |
| --- | --- | --- | --- |
| Browse Repository at Revision | `ideaGitGraph.context.browseRevision` | Explore the commit’s entire file tree | — |
| Compare Working Copy with Local History | `ideaGitGraph.compareLocalHistory` | Compare local edits with a saved snapshot | — |
| Compare with Working Tree | `ideaGitGraph.revision.compare` | Compare a historical file with local edits | — |
| Export Selected Directory | `ideaGitGraph.revision.export` | Export a historical folder to disk | — |
| Open File at Revision | `ideaGitGraph.revision.open` | Read the historical version | — |
| Restore Selected Files / Directory | `ideaGitGraph.revision.restore` | Restore paths from the browsed commit | — |
| Search Revision | `ideaGitGraph.revision.search` | Find a path in the revision tree | — |
| Show Local History | `ideaGitGraph.showLocalHistory` | Inspect VS Code snapshots for this file | — |

#### Editor and Explorer

| Action label | Command ID | Action | Default shortcut |
| --- | --- | --- | --- |
| Annotate with Blame | `ideaGitGraph.explorer.blame` | Display line attribution | — |
| Commit... | `ideaGitGraph.explorer.commit` | Start a commit for the selection | — |
| Compare Folder with Branch or Tag... | `ideaGitGraph.explorer.compareFolderRef` | Compare a folder with a named ref | — |
| Compare Folder with Revision... | `ideaGitGraph.explorer.compareFolderRevision` | Compare a folder with a commit | — |
| Compare with Branch, Tag or Revision... | `ideaGitGraph.explorer.compareRef` | Choose a ref or revision for comparison | — |
| Compare with Revision... | `ideaGitGraph.explorer.compareRevision` | Compare a file with a commit | — |
| Copy Commit Hash | `ideaGitGraph.editor.copy` | Copy the line’s commit ID | — |
| Diff with Previous | `ideaGitGraph.editor.diff` | Compare with the preceding revision | — |
| Open in Git Graph | `ideaGitGraph.editor.graph` | Locate the line’s commit | — |
| Rollback... | `ideaGitGraph.explorer.rollback` | Discard selected local changes | — |
| Show Current Revision | `ideaGitGraph.explorer.currentRevision` | Inspect the current committed version | — |
| Show Diff | `ideaGitGraph.explorer.diff` | Review local differences | — |
| Show History for Selection | `ideaGitGraph.editor.history` | Trace changes to the symbol | — |
| Show History for Selection | `ideaGitGraph.explorer.selectionHistory` | Trace the selected lines through history | — |
| Show History | `ideaGitGraph.explorer.history` | Follow a file through commits | — |

#### Changes Plus and Shelf

| Action label | Command ID | Action | Default shortcut |
| --- | --- | --- | --- |
| Add to .gitignore | `ideaGitGraph.changesPlus.ignoreFile` | Add an ignore rule for a file | — |
| Shelve Silently... | `ideaGitGraph.changesPlus.silentShelve` | Shelve changes without entering a name | — |
| Commit Changelist... | `ideaGitGraph.changesPlus.commitList` | Commit only this list’s changes | — |
| Create Patch from Shelf... | `ideaGitGraph.changesPlus.exportShelf` | Export archived changes as a patch | — |
| Delete Changelist | `ideaGitGraph.changesPlus.deleteList` | Return files to the default list | — |
| Delete Shelf | `ideaGitGraph.changesPlus.deleteShelf` | Remove the selected archive or file | — |
| Edit Changelist... | `ideaGitGraph.changesPlus.editList` | Change list details | — |
| Move to Another Changelist... | `ideaGitGraph.changesPlus.moveList` | Reassign selected files | — |
| New Changelist... | `ideaGitGraph.changesPlus.newList` | Create a group for related changes | — |
| Preview Shelved File | `ideaGitGraph.changesPlus.previewShelf` | Inspect an archived change | — |
| Rename Shelf... | `ideaGitGraph.changesPlus.renameShelf` | Change the shelf name | — |
| Set Active Changelist | `ideaGitGraph.changesPlus.activateList` | Route new changes to this list | — |
| Shelve Changes... | `ideaGitGraph.changesPlus.shelve` | Save changes for later | — |
| Unshelve... | `ideaGitGraph.changesPlus.unshelve` | Restore shelved changes | — |

#### Graph commits, selections and refs

| Action label | Command ID | Action | Default shortcut |
| --- | --- | --- | --- |
| Fixup and Autosquash | `ideaGit.fixupAndAutosquash` | Fold staged corrections into the target commit by rewriting history | — |
| Amend HEAD with Staged Changes... | `ideaGitGraph.context.amendHead` | Fold staged changes into the latest commit | — |
| Apply Stash | `ideaGitGraph.context.stashApply` | Restore changes and retain the stash | — |
| Bisect: Mark Bad | `ideaGitGraph.context.bisectBad` | Mark the tested revision as broken | — |
| Bisect: Mark Good | `ideaGitGraph.context.bisectGood` | Mark the tested revision as working | — |
| Bisect: Reset | `ideaGitGraph.context.bisectReset` | End the bisect session | — |
| Bisect: Skip | `ideaGitGraph.context.bisectSkip` | Skip an untestable revision | — |
| Branches Containing Commit | `ideaGitGraph.context.containingBranches` | List branches that include this commit | — |
| Checkout... | `ideaGitGraph.context.checkout` | Switch to the selected revision | — |
| Cherry-Pick Commit... | `ideaGitGraph.context.cherryPick` | Apply this commit on your branch | — |
| Cherry-Pick Selected Commits... | `ideaGitGraph.context.multiCherryPick` | Apply the chosen commits | — |
| Compare with Current | `ideaGitGraph.context.compareCurrent` | Compare this branch with the current branch | — |
| Copy Revision Number | `ideaGitGraph.context.copyRevisions` | Copy selected commit IDs | — |
| Create Branch from Stash... | `ideaGitGraph.context.stashBranch` | Start a branch with stashed changes | — |
| Create Branch... | `ideaGitGraph.context.createBranch` | Branch from the selected revision | — |
| Create Patch... | `ideaGitGraph.context.createPatch` | Export selected commits as a patch | — |
| Create Tag... | `ideaGitGraph.context.createTag` | Tag the selected commit | — |
| Delete Branch... | `ideaGitGraph.context.deleteBranch` | Remove a local branch | — |
| Delete Remote Branch... | `ideaGitGraph.context.deleteRemoteBranch` | Remove a branch from its remote | — |
| Delete Tag on Remote... | `ideaGitGraph.context.deleteRemoteTag` | Remove a remote tag | — |
| Delete Tag... | `ideaGitGraph.context.deleteTag` | Remove a local tag | — |
| Drop Commit... | `ideaGitGraph.context.drop` | Remove this commit from history | — |
| Drop Commits... | `ideaGitGraph.context.multiDrop` | Remove selected commits from history | — |
| Drop Stash... | `ideaGitGraph.context.stashDrop` | Discard the stash | — |
| Edit Commit Message... | `ideaGitGraph.context.editMessage` | Rewrite this commit’s message | — |
| Extract Selected Changes / Move Hunks... | `ideaGitGraph.context.extractChanges` | Separate changes from a commit | — |
| Fetch Remote | `ideaGitGraph.context.fetch` | Refresh remote references | — |
| Fixup Commit... | `ideaGitGraph.context.fixup` | Target this commit with staged corrections | — |
| Interactively Rebase from Commit... | `ideaGitGraph.context.interactiveRebase` | Open the rebase plan | — |
| Manage Remotes... | `ideaGitGraph.context.remoteManage` | Edit remote connections | — |
| Merge into Current... | `ideaGitGraph.context.merge` | Merge the selection into your branch | — |
| Move Commit to Another Branch... | `ideaGitGraph.context.moveCommit` | Transfer a local commit to another branch | — |
| Pin Branch | `ideaGitGraph.context.pinBranch` | Keep this branch in Pinned | — |
| Pop Stash... | `ideaGitGraph.context.stashPop` | Restore changes and remove the stash on success | — |
| Pull Remote | `ideaGitGraph.context.pull` | Integrate changes from the remote | — |
| Push (Force)... | `ideaGitGraph.context.pushForce` | Review a forced update for this branch | — |
| Push Branch | `ideaGitGraph.context.push` | Push to the selected remote branch | — |
| Push Tag... | `ideaGitGraph.context.pushTag` | Publish a tag | — |
| Push... | `ideaGitGraph.context.pushDialog` | Review a push for this branch | — |
| Rebase Current onto Here... | `ideaGitGraph.context.rebase` | Replay your branch onto the selection | — |
| Rename Branch... | `ideaGitGraph.context.renameBranch` | Change the local branch name | — |
| Reset to Commit... | `ideaGitGraph.context.reset` | Move the branch tip to this commit | — |
| Revert Commit... | `ideaGitGraph.context.revert` | Create an inverse commit | — |
| Revert Commits... | `ideaGitGraph.context.multiRevert` | Reverse the selected changes | — |
| Split Commit... | `ideaGitGraph.context.splitCommit` | Divide one commit into several | — |
| Squash Commit... | `ideaGitGraph.context.squash` | Combine this commit with another | — |
| Squash Selected Commits... | `ideaGitGraph.context.multiSquash` | Combine selected commits | — |
| Start Bisect (Mark Bad) | `ideaGitGraph.context.bisectStart` | Begin a regression search at a bad commit | — |
| Stash Changes | `ideaGitGraph.context.stash` | Save changes from the graph | — |
| Undo Commit... | `ideaGitGraph.context.undo` | Undo the latest commit | — |
| Unpin Branch | `ideaGitGraph.context.unpinBranch` | Remove this branch from Pinned | — |

#### Commit Details files

| Action label | Command ID | Action | Default shortcut |
| --- | --- | --- | --- |
| Cherry-Pick Selected Changes | `ideaGitGraph.file.cherryPickSelectedChanges` | Apply the file change locally | — |
| Compare Before with Local | `ideaGitGraph.file.compareBeforeLocal` | Compare the pre-change version with your file | — |
| Compare with Local | `ideaGitGraph.file.compareLocal` | Compare the revision with your working file | — |
| Copy Path | `ideaGitGraph.context.copyPath` | Copy the repository path | — |
| Create Patch... | `ideaGitGraph.file.createPatch` | Export a file change | — |
| Edit Source | `ideaGitGraph.file.editSource` | Open the working file | — |
| Get from Revision | `ideaGitGraph.file.getFromRevision` | Replace the working copy | — |
| History up to Here | `ideaGitGraph.file.historyUpToHere` | Limit file history to this revision and earlier | — |
| Open Changes | `ideaGitGraph.context.showDiff` | Inspect the file diff | — |
| Open Revision | `ideaGitGraph.context.openRevision` | Read the committed file | — |
| Restore File from Revision... | `ideaGitGraph.context.revertFile` | Replace staged and working copies | — |
| Revert Selected Changes... | `ideaGitGraph.file.revertSelectedChanges` | Apply the inverse file change | — |
| Show Changes to Parents | `ideaGitGraph.file.showChangesToParents` | Compare with parent revisions | — |
| Show Diff in New Tab | `ideaGitGraph.file.showDiffNewTab` | Keep a separate diff open | — |

The status bar also uses the internal command `ideaGitGraph.resolveGitOperation` to show actions for the current Git operation. It has no Command Palette entry or default shortcut.

### Shortcuts inside views

| Focus | Keys | Action |
| --- | --- | --- |
| Commit list | ↑ / ↓, Enter or Space | Arrow keys preview a single selection after a short pause. In a multi-selection or unified log they move focus only. Enter or Space activates the focused row. |
| Jump arrow | Tab, then Enter or Space | Focus an arrow to preview its destination, then jump. |
| Graph or file history | End or Page Down at the bottom | Request older commits. |
| Single-repository graph | Ctrl-click / Cmd-click, Shift-click, Esc | Toggle a commit, select a range, or clear the selection. |
| Sidebar and details splitters | ← / → | Resize the corresponding panel. |
| Commit Details horizontal splitter | ↑ / ↓ | Adjust the file list height by five percentage points. |
| Changes Plus message | Ctrl+Enter / Cmd+Enter | Commit or amend while that action is active. |
| Changes Plus action menu | ↓ on the menu button, then ↑ / ↓, Home / End, Esc | Open, navigate or close the menu. |
| File history row | Enter or Space | Show the selected revision. |

## Extension settings

Open **Settings** with `Ctrl+,` (macOS `Cmd+,`) and search for `@ext:ronlievens.idea-git-graph`. Choose **User** to change your defaults or **Workspace** to customize the current project.

To try file selection and diff review together, run **Preferences: Open Workspace Settings (JSON)** and add these entries inside the existing object.

```json
{
  "ideaGitGraph.commit.checkboxes": true,
  "ideaGitGraph.commit.preview": true
}
```

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `ideaGitGraph.commit.checkboxes` | boolean | `false` | Select files for a temporary commit index. Staged edits take precedence. |
| `ideaGitGraph.commit.preview` | boolean | `false` | Review the temporary index diff before committing selected changes. |
| `ideaGitGraph.merge.maxHighlightLines` | number | `10000` | Use plain text above this line count per merge pane (minimum 1). |
| `ideaGitGraph.merge.maxHighlightBytes` | number | `500000` | Use plain text above this byte count per merge pane (minimum 1). |
| `ideaGitGraph.commitTemplates.autoFill` | boolean | `true` | Fill empty drafts from Git’s commit template or the repository’s `.gitmessage`. |
| `ideaGitGraph.commitTemplates.custom` | object | `{}` | Map names to messages with optional `${branch}` and `${date}` placeholders. |
| `ideaGitGraph.commitChecks.activeProfile` | string | `""` | Select a named profile. An empty name uses Changes Plus defaults. |
| `ideaGitGraph.commitChecks.profiles` | object | `{}` | Define [commit check profiles](#commit-check-profiles) that override individual toggles. |
| `ideaGitGraph.codeLens.maxLines` | integer | `5000` | Maximum file length for Git CodeLens (1–50,000 lines). |
| `ideaGitGraph.updateProject.submodules` | boolean | `false` | Run `git submodule update --init --recursive` after a successful Update Project in each repository. This can fetch missing objects and change submodule checkouts. |
| `ideaGitGraph.updateProject.strategy` | string | `"rebase"` | Choose how Update Project integrates upstream changes. `rebase` replays local commits, `merge` allows a merge commit, and `ff-only` requires a fast-forward. |
| `ideaGitGraph.codeLens.enabled` | boolean | `true` | Show Git CodeLens for supported symbols within the configured line limit. |
| `ideaGitGraph.codeLens.recentChange.enabled` | boolean | `true` | Show the most recent author and change date. |
| `ideaGitGraph.codeLens.authors.enabled` | boolean | `true` | Show distinct authors and commits for a symbol. |
| `ideaGitGraph.blame.heatmap.enabled` | boolean | `false` | Show relative line age at the editor gutter. |
| `ideaGitGraph.autolinks` | array of objects | `[]` | Set [issue links](#issue-links) for Commit Details and blame hovers. |
| `ideaGitGraph.inlineBlame.enabled` | boolean | `false` | Show Git blame information after the active editor line. |
| `ideaGitGraph.graph.columns` | array of strings | `["graph","subject","author","date"]` | Choose one or more distinct columns in display order from `graph`, `repo`, `subject`, `author`, `date` and `hash`. Unified history includes `repo` by default. |
| `ideaGitGraph.avatars.local.enabled` | boolean | `true` | Show deterministic initials badges in the Author column. Disabling it also requires remote lookups to be enabled for a remote badge to appear. |
| `ideaGitGraph.graph.showAvatars` | boolean | `false` | Legacy initials-avatar alias; when explicitly configured, it preserves backward-compatible local avatar behavior. |
| `ideaGitGraph.avatars.remote.enabled` | boolean | `true` | Allow hashed-email Gravatar and public Git-host avatar lookups. Disable for strict offline or air-gapped privacy; initials remain available. |
| `ideaGitGraph.graph.showTimeline` | boolean | `false` | Show the date scrubber above the log. |
| `ideaGitGraph.graph.highlightOwnCommits` | boolean | `true` | Bold the author of commits matching your configured Git email. |
| `ideaGitGraph.graph.dimMergeCommits` | boolean | `true` | Dim merge subjects in the graph. |
| `ideaGitGraph.graph.collapseLongEdges` | boolean | `true` | Collapse edges spanning more than 16 rows into clickable jump arrows. Disable for continuous branch lines. Change this in **Presentation Settings** (eye icon). |
| `ideaGitGraph.autoRefreshInterval` | integer | `15` | Seconds between checks for HEAD and ref changes while the graph is focused. Set to `0` to disable polling and show the manual refresh button. |
| `ideaGitGraph.pageSize` | number | `100` | Initial single-repository graph batch size (20–500). Later batches use the panel height (50–250 commits), with an explicitly configured value as the minimum. |

## Troubleshooting and known issues

| Symptom or message | What to do |
| --- | --- |
| “The index changed. Review staged changes and retry.” | Recheck the staged files in Source Control and repeat the commit preview. |
| “Resolve pending changes first” | Use **Next Conflict** and confirm each resolution before **Apply & Stage**. |
| A shortcut runs a different VS Code command | Click inside the [required view](#view-shortcuts-and-toolbar-actions) first. Check **Keyboard Shortcuts** for another binding using the same keys. |
| “Branch changed while awaiting confirmation” | Check the current branch and upstream in the graph. Restart the rebase and review the new target. |
| “Git LFS is unavailable. Showing files matching Git attributes.” | Check `git lfs version` in the integrated terminal. Install Git LFS where Git runs, restart VS Code and reopen the inspector. |
| Changes Plus is missing | Check Workspace Trust. In Source Control, right-click a view heading and enable **Changes Plus**. |
| “VS Code Git extension is disabled.” | Enable the built-in **Git** extension and check that `git --version` works in the terminal. |
| “No Git repository for the selected item.” | Open the repository folder and select a local path inside it. Check that Source Control lists the repository. |
| Git CodeLens is missing | Open a tracked file, enable editor CodeLens and check the language’s symbol support and the line limit above. |
| “Local snapshot unavailable. Check the Timeline for this file.” | Select the file in Explorer and expand **Timeline**. If no snapshot exists, use **Git > Show History** for committed versions. |
| “No unresolved conflicts.” | Check staged resolutions in the Conflicts Dashboard. Use the status bar to continue any pending operation. |
| “HEAD is detached. Check out a branch before updating the project.” | Check out a local branch in the graph. If you made commits while detached, create a branch at the current commit first. |
| “Skipped (detached HEAD)” | Open the skipped repository and check out a local branch before retrying the update. |
| “Skipped (no upstream)” | Set a tracking branch for the skipped repository. For a new local branch, use **Publish Branch** in Changes Plus, then retry **Update Project**. |
| Push fails after a commit | Check the remote, upstream and credentials in **Git Console** and your Git configuration. Verify the commit in the graph before retrying the push. |

## License

[MIT License](LICENSE) © 2026 Ron Lievens.
