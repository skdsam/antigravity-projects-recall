const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const {
    CallToolRequestSchema,
    ListToolsRequestSchema
} = require('@modelcontextprotocol/sdk/types.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
    getStorageDir,
    getStoragePath,
    getOpenRequestPath,
    getDisplayName,
    sortProjects,
    normalizePathKey,
    dedupeProjects
} = require('./lib/projectUtils');

const {
    getProjectGitRemotesSync,
    getGitBranchSync,
    checkGitStatus,
    getGitActivity,
    getTopContributors,
    detectTechAndFiles
} = require('./lib/gitUtils');

const storagePath = getStoragePath();
const openRequestPath = getOpenRequestPath();

function readTrackedProjects() {
    if (!fs.existsSync(storagePath)) return [];
    try {
        const content = fs.readFileSync(storagePath, 'utf8');
        if (!content.trim()) return [];
        const parsed = JSON.parse(content);
        return Array.isArray(parsed) ? dedupeProjects(parsed) : [];
    } catch {
        return [];
    }
}

async function enrichProject(project, includeGitStatus = true) {
    const exists = Boolean(project.path && fs.existsSync(project.path));
    const result = {
        name: project.name,
        displayName: getDisplayName(project),
        alias: project.alias || null,
        path: project.path,
        exists,
        pinned: Boolean(project.pinned),
        tags: Array.isArray(project.tags) ? project.tags : [],
        lastAccessed: project.lastAccessed || null,
        repoFullName: project.repoFullName || null,
        remoteUrl: project.remoteUrl || null,
        branch: null,
        tech: []
    };

    if (!exists) return result;

    const remoteInfo = getProjectGitRemotesSync(project.path);
    if (remoteInfo.githubRepo) {
        result.repoFullName = remoteInfo.githubRepo.fullName;
        result.remoteUrl = remoteInfo.githubRepo.webUrl;
    }

    const { tech } = detectTechAndFiles(project.path);
    result.tech = tech;

    if (remoteInfo.isGitRepo) {
        result.branch = getGitBranchSync(project.path);
        if (includeGitStatus) {
            const status = await checkGitStatus(project.path, { shouldFetch: false });
            if (status.branch) result.branch = status.branch;
            result.gitStatus = {
                isDirty: status.isDirty,
                changedFiles: status.count,
                isAhead: status.isAhead,
                aheadCount: status.aheadCount,
                isBehind: status.isBehind,
                behindCount: status.behindCount
            };
        }
    }

    return result;
}

const server = new Server({
    name: 'project-tracker',
    version: '1.3.0'
}, {
    capabilities: {
        tools: {}
    }
});

