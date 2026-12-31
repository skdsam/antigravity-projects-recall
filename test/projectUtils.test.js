const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    normalizeGitHubRemote,
    parseGitConfigRemotes,
    resolveGitDir,
    getProjectGitRemotesSync,
    parseGitStatusPorcelain,
    formatSyncBadge,
    detectTechAndFiles,
    detectProjectScripts,
    findDuplicateRepos
} = require('../lib/gitUtils');

const {
    getDisplayName,
    sortProjects,
    trimProjectsPreservingPinned,
    filterUninstalledGitHubRepos,
    groupProjects,
    extractSyncableMetadata,
    mergeSyncedRepoMetadata,
    parseLinkHeaderNext,
    runWithConcurrency,
    normalizePathKey,
    dedupeFolderPaths,
    dedupeProjects,
    matchesStatusPreset,
    computeProjectSummary
} = require('../lib/projectUtils');

const {
    buildGitHubBadgedSvg,
    ensureGitHubBadgedIconFiles
} = require('../lib/iconUtils');

test('normalizeGitHubRemote handles HTTPS, SSH, credentials, and trailing slashes', () => {
    const cases = [
        'https://github.com/SkdSam/antigravity-projects-recall.git',
        'https://user:ghp_token@github.com/SkdSam/antigravity-projects-recall',
        'http://github.com/SkdSam/antigravity-projects-recall/',
        'git@github.com:SkdSam/antigravity-projects-recall.git',
        'ssh://git@github.com/SkdSam/antigravity-projects-recall.git',
        'git://github.com/SkdSam/antigravity-projects-recall.git'
    ];

    for (const url of cases) {
        const res = normalizeGitHubRemote(url);
        assert.ok(res, `Failed to normalize: ${url}`);
        assert.equal(res.canonical, 'skdsam/antigravity-projects-recall');
        assert.equal(res.fullName, 'SkdSam/antigravity-projects-recall');
        assert.equal(res.webUrl, 'https://github.com/SkdSam/antigravity-projects-recall');
    }

    assert.equal(normalizeGitHubRemote('https://gitlab.com/user/repo.git'), null);
    assert.equal(normalizeGitHubRemote('not a url'), null);
    assert.equal(normalizeGitHubRemote(''), null);
});

test('parseGitConfigRemotes prioritizes origin and parses multiple remotes', () => {
    const config = `
[core]
    repositoryformatversion = 0
[remote "upstream"]
    url = git@github.com:OrgName/SharedRepo.git
    fetch = +refs/heads/*:refs/remotes/upstream/*
[remote "origin"]
    url = https://github.com/SkdSam/SharedRepo.git
    fetch = +refs/heads/*:refs/remotes/origin/*
`;
    const remotes = parseGitConfigRemotes(config);
    assert.equal(remotes.length, 2);
    assert.equal(remotes[0].name, 'origin');
    assert.equal(remotes[0].github.canonical, 'skdsam/sharedrepo');
    assert.equal(remotes[1].name, 'upstream');
    assert.equal(remotes[1].github.canonical, 'orgname/sharedrepo');
});

test('filterUninstalledGitHubRepos matches by remote URL even with renamed local folders', () => {
    const githubRepos = [
        { name: 'antigravity-projects-recall', fullName: 'skdsam/antigravity-projects-recall', updatedAt: '2026-01-02T00:00:00Z' },
        { name: 'docs', fullName: 'skdsam/docs', updatedAt: '2026-01-03T00:00:00Z' },
        { name: 'deleted-app', fullName: 'skdsam/deleted-app', updatedAt: '2026-01-01T00:00:00Z' },
        { name: 'alpha-tool', fullName: 'skdsam/alpha-tool', updatedAt: '2026-01-04T00:00:00Z' }
    ];

    const localProjects = [
        // Folder has a completely different name on Machine B, but points to skdsam/antigravity-projects-recall
        { name: 'my-local-tracker-copy', path: '/existing/my-local-tracker-copy' },
        // Non-git folder named "docs" must NOT hide skdsam/docs
        { name: 'docs', path: '/existing/docs' },
        // Deleted folder pointing to skdsam/deleted-app must NOT hide skdsam/deleted-app
        { name: 'deleted-app', path: '/missing/deleted-app', repoFullName: 'skdsam/deleted-app' }
    ];

    const existsFn = (p) => p.startsWith('/existing/');
    const getRemotesFn = (p) => {
        if (p === '/existing/my-local-tracker-copy') {
            return { allGitHubCanonicals: new Set(['skdsam/antigravity-projects-recall']) };
        }
        return { allGitHubCanonicals: new Set() };
    };

    const uninstalled = filterUninstalledGitHubRepos(githubRepos, localProjects, {
        existsFn,
        getRemotesFn,
        sortOrder: 'alphabetical-asc'
    });

    assert.deepEqual(
        uninstalled.map(r => r.fullName),
        ['skdsam/alpha-tool', 'skdsam/deleted-app', 'skdsam/docs']
    );
});

