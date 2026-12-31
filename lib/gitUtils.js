const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const KEY_FILES = [
    'package.json',
    'tsconfig.json',
    'README.md',
    'requirements.txt',
    'pyproject.toml',
    'Cargo.toml',
    'go.mod',
    'Dockerfile',
    'docker-compose.yml',
    'docker-compose.yaml',
    'Makefile',
    'CMakeLists.txt',
    'pom.xml',
    'build.gradle',
    'build.gradle.kts',
    'pubspec.yaml',
    'composer.json',
    'Gemfile',
    'index.html',
    'main.py',
    'extension.js',
    '.gitignore'
];

/**
 * Safely execute a git command without shell interpolation.
 */
async function runGit(args, cwd, timeout = 10000) {
    return execFileAsync('git', args, {
        cwd,
        timeout,
        windowsHide: true,
        maxBuffer: 1024 * 1024 * 4
    });
}

/**
 * Resolve the actual .git directory for a repository (supports regular repos,
 * worktrees, and submodules where .git is a pointer file).
 */
function resolveGitDir(projectPath) {
    if (!projectPath) return null;
    const dotGitPath = path.join(projectPath, '.git');
    try {
        if (!fs.existsSync(dotGitPath)) return null;
        const stat = fs.statSync(dotGitPath);
        if (stat.isDirectory()) {
            return dotGitPath;
        }
        if (stat.isFile()) {
            const content = fs.readFileSync(dotGitPath, 'utf8').trim();
            const match = content.match(/^gitdir:\s*(.+)$/i);
            if (match) {
                const rawDir = match[1].trim();
                return path.isAbsolute(rawDir)
                    ? rawDir
                    : path.resolve(projectPath, rawDir);
            }
        }
    } catch {
        return null;
    }
    return null;
}

/**
 * Normalize any GitHub remote URL into a canonical owner/repo structure.
 * Supports:
 *   - https://github.com/Owner/Repo.git
 *   - https://user:token@github.com/Owner/Repo
 *   - http://github.com/Owner/Repo/
 *   - git@github.com:Owner/Repo.git
 *   - ssh://git@github.com/Owner/Repo.git
 *   - git://github.com/Owner/Repo.git
 */
function normalizeGitHubRemote(remoteUrl) {
    if (!remoteUrl || typeof remoteUrl !== 'string') return null;
    const trimmed = remoteUrl.trim();
    if (!trimmed) return null;

    let host = null;
    let repoPath = null;

    // SCP-like SSH format: git@github.com:owner/repo.git
    const scpMatch = trimmed.match(/^(?:[^@\s]+@)?([^:/\s]+):([^/\s].*)$/);
    if (scpMatch && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
        host = scpMatch[1].toLowerCase();
        repoPath = scpMatch[2];
    } else {
        try {
            const parsed = new URL(trimmed);
            host = parsed.hostname.toLowerCase();
            repoPath = parsed.pathname.replace(/^\/+/, '');
        } catch {
            return null;
        }
    }

    if (host !== 'github.com' && host !== 'www.github.com') {
        return null;
    }

    // Clean trailing slashes and .git suffix
    repoPath = repoPath.replace(/\/+$/, '').replace(/\.git$/i, '');
    const parts = repoPath.split('/').filter(Boolean);
    if (parts.length < 2) return null;

    const owner = parts[0];
    const repo = parts[1];
    const fullName = `${owner}/${repo}`;

    return {
        host: 'github.com',
        owner,
        repo,
        fullName,
        canonical: fullName.toLowerCase(),
        webUrl: `https://github.com/${owner}/${repo}`
    };
}

/**
 * Parse [remote "..."] sections from a .git/config file.
 */
