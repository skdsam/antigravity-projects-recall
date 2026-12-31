const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Cross-platform storage paths (~/.project-tracker/...).
 */
function getStorageDir() {
    return path.join(os.homedir(), '.project-tracker');
}

function getStoragePath() {
    return path.join(getStorageDir(), 'tracked_projects.json');
}

function getOpenRequestPath() {
    return path.join(getStorageDir(), 'open_request.json');
}

/**
 * Resolve default clone directory, expanding leading "~" if configured.
 */
function getDefaultCloneDir(configuredPath) {
    if (configuredPath && typeof configuredPath === 'string' && configuredPath.trim()) {
        const trimmed = configuredPath.trim();
        if (trimmed === '~') return os.homedir();
        if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
            return path.join(os.homedir(), trimmed.slice(2));
        }
        return trimmed;
    }

    const antigravityScratch = path.join(os.homedir(), '.gemini', 'antigravity', 'scratch');
    if (fs.existsSync(antigravityScratch)) {
        return antigravityScratch;
    }
    return os.homedir();
}

/**
 * Canonical path comparison helper (case-insensitive on Windows/macOS).
 */
function normalizePathKey(projectPath) {
    if (!projectPath || typeof projectPath !== 'string') return '';
    const trimmed = projectPath.trim();
    if (!trimmed) return '';
    const resolved = path.resolve(trimmed);
    return process.platform === 'win32' || process.platform === 'darwin'
        ? resolved.toLowerCase()
        : resolved;
}

/**
 * Deduplicate an array of folder paths by canonical path key while preserving order.
 * Cleans trailing separators and ignores empty/non-string entries.
 */
function dedupeFolderPaths(folders) {
    if (!Array.isArray(folders)) return [];
    const seen = new Set();
    const result = [];
    for (const dir of folders) {
        if (typeof dir !== 'string') continue;
        const trimmed = dir.trim();
        if (!trimmed) continue;
        const resolved = path.resolve(trimmed);
        const key = normalizePathKey(resolved);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        result.push(resolved);
    }
    return result;
}

/**
 * Deduplicate tracked project entries by canonical path key while preserving order
 * and merging metadata (pins, tags, alias, icon, color, repo info, latest timestamp).
 */
function dedupeProjects(projects) {
    if (!Array.isArray(projects)) return [];
    const byKey = new Map();
    const result = [];

    for (const raw of projects) {
        if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string') continue;
        const trimmedPath = raw.path.trim();
        if (!trimmedPath) continue;
        const resolvedPath = path.resolve(trimmedPath);
        const key = normalizePathKey(resolvedPath);
        if (!key) continue;

        if (!byKey.has(key)) {
            const copy = {
                ...raw,
                path: resolvedPath,
                name: (raw.name && typeof raw.name === 'string' && raw.name.trim())
                    ? raw.name.trim()
                    : path.basename(resolvedPath)
            };
            if (Array.isArray(raw.tags)) {
                const seenTags = new Set();
                copy.tags = [];
                for (const t of raw.tags) {
                    if (typeof t !== 'string' || !t.trim()) continue;
                    const tk = t.trim().toLowerCase();
                    if (!seenTags.has(tk)) {
                        seenTags.add(tk);
                        copy.tags.push(t.trim());
                    }
                }
            }
            byKey.set(key, copy);
            result.push(copy);
        } else {
            const existing = byKey.get(key);
            if (raw.pinned && !existing.pinned) existing.pinned = true;

            const existingTime = new Date(existing.lastAccessed || 0).getTime();
            const incomingTime = new Date(raw.lastAccessed || 0).getTime();
            if (!Number.isNaN(incomingTime) && (Number.isNaN(existingTime) || incomingTime > existingTime)) {
                existing.lastAccessed = raw.lastAccessed;
            }

            if ((!existing.alias || !String(existing.alias).trim()) && raw.alias && String(raw.alias).trim()) {
                existing.alias = String(raw.alias).trim();
            }
            if (!existing.icon && raw.icon) existing.icon = raw.icon;
            if (!existing.color && raw.color) existing.color = raw.color;
            if (!existing.repoFullName && raw.repoFullName) existing.repoFullName = raw.repoFullName;
            if (!existing.remoteUrl && raw.remoteUrl) existing.remoteUrl = raw.remoteUrl;

            if (Array.isArray(raw.tags) && raw.tags.length > 0) {
                const mergedTags = Array.isArray(existing.tags) ? [...existing.tags] : [];
                const seenTags = new Set(mergedTags.map(t => String(t).toLowerCase()));
                for (const t of raw.tags) {
                    if (typeof t !== 'string' || !t.trim()) continue;
                    const tk = t.trim().toLowerCase();
                    if (!seenTags.has(tk)) {
                        seenTags.add(tk);
                        mergedTags.push(t.trim());
                    }
                }
                existing.tags = mergedTags;
            }
        }
    }

    return result;
}

