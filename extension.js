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
    trustRepository,
    pullFastForward,
    detectProjectScripts,
    findDuplicateRepos,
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
    dedupeFolderPaths,
    dedupeProjects,
    getDisplayName,
    getRelativeTimeString,
    sortProjects,
    trimProjectsPreservingPinned,
    filterUninstalledGitHubRepos,
    groupProjects,
    extractSyncableMetadata,
    mergeSyncedRepoMetadata,
    runWithConcurrency,
    matchesStatusPreset,
    computeProjectSummary
} = require('./lib/projectUtils');

const {
    ensureGitHubBadgedIconFiles
} = require('./lib/iconUtils');

const {
    fetchAllUserRepos,
    fetchRepoBranches,
    fetchRepoLiveInfo,
    createGitHubRepo
} = require('./lib/githubApi');

const REPO_METADATA_SYNC_KEY = 'project-tracker.repoMetadata';
const GITHUB_REPOS_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const GITHUB_LIVE_INFO_TTL = 3 * 60 * 1000; // 3 minutes
const METADATA_CONCURRENCY = 5;

function activate(context) {
    const storageDir = getStorageDir();
    const storagePath = getStoragePath();
    const openRequestPath = getOpenRequestPath();
    const iconCacheDir = path.join(context.globalStorageUri.fsPath, 'icons');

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
            watchedFolders: dedupeFolderPaths(cfg.get('watchedFolders', [])),
            syncMetadataByRepo: cfg.get('syncMetadataByRepo', true),
            showGitHubCornerBadge: cfg.get('showGitHubCornerBadge', true),
            showGitHubLiveInfo: cfg.get('showGitHubLiveInfo', true)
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
            const deduped = dedupeProjects(parsed);
            const hadDuplicates = deduped.length !== parsed.length;
            projectsCache = deduped;
            projectsCacheMtime = stat.mtimeMs;
            rebuildProjectIndex(deduped);
            if (hadDuplicates) {
                try {
                    fs.writeFileSync(storagePath, JSON.stringify(deduped, null, 2));
                    projectsCacheMtime = fs.statSync(storagePath).mtimeMs;
                } catch {
                    // Ignore write-back error during read; in-memory list is already deduplicated
                }
            }
            return deduped;
        } catch (e) {
            console.error('Project Tracker: Error parsing projects storage:', e);
            return projectsCache;
        }
    }

    function saveProjects(projects) {
        const cfg = getConfig();
        const deduped = dedupeProjects(projects);
        const trimmed = trimProjectsPreservingPinned(deduped, cfg.maxTrackedProjects);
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

    // GitHub Session, Repos & Live Repo Info Caches
    let cachedSession = null;
    let githubReposCache = { repos: null, timestamp: 0 };
    const githubLiveInfoCache = new Map();

    context.subscriptions.push(vscode.authentication.onDidChangeSessions((e) => {
        if (e.provider.id === 'github') {
            cachedSession = null;
            githubReposCache = { repos: null, timestamp: 0 };
            githubLiveInfoCache.clear();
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

        const repos = await fetchAllUserRepos(session.accessToken, 10);
        githubReposCache = { repos, timestamp: Date.now() };
        return repos;
    }

    async function fetchGitHubBranches(repoFullName) {
        const session = await getGitHubSession(true);
        if (!session || !repoFullName) return [];
        return fetchRepoBranches(repoFullName, session.accessToken);
    }

    async function getRepoLiveInfoCached(repoFullName, forceRefresh = false) {
        if (!repoFullName) return null;
        const session = await getGitHubSession(true);
        if (!session) return null;

        const key = repoFullName.toLowerCase();
        const cached = githubLiveInfoCache.get(key);
        if (!forceRefresh && cached && (Date.now() - cached.fetchedAt < GITHUB_LIVE_INFO_TTL)) {
            return cached;
        }

        const info = await fetchRepoLiveInfo(repoFullName, session.accessToken);
        githubLiveInfoCache.set(key, info);
        return info;
    }

    // Per-project status & metadata cache (keyed by normalizePathKey(path))
    const gitStatusCache = new Map();
    const metadataCache = new Map();
    let backgroundRefreshRunning = false;
    let activeFilterText = '';
    let activeStatusPreset = 'all';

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
            scripts: [],
            isDirty: cachedStatus ? cachedStatus.isDirty : false,
            gitDiffCount: cachedStatus ? cachedStatus.count : 0,
            dirtyFiles: cachedStatus && Array.isArray(cachedStatus.dirtyFiles) ? cachedStatus.dirtyFiles : [],
            isBehind: cachedStatus ? cachedStatus.isBehind : false,
            behindCount: cachedStatus ? cachedStatus.behindCount : 0,
            isAhead: cachedStatus ? cachedStatus.isAhead : false,
            aheadCount: cachedStatus ? cachedStatus.aheadCount : 0,
            healthIssue: cachedStatus ? cachedStatus.healthIssue : null,
            healthMessage: cachedStatus ? cachedStatus.healthMessage : null,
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
        const scripts = detectProjectScripts(projectPath);

        const metadata = {
            isGitRepo: remoteInfo.isGitRepo,
            githubRepo: remoteInfo.githubRepo,
            branch: remoteInfo.isGitRepo ? getGitBranchSync(projectPath) : null,
            tech,
            files,
            scripts,
            isDirty: false,
            gitDiffCount: 0,
            dirtyFiles: [],
            isBehind: false,
            behindCount: 0,
            isAhead: false,
            aheadCount: 0,
            healthIssue: null,
            healthMessage: null,
            sparkline: '',
            contributors: [],
            hydrated: true,
            timestamp: now
        };

        if (remoteInfo.isGitRepo) {
            const gitStatus = await checkGitStatus(projectPath, { shouldFetch });
            metadata.isDirty = gitStatus.isDirty;
            metadata.gitDiffCount = gitStatus.count;
            metadata.dirtyFiles = Array.isArray(gitStatus.dirtyFiles) ? gitStatus.dirtyFiles : [];
            metadata.isBehind = gitStatus.isBehind;
            metadata.behindCount = gitStatus.behindCount;
            metadata.isAhead = gitStatus.isAhead;
            metadata.aheadCount = gitStatus.aheadCount;
            metadata.healthIssue = gitStatus.healthIssue || null;
            metadata.healthMessage = gitStatus.healthMessage || null;
            if (gitStatus.branch) {
                metadata.branch = gitStatus.branch;
            }

            if (!metadata.healthIssue) {
                const [sparkline, contributors] = await Promise.all([
                    getGitActivity(projectPath),
                    getTopContributors(projectPath)
                ]);
                metadata.sparkline = sparkline;
                metadata.contributors = contributors;
            }

            gitStatusCache.set(key, {
                branch: metadata.branch,
                isDirty: metadata.isDirty,
                count: metadata.gitDiffCount,
                dirtyFiles: metadata.dirtyFiles,
                isBehind: metadata.isBehind,
                behindCount: metadata.behindCount,
                isAhead: metadata.isAhead,
                aheadCount: metadata.aheadCount,
                healthIssue: metadata.healthIssue,
                healthMessage: metadata.healthMessage,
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
            updateViewDescription();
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
            const key = normalizePathKey(uri.fsPath);
            if (!projectsIndexByPath.has(key)) return undefined;

            const cache = gitStatusCache.get(key);
            if (!cache) return undefined;

            if (cache.healthIssue) {
                return {
                    badge: '!',
                    tooltip: cache.healthMessage || 'Git repository health issue',
                    color: new vscode.ThemeColor('editorWarning.foreground'),
                    propagate: false
                };
            }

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
        const cfg = getConfig();
        const exists = fs.existsSync(p.path);
        const relTime = getRelativeTimeString(p.lastAccessed);
        const metadata = exists ? buildFastMetadata(p.path) : null;
        const displayName = getDisplayName(p);
        const repoFullName = (metadata && metadata.githubRepo && metadata.githubRepo.fullName) || p.repoFullName;
        const hasGitHub = Boolean(exists && repoFullName);
        const hasHealthIssue = Boolean(exists && metadata && metadata.healthIssue);

        const labelTitle = (exists && metadata && metadata.gitDiffCount > 0)
            ? `${displayName} [${metadata.gitDiffCount}]`
            : displayName;

        let typeIcon = 'symbol-folder';
        if (p.icon) {
            typeIcon = p.icon;
        } else if (metadata && metadata.tech.length > 0) {
            typeIcon = techIconMap[metadata.tech[0]] || 'symbol-folder';
        }

        let colorId = p.color || null;
        if (!exists) {
            typeIcon = 'error';
            colorId = 'errorForeground';
        } else if (hasHealthIssue) {
            typeIcon = 'warning';
            colorId = 'editorWarning.foreground';
        } else if (metadata && metadata.isBehind && !p.color) {
            colorId = 'errorForeground';
        } else if (metadata && metadata.isAhead && !p.color) {
            colorId = 'charts.blue';
        }

        const item = new ProjectItem(
            p.pinned ? `📌 ${labelTitle}` : labelTitle,
            exists ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
            p.path,
            'project'
        );

        // Dual Project + GitHub corner-badged composite icon when connected to GitHub
        if (hasGitHub && cfg.showGitHubCornerBadge && !hasHealthIssue) {
            try {
                const dualIcons = ensureGitHubBadgedIconFiles(iconCacheDir, typeIcon, colorId);
                item.iconPath = {
                    light: vscode.Uri.file(dualIcons.light),
                    dark: vscode.Uri.file(dualIcons.dark)
                };
            } catch {
                item.iconPath = new vscode.ThemeIcon(typeIcon, colorId ? new vscode.ThemeColor(colorId) : undefined);
            }
        } else {
            item.iconPath = new vscode.ThemeIcon(typeIcon, colorId ? new vscode.ThemeColor(colorId) : undefined);
        }

        const descParts = [];
        if (exists && metadata) {
            if (hasHealthIssue) {
                descParts.push('⚠️ Ownership issue');
            } else {
                if (metadata.branch) {
                    descParts.push(`🌿 ${metadata.branch}${metadata.isDirty ? '*' : ''}`);
                }
                const syncParts = [];
                if (metadata.aheadCount > 0) syncParts.push(`↑${metadata.aheadCount}`);
                if (metadata.behindCount > 0) syncParts.push(`↓${metadata.behindCount}`);
                if (syncParts.length > 0) descParts.push(syncParts.join(' '));
                if (metadata.sparkline && metadata.sparkline.trim()) descParts.push(metadata.sparkline);
            }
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
        if (repoFullName) {
            tooltipLines.push(`GitHub: ${repoFullName}`);
        } else if (exists) {
            tooltipLines.push('GitHub: Local-only (right-click to Publish to GitHub)');
        }
        if (exists && metadata) {
            if (hasHealthIssue) {
                tooltipLines.push(`Warning: ${metadata.healthMessage}`);
            }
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
            if (hasGitHub) flags.push('gh');
            else flags.push('local');
            if (hasHealthIssue) flags.push('health');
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

    function matchesTextFilter(project, filterText) {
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

    const STATUS_PRESET_LABELS = {
        'behind': 'Behind (↓)',
        'ahead': 'Ahead (↑)',
        'dirty': 'Dirty (*)',
        'github': 'GitHub Only',
        'local-only': 'Local-Only',
        'health': 'Git Health Issues',
        'missing': 'Missing Folders'
    };

    class ProjectDataProvider {
        constructor() {
            this._onDidChangeTreeData = new vscode.EventEmitter();
            this.onDidChangeTreeData = this._onDidChangeTreeData.event;
        }

        fireOnly() {
            this._onDidChangeTreeData.fire();
        }

        refresh(triggerBackground = true, forceFetch = false) {
            updateViewDescription();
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

                let changed = false;
                for (const p of projects) {
                    if (enrichAndSyncProject(p)) changed = true;
                }
                if (changed) saveProjects(projects);

                const filteredProjects = projects.filter(p => {
                    if (activeFilterText && !matchesTextFilter(p, activeFilterText)) return false;
                    if (activeStatusPreset && activeStatusPreset !== 'all') {
                        const exists = Boolean(p.path && fs.existsSync(p.path));
                        const status = gitStatusCache.get(normalizePathKey(p.path)) || null;
                        const hasGitHub = Boolean(p.repoFullName);
                        if (!matchesStatusPreset(p, activeStatusPreset, { exists, status, hasGitHub })) {
                            return false;
                        }
                    }
                    return true;
                });

                const sortedProjects = sortProjects(filteredProjects, {
                    sortOrder: cfg.sortOrder,
                    pinnedFirst: cfg.pinnedFirst,
                    statusMap: gitStatusCache
                });

                const items = [];

                // Active filter/preset banner item
                if (activeFilterText || (activeStatusPreset && activeStatusPreset !== 'all')) {
                    const labels = [];
                    if (activeStatusPreset && activeStatusPreset !== 'all') {
                        labels.push(STATUS_PRESET_LABELS[activeStatusPreset] || activeStatusPreset);
                    }
                    if (activeFilterText) {
                        labels.push(`"${activeFilterText}"`);
                    }
                    const filterItem = new ProjectItem(
                        `Filtered: ${labels.join(' + ')} (${sortedProjects.length}) — click to clear`,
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

                // Git health warning action
                if (metadata.healthIssue) {
                    const fixItem = new ProjectItem(
                        'Fix Git Ownership Issue (Trust Folder)',
                        vscode.TreeItemCollapsibleState.None,
                        element.projectPath,
                        'health-fix'
                    );
                    fixItem.iconPath = new vscode.ThemeIcon('wrench', new vscode.ThemeColor('editorWarning.foreground'));
                    fixItem.tooltip = metadata.healthMessage;
                    fixItem.command = {
                        command: 'project-tracker.fixGitHealth',
                        title: 'Fix Git Health',
                        arguments: [element]
                    };
                    children.push(fixItem);
                }

                // GitHub repo info & live Actions / PRs / Issues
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

                    if (cfg.showGitHubLiveInfo) {
                        const liveInfo = await getRepoLiveInfoCached(metadata.githubRepo.fullName, false);
                        if (liveInfo) {
                            if (liveInfo.repo) {
                                repoItem.description = `${liveInfo.repo.private ? '🔒 Private' : '🌐 Public'}${liveInfo.repo.stars > 0 ? ` • ★ ${liveInfo.repo.stars}` : ''}`;
                            }

                            if (liveInfo.latestRun) {
                                const run = liveInfo.latestRun;
                                const stateLabel = run.status === 'completed' ? (run.conclusion || 'completed') : run.status;
                                let ciIcon = 'play-circle';
                                let ciColor;
                                if (run.conclusion === 'success') {
                                    ciIcon = 'pass-filled';
                                    ciColor = new vscode.ThemeColor('charts.green');
                                } else if (run.conclusion === 'failure' || run.conclusion === 'cancelled') {
                                    ciIcon = 'error';
                                    ciColor = new vscode.ThemeColor('errorForeground');
                                } else if (run.status === 'in_progress' || run.status === 'queued') {
                                    ciIcon = 'sync';
                                    ciColor = new vscode.ThemeColor('charts.yellow');
                                }

                                const ciItem = new ProjectItem(
                                    `Actions: ${stateLabel}`,
                                    vscode.TreeItemCollapsibleState.None,
                                    null,
                                    'gh-ci'
                                );
                                ciItem.description = run.name;
                                ciItem.tooltip = `${run.name} (${run.branch || ''}) — ${stateLabel}\nClick to open on GitHub`;
                                ciItem.iconPath = new vscode.ThemeIcon(ciIcon, ciColor);
                                ciItem.command = {
                                    command: 'vscode.open',
                                    title: 'Open Workflow Run',
                                    arguments: [vscode.Uri.parse(run.htmlUrl)]
                                };
                                children.push(ciItem);
                            }

                            if (liveInfo.pullRequests.length > 0) {
                                const prNode = new ProjectItem(
                                    `Pull Requests (${liveInfo.pullRequests.length})`,
                                    vscode.TreeItemCollapsibleState.Collapsed,
                                    null,
                                    'gh-pr-list'
                                );
                                prNode.iconPath = new vscode.ThemeIcon('git-pull-request', new vscode.ThemeColor('charts.purple'));
                                prNode.pullRequests = liveInfo.pullRequests;
                                children.push(prNode);
                            }

                            if (liveInfo.issues.length > 0) {
                                const issueNode = new ProjectItem(
                                    `Issues (${liveInfo.issues.length})`,
                                    vscode.TreeItemCollapsibleState.Collapsed,
                                    null,
                                    'gh-issue-list'
                                );
                                issueNode.iconPath = new vscode.ThemeIcon('issues', new vscode.ThemeColor('charts.green'));
                                issueNode.issues = liveInfo.issues;
                                children.push(issueNode);
                            }
                        }
                    }
                }

                if (metadata.isGitRepo && !metadata.healthIssue) {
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

                    if (metadata.isDirty && metadata.dirtyFiles && metadata.dirtyFiles.length > 0) {
                        const countsByStatus = {};
                        for (const df of metadata.dirtyFiles) {
                            countsByStatus[df.status] = (countsByStatus[df.status] || 0) + 1;
                        }
                        const breakdown = Object.entries(countsByStatus)
                            .map(([st, cnt]) => `${cnt} ${st}`)
                            .join(', ');

                        const dirtyNode = new ProjectItem(
                            `Dirty Changes (${metadata.dirtyFiles.length})`,
                            vscode.TreeItemCollapsibleState.Collapsed,
                            element.projectPath,
                            'dirty-list'
                        );
                        dirtyNode.description = breakdown;
                        dirtyNode.tooltip = `Uncommitted Git changes: ${breakdown}\nExpand to see changed files`;
                        dirtyNode.iconPath = new vscode.ThemeIcon('diff', new vscode.ThemeColor('charts.yellow'));
                        dirtyNode.dirtyFiles = metadata.dirtyFiles;
                        dirtyNode.contextValue = 'dirtySection';
                        children.push(dirtyNode);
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

                // Runnable scripts from package.json / Makefile / pyproject.toml
                if (metadata.scripts && metadata.scripts.length > 0) {
                    const scriptsNode = new ProjectItem(
                        `Scripts (${metadata.scripts.length})`,
                        vscode.TreeItemCollapsibleState.Collapsed,
                        element.projectPath,
                        'script-list'
                    );
                    scriptsNode.iconPath = new vscode.ThemeIcon('play', new vscode.ThemeColor('charts.green'));
                    scriptsNode.scripts = metadata.scripts;
                    children.push(scriptsNode);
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

            if (element.type === 'gh-pr-list') {
                return (element.pullRequests || []).map(pr => {
                    const item = new ProjectItem(`#${pr.number} ${pr.title}`, vscode.TreeItemCollapsibleState.None, null, 'gh-pr');
                    item.description = pr.author ? `@${pr.author}` : '';
                    item.tooltip = `PR #${pr.number}: ${pr.title}\nClick to open on GitHub`;
                    item.iconPath = new vscode.ThemeIcon('git-pull-request');
                    item.command = {
                        command: 'vscode.open',
                        title: 'Open Pull Request',
                        arguments: [vscode.Uri.parse(pr.htmlUrl)]
                    };
                    return item;
                });
            }

            if (element.type === 'gh-issue-list') {
                return (element.issues || []).map(issue => {
                    const item = new ProjectItem(`#${issue.number} ${issue.title}`, vscode.TreeItemCollapsibleState.None, null, 'gh-issue');
                    item.description = issue.author ? `@${issue.author}` : '';
                    item.tooltip = `Issue #${issue.number}: ${issue.title}\nClick to open on GitHub`;
                    item.iconPath = new vscode.ThemeIcon('issues');
                    item.command = {
                        command: 'vscode.open',
                        title: 'Open Issue',
                        arguments: [vscode.Uri.parse(issue.htmlUrl)]
                    };
                    return item;
                });
            }

            if (element.type === 'script-list') {
                return (element.scripts || []).map(script => {
                    const item = new ProjectItem(script.name, vscode.TreeItemCollapsibleState.None, element.projectPath, 'project-script');
                    item.description = script.detail;
                    item.tooltip = `Run "${script.command}" in ${element.projectPath}\nSource: ${script.source}`;
                    item.iconPath = new vscode.ThemeIcon('terminal');
                    item.command = {
                        command: 'project-tracker.runProjectScript',
                        title: 'Run Script',
                        arguments: [element.projectPath, script]
                    };
                    return item;
                });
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

            if (element.type === 'dirty-list') {
                const MAX_DIRTY_SHOWN = 100;
                const list = element.dirtyFiles || [];
                const visible = list.slice(0, MAX_DIRTY_SHOWN);
                const items = visible.map(df => {
                    const label = df.origPath ? `${df.origPath} → ${df.path}` : df.path;
                    const item = new ProjectItem(label, vscode.TreeItemCollapsibleState.None, element.projectPath, 'dirty-file');
                    const stageTag = df.staged && !df.unstaged ? ' (staged)' : (df.staged && df.unstaged ? ' (staged + unstaged)' : '');
                    item.description = `${df.code.trim() || '?'} • ${df.status}${stageTag}`;

                    let iconId = 'diff-modified';
                    let iconColor = new vscode.ThemeColor('charts.yellow');
                    if (df.status === 'Deleted') {
                        iconId = 'diff-removed';
                        iconColor = new vscode.ThemeColor('charts.red');
                    } else if (df.status === 'Added' || df.status === 'Untracked') {
                        iconId = 'diff-added';
                        iconColor = new vscode.ThemeColor('charts.green');
                    } else if (df.status === 'Renamed' || df.status === 'Copied') {
                        iconId = 'diff-renamed';
                        iconColor = new vscode.ThemeColor('charts.blue');
                    } else if (df.status === 'Conflict') {
                        iconId = 'warning';
                        iconColor = new vscode.ThemeColor('errorForeground');
                    }
                    item.iconPath = new vscode.ThemeIcon(iconId, iconColor);
                    item.contextValue = 'dirtyFile';

                    const fullPath = element.projectPath ? path.join(element.projectPath, df.path) : null;
                    if (df.status !== 'Deleted' && fullPath && fs.existsSync(fullPath)) {
                        item.tooltip = `${df.path}\nStatus: ${df.status}${stageTag}\nClick to open file`;
                        item.command = {
                            command: 'vscode.open',
                            title: 'Open Changed File',
                            arguments: [vscode.Uri.file(fullPath)]
                        };
                    } else {
                        item.tooltip = `${df.path}\nStatus: ${df.status}${stageTag}${df.status === 'Deleted' ? '\nFile deleted locally' : ''}`;
                    }
                    return item;
                });

                if (list.length > MAX_DIRTY_SHOWN) {
                    const moreItem = new ProjectItem(
                        `... and ${list.length - MAX_DIRTY_SHOWN} more changed file(s)`,
                        vscode.TreeItemCollapsibleState.None,
                        null,
                        'info'
                    );
                    moreItem.iconPath = new vscode.ThemeIcon('ellipsis');
                    items.push(moreItem);
                }
                return items;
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
        const projects = getProjects() || [];
        const summary = computeProjectSummary(projects, {
            existsFn: fs.existsSync,
            statusMap: gitStatusCache
        });

        const sortLabels = {
            'alphabetical-asc': 'A–Z',
            'alphabetical-desc': 'Z–A',
            'recent': 'Recent',
            'git-status': 'Git Status'
        };

        const parts = [`${summary.total}`];
        if (summary.behind > 0) parts.push(`↓${summary.behind}`);
        if (summary.ahead > 0) parts.push(`↑${summary.ahead}`);
        if (summary.dirty > 0) parts.push(`*${summary.dirty}`);
        if (summary.healthIssues > 0) parts.push(`⚠${summary.healthIssues}`);
        parts.push(sortLabels[cfg.sortOrder] || 'A–Z');

        if (cfg.groupBy && cfg.groupBy !== 'none') {
            parts.push(`by ${cfg.groupBy}`);
        }
        if (activeStatusPreset && activeStatusPreset !== 'all') {
            parts.push(STATUS_PRESET_LABELS[activeStatusPreset] || activeStatusPreset);
        }
        if (activeFilterText) {
            parts.push(`"${activeFilterText}"`);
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
                watcher.on('error', () => { /* ignore */ });
                folderWatchers.push(watcher);
            } catch {
                // Ignore unwatchable folder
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
            // Ignore transient parse errors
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

    let isCleaningWatchedFolders = false;

    async function ensureUniqueWatchedFolders() {
        if (isCleaningWatchedFolders) return;
        const cfg = vscode.workspace.getConfiguration('project-tracker');
        const raw = cfg.get('watchedFolders', []);
        if (!Array.isArray(raw) || raw.length === 0) return;
        const cleaned = dedupeFolderPaths(raw);
        const changed = cleaned.length !== raw.length || cleaned.some((dir, idx) => dir !== raw[idx]);
        if (!changed) return;
        isCleaningWatchedFolders = true;
        try {
            await cfg.update('watchedFolders', cleaned, vscode.ConfigurationTarget.Global);
        } catch {
            // Ignore settings write errors (e.g., read-only settings)
        } finally {
            isCleaningWatchedFolders = false;
        }
    }

    // Initial startup
    trackCurrentFolders();
    ensureUniqueWatchedFolders();
    scanWatchedFolders(true);
    setupWatchedFolders();
    refreshAllProjectsInBackground(false);

    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => trackCurrentFolders()));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('project-tracker')) {
            updateViewDescription();
            if (e.affectsConfiguration('project-tracker.watchedFolders')) {
                ensureUniqueWatchedFolders();
                setupWatchedFolders();
                scanWatchedFolders(true);
            }
            projectDataProvider.refresh(false);
        }
    }));

    // --- Commands ---

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.refreshList', () => {
        githubReposCache = { repos: null, timestamp: 0 };
        githubLiveInfoCache.clear();
        for (const [key, entry] of gitStatusCache.entries()) {
            if (entry) {
                entry.fetchTimestamp = 0;
                gitStatusCache.set(key, entry);
            }
        }
        metadataCache.clear();
        scanWatchedFolders(true);
        projectDataProvider.refresh(true, true);
        vscode.window.setStatusBarMessage('Project Tracker: Refreshing projects, Git status, and GitHub info...', 3000);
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

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.runProjectScript', (projectPath, script) => {
        if (!projectPath || !script || !fs.existsSync(projectPath)) return;
        const terminal = vscode.window.createTerminal({
            name: `${path.basename(projectPath)}: ${script.name}`,
            cwd: projectPath
        });
        terminal.show();
        terminal.sendText(script.command);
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

    // GitHub Quick Actions (inline $(github) button on GitHub-linked folders)
    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.githubQuickActions', async (item) => {
        if (!item || !item.projectPath) return;
        const projectPath = item.projectPath;
        const remoteInfo = getProjectGitRemotesSync(projectPath);
        const repoFullName = item.repoFullName || (remoteInfo.githubRepo && remoteInfo.githubRepo.fullName);
        const webUrl = item.remoteUrl || (remoteInfo.githubRepo && remoteInfo.githubRepo.webUrl) || (repoFullName ? `https://github.com/${repoFullName}` : null);
        const status = gitStatusCache.get(normalizePathKey(projectPath));

        const actions = [];
        if (status && status.isBehind) {
            actions.push({
                label: `$(cloud-download) Pull Updates (Behind by ${status.behindCount})`,
                action: 'pull'
            });
        }
        if (status && status.isAhead) {
            actions.push({
                label: `$(cloud-upload) Push Commits (Ahead by ${status.aheadCount})`,
                action: 'push'
            });
        }
        actions.push(
            { label: '$(sync) Fetch & Check GitHub Status', description: 'Refresh remote status now', action: 'fetch' },
            { label: '$(cloud-download) Pull Updates', description: 'git pull', action: 'pull' },
            { label: '$(cloud-upload) Push Commits', description: 'git push', action: 'push' },
            { label: '$(arrow-swap) Sync (Pull & Push)', description: 'git pull && git push', action: 'sync' }
        );
        if (webUrl) {
            actions.push(
                { label: '$(github) Open Repository on GitHub', description: repoFullName || webUrl, action: 'open-repo' },
                { label: '$(git-pull-request) Open Pull Requests', description: `${webUrl}/pulls`, action: 'open-prs' },
                { label: '$(issues) Open Issues', description: `${webUrl}/issues`, action: 'open-issues' },
                { label: '$(play-circle) Open GitHub Actions', description: `${webUrl}/actions`, action: 'open-actions' },
                { label: '$(clippy) Copy GitHub URL', description: webUrl, action: 'copy-url' }
            );
        }

        const picked = await vscode.window.showQuickPick(actions, {
            placeHolder: `GitHub Actions — ${repoFullName || path.basename(projectPath)}`
        });
        if (!picked) return;

        switch (picked.action) {
            case 'fetch':
                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: `Checking updates for ${repoFullName || path.basename(projectPath)}...`
                }, async () => {
                    invalidateSingleProject(projectPath);
                    if (repoFullName) githubLiveInfoCache.delete(repoFullName.toLowerCase());
                    const meta = await refreshProjectMetadata(projectPath, true);
                    updateViewDescription();
                    projectDataProvider.fireOnly();
                    if (meta && meta.isBehind) {
                        const doPull = await vscode.window.showInformationMessage(
                            `${path.basename(projectPath)} is behind remote by ${meta.behindCount} commit(s). Pull now?`,
                            'Pull Now',
                            'Later'
                        );
                        if (doPull === 'Pull Now') {
                            vscode.commands.executeCommand('project-tracker.pullProject', item);
                        }
                    } else {
                        vscode.window.showInformationMessage(`${path.basename(projectPath)} is up to date with remote.`);
                    }
                });
                break;
            case 'pull':
                vscode.commands.executeCommand('project-tracker.pullProject', item);
                break;
            case 'push':
                vscode.commands.executeCommand('project-tracker.pushProject', item);
                break;
            case 'sync':
                vscode.commands.executeCommand('project-tracker.syncProject', item);
                break;
            case 'open-repo':
                vscode.env.openExternal(vscode.Uri.parse(webUrl));
                break;
            case 'open-prs':
                vscode.env.openExternal(vscode.Uri.parse(`${webUrl}/pulls`));
                break;
            case 'open-issues':
                vscode.env.openExternal(vscode.Uri.parse(`${webUrl}/issues`));
                break;
            case 'open-actions':
                vscode.env.openExternal(vscode.Uri.parse(`${webUrl}/actions`));
                break;
            case 'copy-url':
                await vscode.env.clipboard.writeText(webUrl);
                vscode.window.setStatusBarMessage(`Copied ${webUrl}`, 3000);
                break;
        }
    }));

    // Bulk safe fast-forward pull for all behind repos
    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.pullAllBehind', async () => {
        const projects = getProjects() || [];
        const behindProjects = projects.filter(p => {
            if (!p || !p.path || !fs.existsSync(p.path)) return false;
            const status = gitStatusCache.get(normalizePathKey(p.path));
            return Boolean(status && status.isBehind && !status.healthIssue);
        });

        if (behindProjects.length === 0) {
            const checkNow = await vscode.window.showInformationMessage(
                'No tracked projects are currently marked behind remote. Fetch all repos to check now?',
                'Fetch All Now',
                'Cancel'
            );
            if (checkNow === 'Fetch All Now') {
                vscode.commands.executeCommand('project-tracker.refreshList');
            }
            return;
        }

        const confirm = await vscode.window.showInformationMessage(
            `Safely pull (fast-forward only) ${behindProjects.length} behind project(s)? Dirty repos with uncommitted changes will be skipped automatically.`,
            { modal: true },
            'Update All Behind'
        );
        if (confirm !== 'Update All Behind') return;

        let updated = 0;
        const skippedDirty = [];
        const failed = [];

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Updating ${behindProjects.length} behind project(s)...`,
            cancellable: false
        }, async (progress) => {
            let done = 0;
            await runWithConcurrency(behindProjects, 3, async (p) => {
                const name = getDisplayName(p);
                try {
                    const liveStatus = await checkGitStatus(p.path, { shouldFetch: false });
                    if (liveStatus.isDirty) {
                        skippedDirty.push(name);
                    } else {
                        await pullFastForward(p.path, 30000);
                        invalidateSingleProject(p.path);
                        await refreshProjectMetadata(p.path, false);
                        updated++;
                    }
                } catch (e) {
                    failed.push(`${name} (${e.message.split('\n')[0]})`);
                } finally {
                    done++;
                    progress.report({
                        message: `${done}/${behindProjects.length}: ${name}`,
                        increment: (100 / behindProjects.length)
                    });
                }
            });
        });

        updateViewDescription();
        projectDataProvider.fireOnly();

        const parts = [`Updated: ${updated}`];
        if (skippedDirty.length > 0) parts.push(`Skipped dirty: ${skippedDirty.length} (${skippedDirty.slice(0, 3).join(', ')}${skippedDirty.length > 3 ? '...' : ''})`);
        if (failed.length > 0) parts.push(`Failed: ${failed.length}`);

        if (failed.length > 0) {
            vscode.window.showWarningMessage(`Bulk Update — ${parts.join(' • ')}`);
        } else {
            vscode.window.showInformationMessage(`Bulk Update — ${parts.join(' • ')}`);
        }
    }));

    // Built-in Duplicate Repo Scanner & Cleaner
    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.findDuplicateRepos', async () => {
        const projects = getProjects() || [];
        const watched = getConfig().watchedFolders || [];

        const candidatePaths = [];
        for (const p of projects) {
            if (p && p.path && fs.existsSync(p.path)) candidatePaths.push(p.path);
        }

        // Also scan subfolders of watched folders & sibling *.worktrees directories
        const parentDirsToCheck = new Set(watched.filter(w => w && fs.existsSync(w)));
        for (const p of projects) {
            if (p && p.path && fs.existsSync(p.path)) {
                const wtSibling = `${p.path}.worktrees`;
                if (fs.existsSync(wtSibling)) parentDirsToCheck.add(wtSibling);
            }
        }
        for (const dir of parentDirsToCheck) {
            try {
                const entries = fs.readdirSync(dir, { withFileTypes: true });
                for (const d of entries) {
                    if (!d.isDirectory() || d.name.startsWith('.')) continue;
                    const sub = path.join(dir, d.name);
                    candidatePaths.push(sub);
                    if (d.name.endsWith('.worktrees')) {
                        try {
                            for (const wt of fs.readdirSync(sub, { withFileTypes: true })) {
                                if (wt.isDirectory()) candidatePaths.push(path.join(sub, wt.name));
                            }
                        } catch { /* ignore */ }
                    }
                }
            } catch { /* ignore */ }
        }

        const duplicates = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'Scanning tracked & watched folders for duplicate GitHub repos...'
        }, () => findDuplicateRepos(candidatePaths));

        if (duplicates.length === 0) {
            vscode.window.showInformationMessage('No duplicate GitHub repositories found across your tracked and watched folders!');
            return;
        }

        const pickItems = [];
        for (const group of duplicates) {
            pickItems.push({
                label: `${group.repoFullName} (${group.folders.length} copies${group.sameCommit ? ' — SAME COMMIT' : ''})`,
                kind: vscode.QuickPickItemKind.Separator
            });
            group.folders.forEach((f, idx) => {
                const roleTag = group.sameCommit
                    ? 'SAME VERSION'
                    : (idx === 0 ? 'LATEST' : (f.isAncestorOfLatest ? 'OLDER (Merged)' : 'OLDER (Diverged)'));
                const wtTag = f.isWorktree ? ' [Worktree]' : '';
                const dirtyTag = f.isDirty ? ` • *${f.dirtyCount} dirty` : ' • clean';
                const stashTag = f.stashCount > 0 ? ` • ${f.stashCount} stash` : '';
                pickItems.push({
                    label: `${idx === 0 ? '$(star-full)' : '$(copy)'} ${f.folder}${wtTag}  [${roleTag}]`,
                    description: `${f.branch} • ${f.shortHash} (${f.commitCount} commits, ${f.date || 'n/a'})${dirtyTag}${stashTag}`,
                    detail: f.path,
                    folderInfo: f,
                    group
                });
            });
        }

        const selected = await vscode.window.showQuickPick(pickItems, {
            placeHolder: `Found ${duplicates.length} duplicated GitHub repo(s) — select a copy to manage`,
            matchOnDescription: true,
            matchOnDetail: true
        });
        if (!selected || !selected.folderInfo) return;

        const target = selected.folderInfo;
        const actionChoices = [
            { label: '$(folder-opened) Reveal in File Explorer', action: 'reveal' },
            { label: '$(empty-window) Open in New Window', action: 'open' },
            {
                label: target.isWorktree
                    ? '$(trash) Remove Git Worktree'
                    : '$(trash) Delete Folder & Untrack',
                description: target.isDirty ? 'WARNING: Has uncommitted changes!' : 'Permanent removal',
                action: 'delete'
            }
        ];

        const chosenAction = await vscode.window.showQuickPick(actionChoices, {
            placeHolder: `Action for ${target.path}`
        });
        if (!chosenAction) return;

        if (chosenAction.action === 'reveal') {
            vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(target.path));
        } else if (chosenAction.action === 'open') {
            openFolder(target.path, true);
        } else if (chosenAction.action === 'delete') {
            const warn = target.isDirty
                ? `WARNING: "${target.folder}" has ${target.dirtyCount} uncommitted change(s)! Permanently delete ${target.path}?`
                : `Permanently ${target.isWorktree ? 'remove Git worktree' : 'delete folder'} "${target.path}"?`;
            const confirm = await vscode.window.showWarningMessage(warn, { modal: true }, 'Delete Permanently');
            if (confirm !== 'Delete Permanently') return;

            try {
                if (target.isWorktree && target.mainWorktreePath) {
                    const wtArgs = ['worktree', 'remove'];
                    if (target.isDirty) wtArgs.push('--force');
                    wtArgs.push(target.path);
                    await runGit(wtArgs, target.mainWorktreePath, 15000);
                } else {
                    fs.rmSync(target.path, { recursive: true, force: true });
                }

                // Remove from tracked projects if tracked
                let currentProjects = getProjects() || [];
                const targetKey = normalizePathKey(target.path);
                currentProjects = currentProjects.filter(p => normalizePathKey(p.path) !== targetKey);
                invalidateSingleProject(target.path);
                saveProjects(currentProjects);
                projectDataProvider.refresh(false);
                vscode.window.showInformationMessage(`Removed duplicate copy: ${target.path}`);
            } catch (e) {
                vscode.window.showErrorMessage(`Failed to remove duplicate: ${e.message}`);
            }
        }
    }));

    // Fix Git health (e.g., Windows dubious ownership)
    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.fixGitHealth', async (item) => {
        const projectPath = item && item.projectPath;
        if (!projectPath || !fs.existsSync(projectPath)) return;

        const confirm = await vscode.window.showWarningMessage(
            `Trust "${projectPath}" in your global Git config (git config --global --add safe.directory)?`,
            { modal: true },
            'Trust Repository'
        );
        if (confirm !== 'Trust Repository') return;

        try {
            await trustRepository(projectPath);
            invalidateSingleProject(projectPath);
            await refreshProjectMetadata(projectPath, true);
            updateViewDescription();
            projectDataProvider.fireOnly();
            vscode.window.showInformationMessage(`Trusted repository: ${path.basename(projectPath)}`);
        } catch (e) {
            vscode.window.showErrorMessage(`Failed to trust repository: ${e.message}`);
        }
    }));

    // Publish local-only folder to GitHub
    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.publishToGitHub', async (item) => {
        const projectPath = item && item.projectPath;
        if (!projectPath || !fs.existsSync(projectPath)) return;

        const session = await getGitHubSession(false);
        if (!session) return;

        const defaultName = path.basename(projectPath).replace(/\s+/g, '-').replace(/[^a-zA-Z0-9._-]/g, '');
        const repoName = await vscode.window.showInputBox({
            prompt: 'New GitHub repository name',
            value: defaultName,
            validateInput: (val) => {
                const t = (val || '').trim();
                if (!t) return 'Repository name is required';
                if (!/^[a-zA-Z0-9._-]+$/.test(t)) return 'Use only letters, numbers, hyphens, underscores, or dots';
                return null;
            }
        });
        if (!repoName) return;

        const description = await vscode.window.showInputBox({
            prompt: 'Repository description (optional)',
            placeHolder: 'Short description...'
        });
        if (description === undefined) return;

        const visibilityPick = await vscode.window.showQuickPick(
            [
                { label: '$(lock) Private Repository', isPrivate: true },
                { label: '$(globe) Public Repository', isPrivate: false }
            ],
            { placeHolder: `Choose visibility for ${repoName.trim()}` }
        );
        if (!visibilityPick) return;

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Publishing ${repoName.trim()} to GitHub...`,
            cancellable: false
        }, async () => {
            try {
                // 1. Initialize git if needed
                const remoteInfo = getProjectGitRemotesSync(projectPath);
                if (!remoteInfo.isGitRepo) {
                    await runGit(['init'], projectPath, 10000);
                }

                // 2. Ensure at least one commit exists
                let hasCommits = true;
                try {
                    await runGit(['rev-parse', '--verify', 'HEAD'], projectPath, 5000);
                } catch {
                    hasCommits = false;
                }

                if (!hasCommits) {
                    await runGit(['add', '-A'], projectPath, 15000);
                    await runGit(['commit', '-m', 'Initial commit'], projectPath, 15000);
                }

                // 3. Create GitHub repository via REST API
                const created = await createGitHubRepo(session.accessToken, {
                    name: repoName.trim(),
                    description: description.trim(),
                    isPrivate: visibilityPick.isPrivate
                });
                if (!created.ok) {
                    throw new Error(created.error);
                }

                // 4. Add/update origin remote & push
                const hasOrigin = remoteInfo.remotes.some(r => r.name === 'origin');
                if (hasOrigin) {
                    await runGit(['remote', 'set-url', 'origin', created.repo.cloneUrl], projectPath, 5000);
                } else {
                    await runGit(['remote', 'add', 'origin', created.repo.cloneUrl], projectPath, 5000);
                }
                await runGit(['push', '-u', 'origin', 'HEAD'], projectPath, 60000);

                // 5. Update stored project metadata & refresh dual icon
                let projects = getProjects() || [];
                const key = normalizePathKey(projectPath);
                const idx = projects.findIndex(p => normalizePathKey(p.path) === key);
                if (idx !== -1) {
                    projects[idx].repoFullName = created.repo.fullName;
                    projects[idx].remoteUrl = created.repo.htmlUrl;
                    saveProjects(projects);
                    await persistProjectToSyncedMetadata(projects[idx]);
                }

                githubReposCache = { repos: null, timestamp: 0 };
                invalidateSingleProject(projectPath);
                await refreshProjectMetadata(projectPath, false);
                projectDataProvider.refresh(false);

                const openChoice = await vscode.window.showInformationMessage(
                    `Published ${created.repo.fullName} to GitHub!`,
                    'Open on GitHub',
                    'Close'
                );
                if (openChoice === 'Open on GitHub') {
                    vscode.env.openExternal(vscode.Uri.parse(created.repo.htmlUrl));
                }
            } catch (e) {
                vscode.window.showErrorMessage(`Failed to publish to GitHub: ${e.message}`);
            }
        });
    }));

    // Status Filter Presets + Text Filter
    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.filterByStatus', async () => {
        const projects = getProjects() || [];
        const summary = computeProjectSummary(projects, {
            existsFn: fs.existsSync,
            statusMap: gitStatusCache
        });

        const items = [
            { label: `$(list-flat) All Projects (${summary.total})`, description: activeStatusPreset === 'all' && !activeFilterText ? 'Current' : '', preset: 'all' },
            { label: `$(cloud-download) Needs Update — Behind Remote (${summary.behind})`, description: activeStatusPreset === 'behind' ? 'Current' : '', preset: 'behind' },
            { label: `$(cloud-upload) Unpushed — Ahead of Remote (${summary.ahead})`, description: activeStatusPreset === 'ahead' ? 'Current' : '', preset: 'ahead' },
            { label: `$(diff) Uncommitted Changes — Dirty (${summary.dirty})`, description: activeStatusPreset === 'dirty' ? 'Current' : '', preset: 'dirty' },
            { label: `$(github) GitHub-Linked Projects (${summary.github})`, description: activeStatusPreset === 'github' ? 'Current' : '', preset: 'github' },
            { label: `$(folder) Local-Only Projects (No GitHub) (${summary.localOnly})`, description: activeStatusPreset === 'local-only' ? 'Current' : '', preset: 'local-only' },
            { label: `$(warning) Git Health Issues (${summary.healthIssues})`, description: activeStatusPreset === 'health' ? 'Current' : '', preset: 'health' },
            { label: `$(error) Missing Folders (${summary.missing})`, description: activeStatusPreset === 'missing' ? 'Current' : '', preset: 'missing' },
            { label: '$(search) Filter by Text (Name / Alias / Repo / Tag)...', description: activeFilterText ? `Current: "${activeFilterText}"` : '', preset: '__text__' }
        ];

        const picked = await vscode.window.showQuickPick(items, {
            placeHolder: 'Filter Sidebar Projects by Status or Text'
        });
        if (!picked) return;

        if (picked.preset === '__text__') {
            vscode.commands.executeCommand('project-tracker.filterProjects');
            return;
        }

        if (picked.preset === 'all') {
            activeStatusPreset = 'all';
            activeFilterText = '';
        } else {
            activeStatusPreset = picked.preset;
        }
        updateViewDescription();
        projectDataProvider.refresh(false);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.changeSortOrder', async () => {
        const cfg = vscode.workspace.getConfiguration('project-tracker');
        const currentSort = cfg.get('sortOrder', 'alphabetical-asc');
        const currentPinnedFirst = cfg.get('pinnedFirst', true);

        const options = [
            { label: '$(sort-precedence) Alphabetical (A–Z)', description: currentSort === 'alphabetical-asc' ? 'Current' : '', action: 'sort', value: 'alphabetical-asc' },
            { label: '$(list-ordered) Alphabetical (Z–A)', description: currentSort === 'alphabetical-desc' ? 'Current' : '', action: 'sort', value: 'alphabetical-desc' },
            { label: '$(history) Most Recently Opened', description: currentSort === 'recent' ? 'Current' : '', action: 'sort', value: 'recent' },
            { label: '$(git-compare) Git Status (Behind / Ahead / Dirty First)', description: currentSort === 'git-status' ? 'Current' : '', action: 'sort', value: 'git-status' },
            { label: `$(pin) Keep Pinned Projects at Top: ${currentPinnedFirst ? 'ON' : 'OFF'}`, description: 'Click to toggle', action: 'togglePinnedFirst' }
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
        activeStatusPreset = 'all';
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
                updateViewDescription();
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
                updateViewDescription();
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
                updateViewDescription();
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
                updateViewDescription();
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

    // Multi-select Batch Clone from GitHub (also works for single repo!)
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
                canPickMany: true,
                placeHolder: `Select 1 or more of ${externalRepos.length} uninstalled GitHub repo(s) to clone...`,
                matchOnDescription: true,
                matchOnDetail: true
            }
        );

        if (!picked || picked.length === 0) return;

        // If a single repo was selected, run the standard clone flow (allows custom folder name)
        if (picked.length === 1) {
            vscode.commands.executeCommand('project-tracker.cloneRepository', picked[0].repo);
            return;
        }

        // Batch clone multiple selected repositories into one parent directory
        const defaultCloneDir = getDefaultCloneDir(getConfig().defaultCloneDirectory);
        const dirPick = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: `Clone ${picked.length} Repositories Into Folder`,
            defaultUri: vscode.Uri.file(defaultCloneDir)
        });
        if (!dirPick || !dirPick[0]) return;

        const parentPath = dirPick[0].fsPath;
        let clonedCount = 0;
        const skipped = [];
        const failed = [];

        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Batch cloning ${picked.length} repositories...`,
            cancellable: false
        }, async (progress) => {
            let done = 0;
            const currentProjects = getProjects() || [];

            await runWithConcurrency(picked, 3, async (item) => {
                const repo = item.repo;
                const projectPath = path.join(parentPath, repo.name);
                try {
                    if (fs.existsSync(projectPath)) {
                        skipped.push(repo.name);
                    } else {
                        await runGit(['clone', repo.url, repo.name], parentPath, 120000);
                        const entry = {
                            name: repo.name,
                            path: projectPath,
                            lastAccessed: new Date().toISOString(),
                            pinned: false,
                            repoFullName: repo.fullName,
                            remoteUrl: repo.htmlUrl || `https://github.com/${repo.fullName}`
                        };
                        enrichAndSyncProject(entry);
                        const key = normalizePathKey(projectPath);
                        if (!currentProjects.some(p => normalizePathKey(p.path) === key)) {
                            currentProjects.unshift(entry);
                        }
                        clonedCount++;
                    }
                } catch (e) {
                    failed.push(`${repo.name}: ${e.message.split('\n')[0]}`);
                } finally {
                    done++;
                    progress.report({
                        message: `${done}/${picked.length}: ${repo.name}`,
                        increment: (100 / picked.length)
                    });
                }
            });

            saveProjects(currentProjects);
        });

        projectDataProvider.refresh(true, false);

        const summaryParts = [`Cloned: ${clonedCount}`];
        if (skipped.length > 0) summaryParts.push(`Skipped existing: ${skipped.length}`);
        if (failed.length > 0) summaryParts.push(`Failed: ${failed.length}`);
        vscode.window.showInformationMessage(`Batch Clone — ${summaryParts.join(' • ')}`);
    }));

    context.subscriptions.push(vscode.commands.registerCommand('project-tracker.signInGitHub', async () => {
        const session = await getGitHubSession(false);
        if (session) {
            githubReposCache = { repos: null, timestamp: 0 };
            githubLiveInfoCache.clear();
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
            const repoStr = p.repoFullName ? `$(github) ${p.repoFullName}` : '$(folder) Local';
            return {
                label: `${p.pinned ? '$(pin) ' : ''}${displayName}`,
                description: `${exists ? '' : '(Missing) '}${p.path}`,
                detail: `${repoStr}${tagsStr}`,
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
            const folderPath = path.resolve(result[0].fsPath);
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
                saveProjects(projects);
                projectDataProvider.refresh(true, false);
            } else {
                projects[existingIndex].lastAccessed = new Date().toISOString();
                enrichAndSyncProject(projects[existingIndex]);
                const item = projects.splice(existingIndex, 1)[0];
                projects.unshift(item);
                saveProjects(projects);
                projectDataProvider.refresh(true, false);
                vscode.window.showInformationMessage(`"${path.basename(folderPath)}" is already in Projects.`);
            }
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
                    const watched = dedupeFolderPaths(cfg.get('watchedFolders', []));
                    const updated = dedupeFolderPaths([...watched, parentFolderPath]);
                    if (updated.length !== watched.length) {
                        await cfg.update('watchedFolders', updated, vscode.ConfigurationTarget.Global);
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
        const watched = dedupeFolderPaths(cfg.get('watchedFolders', []));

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
                const dir = path.resolve(picked[0].fsPath);
                if (!watched.some(w => normalizePathKey(w) === normalizePathKey(dir))) {
                    await cfg.update('watchedFolders', dedupeFolderPaths([...watched, dir]), vscode.ConfigurationTarget.Global);
                    vscode.window.showInformationMessage(`Now watching "${dir}" for new projects.`);
                } else {
                    vscode.window.showInformationMessage(`Already watching "${dir}".`);
                }
            }
        } else if (selected.action === 'scan') {
            const found = scanWatchedFolders(false);
            if (found === 0) {
                vscode.window.showInformationMessage('No new projects found in watched folders.');
            }
        } else if (selected.action === 'remove') {
            const updated = dedupeFolderPaths(watched.filter(w => normalizePathKey(w) !== normalizePathKey(selected.dir)));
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

        const newPath = path.resolve(picked[0].fsPath);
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

            for (const p of projects) {
                enrichAndSyncProject(p);
                if (mergeSyncedRepoMetadata(p, mergedRepoMeta, true)) {
                    appliedCount++;
                }
            }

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
