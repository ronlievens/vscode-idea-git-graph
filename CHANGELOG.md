# Changelog

## Unreleased

### Added

- Combine workspace repositories and initialized submodules in **All Repositories**. Follow the timeline by committer date or open a repository from a row.
- Browse GitHub pull requests and GitLab merge requests, inspect diffs, reply inline and submit reviews using the authenticated provider CLI.
- Organize changes into changelists, stage individual hunks and shelve binary or staged edits per worktree. Restore conflicting shelves with a three-way merge.
- Show author and commit counts with Git CodeLens, highlight line age in the gutter and inspect rich blame hovers. Open issue links from hovers and Commit Details.
- Configure graph columns, avatars and the timeline. Pin branches, rename local branches and check upstream counts.
- Search code with `-S` or `-G`, select authors across all refs and filter by date range or multiple paths.
- Create fixup commits and run autosquash from Changes Plus. Manage large files with Git LFS actions.

### Changed

- Review outgoing commits before pushing. Use a separate force-push action with lease checks.
- Unified history keeps working when a repository fails to load. Refresh to retry failed repositories.
- The three-way merge editor, reflog viewer, bisect controls and OpenPGP key manager remain available alongside the new workflows.

### Security & Performance

- Require Workspace Trust. Restrict Windows executable lookup to absolute PATH entries and reject relative GPG program paths in key management.
- Apply strict webview content security policies and render untrusted text with DOM nodes. Review comments use plain text and issue links accept only HTTP and HTTPS.
- Bound review pagination and response sizes, index threads by file and limit concurrent repository queries.
- Use bounded LRU caches, viewport-based history loading and `AbortController` to cancel stale Git reads.

## 2026-12-26

### Changed

- Updated the graph UI, performance and documentation. This baseline includes Changes Plus, file history, the three-way merge editor, interactive rebase, reflog recovery, Git bisect and OpenPGP key management.
