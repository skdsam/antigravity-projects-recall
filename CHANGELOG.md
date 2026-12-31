# Change Log

All notable changes to the "antigravity-project-tracker" extension will be documented in this file.

## [1.4.2]
### Added
- **Expandable Dirty Changes Tree Section**: Expanding any dirty Git project now shows a collapsible **Dirty Changes (N)** node (with status breakdown like `2 Modified, 1 Deleted`) listing every modified, untracked, added, deleted, renamed, copied, or conflicted file with color-coded diff icons, staged/unstaged labels, and click-to-open support.

## [1.4.1]
### Fixed
- **Strict Folder Deduplication**: Guaranteed that watched parent folders (`project-tracker.watchedFolders`) and tracked project folders (`tracked_projects.json`) never contain duplicates—normalizing trailing slashes, mixed path separators, and Windows/macOS path casing across settings load/change, adding/importing/relocating folders, and MCP reads, while automatically merging metadata (pins, tags, aliases, icons, colors, repo info) when deduplicating.

## [1.4.0]
### Added
- **Dual Project + GitHub Icons**: Folders linked to a GitHub repository now render a crisp light/dark-aware composite SVG icon showing both the **project/tech icon** (respecting custom icons and colors) and a **GitHub Octocat corner badge** (`project-tracker.showGitHubCornerBadge`), paired with a clickable **`$(github)` GitHub Quick Actions** inline button on every GitHub-linked project row for one-click Fetch, Pull, Push, Sync, Open PRs/Issues/Actions, or Copy URL.
- **One-Click "Update All Behind" (`project-tracker.pullAllBehind`)**: Toolbar button to safely fast-forward pull (`git pull --ff-only`) every clean repository that is behind remote while automatically skipping dirty repos and reporting a full summary.
- **Built-In "Find Duplicate GitHub Repos" (`project-tracker.findDuplicateRepos`)**: Scans tracked projects, watched folders, and linked Git worktrees to identify multiple folders pointing to the same `owner/repo`, flags **LATEST**, **SAME VERSION**, **OLDER (Merged)**, or **OLDER (Diverged)**, and lets you safely remove older copies or prune worktrees directly from the IDE.
- **One-Click Status Filter Presets (`project-tracker.filterByStatus`)**: Filter the sidebar instantly by **Behind (`↓`)**, **Ahead (`↑`)**, **Dirty (`*`)**, **GitHub-Linked**, **Local-Only**, **Git Health Issues**, **Missing Folders**, or text search—with live counts shown in the picker and view header.
- **Live GitHub Actions, Pull Requests & Issues**: Expanding a GitHub-linked project shows its visibility/stars, latest GitHub Actions CI run status (passing/failing/running), and expandable open Pull Requests and Issues lists (`project-tracker.showGitHubLiveInfo`).
- **Run Project Scripts Without Switching Windows**: Automatically discovers runnable scripts from `package.json`, `Makefile`, and `pyproject.toml` under a collapsible **Scripts** node; click any script to launch it in an integrated terminal at that project folder.
- **Publish Local Folder to GitHub (`project-tracker.publishToGitHub`)**: Right-click any local-only folder to initialize Git (if needed), create an initial commit, create a public or private repository via GitHub API, push `origin`, and immediately link the dual GitHub icon.
- **Git Health / `safe.directory` Auto-Fix (`project-tracker.fixGitHealth`)**: Detects Windows SID `dubious ownership` Git errors, displays a warning indicator and inline wrench button, and fixes it in one click (`git config --global --add safe.directory`).
- **Multi-Select Batch Clone from GitHub**: Select multiple uninstalled GitHub repositories in **Search / Batch Clone from GitHub** to clone them all into a chosen parent directory in one go.
- **Live Summary Header**: Sidebar header description displays compact live counts (e.g. `68 • ↓3 • ↑1 • *4 • A–Z`).