test('sortProjects supports A-Z, Z-A, recent, git-status, pinnedFirst, and aliases', () => {
    const projects = [
        { name: 'zebra', path: '/p/zebra', lastAccessed: '2026-01-03T00:00:00Z', pinned: false },
        { name: 'alpha', path: '/p/alpha', lastAccessed: '2026-01-01T00:00:00Z', pinned: false },
        { name: 'middle', alias: 'Beta Alias', path: '/p/middle', lastAccessed: '2026-01-02T00:00:00Z', pinned: true },
        { name: 'api-10', path: '/p/api-10', lastAccessed: '2026-01-04T00:00:00Z', pinned: false },
        { name: 'api-2', path: '/p/api-2', lastAccessed: '2026-01-05T00:00:00Z', pinned: false }
    ];

    const azPinned = sortProjects(projects, { sortOrder: 'alphabetical-asc', pinnedFirst: true });
    assert.deepEqual(azPinned.map(getDisplayName), ['Beta Alias', 'alpha', 'api-2', 'api-10', 'zebra']);

    const azUnpinned = sortProjects(projects, { sortOrder: 'alphabetical-asc', pinnedFirst: false });
    assert.deepEqual(azUnpinned.map(getDisplayName), ['alpha', 'api-2', 'api-10', 'Beta Alias', 'zebra']);

    const zaUnpinned = sortProjects(projects, { sortOrder: 'alphabetical-desc', pinnedFirst: false });
    assert.deepEqual(zaUnpinned.map(getDisplayName), ['zebra', 'Beta Alias', 'api-10', 'api-2', 'alpha']);

    const recent = sortProjects(projects, { sortOrder: 'recent', pinnedFirst: true });
    assert.deepEqual(recent.map(getDisplayName), ['Beta Alias', 'api-2', 'api-10', 'zebra', 'alpha']);

    const statusMap = new Map([
        [normalizePathKey('/p/zebra'), { isBehind: true, isAhead: false, isDirty: false }],
        [normalizePathKey('/p/alpha'), { isBehind: false, isAhead: true, isDirty: false }],
        [normalizePathKey('/p/api-10'), { isBehind: false, isAhead: false, isDirty: true }]
    ]);
    const byStatus = sortProjects(projects, { sortOrder: 'git-status', pinnedFirst: true, statusMap });
    assert.deepEqual(byStatus.map(getDisplayName), ['Beta Alias', 'zebra', 'alpha', 'api-10', 'api-2']);
});

test('trimProjectsPreservingPinned never drops pinned projects', () => {
    const projects = [
        { name: 'u1', pinned: false, lastAccessed: '2026-01-05T00:00:00Z' },
        { name: 'u2', pinned: false, lastAccessed: '2026-01-04T00:00:00Z' },
        { name: 'u3', pinned: false, lastAccessed: '2026-01-01T00:00:00Z' },
        { name: 'p1', pinned: true, lastAccessed: '2025-01-01T00:00:00Z' },
        { name: 'p2', pinned: true, lastAccessed: '2025-01-02T00:00:00Z' }
    ];

    const trimmed = trimProjectsPreservingPinned(projects, 3);
    assert.equal(trimmed.length, 3);
    assert.ok(trimmed.some(p => p.name === 'p1'));
    assert.ok(trimmed.some(p => p.name === 'p2'));
    assert.ok(trimmed.some(p => p.name === 'u1'));
});