function parseGitConfigRemotes(configContent) {
    if (!configContent || typeof configContent !== 'string') return [];

    const remotes = [];
    const lines = configContent.split(/\r?\n/);
    let currentRemote = null;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith(';')) continue;

        const sectionMatch = line.match(/^\[remote\s+"([^"]+)"\]$/i);
        if (sectionMatch) {
            currentRemote = sectionMatch[1];
            continue;
        }

        if (line.startsWith('[')) {
            currentRemote = null;
            continue;
        }

        if (currentRemote) {
            const urlMatch = line.match(/^url\s*=\s*(.+)$/i);
            if (urlMatch) {
                const url = urlMatch[1].trim();
                remotes.push({
                    name: currentRemote,
                    url,
                    github: normalizeGitHubRemote(url)
                });
            }
        }
    }

    // Prioritize "origin" first
    remotes.sort((a, b) => {
        if (a.name === 'origin' && b.name !== 'origin') return -1;
        if (b.name === 'origin' && a.name !== 'origin') return 1;
        return a.name.localeCompare(b.name);
    });

    return remotes;
}

/**
 * Read all git remotes for a local project synchronously from .git/config.
 * Handles regular repos and worktrees/submodules.
 */
function getProjectGitRemotesSync(projectPath) {
    const gitDir = resolveGitDir(projectPath);
    if (!gitDir) {
        return {
            isGitRepo: false,
            remotes: [],
            primaryRemote: null,
            githubRepo: null,
            allGitHubCanonicals: new Set()
        };
    }

    let remotes = [];
    const candidateConfigs = [path.join(gitDir, 'config')];

    // For worktrees, commondir points to the shared .git dir containing config
    const commonDirFile = path.join(gitDir, 'commondir');
    try {
        if (fs.existsSync(commonDirFile)) {
            const commonRel = fs.readFileSync(commonDirFile, 'utf8').trim();
            const commonDir = path.isAbsolute(commonRel)
                ? commonRel
                : path.resolve(gitDir, commonRel);
            candidateConfigs.push(path.join(commonDir, 'config'));
        }
    } catch {
        // Ignore unreadable commondir
    }

    for (const cfgPath of candidateConfigs) {
        try {
            if (fs.existsSync(cfgPath)) {
                const content = fs.readFileSync(cfgPath, 'utf8');
                const parsed = parseGitConfigRemotes(content);
                if (parsed.length > 0) {
                    remotes = parsed;
                    break;
                }
            }
        } catch {
            // Try next candidate
        }
    }

    const allGitHubCanonicals = new Set();
    let githubRepo = null;
    for (const r of remotes) {
        if (r.github) {
            allGitHubCanonicals.add(r.github.canonical);
            if (!githubRepo) {
                githubRepo = r.github;
            }
        }
    }

    return {
        isGitRepo: true,
        remotes,
        primaryRemote: remotes[0] || null,
        githubRepo,
        allGitHubCanonicals
    };
}

/**
 * Fallback async remote reader via `git remote -v` (handles includeIf configs).
 */
async function getProjectGitRemotesAsync(projectPath) {
    const syncResult = getProjectGitRemotesSync(projectPath);
    if (!syncResult.isGitRepo || syncResult.remotes.length > 0) {
        return syncResult;
    }

    try {
        const { stdout } = await runGit(['remote', '-v'], projectPath, 3000);
        const seen = new Set();
        const remotes = [];
        for (const line of stdout.split(/\r?\n/)) {
            const match = line.trim().match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
            if (!match) continue;
            const [, name, url] = match;
            const key = `${name}|${url}`;
            if (seen.has(key)) continue;
            seen.add(key);
            remotes.push({
                name,
                url,
                github: normalizeGitHubRemote(url)
            });
        }
        remotes.sort((a, b) => {
            if (a.name === 'origin' && b.name !== 'origin') return -1;
            if (b.name === 'origin' && a.name !== 'origin') return 1;
            return a.name.localeCompare(b.name);
        });

        const allGitHubCanonicals = new Set();
        let githubRepo = null;
        for (const r of remotes) {
            if (r.github) {
                allGitHubCanonicals.add(r.github.canonical);
                if (!githubRepo) githubRepo = r.github;
            }
        }

        return {
            isGitRepo: true,
            remotes,
            primaryRemote: remotes[0] || null,
            githubRepo,
            allGitHubCanonicals
        };
    } catch {
        return syncResult;
    }
}

