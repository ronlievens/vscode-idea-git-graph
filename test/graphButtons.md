# Git Graph button inventory

The graph mounts native buttons through `media/modules/dom.js`. The DOM tests exercise their click handlers. Custom keyboard handling is tested on the controls that implement it.

| Area | Controls | Automated tests |
| --- | --- | --- |
| Toolbar | Repository picker, branch picker, graph mode, reflog, manual refresh, Graph and Timeline, presentation settings, statistics, filters | graphButtons, branchSelect, main-localization, autoRefresh |
| Query | Completion options, regex, match case, syntax help, close, examples, message and code modes, no merges, collapse, highlight current branch, my branches | graphButtons, main-localization, queryParser |
| Branch filter | All Branches, local, remote and tag rows, repository selector, search and keyboard selection | branchSelect, remoteBranchMenu, extensionActions, multiRepoStreams |
| Presentation | Long edges, own commits, dim merges, cherry picks, avatars, timeline, column visibility and move left or right | graphButtons, main-localization |
| History | Statistics file, folder, branch and month, bisect head, tested commits, good, bad, skip, run and reset | graphButtons, main-localization |
| Graph | Commit selection, folded rows, jump arrows, cancel jump, older commits, retry | graphButtons, main-localization |
| Details | Close, parent jump, browse revision, download key, clear comparison, multi-file diff, file rows, remaining files, previous and next pages | graphButtons, commitDetails, main-localization |
| Sidebar | Group and folder disclosure, select ref, checkout, branch menu actions, stash apply, pop and drop, add and open worktree, submodule update, sync and open | graphButtons, sidebarContextMenu, branchSelect, main-localization |
| Multiple repositories | Enabled roots, branch and path scopes, root ref rows, fetch, pull, push preview, file preview, first chunk, next chunk and next hunk | graphButtons, branchSelect, main-localization, multiRepoStreams |

Author and date filters use query terms. The graph has no separate author, date, clear-search or sidebar-toggle buttons. The sidebar search uses a native search input. Commit operations contributed through VS Code context menus are covered separately by contextMenus, extensionActions and commitActions.