/**
 * Return the human-facing display name (custom alias takes precedence over folder name).
 */
function getDisplayName(project) {
    if (!project) return '';
    if (project.alias && typeof project.alias === 'string' && project.alias.trim()) {
        return project.alias.trim();
    }
    if (project.name && typeof project.name === 'string' && project.name.trim()) {
        return project.name.trim();
    }
    return project.path ? path.basename(project.path) : '';
}

/**
 * Format a compact relative time string (e.g. "5m", "3h", "2d").
 */
function getRelativeTimeString(date) {
    if (!date) return '';
    const parsed = new Date(date);
    if (Number.isNaN(parsed.getTime())) return '';

    const delta = Math.max(0, Math.round((Date.now() - parsed.getTime()) / 1000));
    const minute = 60;
    const hour = minute * 60;
    const day = hour * 24;

    if (delta < 5) return 'just now';
    if (delta < minute) return `${delta}s`;
    if (delta < hour) return `${Math.floor(delta / minute)}m`;
    if (delta < day) return `${Math.floor(delta / hour)}h`;
    return `${Math.floor(delta / day)}d`;
}

/**
 * Compute priority score for git-status sort mode (higher = needs attention first).
 */
function getGitStatusPriority(status) {
    if (!status) return 0;
    if (status.isBehind && status.isAhead) return 4;
    if (status.isBehind) return 3;
    if (status.isAhead) return 2;
    if (status.isDirty) return 1;
    return 0;
}

/**
 * Sort projects according to the chosen sortOrder and pinnedFirst preference.
 * Supported sortOrder values:
 *   - 'alphabetical-asc' (A-Z)
 *   - 'alphabetical-desc' (Z-A)
 *   - 'recent' (Most recently accessed)
 *   - 'git-status' (Behind/Ahead/Dirty first, then A-Z)
 */
function sortProjects(projects, options = {}) {
    const {
        sortOrder = 'alphabetical-asc',
        pinnedFirst = true,
        statusMap = null
    } = options;

    return [...projects].sort((a, b) => {
        if (pinnedFirst) {
            if (a.pinned && !b.pinned) return -1;
            if (!a.pinned && b.pinned) return 1;
        }

        const nameA = getDisplayName(a);
        const nameB = getDisplayName(b);

        if (sortOrder === 'alphabetical-desc') {
            return nameB.localeCompare(nameA, undefined, { sensitivity: 'base', numeric: true });
        }

        if (sortOrder === 'recent') {
            const diff = new Date(b.lastAccessed || 0).getTime() - new Date(a.lastAccessed || 0).getTime();
            if (diff !== 0) return diff;
            return nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true });
        }

        if (sortOrder === 'git-status') {
            const statA = statusMap ? statusMap.get(normalizePathKey(a.path)) : null;
            const statB = statusMap ? statusMap.get(normalizePathKey(b.path)) : null;
            const prioDiff = getGitStatusPriority(statB) - getGitStatusPriority(statA);
            if (prioDiff !== 0) return prioDiff;
            return nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true });
        }

        // Default: alphabetical-asc
        return nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true });
    });
}

/**
 * Enforce maxTrackedProjects while NEVER evicting pinned projects.
 */
function trimProjectsPreservingPinned(projects, maxCount = 100) {
    const limit = Math.max(1, Number(maxCount) || 100);
    if (projects.length <= limit) return projects;

    const pinned = projects.filter(p => p.pinned);
    const unpinned = projects
        .filter(p => !p.pinned)
        .sort((a, b) => new Date(b.lastAccessed || 0).getTime() - new Date(a.lastAccessed || 0).getTime());

    const allowedUnpinned = Math.max(0, limit - pinned.length);
    return [...pinned, ...unpinned.slice(0, allowedUnpinned)];
}

/**
 * Filter GitHub repos to only those NOT installed locally.
 * Matches strictly by normalized GitHub remote `owner/repo` across ALL remotes
 * of EXISTING local projects (so renamed folders across machines match reliably,
 * non-git folders don't cause false positives, and deleted folders allow re-cloning).
 */