test('parseGitStatusPorcelain extracts branch, ahead, behind, dirty count, and dirtyFiles', () => {
    const diverged = parseGitStatusPorcelain(
        '## main...origin/main [ahead 2, behind 3]\n' +
        ' M extension.js\n' +
        '?? test.js\n' +
        ' D ref2.jpg\n' +
        'R  old.txt -> new.txt\n' +
        'A  "docs/my file.md"\n'
    );
    assert.equal(diverged.branch, 'main');
    assert.equal(diverged.aheadCount, 2);
    assert.equal(diverged.behindCount, 3);
    assert.equal(diverged.isAhead, true);
    assert.equal(diverged.isBehind, true);
    assert.equal(diverged.isDirty, true);
    assert.equal(diverged.count, 5);
    assert.equal(diverged.dirtyFiles.length, 5);
    assert.deepEqual(diverged.dirtyFiles[0], {
        code: ' M',
        path: 'extension.js',
        origPath: null,
        status: 'Modified',
        staged: false,
        unstaged: true
    });
    assert.deepEqual(diverged.dirtyFiles[1], {
        code: '??',
        path: 'test.js',
        origPath: null,
        status: 'Untracked',
        staged: false,
        unstaged: false
    });
    assert.equal(diverged.dirtyFiles[2].status, 'Deleted');
    assert.equal(diverged.dirtyFiles[2].path, 'ref2.jpg');
    assert.equal(diverged.dirtyFiles[3].status, 'Renamed');
    assert.equal(diverged.dirtyFiles[3].origPath, 'old.txt');
    assert.equal(diverged.dirtyFiles[3].path, 'new.txt');
    assert.equal(diverged.dirtyFiles[4].status, 'Added');
    assert.equal(diverged.dirtyFiles[4].path, 'docs/my file.md');
    assert.equal(diverged.dirtyFiles[4].staged, true);

    const freshRepo = parseGitStatusPorcelain('## No commits yet on main\n');
    assert.equal(freshRepo.branch, 'main');
    assert.equal(freshRepo.isDirty, false);
    assert.equal(freshRepo.count, 0);
    assert.deepEqual(freshRepo.dirtyFiles, []);
});

test('formatSyncBadge strictly stays within VS Code 2-character limit', () => {
    assert.equal(formatSyncBadge(0, 0), undefined);
    assert.equal(formatSyncBadge(0, 3), '↓3');
    assert.equal(formatSyncBadge(0, 15), '↓+');
    assert.equal(formatSyncBadge(4, 0), '↑4');
    assert.equal(formatSyncBadge(12, 0), '↑+');
    assert.equal(formatSyncBadge(2, 5), '↕');

    for (const [a, b] of [[0, 1], [0, 99], [1, 0], [99, 0], [5, 5]]) {
        const badge = formatSyncBadge(a, b);
        assert.ok(badge.length <= 2, `Badge "${badge}" exceeded 2 chars`);
    }
});

test('groupProjects groups by tag, parentFolder, and githubOwner', () => {
    const projects = [
        { name: 'a', path: path.join('/work', 'a'), tags: ['backend', 'active'], repoFullName: 'acme/a' },
        { name: 'b', path: path.join('/personal', 'b'), tags: [], repoFullName: 'skdsam/b' },
        { name: 'c', path: path.join('/work', 'c'), tags: ['active'] }
    ];

    const byTag = groupProjects(projects, 'tag');
    assert.deepEqual(byTag.map(g => g.label), ['active', 'backend', 'Untagged']);

    const byOwner = groupProjects(projects, 'githubOwner');
    assert.deepEqual(byOwner.map(g => g.label), ['acme', 'skdsam', 'Local / Non-GitHub']);

    const byParent = groupProjects(projects, 'parentFolder');
    assert.deepEqual(byParent.map(g => g.label), ['personal', 'work']);
});