/**
 * Fast branch detection by reading <gitDir>/HEAD.
 */
function getGitBranchSync(projectPath) {
    const gitDir = resolveGitDir(projectPath);
    if (!gitDir) return null;

    try {
        const headPath = path.join(gitDir, 'HEAD');
        if (!fs.existsSync(headPath)) return null;
        const headContent = fs.readFileSync(headPath, 'utf8').trim();
        if (headContent.startsWith('ref: refs/heads/')) {
            return headContent.slice('ref: refs/heads/'.length);
        }
        if (/^[0-9a-f]{40}$/i.test(headContent)) {
            return headContent.substring(0, 7);
        }
    } catch {
        return null;
    }
    return null;
}

/**
 * Parse a single `git status --porcelain` file line into structured change info.
 */
function parsePorcelainFileLine(line) {
    if (!line || line.length < 4) return null;
    const x = line[0];
    const y = line[1];
    const code = `${x}${y}`;
    let rawPath = line.slice(3).trim();
    if (!rawPath) return null;

    const unquote = (s) => {
        if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
            return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
        }
        return s;
    };

    let filePath = rawPath;
    let origPath = null;
    const renameIdx = rawPath.indexOf(' -> ');
    if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && renameIdx !== -1) {
        origPath = unquote(rawPath.slice(0, renameIdx));
        filePath = unquote(rawPath.slice(renameIdx + 4));
    } else {
        filePath = unquote(rawPath);
    }

    let status = 'Modified';
    if (code === '??') {
        status = 'Untracked';
    } else if (x === 'U' || y === 'U' || code === 'AA' || code === 'DD') {
        status = 'Conflict';
    } else if (x === 'D' || y === 'D') {
        status = 'Deleted';
    } else if (x === 'R' || y === 'R') {
        status = 'Renamed';
    } else if (x === 'C' || y === 'C') {
        status = 'Copied';
    } else if (x === 'A' || y === 'A') {
        status = 'Added';
    } else if (x === 'M' || y === 'M') {
        status = 'Modified';
    } else {
        status = 'Changed';
    }

    return {
        code,
        path: filePath,
        origPath,
        status,
        staged: x !== ' ' && x !== '?',
        unstaged: y !== ' ' && y !== '?'
    };
}

/**
 * Parse output of `git status -sb --porcelain`.
 */
function parseGitStatusPorcelain(stdout) {
    if (!stdout || !stdout.trim()) {
        return {
            branch: null,
            isDirty: false,
            count: 0,
            dirtyFiles: [],
            isBehind: false,
            behindCount: 0,
            isAhead: false,
            aheadCount: 0
        };
    }

    const lines = stdout.replace(/\r\n/g, '\n').split('\n');
    const branchLine = (lines[0] || '').trim();
    const fileLines = lines.slice(1).filter(l => l.trim().length > 0);
    const dirtyFiles = fileLines.map(parsePorcelainFileLine).filter(Boolean);

    let branch = null;
    let noUpstream = false;
    if (branchLine.startsWith('## ')) {
        const header = branchLine.slice(3);
        const noCommitsMatch = header.match(/^No commits yet on (.+)$/);
        if (noCommitsMatch) {
            branch = noCommitsMatch[1].trim();
            noUpstream = true;
        } else if (header.startsWith('HEAD')) {
            branch = 'HEAD';
            noUpstream = true;
        } else {
            noUpstream = !header.includes('...');
            branch = header.split('...')[0].split(' ')[0].trim();
        }
    }

    let behindCount = 0;
    let aheadCount = 0;

    const bracketMatch = branchLine.match(/\[([^\]]+)\]\s*$/);
    if (bracketMatch) {
        const statusMeta = bracketMatch[1];
        const behindMatch = statusMeta.match(/behind\s+(\d+)/i);
        const aheadMatch = statusMeta.match(/ahead\s+(\d+)/i);
        if (behindMatch) behindCount = parseInt(behindMatch[1], 10);
        if (aheadMatch) aheadCount = parseInt(aheadMatch[1], 10);
    }

    return {
        branch,
        noUpstream,
        isDirty: fileLines.length > 0,
        count: fileLines.length,
        dirtyFiles,
        isBehind: behindCount > 0,
        behindCount,
        isAhead: aheadCount > 0,
        aheadCount,
        healthIssue: null,
        healthMessage: null
    };
}

