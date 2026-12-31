# Project Tracker

Project Tracker streamlines multi-machine workspace management. It tracks your local projects, renders dual **Project + GitHub** icons on GitHub-linked folders, matches repositories accurately by Git remote URL across different folder names, supports one-click bulk updates, duplicate repo detection, live GitHub Actions/PRs/Issues, runnable project scripts, and MCP integration.

## Features

- **Dual Project + GitHub Icons & Quick Actions**: Folders linked to GitHub show a light/dark-aware composite icon combining your **project/tech icon** (and custom color) with a **GitHub Octocat corner badge**, plus a clickable **`$(github)`** inline button for one-click Fetch, Pull, Push, Sync, PRs, Issues, Actions, or Copy URL. Local-only folders stay visually distinct and offer one-click **Publish Folder to GitHub**.
- **Alphabetical & Flexible Sorting**: Sort by **Alphabetical (A–Z)**, **Alphabetical (Z–A)**, **Most Recently Opened**, or **Git Status (Behind / Ahead / Dirty First)** from the sidebar toolbar, with pinned projects optionally kept at the top.
- **One-Click Status Filter Presets & Live Summary Header**: View live project counts (`68 • ↓3 • ↑1 • *4 • A–Z`) in the sidebar header and filter by **Behind**, **Ahead**, **Dirty**, **GitHub-Linked**, **Local-Only**, **Git Health Issues**, **Missing Folders**, or free text.
- **One-Click "Update All Behind"**: Safely fast-forward pulls (`git pull --ff-only`) every clean repository behind remote while automatically skipping dirty working trees.
- **Built-In "Find Duplicate GitHub Repos"**: Scans tracked projects, watched folders, and linked Git worktrees to spot multiple copies of the same `owner/repo`, highlights **LATEST** vs **SAME VERSION** vs **OLDER (Merged)**, and lets you safely remove older copies or prune worktrees.
- **Cross-Machine GitHub Matching & Metadata Sync**: Matches installed repos by normalized Git remote URL (`owner/repo`) across HTTPS/SSH/worktrees, paginates all GitHub repos, supports **Multi-Select Batch Clone**, and syncs pins, icons, colors, aliases, and tags keyed by `owner/repo` via Settings Sync or JSON **Export / Import**.
- **Live GitHub Status & Project Script Runner**: Expand any GitHub-linked project to view **GitHub Actions CI status**, open **Pull Requests**, open **Issues**, and runnable **Scripts** (`package.json`, `Makefile`, `pyproject.toml`) that launch directly in a terminal at that project folder without switching windows.
- **Git Health Auto-Fix**: Detects `dubious ownership` Git errors and provides a one-click **Trust Folder (`safe.directory`)** fix.
- **Flexible Organization & Maintenance**: Display aliases, `#tags`, grouping (Tag / Parent Folder / GitHub Owner), watched parent folders, **Relocate Project Folder**, and **Clean Up Missing Projects**.
- **MCP Server Integration**: Built-in Model Context Protocol server (`mcp-server.js`) exposing `list_recent_projects`, `get_project_status`, and live IDE `open_project`.

## Settings

| Setting | Default | Description |
|---|---|---|
| `project-tracker.sortOrder` | `alphabetical-asc` | Sort order: `alphabetical-asc`, `alphabetical-desc`, `recent`, or `git-status`. |
| `project-tracker.pinnedFirst` | `true` | Keep pinned projects at the top regardless of sort order. |
| `project-tracker.groupBy` | `none` | Group projects by `none`, `tag`, `parentFolder`, or `githubOwner`. |
| `project-tracker.showGitHubCornerBadge` | `true` | Show dual Project + GitHub corner-badged icons on GitHub-linked folders. |
| `project-tracker.showGitHubLiveInfo` | `true` | Show live GitHub Actions, Pull Requests, and Issues when expanding a project. |
| `project-tracker.openInNewWindow` | `true` | Default window behavior when clicking a project. |
| `project-tracker.defaultCloneDirectory` | `""` | Default parent folder for cloning GitHub repositories. |
| `project-tracker.gitFetchIntervalMinutes` | `10` | Minutes between automatic background `git fetch` checks (`0` disables auto-fetch). |
| `project-tracker.maxTrackedProjects` | `100` | Maximum tracked projects kept in history (pinned projects are never evicted). |
| `project-tracker.watchedFolders` | `[]` | Parent directories watched for automatic project discovery. |
| `project-tracker.syncMetadataByRepo` | `true` | Sync pins, icons, colors, aliases, and tags across machines by GitHub `owner/repo`. |

## Development & Testing

```bash
npm test
npm run package
```

---
Built by SkdSam for a better developer experience.