test('cross-machine repo metadata sync merges and preserves overrides', () => {
    const source = {
        name: 'tracker-machine-a',
        repoFullName: 'SkdSam/antigravity-projects-recall',
        pinned: true,
        icon: 'rocket',
        color: 'charts.blue',
        alias: 'Project Tracker',
        tags: ['extension', 'work']
    };
    const syncedMap = {
        'skdsam/antigravity-projects-recall': extractSyncableMetadata(source)
    };

    const target = {
        name: 'different-folder-on-machine-b',
        repoFullName: 'skdsam/antigravity-projects-recall',
        pinned: false
    };

    const changed = mergeSyncedRepoMetadata(target, syncedMap, false);
    assert.equal(changed, true);
    assert.equal(target.pinned, true);
    assert.equal(target.icon, 'rocket');
    assert.equal(target.color, 'charts.blue');
    assert.equal(target.alias, 'Project Tracker');
    assert.deepEqual(target.tags, ['extension', 'work']);
});

test('parseLinkHeaderNext extracts next page URL from GitHub Link header', () => {
    const header = '<https://api.github.com/user/repos?sort=updated&per_page=100&page=2>; rel="next", <https://api.github.com/user/repos?sort=updated&per_page=100&page=4>; rel="last"';
    assert.equal(
        parseLinkHeaderNext(header),
        'https://api.github.com/user/repos?sort=updated&per_page=100&page=2'
    );
    assert.equal(parseLinkHeaderNext('<https://api.github.com/user/repos?page=1>; rel="prev"'), null);
});

test('runWithConcurrency respects concurrency cap and preserves output order', async () => {
    let active = 0;
    let peak = 0;
    const input = [1, 2, 3, 4, 5, 6, 7, 8];
    const results = await runWithConcurrency(input, 3, async (n) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(r => setTimeout(r, 10));
        active--;
        return n * 10;
    });
    assert.ok(peak <= 3);
    assert.deepEqual(results, [10, 20, 30, 40, 50, 60, 70, 80]);
});

test('resolveGitDir handles worktree .git pointer file and commondir', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-worktree-test-'));
    try {
        const mainGit = path.join(tmpRoot, 'main-git');
        const wtGit = path.join(mainGit, 'worktrees', 'wt1');
        const wtFolder = path.join(tmpRoot, 'my-worktree');
        fs.mkdirSync(wtGit, { recursive: true });
        fs.mkdirSync(wtFolder, { recursive: true });

        fs.writeFileSync(path.join(mainGit, 'config'), '[remote "origin"]\n\turl = git@github.com:SkdSam/WorktreeRepo.git\n');
        fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n');
        fs.writeFileSync(path.join(wtFolder, '.git'), `gitdir: ${wtGit}\n`);

        assert.equal(resolveGitDir(wtFolder), wtGit);
        const remotes = getProjectGitRemotesSync(wtFolder);
        assert.equal(remotes.isGitRepo, true);
        assert.equal(remotes.githubRepo.canonical, 'skdsam/worktreerepo');
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('live repo remote & tech detection works on current workspace', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const remotes = getProjectGitRemotesSync(repoRoot);
    assert.equal(remotes.isGitRepo, true);
    assert.ok(remotes.githubRepo, 'Expected GitHub remote on this repository');
    assert.equal(remotes.githubRepo.canonical, 'skdsam/antigravity-projects-recall');

    const { tech, files } = detectTechAndFiles(repoRoot);
    assert.ok(tech.includes('Node.js'));
    assert.ok(files.includes('package.json'));
    assert.ok(files.includes('extension.js'));
});

test('package.json commands, menus, and extension.js registrations stay in sync', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const extSrc = fs.readFileSync(path.join(repoRoot, 'extension.js'), 'utf8');

    const declaredCommands = new Set(pkg.contributes.commands.map(c => c.command));

    // Every menu command must be declared in contributes.commands
    for (const [menuName, entries] of Object.entries(pkg.contributes.menus)) {
        for (const entry of entries) {
            assert.ok(
                declaredCommands.has(entry.command),
                `Menu "${menuName}" references undeclared command "${entry.command}"`
            );
        }
    }

    // Every declared command must be registered in extension.js
    for (const cmd of declaredCommands) {
        assert.ok(
            extSrc.includes(`registerCommand('${cmd}'`),
            `Declared command "${cmd}" is not registered in extension.js`
        );
    }
});