/**
 * Format a VS Code FileDecoration badge (strictly <= 2 characters).
 */
function formatSyncBadge(aheadCount, behindCount) {
    const ahead = aheadCount || 0;
    const behind = behindCount || 0;
    if (behind > 0 && ahead > 0) return '↕';
    if (behind > 0) return behind > 9 ? '↓+' : `↓${behind}`;
    if (ahead > 0) return ahead > 9 ? '↑+' : `↑${ahead}`;
    return undefined;
}

/**
 * Run git status (optionally fetching first) for a project directory.
 * Detects Git health issues such as Windows SID "dubious ownership".
 */
async function checkGitStatus(projectPath, options = {}) {
    const {
        shouldFetch = false,
        fetchTimeout = 15000
    } = options;

    try {
        if (shouldFetch) {
            try {
                await runGit(['fetch', '--quiet'], projectPath, fetchTimeout);
            } catch (e) {
                const errText = `${e.stderr || ''} ${e.message || ''}`;
                if (/dubious ownership/i.test(errText)) {
                    return {
                        branch: getGitBranchSync(projectPath),
                        noUpstream: false,
                        isDirty: false,
                        count: 0,
                        dirtyFiles: [],
                        isBehind: false,
                        behindCount: 0,
                        isAhead: false,
                        aheadCount: 0,
                        healthIssue: 'dubious-ownership',
                        healthMessage: 'Git dubious ownership error (click Fix to add safe.directory)'
                    };
                }
                console.error(`Project Tracker: Fetch failed for ${projectPath}`, e.message);
            }
        }

        const { stdout } = await runGit(['status', '-sb', '--porcelain'], projectPath, 4000);
        return parseGitStatusPorcelain(stdout);
    } catch (e) {
        const errText = `${e.stderr || ''} ${e.message || ''}`;
        const isDubious = /dubious ownership/i.test(errText);
        return {
            branch: getGitBranchSync(projectPath),
            noUpstream: false,
            isDirty: false,
            count: 0,
            dirtyFiles: [],
            isBehind: false,
            behindCount: 0,
            isAhead: false,
            aheadCount: 0,
            healthIssue: isDubious ? 'dubious-ownership' : null,
            healthMessage: isDubious
                ? 'Git dubious ownership error (click Fix to add safe.directory)'
                : null
        };
    }
}

/**
 * Add a folder to git's global safe.directory config to resolve dubious ownership errors.
 */
async function trustRepository(projectPath) {
    const posixPath = path.resolve(projectPath).replace(/\\/g, '/');
    await runGit(['config', '--global', '--add', 'safe.directory', posixPath], projectPath, 5000);
    return posixPath;
}

/**
 * Perform a safe fast-forward pull (`git pull --ff-only`).
 */
async function pullFastForward(projectPath, timeout = 30000) {
    return runGit(['pull', '--ff-only'], projectPath, timeout);
}

/**
 * Detect runnable project scripts from package.json, Makefile, and pyproject.toml.
 */