function filterUninstalledGitHubRepos(repos, localProjects, options = {}) {
    const {
        existsFn = fs.existsSync,
        getRemotesFn = null,
        sortOrder = 'alphabetical-asc'
    } = options;

    const installedCanonicals = new Set();

    for (const project of localProjects || []) {
        if (!project || !project.path) continue;
        if (!existsFn(project.path)) continue;

        let matchedFromGit = false;
        if (typeof getRemotesFn === 'function') {
            const remoteInfo = getRemotesFn(project.path);
            if (remoteInfo && remoteInfo.allGitHubCanonicals && remoteInfo.allGitHubCanonicals.size > 0) {
                for (const canonical of remoteInfo.allGitHubCanonicals) {
                    installedCanonicals.add(canonical.toLowerCase());
                }
                matchedFromGit = true;
            }
        }

        // Fall back to stored repoFullName only if live remote lookup wasn't available
        if (!matchedFromGit && project.repoFullName && typeof project.repoFullName === 'string') {
            installedCanonicals.add(project.repoFullName.toLowerCase());
        }
    }

    const uninstalled = (repos || []).filter(repo => {
        if (!repo || !repo.fullName) return false;
        return !installedCanonicals.has(repo.fullName.toLowerCase());
    });

    if (sortOrder === 'alphabetical-desc') {
        uninstalled.sort((a, b) => b.name.localeCompare(a.name, undefined, { sensitivity: 'base', numeric: true }));
    } else if (sortOrder === 'recent') {
        uninstalled.sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());
    } else {
        uninstalled.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
    }

    return uninstalled;
}

/**
 * Group projects into named buckets when groupBy is active.
 * Returns an array of { key, label, tooltip, projects } or null if groupBy === 'none'.
 */
function groupProjects(projects, groupBy = 'none') {
    if (!groupBy || groupBy === 'none') return null;

    const groups = new Map();
    const addToGroup = (key, label, tooltip, project) => {
        if (!groups.has(key)) {
            groups.set(key, { key, label, tooltip: tooltip || label, projects: [] });
        }
        groups.get(key).projects.push(project);
    };

    for (const p of projects) {
        if (groupBy === 'tag') {
            const tags = Array.isArray(p.tags) && p.tags.length > 0 ? p.tags : ['Untagged'];
            for (const tag of tags) {
                addToGroup(`tag:${tag.toLowerCase()}`, tag, `Tag: ${tag}`, p);
            }
        } else if (groupBy === 'parentFolder') {
            const parentDir = path.dirname(p.path || '');
            const parentLabel = path.basename(parentDir) || parentDir || 'Other';
            addToGroup(`parent:${normalizePathKey(parentDir)}`, parentLabel, parentDir, p);
        } else if (groupBy === 'githubOwner') {
            const owner = p.repoFullName && p.repoFullName.includes('/')
                ? p.repoFullName.split('/')[0]
                : 'Local / Non-GitHub';
            addToGroup(`owner:${owner.toLowerCase()}`, owner, `GitHub Owner: ${owner}`, p);
        }
    }

    const result = Array.from(groups.values());
    result.sort((a, b) => {
        // Put fallback buckets at the end
        const isFallbackA = a.label === 'Untagged' || a.label === 'Local / Non-GitHub';
        const isFallbackB = b.label === 'Untagged' || b.label === 'Local / Non-GitHub';
        if (isFallbackA && !isFallbackB) return 1;
        if (!isFallbackA && isFallbackB) return -1;
        return a.label.localeCompare(b.label, undefined, { sensitivity: 'base', numeric: true });
    });

    return result;
}

/**
 * Extract cross-machine syncable metadata for a project (keyed by canonical owner/repo).
 */
function extractSyncableMetadata(project) {
    if (!project) return null;
    const meta = {};
    if (project.pinned) meta.pinned = true;
    if (project.icon) meta.icon = project.icon;
    if (project.color) meta.color = project.color;
    if (project.alias && project.alias.trim()) meta.alias = project.alias.trim();
    if (Array.isArray(project.tags) && project.tags.length > 0) meta.tags = [...project.tags];
    meta.updatedAt = new Date().toISOString();
    return meta;
}

/**
 * Apply synced repo metadata onto a local project entry (without clobbering existing local overrides
 * unless force is true). Returns true if the project object was modified.
 */