server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
        tools: [
            {
                name: 'list_recent_projects',
                description: 'List tracked projects with Git branch, GitHub repository (owner/repo), tags, and live dirty/ahead/behind status. Supports sorting and filtering.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        search: {
                            type: 'string',
                            description: 'Optional case-insensitive filter matching project name, alias, path, repo (owner/repo), or tag.'
                        },
                        tag: {
                            type: 'string',
                            description: 'Optional exact tag filter (case-insensitive).'
                        },
                        sortOrder: {
                            type: 'string',
                            enum: ['alphabetical-asc', 'alphabetical-desc', 'recent'],
                            description: 'Sort order for returned projects (default: alphabetical-asc).'
                        },
                        includeGitStatus: {
                            type: 'boolean',
                            description: 'Whether to include live git status (dirty/ahead/behind). Default: true.'
                        }
                    }
                }
            },
            {
                name: 'get_project_status',
                description: 'Inspect detailed Git status, GitHub remote, tech stack, key files, 7-day commit activity, and top contributors for a tracked project.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        path: {
                            type: 'string',
                            description: 'Absolute path of the project folder (optional if name or repoFullName is given).'
                        },
                        name: {
                            type: 'string',
                            description: 'Project folder name or alias (optional if path or repoFullName is given).'
                        },
                        repoFullName: {
                            type: 'string',
                            description: 'GitHub repository owner/repo (optional if path or name is given).'
                        }
                    }
                }
            },
            {
                name: 'open_project',
                description: 'Open a specific project folder in the running IDE via Project Tracker IPC.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        path: {
                            type: 'string',
                            description: 'The absolute path of the project folder to open.'
                        },
                        newWindow: {
                            type: 'boolean',
                            description: 'Whether to open in a new window (true) or reuse the current window (false). Defaults to extension setting.'
                        }
                    },
                    required: ['path']
                }
            }
        ]
    };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = request.params.arguments || {};

    switch (request.params.name) {
        case 'list_recent_projects': {
            let projects = readTrackedProjects();
            if (projects.length === 0) {
                return {
                    content: [{ type: 'text', text: 'No projects tracked yet.' }]
                };
            }

            if (args.tag && typeof args.tag === 'string') {
                const targetTag = args.tag.trim().replace(/^#/, '').toLowerCase();
                projects = projects.filter(p =>
                    Array.isArray(p.tags) && p.tags.some(t => t.toLowerCase() === targetTag)
                );
            }

            if (args.search && typeof args.search === 'string') {
                const needle = args.search.trim().toLowerCase();
                projects = projects.filter(p => {
                    const haystack = [
                        getDisplayName(p),
                        p.name || '',
                        p.path || '',
                        p.repoFullName || '',
                        ...(Array.isArray(p.tags) ? p.tags : [])
                    ].join(' ').toLowerCase();
                    return haystack.includes(needle);
                });
            }

            const sorted = sortProjects(projects, {
                sortOrder: args.sortOrder || 'alphabetical-asc',
                pinnedFirst: true
            });

            const includeGitStatus = args.includeGitStatus !== false;
            const enriched = await Promise.all(sorted.map(p => enrichProject(p, includeGitStatus)));

            return {
                content: [{ type: 'text', text: JSON.stringify(enriched, null, 2) }]
            };
        }

        case 'get_project_status': {
            const projects = readTrackedProjects();
            let targetPath = args.path || null;
            let matchedProject = null;

            if (targetPath) {
                const norm = normalizePathKey(targetPath);
                matchedProject = projects.find(p => normalizePathKey(p.path) === norm) || {
                    name: path.basename(targetPath),
                    path: targetPath
                };
            } else if (args.repoFullName) {
                const canonical = args.repoFullName.trim().toLowerCase();
                matchedProject = projects.find(p => {
                    if (p.repoFullName && p.repoFullName.toLowerCase() === canonical) return true;
                    if (p.path && fs.existsSync(p.path)) {
                        const r = getProjectGitRemotesSync(p.path);
                        return r.allGitHubCanonicals.has(canonical);
                    }
                    return false;
                });
            } else if (args.name) {
                const needle = args.name.trim().toLowerCase();
                matchedProject = projects.find(p =>
                    getDisplayName(p).toLowerCase() === needle ||
                    (p.name && p.name.toLowerCase() === needle)
                );
            }

            if (!matchedProject || !matchedProject.path) {
                return {
                    content: [{ type: 'text', text: 'Project not found. Provide a valid path, name, or repoFullName.' }],
                    isError: true
                };
            }

            const exists = fs.existsSync(matchedProject.path);
            const enriched = await enrichProject(matchedProject, true);
            if (exists) {
                const { files } = detectTechAndFiles(matchedProject.path);
                enriched.keyFiles = files;
                const remoteInfo = getProjectGitRemotesSync(matchedProject.path);
                if (remoteInfo.isGitRepo) {
                    const [sparkline, contributors] = await Promise.all([
                        getGitActivity(matchedProject.path),
                        getTopContributors(matchedProject.path)
                    ]);
                    enriched.sparkline7d = sparkline;
                    enriched.topContributors = contributors;
                    enriched.remotes = remoteInfo.remotes.map(r => ({ name: r.name, url: r.url }));
                }
            }

            return {
                content: [{ type: 'text', text: JSON.stringify(enriched, null, 2) }]
            };
        }

        case 'open_project': {
            const projectPath = args.path;
            if (!projectPath || !fs.existsSync(projectPath)) {
                return {
                    content: [{ type: 'text', text: `Cannot open project: folder does not exist at "${projectPath}".` }],
                    isError: true
                };
            }

            const storageDir = getStorageDir();
            if (!fs.existsSync(storageDir)) {
                fs.mkdirSync(storageDir, { recursive: true });
            }

            const payload = {
                id: crypto.randomUUID(),
                path: path.resolve(projectPath),
                newWindow: typeof args.newWindow === 'boolean' ? args.newWindow : undefined,
                requestedAt: new Date().toISOString()
            };
            fs.writeFileSync(openRequestPath, JSON.stringify(payload, null, 2));

            return {
                content: [{
                    type: 'text',
                    text: `Dispatched open request for "${payload.path}" to the running IDE (Project Tracker extension).`
                }]
            };
        }

        default:
            throw new Error(`Unknown tool: ${request.params.name}`);
    }
});

async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
}

main().catch(console.error);
