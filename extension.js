const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const https = require('https');

const {
    runGit,
    getProjectGitRemotesSync,
    getProjectGitRemotesAsync,
    getGitBranchSync,
    formatSyncBadge,
    checkGitStatus,
    getLocalBranches,
    getGitActivity,
    getTopContributors,
    detectTechAndFiles
} = require('./lib/gitUtils');

const {
    getStorageDir,
    getStoragePath,
    getOpenRequestPath,
    getDefaultCloneDir,
    normalizePathKey,
    getDisplayName,
    getRelativeTimeString,
    sortProjects,
    trimProjectsPreservingPinned,
    filterUninstalledGitHubRepos,
    groupProjects,
    extractSyncableMetadata,
    mergeSyncedRepoMetadata,
    parseLinkHeaderNext,
    runWithConcurrency
} = require('./lib/projectUtils');

const REPO_METADATA_SYNC_KEY = 'project-tracker.repoMetadata';
const GITHUB_REPOS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const METADATA_CONCURRENCY = 5;

function activate(context) {
    const storageDir = getStorageDir();
    const storagePath = getStoragePath();
    const openRequestPath = getOpenRequestPath();

    // Enable Settings Sync for per-repo metadata across machines
    try {
        context.globalState.setKeysForSync([REPO_METADATA_SYNC_KEY]);
    } catch (e) {
        console.error('Project Tracker: setKeysForSync failed', e);
    }

    // Configuration helper
    function getConfig() {
        const cfg = vscode.workspace.getConfiguration('project-tracker');
        return {
            sortOrder: cfg.get('sortOrder', 'alphabetical-asc'),
            pinnedFirst: cfg.get('pinnedFirst', true),
            groupBy: cfg.get('groupBy', 'none'),
            openInNewWindow: cfg.get('openInNewWindow', true),
            defaultCloneDirectory: cfg.get('defaultCloneDirectory', ''),
            gitFetchIntervalMinutes: cfg.get('gitFetchIntervalMinutes', 10),
            maxTrackedProjects: cfg.get('maxTrackedProjects', 100),
            watchedFolders: cfg.get('watchedFolders', []),
            syncMetadataByRepo: cfg.get('syncMetadataByRepo', true)
        };
    }

    // In-memory cache of tracked_projects.json to avoid synchronous disk reads in provideFileDecoration
    let projectsCache = null;
    let projectsCacheMtime = 0;
    let projectsIndexByPath = new Map();

    function rebuildProjectIndex(projects) {
        projectsIndexByPath = new Map();
        if (Array.isArray(projects)) {
            for (const p of projects) {
                if (p && p.path) {
                    projectsIndexByPath.set(normalizePathKey(p.path), p);
                }
            }
        }
    }

    function getProjects() {
        if (!fs.existsSync(storagePath)) {
            projectsCache = [];
            projectsCacheMtime = 0;
            projectsIndexByPath.clear();
            return [];
        }
        try {
            const stat = fs.statSync(storagePath);
            if (projectsCache !== null && stat.mtimeMs === projectsCacheMtime) {
                return projectsCache;
            }
            const content = fs.readFileSync(storagePath, 'utf8');
            if (!content.trim()) {
                projectsCache = [];
                projectsCacheMtime = stat.mtimeMs;
                projectsIndexByPath.clear();
                return [];
            }
            const parsed = JSON.parse(content);
            if (!Array.isArray(parsed)) return [];
            projectsCache = parsed;
            projectsCacheMtime = stat.mtimeMs;
            rebuildProjectIndex(parsed);
            return parsed;
        } catch (e) {
            console.error('Project Tracker: Error parsing projects storage:', e);
            return projectsCache;
        }
    }

    function saveProjects(projects) {
        const cfg = getConfig();
        const trimmed = trimProjectsPreservingPinned(projects, cfg.maxTrackedProjects);
        if (!fs.existsSync(path.dirname(storagePath))) {
            fs.mkdirSync(path.dirname(storagePath), { recursive: true });
        }
        fs.writeFileSync(storagePath, JSON.stringify(trimmed, null, 2));
        projectsCache = trimmed;
        try {
            projectsCacheMtime = fs.statSync(storagePath).mtimeMs;
        } catch {
            projectsCacheMtime = Date.now();
        }
        rebuildProjectIndex(trimmed);
    }

    // Cross-machine synced repo metadata helpers
    function getSyncedRepoMetadataMap() {
        return context.globalState.get(REPO_METADATA_SYNC_KEY, {}) || {};
    }

    async function persistProjectToSyncedMetadata(project) {
        if (!getConfig().syncMetadataByRepo) return;
        if (!project) return;
        let repoFullName = project.repoFullName;
        if (!repoFullName && project.path && fs.existsSync(project.path)) {
            const remoteInfo = getProjectGitRemotesSync(project.path);
            if (remoteInfo.githubRepo) {
                repoFullName = remoteInfo.githubRepo.fullName;
                project.repoFullName = repoFullName;
                project.remoteUrl = remoteInfo.githubRepo.webUrl;
            }
        }
        if (!repoFullName) return;

        const key = repoFullName.toLowerCase();
        const map = { ...getSyncedRepoMetadataMap() };
        map[key] = extractSyncableMetadata(project);
        await context.globalState.update(REPO_METADATA_SYNC_KEY, map);
    }

    function enrichAndSyncProject(project) {
        if (!project || !project.path || !fs.existsSync(project.path)) return false;
        let changed = false;

        const remoteInfo = getProjectGitRemotesSync(project.path);
        if (remoteInfo.githubRepo) {
            if (project.repoFullName !== remoteInfo.githubRepo.fullName) {
                project.repoFullName = remoteInfo.githubRepo.fullName;
                changed = true;
            }
            if (project.remoteUrl !== remoteInfo.githubRepo.webUrl) {
                project.remoteUrl = remoteInfo.githubRepo.webUrl;
                changed = true;
            }
        }

        if (getConfig().syncMetadataByRepo && project.repoFullName) {
            const syncedMap = getSyncedRepoMetadataMap();
            if (mergeSyncedRepoMetadata(project, syncedMap, false)) {
                changed = true;
            }
        }
        return changed;
    }

    // GitHub Session & Repo Cache
    let cachedSession = null;
    let githubReposCache = {
        repos: null,
        timestamp: 0
    };

    context.subscriptions.push(vscode.authentication.onDidChangeSessions((e) => {
        if (e.provider.id === 'github') {
            cachedSession = null;
            githubReposCache = { repos: null, timestamp: 0 };
            projectDataProvider.refresh(false);
        }
    }));

    async function getGitHubSession(silent = true) {
        if (cachedSession && silent) return cachedSession;
        try {
            const session = await vscode.authentication.getSession('github', ['repo', 'user'], {
                createIfNone: !silent
            });
            cachedSession = session || null;
            return cachedSession;
        } catch (e) {
            console.error('Project Tracker: GitHub session error', e);
            return null;
        }
    }

    function githubApiGet(urlOrPath, token) {
        return new Promise((resolve) => {
            let options;
            if (urlOrPath.startsWith('http://') || urlOrPath.startsWith('https://')) {
                const parsed = new URL(urlOrPath);
                options = {
                    hostname: parsed.hostname,
                    path: parsed.pathname + parsed.search,
                    method: 'GET',
                    headers: {
                        'Authorization': `token ${token}`,
                        'User-Agent': 'vscode-project-tracker',
                        'Accept': 'application/vnd.github+json'
                    }
                };
            } else {
                options = {
                    hostname: 'api.github.com',
                    path: urlOrPath,
                    method: 'GET',
                    headers: {
                        'Authorization': `token ${token}`,
                        'User-Agent': 'vscode-project-tracker',
                        'Accept': 'application/vnd.github+json'
                    }
                };
            }

            const req = https.request(options, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(data);
                        resolve({
                            statusCode: res.statusCode,
                            headers: res.headers,
                            body: parsed
                        });
                    } catch {
                        resolve({ statusCode: res.statusCode, headers: res.headers, body: null });
                    }
                });
            });

            req.on('error', () => resolve({ statusCode: 0, headers: {}, body: null }));
            req.setTimeout(15000, () => {
                req.destroy();
                resolve({ statusCode: 0, headers: {}, body: null });
            });
            req.end();
        });
    }

    async function fetchGitHubRepos(forceRefresh = false) {
        const session = await getGitHubSession(true);
        if (!session) return [];

        const now = Date.now();
        if (
            !forceRefresh &&
            githubReposCache.repos &&
            (now - githubReposCache.timestamp < GITHUB_REPOS_CACHE_TTL)
        ) {
            return githubReposCache.repos;
        }

        const allRepos = [];
        let nextUrl = '/user/repos?sort=updated&per_page=100';
        const MAX_PAGES = 10; // Up to 1,000 repos
        let page = 0;

        while (nextUrl && page < MAX_PAGES) {
            page++;
            const res = await githubApiGet(nextUrl, session.accessToken);
            if (res.statusCode !== 200 || !Array.isArray(res.body)) {
                break;
            }
            for (const r of res.body) {
                allRepos.push({
                    name: r.name,
                    fullName: r.full_name,
                    url: r.clone_url,
                    htmlUrl: r.html_url,
                    description: r.description,
                    private: Boolean(r.private),
                    defaultBranch: r.default_branch,
                    updatedAt: r.updated_at
                });
            }
            nextUrl = parseLinkHeaderNext(res.headers.link);
        }

        githubReposCache = {
            repos: allRepos,
            timestamp: Date.now()
        };
        return allRepos;
    }

    async function fetchGitHubBranches(repoFullName) {
        const session = await getGitHubSession(true);
        if (!session || !repoFullName) return [];

        const res = await githubApiGet(`/repos/${repoFullName}/branches?per_page=100`, session.accessToken);
        if (res.statusCode === 200 && Array.isArray(res.body)) {
            return res.body
                .map(b => b.name)
                .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
        }
        return [];
    }

    // Per-project status & metadata cache (keyed by normalizePathKey(path))
    const gitStatusCache = new Map();
    const metadataCache = new Map();
    let backgroundRefreshRunning = false;
    let activeFilterText = '';

    function buildFastMetadata(projectPath) {
        const key = normalizePathKey(projectPath);
        const cachedMeta = metadataCache.get(key);
        const cachedStatus = gitStatusCache.get(key);

        if (cachedMeta) {
            return cachedMeta;
        }

        const remoteInfo = getProjectGitRemotesSync(projectPath);
        const { tech, files } = detectTechAndFiles(projectPath);
        const branch = remoteInfo.isGitRepo ? getGitBranchSync(projectPath) : null;

        return {
            isGitRepo: remoteInfo.isGitRepo,
            githubRepo: remoteInfo.githubRepo,
            branch: cachedStatus ? (cachedStatus.branch || branch) : branch,
            tech,
            files,
            isDirty: cachedStatus ? cachedStatus.isDirty : false,
            gitDiffCount: cachedStatus ? cachedStatus.count : 0,
            isBehind: cachedStatus ? cachedStatus.isBehind : false,
            behindCount: cachedStatus ? cachedStatus.behindCount : 0,
            isAhead: cachedStatus ? cachedStatus.isAhead : false,
            aheadCount: cachedStatus ? cachedStatus.aheadCount : 0,
            sparkline: '',
            contributors: [],
            hydrated: false
        };
    }

    async function refreshProjectMetadata(projectPath, forceFetch = false) {
        if (!projectPath || !fs.existsSync(projectPath)) return null;

        const key = normalizePathKey(projectPath);
        const cfg = getConfig();
        const fetchIntervalMs = Math.max(0, cfg.gitFetchIntervalMinutes) * 60 * 1000;
        const prevStatus = gitStatusCache.get(key);
        const now = Date.now();

        const shouldFetch = cfg.gitFetchIntervalMinutes > 0 && (
            forceFetch ||
            !prevStatus ||
            !prevStatus.fetchTimestamp ||
            (now - prevStatus.fetchTimestamp >= fetchIntervalMs)
        );

        const remoteInfo = await getProjectGitRemotesAsync(projectPath);
        const { tech, files } = detectTechAndFiles(projectPath);

        const metadata = {
            isGitRepo: remoteInfo.isGitRepo,
            githubRepo: remoteInfo.githubRepo,
            branch: remoteInfo.isGitRepo ? getGitBranchSync(projectPath) : null,
            tech,
            files,
            isDirty: false,
            gitDiffCount: 0,
            isBehind: false,
            behindCount: 0,
            isAhead: false,
            aheadCount: 0,
            sparkline: '',
            contributors: [],
            hydrated: true,
            timestamp: now
        };

        if (remoteInfo.isGitRepo) {
            const gitStatus = await checkGitStatus(projectPath, { shouldFetch });
            metadata.isDirty = gitStatus.isDirty;
            metadata.gitDiffCount = gitStatus.count;
            metadata.isBehind = gitStatus.isBehind;
            metadata.behindCount = gitStatus.behindCount;
            metadata.isAhead = gitStatus.isAhead;
            metadata.aheadCount = gitStatus.aheadCount;
            if (gitStatus.branch) {
                metadata.branch = gitStatus.branch;
            }

            const [sparkline, contributors] = await Promise.all([
                getGitActivity(projectPath),
                getTopContributors(projectPath)
            ]);
            metadata.sparkline = sparkline;
            metadata.contributors = contributors;

            gitStatusCache.set(key, {
                branch: metadata.branch,
                isDirty: metadata.isDirty,
                count: metadata.gitDiffCount,
                isBehind: metadata.isBehind,
                behindCount: metadata.behindCount,
                isAhead: metadata.isAhead,
                aheadCount: metadata.aheadCount,
                timestamp: now,
                fetchTimestamp: shouldFetch ? now : (prevStatus ? prevStatus.fetchTimestamp : 0)
            });

            projectDecorationProvider.refresh(vscode.Uri.file(projectPath));
        }

        metadataCache.set(key, metadata);
        return metadata;
    }

    async function refreshAllProjectsInBackground(forceFetch = false) {
        if (backgroundRefreshRunning && !forceFetch) return;
        backgroundRefreshRunning = true;

        try {
            const projects = getProjects() || [];
            const existing = projects.filter(p => p && p.path && fs.existsSync(p.path));
            let storageChanged = false;

            await runWithConcurrency(existing, METADATA_CONCURRENCY, async (p) => {
                const meta = await refreshProjectMetadata(p.path, forceFetch);
                if (meta && meta.githubRepo) {
                    if (p.repoFullName !== meta.githubRepo.fullName || p.remoteUrl !== meta.githubRepo.webUrl) {
                        p.repoFullName = meta.githubRepo.fullName;
                        p.remoteUrl = meta.githubRepo.webUrl;
                        storageChanged = true;
                    }
                    if (getConfig().syncMetadataByRepo) {
                        const syncedMap = getSyncedRepoMetadataMap();
                        if (mergeSyncedRepoMetadata(p, syncedMap, false)) {
                            storageChanged = true;
                        }
                    }
                }
            });

            if (storageChanged) {
                saveProjects(projects);
            }
            projectDataProvider.fireOnly();
            projectDecorationProvider.refresh();
        } catch (e) {
            console.error('Project Tracker: Background refresh error', e);
        } finally {
            backgroundRefreshRunning = false;
        }
    }

    function invalidateSingleProject(projectPath) {
        const key = normalizePathKey(projectPath);
        gitStatusCache.delete(key);
        metadataCache.delete(key);
    }

    class ProjectItem extends vscode.TreeItem {
        constructor(label, collapsibleState, projectPath, type = 'project') {
            super(label, collapsibleState);
            this.projectPath = projectPath;
            this.resourceUri = (type === 'project' && projectPath) ? vscode.Uri.file(projectPath) : undefined;
            this.type = type;
        }
    }

    class ProjectDecorationProvider {
        constructor() {
            this._onDidChangeFileDecorations = new vscode.EventEmitter();
            this.onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;
        }

        refresh(uri) {
            this._onDidChangeFileDecorations.fire(uri);
        }

        provideFileDecoration(uri) {
            if (!uri || uri.scheme !== 'file') return undefined;
            // O(1) in-memory lookup: zero synchronous disk reads!
            const key = normalizePathKey(uri.fsPath);
            if (!projectsIndexByPath.has(key)) return undefined;

            const cache = gitStatusCache.get(key);
            if (!cache) return undefined;

            const badge = formatSyncBadge(cache.aheadCount, cache.behindCount);
            if (!badge) return undefined;

            const parts = [];
            if (cache.behindCount > 0) parts.push(`Behind remote by ${cache.behindCount} commit(s)`);
            if (cache.aheadCount > 0) parts.push(`Ahead of remote by ${cache.aheadCount} commit(s)`);

            const color = cache.isBehind
                ? new vscode.ThemeColor('errorForeground')
                : new vscode.ThemeColor('charts.blue');

            return {
                badge,
                tooltip: parts.join(' • '),
                color,
                propagate: false
            };
        }
    }

    const techIconMap = {
        'TypeScript': 'symbol-interface',
        'Node.js': 'package',
        'Python': 'symbol-method',
        'Web': 'globe',
        'Rust': 'tools',
        'Go': 'symbol-class',
        'PHP': 'code',
        'C#/.NET': 'symbol-namespace',
        'Java': 'coffee',
        'Docker': 'vm',
        'C/C++': 'file-code',
        'Flutter/Dart': 'device-mobile',
        'Ruby': 'ruby'
    };

    function createProjectTreeItem(p) {
        const exists = fs.existsSync(p.path);
        const relTime = getRelativeTimeString(p.lastAccessed);
        const metadata = exists ? buildFastMetadata(p.path) : null;
        const displayName = getDisplayName(p);

        const labelTitle = (exists && metadata && metadata.gitDiffCount > 0)
            ? `${displayName} [${metadata.gitDiffCount}]`
            : displayName;

        let typeIcon = 'symbol-folder';
        if (p.icon) {
            typeIcon = p.icon;
        } else if (metadata && metadata.tech.length > 0) {
            typeIcon = techIconMap[metadata.tech[0]] || 'symbol-folder';
        }

        if (!exists) typeIcon = 'error';

        let iconColor = p.color ? new vscode.ThemeColor(p.color) : undefined;
        if (exists && metadata && metadata.isBehind && !p.color) {
            iconColor = new vscode.ThemeColor('errorForeground');
        } else if (exists && metadata && metadata.isAhead && !p.color) {
            iconColor = new vscode.ThemeColor('charts.blue');
        }

        const item = new ProjectItem(
            p.pinned ? `📌 ${labelTitle}` : labelTitle,
            exists ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
            p.path,
            'project'
        );

        item.iconPath = new vscode.ThemeIcon(typeIcon, iconColor);

        const descParts = [];
        if (exists && metadata) {
            if (metadata.branch) {
                descParts.push(`🌿 ${metadata.branch}${metadata.isDirty ? '*' : ''}`);
            }
            const syncParts = [];
            if (metadata.aheadCount > 0) syncParts.push(`↑${metadata.aheadCount}`);
            if (metadata.behindCount > 0) syncParts.push(`↓${metadata.behindCount}`);
            if (syncParts.length > 0) descParts.push(syncParts.join(' '));
            if (metadata.sparkline && metadata.sparkline.trim()) descParts.push(metadata.sparkline);
        }
        if (Array.isArray(p.tags) && p.tags.length > 0) {
            descParts.push(p.tags.map(t => `#${t}`).join(' '));
        }
        if (relTime) descParts.push(relTime);

        item.description = exists ? descParts.join(' • ') : `(Missing) ${relTime}`;

        const tooltipLines = [
            `${p.pinned ? '📌 ' : ''}${displayName}${p.alias ? ` (folder: ${p.name})` : ''}`,
            p.path
        ];
        const repoFullName = (metadata && metadata.githubRepo && metadata.githubRepo.fullName) || p.repoFullName;
        if (repoFullName) tooltipLines.push(`GitHub: ${repoFullName}`);
        if (exists && metadata) {
            if (metadata.branch) tooltipLines.push(`Branch: ${metadata.branch}${metadata.isDirty ? ` (${metadata.gitDiffCount} changed)` : ''}`);
            if (metadata.behindCount > 0) tooltipLines.push(`Behind remote: ${metadata.behindCount}`);
            if (metadata.aheadCount > 0) tooltipLines.push(`Ahead of remote: ${metadata.aheadCount}`);
            if (metadata.tech.length > 0) tooltipLines.push(`Tech: ${metadata.tech.join(', ')}`);
        } else {
            tooltipLines.push('Status: Folder not found on disk (right-click to Relocate or Remove)');
        }
        if (Array.isArray(p.tags) && p.tags.length > 0) {
            tooltipLines.push(`Tags: ${p.tags.join(', ')}`);
        }
        item.tooltip = tooltipLines.join('\n');

        let contextValue;
        if (!exists) {
            contextValue = 'invalid-project';
        } else {
            const flags = [p.pinned ? 'projectPinned' : 'project'];
            if (metadata && metadata.isGitRepo) flags.push('git');
            if (repoFullName) flags.push('gh');
            if (metadata && metadata.isBehind) flags.push('behind');
            if (metadata && metadata.isAhead) flags.push('ahead');
            contextValue = flags.join(':');
        }
        item.contextValue = contextValue;
        item.repoFullName = repoFullName || null;
        item.remoteUrl = (metadata && metadata.githubRepo && metadata.githubRepo.webUrl) || p.remoteUrl || null;

        item.command = {
            command: 'project-tracker.openProject',
            title: 'Open Project',
            arguments: [p.path]
        };

        return item;
    }

    function matchesFilter(project, filterText) {
        if (!filterText) return true;
        const needle = filterText.toLowerCase();
        const haystack = [
            getDisplayName(project),
            project.name || '',
            project.path || '',
            project.repoFullName || '',
            ...(Array.isArray(project.tags) ? project.tags : [])
        ].join(' ').toLowerCase();
        return haystack.includes(needle);
    }

    class ProjectDataProvider {
        constructor() {
            this._onDidChangeTreeData = new vscode.EventEmitter();
            this.onDidChangeTreeData = this._onDidChangeTreeData.event;
        }

        fireOnly() {
            this._onDidChangeTreeData.fire();
        }

        refresh(triggerBackground = true, forceFetch = false) {
            this._onDidChangeTreeData.fire();
            projectDecorationProvider.refresh();
            if (triggerBackground) {
                refreshAllProjectsInBackground(forceFetch);
            }
        }

        getTreeItem(element) {
            return element;
        }

        async getChildren(element) {
            const cfg = getConfig();

            if (!element) {
                let projects = getProjects();
                if (!projects) return [];

                // Enrich local projects with fast git remote detection & synced metadata
                let changed = false;
                for (const p of projects) {
                    if (enrichAndSyncProject(p)) changed = true;
                }
                if (changed) saveProjects(projects);

                const filteredProjects = activeFilterText
                    ? projects.filter(p => matchesFilter(p, activeFilterText))
                    : projects;

                const sortedProjects = sortProjects(filteredProjects, {
                    sortOrder: cfg.sortOrder,
                    pinnedFirst: cfg.pinnedFirst,
                    statusMap: gitStatusCache
                });

                const items = [];

                // Active filter banner item
                if (activeFilterText) {
                    const filterItem = new ProjectItem(
                        `Filter: "${activeFilterText}" (click to clear)`,
                        vscode.TreeItemCollapsibleState.None,
                        null,
                        'filter-banner'
                    );
                    filterItem.iconPath = new vscode.ThemeIcon('filter-filled');
                    filterItem.contextValue = 'filterBanner';
                    filterItem.command = {
                        command: 'project-tracker.clearFilter',
                        title: 'Clear Filter'
                    };
                    items.push(filterItem);
                }

                // GitHub section / sign-in
                try {
                    const session = await getGitHubSession(true);
                    if (session) {
                        const githubSection = new ProjectItem(
                            'Available on GitHub',
                            vscode.TreeItemCollapsibleState.Collapsed,
                            null,
                            'section'
                        );
                        githubSection.iconPath = new vscode.ThemeIcon('github');
                        githubSection.contextValue = 'githubSection';
                        items.push(githubSection);
                    } else {
                        const signInItem = new ProjectItem(
                            'Sign in to GitHub...',
                            vscode.TreeItemCollapsibleState.None,
                            null,
                            'auth'
                        );
                        signInItem.iconPath = new vscode.ThemeIcon('github');
                        signInItem.command = {
                            command: 'project-tracker.signInGitHub',
                            title: 'Sign in to GitHub'
                        };
                        signInItem.contextValue = 'signInItem';
                        items.push(signInItem);
                    }
                } catch (e) {
                    console.error('Project Tracker: Error in getChildren session check', e);
                }

                // Grouped or flat local projects
                const grouped = groupProjects(sortedProjects, cfg.groupBy);
                if (grouped) {
                    for (const grp of grouped) {
                        const grpItem = new ProjectItem(
                            grp.label,
                            vscode.TreeItemCollapsibleState.Expanded,
                            null,
                            'project-group'
                        );
                        grpItem.description = `${grp.projects.length}`;
                        grpItem.tooltip = grp.tooltip;
                        grpItem.iconPath = new vscode.ThemeIcon(
                            cfg.groupBy === 'tag' ? 'tag'
                                : cfg.groupBy === 'githubOwner' ? 'github'
                                    : 'folder-library'
                        );
                        grpItem.contextValue = 'projectGroup';
                        grpItem.groupProjects = grp.projects;
                        items.push(grpItem);
                    }
                } else {
                    items.push(...sortedProjects.map(createProjectTreeItem));
                }

                return items;
            }

            if (element.type === 'project-group') {
                return (element.groupProjects || []).map(createProjectTreeItem);
            }

            if (element.type === 'project') {
                const key = normalizePathKey(element.projectPath);
                let metadata = metadataCache.get(key);
                if (!metadata || !metadata.hydrated) {
                    metadata = await refreshProjectMetadata(element.projectPath, false);
                }
                if (!metadata) return [];

                const children = [];

                if (metadata.githubRepo) {
                    const repoItem = new ProjectItem(
                        `GitHub: ${metadata.githubRepo.fullName}`,
                        vscode.TreeItemCollapsibleState.None,
                        null,
                        'info'
                    );
                    repoItem.iconPath = new vscode.ThemeIcon('github');
                    repoItem.command = {
                        command: 'project-tracker.openOnGitHub',
                        title: 'Open on GitHub',
                        arguments: [element]
                    };
                    children.push(repoItem);
                }

                if (metadata.isGitRepo) {
                    if (metadata.branch) {
                        const statusParts = [];
                        if (metadata.isDirty) statusParts.push(`${metadata.gitDiffCount} changed`);
                        if (metadata.aheadCount > 0) statusParts.push(`↑${metadata.aheadCount}`);
                        if (metadata.behindCount > 0) statusParts.push(`↓${metadata.behindCount}`);
                        const suffix = statusParts.length > 0 ? ` (${statusParts.join(', ')})` : '';
                        const branchItem = new ProjectItem(
                            `Branch: ${metadata.branch}${suffix}`,
                            vscode.TreeItemCollapsibleState.None,
                            null,
                            'info'
                        );
                        branchItem.iconPath = new vscode.ThemeIcon('git-branch');
                        children.push(branchItem);
                    }

                    const branchesItem = new ProjectItem(
                        'Branches',
                        vscode.TreeItemCollapsibleState.Collapsed,
                        element.projectPath,
                        'local-branch-list'
                    );
                    branchesItem.iconPath = new vscode.ThemeIcon('git-merge');
                    branchesItem.contextValue = 'branchList';
                    children.push(branchesItem);

                    if (metadata.contributors && metadata.contributors.length > 0) {
                        const teamItem = new ProjectItem(
                            'Top Contributors',
                            vscode.TreeItemCollapsibleState.Collapsed,
                            null,
                            'team'
                        );
                        teamItem.iconPath = new vscode.ThemeIcon('organization');
                        teamItem.contributors = metadata.contributors;
                        teamItem.contextValue = 'teamSection';
                        children.push(teamItem);
                    }
                }

                if (metadata.tech.length > 0) {
                    const techItem = new ProjectItem(
                        `Tech: ${metadata.tech.join(', ')}`,
                        vscode.TreeItemCollapsibleState.None,
                        null,
                        'info'
                    );
                    techItem.iconPath = new vscode.ThemeIcon('code');
                    children.push(techItem);
                }

                if (metadata.files.length > 0) {
                    for (const f of metadata.files) {
                        const fileItem = new ProjectItem(f, vscode.TreeItemCollapsibleState.None, null, 'project-file');
                        fileItem.iconPath = new vscode.ThemeIcon('file');
                        fileItem.contextValue = 'projectFile';
                        fileItem.command = {
                            command: 'vscode.open',
                            title: 'Open File',
                            arguments: [vscode.Uri.file(path.join(element.projectPath, f))]
                        };
                        children.push(fileItem);
                    }
                }
                return children;
            }

            if (element.type === 'section' && element.label === 'Available on GitHub') {
                const repos = await fetchGitHubRepos(false);
                const projects = getProjects() || [];

                let externalRepos = filterUninstalledGitHubRepos(repos, projects, {
                    existsFn: fs.existsSync,
                    getRemotesFn: getProjectGitRemotesSync,
                    sortOrder: cfg.sortOrder
                });

                if (activeFilterText) {
                    const needle = activeFilterText.toLowerCase();
                    externalRepos = externalRepos.filter(r =>
                        r.name.toLowerCase().includes(needle) ||
                        r.fullName.toLowerCase().includes(needle) ||
                        (r.description && r.description.toLowerCase().includes(needle))
                    );
                }

                if (externalRepos.length === 0) {
                    const emptyItem = new ProjectItem(
                        activeFilterText ? 'No matching GitHub repositories' : 'All GitHub repositories are tracked locally',
                        vscode.TreeItemCollapsibleState.None,
                        null,
                        'info'
                    );
                    emptyItem.iconPath = new vscode.ThemeIcon('check');
                    return [emptyItem];
                }

                return externalRepos.map(r => {
                    const item = new ProjectItem(
                        r.name,
                        vscode.TreeItemCollapsibleState.Collapsed,
                        r.url,
                        'external-repo'
                    );
                    item.repoFullName = r.fullName;
                    item.repoData = r;
                    item.description = `${r.private ? '🔒' : '🌐'} ${r.fullName.split('/')[0]}`;
                    item.tooltip = `${r.fullName}\n${r.description || 'No description'}\nClick to clone`;
                    item.iconPath = new vscode.ThemeIcon('github');
                    item.contextValue = 'external-repo';
                    item.command = {
                        command: 'project-tracker.cloneRepository',
                        title: 'Clone Repository',
                        arguments: [r]
                    };
                    return item;
                });
            }

            if (element.type === 'external-repo') {
                const branches = await fetchGitHubBranches(element.repoFullName);
                return branches.map(branchName => {
                    const item = new ProjectItem(branchName, vscode.TreeItemCollapsibleState.None, null, 'remote-branch');
                    item.iconPath = new vscode.ThemeIcon('git-branch');
                    item.contextValue = 'remote-branch';
                    item.repoUrl = element.projectPath;
                    item.repoName = element.label;
                    item.repoFullName = element.repoFullName;
                    item.branchName = branchName;
                    item.command = {
                        command: 'project-tracker.cloneRepository',
                        title: 'Clone Branch',
                        arguments: [{
                            name: item.repoName,
                            fullName: item.repoFullName,
                            url: item.repoUrl,
                            branch: branchName
                        }]
                    };
                    return item;
                });
            }

            if (element.type === 'local-branch-list') {
                const branches = await getLocalBranches(element.projectPath);
                return branches.map(b => {
                    const label = b.isCurrent ? `* ${b.name}` : b.name;
                    const item = new ProjectItem(label, vscode.TreeItemCollapsibleState.None, element.projectPath, 'local-branch');
                    item.iconPath = new vscode.ThemeIcon(b.isRemote ? 'cloud' : 'git-branch');
                    item.description = b.isRemote ? 'remote' : (b.isCurrent ? 'current' : 'local');
                    item.contextValue = b.isRemote ? 'local-branch-remote' : 'local-branch';
                    item.branchName = b.name;
                    item.command = {
                        command: 'project-tracker.switchBranch',
                        title: 'Switch Branch',
                        arguments: [element.projectPath, b]
                    };
                    return item;
                });
            }

            if (element.type === 'team') {
                return (element.contributors || []).map(c => {
                    const item = new ProjectItem(c, vscode.TreeItemCollapsibleState.None, null, 'contributor');
                    item.iconPath = new vscode.ThemeIcon('account');
                    return item;
                });
            }

            return [];
        }
    }

    const projectDecorationProvider = new ProjectDecorationProvider();
    context.subscriptions.push(vscode.window.registerFileDecorationProvider(projectDecorationProvider));

    const projectDataProvider = new ProjectDataProvider();
    const treeView = vscode.window.createTreeView('projectList', {
        treeDataProvider: projectDataProvider,
        showCollapseAll: true
    });
    context.subscriptions.push(treeView);

    function updateViewDescription() {
        const cfg = getConfig();
        const sortLabels = {
            'alphabetical-asc': 'A–Z',
            'alphabetical-desc': 'Z–A',
            'recent': 'Recent',
            'git-status': 'Git Status'
        };
        const parts = [sortLabels[cfg.sortOrder] || 'A–Z'];
        if (cfg.groupBy && cfg.groupBy !== 'none') {
            parts.push(`by ${cfg.groupBy}`);
        }
        if (activeFilterText) {
            parts.push(`filter: ${activeFilterText}`);
        }
        treeView.description = parts.join(' • ');
    }
    updateViewDescription();

    // Workspace tracking
    function trackCurrentFolders() {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders) return;

        let projects = getProjects();
        if (projects === null) return;
        let changed = false;

        for (const folder of folders) {
            const folderPath = folder.uri.fsPath;
            const key = normalizePathKey(folderPath);
            const existingIndex = projects.findIndex(p => normalizePathKey(p.path) === key);

            if (existingIndex === -1) {
                const entry = {
                    name: path.basename(folderPath),
                    path: folderPath,
                    lastAccessed: new Date().toISOString(),
                    pinned: false
                };
                enrichAndSyncProject(entry);
                projects.unshift(entry);
                changed = true;
            } else {
                projects[existingIndex].lastAccessed = new Date().toISOString();
                enrichAndSyncProject(projects[existingIndex]);
                const item = projects.splice(existingIndex, 1)[0];
                projects.unshift(item);
                changed = true;
            }
        }

        if (changed) {
            saveProjects(projects);
            projectDataProvider.refresh(true, false);
        }
    }

    // Watched parent folders auto-discovery
    let folderWatchers = [];
    let scanDebounceTimer = null;

    function scanWatchedFolders(silent = true) {
        const watched = getConfig().watchedFolders;
        if (!Array.isArray(watched) || watched.length === 0) return 0;

        let projects = getProjects();
        if (projects === null) projects = [];
        let addedCount = 0;

        for (const parentDir of watched) {
            if (!parentDir || !fs.existsSync(parentDir)) continue;
            try {
                const entries = fs.readdirSync(parentDir, { withFileTypes: true });
                for (const dirent of entries) {
                    if (!dirent.isDirectory() || dirent.name.startsWith('.')) continue;
                    const subfolderPath = path.join(parentDir, dirent.name);
                    const key = normalizePathKey(subfolderPath);
                    if (!projects.some(p => normalizePathKey(p.path) === key)) {
                        const entry = {
                            name: dirent.name,
                            path: subfolderPath,
                            lastAccessed: new Date().toISOString(),
                            pinned: false
                        };
                        enrichAndSyncProject(entry);
                        projects.unshift(entry);
                        addedCount++;
                    }
                }
            } catch (e) {
                console.error(`Project Tracker: Failed scanning watched folder ${parentDir}`, e.message);
            }
        }

        if (addedCount > 0) {
            saveProjects(projects);
            projectDataProvider.refresh(true, false);
            if (!silent) {
                vscode.window.showInformationMessage(`Discovered ${addedCount} new project(s) in watched folders.`);
            }
        }
        return addedCount;
    }

    function setupWatchedFolders() {
        for (const w of folderWatchers) {
            try { w.close(); } catch { /* ignore */ }
        }
        folderWatchers = [];

        const watched = getConfig().watchedFolders;
        if (!Array.isArray(watched)) return;

        for (const parentDir of watched) {
            if (!parentDir || !fs.existsSync(parentDir)) continue;
            try {
                const watcher = fs.watch(parentDir, () => {
                    clearTimeout(scanDebounceTimer);
                    scanDebounceTimer = setTimeout(() => scanWatchedFolders(true), 1500);
                });
                watcher.on('error', () => { /* ignore watcher errors */ });
                folderWatchers.push(watcher);
            } catch {
                // Ignore unwatcheable folder
            }
        }
    }

    context.subscriptions.push({
        dispose() {
            clearTimeout(scanDebounceTimer);
            for (const w of folderWatchers) {
                try { w.close(); } catch { /* ignore */ }
            }
            folderWatchers = [];
        }
    });

    // MCP IPC watcher for open_project requests
    let ipcWatcher = null;
    let lastHandledRequestId = null;

    function processOpenRequestFile() {
        if (!fs.existsSync(openRequestPath)) return;
        try {
            const raw = fs.readFileSync(openRequestPath, 'utf8');
            const req = JSON.parse(raw);
            if (!req || !req.path || req.id === lastHandledRequestId) return;

            // Only process fresh requests (< 15 seconds old)
            const ageMs = Date.now() - new Date(req.requestedAt || 0).getTime();
            try { fs.unlinkSync(openRequestPath); } catch { /* ignore */ }
            if (Number.isNaN(ageMs) || ageMs > 15000) return;

            lastHandledRequestId = req.id;
            if (fs.existsSync(req.path)) {
                const newWindow = typeof req.newWindow === 'boolean'
                    ? req.newWindow
                    : getConfig().openInNewWindow;
                vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(req.path), newWindow);
            }
        } catch {
            // File might still be written; ignore transient parse errors
        }
    }

    try {
        if (!fs.existsSync(storageDir)) {
            fs.mkdirSync(storageDir, { recursive: true });
        }
        ipcWatcher = fs.watch(storageDir, (eventType, filename) => {
            if (filename === 'open_request.json') {
                setTimeout(processOpenRequestFile, 100);
            }
        });
        ipcWatcher.on('error', () => { /* ignore */ });
        context.subscriptions.push({
            dispose() {
                if (ipcWatcher) {
                    try { ipcWatcher.close(); } catch { /* ignore */ }
                }
            }
        });
    } catch {
        // Ignore if storage dir cannot be watched
    }

    // Initial startup
    trackCurrentFolders();
    scanWatchedFolders(true);
    setupWatchedFolders();
    refreshAllProjectsInBackground(false);

    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => trackCurrentFolders()));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('project-tracker')) {
            updateViewDescription();
            if (e.affectsConfiguration('project-tracker.watchedFolders')) {
                setupWatchedFolders();
                scanWatchedFolders(true);
            }
            projectDataProvider.refresh(false);
        }
    }));

    // --- Commands ---

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.refreshList', () => {
        githubReposCache = { repos: null, timestamp: 0 };
        for (const [key, entry] of gitStatusCache.entries()) {
            if (entry) {
                entry.fetchTimestamp = 0;
                gitStatusCache.set(key, entry);
            }
        }
        metadataCache.clear();
        scanWatchedFolders(true);
        projectDataProvider.refresh(true, true);
        vscode.window.setStatusBarMessage('Project Tracker: Refreshing projects and Git status...', 3000);
    }));

    function openFolder(projectPath, forceNewWindow) {
        const targetPath = typeof projectPath === 'string'
            ? projectPath
            : (projectPath && projectPath.projectPath);
        if (!targetPath) return;
        if (!fs.existsSync(targetPath)) {
            vscode.window.showErrorMessage(`Project folder no longer exists: ${targetPath}`);
            return;
        }
        const newWindow = typeof forceNewWindow === 'boolean'
            ? forceNewWindow
            : getConfig().openInNewWindow;
        vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(targetPath), newWindow);
    }

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.openProject', (projectPath) => {
        openFolder(projectPath, undefined);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.openProjectCurrentWindow', (item) => {
        openFolder(item, false);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.openProjectNewWindow', (item) => {
        openFolder(item, true);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.openInTerminal', (item) => {
        const targetPath = typeof item === 'string' ? item : (item && item.projectPath);
        if (!targetPath || !fs.existsSync(targetPath)) return;
        const terminal = vscode.window.createTerminal({
            name: path.basename(targetPath),
            cwd: targetPath
        });
        terminal.show();
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.revealInExplorer', (item) => {
        const targetPath = typeof item === 'string' ? item : (item && item.projectPath);
        if (!targetPath || !fs.existsSync(targetPath)) return;
        vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(targetPath));
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.openOnGitHub', (item) => {
        if (!item) return;
        let url = item.remoteUrl;
        if (!url && item.repoFullName) {
            url = `https://github.com/${item.repoFullName}`;
        }
        if (!url && item.projectPath && fs.existsSync(item.projectPath)) {
            const remoteInfo = getProjectGitRemotesSync(item.projectPath);
            if (remoteInfo.githubRepo) url = remoteInfo.githubRepo.webUrl;
        }
        if (url) {
            vscode.env.openExternal(vscode.Uri.parse(url));
        } else {
            vscode.window.showWarningMessage('No GitHub remote URL found for this project.');
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.changeSortOrder', async () => {
        const cfg = vscode.workspace.getConfiguration('project-tracker');
        const currentSort = cfg.get('sortOrder', 'alphabetical-asc');
        const currentPinnedFirst = cfg.get('pinnedFirst', true);

        const options = [
            {
                label: '$(sort-precedence) Alphabetical (A–Z)',
                description: currentSort === 'alphabetical-asc' ? 'Current' : '',
                action: 'sort',
                value: 'alphabetical-asc'
            },
            {
                label: '$(list-ordered) Alphabetical (Z–A)',
                description: currentSort === 'alphabetical-desc' ? 'Current' : '',
                action: 'sort',
                value: 'alphabetical-desc'
            },
            {
                label: '$(history) Most Recently Opened',
                description: currentSort === 'recent' ? 'Current' : '',
                action: 'sort',
                value: 'recent'
            },
            {
                label: '$(git-compare) Git Status (Behind / Ahead / Dirty First)',
                description: currentSort === 'git-status' ? 'Current' : '',
                action: 'sort',
                value: 'git-status'
            },
            {
                label: `$(pin) Keep Pinned Projects at Top: ${currentPinnedFirst ? 'ON' : 'OFF'}`,
                description: 'Click to toggle',
                action: 'togglePinnedFirst'
            }
        ];

        const selected = await vscode.window.showQuickPick(options, {
            placeHolder: 'Choose Project Sort Order'
        });
        if (!selected) return;

        if (selected.action === 'sort') {
            await cfg.update('sortOrder', selected.value, vscode.ConfigurationTarget.Global);
        } else if (selected.action === 'togglePinnedFirst') {
            await cfg.update('pinnedFirst', !currentPinnedFirst, vscode.ConfigurationTarget.Global);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.changeGroupBy', async () => {
        const cfg = vscode.workspace.getConfiguration('project-tracker');
        const current = cfg.get('groupBy', 'none');

        const options = [
            { label: '$(list-flat) Flat List (No Grouping)', value: 'none', description: current === 'none' ? 'Current' : '' },
            { label: '$(tag) Group by Tag', value: 'tag', description: current === 'tag' ? 'Current' : '' },
            { label: '$(folder-library) Group by Parent Folder', value: 'parentFolder', description: current === 'parentFolder' ? 'Current' : '' },
            { label: '$(github) Group by GitHub Owner', value: 'githubOwner', description: current === 'githubOwner' ? 'Current' : '' }
        ];

        const selected = await vscode.window.showQuickPick(options, {
            placeHolder: 'Choose Project Grouping'
        });
        if (selected) {
            await cfg.update('groupBy', selected.value, vscode.ConfigurationTarget.Global);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.filterProjects', async () => {
        const value = await vscode.window.showInputBox({
            prompt: 'Filter projects & GitHub repos by name, alias, path, repo, or tag (leave empty to clear)',
            value: activeFilterText,
            placeHolder: 'e.g. api, #work, skdsam'
        });
        if (value === undefined) return;
        activeFilterText = value.trim();
        updateViewDescription();
        projectDataProvider.refresh(false);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.clearFilter', () => {
        activeFilterText = '';
        updateViewDescription();
        projectDataProvider.refresh(false);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.pullProject', async (item) => {
        const projectPath = item && item.projectPath;
        if (!projectPath || !fs.existsSync(projectPath)) return;

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Pulling updates for ${path.basename(projectPath)}`,
            cancellable: false
        }, async () => {
            try {
                await runGit(['pull'], projectPath, 30000);
                invalidateSingleProject(projectPath);
                await refreshProjectMetadata(projectPath, true);
                projectDataProvider.fireOnly();
                vscode.window.showInformationMessage(`Successfully pulled updates for ${path.basename(projectPath)}.`);
            } catch (e) {
                vscode.window.showErrorMessage(`Failed to pull updates: ${e.message}`);
            }
        });
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.pushProject', async (item) => {
        const projectPath = item && item.projectPath;
        if (!projectPath || !fs.existsSync(projectPath)) return;

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Pushing commits for ${path.basename(projectPath)}`,
            cancellable: false
        }, async () => {
            try {
                await runGit(['push'], projectPath, 30000);
                invalidateSingleProject(projectPath);
                await refreshProjectMetadata(projectPath, true);
                projectDataProvider.fireOnly();
                vscode.window.showInformationMessage(`Successfully pushed commits for ${path.basename(projectPath)}.`);
            } catch (e) {
                vscode.window.showErrorMessage(`Failed to push commits: ${e.message}`);
            }
        });
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.syncProject', async (item) => {
        const projectPath = item && item.projectPath;
        if (!projectPath || !fs.existsSync(projectPath)) return;

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Syncing ${path.basename(projectPath)} (pull & push)...`,
            cancellable: false
        }, async () => {
            try {
                await runGit(['pull'], projectPath, 30000);
                await runGit(['push'], projectPath, 30000);
                invalidateSingleProject(projectPath);
                await refreshProjectMetadata(projectPath, true);
                projectDataProvider.fireOnly();
                vscode.window.showInformationMessage(`Successfully synced ${path.basename(projectPath)}.`);
            } catch (e) {
                vscode.window.showErrorMessage(`Failed to sync project: ${e.message}`);
            }
        });
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.switchBranch', async (projectPath, branchArg) => {
        if (!projectPath || !branchArg) return;

        const isObj = typeof branchArg === 'object';
        const branchName = isObj ? branchArg.name : String(branchArg).replace('*', '').trim();
        const isRemote = isObj ? Boolean(branchArg.isRemote) : false;
        const shortName = isObj ? branchArg.shortName : branchName;

        const status = await checkGitStatus(projectPath, { shouldFetch: false });
        const msg = status.isDirty
            ? `Working directory has ${status.count} uncommitted change(s). Switching to "${branchName}" may cause conflicts. Proceed?`
            : `Switch project to branch "${branchName}"?`;
        const confirmAction = status.isDirty ? 'Switch Anyway' : 'Switch Branch';

        const result = await vscode.window.showWarningMessage(msg, { modal: true }, confirmAction);
        if (result !== confirmAction) return;

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Switching to branch ${branchName}...`,
            cancellable: false
        }, async () => {
            try {
                if (isRemote && shortName) {
                    // Check if local branch already exists to avoid detached HEAD
                    let localExists = false;
                    try {
                        await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${shortName}`], projectPath, 5000);
                        localExists = true;
                    } catch {
                        localExists = false;
                    }

                    if (localExists) {
                        await runGit(['checkout', shortName], projectPath, 10000);
                    } else {
                        await runGit(['checkout', '-t', branchName], projectPath, 10000);
                    }
                } else {
                    await runGit(['checkout', branchName], projectPath, 10000);
                }

                invalidateSingleProject(projectPath);
                await refreshProjectMetadata(projectPath, false);
                projectDataProvider.fireOnly();
                vscode.window.showInformationMessage(`Switched to branch: ${shortName || branchName}`);
            } catch (e) {
                vscode.window.showErrorMessage(`Failed to switch branch: ${e.message}`);
            }
        });
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.cloneRepository', async (repo) => {
        if (!repo || !repo.url) return;
        const repoLabel = repo.fullName || repo.name || 'repository';
        const defaultCloneDir = getDefaultCloneDir(getConfig().defaultCloneDirectory);

        const result = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select Parent Folder to Clone Into',
            defaultUri: vscode.Uri.file(defaultCloneDir)
        });

        if (!result || !result[0]) return;
        const parentPath = result[0].fsPath;

        const targetFolderName = await vscode.window.showInputBox({
            prompt: `Folder name for ${repoLabel}`,
            value: repo.name || path.basename(repo.url, '.git'),
            validateInput: (val) => {
                const trimmed = (val || '').trim();
                if (!trimmed) return 'Folder name cannot be empty';
                if (/[<>:"/\\|?*]/.test(trimmed)) return 'Folder name contains invalid characters';
                if (fs.existsSync(path.join(parentPath, trimmed))) {
                    return `A folder named "${trimmed}" already exists in ${parentPath}`;
                }
                return null;
            }
        });
        if (!targetFolderName) return;

        const cleanFolderName = targetFolderName.trim();
        const projectPath = path.join(parentPath, cleanFolderName);

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Cloning ${repoLabel}...`,
            cancellable: false
        }, async () => {
            try {
                const cloneArgs = ['clone'];
                if (repo.branch) {
                    cloneArgs.push('-b', repo.branch);
                }
                cloneArgs.push(repo.url, cleanFolderName);

                await runGit(cloneArgs, parentPath, 120000);

                let projects = getProjects() || [];
                const key = normalizePathKey(projectPath);
                const existingIndex = projects.findIndex(p => normalizePathKey(p.path) === key);

                const entry = {
                    name: cleanFolderName,
                    path: projectPath,
                    lastAccessed: new Date().toISOString(),
                    pinned: false,
                    repoFullName: repo.fullName || null,
                    remoteUrl: repo.htmlUrl || (repo.fullName ? `https://github.com/${repo.fullName}` : null)
                };
                enrichAndSyncProject(entry);

                if (existingIndex === -1) {
                    projects.unshift(entry);
                } else {
                    projects[existingIndex] = { ...projects[existingIndex], ...entry };
                }

                saveProjects(projects);
                await refreshProjectMetadata(projectPath, false);
                projectDataProvider.refresh(false);

                const open = await vscode.window.showInformationMessage(
                    `Cloned ${repoLabel} (${repo.branch || 'default'}) into "${cleanFolderName}". Open now?`,
                    'Open in New Window',
                    'Open in Current Window',
                    'Later'
                );
                if (open === 'Open in New Window') {
                    openFolder(projectPath, true);
                } else if (open === 'Open in Current Window') {
                    openFolder(projectPath, false);
                }
            } catch (e) {
                vscode.window.showErrorMessage(`Failed to clone ${repoLabel}: ${e.message}`);
            }
        });
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.cloneFromGitHub', async () => {
        const session = await getGitHubSession(false);
        if (!session) return;

        const repos = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'Loading GitHub repositories...'
        }, () => fetchGitHubRepos(false));

        const projects = getProjects() || [];
        const externalRepos = filterUninstalledGitHubRepos(repos, projects, {
            existsFn: fs.existsSync,
            getRemotesFn: getProjectGitRemotesSync,
            sortOrder: getConfig().sortOrder
        });

        if (externalRepos.length === 0) {
            vscode.window.showInformationMessage('All of your GitHub repositories are already tracked locally!');
            return;
        }

        const picked = await vscode.window.showQuickPick(
            externalRepos.map(r => ({
                label: `${r.private ? '$(lock)' : '$(repo)'} ${r.name}`,
                description: r.fullName,
                detail: r.description || '',
                repo: r
            })),
            {
                placeHolder: `Search ${externalRepos.length} uninstalled GitHub repositories to clone...`,
                matchOnDescription: true,
                matchOnDetail: true
            }
        );

        if (picked) {
            vscode.commands.executeCommand('project-tracker.cloneRepository', picked.repo);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.signInGitHub', async () => {
        const session = await getGitHubSession(false);
        if (session) {
            githubReposCache = { repos: null, timestamp: 0 };
            vscode.window.showInformationMessage(`Signed in as ${session.account.label}`);
            projectDataProvider.refresh(false);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.searchProjects', async () => {
        const projects = getProjects();
        if (!projects || projects.length === 0) {
            vscode.window.showInformationMessage('No tracked projects yet.');
            return;
        }

        const cfg = getConfig();
        const sorted = sortProjects(projects, {
            sortOrder: cfg.sortOrder,
            pinnedFirst: cfg.pinnedFirst,
            statusMap: gitStatusCache
        });

        const items = sorted.map(p => {
            const exists = fs.existsSync(p.path);
            const displayName = getDisplayName(p);
            const tagsStr = Array.isArray(p.tags) && p.tags.length > 0
                ? ` • ${p.tags.map(t => `#${t}`).join(' ')}`
                : '';
            const repoStr = p.repoFullName ? ` (${p.repoFullName})` : '';
            return {
                label: `${p.pinned ? '$(pin) ' : ''}${displayName}`,
                description: `${exists ? '' : '(Missing) '}${p.path}`,
                detail: `${repoStr}${tagsStr}`.trim() || undefined,
                path: p.path,
                exists
            };
        });

        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: 'Search tracked projects by name, alias, path, repo, or tag...',
            matchOnDescription: true,
            matchOnDetail: true
        });
        if (selected) {
            if (!selected.exists) {
                const action = await vscode.window.showErrorMessage(
                    `Project folder no longer exists: ${selected.path}`,
                    'Relocate Folder'
                );
                if (action === 'Relocate Folder') {
                    vscode.commands.executeCommand('project-tracker.relocateProject', { projectPath: selected.path });
                }
                return;
            }
            openFolder(selected.path, undefined);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.addProjectFolder', async () => {
        const result = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Add Folder'
        });
        if (result && result[0]) {
            const folderPath = result[0].fsPath;
            let projects = getProjects();
            if (projects === null) projects = [];

            const key = normalizePathKey(folderPath);
            const existingIndex = projects.findIndex(p => normalizePathKey(p.path) === key);
            if (existingIndex === -1) {
                const entry = {
                    name: path.basename(folderPath),
                    path: folderPath,
                    lastAccessed: new Date().toISOString(),
                    pinned: false
                };
                enrichAndSyncProject(entry);
                projects.unshift(entry);
            } else {
                projects[existingIndex].lastAccessed = new Date().toISOString();
                enrichAndSyncProject(projects[existingIndex]);
                const item = projects.splice(existingIndex, 1)[0];
                projects.unshift(item);
            }
            saveProjects(projects);
            projectDataProvider.refresh(true, false);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.addProjectWorkspace', async () => {
        const result = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select Parent Folder (Batch Import)'
        });
        if (!result || !result[0]) return;

        const parentFolderPath = result[0].fsPath;
        try {
            const items = fs.readdirSync(parentFolderPath, { withFileTypes: true });
            const subfolders = items
                .filter(item => item.isDirectory() && !item.name.startsWith('.'))
                .map(item => item.name);

            if (subfolders.length === 0) {
                vscode.window.showInformationMessage('No valid subfolders found in the selected directory.');
                return;
            }

            let projects = getProjects();
            if (projects === null) projects = [];
            let addedCount = 0;

            for (const subfolderName of subfolders) {
                const subfolderPath = path.join(parentFolderPath, subfolderName);
                const key = normalizePathKey(subfolderPath);
                if (!projects.some(p => normalizePathKey(p.path) === key)) {
                    const entry = {
                        name: subfolderName,
                        path: subfolderPath,
                        lastAccessed: new Date().toISOString(),
                        pinned: false
                    };
                    enrichAndSyncProject(entry);
                    projects.unshift(entry);
                    addedCount++;
                }
            }

            if (addedCount > 0) {
                saveProjects(projects);
                projectDataProvider.refresh(true, false);
                const watchChoice = await vscode.window.showInformationMessage(
                    `Imported ${addedCount} project(s) from ${path.basename(parentFolderPath)}. Also watch this folder for new projects?`,
                    'Watch Folder',
                    'No Thanks'
                );
                if (watchChoice === 'Watch Folder') {
                    const cfg = vscode.workspace.getConfiguration('project-tracker');
                    const watched = cfg.get('watchedFolders', []);
                    if (!watched.some(w => normalizePathKey(w) === normalizePathKey(parentFolderPath))) {
                        await cfg.update('watchedFolders', [...watched, parentFolderPath], vscode.ConfigurationTarget.Global);
                    }
                }
            } else {
                vscode.window.showInformationMessage('No new projects to import (all subfolders are already tracked).');
            }
        } catch (err) {
            vscode.window.showErrorMessage(`Failed to read parent directory: ${err.message}`);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.manageWatchedFolders', async () => {
        const cfg = vscode.workspace.getConfiguration('project-tracker');
        const watched = cfg.get('watchedFolders', []);

        const items = [
            { label: '$(add) Add Watched Parent Folder...', action: 'add' },
            { label: '$(sync) Scan Watched Folders Now', action: 'scan' },
            ...watched.map(dir => ({
                label: `$(trash) Remove: ${path.basename(dir)}`,
                description: dir,
                action: 'remove',
                dir
            }))
        ];

        const selected = await vscode.window.showQuickPick(items, {
            placeHolder: 'Manage Auto-Discovered Watched Parent Folders'
        });
        if (!selected) return;

        if (selected.action === 'add') {
            const picked = await vscode.window.showOpenDialog({
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
                openLabel: 'Watch Parent Folder'
            });
            if (picked && picked[0]) {
                const dir = picked[0].fsPath;
                if (!watched.some(w => normalizePathKey(w) === normalizePathKey(dir))) {
                    await cfg.update('watchedFolders', [...watched, dir], vscode.ConfigurationTarget.Global);
                    vscode.window.showInformationMessage(`Now watching "${dir}" for new projects.`);
                }
            }
        } else if (selected.action === 'scan') {
            const found = scanWatchedFolders(false);
            if (found === 0) {
                vscode.window.showInformationMessage('No new projects found in watched folders.');
            }
        } else if (selected.action === 'remove') {
            const updated = watched.filter(w => normalizePathKey(w) !== normalizePathKey(selected.dir));
            await cfg.update('watchedFolders', updated, vscode.ConfigurationTarget.Global);
            vscode.window.showInformationMessage(`Stopped watching "${selected.dir}".`);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.removeProject', async (item) => {
        if (!item || !item.projectPath) return;
        const confirm = await vscode.window.showWarningMessage(
            `Remove "${item.label}" from tracked projects?`,
            { modal: true },
            'Remove'
        );
        if (confirm === 'Remove') {
            let projects = getProjects();
            if (projects === null) return;
            const key = normalizePathKey(item.projectPath);
            projects = projects.filter(p => normalizePathKey(p.path) !== key);
            invalidateSingleProject(item.projectPath);
            saveProjects(projects);
            projectDataProvider.refresh(false);
            vscode.window.setStatusBarMessage(`Removed ${item.label} from tracker.`, 3000);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.cleanupMissingProjects', async () => {
        const projects = getProjects();
        if (!projects || projects.length === 0) return;

        const missing = projects.filter(p => !p.path || !fs.existsSync(p.path));
        if (missing.length === 0) {
            vscode.window.showInformationMessage('No missing projects found.');
            return;
        }

        const confirm = await vscode.window.showWarningMessage(
            `Remove ${missing.length} missing project(s) whose folders no longer exist on disk?`,
            { modal: true },
            'Remove All Missing'
        );
        if (confirm !== 'Remove All Missing') return;

        const remaining = projects.filter(p => p.path && fs.existsSync(p.path));
        saveProjects(remaining);
        projectDataProvider.refresh(false);
        vscode.window.showInformationMessage(`Cleaned up ${missing.length} missing project(s).`);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.relocateProject', async (item) => {
        if (!item || !item.projectPath) return;
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select New Project Folder'
        });
        if (!picked || !picked[0]) return;

        const newPath = picked[0].fsPath;
        let projects = getProjects();
        if (!projects) return;

        const oldKey = normalizePathKey(item.projectPath);
        const index = projects.findIndex(p => normalizePathKey(p.path) === oldKey);
        if (index === -1) return;

        invalidateSingleProject(item.projectPath);
        projects[index].path = newPath;
        projects[index].name = path.basename(newPath);
        enrichAndSyncProject(projects[index]);

        saveProjects(projects);
        await refreshProjectMetadata(newPath, false);
        projectDataProvider.refresh(false);
        vscode.window.showInformationMessage(`Relocated project to ${newPath}`);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.pinProject', async (item) => {
        if (!item || !item.projectPath) return;
        let projects = getProjects();
        if (!projects) return;
        const key = normalizePathKey(item.projectPath);
        const index = projects.findIndex(p => normalizePathKey(p.path) === key);
        if (index !== -1) {
            projects[index].pinned = true;
            saveProjects(projects);
            await persistProjectToSyncedMetadata(projects[index]);
            projectDataProvider.refresh(false);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.unpinProject', async (item) => {
        if (!item || !item.projectPath) return;
        let projects = getProjects();
        if (!projects) return;
        const key = normalizePathKey(item.projectPath);
        const index = projects.findIndex(p => normalizePathKey(p.path) === key);
        if (index !== -1) {
            projects[index].pinned = false;
            saveProjects(projects);
            await persistProjectToSyncedMetadata(projects[index]);
            projectDataProvider.refresh(false);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.setProjectAlias', async (item) => {
        if (!item || !item.projectPath) return;
        let projects = getProjects();
        if (!projects) return;
        const key = normalizePathKey(item.projectPath);
        const index = projects.findIndex(p => normalizePathKey(p.path) === key);
        if (index === -1) return;

        const currentAlias = projects[index].alias || '';
        const newAlias = await vscode.window.showInputBox({
            prompt: `Set display alias for "${projects[index].name}" (leave empty to reset to folder name)`,
            value: currentAlias,
            placeHolder: projects[index].name
        });
        if (newAlias === undefined) return;

        projects[index].alias = newAlias.trim() || null;
        saveProjects(projects);
        await persistProjectToSyncedMetadata(projects[index]);
        projectDataProvider.refresh(false);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.setProjectTags', async (item) => {
        if (!item || !item.projectPath) return;
        let projects = getProjects();
        if (!projects) return;
        const key = normalizePathKey(item.projectPath);
        const index = projects.findIndex(p => normalizePathKey(p.path) === key);
        if (index === -1) return;

        const currentTags = Array.isArray(projects[index].tags) ? projects[index].tags.join(', ') : '';
        const raw = await vscode.window.showInputBox({
            prompt: `Enter comma-separated tags for "${getDisplayName(projects[index])}" (leave empty to clear)`,
            value: currentTags,
            placeHolder: 'e.g. work, backend, active'
        });
        if (raw === undefined) return;

        const tags = Array.from(new Set(
            raw.split(',')
                .map(t => t.trim().replace(/^#/, ''))
                .filter(Boolean)
        ));
        projects[index].tags = tags;
        saveProjects(projects);
        await persistProjectToSyncedMetadata(projects[index]);
        projectDataProvider.refresh(false);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.exportConfig', async () => {
        const uri = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(path.join(getDefaultCloneDir(''), 'project-tracker-backup.json')),
            filters: { 'JSON': ['json'] },
            saveLabel: 'Export Project Tracker Config'
        });
        if (!uri) return;

        const projects = getProjects() || [];
        const syncedRepoMetadata = { ...getSyncedRepoMetadataMap() };
        for (const p of projects) {
            if (p.repoFullName) {
                syncedRepoMetadata[p.repoFullName.toLowerCase()] = extractSyncableMetadata(p);
            }
        }

        const payload = {
            version: 1,
            exportedAt: new Date().toISOString(),
            projects,
            repoMetadata: syncedRepoMetadata
        };

        fs.writeFileSync(uri.fsPath, JSON.stringify(payload, null, 2));
        vscode.window.showInformationMessage(`Exported Project Tracker config to ${uri.fsPath}`);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.importConfig', async () => {
        const picked = await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            filters: { 'JSON': ['json'] },
            openLabel: 'Import Project Tracker Config'
        });
        if (!picked || !picked[0]) return;

        try {
            const raw = fs.readFileSync(picked[0].fsPath, 'utf8');
            const payload = JSON.parse(raw);
            if (!payload || typeof payload !== 'object') {
                throw new Error('Invalid JSON structure');
            }

            const mergedRepoMeta = {
                ...getSyncedRepoMetadataMap(),
                ...(payload.repoMetadata || {})
            };
            await context.globalState.update(REPO_METADATA_SYNC_KEY, mergedRepoMeta);

            let projects = getProjects() || [];
            let appliedCount = 0;
            let addedCount = 0;

            // Apply imported repo metadata to existing local projects (even if folder names differ!)
            for (const p of projects) {
                enrichAndSyncProject(p);
                if (mergeSyncedRepoMetadata(p, mergedRepoMeta, true)) {
                    appliedCount++;
                }
            }

            // Also import any project paths that exist on this machine
            if (Array.isArray(payload.projects)) {
                for (const imp of payload.projects) {
                    if (!imp || !imp.path || !fs.existsSync(imp.path)) continue;
                    const key = normalizePathKey(imp.path);
                    if (!projects.some(p => normalizePathKey(p.path) === key)) {
                        projects.push(imp);
                        addedCount++;
                    }
                }
            }

            saveProjects(projects);
            projectDataProvider.refresh(true, false);
            vscode.window.showInformationMessage(
                `Import complete: added ${addedCount} local project(s), synced metadata to ${appliedCount} matching repo(s).`
            );
        } catch (e) {
            vscode.window.showErrorMessage(`Failed to import config: ${e.message}`);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.openStorageFile', async () => {
        if (fs.existsSync(storagePath)) {
            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(storagePath));
            await vscode.window.showTextDocument(doc);
        } else {
            vscode.window.showInformationMessage('Storage file has not been created yet.');
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.setProjectIcon', async (item) => {
        if (!item || !item.projectPath) return;

        const iconItems = [
            { label: '$(folder) Folder', icon: 'symbol-folder' },
            { label: '$(root-folder) Root', icon: 'root-folder' },
            { label: '$(repo) Repository', icon: 'repo' },
            { label: '$(star) Star/Favorite', icon: 'star' },
            { label: '$(heart) Personal', icon: 'heart' },
            { label: '$(rocket) Launch/Ship', icon: 'rocket' },
            { label: '$(beaker) Experimental/Labs', icon: 'beaker' },
            { label: '$(flask) Research', icon: 'flask' },
            { label: '$(bug) Debug/Issues', icon: 'bug' },
            { label: '$(tools) Tools/Rust', icon: 'tools' },
            { label: '$(gear) Config/Settings', icon: 'gear' },
            { label: '$(terminal) CLI/Shell', icon: 'terminal' },
            { label: '$(code) Code/General', icon: 'code' },
            { label: '$(symbol-method) Function/Python', icon: 'symbol-method' },
            { label: '$(symbol-class) Class/Go', icon: 'symbol-class' },
            { label: '$(symbol-interface) TypeScript', icon: 'symbol-interface' },
            { label: '$(ruby) Ruby', icon: 'ruby' },
            { label: '$(package) Package/Node.js', icon: 'package' },
            { label: '$(globe) Web/Public', icon: 'globe' },
            { label: '$(server) Server/Backend', icon: 'server' },
            { label: '$(database) Database/SQL', icon: 'database' },
            { label: '$(cloud) Cloud/Remote', icon: 'cloud' },
            { label: '$(vm) Docker/Container', icon: 'vm' },
            { label: '$(device-mobile) Mobile/App', icon: 'device-mobile' },
            { label: '$(desktop-download) Installer', icon: 'desktop-download' },
            { label: '$(extensions) Plugins/Add-ons', icon: 'extensions' },
            { label: '$(law) License/Legal', icon: 'law' },
            { label: '$(book) Documentation', icon: 'book' },
            { label: '$(library) Library', icon: 'library' },
            { label: '$(lock) Private/Security', icon: 'lock' },
            { label: '$(shield) Secure', icon: 'shield' },
            { label: '$(zap) Fast/Action', icon: 'zap' },
            { label: '$(flame) Hot/Urgent', icon: 'flame' },
            { label: '$(archive) Archive', icon: 'archive' },
            { label: '$(trash) Deprecated', icon: 'trash' },
            { label: '$(github) GitHub', icon: 'github' },
            { label: '$(circle-outline) Default (Reset to default)', icon: null }
        ];

        const selected = await vscode.window.showQuickPick(iconItems, {
            placeHolder: 'Select Project Icon',
            matchOnDescription: true
        });
        if (selected) {
            let projects = getProjects();
            if (!projects) return;
            const key = normalizePathKey(item.projectPath);
            const index = projects.findIndex(p => normalizePathKey(p.path) === key);
            if (index !== -1) {
                projects[index].icon = selected.icon;
                saveProjects(projects);
                await persistProjectToSyncedMetadata(projects[index]);
                projectDataProvider.refresh(false);
            }
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.setProjectColor', async (item) => {
        if (!item || !item.projectPath) return;

        const colorItems = [
            { label: '$(circle-filled) Blue (Charts)', color: 'charts.blue' },
            { label: '$(circle-filled) Red (Charts)', color: 'charts.red' },
            { label: '$(circle-filled) Green (Charts)', color: 'charts.green' },
            { label: '$(circle-filled) Yellow (Charts)', color: 'charts.yellow' },
            { label: '$(circle-filled) Orange (Charts)', color: 'charts.orange' },
            { label: '$(circle-filled) Purple (Charts)', color: 'charts.purple' },
            { label: '$(circle-filled) Cyan', color: 'terminal.ansiCyan' },
            { label: '$(circle-filled) Magenta', color: 'terminal.ansiMagenta' },
            { label: '$(circle-filled) Green', color: 'terminal.ansiGreen' },
            { label: '$(circle-filled) Red', color: 'terminal.ansiRed' },
            { label: '$(circle-filled) Yellow', color: 'terminal.ansiYellow' },
            { label: '$(circle-filled) Blue', color: 'terminal.ansiBlue' },
            { label: '$(circle-filled) White', color: 'terminal.ansiWhite' },
            { label: '$(circle-filled) Black', color: 'terminal.ansiBlack' },
            { label: '$(circle-filled) Bright Red', color: 'terminal.ansiBrightRed' },
            { label: '$(circle-filled) Bright Green', color: 'terminal.ansiBrightGreen' },
            { label: '$(circle-filled) Bright Yellow', color: 'terminal.ansiBrightYellow' },
            { label: '$(circle-filled) Bright Blue', color: 'terminal.ansiBrightBlue' },
            { label: '$(circle-filled) Bright Magenta', color: 'terminal.ansiBrightMagenta' },
            { label: '$(circle-filled) Bright Cyan', color: 'terminal.ansiBrightCyan' },
            { label: '$(circle-filled) Bright White', color: 'terminal.ansiBrightWhite' },
            { label: '$(circle-filled) Bright Black (Gray)', color: 'terminal.ansiBrightBlack' },
            { label: '$(circle-filled) Git Added (Green)', color: 'gitDecoration.addedResourceForeground' },
            { label: '$(circle-filled) Git Modified (Yellow)', color: 'gitDecoration.modifiedResourceForeground' },
            { label: '$(circle-filled) Git Deleted (Red)', color: 'gitDecoration.deletedResourceForeground' },
            { label: '$(circle-filled) Git Untracked', color: 'gitDecoration.untrackedResourceForeground' },
            { label: '$(circle-filled) Git Ignored', color: 'gitDecoration.ignoredResourceForeground' },
            { label: '$(circle-filled) Git Conflicting', color: 'gitDecoration.conflictingResourceForeground' },
            { label: '$(circle-filled) Git Submodule', color: 'gitDecoration.submoduleResourceForeground' },
            { label: '$(circle-filled) Error (Red)', color: 'errorForeground' },
            { label: '$(circle-filled) Warning (Orange)', color: 'editorWarning.foreground' },
            { label: '$(circle-filled) Info (Blue)', color: 'editorInfo.foreground' },
            { label: '$(circle-filled) Gray (Lines)', color: 'charts.lines' },
            { label: '$(circle-filled) Foreground', color: 'foreground' },
            { label: '$(circle-outline) Default (Reset to default)', color: null }
        ];

        const selected = await vscode.window.showQuickPick(colorItems, {
            placeHolder: 'Select Project Color',
            matchOnDescription: true
        });
        if (selected) {
            let projects = getProjects();
            if (!projects) return;
            const key = normalizePathKey(item.projectPath);
            const index = projects.findIndex(p => normalizePathKey(p.path) === key);
            if (index !== -1) {
                projects[index].color = selected.color;
                saveProjects(projects);
                await persistProjectToSyncedMetadata(projects[index]);
                projectDataProvider.refresh(false);
            }
        }
    }));

    async function checkForUpdate(manual = false) {
        const extensionId = 'skdsam.project-tracker';
        const extension = vscode.extensions.getExtension(extensionId);
        if (!extension) return;

        const currentVersion = extension.packageJSON.version;
        const repoUrl = extension.packageJSON.repository.url.replace('.git', '');
        const rawUrl = repoUrl.replace('github.com', 'raw.githubusercontent.com') + '/main/package.json';

        try {
            const data = await new Promise((resolve, reject) => {
                https.get(rawUrl, (res) => {
                    let body = '';
                    res.on('data', (chunk) => { body += chunk; });
                    res.on('end', () => {
                        try {
                            resolve(JSON.parse(body));
                        } catch {
                            reject(new Error('Invalid remote package.json'));
                        }
                    });
                    res.on('error', reject);
                }).on('error', reject);
            });

            const latestVersion = data.version;
            if (isNewer(latestVersion, currentVersion)) {
                const msg = `New version available: v${latestVersion} (Current: v${currentVersion})`;
                const action = 'Get Update';
                const result = await vscode.window.showInformationMessage(msg, action);
                if (result === action) {
                    vscode.env.openExternal(vscode.Uri.parse(repoUrl));
                }
            } else if (manual) {
                vscode.window.showInformationMessage(`Project Tracker is up to date (v${currentVersion}).`);
            }
        } catch (e) {
            if (manual) {
                vscode.window.showErrorMessage(`Update check failed: ${e.message}`);
            }
        }
    }

    function isNewer(latest, current) {
        const l = String(latest).split('.').map(Number);
        const c = String(current).split('.').map(Number);
        for (let i = 0; i < 3; i++) {
            if ((l[i] || 0) > (c[i] || 0)) return true;
            if ((l[i] || 0) < (c[i] || 0)) return false;
        }
        return false;
    }

    const updateTimer = setTimeout(() => checkForUpdate(false), 5000);
    context.subscriptions.push({ dispose: () => clearTimeout(updateTimer) });

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.checkForUpdate', () => checkForUpdate(true)));
}

function deactivate() {}

module.exports = {
    activate,
    deactivate
};
