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
 * Parse output of `git status -sb --porcelain`.
 */
function parseGitStatusPorcelain(stdout) {
    if (!stdout || !stdout.trim()) {
        return {
            branch: null,
            isDirty: false,
            count: 0,
            isBehind: false,
            behindCount: 0,
            isAhead: false,
            aheadCount: 0
        };
    }

    const lines = stdout.replace(/\r\n/g, '\n').split('\n');
    const branchLine = (lines[0] || '').trim();
    const fileLines = lines.slice(1).filter(l => l.trim().length > 0);

    let branch = null;
    if (branchLine.startsWith('## ')) {
        const header = branchLine.slice(3);
        const noCommitsMatch = header.match(/^No commits yet on (.+)$/);
        if (noCommitsMatch) {
            branch = noCommitsMatch[1].trim();
        } else if (header.startsWith('HEAD')) {
            branch = 'HEAD';
        } else {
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
        isDirty: fileLines.length > 0,
        count: fileLines.length,
        isBehind: behindCount > 0,
        behindCount,
        isAhead: aheadCount > 0,
        aheadCount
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
                // Fetch failure (e.g. offline) shouldn't prevent local status check
                console.error(`Project Tracker: Fetch failed for ${projectPath}`, e.message);
            }
        }

        const { stdout } = await runGit(['status', '-sb', '--porcelain'], projectPath, 4000);
        return parseGitStatusPorcelain(stdout);
    } catch {
        return {
            branch: getGitBranchSync(projectPath),
            isDirty: false,
            count: 0,
            isBehind: false,
            behindCount: 0,
            isAhead: false,
            aheadCount: 0
        };
    }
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
    getLocalBranches,
    getGitActivity,
    getTopContributors,
    detectTechAndFiles
};