## [1.3.0]
### Added
- **Alphabetical & Flexible Sorting**: Sort projects by **Alphabetical (A–Z)** (new default), **Alphabetical (Z–A)**, **Most Recently Opened**, or **Git Status (Behind / Ahead / Dirty First)** via the sidebar toolbar (`Change Sort Order`) or `project-tracker.sortOrder`, plus a toggle to keep pinned projects at the top.
- **Accurate Cross-Machine GitHub Repo Matching**: Matches "Available on GitHub" repositories against local projects using normalized Git remote URLs (`owner/repo` from `.git/config`, supporting HTTPS, SSH, credentials, multiple remotes, and worktrees) instead of folder names. Renamed local folders on different machines are now properly recognized as installed, non-git folders no longer cause false collisions, and missing/deleted local folders no longer block re-cloning.
- **Full GitHub Pagination & Quick Clone**: Paginates `/user/repos?per_page=100` (no longer capped at 50 repos), caches responses, adds **Search & Clone from GitHub**, and lets you choose a custom local folder name when cloning.
- **Ahead & Behind Git Sync**: Shows both ahead (`↑N`) and behind (`↓N`) indicators (and `↕` when diverged) with safe 2-character native badges, plus **Push Commits** and **Sync (Pull & Push)** actions.
- **Window & Quick Actions**: Configurable default open behavior (`project-tracker.openInNewWindow`), plus context menu actions for **Open in Current Window**, **Open in New Window**, **Open in Integrated Terminal**, **Reveal in File Explorer**, and **Open on GitHub**.
- **Display Aliases, Tags, Grouping & Live Filter**: Set custom display aliases (without renaming folders on disk), assign `#tags`, group by Tag / Parent Folder / GitHub Owner, and filter the sidebar live.
- **Cross-Machine Metadata Sync & Export/Import**: Automatically syncs pins, icons, colors, aliases, and tags keyed by GitHub `owner/repo` via VS Code Settings Sync (`globalState.setKeysForSync`), plus manual JSON **Export / Import**.
- **Watched Parent Folders & Maintenance Tools**: Auto-discover new projects inside configured parent directories (`project-tracker.watchedFolders`), **Relocate Project Folder** for moved folders (preserving metadata), and **Clean Up Missing Projects**.
- **Expanded Tech Stack Detection**: Added TypeScript, C#/.NET, Java, Docker, C/C++, Flutter/Dart, and Ruby detection along with expanded key files.
- **Upgraded MCP Server**: Cross-platform storage paths, enriched `list_recent_projects` (search, tag, sort, live Git status), new `get_project_status` tool, and live IDE IPC for `open_project`.
- **Extension Settings & Unit Tests**: Added full `contributes.configuration` settings and automated unit test suite (`npm test`).

### Fixed
- Eliminated synchronous disk reads in `provideFileDecoration` by indexing tracked projects in memory.
- Added bounded concurrency (5 workers) and per-project metadata caching so refreshing no longer spawns unbounded parallel Git processes or clears the entire cache on single-project pulls/branch switches.
- Pinned projects are never evicted when enforcing `maxTrackedProjects`.
- Remote branch checkouts now create/switch to a local tracking branch (`git checkout -t`) instead of entering detached HEAD.
- Replaced shell string interpolation with `execFile` argument arrays across all Git commands.
- Fixed branch-clone notification displaying `"Cloning undefined..."` and deduplicated cloned paths.
- Scoped `removeProject` context/inline menu strictly to project items (no longer shown on GitHub section, branches, or files).
- Stopped showing `"Branches"` under non-git folders and fixed empty `"Top Contributors"` entries on repositories with zero commits.
- Replaced Windows-only `process.env.USERPROFILE` with `os.homedir()` across both the extension and MCP server.
- Hooked `vscode.authentication.onDidChangeSessions` so GitHub sign-out/account switches properly invalidate cached sessions and repos.

## [1.1.15]
- Added mandatory confirmation prompt for all branch switches to prevent accidental clicks.
- Improved switch branch warning logic for dirty workspaces.

## [1.1.14]
- Added Branch Management features.
- Support for listing remote branches in "Available on GitHub" section.
- Support for cloning specific branches from GitHub.
- Support for listing and switching local branches for tracked projects.
- Added "dirty check" when switching branches to prevent accidental data loss.

## [1.1.13]
- Fixed issue where repository "behind" badges would disappear during refresh.
- Improved UI stability by preserving status cache until new data is fetched.

## [1.1.12]
- Fixed default clone directory to point to the scratch folder.
- Made the scratch folder path dynamic (portable across different users).
- Suppressed persistent update notifications.

## [1.1.11]
- Implemented "Red" native sync.
- Improved status badges and label cleanup.

## [1.1.10]
- Optimized status detection and UI enhancements.

## [1.1.9]
- General bug fixes and performance improvements.

## [1.1.8]
- Added advanced Git integration with real-time status tracking.
- Implemented visual sparklines for commit activity over the last 7 days.
- Added support for custom project icons and colors.
- Enhanced project pinning with dedicated visual markers.
- Added top contributors list for Git repositories.
- Improved metadata extraction for various tech stacks (Node.js, Python, Rust, Go, etc.).

## [1.1.7]
- Release version