function detectProjectScripts(projectPath) {
    const scripts = [];
    if (!projectPath || !fs.existsSync(projectPath)) return scripts;

    // 1. package.json scripts
    const pkgPath = path.join(projectPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            if (pkg && pkg.scripts && typeof pkg.scripts === 'object') {
                for (const [name, body] of Object.entries(pkg.scripts)) {
                    if (typeof body !== 'string') continue;
                    scripts.push({
                        name,
                        command: `npm run ${name}`,
                        detail: body,
                        source: 'package.json'
                    });
                }
            }
        } catch {
            // Ignore malformed package.json
        }
    }

    // 2. Makefile targets
    const makefilePath = path.join(projectPath, 'Makefile');
    if (fs.existsSync(makefilePath)) {
        try {
            const content = fs.readFileSync(makefilePath, 'utf8');
            const seen = new Set();
            for (const line of content.split(/\r?\n/)) {
                const match = line.match(/^([a-zA-Z0-9][a-zA-Z0-9_.-]*)\s*:/);
                if (match && !seen.has(match[1])) {
                    const target = match[1];
                    if (target === 'PHONY') continue;
                    seen.add(target);
                    scripts.push({
                        name: target,
                        command: `make ${target}`,
                        detail: 'Makefile target',
                        source: 'Makefile'
                    });
                }
            }
        } catch {
            // Ignore unreadable Makefile
        }
    }

    // 3. pyproject.toml [project.scripts] / [tool.poetry.scripts]
    const pyprojectPath = path.join(projectPath, 'pyproject.toml');
    if (fs.existsSync(pyprojectPath)) {
        try {
            const content = fs.readFileSync(pyprojectPath, 'utf8');
            let inScriptsSection = false;
            for (const rawLine of content.split(/\r?\n/)) {
                const line = rawLine.trim();
                if (!line || line.startsWith('#')) continue;
                if (line.startsWith('[')) {
                    inScriptsSection = /^\[(project\.scripts|tool\.poetry\.scripts)\]$/i.test(line);
                    continue;
                }
                if (inScriptsSection) {
                    const match = line.match(/^([a-zA-Z0-9_.-]+)\s*=\s*["']([^"']+)["']/);
                    if (match) {
                        scripts.push({
                            name: match[1],
                            command: match[1],
                            detail: match[2],
                            source: 'pyproject.toml'
                        });
                    }
                }
            }
        } catch {
            // Ignore unreadable pyproject.toml
        }
    }

    return scripts;
}

/**
 * Scan candidate local project folders to detect duplicated GitHub repositories
 * (including renamed clones and Git worktrees), comparing commit recency,
 * ancestry, dirty state, and stashes.
 */
