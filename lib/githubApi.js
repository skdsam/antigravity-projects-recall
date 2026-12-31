const https = require('https');
const { parseLinkHeaderNext } = require('./projectUtils');

/**
 * Perform an authenticated GitHub REST API request (GET or POST).
 */
function githubApiRequest(method, urlOrPath, token, bodyObj = null) {
    return new Promise((resolve) => {
        const payload = bodyObj ? JSON.stringify(bodyObj) : null;
        let hostname = 'api.github.com';
        let reqPath = urlOrPath;

        if (urlOrPath.startsWith('http://') || urlOrPath.startsWith('https://')) {
            const parsed = new URL(urlOrPath);
            hostname = parsed.hostname;
            reqPath = parsed.pathname + parsed.search;
        }

        const headers = {
            'Authorization': `token ${token}`,
            'User-Agent': 'vscode-project-tracker',
            'Accept': 'application/vnd.github+json'
        };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }

        const req = https.request({
            hostname,
            path: reqPath,
            method,
            headers
        }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                try {
                    const parsed = data ? JSON.parse(data) : null;
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        body: parsed
                    });
                } catch {
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        body: null
                    });
                }
            });
        });

        req.on('error', (err) => resolve({ statusCode: 0, headers: {}, body: { message: err.message } }));
        req.setTimeout(15000, () => {
            req.destroy();
            resolve({ statusCode: 0, headers: {}, body: { message: 'Request timed out' } });
        });

        if (payload) req.write(payload);
        req.end();
    });
}

/**
 * Fetch all accessible GitHub repositories for the authenticated user across pages.
 */
async function fetchAllUserRepos(token, maxPages = 10) {
    const allRepos = [];
    let nextUrl = '/user/repos?sort=updated&per_page=100';
    let page = 0;

    while (nextUrl && page < maxPages) {
        page++;
        const res = await githubApiRequest('GET', nextUrl, token);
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

    return allRepos;
}

/**
 * Fetch remote branch names for a GitHub repository.
 */
async function fetchRepoBranches(repoFullName, token) {
    const res = await githubApiRequest('GET', `/repos/${repoFullName}/branches?per_page=100`, token);
    if (res.statusCode === 200 && Array.isArray(res.body)) {
        return res.body
            .map(b => b.name)
            .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    }
    return [];
}

/**
 * Fetch live GitHub info for an expanded project:
 * - Repo visibility & stars
 * - Latest GitHub Actions workflow run
 * - Open Pull Requests (up to 10)
 * - Open Issues excluding PRs (up to 10)
 */
async function fetchRepoLiveInfo(repoFullName, token) {
    const [repoRes, runsRes, pullsRes, issuesRes] = await Promise.all([
        githubApiRequest('GET', `/repos/${repoFullName}`, token),
        githubApiRequest('GET', `/repos/${repoFullName}/actions/runs?per_page=1`, token),
        githubApiRequest('GET', `/repos/${repoFullName}/pulls?state=open&per_page=10`, token),
        githubApiRequest('GET', `/repos/${repoFullName}/issues?state=open&per_page=15`, token)
    ]);

    const repo = (repoRes.statusCode === 200 && repoRes.body) ? {
        private: Boolean(repoRes.body.private),
        defaultBranch: repoRes.body.default_branch,
        stars: repoRes.body.stargazers_count || 0,
        htmlUrl: repoRes.body.html_url,
        description: repoRes.body.description || ''
    } : null;

    let latestRun = null;
    if (
        runsRes.statusCode === 200 &&
        runsRes.body &&
        Array.isArray(runsRes.body.workflow_runs) &&
        runsRes.body.workflow_runs.length > 0
    ) {
        const run = runsRes.body.workflow_runs[0];
        latestRun = {
            name: run.name || 'Workflow',
            status: run.status,
            conclusion: run.conclusion,
            branch: run.head_branch,
            htmlUrl: run.html_url
        };
    }

    const pullRequests = (pullsRes.statusCode === 200 && Array.isArray(pullsRes.body))
        ? pullsRes.body.map(pr => ({
            number: pr.number,
            title: pr.title,
            htmlUrl: pr.html_url,
            author: pr.user ? pr.user.login : ''
        }))
        : [];

    // GitHub's /issues endpoint includes PRs (with pull_request property) — filter them out
    const issues = (issuesRes.statusCode === 200 && Array.isArray(issuesRes.body))
        ? issuesRes.body
            .filter(i => !i.pull_request)
            .slice(0, 10)
            .map(i => ({
                number: i.number,
                title: i.title,
                htmlUrl: i.html_url,
                author: i.user ? i.user.login : ''
            }))
        : [];

    return {
        repo,
        latestRun,
        pullRequests,
        issues,
        fetchedAt: Date.now()
    };
}

/**
 * Create a new GitHub repository for the authenticated user.
 */
async function createGitHubRepo(token, { name, description = '', isPrivate = true }) {
    const res = await githubApiRequest('POST', '/user/repos', token, {
        name,
        description,
        private: Boolean(isPrivate),
        auto_init: false
    });

    if (res.statusCode === 201 && res.body) {
        return {
            ok: true,
            repo: {
                name: res.body.name,
                fullName: res.body.full_name,
                cloneUrl: res.body.clone_url,
                htmlUrl: res.body.html_url,
                private: Boolean(res.body.private)
            }
        };
    }

    const errorMessage = (res.body && res.body.message)
        ? res.body.message
        : `GitHub API returned status ${res.statusCode}`;
    return { ok: false, error: errorMessage };
}

module.exports = {
    githubApiRequest,
    fetchAllUserRepos,
    fetchRepoBranches,
    fetchRepoLiveInfo,
    createGitHubRepo
};