function mergeSyncedRepoMetadata(project, syncedMap, force = false) {
    if (!project || !project.repoFullName || !syncedMap) return false;
    const key = project.repoFullName.toLowerCase();
    const synced = syncedMap[key];
    if (!synced) return false;

    let changed = false;
    if ((force || project.pinned === undefined || project.pinned === false) && synced.pinned && !project.pinned) {
        project.pinned = true;
        changed = true;
    }
    if ((force || !project.icon) && synced.icon && project.icon !== synced.icon) {
        project.icon = synced.icon;
        changed = true;
    }
    if ((force || !project.color) && synced.color && project.color !== synced.color) {
        project.color = synced.color;
        changed = true;
    }
    if ((force || !project.alias) && synced.alias && project.alias !== synced.alias) {
        project.alias = synced.alias;
        changed = true;
    }
    if ((force || !Array.isArray(project.tags) || project.tags.length === 0) && Array.isArray(synced.tags) && synced.tags.length > 0) {
        project.tags = [...synced.tags];
        changed = true;
    }
    return changed;
}

/**
 * Parse GitHub API `Link` header to get the `next` page URL.
 */
function parseLinkHeaderNext(linkHeader) {
    if (!linkHeader || typeof linkHeader !== 'string') return null;
    const parts = linkHeader.split(',');
    for (const part of parts) {
        const match = part.match(/<([^>]+)>\s*;\s*rel="next"/i);
        if (match) return match[1];
    }
    return null;
}

/**
 * Run async tasks over an array with bounded concurrency.
 */
async function runWithConcurrency(items, concurrency, worker) {
    const list = Array.from(items || []);
    const results = new Array(list.length);
    let nextIndex = 0;

    async function runner() {
        while (nextIndex < list.length) {
            const idx = nextIndex++;
            results[idx] = await worker(list[idx], idx);
        }
    }

    const workers = [];
    const workerCount = Math.min(Math.max(1, concurrency), list.length);
    for (let i = 0; i < workerCount; i++) {
        workers.push(runner());
    }
    await Promise.all(workers);
    return results;
}

/**
 * Check if a project matches a status filter preset.
 * Supported presets: 'all', 'behind', 'ahead', 'dirty', 'github', 'local-only', 'missing', 'health'
 */
function matchesStatusPreset(project, preset, ctx = {}) {
    if (!preset || preset === 'all') return true;
    const { exists = true, status = null, hasGitHub = false } = ctx;

    switch (preset) {
        case 'missing':
            return !exists;
        case 'behind':
            return Boolean(exists && status && status.isBehind);
        case 'ahead':
            return Boolean(exists && status && status.isAhead);
        case 'dirty':
            return Boolean(exists && status && status.isDirty);
        case 'github':
            return Boolean(exists && (hasGitHub || project.repoFullName));
        case 'local-only':
            return Boolean(exists && !hasGitHub && !project.repoFullName);
        case 'health':
            return Boolean(exists && status && status.healthIssue);
        default:
            return true;
    }
}

/**
 * Compute live summary counts across tracked projects for header & filter presets.
 */
function computeProjectSummary(projects, options = {}) {
    const {
        existsFn = fs.existsSync,
        statusMap = null,
        getRemotesFn = null
    } = options;

    const summary = {
        total: 0,
        existing: 0,
        missing: 0,
        github: 0,
        localOnly: 0,
        behind: 0,
        ahead: 0,
        dirty: 0,
        healthIssues: 0
    };

    for (const p of projects || []) {
        if (!p || !p.path) continue;
        summary.total++;
        const exists = existsFn(p.path);
        if (!exists) {
            summary.missing++;
            continue;
        }
        summary.existing++;

        let hasGitHub = Boolean(p.repoFullName);
        if (!hasGitHub && typeof getRemotesFn === 'function') {
            const r = getRemotesFn(p.path);
            hasGitHub = Boolean(r && r.githubRepo);
        }
        if (hasGitHub) summary.github++;
        else summary.localOnly++;

        const status = statusMap ? statusMap.get(normalizePathKey(p.path)) : null;
        if (status) {
            if (status.isBehind) summary.behind++;
            if (status.isAhead) summary.ahead++;
            if (status.isDirty) summary.dirty++;
            if (status.healthIssue) summary.healthIssues++;
        }
    }

    return summary;
}

module.exports = {
    getStorageDir,
    getStoragePath,
    getOpenRequestPath,
    getDefaultCloneDir,
    normalizePathKey,
    dedupeFolderPaths,
    dedupeProjects,
    getDisplayName,
    getRelativeTimeString,
    getGitStatusPriority,
    sortProjects,
    trimProjectsPreservingPinned,
    filterUninstalledGitHubRepos,
    groupProjects,
    extractSyncableMetadata,
    mergeSyncedRepoMetadata,
    parseLinkHeaderNext,
    runWithConcurrency,
    matchesStatusPreset,
    computeProjectSummary
};