async function findDuplicateRepos(candidatePaths) {
    const uniquePaths = new Map();
    for (const rawPath of candidatePaths || []) {
        if (!rawPath || !fs.existsSync(rawPath)) continue;
        const resolved = path.resolve(rawPath);
        const key = (process.platform === 'win32' || process.platform === 'darwin')
            ? resolved.toLowerCase()
            : resolved;
        if (!uniquePaths.has(key)) uniquePaths.set(key, resolved);
    }

    async function gitReadOnly(cwd, args) {
        try {
            const { stdout } = await runGit(['-c', 'safe.directory=*', ...args], cwd, 5000);
            return stdout.trim();
        } catch {
            return '';
        }
    }

    const byRepo = new Map();

    for (const folderPath of uniquePaths.values()) {
        const remoteInfo = getProjectGitRemotesSync(folderPath);
        if (!remoteInfo.isGitRepo || !remoteInfo.githubRepo) continue;

        const gh = remoteInfo.githubRepo;
        const dotGitPath = path.join(folderPath, '.git');
        let isWorktree = false;
        let mainWorktreePath = null;
        try {
            const stat = fs.statSync(dotGitPath);
            if (stat.isFile()) {
                isWorktree = true;
                const wtList = await gitReadOnly(folderPath, ['worktree', 'list', '--porcelain']);
                const firstWt = wtList.match(/^worktree\s+(.+)$/m);
                if (firstWt) mainWorktreePath = path.resolve(firstWt[1].trim());
            }
        } catch {
            // ignore
        }

        const [statusOut, logOut, countOut, stashOut] = await Promise.all([
            gitReadOnly(folderPath, ['status', '-sb', '--porcelain']),
            gitReadOnly(folderPath, ['log', '-1', '--format=%H|%h|%ct|%ci|%s']),
            gitReadOnly(folderPath, ['rev-list', '--count', 'HEAD']),
            gitReadOnly(folderPath, ['stash', 'list'])
        ]);

        const status = parseGitStatusPorcelain(statusOut);
        const [fullHash, shortHash, epochStr, dateIso, ...subjParts] = logOut ? logOut.split('|') : ['', '', '0', '', ''];
        const stashCount = stashOut ? stashOut.split(/\r?\n/).filter(Boolean).length : 0;

        if (!byRepo.has(gh.canonical)) {
            byRepo.set(gh.canonical, { fullName: gh.fullName, folders: [] });
        }
        byRepo.get(gh.canonical).folders.push({
            folder: path.basename(folderPath),
            path: folderPath,
            branch: status.branch || '(unknown)',
            fullHash: fullHash || '',
            shortHash: shortHash || '(no commits)',
            epoch: parseInt(epochStr || '0', 10),
            date: dateIso ? dateIso.slice(0, 10) : '',
            subject: subjParts.join('|') || '',
            commitCount: parseInt(countOut || '0', 10) || 0,
            isDirty: status.isDirty,
            dirtyCount: status.count,
            stashCount,
            isWorktree,
            mainWorktreePath,
            isAncestorOfLatest: false
        });
    }

    const duplicates = [];
    for (const data of byRepo.values()) {
        if (data.folders.length < 2) continue;

        data.folders.sort((a, b) => b.epoch - a.epoch || b.commitCount - a.commitCount);
        const latest = data.folders[0];
        const hashes = new Set(data.folders.map(f => f.fullHash).filter(Boolean));
        const sameCommit = hashes.size === 1 && data.folders.every(f => Boolean(f.fullHash));

        // Check whether older copies are already merged/ancestors of the latest copy
        if (!sameCommit && latest.fullHash) {
            for (let i = 1; i < data.folders.length; i++) {
                const candidate = data.folders[i];
                if (!candidate.fullHash) continue;
                try {
                    await runGit(
                        ['-c', 'safe.directory=*', 'merge-base', '--is-ancestor', candidate.fullHash, 'HEAD'],
                        latest.path,
                        5000
                    );
                    candidate.isAncestorOfLatest = true;
                } catch {
                    candidate.isAncestorOfLatest = false;
                }
            }
        }

        duplicates.push({
            repoFullName: data.fullName,
            sameCommit,
            folders: data.folders
        });
    }

    duplicates.sort((a, b) => a.repoFullName.localeCompare(b.repoFullName, undefined, { sensitivity: 'base' }));
    return duplicates;
}

/**
 * List local and remote branches cleanly.
 */
async function getLocalBranches(projectPath) {
    try {
        const { stdout } = await runGit(['branch', '-a', '--no-color'], projectPath, 5000);
        if (!stdout.trim()) return [];

        const branches = [];
        for (const rawLine of stdout.split(/\r?\n/)) {
            if (!rawLine.trim()) continue;
            const isCurrent = rawLine.startsWith('*');
            const name = rawLine.replace(/^\*?\s*/, '').trim();
            if (!name || name.includes('HEAD ->')) continue;

            const isRemote = name.startsWith('remotes/');
            const cleanName = isRemote ? name.slice('remotes/'.length) : name;
            let remoteName = null;
            let shortName = cleanName;

            if (isRemote) {
                const slashIdx = cleanName.indexOf('/');
                if (slashIdx !== -1) {
                    remoteName = cleanName.slice(0, slashIdx);
                    shortName = cleanName.slice(slashIdx + 1);
                }
            }

            branches.push({
                name: cleanName,
                shortName,
                remoteName,
                isCurrent,
                isRemote
            });
        }

        // Local branches first (sorted A-Z, current branch first), then remote branches (sorted A-Z)
        branches.sort((a, b) => {
            if (a.isCurrent && !b.isCurrent) return -1;
            if (!a.isCurrent && b.isCurrent) return 1;
            if (!a.isRemote && b.isRemote) return -1;
            if (a.isRemote && !b.isRemote) return 1;
            return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        });

        return branches;
    } catch (e) {
        console.error('Error getting branches:', e);
        return [];
    }
}

