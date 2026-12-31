# Project Tracker

Project Tracker is a powerful extension designed to streamline your workspace management across machines. It tracks your local projects, matches them accurately against your GitHub repositories by Git remote URL (even when folder names differ across machines), provides flexible alphabetical/status sorting and grouping, and integrates with AI agents via an MCP server.

## Features

- **Alphabetical & Flexible Sorting**: Sort by **Alphabetical (A–Z)**, **Alphabetical (Z–A)**, **Most Recently Opened**, or **Git Status (Behind / Ahead / Dirty First)** right from the sidebar toolbar, with an option to keep pinned projects at the top.
- **Cross-Machine GitHub Repo Matching**: Inspects each local project's actual Git remotes (`.git/config`, supporting HTTPS, SSH, multiple remotes, and worktrees) to normalize `owner/repo` and match against all your paginated GitHub repositories—so renamed local folders on different machines are recognized accurately and deleted folders can be easily re-cloned.
- **Cross-Machine Metadata Sync**: Automatically syncs pins, custom icons, colors, display aliases, and tags keyed by GitHub `owner/repo` via VS Code Settings Sync, plus manual **Export / Import Config** backup files.
- **Deep Git & GitHub Integration**:
  - Real-time branch detection, dirty file badges (`[3]`), and 7-day commit activity sparklines (`▁▂▃▅▆▇`).
  - **Ahead & Behind Badges**: Native `↓N` (red, behind), `↑N` (blue, ahead), and `↕` (diverged) badges with one-click **Pull**, **Push**, and **Sync (Pull & Push)**.
  - **Branch Management**: Switch local branches or check out remote branches as proper local tracking branches with dirty-workspace warnings.
  - **Search & Clone from GitHub**: Browse or quick-search uninstalled repositories, pick a branch, and optionally customize the local folder name when cloning.
- **Flexible Organization**:
  - **Display Aliases**: Rename how a project appears in the sidebar without renaming the folder on disk.
  - **Tags & Grouping**: Tag projects (e.g., `#work`, `#backend`), group by Tag, Parent Folder, or GitHub Owner, and filter the sidebar live.
  - **Watched Parent Folders**: Automatically discover new projects whenever folders are added to configured parent directories (plus manual Batch Import).
- **Quick Actions & Maintenance**:
  - Open in **Current Window** or **New Window** (configurable default), **Open in Integrated Terminal**, **Reveal in File Explorer**, and **Open on GitHub**.
  - **Relocate Project Folder** for moved/renamed folders (preserving pins, icons, colors, aliases, and tags) and **Clean Up Missing Projects** in one click.
- **Smart Tech Stack Detection**: Automatically detects TypeScript, Node.js, Python, Rust, Go, C#/.NET, Java, Flutter/Dart, PHP, Ruby, C/C++, Docker, and Web projects, with quick-open links to key files and Top Contributors.
- **MCP Server Integration**: Built-in Model Context Protocol server (`mcp-server.js`) exposing `list_recent_projects`, `get_project_status`, and live IDE `open_project`.

## Settings

| Setting | Default | Description |
|---|---|---|
| `project-tracker.sortOrder` | `alphabetical-asc` | Sort order: `alphabetical-asc`, `alphabetical-desc`, `recent`, or `git-status`. |
| `project-tracker.pinnedFirst` | `true` | Keep pinned projects at the top regardless of sort order. |
| `project-tracker.groupBy` | `none` | Group projects by `none`, `tag`, `parentFolder`, or `githubOwner`. |
| `project-tracker.openInNewWindow` | `true` | Default window behavior when clicking a project. |
| `project-tracker.defaultCloneDirectory` | `""` | Default parent folder for cloning GitHub repositories. |
| `project-tracker.gitFetchIntervalMinutes` | `10` | Minutes between automatic background `git fetch` checks (`0` disables auto-fetch). |
| `project-tracker.maxTrackedProjects` | `100` | Maximum tracked projects kept in history (pinned projects are never evicted). |
| `project-tracker.watchedFolders` | `[]` | Parent directories watched for automatic project discovery. |
| `project-tracker.syncMetadataByRepo` | `true` | Sync pins, icons, colors, aliases, and tags across machines by GitHub `owner/repo`. |

## MCP Server Integration

Point your MCP client to `mcp-server.js` in the extension directory to expose:
- `list_recent_projects`: Filter by `search` or `tag`, sort by `alphabetical-asc` / `alphabetical-desc` / `recent`, and inspect live branch/dirty/ahead/behind status.
- `get_project_status`: Inspect detailed Git remotes, status, tech stack, key files, 7-day sparkline, and top contributors by `path`, `name`, or `repoFullName`.
- `open_project`: Dispatches an open request via `~/.project-tracker/open_request.json` so the running IDE opens the target folder immediately.

## Development & Testing

```bash
npm test
npm run package
```

---
Built by SkdSam for a better developer experience.