test('buildGitHubBadgedSvg and ensureGitHubBadgedIconFiles generate cached dual SVGs', () => {
    const svgDark = buildGitHubBadgedSvg('package', 'charts.blue', 'dark');
    assert.ok(svgDark.includes('<svg'));
    assert.ok(svgDark.includes('#3794ff'));
    assert.ok(svgDark.includes('<circle cx="11.5" cy="11.5"'));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-icons-test-'));
    try {
        const files = ensureGitHubBadgedIconFiles(tmpDir, 'rocket', 'charts.red');
        assert.ok(fs.existsSync(files.light));
        assert.ok(fs.existsSync(files.dark));
        assert.ok(fs.readFileSync(files.light, 'utf8').includes('#e51400'));
        assert.ok(fs.readFileSync(files.dark, 'utf8').includes('#f14c4c'));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('detectProjectScripts discovers package.json, Makefile, and pyproject.toml scripts', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const repoScripts = detectProjectScripts(repoRoot);
    assert.ok(repoScripts.some(s => s.name === 'test' && s.command === 'npm run test'));
    assert.ok(repoScripts.some(s => s.name === 'package' && s.command === 'npm run package'));

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-scripts-test-'));
    try {
        fs.writeFileSync(path.join(tmpDir, 'Makefile'), 'build:\n\techo build\nlint:\n\techo lint\n');
        fs.writeFileSync(path.join(tmpDir, 'pyproject.toml'), '[project.scripts]\nmy-cli = "app.main:run"\n');
        const found = detectProjectScripts(tmpDir);
        assert.ok(found.some(s => s.name === 'build' && s.command === 'make build'));
        assert.ok(found.some(s => s.name === 'my-cli' && s.source === 'pyproject.toml'));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('matchesStatusPreset and computeProjectSummary compute accurate live counts', () => {
    const projects = [
        { name: 'a', path: '/e/a', repoFullName: 'u/a' },
        { name: 'b', path: '/e/b', repoFullName: 'u/b' },
        { name: 'c', path: '/e/c' },
        { name: 'd', path: '/m/d' }
    ];
    const existsFn = (p) => p.startsWith('/e/');
    const statusMap = new Map([
        [normalizePathKey('/e/a'), { isBehind: true, isAhead: false, isDirty: true, healthIssue: null }],
        [normalizePathKey('/e/b'), { isBehind: false, isAhead: true, isDirty: false, healthIssue: 'dubious-ownership' }]
    ]);

    const summary = computeProjectSummary(projects, { existsFn, statusMap });
    assert.equal(summary.total, 4);
    assert.equal(summary.existing, 3);
    assert.equal(summary.missing, 1);
    assert.equal(summary.github, 2);
    assert.equal(summary.localOnly, 1);
    assert.equal(summary.behind, 1);
    assert.equal(summary.ahead, 1);
    assert.equal(summary.dirty, 1);
    assert.equal(summary.healthIssues, 1);

    assert.equal(matchesStatusPreset(projects[0], 'behind', { exists: true, status: statusMap.get(normalizePathKey('/e/a')), hasGitHub: true }), true);
    assert.equal(matchesStatusPreset(projects[2], 'local-only', { exists: true, status: null, hasGitHub: false }), true);
    assert.equal(matchesStatusPreset(projects[1], 'health', { exists: true, status: statusMap.get(normalizePathKey('/e/b')), hasGitHub: true }), true);
    assert.equal(matchesStatusPreset(projects[3], 'missing', { exists: false }), true);
});

test('findDuplicateRepos detects duplicates and identifies latest vs older merged copy', async () => {
    const { execFileSync } = require('child_process');
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-dupes-test-'));
    try {
        const repoA = path.join(tmpRoot, 'copy-old');
        const repoB = path.join(tmpRoot, 'copy-new');
        fs.mkdirSync(repoA);

        const git = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
        git(repoA, ['init']);
        git(repoA, ['config', 'user.email', 'test@example.com']);
        git(repoA, ['config', 'user.name', 'Test User']);
        git(repoA, ['remote', 'add', 'origin', 'https://github.com/skdsam/sample-dupe.git']);
        fs.writeFileSync(path.join(repoA, 'a.txt'), 'v1');
        git(repoA, ['add', '.']);
        git(repoA, ['commit', '-m', 'v1']);

        // Clone repoA to repoB and add a newer commit
        execFileSync('git', ['clone', repoA, repoB], { stdio: 'ignore' });
        git(repoB, ['config', 'user.email', 'test@example.com']);
        git(repoB, ['config', 'user.name', 'Test User']);
        git(repoB, ['remote', 'set-url', 'origin', 'git@github.com:skdsam/sample-dupe.git']);
        fs.writeFileSync(path.join(repoB, 'b.txt'), 'v2');
        git(repoB, ['add', '.']);
        git(repoB, ['commit', '-m', 'v2']);

        const dupes = await findDuplicateRepos([repoA, repoB]);
        assert.equal(dupes.length, 1);
        assert.equal(dupes[0].repoFullName.toLowerCase(), 'skdsam/sample-dupe');
        assert.equal(dupes[0].sameCommit, false);
        assert.equal(dupes[0].folders[0].folder, 'copy-new');
        assert.equal(dupes[0].folders[1].folder, 'copy-old');
        assert.equal(dupes[0].folders[1].isAncestorOfLatest, true);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('dedupeFolderPaths removes duplicate watched folders across trailing slashes and casing', () => {
    const base = path.join(os.tmpdir(), 'PtWatchedTest');
    const variants = [
        base,
        `${base}${path.sep}`,
        `  ${base}  `,
        '',
        null,
        undefined,
        process.platform === 'win32' ? base.toLowerCase() : base,
        path.join(os.tmpdir(), 'PtWatchedOther')
    ];

    const deduped = dedupeFolderPaths(variants);
    assert.equal(deduped.length, 2);
    assert.equal(deduped[0], path.resolve(base));
    assert.equal(deduped[1], path.resolve(path.join(os.tmpdir(), 'PtWatchedOther')));
});

test('dedupeProjects collapses duplicate project folders and merges metadata', () => {
    const p1 = path.join(os.tmpdir(), 'ProjAlpha');
    const p1Dup = process.platform === 'win32' ? `${p1.toLowerCase()}${path.sep}` : `${p1}${path.sep}`;
    const p2 = path.join(os.tmpdir(), 'ProjBeta');

    const input = [
        {
            name: 'ProjAlpha',
            path: p1,
            lastAccessed: '2026-01-01T00:00:00Z',
            pinned: false,
            tags: ['work']
        },
        {
            name: 'ProjAlpha',
            path: p1Dup,
            lastAccessed: '2026-05-01T00:00:00Z',
            pinned: true,
            alias: 'Alpha Custom',
            icon: 'rocket',
            color: 'charts.blue',
            repoFullName: 'skdsam/proj-alpha',
            tags: ['Work', 'priority']
        },
        {
            name: 'ProjBeta',
            path: p2,
            lastAccessed: '2026-02-01T00:00:00Z',
            pinned: false
        },
        { name: 'InvalidNoPath' }
    ];

    const deduped = dedupeProjects(input);
    assert.equal(deduped.length, 2);
    assert.equal(deduped[0].path, path.resolve(p1));
    assert.equal(deduped[0].pinned, true);
    assert.equal(deduped[0].lastAccessed, '2026-05-01T00:00:00Z');
    assert.equal(deduped[0].alias, 'Alpha Custom');
    assert.equal(deduped[0].icon, 'rocket');
    assert.equal(deduped[0].color, 'charts.blue');
    assert.equal(deduped[0].repoFullName, 'skdsam/proj-alpha');
    assert.deepEqual(deduped[0].tags, ['work', 'priority']);
    assert.equal(deduped[1].path, path.resolve(p2));
});