/**
 * Compute 7-day commit activity sparkline.
 */
async function getGitActivity(projectPath) {
    try {
        const { stdout } = await runGit(
            ['log', '--since=7 days ago', '--format=%ad', '--date=short'],
            projectPath,
            3000
        );
        if (!stdout.trim()) return '';

        const commits = stdout.trim().split(/\r?\n/);
        const dayCounts = {};
        const today = new Date();

        for (let i = 0; i < 7; i++) {
            const date = new Date(today);
            date.setDate(today.getDate() - i);
            const dateStr = date.toISOString().split('T')[0];
            dayCounts[dateStr] = 0;
        }

        for (const date of commits) {
            const trimmed = date.trim();
            if (dayCounts[trimmed] !== undefined) {
                dayCounts[trimmed]++;
            }
        }

        const blocks = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
        return Object.values(dayCounts)
            .reverse()
            .map(count => blocks[Math.min(count, blocks.length - 1)])
            .join('');
    } catch {
        return '';
    }
}

/**
 * Return top 3 contributors (safely returns [] for empty repos).
 */
async function getTopContributors(projectPath) {
    try {
        const { stdout } = await runGit(
            ['shortlog', '-sn', '--all', '--no-merges'],
            projectPath,
            3000
        );
        const trimmed = stdout.trim();
        if (!trimmed) return [];
        return trimmed
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean)
            .slice(0, 3);
    } catch {
        return [];
    }
}

/**
 * Detect technology stack and key files in a project root.
 */
function detectTechAndFiles(projectPath) {
    const result = {
        tech: [],
        files: []
    };

    try {
        const dirFiles = fs.readdirSync(projectPath);
        const fileSet = new Set(dirFiles);

        result.files = dirFiles
            .filter(f => KEY_FILES.includes(f))
            .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

        if (fileSet.has('tsconfig.json')) result.tech.push('TypeScript');
        if (fileSet.has('package.json')) result.tech.push('Node.js');
        if (
            fileSet.has('requirements.txt') ||
            fileSet.has('pyproject.toml') ||
            fileSet.has('Pipfile') ||
            dirFiles.some(f => f.endsWith('.py'))
        ) {
            result.tech.push('Python');
        }
        if (fileSet.has('Cargo.toml')) result.tech.push('Rust');
        if (fileSet.has('go.mod')) result.tech.push('Go');
        if (dirFiles.some(f => f.endsWith('.csproj') || f.endsWith('.sln') || f.endsWith('.fsproj'))) {
            result.tech.push('C#/.NET');
        }
        if (fileSet.has('pom.xml') || fileSet.has('build.gradle') || fileSet.has('build.gradle.kts')) {
            result.tech.push('Java');
        }
        if (fileSet.has('pubspec.yaml')) result.tech.push('Flutter/Dart');
        if (fileSet.has('composer.json')) result.tech.push('PHP');
        if (fileSet.has('Gemfile')) result.tech.push('Ruby');
        if (
            fileSet.has('CMakeLists.txt') ||
            dirFiles.some(f => f.endsWith('.cpp') || f.endsWith('.c'))
        ) {
            result.tech.push('C/C++');
        }
        if (
            fileSet.has('Dockerfile') ||
            fileSet.has('docker-compose.yml') ||
            fileSet.has('docker-compose.yaml') ||
            fileSet.has('compose.yml')
        ) {
            result.tech.push('Docker');
        }
        if (fileSet.has('index.html')) result.tech.push('Web');
    } catch {
        // Ignore unreadable directory
    }

    return result;
}

module.exports = {
    KEY_FILES,
    runGit,
    resolveGitDir,
    normalizeGitHubRemote,
    parseGitConfigRemotes,
    getProjectGitRemotesSync,
    getProjectGitRemotesAsync,
    getGitBranchSync,
    parseGitStatusPorcelain,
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
};
